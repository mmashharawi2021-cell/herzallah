import { describe, expect, it } from 'vitest';
import { formatQty, splitBaseQty, toBaseQty, type UnitDef } from '../src/units';

const piece: UnitDef = { id: 1, name: 'حبة', factor: 1 };
const dozen: UnitDef = { id: 2, name: 'درزن', factor: 12 };
const carton: UnitDef = { id: 3, name: 'كرتونة', factor: 24 };
const units = [piece, carton, dozen]; // deliberately unsorted

describe('units', () => {
  it('converts to base quantity', () => {
    expect(toBaseQty(2, 24)).toBe(48);
    expect(toBaseQty(5, 1)).toBe(5);
  });

  it('rejects fractional or non-positive input', () => {
    expect(() => toBaseQty(1.5, 24)).toThrow();
    expect(() => toBaseQty(2, 0)).toThrow();
    expect(() => toBaseQty(0, 24)).toThrow();
    expect(() => toBaseQty(2, 2.5)).toThrow();
  });

  it('splits base quantity greedily into the largest units', () => {
    expect(splitBaseQty(77, units)).toEqual([
      { unit: carton, qty: 3 },
      { unit: piece, qty: 5 },
    ]);
    expect(splitBaseQty(12, units)).toEqual([{ unit: dozen, qty: 1 }]);
    expect(splitBaseQty(36, units)).toEqual([
      { unit: carton, qty: 1 },
      { unit: dozen, qty: 1 },
    ]);
  });

  it('formats quantities in Arabic', () => {
    expect(formatQty(77, units)).toBe('3 كرتونة + 5 حبة');
    expect(formatQty(0, units)).toBe('0 حبة');
    expect(formatQty(-5, units)).toBe('-5 حبة');
    expect(formatQty(-26, units)).toBe('-(1 كرتونة + 2 حبة)');
  });
});
