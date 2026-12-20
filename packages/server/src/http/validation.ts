import { z } from 'zod';
import { MAX_AGOROT, MAX_QTY } from '@herzallah/shared';

/** A real calendar date "YYYY-MM-DD" (the shape alone would accept 2026-13-40 or 2026-02-31). */
export const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((s) => {
  const [y, m, d] = s.split('-').map(Number) as [number, number, number];
  const date = new Date(y, m - 1, d);
  return date.getFullYear() === y && date.getMonth() === m - 1 && date.getDate() === d;
}, 'تاريخ غير صالح');

/** Money in agorot (or a foreign box's minor units), 0 … 1,000,000,000.00. Sums are still checked in the services. */
export const amount = z.number().int().min(0).max(MAX_AGOROT);
/** Same, strictly positive. */
export const positiveAmount = amount.positive();
/** A signed balance (opening balances may be negative). */
export const signedAmount = z.number().int().min(-MAX_AGOROT).max(MAX_AGOROT);
/** A whole quantity typed on a line. */
export const lineQty = z.number().int().min(1).max(MAX_QTY);
/** Whole or fractional quantity (up to 3 decimals, e.g. 0.5, 0.25, 1.5, 2) for sales & sales returns. */
export const fractionalQty = z.number().positive().max(MAX_QTY).refine(
  (n) => Math.abs(Math.round(n * 1000) - n * 1000) < 1e-6,
  'الكمية تقبل حتى 3 خانات عشرية فقط',
);
/** Exchange rate × 1,000,000 (ILS per unit): at most 1000 ₪ per unit. */
export const rateMicro = z.number().int().positive().max(1_000_000_000);
/** One payment line (box + amount in that box's currency). */
export const paymentLine = z.object({
  methodId: z.number().int(), amount: positiveAmount, rateMicro: rateMicro.optional(), reference: z.string().max(60).optional(),
});
