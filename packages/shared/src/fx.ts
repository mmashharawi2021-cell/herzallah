import { divRoundHalfUp, formatScaled, parseScaled } from './digits';
import type { Agorot } from './money';

export type Currency = 'ILS' | 'USD' | 'JOD';

export const CURRENCIES: readonly Currency[] = ['ILS', 'USD', 'JOD'];

/** Minor-unit decimals: agora, cent, fils. */
export const CURRENCY_DECIMALS: Record<Currency, number> = { ILS: 2, USD: 2, JOD: 3 };

export const CURRENCY_LABELS: Record<Currency, string> = { ILS: 'شيكل', USD: 'دولار', JOD: 'دينار' };

/** Exchange rates are stored as integer ILS per 1 foreign unit × RATE_SCALE. */
export const RATE_SCALE = 1_000_000;

export function parseRate(input: string): number {
  const r = parseScaled(input, 6, 'سعر الصرف');
  if (r <= 0) throw new Error('سعر الصرف يجب أن يكون أكبر من صفر');
  return r;
}

export function parseForeign(input: string, currency: Currency): number {
  return parseScaled(input, CURRENCY_DECIMALS[currency], 'المبلغ');
}

export function formatForeign(minor: number, currency: Currency): string {
  return formatScaled(minor, CURRENCY_DECIMALS[currency]);
}

/** Converts an amount in the currency's minor units to ILS agorot, half-up. */
export function toIls(foreignMinor: number, currency: Currency, rateMicro: number): Agorot {
  if (!Number.isSafeInteger(foreignMinor)) throw new Error('المبلغ يجب أن يكون عدداً صحيحاً');
  if (!Number.isSafeInteger(rateMicro) || rateMicro <= 0) throw new Error('سعر الصرف غير صالح');
  if (currency === 'ILS') {
    if (rateMicro !== RATE_SCALE) throw new Error('سعر صرف الشيكل يجب أن يكون 1');
    return foreignMinor;
  }
  // agorot = minor / 10^d × rate / SCALE × 100
  const num = BigInt(foreignMinor) * BigInt(rateMicro) * 100n;
  const den = 10n ** BigInt(CURRENCY_DECIMALS[currency]) * BigInt(RATE_SCALE);
  return Number(divRoundHalfUp(num, den));
}
