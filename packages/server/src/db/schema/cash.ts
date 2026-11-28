import { sql } from 'drizzle-orm';
import { check, index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { CURRENCY_CODES, bool, createdAt, id, inList, money } from './_common';
import { users } from './system';

export const PAYMENT_KINDS = ['cash', 'electronic', 'credit'] as const;

/**
 * Payment methods. Every non-credit method is also a "box" with its own balance
 * (نقدي شيكل، نقدي دولار، نقدي دينار، بنك فلسطين، بال باي، جوال باي، …). Owner and cashier may add new ones.
 */
export const paymentMethods = sqliteTable(
  'payment_methods',
  {
    id: id(),
    name: text('name').notNull().unique(),
    kind: text('kind', { enum: PAYMENT_KINDS }).notNull(),
    currency: text('currency', { enum: CURRENCY_CODES }).notNull().default('ILS'),
    active: bool('active', true),
    sort: integer('sort').notNull().default(0),
    createdBy: integer('created_by').references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [
    check('pm_kind_chk', sql`${t.kind} IN (${inList(PAYMENT_KINDS)})`),
    check('pm_currency_chk', sql`${t.currency} IN (${inList(CURRENCY_CODES)})`),
    check('pm_credit_ils_chk', sql`${t.kind} <> 'credit' OR ${t.currency} = 'ILS'`),
  ],
);

/** Last rate used per currency (suggested to the cashier). ILS per 1 unit × 1,000,000. */
export const exchangeRates = sqliteTable('exchange_rates', {
  currency: text('currency', { enum: CURRENCY_CODES }).primaryKey(),
  rateMicro: integer('rate_micro').notNull(),
  updatedAt: createdAt(),
  updatedBy: integer('updated_by').references(() => users.id),
});

export const SESSION_STATUS = ['open', 'closed'] as const;

/** One business-day session for the whole shop (spec §11). At most one open at a time. */
export const cashSessions = sqliteTable(
  'cash_sessions',
  {
    id: id(),
    businessDate: text('business_date').notNull(), // YYYY-MM-DD of opening
    status: text('status', { enum: SESSION_STATUS }).notNull().default('open'),
    openedAt: createdAt(),
    openedBy: integer('opened_by')
      .notNull()
      .references(() => users.id),
    closedAt: integer('closed_at'),
    closedBy: integer('closed_by').references(() => users.id),
    notes: text('notes'),
  },
  (t) => [
    uniqueIndex('cash_sessions_one_open_uq').on(t.status).where(sql`${t.status} = 'open'`),
    check('cash_sessions_status_chk', sql`${t.status} IN (${inList(SESSION_STATUS)})`),
  ],
);

/**
 * Opening float and closing count per box, in the box's own currency minor units, so USD/JOD
 * boxes reconcile against the physical notes (spec §19.1).
 */
export const sessionCounts = sqliteTable(
  'session_counts',
  {
    id: id(),
    sessionId: integer('session_id')
      .notNull()
      .references(() => cashSessions.id),
    paymentMethodId: integer('payment_method_id')
      .notNull()
      .references(() => paymentMethods.id),
    openingAmount: integer('opening_amount').notNull().default(0),
    expectedAmount: integer('expected_amount'),
    countedAmount: integer('counted_amount'),
    variance: integer('variance'), // counted - expected
  },
  (t) => [uniqueIndex('session_counts_uq').on(t.sessionId, t.paymentMethodId)],
);

export const CASH_DIRECTIONS = ['in', 'out'] as const;

/**
 * Every money movement in or out of a box (spec §19.1):
 * `foreignAmount` in the box currency minor units (= ilsAmount for ILS), `exchangeRateMicro`
 * (1,000,000 for ILS), and `ilsAmount` in agorot used for invoices and party balances.
 */
export const cashTransactions = sqliteTable(
  'cash_transactions',
  {
    id: id(),
    sessionId: integer('session_id')
      .notNull()
      .references(() => cashSessions.id),
    paymentMethodId: integer('payment_method_id')
      .notNull()
      .references(() => paymentMethods.id),
    direction: text('direction', { enum: CASH_DIRECTIONS }).notNull(),
    currency: text('currency', { enum: CURRENCY_CODES }).notNull(),
    foreignAmount: integer('foreign_amount').notNull(),
    exchangeRateMicro: integer('exchange_rate_micro').notNull(),
    ilsAmount: money('ils_amount'),
    docType: text('doc_type').notNull(), // sale | sale_return | receipt | payment | expense | purchase | transfer | opening_float
    docId: integer('doc_id'),
    reference: text('reference'), // transfer / wallet reference number
    userId: integer('user_id')
      .notNull()
      .references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [
    index('cash_tx_session_idx').on(t.sessionId, t.paymentMethodId),
    index('cash_tx_doc_idx').on(t.docType, t.docId),
    check('cash_tx_dir_chk', sql`${t.direction} IN (${inList(CASH_DIRECTIONS)})`),
    check('cash_tx_amounts_chk', sql`${t.foreignAmount} > 0 AND ${t.ilsAmount} >= 0 AND ${t.exchangeRateMicro} > 0`),
    check('cash_tx_ils_rate_chk', sql`${t.currency} <> 'ILS' OR (${t.exchangeRateMicro} = 1000000 AND ${t.foreignAmount} = ${t.ilsAmount})`),
  ],
);

/** Moving money between boxes (owner withdrawal, deposit to bank…). Two cash_transactions rows reference it. */
export const boxTransfers = sqliteTable('box_transfers', {
  id: id(),
  number: integer('number').notNull().unique(),
  sessionId: integer('session_id')
    .notNull()
    .references(() => cashSessions.id),
  fromMethodId: integer('from_method_id').references(() => paymentMethods.id),
  toMethodId: integer('to_method_id').references(() => paymentMethods.id),
  ilsAmount: money('ils_amount'),
  notes: text('notes'),
  userId: integer('user_id')
    .notNull()
    .references(() => users.id),
  createdAt: createdAt(),
});
