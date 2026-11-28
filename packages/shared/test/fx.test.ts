import { describe, expect, it } from 'vitest';
import { RATE_SCALE, formatForeign, parseForeign, parseRate, toIls } from '../src/fx';

describe('foreign currency', () => {
  it('parses rates into micro units', () => {
    expect(parseRate('3.65')).toBe(3_650_000);
    expect(parseRate('5.155')).toBe(5_155_000);
    expect(() => parseRate('0')).toThrow();
    expect(() => parseRate('3.1234567')).toThrow();
  });

  it('parses foreign amounts in each currency minor units', () => {
    expect(parseForeign('100', 'USD')).toBe(10000);
    expect(parseForeign('50.250', 'JOD')).toBe(50250);
    expect(() => parseForeign('1.001', 'USD')).toThrow();
    expect(formatForeign(50250, 'JOD')).toBe('50.250');
  });

  it('converts to ILS agorot with half-up rounding', () => {
    expect(toIls(10000, 'USD', 3_650_000)).toBe(36500); // $100 @ 3.65
    expect(toIls(50000, 'JOD', 5_150_000)).toBe(25750); // JD 50 @ 5.15
    expect(toIls(1, 'USD', 3_655_000)).toBe(4); // 0.03655 -> 0.04
    expect(toIls(1234, 'ILS', RATE_SCALE)).toBe(1234);
  });

  it('rejects an ILS rate other than 1', () => {
    expect(() => toIls(100, 'ILS', 3_650_000)).toThrow();
  });
});
