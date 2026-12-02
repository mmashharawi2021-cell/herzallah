import { sql } from 'drizzle-orm';
import { check, index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { bool, createdAt, id, inList, money } from './_common';
import { cashSessions } from './cash';
import { PARTY_TYPES, customers, suppliers } from './parties';
import { users } from './system';

export const expenseCategories = sqliteTable('expense_categories', {
  id: id(),
  name: text('name').notNull().unique(), // إيجار، كهرباء/مولد، رواتب، إنترنت، نقل، أخرى
  active: bool('active', true),
});

/** Shop expenses. The money leaving the box is a cash_transactions row with doc_type='expense'. */
export const expenses = sqliteTable(
  'expenses',
  {
    id: id(),
    number: integer('number').notNull().unique(),
    categoryId: integer('category_id')
      .notNull()
      .references(() => expenseCategories.id),
    date: text('date').notNull(),
    amount: money('amount'),
    sessionId: integer('session_id')
      .notNull()
      .references(() => cashSessions.id),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id),
    notes: text('notes'),
    /** A voided expense stays (numbering, audit); its money came back to the box through an expense_void cash row. */
    status: text('status', { enum: ['posted', 'voided'] }).notNull().default('posted'),
    createdAt: createdAt(),
  },
  (t) => [index('expenses_date_idx').on(t.date), check('expenses_amount_chk', sql`${t.amount} > 0`)],
);

export const VOUCHER_TYPES = ['receipt', 'payment'] as const;

/**
 * سند قبض / سند صرف. Payment lines (possibly several methods/currencies) are cash_transactions rows
 * with doc_type='receipt'|'payment' and doc_id = voucher id; the ledger row uses `amountIls`.
 */
export const vouchers = sqliteTable(
  'vouchers',
  {
    id: id(),
    type: text('type', { enum: VOUCHER_TYPES }).notNull(),
    number: integer('number').notNull(),
    partyType: text('party_type', { enum: PARTY_TYPES }),
    partyId: integer('party_id'),
    date: text('date').notNull(),
    amountIls: money('amount_ils'),
    status: text('status', { enum: ['posted', 'voided'] }).notNull().default('posted'),
    sessionId: integer('session_id')
      .notNull()
      .references(() => cashSessions.id),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id),
    notes: text('notes'),
    createdAt: createdAt(),
  },
  (t) => [
    index('vouchers_party_idx').on(t.partyType, t.partyId),
    uniqueIndex('vouchers_type_number_uq').on(t.type, t.number),
    check('vouchers_type_chk', sql`${t.type} IN (${inList(VOUCHER_TYPES)})`),
    check('vouchers_amount_chk', sql`${t.amountIls} > 0`),
  ],
);

/**
 * سند مقاصة / تحويل مباشر من عميل إلى مورد (spec amendment, phase 3 part 4): the customer pays the
 * shop's supplier directly (bank app / wallet). Credits the customer ledger and debits the supplier
 * ledger in one document. No cash_transactions row — no shop box is touched.
 */
export const clearingVouchers = sqliteTable(
  'clearing_vouchers',
  {
    id: id(),
    number: integer('number').notNull().unique(),
    customerId: integer('customer_id').notNull().references(() => customers.id),
    supplierId: integer('supplier_id').notNull().references(() => suppliers.id),
    date: text('date').notNull(),
    amount: money('amount'),
    reference: text('reference'),
    status: text('status', { enum: ['posted', 'voided'] }).notNull().default('posted'),
    sessionId: integer('session_id').references(() => cashSessions.id),
    userId: integer('user_id').notNull().references(() => users.id),
    notes: text('notes'),
    createdAt: createdAt(),
  },
  (t) => [
    index('clearing_customer_idx').on(t.customerId),
    index('clearing_supplier_idx').on(t.supplierId),
    check('clearing_amount_chk', sql`${t.amount} > 0`),
  ],
);
