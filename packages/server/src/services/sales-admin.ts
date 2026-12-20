import { and, eq, sql } from 'drizzle-orm';
import { normalizeArabic, type Agorot, type Currency } from '@herzallah/shared';
import { auditLog, invoiceItemBatches, salesInvoiceItems, salesInvoices, type PriceTier } from '../db/schema';
import { auditApprovals, authorize } from './authz';
import { negativeBoxActions, recordCash, requireOpenSession, type ResolvedPayment } from './cash';
import { BusinessError, today, toDateString, type DbLike } from './context';
import { partyBalance, postLedger } from './ledger';
import { postSale, type SaleLineInput } from './sales';
import type { PaymentInput } from './cash';
import { returnStock } from './stock';

export interface SaleDetail {
  id: number;
  number: number;
  version: number;
  status: string;
  replacesInvoiceId: number | null;
  priceTier: PriceTier;
  postedAt: number | null;
  date: string | null;
  user: string;
  customer: { id: number; name: string; phone: string | null; address: string | null; isWalkIn: boolean; priceTier: PriceTier; creditLimit: Agorot };
  items: {
    id: number; lineNo: number; productId: number; productName: string; productCode: string; unitId: number; unitName: string; factor: number;
    qty: number; baseQty: number; unitPrice: Agorot; discount: Agorot; total: Agorot; returnedBase: number;
  }[];
  payments: { methodId: number; method: string; kind: string; currency: Currency; amount: number; rateMicro: number; ilsAmount: Agorot; reference: string | null }[];
  subtotal: Agorot;
  invoiceDiscount: Agorot;
  total: Agorot;
  paid: Agorot;
  onAccount: Agorot;
  returnsTotal: Agorot;
  netTotal: Agorot;
  remaining: Agorot;
  paymentStatus: 'paid' | 'partial' | 'credit' | 'returned' | 'voided';
  maxCashRefundable: Agorot;
  previousBalance: Agorot;
  currentBalance: Agorot;
  notes: string | null;
  hasReturns: boolean;
}

/**
 * Computes FIFO remaining balance per posted invoice for one customer.
 * Mathematically equivalent to applying all customer credits (payments, receipts, clearings, returns)
 * to the oldest posted invoices first: remaining debt sits on the newest invoices up to each invoice's netTotal.
 */
export function customerInvoiceRemainingMap(db: DbLike, customerId: number): Map<number, { netTotal: Agorot; remaining: Agorot }> {
  const bal = partyBalance(db, 'customer', customerId);
  const posted = db.all<{ id: number; total: number; returnsTotal: number; creditNotesTotal: number }>(sql`
    SELECT i.id, i.total,
      COALESCE((SELECT SUM(r.total) FROM sales_returns r WHERE r.invoice_id = i.id AND r.status = 'posted'), 0) AS returnsTotal,
      COALESCE((SELECT SUM(cn.amount) FROM credit_notes cn WHERE cn.invoice_id = i.id AND cn.status = 'posted'), 0) AS creditNotesTotal
    FROM sales_invoices i
    WHERE i.customer_id = ${customerId} AND i.status = 'posted'
    ORDER BY COALESCE(i.posted_at, 0) DESC, i.id DESC`);
  const map = new Map<number, { netTotal: Agorot; remaining: Agorot }>();
  let debtLeft = Math.max(0, bal);
  for (const inv of posted) {
    const netTotal = Math.max(0, inv.total - inv.returnsTotal - inv.creditNotesTotal);
    const rem = Math.min(debtLeft, netTotal);
    debtLeft -= rem;
    map.set(inv.id, { netTotal, remaining: rem });
  }
  return map;
}

function derivePaymentStatus(status: string, netTotal: Agorot, remaining: Agorot): 'paid' | 'partial' | 'credit' | 'returned' | 'voided' {
  if (status === 'voided') return 'voided';
  if (netTotal <= 0) return 'returned';
  if (remaining <= 0) return 'paid';
  if (remaining < netTotal) return 'partial';
  return 'credit';
}

export function getSaleDetail(db: DbLike, invoiceId: number): SaleDetail {
  const inv = db.get<{
    id: number; number: number; version: number; status: string; replacesInvoiceId: number | null; priceTier: PriceTier; postedAt: number | null;
    user: string; customerId: number; subtotal: number; invoiceDiscount: number; total: number; paid: number; onAccount: number; notes: string | null;
  } | undefined>(sql`
    SELECT i.id, i.number, i.version, i.status, i.replaces_invoice_id AS replacesInvoiceId, i.price_tier AS priceTier, i.posted_at AS postedAt,
      u.name AS user, i.customer_id AS customerId, i.subtotal, i.invoice_discount AS invoiceDiscount, i.total, i.paid, i.on_account AS onAccount, i.notes
    FROM sales_invoices i JOIN users u ON u.id = i.user_id WHERE i.id = ${invoiceId}`);
  if (!inv || inv.number === null) throw new BusinessError('الفاتورة غير موجودة', 'invoice.not_found');
  const customer = db.get<SaleDetail['customer']>(sql`
    SELECT id, name, phone, address, is_walk_in AS isWalkIn, price_tier AS priceTier, credit_limit AS creditLimit FROM customers WHERE id = ${inv.customerId}`);
  customer.isWalkIn = !!customer.isWalkIn;
  const items = db.all<SaleDetail['items'][number] & { qtyMilli?: number | null; displayUnitId?: number | null; displayUnitName?: string | null; displayFactor?: number | null; displayUnitPrice?: number | null }>(sql`
    SELECT it.id, it.line_no AS lineNo, it.product_id AS productId, p.name AS productName, p.code AS productCode, it.unit_id AS unitId,
      pu.name AS unitName, it.factor, it.qty, it.qty_milli AS qtyMilli,
      it.display_unit_id AS displayUnitId, du.name AS displayUnitName, du.factor AS displayFactor, it.display_unit_price AS displayUnitPrice,
      it.base_qty AS baseQty, it.unit_price AS unitPrice, it.discount, it.total,
      COALESCE((SELECT SUM(ri.base_qty) FROM sales_return_items ri JOIN sales_returns sr ON sr.id = ri.return_id WHERE ri.invoice_item_id = it.id AND sr.status = 'posted'), 0) AS returnedBase
    FROM sales_invoice_items it
    JOIN products p ON p.id = it.product_id
    JOIN product_units pu ON pu.id = it.unit_id
    LEFT JOIN product_units du ON du.id = it.display_unit_id
    WHERE it.invoice_id = ${invoiceId} ORDER BY it.line_no`).map(({ qtyMilli, displayUnitId, displayUnitName, displayFactor, displayUnitPrice, ...it }) => {
      if (qtyMilli != null && displayUnitId != null && displayUnitName != null && displayFactor != null && displayUnitPrice != null) {
        const gross = Math.round((displayUnitPrice * qtyMilli) / 1000);
        return { ...it, unitId: displayUnitId, unitName: displayUnitName, factor: displayFactor, qty: qtyMilli / 1000, unitPrice: displayUnitPrice, discount: Math.max(0, gross - it.total) };
      }
      return it;
    });
  const payments = db.all<SaleDetail['payments'][number]>(sql`
    SELECT t.payment_method_id AS methodId, m.name AS method, m.kind, t.currency, t.foreign_amount AS amount, t.exchange_rate_micro AS rateMicro,
      t.ils_amount AS ilsAmount, t.reference
    FROM cash_transactions t JOIN payment_methods m ON m.id = t.payment_method_id
    WHERE t.doc_type = 'sale' AND t.doc_id = ${invoiceId} AND t.direction = 'in' ORDER BY t.id`);
  const firstLedger = db.get<{ id: number | null }>(sql`
    SELECT MIN(id) AS id FROM party_ledger WHERE party_type = 'customer' AND doc_type = 'sale' AND doc_id = ${invoiceId}`).id;
  const previousBalance = firstLedger
    ? db.get<{ v: number | null }>(sql`
        SELECT SUM(debit - credit) AS v FROM party_ledger WHERE party_type = 'customer' AND party_id = ${inv.customerId} AND id < ${firstLedger}`).v ?? 0
    : 0;
  const returnsTotal = db.get<{ v: number | null }>(sql`SELECT COALESCE(SUM(total), 0) AS v FROM sales_returns WHERE invoice_id = ${invoiceId} AND status = 'posted'`).v ?? 0;
  const creditNotesTotal = db.get<{ v: number | null }>(sql`SELECT COALESCE(SUM(amount), 0) AS v FROM credit_notes WHERE invoice_id = ${invoiceId} AND status = 'posted'`).v ?? 0;
  const cashRefunded = db.get<{ v: number | null }>(sql`
    SELECT COALESCE(SUM(t.ils_amount), 0) AS v FROM cash_transactions t JOIN sales_returns sr ON sr.id = t.doc_id
    WHERE t.doc_type = 'sale_return' AND t.direction = 'out' AND sr.invoice_id = ${invoiceId} AND sr.status = 'posted'`).v ?? 0;
  const netTotal = Math.max(0, inv.total - returnsTotal - creditNotesTotal);
  const maxCashRefundable = Math.max(0, inv.paid - cashRefunded);
  let remaining = 0;
  if (inv.status === 'posted') {
    if (customer.isWalkIn) {
      remaining = Math.max(0, netTotal - Math.max(0, inv.paid - cashRefunded));
    } else {
      remaining = customerInvoiceRemainingMap(db, inv.customerId).get(inv.id)?.remaining ?? 0;
    }
  }
  const paymentStatus = derivePaymentStatus(inv.status, netTotal, remaining);
  return {
    ...inv, customer, items, payments,
    returnsTotal, netTotal, remaining, paymentStatus, maxCashRefundable,
    date: inv.postedAt ? toDateString(new Date(inv.postedAt)) : null,
    previousBalance, currentBalance: previousBalance + inv.total - inv.paid,
    hasReturns: items.some((i) => i.returnedBase > 0),
  };
}

export interface SalesFilter {
  /** Legacy (F7 dialog): one calendar day of posted_at. Ignored when `from` / `to` are given. */
  date?: string;
  /** Business-date range (the day the invoice was posted in), inclusive. */
  from?: string;
  to?: string;
  /** Invoice number (exact, any date) or customer name (tokens, any order). */
  q?: string;
  /** Default: posted + voided (as before). */
  status?: 'posted' | 'voided' | 'all';
  paymentStatus?: 'all' | 'paid' | 'credit';
  priceTier?: PriceTier;
  userId?: number;
  limit?: number;
}

export interface SaleListRow {
  id: number; number: number; version: number; status: string; postedAt: number; date: string; customerId: number; customer: string;
  tier: PriceTier; total: number; paid: number; onAccount: number; userId: number; user: string; returns: number; returnsTotal: number;
  netTotal: number; remaining: number; paymentStatus: 'paid' | 'partial' | 'credit' | 'returned' | 'voided';
}

function salesWhere(opts: SalesFilter) {
  const q = opts.q?.trim();
  const num = q && /^\d+$/.test(q) ? Number(q) : null;
  const conds = [sql`i.status IN ('posted', 'voided')`];
  if (opts.status === 'posted' || opts.status === 'voided') conds.push(sql`i.status = ${opts.status}`);
  if (num !== null) {
    conds.push(sql`i.number = ${num}`);
  } else {
    if (opts.from || opts.to) {
      // the business date of the day the invoice was posted in (a day left open past midnight keeps its date)
      const bizDate = sql`COALESCE(s.business_date, date(i.posted_at / 1000, 'unixepoch', 'localtime'))`;
      if (opts.from) conds.push(sql`${bizDate} >= ${opts.from}`);
      if (opts.to) conds.push(sql`${bizDate} <= ${opts.to}`);
    } else {
      const [y, m, d] = (opts.date ?? today()).split('-').map(Number) as [number, number, number];
      conds.push(sql`i.posted_at >= ${new Date(y, m - 1, d).getTime()} AND i.posted_at < ${new Date(y, m - 1, d + 1).getTime()}`);
    }
    for (const token of normalizeArabic(q ?? '').split(/\s+/).filter(Boolean)) {
      conds.push(sql`c.name_normalized LIKE '%' || ${token} || '%'`);
    }
  }
  if (opts.priceTier) conds.push(sql`i.price_tier = ${opts.priceTier}`);
  if (opts.userId) conds.push(sql`i.user_id = ${opts.userId}`);
  return sql.join(conds, sql` AND `);
}

const SALES_FROM = sql`FROM sales_invoices i JOIN customers c ON c.id = i.customer_id JOIN users u ON u.id = i.user_id
  LEFT JOIN cash_sessions s ON s.id = i.session_id`;

function enrichSaleListRows(db: DbLike, raw: (Omit<SaleListRow, 'netTotal' | 'remaining' | 'paymentStatus'> & { isWalkIn: number })[]): SaleListRow[] {
  const byCustomer = new Map<number, Map<number, { netTotal: Agorot; remaining: Agorot }>>();
  return raw.map(({ isWalkIn, ...r }) => {
    const netTotal = Math.max(0, r.total - r.returnsTotal);
    let remaining = 0;
    if (r.status === 'posted') {
      if (isWalkIn) {
        remaining = Math.max(0, netTotal - r.paid);
      } else {
        let m = byCustomer.get(r.customerId);
        if (!m) { m = customerInvoiceRemainingMap(db, r.customerId); byCustomer.set(r.customerId, m); }
        remaining = m.get(r.id)?.remaining ?? 0;
      }
    }
    return { ...r, netTotal, remaining, paymentStatus: derivePaymentStatus(r.status, netTotal, remaining) };
  });
}

export function listSales(db: DbLike, opts: SalesFilter): SaleListRow[] {
  const raw = db.all<Omit<SaleListRow, 'netTotal' | 'remaining' | 'paymentStatus'> & { isWalkIn: number }>(sql`
    SELECT i.id, i.number, i.version, i.status, i.posted_at AS postedAt,
      COALESCE(s.business_date, date(i.posted_at / 1000, 'unixepoch', 'localtime')) AS date,
      i.customer_id AS customerId, c.name AS customer, c.is_walk_in AS isWalkIn, i.price_tier AS tier, i.total, i.paid,
      i.on_account AS onAccount, i.user_id AS userId, u.name AS user,
      (SELECT COUNT(*) FROM sales_returns r WHERE r.invoice_id = i.id AND r.status = 'posted') AS returns,
      COALESCE((SELECT SUM(r.total) FROM sales_returns r WHERE r.invoice_id = i.id AND r.status = 'posted'), 0) AS returnsTotal
    ${SALES_FROM}
    WHERE ${salesWhere(opts)}
    ORDER BY i.posted_at DESC, i.id DESC LIMIT ${opts.paymentStatus && opts.paymentStatus !== 'all' ? 2000 : (opts.limit ?? 200)}`);
  const enriched = enrichSaleListRows(db, raw);
  const filtered = opts.paymentStatus === 'credit'
    ? enriched.filter((r) => r.status === 'posted' && r.remaining > 0)
    : opts.paymentStatus === 'paid'
    ? enriched.filter((r) => r.status === 'posted' && r.remaining === 0)
    : enriched;
  return filtered.slice(0, opts.limit ?? 200);
}

/** Totals of the filtered invoices: posted ones only (a voided invoice moved nothing in the end). No cost, no profit. */
export function salesSummary(db: DbLike, opts: SalesFilter) {
  const rows = listSales(db, { ...opts, limit: 5000 });
  let count = 0, voided = 0, total = 0, paid = 0, onAccount = 0, returnsTotal = 0, remaining = 0;
  for (const r of rows) {
    if (r.status === 'voided') { voided += 1; continue; }
    count += 1;
    total += r.total;
    paid += r.paid;
    onAccount += r.onAccount;
    returnsTotal += r.returnsTotal;
    remaining += r.remaining;
  }
  return { count, voided, total, paid, onAccount, returnsTotal, remaining };
}

/** Returns of one invoice (all versions share nothing: returns attach to the posted version). */
export function invoiceReturns(db: DbLike, invoiceId: number) {
  return db.all<{ id: number; number: number; createdAt: number; total: number; refundType: string; user: string }>(sql`
    SELECT r.id, r.number, r.created_at AS createdAt, r.total, r.refund_type AS refundType, u.name AS user
    FROM sales_returns r JOIN users u ON u.id = r.user_id WHERE r.invoice_id = ${invoiceId} ORDER BY r.id`);
}

/**
 * Voids a posted invoice (spec §7.5): goods return to the same batches at the original cogs, the customer
 * ledger is reversed, and the money received is refunded from the same boxes (in the original currency)
 * in today's session. Invoices with returns cannot be voided. Cashier needs the owner PIN.
 */
export function voidSale(
  db: DbLike,
  input: {
    invoiceId: number; userId: number; ownerPin?: string; reason?: string; allowNegativeBox?: boolean;
    /** Edit (void + reissue): the refund and the new payment net out, the boxes are not checked for the refund alone. */
    reissue?: boolean;
  },
) {
  return db.transaction((tx) => {
    const inv = tx.select().from(salesInvoices).where(eq(salesInvoices.id, input.invoiceId)).get();
    if (!inv) throw new BusinessError('الفاتورة غير موجودة', 'invoice.not_found');
    if (inv.status !== 'posted') throw new BusinessError('الفاتورة ليست فاتورة مرحّلة', 'invoice.not_posted');
    const returns = tx.get<{ n: number }>(sql`SELECT COUNT(*) AS n FROM sales_returns WHERE invoice_id = ${inv.id}`).n;
    if (returns > 0) throw new BusinessError('لا يمكن إلغاء فاتورة عليها مرتجع', 'invoice.has_returns');
    const session = requireOpenSession(tx);
    const received = tx.all<{ methodId: number; currency: Currency; amount: number; rateMicro: number; ilsAmount: number; kind: string; reference: string | null }>(sql`
      SELECT t.payment_method_id AS methodId, t.currency, t.foreign_amount AS amount, t.exchange_rate_micro AS rateMicro, t.ils_amount AS ilsAmount, m.kind, t.reference
      FROM cash_transactions t JOIN payment_methods m ON m.id = t.payment_method_id WHERE t.doc_type = 'sale' AND t.doc_id = ${inv.id} AND t.direction = 'in'`);
    const box = input.reissue ? [] : negativeBoxActions(tx, { sessionId: session.id, userId: input.userId, payments: received.map((r) => ({ ...r, currency: r.currency })), allowNegativeBox: input.allowNegativeBox, docType: 'sale_void' });
    const approval = authorize(tx, { userId: input.userId, needed: ['invoice.void', ...box], ownerPin: input.ownerPin });

    const items = tx.select().from(salesInvoiceItems).where(eq(salesInvoiceItems.invoiceId, inv.id)).all();
    for (const it of items) {
      const allocations = tx.select({ batchId: invoiceItemBatches.batchId, qtyBase: invoiceItemBatches.qtyBase }).from(invoiceItemBatches)
        .where(eq(invoiceItemBatches.invoiceItemId, it.id)).all();
      returnStock(tx, { productId: it.productId, baseQty: it.baseQty, cogs: it.cogs, allocations, type: 'sale_void', refType: 'sale', refId: inv.id, userId: input.userId });
    }

    const date = session.businessDate;
    postLedger(tx, { partyType: 'customer', partyId: inv.customerId, date, docType: 'sale_void', docId: inv.id, credit: inv.total, description: `إلغاء فاتورة ${inv.number}`, sessionId: session.id, userId: input.userId });
    postLedger(tx, { partyType: 'customer', partyId: inv.customerId, date, docType: 'sale_void_refund', docId: inv.id, debit: inv.paid, description: `رد مدفوع فاتورة ${inv.number}`, sessionId: session.id, userId: input.userId });

    recordCash(tx, {
      sessionId: session.id, direction: 'out', docType: 'sale_void', docId: inv.id, userId: input.userId,
      payments: received.map((r): ResolvedPayment => ({ ...r, kind: r.kind as 'cash' | 'electronic', reference: r.reference ?? undefined })),
    });

    tx.update(salesInvoices).set({ status: 'voided', voidedAt: Date.now(), voidedBy: input.userId }).where(eq(salesInvoices.id, inv.id)).run();
    if (approval.approvedBy) {
      auditApprovals(tx, { userId: input.userId, approvedBy: approval.approvedBy, actions: approval.approvedActions, sessionId: session.id, entity: 'sales_invoice', entityId: inv.id, details: { number: inv.number, total: inv.total, reason: input.reason } });
    } else {
      tx.insert(auditLog).values({ userId: input.userId, sessionId: session.id, action: 'invoice.void', entity: 'sales_invoice', entityId: inv.id, after: { number: inv.number, total: inv.total, reason: input.reason ?? null } }).run();
    }
    return { invoice: inv, refunded: received };
  });
}

/** Edit = void + reissue with the same number, version + 1 and replaces_invoice_id (spec §19.2). */
export function reissueSale(
  db: DbLike,
  input: { invoiceId: number; userId: number; ownerPin?: string; customerId: number; priceTier?: PriceTier; lines: SaleLineInput[]; invoiceDiscount?: Agorot; payments?: PaymentInput[]; allowNegativeStock?: boolean; notes?: string },
) {
  return db.transaction((tx) => {
    const { invoice } = voidSale(tx, { invoiceId: input.invoiceId, userId: input.userId, ownerPin: input.ownerPin, reason: 'تعديل', reissue: true });
    const { invoiceId: _, ...sale } = input;
    return postSale(tx, { ...sale, reissue: { number: invoice.number!, version: invoice.version + 1, replacesInvoiceId: invoice.id } });
  });
}

/** Posted invoice of a given number (the active version). */
export function findActiveByNumber(db: DbLike, number: number) {
  return db.select().from(salesInvoices).where(and(eq(salesInvoices.number, number), eq(salesInvoices.status, 'posted'))).get();
}
