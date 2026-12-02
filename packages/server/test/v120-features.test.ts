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
import { getReport } from '../src/services/reports';
import { getSuggestedPurchaseDraft } from '../src/services/purchases';
import { getQuickPicks, toggleQuickPickPin } from '../src/services/products';
import { addDays, today } from '../src/services/context';

/** The demo seed sells "today", so report windows must move with the clock (a fixed window broke on 2026-12-01). */
const lastMonth = () => ({ from: addDays(today(), -30), to: today() });

let dir: string;
let db: Db;
let sqlite: Database.Database;
const one = <T>(q: string, ...p: unknown[]) => sqlite.prepare(q).get(...p) as T;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'herzallah-v120-'));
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
  cash: one<{ id: number }>(`SELECT id FROM payment_methods WHERE name='نقدي شيكل'`).id,
  supplier: one<{ id: number }>(`SELECT id FROM suppliers LIMIT 1`).id,
  // فيري ليمون 1 لتر: list price 1200 agorot, cost ~800-900 agorot
  fairy: one<{ productId: number; unitId: number }>(`
    SELECT p.id productId, u.id unitId FROM products p JOIN product_units u ON u.product_id=p.id
    WHERE p.name='سائل جلي فيري ليمون 1 لتر' AND u.factor=1`),
});

describe('v1.2.0 Phase 1 Features', () => {
  describe('Below-Cost Sale Guard', () => {
    it('requires owner approval when cashier sells below WAC / last cost', () => {
      const i = ids();
      // Selling at 4 ₪ (400 agorot), well below cost of 8-9 ₪
      const attempt = () =>
        postSale(db, {
          customerId: i.walkIn,
          userId: i.cashier,
          lines: [{ ...i.fairy, qty: 1, unitPrice: 400 }],
          payments: [{ methodId: i.cash, amount: 400 }],
        });

      const err = (() => {
        try {
          attempt();
        } catch (e) {
          return e;
        }
      })();

      expect(err).toBeInstanceOf(OwnerApprovalRequired);
      expect((err as OwnerApprovalRequired).actions).toContain('price.below_cost');
      expect((err as OwnerApprovalRequired).actions).toContain('price.override');
    });

    it('approves below-cost sale with owner PIN and writes price.below_cost to audit log', () => {
      const i = ids();
      const beforeApprovals = one<{ n: number }>(
        `SELECT COUNT(*) n FROM audit_log WHERE action='price.below_cost'`
      ).n;

      const res = postSale(db, {
        customerId: i.walkIn,
        userId: i.cashier,
        ownerPin: DEFAULT_PINS.owner,
        lines: [{ ...i.fairy, qty: 1, unitPrice: 400 }],
        payments: [{ methodId: i.cash, amount: 400 }],
      });

      expect(res.id).toBeGreaterThan(0);
      const afterApprovals = one<{ n: number }>(
        `SELECT COUNT(*) n FROM audit_log WHERE action='price.below_cost'`
      ).n;
      expect(afterApprovals).toBe(beforeApprovals + 1);
    });

    it('allows the owner to sell below cost without requiring PIN approval', () => {
      const i = ids();
      const res = postSale(db, {
        customerId: i.walkIn,
        userId: i.owner,
        lines: [{ ...i.fairy, qty: 1, unitPrice: 400 }],
        payments: [{ methodId: i.cash, amount: 400 }],
      });
      expect(res.id).toBeGreaterThan(0);
    });
  });

  describe('Dead Stock & Customer Profitability Reports', () => {
    it('generates dead stock report showing items with zero recent sales and strips value for cashier', () => {
      const ownerRep = getReport(db, 'dead-stock', 'owner', lastMonth());
      expect(ownerRep.id).toBe('dead-stock');
      expect(ownerRep.rows.length).toBeGreaterThan(0);
      expect(ownerRep.columns.some((c) => c.key === 'stockValue')).toBe(true);
      expect(ownerRep.summary?.stockValue).toBeDefined();

      const cashierRep = getReport(db, 'dead-stock', 'cashier', lastMonth());
      expect(cashierRep.columns.some((c) => c.key === 'stockValue')).toBe(false);
      expect(cashierRep.rows[0]?.stockValue).toBeUndefined();
    });

    it('generates customer profitability report ranked by net realized profit for owner only', () => {
      const rep = getReport(db, 'customer-profitability', 'owner', lastMonth());
      expect(rep.id).toBe('customer-profitability');
      expect(rep.rows.length).toBeGreaterThan(0);
      expect(rep.columns.some((c) => c.key === 'profit')).toBe(true);

      // Verify sorted by profit descending
      for (let j = 0; j < rep.rows.length - 1; j++) {
        expect(Number(rep.rows[j]!.profit)).toBeGreaterThanOrEqual(Number(rep.rows[j + 1]!.profit));
      }

      // Cashier is forbidden from viewing profit analytics
      expect(() => getReport(db, 'customer-profitability', 'cashier')).toThrow(/متاح للمالك فقط/);
    });
  });

  describe('Suggested Purchase Draft Generation', () => {
    it('creates a draft purchase order for supplier low stock items', () => {
      // Find a supplier with purchases
      const supplierId = one<{ supplier_id: number }>(
        `SELECT supplier_id FROM purchase_invoices WHERE status='posted' LIMIT 1`
      ).supplier_id;

      // Artificially drop stock of a product purchased from this supplier below min stock
      const prod = one<{ id: number }>(`
        SELECT p.id FROM products p
        JOIN purchase_items pit ON pit.product_id = p.id
        JOIN purchase_invoices pi ON pi.id = pit.purchase_id
        WHERE pi.supplier_id = ${supplierId} LIMIT 1
      `);
      sqlite.prepare(`UPDATE products SET min_stock_base = 50, stock_qty = 5 WHERE id = ${prod.id}`).run();

      const draft = getSuggestedPurchaseDraft(db, supplierId);
      expect(draft.supplierId).toBe(supplierId);
      expect(draft.lines.length).toBeGreaterThan(0);
      const targetLine = draft.lines.find((l) => l.productId === prod.id);
      expect(targetLine).toBeDefined();
      expect(targetLine!.suggestedQty).toBeGreaterThan(0);
      expect(targetLine!.lastCostAgorot).toBeGreaterThan(0);
    });
  });

  describe('Quick-Pick Grid', () => {
    it('fetches quick picks auto-populated from top sold and allows owner pinning', () => {
      const initial = getQuickPicks(db);
      expect(initial.length).toBeGreaterThan(0);
      expect(initial.length).toBeLessThanOrEqual(16);

      const targetProdId = initial[0]!.productId;
      const afterPin = toggleQuickPickPin(db, targetProdId, true);
      const pinnedItem = afterPin.find((p) => p.productId === targetProdId);
      expect(pinnedItem?.isPinned).toBe(true);

      const afterUnpin = toggleQuickPickPin(db, targetProdId, false);
      const unpinnedItem = afterUnpin.find((p) => p.productId === targetProdId);
      expect(unpinnedItem?.isPinned).toBe(false);
    });
  });
});
