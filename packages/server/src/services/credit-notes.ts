import { allocate, assertAgorot, mulDivRound, sum, type Agorot } from '@herzallah/shared';
import { eq, sql } from 'drizzle-orm';
import {
  auditLog, batches, creditNotes, customers, products, purchaseInvoices, salesInvoices, stockMovements, suppliers,
} from '../db/schema';
import { businessDate, getOpenSession } from './cash';
import { BusinessError, type DbLike } from './context';
import { postLedger } from './ledger';
import { assertDocTime, currentTimeHHMM } from './posting-date';
import { getPurchaseDetail } from './purchases';
import { nextNumber } from './sequences';

/**
 * إشعار خصم لاحق على فاتورة مبيعات (v1.6.0, Decision D4 — للمالك فقط).
 * يخفض رصيد العميل ويُسجّل كخصم مسموح به في الأرباح والخسائر دون مساس بالصندوق أو المخزون.
 */
export function postSaleCreditNote(
  db: DbLike,
  input: { invoiceId: number; amount: Agorot; reason?: string; docAt?: string; userId: number },
): { id: number; number: number; amount: Agorot } {
  assertAgorot(input.amount);
  if (input.amount <= 0) throw new BusinessError('قيمة الخصم يجب أن تكون أكبر من صفر', 'credit_note.amount');
  const docAt = input.docAt ? assertDocTime(input.docAt) : currentTimeHHMM();

  return db.transaction((tx) => {
    const inv = tx.select().from(salesInvoices).where(eq(salesInvoices.id, input.invoiceId)).get();
    if (!inv) throw new BusinessError('فاتورة المبيعات غير موجودة', 'sale.not_found');
    if (inv.status !== 'posted') throw new BusinessError('لا يمكن إضافة خصم لاحق على فاتورة ملغاة', 'credit_note.not_posted');
    const cust = tx.select().from(customers).where(eq(customers.id, inv.customerId)).get();
    if (!cust) throw new BusinessError('العميل غير موجود', 'customer.not_found');
    if (cust.isWalkIn) throw new BusinessError('الخصم اللاحق متاح لعملاء الحسابات فقط', 'credit_note.walk_in');

    const returnsTotal = tx.get<{ v: number }>(sql`
      SELECT COALESCE(SUM(total), 0) AS v FROM sales_returns WHERE invoice_id = ${inv.id} AND status = 'posted'`).v;
    const prevNotes = tx.get<{ v: number }>(sql`
      SELECT COALESCE(SUM(amount), 0) AS v FROM credit_notes WHERE invoice_id = ${inv.id} AND status = 'posted'`).v;
    const maxAllowed = Math.max(0, inv.total - returnsTotal - prevNotes);
    if (input.amount > maxAllowed) {
      throw new BusinessError('قيمة الخصم اللاحق تتجاوز صافي الفاتورة المتبقي', 'credit_note.exceeds_invoice');
    }

    const session = getOpenSession(tx);
    const date = businessDate(tx);
    const number = nextNumber(tx, 'credit_note');
    const reason = input.reason?.trim() || null;

    const id = tx.insert(creditNotes).values({
      number, kind: 'sale', invoiceId: inv.id, purchaseId: null,
      partyType: 'customer', partyId: inv.customerId,
      amount: input.amount, stockAdjusted: 0, profitEarned: 0,
      date, docAt, reason, status: 'posted',
      sessionId: session?.id ?? null, userId: input.userId,
    }).returning({ id: creditNotes.id }).get().id;

    postLedger(tx, {
      partyType: 'customer', partyId: inv.customerId, date, docType: 'credit_note', docId: id,
      credit: input.amount,
      description: `خصم لاحق على فاتورة مبيعات ${inv.number}${reason ? ` — ${reason}` : ''}`,
      sessionId: session?.id, userId: input.userId,
    });

    tx.insert(auditLog).values({
      userId: input.userId, sessionId: session?.id ?? null,
      action: 'credit_note.sale', entity: 'credit_note', entityId: id,
      after: { number, invoiceId: inv.id, invoiceNumber: inv.number, amount: input.amount, reason },
    }).run();

    return { id, number, amount: input.amount };
  });
}

/**
 * إشعار خصم لاحق على فاتورة شراء (v1.6.0, Decision D4 — للمالك فقط).
 * يوزع الخصم نسبياً على سطور الفاتورة:
 * - حصة البضاعة التي ما زالت بالمخزن تخفض قيمة المخزون عبر حركة cost_adjust (كمية 0) فينخفض متوسط التكلفة.
 * - حصة البضاعة التي تم بيعها تُسجّل ربح «خصم مكتسب» (profitEarned) في الأرباح والخسائر.
 */
export function postPurchaseCreditNote(
  db: DbLike,
  input: { purchaseId: number; amount: Agorot; reason?: string; docAt?: string; userId: number },
): { id: number; number: number; amount: Agorot; stockAdjusted: Agorot; profitEarned: Agorot } {
  assertAgorot(input.amount);
  if (input.amount <= 0) throw new BusinessError('قيمة الخصم يجب أن تكون أكبر من صفر', 'credit_note.amount');
  const docAt = input.docAt ? assertDocTime(input.docAt) : currentTimeHHMM();

  return db.transaction((tx) => {
    const pRow = tx.select().from(purchaseInvoices).where(eq(purchaseInvoices.id, input.purchaseId)).get();
    if (!pRow) throw new BusinessError('فاتورة الشراء غير موجودة', 'purchase.not_found');
    if (pRow.status !== 'posted') throw new BusinessError('لا يمكن إضافة خصم لاحق على فاتورة شراء ملغاة', 'credit_note.not_posted');
    const detail = getPurchaseDetail(tx, input.purchaseId);
    const prevNotes = tx.get<{ v: number }>(sql`
      SELECT COALESCE(SUM(amount), 0) AS v FROM credit_notes WHERE purchase_id = ${pRow.id} AND status = 'posted'`).v;
    const maxAllowed = Math.max(0, detail.netTotal - prevNotes);
    if (input.amount > maxAllowed) {
      throw new BusinessError('قيمة الخصم اللاحق تتجاوز صافي فاتورة الشراء المتبقي', 'credit_note.exceeds_purchase');
    }

    const session = getOpenSession(tx);
    const date = businessDate(tx);
    const number = nextNumber(tx, 'credit_note');
    const reason = input.reason?.trim() || null;

    const id = tx.insert(creditNotes).values({
      number, kind: 'purchase', invoiceId: null, purchaseId: pRow.id,
      partyType: 'supplier', partyId: pRow.supplierId,
      amount: input.amount, stockAdjusted: 0, profitEarned: 0,
      date, docAt, reason, status: 'posted',
      sessionId: session?.id ?? null, userId: input.userId,
    }).returning({ id: creditNotes.id }).get().id;

    // Allocate proportionally across purchase items by stockCost (bonus lines have stockCost = 0 → get 0)
    const weights = detail.items.map((it) => Math.max(0, it.stockCost));
    const totalWeight = sum(weights);
    const shares = totalWeight > 0 ? allocate(input.amount, weights) : detail.items.map(() => 0);

    let totalStockAdjusted = 0;
    let totalProfitEarned = 0;

    if (totalWeight === 0) {
      totalProfitEarned = input.amount;
    } else {
      for (let idx = 0; idx < detail.items.length; idx++) {
        const it = detail.items[idx]!;
        const lineDisc = shares[idx]!;
        if (lineDisc <= 0) continue;

        const origActiveBase = Math.max(0, it.baseQty - it.returnedBase);
        const prod = tx.select().from(products).where(eq(products.id, it.productId)).get()!;
        let inStockBase = 0;
        if (origActiveBase > 0 && prod.stockQty > 0) {
          if (it.batchId) {
            const b = tx.select().from(batches).where(eq(batches.id, it.batchId)).get();
            const batchRem = b ? b.qtyRemaining : 0;
            inStockBase = Math.min(origActiveBase, batchRem, prod.stockQty);
          } else {
            inStockBase = Math.min(origActiveBase, prod.stockQty);
          }
        }

        let inStockDisc = origActiveBase > 0 ? mulDivRound(lineDisc, inStockBase, origActiveBase) : 0;
        // Never allow product stockValue to go negative
        if (inStockDisc > prod.stockValue) inStockDisc = Math.max(0, prod.stockValue);
        const soldDisc = lineDisc - inStockDisc;

        if (inStockDisc > 0) {
          const newVal = prod.stockValue - inStockDisc;
          tx.insert(stockMovements).values({
            productId: prod.id, type: 'cost_adjust', refType: 'credit_note', refId: id,
            qtyBase: 0, value: -inStockDisc, qtyAfter: prod.stockQty, valueAfter: newVal, userId: input.userId,
          }).run();
          tx.update(products).set({ stockValue: newVal }).where(eq(products.id, prod.id)).run();
        }
        totalStockAdjusted = sum([totalStockAdjusted, inStockDisc]);
        totalProfitEarned = sum([totalProfitEarned, soldDisc]);
      }
    }

    tx.update(creditNotes).set({ stockAdjusted: totalStockAdjusted, profitEarned: totalProfitEarned })
      .where(eq(creditNotes.id, id)).run();

    postLedger(tx, {
      partyType: 'supplier', partyId: pRow.supplierId, date, docType: 'credit_note', docId: id,
      debit: input.amount,
      description: `خصم لاحق على فاتورة شراء ${pRow.number}${reason ? ` — ${reason}` : ''}`,
      sessionId: session?.id, userId: input.userId,
    });

    tx.insert(auditLog).values({
      userId: input.userId, sessionId: session?.id ?? null,
      action: 'credit_note.purchase', entity: 'credit_note', entityId: id,
      after: {
        number, purchaseId: pRow.id, purchaseNumber: pRow.number,
        amount: input.amount, stockAdjusted: totalStockAdjusted, profitEarned: totalProfitEarned, reason,
      },
    }).run();

    return { id, number, amount: input.amount, stockAdjusted: totalStockAdjusted, profitEarned: totalProfitEarned };
  });
}

/** Owner-only: cancel a posted credit note, reversing ledger and (for purchases) stock cost_adjust movements. */
export function voidCreditNote(
  db: DbLike,
  input: { id: number; userId: number; reason?: string },
): { id: number; number: number } {
  return db.transaction((tx) => {
    const cn = tx.select().from(creditNotes).where(eq(creditNotes.id, input.id)).get();
    if (!cn) throw new BusinessError('إشعار الخصم غير موجود', 'credit_note.not_found');
    if (cn.status === 'voided') throw new BusinessError('إشعار الخصم ملغى مسبقاً', 'credit_note.already_voided');

    const session = getOpenSession(tx);
    const date = businessDate(tx);
    const reasonSuffix = input.reason?.trim() ? ` — ${input.reason.trim()}` : '';

    if (cn.kind === 'sale') {
      postLedger(tx, {
        partyType: 'customer', partyId: cn.partyId, date, docType: 'credit_note_void', docId: cn.id,
        debit: cn.amount, description: `إلغاء إشعار خصم لاحق ${cn.number}${reasonSuffix}`,
        sessionId: session?.id, userId: input.userId,
      });
    } else {
      // Reverse every cost_adjust movement created by this purchase credit note
      const movs = tx.select().from(stockMovements)
        .where(sql`ref_type = 'credit_note' AND ref_id = ${cn.id} AND type = 'cost_adjust'`).all();
      for (const m of movs) {
        const prod = tx.select().from(products).where(eq(products.id, m.productId)).get()!;
        const restoreVal = -m.value; // m.value is negative
        const newVal = prod.stockValue + restoreVal;
        tx.insert(stockMovements).values({
          productId: prod.id, type: 'cost_adjust', refType: 'credit_note_void', refId: cn.id,
          qtyBase: 0, value: restoreVal, qtyAfter: prod.stockQty, valueAfter: newVal, userId: input.userId,
        }).run();
        tx.update(products).set({ stockValue: newVal }).where(eq(products.id, prod.id)).run();
      }
      postLedger(tx, {
        partyType: 'supplier', partyId: cn.partyId, date, docType: 'credit_note_void', docId: cn.id,
        credit: cn.amount, description: `إلغاء إشعار خصم لاحق ${cn.number}${reasonSuffix}`,
        sessionId: session?.id, userId: input.userId,
      });
    }

    tx.update(creditNotes).set({ status: 'voided', voidedAt: Date.now(), voidedBy: input.userId })
      .where(eq(creditNotes.id, cn.id)).run();
    tx.insert(auditLog).values({
      userId: input.userId, sessionId: session?.id ?? null,
      action: 'credit_note.void', entity: 'credit_note', entityId: cn.id,
      after: { number: cn.number, kind: cn.kind, amount: cn.amount, reason: input.reason?.trim() || null },
    }).run();

    return { id: cn.id, number: cn.number };
  });
}

export function getCreditNoteDetail(db: DbLike, id: number) {
  const row = db.get<{
    id: number; number: number; kind: 'sale' | 'purchase';
    invoiceId: number | null; invoiceNumber: number | null;
    purchaseId: number | null; purchaseNumber: number | null;
    partyType: 'customer' | 'supplier'; partyId: number; partyName: string;
    amount: number; stockAdjusted: number; profitEarned: number;
    date: string; docAt: string | null; reason: string | null;
    status: 'posted' | 'voided'; createdAt: number; user: string;
  } | undefined>(sql`
    SELECT cn.id, cn.number, cn.kind, cn.invoice_id AS invoiceId, si.number AS invoiceNumber,
      cn.purchase_id AS purchaseId, pi.number AS purchaseNumber,
      cn.party_type AS partyType, cn.party_id AS partyId,
      CASE WHEN cn.party_type = 'customer' THEN (SELECT name FROM customers WHERE id = cn.party_id)
           ELSE (SELECT name FROM suppliers WHERE id = cn.party_id) END AS partyName,
      cn.amount, cn.stock_adjusted AS stockAdjusted, cn.profit_earned AS profitEarned,
      cn.date, cn.doc_at AS docAt, cn.reason, cn.status, cn.created_at AS createdAt, u.name AS user
    FROM credit_notes cn
    JOIN users u ON u.id = cn.user_id
    LEFT JOIN sales_invoices si ON si.id = cn.invoice_id
    LEFT JOIN purchase_invoices pi ON pi.id = cn.purchase_id
    WHERE cn.id = ${id}`);
  if (!row) throw new BusinessError('إشعار الخصم غير موجود', 'credit_note.not_found');
  return row;
}
