import { assertAgorot, type Agorot } from './money';

/**
 * Arabic amount in words for shekels and agorot, as printed on invoices (spec §5):
 *   48050 → "فقط أربعمائة وثمانون شيكلاً وخمسون أغورة لا غير"
 *
 * Grammar used (standard accounting style, nominative case):
 *  - shekel is masculine: 1 شيكل واحد · 2 شيكلان · 3–10 شواكل · 11–99 شيكلاً · otherwise شيكل
 *  - agora is feminine:   1 أغورة واحدة · 2 أغورتان · 3–10 أغورات · 11–99 أغورة · otherwise أغورة
 *  - numbers 3–9 take the opposite gender of the counted noun (ثلاثة شواكل / ثلاث أغورات)
 *  - hundreds/thousands/millions in construct form when the noun follows directly
 *    (مائتا شيكل، ألفا شيكل، أحد عشر ألف شيكل) and full form otherwise (مائتان وخمسون، أحد عشر ألفاً وخمسمائة)
 */

type Gender = 'm' | 'f';

const ONES_M = ['', 'واحد', 'اثنان', 'ثلاثة', 'أربعة', 'خمسة', 'ستة', 'سبعة', 'ثمانية', 'تسعة'];
const ONES_F = ['', 'واحدة', 'اثنتان', 'ثلاث', 'أربع', 'خمس', 'ست', 'سبع', 'ثماني', 'تسع'];
const TENS = ['', 'عشرة', 'عشرون', 'ثلاثون', 'أربعون', 'خمسون', 'ستون', 'سبعون', 'ثمانون', 'تسعون'];
const HUNDREDS = ['', 'مائة', 'مائتان', 'ثلاثمائة', 'أربعمائة', 'خمسمائة', 'ستمائة', 'سبعمائة', 'ثمانمائة', 'تسعمائة'];

/** 1..99 in the given gender. */
function below100(n: number, g: Gender): string {
  const ones = g === 'm' ? ONES_M : ONES_F;
  if (n < 10) return ones[n]!;
  if (n === 10) return g === 'm' ? 'عشرة' : 'عشر';
  if (n === 11) return g === 'm' ? 'أحد عشر' : 'إحدى عشرة';
  if (n === 12) return g === 'm' ? 'اثنا عشر' : 'اثنتا عشرة';
  if (n < 20) return `${ones[n - 10]} ${g === 'm' ? 'عشر' : 'عشرة'}`;
  const t = Math.floor(n / 10);
  const o = n % 10;
  if (o === 0) return TENS[t]!;
  const unit = o === 1 ? (g === 'm' ? 'واحد' : 'إحدى') : ones[o]!;
  return `${unit} و${TENS[t]}`;
}

/** 1..999. `construct`: the counted noun follows immediately (مائتا شيكل). */
function below1000(n: number, g: Gender, construct: boolean): string {
  const h = Math.floor(n / 100);
  const r = n % 100;
  const parts: string[] = [];
  if (h) parts.push(h === 2 && r === 0 && construct ? 'مائتا' : HUNDREDS[h]!);
  if (r) parts.push(below100(r, g));
  return parts.join(' و');
}

/** Scale word (ألف / مليون) for a group count, e.g. 3 → "ثلاثة آلاف", 11 → "أحد عشر ألفاً". */
function scaled(count: number, single: string, dual: string, dualConstruct: string, plural: string, accusative: string, restFollows: boolean, construct: boolean): string {
  if (count === 1) return single;
  if (count === 2) return restFollows || !construct ? dual : dualConstruct;
  const r = count % 100;
  const head = below1000(count, 'm', false);
  if (r >= 3 && r <= 10) return `${head} ${plural}`;
  if (r >= 11 && r <= 99) return `${head} ${restFollows || !construct ? accusative : single}`;
  return `${head} ${single}`;
}

/** Integer number in words (masculine/feminine), up to 999,999,999,999. */
export function numberToArabicWords(n: number, g: Gender = 'm', construct = false): string {
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`رقم غير صالح للتفقيط: ${n}`);
  if (n === 0) return 'صفر';
  const billions = Math.floor(n / 1e9);
  const millions = Math.floor((n % 1e9) / 1e6);
  const thousands = Math.floor((n % 1e6) / 1e3);
  const rest = n % 1e3;
  const parts: string[] = [];
  if (billions) parts.push(scaled(billions, 'مليار', 'ملياران', 'مليارا', 'مليارات', 'ملياراً', n % 1e9 > 0, construct));
  if (millions) parts.push(scaled(millions, 'مليون', 'مليونان', 'مليونا', 'ملايين', 'مليوناً', n % 1e6 > 0, construct));
  if (thousands) parts.push(scaled(thousands, 'ألف', 'ألفان', 'ألفا', 'آلاف', 'ألفاً', rest > 0, construct));
  if (rest) parts.push(below1000(rest, g, construct));
  return parts.join(' و');
}

function counted(n: number, g: Gender, forms: { one: string; two: string; few: string; many: string; base: string }): string {
  if (n === 1) return `${forms.one} ${g === 'm' ? 'واحد' : 'واحدة'}`;
  if (n === 2) return forms.two;
  const words = numberToArabicWords(n, g, true);
  const r = n % 100;
  if (r >= 3 && r <= 10) return `${words} ${forms.few}`;
  if (r >= 11 && r <= 99) return `${words} ${forms.many}`;
  return `${words} ${forms.base}`;
}

const SHEKEL = { one: 'شيكل', two: 'شيكلان', few: 'شواكل', many: 'شيكلاً', base: 'شيكل' };
const AGORA = { one: 'أغورة', two: 'أغورتان', few: 'أغورات', many: 'أغورة', base: 'أغورة' };

/** Amount in agorot → "فقط … لا غير". */
export function amountToArabicWords(agorot: Agorot): string {
  assertAgorot(agorot);
  if (agorot < 0) return `سالب ${amountToArabicWords(-agorot).replace(/^فقط /, '')}`.replace(/ لا غير$/, '') + ' لا غير';
  const shekels = Math.floor(agorot / 100);
  const ag = agorot % 100;
  if (shekels === 0 && ag === 0) return 'فقط صفر شيكل لا غير';
  const parts: string[] = [];
  if (shekels) parts.push(counted(shekels, 'm', SHEKEL));
  if (ag) parts.push(counted(ag, 'f', AGORA));
  return `فقط ${parts.join(' و')} لا غير`;
}
