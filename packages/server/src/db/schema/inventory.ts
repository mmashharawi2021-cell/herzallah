import { sql } from 'drizzle-orm';
import { check, index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { createdAt, id, inList } from './_common';
import { batches, categories, products } from './catalog';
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

export const STOCK_COUNT_STATUS = ['open', 'posted', 'cancelled'] as const;

/**
 * جرد (stock-count session): counted over time, autosaved; nothing touches stock or values until an authorised user
 * approves it. Then the differences post as one stock adjustment (`adjustmentId`), and the session stays as history.
 */
export const stockCountSessions = sqliteTable(
  'stock_count_sessions',
  {
    id: id(),
    number: integer('number').notNull().unique(),
    status: text('status', { enum: STOCK_COUNT_STATUS }).notNull().default('open'),
    /** «كل الأصناف» or the category the count was loaded from (lines can still be added by scan / search). */
    categoryId: integer('category_id').references(() => categories.id),
    title: text('title').notNull(),
    notes: text('notes'),
    createdBy: integer('created_by').notNull().references(() => users.id),
    createdAt: createdAt(),
    updatedAt: integer('updated_at', { mode: 'number' }),
    postedBy: integer('posted_by').references(() => users.id),
    approvedBy: integer('approved_by').references(() => users.id),
    postedAt: integer('posted_at', { mode: 'number' }),
    adjustmentId: integer('adjustment_id').references(() => stockAdjustments.id),
  },
  (t) => [check('stock_count_status_chk', sql`${t.status} IN (${inList(STOCK_COUNT_STATUS)})`)],
);

export const stockCountLines = sqliteTable(
  'stock_count_lines',
  {
    id: id(),
    sessionId: integer('session_id').notNull().references(() => stockCountSessions.id, { onDelete: 'cascade' }),
    productId: integer('product_id').notNull().references(() => products.id),
    /** NULL = not counted yet (different from a counted 0). Base units. */
    countedBase: integer('counted_base'),
    /** System quantity when the line was loaded / last counted: the difference is counted − this, so sales made after
     *  counting a shelf are never booked as a shortage. */
    systemBase: integer('system_base').notNull(),
    countedAt: integer('counted_at', { mode: 'number' }),
    countedBy: integer('counted_by').references(() => users.id),
    /** Frozen at approval (posted sessions show these, never today's stock / cost): stock just before the adjustment … */
    approvalBase: integer('approval_base'),
    /** … and the value booked for this line (agorot, signed; 0 when nothing changed). */
    valueDiff: integer('value_diff'),
  },
  (t) => [
    uniqueIndex('stock_count_line_uq').on(t.sessionId, t.productId),
    index('stock_count_line_session_idx').on(t.sessionId),
    check('stock_count_counted_chk', sql`${t.countedBase} IS NULL OR ${t.countedBase} >= 0`),
  ],
);
