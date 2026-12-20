import { eq, sql } from 'drizzle-orm';
import { sum, type Agorot, type Currency } from '@herzallah/shared';
import { auditLog, clearingVouchers, customers, expenseCategories, expenses, suppliers, vouchers } from '../db/schema';
import { auditApprovals, authorize } from './authz';
import { businessDate, fxOverrideActions, getOpenSession, negativeBoxActions, recordCash, requireOpenSession, resolvePayments, type PaymentInput } from './cash';
import { BusinessError, type DbLike } from './context';
import { partyBalance, postLedger } from './ledger';
import { assertPostingDate } from './posting-date';
import { nextNumber } from './sequences';

/** سند قبض from a customer (spec §10). Credits the customer ledger with the ILS equivalent. */
export function postReceipt(
  db: DbLike,
  input: { customerId: number; payments: PaymentInput[]; userId: number; date?: string; notes?: string; ownerPin?: string },
): { id: number; number: number; amountIls: Agorot } {
  return db.transaction((tx) => {
    const session = requireOpenSession(tx);
    if (!tx.select().from(customers).where(eq(customers.id, input.customerId)).get()) {
      throw new BusinessError('العميل غير موجود', 'customer.not_found');
    }
    const payments = resolvePayments(tx, input.payments);
    const amountIls = sum(payments.map((p) => p.ilsAmount));
    if (amountIls <= 0) throw new BusinessError('مبلغ السند يجب أن يكون أكبر من صفر', 'voucher.amount');
    const approval = authorize(tx, { userId: input.userId, needed: fxOverrideActions(payments), ownerPin: input.ownerPin });
    const date = input.date ?? session.businessDate;
    const number = nextNumber(tx, 'receipt');
    const id = tx
      .insert(vouchers)
      .values({ type: 'receipt', number, partyType: 'customer', partyId: input.customerId, date, amountIls, sessionId: session.id, userId: input.userId, notes: input.notes ?? null })
      .returning({ id: vouchers.id })
      .get().id;
    postLedger(tx, {
      partyType: 'customer', partyId: input.customerId, date, docType: 'receipt', docId: id, credit: amountIls,
      description: `سند قبض ${number}`, sessionId: session.id, userId: input.userId,
    });
    recordCash(tx, { sessionId: session.id, direction: 'in', docType: 'receipt', docId: id, userId: input.userId, payments });
    if (approval.approvedBy !== null) {
      auditApprovals(tx, { userId: input.userId, approvedBy: approval.approvedBy, actions: approval.approvedActions, sessionId: session.id, entity: 'voucher', entityId: id, details: { number, amountIls } });
    }
    return { id, number, amountIls };
  });
}

/** سند صرف to a supplier. Debits the supplier ledger (shop owes less). */
export function postSupplierPayment(
  db: DbLike,
  input: { supplierId: number; payments: PaymentInput[]; userId: number; date?: string; notes?: string; allowNegativeBox?: boolean; ownerPin?: string },
): { id: number; number: number; amountIls: Agorot } {
  return db.transaction((tx) => {
    const session = requireOpenSession(tx);
    const supplier = tx.select().from(suppliers).where(eq(suppliers.id, input.supplierId)).get();
    if (!supplier) {
      throw new BusinessError('المورد غير موجود', 'supplier.not_found');
    }
    const balanceBefore = partyBalance(tx, 'supplier', input.supplierId);
    const payments = resolvePayments(tx, input.payments);
    const amountIls = sum(payments.map((p) => p.ilsAmount));
    if (amountIls <= 0) throw new BusinessError('مبلغ السند يجب أن يكون أكبر من صفر', 'voucher.amount');
    authorize(tx, {
      userId: input.userId, ownerPin: input.ownerPin,
      needed: negativeBoxActions(tx, { sessionId: session.id, userId: input.userId, payments, allowNegativeBox: input.allowNegativeBox, docType: 'payment' }),
    });
    const date = input.date ?? session.businessDate;
    const number = nextNumber(tx, 'payment');
    const id = tx
      .insert(vouchers)
      .values({ type: 'payment', number, partyType: 'supplier', partyId: input.supplierId, date, amountIls, sessionId: session.id, userId: input.userId, notes: input.notes ?? null })
      .returning({ id: vouchers.id })
      .get().id;
    postLedger(tx, {
      partyType: 'supplier', partyId: input.supplierId, date, docType: 'payment', docId: id, debit: amountIls,
      description: `سند صرف ${number}`, sessionId: session.id, userId: input.userId,
    });
    recordCash(tx, { sessionId: session.id, direction: 'out', docType: 'payment', docId: id, userId: input.userId, payments });
    const balanceAfterPayment = balanceBefore - amountIls;
    tx.insert(auditLog).values({
      userId: input.userId, sessionId: session.id, action: 'voucher.payment', entity: 'voucher', entityId: id,
      after: { number, supplier: supplier.name, amountIls, balanceBefore, balanceAfter: balanceAfterPayment, overpaid: balanceAfterPayment < 0, notes: input.notes ?? null },
    }).run();
    return { id, number, amountIls };
  });
}

/** Shop expense paid from one box (spec §8). */
export function postExpense(
  db: DbLike,
  input: { categoryId: number; payment: PaymentInput; userId: number; date?: string; notes?: string; ownerPin?: string; allowNegativeBox?: boolean },
): { id: number; number: number; amount: Agorot } {
  return db.transaction((tx) => {
    const session = requireOpenSession(tx);
    if (!tx.select({ id: expenseCategories.id }).from(expenseCategories).where(eq(expenseCategories.id, input.categoryId)).get()) {
      throw new BusinessError('تصنيف المصروف غير موجود', 'expense.category_invalid');
    }
    const payments = resolvePayments(tx, [input.payment]);
    const box = negativeBoxActions(tx, { sessionId: session.id, userId: input.userId, payments, allowNegativeBox: input.allowNegativeBox, docType: 'expense' });
    const approval = authorize(tx, { userId: input.userId, needed: ['expense.post', ...fxOverrideActions(payments), ...box], ownerPin: input.ownerPin });
    const amount = payments[0]!.ilsAmount;
    if (amount <= 0) throw new BusinessError('معادل المصروف بالشيكل يجب أن يكون أكبر من صفر', 'expense.amount');
    const number = nextNumber(tx, 'expense');
    const id = tx
      .insert(expenses)
      .values({ number, categoryId: input.categoryId, date: input.date ?? session.businessDate, amount, sessionId: session.id, userId: input.userId, notes: input.notes ?? null })
      .returning({ id: expenses.id })
      .get().id;
    recordCash(tx, { sessionId: session.id, direction: 'out', docType: 'expense', docId: id, userId: input.userId, payments });
    if (approval.approvedBy !== null) {
      auditApprovals(tx, { userId: input.userId, approvedBy: approval.approvedBy, actions: approval.approvedActions,
        sessionId: session.id, entity: 'expense', entityId: id });
    }
    return { id, number, amount };
  });
}

/**
 * سند مقاصة: the customer transfers money directly to one of the shop's suppliers (bank app / wallet).
 * One document → customer credited (owes less) and supplier debited (the shop owes less).
 * Deliberately writes NO cash_transactions row: no shop box is involved, so the daily close is unaffected.
 */
export function postClearing(
  db: DbLike,
  input: { customerId: number; supplierId: number; amount: Agorot; reference?: string; date?: string; notes?: string; userId: number; ownerPin?: string; backdateReason?: string },
): { id: number; number: number; amount: Agorot } {
  if (!Number.isSafeInteger(input.amount) || input.amount <= 0) throw new BusinessError('مبلغ المقاصة يجب أن يكون أكبر من صفر', 'clearing.amount');
  return db.transaction((tx) => {
    const customer = tx.select().from(customers).where(eq(customers.id, input.customerId)).get();
    if (!customer) throw new BusinessError('العميل غير موجود', 'customer.not_found');
    if (customer.isWalkIn) throw new BusinessError('المقاصة تكون لعميل مسجل', 'clearing.walk_in');
    const supplier = tx.select().from(suppliers).where(eq(suppliers.id, input.supplierId)).get();
    if (!supplier) throw new BusinessError('المورد غير موجود', 'supplier.not_found');
    const requestedDate = input.date ?? businessDate(tx);
    const dateCheck = assertPostingDate(tx, {
      date: requestedDate,
      userId: input.userId,
      ownerPin: input.ownerPin,
      reason: input.backdateReason ?? input.notes,
    });
    const date = dateCheck.date;
    const number = nextNumber(tx, 'clearing');
    const sessionId = getOpenSession(tx)?.id ?? null;
    const id = tx.insert(clearingVouchers).values({
      number, customerId: customer.id, supplierId: supplier.id, date, amount: input.amount, reference: input.reference?.trim() || null,
      sessionId, userId: input.userId, notes: input.notes ?? null,
    }).returning({ id: clearingVouchers.id }).get().id;
    const ref = input.reference?.trim() ? ` — حوالة ${input.reference.trim()}` : '';
    postLedger(tx, { partyType: 'customer', partyId: customer.id, date, docType: 'clearing', docId: id, credit: input.amount, description: `سند مقاصة ${number}: تحويل مباشر للمورد ${supplier.name}${ref}`, sessionId, userId: input.userId });
    postLedger(tx, { partyType: 'supplier', partyId: supplier.id, date, docType: 'clearing', docId: id, debit: input.amount, description: `سند مقاصة ${number}: تحويل مباشر من العميل ${customer.name}${ref}`, sessionId, userId: input.userId });
    tx.insert(auditLog).values({
      userId: input.userId, approvedByUserId: dateCheck.approvedBy, sessionId, action: 'voucher.clearing', entity: 'clearing_voucher', entityId: id,
      after: { number, customer: customer.name, supplier: supplier.name, amount: input.amount, reference: input.reference ?? null, ...(dateCheck.backdated ? { backdated: true, date } : {}) },
    }).run();
    return { id, number, amount: input.amount };
  });
}

/** Balance of a party right after a given ledger document (for printing "الرصيد بعد السند"). */
function balanceAfter(db: DbLike, partyType: 'customer' | 'supplier', partyId: number, docType: string, docId: number): Agorot {
  const last = db.get<{ id: number | null }>(sql`SELECT MAX(id) AS id FROM party_ledger WHERE party_type = ${partyType} AND party_id = ${partyId} AND doc_type = ${docType} AND doc_id = ${docId}`).id;
  if (!last) return 0;
  const v = db.get<{ v: number | null }>(sql`SELECT SUM(debit - credit) AS v FROM party_ledger WHERE party_type = ${partyType} AND party_id = ${partyId} AND id <= ${last}`).v ?? 0;
  return partyType === 'customer' ? v : -v;
}

export interface VoucherDetail {
  id: number;
  type: 'receipt' | 'payment';
  number: number;
  date: string;
  createdAt: number;
  party: { type: 'customer' | 'supplier'; id: number; name: string; phone: string | null } | null;
  amountIls: Agorot;
  lines: { method: string; currency: Currency; amount: number; rateMicro: number; ilsAmount: Agorot; reference: string | null }[];
  balanceAfter: Agorot | null;
  user: string;
  notes: string | null;
  status: 'posted' | 'voided';
}

/** `role` = who asks: a cashier may open a receipt, never a supplier payment (supplier name and balance are owner data). */
export function getVoucherDetail(db: DbLike, id: number, role: 'owner' | 'cashier' = 'owner'): VoucherDetail {
  const v = db.get<{ id: number; type: 'receipt' | 'payment'; number: number; date: string; createdAt: number; partyType: 'customer' | 'supplier' | null; partyId: number | null; amountIls: number; user: string; notes: string | null; status: 'posted' | 'voided' } | undefined>(sql`
    SELECT v.id, v.type, v.number, v.date, v.created_at AS createdAt, v.party_type AS partyType, v.party_id AS partyId, v.amount_ils AS amountIls, u.name AS user, v.notes, v.status
    FROM vouchers v JOIN users u ON u.id = v.user_id WHERE v.id = ${id}`);
  if (!v) throw new BusinessError('السند غير موجود', 'voucher.not_found');
  if (role !== 'owner' && (v.type !== 'receipt' || v.partyType === 'supplier')) throw new BusinessError('سندات الصرف للمالك فقط', 'auth.forbidden');
  const party = v.partyType && v.partyId
    ? { type: v.partyType, id: v.partyId, ...db.get<{ name: string; phone: string | null }>(sql.raw(`SELECT name, phone FROM ${v.partyType === 'customer' ? 'customers' : 'suppliers'} WHERE id = ${Number(v.partyId)}`)) }
    : null;
  const lines = db.all<VoucherDetail['lines'][number]>(sql`
    SELECT m.name AS method, t.currency, t.foreign_amount AS amount, t.exchange_rate_micro AS rateMicro, t.ils_amount AS ilsAmount, t.reference
    FROM cash_transactions t JOIN payment_methods m ON m.id = t.payment_method_id WHERE t.doc_type = ${v.type} AND t.doc_id = ${id} ORDER BY t.id`);
  const { partyType, partyId, ...rest } = v;
  return { ...rest, party, lines, balanceAfter: partyType && partyId ? balanceAfter(db, partyType, partyId, v.type, id) : null };
}

export interface ClearingDetail {
  id: number;
  number: number;
  date: string;
  createdAt: number;
  amount: Agorot;
  reference: string | null;
  customer: { id: number; name: string; balanceAfter: Agorot };
  supplier: { id: number; name: string; balanceAfter: Agorot };
  user: string;
  notes: string | null;
  status: 'posted' | 'voided';
}

export function getClearingDetail(db: DbLike, id: number): ClearingDetail {
  const c = db.get<{ id: number; number: number; date: string; createdAt: number; amount: number; reference: string | null; customerId: number; customerName: string; supplierId: number; supplierName: string; user: string; notes: string | null; status: 'posted' | 'voided' } | undefined>(sql`
    SELECT cv.id, cv.number, cv.date, cv.created_at AS createdAt, cv.amount, cv.reference, cv.customer_id AS customerId, c.name AS customerName,
      cv.supplier_id AS supplierId, s.name AS supplierName, u.name AS user, cv.notes, cv.status
    FROM clearing_vouchers cv JOIN customers c ON c.id = cv.customer_id JOIN suppliers s ON s.id = cv.supplier_id JOIN users u ON u.id = cv.user_id WHERE cv.id = ${id}`);
  if (!c) throw new BusinessError('سند المقاصة غير موجود', 'clearing.not_found');
  return {
    id: c.id, number: c.number, date: c.date, createdAt: c.createdAt, amount: c.amount, reference: c.reference, user: c.user, notes: c.notes, status: c.status,
    customer: { id: c.customerId, name: c.customerName, balanceAfter: balanceAfter(db, 'customer', c.customerId, 'clearing', id) },
    supplier: { id: c.supplierId, name: c.supplierName, balanceAfter: balanceAfter(db, 'supplier', c.supplierId, 'clearing', id) },
  };
}
