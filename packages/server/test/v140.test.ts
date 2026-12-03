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

describe('stock count (جرد) sessions', () => {
  const stock = (productId: number) => one<{ q: number; v: number }>('SELECT stock_qty AS q, stock_value AS v FROM products WHERE id = ?', productId);
  const movements = () => one<{ n: number }>('SELECT COUNT(*) AS n FROM stock_movements').n;
  const reconcile = () => {
    for (const p of sqlite.prepare('SELECT id, stock_qty AS q, stock_value AS v FROM products').all() as { id: number; q: number; v: number }[]) {
      const m = one<{ q: number | null; v: number | null }>('SELECT SUM(qty_base) AS q, SUM(value) AS v FROM stock_movements WHERE product_id = ?', p.id);
      expect({ q: m.q ?? 0, v: m.v ?? 0 }).toEqual({ q: p.q, v: p.v });
    }
  };
  /** Three non-expiry products with stock, one with a barcode on a pack unit. */
  const picks = () => sqlite.prepare(`
    SELECT p.id AS productId, b.id AS baseUnit, p.stock_qty AS qty FROM products p JOIN product_units b ON b.product_id = p.id AND b.factor = 1
    WHERE p.track_expiry = 0 AND p.stock_qty >= 12 AND p.active = 1 ORDER BY p.id LIMIT 3`).all() as { productId: number; baseUnit: number; qty: number }[];
  const packBarcode = (productId: number) => one<{ barcode: string; factor: number } | undefined>(`
    SELECT ub.barcode, u.factor FROM unit_barcodes ub JOIN product_units u ON u.id = ub.unit_id WHERE u.product_id = ? ORDER BY u.factor DESC LIMIT 1`, productId);

  it('counts without touching stock, distinguishes «not counted» from a counted 0, and hides values from the cashier', async () => {
    const before = movements();
    const created = await call('cashier', 'POST', '/api/stock-counts', {});
    expect(created.statusCode).toBe(200);
    const id = created.json().id as number;
    const view = (await call('cashier', 'GET', `/api/stock-counts/${id}`)).json();
    const active = one<{ n: number }>('SELECT COUNT(*) AS n FROM products WHERE active = 1').n;
    expect(view.summary).toMatchObject({ lines: active, counted: 0, uncounted: active });
    expect(view.lines.every((l: { status: string; countedBase: null }) => l.status === 'uncounted' && l.countedBase === null)).toBe(true);

    const [a, b, c] = picks();
    // exact counts: a short by 2, b counted 0, c matched
    await call('cashier', 'PUT', `/api/stock-counts/${id}/lines/${a!.productId}`, { countedBase: a!.qty - 2 });
    await call('cashier', 'PUT', `/api/stock-counts/${id}/lines/${b!.productId}`, { countedBase: 0 });
    await call('cashier', 'PUT', `/api/stock-counts/${id}/lines/${c!.productId}`, { countedBase: c!.qty });
    expect(movements()).toBe(before); // nothing posted
    expect(stock(a!.productId).q).toBe(a!.qty);

    const cashierView = (await call('cashier', 'GET', `/api/stock-counts/${id}`)).json();
    const line = (pid: number, v = cashierView) => v.lines.find((l: { productId: number }) => l.productId === pid);
    expect(line(a!.productId)).toMatchObject({ status: 'short', diff: -2 });
    expect(line(b!.productId)).toMatchObject({ status: 'short', countedBase: 0 }); // counted 0 ≠ not counted
    expect(line(c!.productId)).toMatchObject({ status: 'matched', diff: 0 });
    expect(cashierView.summary).toMatchObject({ counted: 3, uncounted: active - 3, short: 2, matched: 1 });
    expect(JSON.stringify(cashierView)).not.toMatch(/valueDiff|shortValue|surplusValue|netValue/);
    const ownerView = (await call('owner', 'GET', `/api/stock-counts/${id}`)).json();
    expect(line(a!.productId, ownerView).valueDiff).toBeLessThan(0);
    expect(ownerView.summary.shortValue).toBeLessThan(0);

    // filters and search
    expect((await call('cashier', 'GET', `/api/stock-counts/${id}?filter=short`)).json().lines.map((l: { productId: number }) => l.productId).sort()).toEqual([a!.productId, b!.productId].sort());
    expect((await call('cashier', 'GET', `/api/stock-counts/${id}?filter=uncounted`)).json().lines).toHaveLength(active - 3);
    const name = one<{ name: string }>('SELECT name FROM products WHERE id = ?', c!.productId).name;
    expect((await call('cashier', 'GET', `/api/stock-counts/${id}?q=${encodeURIComponent(name)}`)).json().lines.map((l: { productId: number }) => l.productId)).toContain(c!.productId);

    // clearing a line makes it «not counted» again
    await call('cashier', 'PUT', `/api/stock-counts/${id}/lines/${b!.productId}`, { countedBase: null });
    expect(line(b!.productId, (await call('cashier', 'GET', `/api/stock-counts/${id}`)).json())).toMatchObject({ status: 'uncounted', countedBase: null });
    expect((await call('cashier', 'PUT', `/api/stock-counts/${id}/lines/${b!.productId}`, { countedBase: -1 })).statusCode).toBe(400);
  });

  it('scans barcodes (+1 unit of the scanned pack each time) and adds products outside the loaded category', async () => {
    const cat = one<{ id: number }>('SELECT category_id AS id FROM products WHERE category_id IS NOT NULL LIMIT 1').id;
    const id = (await call('owner', 'POST', '/api/stock-counts', { categoryId: cat })).json().id;
    const inCategory = one<{ n: number }>('SELECT COUNT(*) AS n FROM products WHERE active = 1 AND category_id = ?', cat).n;
    expect((await call('owner', 'GET', `/api/stock-counts/${id}`)).json().title).toContain('جرد تصنيف');
    const outside = one<{ id: number }>('SELECT p.id FROM products p JOIN product_units u ON u.product_id = p.id JOIN unit_barcodes ub ON ub.unit_id = u.id WHERE p.category_id IS NOT ? AND p.active = 1 LIMIT 1', cat).id;
    const code = packBarcode(outside)!;
    const first = (await call('owner', 'POST', `/api/stock-counts/${id}/scan`, { barcode: code.barcode })).json();
    expect(first).toMatchObject({ productId: outside, countedBase: code.factor, scannedUnit: { factor: code.factor } });
    const second = (await call('owner', 'POST', `/api/stock-counts/${id}/scan`, { barcode: code.barcode })).json();
    expect(second.countedBase).toBe(code.factor * 2);
    expect((await call('owner', 'GET', `/api/stock-counts/${id}`)).json().summary.lines).toBe(inCategory + 1);
    expect((await call('owner', 'POST', `/api/stock-counts/${id}/scan`, { barcode: '0000000000000' })).json().error.code).toBe('barcode.not_found');
  });

  it('approves only by the owner or with the owner PIN, books (counted − snapshot) so sales during the count are not shortages', async () => {
    sqlite.prepare("UPDATE settings SET value = ? WHERE key = 'permissions'").run(JSON.stringify({ ownerPinRequired: [] })); // still guarded
    const [a, b] = picks();
    const id = (await call('cashier', 'POST', '/api/stock-counts', {})).json().id;
    await call('cashier', 'PUT', `/api/stock-counts/${id}/lines/${a!.productId}`, { countedBase: a!.qty }); // shelf counted: matches
    await call('cashier', 'PUT', `/api/stock-counts/${id}/lines/${b!.productId}`, { countedBase: b!.qty - 3 }); // 3 missing
    // a sale of 2 pieces of «a» after its shelf was counted
    const walkIn = one<{ id: number }>('SELECT id FROM customers WHERE is_walk_in = 1').id;
    const price = one<{ p: number }>('SELECT price_retail AS p FROM product_units WHERE id = ?', a!.baseUnit).p;
    const draft = (await call('cashier', 'PUT', '/api/drafts', { customerId: walkIn, priceTier: 'retail', lines: [{ productId: a!.productId, unitId: a!.baseUnit, qty: 2, unitPrice: price }] })).json();
    const cash = one<{ id: number }>("SELECT id FROM payment_methods WHERE name = 'نقدي شيكل'").id;
    expect((await call('cashier', 'POST', `/api/drafts/${draft.id}/post`, { payments: [{ methodId: cash, amount: price * 2 }] })).statusCode).toBe(200);
    const moved = (await call('cashier', 'GET', `/api/stock-counts/${id}?filter=moved`)).json().lines;
    expect(moved.map((l: { productId: number }) => l.productId)).toEqual([a!.productId]);

    const refused = await call('cashier', 'POST', `/api/stock-counts/${id}/approve`, {});
    expect(refused.statusCode).toBe(403);
    expect(refused.json().error.actions).toEqual(['stock.count_approve']);
    const ok = await call('cashier', 'POST', `/api/stock-counts/${id}/approve`, { ownerPin: DEFAULT_PINS.owner });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ counted: 2, adjusted: 1 });
    expect(ok.json()).not.toHaveProperty('valueDelta'); // cashier: no stock value
    expect(stock(a!.productId).q).toBe(a!.qty - 2); // only the sale, no false shortage
    expect(stock(b!.productId).q).toBe(b!.qty - 3);
    reconcile();
    const adj = one<{ type: string; approved: number | null; number: number }>('SELECT type, approved_by_user_id AS approved, number FROM stock_adjustments ORDER BY id DESC LIMIT 1');
    expect(adj.type).toBe('count');
    expect(adj.approved).toBe(one<{ id: number }>("SELECT id FROM users WHERE role = 'owner'").id);
    const posted = (await call('owner', 'GET', `/api/stock-counts/${id}`)).json();
    expect(posted).toMatchObject({ status: 'posted', adjustmentNumber: adj.number });
    expect((await call('cashier', 'PUT', `/api/stock-counts/${id}/lines/${a!.productId}`, { countedBase: 1 })).json().error.code).toBe('count.closed');
    expect((await call('owner', 'POST', `/api/stock-counts/${id}/approve`, {})).json().error.code).toBe('count.closed');
    const list = (await call('owner', 'GET', '/api/stock-counts')).json();
    expect(list[0]).toMatchObject({ id, status: 'posted', counted: 2, adjustmentNumber: adj.number });
    expect(list[0].valueDelta).toBeLessThan(0);
    expect((await call('cashier', 'GET', '/api/stock-counts')).json()[0]).not.toHaveProperty('valueDelta');
  });

  it('owner approves directly; an empty count is refused; cancelling leaves stock untouched; Excel by role', async () => {
    const [a] = picks();
    const empty = (await call('owner', 'POST', '/api/stock-counts', {})).json().id;
    expect((await call('owner', 'POST', `/api/stock-counts/${empty}/approve`, {})).json().error.code).toBe('count.empty');
    expect((await call('owner', 'POST', `/api/stock-counts/${empty}/cancel`, {})).statusCode).toBe(200); // one open count at a time

    const mine = (await call('cashier', 'POST', '/api/stock-counts', {})).json().id;
    await call('cashier', 'PUT', `/api/stock-counts/${mine}/lines/${a!.productId}`, { countedBase: 1 });
    expect((await call('cashier', 'POST', `/api/stock-counts/${mine}/cancel`, {})).statusCode).toBe(200);
    expect(stock(a!.productId).q).toBe(a!.qty);
    expect((await call('cashier', 'GET', `/api/stock-counts/${mine}`)).json().status).toBe('cancelled');

    const ownerCount = (await call('owner', 'POST', '/api/stock-counts', {})).json().id;
    expect((await call('cashier', 'POST', `/api/stock-counts/${ownerCount}/cancel`, {})).json().error.code).toBe('auth.forbidden');

    await call('owner', 'PUT', `/api/stock-counts/${ownerCount}/lines/${a!.productId}`, { countedBase: a!.qty + 5 });
    const ExcelJS = (await import('exceljs')).default;
    const sheetText = async (role: Role) => {
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load((await call(role, 'GET', `/api/stock-counts/${ownerCount}.xlsx`)).rawPayload as unknown as ArrayBuffer);
      const rows: unknown[] = [];
      wb.worksheets[0]!.eachRow((r) => rows.push(r.values));
      return JSON.stringify(rows);
    };
    const ownerSheet = await sheetText('owner');
    expect(ownerSheet).toContain('قيمة الفرق');
    expect(ownerSheet).toContain('زيادة');
    expect(await sheetText('cashier')).not.toContain('قيمة');
    const res = (await call('owner', 'POST', `/api/stock-counts/${ownerCount}/approve`, {})).json();
    expect(res.valueDelta).toBeGreaterThan(0);
    expect(stock(a!.productId).q).toBe(a!.qty + 5);
    reconcile();
  });
});
