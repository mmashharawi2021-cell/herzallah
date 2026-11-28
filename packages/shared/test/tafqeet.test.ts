import { describe, expect, it } from 'vitest';
import { amountToArabicWords as w, numberToArabicWords as n } from '../src/tafqeet';

const sh = (shekels: number, agorot = 0) => w(shekels * 100 + agorot);

describe('tafqeet — Arabic amount in words', () => {
  it('matches the approved invoice example', () => {
    expect(sh(480)).toBe('فقط أربعمائة وثمانون شيكلاً لا غير');
    expect(sh(480, 50)).toBe('فقط أربعمائة وثمانون شيكلاً وخمسون أغورة لا غير');
  });

  it('uses the right shekel form for 1, 2, 3–10, 11–99 and round hundreds', () => {
    expect(sh(1)).toBe('فقط شيكل واحد لا غير');
    expect(sh(2)).toBe('فقط شيكلان لا غير');
    expect(sh(3)).toBe('فقط ثلاثة شواكل لا غير');
    expect(sh(8)).toBe('فقط ثمانية شواكل لا غير');
    expect(sh(10)).toBe('فقط عشرة شواكل لا غير');
    expect(sh(11)).toBe('فقط أحد عشر شيكلاً لا غير');
    expect(sh(12)).toBe('فقط اثنا عشر شيكلاً لا غير');
    expect(sh(15)).toBe('فقط خمسة عشر شيكلاً لا غير');
    expect(sh(21)).toBe('فقط واحد وعشرون شيكلاً لا غير');
    expect(sh(99)).toBe('فقط تسعة وتسعون شيكلاً لا غير');
    expect(sh(100)).toBe('فقط مائة شيكل لا غير');
    expect(sh(105)).toBe('فقط مائة وخمسة شواكل لا غير');
    expect(sh(111)).toBe('فقط مائة وأحد عشر شيكلاً لا غير');
  });

  it('uses construct and full forms of hundreds and thousands', () => {
    expect(sh(200)).toBe('فقط مائتا شيكل لا غير');
    expect(sh(250)).toBe('فقط مائتان وخمسون شيكلاً لا غير');
    expect(sh(1000)).toBe('فقط ألف شيكل لا غير');
    expect(sh(2000)).toBe('فقط ألفا شيكل لا غير');
    expect(sh(2500)).toBe('فقط ألفان وخمسمائة شيكل لا غير');
    expect(sh(3000)).toBe('فقط ثلاثة آلاف شيكل لا غير');
    expect(sh(10000)).toBe('فقط عشرة آلاف شيكل لا غير');
    expect(sh(11000)).toBe('فقط أحد عشر ألف شيكل لا غير');
    expect(sh(11500)).toBe('فقط أحد عشر ألفاً وخمسمائة شيكل لا غير');
    expect(sh(100000)).toBe('فقط مائة ألف شيكل لا غير');
    expect(sh(1_250_000)).toBe('فقط مليون ومائتان وخمسون ألف شيكل لا غير');
    expect(sh(3_000_000)).toBe('فقط ثلاثة ملايين شيكل لا غير');
  });

  it('writes agorot in the feminine', () => {
    expect(w(1)).toBe('فقط أغورة واحدة لا غير');
    expect(w(2)).toBe('فقط أغورتان لا غير');
    expect(w(3)).toBe('فقط ثلاث أغورات لا غير');
    expect(w(10)).toBe('فقط عشر أغورات لا غير');
    expect(w(11)).toBe('فقط إحدى عشرة أغورة لا غير');
    expect(w(12)).toBe('فقط اثنتا عشرة أغورة لا غير');
    expect(w(13)).toBe('فقط ثلاث عشرة أغورة لا غير');
    expect(w(21)).toBe('فقط إحدى وعشرون أغورة لا غير');
    expect(w(25)).toBe('فقط خمس وعشرون أغورة لا غير');
    expect(w(50)).toBe('فقط خمسون أغورة لا غير');
    expect(sh(1, 1)).toBe('فقط شيكل واحد وأغورة واحدة لا غير');
    expect(sh(2, 2)).toBe('فقط شيكلان وأغورتان لا غير');
  });

  it('handles zero, large amounts and rejects fractional agorot', () => {
    expect(w(0)).toBe('فقط صفر شيكل لا غير');
    expect(sh(9_628, 96)).toBe('فقط تسعة آلاف وستمائة وثمانية وعشرون شيكلاً وست وتسعون أغورة لا غير');
    expect(() => w(1.5)).toThrow();
    expect(n(1_000_001)).toBe('مليون وواحد');
  });
});
