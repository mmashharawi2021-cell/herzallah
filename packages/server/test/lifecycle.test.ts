/**
 * End-to-end CRUD & lifecycle audit (before 1.3.0): every create / edit / delete / cancel / restore path,
 * driven through the HTTP API against a real SQLite file, reconciling stock, ledgers and boxes to the agora.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { matchSmartInvoiceItem, matchSupplier, parseSmartInvoiceJson } from '@herzallah/shared';
import { openDb, type Db } from '../src/db/client';
import { buildApp } from '../src/http/app';
import { BackupManager, encryptBackup } from '../src/services/backup';
import { addDays, today } from '../src/services/context';
import { DEFAULT_PINS } from '../src/seed/defaults';
import { seedDemo } from '../src/seed/demo';

let dir: string;
let file: string;
let db: Db;
let sqlite: Database.Database;
let app: FastifyInstance;
let backups: BackupManager;
const tokens = { owner: '', cashier: '' };
type Role = keyof typeof tokens;

const one = <T>(q: string, ...p: unknown[]) => sqlite.prepare(q).get(...p) as T;
const all = <T>(q: string, ...p: unknown[]) => sqlite.prepare(q).all(...p) as T[];
const call = (role: Role, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: object) =>
  app.inject({ method, url, headers: { authorization: `Bearer ${tokens[role]}` }, ...(payload ? { payload } : {}) });
const ok = async (role: Role, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: object) => {
  const r = await call(role, method, url, payload);
  expect(r.statusCode, `${method} ${url}: ${r.body}`).toBe(200);
  return r.json();
};
const errCode = async (role: Role, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: object) => {
  const r = await call(role, method, url, payload);
  expect(r.statusCode, `${method} ${url} should fail`).toBeGreaterThanOrEqual(400);
  expect(r.json().error.message, 'error message is Arabic').toMatch(/[؀-ۿ]/);
  return r.json().error.code as string;
};

const method = (name: string) => one<{ id: number }>('SELECT id FROM payment_methods WHERE name = ?', name).id;
const customer = (name: string) => one<{ id: number }>('SELECT id FROM customers WHERE name = ?', name).id;
const walkIn = () => one<{ id: number }>('SELECT id FROM customers WHERE is_walk_in = 1').id;
const supplierId = () => one<{ id: number }>('SELECT id FROM suppliers ORDER BY id LIMIT 1').id;
const balance = (type: 'customer' | 'supplier', id: number) => {
  const v = one<{ v: number | null }>('SELECT SUM(debit - credit) AS v FROM party_ledger WHERE party_type = ? AND party_id = ?', type, id).v ?? 0;
  return type === 'customer' ? v : -v;
};
const box = (methodName: string) => {
  const s = one<{ id: number }>("SELECT id FROM cash_sessions WHERE status = 'open'").id;
  const opening = one<{ v: number }>('SELECT opening_amount AS v FROM session_counts WHERE session_id = ? AND payment_method_id = ?', s, method(methodName)).v;
  const moved = one<{ v: number | null }>("SELECT SUM(CASE WHEN direction = 'in' THEN foreign_amount ELSE -foreign_amount END) AS v FROM cash_transactions WHERE session_id = ? AND payment_method_id = ?", s, method(methodName)).v ?? 0;
  return opening + moved;
};
const stock = (productId: number) => one<{ q: number; v: number }>('SELECT stock_qty AS q, stock_value AS v FROM products WHERE id = ?', productId);
/** Stock, batches, ledgers and boxes are always the sum of their movements (AGENTS.md invariants). */
function reconcile() {
  for (const p of all<{ id: number; q: number; v: number }>('SELECT id, stock_qty AS q, stock_value AS v FROM products')) {
    const m = one<{ q: number | null; v: number | null }>('SELECT SUM(qty_base) AS q, SUM(value) AS v FROM stock_movements WHERE product_id = ?', p.id);
    expect({ id: p.id, q: m.q ?? 0, v: m.v ?? 0 }).toEqual({ id: p.id, q: p.q, v: p.v });
  }
  for (const b of all<{ id: number; r: number }>('SELECT id, qty_remaining AS r FROM batches')) expect(b.r).toBeGreaterThanOrEqual(0);
}
/** A non-expiry product with a base unit priced for sale. */
const piece = () => one<{ productId: number; unitId: number; price: number; wholesale: number }>(`
  SELECT p.id AS productId, u.id AS unitId, u.price_retail AS price, u.price_wholesale AS wholesale FROM products p
  JOIN product_units u ON u.product_id = p.id AND u.factor = 1 WHERE p.track_expiry = 0 AND p.stock_qty > 20 ORDER BY p.id LIMIT 1`);

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'herzallah-lifecycle-'));
  file = path.join(dir, 'shop.db');
  ({ db, sqlite } = openDb(file));
  seedDemo(db);
  backups = new BackupManager(db, sqlite, file);
  backups.setConfig({ localFolder: path.join(dir, 'backups'), keep: 30, supabase: { url: null, bucket: 'backups', enabled: false } });
  app = buildApp(db, { backupManager: backups });
  for (const role of ['owner', 'cashier'] as const) {
    const userId = one<{ id: number }>('SELECT id FROM users WHERE role = ?', role).id;
    tokens[role] = (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { userId, pin: DEFAULT_PINS[role] } })).json().token;
  }
});

afterEach(async () => {
  await app.close();
  if (sqlite.open) sqlite.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

// =============================================================================================== 1. master data
describe('1. master data: categories, products, customers, suppliers', () => {
  it('category: create, rename, refuse delete while used, delete once empty', async () => {
    const { id } = await ok('owner', 'POST', '/api/categories', { name: 'مطهرات' });
    await ok('owner', 'PATCH', `/api/categories/${id}`, { name: 'مطهرات ومعقمات' });
    expect((await ok('owner', 'GET', '/api/categories')).some((c: { id: number; name: string }) => c.id === id && c.name === 'مطهرات ومعقمات')).toBe(true);
    const p = await ok('owner', 'POST', '/api/products', { name: 'ديتول 500 مل', categoryId: id, units: [{ name: 'حبة', factor: 1, priceRetail: 1500, priceWholesale: 1400, priceSuperWholesale: 1300 }] });
    expect(await errCode('owner', 'DELETE', `/api/categories/${id}`)).toBe('category.in_use');
    expect(await errCode('cashier', 'POST', '/api/categories', { name: 'x' })).toBe('auth.forbidden');
    const detail = await ok('owner', 'GET', `/api/products/${p.productId}`);
    await ok('owner', 'PUT', `/api/products/${p.productId}`, {
      name: detail.name, categoryId: null, units: detail.units.map((u: Record<string, unknown>) => ({ id: u.id, name: u.name, factor: u.factor, priceRetail: u.priceRetail, priceWholesale: u.priceWholesale, priceSuperWholesale: u.priceSuperWholesale, barcodes: u.barcodes })),
    });
    await ok('owner', 'DELETE', `/api/categories/${id}`);
  });

  it('product: create with units, barcodes and purchase cost; edit; stop selling; reactivate; delete only when unused', async () => {
    const created = await ok('owner', 'POST', '/api/products', {
      name: 'صابون نابلسي 150 غم', purchaseCost: 250, trackExpiry: false, minStockBase: 12,
      units: [
        { name: 'حبة', factor: 1, priceRetail: 400, priceWholesale: 350, priceSuperWholesale: 320, barcodes: ['2009990000017'], isDefaultSale: true },
        { name: 'كرتونة', factor: 24, priceRetail: 9000, priceWholesale: 8000, priceSuperWholesale: 7500, barcodes: ['2009990000024'], isDefaultPurchase: true },
      ],
    });
    const id = created.productId as number;
    const detail = await ok('owner', 'GET', `/api/products/${id}`);
    expect(detail).toMatchObject({ lastCostAgorot: 250, lastCostBaseQty: 1, active: true });
    expect((await ok('cashier', 'GET', '/api/products/by-barcode/2009990000024')).unitId).toBe(detail.units[1].id);
    expect(await ok('cashier', 'GET', `/api/products/${id}`)).not.toHaveProperty('lastCostAgorot');

    // edit: rename, new barcode on the pack, new retail price
    const units = detail.units.map((u: Record<string, unknown>) => ({ id: u.id, name: u.name, factor: u.factor, priceRetail: u.priceRetail, priceWholesale: u.priceWholesale, priceSuperWholesale: u.priceSuperWholesale, barcodes: u.barcodes }));
    units[0].priceRetail = 450;
    units[1].barcodes = [...(units[1].barcodes as string[]), '2009990000031'];
    const edited = await ok('owner', 'PUT', `/api/products/${id}`, { name: 'صابون نابلسي أصلي 150 غم', minStockBase: 12, units });
    expect(edited.name).toBe('صابون نابلسي أصلي 150 غم');
    expect(edited.units[0].priceRetail).toBe(450);
    expect((await ok('cashier', 'GET', '/api/products/by-barcode/2009990000031')).productId).toBe(id);

    // a product in a draft (no stock movement yet) can't be deleted either
    await ok('owner', 'POST', '/api/purchases', { supplierId: supplierId(), lines: [{ productId: id, unitId: units[1].id, qty: 1, unitCost: 6000 }] });
    expect(await errCode('owner', 'DELETE', `/api/products/${id}`)).toBe('product.has_activity');

    // stop selling: the POS search hides it client-side and the server refuses the sale
    await ok('owner', 'POST', `/api/products/${id}/active`, { active: false });
    expect((await ok('owner', 'GET', '/api/products?status=inactive')).map((p: { id: number }) => p.id)).toContain(id);
    const draft = await ok('cashier', 'PUT', '/api/drafts', { customerId: walkIn(), priceTier: 'retail', lines: [{ productId: id, unitId: units[0].id, qty: 1, unitPrice: 450 }] });
    expect(await errCode('cashier', 'POST', `/api/drafts/${draft.id}/post`, { payments: [{ methodId: method('نقدي شيكل'), amount: 450 }] })).toBe('product.inactive');
    // reactivate → the same draft posts
    await ok('owner', 'POST', `/api/products/${id}/active`, { active: true });
    await ok('cashier', 'POST', `/api/drafts/${draft.id}/post`, { payments: [{ methodId: method('نقدي شيكل'), amount: 450 }] });
    expect(await errCode('owner', 'POST', '/api/products/999999/active', { active: true })).toBe('product.not_found');
    reconcile();

    // an unused product (e.g. a duplicate) is deleted and frees its barcode
    const dup = await ok('owner', 'POST', '/api/products', { name: 'مكرر بالخطأ', units: [{ name: 'حبة', factor: 1, priceRetail: 100, priceWholesale: 100, priceSuperWholesale: 100, barcodes: ['2009990000048'] }] });
    await ok('owner', 'DELETE', `/api/products/${dup.productId}`);
    expect(await errCode('owner', 'GET', '/api/products/by-barcode/2009990000048')).toBe('barcode.not_found');
  });

  it('customer: create, edit, statement follows; delete only when unused; never the walk-in', async () => {
    const { id } = await ok('owner', 'POST', '/api/customers', { name: 'بقالة السعادة', phone: '0599111222', priceTier: 'wholesale', creditLimit: 50000, openingBalance: 12000, openingDate: addDays(today(), -10) });
    expect(balance('customer', id)).toBe(12000);
    await ok('owner', 'PUT', `/api/customers/${id}`, { name: 'بقالة السعادة الجديدة', phone: '0599111222', priceTier: 'retail', creditLimit: 50000, openingBalance: 15000 });
    const st = await ok('owner', 'GET', `/api/customers/${id}/statement`);
    expect(st.closingBalance).toBe(15000);
    expect(st.rows).toHaveLength(1);
    expect(st.rows[0].date).toBe(addDays(today(), -10)); // editing the amount keeps the opening date
    expect(await errCode('owner', 'DELETE', `/api/customers/${id}`)).toBe('customer.has_balance');
    await ok('owner', 'PUT', `/api/customers/${id}`, { name: 'بقالة السعادة الجديدة', priceTier: 'retail', creditLimit: 50000, openingBalance: 0 });
    expect(await errCode('cashier', 'DELETE', `/api/customers/${id}`)).toBe('auth.forbidden');
    // a held invoice is activity too
    const held = await ok('cashier', 'PUT', '/api/drafts', { customerId: id, priceTier: 'retail', lines: [{ ...piece(), qty: 1, unitPrice: piece().price }] });
    await ok('cashier', 'POST', `/api/drafts/${held.id}/hold`, {});
    expect(await errCode('owner', 'DELETE', `/api/customers/${id}`)).toBe('customer.has_activity');
    await ok('cashier', 'DELETE', `/api/drafts/${held.id}`);
    await ok('owner', 'DELETE', `/api/customers/${id}`);
    expect(one<{ n: number }>('SELECT COUNT(*) AS n FROM customers WHERE id = ?', id).n).toBe(0);
    expect(one<{ n: number }>("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'customer.delete' AND entity_id = ?", id).n).toBe(1);
    expect(await errCode('owner', 'DELETE', `/api/customers/${walkIn()}`)).toBe('customer.walk_in');
    expect(await errCode('owner', 'DELETE', `/api/customers/${customer('سوبرماركت الأمل')}`)).toBe('customer.has_activity');
  });

  it('supplier: create, edit, delete unused, refuse with purchases', async () => {
    const { id } = await ok('owner', 'POST', '/api/suppliers', { name: 'شركة الشروق', phone: '082000000' });
    await ok('owner', 'PUT', `/api/suppliers/${id}`, { name: 'شركة الشروق للتجارة', phone: '082000001', openingBalance: 0 });
    expect((await ok('owner', 'GET', `/api/suppliers/${id}`)).name).toBe('شركة الشروق للتجارة');
    expect(await errCode('cashier', 'GET', `/api/suppliers/${id}`)).toBe('auth.forbidden');
    await ok('owner', 'DELETE', `/api/suppliers/${id}`);
    expect(await errCode('owner', 'DELETE', `/api/suppliers/${supplierId()}`)).toBe('supplier.has_activity');
  });
});

// =============================================================================================== 2. POS
describe('2. POS lifecycle: credit + multi-currency + discount, returns, void, all to the agora', () => {
  it('sells on account with USD and an invoice discount, returns it in two steps, and everything returns exactly', async () => {
    const p = piece();
    const amal = customer('سوبرماركت الأمل');
    const before = { stock: stock(p.productId), bal: balance('customer', amal), ils: box('نقدي شيكل'), usd: box('نقدي دولار') };
    const usdRate = one<{ r: number }>("SELECT rate_micro AS r FROM exchange_rates WHERE currency = 'USD'").r;
    // 10 pieces at wholesale, invoice discount 2% (within the cashier limit)
    const gross = p.wholesale * 10;
    const discount = Math.floor(gross * 0.02);
    const total = gross - discount;
    const draft = await ok('cashier', 'PUT', '/api/drafts', { customerId: amal, priceTier: 'wholesale', invoiceDiscount: discount, lines: [{ productId: p.productId, unitId: p.unitId, qty: 10, unitPrice: p.wholesale }] });
    const usdIls = Math.round((500 * usdRate) / 1_000_000); // $5
    const sale = await ok('cashier', 'POST', `/api/drafts/${draft.id}/post`, { payments: [{ methodId: method('نقدي شيكل'), amount: 1000 }, { methodId: method('نقدي دولار'), amount: 500 }] });
    expect(sale).toMatchObject({ total, paid: 1000 + usdIls, onAccount: total - 1000 - usdIls });
    expect(balance('customer', amal) - before.bal).toBe(sale.onAccount);
    expect(box('نقدي شيكل') - before.ils).toBe(1000);
    expect(box('نقدي دولار') - before.usd).toBe(500);
    expect(stock(p.productId).q).toBe(before.stock.q - 10);
    const cogs = one<{ c: number }>('SELECT SUM(cogs) AS c FROM sales_invoice_items WHERE invoice_id = ?', sale.id).c;
    expect(before.stock.v - stock(p.productId).v).toBe(cogs);

    // return 3 to the account (cashier + owner PIN), then the remaining 7 in cash
    const item = sale.invoice.items[0].id;
    const r1 = await call('cashier', 'POST', '/api/returns', { invoiceId: sale.id, lines: [{ invoiceItemId: item, qty: 3 }], refund: { type: 'account' } });
    expect(r1.statusCode).toBe(403);
    const first = await ok('cashier', 'POST', '/api/returns', { invoiceId: sale.id, lines: [{ invoiceItemId: item, qty: 3 }], refund: { type: 'account' }, ownerPin: DEFAULT_PINS.owner });
    const ilsBeforeRefund = box('نقدي شيكل');
    const second = await ok('cashier', 'POST', '/api/returns', { invoiceId: sale.id, lines: [{ invoiceItemId: item, qty: 7 }], refund: { type: 'cash', methodId: method('نقدي شيكل') }, ownerPin: DEFAULT_PINS.owner });
    expect(first.total + second.total).toBe(total); // the discount share is exact across partial returns
    expect(ilsBeforeRefund - box('نقدي شيكل')).toBe(second.total);
    expect(stock(p.productId)).toEqual(before.stock); // qty and value back to the agora
    expect(balance('customer', amal) - before.bal).toBe(sale.onAccount - first.total);
    expect(await errCode('owner', 'POST', `/api/sales/${sale.id}/void`, {})).toBe('invoice.has_returns');
    expect(await errCode('cashier', 'POST', '/api/returns', { invoiceId: sale.id, lines: [{ invoiceItemId: item, qty: 1 }], refund: { type: 'account' }, ownerPin: DEFAULT_PINS.owner })).toBe('return.too_much');
    reconcile();
  });

  it('voids a mixed-currency sale: stock, customer and every box go back exactly', async () => {
    const p = piece();
    const amal = customer('سوبرماركت الأمل');
    const before = { stock: stock(p.productId), bal: balance('customer', amal), ils: box('نقدي شيكل'), usd: box('نقدي دولار'), pal: box('بال باي') };
    const draft = await ok('cashier', 'PUT', '/api/drafts', { customerId: amal, priceTier: 'wholesale', lines: [{ productId: p.productId, unitId: p.unitId, qty: 4, unitPrice: p.wholesale }] });
    const sale = await ok('cashier', 'POST', `/api/drafts/${draft.id}/post`, { payments: [{ methodId: method('نقدي دولار'), amount: 100 }, { methodId: method('بال باي'), amount: 200, reference: 'PP-9' }] });
    expect(sale.onAccount).toBeGreaterThan(0);
    await ok('cashier', 'POST', `/api/sales/${sale.id}/void`, { ownerPin: DEFAULT_PINS.owner, reason: 'خطأ' });
    expect({ stock: stock(p.productId), bal: balance('customer', amal), ils: box('نقدي شيكل'), usd: box('نقدي دولار'), pal: box('بال باي') }).toEqual(before);
    expect(await errCode('owner', 'POST', `/api/sales/${sale.id}/void`, {})).toBe('invoice.not_posted');
    reconcile();
  });

  it('draft lifecycle for both roles: autosave, hold, resume, delete', async () => {
    const p = piece();
    for (const role of ['owner', 'cashier'] as const) {
      const d = await ok(role, 'PUT', '/api/drafts', { customerId: walkIn(), priceTier: 'retail', lines: [{ ...p, qty: 1, unitPrice: p.price }] });
      await ok(role, 'PUT', '/api/drafts', { id: d.id, customerId: walkIn(), priceTier: 'retail', lines: [{ ...p, qty: 3, unitPrice: p.price }] });
      expect((await ok(role, 'GET', '/api/drafts/current')).lines[0].qty).toBe(3);
      await ok(role, 'POST', `/api/drafts/${d.id}/hold`, { label: role });
      expect(await ok(role, 'GET', '/api/drafts/current')).toBeNull();
      expect((await ok(role, 'POST', `/api/drafts/${d.id}/resume`, {})).lines[0].qty).toBe(3);
      await ok(role, 'DELETE', `/api/drafts/${d.id}`);
      expect(await errCode(role, 'GET', `/api/drafts/${d.id}`)).toBe('draft.not_found');
    }
    expect(one<{ n: number }>("SELECT COUNT(*) AS n FROM stock_movements WHERE ref_type = 'sale' AND ref_id IN (SELECT id FROM sales_invoices WHERE status IN ('draft', 'held'))").n).toBe(0);
  });
});

// =============================================================================================== 3. purchases
describe('3. purchases, quick product, smart import, purchase returns, database upgrade', () => {
  it('quick-adds a product inside a purchase and buys it in packs, paid partly, with a bonus line and an expiry batch', async () => {
    const created = await ok('owner', 'POST', '/api/products', {
      name: 'معطر أرضيات لافندر 1 لتر', trackExpiry: true, purchaseCost: 500,
      units: [{ name: 'حبة', factor: 1, priceRetail: 800, priceWholesale: 750, priceSuperWholesale: 700 }, { name: 'كرتونة', factor: 12, priceRetail: 9000, priceWholesale: 8500, priceSuperWholesale: 8000, isDefaultPurchase: true }],
    });
    const detail = await ok('owner', 'GET', `/api/products/${created.productId}`);
    const pack = detail.units.find((u: { factor: number }) => u.factor === 12);
    const base = detail.units.find((u: { factor: number }) => u.factor === 1);
    const sup = supplierId();
    const supBefore = balance('supplier', sup);
    const ilsBefore = box('نقدي شيكل');
    const expiry = addDays(today(), 200);
    const res = await ok('owner', 'POST', '/api/purchases', {
      supplierId: sup, supplierInvoiceNo: 'Q-1', discount: 100,
      lines: [{ productId: created.productId, unitId: pack.id, qty: 2, unitCost: 6000, expiryDate: expiry }, { productId: created.productId, unitId: base.id, qty: 6, unitCost: 0, isBonus: true, expiryDate: expiry }],
      payments: [{ methodId: method('نقدي شيكل'), amount: 5000 }],
    });
    expect(res).toMatchObject({ total: 11900, paid: 5000 });
    expect(balance('supplier', sup) - supBefore).toBe(11900 - 5000);
    expect(ilsBefore - box('نقدي شيكل')).toBe(5000);
    expect(stock(created.productId)).toEqual({ q: 30, v: 11900 }); // bonus pieces at zero value
    expect(all<{ r: number }>('SELECT qty_remaining AS r FROM batches WHERE product_id = ? ORDER BY id', created.productId).map((b) => b.r)).toEqual([24, 6]);
    expect((await ok('owner', 'GET', `/api/products/${created.productId}`)).lastCostAgorot).toBe(11900); // the paid line, not the bonus
    reconcile();
  });

  it('runs the smart-import flow: new supplier, a new and a matched product, and a retry that does not duplicate', async () => {
    const products = await ok('owner', 'GET', '/api/products');
    const known = products.find((p: { units: { barcodes: string[] }[] }) => p.units.some((u) => u.barcodes.length)) as { id: number; name: string; units: { id: number; factor: number; barcodes: string[] }[] };
    const knownUnit = known.units.find((u) => u.barcodes.length)!;
    const payload = parseSmartInvoiceJson(`\`\`\`json
{ "supplierName": "مؤسسة الفجر للتوزيع", "invoiceNumber": "F-77", "invoiceDate": "${today()}",
  "items": [
    { "code": "${knownUnit.barcodes[0]}", "name": "${known.name}", "packSize": ${knownUnit.factor}, "qty": 2, "unitPrice": "1,200.50", "isBonus": "false" },
    { "name": "منظف زجاج جديد 750 مل", "unitName": "كرتونة", "packSize": 12, "qty": 1, "unitPrice": "٩٦", "retailPrice": 10 }
  ] }
\`\`\``);
    expect(matchSupplier(payload.supplierName, await ok('owner', 'GET', '/api/suppliers'))).toBeNull();
    const matched = matchSmartInvoiceItem(payload.items[0]!, products);
    expect(matched).toMatchObject({ product: { id: known.id }, matchedBy: 'barcode', unitMismatch: false });
    expect(matchSmartInvoiceItem(payload.items[1]!, products)).toBeNull();

    // attempt 1: supplier + new product created, then the purchase fails (e.g. power cut / invalid date)
    const sup = await ok('owner', 'POST', '/api/suppliers', { name: payload.supplierName });
    const fresh = await ok('owner', 'POST', '/api/products', {
      name: payload.items[1]!.name, purchaseCost: 800,
      units: [{ name: 'حبة', factor: 1, priceRetail: 1000, priceWholesale: 1000, priceSuperWholesale: 1000, isDefaultSale: true },
        { name: 'كرتونة', factor: 12, priceRetail: 12000, priceWholesale: 12000, priceSuperWholesale: 12000, isDefaultPurchase: true }],
    });
    expect(await errCode('owner', 'POST', '/api/purchases', { supplierId: sup.id, date: '2026-13-40', lines: [{ productId: known.id, unitId: knownUnit.id, qty: 2, unitCost: 120050 }] })).toBe('validation');

    // attempt 2: the modal re-matches by normalized name, so the product is reused, not created again
    const again = await ok('owner', 'GET', '/api/products');
    expect(matchSmartInvoiceItem({ ...payload.items[1]!, name: payload.items[1]!.name.replace('ة', 'ه') }, again)).toMatchObject({ product: { id: fresh.productId }, matchedBy: 'exact_name', unitMismatch: false });
    const freshPack = (await ok('owner', 'GET', `/api/products/${fresh.productId}`)).units.find((u: { factor: number }) => u.factor === 12);
    const posted = await ok('owner', 'POST', '/api/purchases', {
      supplierId: sup.id, supplierInvoiceNo: payload.invoiceNumber, date: payload.invoiceDate,
      lines: [{ productId: known.id, unitId: knownUnit.id, qty: 2, unitCost: 120050 }, { productId: fresh.productId, unitId: freshPack.id, qty: 1, unitCost: 9600 }],
    });
    expect(posted.total).toBe(2 * 120050 + 9600);
    expect(one<{ n: number }>("SELECT COUNT(*) AS n FROM products WHERE name = 'منظف زجاج جديد 750 مل'").n).toBe(1);
    expect(balance('supplier', sup.id)).toBe(posted.total);
    reconcile();
  });

  it('upgrades a v1.2.2 database (migrations up to 0001) to 0002 – 0006 without losing a record', async () => {
    const p = piece();
    const pur = await ok('owner', 'POST', '/api/purchases', { supplierId: supplierId(), lines: [{ productId: p.productId, unitId: p.unitId, qty: 5, unitCost: 300 }] });
    await ok('owner', 'POST', '/api/purchase-returns', { purchaseId: pur.id, supplierId: supplierId(), lines: [{ purchaseItemId: pur.purchase.items[0].id, qty: 2 }], refund: { type: 'account' } });
    await app.close();

    // a real v1.2.2 file: only migrations 0000 + 0001, then the shop's data copied column by column
    const oldMigrations = path.join(dir, 'migrations-v1.2.2');
    fs.cpSync(path.resolve('packages/server/drizzle'), oldMigrations, { recursive: true });
    const journalFile = path.join(oldMigrations, 'meta', '_journal.json');
    const journal = JSON.parse(fs.readFileSync(journalFile, 'utf8')) as { entries: { idx: number; tag: string }[] };
    for (const e of journal.entries.filter((x) => x.idx > 1)) fs.rmSync(path.join(oldMigrations, `${e.tag}.sql`));
    journal.entries = journal.entries.filter((x) => x.idx <= 1);
    fs.writeFileSync(journalFile, JSON.stringify(journal));
    const oldFile = path.join(dir, 'v122.db');
    const old = openDb(oldFile, { migrationsFolder: oldMigrations });
    expect(old.sqlite.prepare("SELECT COUNT(*) FROM pragma_table_info('expenses') WHERE name = 'status'").pluck().get()).toBe(0);
    old.sqlite.pragma('foreign_keys = OFF');
    old.sqlite.exec(`ATTACH DATABASE '${file.replace(/'/g, "''")}' AS cur`);
    const tables = (old.sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '__drizzle%'").all() as { name: string }[]).map((t) => t.name);
    for (const t of tables) {
      const cols = (old.sqlite.prepare(`SELECT name FROM pragma_table_info('${t}')`).all() as { name: string }[]).map((c) => `"${c.name}"`).join(', ');
      old.sqlite.exec(`INSERT INTO main."${t}" (${cols}) SELECT ${cols} FROM cur."${t}"`);
    }
    old.sqlite.exec('DETACH DATABASE cur');
    sqlite.close();
    ({ db, sqlite } = old);
    file = oldFile;
    const counts = () => Object.fromEntries(tables.map((t) => [t, one<{ n: number }>(`SELECT COUNT(*) AS n FROM "${t}"`).n]));
    const money = () => ({
      ledger: all('SELECT party_type, party_id, SUM(debit - credit) AS b FROM party_ledger GROUP BY 1, 2 ORDER BY 1, 2'),
      stock: all('SELECT id, stock_qty, stock_value FROM products ORDER BY id'),
      cash: all('SELECT payment_method_id, direction, SUM(foreign_amount) AS a FROM cash_transactions GROUP BY 1, 2 ORDER BY 1, 2'),
    });
    const beforeCounts = counts();
    const beforeMoney = money();
    expect(beforeCounts.purchase_return_items).toBe(1);
    sqlite.close();

    ({ db, sqlite } = openDb(file)); // what the 1.3.0 app does on first start
    expect(one<{ n: number }>('SELECT COUNT(*) AS n FROM __drizzle_migrations').n).toBeGreaterThanOrEqual(8); // 0000–0006
    expect(counts()).toEqual(beforeCounts);
    expect(money()).toEqual(beforeMoney);
    expect(all<{ s: string }>('SELECT DISTINCT status AS s FROM expenses').map((r) => r.s)).toEqual(['posted']);
    expect(one<{ linked: number }>('SELECT purchase_item_id = ? AS linked FROM purchase_return_items', pur.purchase.items[0].id).linked).toBe(1);
    expect(sqlite.pragma('foreign_key_check')).toEqual([]);
    backups = new BackupManager(db, sqlite, file);
    app = buildApp(db, { backupManager: backups });
    for (const role of ['owner', 'cashier'] as const) {
      const userId = one<{ id: number }>('SELECT id FROM users WHERE role = ?', role).id;
      tokens[role] = (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { userId, pin: DEFAULT_PINS[role] } })).json().token;
    }
    const items = (await ok('owner', 'GET', `/api/purchases/${pur.id}`)).items;
    expect(items[0].returnedBase).toBe(2);
    await ok('owner', 'POST', '/api/purchase-returns', { purchaseId: pur.id, supplierId: supplierId(), lines: [{ purchaseItemId: items[0].id, qty: 3 }], refund: { type: 'account' } });
    expect(await errCode('owner', 'POST', '/api/purchase-returns', { purchaseId: pur.id, supplierId: supplierId(), lines: [{ purchaseItemId: items[0].id, qty: 1 }], refund: { type: 'account' } })).toBe('purchase_return.too_much');
    reconcile();
  });
});

// =============================================================================================== 4. cash & vouchers
describe('4. day, vouchers, expenses, transfers, clearing — and cancelling them', () => {
  it('cancels a receipt: customer and both boxes go back; double cancel and cashier are refused', async () => {
    const amal = customer('سوبرماركت الأمل');
    const before = { bal: balance('customer', amal), ils: box('نقدي شيكل'), usd: box('نقدي دولار') };
    const v = await ok('cashier', 'POST', '/api/vouchers/receipt', { customerId: amal, payments: [{ methodId: method('نقدي شيكل'), amount: 5000 }, { methodId: method('نقدي دولار'), amount: 1000 }] });
    expect(before.bal - balance('customer', amal)).toBe(v.amountIls);
    expect(await errCode('cashier', 'POST', `/api/vouchers/${v.id}/void`, {})).toBe('auth.forbidden');
    const voided = await ok('owner', 'POST', `/api/vouchers/${v.id}/void`, { reason: 'سند مكرر' });
    expect(voided.status).toBe('voided');
    expect({ bal: balance('customer', amal), ils: box('نقدي شيكل'), usd: box('نقدي دولار') }).toEqual(before);
    expect(await errCode('owner', 'POST', `/api/vouchers/${v.id}/void`, {})).toBe('voucher.not_posted');
    const st = await ok('owner', 'GET', `/api/customers/${amal}/statement`);
    const rows = st.rows.filter((r: { docId: number; docType: string }) => r.docId === v.id && ['receipt', 'receipt_void'].includes(r.docType));
    expect(rows.map((r: { label: string; docStatus: string; docNumber: number }) => [r.label, r.docStatus, r.docNumber])).toEqual([['سند قبض', 'voided', v.number], ['إلغاء سند قبض', 'voided', v.number]]);
    expect(one<{ n: number }>("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'voucher.void' AND entity_id = ?", v.id).n).toBe(1);
  });

  it('cancels a supplier payment (masked for the cashier) and a clearing voucher (no box touched)', async () => {
    const sup = supplierId();
    const amal = customer('سوبرماركت الأمل');
    const before = { sup: balance('supplier', sup), cust: balance('customer', amal), bank: box('بنك فلسطين') };
    const pay = await ok('owner', 'POST', '/api/vouchers/payment', { supplierId: sup, payments: [{ methodId: method('بنك فلسطين'), amount: 7000, reference: 'TRX-1' }] });
    await ok('owner', 'POST', `/api/vouchers/${pay.id}/void`, {});
    const cashier = await ok('cashier', 'GET', '/api/cash-movements');
    expect(cashier.some((m: { type: string }) => ['payment', 'payment_void'].includes(m.type))).toBe(false);
    const masked = cashier.filter((m: { type: string; amount: number }) => m.type === 'admin' && m.amount === 7000);
    expect(masked.map((m: { direction: string }) => m.direction).sort()).toEqual(['in', 'out']);

    const cashRowsBefore = one<{ n: number }>('SELECT COUNT(*) AS n FROM cash_transactions').n;
    const clr = await ok('owner', 'POST', '/api/vouchers/clearing', { customerId: amal, supplierId: sup, amount: 3000, reference: 'BOP-55' });
    const voidedClr = await ok('owner', 'POST', `/api/vouchers/clearing/${clr.id}/void`, {});
    expect(voidedClr.status).toBe('voided');
    expect(one<{ n: number }>('SELECT COUNT(*) AS n FROM cash_transactions').n).toBe(cashRowsBefore); // clearing never touches a box
    expect(await errCode('owner', 'POST', `/api/vouchers/clearing/${clr.id}/void`, {})).toBe('clearing.not_posted');
    expect({ sup: balance('supplier', sup), cust: balance('customer', amal), bank: box('بنك فلسطين') }).toEqual(before);
  });

  it('cancels an expense: the box, P&L and dashboard drop it; the day still closes with zero variance', async () => {
    const category = one<{ id: number }>('SELECT id FROM expense_categories LIMIT 1').id;
    const pl = async () => (await ok('owner', 'GET', `/api/reports/profit-loss?from=${today()}&to=${today()}`)).summary.expenses as number;
    const before = { ils: box('نقدي شيكل'), pl: await pl(), dash: (await ok('owner', 'GET', '/api/dashboard')).owner.expenses };
    const e = await ok('cashier', 'POST', '/api/expenses', { categoryId: category, payment: { methodId: method('نقدي شيكل'), amount: 2500 }, notes: 'كهرباء' });
    expect(await pl()).toBe(before.pl + 2500);
    await ok('owner', 'POST', `/api/expenses/${e.id}/void`, { reason: 'أدخل مرتين' });
    expect({ ils: box('نقدي شيكل'), pl: await pl(), dash: (await ok('owner', 'GET', '/api/dashboard')).owner.expenses }).toEqual(before);
    expect((await ok('cashier', 'GET', '/api/expenses')).find((x: { id: number }) => x.id === e.id).status).toBe('voided');
    expect(await errCode('owner', 'POST', `/api/expenses/${e.id}/void`, {})).toBe('expense.not_posted');

    // a transfer is corrected by the reverse transfer
    await ok('cashier', 'POST', '/api/box-transfers', { fromMethodId: method('نقدي شيكل'), toMethodId: method('بال باي'), amount: 1500 });
    await ok('cashier', 'POST', '/api/box-transfers', { fromMethodId: method('بال باي'), toMethodId: method('نقدي شيكل'), amount: 1500 });
    expect(box('نقدي شيكل')).toBe(before.ils);

    const boxes = (await ok('cashier', 'GET', '/api/session')).boxes as { methodId: number; expected: number }[];
    const closed = await ok('cashier', 'POST', '/api/session/close', { counts: boxes.map((b) => ({ methodId: b.methodId, counted: b.expected })) });
    expect(closed.boxes.every((b: { variance: number }) => b.variance === 0)).toBe(true);
    // cancelling needs an open day (the reversing cash goes into it)
    const v = one<{ id: number }>("SELECT id FROM vouchers WHERE type = 'receipt' AND status = 'posted' LIMIT 1");
    expect(await errCode('owner', 'POST', `/api/vouchers/${v.id}/void`, {})).toBe('session.none_open');
    await ok('owner', 'POST', '/api/session/open', {});
    // the new day's box is empty: taking the receipt's money back out needs the owner's explicit confirmation (phase-3 note)
    expect(await errCode('owner', 'POST', `/api/vouchers/${v.id}/void`, {})).toBe('cash.box_short');
    await ok('owner', 'POST', `/api/vouchers/${v.id}/void`, { allowNegativeBox: true });
  });
});

// =============================================================================================== 5. backup & restore
describe('5. backup and restore (local + AES-256-GCM)', () => {
  it('restores an encrypted snapshot after the data was changed and damaged: every table, balance and stock as it was', async () => {
    const tables = () => all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '__drizzle%' AND name NOT IN ('backups', 'audit_log')").map((t) => t.name);
    const snapshot = () => ({
      counts: Object.fromEntries(tables().map((t) => [t, one<{ n: number }>(`SELECT COUNT(*) AS n FROM "${t}"`).n])),
      ledger: all('SELECT party_type, party_id, SUM(debit - credit) AS b FROM party_ledger GROUP BY 1, 2 ORDER BY 1, 2'),
      stock: all('SELECT id, stock_qty, stock_value FROM products ORDER BY id'),
      batches: all('SELECT id, qty_remaining FROM batches ORDER BY id'),
      cash: all('SELECT payment_method_id, direction, SUM(foreign_amount) AS a FROM cash_transactions GROUP BY 1, 2 ORDER BY 1, 2'),
    });
    const expected = snapshot();
    const local = await ok('owner', 'POST', '/api/backups', {});
    const encrypted = encryptBackup(fs.readFileSync(local.path), 'كلمة-سر-قوية-123');

    // change and damage data after the backup
    const p = piece();
    const d = await ok('cashier', 'PUT', '/api/drafts', { customerId: walkIn(), priceTier: 'retail', lines: [{ ...p, qty: 2, unitPrice: p.price }] });
    await ok('cashier', 'POST', `/api/drafts/${d.id}/post`, { payments: [{ methodId: method('نقدي شيكل'), amount: p.price * 2 }] });
    sqlite.exec("UPDATE products SET stock_qty = 0, stock_value = 0; DELETE FROM session_counts; UPDATE customers SET name = 'تالف'");
    expect(snapshot()).not.toEqual(expected);

    expect(await errCode('owner', 'POST', '/api/backups/restore-upload', { file: encrypted.toString('base64'), encrypted: true, passphrase: 'wrong-pass-1' })).toBe('backup.decrypt_failed');
    expect(await errCode('cashier', 'POST', '/api/backups/restore-upload', { file: encrypted.toString('base64'), encrypted: true, passphrase: 'x' })).toBe('auth.forbidden');
    expect((await ok('owner', 'POST', '/api/backups/restore-upload', { file: encrypted.toString('base64'), encrypted: true, passphrase: 'كلمة-سر-قوية-123' })).restartRequired).toBe(true);

    // restart: close the app and the connection, then open as the desktop app does
    await app.close();
    sqlite.close();
    ({ db, sqlite } = openDb(file));
    expect(snapshot()).toEqual(expected);
    expect(one<{ n: number }>("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'backup.restore'").n).toBe(1);
    expect(fs.existsSync(`${file}.pre-restore`)).toBe(true); // the replaced file is kept
    expect(fs.readdirSync(path.join(dir, 'backups')).some((f) => f.startsWith('safety-before-restore'))).toBe(true);
    expect(sqlite.pragma('integrity_check', { simple: true })).toBe('ok');
    expect(sqlite.pragma('journal_mode', { simple: true })).toBe('wal');
    reconcile();
    backups = new BackupManager(db, sqlite, file);
    app = buildApp(db, { backupManager: backups });
    for (const role of ['owner', 'cashier'] as const) {
      const userId = one<{ id: number }>('SELECT id FROM users WHERE role = ?', role).id;
      tokens[role] = (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { userId, pin: DEFAULT_PINS[role] } })).json().token;
    }
    // the restored shop keeps working: a new sale posts and a local restore round-trips too
    const d2 = await ok('cashier', 'PUT', '/api/drafts', { customerId: walkIn(), priceTier: 'retail', lines: [{ ...p, qty: 1, unitPrice: p.price }] });
    await ok('cashier', 'POST', `/api/drafts/${d2.id}/post`, { payments: [{ methodId: method('نقدي شيكل'), amount: p.price }] });
    const latest = (await ok('owner', 'GET', '/api/backups')).find((b: { kind: string; status: string; path: string }) => b.kind === 'local' && b.status === 'ok' && b.path === local.path);
    expect(latest).toBeUndefined(); // that history row was written after the snapshot, so it is not in the restored file
    const fresh = await ok('owner', 'POST', '/api/backups', {});
    expect((await ok('owner', 'POST', `/api/backups/${fresh.id}/restore`, {})).restartRequired).toBe(true);
  });
});
