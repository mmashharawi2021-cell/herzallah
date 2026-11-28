import { describe, expect, it } from 'vitest';
import { matchesAll, normalizeArabic, tokenize } from '../src/search';

describe('arabic search', () => {
  it('normalizes hamza, ta marbuta, alef maqsura, tashkeel and tatweel', () => {
    expect(normalizeArabic('مُنَظِّف أرضيات')).toBe('منظف ارضيات');
    expect(normalizeArabic('إسفنجة')).toBe('اسفنجه');
    expect(normalizeArabic('آلة')).toBe('اله');
    expect(normalizeArabic('مصطفى')).toBe('مصطفي');
    expect(normalizeArabic('كلـــور')).toBe('كلور');
    expect(normalizeArabic('مؤسسة')).toBe('موسسه');
    expect(normalizeArabic('  Fairy   ٤ لتر ')).toBe('fairy 4 لتر');
  });

  it('tokenizes normalized queries', () => {
    expect(tokenize('  سائل   جلي ')).toEqual(['سائل', 'جلي'].map(normalizeArabic));
    expect(tokenize('')).toEqual([]);
  });

  it('matches all tokens in any order', () => {
    const name = normalizeArabic('منظف أرضية لافندر 3 لتر');
    expect(matchesAll(name, 'ارضيه منظف')).toBe(true);
    expect(matchesAll(name, 'لافن 3')).toBe(true);
    expect(matchesAll(name, 'منظف ليمون')).toBe(false);
    expect(matchesAll(normalizeArabic('كلور 4 لتر'), 'كلور ٤')).toBe(true);
    expect(matchesAll(normalizeArabic('فيري تفاح'), 'فيري ليمون')).toBe(false);
  });

  it('treats an empty query as no match', () => {
    expect(matchesAll('اي شيء', '   ')).toBe(false);
  });
});
