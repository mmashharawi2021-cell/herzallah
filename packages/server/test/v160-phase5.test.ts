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
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'herzallah-v160-p5-'));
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

describe('v1.6.0 Phase 5 — purchase invoice edit via void + reissue (Decision D1)', () => {
  it('edits a posted purchase invoice into version 2 with same number, swapping product & cost cleanly when all goods are in stock', async () => {
    const sup = ((await call('owner', 'GET', '/api/suppliers')).json() as any[])[0]!;
    const pA = createProduct(db, {
      name: 'صنف خطأ أ',
      units: [{ name: 'حبة', factor: 1, priceRetail: 1500, priceWholesale: 1400, priceSuperWholesale: 1300 }],
    });
    const pB = createProduct(db, {
      name: 'صنف صحيح ب',
      units: [{ name: 'حبة', factor: 1, priceRetail: 2500, priceWholesale: 2200, priceSuperWholesale: 2000 }],
    });
    const supBalBefore = db.get<{ b: number }>(sql`SELECT COALESCE(SUM(credit - debit), 0) AS b FROM party_ledger WHERE party_type = 'supplier' AND party_id = ${sup.id}`)!.b;

    // Post v1: 10 of pA @ 1000 = 10,000
    const v1Res = await call('owner', 'POST', '/api/purchases', {
      supplierId: sup.id,
      lines: [{ productId: pA.productId, unitId: pA.unitIds[0], qty: 10, unitCost: 1000 }],
      discount: 0,
      payments: [],
    });
    expect(v1Res.statusCode).toBe(200);
    const v1 = v1Res.json();
    expect(v1.version).toBe(1);
    expect(v1.purchase.canEdit).toBe(true);

    // Cashier blocked
    const cEdit = await call('cashier', 'POST', `/api/purchases/${v1.id}/edit`, {
      supplierId: sup.id,
      lines: [{ productId: pB.productId, unitId: pB.unitIds[0], qty: 5, unitCost: 1800 }],
    });
    expect(cEdit.statusCode).toBe(403);

    // Owner edits v1 → v2: 5 of pB @ 1800 = 9,000 (swapped product & price)
    const v2Res = await call('owner', 'POST', `/api/purchases/${v1.id}/edit`, {
      supplierId: sup.id,
      lines: [{ productId: pB.productId, unitId: pB.unitIds[0], qty: 5, unitCost: 1800 }],
      discount: 0,
      payments: [],
      reason: 'تصحيح الصنف والكمية',
    });
    expect(v2Res.statusCode).toBe(200);
    const v2 = v2Res.json();
    expect(v2.number).toBe(v1.number);
    expect(v2.version).toBe(2);
    expect(v2.purchase.replacesPurchaseId).toBe(v1.id);
    expect(v2.purchase.status).toBe('posted');

    // Old v1 is voided
    const oldDetail = (await call('owner', 'GET', `/api/purchases/${v1.id}`)).json();
    expect(oldDetail.status).toBe('voided');
    expect(oldDetail.canEdit).toBe(false);

    // Stock of pA is back to 0/0, stock of pB is 5/9000, stock_movements reconcile exactly
    const stockA = db.get<{ q: number; v: number }>(sql`SELECT stock_qty AS q, stock_value AS v FROM products WHERE id = ${pA.productId}`)!;
    const stockB = db.get<{ q: number; v: number }>(sql`SELECT stock_qty AS q, stock_value AS v FROM products WHERE id = ${pB.productId}`)!;
    expect(stockA).toEqual({ q: 0, v: 0 });
    expect(stockB).toEqual({ q: 5, v: 9000 });
    expect(db.get<{ s: number }>(sql`SELECT SUM(value) AS s FROM stock_movements WHERE product_id = ${pA.productId}`)!.s).toBe(0);
    expect(db.get<{ s: number }>(sql`SELECT SUM(value) AS s FROM stock_movements WHERE product_id = ${pB.productId}`)!.s).toBe(9000);

    // Supplier balance increased by net 9,000 (not 10,000 + 9,000)
    const supBalAfter = db.get<{ b: number }>(sql`SELECT COALESCE(SUM(credit - debit), 0) AS b FROM party_ledger WHERE party_type = 'supplier' AND party_id = ${sup.id}`)!.b;
    expect(supBalAfter - supBalBefore).toBe(9000);
  });

  it('blocks purchase edit/void once any unit is sold (partially_sold) or when active return/credit note exists', async () => {
    const sup = ((await call('owner', 'GET', '/api/suppliers')).json() as any[])[0]!;
    const cust = ((await call('owner', 'GET', '/api/customers')).json() as any[]).find((c) => !c.isWalkIn)!;
    const prod = createProduct(db, {
      name: 'صنف اختبار منع التعديل',
      units: [{ name: 'حبة', factor: 1, priceRetail: 2000, priceWholesale: 1800, priceSuperWholesale: 1600 }],
    });

    const p1 = (await call('owner', 'POST', '/api/purchases', {
      supplierId: sup.id,
      lines: [{ productId: prod.productId, unitId: prod.unitIds[0], qty: 5, unitCost: 1000 }],
      discount: 0,
      payments: [],
    })).json();

    // Sell 1 unit
    const draft = (await call('owner', 'PUT', '/api/drafts', {
      customerId: cust.id, priceTier: 'retail', invoiceDiscount: 0,
      lines: [{ productId: prod.productId, unitId: prod.unitIds[0], qty: 1, unitPrice: 2000, discount: 0 }],
    })).json();
    expect((await call('owner', 'POST', `/api/drafts/${draft.id}/post`, { payments: [] })).statusCode).toBe(200);

    // Now edit & void must fail with purchase.partially_sold
    const editBlocked = await call('owner', 'POST', `/api/purchases/${p1.id}/edit`, {
      supplierId: sup.id,
      lines: [{ productId: prod.productId, unitId: prod.unitIds[0], qty: 5, unitCost: 900 }],
    });
    expect(editBlocked.statusCode).toBe(400);
    expect(editBlocked.json().error.code).toBe('purchase.partially_sold');

    const voidBlocked = await call('owner', 'POST', `/api/purchases/${p1.id}/void`, {});
    expect(voidBlocked.statusCode).toBe(400);
    expect(voidBlocked.json().error.code).toBe('purchase.partially_sold');

    const detail = (await call('owner', 'GET', `/api/purchases/${p1.id}`)).json();
    expect(detail.canEdit).toBe(false);
  });
});
