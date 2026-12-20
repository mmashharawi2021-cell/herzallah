import { and, eq, sql } from 'drizzle-orm';
import type { Currency } from '@herzallah/shared';
import { auditLog, cashTransactions, clearingVouchers, expenses, partyTransfers, paymentMethods, vouchers } from '../db/schema';
import { businessDate, negativeBoxActions, recordCash, requireOpenSession, type ResolvedPayment } from './cash';
import { BusinessError, type DbLike } from './context';
import { postLedger } from './ledger';

/**
 * Cancelling a posted voucher / clearing / expense (owner only, enforced at the route). Nothing is deleted:
 * reversing ledger and cash rows are posted in today's open day (so the day being closed reconciles), the
 * document keeps its number with status 'voided', and the cancellation is written to the audit log.
 */

/** The document's own cash rows, replayed in the opposite direction at the original currency and rate. */
function reverseCash(db: DbLike, input: { docType: string; docId: number; voidType: string; sessionId: number; userId: number; allowNegativeBox?: boolean }) {
  const rows = db.select({
    methodId: cashTransactions.paymentMethodId, direction: cashTransactions.direction, currency: cashTransactions.currency,
    amount: cashTransactions.foreignAmount, rateMicro: cashTransactions.exchangeRateMicro, ilsAmount: cashTransactions.ilsAmount,
    reference: cashTransactions.reference, kind: paymentMethods.kind,
  }).from(cashTransactions).innerJoin(paymentMethods, eq(paymentMethods.id, cashTransactions.paymentMethodId))
    .where(and(eq(cashTransactions.docType, input.docType), eq(cashTransactions.docId, input.docId))).all();
  for (const direction of ['in', 'out'] as const) {
    const payments = rows.filter((r) => r.direction === direction).map((r): ResolvedPayment => ({
      methodId: r.methodId, amount: r.amount, rateMicro: r.rateMicro, ilsAmount: r.ilsAmount, currency: r.currency as Currency,
      kind: r.kind as 'cash' | 'electronic', reference: r.reference ?? undefined,
    }));
    if (payments.length) {
      // money that came in (a receipt) goes back out: the box must hold it, or the owner confirms (cash.box_short)
      if (direction === 'in') negativeBoxActions(db, { sessionId: input.sessionId, userId: input.userId, payments, allowNegativeBox: input.allowNegativeBox, docType: input.voidType });
      recordCash(db, { sessionId: input.sessionId, direction: direction === 'in' ? 'out' : 'in', docType: input.voidType, docId: input.docId, userId: input.userId, payments });
    }
  }
  return rows;
}

const reasonText = (reason?: string) => reason?.trim() || null;

/** إلغاء سند قبض / سند صرف: the party balance and the boxes return to what they were before the voucher. */
export function voidVoucher(db: DbLike, input: { voucherId: number; userId: number; reason?: string; allowNegativeBox?: boolean }) {
  return db.transaction((tx) => {
    const v = tx.select().from(vouchers).where(eq(vouchers.id, input.voucherId)).get();
    if (!v) throw new BusinessError('السند غير موجود', 'voucher.not_found');
    if (v.status !== 'posted') throw new BusinessError('السند ملغى مسبقاً', 'voucher.not_posted');
    const session = requireOpenSession(tx);
    const voidType = `${v.type}_void`;
    reverseCash(tx, { docType: v.type, docId: v.id, voidType, sessionId: session.id, userId: input.userId, allowNegativeBox: input.allowNegativeBox });
    if (v.partyType && v.partyId) {
      // receipt credited the customer → debit it back; supplier payment debited the supplier → credit it back
      postLedger(tx, {
        partyType: v.partyType, partyId: v.partyId, date: session.businessDate, docType: voidType, docId: v.id,
        ...(v.type === 'receipt' ? { debit: v.amountIls } : { credit: v.amountIls }),
        description: `إلغاء ${v.type === 'receipt' ? 'سند قبض' : 'سند صرف'} ${v.number}`, sessionId: session.id, userId: input.userId,
      });
      if (v.discount > 0) {
        postLedger(tx, {
          partyType: v.partyType, partyId: v.partyId, date: session.businessDate, docType: 'settlement_discount_void', docId: v.id,
          ...(v.type === 'receipt' ? { debit: v.discount } : { credit: v.discount }),
          description: `إلغاء خصم تسوية — ${v.type === 'receipt' ? 'سند قبض' : 'سند صرف'} ${v.number}`, sessionId: session.id, userId: input.userId,
        });
      }
    }
    tx.update(vouchers).set({ status: 'voided' }).where(eq(vouchers.id, v.id)).run();
    tx.insert(auditLog).values({
      userId: input.userId, sessionId: session.id, action: 'voucher.void', entity: 'voucher', entityId: v.id,
      before: { status: 'posted' }, after: { type: v.type, number: v.number, amountIls: v.amountIls, reason: reasonText(input.reason) },
    }).run();
    return { id: v.id, number: v.number };
  });
}

/** إلغاء سند مقاصة: both ledger legs are reversed; still no box is touched. */
export function voidClearing(db: DbLike, input: { clearingId: number; userId: number; reason?: string }) {
  return db.transaction((tx) => {
    const c = tx.select().from(clearingVouchers).where(eq(clearingVouchers.id, input.clearingId)).get();
    if (!c) throw new BusinessError('سند المقاصة غير موجود', 'clearing.not_found');
    if (c.status !== 'posted') throw new BusinessError('سند المقاصة ملغى مسبقاً', 'clearing.not_posted');
    const sessionId = tx.get<{ id: number } | undefined>(sql`SELECT id FROM cash_sessions WHERE status = 'open'`)?.id ?? null;
    const date = businessDate(tx);
    const description = `إلغاء سند مقاصة ${c.number}`;
    postLedger(tx, { partyType: 'customer', partyId: c.customerId, date, docType: 'clearing_void', docId: c.id, debit: c.amount, description, sessionId, userId: input.userId });
    postLedger(tx, { partyType: 'supplier', partyId: c.supplierId, date, docType: 'clearing_void', docId: c.id, credit: c.amount, description, sessionId, userId: input.userId });
    tx.update(clearingVouchers).set({ status: 'voided' }).where(eq(clearingVouchers.id, c.id)).run();
    tx.insert(auditLog).values({
      userId: input.userId, sessionId, action: 'clearing.void', entity: 'clearing_voucher', entityId: c.id,
      before: { status: 'posted' }, after: { number: c.number, amount: c.amount, reason: reasonText(input.reason) },
    }).run();
    return { id: c.id, number: c.number };
  });
}

/** إلغاء سند تحويل رصيد بين حسابين: قيدان عكسيان في الأستاذ بلا مساس بأي صندوق. */
export function voidPartyTransfer(db: DbLike, input: { transferId: number; userId: number; reason?: string }) {
  return db.transaction((tx) => {
    const t = tx.select().from(partyTransfers).where(eq(partyTransfers.id, input.transferId)).get();
    if (!t) throw new BusinessError('سند التحويل غير موجود', 'transfer.not_found');
    if (t.status !== 'posted') throw new BusinessError('سند التحويل ملغى مسبقاً', 'transfer.not_posted');
    const sessionId = tx.get<{ id: number } | undefined>(sql`SELECT id FROM cash_sessions WHERE status = 'open'`)?.id ?? null;
    const date = businessDate(tx);
    const desc = `إلغاء سند تحويل رصيد ${t.number}${reasonText(input.reason) ? ` — ${reasonText(input.reason)}` : ''}`;
    if (t.partyType === 'customer') {
      postLedger(tx, { partyType: 'customer', partyId: t.fromPartyId, date, docType: 'transfer_void', docId: t.id, debit: t.amount, description: desc, sessionId, userId: input.userId });
      postLedger(tx, { partyType: 'customer', partyId: t.toPartyId, date, docType: 'transfer_void', docId: t.id, credit: t.amount, description: desc, sessionId, userId: input.userId });
    } else {
      postLedger(tx, { partyType: 'supplier', partyId: t.fromPartyId, date, docType: 'transfer_void', docId: t.id, credit: t.amount, description: desc, sessionId, userId: input.userId });
      postLedger(tx, { partyType: 'supplier', partyId: t.toPartyId, date, docType: 'transfer_void', docId: t.id, debit: t.amount, description: desc, sessionId, userId: input.userId });
    }
    tx.update(partyTransfers).set({ status: 'voided', voidedAt: Date.now(), voidedBy: input.userId }).where(eq(partyTransfers.id, t.id)).run();
    tx.insert(auditLog).values({
      userId: input.userId, sessionId, action: 'party_transfer.void', entity: 'party_transfer', entityId: t.id,
      before: { status: 'posted' }, after: { number: t.number, partyType: t.partyType, amount: t.amount, reason: reasonText(input.reason) },
    }).run();
    return { id: t.id, number: t.number };
  });
}

/** إلغاء مصروف: the money goes back into the box it left; P&L and the dashboard stop counting it. */
export function voidExpense(db: DbLike, input: { expenseId: number; userId: number; reason?: string }) {
  return db.transaction((tx) => {
    const e = tx.select().from(expenses).where(eq(expenses.id, input.expenseId)).get();
    if (!e) throw new BusinessError('المصروف غير موجود', 'expense.not_found');
    if (e.status !== 'posted') throw new BusinessError('المصروف ملغى مسبقاً', 'expense.not_posted');
    const session = requireOpenSession(tx);
    reverseCash(tx, { docType: 'expense', docId: e.id, voidType: 'expense_void', sessionId: session.id, userId: input.userId });
    tx.update(expenses).set({ status: 'voided' }).where(eq(expenses.id, e.id)).run();
    tx.insert(auditLog).values({
      userId: input.userId, sessionId: session.id, action: 'expense.void', entity: 'expense', entityId: e.id,
      before: { status: 'posted' }, after: { number: e.number, amount: e.amount, reason: reasonText(input.reason) },
    }).run();
    return { id: e.id, number: e.number };
  });
}
