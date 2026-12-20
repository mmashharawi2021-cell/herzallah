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
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'herzallah-v160-p4-'));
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

describe('v1.6.0 Phase 4 — post-invoice discounts (credit_notes, Decision D4)', () => {
  it('posts and voids a sales post-invoice discount (owner-only, ledger + P&L discountAllowed, zero box impact)', async () => {
    const products = (await call('owner', 'GET', '/api/products')).json() as any[];
    const prod = products.find((p) => p.stockQty >= 5 && p.units[0].priceRetail >= 1000)!;
    const unit = prod.units[0];
    const custs = (await call('owner', 'GET', '/api/customers')).json() as any[];
    const cust = custs.find((c) => !c.isWalkIn)!;
    const walkIn = custs.find((c) => c.isWalkIn)!;

    // Create a credit sale for regular customer
    const draft = (await call('owner', 'PUT', '/api/drafts', {
      customerId: cust.id, priceTier: 'retail', invoiceDiscount: 0,
      lines: [{ productId: prod.id, unitId: unit.id, qty: 2, unitPrice: 2000, discount: 0 }],
    })).json();
    const sale = (await call('owner', 'POST', `/api/drafts/${draft.id}/post`, { payments: [] })).json().invoice;
    const balBefore = db.get<{ b: number }>(sql`SELECT SUM(debit - credit) AS b FROM party_ledger WHERE party_type = 'customer' AND party_id = ${cust.id}`)!.b;
    const cashCountBefore = db.get<{ c: number }>(sql`SELECT COUNT(*) AS c FROM cash_transactions`)!.c;

    // Cashier blocked
    const cRes = await call('cashier', 'POST', '/api/credit-notes/sale', { invoiceId: sale.id, amount: 500 });
    expect(cRes.statusCode).toBe(403);

    // Exceeds invoice total → 400
    const tooBig = await call('owner', 'POST', '/api/credit-notes/sale', { invoiceId: sale.id, amount: 5000 });
    expect(tooBig.statusCode).toBe(400);
    expect(tooBig.json().error.code).toBe('credit_note.exceeds_invoice');

    // Walk-in sale → rejected
    const wDraft = (await call('owner', 'PUT', '/api/drafts', {
      customerId: walkIn.id, priceTier: 'retail', invoiceDiscount: 0,
      lines: [{ productId: prod.id, unitId: unit.id, qty: 1, unitPrice: 2000, discount: 0 }],
    })).json();
    const cashMethod = db.get<{ id: number }>(sql`SELECT id FROM payment_methods WHERE kind = 'cash' AND currency = 'ILS' LIMIT 1`)!;
    const wSale = (await call('owner', 'POST', `/api/drafts/${wDraft.id}/post`, { payments: [{ methodId: cashMethod.id, amount: 2000 }] })).json().invoice;
    const wRes = await call('owner', 'POST', '/api/credit-notes/sale', { invoiceId: wSale.id, amount: 200 });
    expect(wRes.statusCode).toBe(400);
    expect(wRes.json().error.code).toBe('credit_note.walk_in');

    // Owner posts 10 ₪ (1000 agorot) discount
    const cnRes = await call('owner', 'POST', '/api/credit-notes/sale', { invoiceId: sale.id, amount: 1000, reason: 'اتفاق لاحق' });
    expect(cnRes.statusCode).toBe(200);
    const cn = cnRes.json();
    expect(cn.amount).toBe(1000);
    expect(cn.status).toBe('posted');

    // Customer balance decreased by 1000, zero cash impact
    const balAfter = db.get<{ b: number }>(sql`SELECT SUM(debit - credit) AS b FROM party_ledger WHERE party_type = 'customer' AND party_id = ${cust.id}`)!.b;
    expect(balBefore - balAfter).toBe(1000);
    // Cash count only increased by the walk-in sale payment (+1), NOT by the credit note
    const cashCountAfter = db.get<{ c: number }>(sql`SELECT COUNT(*) AS c FROM cash_transactions`)!.c;
    expect(cashCountAfter).toBe(cashCountBefore + 1);

    // P&L shows 1000 in discountAllowed
    const pl1 = (await call('owner', 'GET', '/api/reports/profit-loss?from=2000-01-01&to=2099-12-31')).json().summary;
    expect(pl1.discountAllowed).toBe(1000);

    // Void credit note → ledger & P&L revert
    const voidRes = await call('owner', 'POST', `/api/credit-notes/${cn.id}/void`, { reason: 'خطأ' });
    expect(voidRes.statusCode).toBe(200);
    expect(voidRes.json().status).toBe('voided');
    const balVoid = db.get<{ b: number }>(sql`SELECT SUM(debit - credit) AS b FROM party_ledger WHERE party_type = 'customer' AND party_id = ${cust.id}`)!.b;
    expect(balVoid).toBe(balBefore);
    const pl2 = (await call('owner', 'GET', '/api/reports/profit-loss?from=2000-01-01&to=2099-12-31')).json().summary;
    expect(pl2.discountAllowed).toBe(0);
  });

  it('splits a purchase post-invoice discount between stock cost_adjust (in-stock) and profitEarned (sold) per D4, and reverses cleanly on void', async () => {
    const sup = ((await call('owner', 'GET', '/api/suppliers')).json() as any[])[0]!;
    const cust = ((await call('owner', 'GET', '/api/customers')).json() as any[]).find((c) => !c.isWalkIn)!;
    // Create a clean product with 0 stock so math is crystal clear
    const { productId: prodId, unitIds } = createProduct(db, {
      name: 'صنف اختبار خصم الشراء',
      units: [{ name: 'حبة', factor: 1, priceRetail: 2000, priceWholesale: 1800, priceSuperWholesale: 1600 }],
    });
    const unitId = unitIds[0]!;

    // Buy 10 units at 10 ₪ (1000 agorot) each = 10,000 agorot
    const pRes = postPurchase(db, {
      supplierId: sup.id,
      lines: [{ productId: prodId, unitId, qty: 10, unitCost: 1000 }],
      discount: 0,
      payments: [],
      userId: 1,
    });

    // Sell 4 units → 6 units remain in stock (stockValue = 6000), 4 units sold
    const draft = (await call('owner', 'PUT', '/api/drafts', {
      customerId: cust.id, priceTier: 'retail', invoiceDiscount: 0,
      lines: [{ productId: prodId, unitId, qty: 4, unitPrice: 2000, discount: 0 }],
    })).json();
    const postSaleRes = await call('owner', 'POST', `/api/drafts/${draft.id}/post`, { payments: [] });
    expect(postSaleRes.statusCode).toBe(200);

    const stockBefore = db.get<{ q: number; v: number }>(sql`SELECT stock_qty AS q, stock_value AS v FROM products WHERE id = ${prodId}`)!;
    expect(stockBefore).toEqual({ q: 6, v: 6000 });
    const supBalBefore = db.get<{ b: number }>(sql`SELECT SUM(credit - debit) AS b FROM party_ledger WHERE party_type = 'supplier' AND party_id = ${sup.id}`)!.b;

    // Post 20 ₪ (2000 agorot) post-invoice discount on the purchase
    const cnRes = await call('owner', 'POST', '/api/credit-notes/purchase', {
      purchaseId: pRes.id, amount: 2000, reason: 'خصم كمية لاحق',
    });
    expect(cnRes.statusCode).toBe(200);
    const cn = cnRes.json();
    // 6/10 of 2000 = 1200 reduces stockValue; 4/10 of 2000 = 800 is profitEarned (خصم مكتسب)
    expect(cn.stockAdjusted).toBe(1200);
    expect(cn.profitEarned).toBe(800);

    const stockAfter = db.get<{ q: number; v: number }>(sql`SELECT stock_qty AS q, stock_value AS v FROM products WHERE id = ${prodId}`)!;
    expect(stockAfter).toEqual({ q: 6, v: 4800 });
    const movSum = db.get<{ s: number }>(sql`SELECT SUM(value) AS s FROM stock_movements WHERE product_id = ${prodId}`)!.s;
    expect(movSum).toBe(4800);

    const supBalAfter = db.get<{ b: number }>(sql`SELECT SUM(credit - debit) AS b FROM party_ledger WHERE party_type = 'supplier' AND party_id = ${sup.id}`)!.b;
    expect(supBalBefore - supBalAfter).toBe(2000);

    // P&L shows 800 in discountEarned (and adjustments = 0 because cost_adjust is not a loss/gain)
    const pl1 = (await call('owner', 'GET', '/api/reports/profit-loss?from=2000-01-01&to=2099-12-31')).json().summary;
    expect(pl1.discountEarned).toBe(800);
    expect(pl1.adjustments).toBe(0);

    // Void purchase credit note → everything reverses cleanly
    const voidRes = await call('owner', 'POST', `/api/credit-notes/${cn.id}/void`, { reason: 'تصحيح' });
    expect(voidRes.statusCode).toBe(200);
    expect(voidRes.json().status).toBe('voided');

    const stockAfterVoid = db.get<{ q: number; v: number }>(sql`SELECT stock_qty AS q, stock_value AS v FROM products WHERE id = ${prodId}`)!;
    expect(stockAfterVoid).toEqual(stockBefore);
    const movSumVoid = db.get<{ s: number }>(sql`SELECT SUM(value) AS s FROM stock_movements WHERE product_id = ${prodId}`)!.s;
    expect(movSumVoid).toBe(stockBefore.v);
    const supBalVoid = db.get<{ b: number }>(sql`SELECT SUM(credit - debit) AS b FROM party_ledger WHERE party_type = 'supplier' AND party_id = ${sup.id}`)!.b;
    expect(supBalVoid).toBe(supBalBefore);
    const pl2 = (await call('owner', 'GET', '/api/reports/profit-loss?from=2000-01-01&to=2099-12-31')).json().summary;
    expect(pl2.discountEarned).toBe(0);
  });
});
