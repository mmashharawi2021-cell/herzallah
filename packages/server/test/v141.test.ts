/** v1.4.1 audit phase 1: voucher confidentiality, safe discount limit, one open stock count with frozen results, scanner barcodes. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb, type Db } from '../src/db/client';
import { buildApp } from '../src/http/app';
import { DEFAULT_PINS } from '../src/seed/defaults';
import { seedDemo } from '../src/seed/demo';

let dir: string;
let db: Db;
let sqlite: Database.Database;
let app: FastifyInstance;
const tokens = { owner: '', cashier: '' };
type Role = keyof typeof tokens;
const one = <T>(q: string, ...p: unknown[]) => sqlite.prepare(q).get(...p) as T;
const call = (role: Role, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: object) =>
  app.inject({ method, url, headers: { authorization: `Bearer ${tokens[role]}` }, ...(payload ? { payload } : {}) });

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'herzallah-v141-'));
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
const cash = () => id("SELECT id FROM payment_methods WHERE name = 'نقدي شيكل'");
const baseUnit = (productId: number) => id('SELECT id FROM product_units WHERE product_id = ? AND factor = 1', productId);
const plainProduct = () => one<{ id: number; qty: number }>('SELECT id, stock_qty AS qty FROM products WHERE track_expiry = 0 AND active = 1 AND stock_qty >= 12 ORDER BY id LIMIT 1');

describe('supplier vouchers are owner data (critical 1)', () => {
  it('a cashier opens receipts but never a supplier payment or a clearing voucher', async () => {
    const receipt = (await call('owner', 'POST', '/api/vouchers/receipt', { customerId: customer(), payments: [{ methodId: cash(), amount: 1000 }] })).json();
    const payment = (await call('owner', 'POST', '/api/vouchers/payment', { supplierId: supplier(), payments: [{ methodId: cash(), amount: 1000 }] })).json();
    const clearing = (await call('owner', 'POST', '/api/vouchers/clearing', { customerId: customer(), supplierId: supplier(), amount: 500 })).json();

    expect((await call('cashier', 'GET', `/api/vouchers/${receipt.id}`)).statusCode).toBe(200);
    const pay = await call('cashier', 'GET', `/api/vouchers/${payment.id}`);
    expect(pay.statusCode).toBe(403);
    expect(pay.body).not.toMatch(/balanceAfter|supplier/);
    const clr = await call('cashier', 'GET', `/api/vouchers/clearing/${clearing.id}`);
    expect(clr.statusCode).toBe(403);
    expect(clr.body).not.toMatch(/balanceAfter/);
    // the owner still sees everything
    expect((await call('owner', 'GET', `/api/vouchers/${payment.id}`)).json().party.type).toBe('supplier');
    expect((await call('owner', 'GET', `/api/vouchers/clearing/${clearing.id}`)).json().supplier.balanceAfter).toEqual(expect.any(Number));
  });

  it('the reorder report shows no supplier to a cashier (JSON and Excel)', async () => {
    sqlite.prepare('UPDATE products SET min_stock_base = stock_qty + 10 WHERE id IN (SELECT id FROM products LIMIT 3)').run();
    const owner = (await call('owner', 'GET', '/api/reports/reorder')).json();
    expect(owner.columns.map((c: { key: string }) => c.key)).toContain('supplier');
    const cashier = await call('cashier', 'GET', '/api/reports/reorder');
    expect(cashier.json().rows.length).toBeGreaterThan(0);
    expect(cashier.json().columns.map((c: { key: string }) => c.key)).not.toContain('supplier');
    expect(cashier.body).not.toMatch(/supplier/);
    const ExcelJS = (await import('exceljs')).default;
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load((await call('cashier', 'GET', '/api/reports/reorder.xlsx')).rawPayload as unknown as ArrayBuffer);
    const text: string[] = [];
    wb.worksheets[0]!.eachRow((r) => text.push(JSON.stringify(r.values)));
    expect(text.join()).not.toContain('مورد');
  });
});

describe('cashier discount limit with decimals (critical 2)', () => {
  it('a saved 7.555 % is rounded to 7.56 % and sales keep working', async () => {
    const settings = (await call('owner', 'GET', '/api/settings')).json();
    const saved = await call('owner', 'PUT', '/api/settings/security', { permissions: { ...settings.permissions, cashierMaxDiscountPercent: 7.555 }, alerts: settings.alerts });
    expect(saved.statusCode).toBe(200);
    expect((await call('cashier', 'GET', '/api/settings/permissions')).json().cashierMaxDiscountPercent).toBe(7.56);
    // an older / hand-edited value straight in the database must not break the till either
    sqlite.prepare("UPDATE settings SET value = json_set(value, '$.cashierMaxDiscountPercent', 7.555) WHERE key = 'permissions'").run();
    expect((await call('cashier', 'GET', '/api/settings/permissions')).json().cashierMaxDiscountPercent).toBe(7.56);

    const p = plainProduct();
    const unit = baseUnit(p.id);
    const price = one<{ p: number }>('SELECT price_retail AS p FROM product_units WHERE id = ?', unit).p;
    const walkIn = id('SELECT id FROM customers WHERE is_walk_in = 1');
    const draft = (await call('cashier', 'PUT', '/api/drafts', { customerId: walkIn, priceTier: 'retail', lines: [{ productId: p.id, unitId: unit, qty: 1, unitPrice: price }] })).json();
    const posted = await call('cashier', 'POST', `/api/drafts/${draft.id}/post`, { payments: [{ methodId: cash(), amount: price }] });
    expect(posted.statusCode).toBe(200);
  });
});

describe('stock counts: one open count, results frozen at approval (critical 4)', () => {
  it('refuses a second open count and a direct count while one is open', async () => {
    const first = (await call('owner', 'POST', '/api/stock-counts', {})).json();
    const second = await call('cashier', 'POST', '/api/stock-counts', {});
    expect(second.json().error.code).toBe('count.open_exists');
    expect(second.json().error.message).toContain(String(first.number));
    const p = plainProduct();
    const direct = await call('owner', 'POST', '/api/stock/count', { lines: [{ productId: p.id, parts: [{ unitId: baseUnit(p.id), qty: p.qty - 2 }] }] });
    expect(direct.json().error.code).toBe('count.open_exists');
    expect(one<{ q: number }>('SELECT stock_qty AS q FROM products WHERE id = ?', p.id).q).toBe(p.qty);
    await call('owner', 'POST', `/api/stock-counts/${first.id}/cancel`, {});
    expect((await call('cashier', 'POST', '/api/stock-counts', {})).statusCode).toBe(200);
  });

  it('a posted count keeps the booked value and is not flagged «moved» by later purchases', async () => {
    const p = plainProduct();
    const unit = baseUnit(p.id);
    const count = (await call('owner', 'POST', '/api/stock-counts', {})).json().id;
    await call('owner', 'PUT', `/api/stock-counts/${count}/lines/${p.id}`, { countedBase: p.qty - 3 });
    const approved = (await call('owner', 'POST', `/api/stock-counts/${count}/approve`, {})).json();
    const booked = one<{ v: number }>('SELECT SUM(value_delta) AS v FROM stock_adjustment_items WHERE adjustment_id = (SELECT adjustment_id FROM stock_count_sessions WHERE id = ?)', count).v;
    expect(approved.valueDelta).toBe(booked);

    // after approval: a purchase at a very different cost changes stock and average cost
    const bought = await call('owner', 'POST', '/api/purchases', { supplierId: supplier(), lines: [{ productId: p.id, unitId: unit, qty: 7, unitCost: 99999 }] });
    expect(bought.statusCode).toBe(200);

    const view = (await call('owner', 'GET', `/api/stock-counts/${count}`)).json();
    const line = view.lines.find((l: { productId: number }) => l.productId === p.id);
    expect(line).toMatchObject({ moved: false, currentBase: p.qty, diff: -3, valueDiff: booked });
    expect(view.summary).toMatchObject({ moved: 0, netValue: booked });
    const listed = (await call('owner', 'GET', '/api/stock-counts')).json().find((s: { id: number }) => s.id === count);
    expect(listed.valueDelta).toBe(view.summary.netValue);
  });

  it('a sale between counting and approval is still flagged on the posted count', async () => {
    const p = plainProduct();
    const unit = baseUnit(p.id);
    const count = (await call('cashier', 'POST', '/api/stock-counts', {})).json().id;
    await call('cashier', 'PUT', `/api/stock-counts/${count}/lines/${p.id}`, { countedBase: p.qty });
    const price = one<{ p: number }>('SELECT price_retail AS p FROM product_units WHERE id = ?', unit).p;
    const walkIn = id('SELECT id FROM customers WHERE is_walk_in = 1');
    const draft = (await call('cashier', 'PUT', '/api/drafts', { customerId: walkIn, priceTier: 'retail', lines: [{ productId: p.id, unitId: unit, qty: 1, unitPrice: price }] })).json();
    await call('cashier', 'POST', `/api/drafts/${draft.id}/post`, { payments: [{ methodId: cash(), amount: price }] });
    await call('owner', 'POST', `/api/stock-counts/${count}/approve`, {});
    const line = (await call('owner', 'GET', `/api/stock-counts/${count}`)).json().lines.find((l: { productId: number }) => l.productId === p.id);
    expect(line).toMatchObject({ moved: true, currentBase: p.qty - 1, valueDiff: 0 });
    expect(one<{ q: number }>('SELECT stock_qty AS q FROM products WHERE id = ?', p.id).q).toBe(p.qty - 1);
  });
});

describe('scanner barcodes (critical 5)', () => {
  it('finds a barcode typed with Arabic-Indic or Persian digits, in lookup and while counting', async () => {
    const hit = one<{ barcode: string; productId: number; unitId: number }>(`
      SELECT ub.barcode, u.product_id AS productId, u.id AS unitId FROM unit_barcodes ub JOIN product_units u ON u.id = ub.unit_id
      WHERE ub.barcode GLOB '[0-9]*' ORDER BY ub.id LIMIT 1`);
    const arabic = hit.barcode.replace(/\d/g, (d) => '٠١٢٣٤٥٦٧٨٩'[Number(d)]!);
    const persian = hit.barcode.replace(/\d/g, (d) => '۰۱۲۳۴۵۶۷۸۹'[Number(d)]!);
    for (const code of [hit.barcode, arabic, persian]) {
      const r = await call('cashier', 'GET', `/api/products/by-barcode/${encodeURIComponent(code)}`);
      expect(r.statusCode).toBe(200);
      expect(r.json()).toMatchObject({ productId: hit.productId, unitId: hit.unitId });
    }
    const count = (await call('owner', 'POST', '/api/stock-counts', {})).json().id;
    expect((await call('owner', 'POST', `/api/stock-counts/${count}/scan`, { barcode: arabic })).json().productId).toBe(hit.productId);
  });
});
