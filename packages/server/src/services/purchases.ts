import { and, eq, sql } from 'drizzle-orm';
import { allocate, assertAgorot, lineTotal, mulDivRound, sum, toBaseQty, type Agorot } from '@herzallah/shared';
import { auditLog, batches, productUnits, products, purchaseInvoices, purchaseItems, purchaseReturnItems, purchaseReturns, settings, suppliers } from '../db/schema';
import { businessDate, getOpenSession, negativeBoxActions, resolvePayments, recordCash, requireOpenSession, type PaymentInput } from './cash';
import { BusinessError, type DbLike } from './context';
import { partyBalance, postLedger } from './ledger';
import { assertPostingDate } from './posting-date';
import { loadUnit } from './products';
import { nextNumber } from './sequences';
import { receiveStock, removeStockAtValue, restorePurchaseReturnStock } from './stock';

export interface PurchaseLineInput {
  productId: number;
  unitId: number;
  qty: number;
  unitCost: Agorot;
  /** Free supplier quantity: enters stock at zero value without replacing the last paid purchase cost. */
  isBonus?: boolean;
  expiryDate?: string | null;
}

/**
 * A fractional quantity of a pack unit (e.g. 1.5 كرتونة of 24 = 36 حبة). Quantities are integers in the
 * database, so the line is posted in the product's base unit. Its total is exactly what was typed
 * (unitCost × qty, half-up to the agora). Because a DB check requires total = qty × unitCost and that total
 * rarely divides evenly by the pieces, it is split into at most two base-unit lines whose per-piece costs
 * differ by one agora (e.g. 555.00 for 36 = 24 × 15.42 + 12 × 15.41) — no residue, nothing lost.
 */
function fractionalLine(
  tx: DbLike,
  l: PurchaseLineInput,
  unit: { id: number; name: string; factor: number },
) {
  if (!(l.qty > 0) || !Number.isFinite(l.qty)) throw new BusinessError('الكمية غير صالحة', 'purchase.qty');
  // qty has at most 3 decimals (validated at the route); work in thousandths to stay exact.
  const milli = Math.round(l.qty * 1000);
  if (Math.abs(milli - l.qty * 1000) > 1e-6) throw new BusinessError('الكمية: ثلاث خانات عشرية كحد أقصى', 'purchase.qty');
  const baseMilli = milli * unit.factor;
  if (baseMilli % 1000 !== 0) {
    throw new BusinessError(
      `الكمية ${l.qty} ${unit.name} لا تساوي عدداً صحيحاً من الحبات (${unit.name} = ${unit.factor} حبة). اختر كمية أخرى أو وحدة أصغر.`,
      'purchase.fraction',
    );
  }
  const baseQty = baseMilli / 1000;
  const base = tx.select().from(productUnits).where(and(eq(productUnits.productId, l.productId), eq(productUnits.factor, 1))).get();
  if (!base) throw new BusinessError('الصنف بلا وحدة أساسية', 'product.base_unit');
  const total = mulDivRound(l.unitCost, milli, 1000);
  assertAgorot(total, 'إجمالي السطر');
  const low = Math.floor(total / baseQty);
  const extra = total - low * baseQty; // pieces that cost one agora more
  const piece = (qty: number, unitCost: number) => ({ ...l, unitId: base.id, factor: 1, qty, baseQty: qty, unitCost, total: qty * unitCost });
  return extra === 0 ? [piece(baseQty, low)] : [piece(extra, low + 1), piece(baseQty - extra, low)];
}

/**
 * Posts a purchase invoice (spec §9): stock + weighted average updated per line (invoice discount
 * spread proportionally into the stock cost), supplier credited with the total, payments debited.
 */
export function postPurchase(
  db: DbLike,
  input: {
    supplierId: number; supplierInvoiceNo?: string; date?: string; lines: PurchaseLineInput[];
    discount?: Agorot; payments?: PaymentInput[]; userId: number; notes?: string;
    /** Owner confirmed paying more than the box holds (phase-2 note: purchases were not box-checked). */
    allowNegativeBox?: boolean;
    ownerPin?: string;
    backdateReason?: string;
    /** Internal: used by editPurchase to reissue with the same number & version + 1. */
    _overrideNumber?: number;
    _version?: number;
    _replacesPurchaseId?: number;
  },
): { id: number; number: number; version: number; total: Agorot; paid: Agorot; costChanges: CostChange[] } {
  if (input.lines.length === 0) throw new BusinessError('فاتورة الشراء فارغة', 'purchase.empty');
  return db.transaction((tx) => {
    const productIds = [...new Set(input.lines.map((l) => l.productId))];
    const avgBefore = new Map(productIds.map((pid) => [pid, avgCost(tx, pid)]));
    if (!tx.select().from(suppliers).where(eq(suppliers.id, input.supplierId)).get()) {
      throw new BusinessError('المورد غير موجود', 'supplier.not_found');
    }
    const requestedDate = input.date ?? businessDate(tx);
    const dateCheck = assertPostingDate(tx, {
      date: requestedDate,
      userId: input.userId,
      ownerPin: input.ownerPin,
      reason: input.backdateReason ?? input.notes,
    });
    const date = dateCheck.date;
    const lines = input.lines.map((l) => {
      const unit = loadUnit(tx, l.productId, l.unitId);
      assertAgorot(l.unitCost, 'سعر الشراء');
      if (l.isBonus && l.unitCost !== 0) throw new BusinessError('سطر البونص يجب أن تكون تكلفته صفراً', 'purchase.bonus_cost');
      if (Number.isInteger(l.qty)) {
        return [{ ...l, factor: unit.factor, baseQty: toBaseQty(l.qty, unit.factor), total: lineTotal(l.unitCost, l.qty) }];
      }
      return fractionalLine(tx, l, unit);
    }).flat();
    const subtotal = sum(lines.map((l) => l.total));
    const discount = input.discount ?? 0;
    if (discount < 0 || discount > subtotal) throw new BusinessError('خصم الشراء غير صالح', 'purchase.discount');
    const total = subtotal - discount;
    const discounts = subtotal > 0 ? allocate(discount, lines.map((l) => l.total)) : lines.map(() => 0);

    const payments = resolvePayments(tx, input.payments ?? []);
    const paid = sum(payments.map((p) => p.ilsAmount));
    if (paid > total) throw new BusinessError('المدفوع أكبر من إجمالي فاتورة الشراء', 'purchase.overpaid');
    const session = payments.length > 0 ? requireOpenSession(tx) : undefined;
    // purchases are owner-only: more cash than the box holds needs the explicit confirmation (cash.box_short), audited
    if (session) negativeBoxActions(tx, { sessionId: session.id, userId: input.userId, payments, allowNegativeBox: input.allowNegativeBox, docType: 'purchase' });

    const number = input._overrideNumber ?? nextNumber(tx, 'purchase');
    const version = input._version ?? 1;
    const id = tx
      .insert(purchaseInvoices)
      .values({
        number, version, replacesPurchaseId: input._replacesPurchaseId ?? null,
        supplierId: input.supplierId, supplierInvoiceNo: input.supplierInvoiceNo ?? null, date,
        subtotal, discount, total, paid, sessionId: session?.id ?? null, userId: input.userId, notes: input.notes ?? null,
      })
      .returning({ id: purchaseInvoices.id })
      .get().id;

    lines.forEach((l, i) => {
      const stockCost = l.total - discounts[i]!;
      const itemId = tx
        .insert(purchaseItems)
        .values({
          purchaseId: id, productId: l.productId, unitId: l.unitId, factor: l.factor, qty: l.qty, baseQty: l.baseQty,
          unitCost: l.unitCost, total: l.total, stockCost, expiryDate: l.expiryDate ?? null,
        })
        .returning({ id: purchaseItems.id })
        .get().id;
      const { batchId } = receiveStock(tx, {
        productId: l.productId, baseQty: l.baseQty, cost: stockCost, expiryDate: l.expiryDate ?? null,
        type: 'purchase', refType: 'purchase', refId: id, userId: input.userId,
        updateLastCost: !(l.isBonus || l.unitCost === 0),
      });
      if (batchId) tx.update(purchaseItems).set({ batchId }).where(eq(purchaseItems.id, itemId)).run();
    });

    postLedger(tx, {
      partyType: 'supplier', partyId: input.supplierId, date, docType: 'purchase', docId: id,
      credit: total, description: `فاتورة شراء ${number}`, sessionId: session?.id, userId: input.userId,
    });
    if (paid > 0 && session) {
      postLedger(tx, {
        partyType: 'supplier', partyId: input.supplierId, date, docType: 'purchase_payment', docId: id,
        debit: paid, description: `دفعة على فاتورة شراء ${number}`, sessionId: session.id, userId: input.userId,
      });
      recordCash(tx, { sessionId: session.id, direction: 'out', docType: 'purchase', docId: id, userId: input.userId, payments });
    }
    if (dateCheck.backdated) {
      tx.insert(auditLog).values({
        userId: input.userId, approvedByUserId: dateCheck.approvedBy, sessionId: session?.id ?? null,
        action: 'purchase.backdated', entity: 'purchase_invoice', entityId: id,
        after: { number, date, backdated: true, reason: input.backdateReason ?? input.notes ?? null },
      }).run();
    }
    const costChanges = productIds
      .map((pid) => ({ pid, before: avgBefore.get(pid)!, after: avgCost(tx, pid) }))
      .filter((c) => c.before !== null && c.after !== null && c.before !== c.after)
      .map((c) => {
        const p = tx.select().from(products).where(eq(products.id, c.pid)).get()!;
        const units = tx.select().from(productUnits).where(and(eq(productUnits.productId, c.pid), eq(productUnits.active, true))).orderBy(productUnits.factor).all();
        return {
          productId: c.pid, name: p.name, avgBefore: c.before!, avgAfter: c.after!,
          units: units.map((u) => ({ id: u.id, name: u.name, factor: u.factor, priceRetail: u.priceRetail, priceWholesale: u.priceWholesale, priceSuperWholesale: u.priceSuperWholesale, costAfter: mulDivRound(c.after!, u.factor, 1) })),
        };
      });
    return { id, number, version, total, paid, costChanges };
  });
}

/** Checks Decision D1 preconditions: posted, no active returns/credit notes, and all purchased goods still in stock. */
function checkPurchaseEditable(tx: DbLike, purchaseId: number): { ok: true; inv: typeof purchaseInvoices.$inferSelect; items: (typeof purchaseItems.$inferSelect)[] } | { ok: false; code: string; message: string } {
  const inv = tx.select().from(purchaseInvoices).where(eq(purchaseInvoices.id, purchaseId)).get();
  if (!inv) return { ok: false, code: 'purchase.not_found', message: 'فاتورة الشراء غير موجودة' };
  if (inv.status !== 'posted') return { ok: false, code: 'purchase.not_posted', message: 'فاتورة الشراء ملغاة مسبقاً' };

  const activeReturns = tx.get<{ c: number }>(sql`SELECT COUNT(*) AS c FROM purchase_returns WHERE purchase_id = ${inv.id} AND status = 'posted'`).c;
  if (activeReturns > 0) return { ok: false, code: 'purchase.has_returns', message: 'لا يمكن تعديل أو إلغاء فاتورة شراء عليها مرتجع قائم — ألغِ المرتجع أولاً' };

  const activeNotes = tx.get<{ c: number }>(sql`SELECT COUNT(*) AS c FROM credit_notes WHERE purchase_id = ${inv.id} AND status = 'posted'`).c;
  if (activeNotes > 0) return { ok: false, code: 'purchase.has_credit_notes', message: 'لا يمكن تعديل أو إلغاء فاتورة شراء عليها خصم لاحق — ألغِ الخصم اللاحق أولاً' };

  const items = tx.select().from(purchaseItems).where(eq(purchaseItems.purchaseId, inv.id)).all();
  const byProd = new Map<number, number>();
  for (const it of items) {
    byProd.set(it.productId, (byProd.get(it.productId) ?? 0) + it.baseQty);
    if (it.batchId) {
      const b = tx.select().from(batches).where(eq(batches.id, it.batchId)).get();
      if (!b || b.qtyRemaining < b.qtyReceived) {
        return { ok: false, code: 'purchase.partially_sold', message: 'تم بيع أو سحب جزء من بضاعة هذه الفاتورة — يمكنك إضافة خصم لاحق أو عمل مرتجع وفاتورة جديدة' };
      }
    }
  }
  for (const [productId, neededBase] of byProd) {
    const p = tx.select({ stockQty: products.stockQty }).from(products).where(eq(products.id, productId)).get();
    if (!p || p.stockQty < neededBase) {
      return { ok: false, code: 'purchase.partially_sold', message: 'تم بيع أو سحب جزء من بضاعة هذه الفاتورة — يمكنك إضافة خصم لاحق أو عمل مرتجع وفاتورة جديدة' };
    }
  }
  return { ok: true, inv, items };
}

function voidPurchaseInternal(tx: DbLike, input: { purchaseId: number; userId: number; reason?: string }) {
  const check = checkPurchaseEditable(tx, input.purchaseId);
  if (!check.ok) throw new BusinessError(check.message, check.code);
  const { inv, items } = check;

  for (const it of items) {
    removeStockAtValue(tx, {
      productId: it.productId, baseQty: it.baseQty, value: it.stockCost,
      refType: 'purchase_void', refId: inv.id, userId: input.userId, preferBatchId: it.batchId,
    });
  }

  const origCash = tx.all<{ paymentMethodId: number; foreignAmount: number; ilsAmount: number; reference: string | null }>(sql`
    SELECT payment_method_id AS paymentMethodId, foreign_amount AS foreignAmount, ils_amount AS ilsAmount, reference
    FROM cash_transactions WHERE doc_type = 'purchase' AND doc_id = ${inv.id} AND direction = 'out'`);
  const session = origCash.length > 0 ? requireOpenSession(tx) : getOpenSession(tx);
  const date = businessDate(tx);
  const reasonSuffix = input.reason?.trim() ? ` — ${input.reason.trim()}` : '';

  postLedger(tx, {
    partyType: 'supplier', partyId: inv.supplierId, date, docType: 'purchase_void', docId: inv.id,
    debit: inv.total, description: `إلغاء فاتورة شراء ${inv.number}${reasonSuffix}`, sessionId: session?.id, userId: input.userId,
  });
  if (origCash.length > 0) {
    const refundPayments = resolvePayments(tx, origCash.map((c) => ({ methodId: c.paymentMethodId, amount: c.foreignAmount, reference: c.reference ?? undefined })));
    const paidTotal = sum(refundPayments.map((p) => p.ilsAmount));
    postLedger(tx, {
      partyType: 'supplier', partyId: inv.supplierId, date, docType: 'purchase_payment_void', docId: inv.id,
      credit: paidTotal, description: `عكس دفعة فاتورة شراء ${inv.number}`, sessionId: session!.id, userId: input.userId,
    });
    recordCash(tx, { sessionId: session!.id, direction: 'in', docType: 'purchase_void', docId: inv.id, userId: input.userId, payments: refundPayments });
  }

  tx.update(purchaseInvoices).set({ status: 'voided', voidedAt: Date.now(), voidedBy: input.userId }).where(eq(purchaseInvoices.id, inv.id)).run();
  tx.insert(auditLog).values({
    userId: input.userId, sessionId: session?.id ?? null,
    action: 'purchase.void', entity: 'purchase_invoice', entityId: inv.id,
    after: { number: inv.number, version: inv.version, total: inv.total, reason: input.reason?.trim() || null },
  }).run();

  return { id: inv.id, number: inv.number, version: inv.version };
}

/** Owner-only: void a posted purchase invoice when all goods remain in stock and no active returns/credit notes exist. */
export function voidPurchase(db: DbLike, input: { purchaseId: number; userId: number; reason?: string }) {
  return db.transaction((tx) => voidPurchaseInternal(tx, input));
}

/**
 * Owner-only (Decision D1): edit a posted purchase invoice by atomically voiding the old version
 * and reissuing a new version with the same number, `version + 1`, and `replacesPurchaseId`.
 */
export function editPurchase(
  db: DbLike,
  input: {
    purchaseId: number;
    supplierId: number; supplierInvoiceNo?: string; date?: string; lines: PurchaseLineInput[];
    discount?: Agorot; payments?: PaymentInput[]; userId: number; notes?: string;
    allowNegativeBox?: boolean; ownerPin?: string; backdateReason?: string; reason?: string;
  },
) {
  return db.transaction((tx) => {
    const old = voidPurchaseInternal(tx, { purchaseId: input.purchaseId, userId: input.userId, reason: input.reason ?? 'تعديل فاتورة شراء' });
    const next = postPurchase(tx, {
      supplierId: input.supplierId,
      supplierInvoiceNo: input.supplierInvoiceNo,
      date: input.date,
      lines: input.lines,
      discount: input.discount,
      payments: input.payments,
      userId: input.userId,
      notes: input.notes,
      allowNegativeBox: input.allowNegativeBox,
      ownerPin: input.ownerPin,
      backdateReason: input.backdateReason,
      _overrideNumber: old.number,
      _version: old.version + 1,
      _replacesPurchaseId: old.id,
    });
    tx.insert(auditLog).values({
      userId: input.userId, action: 'purchase.edit', entity: 'purchase_invoice', entityId: next.id,
      before: { id: old.id, number: old.number, version: old.version },
      after: { id: next.id, number: next.number, version: next.version, total: next.total, reason: input.reason?.trim() || null },
    }).run();
    return next;
  });
}

export interface CostChange {
  productId: number;
  name: string;
  /** Average cost of one base unit (agorot, rounded) before / after the purchase. */
  avgBefore: Agorot;
  avgAfter: Agorot;
  units: { id: number; name: string; factor: number; priceRetail: Agorot; priceWholesale: Agorot; priceSuperWholesale: Agorot; costAfter: Agorot }[];
}

/** Rounded average cost of one base unit, or null when there is no stock. */
function avgCost(db: DbLike, productId: number): Agorot | null {
  const p = db.select({ q: products.stockQty, v: products.stockValue }).from(products).where(eq(products.id, productId)).get();
  return p && p.q > 0 ? Math.round(p.v / p.q) : null;
}

export function getPurchaseDetail(db: DbLike, id: number) {
  const inv = db.get<{ id: number; number: number; version: number; status: 'posted' | 'voided'; replacesPurchaseId: number | null; supplierId: number; supplier: string; supplierInvoiceNo: string | null; date: string; subtotal: number; discount: number; total: number; paid: number; user: string; notes: string | null } | undefined>(sql`
    SELECT pi.id, pi.number, pi.version, pi.status, pi.replaces_purchase_id AS replacesPurchaseId, pi.supplier_id AS supplierId, s.name AS supplier, pi.supplier_invoice_no AS supplierInvoiceNo, pi.date, pi.subtotal, pi.discount, pi.total, pi.paid, u.name AS user, pi.notes
    FROM purchase_invoices pi JOIN suppliers s ON s.id = pi.supplier_id JOIN users u ON u.id = pi.user_id WHERE pi.id = ${id}`);
  if (!inv) throw new BusinessError('فاتورة الشراء غير موجودة', 'purchase.not_found');
  const items = db.all<{ id: number; productId: number; productName: string; unitId: number; unitName: string; factor: number; qty: number; baseQty: number; unitCost: number; isBonus: boolean; total: number; stockCost: number; expiryDate: string | null; batchId: number | null; returnedBase: number }>(sql`
    SELECT it.id, it.product_id AS productId, p.name AS productName, it.unit_id AS unitId, u.name AS unitName, it.factor, it.qty, it.base_qty AS baseQty,
      it.unit_cost AS unitCost, it.unit_cost = 0 AS isBonus, it.total, it.stock_cost AS stockCost, it.expiry_date AS expiryDate, it.batch_id AS batchId,
      COALESCE((SELECT SUM(ri.base_qty) FROM purchase_return_items ri JOIN purchase_returns r ON r.id = ri.return_id WHERE ri.purchase_item_id = it.id AND r.status = 'posted'), 0) AS returnedBase
    FROM purchase_items it JOIN products p ON p.id = it.product_id JOIN product_units u ON u.id = it.unit_id WHERE it.purchase_id = ${id} ORDER BY it.id`);
  // Returns posted before migration 0002 that could not be linked to one line (the same product/unit/batch on
  // several lines) are spread over those lines in line order, each capped at what the line still holds.
  const legacy = db.all<{ productId: number; unitId: number; batchId: number | null; baseQty: number }>(sql`
    SELECT ri.product_id AS productId, ri.unit_id AS unitId, ri.batch_id AS batchId, ri.base_qty AS baseQty
    FROM purchase_return_items ri JOIN purchase_returns r ON r.id = ri.return_id
    WHERE r.purchase_id = ${id} AND r.status = 'posted' AND ri.purchase_item_id IS NULL ORDER BY ri.id`);
  for (const row of legacy) {
    let left = row.baseQty;
    for (const it of items) {
      if (left === 0) break;
      if (it.productId !== row.productId || it.unitId !== row.unitId || it.batchId !== row.batchId) continue;
      const take = Math.min(left, it.baseQty - it.returnedBase);
      it.returnedBase += take;
      left -= take;
    }
  }
  const payments = db.all<{ method: string; currency: string; amount: number; rateMicro: number; ilsAmount: number; reference: string | null }>(sql`
    SELECT m.name AS method, t.currency, t.foreign_amount AS amount, t.exchange_rate_micro AS rateMicro, t.ils_amount AS ilsAmount, t.reference
    FROM cash_transactions t JOIN payment_methods m ON m.id = t.payment_method_id
    WHERE t.doc_type = 'purchase' AND t.doc_id = ${id} AND t.direction = 'out' ORDER BY t.id`);
  const returns = db.all<{ id: number; number: number; status: 'posted' | 'voided'; createdAt: number; total: number }>(sql`
    SELECT id, number, status, created_at AS createdAt, total FROM purchase_returns WHERE purchase_id = ${id} ORDER BY id`);
  const creditNotesList = db.all<{ id: number; number: number; status: 'posted' | 'voided'; date: string; amount: number; stockAdjusted: number; profitEarned: number; reason: string | null }>(sql`
    SELECT id, number, status, date, amount, stock_adjusted AS stockAdjusted, profit_earned AS profitEarned, reason
    FROM credit_notes WHERE purchase_id = ${id} ORDER BY id`);
  const returnsTotal = sum(returns.filter((r) => r.status === 'posted').map((r) => r.total));
  const creditNotesTotal = sum(creditNotesList.filter((c) => c.status === 'posted').map((c) => c.amount));
  const netTotal = Math.max(0, inv.total - returnsTotal - creditNotesTotal);
  const remaining = supplierPurchaseRemainingMap(db, inv.supplierId).get(inv.id)?.remaining ?? 0;
  const paymentStatus: 'paid' | 'partial' | 'credit' | 'returned' | 'voided' =
    inv.status === 'voided' ? 'voided' : netTotal <= 0 ? 'returned' : remaining <= 0 ? 'paid' : remaining < netTotal ? 'partial' : 'credit';
  const supplierPhone = db.get<{ phone: string | null } | undefined>(sql`SELECT phone FROM suppliers WHERE id = ${inv.supplierId}`)?.phone ?? null;
  const editCheck = checkPurchaseEditable(db, inv.id);
  return { ...inv, supplierPhone, items, payments, returns, creditNotes: creditNotesList, returnsTotal, creditNotesTotal, netTotal, remaining, paymentStatus, canEdit: editCheck.ok, editBlockReason: editCheck.ok ? null : editCheck.message };
}

/** FIFO remaining balance per purchase invoice for one supplier (mirrors customerInvoiceRemainingMap). */
export function supplierPurchaseRemainingMap(db: DbLike, supplierId: number): Map<number, { netTotal: Agorot; remaining: Agorot }> {
  const bal = partyBalance(db, 'supplier', supplierId);
  const rows = db.all<{ id: number; total: number; returnsTotal: number; creditNotesTotal: number }>(sql`
    SELECT pi.id, pi.total,
      COALESCE((SELECT SUM(r.total) FROM purchase_returns r WHERE r.purchase_id = pi.id AND r.status = 'posted'), 0) AS returnsTotal,
      COALESCE((SELECT SUM(cn.amount) FROM credit_notes cn WHERE cn.purchase_id = pi.id AND cn.status = 'posted'), 0) AS creditNotesTotal
    FROM purchase_invoices pi
    WHERE pi.supplier_id = ${supplierId} AND pi.status = 'posted'
    ORDER BY pi.date DESC, pi.id DESC`);
  const map = new Map<number, { netTotal: Agorot; remaining: Agorot }>();
  let debtLeft = Math.max(0, bal);
  for (const r of rows) {
    const netTotal = Math.max(0, r.total - r.returnsTotal - r.creditNotesTotal);
    const rem = Math.min(debtLeft, netTotal);
    debtLeft -= rem;
    map.set(r.id, { netTotal, remaining: rem });
  }
  return map;
}

/** Last paid purchase cost per supplier for a product (excludes free/bonus zero-cost lines). Owner only. */
export function getProductLastCosts(db: DbLike, productId: number) {
  const prod = db.select({
    id: products.id,
    name: products.name,
    lastCostAgorot: products.lastCostAgorot,
    lastCostBaseQty: products.lastCostBaseQty,
  }).from(products).where(eq(products.id, productId)).get();
  if (!prod) throw new BusinessError('الصنف غير موجود', 'product.not_found');

  const rows = db.all<{
    supplierId: number;
    supplierName: string;
    purchaseId: number;
    purchaseNumber: number;
    date: string;
    unitId: number;
    unitName: string;
    factor: number;
    unitCost: number;
    stockCost: number;
    baseQty: number;
  }>(sql`
    SELECT pi.supplier_id AS supplierId, s.name AS supplierName, pi.id AS purchaseId, pi.number AS purchaseNumber,
      pi.date, it.unit_id AS unitId, u.name AS unitName, it.factor, it.unit_cost AS unitCost,
      it.stock_cost AS stockCost, it.base_qty AS baseQty
    FROM purchase_items it
    JOIN purchase_invoices pi ON pi.id = it.purchase_id
    JOIN suppliers s ON s.id = pi.supplier_id
    JOIN product_units u ON u.id = it.unit_id
    WHERE it.product_id = ${productId} AND it.unit_cost > 0 AND it.base_qty > 0 AND pi.status = 'posted'
    ORDER BY pi.date DESC, pi.id DESC, it.id DESC`);

  const seen = new Set<number>();
  const bySupplier: {
    supplierId: number;
    supplierName: string;
    purchaseId: number;
    purchaseNumber: number;
    date: string;
    unitId: number;
    unitName: string;
    factor: number;
    unitCost: Agorot;
    baseCostAgorot: Agorot;
  }[] = [];
  for (const r of rows) {
    if (seen.has(r.supplierId)) continue;
    seen.add(r.supplierId);
    bySupplier.push({
      supplierId: r.supplierId,
      supplierName: r.supplierName,
      purchaseId: r.purchaseId,
      purchaseNumber: r.purchaseNumber,
      date: r.date,
      unitId: r.unitId,
      unitName: r.unitName,
      factor: r.factor,
      unitCost: r.unitCost,
      baseCostAgorot: mulDivRound(r.stockCost, 1, r.baseQty),
    });
  }
  return {
    productId: prod.id,
    lastCostAgorot: prod.lastCostAgorot,
    lastCostBaseQty: prod.lastCostBaseQty,
    bySupplier,
  };
}

export type PurchaseDetail = ReturnType<typeof getPurchaseDetail>;

/** مرتجع مشتريات as a document: its lines, value, and whether the supplier refunded money or credited the account. */
export function getPurchaseReturnDetail(db: DbLike, id: number) {
  const r = db.get<{ id: number; number: number; status: 'posted' | 'voided'; voidedAt: number | null; createdAt: number; purchaseId: number | null; purchaseNumber: number | null; supplierId: number; supplier: string; supplierPhone: string | null; total: number; user: string; notes: string | null } | undefined>(sql`
    SELECT r.id, r.number, r.status, r.voided_at AS voidedAt, r.created_at AS createdAt, r.purchase_id AS purchaseId, pi.number AS purchaseNumber, r.supplier_id AS supplierId,
      s.name AS supplier, s.phone AS supplierPhone, r.total, u.name AS user, r.notes
    FROM purchase_returns r JOIN suppliers s ON s.id = r.supplier_id JOIN users u ON u.id = r.user_id
    LEFT JOIN purchase_invoices pi ON pi.id = r.purchase_id WHERE r.id = ${id}`);
  if (!r) throw new BusinessError('مرتجع المشتريات غير موجود', 'purchase_return.not_found');
  const items = db.all<{ productName: string; unitName: string; factor: number; qty: number; unitCost: number; total: number }>(sql`
    SELECT p.name AS productName, u.name AS unitName, ri.factor, ri.qty, ri.unit_cost AS unitCost, ri.total
    FROM purchase_return_items ri JOIN products p ON p.id = ri.product_id JOIN product_units u ON u.id = ri.unit_id
    WHERE ri.return_id = ${id} ORDER BY ri.id`);
  const refund = db.get<{ method: string; ilsAmount: number } | undefined>(sql`
    SELECT m.name AS method, t.ils_amount AS ilsAmount FROM cash_transactions t JOIN payment_methods m ON m.id = t.payment_method_id
    WHERE t.doc_type = 'purchase_return' AND t.doc_id = ${id} AND t.direction = 'in' LIMIT 1`);
  return { ...r, items, refund: refund ? { type: 'cash' as const, method: refund.method, amount: refund.ilsAmount } : { type: 'account' as const } };
}

export type PurchaseReturnDetail = ReturnType<typeof getPurchaseReturnDetail>;

export function listPurchases(db: DbLike, opts: { supplierId?: number; from?: string; to?: string }) {
  const raw = db.all<{ id: number; number: number; version: number; status: 'posted' | 'voided'; supplierId: number; supplier: string; supplierInvoiceNo: string | null; date: string; total: number; paid: number; user: string; returns: number; returnsTotal: number }>(sql`
    SELECT pi.id, pi.number, pi.version, pi.status, pi.supplier_id AS supplierId, s.name AS supplier, pi.supplier_invoice_no AS supplierInvoiceNo, pi.date, pi.total, pi.paid, u.name AS user,
      (SELECT COUNT(*) FROM purchase_returns r WHERE r.purchase_id = pi.id AND r.status = 'posted') AS returns,
      COALESCE((SELECT SUM(r.total) FROM purchase_returns r WHERE r.purchase_id = pi.id AND r.status = 'posted'), 0) AS returnsTotal
    FROM purchase_invoices pi JOIN suppliers s ON s.id = pi.supplier_id JOIN users u ON u.id = pi.user_id
    WHERE (${opts.supplierId ?? null} IS NULL OR pi.supplier_id = ${opts.supplierId ?? null})
      AND pi.date >= ${opts.from ?? '0000-01-01'} AND pi.date <= ${opts.to ?? '9999-12-31'}
    ORDER BY pi.date DESC, pi.id DESC LIMIT 300`);
  const bySupplier = new Map<number, Map<number, { netTotal: Agorot; remaining: Agorot }>>();
  return raw.map((r) => {
    let m = bySupplier.get(r.supplierId);
    if (!m) { m = supplierPurchaseRemainingMap(db, r.supplierId); bySupplier.set(r.supplierId, m); }
    const netTotal = Math.max(0, r.total - r.returnsTotal);
    const remaining = r.status === 'voided' ? 0 : (m.get(r.id)?.remaining ?? 0);
    const paymentStatus: 'paid' | 'partial' | 'credit' | 'returned' | 'voided' =
      r.status === 'voided' ? 'voided' : netTotal <= 0 ? 'returned' : remaining <= 0 ? 'paid' : remaining < netTotal ? 'partial' : 'credit';
    return { ...r, netTotal, remaining, paymentStatus };
  });
}

export interface PurchaseReturnLine {
  /** From a purchase line (returns to that line's batch, valued at its net cost)… */
  purchaseItemId?: number;
  /** …or free: product + unit, valued at the last purchase cost. */
  productId?: number;
  unitId?: number;
  qty: number;
  /** Optional custom unit cost agreed with the supplier; any difference vs stock cost goes to cost_variance. */
  unitCost?: Agorot;
}

/**
 * مرتجع مشتريات (spec §8): goods go back to the supplier. Stock and the batch decrease, the supplier
 * balance decreases by the return value (debit). If the supplier refunds money instead, it enters a box.
 */
export function postPurchaseReturn(
  db: DbLike,
  input: { purchaseId?: number; supplierId: number; lines: PurchaseReturnLine[]; refund: { type: 'account' } | { type: 'cash'; methodId: number }; userId: number; notes?: string },
): { id: number; number: number; total: Agorot } {
  if (input.lines.length === 0) throw new BusinessError('المرتجع فارغ', 'purchase_return.empty');
  return db.transaction((tx) => {
    if (!tx.select().from(suppliers).where(eq(suppliers.id, input.supplierId)).get()) throw new BusinessError('المورد غير موجود', 'supplier.not_found');
    const purchase = input.purchaseId ? getPurchaseDetail(tx, input.purchaseId) : null;
    if (purchase && purchase.supplierId !== input.supplierId) throw new BusinessError('فاتورة الشراء لمورد آخر', 'purchase_return.supplier');
    const session = input.refund.type === 'cash' ? requireOpenSession(tx) : getOpenSession(tx);
    const number = nextNumber(tx, 'purchase_return');
    const returnId = tx.insert(purchaseReturns).values({ number, purchaseId: purchase?.id ?? null, supplierId: input.supplierId, sessionId: session?.id ?? null, userId: input.userId, total: 0, stockValue: 0, notes: input.notes ?? null })
      .returning({ id: purchaseReturns.id }).get().id;
    let total = 0;
    let totalStockValue = 0;
    for (const line of input.lines) {
      if (!Number.isSafeInteger(line.qty) || line.qty <= 0) throw new BusinessError('كمية المرتجع غير صالحة', 'purchase_return.qty');
      let productId: number, unitId: number, factor: number, unitCost: number, stockVal: number, batchId: number | null = null;
      if (line.purchaseItemId) {
        const it = purchase?.items.find((i) => i.id === line.purchaseItemId);
        if (!it) throw new BusinessError('السطر لا يخص فاتورة الشراء', 'purchase_return.line');
        ({ productId, unitId, factor, unitCost, batchId } = it);
        const base = toBaseQty(line.qty, factor);
        if (base > it.baseQty - it.returnedBase) throw new BusinessError(`الكمية أكبر من المتبقي من "${it.productName}" في الفاتورة`, 'purchase_return.too_much');
        // cumulative share: returning a line in parts adds up to its stock cost exactly (1001 for 3 = 334 + 333 + 334)
        stockVal = mulDivRound(it.stockCost, it.returnedBase + base, it.baseQty) - mulDivRound(it.stockCost, it.returnedBase, it.baseQty);
        it.returnedBase += base;
      } else {
        if (!line.productId || !line.unitId) throw new BusinessError('حدد الصنف والوحدة', 'purchase_return.line');
        const unit = loadUnit(tx, line.productId, line.unitId);
        const p = tx.select().from(products).where(eq(products.id, line.productId)).get()!;
        productId = p.id;
        unitId = unit.id;
        factor = unit.factor;
        unitCost = mulDivRound(p.lastCostAgorot, unit.factor, p.lastCostBaseQty);
        stockVal = lineTotal(unitCost, line.qty);
      }
      let supplierVal = stockVal;
      if (line.unitCost !== undefined) {
        assertAgorot(line.unitCost);
        if (line.unitCost < 0) throw new BusinessError('سعر الإرجاع غير صالح', 'purchase_return.price');
        unitCost = line.unitCost;
        supplierVal = lineTotal(line.unitCost, line.qty);
      }
      const baseQty = toBaseQty(line.qty, factor);
      const { allocations } = removeStockAtValue(tx, { productId, baseQty, value: stockVal, supplierValue: supplierVal, refType: 'purchase_return', refId: returnId, userId: input.userId, preferBatchId: batchId });
      tx.insert(purchaseReturnItems).values({
        returnId, productId, unitId, factor, qty: line.qty, baseQty, unitCost, total: supplierVal, stockValue: stockVal,
        batchId: allocations[0]?.batchId ?? batchId, purchaseItemId: line.purchaseItemId ?? null,
      }).run();
      total = sum([total, supplierVal]);
      totalStockValue = sum([totalStockValue, stockVal]);
    }
    tx.update(purchaseReturns).set({ total, stockValue: totalStockValue }).where(eq(purchaseReturns.id, returnId)).run();
    const date = businessDate(tx);
    postLedger(tx, { partyType: 'supplier', partyId: input.supplierId, date, docType: 'purchase_return', docId: returnId, debit: total, description: `مرتجع مشتريات ${number}${purchase ? ` (فاتورة شراء ${purchase.number})` : ''}`, sessionId: session?.id, userId: input.userId });
    if (input.refund.type === 'cash' && total > 0) {
      const payments = resolvePayments(tx, [{ methodId: input.refund.methodId, amount: total }]);
      if (payments[0]!.currency !== 'ILS') throw new BusinessError('استرداد المرتجع يكون بالشيكل', 'purchase_return.currency');
      postLedger(tx, { partyType: 'supplier', partyId: input.supplierId, date, docType: 'purchase_return_refund', docId: returnId, credit: total, description: `استرداد مبلغ مرتجع مشتريات ${number}`, sessionId: session!.id, userId: input.userId });
      recordCash(tx, { sessionId: session!.id, direction: 'in', docType: 'purchase_return', docId: returnId, userId: input.userId, payments });
    }
    return { id: returnId, number, total };
  });
}

/** Owner-only: cancel a posted purchase return, putting goods back into stock and reversing supplier ledger & cash. */
export function voidPurchaseReturn(
  db: DbLike,
  input: { returnId: number; userId: number; reason?: string; allowNegativeBox?: boolean },
): { id: number; number: number } {
  return db.transaction((tx) => {
    const ret = tx.select().from(purchaseReturns).where(eq(purchaseReturns.id, input.returnId)).get();
    if (!ret) throw new BusinessError('مرتجع المشتريات غير موجود', 'purchase_return.not_found');
    if (ret.status === 'voided') throw new BusinessError('مرتجع المشتريات ملغى مسبقاً', 'purchase_return.already_voided');

    const items = tx.select().from(purchaseReturnItems).where(eq(purchaseReturnItems.returnId, ret.id)).all();
    const origCash = tx.all<{ paymentMethodId: number; foreignAmount: number; ilsAmount: number; reference: string | null }>(sql`
      SELECT payment_method_id AS paymentMethodId, foreign_amount AS foreignAmount, ils_amount AS ilsAmount, reference
      FROM cash_transactions WHERE doc_type = 'purchase_return' AND doc_id = ${ret.id} AND direction = 'in'`);

    const session = origCash.length > 0 ? requireOpenSession(tx) : getOpenSession(tx);
    const refundPayments = origCash.length > 0
      ? resolvePayments(tx, origCash.map((c) => ({ methodId: c.paymentMethodId, amount: c.foreignAmount, reference: c.reference ?? undefined })))
      : [];
    if (refundPayments.length > 0) {
      negativeBoxActions(tx, { sessionId: session!.id, userId: input.userId, payments: refundPayments, allowNegativeBox: input.allowNegativeBox, docType: 'purchase_return_void' });
    }

    for (const it of items) {
      restorePurchaseReturnStock(tx, {
        productId: it.productId, baseQty: it.baseQty, stockValue: it.stockValue, supplierValue: it.total,
        batchId: it.batchId, refId: ret.id, userId: input.userId,
      });
    }

    const date = businessDate(tx);
    const reasonSuffix = input.reason?.trim() ? ` — ${input.reason.trim()}` : '';
    postLedger(tx, {
      partyType: 'supplier', partyId: ret.supplierId, date, docType: 'purchase_return_void', docId: ret.id,
      credit: ret.total, description: `إلغاء مرتجع مشتريات ${ret.number}${reasonSuffix}`, sessionId: session?.id, userId: input.userId,
    });
    if (refundPayments.length > 0) {
      const cashTotal = sum(refundPayments.map((p) => p.ilsAmount));
      postLedger(tx, {
        partyType: 'supplier', partyId: ret.supplierId, date, docType: 'purchase_return_refund_void', docId: ret.id,
        debit: cashTotal, description: `عكس استرداد مرتجع مشتريات ${ret.number}`, sessionId: session!.id, userId: input.userId,
      });
      recordCash(tx, { sessionId: session!.id, direction: 'out', docType: 'purchase_return_void', docId: ret.id, userId: input.userId, payments: refundPayments });
    }

    tx.update(purchaseReturns).set({ status: 'voided', voidedAt: Date.now(), voidedBy: input.userId }).where(eq(purchaseReturns.id, ret.id)).run();
    tx.insert(auditLog).values({
      userId: input.userId, action: 'purchase_return.void', entity: 'purchase_return', entityId: ret.id,
      after: { number: ret.number, total: ret.total, reason: input.reason?.trim() || null },
    }).run();
    return { id: ret.id, number: ret.number };
  });
}

export interface SuggestedPurchaseDraft {
  supplierId: number;
  supplierName: string;
  lines: {
    productId: number;
    name: string;
    code: string;
    unitId: number;
    unitName: string;
    factor: number;
    suggestedQty: number;
    lastCostAgorot: number;
    stockQty: number;
    minStockBase: number;
  }[];
}

export function getSuggestedPurchaseDraft(db: DbLike, supplierId: number): SuggestedPurchaseDraft {
  const supplier = db.select().from(suppliers).where(eq(suppliers.id, supplierId)).get();
  if (!supplier) throw new BusinessError('المورد غير موجود', 'supplier.not_found');

  const raw = db.all<{
    id: number; code: string; name: string; stockQty: number; minStockBase: number;
    lastCostAgorot: number | null; lastCostBaseQty: number | null;
  }>(sql`
    SELECT p.id, p.code, p.name, p.stock_qty stockQty, p.min_stock_base minStockBase,
      p.last_cost_agorot lastCostAgorot, p.last_cost_base_qty lastCostBaseQty
    FROM products p
    WHERE p.active = 1 AND p.min_stock_base > 0 AND p.stock_qty <= p.min_stock_base
      AND (
        SELECT pi.supplier_id FROM purchase_items pit JOIN purchase_invoices pi ON pi.id=pit.purchase_id
        WHERE pit.product_id=p.id AND pi.status='posted' ORDER BY pi.date DESC, pi.id DESC LIMIT 1
      ) = ${supplierId}
    ORDER BY p.name
  `);

  const lines = raw.map((p) => {
    const units = db.all<{ id: number; name: string; factor: number; isDefaultPurchase: boolean }>(
      sql`SELECT id, name, factor, is_default_purchase isDefaultPurchase FROM product_units WHERE product_id=${p.id} AND active=1`
    );
    const unit = units.find((u) => u.isDefaultPurchase) ?? [...units].sort((a, b) => b.factor - a.factor)[0]!;
    const neededBase = Math.max(0, p.minStockBase - p.stockQty);
    const suggestedQty = Math.max(1, Math.ceil(neededBase / (unit?.factor || 1)));
    const baseCost = (p.lastCostAgorot && p.lastCostBaseQty)
      ? Math.round(p.lastCostAgorot / p.lastCostBaseQty)
      : 0;
    const lastCostAgorot = baseCost * (unit?.factor || 1);

    return {
      productId: p.id,
      name: p.name,
      code: p.code,
      unitId: unit.id,
      unitName: unit.name,
      factor: unit.factor,
      suggestedQty,
      lastCostAgorot,
      stockQty: p.stockQty,
      minStockBase: p.minStockBase,
    };
  });

  return {
    supplierId,
    supplierName: supplier.name,
    lines,
  };
}

// ---------------------------------------------------------------- unsaved purchase form (crash safety)

/** What the purchase screen is typing, saved as-is so an unposted invoice survives a tab switch or crash. */
export interface PurchaseFormDraft {
  supplierId: string;
  invoiceNo: string;
  date: string;
  discount: string;
  lines: { productId: number; unitId: number; qty: string; cost: string; isBonus: boolean; expiry: string }[];
}

const draftKey = (userId: number) => `purchase.form_draft.${userId}`;

export function getPurchaseFormDraft(db: DbLike, userId: number): (PurchaseFormDraft & { savedAt: number }) | null {
  const row = db.select().from(settings).where(eq(settings.key, draftKey(userId))).get();
  if (!row || !row.value || typeof row.value !== 'object') return null;
  return { ...(row.value as PurchaseFormDraft), savedAt: row.updatedAt };
}

export function savePurchaseFormDraft(db: DbLike, userId: number, draft: PurchaseFormDraft) {
  const now = Date.now();
  if (draft.lines.length === 0 && !draft.supplierId && !draft.invoiceNo && !draft.discount) {
    clearPurchaseFormDraft(db, userId);
    return;
  }
  db.insert(settings).values({ key: draftKey(userId), value: draft, updatedAt: now })
    .onConflictDoUpdate({ target: settings.key, set: { value: draft, updatedAt: now } }).run();
}

export function clearPurchaseFormDraft(db: DbLike, userId: number) {
  db.delete(settings).where(eq(settings.key, draftKey(userId))).run();
}
