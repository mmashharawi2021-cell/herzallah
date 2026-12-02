import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { openDb, type Db } from '../src/db/client';
import { buildApp } from '../src/http/app';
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
const call = (token: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown) =>
  app.inject({ method, url, payload: payload as object, headers: { authorization: `Bearer ${token}` } });

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'herzallah-pos-'));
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

const ids = () => ({
  walkIn: one<{ id: number }>(`SELECT id FROM customers WHERE is_walk_in=1`).id,
  wholesale: one<{ id: number }>(`SELECT id FROM customers WHERE name='سوبرماركت الأمل'`).id,
  cash: one<{ id: number }>(`SELECT id FROM payment_methods WHERE name='نقدي شيكل'`).id,
  usd: one<{ id: number }>(`SELECT id FROM payment_methods WHERE name='نقدي دولار'`).id,
  palpay: one<{ id: number }>(`SELECT id FROM payment_methods WHERE name='بال باي'`).id,
});
const unit = (product: string, factor: number) =>
  one<{ productId: number; unitId: number; retail: number; wholesale: number }>(`
    SELECT p.id productId, u.id unitId, u.price_retail retail, u.price_wholesale wholesale FROM products p JOIN product_units u ON u.product_id=p.id
    WHERE p.name=? AND u.factor=?`, product, factor);
const FAIRY = 'سائل جلي فيري ليمون 1 لتر';
const DETTOL = 'مطهر ديتول 500 مل';

async function draft(token: string, body: Record<string, unknown>) {
  const r = await call(token, 'PUT', '/api/drafts', body);
  expect(r.statusCode).toBe(200);
  return r.json().id as number;
}

describe('POS drafts', () => {
  it('autosaves a draft on every edit and restores it after a restart', async () => {
    const f = unit(FAIRY, 1);
    const id = await draft(cashier, { customerId: ids().walkIn, priceTier: 'retail', lines: [{ ...f, qty: 2, unitPrice: f.retail }] });
    await draft(cashier, { id, customerId: ids().walkIn, priceTier: 'retail', lines: [{ ...f, qty: 3, unitPrice: f.retail, discount: 100 }] });
    // "power cut": a brand-new app instance on the same database file
    await app.close();
    app = buildApp(db);
    cashier = await login('cashier');
    const restored = (await call(cashier, 'GET', '/api/drafts/current')).json();
    expect(restored.id).toBe(id);
    expect(restored.lines).toEqual([{ productId: f.productId, unitId: f.unitId, qty: 3, unitPrice: f.retail, discount: 100 }]);
    expect(restored.products[0].name).toBe(FAIRY);
    // drafts never touch stock or money
    expect(one<{ n: number }>(`SELECT COUNT(*) n FROM stock_movements WHERE ref_id=?`, id).n).toBe(0);
  });

  it('holds several invoices and resumes one, refusing while the current one has lines', async () => {
    const f = unit(FAIRY, 1);
    const a = await draft(cashier, { customerId: ids().walkIn, priceTier: 'retail', lines: [{ ...f, qty: 1, unitPrice: f.retail }] });
    await call(cashier, 'POST', `/api/drafts/${a}/hold`, { label: 'أبو أحمد' });
    const b = await draft(cashier, { customerId: ids().walkIn, priceTier: 'retail', lines: [{ ...f, qty: 2, unitPrice: f.retail }] });
    await call(cashier, 'POST', `/api/drafts/${b}/hold`, {});
    const held = (await call(cashier, 'GET', '/api/drafts/held')).json();
    expect(held.map((h: { id: number }) => h.id).sort()).toEqual([a, b].sort());
    expect(held.find((h: { id: number }) => h.id === a).holdLabel).toBe('أبو أحمد');
    const c = await draft(cashier, { customerId: ids().walkIn, priceTier: 'retail', lines: [{ ...f, qty: 5, unitPrice: f.retail }] });
    expect((await call(cashier, 'POST', `/api/drafts/${a}/resume`)).json().error.code).toBe('draft.current_not_empty');
    await draft(cashier, { id: c, customerId: ids().walkIn, priceTier: 'retail', lines: [] });
    const resumed = (await call(cashier, 'POST', `/api/drafts/${a}/resume`)).json();
    expect(resumed).toMatchObject({ id: a, status: 'draft' });
    expect((await call(cashier, 'GET', '/api/drafts/current')).json().id).toBe(a);
  });

  it('posts a draft with mixed payments (shekel + dollars + PalPay + rest on account)', async () => {
    const i = ids();
    const f = unit(FAIRY, 12);
    const d = await draft(cashier, { customerId: i.wholesale, priceTier: 'wholesale', lines: [{ ...f, qty: 2, unitPrice: f.wholesale }] }); // 240 ₪
    sqlite.prepare("UPDATE exchange_rates SET rate_micro = 3600000 WHERE currency = 'USD'").run(); // the owner's stored rate
    const r = await call(cashier, 'POST', `/api/drafts/${d}/post`, {
      payments: [
        { methodId: i.cash, amount: 5000 },
        { methodId: i.usd, amount: 2000, rateMicro: 3_600_000 }, // $20 = 72 ₪
        { methodId: i.palpay, amount: 3000, reference: 'PP-1' },
      ],
    });
    expect(r.statusCode).toBe(200);
    const inv = r.json().invoice;
    expect(inv).toMatchObject({ total: 24000, paid: 5000 + 7200 + 3000, onAccount: 24000 - 15200 });
    expect(inv.payments.map((p: { method: string; amount: number; ilsAmount: number }) => [p.method, p.amount, p.ilsAmount])).toEqual([
      ['نقدي شيكل', 5000, 5000], ['نقدي دولار', 2000, 7200], ['بال باي', 3000, 3000],
    ]);
    // previous balance 307 ₪ → current 307 + 240 − 152 = 395 ₪
    expect(inv.previousBalance).toBe(30700);
    expect(inv.currentBalance).toBe(39500);
    expect(one<{ n: number }>(`SELECT COUNT(*) n FROM sales_invoices WHERE id=?`, d).n).toBe(0); // draft removed
  });

  it('returns 403 with the actions needing approval, then posts with the owner PIN', async () => {
    const f = unit(FAIRY, 1);
    const d = await draft(cashier, { customerId: ids().walkIn, priceTier: 'wholesale', lines: [{ ...f, qty: 1, unitPrice: 900 }] });
    const denied = await call(cashier, 'POST', `/api/drafts/${d}/post`, { payments: [{ methodId: ids().cash, amount: 900 }] });
    expect(denied.statusCode).toBe(403);
    expect(denied.json().error.actions.sort()).toEqual(['price.override', 'tier.downgrade']);
    expect((await call(cashier, 'GET', '/api/drafts/current')).json().id).toBe(d); // draft kept
    const ok = await call(cashier, 'POST', `/api/drafts/${d}/post`, { payments: [{ methodId: ids().cash, amount: 900 }], ownerPin: DEFAULT_PINS.owner });
    expect(ok.statusCode).toBe(200);
    expect(all(`SELECT action FROM audit_log WHERE entity_id=? AND approved_by_user_id IS NOT NULL`, ok.json().id)).toHaveLength(2);
  });

  it('adds an electronic payment method from the payment screen', async () => {
    const r = (await call(cashier, 'POST', '/api/payment-methods', { name: 'محفظة ملال' })).json();
    expect(r.name).toBe('محفظة ملال');
    const s = (await call(cashier, 'GET', '/api/session')).json();
    expect(s.boxes.map((b: { name: string }) => b.name)).toContain('محفظة ملال');
    expect((await call(cashier, 'POST', '/api/payment-methods', { name: 'محفظة ملال' })).json().error.code).toBe('payment.method_exists');
  });
});

describe('void and edit', () => {
  async function sell(token = cashier) {
    const d = unit(DETTOL, 1); // FEFO: second batch (Y1) since the 25-day batch was sold
    const id = await draft(token, { customerId: ids().walkIn, priceTier: 'retail', lines: [{ ...d, qty: 3, unitPrice: d.retail }] });
    return (await call(token, 'POST', `/api/drafts/${id}/post`, { payments: [{ methodId: ids().cash, amount: 3 * d.retail }] })).json();
  }

  it('voids: stock back to the same batches, ledger reversed, cash refunded; cashier needs the owner PIN', async () => {
    const before = one<{ q: number; v: number }>(`SELECT stock_qty q, stock_value v FROM products WHERE name=?`, DETTOL);
    const batchesBefore = all<{ id: number; r: number }>(`SELECT b.id, b.qty_remaining r FROM batches b JOIN products p ON p.id=b.product_id WHERE p.name=? ORDER BY b.id`, DETTOL);
    const sale = await sell();
    expect((await call(cashier, 'POST', `/api/sales/${sale.id}/void`, {})).statusCode).toBe(403);
    const v = await call(cashier, 'POST', `/api/sales/${sale.id}/void`, { ownerPin: DEFAULT_PINS.owner, reason: 'خطأ' });
    expect(v.json().status).toBe('voided');
    expect(one<{ q: number; v: number }>(`SELECT stock_qty q, stock_value v FROM products WHERE name=?`, DETTOL)).toEqual(before);
    expect(all(`SELECT b.id, b.qty_remaining r FROM batches b JOIN products p ON p.id=b.product_id WHERE p.name=? ORDER BY b.id`, DETTOL)).toEqual(batchesBefore);
    expect(one<{ v: number }>(`SELECT SUM(CASE direction WHEN 'in' THEN ils_amount ELSE -ils_amount END) v FROM cash_transactions WHERE doc_id=? AND doc_type IN ('sale','sale_void')`, sale.id).v).toBe(0);
    expect((await call(owner, 'POST', `/api/sales/${sale.id}/void`, {})).json().error.code).toBe('invoice.not_posted');
  });

  it('edits a posted invoice as void + reissue with the same number, version 2 and replaces_invoice_id', async () => {
    const sale = await sell(owner);
    const draftView = (await call(owner, 'POST', `/api/sales/${sale.id}/edit`)).json();
    expect(draftView.replacesNumber).toBe(sale.number);
    const d = unit(DETTOL, 1);
    await draft(owner, { id: draftView.id, customerId: ids().walkIn, priceTier: 'retail', lines: [{ ...d, qty: 1, unitPrice: d.retail }] });
    const re = (await call(owner, 'POST', `/api/drafts/${draftView.id}/post`, { payments: [{ methodId: ids().cash, amount: d.retail }] })).json();
    expect(re.invoice).toMatchObject({ number: sale.number, version: 2, replacesInvoiceId: sale.id, status: 'posted', total: d.retail });
    expect(all(`SELECT status, version FROM sales_invoices WHERE number=? ORDER BY version`, sale.number)).toEqual([{ status: 'voided', version: 1 }, { status: 'posted', version: 2 }]);
    expect((await call(owner, 'GET', `/api/sales/by-number/${sale.number}`)).json().id).toBe(re.id);
    expect((await call(cashier, 'POST', `/api/sales/${re.id}/edit`)).statusCode).toBe(403);
  });
});

describe('sales returns', () => {
  it('returns part of an invoice line at its net price into the original batches, refunding cash', async () => {
    // wholesale invoice from the seed: 1 carton Dettol (consumed the 25-day batch), invoice discount 4 ₪ on 761 ₪
    const inv = one<{ id: number; number: number }>(`SELECT i.id, i.number FROM sales_invoices i JOIN customers c ON c.id=i.customer_id WHERE c.name='سوبرماركت الأمل'`);
    const detail = (await call(owner, 'GET', `/api/sales/${inv.id}`)).json();
    const line = detail.items.find((x: { productName: string }) => x.productName === DETTOL);
    const nearBatch = one<{ id: number }>(`SELECT b.id FROM batches b JOIN products p ON p.id=b.product_id WHERE p.name=? ORDER BY b.expiry_date LIMIT 1`, DETTOL);

    // cashier without PIN → 403
    expect((await call(cashier, 'POST', '/api/returns', { invoiceId: inv.id, lines: [{ invoiceItemId: line.id, qty: 1 }], refund: { type: 'cash', methodId: ids().cash } })).statusCode).toBe(403);
    // more than sold
    expect((await call(owner, 'POST', '/api/returns', { invoiceId: inv.id, lines: [{ invoiceItemId: line.id, qty: 2 }], refund: { type: 'account' } })).json().error.code).toBe('return.too_much');

    const ret = (await call(owner, 'POST', '/api/returns', { invoiceId: inv.id, lines: [{ invoiceItemId: line.id, qty: 1 }], refund: { type: 'account' } })).json();
    const expected = line.total - Math.round((400 * line.total) / 76100);
    expect(ret.total).toBe(expected);
    expect(one<{ r: number }>(`SELECT qty_remaining r FROM batches WHERE id=?`, nearBatch.id).r).toBe(12); // back into the original batch
    expect(one<{ c: number }>(`SELECT credit c FROM party_ledger WHERE doc_type='sale_return' AND doc_id=?`, ret.id).c).toBe(expected);
    expect((await call(owner, 'GET', `/api/sales/${inv.id}`)).json().items.find((x: { id: number }) => x.id === line.id).returnedBase).toBe(12);
    // nothing left to return; and the invoice can no longer be voided
    expect((await call(owner, 'POST', '/api/returns', { invoiceId: inv.id, lines: [{ invoiceItemId: line.id, qty: 1 }], refund: { type: 'account' } })).json().error.code).toBe('return.too_much');
    expect((await call(owner, 'POST', `/api/sales/${inv.id}/void`, {})).json().error.code).toBe('invoice.has_returns');
  });

  it('refunds cash for a walk-in, can write returned goods off as damaged, and updates the dashboard', async () => {
    const inv = one<{ id: number }>(`SELECT i.id FROM sales_invoices i JOIN customers c ON c.id=i.customer_id WHERE c.is_walk_in=1 ORDER BY i.id LIMIT 1`); // 3 fairy + 1 clorox + 2 freshener = 66 ₪
    const d = (await call(owner, 'GET', `/api/sales/${inv.id}`)).json();
    const fairy = d.items.find((x: { productName: string }) => x.productName === FAIRY);
    const clorox = d.items.find((x: { productName: string }) => x.productName === 'كلور كلوركس 4 لتر');
    const stockBefore = one<{ q: number }>(`SELECT stock_qty q FROM products WHERE name='كلور كلوركس 4 لتر'`).q;
    const dashBefore = (await call(owner, 'GET', '/api/dashboard')).json();
    expect((await call(owner, 'POST', '/api/returns', { invoiceId: inv.id, lines: [{ invoiceItemId: fairy.id, qty: 1 }], refund: { type: 'account' } })).json().error.code).toBe('return.walk_in_account');
    const r = (await call(owner, 'POST', '/api/returns', {
      invoiceId: inv.id, refund: { type: 'cash', methodId: ids().cash },
      lines: [{ invoiceItemId: fairy.id, qty: 2 }, { invoiceItemId: clorox.id, qty: 1, toDamaged: true }],
    })).json();
    expect(r.total).toBe(2 * 1200 + 1400);
    expect(one<{ q: number }>(`SELECT stock_qty q FROM products WHERE name='كلور كلوركس 4 لتر'`).q).toBe(stockBefore); // damaged: not restocked
    expect(one<{ v: number }>(`SELECT ils_amount v FROM cash_transactions WHERE doc_type='sale_return' AND doc_id=? AND direction='out'`, r.id).v).toBe(3800);
    const dash = (await call(owner, 'GET', '/api/dashboard')).json();
    expect(dash.returnsTotal).toBe(3800);
    const fairyCogs = one<{ c: number }>(`SELECT cogs c FROM sales_return_items WHERE return_id=? AND to_damaged=0`, r.id).c;
    expect(dash.owner.grossProfit).toBe(dashBefore.owner.grossProfit - 3800 + fairyCogs);
    expect(dash.boxes.find((b: { name: string }) => b.name === 'نقدي شيكل').amount).toBe(dashBefore.boxes.find((b: { name: string }) => b.name === 'نقدي شيكل').amount - 3800);
  });

  it('allows a free return (no invoice) for the owner only', async () => {
    const f = unit(FAIRY, 1);
    const body = { customerId: ids().wholesale, lines: [{ productId: f.productId, unitId: f.unitId, qty: 2 }], refund: { type: 'account' } };
    expect((await call(cashier, 'POST', '/api/returns', body)).statusCode).toBe(403);
    const r = (await call(owner, 'POST', '/api/returns', body)).json();
    expect(r.total).toBe(2 * f.wholesale); // customer tier price
  });
});

describe('sales list', () => {
  it('lists today invoices and finds by number', async () => {
    const list = (await call(cashier, 'GET', '/api/sales')).json();
    expect(list).toHaveLength(6);
    const n = list[0].number;
    expect((await call(cashier, 'GET', `/api/sales?q=${n}`)).json().map((x: { number: number }) => x.number)).toEqual([n]);
    expect((await call(cashier, 'GET', `/api/sales?q=${encodeURIComponent('الامل')}`)).json()).toHaveLength(1);
  });
});

describe('return document', () => {
  it('returns the printable detail on creation and lists the day returns', async () => {
    const inv = one<{ id: number; number: number }>(`SELECT i.id, i.number FROM sales_invoices i JOIN customers c ON c.id=i.customer_id WHERE c.is_walk_in=1 ORDER BY i.id LIMIT 1`);
    const d = (await call(owner, 'GET', `/api/sales/${inv.id}`)).json();
    const r = (await call(owner, 'POST', '/api/returns', { invoiceId: inv.id, refund: { type: 'cash', methodId: ids().cash }, lines: [{ invoiceItemId: d.items[0].id, qty: 1 }] })).json();
    expect(r.detail).toMatchObject({ number: r.number, invoiceNumber: inv.number, refundType: 'cash', refundMethod: 'نقدي شيكل', total: r.total });
    expect(r.detail.items[0]).toMatchObject({ productName: FAIRY, qty: 1, toDamaged: false });
    const today = new Date();
    const date = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
    const list = (await call(cashier, 'GET', `/api/returns?date=${date}`)).json();
    expect(list.map((x: { number: number }) => x.number)).toContain(r.number);
    expect((await call(cashier, 'GET', `/api/returns/${r.id}`)).json().customer.isWalkIn).toBe(true);
  });
});
