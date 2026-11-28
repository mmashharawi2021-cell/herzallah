import { sql } from 'drizzle-orm';
import type { Agorot } from '@herzallah/shared';
import { partyLedger } from '../db/schema';
import type { DbLike } from './context';

export type PartyType = 'customer' | 'supplier';

export function postLedger(
  db: DbLike,
  row: {
    partyType: PartyType; partyId: number; date: string; docType: string; docId: number | null;
    debit?: Agorot; credit?: Agorot; description?: string; sessionId?: number | null; userId: number;
  },
): void {
  if (!row.debit && !row.credit) return;
  db.insert(partyLedger)
    .values({ ...row, debit: row.debit ?? 0, credit: row.credit ?? 0, sessionId: row.sessionId ?? null, description: row.description ?? null })
    .run();
}

/**
 * Party balance from the ledger (spec §5: always the sum of movements).
 * Customer: positive = customer owes the shop. Supplier: positive = shop owes the supplier.
 */
export function partyBalance(db: DbLike, partyType: PartyType, partyId: number): Agorot {
  const r = db.get<{ v: number | null }>(sql`
    SELECT SUM(debit - credit) AS v FROM party_ledger WHERE party_type = ${partyType} AND party_id = ${partyId}`);
  const v = r.v ?? 0;
  return partyType === 'customer' ? v : -v;
}
