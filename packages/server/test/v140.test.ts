/** v1.4.0: pricing margins, purchase documents (print / Excel) and the stock-count module. */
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
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'herzallah-v140-'));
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

describe('profit % per tier (نسب الربح الافتراضية)', () => {
  it('serves the defaults, saves integer basis points, and is owner-only', async () => {
    expect((await call('owner', 'GET', '/api/settings/pricing')).json()).toEqual({ retailBp: 2500, wholesaleBp: 1500, superWholesaleBp: 1000 });
    const saved = await call('owner', 'PUT', '/api/settings/pricing', { retailBp: 3000, wholesaleBp: 1250, superWholesaleBp: 800 });
    expect(saved.json()).toEqual({ retailBp: 3000, wholesaleBp: 1250, superWholesaleBp: 800 });
    expect((await call('owner', 'GET', '/api/settings')).json().pricing).toEqual({ retailBp: 3000, wholesaleBp: 1250, superWholesaleBp: 800 });
    expect((await call('owner', 'PUT', '/api/settings/pricing', { retailBp: 12.5, wholesaleBp: 0, superWholesaleBp: 0 })).statusCode).toBe(400);
    expect((await call('owner', 'PUT', '/api/settings/pricing', { retailBp: -1, wholesaleBp: 0, superWholesaleBp: 0 })).statusCode).toBe(400);
    expect((await call('cashier', 'GET', '/api/settings/pricing')).statusCode).toBe(403);
    expect((await call('cashier', 'PUT', '/api/settings/pricing', { retailBp: 0, wholesaleBp: 0, superWholesaleBp: 0 })).statusCode).toBe(403);
    expect(one<{ n: number }>("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'settings.update' AND after LIKE '%pricing%'").n).toBe(1);
  });
});

describe('purchase documents exactly as entered (print data + Excel)', () => {
  const product = () => one<{ productId: number; unitId: number; packUnit: number; factor: number }>(`
    SELECT p.id AS productId, b.id AS unitId, k.id AS packUnit, k.factor FROM products p
    JOIN product_units b ON b.product_id = p.id AND b.factor = 1 JOIN product_units k ON k.product_id = p.id AND k.factor > 1
    WHERE p.track_expiry = 0 ORDER BY p.id LIMIT 1`);
  const cash = () => one<{ id: number }>("SELECT id FROM payment_methods WHERE name = 'نقدي شيكل'").id;
  const supplierId = () => one<{ id: number }>('SELECT id FROM suppliers ORDER BY id LIMIT 1').id;
  const readXlsx = async (body: Buffer) => {
    const ExcelJS = (await import('exceljs')).default;
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(body as unknown as ArrayBuffer);
    const ws = wb.worksheets[0]!;
    const rows: unknown[][] = [];
    ws.eachRow((r) => rows.push((r.values as unknown[]).slice(1)));
    return { ws, rows, text: JSON.stringify(rows) };
  };

  it('returns every line, payments, supplier phone and its returns, and exports them to Excel', async () => {
    const p = product();
    const posted = (await call('owner', 'POST', '/api/purchases', {
      supplierId: supplierId(), supplierInvoiceNo: 'INV-77', discount: 500, notes: 'تسليم المخزن الخلفي',
      lines: [{ productId: p.productId, unitId: p.packUnit, qty: 2, unitCost: 12000 }, { productId: p.productId, unitId: p.unitId, qty: 3, unitCost: 0, isBonus: true }],
      payments: [{ methodId: cash(), amount: 10000 }],
    })).json();
    const detail = (await call('owner', 'GET', `/api/purchases/${posted.id}`)).json();
    expect(detail).toMatchObject({ supplierInvoiceNo: 'INV-77', subtotal: 24000, discount: 500, total: 23500, paid: 10000, notes: 'تسليم المخزن الخلفي' });
    expect(detail.items).toHaveLength(2);
    expect(detail.payments).toEqual([expect.objectContaining({ method: 'نقدي شيكل', ilsAmount: 10000 })]);
    expect(detail).toHaveProperty('supplierPhone');

    // a return from this invoice is listed on it and has its own document
    const ret = await call('owner', 'POST', '/api/purchase-returns', { purchaseId: posted.id, supplierId: supplierId(), lines: [{ purchaseItemId: detail.items[0].id, qty: 1 }], refund: { type: 'cash', methodId: cash() } });
    expect(ret.statusCode).toBe(200);
    expect(ret.json().detail).toMatchObject({ number: ret.json().number, purchaseNumber: posted.number, refund: { type: 'cash', method: 'نقدي شيكل' } });
    expect(ret.json().detail.items[0]).toMatchObject({ qty: 1, factor: p.factor });
    const withReturn = (await call('owner', 'GET', `/api/purchases/${posted.id}`)).json();
    expect(withReturn.returns).toEqual([expect.objectContaining({ id: ret.json().id, number: ret.json().number, total: ret.json().total })]);

    const xlsx = await call('owner', 'GET', `/api/purchases/${posted.id}.xlsx`);
    expect(xlsx.statusCode).toBe(200);
    expect(xlsx.headers['content-type']).toContain('spreadsheetml');
    const sheet = await readXlsx(xlsx.rawPayload);
    expect(sheet.ws.views[0]?.rightToLeft).toBe(true);
    expect(sheet.text).toContain(`فاتورة شراء رقم ${posted.number}`);
    expect(sheet.text).toContain('INV-77');
    expect(sheet.text).toContain('بونص');
    for (const v of [120, 240, 5, 235, 100, 135]) expect(sheet.rows.some((r) => r.includes(v)), `money ${v}`).toBe(true);
    expect(sheet.text).toContain('تسليم المخزن الخلفي');

    const rx = await readXlsx((await call('owner', 'GET', `/api/purchase-returns/${ret.json().id}.xlsx`)).rawPayload);
    expect(rx.text).toContain(`مرتجع مشتريات رقم ${ret.json().number}`);
    expect(rx.text).toContain('استرداد نقدي');

    for (const url of [`/api/purchases/${posted.id}.xlsx`, `/api/purchase-returns/${ret.json().id}`, `/api/purchase-returns/${ret.json().id}.xlsx`]) {
      expect((await call('cashier', 'GET', url)).statusCode, url).toBe(403);
    }
    expect((await call('owner', 'GET', '/api/purchase-returns/999999')).json().error.code).toBe('purchase_return.not_found');
  });
});

describe('report exports (review)', () => {
  const load = async (url: string) => {
    const ExcelJS = (await import('exceljs')).default;
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load((await call('owner', 'GET', url)).rawPayload as unknown as ArrayBuffer);
    const ws = wb.worksheets[0]!;
    const rows: unknown[][] = [];
    ws.eachRow((r) => rows.push((r.values as unknown[]).slice(1)));
    return rows;
  };
  const today = new Date().toLocaleDateString('en-CA');

  it('writes times as real Excel dates, appends the summary, and keeps counts as counts', async () => {
    await call('owner', 'PUT', '/api/settings/pricing', { retailBp: 2000, wholesaleBp: 1000, superWholesaleBp: 500 }); // an audit row today
    const audit = await load(`/api/reports/audit.xlsx?from=${today}&to=${today}`);
    expect(audit.length).toBeGreaterThan(3);
    expect(audit[3]![0]).toBeInstanceOf(Date); // the time column, not 1796207058748

    const pl = await load(`/api/reports/profit-loss.xlsx?from=${today}&to=${today}`);
    const json = (await call('owner', 'GET', `/api/reports/profit-loss?from=${today}&to=${today}`)).json();
    expect(pl.some((r) => r[0] === 'صافي الربح' && r[1] === json.summary.netProfit / 100)).toBe(true);

    const dead = (await call('owner', 'GET', '/api/reports/dead-stock')).json();
    const deadXlsx = await load('/api/reports/dead-stock.xlsx');
    expect(deadXlsx.some((r) => r[0] === 'عدد الأصناف' && r[1] === dead.summary.count)).toBe(true); // 5, not 0.05
  });
});
