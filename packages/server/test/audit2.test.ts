/** Audit phase 2: business rules, stock, boxes and validation (items 2.1 – 2.13 of .claude/audit-todo.md). */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb, type Db } from '../src/db/client';
import { buildApp } from '../src/http/app';
import { addDays, today } from '../src/services/context';
import { DEFAULT_PINS, DEFAULT_SETTINGS } from '../src/seed/defaults';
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

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'herzallah-audit2-'));
  ({ db, sqlite } = openDb(path.join(dir, 'shop.db')));
  seedDemo(db);
  app = buildApp(db);
  for (const role of ['owner', 'cashier'] as const) {
    const userId = one<{ id: number }>('SELECT id FROM users WHERE role = ?', role).id;
    tokens[role] = (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { userId, pin: DEFAULT_PINS[role] } })).json().token;
  }
});

afterEach(async () => {
  await app.close();
  sqlite.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const id = (q: string, ...p: unknown[]) => one<{ id: number }>(q, ...p).id;
const supplier = () => id('SELECT id FROM suppliers ORDER BY id LIMIT 1');
const customer = () => id('SELECT id FROM customers WHERE is_walk_in = 0 ORDER BY id LIMIT 1');
const walkIn = () => id('SELECT id FROM customers WHERE is_walk_in = 1');
const method = (name: string) => id('SELECT id FROM payment_methods WHERE name = ?', name);
const cash = () => method('نقدي شيكل');
const baseUnit = (productId: number) => id('SELECT id FROM product_units WHERE product_id = ? AND factor = 1', productId);
const plainProduct = () => one<{ id: number; qty: number }>('SELECT id, stock_qty AS qty FROM products WHERE track_expiry = 0 AND active = 1 AND stock_qty >= 12 ORDER BY id LIMIT 1');
const balance = (type: 'customer' | 'supplier', partyId: number) =>
  one<{ v: number | null }>('SELECT SUM(debit - credit) AS v FROM party_ledger WHERE party_type = ? AND party_id = ?', type, partyId).v ?? 0;
const box = async (methodId: number) =>
  ((await ok('owner', 'GET', '/api/session')).boxes as { methodId: number; expected: number }[]).find((b) => b.methodId === methodId)?.expected;
const sqlBox = (methodId: number) => one<{ v: number }>(`
  SELECT COALESCE((SELECT opening_amount FROM session_counts WHERE session_id = s.id AND payment_method_id = ${methodId}), 0)
    + COALESCE((SELECT SUM(CASE WHEN direction = 'in' THEN foreign_amount ELSE -foreign_amount END) FROM cash_transactions
                WHERE session_id = s.id AND payment_method_id = ${methodId}), 0) AS v
  FROM cash_sessions s WHERE s.status = 'open'`).v;
const batchSum = (productId: number) => one<{ v: number | null }>('SELECT SUM(qty_remaining) AS v FROM batches WHERE product_id = ?', productId).v ?? 0;
const stockQty = (productId: number) => one<{ q: number }>('SELECT stock_qty AS q FROM products WHERE id = ?', productId).q;

/** Every product: stock = Σ movements; expiry-tracked products: Σ batches = max(0, stock); every box = opening + Σ moves. */
async function reconcile() {
  const bad = all<{ id: number }>(`SELECT p.id FROM products p WHERE p.stock_qty <> COALESCE((SELECT SUM(qty_base) FROM stock_movements m WHERE m.product_id = p.id), 0)`);
  expect(bad).toEqual([]);
  const badBatches = all<{ id: number; q: number; b: number }>(`
    SELECT p.id, p.stock_qty AS q, COALESCE((SELECT SUM(qty_remaining) FROM batches b WHERE b.product_id = p.id), 0) AS b
    FROM products p WHERE p.track_expiry = 1`).filter((r) => r.b !== Math.max(0, r.q));
  expect(badBatches).toEqual([]);
  const session = (await ok('owner', 'GET', '/api/session')) as { boxes: { methodId: number; expected: number }[] };
  for (const b of session.boxes) expect(b.expected).toBe(sqlBox(b.methodId));
  const methodsWithMoves = all<{ m: number }>(`SELECT DISTINCT payment_method_id AS m FROM cash_transactions t JOIN cash_sessions s ON s.id = t.session_id AND s.status = 'open'`);
  for (const { m } of methodsWithMoves) expect(session.boxes.map((b) => b.methodId)).toContain(m);
}

/** A sale through the POS draft → post flow. */
async function sell(role: Role, input: { customerId: number; lines: { productId: number; unitId: number; qty: number; unitPrice: number; discount?: number }[]; invoiceDiscount?: number; payments?: { methodId: number; amount: number }[]; ownerPin?: string; allowNegativeStock?: boolean; priceTier?: string }) {
  const draft = await ok(role, 'PUT', '/api/drafts', { customerId: input.customerId, priceTier: input.priceTier ?? 'retail', invoiceDiscount: input.invoiceDiscount ?? 0, lines: input.lines });
  return call(role, 'POST', `/api/drafts/${draft.id}/post`, { payments: input.payments ?? [], ownerPin: input.ownerPin, allowNegativeStock: input.allowNegativeStock });
}
const price = (unitId: number) => one<{ p: number }>('SELECT price_retail AS p FROM product_units WHERE id = ?', unitId).p;

async function newProduct(name: string, extra: Record<string, unknown> = {}) {
  return (await ok('owner', 'POST', '/api/products', { name, units: [{ name: 'حبة', factor: 1, priceRetail: 1000, priceWholesale: 900, priceSuperWholesale: 800 }], ...extra })).productId as number;
}
async function putProduct(productId: number, changes: Record<string, unknown>) {
  const d = await ok('owner', 'GET', `/api/products/${productId}`);
  return call('owner', 'PUT', `/api/products/${productId}`, {
    name: d.name, code: d.code, categoryId: d.categoryId ?? null, minStockBase: d.minStockBase ?? 0, trackExpiry: !!d.trackExpiry,
    units: d.units.map((u: Record<string, unknown>) => ({
      id: u.id, name: u.name, factor: u.factor, priceRetail: u.priceRetail, priceWholesale: u.priceWholesale, priceSuperWholesale: u.priceSuperWholesale,
      barcodes: u.barcodes ?? [], isDefaultSale: u.isDefaultSale, isDefaultPurchase: u.isDefaultPurchase,
    })),
    ...changes,
  });
}

// ---------------------------------------------------------------------------------------------------------------- 2.1
describe('2.1 credit sales switched off', () => {
  it('a cashier credit sale needs the owner PIN when «السماح بالبيع الآجل» is off; the owner sells on credit freely', async () => {
    await ok('owner', 'PUT', '/api/settings/security', { permissions: { ...(DEFAULT_SETTINGS.permissions as object), cashierCanSellOnCredit: false }, alerts: DEFAULT_SETTINGS.alerts });
    const p = plainProduct();
    const unit = baseUnit(p.id);
    const line = { productId: p.id, unitId: unit, qty: 1, unitPrice: price(unit) };
    const before = balance('customer', customer());
    const denied = await sell('cashier', { customerId: customer(), lines: [line] });
    expect(denied.statusCode).toBe(403);
    expect(denied.json().error.actions).toContain('credit.not_allowed');
    expect(balance('customer', customer())).toBe(before);
    const approved = await sell('cashier', { customerId: customer(), lines: [line], ownerPin: DEFAULT_PINS.owner });
    expect(approved.statusCode, approved.body).toBe(200);
    expect(balance('customer', customer())).toBe(before + price(unit));
    expect((await sell('owner', { customerId: customer(), lines: [line] })).statusCode).toBe(200);
    // paid in full: no PIN even with credit off
    expect((await sell('cashier', { customerId: customer(), lines: [line], payments: [{ methodId: cash(), amount: price(unit) }] })).statusCode).toBe(200);
    await reconcile();
  });
});

// ---------------------------------------------------------------------------------------------------------------- 2.2
describe('2.2 deleting a product / category that appears in a stock count', () => {
  it('uncounted lines and cancelled counts do not block; a counted line in an open or approved count does', async () => {
    const a = await newProduct('صنف للحذف أ');
    const session = (await ok('owner', 'POST', '/api/stock-counts', {})).id;
    // loaded into the count but never counted → deletable
    expect((await call('owner', 'DELETE', `/api/products/${a}`)).statusCode).toBe(200);
    expect(one<{ n: number }>('SELECT COUNT(*) AS n FROM stock_count_lines WHERE product_id = ?', a).n).toBe(0);

    const b = await newProduct('صنف للحذف ب');
    await ok('owner', 'PUT', `/api/stock-counts/${session}/lines/${b}`, { countedBase: 0 });
    const blocked = await fail('owner', 'DELETE', `/api/products/${b}`);
    expect(blocked.code).toBe('product.in_count');
    expect(blocked.message).toMatch(/جرد/);
    await ok('owner', 'POST', `/api/stock-counts/${session}/cancel`, {});
    expect((await call('owner', 'DELETE', `/api/products/${b}`)).statusCode).toBe(200);
    expect(one<{ n: number }>('SELECT COUNT(*) AS n FROM stock_count_sessions WHERE id = ?', session).n).toBe(1); // history kept
  });

  it('a category used by a count is deleted unless that count has counted lines', async () => {
    const cat = (await ok('owner', 'POST', '/api/categories', { name: 'تصنيف للجرد' })).id;
    const p = await newProduct('صنف في التصنيف', { categoryId: cat });
    const s1 = (await ok('owner', 'POST', '/api/stock-counts', { categoryId: cat })).id;
    await ok('owner', 'PUT', `/api/stock-counts/${s1}/lines/${p}`, { countedBase: 0 });
    expect((await putProduct(p, { categoryId: null })).statusCode).toBe(200); // the category is now empty
    expect((await fail('owner', 'DELETE', `/api/categories/${cat}`)).code).toBe('category.in_count');
    await ok('owner', 'POST', `/api/stock-counts/${s1}/cancel`, {});
    expect((await call('owner', 'DELETE', `/api/categories/${cat}`)).statusCode).toBe(200);
    expect(one<{ c: number | null; t: string }>('SELECT category_id AS c, title AS t FROM stock_count_sessions WHERE id = ?', s1)).toMatchObject({ c: null });
  });
});

// ---------------------------------------------------------------------------------------------------------------- 2.3
describe('2.3 payment method re-activated during an open day', () => {
  it('appears in the day close with its movements', async () => {
    const jawwal = method('جوال باي');
    await ok('owner', 'PATCH', `/api/settings/payment-methods/${jawwal}`, { name: 'جوال باي', active: false, sort: 6 });
    const session = await ok('owner', 'GET', '/api/session');
    await ok('owner', 'POST', '/api/session/close', { counts: session.boxes.map((b: { methodId: number; expected: number }) => ({ methodId: b.methodId, counted: Math.max(0, b.expected) })) });
    await ok('owner', 'POST', '/api/session/open', {});
    await ok('owner', 'PATCH', `/api/settings/payment-methods/${jawwal}`, { name: 'جوال باي', active: true, sort: 6 });
    await ok('owner', 'POST', '/api/vouchers/receipt', { customerId: customer(), payments: [{ methodId: jawwal, amount: 12345 }] });
    expect(await box(jawwal)).toBe(12345);
    await reconcile();
  });
});

// ---------------------------------------------------------------------------------------------------------------- 2.4
describe('2.4 huge amounts and quantities are refused cleanly (400, never 500 or unsafe integers)', () => {
  it('purchase, draft, count, receipt and clearing', async () => {
    const p = plainProduct();
    const unit = baseUnit(p.id);
    await fail('owner', 'POST', '/api/purchases', { supplierId: supplier(), lines: [{ productId: p.id, unitId: unit, qty: 1_000_000, unitCost: 99_999_999_999 }] });
    await fail('owner', 'POST', '/api/purchases', { supplierId: supplier(), lines: [1, 2].map(() => ({ productId: p.id, unitId: unit, qty: 1, unitCost: 9_000_000_000_000_000 })) });
    await fail('owner', 'PUT', '/api/drafts', { customerId: walkIn(), priceTier: 'retail', lines: [1, 2].map(() => ({ productId: p.id, unitId: unit, qty: 1, unitPrice: 9_007_199_254_740_000 })) });
    await fail('owner', 'PUT', '/api/drafts', { customerId: walkIn(), priceTier: 'retail', lines: [{ productId: p.id, unitId: unit, qty: 1_000_000, unitPrice: 99_999_999_999 }] });
    await fail('owner', 'POST', '/api/stock/count', { lines: [{ productId: p.id, parts: [{ unitId: unit, qty: 9e15 }] }] });
    await fail('owner', 'POST', '/api/vouchers/receipt', { customerId: customer(), payments: [1, 2].map(() => ({ methodId: cash(), amount: Number.MAX_SAFE_INTEGER })) });
    await fail('owner', 'POST', '/api/vouchers/clearing', { customerId: customer(), supplierId: supplier(), amount: Number.MAX_SAFE_INTEGER });
    expect(one<{ n: number }>('SELECT COUNT(*) AS n FROM purchase_invoices WHERE total > 100000000000').n).toBe(0);
    expect(one<{ n: number }>('SELECT COUNT(*) AS n FROM vouchers WHERE amount_ils > 100000000000').n).toBe(0);
    expect(one<{ n: number }>('SELECT COUNT(*) AS n FROM clearing_vouchers WHERE amount > 100000000000').n).toBe(0);
    await reconcile();
  });

  it('a shared-math overflow inside a service becomes a 400 with an Arabic message', async () => {
    const p = plainProduct();
    const unit = baseUnit(p.id);
    // 500 lines × 99,999,999,999 → the sum passes 2^53
    const res = await fail('owner', 'POST', '/api/purchases', {
      supplierId: supplier(), lines: Array.from({ length: 2 }, () => ({ productId: p.id, unitId: unit, qty: 100_000, unitCost: 99_999_999_999 })),
    });
    expect(res.message).toMatch(/[؀-ۿ]/);
  });
});

// ---------------------------------------------------------------------------------------------------------------- 2.5
describe('2.5 malformed requests', () => {
  it('broken / empty JSON → 400 request.invalid; unknown route → Arabic 404', async () => {
    const headers = { authorization: `Bearer ${tokens.owner}`, 'content-type': 'application/json' };
    const broken = await app.inject({ method: 'POST', url: '/api/vouchers/receipt', headers, payload: '{"customerId":2,' });
    expect(broken.statusCode).toBe(400);
    expect(broken.json().error.code).toBe('request.invalid');
    const empty = await app.inject({ method: 'POST', url: '/api/vouchers/receipt', headers, payload: '' });
    expect(empty.statusCode).toBe(400);
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', headers: { 'content-type': 'application/json' }, payload: '{bad' });
    expect(login.statusCode).toBe(400);
    expect(login.json().error.message).toMatch(/[؀-ۿ]/);
    const missing = await call('owner', 'GET', '/api/no-such-route');
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error.message).toMatch(/[؀-ۿ]/);
  });
});

// ---------------------------------------------------------------------------------------------------------------- 2.6
describe('2.6 deactivated customers and suppliers', () => {
  it('a partial update keeps balance, tier and limit; inactive customers are listed on request, cannot buy, can still pay', async () => {
    const c = (await ok('owner', 'POST', '/api/customers', { name: 'عميل للتعطيل', priceTier: 'wholesale', creditLimit: 50000, openingBalance: 20000 })).id;
    await ok('owner', 'PUT', `/api/customers/${c}`, { name: 'عميل للتعطيل', active: false });
    expect(one('SELECT price_tier AS t, credit_limit AS l, opening_balance AS o, active AS a FROM customers WHERE id = ?', c)).toEqual({ t: 'wholesale', l: 50000, o: 20000, a: 0 });
    expect(balance('customer', c)).toBe(20000);
    expect((await ok('owner', 'GET', '/api/customers')).map((x: { id: number }) => x.id)).not.toContain(c);
    expect((await ok('owner', 'GET', '/api/customers?includeInactive=true')).find((x: { id: number }) => x.id === c)).toMatchObject({ active: false, balance: 20000 });

    const p = plainProduct();
    const unit = baseUnit(p.id);
    const res = await sell('owner', { customerId: c, priceTier: 'wholesale', lines: [{ productId: p.id, unitId: unit, qty: 1, unitPrice: price(unit) }] });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('customer.inactive');
    // old debts are still collected
    await ok('cashier', 'POST', '/api/vouchers/receipt', { customerId: c, payments: [{ methodId: cash(), amount: 5000 }] });
    expect(balance('customer', c)).toBe(15000);
    // toggle endpoint
    await ok('owner', 'POST', `/api/customers/${c}/active`, { active: true });
    expect((await ok('owner', 'GET', '/api/customers')).map((x: { id: number }) => x.id)).toContain(c);
    await reconcile();
  });

  it('an old invoice of a customer deactivated later can still be edited (reissued)', async () => {
    const p = plainProduct();
    const unit = baseUnit(p.id);
    const c = customer();
    const sale = (await sell('owner', { customerId: c, lines: [{ productId: p.id, unitId: unit, qty: 1, unitPrice: price(unit) }] })).json();
    await ok('owner', 'POST', `/api/customers/${c}/active`, { active: false });
    const draft = await ok('owner', 'POST', `/api/sales/${sale.id}/edit`);
    const posted = await call('owner', 'POST', `/api/drafts/${draft.id}/post`, { payments: [] });
    expect(posted.statusCode, posted.body).toBe(200);
  });

  it('suppliers: partial update keeps the opening balance; includeInactive; toggle', async () => {
    const s = (await ok('owner', 'POST', '/api/suppliers', { name: 'مورد للتعطيل', openingBalance: 30000 })).id;
    await ok('owner', 'PUT', `/api/suppliers/${s}`, { name: 'مورد للتعطيل', active: false });
    expect(one('SELECT opening_balance AS o, active AS a FROM suppliers WHERE id = ?', s)).toEqual({ o: 30000, a: 0 });
    expect(balance('supplier', s)).toBe(-30000);
    expect((await ok('owner', 'GET', '/api/suppliers')).map((x: { id: number }) => x.id)).not.toContain(s);
    expect((await ok('owner', 'GET', '/api/suppliers?includeInactive=true')).map((x: { id: number }) => x.id)).toContain(s);
    await ok('owner', 'POST', `/api/suppliers/${s}/active`, { active: true });
    expect(one<{ a: number }>('SELECT active AS a FROM suppliers WHERE id = ?', s).a).toBe(1);
  });
});

// ---------------------------------------------------------------------------------------------------------------- 2.7
describe('2.7 sales return with an invoice discount', () => {
  it('returning everything refunds exactly the invoice total (all at once or line by line)', async () => {
    const p = plainProduct();
    const unit = baseUnit(p.id);
    for (const mode of ['together', 'one-by-one'] as const) {
      const c = customer();
      const startBalance = balance('customer', c);
      const startBox = await box(cash());
      const lines = [1, 2, 3].map(() => ({ productId: p.id, unitId: unit, qty: 1, unitPrice: 100 }));
      const sale = (await sell('owner', { customerId: c, lines, invoiceDiscount: 100, payments: [{ methodId: cash(), amount: 200 }] })).json();
      expect(sale.total).toBe(200);
      const items = (await ok('owner', 'GET', `/api/sales/${sale.id}`)).items as { id: number }[];
      const batches = mode === 'together' ? [items] : items.map((i) => [i]);
      let refunded = 0;
      for (const b of batches) {
        const r = await ok('owner', 'POST', '/api/returns', { invoiceId: sale.id, lines: b.map((i) => ({ invoiceItemId: i.id, qty: 1 })), refund: { type: 'cash', methodId: cash() } });
        refunded += r.total;
      }
      expect(refunded).toBe(200);
      expect(balance('customer', c)).toBe(startBalance);
      expect(await box(cash())).toBe(startBox);
    }
    await reconcile();
  });

  it('partial quantities of one discounted line never refund more than its net', async () => {
    const p = plainProduct();
    const unit = baseUnit(p.id);
    // 3 × 5.00 with 1.00 invoice discount = 14.00
    const sale = (await sell('owner', { customerId: walkIn(), lines: [{ productId: p.id, unitId: unit, qty: 3, unitPrice: 500 }], invoiceDiscount: 100, payments: [{ methodId: cash(), amount: 1400 }] })).json();
    const item = (await ok('owner', 'GET', `/api/sales/${sale.id}`)).items[0].id;
    let refunded = 0;
    for (let i = 0; i < 3; i++) refunded += (await ok('owner', 'POST', '/api/returns', { invoiceId: sale.id, lines: [{ invoiceItemId: item, qty: 1 }], refund: { type: 'cash', methodId: cash() } })).total;
    expect(refunded).toBe(1400);
    await reconcile();
  });
});

// ---------------------------------------------------------------------------------------------------------------- 2.8
describe('2.8 expiry batches always match stock', () => {
  const tracked = () => one<{ id: number; qty: number }>('SELECT id, stock_qty AS qty FROM products WHERE track_expiry = 1 AND active = 1 AND stock_qty >= 5 ORDER BY id LIMIT 1');

  it('a free return (no invoice) adds a batch for the returned goods', async () => {
    const p = tracked();
    const unit = baseUnit(p.id);
    await ok('owner', 'POST', '/api/returns', { customerId: walkIn(), lines: [{ productId: p.id, unitId: unit, qty: 2 }], refund: { type: 'cash', methodId: cash() } });
    expect(stockQty(p.id)).toBe(p.qty + 2);
    expect(batchSum(p.id)).toBe(p.qty + 2);
    await reconcile();
  });

  it('returning a sale that went negative restores the batchless part too', async () => {
    const pid = await newProduct('صنف بصلاحية', { trackExpiry: true });
    const unit = baseUnit(pid);
    const expiry = addDays(today(), 200);
    await ok('owner', 'POST', '/api/purchases', { supplierId: supplier(), lines: [{ productId: pid, unitId: unit, qty: 2, unitCost: 500, expiryDate: expiry }] });
    const sale = (await sell('owner', { customerId: walkIn(), lines: [{ productId: pid, unitId: unit, qty: 5, unitPrice: 1000 }], payments: [{ methodId: cash(), amount: 5000 }], allowNegativeStock: true })).json();
    await ok('owner', 'POST', '/api/purchases', { supplierId: supplier(), lines: [{ productId: pid, unitId: unit, qty: 10, unitCost: 500, expiryDate: expiry }] });
    const item = (await ok('owner', 'GET', `/api/sales/${sale.id}`)).items[0].id;
    await ok('owner', 'POST', '/api/returns', { invoiceId: sale.id, lines: [{ invoiceItemId: item, qty: 5 }], refund: { type: 'cash', methodId: cash() } });
    expect(stockQty(pid)).toBe(12);
    expect(batchSum(pid)).toBe(12);
    await reconcile();
  });

  it('switching expiry tracking on puts current stock into a batch; off clears the batches', async () => {
    const p = one<{ id: number; qty: number }>('SELECT id, stock_qty AS qty FROM products WHERE track_expiry = 0 AND active = 1 AND stock_qty > 3 ORDER BY id LIMIT 1');
    const unit = baseUnit(p.id);
    expect((await putProduct(p.id, { trackExpiry: true })).statusCode).toBe(200);
    expect(batchSum(p.id)).toBe(p.qty);
    await ok('owner', 'POST', '/api/purchases', { supplierId: supplier(), lines: [{ productId: p.id, unitId: unit, qty: 2, unitCost: 100, expiryDate: addDays(today(), 30) }] });
    await sell('owner', { customerId: walkIn(), lines: [{ productId: p.id, unitId: unit, qty: 3, unitPrice: price(unit) }], payments: [{ methodId: cash(), amount: 3 * price(unit) }] });
    expect(batchSum(p.id)).toBe(p.qty - 1);
    expect(stockQty(p.id)).toBe(p.qty - 1);
    await reconcile();
    expect((await putProduct(p.id, { trackExpiry: false })).statusCode).toBe(200);
    expect(batchSum(p.id)).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------------------------------- 2.9
describe('2.9 cashier discounts do not stack past the limit', () => {
  it('5 % on the line + 5 % on the invoice needs the owner PIN', async () => {
    const p = plainProduct();
    const unit = baseUnit(p.id);
    const gross = price(unit) * 10;
    const lineDiscount = Math.floor(gross * 5 / 100);
    const sub = gross - lineDiscount;
    const res = await sell('cashier', { customerId: walkIn(), lines: [{ productId: p.id, unitId: unit, qty: 10, unitPrice: price(unit), discount: lineDiscount }], invoiceDiscount: Math.floor(sub * 5 / 100), payments: [{ methodId: cash(), amount: gross }] });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.actions).toContain('discount.over_limit');
  });
});

// ---------------------------------------------------------------------------------------------------------------- 2.10
describe('2.10 boxes never go negative silently', () => {
  it('expense: owner must confirm, cashier needs the owner PIN', async () => {
    const jawwal = (await ok('owner', 'POST', '/api/payment-methods', { name: 'محفظة فارغة' })).id as number; // empty box
    const cat = id('SELECT id FROM expense_categories LIMIT 1');
    const body = { categoryId: cat, payment: { methodId: jawwal, amount: 10000 } };
    expect((await fail('owner', 'POST', '/api/expenses', body)).code).toBe('cash.box_short');
    expect(await box(jawwal)).toBe(0);
    const cashier = await call('cashier', 'POST', '/api/expenses', body);
    expect(cashier.statusCode).toBe(403);
    expect(cashier.json().error.actions).toContain('cash.negative_box');
    await ok('cashier', 'POST', '/api/expenses', { ...body, ownerPin: DEFAULT_PINS.owner });
    await ok('owner', 'POST', '/api/expenses', { ...body, allowNegativeBox: true });
    expect(await box(jawwal)).toBe(-20000);
    // within the balance: no question asked
    await ok('cashier', 'POST', '/api/expenses', { categoryId: cat, payment: { methodId: cash(), amount: 100 } });
    await reconcile();
  });

  it('supplier payment, cash return refund and invoice void refund', async () => {
    const jawwal = (await ok('owner', 'POST', '/api/payment-methods', { name: 'محفظة فارغة' })).id as number;
    expect((await fail('owner', 'POST', '/api/vouchers/payment', { supplierId: supplier(), payments: [{ methodId: jawwal, amount: 5000 }] })).code).toBe('cash.box_short');
    await ok('owner', 'POST', '/api/vouchers/payment', { supplierId: supplier(), payments: [{ methodId: jawwal, amount: 5000 }], allowNegativeBox: true });
    expect(await box(jawwal)).toBe(-5000);

    const p = plainProduct();
    const unit = baseUnit(p.id);
    // credit sale, then a cash refund from an empty wallet
    const sale = (await sell('owner', { customerId: customer(), lines: [{ productId: p.id, unitId: unit, qty: 1, unitPrice: price(unit) }] })).json();
    const item = (await ok('owner', 'GET', `/api/sales/${sale.id}`)).items[0].id;
    const ret = { invoiceId: sale.id, lines: [{ invoiceItemId: item, qty: 1 }], refund: { type: 'cash', methodId: method('بال باي') } };
    sqlite.prepare("UPDATE session_counts SET opening_amount = 0 WHERE payment_method_id = ?").run(method('بال باي'));
    const cashierRet = await call('cashier', 'POST', '/api/returns', ret);
    expect(cashierRet.statusCode).toBe(403);
    expect(cashierRet.json().error.actions).toEqual(expect.arrayContaining(['sale.return', 'cash.negative_box']));
    expect((await fail('owner', 'POST', '/api/returns', ret)).code).toBe('cash.box_short');
    await ok('owner', 'POST', '/api/returns', { ...ret, allowNegativeBox: true, ownerPin: DEFAULT_PINS.owner });

    // paid by wallet, wallet emptied by a transfer, then voided
    const bank = method('بنك فلسطين');
    const paid = (await sell('owner', { customerId: walkIn(), lines: [{ productId: p.id, unitId: unit, qty: 1, unitPrice: price(unit) }], payments: [{ methodId: bank, amount: price(unit) }] })).json();
    await ok('owner', 'POST', '/api/box-transfers', { fromMethodId: bank, toMethodId: null, amount: await box(bank) });
    expect((await fail('owner', 'POST', `/api/sales/${paid.id}/void`, {})).code).toBe('cash.box_short');
    await ok('owner', 'POST', `/api/sales/${paid.id}/void`, { allowNegativeBox: true });
    expect(await box(bank)).toBe(-price(unit));
    await reconcile();
  });
});

// ---------------------------------------------------------------------------------------------------------------- 2.11
describe('2.11 purchase return in parts', () => {
  it('returning a line unit by unit returns exactly its stock cost', async () => {
    const p = plainProduct();
    const unit = baseUnit(p.id);
    const s = supplier();
    const start = balance('supplier', s);
    const purchase = (await ok('owner', 'POST', '/api/purchases', { supplierId: s, lines: [{ productId: p.id, unitId: unit, qty: 3, unitCost: 334 }], discount: 1 })).purchase;
    expect(purchase.items[0].stockCost).toBe(1001);
    let total = 0;
    for (let i = 0; i < 3; i++) {
      total += (await ok('owner', 'POST', '/api/purchase-returns', { purchaseId: purchase.id, supplierId: s, lines: [{ purchaseItemId: purchase.items[0].id, qty: 1 }], refund: { type: 'account' } })).total;
    }
    expect(total).toBe(1001);
    expect(balance('supplier', s)).toBe(start);
    await reconcile();
  });
});

// ---------------------------------------------------------------------------------------------------------------- 2.12
describe('2.12 documents of a day left open past midnight', () => {
  it('sales, receipts and expenses carry the business date; the dashboard shows that day', async () => {
    const yesterday = addDays(today(), -1);
    sqlite.prepare("UPDATE cash_sessions SET business_date = ? WHERE status = 'open'").run(yesterday);
    const p = plainProduct();
    const unit = baseUnit(p.id);
    const c = customer();
    const sale = (await sell('owner', { customerId: c, lines: [{ productId: p.id, unitId: unit, qty: 1, unitPrice: price(unit) }] })).json();
    const receipt = await ok('owner', 'POST', '/api/vouchers/receipt', { customerId: c, payments: [{ methodId: cash(), amount: 100 }] });
    await ok('owner', 'POST', '/api/expenses', { categoryId: id('SELECT id FROM expense_categories LIMIT 1'), payment: { methodId: cash(), amount: 100 } });
    expect(one<{ d: string }>("SELECT date AS d FROM party_ledger WHERE doc_type = 'sale' AND doc_id = ?", sale.id).d).toBe(yesterday);
    expect(receipt.date).toBe(yesterday);
    const dash = await ok('owner', 'GET', '/api/dashboard');
    expect(dash.date).toBe(yesterday);
    expect(dash.salesTotal).toBeGreaterThanOrEqual(sale.total);
    const expenses = one<{ v: number }>("SELECT SUM(amount) AS v FROM expenses WHERE date = ? AND status = 'posted'", yesterday).v;
    expect(expenses).toBeGreaterThanOrEqual(100);
    expect(dash.owner.expenses).toBe(expenses);
    // every sale of the open day so far, including after midnight
    const daySales = one<{ v: number }>("SELECT SUM(total) AS v FROM sales_invoices WHERE status = 'posted' AND session_id = (SELECT id FROM cash_sessions WHERE status = 'open')").v;
    expect(dash.salesTotal).toBeGreaterThanOrEqual(daySales);
  });
});

// ---------------------------------------------------------------------------------------------------------------- 2.13
describe('2.13 miscellaneous validation', () => {
  it('a disabled currency is refused in payments', async () => {
    await ok('owner', 'PUT', '/api/settings/currencies', { active: { ILS: true, USD: false, JOD: true }, rates: {} });
    expect((await fail('owner', 'POST', '/api/vouchers/receipt', { customerId: customer(), payments: [{ methodId: method('نقدي دولار'), amount: 1000 }] })).code).toBe('payment.currency_disabled');
  });

  it('quick-pick of an unknown product, statement from > to, unknown purchase product', async () => {
    expect((await fail('owner', 'POST', '/api/pos/quick-picks/pin', { productId: 999999, pinned: true })).code).toBe('product.not_found');
    expect((await fail('owner', 'GET', `/api/customers/${customer()}/statement?from=2026-12-10&to=2026-12-01`)).code).toBe('report.range');
    expect((await fail('owner', 'GET', `/api/suppliers/${supplier()}/statement?from=2026-12-10&to=2026-12-01`)).code).toBe('report.range');
    const unknown = await fail('owner', 'POST', '/api/purchases', { supplierId: supplier(), lines: [{ productId: 999999, unitId: 1, qty: 1, unitCost: 100 }] });
    expect(unknown).toMatchObject({ code: 'product.not_found', message: 'الصنف غير موجود' });
  });

  it('inventory report: no sale yet → lastSale is null', async () => {
    const pid = await newProduct('صنف لم يُبع');
    const report = await ok('owner', 'GET', '/api/reports/inventory');
    const row = report.rows.find((r: { name: string }) => r.name === 'صنف لم يُبع');
    expect(row.lastSale).toBeNull();
    expect(pid).toBeGreaterThan(0);
  });

  it('posting an edit draft of an invoice that was meanwhile voided gives a clear message', async () => {
    const p = plainProduct();
    const unit = baseUnit(p.id);
    const sale = (await sell('owner', { customerId: walkIn(), lines: [{ productId: p.id, unitId: unit, qty: 1, unitPrice: price(unit) }], payments: [{ methodId: cash(), amount: price(unit) }] })).json();
    const draft = await ok('owner', 'POST', `/api/sales/${sale.id}/edit`);
    await ok('owner', 'POST', `/api/sales/${sale.id}/void`, {});
    const res = await fail('owner', 'POST', `/api/drafts/${draft.id}/post`, { payments: [{ methodId: cash(), amount: price(unit) }] });
    expect(res.code).toBe('draft.stale_edit');
    expect(res.message).toMatch(/ألغيت|عُدّلت/);
  });

  it('payment method names are trimmed and bounded', async () => {
    expect((await call('owner', 'POST', '/api/payment-methods', { name: '   ' })).statusCode).toBe(400);
    expect((await call('owner', 'POST', '/api/payment-methods', { name: 'x'.repeat(41) })).statusCode).toBe(400);
    expect((await ok('owner', 'POST', '/api/payment-methods', { name: '  محفظة جديدة  ' })).name).toBe('محفظة جديدة');
  });
});
