import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import ExcelJS from 'exceljs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { openDb, type Db } from '../src/db/client';
import { buildApp } from '../src/http/app';
import { IMPORT_COLUMNS } from '../src/services/excel';
import { addDays, today } from '../src/services/context';
import { DEFAULT_PINS } from '../src/seed/defaults';
import { seedDemo } from '../src/seed/demo';

let dir: string;
let db: Db;
let sqlite: Database.Database;
let app: FastifyInstance;
let owner: string;
let cashier: string;

const one = <T>(q: string, ...p: unknown[]) => sqlite.prepare(q).get(...p) as T;
const all = <T>(q: string, ...p: unknown[]) => sqlite.prepare(q).all(...p) as T[];

async function login(role: 'owner' | 'cashier') {
  const users = (await app.inject({ method: 'GET', url: '/api/auth/users' })).json() as { id: number; role: string }[];
  const u = users.find((x) => x.role === role)!;
  return (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { userId: u.id, pin: DEFAULT_PINS[role] } })).json().token as string;
}
function call(token: string, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: unknown) {
  return app.inject({ method, url, payload: payload as object, headers: { authorization: `Bearer ${token}` } });
}

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'herzallah-cat-'));
  ({ db, sqlite } = openDb(path.join(dir, 'shop.db')));
  seedDemo(db);
  app = buildApp(db);
  owner = await login('owner');
  cashier = await login('cashier');
});
afterEach(async () => {
  await app.close();
  sqlite.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const newProduct = (over: Record<string, unknown> = {}) => ({
  name: 'منظف حمامات تجريبي 1 لتر',
  minStockBase: 12,
  trackExpiry: true,
  units: [
    { name: 'حبة', factor: 1, priceRetail: 1000, priceWholesale: 900, priceSuperWholesale: 850, barcodes: ['7290000000011', '7290000000028'] },
    { name: 'كرتونة', factor: 12, priceRetail: 11500, priceWholesale: 10200, priceSuperWholesale: 9800, barcodes: ['7290000000035'] },
  ],
  ...over,
});

describe('products API', () => {
  it('creates a product with units and several barcodes, and finds it by any barcode', async () => {
    const r = await call(owner, 'POST', '/api/products', newProduct());
    expect(r.statusCode).toBe(200);
    const { productId } = r.json();
    const hit = (await call(cashier, 'GET', '/api/products/by-barcode/7290000000028')).json();
    expect(hit.productId).toBe(productId);
    expect(hit.product.units.map((u: { name: string; barcodes: string[] }) => [u.name, u.barcodes])).toEqual([
      ['حبة', ['7290000000011', '7290000000028']],
      ['كرتونة', ['7290000000035']],
    ]);
  });

  it('rejects a barcode used by another product, a missing base unit and duplicate factors', async () => {
    const used = one<{ barcode: string }>(`SELECT barcode FROM unit_barcodes LIMIT 1`).barcode;
    const dup = await call(owner, 'POST', '/api/products', newProduct({ units: [{ name: 'حبة', factor: 1, priceRetail: 1, priceWholesale: 1, priceSuperWholesale: 1, barcodes: [used] }] }));
    expect(dup.json().error.code).toBe('barcode.taken');
    expect(dup.json().error.message).toContain('مستخدم للصنف');
    const noBase = await call(owner, 'POST', '/api/products', newProduct({ units: [{ name: 'كرتونة', factor: 12, priceRetail: 1, priceWholesale: 1, priceSuperWholesale: 1 }] }));
    expect(noBase.json().error.code).toBe('product.base_unit');
    const sameFactor = await call(owner, 'POST', '/api/products', newProduct({
      units: [
        { name: 'حبة', factor: 1, priceRetail: 1, priceWholesale: 1, priceSuperWholesale: 1 },
        { name: 'درزن', factor: 12, priceRetail: 1, priceWholesale: 1, priceSuperWholesale: 1 },
        { name: 'كرتونة', factor: 12, priceRetail: 1, priceWholesale: 1, priceSuperWholesale: 1 },
      ],
    }));
    expect(sameFactor.json().error.code).toBe('unit.factor_duplicate');
  });

  it('edits units and barcodes, deactivates a used unit instead of deleting it, and audits price changes', async () => {
    const p = one<{ id: number }>(`SELECT id FROM products WHERE name='سائل جلي فيري ليمون 1 لتر'`);
    const detail = (await call(owner, 'GET', `/api/products/${p.id}`)).json();
    const [piece, carton] = detail.units;
    // carton is used in invoices → removing it must deactivate, not delete
    const r = await call(owner, 'PUT', `/api/products/${p.id}`, {
      name: detail.name, minStockBase: 24, trackExpiry: true, categoryId: detail.categoryId,
      units: [
        { ...piece, priceRetail: 1300, barcodes: [...piece.barcodes, '7290000000042'] },
        { name: 'درزن', factor: 12 + 0, priceRetail: 14000, priceWholesale: 12500, priceSuperWholesale: 12000, barcodes: [] },
      ].map(({ id, name, factor, priceRetail, priceWholesale, priceSuperWholesale, barcodes }) => ({ id, name, factor, priceRetail, priceWholesale, priceSuperWholesale, barcodes })),
    });
    expect(r.statusCode).toBe(200);
    expect(r.json().units.map((u: { name: string }) => u.name)).toEqual(['حبة', 'درزن']);
    expect(one<{ active: number }>(`SELECT active FROM product_units WHERE id=?`, carton.id).active).toBe(0);
    expect((await call(owner, 'GET', '/api/products/by-barcode/7290000000042')).json().productId).toBe(p.id);
    const audit = one<{ before: string; after: string }>(`SELECT before, after FROM audit_log WHERE action='product.update' ORDER BY id DESC`);
    expect(JSON.parse(audit.before).units[0].retail).toBe(1200);
    expect(JSON.parse(audit.after).units[0].retail).toBe(1300);
  });

  it('generates unique in-store EAN-13 barcodes with a valid check digit', async () => {
    const a = (await call(owner, 'POST', '/api/barcodes/generate')).json().barcode as string;
    const b = (await call(owner, 'POST', '/api/barcodes/generate')).json().barcode as string;
    expect(a).toMatch(/^200\d{10}$/);
    expect(a).not.toBe(b);
    const sum = [...a.slice(0, 12)].reduce((s, d, i) => s + Number(d) * (i % 2 ? 3 : 1), 0);
    expect(Number(a[12])).toBe((10 - (sum % 10)) % 10);
  });

  it('searches tokenized over name, code and barcode and filters by status', async () => {
    const names = async (url: string) => ((await call(cashier, 'GET', url)).json() as { name: string }[]).map((p) => p.name);
    expect(await names('/api/products?q=' + encodeURIComponent('ليمون فيري'))).toEqual(['سائل جلي فيري ليمون 1 لتر']);
    expect(await names('/api/products?q=' + encodeURIComponent('سائب أرضي'))).toEqual(['منظف أرضيات سائب عبوة 1 لتر']);
    const bc = one<{ barcode: string }>(`SELECT b.barcode FROM unit_barcodes b JOIN product_units u ON u.id=b.unit_id JOIN products p ON p.id=u.product_id WHERE p.name='كلور كلوركس 4 لتر' LIMIT 1`).barcode;
    expect(await names('/api/products?q=' + bc)).toEqual(['كلور كلوركس 4 لتر']);
    expect(await names('/api/products?status=low')).toEqual(expect.arrayContaining(['معطر ملابس داوني 1 لتر', 'إسفنج جلي حزمة 3 قطع']));
    expect(await names('/api/products?status=expiring')).toContain('كلور كلوركس 4 لتر');
  });

  it('strips cost and stock value from the cashier response and blocks cashier writes', async () => {
    const asOwner = (await call(owner, 'GET', '/api/products')).json();
    const asCashier = (await call(cashier, 'GET', '/api/products')).json();
    expect(asOwner[0]).toHaveProperty('stockValue');
    expect(asOwner[0]).toHaveProperty('avgCost');
    expect(JSON.stringify(asCashier)).not.toMatch(/stockValue|avgCost|lastCost/);
    const detail = (await call(cashier, 'GET', `/api/products/${asCashier[0].id}`)).json();
    expect(JSON.stringify(detail)).not.toMatch(/stockValue|avgCost|lastCost/);
    const mov = (await call(cashier, 'GET', `/api/products/${asCashier[0].id}/movements`)).json();
    expect(JSON.stringify(mov)).not.toMatch(/"value/);
    expect((await call(cashier, 'POST', '/api/products', newProduct())).statusCode).toBe(403);
    expect((await call(cashier, 'POST', '/api/stock/damage', {})).statusCode).toBe(403);
  });

  it('shows the item movement card with a running balance', async () => {
    const p = one<{ id: number }>(`SELECT id FROM products WHERE name='مطهر ديتول 500 مل'`);
    const mov = (await call(owner, 'GET', `/api/products/${p.id}/movements`)).json() as { label: string; qtyIn: number; qtyOut: number; balance: number; balanceText: string }[];
    expect(mov.map((m) => [m.label, m.qtyIn, m.qtyOut, m.balance])).toEqual([
      ['شراء', 12, 0, 12],
      ['شراء', 24, 0, 36],
      ['بيع', 0, 12, 24],
    ]);
    expect(mov.at(-1)!.balanceText).toBe('2 كرتونة');
  });
});

describe('damage and stock count', () => {
  it('records damage FEFO at average cost as a loss', async () => {
    const p = one<{ id: number; stock_qty: number; stock_value: number }>(`SELECT id, stock_qty, stock_value FROM products WHERE name='سائل جلي فيري ليمون 1 لتر'`);
    const unit = one<{ id: number }>(`SELECT id FROM product_units WHERE product_id=? AND factor=1`, p.id);
    const near = one<{ id: number; qty_remaining: number }>(`SELECT id, qty_remaining FROM batches WHERE product_id=? ORDER BY expiry_date LIMIT 1`, p.id);
    const r = (await call(owner, 'POST', '/api/stock/damage', { productId: p.id, unitId: unit.id, qty: 2, reason: 'كسر' })).json();
    const expected = Math.round((2 * p.stock_value) / p.stock_qty);
    expect(r.value).toBe(expected);
    expect(one<{ qty_remaining: number }>(`SELECT qty_remaining FROM batches WHERE id=?`, near.id).qty_remaining).toBe(near.qty_remaining - 2);
    const after = one<{ stock_qty: number; stock_value: number }>(`SELECT stock_qty, stock_value FROM products WHERE id=?`, p.id);
    expect(after).toEqual({ stock_qty: p.stock_qty - 2, stock_value: p.stock_value - expected });
    expect(one<{ v: number }>(`SELECT SUM(value_delta) v FROM stock_adjustment_items WHERE adjustment_id=?`, r.id).v).toBe(-expected);
    expect(one<{ action: string }>(`SELECT action FROM audit_log ORDER BY id DESC`).action).toBe('stock.damage');
    const dash = (await call(owner, 'GET', '/api/dashboard')).json();
    expect(dash.owner.stockAdjustments).toBe(-expected);
    expect(dash.owner.netProfit).toBe(dash.owner.grossProfit - dash.owner.expenses - expected);
  });

  it('damages a specific batch and refuses more than it holds', async () => {
    const p = one<{ id: number }>(`SELECT id FROM products WHERE name='سائل جلي فيري ليمون 1 لتر'`);
    const unit = one<{ id: number }>(`SELECT id FROM product_units WHERE product_id=? AND factor=1`, p.id);
    const later = one<{ id: number; qty_remaining: number }>(`SELECT id, qty_remaining FROM batches WHERE product_id=? ORDER BY expiry_date DESC LIMIT 1`, p.id);
    await call(owner, 'POST', '/api/stock/damage', { productId: p.id, unitId: unit.id, qty: 3, reason: 'تالف', batchId: later.id });
    expect(one<{ q: number }>(`SELECT qty_remaining q FROM batches WHERE id=?`, later.id).q).toBe(later.qty_remaining - 3);
    const tooMuch = await call(owner, 'POST', '/api/stock/damage', { productId: p.id, unitId: unit.id, qty: later.qty_remaining, reason: 'تالف', batchId: later.id });
    expect(tooMuch.json().error.code).toBe('stock.batch_insufficient');
  });

  it('counts stock in mixed units, books shortages and surpluses at WAC, and audits', async () => {
    const tide = one<{ id: number; stock_qty: number; stock_value: number }>(`SELECT id, stock_qty, stock_value FROM products WHERE name='مسحوق غسيل تايد يدوي 1 كغ'`);
    const tideUnits = all<{ id: number; factor: number }>(`SELECT id, factor FROM product_units WHERE product_id=? ORDER BY factor`, tide.id);
    const mop = one<{ id: number; stock_qty: number; stock_value: number }>(`SELECT id, stock_qty, stock_value FROM products WHERE name='ممسحة أرضيات مع عصا'`);
    const mopBase = one<{ id: number }>(`SELECT id FROM product_units WHERE product_id=? AND factor=1`, mop.id);
    // tide: system 60 (5 cartons) → counted 4 cartons + 7 pieces = 55 (shortage 5); mop: system 18 → counted 20 (surplus 2)
    const lines = [
      { productId: tide.id, parts: [{ unitId: tideUnits[1]!.id, qty: 4 }, { unitId: tideUnits[0]!.id, qty: 7 }] },
      { productId: mop.id, parts: [{ unitId: mopBase.id, qty: 20 }] },
    ];
    const preview = (await call(owner, 'POST', '/api/stock/count/preview', { lines })).json();
    expect(preview.map((l: { delta: number; countedText: string }) => [l.delta, l.countedText])).toEqual([[55 - tide.stock_qty, '4 كرتونة + 7 حبة'], [2, '3 ربطة + 2 حبة']]);
    const shortage = -Math.round((5 * tide.stock_value) / tide.stock_qty);
    const surplus = Math.round((2 * mop.stock_value) / mop.stock_qty);
    expect(preview.map((l: { valueDelta: number }) => l.valueDelta)).toEqual([shortage, surplus]);

    const r = (await call(owner, 'POST', '/api/stock/count', { lines, notes: 'جرد نهاية الشهر' })).json();
    expect(r.valueDelta).toBe(shortage + surplus);
    expect(one<{ q: number }>(`SELECT stock_qty q FROM products WHERE id=?`, tide.id).q).toBe(55);
    expect(one<{ q: number }>(`SELECT stock_qty q FROM products WHERE id=?`, mop.id).q).toBe(20);
    expect(one<{ q: number }>(`SELECT SUM(qty_remaining) q FROM batches WHERE product_id=?`, tide.id).q).toBe(55);
    const audit = JSON.parse(one<{ after: string }>(`SELECT after FROM audit_log WHERE action='stock.count'`).after);
    expect(audit.lines).toHaveLength(2);
    // movements still reconcile with stock
    for (const id of [tide.id, mop.id]) {
      const m = one<{ q: number; v: number }>(`SELECT SUM(qty_base) q, SUM(value) v FROM stock_movements WHERE product_id=?`, id);
      const p = one<{ q: number; v: number }>(`SELECT stock_qty q, stock_value v FROM products WHERE id=?`, id);
      expect(m).toEqual(p);
    }
  });
});

describe('Excel import', () => {
  async function workbook(rows: Record<string, unknown>[]) {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('الأصناف');
    ws.columns = IMPORT_COLUMNS.map((c) => ({ key: c.key, header: c.header }));
    for (const r of rows) ws.addRow(r);
    return Buffer.from(await wb.xlsx.writeBuffer()).toString('base64');
  }
  const expiry = addDays(today(), 300).split('-').reverse().join('/');

  it('serves an Arabic template that previews with no products and no errors', async () => {
    const t = await call(owner, 'GET', '/api/products/import-template');
    expect(t.headers['content-type']).toContain('spreadsheetml');
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(t.rawPayload as unknown as ArrayBuffer);
    expect(wb.worksheets.map((w) => w.name)).toEqual(['الأصناف', 'تعليمات', 'مثال']);
    expect(wb.getWorksheet('الأصناف')!.views[0]!.rightToLeft).toBe(true);
    const preview = (await call(owner, 'POST', '/api/products/import/preview', { file: t.rawPayload.toString('base64') })).json();
    expect(preview).toMatchObject({ products: [], errors: [], rowCount: 0 });
  });

  it('previews, reports every error with its row, and refuses to commit while errors remain', async () => {
    const takenBarcode = one<{ barcode: string }>(`SELECT barcode FROM unit_barcodes LIMIT 1`).barcode;
    const file = await workbook([
      { name: 'منظف جديد', unit: 'كرتونة', factor: 12, retail: 100, wholesale: 90, superWholesale: 85 }, // no base unit
      { name: 'صنف ثاني', unit: 'حبة', factor: 1, retail: 'abc', wholesale: 1, superWholesale: 1 }, // bad price
      { name: 'صنف ثالث', unit: 'حبة', factor: 1, retail: 5, wholesale: 4, superWholesale: 3, barcodes: takenBarcode },
      { name: 'كلور كلوركس 4 لتر', unit: 'حبة', factor: 1, retail: 5, wholesale: 4, superWholesale: 3 }, // exists
      { name: 'صنف رابع', unit: 'حبة', factor: 1, retail: 5, wholesale: 4, superWholesale: 3, openingQty: 5 }, // cost missing
    ]);
    const preview = (await call(owner, 'POST', '/api/products/import/preview', { file })).json();
    expect(preview.errors.map((e: { row: number }) => e.row)).toEqual([2, 3, 4, 5, 6]);
    expect(preview.errors.map((e: { message: string }) => e.message).join(' | ')).toMatch(/وحدة أساسية.*سعر المفرق.*مستخدم في النظام.*موجود مسبقاً.*تكلفة الوحدة/);
    const before = one<{ n: number }>(`SELECT COUNT(*) n FROM products`).n;
    const commit = await call(owner, 'POST', '/api/products/import/commit', { file });
    expect(commit.json().error.code).toBe('import.has_errors');
    expect(one<{ n: number }>(`SELECT COUNT(*) n FROM products`).n).toBe(before);
  });

  it('imports products with units, barcodes, three prices and opening stock with expiry', async () => {
    const file = await workbook([
      { name: 'معطر سجاد ورد 500 مل', category: 'معطرات جديدة', minStock: 12, trackExpiry: 'نعم', unit: 'حبة', factor: 1, retail: 9.5, wholesale: 8, superWholesale: 7.25, barcodes: '7291111111111, 7291111111128', openingQty: 6, unitCost: 6.4, expiry },
      { name: 'معطر سجاد ورد 500 مل', unit: 'كرتونة', factor: 12, retail: 110, wholesale: 94, superWholesale: 85, barcodes: '7291111111135', openingQty: 2, unitCost: 76.8, expiry },
      { name: 'فرشاة تواليت', unit: 'حبة', factor: 1, retail: 7, wholesale: 6, superWholesale: 5.5 },
    ]);
    const preview = (await call(owner, 'POST', '/api/products/import/preview', { file })).json();
    expect(preview.errors).toEqual([]);
    expect(preview.products).toHaveLength(2);
    expect(preview.openingValue).toBe(6 * 640 + 2 * 7680);

    const r = (await call(owner, 'POST', '/api/products/import/commit', { file })).json();
    expect(r).toMatchObject({ products: 2, openingValue: 19200 });
    const p = one<{ id: number; stock_qty: number; stock_value: number; track_expiry: number; min_stock_base: number }>(
      `SELECT id, stock_qty, stock_value, track_expiry, min_stock_base FROM products WHERE name='معطر سجاد ورد 500 مل'`);
    expect(p).toMatchObject({ stock_qty: 30, stock_value: 19200, track_expiry: 1, min_stock_base: 12 });
    expect(all<{ price_super_wholesale: number }>(`SELECT price_super_wholesale FROM product_units WHERE product_id=? ORDER BY factor`, p.id).map((u) => u.price_super_wholesale)).toEqual([725, 8500]);
    expect(one<{ q: number }>(`SELECT SUM(qty_remaining) q FROM batches WHERE product_id=? AND expiry_date=?`, p.id, addDays(today(), 300)).q).toBe(30);
    expect((await call(owner, 'GET', '/api/products/by-barcode/7291111111128')).json().productId).toBe(p.id);
    expect(one<{ type: string }>(`SELECT type FROM stock_adjustments ORDER BY id DESC`).type).toBe('opening');
    // importing the same file again is rejected (products exist now)
    expect((await call(owner, 'POST', '/api/products/import/commit', { file })).json().error.code).toBe('import.has_errors');
  });

  it('exports the catalog in the same layout so it can be re-read', async () => {
    const x = await call(owner, 'GET', '/api/products/export');
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(x.rawPayload as unknown as ArrayBuffer);
    const ws = wb.getWorksheet('الأصناف')!;
    const unitRows = one<{ n: number }>(`SELECT COUNT(*) n FROM product_units WHERE active=1`).n;
    expect(ws.actualRowCount - 1).toBe(unitRows);
  });
});

describe('deleting a product', () => {
  const newProduct = async (name: string, barcode: string) => (await call(owner, 'POST', '/api/products', {
    name, units: [{ name: 'حبة', factor: 1, priceRetail: 500, priceWholesale: 450, priceSuperWholesale: 400, barcodes: [barcode] }],
  })).json() as { productId: number };

  it('deletes a product that never moved, frees its barcode and writes an audit row', async () => {
    const { productId } = await newProduct('صنف بالخطأ', '7000000000011');
    expect((await call(owner, 'POST', '/api/pos/quick-picks/pin', { productId, pinned: true })).statusCode).toBe(200);
    expect((await call(cashier, 'DELETE', `/api/products/${productId}`)).statusCode).toBe(403);
    const r = await call(owner, 'DELETE', `/api/products/${productId}`);
    expect(r.statusCode).toBe(200);
    expect(all(`SELECT id FROM products WHERE id=?`, productId)).toHaveLength(0);
    expect(all(`SELECT id FROM product_units WHERE product_id=?`, productId)).toHaveLength(0);
    expect(all(`SELECT barcode FROM unit_barcodes WHERE barcode='7000000000011'`)).toHaveLength(0);
    expect(one<{ n: number }>(`SELECT COUNT(*) n FROM audit_log WHERE action='product.delete' AND entity_id=?`, productId).n).toBe(1);
    const qp = one<{ value: string } | undefined>(`SELECT value FROM settings WHERE key='pos.quick_picks'`);
    expect(qp ? (JSON.parse(qp.value) as number[]).includes(productId) : false).toBe(false);
    // the barcode can be reused by a new product
    expect((await newProduct('صنف صحيح', '7000000000011')).productId).toBeGreaterThan(0);
  });

  it('refuses a product with stock movements and keeps it intact', async () => {
    const moved = one<{ id: number }>(`SELECT product_id id FROM stock_movements LIMIT 1`);
    const r = await call(owner, 'DELETE', `/api/products/${moved.id}`);
    expect(r.statusCode).toBe(400);
    expect(r.json().error.code).toBe('product.has_activity');
    expect(all(`SELECT id FROM products WHERE id=?`, moved.id)).toHaveLength(1);
  });
});
