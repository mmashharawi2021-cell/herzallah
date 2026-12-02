import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import ExcelJS from 'exceljs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { openDb, type Db } from '../src/db/client';
import { buildApp } from '../src/http/app';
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
  return (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { userId: users.find((u) => u.role === role)!.id, pin: DEFAULT_PINS[role] } })).json().token as string;
}
const call = (token: string, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: unknown) =>
  app.inject({ method, url, payload: payload as object, headers: { authorization: `Bearer ${token}` } });

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'herzallah-parties-'));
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

const cust = (name: string) => one<{ id: number }>(`SELECT id FROM customers WHERE name=?`, name).id;
const supp = (name: string) => one<{ id: number }>(`SELECT id FROM suppliers WHERE name=?`, name).id;
const method = (name: string) => one<{ id: number }>(`SELECT id FROM payment_methods WHERE name=?`, name).id;
const AMAL = 'سوبرماركت الأمل';
const NOUR_DIST = 'موزع النور للمنظفات';
const SUPPLIER_A = 'شركة النور للتوزيع';
const SUPPLIER_B = 'مصنع الأمل للمنظفات';
const cashCount = () => one<{ n: number }>(`SELECT COUNT(*) n FROM cash_transactions`).n;
const boxes = async () => ((await call(owner, 'GET', '/api/session')).json().boxes as { methodId: number; expected: number }[]).map((b) => [b.methodId, b.expected]);

describe('clearing voucher (customer pays the supplier directly)', () => {
  it('credits the customer, debits the supplier, touches no box, and the daily close still balances', async () => {
    const c = cust(NOUR_DIST);
    const s = supp(SUPPLIER_B);
    const customerBefore = (await call(owner, 'GET', `/api/customers/${c}/statement`)).json().closingBalance;
    const supplierBefore = (await call(owner, 'GET', `/api/suppliers/${s}/statement`)).json().closingBalance;
    const txBefore = cashCount();
    const boxesBefore = await boxes();

    const r = await call(owner, 'POST', '/api/vouchers/clearing', { customerId: c, supplierId: s, amount: 250000, reference: 'BOP-99812' });
    expect(r.statusCode).toBe(200);
    const v = r.json();
    expect(v).toMatchObject({ amount: 250000, reference: 'BOP-99812' });
    expect(v.customer.balanceAfter).toBe(customerBefore - 250000);
    expect(v.supplier.balanceAfter).toBe(supplierBefore - 250000);

    // no cash movement, every box unchanged
    expect(cashCount()).toBe(txBefore);
    expect(await boxes()).toEqual(boxesBefore);

    // statements show it on both sides
    const cs = (await call(owner, 'GET', `/api/customers/${c}/statement`)).json();
    expect(cs.rows.at(-1)).toMatchObject({ docType: 'clearing', label: 'سند مقاصة', docNumber: v.number, credit: 250000, debit: 0, balance: customerBefore - 250000 });
    expect(cs.rows.at(-1).description).toContain(SUPPLIER_B);
    const ss = (await call(owner, 'GET', `/api/suppliers/${s}/statement`)).json();
    expect(ss.rows.at(-1)).toMatchObject({ docType: 'clearing', debit: 250000, credit: 0, balance: supplierBefore - 250000 });

    // closing the day with exactly the expected amounts gives zero variance in every box
    const counts = (await call(owner, 'GET', '/api/session')).json().boxes.map((b: { methodId: number; expected: number }) => ({ methodId: b.methodId, counted: b.expected }));
    const closed = (await call(owner, 'POST', '/api/session/close', { counts })).json();
    expect(closed.boxes.every((b: { variance: number }) => b.variance === 0)).toBe(true);
  });

  it('is owner-only, refuses the walk-in customer and non-positive amounts', async () => {
    const body = { customerId: cust(AMAL), supplierId: supp(SUPPLIER_A), amount: 1000 };
    expect((await call(cashier, 'POST', '/api/vouchers/clearing', body)).statusCode).toBe(403);
    const walkIn = one<{ id: number }>(`SELECT id FROM customers WHERE is_walk_in=1`).id;
    expect((await call(owner, 'POST', '/api/vouchers/clearing', { ...body, customerId: walkIn })).json().error.code).toBe('clearing.walk_in');
    expect((await call(owner, 'POST', '/api/vouchers/clearing', { ...body, amount: 0 })).statusCode).toBe(400);
  });
});

describe('receipt and payment vouchers', () => {
  it('receives from a customer in shekels + dollars and prints the balance after', async () => {
    const c = cust(AMAL); // balance 307 ₪
    sqlite.prepare("UPDATE exchange_rates SET rate_micro = 3600000 WHERE currency = 'USD'").run(); // the owner's stored rate
    const v = (await call(cashier, 'POST', '/api/vouchers/receipt', {
      customerId: c,
      payments: [{ methodId: method('نقدي شيكل'), amount: 10000 }, { methodId: method('نقدي دولار'), amount: 2000, rateMicro: 3_600_000 }],
    })).json();
    expect(v).toMatchObject({ type: 'receipt', amountIls: 10000 + 7200, balanceAfter: 30700 - 17200 });
    expect(v.lines.map((l: { method: string; amount: number; ilsAmount: number }) => [l.method, l.amount, l.ilsAmount])).toEqual([['نقدي شيكل', 10000, 10000], ['نقدي دولار', 2000, 7200]]);
    expect(v.party.name).toBe(AMAL);
  });

  it('pays a supplier from the bank (owner only) and the box goes down', async () => {
    const s = supp(SUPPLIER_B);
    const body = { supplierId: s, payments: [{ methodId: method('بنك فلسطين'), amount: 100000, reference: 'TR-1' }] };
    expect((await call(cashier, 'POST', '/api/vouchers/payment', body)).statusCode).toBe(403);
    const bankBefore = (await boxes()).find(([m]) => m === method('بنك فلسطين'))![1]!;
    const v = (await call(owner, 'POST', '/api/vouchers/payment', body)).json();
    expect(v.type).toBe('payment');
    expect((await boxes()).find(([m]) => m === method('بنك فلسطين'))![1]).toBe(bankBefore - 100000);
    const ss = (await call(owner, 'GET', `/api/suppliers/${s}/statement`)).json();
    expect(ss.rows.at(-1)).toMatchObject({ label: 'سند صرف', docNumber: v.number, debit: 100000 });
  });
});

describe('account statement', () => {
  it('starts with the opening balance, keeps a running balance and matches the party balance', async () => {
    const c = cust(AMAL);
    const st = (await call(owner, 'GET', `/api/customers/${c}/statement`)).json();
    expect(st.openingBalance).toBe(0);
    expect(st.rows.map((r: { label: string }) => r.label)).toEqual(['فاتورة مبيعات', 'دفعة على فاتورة', 'سند قبض']);
    expect(st.rows.map((r: { balance: number }) => r.balance)).toEqual([75700, 45700, 30700]);
    expect(st.closingBalance).toBe(30700);
    expect(st.totalDebit - st.totalCredit).toBe(30700);
    const list = (await call(owner, 'GET', '/api/customers')).json();
    expect(list.find((x: { id: number }) => x.id === c).balance).toBe(st.closingBalance);
  });

  it('filters by period: movements before `from` roll into the opening balance', async () => {
    const c = cust(AMAL);
    sqlite.prepare(`UPDATE party_ledger SET date=? WHERE party_type='customer' AND party_id=? AND doc_type IN ('sale','sale_payment')`).run(addDays(today(), -10), c);
    const st = (await call(owner, 'GET', `/api/customers/${c}/statement?from=${addDays(today(), -2)}&to=${today()}`)).json();
    expect(st.openingBalance).toBe(45700);
    expect(st.rows).toHaveLength(1);
    expect(st.rows[0]).toMatchObject({ label: 'سند قبض', balance: 30700 });
  });

  it('labels purchase payments separately from payment vouchers (supplier side)', async () => {
    const st = (await call(owner, 'GET', `/api/suppliers/${supp(SUPPLIER_A)}/statement`)).json();
    expect(st.rows.map((r: { label: string }) => r.label)).toEqual(['فاتورة شراء', 'دفعة على فاتورة شراء']);
    expect(st.rows.at(-1).docNumber).toBe(1);
    expect(st.closingBalance).toBe(one<{ v: number }>(`SELECT total - paid v FROM purchase_invoices WHERE number=1`).v);
  });

  it('exports the statement to an RTL Excel sheet', async () => {
    const r = await call(owner, 'GET', `/api/customers/${cust(AMAL)}/statement.xlsx`);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(r.rawPayload as unknown as ArrayBuffer);
    const ws = wb.getWorksheet('كشف حساب')!;
    expect(ws.views[0]!.rightToLeft).toBe(true);
    expect(String(ws.getCell('A1').value)).toContain(AMAL);
    expect(ws.getRow(ws.actualRowCount).getCell(7).value).toBe(307);
  });

  it('edits a customer opening balance and the statement follows', async () => {
    const c = cust(AMAL);
    const before = (await call(owner, 'GET', `/api/customers/${c}`)).json();
    expect((await call(cashier, 'PUT', `/api/customers/${c}`, { ...before, openingBalance: 5000 })).statusCode).toBe(403);
    await call(owner, 'PUT', `/api/customers/${c}`, { name: before.name, priceTier: 'super_wholesale', creditLimit: 500000, openingBalance: 5000, openingDate: addDays(today(), -30) });
    const st = (await call(owner, 'GET', `/api/customers/${c}/statement`)).json();
    expect(st.rows[0]).toMatchObject({ label: 'رصيد افتتاحي', debit: 5000 });
    expect(st.closingBalance).toBe(30700 + 5000);
    expect((await call(owner, 'GET', `/api/customers/${c}`)).json()).toMatchObject({ priceTier: 'super_wholesale', creditLimit: 500000 });
  });
});

describe('purchases and purchase returns', () => {
  const unitOf = (product: string, factor: number) =>
    one<{ productId: number; unitId: number }>(`SELECT p.id productId, u.id unitId FROM products p JOIN product_units u ON u.product_id=p.id WHERE p.name=? AND u.factor=?`, product, factor);

  it('posts a purchase with mixed payment and reports products whose average cost changed', async () => {
    const tide = unitOf('مسحوق غسيل تايد يدوي 1 كغ', 12);
    const before = one<{ q: number; v: number }>(`SELECT stock_qty q, stock_value v FROM products WHERE id=?`, tide.productId);
    const r = (await call(owner, 'POST', '/api/purchases', {
      supplierId: supp(SUPPLIER_A), supplierInvoiceNo: 'N-6000', discount: 1000,
      lines: [{ ...tide, qty: 4, unitCost: 15000, expiryDate: addDays(today(), 500) }],
      payments: [{ methodId: method('نقدي شيكل'), amount: 20000 }],
    })).json();
    expect(r).toMatchObject({ total: 59000, paid: 20000 });
    const after = one<{ q: number; v: number }>(`SELECT stock_qty q, stock_value v FROM products WHERE id=?`, tide.productId);
    expect(after).toEqual({ q: before.q + 48, v: before.v + 59000 });
    expect(r.costChanges).toHaveLength(1);
    expect(r.costChanges[0]).toMatchObject({ productId: tide.productId, avgBefore: Math.round(before.v / before.q), avgAfter: Math.round(after.v / after.q) });
    expect(r.costChanges[0].units.find((u: { factor: number }) => u.factor === 12).costAfter).toBe(Math.round(after.v / after.q) * 12);
    // owner updates prices from the alert, audited
    const units = r.costChanges[0].units.map((u: { id: number; priceRetail: number; priceWholesale: number; priceSuperWholesale: number }) => ({ id: u.id, priceRetail: u.priceRetail + 100, priceWholesale: u.priceWholesale, priceSuperWholesale: u.priceSuperWholesale }));
    expect((await call(owner, 'PATCH', `/api/products/${tide.productId}/prices`, { units })).statusCode).toBe(200);
    expect(one<{ action: string }>(`SELECT action FROM audit_log ORDER BY id DESC`).action).toBe('product.prices');
    expect((await call(cashier, 'POST', '/api/purchases', {})).statusCode).toBe(403);
  });

  it('posts paid and free bonus lines, adding bonus stock and expiry batch at zero value while lowering WAC', async () => {
    const paid = unitOf('مسحوق غسيل تايد يدوي 1 كغ', 12);
    const bonus = unitOf('منظف أرضيات صنوبر 4 لتر', 4);
    const paidBefore = one<{ q: number; v: number }>(`SELECT stock_qty q, stock_value v FROM products WHERE id=?`, paid.productId);
    const bonusBefore = one<{ q: number; v: number; lastCost: number; lastBase: number }>(`SELECT stock_qty q, stock_value v, last_cost_agorot lastCost, last_cost_base_qty lastBase FROM products WHERE id=?`, bonus.productId);
    const expiry = addDays(today(), 240);
    const response = await call(owner, 'POST', '/api/purchases', {
      supplierId: supp(SUPPLIER_A), supplierInvoiceNo: 'HAB-2026-17',
      lines: [
        { ...paid, qty: 2, unitCost: 15000 },
        { ...bonus, qty: 10, unitCost: 0, isBonus: true, expiryDate: expiry },
      ],
    });
    expect(response.statusCode).toBe(200);
    const result = response.json();
    expect(result).toMatchObject({ total: 30000, paid: 0 });
    expect(result.purchase.items.find((item: { productId: number }) => item.productId === bonus.productId)).toMatchObject({ qty: 10, unitCost: 0, total: 0, stockCost: 0, isBonus: 1, expiryDate: expiry });
    expect(one<{ q: number; v: number }>(`SELECT stock_qty q, stock_value v FROM products WHERE id=?`, paid.productId)).toEqual({ q: paidBefore.q + 24, v: paidBefore.v + 30000 });
    const bonusAfter = one<{ q: number; v: number; lastCost: number; lastBase: number }>(`SELECT stock_qty q, stock_value v, last_cost_agorot lastCost, last_cost_base_qty lastBase FROM products WHERE id=?`, bonus.productId);
    expect(bonusAfter).toEqual({ q: bonusBefore.q + 40, v: bonusBefore.v, lastCost: bonusBefore.lastCost, lastBase: bonusBefore.lastBase });
    expect(Math.round(bonusAfter.v / bonusAfter.q)).toBeLessThan(Math.round(bonusBefore.v / bonusBefore.q));
    expect(one<{ qty: number; expiry: string }>(`SELECT qty_remaining qty, expiry_date expiry FROM batches WHERE product_id=? AND source_id=? ORDER BY id DESC LIMIT 1`, bonus.productId, result.id)).toEqual({ qty: 40, expiry });
    expect(one<{ qty: number; value: number }>(`SELECT qty_base qty, value FROM stock_movements WHERE product_id=? AND ref_type='purchase' AND ref_id=?`, bonus.productId, result.id)).toEqual({ qty: 40, value: 0 });
  });

  it('returns goods to the supplier from a purchase line: stock, batch and supplier balance go down', async () => {
    const p = one<{ id: number }>(`SELECT id FROM purchase_invoices WHERE number=2`).id; // supplier B, unpaid
    const detail = (await call(owner, 'GET', `/api/purchases/${p}`)).json();
    const line = detail.items.find((i: { productName: string }) => i.productName === 'منظف أرضيات صنوبر 4 لتر'); // 8 cartons ×4, batch Y2
    const prod = one<{ q: number; v: number }>(`SELECT stock_qty q, stock_value v FROM products WHERE id=?`, line.productId);
    const batch = one<{ r: number }>(`SELECT qty_remaining r FROM batches WHERE id=?`, line.batchId).r;
    const supBefore = (await call(owner, 'GET', `/api/suppliers/${supp(SUPPLIER_B)}/statement`)).json().closingBalance;

    const r = (await call(owner, 'POST', '/api/purchase-returns', { purchaseId: p, supplierId: supp(SUPPLIER_B), lines: [{ purchaseItemId: line.id, qty: 2 }], refund: { type: 'account' } })).json();
    const value = Math.round((line.stockCost * 8) / line.baseQty);
    expect(r.total).toBe(value);
    expect(one<{ q: number; v: number }>(`SELECT stock_qty q, stock_value v FROM products WHERE id=?`, line.productId)).toEqual({ q: prod.q - 8, v: prod.v - value });
    expect(one<{ r: number }>(`SELECT qty_remaining r FROM batches WHERE id=?`, line.batchId).r).toBe(batch - 8);
    const st = (await call(owner, 'GET', `/api/suppliers/${supp(SUPPLIER_B)}/statement`)).json();
    expect(st.rows.at(-1)).toMatchObject({ label: 'مرتجع مشتريات', debit: value });
    expect(st.closingBalance).toBe(supBefore - value);
    // stock still reconciles with its movements
    const m = one<{ q: number; v: number }>(`SELECT SUM(qty_base) q, SUM(value) v FROM stock_movements WHERE product_id=?`, line.productId);
    expect(m).toEqual(one(`SELECT stock_qty q, stock_value v FROM products WHERE id=?`, line.productId));
    // more than purchased − returned is refused
    expect((await call(owner, 'POST', '/api/purchase-returns', { purchaseId: p, supplierId: supp(SUPPLIER_B), lines: [{ purchaseItemId: line.id, qty: 7 }], refund: { type: 'account' } })).json().error.code).toBe('purchase_return.too_much');
  });

  it('a supplier cash refund enters the box and nets out on the supplier account', async () => {
    const p = one<{ id: number }>(`SELECT id FROM purchase_invoices WHERE number=1`).id;
    const line = (await call(owner, 'GET', `/api/purchases/${p}`)).json().items.find((i: { productName: string }) => i.productName === 'جل غسيل برسيل 2.5 لتر');
    const cash = method('نقدي شيكل');
    const boxBefore = (await boxes()).find(([m]) => m === cash)![1]!;
    const supBefore = (await call(owner, 'GET', `/api/suppliers/${supp(SUPPLIER_A)}/statement`)).json().closingBalance;
    const r = (await call(owner, 'POST', '/api/purchase-returns', { purchaseId: p, supplierId: supp(SUPPLIER_A), lines: [{ purchaseItemId: line.id, qty: 1 }], refund: { type: 'cash', methodId: cash } })).json();
    expect((await boxes()).find(([m]) => m === cash)![1]).toBe(boxBefore + r.total);
    expect((await call(owner, 'GET', `/api/suppliers/${supp(SUPPLIER_A)}/statement`)).json().closingBalance).toBe(supBefore);
  });

  it('lists purchases per supplier', async () => {
    const list = (await call(owner, 'GET', `/api/purchases?supplierId=${supp(SUPPLIER_A)}`)).json();
    expect(list.map((x: { number: number }) => x.number)).toEqual([1]);
    expect(all(`SELECT id FROM purchase_invoices`)).toHaveLength(2);
  });
});

describe('deleting a supplier', () => {
  it('deletes an unused duplicate supplier and writes an audit row', async () => {
    const created = (await call(owner, 'POST', '/api/suppliers', { name: 'مورد مكرر', phone: '0599000000' })).json() as { id: number };
    expect((await call(cashier, 'DELETE', `/api/suppliers/${created.id}`)).statusCode).toBe(403);
    const r = await call(owner, 'DELETE', `/api/suppliers/${created.id}`);
    expect(r.statusCode).toBe(200);
    expect(all(`SELECT id FROM suppliers WHERE id=?`, created.id)).toHaveLength(0);
    expect(one<{ n: number }>(`SELECT COUNT(*) n FROM audit_log WHERE action='supplier.delete' AND entity_id=?`, created.id).n).toBe(1);
  });

  it('refuses a supplier with an opening balance', async () => {
    const created = (await call(owner, 'POST', '/api/suppliers', { name: 'مورد برصيد', openingBalance: 50_000 })).json() as { id: number };
    const r = await call(owner, 'DELETE', `/api/suppliers/${created.id}`);
    expect(r.statusCode).toBe(400);
    expect(r.json().error.code).toBe('supplier.has_balance');
    expect(one<{ n: number }>(`SELECT COALESCE(SUM(credit - debit), 0) n FROM party_ledger WHERE party_type='supplier' AND party_id=?`, created.id).n).toBe(50_000);
  });

  it('refuses a supplier that has purchases, keeping invoices and balance intact', async () => {
    const used = one<{ id: number } | undefined>(`SELECT supplier_id id FROM purchase_invoices LIMIT 1`)
      ?? one<{ id: number } | undefined>(`SELECT party_id id FROM party_ledger WHERE party_type='supplier' AND doc_type <> 'opening' LIMIT 1`);
    expect(used).toBeDefined();
    const before = one<{ n: number }>(`SELECT COUNT(*) n FROM party_ledger WHERE party_type='supplier' AND party_id=?`, used!.id).n;
    const r = await call(owner, 'DELETE', `/api/suppliers/${used!.id}`);
    expect(r.statusCode).toBe(400);
    expect(r.json().error.code).toBe('supplier.has_activity');
    expect(all(`SELECT id FROM suppliers WHERE id=?`, used!.id)).toHaveLength(1);
    expect(one<{ n: number }>(`SELECT COUNT(*) n FROM party_ledger WHERE party_type='supplier' AND party_id=?`, used!.id).n).toBe(before);
  });
});

describe('validation errors name the field', () => {
  it('points at the bad line and field instead of a bare generic message', async () => {
    const r = await call(owner, 'POST', '/api/purchases', {
      supplierId: supp(SUPPLIER_A),
      lines: [{ productId: 1, unitId: 1, qty: 1, unitCost: 100 }, { productId: 1, unitId: 1, qty: 1, unitCost: 100, expiryDate: '30/11/2026' }],
    });
    expect(r.statusCode).toBe(400);
    expect(r.json().error.code).toBe('validation');
    expect(r.json().error.message).toBe('بيانات غير صالحة: السطر 2 ← تاريخ الصلاحية');
  });
});

describe('fractional purchase quantities and the autosaved purchase form', () => {
  const unitOf = (product: string, factor: number) =>
    one<{ productId: number; unitId: number }>(`SELECT p.id productId, u.id unitId FROM products p JOIN product_units u ON u.product_id=p.id WHERE p.name=? AND u.factor=?`, product, factor);
  const stock = (pid: number) => one<{ q: number; v: number }>(`SELECT stock_qty q, stock_value v FROM products WHERE id=?`, pid);

  it('posts 1.5 cartons of 12 as 18 pieces with the exact typed total, reconciling stock and supplier', async () => {
    const tide = unitOf('مسحوق غسيل تايد يدوي 1 كغ', 12);
    const base = unitOf('مسحوق غسيل تايد يدوي 1 كغ', 1);
    const before = stock(tide.productId);
    const balBefore = one<{ b: number }>(`SELECT COALESCE(SUM(credit-debit),0) b FROM party_ledger WHERE party_type='supplier' AND party_id=?`, supp(SUPPLIER_A)).b;
    // 1.5 × 370.01 = 555.015 → 555.02 (half-up); 18 pieces
    const r = await call(owner, 'POST', '/api/purchases', { supplierId: supp(SUPPLIER_A), lines: [{ ...tide, qty: 1.5, unitCost: 37001 }] });
    expect(r.statusCode).toBe(200);
    const body = r.json();
    expect(body.total).toBe(55502);
    // 55502 over 18 pieces = 8 × 30.84 + 10 × 30.83 (exact, satisfies total = qty × unitCost)
    expect(body.purchase.items.map((i: { unitId: number; factor: number; qty: number; unitCost: number; total: number }) => [i.unitId, i.factor, i.qty, i.unitCost, i.total]))
      .toEqual([[base.unitId, 1, 8, 3084, 24672], [base.unitId, 1, 10, 3083, 30830]]);
    expect(stock(tide.productId)).toEqual({ q: before.q + 18, v: before.v + 55502 });
    const balAfter = one<{ b: number }>(`SELECT COALESCE(SUM(credit-debit),0) b FROM party_ledger WHERE party_type='supplier' AND party_id=?`, supp(SUPPLIER_A)).b;
    expect(balAfter - balBefore).toBe(55502);
  });

  it('refuses a fraction that is not a whole number of pieces', async () => {
    const tide = unitOf('مسحوق غسيل تايد يدوي 1 كغ', 12);
    const r = await call(owner, 'POST', '/api/purchases', { supplierId: supp(SUPPLIER_A), lines: [{ ...tide, qty: 1.3, unitCost: 10000 }] });
    expect(r.statusCode).toBe(400);
    expect(r.json().error.code).toBe('purchase.fraction');
  });

  it('autosaves the unposted purchase form per owner and clears it once the invoice is posted', async () => {
    const tide = unitOf('مسحوق غسيل تايد يدوي 1 كغ', 12);
    expect((await call(owner, 'GET', '/api/purchases/draft')).json()).toBeNull();
    const draft = { supplierId: String(supp(SUPPLIER_A)), invoiceNo: 'X-1', date: '2026-11-30', discount: '', lines: [{ ...tide, qty: '1.5', cost: '370', isBonus: false, expiry: '' }] };
    expect((await call(owner, 'PUT', '/api/purchases/draft', draft)).statusCode).toBe(200);
    expect((await call(cashier, 'GET', '/api/purchases/draft')).statusCode).toBe(403);
    expect((await call(owner, 'GET', '/api/purchases/draft')).json()).toMatchObject(draft);
    await call(owner, 'POST', '/api/purchases', { supplierId: supp(SUPPLIER_A), lines: [{ ...tide, qty: 1, unitCost: 100 }] });
    expect((await call(owner, 'GET', '/api/purchases/draft')).json()).toBeNull();
  });
});
