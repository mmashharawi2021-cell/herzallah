import { sql } from 'drizzle-orm';
import { check, index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { PRICE_TIERS, bool, createdAt, id, inList, money } from './_common';
import { users } from './system';

export const customers = sqliteTable(
  'customers',
  {
    id: id(),
    code: text('code').notNull().unique(),
    name: text('name').notNull(),
    nameNormalized: text('name_normalized').notNull(),
    phone: text('phone'),
    address: text('address'),
    priceTier: text('price_tier', { enum: PRICE_TIERS }).notNull().default('retail'),
    creditLimit: money('credit_limit'), // 0 = no credit allowed
    openingBalance: money('opening_balance'), // positive = customer owes the shop
    openingDate: text('opening_date'),
    isWalkIn: bool('is_walk_in'), // the default "زبون نقدي"
    active: bool('active', true),
    notes: text('notes'),
    createdAt: createdAt(),
    /** «حذف العميل والاحتفاظ بحركاته»: hidden from every list and cannot buy; its documents stay (v1.5, migration 0006). */
    deletedAt: integer('deleted_at'),
  },
  (t) => [
    index('customers_name_norm_idx').on(t.nameNormalized),
    check('customers_tier_chk', sql`${t.priceTier} IN (${inList(PRICE_TIERS)})`),
    check('customers_credit_chk', sql`${t.creditLimit} >= 0`),
  ],
);

export const suppliers = sqliteTable('suppliers', {
  id: id(),
  name: text('name').notNull(),
  nameNormalized: text('name_normalized').notNull(),
  phone: text('phone'),
  address: text('address'),
  openingBalance: money('opening_balance'), // positive = shop owes the supplier
  openingDate: text('opening_date'),
  active: bool('active', true),
  notes: text('notes'),
  createdAt: createdAt(),
});

export const PARTY_TYPES = ['customer', 'supplier'] as const;

/**
 * Party ledger in ILS agorot. For customers: debit = owes more (sale), credit = owes less (receipt, return).
 * For suppliers: credit = shop owes more (purchase), debit = shop owes less (payment, purchase return).
 * Balance is always SUM(debit - credit) (spec §5); FIFO aging is computed from these rows (spec §19.6).
 */
export const partyLedger = sqliteTable(
  'party_ledger',
  {
    id: id(),
    partyType: text('party_type', { enum: PARTY_TYPES }).notNull(),
    partyId: integer('party_id').notNull(),
    date: text('date').notNull(), // business date YYYY-MM-DD
    docType: text('doc_type').notNull(), // opening | sale | sale_return | sale_void | purchase | purchase_return | receipt | payment
    docId: integer('doc_id'),
    debit: money('debit'),
    credit: money('credit'),
    description: text('description'),
    sessionId: integer('session_id'),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [
    index('party_ledger_party_idx').on(t.partyType, t.partyId, t.date),
    check('party_ledger_amounts_chk', sql`${t.debit} >= 0 AND ${t.credit} >= 0`),
  ],
);
