import { describe, expect, it } from 'vitest';
import { isoToDayMonthYear, parseDayMonthYear } from '../src/date-text';

describe('day/month/year dates (audit 3.6)', () => {
  it('formats ISO as dd/mm/yyyy', () => {
    expect(isoToDayMonthYear('2026-12-03')).toBe('03/12/2026');
    expect(isoToDayMonthYear('')).toBe('');
    expect(isoToDayMonthYear('3/12/2026')).toBe('');
  });

  it('reads the day first, never the month', () => {
    expect(parseDayMonthYear('03/12/2026')).toBe('2026-12-03');
    expect(parseDayMonthYear('3/12/2026')).toBe('2026-12-03');
    expect(parseDayMonthYear('13/1/2026')).toBe('2026-01-13');
    expect(parseDayMonthYear('3-12-26')).toBe('2026-12-03');
    expect(parseDayMonthYear('3.12.2026')).toBe('2026-12-03');
    expect(parseDayMonthYear('03122026')).toBe('2026-12-03');
    expect(parseDayMonthYear('٠٣/١٢/٢٠٢٦')).toBe('2026-12-03');
  });

  it('refuses dates that do not exist', () => {
    expect(parseDayMonthYear('31/11/2026')).toBeNull();
    expect(parseDayMonthYear('29/02/2026')).toBeNull();
    expect(parseDayMonthYear('29/02/2028')).toBe('2028-02-29');
    expect(parseDayMonthYear('12/13/2026')).toBeNull();
    expect(parseDayMonthYear('0/1/2026')).toBeNull();
    expect(parseDayMonthYear('2026-12-03')).toBeNull();
    expect(parseDayMonthYear('')).toBeNull();
    expect(parseDayMonthYear('abc')).toBeNull();
  });
});
