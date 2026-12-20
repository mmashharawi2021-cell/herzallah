import { sql } from 'drizzle-orm';
import { type AnySQLiteColumn, check, index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { PRICE_TIERS, bool, createdAt, id, inList, money, qty } from './_common';
import { batches, productUnits, products } from './catalog';
import { cashSessions } from './cash';
import { customers } from './parties';
import { users } from './system';

export const INVOICE_STATUS = ['draft', 'held', 'posted', 'voided'] as const;

/**
 * Sales invoice. Drafts are autosaved on every edit (power cuts, spec §7.4) and get a number only when posted.
 * Editing a posted invoice = void the old one + post a new version with the same number,
 * `version + 1` and `replacesInvoiceId` (spec §19.2). The number is unique among non-voided rows only.
 */
export const salesInvoices = sqliteTable(
  'sales_invoices',
  {
    id: id(),
    number: integer('number'),
    version: integer('version').notNull().default(1),
    replacesInvoiceId: integer('replaces_invoice_id').references((): AnySQLiteColumn => salesInvoices.id),
    status: text('status', { enum: INVOICE_STATUS }).notNull().default('draft'),
    priceTier: text('price_tier', { enum: PRICE_TIERS }).notNull().default('retail'),
    customerId: integer('customer_id')
      .notNull()
      .references(() => customers.id),
    sessionId: integer('session_id').references(() => cashSessions.id),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id),
    subtotal: money('subtotal'), // sum of line totals after line discounts
    invoiceDiscount: money('invoice_discount'),
    total: money('total'), // subtotal - invoiceDiscount
    paid: money('paid'), // ILS equivalent of all payments
    onAccount: money('on_account'), // total - paid (credit to customer ledger)
    notes: text('notes'),
    holdLabel: text('hold_label'),
    createdAt: createdAt(),
    updatedAt: integer('updated_at'),
    postedAt: integer('posted_at'),
    voidedAt: integer('voided_at'),
    voidedBy: integer('voided_by').references(() => users.id),
  },
  (t) => [
    uniqueIndex('sales_invoices_active_number_uq')
      .on(t.number)
      .where(sql`${t.status} <> 'voided' AND ${t.number} IS NOT NULL`),
    index('sales_invoices_status_idx').on(t.status),
    index('sales_invoices_customer_idx').on(t.customerId, t.postedAt),
    index('sales_invoices_session_idx').on(t.sessionId),
    check('sales_invoices_status_chk', sql`${t.status} IN (${inList(INVOICE_STATUS)})`),
    check('sales_invoices_tier_chk', sql`${t.priceTier} IN (${inList(PRICE_TIERS)})`),
    check('sales_invoices_posted_number_chk', sql`${t.status} NOT IN ('posted','voided') OR ${t.number} IS NOT NULL`),
    check('sales_invoices_totals_chk', sql`${t.total} = ${t.subtotal} - ${t.invoiceDiscount} AND ${t.onAccount} = ${t.total} - ${t.paid}`),
  ],
);

export const salesInvoiceItems = sqliteTable(
  'sales_invoice_items',
  {
    id: id(),
    invoiceId: integer('invoice_id')
      .notNull()
      .references(() => salesInvoices.id, { onDelete: 'cascade' }),
    lineNo: integer('line_no').notNull(),
    productId: integer('product_id')
      .notNull()
      .references(() => products.id),
    unitId: integer('unit_id')
      .notNull()
      .references(() => productUnits.id),
    factor: integer('factor').notNull(), // snapshot of the unit factor at sale time
    qty: qty('qty'), // in the stored unit
    qtyMilli: integer('qty_milli'), // thousandths of displayUnitId (e.g. 500 = 0.5); NULL for integer lines
    displayUnitId: integer('display_unit_id').references(() => productUnits.id),
    displayUnitPrice: integer('display_unit_price'),
    baseQty: qty('base_qty'), // qty * factor
    unitPrice: money('unit_price'),
    priceOverridden: bool('price_overridden'),
    discount: money('discount'), // line discount in agorot
    total: money('total'), // qty * unitPrice - discount
    cogs: money('cogs'), // fixed at posting, never changed retroactively
  },
  (t) => [
    uniqueIndex('sales_items_line_uq').on(t.invoiceId, t.lineNo),
    check('sales_items_qty_chk', sql`${t.qty} > 0 AND ${t.factor} >= 1 AND ${t.baseQty} = ${t.qty} * ${t.factor}`),
    check('sales_items_total_chk', sql`${t.total} = ${t.qty} * ${t.unitPrice} - ${t.discount}`),
  ],
);

/** Which expiry batches each sold line consumed, so voids/returns restore the same batches (spec §19.2). */
export const invoiceItemBatches = sqliteTable(
  'invoice_item_batches',
  {
    id: id(),
    invoiceItemId: integer('invoice_item_id')
      .notNull()
      .references(() => salesInvoiceItems.id, { onDelete: 'cascade' }),
    batchId: integer('batch_id')
      .notNull()
      .references(() => batches.id),
    qtyBase: qty('qty_base'),
  },
  (t) => [uniqueIndex('iib_uq').on(t.invoiceItemId, t.batchId), check('iib_qty_chk', sql`${t.qtyBase} > 0`)],
);

export const REFUND_TYPES = ['cash', 'account'] as const;

export const salesReturns = sqliteTable(
  'sales_returns',
  {
    id: id(),
    number: integer('number').notNull().unique(),
    invoiceId: integer('invoice_id').references(() => salesInvoices.id), // null = return without invoice (owner)
    customerId: integer('customer_id')
      .notNull()
      .references(() => customers.id),
    sessionId: integer('session_id')
      .notNull()
      .references(() => cashSessions.id),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id),
    refundType: text('refund_type', { enum: REFUND_TYPES }).notNull(),
    total: money('total'),
    status: text('status', { enum: ['posted', 'voided'] }).notNull().default('posted'),
    voidedAt: integer('voided_at'),
    voidedBy: integer('voided_by').references(() => users.id),
    notes: text('notes'),
    createdAt: createdAt(),
  },
  (t) => [check('sales_returns_refund_chk', sql`${t.refundType} IN (${inList(REFUND_TYPES)})`)],
);

export const salesReturnItems = sqliteTable(
  'sales_return_items',
  {
    id: id(),
    returnId: integer('return_id')
      .notNull()
      .references(() => salesReturns.id, { onDelete: 'cascade' }),
    invoiceItemId: integer('invoice_item_id').references(() => salesInvoiceItems.id),
    productId: integer('product_id')
      .notNull()
      .references(() => products.id),
    unitId: integer('unit_id')
      .notNull()
      .references(() => productUnits.id),
    factor: integer('factor').notNull(),
    qty: qty('qty'),
    qtyMilli: integer('qty_milli'),
    displayUnitId: integer('display_unit_id').references(() => productUnits.id),
    baseQty: qty('base_qty'),
    unitPrice: money('unit_price'),
    total: money('total'),
    cogs: money('cogs'), // proportional share of the original line cogs
    toDamaged: bool('to_damaged'), // returned goods written off instead of restocked
  },
  (t) => [check('sri_qty_chk', sql`${t.qty} > 0 AND ${t.baseQty} = ${t.qty} * ${t.factor}`)],
);

export const returnItemBatches = sqliteTable(
  'return_item_batches',
  {
    id: id(),
    returnItemId: integer('return_item_id')
      .notNull()
      .references(() => salesReturnItems.id, { onDelete: 'cascade' }),
    batchId: integer('batch_id')
      .notNull()
      .references(() => batches.id),
    qtyBase: qty('qty_base'),
  },
  (t) => [check('rib_qty_chk', sql`${t.qtyBase} > 0`)],
);
