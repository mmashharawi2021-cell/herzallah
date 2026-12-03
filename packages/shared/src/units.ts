import { AmountError, assertPositiveInt } from './money';

export interface UnitDef {
  id: number;
  name: string;
  /** How many base units this unit contains. Base unit = 1. */
  factor: number;
}

export function toBaseQty(qty: number, factor: number): number {
  assertPositiveInt(qty, 'الكمية');
  assertPositiveInt(factor, 'معامل التحويل');
  const base = qty * factor;
  if (!Number.isSafeInteger(base)) throw new AmountError('الكمية كبيرة جداً');
  return base;
}

/** Greedy split into the largest units first. Zero parts are omitted. Sign is applied to every part. */
export function splitBaseQty(baseQty: number, units: UnitDef[]): { unit: UnitDef; qty: number }[] {
  if (!Number.isSafeInteger(baseQty)) throw new Error(`الكمية يجب أن تكون عدداً صحيحاً: ${baseQty}`);
  const sorted = [...units].sort((a, b) => b.factor - a.factor);
  const sign = baseQty < 0 ? -1 : 1;
  let rest = Math.abs(baseQty);
  const parts: { unit: UnitDef; qty: number }[] = [];
  for (const unit of sorted) {
    const q = Math.floor(rest / unit.factor);
    if (q > 0) {
      parts.push({ unit, qty: sign * q });
      rest -= q * unit.factor;
    }
  }
  return parts;
}

/** 77 -> "3 كرتونة + 5 حبة"; 0 -> "0 حبة"; -26 -> "-(1 كرتونة + 2 حبة)" */
export function formatQty(baseQty: number, units: UnitDef[]): string {
  const base = units.find((u) => u.factor === 1);
  const parts = splitBaseQty(baseQty, units);
  if (parts.length === 0) return `0 ${base?.name ?? ''}`.trim();
  const text = parts.map((p) => `${Math.abs(p.qty)} ${p.unit.name}`).join(' + ');
  if (baseQty >= 0) return text;
  return parts.length === 1 ? `-${text}` : `-(${text})`;
}
