import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { openDb } from '../src/db/client';
import { buildApp } from '../src/http/app';
import { DEFAULT_PINS } from '../src/seed/defaults';
import { seedDemo } from '../src/seed/demo';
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
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'herzallah-v160-p3-'));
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

describe('v1.6.0 Phase 3 — custom return prices & voiding returns', () => {
  it('enforces D5 lower-only sales return pricing, cashier return.price PIN, and preserves restored COGS', async () => {
    const products = (await call('owner', 'GET', '/api/products')).json() as any[];
    const prod = products.find((p) => p.stockQty >= 5 && p.units[0].priceRetail >= 1000)!;
    const unit = prod.units[0];
    const cust = ((await call('owner', 'GET', '/api/customers')).json() as any[]).find((c) => !c.isWalkIn)!;

    // Sell 2 units on account
    const draft = (await call('owner', 'PUT', '/api/drafts', {
      customerId: cust.id, priceTier: 'retail', invoiceDiscount: 0,
      lines: [{ productId: prod.id, unitId: unit.id, qty: 2, unitPrice: unit.priceRetail, discount: 0 }],
    })).json();
    const postRes = await call('owner', 'POST', `/api/drafts/${draft.id}/post`, { payments: [] });
    expect(postRes.statusCode).toBe(200);
    const sale = postRes.json().invoice;
    const saleItem = sale.items[0];
    const stockBeforeReturn = db.get<{ q: number; v: number }>(sql`SELECT stock_qty AS q, stock_value AS v FROM products WHERE id = ${prod.id}`)!;

    // 1) Higher price than invoice net unit price → 400 return.price_too_high
    const tooHigh = await call('owner', 'POST', '/api/returns', {
      invoiceId: sale.id,
      lines: [{ invoiceItemId: saleItem.id, qty: 1, unitPrice: unit.priceRetail + 100 }],
      refund: { type: 'account' },
    });
    expect(tooHigh.statusCode).toBe(400);
    expect(tooHigh.json().error.code).toBe('return.price_too_high');

    // 2) Lower price by cashier without PIN → 403 auth.owner_required with return.price
    const lowerPrice = unit.priceRetail - 200;
    const cashierReq = await call('cashier', 'POST', '/api/returns', {
      invoiceId: sale.id,
      lines: [{ invoiceItemId: saleItem.id, qty: 1, unitPrice: lowerPrice }],
      refund: { type: 'account' },
    });
    expect(cashierReq.statusCode).toBe(403);
    expect(cashierReq.json().error.code).toBe('auth.owner_required');
    expect(cashierReq.json().error.actions).toContain('return.price');

    // 3) Lower price with owner PIN → succeeds, credits customer at lowerPrice, restores original COGS
    const okRet = await call('cashier', 'POST', '/api/returns', {
      invoiceId: sale.id,
      lines: [{ invoiceItemId: saleItem.id, qty: 1, unitPrice: lowerPrice }],
      refund: { type: 'account' },
      ownerPin: DEFAULT_PINS.owner,
    });
    expect(okRet.statusCode).toBe(200);
    const ret = okRet.json();
    expect(ret.total).toBe(lowerPrice);
    expect(ret.detail.status).toBe('posted');

    const stockAfterReturn = db.get<{ q: number; v: number }>(sql`SELECT stock_qty AS q, stock_value AS v FROM products WHERE id = ${prod.id}`)!;
    expect(stockAfterReturn.q).toBe(stockBeforeReturn.q + unit.factor);
    const saleCogs = db.get<{ c: number }>(sql`SELECT cogs AS c FROM sales_invoice_items WHERE id = ${saleItem.id}`)!.c;
    expect(stockAfterReturn.v - stockBeforeReturn.v).toBe(Math.round(saleCogs / 2));
  });

  it('voids a sales return cleanly (reversing stock, ledger, P&L) and allows re-returning', async () => {
    const products = (await call('owner', 'GET', '/api/products')).json() as any[];
    const prod = products.find((p) => p.stockQty >= 5)!;
    const unit = prod.units[0];
    const cust = ((await call('owner', 'GET', '/api/customers')).json() as any[]).find((c) => !c.isWalkIn)!;

    const draft = (await call('owner', 'PUT', '/api/drafts', {
      customerId: cust.id, priceTier: 'retail', invoiceDiscount: 0,
      lines: [{ productId: prod.id, unitId: unit.id, qty: 2, unitPrice: unit.priceRetail, discount: 0 }],
    })).json();
    const sale = (await call('owner', 'POST', `/api/drafts/${draft.id}/post`, { payments: [] })).json().invoice;

    const stockAfterSale = db.get<{ q: number; v: number }>(sql`SELECT stock_qty AS q, stock_value AS v FROM products WHERE id = ${prod.id}`)!;
    const balAfterSale = db.get<{ b: number }>(sql`SELECT SUM(debit - credit) AS b FROM party_ledger WHERE party_type = 'customer' AND party_id = ${cust.id}`)!.b;

    const ret = (await call('owner', 'POST', '/api/returns', {
      invoiceId: sale.id,
      lines: [{ invoiceItemId: sale.items[0].id, qty: 2 }],
      refund: { type: 'account' },
    })).json();
    expect(ret.id).toBeGreaterThan(0);

    // Cashier cannot void
    const cVoid = await call('cashier', 'POST', `/api/returns/${ret.id}/void`, {});
    expect(cVoid.statusCode).toBe(403);

    // Owner voids
    const oVoid = await call('owner', 'POST', `/api/returns/${ret.id}/void`, { reason: 'خطأ في الكمية' });
    expect(oVoid.statusCode).toBe(200);
    expect(oVoid.json().status).toBe('voided');

    // Double void fails
    const again = await call('owner', 'POST', `/api/returns/${ret.id}/void`, {});
    expect(again.statusCode).toBe(400);
    expect(again.json().error.code).toBe('return.not_posted');

    // Stock & balance match post-sale state
    const stockAfterVoid = db.get<{ q: number; v: number }>(sql`SELECT stock_qty AS q, stock_value AS v FROM products WHERE id = ${prod.id}`)!;
    const balAfterVoid = db.get<{ b: number }>(sql`SELECT SUM(debit - credit) AS b FROM party_ledger WHERE party_type = 'customer' AND party_id = ${cust.id}`)!.b;
    expect(stockAfterVoid).toEqual(stockAfterSale);
    expect(balAfterVoid).toBe(balAfterSale);

    // P&L excludes voided return
    const pl = (await call('owner', 'GET', '/api/reports/profit-loss?from=2000-01-01&to=2099-12-31')).json().summary;
    expect(pl.returns).toBe(0);

    // Re-returning the same invoice line now works again
    const reRet = await call('owner', 'POST', '/api/returns', {
      invoiceId: sale.id,
      lines: [{ invoiceItemId: sale.items[0].id, qty: 1 }],
      refund: { type: 'account' },
    });
    expect(reRet.statusCode).toBe(200);
  });

  it('supports custom purchase return unitCost with cost_variance and clean voiding', async () => {
    const suppliers = (await call('owner', 'GET', '/api/suppliers')).json() as any[];
    const sup = suppliers[0]!;
    const products = (await call('owner', 'GET', '/api/products')).json() as any[];
    const prod = products[0]!;
    const unit = prod.units[0]!;

    const pRes = postPurchase(db, {
      supplierId: sup.id,
      lines: [{ productId: prod.id, unitId: unit.id, qty: 10, unitCost: 1000 }],
      discount: 0,
      payments: [],
      userId: 1,
    });
    const purchase = (await call('owner', 'GET', `/api/purchases/${pRes.id}`)).json();
    const item = purchase.items[0];
    const stockBefore = db.get<{ q: number; v: number }>(sql`SELECT stock_qty AS q, stock_value AS v FROM products WHERE id = ${prod.id}`)!;
    const supBalBefore = db.get<{ b: number }>(sql`SELECT SUM(credit - debit) AS b FROM party_ledger WHERE party_type = 'supplier' AND party_id = ${sup.id}`)!.b;

    // Return 4 units at custom agreed unitCost = 800 (instead of 1000) → 800 agorot loss in cost_variance
    const prRes = await call('owner', 'POST', '/api/purchase-returns', {
      purchaseId: purchase.id,
      supplierId: sup.id,
      lines: [{ purchaseItemId: item.id, qty: 4, unitCost: 800 }],
      refund: { type: 'account' },
    });
    expect(prRes.statusCode).toBe(200);
    const pr = prRes.json();
    expect(pr.total).toBe(3200);
    expect(pr.detail.status).toBe('posted');

    // Supplier balance decreased by 3200, stock value decreased by 4000, cost_variance = -800
    const supBalAfter = db.get<{ b: number }>(sql`SELECT SUM(credit - debit) AS b FROM party_ledger WHERE party_type = 'supplier' AND party_id = ${sup.id}`)!.b;
    expect(supBalBefore - supBalAfter).toBe(3200);
    const stockAfter = db.get<{ q: number; v: number }>(sql`SELECT stock_qty AS q, stock_value AS v FROM products WHERE id = ${prod.id}`)!;
    expect(stockAfter.q).toBe(stockBefore.q - 4 * unit.factor);
    expect(stockAfter.v).toBe(stockBefore.v - 4000);

    // Stock movements sum reconciles exactly to products.stock_value
    const movSum = db.get<{ s: number }>(sql`SELECT SUM(value) AS s FROM stock_movements WHERE product_id = ${prod.id}`)!.s;
    expect(movSum).toBe(stockAfter.v);

    // Void purchase return → everything reverses cleanly
    const voidRes = await call('owner', 'POST', `/api/purchase-returns/${pr.id}/void`, { reason: 'المورد رفض الاستلام' });
    expect(voidRes.statusCode).toBe(200);
    expect(voidRes.json().status).toBe('voided');

    const stockAfterVoid = db.get<{ q: number; v: number }>(sql`SELECT stock_qty AS q, stock_value AS v FROM products WHERE id = ${prod.id}`)!;
    const supBalAfterVoid = db.get<{ b: number }>(sql`SELECT SUM(credit - debit) AS b FROM party_ledger WHERE party_type = 'supplier' AND party_id = ${sup.id}`)!.b;
    const movSumAfterVoid = db.get<{ s: number }>(sql`SELECT SUM(value) AS s FROM stock_movements WHERE product_id = ${prod.id}`)!.s;
    expect(stockAfterVoid).toEqual(stockBefore);
    expect(supBalAfterVoid).toBe(supBalBefore);
    expect(movSumAfterVoid).toBe(stockAfterVoid.v);

    // Double void fails
    const again = await call('owner', 'POST', `/api/purchase-returns/${pr.id}/void`, {});
    expect(again.statusCode).toBe(400);
    expect(again.json().error.code).toBe('purchase_return.already_voided');
  });
});
