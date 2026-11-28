import { sql } from 'drizzle-orm';
import { check, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { createdAt, id, inList } from './_common';
import { batches, products } from './catalog';
import { users } from './system';

export const ADJUSTMENT_TYPES = ['damage', 'count', 'opening'] as const;

/** Damage write-offs, physical stock counts and opening stock. */
export const stockAdjustments = sqliteTable(
  'stock_adjustments',
  {
    id: id(),
    number: integer('number').notNull().unique(),
    type: text('type', { enum: ADJUSTMENT_TYPES }).notNull(),
    reason: text('reason'), // تالف، منتهي الصلاحية، كسر…
    userId: integer('user_id')
      .notNull()
      .references(() => users.id),
    approvedByUserId: integer('approved_by_user_id').references(() => users.id),
    notes: text('notes'),
    createdAt: createdAt(),
  },
  (t) => [check('adj_type_chk', sql`${t.type} IN (${inList(ADJUSTMENT_TYPES)})`)],
);

export const stockAdjustmentItems = sqliteTable('stock_adjustment_items', {
  id: id(),
  adjustmentId: integer('adjustment_id')
    .notNull()
    .references(() => stockAdjustments.id, { onDelete: 'cascade' }),
  productId: integer('product_id')
    .notNull()
    .references(() => products.id),
  systemBaseQty: integer('system_base_qty'), // for counts: qty before
  countedBaseQty: integer('counted_base_qty'), // for counts: physical qty
  qtyDelta: integer('qty_delta').notNull(), // signed base units
  valueDelta: integer('value_delta').notNull(), // signed agorot
  batchId: integer('batch_id').references(() => batches.id),
  expiryDate: text('expiry_date'),
});
