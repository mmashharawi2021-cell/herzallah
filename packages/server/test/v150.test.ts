/** v1.5: the «المبيعات» screen API (filters, summary, Excel), permanent invoice delete, and the two customer deletes. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import ExcelJS from 'exceljs';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb, type Db } from '../src/db/client';
import { buildApp } from '../src/http/app';
import { BackupManager } from '../src/services/backup';
import { DEFAULT_PINS } from '../src/seed/defaults';
import { seedDemo } from '../src/seed/demo';

let dir: string;
let db: Db;
let sqlite: Database.Database;
let app: FastifyInstance;
const tokens = { owner: '', cashier: '' };
type Role = keyof typeof tokens;
type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
const one = <T>(q: string, ...p: unknown[]) => sqlite.prepare(q).get(...p) as T;
const all = <T>(q: string, ...p: unknown[]) => sqlite.prepare(q).all(...p) as T[];
const call = (role: Role, method: Method, url: string, payload?: object) =>
  app.inject({ method, url, headers: { authorization: `Bearer ${tokens[role]}` }, ...(payload ? { payload } : {}) });
async function ok(role: Role, method: Method, url: string, payload?: object) {
  const res = await call(role, method, url, payload);
  if (res.statusCode !== 200) throw new Error(`${method} ${url} → ${res.statusCode} ${res.body}`);
  return res.json();
}
async function fail(role: Role, method: Method, url: string, payload?: object) {
  const res = await call(role, method, url, payload);
  expect(res.statusCode, res.body).toBeGreaterThanOrEqual(400);
  expect(res.statusCode, res.body).toBeLessThan(500);
  return { status: res.statusCode, ...(res.json().error as { code: string; message: string; actions?: string[] }) };
}

async function start(withBackups = false) {
  app = buildApp(db, withBackups ? { backupManager: new BackupManager(db, sqlite, path.join(dir, 'shop.db')) } : {});
  for (const role of ['owner', 'cashier'] as const) {
    const userId = one<{ id: number }>('SELECT id FROM users WHERE role = ?', role).id;
    tokens[role] = (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { userId, pin: DEFAULT_PINS[role] } })).json().token;
  }
}

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'herzallah-v150-'));
  ({ db, sqlite } = openDb(path.join(dir, 'shop.db')));
  seedDemo(db);
  await start();
  await freshCustomers();
});

afterEach(async () => {
  await app.close();
  sqlite.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const id = (q: string, ...p: unknown[]) => one<{ id: number }>(q, ...p).id;
let made: number[] = [];
const customers = () => made;
async function freshCustomers() {
  made = [];
  for (const [i, tier] of (['retail', 'wholesale', 'retail'] as const).entries()) {
    made.push((await ok('owner', 'POST', '/api/customers', { name: `عميل اختبار ${['أحمد سالم', 'محمود خليل', 'سمير ناصر'][i]}`, priceTier: tier, creditLimit: 100_000_000 })).id);
  }
}
const walkIn = () => id('SELECT id FROM customers WHERE is_walk_in = 1');
const supplier = () => id('SELECT id FROM suppliers ORDER BY id LIMIT 1');
const cash = () => id("SELECT id FROM payment_methods WHERE name = 'نقدي شيكل'");
const userId = (role: Role) => id('SELECT id FROM users WHERE role = ?', role);
const baseUnit = (productId: number) => id('SELECT id FROM product_units WHERE product_id = ? AND factor = 1', productId);
const price = (unitId: number) => one<{ p: number }>('SELECT price_retail AS p FROM product_units WHERE id = ?', unitId).p;
const plain = () => id('SELECT id FROM products WHERE track_expiry = 0 AND active = 1 AND stock_qty >= 20 ORDER BY id LIMIT 1');
const tracked = () => id('SELECT id FROM products WHERE track_expiry = 1 AND active = 1 AND stock_qty >= 10 ORDER BY id LIMIT 1');
const balance = (partyId: number) => one<{ v: number | null }>("SELECT SUM(debit - credit) AS v FROM party_ledger WHERE party_type = 'customer' AND party_id = ?", partyId).v ?? 0;
const stock = (productId: number) => one<{ q: number; v: number }>('SELECT stock_qty AS q, stock_value AS v FROM products WHERE id = ?', productId);
const batchRows = (productId: number) => all<{ id: number; r: number }>('SELECT id, qty_remaining AS r FROM batches WHERE product_id = ? ORDER BY id', productId);
const box = async (methodId: number) =>
  ((await ok('owner', 'GET', '/api/session')).boxes as { methodId: number; expected: number }[]).find((b) => b.methodId === methodId)?.expected ?? 0;

/** Every product: stock = Σ movements; tracked products: Σ batches = max(0, stock); every box (open and closed days) = opening + Σ moves. */
async function reconcile() {
  expect(all(`SELECT p.id FROM products p WHERE p.stock_qty <> COALESCE((SELECT SUM(qty_base) FROM stock_movements m WHERE m.product_id = p.id), 0)`)).toEqual([]);
  const badBatches = all<{ id: number; q: number; b: number }>(`
    SELECT p.id, p.stock_qty AS q, COALESCE((SELECT SUM(qty_remaining) FROM batches b WHERE b.product_id = p.id), 0) AS b
    FROM products p WHERE p.track_expiry = 1`).filter((r) => r.b !== Math.max(0, r.q));
  expect(badBatches).toEqual([]);
  expect(all('SELECT id FROM products WHERE (stock_qty = 0 AND stock_value <> 0) OR (stock_qty > 0 AND stock_value < 0)')).toEqual([]);
  const session = (await ok('owner', 'GET', '/api/session')) as { boxes: { methodId: number; expected: number }[] };
  const open = one<{ id: number }>("SELECT id FROM cash_sessions WHERE status = 'open'").id;
  for (const b of session.boxes) {
    const moved = one<{ v: number | null }>(`SELECT SUM(CASE WHEN direction = 'in' THEN foreign_amount ELSE -foreign_amount END) AS v FROM cash_transactions WHERE session_id = ? AND payment_method_id = ?`, open, b.methodId).v ?? 0;
    const opening = one<{ v: number } | undefined>('SELECT opening_amount AS v FROM session_counts WHERE session_id = ? AND payment_method_id = ?', open, b.methodId)?.v ?? 0;
    expect(b.expected).toBe(opening + moved);
  }
  const closed = all<{ sessionId: number; methodId: number; opening: number; expected: number; counted: number; variance: number }>(`
    SELECT c.session_id AS sessionId, c.payment_method_id AS methodId, c.opening_amount AS opening, c.expected_amount AS expected,
      c.counted_amount AS counted, c.variance FROM session_counts c JOIN cash_sessions s ON s.id = c.session_id WHERE s.status = 'closed'`);
  for (const c of closed) {
    const moved = one<{ v: number | null }>(`SELECT SUM(CASE WHEN direction = 'in' THEN foreign_amount ELSE -foreign_amount END) AS v FROM cash_transactions WHERE session_id = ? AND payment_method_id = ?`, c.sessionId, c.methodId).v ?? 0;
    expect(c.expected).toBe(c.opening + moved);
    expect(c.variance).toBe(c.counted - c.expected);
  }
  // customer balance = Σ ledger, never a ledger row of a customer that no longer exists
  expect(all("SELECT id FROM party_ledger l WHERE party_type = 'customer' AND NOT EXISTS (SELECT 1 FROM customers c WHERE c.id = l.party_id)")).toEqual([]);
  expect(sqlite.pragma('foreign_key_check')).toEqual([]);
}

async function sell(role: Role, input: { customerId: number; lines: { productId: number; qty: number }[]; paid?: number; priceTier?: string; invoiceDiscount?: number }) {
  const lines = input.lines.map((l) => {
    const unitId = baseUnit(l.productId);
    return { productId: l.productId, unitId, qty: l.qty, unitPrice: price(unitId) };
  });
  const draft = await ok(role, 'PUT', '/api/drafts', { customerId: input.customerId, priceTier: input.priceTier ?? 'retail', invoiceDiscount: input.invoiceDiscount ?? 0, lines });
  const payments = input.paid ? [{ methodId: cash(), amount: input.paid }] : [];
  const res = await call(role, 'POST', `/api/drafts/${draft.id}/post`, { payments, ...(role === 'cashier' ? { ownerPin: DEFAULT_PINS.owner } : {}) });
  if (res.statusCode !== 200) throw new Error(`sell → ${res.statusCode} ${res.body}`);
  return res.json() as { id: number; number: number; total: number; invoice: { items: { id: number }[] } };
}

async function closeAndReopen() {
  const session = await ok('owner', 'GET', '/api/session');
  await ok('owner', 'POST', '/api/session/close', { counts: session.boxes.map((b: { methodId: number; expected: number }) => ({ methodId: b.methodId, counted: Math.max(0, b.expected) })) });
  await ok('owner', 'POST', '/api/session/open', {});
}

async function readXlsx(buf: Buffer) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf as unknown as ArrayBuffer);
  const text: string[] = [];
  wb.eachSheet((ws) => ws.eachRow((row) => row.eachCell((c) => text.push(String(c.value ?? '')))));
  return { wb, text: text.join(' | ') };
}

// ------------------------------------------------------------------------------------------------- sales list

describe('«المبيعات»: filters and summary', () => {
  it('filters by status, payment, tier, user, name / number and business-date range; the summary counts posted invoices only', async () => {
    const [c1, c2] = customers() as [number, number];
    const p = plain();
    const unitPrice = price(baseUnit(p));
    const day = one<{ d: string }>("SELECT business_date AS d FROM cash_sessions WHERE status = 'open'").d;
    const summaryBefore = await ok('owner', 'GET', `/api/sales/summary?from=${day}&to=${day}&status=all`);
    const summaryCashier = await ok('owner', 'GET', `/api/sales/summary?from=${day}&to=${day}&userId=${userId('cashier')}`);
    const a = await sell('owner', { customerId: walkIn(), lines: [{ productId: p, qty: 2 }], paid: 2 * unitPrice });
    const b = await sell('owner', { customerId: c1, lines: [{ productId: p, qty: 1 }], priceTier: one<{ t: string }>('SELECT price_tier AS t FROM customers WHERE id = ?', c1).t });
    const c = await sell('cashier', { customerId: c2, lines: [{ productId: p, qty: 3 }], paid: unitPrice, priceTier: one<{ t: string }>('SELECT price_tier AS t FROM customers WHERE id = ?', c2).t });
    const d = await sell('owner', { customerId: walkIn(), lines: [{ productId: p, qty: 1 }], paid: unitPrice });
    await ok('owner', 'POST', `/api/sales/${d.id}/void`, { reason: 'test' });
    const today = one<{ d: string }>("SELECT business_date AS d FROM cash_sessions WHERE status = 'open'").d;
    type Row = { id: number; status: string; onAccount: number; userId: number; tier: string; date: string };
    // the demo data has its own invoices today: compare only this test's invoices (and summaries as a difference)
    const mine = new Set([a.id, b.id, c.id, d.id]);
    const list = async (qs: string) => ((await ok('cashier', 'GET', `/api/sales?${qs}`)) as Row[]).map((r) => r.id).filter((x) => mine.has(x)).sort((x, y) => x - y);

    // legacy calls still work: posted + voided of a calendar day
    const legacy = (await ok('cashier', 'GET', '/api/sales')) as Row[];
    expect(legacy.map((r) => r.id).filter((x) => mine.has(x)).sort()).toEqual([a.id, b.id, c.id, d.id].sort());
    expect(legacy.find((r) => r.id === a.id)?.date).toBe(today);
    expect(await list(`from=${today}&to=${today}&status=posted`)).toEqual([a.id, b.id, c.id]);
    expect(await list(`from=${today}&to=${today}&status=voided`)).toEqual([d.id]);
    expect(await list(`from=${today}&to=${today}&status=all`)).toEqual([a.id, b.id, c.id, d.id]);
    expect(await list(`from=${today}&to=${today}&status=posted&paymentStatus=credit`)).toEqual([b.id, c.id]);
    expect(await list(`from=${today}&to=${today}&status=posted&paymentStatus=paid`)).toEqual([a.id]);
    expect(await list(`from=${today}&to=${today}&userId=${userId('cashier')}`)).toEqual([c.id]);
    const tierOfB = one<{ t: string }>('SELECT price_tier AS t FROM sales_invoices WHERE id = ?', b.id).t;
    expect(await list(`from=${today}&to=${today}&priceTier=${tierOfB}`)).toContain(b.id);
    for (const r of (await ok('cashier', 'GET', `/api/sales?from=${today}&to=${today}&priceTier=${tierOfB}`)) as Row[]) expect(r.tier).toBe(tierOfB);
    // name tokens (any order), invoice number (any date)
    const name = one<{ n: string }>('SELECT name AS n FROM customers WHERE id = ?', c2).n;
    const tokens = name.split(/\s+/).reverse().join(' ');
    expect(await list(`from=${today}&to=${today}&q=${encodeURIComponent(tokens)}`)).toEqual([c.id]);
    expect(await list(`from=2000-01-01&to=2000-01-02&q=${b.number}`)).toEqual([b.id]);
    // a range that does not include today is empty
    expect(await ok('cashier', 'GET', '/api/sales?from=2000-01-01&to=2000-01-31')).toEqual([]);

    const s = await ok('cashier', 'GET', `/api/sales/summary?from=${today}&to=${today}&status=all`);
    const diff = Object.fromEntries(Object.entries(s as Record<string, number>).map(([k, v]) => [k, v - (summaryBefore as Record<string, number>)[k]!]));
    expect(diff).toEqual({ count: 3, voided: 1, total: a.total + b.total + c.total, paid: 2 * unitPrice + unitPrice, onAccount: b.total + c.total - unitPrice, returnsTotal: 0, remaining: b.total + c.total - unitPrice });
    // a filter that matches only this test: exact summary
    expect(await ok('cashier', 'GET', `/api/sales/summary?from=${today}&to=${today}&userId=${userId('cashier')}`)).toMatchObject({ count: 1 + (summaryCashier as { count: number }).count, onAccount: c.total - unitPrice + (summaryCashier as { onAccount: number }).onAccount });
    // the summary and the list never carry cost / profit
    expect(JSON.stringify(s) + JSON.stringify(legacy)).not.toMatch(/cogs|cost|profit|value/i);
    await fail('cashier', 'GET', '/api/sales?status=bad');
    await fail('cashier', 'GET', '/api/sales?from=2026-02-30');
  });
});

// ------------------------------------------------------------------------------------------------- Excel

describe('sales invoice Excel', () => {
  it('GET /api/sales/:id.xlsx is the printed invoice (lines, totals, payments, returns) without cost for owner and cashier', async () => {
    const p = plain();
    const unitPrice = price(baseUnit(p));
    const sale = await sell('owner', { customerId: customers()[0]!, lines: [{ productId: p, qty: 3 }], paid: unitPrice });
    await ok('owner', 'POST', '/api/returns', { invoiceId: sale.id, lines: [{ invoiceItemId: sale.invoice.items[0]!.id, qty: 1 }], refund: { type: 'account' } });
    const productName = one<{ n: string }>('SELECT name AS n FROM products WHERE id = ?', p).n;
    for (const role of ['owner', 'cashier'] as const) {
      const res = await call(role, 'GET', `/api/sales/${sale.id}.xlsx`);
      expect(res.statusCode, res.body).toBe(200);
      expect(res.headers['content-type']).toContain('spreadsheetml');
      expect(res.headers['content-disposition']).toContain(`sale-${sale.number}.xlsx`);
      const { wb, text } = await readXlsx(res.rawPayload);
      expect(wb.worksheets[0]!.views[0]?.rightToLeft).toBe(true);
      expect(text).toContain(`فاتورة مبيعات رقم ${sale.number}`);
      expect(text).toContain(productName);
      expect(text).toContain('المرتجعات');
      expect(text).toContain(String(sale.total / 100));
      expect(text).not.toMatch(/تكلفة|ربح|cogs|cost/i);
      const cogs = one<{ c: number }>('SELECT cogs AS c FROM sales_invoice_items WHERE invoice_id = ?', sale.id).c;
      if (cogs !== sale.total) expect(text).not.toContain(`| ${cogs / 100} |`);
    }
    expect((await call('owner', 'GET', '/api/sales/999999.xlsx')).statusCode).toBe(400);
  });

  it('GET /api/sales.xlsx exports the filtered list with the summary', async () => {
    const p = plain();
    const paidSale = await sell('owner', { customerId: walkIn(), lines: [{ productId: p, qty: 1 }], paid: price(baseUnit(p)) });
    const credit = await sell('cashier', { customerId: customers()[0]!, lines: [{ productId: p, qty: 2 }] });
    const today = one<{ d: string }>("SELECT business_date AS d FROM cash_sessions WHERE status = 'open'").d;
    const res = await call('cashier', 'GET', `/api/sales.xlsx?from=${today}&to=${today}&status=posted&paymentStatus=credit`);
    expect(res.statusCode, res.body).toBe(200);
    const { wb, text } = await readXlsx(res.rawPayload);
    const ws = wb.worksheets[0]!;
    expect(ws.views[0]?.rightToLeft).toBe(true);
    expect(ws.getRow(3).getCell(1).value).toBe('رقم الفاتورة');
    const numbers: string[] = [];
    ws.eachRow((row, n) => { if (n > 3) numbers.push(String(row.getCell(1).value ?? '')); });
    expect(numbers).toContain(String(credit.number));
    expect(numbers).not.toContain(String(paidSale.number));
    expect(text).toContain('الآجل');
    expect(text).not.toMatch(/تكلفة|ربح/);
  });
});

// ------------------------------------------------------------------------------------------------- permanent invoice delete

describe('permanent invoice delete', () => {
  it('owner + PIN only; with returns only after confirmation; stock, batches, ledger and boxes go back exactly', async () => {
    const cust = customers()[0]!;
    const p = plain();
    const t = tracked();
    const before = { p: stock(p), t: stock(t), tb: batchRows(t), bal: balance(cust), box: await box(cash()) };
    const unitPrice = price(baseUnit(p));
    const sale = await sell('owner', { customerId: cust, lines: [{ productId: p, qty: 4 }, { productId: t, qty: 6 }], paid: unitPrice + 37, invoiceDiscount: 13 });
    const tItem = one<{ id: number }>('SELECT id FROM sales_invoice_items WHERE invoice_id = ? AND product_id = ?', sale.id, t).id;
    await ok('owner', 'POST', '/api/returns', { invoiceId: sale.id, lines: [{ invoiceItemId: tItem, qty: 2 }], refund: { type: 'cash', methodId: cash() }, allowNegativeBox: true, ownerPin: DEFAULT_PINS.owner });
    expect(stock(t).q).toBe(before.t.q - 4);

    // cashier: never; owner: PIN required and checked
    expect((await call('cashier', 'POST', `/api/sales/${sale.id}/delete`, { ownerPin: DEFAULT_PINS.owner, includeReturns: true })).statusCode).toBe(403);
    expect((await fail('owner', 'POST', `/api/sales/${sale.id}/delete`, { includeReturns: true })).code).toBe('auth.pin_required');
    expect((await fail('owner', 'POST', `/api/sales/${sale.id}/delete`, { ownerPin: '9999', includeReturns: true })).code).toBe('auth.wrong_pin');
    expect(await ok('owner', 'GET', `/api/sales/${sale.id}/delete-preview`)).toMatchObject({ number: sale.number, versions: 1, returns: 1 });
    // returns exist: refused until confirmed
    expect((await fail('owner', 'POST', `/api/sales/${sale.id}/delete`, { ownerPin: DEFAULT_PINS.owner })).code).toBe('invoice.has_returns_delete');
    expect(one<{ n: number }>('SELECT COUNT(*) AS n FROM sales_invoices WHERE id = ?', sale.id).n).toBe(1);

    const res = await ok('owner', 'POST', `/api/sales/${sale.id}/delete`, { ownerPin: DEFAULT_PINS.owner, includeReturns: true, reason: 'خطأ إدخال' });
    expect(res).toMatchObject({ invoices: 1, returns: 1 });
    expect(stock(p)).toEqual(before.p);
    expect(stock(t)).toEqual(before.t);
    expect(batchRows(t)).toEqual(before.tb);
    expect(balance(cust)).toBe(before.bal);
    expect(await box(cash())).toBe(before.box);
    for (const [q, n] of [
      ['SELECT COUNT(*) AS n FROM sales_invoices WHERE id = ?', sale.id], ['SELECT COUNT(*) AS n FROM sales_returns WHERE invoice_id IS NULL AND customer_id = ? AND total < 0', cust],
      ["SELECT COUNT(*) AS n FROM stock_movements WHERE ref_type = 'sale' AND ref_id = ?", sale.id], ["SELECT COUNT(*) AS n FROM cash_transactions WHERE doc_type = 'sale' AND doc_id = ?", sale.id],
      ["SELECT COUNT(*) AS n FROM party_ledger WHERE doc_type IN ('sale', 'sale_payment') AND doc_id = ?", sale.id],
    ] as const) expect(one<{ n: number }>(q, n).n).toBe(0);
    const audit = one<{ a: string; by: number; after: string }>("SELECT action AS a, approved_by_user_id AS by, after FROM audit_log WHERE action = 'invoice.delete'");
    expect(audit.by).toBe(userId('owner'));
    expect(JSON.parse(audit.after)).toMatchObject({ invoiceNumbers: [sale.number], reason: 'خطأ إدخال' });
    await reconcile();
  });

  it('deletes every version of an edited invoice and a voided invoice nets to nothing', async () => {
    const cust = customers()[1]!;
    const p = plain();
    const before = { p: stock(p), bal: balance(cust), box: await box(cash()) };
    const unitPrice = price(baseUnit(p));
    const sale = await sell('owner', { customerId: cust, lines: [{ productId: p, qty: 2 }], paid: unitPrice });
    const draft = await ok('owner', 'POST', `/api/sales/${sale.id}/edit`, {});
    await ok('owner', 'PUT', '/api/drafts', { id: draft.id, customerId: cust, priceTier: draft.priceTier, invoiceDiscount: 0, lines: [{ productId: p, unitId: baseUnit(p), qty: 5, unitPrice }] });
    const posted = await ok('owner', 'POST', `/api/drafts/${draft.id}/post`, { payments: [{ methodId: cash(), amount: 2 * unitPrice }] });
    expect(one<{ n: number }>('SELECT COUNT(*) AS n FROM sales_invoices WHERE number = ?', sale.number).n).toBe(2);
    // a void left on the same day, then the current version is deleted: both versions go
    await ok('owner', 'POST', `/api/sales/${posted.id}/delete`, { ownerPin: DEFAULT_PINS.owner });
    expect(one<{ n: number }>('SELECT COUNT(*) AS n FROM sales_invoices WHERE number = ?', sale.number).n).toBe(0);
    expect(stock(p)).toEqual(before.p);
    expect(balance(cust)).toBe(before.bal);
    expect(await box(cash())).toBe(before.box);

    const v = await sell('owner', { customerId: walkIn(), lines: [{ productId: p, qty: 1 }], paid: unitPrice });
    await ok('owner', 'POST', `/api/sales/${v.id}/void`, {});
    await ok('owner', 'POST', `/api/sales/${v.id}/delete`, { ownerPin: DEFAULT_PINS.owner });
    expect(stock(p)).toEqual(before.p);
    expect(await box(cash())).toBe(before.box);
    await reconcile();
  });

  it('a sale from a closed day: the closed day keeps its count, its expected amount and variance are recomputed', async () => {
    const p = plain();
    const unitPrice = price(baseUnit(p));
    const sale = await sell('owner', { customerId: walkIn(), lines: [{ productId: p, qty: 1 }], paid: unitPrice });
    const closedId = one<{ id: number }>("SELECT id FROM cash_sessions WHERE status = 'open'").id;
    await closeAndReopen();
    const row = () => one<{ e: number; c: number; v: number }>('SELECT expected_amount AS e, counted_amount AS c, variance AS v FROM session_counts WHERE session_id = ? AND payment_method_id = ?', closedId, cash());
    const was = row();
    expect(was.v).toBe(0);
    await ok('owner', 'POST', `/api/sales/${sale.id}/delete`, { ownerPin: DEFAULT_PINS.owner });
    expect(row()).toEqual({ e: was.e - unitPrice, c: was.c, v: unitPrice });
    await reconcile();
  });

  it('takes a local safety copy first when a backup manager is attached (not for a wrong PIN)', async () => {
    await app.close();
    await start(true);
    const p = plain();
    const sale = await sell('owner', { customerId: walkIn(), lines: [{ productId: p, qty: 1 }], paid: price(baseUnit(p)) });
    const copies = () => all<{ path: string }>("SELECT path FROM backups WHERE kind = 'local' AND status = 'ok'").filter((b) => path.basename(b.path).startsWith('before-invoice-delete')).length;
    await fail('owner', 'POST', `/api/sales/${sale.id}/delete`, { ownerPin: '0000' });
    expect(copies()).toBe(0);
    const res = await ok('owner', 'POST', `/api/sales/${sale.id}/delete`, { ownerPin: DEFAULT_PINS.owner });
    expect(res.backupError).toBeUndefined();
    expect(copies()).toBe(1);
  });
});

// ------------------------------------------------------------------------------------------------- customer delete

describe('customer delete: keep documents / remove everything', () => {
  it('migration 0006 adds customers.deleted_at (nullable) and nothing else', () => {
    const cols = all<{ name: string; notnull: number; dflt_value: unknown }>("SELECT name, \"notnull\", dflt_value FROM pragma_table_info('customers')");
    expect(cols.find((c) => c.name === 'deleted_at')).toEqual({ name: 'deleted_at', notnull: 0, dflt_value: null });
    expect(one<{ n: number }>('SELECT COUNT(*) AS n FROM __drizzle_migrations').n).toBeGreaterThanOrEqual(8);
    expect(one<{ n: number }>('SELECT COUNT(*) AS n FROM customers WHERE deleted_at IS NOT NULL').n).toBe(0);
  });

  it('preview: a clean customer is deleted directly; the walk-in customer never', async () => {
    const fresh = (await ok('owner', 'POST', '/api/customers', { name: 'عميل للحذف المباشر' })).id as number;
    expect(await ok('owner', 'GET', `/api/customers/${fresh}/delete-preview`)).toMatchObject({ clean: true, invoices: 0, balance: 0 });
    await ok('owner', 'DELETE', `/api/customers/${fresh}`);
    expect((await call('cashier', 'GET', `/api/customers/${customers()[0]}/delete-preview`)).statusCode).toBe(403);
    expect((await fail('owner', 'POST', `/api/customers/${walkIn()}/archive`, {})).code).toBe('customer.walk_in');
    expect((await fail('owner', 'POST', `/api/customers/${walkIn()}/purge`, { ownerPin: DEFAULT_PINS.owner, confirm: true })).code).toBe('customer.walk_in');
  });

  it('«keep its documents»: hidden from every list, cannot buy, invoices / balances / reports untouched', async () => {
    const cust = customers()[0]!;
    const p = plain();
    const sale = await sell('owner', { customerId: cust, lines: [{ productId: p, qty: 2 }] });
    const snapshot = () => ({
      ledger: all('SELECT * FROM party_ledger ORDER BY id'), cash: all('SELECT * FROM cash_transactions ORDER BY id'),
      stock: all('SELECT id, stock_qty, stock_value FROM products ORDER BY id'), moves: all('SELECT * FROM stock_movements ORDER BY id'),
      invoices: all("SELECT id, status, total FROM sales_invoices WHERE status IN ('posted', 'voided') ORDER BY id"),
    });
    const before = snapshot();
    const preview = await ok('owner', 'GET', `/api/customers/${cust}/delete-preview`);
    expect(preview).toMatchObject({ clean: false, invoices: 1 });
    expect(preview.balance).toBe(balance(cust));
    expect((await call('cashier', 'POST', `/api/customers/${cust}/archive`, { confirmBalance: true })).statusCode).toBe(403);
    // non-zero balance: explicit confirmation
    expect((await fail('owner', 'POST', `/api/customers/${cust}/archive`, {})).code).toBe('customer.has_balance');
    // an open draft of this customer is dropped with it
    await ok('cashier', 'PUT', '/api/drafts', { customerId: cust, priceTier: 'retail', invoiceDiscount: 0, lines: [{ productId: p, unitId: baseUnit(p), qty: 1, unitPrice: price(baseUnit(p)) }] });
    await ok('owner', 'POST', `/api/customers/${cust}/archive`, { confirmBalance: true });
    expect(snapshot()).toEqual(before);
    for (const role of ['owner', 'cashier'] as const) {
      expect(((await ok(role, 'GET', '/api/customers?includeInactive=true')) as { id: number }[]).map((c) => c.id)).not.toContain(cust);
    }
    expect(one<{ n: number }>("SELECT COUNT(*) AS n FROM sales_invoices WHERE customer_id = ? AND status IN ('draft', 'held')", cust).n).toBe(0);
    // cannot buy, cannot be edited / re-activated
    const draft = await ok('owner', 'PUT', '/api/drafts', { customerId: cust, priceTier: 'retail', invoiceDiscount: 0, lines: [{ productId: p, unitId: baseUnit(p), qty: 1, unitPrice: price(baseUnit(p)) }] });
    expect((await fail('owner', 'POST', `/api/drafts/${draft.id}/post`, { payments: [] })).code).toBe('customer.deleted');
    expect((await fail('owner', 'POST', `/api/customers/${cust}/active`, { active: true })).code).toBe('customer.deleted');
    // history still shows the name; statement and the debt report still have the balance
    expect((await ok('owner', 'GET', `/api/sales/${sale.id}`)).customer.id).toBe(cust);
    const st = await ok('owner', 'GET', `/api/customers/${cust}/statement`);
    expect(JSON.stringify(st)).toContain(one<{ n: string }>('SELECT name AS n FROM customers WHERE id = ?', cust).n);
    expect(one<{ a: string }>("SELECT action AS a FROM audit_log WHERE action = 'customer.archive' AND entity_id = ?", cust).a).toBe('customer.archive');
    await reconcile();
  });

  it('«remove everything»: invoices, returns, receipts, ledger, cash and stock of the customer go; stock, batches and boxes reconcile', async () => {
    const cust = customers()[1]!;
    const other = customers()[2]!;
    const p = plain();
    const t = tracked();
    const unitPrice = price(baseUnit(p));
    const before = { p: stock(p), t: stock(t), tb: batchRows(t), box: await box(cash()), other: balance(other) };
    // a sale on a day that gets closed, then more activity on the new day
    const s1 = await sell('owner', { customerId: cust, lines: [{ productId: t, qty: 3 }], paid: unitPrice });
    await closeAndReopen();
    const s2 = await sell('cashier', { customerId: cust, lines: [{ productId: p, qty: 5 }, { productId: t, qty: 2 }] });
    const t2 = one<{ id: number }>('SELECT id FROM sales_invoice_items WHERE invoice_id = ? AND product_id = ?', s2.id, t).id;
    await ok('owner', 'POST', '/api/returns', { invoiceId: s2.id, lines: [{ invoiceItemId: t2, qty: 1 }], refund: { type: 'account' } });
    await ok('owner', 'POST', '/api/returns', { invoiceId: s1.id, lines: [{ invoiceItemId: s1.invoice.items[0]!.id, qty: 1, toDamaged: true }], refund: { type: 'cash', methodId: cash() }, allowNegativeBox: true, ownerPin: DEFAULT_PINS.owner });
    const rc = await ok('owner', 'POST', '/api/vouchers/receipt', { customerId: cust, payments: [{ methodId: cash(), amount: 500 }] });
    const rc2 = await ok('owner', 'POST', '/api/vouchers/receipt', { customerId: cust, payments: [{ methodId: cash(), amount: 300 }] });
    await ok('owner', 'POST', `/api/vouchers/${rc2.id}/void`, { allowNegativeBox: true });
    // another customer's sale stays exactly as it is
    const keep = await sell('owner', { customerId: other, lines: [{ productId: p, qty: 1 }] });
    const otherAfterSale = balance(other);
    expect(otherAfterSale).toBe(before.other + keep.total);
    expect(rc.id).toBeGreaterThan(0);

    const preview = await ok('owner', 'GET', `/api/customers/${cust}/delete-preview`);
    expect(preview).toMatchObject({ invoices: 2, returns: 2, receipts: 2, clearings: 0 });
    expect((await call('cashier', 'POST', `/api/customers/${cust}/purge`, { ownerPin: DEFAULT_PINS.owner, confirm: true })).statusCode).toBe(403);
    expect((await fail('owner', 'POST', `/api/customers/${cust}/purge`, { ownerPin: DEFAULT_PINS.owner })).code).toBe('validation');
    expect((await fail('owner', 'POST', `/api/customers/${cust}/purge`, { ownerPin: '0000', confirm: true })).code).toBe('auth.wrong_pin');

    const res = await ok('owner', 'POST', `/api/customers/${cust}/purge`, { ownerPin: DEFAULT_PINS.owner, confirm: true });
    expect(res).toMatchObject({ invoices: 2, returns: 2, receipts: 2 });
    expect(one<{ n: number }>('SELECT COUNT(*) AS n FROM customers WHERE id = ?', cust).n).toBe(0);
    for (const table of ['sales_invoices', 'sales_returns']) expect(one<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE customer_id = ?`, cust).n).toBe(0);
    expect(one<{ n: number }>("SELECT COUNT(*) AS n FROM vouchers WHERE party_type = 'customer' AND party_id = ?", cust).n).toBe(0);
    expect(one<{ n: number }>("SELECT COUNT(*) AS n FROM party_ledger WHERE party_type = 'customer' AND party_id = ?", cust).n).toBe(0);
    // the other customer's sale is the only thing left: stock = before − that sale, boxes = before
    expect(stock(p).q).toBe(before.p.q - 1);
    expect(stock(t)).toEqual(before.t);
    expect(batchRows(t).reduce((a, b) => a + b.r, 0)).toBe(before.tb.reduce((a, b) => a + b.r, 0));
    expect(balance(other)).toBe(otherAfterSale);
    // today: nothing of this customer is left in the box (it holds its opening only); the closed day now shows its cash sale as surplus
    const openingToday = one<{ v: number }>("SELECT opening_amount AS v FROM session_counts c JOIN cash_sessions s ON s.id = c.session_id WHERE s.status = 'open' AND c.payment_method_id = ?", cash()).v;
    expect(await box(cash())).toBe(openingToday);
    expect(one<{ v: number }>("SELECT variance AS v FROM session_counts c JOIN cash_sessions s ON s.id = c.session_id WHERE s.status = 'closed' AND c.payment_method_id = ? ORDER BY c.session_id DESC LIMIT 1", cash()).v).toBe(unitPrice);
    const audit = JSON.parse(one<{ after: string }>("SELECT after FROM audit_log WHERE action = 'customer.purge' AND entity_id = ?", cust).after);
    expect(audit).toMatchObject({ invoices: 2, returns: 2, receipts: 2 });
    await reconcile();
  });

  it('«remove everything» is refused while a clearing voucher links the customer to a supplier', async () => {
    const cust = customers()[0]!;
    await sell('owner', { customerId: cust, lines: [{ productId: plain(), qty: 1 }] });
    await ok('owner', 'POST', '/api/vouchers/clearing', { customerId: cust, supplierId: supplier(), amount: 100 });
    const before = all('SELECT * FROM party_ledger ORDER BY id');
    const err = await fail('owner', 'POST', `/api/customers/${cust}/purge`, { ownerPin: DEFAULT_PINS.owner, confirm: true });
    expect(err.code).toBe('customer.has_clearing');
    expect(err.message).toContain('سند مقاصة');
    expect(all('SELECT * FROM party_ledger ORDER BY id')).toEqual(before);
    // keeping the documents is still possible
    await ok('owner', 'POST', `/api/customers/${cust}/archive`, { confirmBalance: true });
    await reconcile();
  });
});
