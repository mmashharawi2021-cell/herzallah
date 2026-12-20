import { and, eq, sql } from 'drizzle-orm';
import { allocate, assertAgorot, lineTotal as lineTotalOf, milliLineTotal, milliToBaseQty, mulDivRound, sum, toBaseQty, toQtyMilli, type Agorot } from '@herzallah/shared';
import { auditLog, cashTransactions, customers, productUnits, returnItemBatches, salesInvoiceItems, salesInvoices, salesReturnItems, salesReturns } from '../db/schema';
import { auditApprovals, authorize, OwnerApprovalRequired, verifyOwnerPin } from './authz';
import { negativeBoxActions, recordCash, requireOpenSession, resolvePayments } from './cash';
import { BusinessError, type DbLike } from './context';
import { postLedger } from './ledger';
import { loadUnit } from './products';
import { nextNumber } from './sequences';
import { removeStockAtValue, returnStock, type BatchAllocation } from './stock';
import { tierPrice } from './sales';

export interface ReturnLineInput {
  /** Return from an invoice line… */
  invoiceItemId?: number;
  /** …or a free return (owner): product + unit. */
  productId?: number;
  unitId?: number;
  /** In the invoice line's unit (or the given unit for a free return). */
  qty: number;
  /** Optional custom return unit price (D5: for invoice returns, <= net line price only). */
  unitPrice?: Agorot;
  /** Goods are damaged: refund the customer but do not put them back on the shelf. */
  toDamaged?: boolean;
}

/**
 * Sales return (spec §8). From an invoice: quantity ≤ sold − already returned, refund = proportional line
 * total minus its share of the invoice discount, goods back at the original cogs into the original batches.
 * Without an invoice (owner): priced at the customer tier, cost at current average.
 * Refund in cash/wallet (out of today's boxes) or as credit on the customer account. Needs the owner PIN
 * for a cashier (`sale.return`).
 */
export function postSalesReturn(
  db: DbLike,
  input: {
    invoiceId?: number; customerId?: number; lines: ReturnLineInput[];
    refund: { type: 'cash'; methodId: number; splitToAccount?: boolean } | { type: 'account' };
    userId: number; ownerPin?: string; notes?: string; allowNegativeBox?: boolean;
  },
): { id: number; number: number; total: Agorot; cashRefunded: Agorot; accountCredited: Agorot } {
  if (input.lines.length === 0) throw new BusinessError('المرتجع فارغ', 'return.empty');
  return db.transaction((tx) => {
    const session = requireOpenSession(tx);
    const inv = input.invoiceId ? tx.select().from(salesInvoices).where(eq(salesInvoices.id, input.invoiceId)).get() : undefined;
    if (input.invoiceId && (!inv || inv.status !== 'posted')) throw new BusinessError('الفاتورة غير موجودة أو ملغاة', 'return.invoice');
    const customerId = inv?.customerId ?? input.customerId;
    const customer = customerId ? tx.select().from(customers).where(eq(customers.id, customerId)).get() : undefined;
    if (!customer) throw new BusinessError('حدد العميل', 'return.customer');
    if (input.refund.type === 'account' && customer.isWalkIn) throw new BusinessError('الزبون النقدي لا يملك حساباً؛ اختر رداً نقدياً', 'return.walk_in_account');

    // Net of every invoice line after its share of the invoice discount, spread with `allocate` so the nets add up to
    // the invoice total exactly: returning everything never refunds more than was paid (no extra agora).
    const nets = new Map<number, number>();
    if (inv) {
      const all = tx.select({ id: salesInvoiceItems.id, total: salesInvoiceItems.total }).from(salesInvoiceItems)
        .where(eq(salesInvoiceItems.invoiceId, inv.id)).orderBy(salesInvoiceItems.lineNo).all();
      const shares = inv.invoiceDiscount > 0 && inv.subtotal > 0 ? allocate(inv.invoiceDiscount, all.map((i) => i.total)) : all.map(() => 0);
      all.forEach((i, k) => nets.set(i.id, i.total - shares[k]!));
    }

    const number = nextNumber(tx, 'sale_return');
    const returnId = tx.insert(salesReturns).values({
      number, invoiceId: inv?.id ?? null, customerId: customer.id, sessionId: session.id, userId: input.userId,
      refundType: input.refund.type, total: 0, notes: input.notes ?? null,
    }).returning({ id: salesReturns.id }).get().id;

    let total = 0;
    let priceOverridden = false;
    const seen = new Set<number>();
    for (const line of input.lines) {
      if (!Number.isFinite(line.qty) || line.qty <= 0) throw new BusinessError('كمية المرتجع غير صالحة', 'return.qty');
      const isFrac = !Number.isInteger(line.qty);
      const qtyMilli = isFrac ? toQtyMilli(line.qty) : null;
      let productId: number, unitId: number, factor: number, baseQty: number, unitPrice: number, lineTotal: number, cogs: number;
      let displayUnitId: number | null = null;
      let allocations: BatchAllocation[] = [];
      let invoiceItemId: number | null = null;

      if (line.invoiceItemId) {
        if (!inv) throw new BusinessError('سطر فاتورة بدون فاتورة', 'return.line');
        if (seen.has(line.invoiceItemId)) throw new BusinessError('السطر مكرر في المرتجع', 'return.duplicate');
        seen.add(line.invoiceItemId);
        const it = tx.select().from(salesInvoiceItems).where(eq(salesInvoiceItems.id, line.invoiceItemId)).get();
        if (!it || it.invoiceId !== inv.id) throw new BusinessError('السطر لا يخص الفاتورة', 'return.line');
        const prev = tx.get<{ q: number; c: number; t: number }>(sql`
          SELECT COALESCE(SUM(ri.base_qty),0) AS q, COALESCE(SUM(ri.cogs),0) AS c, COALESCE(SUM(ri.total),0) AS t
          FROM sales_return_items ri JOIN sales_returns sr ON sr.id = ri.return_id
          WHERE ri.invoice_item_id = ${it.id} AND sr.status = 'posted'`);
        productId = it.productId;
        const effectiveUnitId = it.displayUnitId ?? it.unitId;
        const effectiveUnit = tx.select().from(productUnits).where(eq(productUnits.id, effectiveUnitId)).get();
        unitId = effectiveUnitId;
        factor = effectiveUnit?.factor ?? it.factor;
        baseQty = qtyMilli != null ? milliToBaseQty(qtyMilli, factor) : toBaseQty(line.qty, factor);
        if (baseQty > it.baseQty - prev.q) {
          throw new BusinessError(`الكمية المرتجعة أكبر من المتبقي في السطر ${it.lineNo}`, 'return.too_much');
        }
        // Cumulative shares: this return gets share(returned so far + now) − share(returned so far), so partial returns
        // add up to the line exactly; the return that completes the line takes what is left after earlier refunds.
        const net = nets.get(it.id) ?? it.total;
        const isLast = baseQty === it.baseQty - prev.q;
        const upTo = (value: number, q: number) => mulDivRound(value, q, it.baseQty);
        const defaultLineTotal = isLast ? Math.max(0, net - prev.t) : upTo(net, prev.q + baseQty) - upTo(net, prev.q);
        cogs = isLast ? it.cogs - prev.c : upTo(it.cogs, prev.q + baseQty) - upTo(it.cogs, prev.q);
        if (line.unitPrice !== undefined) {
          assertAgorot(line.unitPrice, 'سعر المرتجع');
          const customTotal = qtyMilli != null ? milliLineTotal(line.unitPrice, qtyMilli) : lineTotalOf(line.unitPrice, line.qty);
          if (customTotal > defaultLineTotal) {
            throw new BusinessError('سعر مرتجع المبيعات لا يمكن أن يتجاوز صافي سعر الفاتورة', 'return.price_too_high');
          }
          lineTotal = customTotal;
          unitPrice = line.unitPrice;
          if (customTotal < defaultLineTotal) priceOverridden = true;
        } else {
          lineTotal = defaultLineTotal;
          unitPrice = it.displayUnitPrice ?? it.unitPrice;
        }
        invoiceItemId = it.id;
        // batches: restore into the batches this line consumed, minus what earlier posted returns already restored
        const used = tx.all<{ batchId: number; qty: number }>(sql`
          SELECT ib.batch_id AS batchId, ib.qty_base - COALESCE((SELECT SUM(rb.qty_base) FROM return_item_batches rb
            JOIN sales_return_items ri ON ri.id = rb.return_item_id
            JOIN sales_returns sr ON sr.id = ri.return_id
            WHERE ri.invoice_item_id = ${it.id} AND rb.batch_id = ib.batch_id AND sr.status = 'posted'), 0) AS qty
          FROM invoice_item_batches ib WHERE ib.invoice_item_id = ${it.id} ORDER BY ib.id DESC`);
        let need = baseQty;
        for (const u of used) {
          if (need === 0) break;
          const take = Math.min(need, u.qty);
          if (take > 0) allocations.push({ batchId: u.batchId, qtyBase: take });
          need -= take;
        }
      } else {
        if (!line.productId || !line.unitId) throw new BusinessError('حدد الصنف والوحدة', 'return.line');
        const unit = loadUnit(tx, line.productId, line.unitId);
        productId = line.productId;
        unitId = unit.id;
        factor = unit.factor;
        baseQty = qtyMilli != null ? milliToBaseQty(qtyMilli, factor) : toBaseQty(line.qty, factor);
        const defaultPrice = tierPrice(unit, customer.priceTier);
        if (line.unitPrice !== undefined) {
          assertAgorot(line.unitPrice, 'سعر المرتجع');
          unitPrice = line.unitPrice;
          if (unitPrice !== defaultPrice) priceOverridden = true;
        } else {
          unitPrice = defaultPrice;
        }
        lineTotal = qtyMilli != null ? milliLineTotal(unitPrice, qtyMilli) : lineTotalOf(unitPrice, line.qty);
        const p = tx.get<{ q: number; v: number; lc: number; lq: number }>(sql`SELECT stock_qty AS q, stock_value AS v, last_cost_agorot AS lc, last_cost_base_qty AS lq FROM products WHERE id = ${productId}`);
        // Never purchased and no purchase cost entered: restocking at zero value would dilute the average cost and
        // overstate later profit, so it is refused (a damaged return does not restock and is allowed).
        if (p.q <= 0 && p.lc === 0 && !line.toDamaged) {
          throw new BusinessError('لا تُعرف تكلفة هذا الصنف بعد (لم يُشترَ). أدخل سعر الشراء في بطاقة الصنف أو سجّل المرتجع كتالف.', 'return.cost_unknown');
        }
        cogs = p.q > 0 ? mulDivRound(baseQty, p.v, p.q) : mulDivRound(baseQty, p.lc, p.lq);
        allocations = [];
      }

      let storedUnitId = unitId;
      let storedFactor = factor;
      let storedQty = line.qty;
      if (qtyMilli != null) {
        displayUnitId = unitId;
        const baseUnit = tx.select().from(productUnits).where(and(eq(productUnits.productId, productId), eq(productUnits.factor, 1))).get();
        storedUnitId = baseUnit?.id ?? unitId;
        storedFactor = 1;
        storedQty = baseQty;
      }

      const itemId = tx.insert(salesReturnItems).values({
        returnId, invoiceItemId, productId, unitId: storedUnitId, factor: storedFactor, qty: storedQty, qtyMilli, displayUnitId,
        baseQty, unitPrice, total: lineTotal, cogs, toDamaged: !!line.toDamaged,
      }).returning({ id: salesReturnItems.id }).get().id;
      if (!line.toDamaged) {
        // returnStock puts any part without a known batch (free return, oversold sale) into a new batch
        const restored = returnStock(tx, { productId, baseQty, cogs, allocations, type: 'sale_return', refType: 'sale_return', refId: returnId, userId: input.userId });
        for (const a of restored) tx.insert(returnItemBatches).values({ returnItemId: itemId, batchId: a.batchId, qtyBase: a.qtyBase }).run();
      }
      total = sum([total, lineTotal]);
    }
    tx.update(salesReturns).set({ total }).where(eq(salesReturns.id, returnId)).run();

    // D6: Cash refund on an invoice is capped at (invoice.paid - previously refunded cash).
    // If splitToAccount is true, only the paid portion is refunded in cash and the remainder lowers the debt.
    // Otherwise exceeding the paid amount requires explicit owner PIN (`refund.over_paid`), even for the owner.
    let cashAmount = input.refund.type === 'cash' ? total : 0;
    let overPaid = false;
    if (inv && input.refund.type === 'cash' && total > 0) {
      const prevCash = tx.get<{ v: number | null }>(sql`
        SELECT COALESCE(SUM(t.ils_amount), 0) AS v
        FROM cash_transactions t
        JOIN sales_returns sr ON sr.id = t.doc_id
        WHERE t.doc_type = 'sale_return' AND t.direction = 'out' AND sr.invoice_id = ${inv.id} AND sr.id <> ${returnId} AND sr.status = 'posted'`).v ?? 0;
      const maxCash = Math.max(0, inv.paid - prevCash);
      if (total > maxCash) {
        if (input.refund.splitToAccount && !customer.isWalkIn) {
          cashAmount = maxCash;
        } else {
          overPaid = true;
        }
      }
    }

    const payments = input.refund.type === 'cash' && cashAmount > 0 ? resolvePayments(tx, [{ methodId: input.refund.methodId, amount: cashAmount }]) : [];
    if (payments[0] && payments[0].currency !== 'ILS') throw new BusinessError('رد المرتجع يكون بالشيكل', 'return.refund_currency');
    const box = negativeBoxActions(tx, { sessionId: session.id, userId: input.userId, payments, allowNegativeBox: input.allowNegativeBox, docType: 'sale_return' });
    const needed = ['sale.return' as const, ...(priceOverridden ? ['return.price' as const] : []), ...(overPaid ? ['refund.over_paid' as const] : []), ...box];
    const approval = authorize(tx, { userId: input.userId, needed, ownerPin: input.ownerPin });

    // Even when the actor IS the owner, exceeding paid cash requires re-verifying the owner PIN (D6).
    let overPaidApprovedBy: number | null = approval.approvedBy;
    if (overPaid && !overPaidApprovedBy) {
      const ownerId = verifyOwnerPin(tx, input.ownerPin, input.userId);
      if (!ownerId) {
        if (input.ownerPin) throw new BusinessError('رمز المالك غير صحيح', 'auth.owner_pin_wrong');
        throw new OwnerApprovalRequired(['refund.over_paid']);
      }
      overPaidApprovedBy = ownerId;
    }

    if (!inv) {
      const role = tx.get<{ role: string }>(sql`SELECT role FROM users WHERE id = ${input.userId}`).role;
      if (role !== 'owner' && !approval.approvedBy) throw new BusinessError('المرتجع بدون فاتورة للمالك فقط', 'return.free_owner_only');
    }

    const date = session.businessDate;
    postLedger(tx, { partyType: 'customer', partyId: customer.id, date, docType: 'sale_return', docId: returnId, credit: total, description: `مرتجع مبيعات ${number}${inv ? ` (فاتورة ${inv.number})` : ''}`, sessionId: session.id, userId: input.userId });
    if (payments.length > 0) {
      postLedger(tx, { partyType: 'customer', partyId: customer.id, date, docType: 'return_refund', docId: returnId, debit: cashAmount, description: `رد مبلغ مرتجع ${number}`, sessionId: session.id, userId: input.userId });
      recordCash(tx, { sessionId: session.id, direction: 'out', docType: 'sale_return', docId: returnId, userId: input.userId, payments });
    }
    const approvedActions = [...new Set([...approval.approvedActions, ...(overPaid && overPaidApprovedBy ? ['refund.over_paid' as const] : [])])];
    if (overPaidApprovedBy && approvedActions.length > 0) {
      auditApprovals(tx, { userId: input.userId, approvedBy: overPaidApprovedBy, actions: approvedActions, sessionId: session.id, entity: 'sales_return', entityId: returnId, details: { number, total, cashRefunded: cashAmount, invoice: inv?.number ?? null, overPaid } });
    }
    return { id: returnId, number, total, cashRefunded: cashAmount, accountCredited: total - cashAmount };
  });
}

/**
 * إلغاء مرتجع مبيعات (للمالك فقط — v1.6.0 المرحلة 3):
 * يعيد إخراج البضاعة المسترجعة من نفس الدفعات، يعكس قيد العميل، ويعيد أي مبلغ نقدي رُدّ إلى نفس الصندوق في يوم اليوم.
 */
export function voidSalesReturn(db: DbLike, input: { returnId: number; userId: number; reason?: string }) {
  return db.transaction((tx) => {
    const r = tx.select().from(salesReturns).where(eq(salesReturns.id, input.returnId)).get();
    if (!r) throw new BusinessError('المرتجع غير موجود', 'return.not_found');
    if (r.status !== 'posted') throw new BusinessError('المرتجع ملغى مسبقاً', 'return.not_posted');
    const session = requireOpenSession(tx);

    // Reverse stock for every non-damaged line from the exact batches it restored
    const items = tx.select().from(salesReturnItems).where(eq(salesReturnItems.returnId, r.id)).all();
    for (const it of items) {
      if (it.toDamaged) continue;
      const batchRows = tx.select().from(returnItemBatches).where(eq(returnItemBatches.returnItemId, it.id)).all();
      if (batchRows.length > 0) {
        let remainingCogs = it.cogs;
        let remainingQty = it.baseQty;
        for (let idx = 0; idx < batchRows.length; idx++) {
          const b = batchRows[idx]!;
          const partVal = idx === batchRows.length - 1 ? remainingCogs : mulDivRound(it.cogs, b.qtyBase, it.baseQty);
          remainingCogs -= partVal;
          remainingQty -= b.qtyBase;
          removeStockAtValue(tx, {
            productId: it.productId, baseQty: b.qtyBase, value: partVal,
            refType: 'sale_return_void', refId: r.id, userId: input.userId, preferBatchId: b.batchId,
          });
        }
      } else {
        removeStockAtValue(tx, {
          productId: it.productId, baseQty: it.baseQty, value: it.cogs,
          refType: 'sale_return_void', refId: r.id, userId: input.userId,
        });
      }
    }

    // Reverse customer ledger
    const date = session.businessDate;
    const reason = input.reason?.trim() ? ` — ${input.reason.trim()}` : '';
    postLedger(tx, {
      partyType: 'customer', partyId: r.customerId, date, docType: 'sale_return_void', docId: r.id,
      debit: r.total, description: `إلغاء مرتجع مبيعات ${r.number}${reason}`, sessionId: session.id, userId: input.userId,
    });

    // Reverse any cash refund (money comes back into the original box)
    const cashRows = tx.select().from(cashTransactions).where(sql`doc_type = 'sale_return' AND doc_id = ${r.id} AND direction = 'out'`).all();
    if (cashRows.length > 0) {
      const cashTotal = sum(cashRows.map((c) => c.ilsAmount));
      postLedger(tx, {
        partyType: 'customer', partyId: r.customerId, date, docType: 'return_refund_void', docId: r.id,
        credit: cashTotal, description: `عكس رد نقدي لمرتجع مبيعات ${r.number}`, sessionId: session.id, userId: input.userId,
      });
      recordCash(tx, {
        sessionId: session.id, direction: 'in', docType: 'sale_return_void', docId: r.id, userId: input.userId,
        payments: resolvePayments(tx, cashRows.map((c) => ({ methodId: c.paymentMethodId, amount: c.foreignAmount, reference: c.reference ?? undefined }))),
      });
    }

    tx.update(salesReturns).set({ status: 'voided', voidedAt: Date.now(), voidedBy: input.userId }).where(eq(salesReturns.id, r.id)).run();
    tx.insert(auditLog).values({
      userId: input.userId, sessionId: session.id, action: 'sale_return.void', entity: 'sales_return', entityId: r.id,
      before: { status: 'posted' }, after: { number: r.number, total: r.total, reason: input.reason?.trim() || null },
    }).run();
    return { id: r.id, number: r.number };
  });
}

export interface ReturnDetail {
  id: number;
  number: number;
  status: 'posted' | 'voided';
  createdAt: number;
  invoiceNumber: number | null;
  customer: { id: number; name: string; phone: string | null; isWalkIn: boolean };
  user: string;
  refundType: 'cash' | 'account';
  refundMethod: string | null;
  items: { productName: string; unitName: string; factor: number; qty: number; unitPrice: Agorot; total: Agorot; toDamaged: boolean }[];
  total: Agorot;
  notes: string | null;
}

export function getReturnDetail(db: DbLike, id: number): ReturnDetail {
  const r = db.get<{ id: number; number: number; status: 'posted' | 'voided'; createdAt: number; invoiceNumber: number | null; customerId: number; user: string; refundType: 'cash' | 'account'; total: number; notes: string | null } | undefined>(sql`
    SELECT r.id, r.number, r.status, r.created_at AS createdAt, i.number AS invoiceNumber, r.customer_id AS customerId, u.name AS user, r.refund_type AS refundType, r.total, r.notes
    FROM sales_returns r JOIN users u ON u.id = r.user_id LEFT JOIN sales_invoices i ON i.id = r.invoice_id WHERE r.id = ${id}`);
  if (!r) throw new BusinessError('المرتجع غير موجود', 'return.not_found');
  const customer = db.get<ReturnDetail['customer']>(sql`SELECT id, name, phone, is_walk_in AS isWalkIn FROM customers WHERE id = ${r.customerId}`);
  customer.isWalkIn = !!customer.isWalkIn;
  const items = db.all<ReturnDetail['items'][number] & { qtyMilli?: number | null; displayUnitName?: string | null; displayFactor?: number | null }>(sql`
    SELECT p.name AS productName, u.name AS unitName, ri.factor, ri.qty, ri.qty_milli AS qtyMilli,
      du.name AS displayUnitName, du.factor AS displayFactor,
      ri.unit_price AS unitPrice, ri.total, ri.to_damaged AS toDamaged
    FROM sales_return_items ri
    JOIN products p ON p.id = ri.product_id
    JOIN product_units u ON u.id = ri.unit_id
    LEFT JOIN product_units du ON du.id = ri.display_unit_id
    WHERE ri.return_id = ${id} ORDER BY ri.id`)
    .map(({ qtyMilli, displayUnitName, displayFactor, ...i }) => ({
      ...i,
      unitName: displayUnitName ?? i.unitName,
      factor: displayFactor ?? i.factor,
      qty: qtyMilli != null ? qtyMilli / 1000 : i.qty,
      toDamaged: !!i.toDamaged,
    }));
  const method = db.get<{ name: string } | undefined>(sql`
    SELECT m.name FROM cash_transactions t JOIN payment_methods m ON m.id = t.payment_method_id WHERE t.doc_type = 'sale_return' AND t.doc_id = ${id} LIMIT 1`);
  const { customerId: _, ...rest } = r;
  return { ...rest, customer, items, refundMethod: method?.name ?? null };
}

export function listReturns(db: DbLike, opts: { from: number; to: number }) {
  return db.all<{ id: number; number: number; status: 'posted' | 'voided'; createdAt: number; invoiceNumber: number | null; customer: string; total: number; refundType: string; user: string }>(sql`
    SELECT r.id, r.number, r.status, r.created_at AS createdAt, i.number AS invoiceNumber, c.name AS customer, r.total, r.refund_type AS refundType, u.name AS user
    FROM sales_returns r JOIN customers c ON c.id = r.customer_id JOIN users u ON u.id = r.user_id LEFT JOIN sales_invoices i ON i.id = r.invoice_id
    WHERE r.created_at >= ${opts.from} AND r.created_at < ${opts.to} ORDER BY r.id DESC`);
}
