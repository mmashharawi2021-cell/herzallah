import { eq, sql } from 'drizzle-orm';
import { assertAgorot, percentOf, sum, type Agorot, type Currency } from '@herzallah/shared';
import { auditLog, clearingVouchers, customers, expenseCategories, expenses, partyTransfers, salesInvoices, suppliers, vouchers } from '../db/schema';
import { auditApprovals, authorize, getPermissions, requireOwnerWithPin, type GuardedAction } from './authz';
import { businessDate, fxOverrideActions, getOpenSession, negativeBoxActions, recordCash, requireOpenSession, resolvePayments, type PaymentInput } from './cash';
import { BusinessError, type DbLike } from './context';
import { partyBalance, postLedger } from './ledger';
import { assertDocTime, assertPostingDate } from './posting-date';
import { nextNumber } from './sequences';

/** سند قبض from a customer (spec §10 + v1.6.0 #12 settlement discount & #13 docAt). */
export function postReceipt(
  db: DbLike,
  input: { customerId: number; payments: PaymentInput[]; discount?: Agorot; docAt?: string; userId: number; date?: string; notes?: string; ownerPin?: string },
): { id: number; number: number; amountIls: Agorot; discount: Agorot; totalSettled: Agorot } {
  return db.transaction((tx) => {
    const session = requireOpenSession(tx);
    if (!tx.select().from(customers).where(eq(customers.id, input.customerId)).get()) {
      throw new BusinessError('العميل غير موجود', 'customer.not_found');
    }
    const payments = resolvePayments(tx, input.payments);
    const amountIls = sum(payments.map((p) => p.ilsAmount));
    if (amountIls <= 0) throw new BusinessError('مبلغ السند يجب أن يكون أكبر من صفر', 'voucher.amount');
    const discount = input.discount ?? 0;
    assertAgorot(discount, 'خصم التسوية');
    if (discount < 0) throw new BusinessError('خصم التسوية لا يكون سالباً', 'voucher.discount');
    const balanceBefore = partyBalance(tx, 'customer', input.customerId);
    if (discount > 0 && amountIls + discount > Math.max(0, balanceBefore)) {
      throw new BusinessError('خصم التسوية + المقبوض يتجاوز الرصيد المستحق على العميل', 'voucher.discount_exceeds_balance');
    }
    const needed: GuardedAction[] = [...fxOverrideActions(payments)];
    if (discount > 0) {
      const perms = getPermissions(tx);
      const maxAllowed = percentOf(amountIls + discount, perms.cashierMaxDiscountPercent);
      if (discount > maxAllowed || perms.ownerPinRequired.includes('discount.settlement')) {
        needed.push('discount.settlement');
      }
    }
    const approval = authorize(tx, { userId: input.userId, needed, ownerPin: input.ownerPin });
    // D7: receipts always use the open session's business date; time (docAt) is selectable within that day
    const date = input.date ?? session.businessDate;
    const docAt = assertDocTime(date, input.docAt);
    const number = nextNumber(tx, 'receipt');
    const id = tx
      .insert(vouchers)
      .values({ type: 'receipt', number, partyType: 'customer', partyId: input.customerId, date, docAt, amountIls, discount, sessionId: session.id, userId: input.userId, notes: input.notes ?? null })
      .returning({ id: vouchers.id })
      .get().id;
    postLedger(tx, {
      partyType: 'customer', partyId: input.customerId, date, docType: 'receipt', docId: id, credit: amountIls,
      description: `سند قبض ${number}`, sessionId: session.id, userId: input.userId,
    });
    if (discount > 0) {
      postLedger(tx, {
        partyType: 'customer', partyId: input.customerId, date, docType: 'settlement_discount', docId: id, credit: discount,
        description: `خصم تسوية — سند قبض ${number}`, sessionId: session.id, userId: input.userId,
      });
    }
    recordCash(tx, { sessionId: session.id, direction: 'in', docType: 'receipt', docId: id, userId: input.userId, payments });
    if (approval.approvedBy !== null) {
      auditApprovals(tx, { userId: input.userId, approvedBy: approval.approvedBy, actions: approval.approvedActions, sessionId: session.id, entity: 'voucher', entityId: id, details: { number, amountIls, discount } });
    }
    return { id, number, amountIls, discount, totalSettled: amountIls + discount };
  });
}

/** سند صرف to a supplier (with optional settlement discount earned + docAt). */
export function postSupplierPayment(
  db: DbLike,
  input: { supplierId: number; payments: PaymentInput[]; discount?: Agorot; docAt?: string; userId: number; date?: string; notes?: string; allowNegativeBox?: boolean; ownerPin?: string },
): { id: number; number: number; amountIls: Agorot; discount: Agorot; totalSettled: Agorot } {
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
    const discount = input.discount ?? 0;
    assertAgorot(discount, 'خصم التسوية');
    if (discount < 0) throw new BusinessError('خصم التسوية لا يكون سالباً', 'voucher.discount');
    if (discount > 0 && amountIls + discount > Math.max(0, balanceBefore)) {
      throw new BusinessError('خصم التسوية + المدفوع يتجاوز الرصيد المستحق للمورد', 'voucher.discount_exceeds_balance');
    }
    authorize(tx, {
      userId: input.userId, ownerPin: input.ownerPin,
      needed: negativeBoxActions(tx, { sessionId: session.id, userId: input.userId, payments, allowNegativeBox: input.allowNegativeBox, docType: 'payment' }),
    });
    const date = input.date ?? session.businessDate;
    const docAt = assertDocTime(date, input.docAt);
    const number = nextNumber(tx, 'payment');
    const id = tx
      .insert(vouchers)
      .values({ type: 'payment', number, partyType: 'supplier', partyId: input.supplierId, date, docAt, amountIls, discount, sessionId: session.id, userId: input.userId, notes: input.notes ?? null })
      .returning({ id: vouchers.id })
      .get().id;
    postLedger(tx, {
      partyType: 'supplier', partyId: input.supplierId, date, docType: 'payment', docId: id, debit: amountIls,
      description: `سند صرف ${number}`, sessionId: session.id, userId: input.userId,
    });
    if (discount > 0) {
      postLedger(tx, {
        partyType: 'supplier', partyId: input.supplierId, date, docType: 'settlement_discount', docId: id, debit: discount,
        description: `خصم تسوية مكتسب — سند صرف ${number}`, sessionId: session.id, userId: input.userId,
      });
    }
    recordCash(tx, { sessionId: session.id, direction: 'out', docType: 'payment', docId: id, userId: input.userId, payments });
    const balanceAfterPayment = balanceBefore - amountIls - discount;
    tx.insert(auditLog).values({
      userId: input.userId, sessionId: session.id, action: 'voucher.payment', entity: 'voucher', entityId: id,
      after: { number, supplier: supplier.name, amountIls, discount, balanceBefore, balanceAfter: balanceAfterPayment, overpaid: balanceAfterPayment < 0, notes: input.notes ?? null },
    }).run();
    return { id, number, amountIls, discount, totalSettled: amountIls + discount };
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
  input: { customerId: number; supplierId: number; amount: Agorot; reference?: string; date?: string; docAt?: string; notes?: string; userId: number; ownerPin?: string; backdateReason?: string },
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
    const docAt = assertDocTime(date, input.docAt);
    const number = nextNumber(tx, 'clearing');
    const sessionId = getOpenSession(tx)?.id ?? null;
    const id = tx.insert(clearingVouchers).values({
      number, customerId: customer.id, supplierId: supplier.id, date, docAt, amount: input.amount, reference: input.reference?.trim() || null,
      sessionId, userId: input.userId, notes: input.notes ?? null,
    }).returning({ id: clearingVouchers.id }).get().id;
    const ref = input.reference?.trim() ? ` — حوالة ${input.reference.trim()}` : '';
    postLedger(tx, { partyType: 'customer', partyId: customer.id, date, docType: 'clearing', docId: id, credit: input.amount, description: `سند مقاصة ${number}: تحويل مباشر للمورد ${supplier.name}${ref}`, sessionId, userId: input.userId });
    postLedger(tx, { partyType: 'supplier', partyId: supplier.id, date, docType: 'clearing', docId: id, debit: input.amount, description: `سند مقاصة ${number}: تحويل مباشر من العميل ${customer.name}${ref}`, sessionId, userId: input.userId });
    tx.insert(auditLog).values({
      userId: input.userId, approvedByUserId: dateCheck.approvedBy, sessionId, action: 'voucher.clearing', entity: 'clearing_voucher', entityId: id,
      after: { number, customer: customer.name, supplier: supplier.name, amount: input.amount, reference: input.reference ?? null, docAt, ...(dateCheck.backdated ? { backdated: true, date } : {}) },
    }).run();
    return { id, number, amount: input.amount };
  });
}

/**
 * سند تحويل رصيد بين حسابين من نفس النوع (عميل ↔ عميل أو مورد ↔ مورد — v1.6.0 #3 #11 D2).
 * لا يمس أي صندوق؛ للمالك برمزه فقط؛ يدعم مرجع فاتورة اختياري وتاريخ/وقت (D7).
 */
export function postPartyTransfer(
  db: DbLike,
  input: {
    partyType: 'customer' | 'supplier';
    fromPartyId: number;
    toPartyId: number;
    amount: Agorot;
    date?: string;
    docAt?: string;
    referenceInvoiceId?: number;
    reference?: string;
    notes?: string;
    userId: number;
    ownerPin?: string;
    backdateReason?: string;
  },
): { id: number; number: number; amount: Agorot; creditLimitExceeded: boolean } {
  if (!Number.isSafeInteger(input.amount) || input.amount <= 0) {
    throw new BusinessError('مبلغ التحويل يجب أن يكون أكبر من صفر', 'transfer.amount');
  }
  if (input.fromPartyId === input.toPartyId) {
    throw new BusinessError('لا يمكن التحويل من وإلى نفس الحساب', 'transfer.same_party');
  }
  return db.transaction((tx) => {
    const approvedBy = requireOwnerWithPin(tx, { userId: input.userId, action: 'party.transfer', ownerPin: input.ownerPin });
    const requestedDate = input.date ?? businessDate(tx);
    const dateCheck = assertPostingDate(tx, {
      date: requestedDate,
      userId: input.userId,
      ownerPin: input.ownerPin,
      reason: input.backdateReason ?? input.notes,
    });
    const date = dateCheck.date;
    const docAt = assertDocTime(date, input.docAt);

    let fromName: string;
    let toName: string;
    let creditLimitExceeded = false;
    let invoiceNumber: number | null = null;

    if (input.partyType === 'customer') {
      const from = tx.select().from(customers).where(eq(customers.id, input.fromPartyId)).get();
      const to = tx.select().from(customers).where(eq(customers.id, input.toPartyId)).get();
      if (!from || !to) throw new BusinessError('أحد العميلين غير موجود', 'customer.not_found');
      if (from.isWalkIn || to.isWalkIn) throw new BusinessError('لا يمكن التحويل من أو إلى الزبون النقدي', 'transfer.walk_in');
      if (!from.active || from.deletedAt != null || !to.active || to.deletedAt != null) {
        throw new BusinessError('لا يمكن التحويل من أو إلى عميل معطّل أو مؤرشف', 'transfer.inactive_party');
      }
      if (input.referenceInvoiceId) {
        const inv = tx.select().from(salesInvoices).where(eq(salesInvoices.id, input.referenceInvoiceId)).get();
        if (!inv || inv.status !== 'posted' || inv.customerId !== from.id) {
          throw new BusinessError('الفاتورة المرجعية غير صالحة أو لا تخص العميل المحوَّل منه', 'transfer.invalid_invoice');
        }
        invoiceNumber = inv.number;
      }
      const toBalanceAfter = partyBalance(tx, 'customer', to.id) + input.amount;
      creditLimitExceeded = to.creditLimit > 0 && toBalanceAfter > to.creditLimit;
      fromName = from.name;
      toName = to.name;
    } else {
      const from = tx.select().from(suppliers).where(eq(suppliers.id, input.fromPartyId)).get();
      const to = tx.select().from(suppliers).where(eq(suppliers.id, input.toPartyId)).get();
      if (!from || !to) throw new BusinessError('أحد الموردين غير موجود', 'supplier.not_found');
      if (!from.active || !to.active) throw new BusinessError('لا يمكن التحويل من أو إلى مورد معطّل', 'transfer.inactive_party');
      fromName = from.name;
      toName = to.name;
    }

    const number = nextNumber(tx, 'party_transfer');
    const sessionId = getOpenSession(tx)?.id ?? null;
    const id = tx.insert(partyTransfers).values({
      number,
      partyType: input.partyType,
      fromPartyId: input.fromPartyId,
      toPartyId: input.toPartyId,
      amount: input.amount,
      date,
      docAt,
      referenceInvoiceId: input.referenceInvoiceId ?? null,
      reference: input.reference?.trim() || null,
      sessionId,
      userId: input.userId,
      notes: input.notes?.trim() || null,
    }).returning({ id: partyTransfers.id }).get().id;

    const invTag = invoiceNumber ? ` (فاتورة ${invoiceNumber})` : '';
    const refTag = input.reference?.trim() ? ` — مرجع ${input.reference.trim()}` : '';
    if (input.partyType === 'customer') {
      postLedger(tx, {
        partyType: 'customer', partyId: input.fromPartyId, date, docType: 'transfer_out', docId: id, credit: input.amount,
        description: `سند تحويل رصيد ${number}: تحويل دين${invTag} إلى ${toName}${refTag}`, sessionId, userId: input.userId,
      });
      postLedger(tx, {
        partyType: 'customer', partyId: input.toPartyId, date, docType: 'transfer_in', docId: id, debit: input.amount,
        description: `سند تحويل رصيد ${number}: تحويل دين${invTag} من ${fromName}${refTag}`, sessionId, userId: input.userId,
      });
    } else {
      postLedger(tx, {
        partyType: 'supplier', partyId: input.fromPartyId, date, docType: 'transfer_out', docId: id, debit: input.amount,
        description: `سند تحويل رصيد ${number}: تحويل رصيد إلى ${toName}${refTag}`, sessionId, userId: input.userId,
      });
      postLedger(tx, {
        partyType: 'supplier', partyId: input.toPartyId, date, docType: 'transfer_in', docId: id, credit: input.amount,
        description: `سند تحويل رصيد ${number}: تحويل رصيد من ${fromName}${refTag}`, sessionId, userId: input.userId,
      });
    }

    tx.insert(auditLog).values({
      userId: input.userId, approvedByUserId: approvedBy, sessionId, action: 'party.transfer', entity: 'party_transfer', entityId: id,
      after: { number, partyType: input.partyType, from: fromName, to: toName, amount: input.amount, invoiceNumber, docAt, creditLimitExceeded, ...(dateCheck.backdated ? { backdated: true, date } : {}) },
    }).run();

    return { id, number, amount: input.amount, creditLimitExceeded };
  });
}

export interface PartyTransferDetail {
  id: number;
  number: number;
  partyType: 'customer' | 'supplier';
  date: string;
  docAt: string | null;
  createdAt: number;
  amount: Agorot;
  referenceInvoiceId: number | null;
  referenceInvoiceNumber: number | null;
  reference: string | null;
  fromParty: { id: number; name: string; balanceAfter: Agorot };
  toParty: { id: number; name: string; balanceAfter: Agorot };
  user: string;
  notes: string | null;
  status: 'posted' | 'voided';
}

export function getPartyTransferDetail(db: DbLike, id: number): PartyTransferDetail {
  const t = db.get<{
    id: number; number: number; partyType: 'customer' | 'supplier'; fromPartyId: number; toPartyId: number;
    amount: number; date: string; docAt: string | null; createdAt: number; referenceInvoiceId: number | null;
    referenceInvoiceNumber: number | null; reference: string | null; user: string; notes: string | null; status: 'posted' | 'voided';
  } | undefined>(sql`
    SELECT pt.id, pt.number, pt.party_type AS partyType, pt.from_party_id AS fromPartyId, pt.to_party_id AS toPartyId,
      pt.amount, pt.date, pt.doc_at AS docAt, pt.created_at AS createdAt, pt.reference_invoice_id AS referenceInvoiceId,
      si.number AS referenceInvoiceNumber, pt.reference, u.name AS user, pt.notes, pt.status
    FROM party_transfers pt
    JOIN users u ON u.id = pt.user_id
    LEFT JOIN sales_invoices si ON si.id = pt.reference_invoice_id
    WHERE pt.id = ${id}`);
  if (!t) throw new BusinessError('سند التحويل غير موجود', 'transfer.not_found');
  const tbl = t.partyType === 'customer' ? 'customers' : 'suppliers';
  const fromName = db.get<{ name: string }>(sql.raw(`SELECT name FROM ${tbl} WHERE id = ${Number(t.fromPartyId)}`)).name;
  const toName = db.get<{ name: string }>(sql.raw(`SELECT name FROM ${tbl} WHERE id = ${Number(t.toPartyId)}`)).name;
  return {
    id: t.id, number: t.number, partyType: t.partyType, date: t.date, docAt: t.docAt, createdAt: t.createdAt,
    amount: t.amount, referenceInvoiceId: t.referenceInvoiceId, referenceInvoiceNumber: t.referenceInvoiceNumber,
    reference: t.reference, user: t.user, notes: t.notes, status: t.status,
    fromParty: { id: t.fromPartyId, name: fromName, balanceAfter: balanceAfter(db, t.partyType, t.fromPartyId, 'transfer_out', id) },
    toParty: { id: t.toPartyId, name: toName, balanceAfter: balanceAfter(db, t.partyType, t.toPartyId, 'transfer_in', id) },
  };
}

/** Balance of a party right after a given ledger document (including any companion settlement_discount row). */
function balanceAfter(db: DbLike, partyType: 'customer' | 'supplier', partyId: number, docType: string, docId: number): Agorot {
  const last = db.get<{ id: number | null }>(sql`
    SELECT MAX(id) AS id FROM party_ledger
    WHERE party_type = ${partyType} AND party_id = ${partyId}
      AND (doc_type = ${docType} OR (doc_type = 'settlement_discount' AND ${docType} IN ('receipt', 'payment')))
      AND doc_id = ${docId}`).id;
  if (!last) return 0;
  const v = db.get<{ v: number | null }>(sql`SELECT SUM(debit - credit) AS v FROM party_ledger WHERE party_type = ${partyType} AND party_id = ${partyId} AND id <= ${last}`).v ?? 0;
  return partyType === 'customer' ? v : -v;
}

export interface VoucherDetail {
  id: number;
  type: 'receipt' | 'payment';
  number: number;
  date: string;
  docAt: string | null;
  createdAt: number;
  party: { type: 'customer' | 'supplier'; id: number; name: string; phone: string | null } | null;
  amountIls: Agorot;
  discount: Agorot;
  totalSettled: Agorot;
  lines: { method: string; currency: Currency; amount: number; rateMicro: number; ilsAmount: Agorot; reference: string | null }[];
  balanceAfter: Agorot | null;
  user: string;
  notes: string | null;
  status: 'posted' | 'voided';
}

/** `role` = who asks: a cashier may open a receipt, never a supplier payment (supplier name and balance are owner data). */
export function getVoucherDetail(db: DbLike, id: number, role: 'owner' | 'cashier' = 'owner'): VoucherDetail {
  const v = db.get<{ id: number; type: 'receipt' | 'payment'; number: number; date: string; docAt: string | null; createdAt: number; partyType: 'customer' | 'supplier' | null; partyId: number | null; amountIls: number; discount: number; user: string; notes: string | null; status: 'posted' | 'voided' } | undefined>(sql`
    SELECT v.id, v.type, v.number, v.date, v.doc_at AS docAt, v.created_at AS createdAt, v.party_type AS partyType, v.party_id AS partyId, v.amount_ils AS amountIls, v.discount, u.name AS user, v.notes, v.status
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
  return { ...rest, totalSettled: v.amountIls + v.discount, party, lines, balanceAfter: partyType && partyId ? balanceAfter(db, partyType, partyId, v.type, id) : null };
}

export interface ClearingDetail {
  id: number;
  number: number;
  date: string;
  docAt: string | null;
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
  const c = db.get<{ id: number; number: number; date: string; docAt: string | null; createdAt: number; amount: number; reference: string | null; customerId: number; customerName: string; supplierId: number; supplierName: string; user: string; notes: string | null; status: 'posted' | 'voided' } | undefined>(sql`
    SELECT cv.id, cv.number, cv.date, cv.doc_at AS docAt, cv.created_at AS createdAt, cv.amount, cv.reference, cv.customer_id AS customerId, c.name AS customerName,
      cv.supplier_id AS supplierId, s.name AS supplierName, u.name AS user, cv.notes, cv.status
    FROM clearing_vouchers cv JOIN customers c ON c.id = cv.customer_id JOIN suppliers s ON s.id = cv.supplier_id JOIN users u ON u.id = cv.user_id WHERE cv.id = ${id}`);
  if (!c) throw new BusinessError('سند المقاصة غير موجود', 'clearing.not_found');
  return {
    id: c.id, number: c.number, date: c.date, docAt: c.docAt, createdAt: c.createdAt, amount: c.amount, reference: c.reference, user: c.user, notes: c.notes, status: c.status,
    customer: { id: c.customerId, name: c.customerName, balanceAfter: balanceAfter(db, 'customer', c.customerId, 'clearing', id) },
    supplier: { id: c.supplierId, name: c.supplierName, balanceAfter: balanceAfter(db, 'supplier', c.supplierId, 'clearing', id) },
  };
}
