import { matchesAll, normalizeArabic, type Agorot } from '@herzallah/shared';
import { sql } from 'drizzle-orm';
import { customers, suppliers, type PriceTier } from '../db/schema';
import { today, type DbLike } from './context';
import { postLedger } from './ledger';
import { nextNumber } from './sequences';

export function createCustomer(
  db: DbLike,
  input: {
    name: string; phone?: string; address?: string; priceTier?: PriceTier; creditLimit?: Agorot;
    openingBalance?: Agorot; openingDate?: string; isWalkIn?: boolean; notes?: string; userId: number;
  },
): number {
  return db.transaction((tx) => {
    const code = `C${String(nextNumber(tx, 'customer')).padStart(4, '0')}`;
    const openingDate = input.openingDate ?? today();
    const id = tx
      .insert(customers)
      .values({
        code, name: input.name, nameNormalized: normalizeArabic(input.name), phone: input.phone ?? null,
        address: input.address ?? null, priceTier: input.priceTier ?? 'retail', creditLimit: input.creditLimit ?? 0,
        openingBalance: input.openingBalance ?? 0, openingDate, isWalkIn: input.isWalkIn ?? false, notes: input.notes ?? null,
      })
      .returning({ id: customers.id })
      .get().id;
    const ob = input.openingBalance ?? 0;
    postLedger(tx, {
      partyType: 'customer', partyId: id, date: openingDate, docType: 'opening', docId: null,
      debit: ob > 0 ? ob : 0, credit: ob < 0 ? -ob : 0, description: 'رصيد افتتاحي', userId: input.userId,
    });
    return id;
  });
}

export function createSupplier(
  db: DbLike,
  input: { name: string; phone?: string; address?: string; openingBalance?: Agorot; openingDate?: string; notes?: string; userId: number },
): number {
  return db.transaction((tx) => {
    const openingDate = input.openingDate ?? today();
    const id = tx
      .insert(suppliers)
      .values({
        name: input.name, nameNormalized: normalizeArabic(input.name), phone: input.phone ?? null, address: input.address ?? null,
        openingBalance: input.openingBalance ?? 0, openingDate, notes: input.notes ?? null,
      })
      .returning({ id: suppliers.id })
      .get().id;
    const ob = input.openingBalance ?? 0; // positive = shop owes supplier = credit
    postLedger(tx, {
      partyType: 'supplier', partyId: id, date: openingDate, docType: 'opening', docId: null,
      credit: ob > 0 ? ob : 0, debit: ob < 0 ? -ob : 0, description: 'رصيد افتتاحي', userId: input.userId,
    });
    return id;
  });
}

/** Customers with current balance, searchable (tokenized) by name / code / phone. */
export function listCustomers(db: DbLike, opts: { q?: string; includeInactive?: boolean } = {}) {
  const rows = db.all<{ id: number; code: string; name: string; nameNormalized: string; phone: string | null; priceTier: PriceTier; creditLimit: number; isWalkIn: number; active: number; balance: number }>(sql`
    SELECT c.id, c.code, c.name, c.name_normalized AS nameNormalized, c.phone, c.price_tier AS priceTier, c.credit_limit AS creditLimit,
      c.is_walk_in AS isWalkIn, c.active,
      COALESCE((SELECT SUM(debit - credit) FROM party_ledger l WHERE l.party_type = 'customer' AND l.party_id = c.id), 0) AS balance
    FROM customers c ORDER BY c.is_walk_in DESC, c.name`);
  const q = opts.q?.trim();
  return rows
    .filter((r) => opts.includeInactive || r.active)
    .filter((r) => !q || matchesAll(`${r.nameNormalized} ${r.code.toLowerCase()} ${r.phone ?? ''}`, q))
    .map(({ nameNormalized: _, ...r }) => ({ ...r, isWalkIn: !!r.isWalkIn, active: !!r.active }));
}
