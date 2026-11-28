import { formatScaled, mulDivRound, parseScaled } from './digits';

/** Amount in agorot (1 ₪ = 100 agorot). Always an integer. */
export type Agorot = number;

export function assertAgorot(n: number, label = 'المبلغ'): Agorot {
  if (!Number.isSafeInteger(n)) throw new Error(`${label} يجب أن يكون عدداً صحيحاً بالأغورة: ${n}`);
  return n;
}

export function assertPositiveInt(n: number, label: string): number {
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`${label} يجب أن يكون عدداً صحيحاً موجباً: ${n}`);
  return n;
}

/** "1,234.05" / "12.5" / "٤٥.٥" -> agorot. Throws on more than 2 decimals. */
export function parseShekel(input: string): Agorot {
  return parseScaled(input, 2, 'المبلغ');
}

/** 123450 -> "1,234.50" */
export function formatShekel(a: Agorot): string {
  return formatScaled(assertAgorot(a), 2);
}

export function lineTotal(unitPrice: Agorot, qty: number): Agorot {
  assertAgorot(unitPrice, 'السعر');
  if (!Number.isSafeInteger(qty)) throw new Error(`الكمية يجب أن تكون عدداً صحيحاً: ${qty}`);
  return assertAgorot(unitPrice * qty);
}

/** percent of amount, half-up (away from zero). percent may have up to 2 decimals (basis points). */
export function percentOf(amount: Agorot, percent: number): Agorot {
  assertAgorot(amount);
  const bp = Math.round(percent * 100);
  if (Math.abs(bp - percent * 100) > 1e-9) throw new Error(`النسبة تقبل خانتين عشريتين فقط: ${percent}`);
  return mulDivRound(amount, bp, 10000);
}

export function sum(values: Agorot[]): Agorot {
  return values.reduce((acc, v) => acc + assertAgorot(v), 0);
}
