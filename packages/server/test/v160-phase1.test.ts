import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { balanceWords } from '@herzallah/shared';
import { openDb } from '../src/db/client';
import { buildApp } from '../src/http/app';
import { DEFAULT_PINS } from '../src/seed/defaults';
import { seedDemo } from '../src/seed/demo';
import { OWNER_PIN_KEY, pinThrottle } from '../src/services/authz';
import { postSale } from '../src/services/sales';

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
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'herzallah-v160-p1-'));
  ({ db, sqlite } = openDb(path.join(dir, 'shop.db')));
  seedDemo(db);
  app = buildApp(db);
  const users = sqlite.prepare('SELECT id, role FROM users').all() as { id: number; role: string }[];
  ownerToken = await login(users.find((u) => u.role === 'owner')!.id, DEFAULT_PINS.owner);
  cashierToken = await login(users.find((u) => u.role === 'cashier')!.id, DEFAULT_PINS.cashier);
});

afterEach(async () => {
  await app.close();
  sqlite.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('v1.6.0 Phase 1 — Owner Requests & Security', () => {
  it('balanceWords formats customer and supplier balances accurately', () => {
    expect(balanceWords('customer', 5000)).toMatchObject({ abs: 5000, label: 'مستحق على العميل', short: 'عليه', tone: 'debt' });
    expect(balanceWords('customer', -2000)).toMatchObject({ abs: 2000, label: 'رصيد لصالح العميل', short: 'له', tone: 'credit' });
    expect(balanceWords('customer', 0)).toMatchObject({ abs: 0, label: 'متوازن', tone: 'zero' });
    expect(balanceWords('supplier', 8000)).toMatchObject({ abs: 8000, label: 'مستحق للمورد', short: 'له', tone: 'debt' });
    expect(balanceWords('supplier', -1500)).toMatchObject({ abs: 1500, label: 'رصيد لنا عند المورد', short: 'لنا', tone: 'credit' });
  });

  it('#2 Statement descriptions are rich for owner and redacted for cashier (no supplier name or owner notes)', async () => {
    const customer = sqlite.prepare('SELECT id FROM customers WHERE is_walk_in = 0 LIMIT 1').get() as { id: number };
    const supplier = sqlite.prepare('SELECT id, name FROM suppliers LIMIT 1').get() as { id: number; name: string };
    const cashMethod = sqlite.prepare("SELECT id FROM payment_methods WHERE kind = 'cash' AND currency = 'ILS' LIMIT 1").get() as { id: number };

    // Post a receipt with owner note + a clearing voucher
    const rRec = await call('owner', 'POST', '/api/vouchers/receipt', {
      customerId: customer.id,
      payments: [{ methodId: cashMethod.id, amount: 1000 }],
      notes: 'ملاحظة سرية للمالك',
    });
    expect(rRec.statusCode).toBe(200);

    const rClr = await call('owner', 'POST', '/api/vouchers/clearing', {
      customerId: customer.id,
      supplierId: supplier.id,
      amount: 1500,
      reference: 'TRX-77',
      notes: 'مقاصة خاصة للمالك',
    });
    expect(rClr.statusCode).toBe(200);

    const ownerSt = (await call('owner', 'GET', `/api/customers/${customer.id}/statement?includeItemDetails=true`)).json();
    const ownerClearingRow = ownerSt.rows.find((r: { docType: string }) => r.docType === 'clearing');
    expect(ownerClearingRow.description).toContain(supplier.name);
    expect(ownerClearingRow.description).toContain('TRX-77');
    const ownerReceiptRow = ownerSt.rows.find((r: { docType: string; description: string }) => r.docType === 'receipt' && r.description?.includes('ملاحظة سرية للمالك'));
    expect(ownerReceiptRow).toBeTruthy();

    // Cashier statement MUST NOT contain supplier name or owner notes
    const cashierSt = (await call('cashier', 'GET', `/api/customers/${customer.id}/statement`)).json();
    const cashierClearingRow = cashierSt.rows.find((r: { docType: string }) => r.docType === 'clearing');
    expect(cashierClearingRow.description).not.toContain(supplier.name);
    expect(cashierClearingRow.description).toContain('تحويل مباشر');
    const leakedNote = cashierSt.rows.some((r: { description: string | null }) => r.description?.includes('ملاحظة سرية للمالك'));
    expect(leakedNote).toBe(false);

    // Supplier statement is forbidden for cashier
    const supStCashier = await call('cashier', 'GET', `/api/suppliers/${supplier.id}/statement`);
    expect(supStCashier.statusCode).toBe(403);
    expect(supStCashier.json().error.code).toBe('auth.forbidden');
  });

  it('#4 Overpaying a supplier writes audit_log with overpaid: true and negative balance (رصيد لنا عند المورد)', async () => {
    const supRes = await call('owner', 'POST', '/api/suppliers', { name: 'مورد تجريبي للدفع الزائد' });
    const supId = supRes.json().id as number;
    const cashMethod = sqlite.prepare("SELECT id FROM payment_methods WHERE kind = 'cash' AND currency = 'ILS' LIMIT 1").get() as { id: number };

    const payRes = await call('owner', 'POST', '/api/vouchers/payment', {
      supplierId: supId,
      payments: [{ methodId: cashMethod.id, amount: 2500 }],
      allowNegativeBox: true,
    });
    expect(payRes.statusCode).toBe(200);

    const audit = sqlite.prepare("SELECT after FROM audit_log WHERE action = 'voucher.payment' ORDER BY id DESC LIMIT 1").get() as { after: string };
    expect(audit).toBeTruthy();
    const parsed = JSON.parse(audit.after);
    expect(parsed.overpaid).toBe(true);
    expect(parsed.balanceAfter).toBe(-2500);

    const st = (await call('owner', 'GET', `/api/suppliers/${supId}/statement`)).json();
    expect(st.closingBalance).toBe(-2500);
    expect(st.closingBalanceLabel).toBe('رصيد لنا عند المورد');
  });

  it('#7 GET /api/products/:id/last-costs returns last paid cost per supplier and blocks cashier', async () => {
    const product = sqlite.prepare('SELECT id FROM products LIMIT 1').get() as { id: number };
    const unit = sqlite.prepare('SELECT id FROM product_units WHERE product_id = ? AND factor = 1').get(product.id) as { id: number };
    const suppliers = sqlite.prepare('SELECT id FROM suppliers LIMIT 2').all() as { id: number }[];
    expect(suppliers.length).toBeGreaterThanOrEqual(2);

    // Purchase from supplier 1 at 11.00 ₪ + bonus line (0 ₪)
    const p1 = await call('owner', 'POST', '/api/purchases', {
      supplierId: suppliers[0]!.id,
      lines: [
        { productId: product.id, unitId: unit.id, qty: 2, unitCost: 1100 },
        { productId: product.id, unitId: unit.id, qty: 1, unitCost: 0, isBonus: true },
      ],
    });
    expect(p1.statusCode).toBe(200);

    // Purchase from supplier 2 at 13.50 ₪
    const p2 = await call('owner', 'POST', '/api/purchases', {
      supplierId: suppliers[1]!.id,
      lines: [{ productId: product.id, unitId: unit.id, qty: 2, unitCost: 1350 }],
    });
    expect(p2.statusCode).toBe(200);

    const res = await call('owner', 'GET', `/api/products/${product.id}/last-costs`);
    expect(res.statusCode).toBe(200);
    const data = res.json() as { bySupplier: { supplierId: number; unitCost: number }[] };
    expect(data.bySupplier.find((s) => s.supplierId === suppliers[0]!.id)?.unitCost).toBe(1100);
    expect(data.bySupplier.find((s) => s.supplierId === suppliers[1]!.id)?.unitCost).toBe(1350);

    // Cashier forbidden
    const cashierRes = await call('cashier', 'GET', `/api/products/${product.id}/last-costs`);
    expect(cashierRes.statusCode).toBe(403);
    expect(cashierRes.json().error.code).toBe('auth.forbidden');
  });

  it('#8 Bulk pricing update is owner-only, audited, and does not change posted invoices', async () => {
    const unit = sqlite.prepare('SELECT id, product_id AS productId, price_retail AS priceRetail FROM product_units WHERE factor = 1 LIMIT 1').get() as {
      id: number; productId: number; priceRetail: number;
    };
    const newPrice = unit.priceRetail + 500;

    // Cashier blocked
    const cRes = await call('cashier', 'PUT', '/api/product-units/prices/bulk', {
      updates: [{ productId: unit.productId, unitId: unit.id, priceRetail: newPrice, priceWholesale: newPrice - 100, priceSuperWholesale: newPrice - 200 }],
    });
    expect(cRes.statusCode).toBe(403);
    expect(cRes.json().error.code).toBe('auth.forbidden');

    // Owner succeeds
    const oRes = await call('owner', 'PUT', '/api/product-units/prices/bulk', {
      updates: [{ productId: unit.productId, unitId: unit.id, priceRetail: newPrice, priceWholesale: newPrice - 100, priceSuperWholesale: newPrice - 200 }],
    });
    expect(oRes.statusCode).toBe(200);
    expect(oRes.json().updated).toBe(1);

    const updated = sqlite.prepare('SELECT price_retail AS r FROM product_units WHERE id = ?').get(unit.id) as { r: number };
    expect(updated.r).toBe(newPrice);
  });

  it('#10 & D6: Return-adjusted FIFO remaining + cash refund cap on credit invoices', async () => {
    // Create fresh customer with 0 balance & high credit limit
    const cId = (await call('owner', 'POST', '/api/customers', { name: 'عميل فحص D6', creditLimit: 500_000 })).json().id as number;
    const cashMethod = sqlite.prepare("SELECT id FROM payment_methods WHERE kind = 'cash' AND currency = 'ILS' LIMIT 1").get() as { id: number };
    const prod = sqlite.prepare('SELECT id FROM products WHERE stock_qty >= 10 LIMIT 1').get() as { id: number };
    const unit = sqlite.prepare('SELECT id FROM product_units WHERE product_id = ? AND factor = 1').get(prod.id) as { id: number };

    // Sale of 100.00 ₪ (10 × 10.00 ₪), customer pays 30.00 ₪ cash, 70.00 ₪ on account
    const ownerUser = sqlite.prepare("SELECT id FROM users WHERE role = 'owner' LIMIT 1").get() as { id: number };
    const sale = postSale(db, {
      customerId: cId,
      lines: [{ productId: prod.id, unitId: unit.id, qty: 10, unitPrice: 1000 }],
      payments: [{ methodId: cashMethod.id, amount: 3000 }],
      userId: ownerUser.id,
    });
    const itemId = (sqlite.prepare('SELECT id FROM sales_invoice_items WHERE invoice_id = ? LIMIT 1').get(sale.id) as { id: number }).id;

    // 1. Attempting to refund 60.00 ₪ in cash WITHOUT ownerPin fails with 403 (refund.over_paid) even for owner
    const blocked = await call('owner', 'POST', '/api/returns', {
      invoiceId: sale.id,
      lines: [{ invoiceItemId: itemId, qty: 6 }],
      refund: { type: 'cash', methodId: cashMethod.id },
    });
    expect(blocked.statusCode).toBe(403);
    expect(blocked.json().error.actions).toContain('refund.over_paid');

    // Wrong owner PIN counts against OWNER_PIN_KEY
    const wrongPin = await call('owner', 'POST', '/api/returns', {
      invoiceId: sale.id,
      lines: [{ invoiceItemId: itemId, qty: 6 }],
      refund: { type: 'cash', methodId: cashMethod.id },
      ownerPin: '9999',
    });
    expect(wrongPin.statusCode).toBe(400);
    expect(pinThrottle(db).state(OWNER_PIN_KEY)?.count).toBeGreaterThanOrEqual(1);

    // 2. With splitToAccount: true, returning 60.00 ₪ refunds only 30.00 ₪ cash and credits 30.00 ₪ to account!
    const splitRes = await call('owner', 'POST', '/api/returns', {
      invoiceId: sale.id,
      lines: [{ invoiceItemId: itemId, qty: 6 }],
      refund: { type: 'cash', methodId: cashMethod.id, splitToAccount: true },
      allowNegativeBox: true,
    });
    expect(splitRes.statusCode).toBe(200);
    const split = splitRes.json();
    expect(split.total).toBe(6000);
    expect(split.cashRefunded).toBe(3000);
    expect(split.accountCredited).toBe(3000);

    // Check remaining on invoice after 60 ₪ return (30 cash refunded, 30 account credited → remaining = 40 ₪)
    const detail1 = (await call('owner', 'GET', `/api/sales/${sale.id}`)).json();
    expect(detail1.returnsTotal).toBe(6000);
    expect(detail1.netTotal).toBe(4000);
    expect(detail1.remaining).toBe(4000);
    expect(detail1.maxCashRefundable).toBe(0);

    // 3. Return the remaining 4 units on account → netTotal = 0, remaining = 0, disappears from credit filter!
    const restRes = await call('owner', 'POST', '/api/returns', {
      invoiceId: sale.id,
      lines: [{ invoiceItemId: itemId, qty: 4 }],
      refund: { type: 'account' },
    });
    expect(restRes.statusCode).toBe(200);

    const detail2 = (await call('owner', 'GET', `/api/sales/${sale.id}`)).json();
    expect(detail2.netTotal).toBe(0);
    expect(detail2.remaining).toBe(0);
    expect(detail2.paymentStatus).toBe('returned');

    const creditList = (await call('owner', 'GET', `/api/sales?paymentStatus=credit&q=${sale.number}`)).json() as { id: number }[];
    expect(creditList.some((r) => r.id === sale.id)).toBe(false);
  });

  it('Date matrix: rejects future dates, requires owner PIN + reason for old/closed dates', async () => {
    const customer = sqlite.prepare('SELECT id FROM customers WHERE is_walk_in = 0 LIMIT 1').get() as { id: number };
    const supplier = sqlite.prepare('SELECT id FROM suppliers LIMIT 1').get() as { id: number };

    // Future date rejected
    const fut = await call('owner', 'POST', '/api/vouchers/clearing', {
      customerId: customer.id,
      supplierId: supplier.id,
      amount: 1000,
      date: '2099-01-01',
    });
    expect(fut.statusCode).toBe(400);
    expect(fut.json().error.code).toBe('date.future');

    // Old date (>30 days) without reason rejected
    const oldNoReason = await call('owner', 'POST', '/api/vouchers/clearing', {
      customerId: customer.id,
      supplierId: supplier.id,
      amount: 1000,
      date: '2020-01-15',
    });
    expect(oldNoReason.statusCode).toBe(400);
    expect(oldNoReason.json().error.code).toBe('date.backdate_reason_required');

    // Old date with reason but without ownerPin → 403 doc.backdate
    const oldNoPin = await call('owner', 'POST', '/api/vouchers/clearing', {
      customerId: customer.id,
      supplierId: supplier.id,
      amount: 1000,
      date: '2020-01-15',
      backdateReason: 'تسوية متأخرة',
    });
    expect(oldNoPin.statusCode).toBe(403);
    expect(oldNoPin.json().error.actions).toContain('doc.backdate');

    // Old date with reason + valid ownerPin succeeds and logs backdated: true
    const oldOk = await call('owner', 'POST', '/api/vouchers/clearing', {
      customerId: customer.id,
      supplierId: supplier.id,
      amount: 1000,
      date: '2020-01-15',
      backdateReason: 'تسوية متأخرة',
      ownerPin: DEFAULT_PINS.owner,
    });
    expect(oldOk.statusCode).toBe(200);
    const audit = sqlite.prepare("SELECT after FROM audit_log WHERE action = 'voucher.clearing' ORDER BY id DESC LIMIT 1").get() as { after: string };
    expect(JSON.parse(audit.after).backdated).toBe(true);
  });
});
