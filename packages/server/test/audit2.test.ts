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

