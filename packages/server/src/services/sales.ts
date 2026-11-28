import { eq } from 'drizzle-orm';
import { assertAgorot, lineTotal, sum, toBaseQty, type Agorot } from '@herzallah/shared';
import {
  auditLog, customers, invoiceItemBatches, productUnits, salesInvoiceItems, salesInvoices, type PriceTier,
} from '../db/schema';
import { recordCash, requireOpenSession, resolvePayments, type PaymentInput, type ResolvedPayment } from './cash';
import { BusinessError, today, type DbLike } from './context';
import { partyBalance, postLedger } from './ledger';
import { loadUnit } from './products';
import { nextNumber } from './sequences';
import { issueStock } from './stock';

export interface SaleLineInput {
  productId: number;
  unitId: number;
  qty: number;
  /** Omit to use the unit's price for the invoice tier. */
  unitPrice?: Agorot;
  discount?: Agorot;
}

export function tierPrice(unit: typeof productUnits.$inferSelect, tier: PriceTier): Agorot {
  return tier === 'retail' ? unit.priceRetail : tier === 'wholesale' ? unit.priceWholesale : unit.priceSuperWholesale;
}

/**
 * Change is given only from ILS cash: overpayment reduces the last ILS cash line.
 * Returns the payments as they actually stay in the boxes, and the change amount.
 */
function applyChange(payments: ResolvedPayment[], total: Agorot): { kept: ResolvedPayment[]; change: Agorot } {
  const paid = sum(payments.map((p) => p.ilsAmount));
  let change = Math.max(0, paid - total);
  if (change === 0) return { kept: payments, change: 0 };
  const kept = payments.map((p) => ({ ...p }));
  for (let i = kept.length - 1; i >= 0 && change > 0; i--) {
    const p = kept[i]!;
    if (p.currency !== 'ILS' || p.kind !== 'cash') continue;
    const take = Math.min(change, p.amount);
    p.amount -= take;
    p.ilsAmount -= take;
    change -= take;
  }
  if (change > 0) throw new BusinessError('لا يمكن إرجاع باقٍ من دفعات إلكترونية أو عملات أجنبية', 'sale.change_not_cash');
  return { kept: kept.filter((p) => p.amount > 0), change: paid - total };
}

/**
 * Creates and posts a sales invoice in one transaction (spec §7): prices by tier, stock out at WAC with
 * FEFO batches recorded in invoice_item_batches, customer ledger (debit total, credit paid), cash boxes.
 * Overrides (negative stock, credit limit) need `approvedByUserId` (owner PIN) and are audited.
 */
export function postSale(
  db: DbLike,
  input: {
    customerId: number; priceTier?: PriceTier; lines: SaleLineInput[]; invoiceDiscount?: Agorot;
    payments?: PaymentInput[]; userId: number; approvedByUserId?: number; allowNegativeStock?: boolean; notes?: string;
  },
): { id: number; number: number; total: Agorot; paid: Agorot; onAccount: Agorot; change: Agorot } {
  if (input.lines.length === 0) throw new BusinessError('الفاتورة فارغة', 'sale.empty');
  return db.transaction((tx) => {
    const session = requireOpenSession(tx);
    const customer = tx.select().from(customers).where(eq(customers.id, input.customerId)).get();
    if (!customer) throw new BusinessError('العميل غير موجود', 'customer.not_found');
    const tier = input.priceTier ?? customer.priceTier;
    if (input.allowNegativeStock && !input.approvedByUserId) {
      throw new BusinessError('البيع بدون مخزون يحتاج رمز المالك', 'sale.negative_needs_owner');
    }

    const lines = input.lines.map((l) => {
      const unit = loadUnit(tx, l.productId, l.unitId);
      const listPrice = tierPrice(unit, tier);
      const unitPrice = l.unitPrice ?? listPrice;
      assertAgorot(unitPrice, 'السعر');
      const gross = lineTotal(unitPrice, l.qty);
      const discount = l.discount ?? 0;
      if (discount < 0 || discount > gross) throw new BusinessError('خصم السطر غير صالح', 'sale.line_discount');
      return {
        ...l, unitPrice, discount, factor: unit.factor, baseQty: toBaseQty(l.qty, unit.factor),
        total: gross - discount, priceOverridden: unitPrice !== listPrice,
      };
    });
    const subtotal = sum(lines.map((l) => l.total));
    const invoiceDiscount = input.invoiceDiscount ?? 0;
    if (invoiceDiscount < 0 || invoiceDiscount > subtotal) throw new BusinessError('خصم الفاتورة غير صالح', 'sale.discount');
    const total = subtotal - invoiceDiscount;

    const { kept: payments, change } = applyChange(resolvePayments(tx, input.payments ?? []), total);
    const paid = sum(payments.map((p) => p.ilsAmount));
    const onAccount = total - paid;
    if (onAccount > 0) {
      if (customer.isWalkIn) throw new BusinessError('البيع الآجل يتطلب عميلاً مسجلاً', 'sale.credit_walk_in');
      const newBalance = partyBalance(tx, 'customer', customer.id) + onAccount;
      if (newBalance > customer.creditLimit && !input.approvedByUserId) {
        throw new BusinessError(`تجاوز الحد الائتماني للعميل (${customer.creditLimit / 100} ₪) يحتاج رمز المالك`, 'sale.credit_limit');
      }
    }

    const number = nextNumber(tx, 'sale');
    const now = Date.now();
    const id = tx
      .insert(salesInvoices)
      .values({
        number, status: 'posted', priceTier: tier, customerId: customer.id, sessionId: session.id, userId: input.userId,
        subtotal, invoiceDiscount, total, paid, onAccount, notes: input.notes ?? null, postedAt: now, updatedAt: now,
      })
      .returning({ id: salesInvoices.id })
      .get().id;

    lines.forEach((l, i) => {
      const { cogs, allocations } = issueStock(tx, {
        productId: l.productId, baseQty: l.baseQty, type: 'sale', refType: 'sale', refId: id, userId: input.userId,
        allowNegative: input.allowNegativeStock,
      });
      const itemId = tx
        .insert(salesInvoiceItems)
        .values({
          invoiceId: id, lineNo: i + 1, productId: l.productId, unitId: l.unitId, factor: l.factor, qty: l.qty,
          baseQty: l.baseQty, unitPrice: l.unitPrice, priceOverridden: l.priceOverridden, discount: l.discount, total: l.total, cogs,
        })
        .returning({ id: salesInvoiceItems.id })
        .get().id;
      for (const a of allocations) tx.insert(invoiceItemBatches).values({ invoiceItemId: itemId, batchId: a.batchId, qtyBase: a.qtyBase }).run();
    });

    const date = today();
    postLedger(tx, {
      partyType: 'customer', partyId: customer.id, date, docType: 'sale', docId: id, debit: total,
      description: `فاتورة مبيعات ${number}`, sessionId: session.id, userId: input.userId,
    });
    postLedger(tx, {
      partyType: 'customer', partyId: customer.id, date, docType: 'sale_payment', docId: id, credit: paid,
      description: `مدفوع على فاتورة ${number}`, sessionId: session.id, userId: input.userId,
    });
    recordCash(tx, { sessionId: session.id, direction: 'in', docType: 'sale', docId: id, userId: input.userId, payments });

    if (input.approvedByUserId) {
      tx.insert(auditLog)
        .values({
          userId: input.userId, approvedByUserId: input.approvedByUserId, sessionId: session.id, action: 'sale.owner_override',
          entity: 'sales_invoice', entityId: id,
          after: { number, onAccount, allowNegativeStock: !!input.allowNegativeStock },
        })
        .run();
    }
    return { id, number, total, paid, onAccount, change };
  });
}
