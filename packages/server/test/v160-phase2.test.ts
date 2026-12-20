import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb } from '../src/db/client';
import { buildApp } from '../src/http/app';
import { DEFAULT_PINS } from '../src/seed/defaults';
import { seedDemo } from '../src/seed/demo';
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

const partyBal = (type: 'customer' | 'supplier', id: number) => {
  const v = (sqlite.prepare('SELECT COALESCE(SUM(debit - credit), 0) AS v FROM party_ledger WHERE party_type = ? AND party_id = ?').get(type, id) as { v: number }).v;
  return type === 'customer' ? v : -v;
};

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'herzallah-v160-p2-'));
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

describe('v1.6.0 Phase 2 — Party Transfers, Settlement Discount, and Document Time', () => {
  it('#3 & #11: Customer-to-customer debt transfer (مهند ← أكرم) with invoice reference, zero box impact, and voiding', async () => {
    const ownerUser = sqlite.prepare("SELECT id FROM users WHERE role = 'owner' LIMIT 1").get() as { id: number };
    const muhanad = (await call('owner', 'POST', '/api/customers', { name: 'مهند', creditLimit: 500_000 })).json().id as number;
    const akram = (await call('owner', 'POST', '/api/customers', { name: 'أكرم', creditLimit: 5_000 })).json().id as number;
    const walkIn = (sqlite.prepare('SELECT id FROM customers WHERE is_walk_in = 1').get() as { id: number }).id;
    const prod = sqlite.prepare('SELECT id FROM products WHERE stock_qty >= 5 LIMIT 1').get() as { id: number };
    const unit = sqlite.prepare('SELECT id FROM product_units WHERE product_id = ? AND factor = 1').get(prod.id) as { id: number };

    // Credit sale of 100.00 ₪ to مهند
    const sale = postSale(db, {
      customerId: muhanad,
      lines: [{ productId: prod.id, unitId: unit.id, qty: 5, unitPrice: 2000 }],
      payments: [],
      userId: ownerUser.id,
    });
    expect(partyBal('customer', muhanad)).toBe(10_000);

    const cashCountBefore = (sqlite.prepare('SELECT COUNT(*) AS c FROM cash_transactions').get() as { c: number }).c;

    // Cashier forbidden
    const cRes = await call('cashier', 'POST', '/api/party-transfers', {
      partyType: 'customer', fromPartyId: muhanad, toPartyId: akram, amount: 10_000, ownerPin: DEFAULT_PINS.owner,
    });
    expect(cRes.statusCode).toBe(403);

    // Owner without PIN → 403 party.transfer
    const noPin = await call('owner', 'POST', '/api/party-transfers', {
      partyType: 'customer', fromPartyId: muhanad, toPartyId: akram, amount: 10_000, referenceInvoiceId: sale.id,
    });
    expect(noPin.statusCode).toBe(403);
    expect(noPin.json().error.actions).toContain('party.transfer');

    // Walk-in refused
    const walkInRes = await call('owner', 'POST', '/api/party-transfers', {
      partyType: 'customer', fromPartyId: muhanad, toPartyId: walkIn, amount: 1000, ownerPin: DEFAULT_PINS.owner,
    });
    expect(walkInRes.statusCode).toBe(400);
    expect(walkInRes.json().error.code).toBe('transfer.walk_in');

    // Valid transfer with PIN + invoice reference + docAt
    const okRes = await call('owner', 'POST', '/api/party-transfers', {
      partyType: 'customer',
      fromPartyId: muhanad,
      toPartyId: akram,
      amount: 10_000,
      docAt: '09:15',
      referenceInvoiceId: sale.id,
      notes: 'تحويل بطلب مهند',
      ownerPin: DEFAULT_PINS.owner,
    });
    expect(okRes.statusCode).toBe(200);
    const tr = okRes.json();
    expect(tr.creditLimitExceeded).toBe(true); // 100 ₪ > 50 ₪ limit
    expect(tr.referenceInvoiceNumber).toBe(sale.number);
    expect(tr.docAt).toBe('09:15');
    expect(partyBal('customer', muhanad)).toBe(0);
    expect(partyBal('customer', akram)).toBe(10_000);

    // ZERO cash transactions written!
    const cashCountAfter = (sqlite.prepare('SELECT COUNT(*) AS c FROM cash_transactions').get() as { c: number }).c;
    expect(cashCountAfter).toBe(cashCountBefore);

    // Invoice still belongs to مهند
    const invRow = sqlite.prepare('SELECT customer_id AS cid FROM sales_invoices WHERE id = ?').get(sale.id) as { cid: number };
    expect(invRow.cid).toBe(muhanad);

    // Void reverses both balances cleanly
    const voidRes = await call('owner', 'POST', `/api/party-transfers/${tr.id}/void`, { reason: 'خطأ في الاختيار' });
    expect(voidRes.statusCode).toBe(200);
    expect(voidRes.json().status).toBe('voided');
    expect(partyBal('customer', muhanad)).toBe(10_000);
    expect(partyBal('customer', akram)).toBe(0);
  });

  it('#12 & D3: Settlement discount (190 cash + 10 discount = 200 settled) updates ledger, P&L, and box accurately, and reverses on void', async () => {
    const cId = (await call('owner', 'POST', '/api/customers', { name: 'عميل خصم التسوية', openingBalance: 20_000 })).json().id as number;
    const cashMethod = sqlite.prepare("SELECT id FROM payment_methods WHERE kind = 'cash' AND currency = 'ILS' LIMIT 1").get() as { id: number };
    const session = sqlite.prepare("SELECT business_date AS d FROM cash_sessions WHERE status = 'open'").get() as { d: string };

    const cashInBefore = (sqlite.prepare("SELECT COALESCE(SUM(ils_amount), 0) AS v FROM cash_transactions WHERE direction = 'in' AND payment_method_id = ?").get(cashMethod.id) as { v: number }).v;
    const plBefore = (await call('owner', 'GET', `/api/reports/profit-loss?from=${session.d}&to=${session.d}`)).json().summary;

    // Discount exceeding balance refused
    const tooBig = await call('owner', 'POST', '/api/vouchers/receipt', {
      customerId: cId,
      payments: [{ methodId: cashMethod.id, amount: 19_000 }],
      discount: 5_000,
    });
    expect(tooBig.statusCode).toBe(400);
    expect(tooBig.json().error.code).toBe('voucher.discount_exceeds_balance');

    // Cashier needs owner PIN for settlement discount
    const cashierBlocked = await call('cashier', 'POST', '/api/vouchers/receipt', {
      customerId: cId,
      payments: [{ methodId: cashMethod.id, amount: 18_000 }],
      discount: 2_000,
    });
    expect(cashierBlocked.statusCode).toBe(403);
    expect(cashierBlocked.json().error.actions).toContain('discount.settlement');

    // Owner posts 190 ₪ cash + 10 ₪ settlement discount
    const recRes = await call('owner', 'POST', '/api/vouchers/receipt', {
      customerId: cId,
      payments: [{ methodId: cashMethod.id, amount: 19_000 }],
      discount: 1_000,
      docAt: '10:30',
      notes: 'تسوية كاملة',
    });
    expect(recRes.statusCode).toBe(200);
    const v = recRes.json();
    expect(v.amountIls).toBe(19_000);
    expect(v.discount).toBe(1_000);
    expect(v.totalSettled).toBe(20_000);
    expect(v.balanceAfter).toBe(0);
    expect(partyBal('customer', cId)).toBe(0);

    // Box received ONLY 190 ₪!
    const cashInAfter = (sqlite.prepare("SELECT COALESCE(SUM(ils_amount), 0) AS v FROM cash_transactions WHERE direction = 'in' AND payment_method_id = ?").get(cashMethod.id) as { v: number }).v;
    expect(cashInAfter - cashInBefore).toBe(19_000);

    // P&L reduced by 10 ₪ (discountAllowed)
    const plAfter = (await call('owner', 'GET', `/api/reports/profit-loss?from=${session.d}&to=${session.d}`)).json().summary;
    expect(plAfter.discountAllowed - plBefore.discountAllowed).toBe(1_000);
    expect(plBefore.netProfit - plAfter.netProfit).toBe(1_000);

    // Voiding reverses BOTH 190 ₪ and 10 ₪ discount
    const voidRes = await call('owner', 'POST', `/api/vouchers/${v.id}/void`, { allowNegativeBox: true });
    expect(voidRes.statusCode).toBe(200);
    expect(partyBal('customer', cId)).toBe(20_000);
    const plVoided = (await call('owner', 'GET', `/api/reports/profit-loss?from=${session.d}&to=${session.d}`)).json().summary;
    expect(plVoided.discountAllowed).toBe(plBefore.discountAllowed);
  });

  it('#13 & D7: Statement sorts by date then docAt, and rejects invalid time', async () => {
    const cId = (await call('owner', 'POST', '/api/customers', { name: 'عميل ترتيب الوقت', openingBalance: 10_000 })).json().id as number;
    const cashMethod = sqlite.prepare("SELECT id FROM payment_methods WHERE kind = 'cash' AND currency = 'ILS' LIMIT 1").get() as { id: number };

    // Invalid time rejected by route zod validation
    const bad = await call('owner', 'POST', '/api/vouchers/receipt', {
      customerId: cId, payments: [{ methodId: cashMethod.id, amount: 1000 }], docAt: '25:99',
    });
    expect(bad.statusCode).toBe(400);

    // Post 11:00 first, then 08:30 second — statement must sort 08:30 before 11:00!
    const vLate = (await call('owner', 'POST', '/api/vouchers/receipt', {
      customerId: cId, payments: [{ methodId: cashMethod.id, amount: 2000 }], docAt: '11:00',
    })).json();
    const vEarly = (await call('owner', 'POST', '/api/vouchers/receipt', {
      customerId: cId, payments: [{ methodId: cashMethod.id, amount: 1000 }], docAt: '08:30',
    })).json();

    const st = (await call('owner', 'GET', `/api/customers/${cId}/statement`)).json();
    const recRows = st.rows.filter((r: { docType: string }) => r.docType === 'receipt');
    expect(recRows[0].docNumber).toBe(vEarly.number);
    expect(recRows[0].docAt).toBe('08:30');
    expect(recRows[1].docNumber).toBe(vLate.number);
    expect(recRows[1].docAt).toBe('11:00');
  });
});
