import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ExcelJS from 'exceljs';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { openDb } from '../src/db/client';
import { buildApp } from '../src/http/app';
import { DEFAULT_PINS } from '../src/seed/defaults';
import { seedDemo } from '../src/seed/demo';

let dir: string;
let database: ReturnType<typeof openDb>;
let app: ReturnType<typeof buildApp>;
const tokens = { owner: '', cashier: '' };
type Role = keyof typeof tokens;
type Row = Record<string, string | number | null>;

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'herzallah-owner-funds-'));
  database = openDb(path.join(dir, 'shop.db'));
  seedDemo(database.db);
  app = buildApp(database.db);
  for (const role of ['owner', 'cashier'] as const) {
    const userId = database.sqlite.prepare('SELECT id FROM users WHERE role = ?').pluck().get(role);
    tokens[role] = (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { userId, pin: DEFAULT_PINS[role] } })).json().token;
  }
});
afterEach(async () => {
  await app.close();
  database.sqlite.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const headers = (role: Role) => ({ authorization: `Bearer ${tokens[role]}` });
const get = (role: Role, url: string) => app.inject({ url, headers: headers(role) });
const method = (name: string) => database.sqlite.prepare('SELECT id FROM payment_methods WHERE name = ?').pluck().get(name) as number;
const move = async (payload: object) => {
  const r = await app.inject({ method: 'POST', url: '/api/box-transfers', headers: headers('owner'), payload });
  expect(r.statusCode, r.body).toBe(200);
};

it('lists owner deposits and withdrawals with their notes and totals, also after the day is closed', async () => {
  const ils = method('نقدي شيكل');
  const jod = method('نقدي دينار');
  await move({ fromMethodId: null, toMethodId: ils, amount: 1_000_000, notes: 'رأس مال إضافي' });
  await move({ fromMethodId: null, toMethodId: jod, amount: 1234, rateMicro: 5_000_000, notes: 'دنانير' });
  await move({ fromMethodId: ils, toMethodId: null, amount: 25_000 });
  // closed day: the report reads every session, not only the open one
  database.sqlite.prepare("UPDATE cash_sessions SET status = 'closed' WHERE status = 'open'").run();

  const report = (await get('owner', '/api/reports/owner-funds')).json();
  expect(report.rows).toMatchObject([
    { typeText: 'سحب المالك', amountText: '250.00', deposit: null, withdrawal: 25_000, notes: null },
    { typeText: 'إيداع المالك', currencyText: 'دينار', amountText: '1.234', deposit: 617, notes: 'دنانير' },
    { typeText: 'إيداع المالك', currencyText: 'شيكل', amountText: '10,000.00', deposit: 1_000_000, notes: 'رأس مال إضافي' },
  ]);
  expect(report.summary).toEqual({ ownerDeposits: 1_000_617, ownerWithdrawals: 25_000, ownerNet: 975_617 });
  const net = database.sqlite.prepare("SELECT SUM(CASE direction WHEN 'in' THEN ils_amount ELSE -ils_amount END) FROM cash_transactions WHERE doc_type LIKE 'owner_%'").pluck().get();
  expect(report.summary.ownerNet).toBe(net);

  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load((await get('owner', '/api/reports/owner-funds.xlsx')).rawPayload as unknown as ArrayBuffer);
  const cells = (wb.worksheets[0]!.getRow(6).values as unknown[]).slice(1);
  expect(cells).toEqual(expect.arrayContaining(['نقدي شيكل', '10,000.00', 10_000, 'رأس مال إضافي']));
});

it('shows Arabic names, real amounts and notes in the cash report; a cashier never gets the owner note', async () => {
  const ils = method('نقدي شيكل');
  await move({ fromMethodId: null, toMethodId: ils, amount: 1_000_000, notes: 'ملاحظة خاصة' });
  await move({ fromMethodId: ils, toMethodId: method('بال باي'), amount: 5000, notes: 'تحويل عادي' });
  const rows = async (role: Role) => (await get(role, '/api/reports/cash-movements')).json().rows as Row[];
  const deposit = (list: Row[]) => list.find((r) => r.type === 'owner_deposit');
  expect(deposit(await rows('owner'))).toMatchObject({ typeText: 'إيداع المالك', directionText: 'وارد', amountText: '10,000.00', ilsAmount: 1_000_000, notes: 'ملاحظة خاصة' });
  expect(deposit(await rows('cashier'))).toMatchObject({ amountText: '10,000.00', notes: null });
  expect((await rows('cashier')).find((r) => r.type === 'transfer')).toMatchObject({ notes: 'تحويل عادي' });

  expect((await get('owner', '/api/cash-movements?type=owner_deposit')).json()).toMatchObject([{ transferNotes: 'ملاحظة خاصة' }]);
  for (const url of ['/api/cash-movements', '/api/reports/cash-movements', '/api/reports/audit']) {
    const r = await get('cashier', url);
    expect(r.statusCode, url).toBe(200);
    expect(r.body, url).not.toContain('ملاحظة خاصة');
  }
  expect((await get('cashier', '/api/reports/owner-funds')).statusCode).toBe(403);
});

it('shows box amounts in currency units, not minor units, in the payment-method and day-close reports', async () => {
  const pay = (await get('owner', '/api/reports/payment-methods')).json();
  expect(pay.rows.length).toBeGreaterThan(0);
  for (const r of pay.rows as Row[]) if (r.currency === 'ILS') expect(Number(String(r.amountText).replaceAll(',', '')) * 100).toBeCloseTo(Number(r.ilsAmount));
  const sessionId = database.sqlite.prepare('SELECT id FROM cash_sessions ORDER BY id DESC').pluck().get();
  database.sqlite.prepare("UPDATE cash_sessions SET status = 'closed' WHERE id = ?").run(sessionId);
  database.sqlite.prepare('INSERT OR REPLACE INTO session_counts (session_id, payment_method_id, expected_amount, counted_amount, variance) VALUES (?, ?, 1000000, 999500, -500)').run(sessionId, method('نقدي شيكل'));
  expect((await get('owner', '/api/reports/close-variances')).json().rows).toContainEqual(
    expect.objectContaining({ currencyText: 'شيكل', expectedText: '10,000.00', countedText: '9,995.00', varianceText: '-5.00' }));
});
