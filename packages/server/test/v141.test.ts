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
