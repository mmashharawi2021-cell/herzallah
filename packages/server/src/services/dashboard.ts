import { sql } from 'drizzle-orm';
import { formatQty, type Agorot, type Currency } from '@herzallah/shared';
import type { PriceTier } from '../db/schema';
import { businessDate, getOpenSession, sessionBoxes } from './cash';
import { addDays, today, type DbLike } from './context';
import { GUARDED_ACTIONS, type GuardedAction } from './authz';
import { allocateFifoAging } from './reports';

function dayBounds(date: string): [number, number] {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  return [new Date(y, m - 1, d).getTime(), new Date(y, m - 1, d + 1).getTime()];
}

function alertSettings(db: DbLike): { expiryDays: number; ownerPinDailyThreshold: number } {
  const row = db.get<{ value: string } | undefined>(sql`SELECT value FROM settings WHERE key = 'alerts'`);
  const v = row ? (JSON.parse(row.value) as Partial<{ expiryDays: number; ownerPinDailyThreshold: number }>) : {};
  return { expiryDays: v.expiryDays ?? 60, ownerPinDailyThreshold: v.ownerPinDailyThreshold ?? 5 };
}

export interface DashboardData {
  date: string;
  role: 'owner' | 'cashier';
  sales: { tier: PriceTier; count: number; total: Agorot; paid: Agorot; onAccount: Agorot }[];
  salesTotal: Agorot;
  /** Sales returns today (refund value). */
  returnsTotal: Agorot;
  returnsCount: number;
  boxes: { methodId: number; name: string; kind: string; currency: Currency; amount: number }[];
  lowStock: { productId: number; code: string; name: string; qtyText: string; minText: string; stockQty: number }[];
  expiring: { batchId: number; productId: number; name: string; expiryDate: string; daysLeft: number; qtyText: string }[];
  recentInvoices: { id: number; number: number; time: number; customer: string; tier: PriceTier; total: Agorot; onAccount: Agorot; user: string }[];
  /** Owner only — omitted (not just hidden) for cashiers. */
  owner?: {
    grossProfit: Agorot;
    expenses: Agorot;
    costVariance: Agorot;
    /** Damage + stock-count differences today (negative = loss). */
    stockAdjustments: Agorot;
    netProfit: Agorot;
    receivables: Agorot;
    payables: Agorot;
    stockValue: Agorot;
    ownerPin: {
      count: number;
      threshold: number;
      alert: boolean;
      byUser: { userId: number; name: string; count: number }[];
      byAction: { action: string; label: string; count: number }[];
    };
    smartBriefing: {
      criticalExpiry: { count: number; items: { name: string; daysLeft: number; qtyText: string }[] };
      /** sold30 in base units; sold30Text the same in cartons + pieces (3.8: «4 وحدة» was unclear) */
      fastLowStock: { productId: number; name: string; sold30: number; sold30Text: string; qtyText: string }[];
      overdueReceivables: { customerId: number; name: string; overdue: Agorot; total: Agorot }[];
    };
  };
}

function unitsOf(db: DbLike, productId: number) {
  return db.all<{ id: number; name: string; factor: number }>(sql`SELECT id, name, factor FROM product_units WHERE product_id = ${productId} AND active = 1`);
}

/**
 * `date` defaults to the open day's business date (like expenses and every document of that day). A day left open past
 * midnight still shows everything since its start: the window runs to the end of today.
 */
export function getDashboard(db: DbLike, role: 'owner' | 'cashier', date = businessDate(db)): DashboardData {
  const from = dayBounds(date)[0];
  const to = dayBounds(date < today() && getOpenSession(db)?.businessDate === date ? today() : date)[1];
  const alerts = alertSettings(db);

  const salesRows = db.all<{ tier: PriceTier; count: number; total: number; paid: number; onAccount: number }>(sql`
    SELECT price_tier AS tier, COUNT(*) AS count, SUM(total) AS total, SUM(paid) AS paid, SUM(on_account) AS onAccount
    FROM sales_invoices WHERE status = 'posted' AND posted_at >= ${from} AND posted_at < ${to} GROUP BY price_tier`);
  const tiers: PriceTier[] = ['retail', 'wholesale', 'super_wholesale'];
  const sales = tiers.map((tier) => salesRows.find((r) => r.tier === tier) ?? { tier, count: 0, total: 0, paid: 0, onAccount: 0 });
  const salesTotal = sales.reduce((a, s) => a + s.total, 0);
  const ret = db.get<{ n: number; v: number | null }>(sql`SELECT COUNT(*) AS n, SUM(total) AS v FROM sales_returns WHERE status = 'posted' AND created_at >= ${from} AND created_at < ${to}`);
  const returnsTotal = ret.v ?? 0;

  const session = getOpenSession(db);
  const boxes = session
    ? sessionBoxes(db, session.id).map((b) => ({ methodId: b.methodId, name: b.name, kind: b.kind, currency: b.currency, amount: b.expected }))
    : [];

  const lowStock = db
    .all<{ id: number; code: string; name: string; stockQty: number; minStock: number }>(sql`
      SELECT id, code, name, stock_qty AS stockQty, min_stock_base AS minStock FROM products
      WHERE active = 1 AND min_stock_base > 0 AND stock_qty <= min_stock_base ORDER BY (stock_qty * 1.0 / min_stock_base), name LIMIT 50`)
    .map((p) => {
      const units = unitsOf(db, p.id);
      return { productId: p.id, code: p.code, name: p.name, stockQty: p.stockQty, qtyText: formatQty(p.stockQty, units), minText: formatQty(p.minStock, units) };
    });

  const limit = addDays(date, alerts.expiryDays);
  const expiring = db
    .all<{ batchId: number; productId: number; name: string; expiryDate: string; qty: number }>(sql`
      SELECT b.id AS batchId, p.id AS productId, p.name, b.expiry_date AS expiryDate, b.qty_remaining AS qty
      FROM batches b JOIN products p ON p.id = b.product_id
      WHERE b.qty_remaining > 0 AND b.expiry_date IS NOT NULL AND b.expiry_date <= ${limit}
      ORDER BY b.expiry_date LIMIT 50`)
    .map((b) => ({
      batchId: b.batchId, productId: b.productId, name: b.name, expiryDate: b.expiryDate,
      daysLeft: Math.round((dayBounds(b.expiryDate)[0] - from) / 86_400_000),
      qtyText: formatQty(b.qty, unitsOf(db, b.productId)),
    }));

  const recentInvoices = db.all<DashboardData['recentInvoices'][number]>(sql`
    SELECT i.id, i.number, i.posted_at AS time, c.name AS customer, i.price_tier AS tier, i.total, i.on_account AS onAccount, u.name AS user
    FROM sales_invoices i JOIN customers c ON c.id = i.customer_id JOIN users u ON u.id = i.user_id
    WHERE i.status = 'posted' ORDER BY i.posted_at DESC, i.id DESC LIMIT 10`);

  const data: DashboardData = { date, role, sales, salesTotal, returnsTotal, returnsCount: ret.n, boxes, lowStock, expiring, recentInvoices };
  if (role !== 'owner') return data;

  const cogs = db.get<{ v: number | null }>(sql`
    SELECT SUM(it.cogs) AS v FROM sales_invoice_items it JOIN sales_invoices i ON i.id = it.invoice_id
    WHERE i.status = 'posted' AND i.posted_at >= ${from} AND i.posted_at < ${to}`).v ?? 0;
  const expenses = db.get<{ v: number | null }>(sql`SELECT SUM(amount) AS v FROM expenses WHERE date = ${date} AND status = 'posted'`).v ?? 0;
  // cost_variance movements carry value = −variance: negative value = extra cost (loss).
  const costVariance = -(db.get<{ v: number | null }>(sql`
    SELECT SUM(value) AS v FROM stock_movements WHERE type = 'cost_variance' AND created_at >= ${from} AND created_at < ${to}`).v ?? 0);
  const stockAdjustments = db.get<{ v: number | null }>(sql`
    SELECT SUM(value) AS v FROM stock_movements WHERE type IN ('damage', 'count') AND created_at >= ${from} AND created_at < ${to}`).v ?? 0;
  // goods put back on the shelf reverse their cost; damaged returns keep it as a loss
  const restockedCogs = db.get<{ v: number | null }>(sql`
    SELECT SUM(ri.cogs) AS v FROM sales_return_items ri JOIN sales_returns r ON r.id = ri.return_id
    WHERE r.status = 'posted' AND ri.to_damaged = 0 AND r.created_at >= ${from} AND r.created_at < ${to}`).v ?? 0;
  const grossProfit = salesTotal - returnsTotal - (cogs - restockedCogs);

  const balances = db.all<{ partyType: string; v: number }>(sql`
    SELECT party_type AS partyType, SUM(debit - credit) AS v FROM party_ledger GROUP BY party_type, party_id`);
  const receivables = balances.filter((b) => b.partyType === 'customer' && b.v > 0).reduce((a, b) => a + b.v, 0);
  const payables = balances.filter((b) => b.partyType === 'supplier' && b.v < 0).reduce((a, b) => a - b.v, 0);
  const stockValue = db.get<{ v: number | null }>(sql`SELECT SUM(stock_value) AS v FROM products`).v ?? 0;

  const byUser = db.all<{ userId: number; name: string; count: number }>(sql`
    SELECT a.user_id AS userId, u.name, COUNT(*) AS count FROM audit_log a JOIN users u ON u.id = a.user_id
    WHERE a.approved_by_user_id IS NOT NULL AND a.created_at >= ${from} AND a.created_at < ${to} GROUP BY a.user_id ORDER BY count DESC`);
  const byAction = db
    .all<{ action: string; count: number }>(sql`
      SELECT action, COUNT(*) AS count FROM audit_log
      WHERE approved_by_user_id IS NOT NULL AND created_at >= ${from} AND created_at < ${to} GROUP BY action ORDER BY count DESC`)
    .map((r) => ({ ...r, label: GUARDED_ACTIONS[r.action as GuardedAction] ?? r.action }));
  const count = byUser.reduce((a, u) => a + u.count, 0);

  const critical = expiring.filter((item) => item.daysLeft <= 30);
  const fastLowStock = db.all<{ productId: number; name: string; sold30: number; stockQty: number }>(sql`
    SELECT p.id productId,p.name,COALESCE(SUM(CASE WHEN i.id IS NOT NULL THEN x.base_qty ELSE 0 END),0) sold30,p.stock_qty stockQty
    FROM products p LEFT JOIN sales_invoice_items x ON x.product_id=p.id
    LEFT JOIN sales_invoices i ON i.id=x.invoice_id AND i.status='posted' AND i.posted_at>=${dayBounds(addDays(date, -30))[0]} AND i.posted_at<${to}
    WHERE p.active=1 AND p.min_stock_base>0 AND p.stock_qty<=p.min_stock_base
    GROUP BY p.id ORDER BY sold30 DESC,p.name LIMIT 3`).map(({ stockQty, ...item }) => {
      const units = unitsOf(db, item.productId);
      return { ...item, sold30Text: formatQty(item.sold30, units), qtyText: formatQty(stockQty, units) };
    });
  const overdueReceivables = db.all<{ customerId: number; name: string }>(sql`SELECT id customerId,name FROM customers WHERE active=1 AND is_walk_in=0`).flatMap((customer) => {
    const entries = db.all<{ date: string; debit: number; credit: number }>(sql`SELECT date,debit,credit FROM party_ledger WHERE party_type='customer' AND party_id=${customer.customerId} AND date<=${date} ORDER BY date,id`);
    const aging = allocateFifoAging(entries, date);
    const overdue = aging.days31 + aging.days61 + aging.days90;
    return overdue > 0 ? [{ ...customer, overdue, total: aging.total }] : [];
  }).sort((a, b) => b.overdue - a.overdue).slice(0, 3);

  data.owner = {
    grossProfit, expenses, costVariance, stockAdjustments, netProfit: grossProfit - expenses - costVariance + stockAdjustments,
    receivables, payables, stockValue,
    ownerPin: { count, threshold: alerts.ownerPinDailyThreshold, alert: count >= alerts.ownerPinDailyThreshold, byUser, byAction },
    smartBriefing: {
      criticalExpiry: { count: critical.length, items: critical.slice(0, 3).map(({ name, daysLeft, qtyText }) => ({ name, daysLeft, qtyText })) },
      fastLowStock,
      overdueReceivables,
    },
  };
  return data;
}
