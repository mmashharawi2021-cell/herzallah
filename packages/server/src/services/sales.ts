import { and, eq, inArray } from 'drizzle-orm';
import { allocate, assertAgorot, lineTotal, milliLineTotal, milliToBaseQty, percentOf, sum, toBaseQty, toQtyMilli, type Agorot } from '@herzallah/shared';
import {
  customers, invoiceItemBatches, productUnits, products, salesInvoiceItems, salesInvoices, type PriceTier,
} from '../db/schema';
import { auditApprovals, authorize, getPermissions, type GuardedAction } from './authz';
import { fxOverrideActions, recordCash, requireOpenSession, resolvePayments, type PaymentInput, type ResolvedPayment } from './cash';
import { BusinessError, type DbLike } from './context';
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

/** Lower rank = more expensive. Switching to a higher rank than the customer's tier is a downgrade. */
export const TIER_RANK: Record<PriceTier, number> = { retail: 0, wholesale: 1, super_wholesale: 2 };

export function tierPrice(unit: typeof productUnits.$inferSelect, tier: PriceTier): Agorot {
  return tier === 'retail' ? unit.priceRetail : tier === 'wholesale' ? unit.priceWholesale : unit.priceSuperWholesale;
}

/**
 * Indices of lines sold below cost, compared exactly in integers (no rounded unit cost):
 * the line's net (line total minus its share of the invoice discount, spread with `allocate`) for its base
 * quantity is below the stock's value for the same quantity, i.e. net × stockQty < stockValue × baseQty.
 * Without stock on hand the last purchase cost is used (net × lastCostBaseQty < lastCostAgorot × baseQty).
 * Lines whose cost is unknown (zero) are never flagged.
 */
export function belowCostLines(
  db: DbLike,
  lines: { productId: number; baseQty: number; total: Agorot }[],
  invoiceDiscount: Agorot,
): number[] {
  const subtotal = sum(lines.map((l) => l.total));
  const shares = invoiceDiscount > 0 && subtotal > 0 ? allocate(invoiceDiscount, lines.map((l) => l.total)) : lines.map(() => 0);
  const out: number[] = [];
  lines.forEach((l, i) => {
    if (l.baseQty <= 0) return;
    const p = db.select({
      stockQty: products.stockQty, stockValue: products.stockValue,
      lastCostAgorot: products.lastCostAgorot, lastCostBaseQty: products.lastCostBaseQty,
    }).from(products).where(eq(products.id, l.productId)).get();
    if (!p) return;
    const [value, qty] = p.stockQty > 0 && p.stockValue > 0 ? [p.stockValue, p.stockQty] : [p.lastCostAgorot, p.lastCostBaseQty];
    if (!(value > 0) || !(qty > 0)) return;
    const net = BigInt(l.total - shares[i]!);
    if (net * BigInt(qty) < BigInt(value) * BigInt(l.baseQty)) out.push(i);
  });
  return out;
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
 * Permissions are enforced here, not only in the UI (spec §12): for a cashier, discounts above the limit,
 * lowering a price, a cheaper tier than the customer's, credit over the limit and selling without stock
 * all require a valid owner PIN (`ownerPin`), and every approval is written to audit_log.
 * Selling without stock also needs an explicit `allowNegativeStock` (even for the owner).
 */
export function postSale(
  db: DbLike,
  input: {
    customerId: number; priceTier?: PriceTier; lines: SaleLineInput[]; invoiceDiscount?: Agorot;
    payments?: PaymentInput[]; userId: number; ownerPin?: string; allowNegativeStock?: boolean; notes?: string;
    /** Edit of a posted invoice: keep its number, bump the version, link the voided original (spec §19.2). */
    reissue?: { number: number; version: number; replacesInvoiceId: number };
  },
): { id: number; number: number; total: Agorot; paid: Agorot; onAccount: Agorot; change: Agorot } {
  if (input.lines.length === 0) throw new BusinessError('الفاتورة فارغة', 'sale.empty');
  return db.transaction((tx) => {
    const session = requireOpenSession(tx);
    const customer = tx.select().from(customers).where(eq(customers.id, input.customerId)).get();
    if (!customer) throw new BusinessError('العميل غير موجود', 'customer.not_found');
    if (customer.deletedAt !== null) throw new BusinessError(`العميل «${customer.name}» محذوف. لا يمكن البيع له.`, 'customer.deleted');
    // a deactivated customer buys nothing new; editing (reissuing) one of their old invoices stays possible
    if (!customer.active && !input.reissue) {
      throw new BusinessError(`العميل «${customer.name}» معطّل. أعد تفعيله من شاشة العملاء أولاً.`, 'customer.inactive');
    }
    const tier = input.priceTier ?? customer.priceTier;
    const perms = getPermissions(tx);
    const needed: GuardedAction[] = [];
    if (TIER_RANK[tier] > TIER_RANK[customer.priceTier]) needed.push('tier.downgrade');

    const lines = input.lines.map((l) => {
      const unit = loadUnit(tx, l.productId, l.unitId);
      // «إيقاف الصنف» stops new sales; editing (reissuing) an old invoice that contains it stays possible.
      if (!input.reissue) {
        const prod = tx.select({ active: products.active, name: products.name }).from(products).where(eq(products.id, l.productId)).get();
        if (prod && !prod.active) throw new BusinessError(`الصنف «${prod.name}» موقوف عن البيع. أعد تفعيله من شاشة الأصناف أولاً.`, 'product.inactive');
      }
      const listPrice = tierPrice(unit, tier);
      const unitPrice = l.unitPrice ?? listPrice;
      assertAgorot(unitPrice, 'السعر');
      const isFrac = !Number.isInteger(l.qty);
      const qtyMilli = isFrac ? toQtyMilli(l.qty) : null;
      const baseQty = qtyMilli != null ? milliToBaseQty(qtyMilli, unit.factor) : toBaseQty(l.qty, unit.factor);
      const gross = qtyMilli != null ? milliLineTotal(unitPrice, qtyMilli) : lineTotal(unitPrice, l.qty);
      const discount = l.discount ?? 0;
      if (discount < 0 || discount > gross) throw new BusinessError('خصم السطر غير صالح', 'sale.line_discount');
      if (discount > percentOf(gross, perms.cashierMaxDiscountPercent)) needed.push('discount.over_limit');
      if (unitPrice < listPrice) needed.push('price.override');
      const baseUnit = isFrac
        ? (tx.select().from(productUnits).where(and(eq(productUnits.productId, l.productId), eq(productUnits.factor, 1))).get() ?? unit)
        : unit;
      const storedUnitId = isFrac ? baseUnit.id : unit.id;
      const storedFactor = isFrac ? 1 : unit.factor;
      const storedQty = isFrac ? baseQty : l.qty;
      const storedUnitPrice = isFrac ? Math.ceil(gross / baseQty) : unitPrice;
      const storedDiscount = isFrac ? (storedUnitPrice * baseQty - gross) + discount : discount;
      return {
        ...l, storedUnitId, storedFactor, storedQty, qtyMilli,
        displayUnitId: isFrac ? unit.id : null,
        displayUnitPrice: isFrac ? unitPrice : null,
        storedUnitPrice, storedDiscount,
        unitPrice, discount, factor: unit.factor, baseQty,
        gross, total: gross - discount, priceOverridden: unitPrice !== listPrice,
      };
    });
    const subtotal = sum(lines.map((l) => l.total));
    const invoiceDiscount = input.invoiceDiscount ?? 0;
    if (invoiceDiscount < 0 || invoiceDiscount > subtotal) throw new BusinessError('خصم الفاتورة غير صالح', 'sale.discount');
    // the cashier limit applies to the whole discount given (line discounts + invoice discount) against the gross,
    // so 5 % on a line plus 5 % on the invoice cannot pass a 5 % limit
    const gross = sum(lines.map((l) => l.gross));
    const totalDiscount = sum(lines.map((l) => l.discount)) + invoiceDiscount;
    if (totalDiscount > percentOf(gross, perms.cashierMaxDiscountPercent)) needed.push('discount.over_limit');
    const total = subtotal - invoiceDiscount;
    if (belowCostLines(tx, lines, invoiceDiscount).length > 0) needed.push('price.below_cost');

    // Stock check per product (several lines may sell the same product).
    const demand = new Map<number, number>();
    for (const l of lines) demand.set(l.productId, (demand.get(l.productId) ?? 0) + l.baseQty);
    const short = tx.select().from(products).where(inArray(products.id, [...demand.keys()])).all()
      .filter((p) => demand.get(p.id)! > p.stockQty);
    if (short.length > 0) {
      if (!input.allowNegativeStock) {
        throw new BusinessError(`الكمية غير متوفرة: ${short.map((p) => `${p.name} (المتوفر ${p.stockQty})`).join('، ')}`, 'stock.insufficient');
      }
      needed.push('stock.negative');
    }

    const resolved = resolvePayments(tx, input.payments ?? []);
    needed.push(...fxOverrideActions(resolved));
    const { kept: payments, change } = applyChange(resolved, total);
    const paid = sum(payments.map((p) => p.ilsAmount));
    const onAccount = total - paid;
    if (onAccount > 0) {
      if (customer.isWalkIn) throw new BusinessError('البيع الآجل يتطلب عميلاً مسجلاً', 'sale.credit_walk_in');
      if (!perms.cashierCanSellOnCredit) needed.push('credit.not_allowed');
      if (partyBalance(tx, 'customer', customer.id) + onAccount > customer.creditLimit) needed.push('credit.over_limit');
    }
    const approval = authorize(tx, { userId: input.userId, needed, ownerPin: input.ownerPin });

    const number = input.reissue?.number ?? nextNumber(tx, 'sale');
    const now = Date.now();
    const id = tx
      .insert(salesInvoices)
      .values({
        number, version: input.reissue?.version ?? 1, replacesInvoiceId: input.reissue?.replacesInvoiceId ?? null,
        status: 'posted', priceTier: tier, customerId: customer.id, sessionId: session.id, userId: input.userId,
        subtotal, invoiceDiscount, total, paid, onAccount, notes: input.notes ?? null, postedAt: now, updatedAt: now,
      })
      .returning({ id: salesInvoices.id })
      .get().id;

    lines.forEach((l, i) => {
      const { cogs, allocations } = issueStock(tx, {
        productId: l.productId, baseQty: l.baseQty, type: 'sale', refType: 'sale', refId: id, userId: input.userId,
        allowNegative: needed.includes('stock.negative'),
      });
      const itemId = tx
        .insert(salesInvoiceItems)
        .values({
          invoiceId: id, lineNo: i + 1, productId: l.productId, unitId: l.storedUnitId, factor: l.storedFactor, qty: l.storedQty,
          qtyMilli: l.qtyMilli, displayUnitId: l.displayUnitId, displayUnitPrice: l.displayUnitPrice,
          baseQty: l.baseQty, unitPrice: l.storedUnitPrice, priceOverridden: l.priceOverridden, discount: l.storedDiscount, total: l.total, cogs,
        })
        .returning({ id: salesInvoiceItems.id })
        .get().id;
      for (const a of allocations) tx.insert(invoiceItemBatches).values({ invoiceItemId: itemId, batchId: a.batchId, qtyBase: a.qtyBase }).run();
    });

    const date = session.businessDate;
    postLedger(tx, {
      partyType: 'customer', partyId: customer.id, date, docType: 'sale', docId: id, debit: total,
      description: `فاتورة مبيعات ${number}`, sessionId: session.id, userId: input.userId,
    });
    postLedger(tx, {
      partyType: 'customer', partyId: customer.id, date, docType: 'sale_payment', docId: id, credit: paid,
      description: `مدفوع على فاتورة ${number}`, sessionId: session.id, userId: input.userId,
    });
    recordCash(tx, { sessionId: session.id, direction: 'in', docType: 'sale', docId: id, userId: input.userId, payments });

    if (approval.approvedBy) {
      auditApprovals(tx, {
        userId: input.userId, approvedBy: approval.approvedBy, actions: approval.approvedActions, sessionId: session.id,
        entity: 'sales_invoice', entityId: id, details: { number, total, onAccount, tier, invoiceDiscount },
      });
    }
    return { id, number, total, paid, onAccount, change };
  });
}
