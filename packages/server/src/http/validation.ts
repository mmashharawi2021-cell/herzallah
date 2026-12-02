import { z } from 'zod';

/** A real calendar date "YYYY-MM-DD" (the shape alone would accept 2026-13-40 or 2026-02-31). */
export const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((s) => {
  const [y, m, d] = s.split('-').map(Number) as [number, number, number];
  const date = new Date(y, m - 1, d);
  return date.getFullYear() === y && date.getMonth() === m - 1 && date.getDate() === d;
}, 'تاريخ غير صالح');
