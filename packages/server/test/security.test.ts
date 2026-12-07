import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ExcelJS from 'exceljs';
import type Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb, type Db } from '../src/db/client';
import { buildApp } from '../src/http/app';
import { PIN_LOCK_MS } from '../src/services/authz';
import { addDays, today } from '../src/services/context';
import { REPORT_IDS } from '../src/services/reports';
import { DEFAULT_PINS } from '../src/seed/defaults';
import { seedDemo } from '../src/seed/demo';

let dir: string;
let db: Db;
let sqlite: Database.Database;
let app: FastifyInstance;
const tokens = { owner: '', cashier: '' };
type Role = keyof typeof tokens;

const one = <T>(q: string, ...p: unknown[]) => sqlite.prepare(q).get(...p) as T;
const call = (role: Role, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: object) =>
  app.inject({ method, url, headers: { authorization: `Bearer ${tokens[role]}` }, ...(payload ? { payload } : {}) });

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'herzallah-security-'));
  ({ db, sqlite } = openDb(path.join(dir, 'shop.db')));
  seedDemo(db);
  app = buildApp(db);
  for (const role of ['owner', 'cashier'] as const) {
    const userId = one<{ id: number }>('SELECT id FROM users WHERE role = ?', role).id;
    tokens[role] = (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { userId, pin: DEFAULT_PINS[role] } })).json().token;
  }
});

afterEach(async () => {
  vi.restoreAllMocks();
  await app.close();
  sqlite.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const method = (name: string) => one<{ id: number }>('SELECT id FROM payment_methods WHERE name = ?', name).id;
const usdRate = () => one<{ r: number }>("SELECT rate_micro AS r FROM exchange_rates WHERE currency = 'USD'").r;
const walkIn = () => one<{ id: number }>('SELECT id FROM customers WHERE is_walk_in = 1').id;
/** A base-unit line priced above 4 ₪ with stock, for walk-in sales. */
const pieceLine = () => one<{ productId: number; unitId: number; unitPrice: number }>(`
  SELECT p.id AS productId, u.id AS unitId, u.price_retail AS unitPrice FROM products p JOIN product_units u ON u.product_id = p.id
  WHERE u.factor = 1 AND u.price_retail > 500 AND p.stock_qty > 5 ORDER BY p.id LIMIT 1`);

// ------------------------------------------------------------------------------------------------ item 1
describe('cashier cost confidentiality across every report (JSON and Excel)', () => {
  const FORBIDDEN_KEYS = ['value', 'valueAfter', 'stockValue', 'unitCost', 'cogs', 'totalCogs', 'profit', 'grossProfit', 'netProfit', 'marginText'];
  const OWNER_ONLY = new Set(['profit-loss', 'inventory', 'customer-profitability', 'purchases', 'owner-funds']);
  const SUPPLIER_CASH_TYPES = ['purchase', 'purchase_return', 'payment'];
  const period = () => `from=${addDays(today(), -60)}&to=${today()}`;

  /** Owner activity that produces cost-bearing rows: damage (at WAC), purchase return (at cost), supplier payment. */
  async function ownerActivity() {
    const line = pieceLine();
    expect((await call('owner', 'POST', '/api/stock/damage', { productId: line.productId, unitId: line.unitId, qty: 1, reason: 'كسر' })).statusCode).toBe(200);
    const purchase = (await call('owner', 'GET', '/api/purchases')).json()[0];
    const detail = (await call('owner', 'GET', `/api/purchases/${purchase.id}`)).json();
    expect((await call('owner', 'POST', '/api/purchase-returns', {
      purchaseId: purchase.id, supplierId: detail.supplierId, lines: [{ purchaseItemId: detail.items[0].id, qty: 1 }], refund: { type: 'account' },
    })).statusCode).toBe(200);
    expect((await call('owner', 'POST', '/api/vouchers/payment', {
      supplierId: detail.supplierId, payments: [{ methodId: method('نقدي شيكل'), amount: 1000 }],
    })).statusCode).toBe(200);
    return detail.supplierId as number;
  }

  function assertNoCost(report: { columns: { key: string }[]; rows: Record<string, unknown>[]; summary?: Record<string, unknown> }, id: string) {
    for (const key of FORBIDDEN_KEYS) {
      expect(report.columns.map((c) => c.key), `${id} columns`).not.toContain(key);
      for (const row of report.rows) expect(Object.keys(row), `${id} row`).not.toContain(key);
      expect(Object.keys(report.summary ?? {}), `${id} summary`).not.toContain(key);
    }
    for (const row of report.rows) {
      expect(row.partyType, `${id} supplier row`).not.toBe('مورد');
      expect(row.partyType, `${id} supplier row`).not.toBe('supplier');
      if (id === 'cash-movements') expect(SUPPLIER_CASH_TYPES, `${id} supplier cash`).not.toContain(row.type);
    }
  }

  it('never sends cost, profit or supplier figures to a cashier; owner still sees them', async () => {
    const supplierId = await ownerActivity();
    for (const id of REPORT_IDS) {
      const json = await call('cashier', 'GET', `/api/reports/${id}?${period()}`);
      const xlsx = await call('cashier', 'GET', `/api/reports/${id}.xlsx?${period()}`);
      if (OWNER_ONLY.has(id)) {
        expect(json.statusCode, id).toBe(403);
        expect(xlsx.statusCode, `${id}.xlsx`).toBe(403);
        continue;
      }
      expect(json.statusCode, id).toBe(200);
      const report = json.json();
      assertNoCost(report, id);
      // the workbook is built from the same stripped result: identical header row, no extra columns
      expect(xlsx.statusCode, `${id}.xlsx`).toBe(200);
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(xlsx.rawPayload as unknown as ArrayBuffer);
      const header = (wb.worksheets[0]!.getRow(3).values as unknown[]).slice(1);
      expect(header, `${id}.xlsx header`).toEqual(report.columns.map((c: { label: string }) => c.label));
    }

    // supplier statement through the generic report is refused, like /api/suppliers/:id/statement
    for (const ext of ['', '.xlsx']) {
      const r = await call('cashier', 'GET', `/api/reports/party-statement${ext}?${period()}&partyType=supplier&partyId=${supplierId}`);
      expect(r.statusCode).toBe(403);
    }
    expect((await call('cashier', 'GET', `/api/suppliers/${supplierId}/statement`)).statusCode).toBe(403);
    // the cashier's party picker lists customers only
    const picker = (await call('cashier', 'GET', `/api/reports/party-statement?${period()}`)).json();
    expect(picker.rows.length).toBeGreaterThan(0);
    expect(picker.rows.every((r: { partyType: string }) => r.partyType === 'customer')).toBe(true);

    // sanity: the data exists and the owner gets it
    const own = async (id: string) => (await call('owner', 'GET', `/api/reports/${id}?${period()}`)).json();
    expect((await own('returns-adjustments')).rows.some((r: { value?: number }) => typeof r.value === 'number' && r.value !== 0)).toBe(true);
    expect((await own('debt-aging')).rows.some((r: { partyType: string }) => r.partyType === 'مورد')).toBe(true);
    expect((await own('cash-movements')).rows.some((r: { type: string }) => SUPPLIER_CASH_TYPES.includes(r.type))).toBe(true);
    expect((await call('owner', 'GET', `/api/reports/party-statement?${period()}&partyType=supplier&partyId=${supplierId}`)).statusCode).toBe(200);
    expect((await call('owner', 'GET', `/api/reports/purchases?${period()}`)).json().rows.length).toBeGreaterThan(0);
  });
});

// ------------------------------------------------------------------------------------------------ item 2
describe('owner PIN brute-force guard on every ownerPin path', () => {
  it('locks a cashier after 5 wrong owner PINs across endpoints, even for the right PIN, until the lock expires', async () => {
    const invoice = one<{ id: number }>("SELECT id FROM sales_invoices WHERE status = 'posted' ORDER BY id LIMIT 1").id;
    const codes: string[] = [];
    for (let i = 0; i < 5; i++) {
      codes.push((await call('cashier', 'POST', `/api/sales/${invoice}/void`, { ownerPin: String(9000 + i) })).json().error.code);
    }
    expect(codes).toEqual(Array(5).fill('auth.owner_pin_wrong'));
    // the lock is shared: another service path and the PIN pre-check are both refused, even with the correct PIN
    expect((await call('cashier', 'POST', `/api/sales/${invoice}/void`, { ownerPin: DEFAULT_PINS.owner })).json().error.code).toBe('auth.locked');
    sqlite.prepare("UPDATE settings SET value = ? WHERE key = 'permissions'").run(JSON.stringify({ ownerPinRequired: ['expense.post', 'invoice.void'] }));
    const expense = { categoryId: one<{ id: number }>('SELECT id FROM expense_categories LIMIT 1').id, payment: { methodId: method('نقدي شيكل'), amount: 100 } };
    expect((await call('cashier', 'POST', '/api/expenses', { ...expense, ownerPin: DEFAULT_PINS.owner })).json().error.code).toBe('auth.locked');
    expect((await call('cashier', 'POST', '/api/auth/verify-owner', { pin: DEFAULT_PINS.owner })).json().error.code).toBe('auth.locked');
    expect(one<{ status: string }>('SELECT status FROM sales_invoices WHERE id = ?', invoice).status).toBe('posted');

    // one counter per target (audit 3.1): the owner PIN itself is locked, whoever types it; other accounts are not
    expect((await call('owner', 'POST', '/api/auth/verify-owner', { pin: DEFAULT_PINS.owner })).json().error.code).toBe('auth.locked');
    const cashierId = one<{ id: number }>("SELECT id FROM users WHERE role = 'cashier'").id;
    expect((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { userId: cashierId, pin: DEFAULT_PINS.cashier } })).statusCode).toBe(200);

    // after the lock window the right PIN works again
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + PIN_LOCK_MS + 1000);
    const voided = await call('cashier', 'POST', `/api/sales/${invoice}/void`, { ownerPin: DEFAULT_PINS.owner });
    expect(voided.statusCode).toBe(200);
    expect(voided.json().status).toBe('voided');
  });

  it('counts wrong PINs typed into the demo-reset confirmation too', async () => {
    const reset = (pin: string) => call('owner', 'POST', '/api/demo/reset', { ownerPin: pin, confirmation: 'مسح البيانات التجريبية' });
    for (let i = 0; i < 5; i++) expect((await reset(String(8000 + i))).json().error.code).toBe('auth.owner_pin_wrong');
    expect((await reset(DEFAULT_PINS.owner)).json().error.code).toBe('auth.locked');
  });
});

// ------------------------------------------------------------------------------------------------ item 3
describe('exchange rate: cashier pays at the stored rate; deviations need the owner PIN', () => {
  const usdMethod = () => method('نقدي دولار');
  /** Walk-in sale paid $1 (100 cents) + shekels for the rest. */
  async function sale(role: Role, rateMicro?: number, ownerPin?: string) {
    const line = pieceLine();
    const draft = (await call(role, 'PUT', '/api/drafts', { customerId: walkIn(), priceTier: 'retail', lines: [{ ...line, qty: 1 }] })).json().id;
    const usdIls = Math.round((100 * (rateMicro ?? usdRate())) / 1_000_000);
    return call(role, 'POST', `/api/drafts/${draft}/post`, {
      ownerPin,
      payments: [{ methodId: usdMethod(), amount: 100, ...(rateMicro ? { rateMicro } : {}) }, { methodId: method('نقدي شيكل'), amount: line.unitPrice - usdIls }],
    });
  }
  const lastUsdTx = () => one<{ rate: number; ils: number }>(
    "SELECT exchange_rate_micro AS rate, ils_amount AS ils FROM cash_transactions WHERE currency = 'USD' ORDER BY id DESC LIMIT 1");

  it('uses the stored rate when the cashier sends none or the same one', async () => {
    const stored = usdRate();
    expect((await sale('cashier')).statusCode).toBe(200);
    expect(lastUsdTx()).toEqual({ rate: stored, ils: Math.round((100 * stored) / 1_000_000) });
    expect((await sale('cashier', stored)).statusCode).toBe(200);
  });

  it('refuses an inflated cashier rate without the owner PIN, applies an approved override once, and never stores it', async () => {
    const stored = usdRate();
    const refused = await sale('cashier', 5_000_000);
    expect(refused.statusCode).toBe(403);
    expect(refused.json().error.actions).toEqual(['fx.rate_override']);
    expect((await sale('cashier', 5_000_000, DEFAULT_PINS.cashier)).json().error.code).toBe('auth.owner_pin_wrong');

    const approved = await sale('cashier', 5_000_000, DEFAULT_PINS.owner);
    expect(approved.statusCode).toBe(200);
    expect(lastUsdTx()).toEqual({ rate: 5_000_000, ils: 500 });
    expect(usdRate()).toBe(stored); // one-off: the permanent rate stays the owner's
    expect(one<{ n: number }>("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'fx.rate_override' AND entity = 'sales_invoice' AND entity_id = ? AND approved_by_user_id IS NOT NULL",
      approved.json().id).n).toBe(1);
  });

  it('stays guarded even when saved permissions predate fx.rate_override', async () => {
    sqlite.prepare("UPDATE settings SET value = ? WHERE key = 'permissions'").run(JSON.stringify({ ownerPinRequired: [] }));
    expect((await sale('cashier', 5_000_000)).statusCode).toBe(403);
    expect((await call('cashier', 'GET', '/api/settings/permissions')).json().ownerPinRequired).toContain('fx.rate_override');
  });

  it('lets the owner sell at a new rate, which becomes the stored rate; a void replays the old rate without storing it', async () => {
    const posted = await sale('owner', 3_800_000);
    expect(posted.statusCode).toBe(200);
    expect(usdRate()).toBe(3_800_000);
    sqlite.prepare("UPDATE exchange_rates SET rate_micro = 3700000 WHERE currency = 'USD'").run();
    expect((await call('owner', 'POST', `/api/sales/${posted.json().id}/void`, {})).statusCode).toBe(200);
    expect(lastUsdTx().rate).toBe(3_800_000); // refunded at the original rate
    expect(usdRate()).toBe(3_700_000);
  });

  it('guards receipts, expenses and box transfers the same way', async () => {
    const customer = one<{ id: number }>('SELECT id FROM customers WHERE is_walk_in = 0 ORDER BY id LIMIT 1').id;
    const receipt = (ownerPin?: string) => call('cashier', 'POST', '/api/vouchers/receipt', { customerId: customer, ownerPin, payments: [{ methodId: usdMethod(), amount: 100, rateMicro: 9_000_000 }] });
    expect((await receipt()).json().error.actions).toEqual(['fx.rate_override']);
    const ok = await receipt(DEFAULT_PINS.owner);
    expect(ok.statusCode).toBe(200);
    expect(ok.json().amountIls).toBe(900);

    const expense = { categoryId: one<{ id: number }>('SELECT id FROM expense_categories LIMIT 1').id, payment: { methodId: usdMethod(), amount: 100, rateMicro: 9_000_000 } };
    const gatedExpense = await call('cashier', 'POST', '/api/expenses', expense);
    expect(gatedExpense.statusCode).toBe(403);
    expect(gatedExpense.json().error.actions).toContain('fx.rate_override');
    expect((await call('cashier', 'POST', '/api/expenses', { ...expense, payment: { methodId: usdMethod(), amount: 100 } })).statusCode).toBe(200);

    const usdWallet = sqlite.prepare("INSERT INTO payment_methods (name, kind, currency) VALUES ('محفظة دولار', 'electronic', 'USD') RETURNING id").get() as { id: number };
    sqlite.prepare("INSERT INTO session_counts (session_id, payment_method_id) SELECT id, ? FROM cash_sessions WHERE status = 'open'").run(usdWallet.id);
    const transfer = { fromMethodId: usdMethod(), toMethodId: usdWallet.id, amount: 50 };
    expect((await call('cashier', 'POST', '/api/box-transfers', { ...transfer, rateMicro: 9_000_000 })).statusCode).toBe(403);
    expect((await call('cashier', 'POST', '/api/box-transfers', transfer)).statusCode).toBe(200);
    expect(usdRate()).not.toBe(9_000_000);
  });
});

// ------------------------------------------------------------------------------------------------ item 10
describe('draft ownership', () => {
  const newDraft = async (role: Role) => {
    const line = pieceLine();
    return (await call(role, 'PUT', '/api/drafts', { customerId: walkIn(), priceTier: 'retail', lines: [{ ...line, qty: 1 }] })).json().id as number;
  };
  const body = () => ({ customerId: walkIn(), priceTier: 'retail', lines: [] });

  it("keeps a cashier away from the owner's drafts and held invoices", async () => {
    const ownerDraft = await newDraft('owner');
    for (const r of [
      await call('cashier', 'GET', `/api/drafts/${ownerDraft}`),
      await call('cashier', 'PUT', '/api/drafts', { ...body(), id: ownerDraft }),
      await call('cashier', 'POST', `/api/drafts/${ownerDraft}/hold`, {}),
      await call('cashier', 'POST', `/api/drafts/${ownerDraft}/post`, { payments: [] }),
      await call('cashier', 'DELETE', `/api/drafts/${ownerDraft}`),
    ]) expect(r.statusCode).toBe(403);
    expect(one<{ n: number }>('SELECT COUNT(*) AS n FROM sales_invoice_items WHERE invoice_id = ?', ownerDraft).n).toBe(1);

    expect((await call('owner', 'POST', `/api/drafts/${ownerDraft}/hold`, { label: 'للمالك' })).statusCode).toBe(200);
    const held = (await call('cashier', 'GET', '/api/drafts/held')).json() as { id: number }[];
    expect(held.map((h) => h.id)).not.toContain(ownerDraft);
    expect((await call('cashier', 'POST', `/api/drafts/${ownerDraft}/resume`, {})).statusCode).toBe(403);
    expect((await call('cashier', 'DELETE', `/api/drafts/${ownerDraft}`)).statusCode).toBe(403);
    expect((await call('owner', 'GET', '/api/drafts/held')).json().map((h: { id: number }) => h.id)).toContain(ownerDraft);
  });

  it("lets the owner reach a cashier's drafts without taking them over, and cashiers share held invoices", async () => {
    const cashierDraft = await newDraft('cashier');
    expect((await call('owner', 'GET', `/api/drafts/${cashierDraft}`)).statusCode).toBe(200);
    expect((await call('owner', 'PUT', '/api/drafts', { ...body(), id: cashierDraft })).statusCode).toBe(200);
    expect((await call('cashier', 'GET', '/api/drafts/current')).json().id).toBe(cashierDraft); // still the cashier's

    expect((await call('cashier', 'PUT', '/api/drafts', { ...body(), id: cashierDraft, lines: [{ ...pieceLine(), qty: 2 }] })).statusCode).toBe(200);
    expect((await call('cashier', 'POST', `/api/drafts/${cashierDraft}/hold`, {})).statusCode).toBe(200);
    expect((await call('cashier', 'GET', '/api/drafts/held')).json().map((h: { id: number }) => h.id)).toContain(cashierDraft);
    expect((await call('owner', 'DELETE', `/api/drafts/${cashierDraft}`)).statusCode).toBe(200);
  });
});
