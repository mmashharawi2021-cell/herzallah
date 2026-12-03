import { formatScaled, mulDivRound, parseScaled } from './digits';

/** Amount in agorot (1 ₪ = 100 agorot). Always an integer. */
export type Agorot = number;

/**
 * A money / quantity value that integer math cannot hold exactly (not an integer, or beyond 2^53).
 * The server maps it to HTTP 400 with this Arabic message, never to a 500.
 */
export class AmountError extends Error {
  readonly code = 'amount.invalid';
  constructor(message: string) {
    super(message);
    this.name = 'AmountError';
  }
}

/** Largest amount accepted on any input: 1,000,000,000.00 ₪ (far inside 2^53 agorot, with room for sums). */
export const MAX_AGOROT = 100_000_000_000;
/** Largest quantity typed on a document line. */
export const MAX_QTY = 1_000_000;

const tooBig = (n: number) => !Number.isFinite(n) || (Number.isInteger(n) && !Number.isSafeInteger(n));

export function assertAgorot(n: number, label = 'المبلغ'): Agorot {
  if (!Number.isSafeInteger(n)) {
    throw new AmountError(tooBig(n) ? `${label}: الرقم كبير جداً` : `${label} يجب أن يكون عدداً صحيحاً بالأغورة: ${n}`);
  }
  return n;
}

export function assertPositiveInt(n: number, label: string): number {
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new AmountError(tooBig(n) && n > 0 ? `${label}: الرقم كبير جداً` : `${label} يجب أن يكون عدداً صحيحاً موجباً: ${n}`);
  }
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
  if (!Number.isSafeInteger(qty)) throw new AmountError(`الكمية يجب أن تكون عدداً صحيحاً: ${qty}`);
  return assertAgorot(unitPrice * qty, 'إجمالي السطر');
}

/**
 * A percentage setting made safe for `percentOf`: clamped to 0–100 and rounded half-up to 2 decimals
 * (7.555 → 7.56). Anything that is not a finite number becomes `fallback`.
 */
export function normalizePercent(percent: unknown, fallback = 0): number {
  const n = typeof percent === 'number' && Number.isFinite(percent) ? percent : fallback;
  const clamped = Math.min(100, Math.max(0, n));
  return Math.round(Number((clamped * 100).toPrecision(12))) / 100;
}

/** percent of amount, half-up (away from zero). percent may have up to 2 decimals (basis points). */
export function percentOf(amount: Agorot, percent: number): Agorot {
  assertAgorot(amount);
  const bp = Math.round(percent * 100);
  if (Math.abs(bp - percent * 100) > 1e-9) throw new Error(`النسبة تقبل خانتين عشريتين فقط: ${percent}`);
  return mulDivRound(amount, bp, 10000);
}

/**
 * Splits `amount` across `weights` proportionally so the parts sum to `amount` exactly
 * (largest remainder; ties go to the earlier index). Used to spread an invoice discount over lines.
 */
export function allocate(amount: Agorot, weights: number[]): Agorot[] {
  assertAgorot(amount);
  const totalW = weights.reduce((a, w) => a + w, 0);
  if (weights.length === 0) return [];
  if (totalW <= 0) throw new Error('أوزان التوزيع يجب أن يكون مجموعها أكبر من صفر');
  const sign = amount < 0 ? -1 : 1;
  const abs = Math.abs(amount);
  const parts = weights.map((w) => {
    const exact = BigInt(abs) * BigInt(w);
    return { floor: Number(exact / BigInt(totalW)), rem: Number(exact % BigInt(totalW)) };
  });
  let left = abs - parts.reduce((a, p) => a + p.floor, 0);
  const order = parts.map((p, i) => ({ i, rem: p.rem })).sort((a, b) => b.rem - a.rem || a.i - b.i);
  for (const o of order) {
    if (left === 0) break;
    parts[o.i]!.floor += 1;
    left -= 1;
  }
  return parts.map((p) => sign * p.floor);
}

export function sum(values: Agorot[]): Agorot {
  return assertAgorot(values.reduce((acc, v) => acc + assertAgorot(v), 0), 'المجموع');
}
