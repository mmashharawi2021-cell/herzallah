import { eq } from 'drizzle-orm';
import { sum, type Agorot } from '@herzallah/shared';
import { customers, expenses, suppliers, vouchers } from '../db/schema';
import { recordCash, requireOpenSession, resolvePayments, type PaymentInput } from './cash';
import { BusinessError, today, type DbLike } from './context';
import { postLedger } from './ledger';
import { nextNumber } from './sequences';

/** سند قبض from a customer (spec §10). Credits the customer ledger with the ILS equivalent. */
export function postReceipt(
  db: DbLike,
  input: { customerId: number; payments: PaymentInput[]; userId: number; date?: string; notes?: string },
): { id: number; number: number; amountIls: Agorot } {
  return db.transaction((tx) => {
    const session = requireOpenSession(tx);
    if (!tx.select().from(customers).where(eq(customers.id, input.customerId)).get()) {
      throw new BusinessError('العميل غير موجود', 'customer.not_found');
    }
    const payments = resolvePayments(tx, input.payments);
    const amountIls = sum(payments.map((p) => p.ilsAmount));
    if (amountIls <= 0) throw new BusinessError('مبلغ السند يجب أن يكون أكبر من صفر', 'voucher.amount');
    const date = input.date ?? today();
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
    return { id, number, amountIls };
  });
}

/** سند صرف to a supplier. Debits the supplier ledger (shop owes less). */
export function postSupplierPayment(
  db: DbLike,
  input: { supplierId: number; payments: PaymentInput[]; userId: number; date?: string; notes?: string },
): { id: number; number: number; amountIls: Agorot } {
  return db.transaction((tx) => {
    const session = requireOpenSession(tx);
    if (!tx.select().from(suppliers).where(eq(suppliers.id, input.supplierId)).get()) {
      throw new BusinessError('المورد غير موجود', 'supplier.not_found');
    }
    const payments = resolvePayments(tx, input.payments);
    const amountIls = sum(payments.map((p) => p.ilsAmount));
    const date = input.date ?? today();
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
    return { id, number, amountIls };
  });
}

/** Shop expense paid from one box (spec §8). */
export function postExpense(
  db: DbLike,
  input: { categoryId: number; payment: PaymentInput; userId: number; date?: string; notes?: string },
): { id: number; number: number; amount: Agorot } {
  return db.transaction((tx) => {
    const session = requireOpenSession(tx);
    const payments = resolvePayments(tx, [input.payment]);
    const amount = payments[0]!.ilsAmount;
    const number = nextNumber(tx, 'expense');
    const id = tx
      .insert(expenses)
      .values({ number, categoryId: input.categoryId, date: input.date ?? today(), amount, sessionId: session.id, userId: input.userId, notes: input.notes ?? null })
      .returning({ id: expenses.id })
      .get().id;
    recordCash(tx, { sessionId: session.id, direction: 'out', docType: 'expense', docId: id, userId: input.userId, payments });
    return { id, number, amount };
  });
}
