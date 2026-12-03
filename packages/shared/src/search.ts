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

/**
 * Existing names that look like `name` (a non-blocking «يوجد اسم مشابه» warning in the customer, supplier and product
 * forms — duplicates are allowed by decision, phase 2). Similar = same text after normalizing (hamza, ة/ه, ى/ي,
 * spaces, tashkeel) and ignoring «ال» at word starts, or one name containing the other (from 4 letters).
 * `exceptId` skips the record being edited. At most `limit` names.
 */
export function similarNames<T extends { id: number; name: string }>(name: string, existing: readonly T[], exceptId?: number, limit = 3): T[] {
  const key = (s: string) => normalizeArabic(s).replace(/(^| )ال/g, '$1').replace(/[^\p{L}\p{N} ]/gu, '').replace(/\s+/g, ' ').trim();
  const typed = key(name);
  if (typed.length < 2) return [];
  const squash = (s: string) => s.replace(/ /g, '');
  return existing
    .filter((x) => x.id !== exceptId)
    .filter((x) => {
      const other = key(x.name);
      if (!other) return false;
      if (squash(other) === squash(typed)) return true;
      const [short, long] = typed.length <= other.length ? [typed, other] : [other, typed];
      return short.length >= 4 && long.includes(short);
    })
    .slice(0, limit);
}
