import { describe, expect, it } from 'vitest';
import { matchesAll, normalizeArabic, similarNames, tokenize } from '../src/search';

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

describe('similarNames (non-blocking duplicate warning)', () => {
  const list = [
    { id: 1, name: 'سوبرماركت الأمل' },
    { id: 2, name: 'مؤسسة النور للتجارة' },
    { id: 3, name: 'أبو أحمد' },
    { id: 4, name: 'كلور 4 لتر' },
  ];
  it('finds the same name written differently', () => {
    expect(similarNames('سوبر ماركت امل', list).map((x) => x.id)).toEqual([1]);
    expect(similarNames('ابو احمد', list).map((x) => x.id)).toEqual([3]);
    expect(similarNames('مؤسسة النور', list).map((x) => x.id)).toEqual([2]);
    expect(similarNames('كلور ٤ لتر', list).map((x) => x.id)).toEqual([4]);
  });
  it('ignores the record being edited, short input and unrelated names', () => {
    expect(similarNames('سوبرماركت الأمل', list, 1)).toEqual([]);
    expect(similarNames('ا', list)).toEqual([]);
    expect(similarNames('محل السلام', list)).toEqual([]);
  });
});
