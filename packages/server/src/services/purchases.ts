import { eq } from 'drizzle-orm';
import { allocate, assertAgorot, lineTotal, sum, toBaseQty, type Agorot } from '@herzallah/shared';
import { purchaseInvoices, purchaseItems, suppliers } from '../db/schema';
import { resolvePayments, recordCash, requireOpenSession, type PaymentInput } from './cash';
import { BusinessError, today, type DbLike } from './context';
import { postLedger } from './ledger';
import { loadUnit } from './products';
import { nextNumber } from './sequences';
import { receiveStock } from './stock';

export interface PurchaseLineInput {
  productId: number;
  unitId: number;
  qty: number;
  unitCost: Agorot;
  expiryDate?: string | null;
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
  },
): { id: number; number: number; total: Agorot; paid: Agorot } {
  if (input.lines.length === 0) throw new BusinessError('فاتورة الشراء فارغة', 'purchase.empty');
  return db.transaction((tx) => {
    if (!tx.select().from(suppliers).where(eq(suppliers.id, input.supplierId)).get()) {
      throw new BusinessError('المورد غير موجود', 'supplier.not_found');
    }
    const date = input.date ?? today();
    const lines = input.lines.map((l) => {
      const unit = loadUnit(tx, l.productId, l.unitId);
      assertAgorot(l.unitCost, 'سعر الشراء');
      return { ...l, factor: unit.factor, baseQty: toBaseQty(l.qty, unit.factor), total: lineTotal(l.unitCost, l.qty) };
    });
    const subtotal = sum(lines.map((l) => l.total));
    const discount = input.discount ?? 0;
    if (discount < 0 || discount > subtotal) throw new BusinessError('خصم الشراء غير صالح', 'purchase.discount');
    const total = subtotal - discount;
    const discounts = subtotal > 0 ? allocate(discount, lines.map((l) => l.total)) : lines.map(() => 0);

    const payments = resolvePayments(tx, input.payments ?? []);
    const paid = sum(payments.map((p) => p.ilsAmount));
    if (paid > total) throw new BusinessError('المدفوع أكبر من إجمالي فاتورة الشراء', 'purchase.overpaid');
    const session = payments.length > 0 ? requireOpenSession(tx) : undefined;

    const number = nextNumber(tx, 'purchase');
    const id = tx
      .insert(purchaseInvoices)
      .values({
        number, supplierId: input.supplierId, supplierInvoiceNo: input.supplierInvoiceNo ?? null, date,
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
      });
      if (batchId) tx.update(purchaseItems).set({ batchId }).where(eq(purchaseItems.id, itemId)).run();
    });

    postLedger(tx, {
      partyType: 'supplier', partyId: input.supplierId, date, docType: 'purchase', docId: id,
      credit: total, description: `فاتورة شراء ${number}`, sessionId: session?.id, userId: input.userId,
    });
    if (paid > 0 && session) {
      postLedger(tx, {
        partyType: 'supplier', partyId: input.supplierId, date, docType: 'payment', docId: id,
        debit: paid, description: `دفعة على فاتورة شراء ${number}`, sessionId: session.id, userId: input.userId,
      });
      recordCash(tx, { sessionId: session.id, direction: 'out', docType: 'purchase', docId: id, userId: input.userId, payments });
    }
    return { id, number, total, paid };
  });
}
