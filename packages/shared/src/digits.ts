/** Converts Arabic-Indic (٠-٩) and Persian (۰-۹) digits and the Arabic decimal/thousands separators to ASCII. */
export function toAsciiDigits(input: string): string {
  return input
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/٫/g, '.') // Arabic decimal separator
    .replace(/٬/g, ','); // Arabic thousands separator
}

/** Parses a decimal string into an integer scaled by 10^decimals. Exact (no floating point). */
export function parseScaled(input: string, decimals: number, label = 'القيمة'): number {
  const s = toAsciiDigits(input).trim().replace(/,/g, '');
  const m = /^(-)?(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) throw new Error(`${label} غير صالحة: "${input}"`);
  const [, sign, whole, frac = ''] = m;
  if (frac.length > decimals) throw new Error(`${label} تحتوي على أكثر من ${decimals} خانات عشرية: "${input}"`);
  const scaled = Number(whole) * 10 ** decimals + Number(frac.padEnd(decimals, '0') || '0');
  if (!Number.isSafeInteger(scaled)) throw new Error(`${label} كبيرة جداً: "${input}"`);
  return sign ? -scaled : scaled;
}

/** Formats an integer scaled by 10^decimals with thousands separators. */
export function formatScaled(value: number, decimals: number): string {
  const neg = value < 0;
  const abs = Math.abs(value);
  const base = 10 ** decimals;
  const whole = Math.floor(abs / base).toLocaleString('en-US');
  const frac = decimals > 0 ? '.' + String(abs % base).padStart(decimals, '0') : '';
  return (neg ? '-' : '') + whole + frac;
}

/** Integer division rounded half away from zero, using BigInt to avoid overflow. */
export function divRoundHalfUp(numerator: bigint, denominator: bigint): bigint {
  if (denominator === 0n) throw new Error('division by zero');
  if (denominator < 0n) {
    numerator = -numerator;
    denominator = -denominator;
  }
  const neg = numerator < 0n;
  const n = neg ? -numerator : numerator;
  const q = (n * 2n + denominator) / (denominator * 2n);
  return neg ? -q : q;
}

/** round(a * b / c) half away from zero, exact for safe integers. */
export function mulDivRound(a: number, b: number, c: number): number {
  return Number(divRoundHalfUp(BigInt(a) * BigInt(b), BigInt(c)));
}
