import { sql } from 'drizzle-orm';
import { check, index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { bool, createdAt, id, inList, money } from './_common';
import { cashSessions } from './cash';
import { PARTY_TYPES, customers, suppliers } from './parties';
import { purchaseInvoices } from './purchases';
import { salesInvoices } from './sales';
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
    docAt: text('doc_at'), // HH:mm (v1.6.0, migration 0007)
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
    docAt: text('doc_at'), // HH:mm within business date (v1.6.0, migration 0007)
    amountIls: money('amount_ils'),
    discount: money('discount'), // settlement discount in agorot (v1.6.0, migration 0007)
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
    docAt: text('doc_at'), // HH:mm (v1.6.0, migration 0007)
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

/**
 * سند تحويل رصيد بين حسابين من نفس النوع (عميل ↔ عميل أو مورد ↔ مورد — v1.6.0, migration 0007).
 * لا يمس أي صندوق نقدي أو إلكتروني؛ قد يحمل مرجع فاتورة مبيعات اختياري (مثل «تحويل دين فاتورة 123 من مهند إلى أكرم»).
 */
export const partyTransfers = sqliteTable(
  'party_transfers',
  {
    id: id(),
    number: integer('number').notNull().unique(),
    partyType: text('party_type', { enum: PARTY_TYPES }).notNull(),
    fromPartyId: integer('from_party_id').notNull(),
    toPartyId: integer('to_party_id').notNull(),
    amount: money('amount'),
    date: text('date').notNull(),
    docAt: text('doc_at'), // HH:mm
    referenceInvoiceId: integer('reference_invoice_id').references(() => salesInvoices.id),
    reference: text('reference'),
    status: text('status', { enum: ['posted', 'voided'] }).notNull().default('posted'),
    voidedAt: integer('voided_at'),
    voidedBy: integer('voided_by').references(() => users.id),
    sessionId: integer('session_id').references(() => cashSessions.id),
    userId: integer('user_id').notNull().references(() => users.id),
    notes: text('notes'),
    createdAt: createdAt(),
  },
  (t) => [
    index('party_transfers_from_idx').on(t.partyType, t.fromPartyId),
    index('party_transfers_to_idx').on(t.partyType, t.toPartyId),
    check('party_transfers_type_chk', sql`${t.partyType} IN (${inList(PARTY_TYPES)})`),
    check('party_transfers_amount_chk', sql`${t.amount} > 0`),
    check('party_transfers_diff_chk', sql`${t.fromPartyId} <> ${t.toPartyId}`),
  ],
);

export const CREDIT_NOTE_KINDS = ['sale', 'purchase'] as const;

/**
 * إشعار خصم بعد تسجيل الفاتورة (v1.6.0, migration 0009, Decision D4).
 * - للمبيعات (sale): يخفض دين العميل ويُسجّل كخصم مسموح به في الأرباح والخسائر.
 * - للمشتريات (purchase): يخفض دين المورد؛ حصة البضاعة المتبقية بالمخزن تخفض قيمة المخزون (cost_adjust)
 *   وحصة البضاعة المباعة تُسجّل ربح «خصم مكتسب» في الأرباح والخسائر (profitEarned).
 * لا يمس أي صندوق نقدي.
 */
export const creditNotes = sqliteTable(
  'credit_notes',
  {
    id: id(),
    number: integer('number').notNull().unique(),
    kind: text('kind', { enum: CREDIT_NOTE_KINDS }).notNull(),
    invoiceId: integer('invoice_id').references(() => salesInvoices.id),
    purchaseId: integer('purchase_id').references(() => purchaseInvoices.id),
    partyType: text('party_type', { enum: PARTY_TYPES }).notNull(),
    partyId: integer('party_id').notNull(),
    amount: money('amount'),
    stockAdjusted: money('stock_adjusted'),
    profitEarned: money('profit_earned'),
    date: text('date').notNull(),
    docAt: text('doc_at'),
    reason: text('reason'),
    status: text('status', { enum: ['posted', 'voided'] }).notNull().default('posted'),
    voidedAt: integer('voided_at'),
    voidedBy: integer('voided_by').references(() => users.id),
    sessionId: integer('session_id').references(() => cashSessions.id),
    userId: integer('user_id').notNull().references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [
    index('credit_notes_invoice_idx').on(t.invoiceId),
    index('credit_notes_purchase_idx').on(t.purchaseId),
    index('credit_notes_party_idx').on(t.partyType, t.partyId),
    check('credit_notes_kind_chk', sql`${t.kind} IN (${inList(CREDIT_NOTE_KINDS)})`),
    check('credit_notes_party_chk', sql`${t.partyType} IN (${inList(PARTY_TYPES)})`),
    check('credit_notes_amount_chk', sql`${t.amount} > 0`),
    check('credit_notes_split_chk', sql`${t.stockAdjusted} >= 0 AND ${t.profitEarned} >= 0`),
  ],
);
