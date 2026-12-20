import { sql } from 'drizzle-orm';
import type { DbLike } from './context';

export type DocType =
  | 'sale'
  | 'sale_return'
  | 'purchase'
  | 'purchase_return'
  | 'receipt'
  | 'payment'
  | 'adjustment'
  | 'expense'
  | 'transfer'
  | 'customer'
  | 'product'
  | 'barcode'
  | 'clearing'
  | 'party_transfer'
  | 'credit_note'
  | 'stock_count';

/** Returns the next number of an independent per-document sequence (starts at 1). */
export function nextNumber(db: DbLike, docType: DocType): number {
  const row = db.get<{ n: number }>(sql`
    INSERT INTO doc_sequences (doc_type, next_number) VALUES (${docType}, 2)
    ON CONFLICT(doc_type) DO UPDATE SET next_number = next_number + 1
    RETURNING next_number - 1 AS n`);
  return row.n;
}
