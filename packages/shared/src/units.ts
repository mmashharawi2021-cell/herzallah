import { mulDivRound } from './digits';
import { AmountError, assertAgorot, assertPositiveInt, type Agorot } from './money';

export interface UnitDef {
  id: number;
  name: string;
  /** How many base units this unit contains. Base unit = 1. */
  factor: number;
}

/** Converts a positive decimal quantity (up to 3 decimals, e.g. 0.5, 0.25, 1.5, 2) to integer thousandths (qty_milli). */
export function toQtyMilli(qty: number): number {
  if (!Number.isFinite(qty) || qty <= 0) throw new AmountError('الكمية يجب أن تكون أكبر من صفر');
  const milli = Math.round(qty * 1000);
  if (milli <= 0 || !Number.isSafeInteger(milli) || Math.abs(milli - qty * 1000) > 1e-6) {
    throw new AmountError('الكمية تقبل حتى 3 خانات عشرية فقط (مثل 0.5 أو 0.25)');
  }
  return milli;
}

export function fromQtyMilli(qtyMilli: number): number {
  return qtyMilli / 1000;
}

/** Formats an integer or fractional quantity cleanly without trailing zeros (e.g. 500 -> "0.5", 2000 -> "2"). */
export function formatQtyNumber(qty: number, qtyMilli?: number | null): string {
  const n = qtyMilli != null ? qtyMilli / 1000 : qty;
  return Number.isInteger(n) ? String(n) : String(Number(n.toFixed(3)));
}

/**
 * Converts integer thousandths (qty_milli) of a unit with `factor` into integer base units.
 * Refuses fractions that do not divide evenly into whole base units (e.g. 0.33 of a 12-pack).
 */
export function milliToBaseQty(qtyMilli: number, factor: number): number {
  assertPositiveInt(qtyMilli, 'الكمية');
  assertPositiveInt(factor, 'معامل التحويل');
  const prod = qtyMilli * factor;
  if (!Number.isSafeInteger(prod)) throw new AmountError('الكمية كبيرة جداً');
  if (prod % 1000 !== 0) {
    throw new AmountError(`الكمية ${qtyMilli / 1000} لا تساوي عدداً صحيحاً من الوحدة الأساسية (المعامل ${factor})`);
  }
  return prod / 1000;
}

/** Exact integer agorot line gross total for a fractional quantity (half-up). */
export function milliLineTotal(unitPrice: Agorot, qtyMilli: number): Agorot {
  assertAgorot(unitPrice, 'السعر');
  assertPositiveInt(qtyMilli, 'الكمية');
  return mulDivRound(unitPrice, qtyMilli, 1000);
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

/** 77 -> "3 كرتونة + 5 حبة"; 0 -> "0 حبة"; -26 -> "-(1 كرتونة + 2 حبة)".
 * For fraction-enabled products (which have a factor=1 sub-unit + a factor=1000 primary unit),
 * combines the sub-unit remainder into clean decimals: 9500 -> "9.5 حبة", 27500 -> "2 كرتونة + 3.5 حبة". */
export function formatQty(baseQty: number, units: UnitDef[]): string {
  const unit1000 = units.find((u) => u.factor === 1000);
  const unit1 = units.find((u) => u.factor === 1);
  if (unit1000 && unit1) {
    if (baseQty === 0) return `0 ${unit1000.name}`;
    const sign = baseQty < 0 ? -1 : 1;
    let rest = Math.abs(baseQty);
    const larger = units.filter((u) => u.factor > 1000).sort((a, b) => b.factor - a.factor);
    const parts: string[] = [];
    for (const u of larger) {
      const q = Math.floor(rest / u.factor);
      if (q > 0) {
        parts.push(`${q} ${u.name}`);
        rest -= q * u.factor;
      }
    }
    if (rest > 0) {
      const dec = Number((rest / 1000).toFixed(3));
      parts.push(`${dec} ${unit1000.name}`);
    }
    const text = parts.join(' + ');
    if (sign > 0) return text;
    return parts.length === 1 ? `-${text}` : `-(${text})`;
  }

  const base = unit1;
  const parts = splitBaseQty(baseQty, units);
  if (parts.length === 0) return `0 ${base?.name ?? ''}`.trim();
  const text = parts.map((p) => `${Math.abs(p.qty)} ${p.unit.name}`).join(' + ');
  if (baseQty >= 0) return text;
  return parts.length === 1 ? `-${text}` : `-(${text})`;
}
