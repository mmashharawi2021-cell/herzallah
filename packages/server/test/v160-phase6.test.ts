import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { openDb } from '../src/db/client';
import { buildApp } from '../src/http/app';
import { DEFAULT_PINS } from '../src/seed/defaults';
import { seedDemo } from '../src/seed/demo';
import { createProduct } from '../src/services/products';
import { postPurchase } from '../src/services/purchases';

let dir: string;
let db: ReturnType<typeof openDb>['db'];
let sqlite: ReturnType<typeof openDb>['sqlite'];
let app: ReturnType<typeof buildApp>;
let ownerToken: string;
let cashierToken: string;

async function login(userId: number, pin: string) {
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { userId, pin } });
  expect(res.statusCode).toBe(200);
  return (res.json() as { token: string }).token;
}

const call = (who: 'owner' | 'cashier', method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: Record<string, unknown>) =>
  app.inject({
    method,
    url,
    headers: { authorization: `Bearer ${who === 'owner' ? ownerToken : cashierToken}` },
    ...(payload !== undefined ? { payload } : {}),
  });

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'herzallah-v160-p6-'));
  ({ db, sqlite } = openDb(path.join(dir, 'test.db')));
  seedDemo(db);
  app = buildApp(db);
  ownerToken = await login(1, DEFAULT_PINS.owner);
  cashierToken = await login(2, DEFAULT_PINS.cashier);
  await call('owner', 'POST', '/api/day/open', { openingBoxes: [] });
});

afterEach(async () => {
  await app.close();
  sqlite.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('v1.6.0 Phase 6 — fractional selling (qty_milli & unit_rescale, Decision D9)', () => {
  it('sells 0.5 and 0.25 carton (factor 12 → 6 and 3 pieces), rejects non-divisible fractions, and supports fractional return', async () => {
    const sup = ((await call('owner', 'GET', '/api/suppliers')).json() as any[])[0]!;
    const cust = ((await call('owner', 'GET', '/api/customers')).json() as any[]).find((c) => !c.isWalkIn)!;

    const soap = createProduct(db, {
      name: 'صابون اختبار كرتونة',
      units: [
        { name: 'حبة', factor: 1, priceRetail: 500, priceWholesale: 450, priceSuperWholesale: 400 },
        { name: 'كرتونة', factor: 12, priceRetail: 5400, priceWholesale: 5000, priceSuperWholesale: 4600, isDefaultSale: true, isDefaultPurchase: true },
      ],
    });
    const cartonUnitId = soap.unitIds[1]!;

    // Buy 2 cartons (24 pieces) at 36.00 ₪ per carton = 7200 agorot (300 agorot/piece)
    postPurchase(db, {
      supplierId: sup.id,
      lines: [{ productId: soap.productId, unitId: cartonUnitId, qty: 2, unitCost: 3600 }],
      discount: 0,
      payments: [],
      userId: 1,
    });

    // Reject 0.33 carton (0.33 × 12 = 3.96 pieces — not a whole base unit)
    const badDraft = await call('owner', 'PUT', '/api/drafts', {
      customerId: cust.id, priceTier: 'retail', invoiceDiscount: 0,
      lines: [{ productId: soap.productId, unitId: cartonUnitId, qty: 0.33, unitPrice: 5400, discount: 0 }],
    });
    expect(badDraft.statusCode).toBe(400);

    // Sell 0.5 carton (6 pieces @ 54.00 ₪/carton = 27.00 ₪ = 2700 agorot, COGS = 6 × 300 = 1800)
    const draft1 = (await call('owner', 'PUT', '/api/drafts', {
      customerId: cust.id, priceTier: 'retail', invoiceDiscount: 0,
      lines: [{ productId: soap.productId, unitId: cartonUnitId, qty: 0.5, unitPrice: 5400, discount: 0 }],
    })).json();
    const loadedDraft = (await call('owner', 'GET', '/api/drafts/current')).json();
    expect(loadedDraft.lines[0].qty).toBe(0.5);
    expect(loadedDraft.lines[0].unitId).toBe(cartonUnitId);
    const sale1Res = await call('owner', 'POST', `/api/drafts/${draft1.id}/post`, { payments: [] });
    expect(sale1Res.statusCode).toBe(200);
    const sale1 = sale1Res.json().invoice;
    expect(sale1.total).toBe(2700);
    expect(sale1.items[0].qty).toBe(0.5);
    expect(sale1.items[0].baseQty).toBe(6);

    // Stock: 24 - 6 = 18 pieces, value = 7200 - 1800 = 5400
    expect(db.get<{ q: number; v: number }>(sql`SELECT stock_qty AS q, stock_value AS v FROM products WHERE id = ${soap.productId}`)).toEqual({ q: 18, v: 5400 });

    // Return 0.25 carton (3 pieces) from that 0.5 carton sale → credits 1350 agorot, restores 3 pieces & 900 COGS
    const retRes = await call('owner', 'POST', '/api/returns', {
      invoiceId: sale1.id,
      lines: [{ invoiceItemId: sale1.items[0].id, qty: 0.25 }],
      refund: { type: 'account' },
    });
    expect(retRes.statusCode).toBe(200);
    expect(retRes.json().total).toBe(1350);
    expect(retRes.json().detail.items[0].qty).toBe(0.25);

    // Stock: 18 + 3 = 21 pieces, value = 5400 + 900 = 6300
    expect(db.get<{ q: number; v: number }>(sql`SELECT stock_qty AS q, stock_value AS v FROM products WHERE id = ${soap.productId}`)).toEqual({ q: 21, v: 6300 });
    expect(db.get<{ s: number }>(sql`SELECT SUM(value) AS s FROM stock_movements WHERE product_id = ${soap.productId}`)!.s).toBe(6300);
    expect(db.get<{ s: number }>(sql`SELECT SUM(qty_base) AS s FROM stock_movements WHERE product_id = ${soap.productId}`)!.s).toBe(21);
  });

  it('enables fractions on an existing kg product via unit_rescale (zero value drift) and sells 0.5 kg cleanly', async () => {
    const sup = ((await call('owner', 'GET', '/api/suppliers')).json() as any[])[0]!;
    const cust = ((await call('owner', 'GET', '/api/customers')).json() as any[]).find((c) => !c.isWalkIn)!;

    // Existing chlorine product tracked in base unit "كيلو" (factor = 1)
    const chlorine = createProduct(db, {
      name: 'كلور سائب اختبار',
      units: [{ name: 'كيلو', factor: 1, priceRetail: 1200, priceWholesale: 1000, priceSuperWholesale: 900, isDefaultSale: true, isDefaultPurchase: true }],
    });
    const kiloUnitId = chlorine.unitIds[0]!;

    // Buy 10 kg at 8.00 ₪/kg = 8000 agorot
    postPurchase(db, {
      supplierId: sup.id,
      lines: [{ productId: chlorine.productId, unitId: kiloUnitId, qty: 10, unitCost: 800 }],
      discount: 0,
      payments: [],
      userId: 1,
    });

    // Cashier blocked
    const cRes = await call('cashier', 'POST', `/api/products/${chlorine.productId}/enable-fractions`, { subUnitName: 'غرام', scale: 1000 });
    expect(cRes.statusCode).toBe(403);

    // Owner enables fractions (1 كيلو = 1000 غرام)
    const enRes = await call('owner', 'POST', `/api/products/${chlorine.productId}/enable-fractions`, { subUnitName: 'غرام', scale: 1000 });
    expect(enRes.statusCode).toBe(200);
    const updated = enRes.json();
    expect(updated.units.find((u: any) => u.id === kiloUnitId).factor).toBe(1000);
    expect(updated.units.some((u: any) => u.name === 'غرام' && u.factor === 1)).toBe(true);

    // Stock qty rescaled 10 → 10,000 g; stock value UNCHANGED at 8000; stock_movements reconcile BOTH qty & value!
    expect(db.get<{ q: number; v: number }>(sql`SELECT stock_qty AS q, stock_value AS v FROM products WHERE id = ${chlorine.productId}`)).toEqual({ q: 10000, v: 8000 });
    expect(db.get<{ s: number }>(sql`SELECT SUM(qty_base) AS s FROM stock_movements WHERE product_id = ${chlorine.productId}`)!.s).toBe(10000);
    expect(db.get<{ s: number }>(sql`SELECT SUM(value) AS s FROM stock_movements WHERE product_id = ${chlorine.productId}`)!.s).toBe(8000);

    // Double enable fails
    const again = await call('owner', 'POST', `/api/products/${chlorine.productId}/enable-fractions`, { subUnitName: 'غرام', scale: 1000 });
    expect(again.statusCode).toBe(400);
    expect(again.json().error.code).toBe('product.already_fractional');

    // Now sell 0.5 kg chlorine @ 12.00 ₪/kg → total = 600 agorot, deducts 500 g, COGS = 400 agorot
    const draft = (await call('owner', 'PUT', '/api/drafts', {
      customerId: cust.id, priceTier: 'retail', invoiceDiscount: 0,
      lines: [{ productId: chlorine.productId, unitId: kiloUnitId, qty: 0.5, unitPrice: 1200, discount: 0 }],
    })).json();
    const saleRes = await call('owner', 'POST', `/api/drafts/${draft.id}/post`, { payments: [] });
    expect(saleRes.statusCode).toBe(200);
    const sale = saleRes.json().invoice;
    expect(sale.total).toBe(600);
    expect(sale.items[0].qty).toBe(0.5);
    expect(sale.items[0].baseQty).toBe(500);

    // Remaining stock: 9500 g, value = 7600 agorot (exact 0.80 agorot/g = 8.00 ₪/kg!)
    expect(db.get<{ q: number; v: number }>(sql`SELECT stock_qty AS q, stock_value AS v FROM products WHERE id = ${chlorine.productId}`)).toEqual({ q: 9500, v: 7600 });
    expect(db.get<{ s: number }>(sql`SELECT SUM(qty_base) AS s FROM stock_movements WHERE product_id = ${chlorine.productId}`)!.s).toBe(9500);
    expect(db.get<{ s: number }>(sql`SELECT SUM(value) AS s FROM stock_movements WHERE product_id = ${chlorine.productId}`)!.s).toBe(7600);
  });
});
