import { eq, sql } from 'drizzle-orm';
import { settings } from '../db/schema';
import { BusinessError, type DbLike } from '../services/context';
import { DEMO_FLAG } from './demo';
import { ensureDefaults } from './defaults';

/** Child tables first so foreign keys are never violated. */
const WIPE_ORDER = [
  'credit_notes',
  'party_transfers',
  'invoice_item_batches', 'return_item_batches', 'sales_return_items', 'sales_returns',
  'sales_invoice_items', 'sales_invoices',
  'purchase_return_items', 'purchase_returns', 'purchase_items', 'purchase_invoices',
  'stock_count_lines', 'stock_count_sessions', 'stock_adjustment_items', 'stock_adjustments', 'stock_movements', 'batches',
  'unit_barcodes', 'product_units', 'products', 'categories',
  'clearing_vouchers', 'cash_transactions', 'box_transfers', 'session_counts', 'expenses', 'vouchers', 'cash_sessions',
  'party_ledger', 'suppliers', 'audit_log', 'exchange_rates',
] as const;

/**
 * "مسح البيانات التجريبية والبدء": wipes all movements, catalog, customers and suppliers, keeping users,
 * settings, payment methods, expense categories and the walk-in customer. Allowed only while the demo
 * flag is set, so it can never wipe a shop that already started real work.
 */
export function clearDemoData(db: DbLike): void {
  db.transaction((tx) => {
    if (!tx.select().from(settings).where(eq(settings.key, DEMO_FLAG)).get()) {
      throw new BusinessError('لا توجد بيانات تجريبية لمسحها', 'demo.not_seeded');
    }
    for (const table of WIPE_ORDER) tx.run(sql.raw(`DELETE FROM "${table}"`));
    tx.run(sql`DELETE FROM customers WHERE is_walk_in = 0`);
    tx.run(sql`DELETE FROM doc_sequences WHERE doc_type <> 'customer'`);
    tx.delete(settings).where(eq(settings.key, DEMO_FLAG)).run();
    ensureDefaults(tx);
  });
}
