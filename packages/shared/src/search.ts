import { toAsciiDigits } from './digits';

/**
 * Normalizes Arabic text for search: removes tashkeel and tatweel, unifies alef/hamza forms,
 * ى→ي, ة→ه, ؤ→و, ئ→ي, converts Arabic-Indic digits, lowercases Latin, collapses whitespace.
 * Store the result in `*_normalized` columns and compare against normalized queries.
 */
export function normalizeArabic(input: string): string {
  return toAsciiDigits(input)
    .replace(/[ً-ْٰـ]/g, '') // tashkeel, superscript alef, tatweel
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

export function tokenize(query: string): string[] {
  const n = normalizeArabic(query);
  return n === '' ? [] : n.split(' ');
}

/** True when every token of `query` appears (as a substring) in the already-normalized haystack, in any order. */
export function matchesAll(haystackNormalized: string, query: string): boolean {
  const tokens = tokenize(query);
  return tokens.length > 0 && tokens.every((t) => haystackNormalized.includes(t));
}
