import { sql } from 'drizzle-orm';
import { type AnySQLiteColumn, check, index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { createdAt, id, inList, money, qty } from './_common';
import { batches, productUnits, products } from './catalog';
import { cashSessions } from './cash';
import { suppliers } from './parties';
import { users } from './system';

export const PURCHASE_STATUS = ['posted', 'voided'] as const;

export const purchaseInvoices = sqliteTable(
  'purchase_invoices',
  {
    id: id(),
    number: integer('number').notNull(),
    version: integer('version').notNull().default(1),
    replacesPurchaseId: integer('replaces_purchase_id').references((): AnySQLiteColumn => purchaseInvoices.id),
    supplierId: integer('supplier_id')
      .notNull()
      .references(() => suppliers.id),
    supplierInvoiceNo: text('supplier_invoice_no'),
    date: text('date').notNull(),
    status: text('status', { enum: PURCHASE_STATUS }).notNull().default('posted'),
    subtotal: money('subtotal'),
    discount: money('discount'),
    total: money('total'),
    paid: money('paid'),
    sessionId: integer('session_id').references(() => cashSessions.id),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id),
    notes: text('notes'),
    createdAt: createdAt(),
    voidedAt: integer('voided_at'),
    voidedBy: integer('voided_by').references(() => users.id),
  },
  (t) => [
    uniqueIndex('purchase_invoices_active_number_uq').on(t.number).where(sql`${t.status} <> 'voided'`),
    index('purchase_supplier_idx').on(t.supplierId, t.date),
    check('purchase_status_chk', sql`${t.status} IN (${inList(PURCHASE_STATUS)})`),
    check('purchase_totals_chk', sql`${t.total} = ${t.subtotal} - ${t.discount}`),
  ],
);

export const purchaseItems = sqliteTable(
  'purchase_items',
  {
    id: id(),
    purchaseId: integer('purchase_id')
      .notNull()
      .references(() => purchaseInvoices.id, { onDelete: 'cascade' }),
    productId: integer('product_id')
      .notNull()
      .references(() => products.id),
    unitId: integer('unit_id')
      .notNull()
      .references(() => productUnits.id),
    factor: integer('factor').notNull(),
    qty: qty('qty'),
    baseQty: qty('base_qty'),
    unitCost: money('unit_cost'),
    total: money('total'), // qty * unitCost (invoice-level discount is spread into stock value by the service)
    stockCost: money('stock_cost'), // cost actually added to stock after spreading the invoice discount
    expiryDate: text('expiry_date'),
    batchId: integer('batch_id').references(() => batches.id),
  },
  (t) => [
    check('purchase_items_qty_chk', sql`${t.qty} > 0 AND ${t.baseQty} = ${t.qty} * ${t.factor}`),
    check('purchase_items_total_chk', sql`${t.total} = ${t.qty} * ${t.unitCost}`),
  ],
);

export const purchaseReturns = sqliteTable('purchase_returns', {
  id: id(),
  number: integer('number').notNull().unique(),
  purchaseId: integer('purchase_id').references(() => purchaseInvoices.id),
  supplierId: integer('supplier_id')
    .notNull()
    .references(() => suppliers.id),
  sessionId: integer('session_id').references(() => cashSessions.id),
  userId: integer('user_id')
    .notNull()
    .references(() => users.id),
  total: money('total'),
  stockValue: money('stock_value'), // value removed from stock at WAC; difference vs total = gain/loss
  status: text('status', { enum: ['posted', 'voided'] }).notNull().default('posted'),
  voidedAt: integer('voided_at'),
  voidedBy: integer('voided_by').references(() => users.id),
  notes: text('notes'),
  createdAt: createdAt(),
});

export const purchaseReturnItems = sqliteTable(
  'purchase_return_items',
  {
    id: id(),
    returnId: integer('return_id')
      .notNull()
      .references(() => purchaseReturns.id, { onDelete: 'cascade' }),
    productId: integer('product_id')
      .notNull()
      .references(() => products.id),
    unitId: integer('unit_id')
      .notNull()
      .references(() => productUnits.id),
    factor: integer('factor').notNull(),
    qty: qty('qty'),
    baseQty: qty('base_qty'),
    unitCost: money('unit_cost'),
    total: money('total'),
    stockValue: money('stock_value'),
    batchId: integer('batch_id').references(() => batches.id),
    /** The purchase line this return came from (NULL for free returns and rows posted before migration 0002). */
    purchaseItemId: integer('purchase_item_id').references(() => purchaseItems.id),
  },
  (t) => [index('pri_purchase_item_idx').on(t.purchaseItemId), check('pri_qty_chk', sql`${t.qty} > 0 AND ${t.baseQty} = ${t.qty} * ${t.factor}`)],
);
