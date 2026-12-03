import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { openDb } from '../src/db/client';
import { buildApp } from '../src/http/app';
import { paymentMethods } from '../src/db/schema';
import { DEFAULT_PINS } from '../src/seed/defaults';
import { seedDemo } from '../src/seed/demo';
import { postTransfer } from '../src/services/box-transfers';

let dir: string;
let database: ReturnType<typeof openDb>;
let app: ReturnType<typeof buildApp>;
let headers: Record<'owner' | 'cashier', { authorization: string }>;
let ils: number;
let usd: number;
let jod: number;
let wallet: number;
let categoryId: number;
let cashierId: number;

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'herzallah-cash-'));
  database = openDb(path.join(dir, 'shop.db'));
  seedDemo(database.db);
  app = buildApp(database.db);
  const users = (await app.inject('/api/auth/users')).json<{ id: number; role: string }[]>();
  const login = async (role: 'owner' | 'cashier') => {
    const response = await app.inject({ method: 'POST', url: '/api/auth/login',
      payload: { userId: users.find((u) => u.role === role)!.id, pin: DEFAULT_PINS[role] } });
    expect(response.statusCode).toBe(200);
    return { authorization: `Bearer ${response.json().token}` };
  };
  headers = { owner: await login('owner'), cashier: await login('cashier') };
  cashierId = users.find((u) => u.role === 'cashier')!.id;
  const methods = database.db.select().from(paymentMethods).all();
  const method = (name: string) => methods.find((m) => m.name === name)!.id;
  ils = method('نقدي شيكل');
  usd = method('نقدي دولار');
  jod = method('نقدي دينار');
  wallet = method('بال باي');
  categoryId = (await get('/api/expense-categories')).json()[0].id;
  // Stored (owner) rates used by these box tests; a cashier always pays at the stored rate.
  database.sqlite.prepare("UPDATE exchange_rates SET rate_micro = 3500000 WHERE currency = 'USD'").run();
  database.sqlite.prepare("UPDATE exchange_rates SET rate_micro = 5000000 WHERE currency = 'JOD'").run();
});

afterEach(async () => {
  await app.close();
  database.sqlite.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const get = (url: string) => app.inject({ url, headers: headers.cashier });
const post = (url: string, payload: object, role: 'owner' | 'cashier' = 'cashier') =>
  app.inject({ method: 'POST', url, headers: headers[role], payload });
type Box = { methodId: number; opening: number; incoming: number; outgoing: number; expected: number };
const boxes = async () => (await get('/api/session')).json().boxes as Box[];
const expected = (rows: Box[], id: number) => rows.find((b) => b.methodId === id)!.expected;

it('posts a balanced transfer from cash to wallet and filters its paired movements', async () => {
  const before = await boxes();
  const result = await post('/api/box-transfers', { fromMethodId: ils, toMethodId: wallet, amount: 250, notes: 'تحويل تجريبي' });
  expect(result.statusCode).toBe(200);
  const { id, number } = result.json();
  const after = await boxes();
  expect(expected(after, ils)).toBe(expected(before, ils) - 250);
  expect(expected(after, wallet)).toBe(expected(before, wallet) + 250);
  const log = (await get('/api/cash-movements?type=transfer')).json();
  expect(log).toMatchObject([
    { docId: id, transferNumber: number, methodId: wallet, direction: 'in', currency: 'ILS', amount: 250, ilsAmount: 250 },
    { docId: id, transferNumber: number, methodId: ils, direction: 'out', currency: 'ILS', amount: 250, ilsAmount: 250 },
  ]);
  expect((await get(`/api/cash-movements?type=transfer&methodId=${ils}`)).json()).toEqual([log[1]]);
  expect(database.sqlite.prepare('SELECT user_id FROM audit_log WHERE action = ? AND entity_id = ?').get('transfer', id))
    .toEqual({ user_id: cashierId });
});

it('enforces owner access for single-sided movements and preserves JOD fils and the ILS equivalent', async () => {
  const deposit = { fromMethodId: null, toMethodId: jod, amount: 1234, rateMicro: 5_000_000 };
  const withdrawal = { fromMethodId: jod, toMethodId: null, amount: 234, rateMicro: 5_000_000 };
  const before = await boxes();
  for (const input of [deposit, withdrawal]) {
    expect((await post('/api/box-transfers', input)).statusCode).toBe(403);
    expect(() => postTransfer(database.db, { ...input, userId: cashierId })).toThrow(expect.objectContaining({ code: 'auth.forbidden' }));
    expect((await post('/api/box-transfers', input, 'owner')).statusCode).toBe(200);
  }
  expect(expected(await boxes(), jod)).toBe(expected(before, jod) + 1000);
  expect((await get('/api/cash-movements?type=owner_deposit')).json()).toMatchObject([
    { direction: 'in', currency: 'JOD', amount: 1234, ilsAmount: 617, rateMicro: 5_000_000 },
  ]);
  expect((await get('/api/cash-movements?type=owner_withdrawal')).json()).toMatchObject([
    { direction: 'out', currency: 'JOD', amount: 234, ilsAmount: 117 },
  ]);
  expect(database.sqlite.prepare("SELECT action FROM audit_log WHERE entity = 'box_transfer' ORDER BY id").pluck().all())
    .toEqual(['owner_deposit', 'owner_withdrawal']);
  expect((await get('/api/expenses')).json()).toHaveLength(2);
});

it('transfers between same-currency foreign boxes with identical native and ILS amounts on both legs', async () => {
  const { db, sqlite } = database;
  const { id } = db.insert(paymentMethods)
    .values({ name: 'محفظة دولار', kind: 'electronic', currency: 'USD' })
    .returning({ id: paymentMethods.id }).get();
  sqlite.prepare("INSERT INTO session_counts (session_id, payment_method_id) SELECT id, ? FROM cash_sessions WHERE status = 'open'").run(id);
  const before = await boxes();
  expect((await post('/api/box-transfers', {
    fromMethodId: usd, toMethodId: id, amount: 105, rateMicro: 3_500_000,
  })).statusCode).toBe(200);
  expect(expected(await boxes(), usd)).toBe(expected(before, usd) - 105);
  expect(expected(await boxes(), id)).toBe(105);
  expect((await get('/api/cash-movements?type=transfer')).json()).toMatchObject([
    { direction: 'in', currency: 'USD', amount: 105, ilsAmount: 368, rateMicro: 3_500_000 },
    { direction: 'out', currency: 'USD', amount: 105, ilsAmount: 368, rateMicro: 3_500_000 },
  ]);
});

it('rejects invalid transfers and rolls back both ledger legs, the document and sequence if auditing fails', async () => {
  const before = await boxes();
  const transfer = { fromMethodId: ils, toMethodId: wallet, amount: 250 };
  for (const [input, code] of [
    [{ ...transfer, toMethodId: ils }, 'transfer.endpoints'],
    [{ ...transfer, toMethodId: usd, rateMicro: 3_500_000 }, 'transfer.currency'],
    [{ ...transfer, fromMethodId: null, toMethodId: null }, 'transfer.endpoints'],
    [{ ...transfer, toMethodId: 99999 }, 'payment.method_invalid'],
    [{ ...transfer, amount: 0 }, 'validation'],
    [{ ...transfer, amount: 10_000_000 }, 'transfer.insufficient_balance'],
  ] as const) {
    const result = await post('/api/box-transfers', input, 'owner');
    expect(result.statusCode).toBe(400);
    expect(result.json().error.code).toBe(code);
  }
  database.sqlite.exec(`CREATE TRIGGER fail_transfer_audit BEFORE INSERT ON audit_log
    WHEN NEW.entity = 'box_transfer' BEGIN SELECT RAISE(ABORT, 'test audit failure'); END;`);
  expect((await post('/api/box-transfers', transfer)).statusCode).toBe(500);
  expect(await boxes()).toEqual(before);
  expect((await get('/api/cash-movements?type=transfer')).json()).toEqual([]);
  expect(database.sqlite.prepare('SELECT id FROM box_transfers').all()).toEqual([]);
  database.sqlite.exec('DROP TRIGGER fail_transfer_audit');
  expect((await post('/api/box-transfers', transfer)).json().number).toBe(1);
});

it('posts a foreign-currency expense, reconciles counted boxes, and isolates the next session', async () => {
  const before = await boxes();
  const expense = { categoryId, payment: { methodId: usd, amount: 123, rateMicro: 3_500_000 }, notes: 'وقود' };
  const result = await post('/api/expenses', expense);
  expect(result.statusCode).toBe(200);
  expect(result.json().amount).toBe(431);
  const list = (await get('/api/expenses')).json();
  expect(list[0]).toMatchObject({ id: result.json().id, categoryId, notes: 'وقود', amount: 431 });
  expect((await get(`/api/cash-movements?type=expense&methodId=${usd}`)).json()).toMatchObject([
    { docId: result.json().id, direction: 'out', amount: 123, currency: 'USD', ilsAmount: 431, expenseNotes: 'وقود' },
  ]);
  const transfer = { fromMethodId: ils, toMethodId: wallet, amount: 100 };
  expect((await post('/api/box-transfers', transfer)).statusCode).toBe(200);
  const after = await boxes();
  expect(expected(after, usd)).toBe(expected(before, usd) - 123);
  expect(expected(after, ils)).toBe(expected(before, ils) - 100);
  const closed = await post('/api/session/close', { counts: after.map((b) => ({ methodId: b.methodId, counted: b.expected })) });
  expect(closed.statusCode).toBe(200);
  expect(closed.json().boxes.map((b: { variance: number }) => b.variance)).toEqual(after.map(() => 0));
  expect((await post('/api/expenses', expense)).json().error.code).toBe('session.none_open');
  expect((await post('/api/box-transfers', transfer)).json().error.code).toBe('session.none_open');
  expect((await post('/api/session/open', {})).statusCode).toBe(200);
  expect((await get('/api/cash-movements')).json()).toEqual([]);
  expect((await get('/api/expenses')).json()).toEqual([]);
});

it('validates expenses and audits a cashier approval only when a configured owner PIN is correct', async () => {
  const expense = { categoryId, payment: { methodId: ils, amount: 100 } };
  const before = await boxes();
  expect((await post('/api/expenses', { ...expense, categoryId: 99999 })).json().error.code).toBe('expense.category_invalid');
  database.sqlite.prepare("DELETE FROM exchange_rates WHERE currency = 'USD'").run(); // no stored rate and none typed
  expect((await post('/api/expenses', { ...expense, payment: { methodId: usd, amount: 100 } })).json().error.code).toBe('payment.rate_missing');
  expect((await post('/api/expenses', { ...expense, payment: { methodId: ils, amount: 1.5 } })).statusCode).toBe(400);
  database.sqlite.prepare("UPDATE settings SET value = ? WHERE key = 'permissions'")
    .run(JSON.stringify({ ownerPinRequired: ['expense.post'] }));
  const gated = await post('/api/expenses', expense);
  expect(gated.statusCode).toBe(403);
  expect(gated.json().error.actions).toEqual(['expense.post']);
  expect((await post('/api/expenses', { ...expense, ownerPin: DEFAULT_PINS.cashier })).json().error.code).toBe('auth.owner_pin_wrong');
  expect(await boxes()).toEqual(before);
  const approved = await post('/api/expenses', { ...expense, ownerPin: DEFAULT_PINS.owner });
  expect(approved.statusCode).toBe(200);
  expect(database.sqlite.prepare("SELECT approved_by_user_id FROM audit_log WHERE action = 'expense.post' AND entity_id = ?")
    .pluck().get(approved.json().id)).toBe(database.sqlite.prepare("SELECT id FROM users WHERE role = 'owner'").pluck().get());
});

it('rolls back the expense document and number when its cash entry fails', async () => {
  const before = (await get('/api/expenses')).json();
  const balances = await boxes();
  const expense = { categoryId, payment: { methodId: ils, amount: 100 }, notes: 'نقل' };
  database.sqlite.exec(`CREATE TRIGGER fail_expense_cash BEFORE INSERT ON cash_transactions
    WHEN NEW.doc_type = 'expense' BEGIN SELECT RAISE(ABORT, 'test cash failure'); END;`);
  expect((await post('/api/expenses', expense)).statusCode).toBe(500);
  expect((await get('/api/expenses')).json()).toEqual(before);
  expect(await boxes()).toEqual(balances);
  database.sqlite.exec('DROP TRIGGER fail_expense_cash');
  const posted = await post('/api/expenses', expense);
  expect(posted.statusCode).toBe(200);
  expect(posted.json().number).toBe(before[0].number + 1);
});

it('lets the owner deposit into and withdraw from any box (wallet, bank), never the cashier', async () => {
  const before = await boxes();
  // the owner deposits into / withdraws from any box: a wallet, the bank, a foreign-currency cash box
  const deposit = await post('/api/box-transfers', { fromMethodId: null, toMethodId: wallet, amount: 4000, notes: 'إيداع في بال باي' }, 'owner');
  expect(deposit.statusCode).toBe(200);
  const bank = database.db.select().from(paymentMethods).all().find((m) => m.name === 'بنك فلسطين')!.id;
  expect((await post('/api/box-transfers', { fromMethodId: bank, toMethodId: null, amount: 1500 }, 'owner')).statusCode).toBe(200);
  expect((await post('/api/box-transfers', { fromMethodId: bank, toMethodId: null, amount: 999_999_999 }, 'owner')).json().error.code).toBe('transfer.insufficient_balance');
  expect((await post('/api/box-transfers', { fromMethodId: null, toMethodId: wallet, amount: 100 })).statusCode).toBe(403); // cashier
  const after = await boxes();
  expect(expected(after, wallet)).toBe(expected(before, wallet) + 4000);
  expect(expected(after, bank)).toBe(expected(before, bank) - 1500);
  expect((await get('/api/cash-movements?type=owner_deposit')).json().some((m: { methodId: number; amount: number }) => m.methodId === wallet && m.amount === 4000)).toBe(true);
});
