import { sql } from 'drizzle-orm';
import { check, index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { bool, createdAt, id, money, qty } from './_common';
import { users } from './system';

export const categories = sqliteTable('categories', {
  id: id(),
  name: text('name').notNull().unique(),
  sort: integer('sort').notNull().default(0),
});

export const products = sqliteTable(
  'products',
  {
    id: id(),
    code: text('code').notNull().unique(), // internal item number shown in POS
    name: text('name').notNull(),
    nameNormalized: text('name_normalized').notNull(), // normalizeArabic(name) for tokenized search
    categoryId: integer('category_id').references(() => categories.id),
    minStockBase: integer('min_stock_base').notNull().default(0),
    trackExpiry: bool('track_expiry'),
    active: bool('active', true),
    notes: text('notes'),
    // Weighted-average state (spec §5): base-unit quantity and total value in agorot.
    stockQty: integer('stock_qty').notNull().default(0),
    stockValue: money('stock_value'),
    // Provisional cost for owner-approved negative stock: `lastCostAgorot` for `lastCostBaseQty` base units.
    lastCostAgorot: money('last_cost_agorot'),
    lastCostBaseQty: integer('last_cost_base_qty').notNull().default(1),
    createdAt: createdAt(),
  },
  (t) => [
    index('products_name_norm_idx').on(t.nameNormalized),
    index('products_category_idx').on(t.categoryId),
    check('products_last_cost_qty_chk', sql`${t.lastCostBaseQty} > 0`),
  ],
);

/** Base unit has factor 1; larger units have an integer factor. Prices are entered per unit and tier. */
export const productUnits = sqliteTable(
  'product_units',
  {
    id: id(),
    productId: integer('product_id')
      .notNull()
      .references(() => products.id, { onDelete: 'cascade' }),
    name: text('name').notNull(), // حبة، درزن، كرتونة، جالون…
    factor: integer('factor').notNull(),
    priceRetail: money('price_retail'),
    priceWholesale: money('price_wholesale'),
    priceSuperWholesale: money('price_super_wholesale'),
    isDefaultSale: bool('is_default_sale'),
    isDefaultPurchase: bool('is_default_purchase'),
    active: bool('active', true),
  },
  (t) => [
    uniqueIndex('product_units_name_uq').on(t.productId, t.name),
    uniqueIndex('product_units_one_base_uq').on(t.productId).where(sql`${t.factor} = 1`),
    check('product_units_factor_chk', sql`${t.factor} >= 1`),
    check(
      'product_units_prices_chk',
      sql`${t.priceRetail} >= 0 AND ${t.priceWholesale} >= 0 AND ${t.priceSuperWholesale} >= 0`,
    ),
  ],
);

/** Many barcodes per unit; a barcode is unique across the whole system (spec §19.2). */
export const unitBarcodes = sqliteTable('unit_barcodes', {
  id: id(),
  unitId: integer('unit_id')
    .notNull()
    .references(() => productUnits.id, { onDelete: 'cascade' }),
  barcode: text('barcode').notNull().unique(),
});

/** Expiry batches (FEFO). Quantity tracking only; cost stays weighted-average on the product. */
export const batches = sqliteTable(
  'batches',
  {
    id: id(),
    productId: integer('product_id')
      .notNull()
      .references(() => products.id),
    expiryDate: text('expiry_date'), // YYYY-MM-DD; null = unknown (opening stock / oversold cover)
    qtyReceived: qty('qty_received'),
    qtyRemaining: qty('qty_remaining'),
    sourceType: text('source_type').notNull(), // purchase | opening | adjustment
    sourceId: integer('source_id'),
    createdAt: createdAt(),
  },
  (t) => [
    index('batches_fefo_idx').on(t.productId, t.expiryDate),
    check('batches_qty_chk', sql`${t.qtyRemaining} >= 0 AND ${t.qtyRemaining} <= ${t.qtyReceived}`),
  ],
);

export const STOCK_MOVEMENT_TYPES = [
  'opening',
  'purchase',
  'purchase_return',
  'sale',
  'sale_return',
  'sale_void',
  'damage',
  'count',
  'cost_variance',
  'cost_adjust',
  'unit_rescale',
] as const;

/** Every change to stock_qty / stock_value. qtyBase and value are signed. */
export const stockMovements = sqliteTable(
  'stock_movements',
  {
    id: id(),
    productId: integer('product_id')
      .notNull()
      .references(() => products.id),
    type: text('type', { enum: STOCK_MOVEMENT_TYPES }).notNull(),
    refType: text('ref_type'),
    refId: integer('ref_id'),
    qtyBase: integer('qty_base').notNull(),
    value: integer('value').notNull(),
    qtyAfter: integer('qty_after').notNull(),
    valueAfter: integer('value_after').notNull(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [index('stock_mov_product_idx').on(t.productId, t.createdAt)],
);
