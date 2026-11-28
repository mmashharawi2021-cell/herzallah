import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { openDb, type Db } from '../src/db/client';
import { OwnerApprovalRequired } from '../src/services/authz';
import { DEFAULT_PINS } from '../src/seed/defaults';
import { seedDemo } from '../src/seed/demo';
import { postSale } from '../src/services/sales';

let dir: string;
let db: Db;
let sqlite: Database.Database;
const one = <T>(q: string, ...p: unknown[]) => sqlite.prepare(q).get(...p) as T;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'herzallah-perm-'));
  ({ db, sqlite } = openDb(path.join(dir, 'shop.db')));
  seedDemo(db);
});
afterEach(() => {
  sqlite.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const ids = () => ({
  owner: one<{ id: number }>(`SELECT id FROM users WHERE role='owner'`).id,
  cashier: one<{ id: number }>(`SELECT id FROM users WHERE role='cashier'`).id,
  walkIn: one<{ id: number }>(`SELECT id FROM customers WHERE is_walk_in=1`).id,
  retailCustomer: one<{ id: number }>(`SELECT id FROM customers WHERE name='أم محمد'`).id,
  cash: one<{ id: number }>(`SELECT id FROM payment_methods WHERE name='نقدي شيكل'`).id,
  // فيري ليمون: حبة retail 12 ₪, wholesale 10.5 ₪
  fairy: one<{ productId: number; unitId: number }>(`
    SELECT p.id productId, u.id unitId FROM products p JOIN product_units u ON u.product_id=p.id
    WHERE p.name='سائل جلي فيري ليمون 1 لتر' AND u.factor=1`),
});
const approvals = () => one<{ n: number }>(`SELECT COUNT(*) n FROM audit_log WHERE approved_by_user_id IS NOT NULL`).n;

function sale(over: Partial<Parameters<typeof postSale>[1]> & { lineDiscount?: number; unitPrice?: number; qty?: number }) {
  const i = ids();
  const { lineDiscount, unitPrice, qty, ...rest } = over;
  return postSale(db, {
    customerId: i.walkIn, userId: i.cashier,
    lines: [{ ...i.fairy, qty: qty ?? 10, discount: lineDiscount, unitPrice }],
    payments: [{ methodId: i.cash, amount: 5_000_000 }],
    ...rest,
  });
}

describe('cashier permissions are enforced in the service layer', () => {
  it('allows a discount up to 5% without the owner', () => {
    expect(() => sale({ lineDiscount: 600 })).not.toThrow(); // 6 ₪ of 120 ₪ = 5%
    expect(approvals()).toBe(0);
  });

  it('rejects a line discount over 5% without the owner PIN', () => {
    const err = (() => { try { sale({ lineDiscount: 601 }); } catch (e) { return e; } })();
    expect(err).toBeInstanceOf(OwnerApprovalRequired);
    expect((err as OwnerApprovalRequired).actions).toEqual(['discount.over_limit']);
    expect(one<{ n: number }>(`SELECT COUNT(*) n FROM sales_invoices WHERE total = 11399`).n).toBe(0); // nothing saved
  });

  it('rejects an invoice discount over 5% and a wrong owner PIN', () => {
    expect(() => sale({ invoiceDiscount: 700 })).toThrow(OwnerApprovalRequired);
    expect(() => sale({ invoiceDiscount: 700, ownerPin: '0000' })).toThrow(/غير صحيح/);
  });

  it('accepts with a valid owner PIN and writes the approval to audit_log', () => {
    const before = approvals();
    const r = sale({ lineDiscount: 2000, ownerPin: DEFAULT_PINS.owner });
    expect(r.total).toBe(10000);
    expect(approvals()).toBe(before + 1);
    const row = one<{ action: string; user_id: number; approved_by_user_id: number; entity_id: number }>(
      `SELECT action, user_id, approved_by_user_id, entity_id FROM audit_log ORDER BY id DESC LIMIT 1`);
    expect(row).toEqual({ action: 'discount.over_limit', user_id: ids().cashier, approved_by_user_id: ids().owner, entity_id: r.id });
  });

  it('requires the owner to lower a price manually', () => {
    expect(() => sale({ unitPrice: 1100 })).toThrow(OwnerApprovalRequired);
    expect(() => sale({ unitPrice: 1300 })).not.toThrow(); // raising the price is not a risk
  });

  it('requires the owner for a cheaper tier than the customer tier', () => {
    expect(() => sale({ priceTier: 'wholesale' })).toThrow(OwnerApprovalRequired);
    const r = sale({ priceTier: 'wholesale', ownerPin: DEFAULT_PINS.owner });
    expect(r.total).toBe(10500);
    expect(one<{ action: string }>(`SELECT action FROM audit_log ORDER BY id DESC LIMIT 1`).action).toBe('tier.downgrade');
  });

  it('requires the owner over the credit limit (أم محمد: 41 ₪ owed, limit 200 ₪)', () => {
    const i = ids();
    const credit = (qty: number, ownerPin?: string) =>
      postSale(db, { customerId: i.retailCustomer, userId: i.cashier, lines: [{ ...i.fairy, qty }], ownerPin });
    expect(() => credit(13)).not.toThrow(); // 41 + 156 = 197 ≤ 200
    expect(() => credit(1)).toThrow(OwnerApprovalRequired); // 209 > 200
    expect(() => credit(1, DEFAULT_PINS.owner)).not.toThrow();
  });

  it('requires explicit consent and the owner for selling without stock', () => {
    const stock = one<{ q: number }>(`SELECT stock_qty q FROM products WHERE name='سائل جلي فيري ليمون 1 لتر'`).q;
    expect(() => sale({ qty: stock + 1 })).toThrow(/غير متوفرة/);
    expect(() => sale({ qty: stock + 1, allowNegativeStock: true })).toThrow(OwnerApprovalRequired);
    expect(() => sale({ qty: stock + 1, allowNegativeStock: true, ownerPin: DEFAULT_PINS.owner })).not.toThrow();
    expect(one<{ q: number }>(`SELECT stock_qty q FROM products WHERE name='سائل جلي فيري ليمون 1 لتر'`).q).toBe(-1);
  });

  it('lets the owner do all of it without a PIN and without approval rows', () => {
    const before = approvals();
    sale({ userId: ids().owner, lineDiscount: 3000, priceTier: 'super_wholesale' });
    expect(approvals()).toBe(before);
  });

  it('respects settings: an action removed from ownerPinRequired is allowed for the cashier', () => {
    const perms = JSON.parse(one<{ value: string }>(`SELECT value FROM settings WHERE key='permissions'`).value);
    perms.ownerPinRequired = perms.ownerPinRequired.filter((a: string) => a !== 'discount.over_limit');
    perms.cashierMaxDiscountPercent = 5;
    sqlite.prepare(`UPDATE settings SET value=? WHERE key='permissions'`).run(JSON.stringify(perms));
    expect(() => sale({ lineDiscount: 2000 })).not.toThrow();
  });
});
