import { sql } from 'drizzle-orm';
import { integer } from 'drizzle-orm/sqlite-core';

/** Auto-increment integer primary key. */
export const id = () => integer('id').primaryKey({ autoIncrement: true });

/** Money in agorot (integer). Never REAL. */
export const money = (name: string) => integer(name).notNull().default(0);

/** Quantity in base units (integer). */
export const qty = (name: string) => integer(name).notNull();

/** Epoch milliseconds, defaults to now. */
export const createdAt = () =>
  integer('created_at', { mode: 'number' })
    .notNull()
    .default(sql`(CAST(unixepoch('subsec') * 1000 AS INTEGER))`);

export const bool = (name: string, def = false) => integer(name, { mode: 'boolean' }).notNull().default(def);

export const PRICE_TIERS = ['retail', 'wholesale', 'super_wholesale'] as const;
export type PriceTier = (typeof PRICE_TIERS)[number];

export const CURRENCY_CODES = ['ILS', 'USD', 'JOD'] as const;

/** SQL `IN (...)` list for CHECK constraints. */
export const inList = (values: readonly string[]) => sql.raw(values.map((v) => `'${v}'`).join(', '));
