import { describe, expect, it } from 'vitest';
import { allocate, assertAgorot, formatShekel, lineTotal, normalizePercent, parseShekel, percentOf, sum } from '../src/money';

describe('money (agorot)', () => {
  it('parses shekel strings into integer agorot', () => {
    expect(parseShekel('12')).toBe(1200);
    expect(parseShekel('12.5')).toBe(1250);
    expect(parseShekel('12.50')).toBe(1250);
    expect(parseShekel('1,234.05')).toBe(123405);
    expect(parseShekel('0.1')).toBe(10);
    expect(parseShekel(' -3 ')).toBe(-300);
    expect(parseShekel('٤٥.٥')).toBe(4550); // Arabic-Indic digits from keyboard
  });

  it('rejects more than two decimals and garbage', () => {
    expect(() => parseShekel('1.005')).toThrow();
    expect(() => parseShekel('abc')).toThrow();
    expect(() => parseShekel('')).toThrow();
  });

  it('formats agorot as shekel strings', () => {
    expect(formatShekel(123450)).toBe('1,234.50');
    expect(formatShekel(-300)).toBe('-3.00');
    expect(formatShekel(5)).toBe('0.05');
    expect(formatShekel(0)).toBe('0.00');
  });

  it('round-trips', () => {
    for (const s of ['0.01', '9.99', '1,000,000.00', '-12.30']) {
      expect(formatShekel(parseShekel(s))).toBe(s);
    }
  });

  it('computes percent with half-up rounding', () => {
    expect(percentOf(99, 5)).toBe(5); // 4.95 -> 5
    expect(percentOf(50, 5)).toBe(3); // 2.5 -> 3
    expect(percentOf(1000, 12.5)).toBe(125);
    expect(percentOf(333, 33.33)).toBe(111); // 110.9889 -> 111
    expect(percentOf(-50, 5)).toBe(-3); // symmetric half-up (away from zero)
    expect(() => percentOf(100, 1.234)).toThrow();
  });

  it('computes line totals and sums as integers', () => {
    expect(lineTotal(900, 3)).toBe(2700);
    expect(() => lineTotal(900, 1.5)).toThrow();
    expect(sum([1, 2, 3])).toBe(6);
    expect(sum([])).toBe(0);
  });

  it('allocates an amount proportionally with an exact sum', () => {
    expect(allocate(100, [1, 1, 1])).toEqual([34, 33, 33]);
    expect(allocate(1000, [2700, 12000, 0])).toEqual([184, 816, 0]);
    expect(allocate(-10, [1, 3])).toEqual([-3, -7]);
    const parts = allocate(997, [333, 1, 7, 50000]);
    expect(parts.reduce((a, b) => a + b, 0)).toBe(997);
    expect(allocate(5, [])).toEqual([]);
  });

  it('rejects non-integer agorot', () => {
    expect(() => assertAgorot(1.5)).toThrow();
    expect(() => assertAgorot(Number.NaN)).toThrow();
    expect(assertAgorot(15)).toBe(15);
  });
});

describe('normalizePercent (cashier discount limit)', () => {
  it('rounds to 2 decimals half-up and clamps to 0–100, so percentOf never throws', () => {
    expect(normalizePercent(7.555)).toBe(7.56);
    expect(normalizePercent(7.554)).toBe(7.55);
    expect(normalizePercent(5)).toBe(5);
    expect(normalizePercent(-3)).toBe(0);
    expect(normalizePercent(250)).toBe(100);
    expect(normalizePercent(Number.NaN, 5)).toBe(5);
    expect(normalizePercent('7' as unknown, 5)).toBe(5);
    expect(() => percentOf(10000, normalizePercent(7.555))).not.toThrow();
    expect(percentOf(10000, normalizePercent(7.555))).toBe(756);
  });
});
