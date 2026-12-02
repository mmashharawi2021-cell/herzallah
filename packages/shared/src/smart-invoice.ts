import { toAsciiDigits } from './digits';
import { normalizeArabic, matchesAll } from './search';

export interface SmartInvoiceItemJson {
  code?: string;
  name: string;
  unitName?: string;
  packSize?: number;
  qty: number;
  unitPrice: number; // in Shekels
  retailPrice?: number; // in Shekels (suggested retail price for single piece)
  isBonus?: boolean;
  expiryDate?: string;
}

export interface SmartInvoicePayload {
  supplierName?: string;
  supplierPhone?: string;
  invoiceNumber?: string;
  invoiceDate?: string;
  paymentType?: string;
  notes?: string;
  items: SmartInvoiceItemJson[];
}

const FENCE = '```';

export function getSmartInvoiceAIPrompt(): string {
  // No comments inside the JSON example: models copy them verbatim and JSON.parse then fails.
  return `أنت مدقق ومستخرج فواتير مشتريات لمحل منظفات ومواد منزلية في غزة (حرز الله - عالم النظافة).
يرجى قراءة صورة الفاتورة المرفقة واستخراج جميع البيانات بدقة تامة وبصيغة JSON فقط دون أي مقدمات أو كلام إضافي، وفق الشكل التالي:

${FENCE}json
{
  "supplierName": "اسم المورد أو الشركة",
  "supplierPhone": "0599000000",
  "invoiceNumber": "رقم الفاتورة",
  "invoiceDate": "YYYY-MM-DD",
  "paymentType": "credit",
  "items": [
    {
      "code": "7290000000000",
      "name": "سائل جلي فيري ليمون 650 مل",
      "unitName": "كرتونة",
      "packSize": 12,
      "qty": 5,
      "unitPrice": 45.0,
      "retailPrice": 5.0,
      "isBonus": false,
      "expiryDate": "YYYY-MM-DD"
    }
  ]
}
${FENCE}

شرح الحقول:
- code: كود الصنف أو الباركود، واكتب null إن لم يوجد.
- name: اسم الصنف التجاري بدقة مع سعة العبوة.
- unitName: اسم الوحدة في الفاتورة (كرتونة، شوال، حبة، جالون...).
- packSize: عدد الحبات داخل الوحدة (الكرتونة 12 حبة مثلاً، وإذا كانت بالقطعة/الحبة اكتب 1). حقل ضروري جداً، وإن لم يُذكر صراحة قدّره حسب المعتاد في المنظفات.
- qty: الكمية المشتراة من هذه الوحدة (عدد الكراتين أو الحبات).
- unitPrice: سعر شراء الوحدة الواحدة بالشيكل ₪ كرقم فقط دون رموز أو فواصل آلاف.
- retailPrice: سعر بيع الحبة مفرق المتوقع بالشيكل إن أمكن تقديره، وإلا null.
- isBonus: true فقط إذا كان الصنف بونص / مجاني، وإلا false (قيمة منطقية دون علامات تنصيص).
- expiryDate: تاريخ الصلاحية بصيغة YYYY-MM-DD، أو null إذا لم يُذكر.
- supplierPhone و invoiceNumber و invoiceDate: اكتب null إن لم تُذكر. paymentType: credit أو cash.

ملاحظات مهمة:
1. الأسعار بالشيكل (₪) كما هي في الفاتورة، والأرقام بالأرقام الإنجليزية (0-9).
2. لا تضع أي تعليقات داخل الـ JSON.
3. أعد فقط كود الـ JSON داخل علامات ${FENCE}json ... ${FENCE}.`;
}

/** Removes // and /* *\/ comments that are outside JSON strings (models sometimes add them), and trailing commas. */
function stripJsonComments(input: string): string {
  let out = '';
  let inString = false;
  for (let i = 0; i < input.length; i++) {
    const c = input[i]!;
    if (inString) {
      out += c;
      if (c === '\\') {
        out += input[i + 1] ?? '';
        i++;
      } else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') {
      inString = true;
      out += c;
      continue;
    }
    if (c === '/' && input[i + 1] === '/') {
      while (i < input.length && input[i] !== '\n') i++;
      out += '\n';
      continue;
    }
    if (c === '/' && input[i + 1] === '*') {
      i += 2;
      while (i < input.length && !(input[i] === '*' && input[i + 1] === '/')) i++;
      i++;
      continue;
    }
    out += c;
  }
  return out.replace(/,(\s*[}\]])/g, '$1');
}

/** null / undefined / "" / "null" → undefined (models write "no value" in several ways). */
function present(v: unknown): unknown {
  if (v === null || v === undefined) return undefined;
  if (typeof v === 'string') {
    const t = v.trim();
    if (!t || /^(null|undefined|none|n\/a|-|—)$/i.test(t)) return undefined;
    return t;
  }
  return v;
}

function text(v: unknown): string | undefined {
  const p = present(v);
  return p === undefined ? undefined : String(p).trim() || undefined;
}

/** Strict boolean: "false" / "0" / "لا" stay false (Boolean("false") would be true). Anything unclear is an error. */
function parseBool(v: unknown, where: string): boolean | undefined {
  const p = present(v);
  if (p === undefined) return undefined;
  if (typeof p === 'boolean') return p;
  if (typeof p === 'number' && (p === 0 || p === 1)) return p === 1;
  const t = toAsciiDigits(String(p)).trim().toLowerCase();
  if (['true', '1', 'yes', 'y', 'نعم', 'بونص', 'مجاني'].includes(t)) return true;
  if (['false', '0', 'no', 'n', 'لا'].includes(t)) return false;
  throw new Error(`${where}: القيمة "${String(v)}" يجب أن تكون true أو false.`);
}

/**
 * Strict number: numbers, or numeric text with Arabic/Persian digits, thousands separators and a currency
 * sign ("1,250.50", "١٬٢٥٠٫٥", "45 ₪"). Anything else is an error — never a silent 0.
 */
function parseNum(v: unknown, where: string): number | undefined {
  const p = present(v);
  if (p === undefined) return undefined;
  if (typeof p === 'number') {
    if (!Number.isFinite(p)) throw new Error(`${where}: الرقم غير صالح.`);
    return p;
  }
  const t = toAsciiDigits(String(p)).replace(/₪|\$|شيكل|شيقل|ILS|NIS/gi, '').replace(/[,\s]/g, '').trim();
  if (!/^-?\d+(\.\d+)?$/.test(t)) throw new Error(`${where}: القيمة "${String(v)}" ليست رقماً صالحاً.`);
  return Number(t);
}

/** "2026-12-25", "25/12/2026", "5-1-2026", "٢٥/١٢/٢٠٢٦" → "YYYY-MM-DD"; only real calendar dates. */
function parseDate(v: unknown): string | undefined {
  const t = text(v);
  if (!t) return undefined;
  const a = toAsciiDigits(t);
  let ymd: [number, number, number];
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(a);
  const dmy = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(a);
  if (iso) ymd = [Number(iso[1]), Number(iso[2]), Number(iso[3])];
  else if (dmy) ymd = [Number(dmy[3]), Number(dmy[2]), Number(dmy[1])];
  else return undefined;
  const [y, m, d] = ymd;
  const date = new Date(y, m - 1, d);
  if (date.getFullYear() !== y || date.getMonth() !== m - 1 || date.getDate() !== d) return undefined;
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/** First key whose value is present. */
function pick(o: Record<string, unknown>, keys: string[]): unknown {
  for (const k of keys) if (present(o[k]) !== undefined) return o[k];
  return undefined;
}

/**
 * Extracts and parses JSON from raw text, markdown fences, or conversational output.
 * Values are validated strictly: an unreadable number or boolean throws an Arabic error naming the line,
 * instead of silently becoming 0 / a free bonus line.
 */
export function parseSmartInvoiceJson(rawInput: string): SmartInvoicePayload {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    throw new Error('النص المدخل فارغ. يرجى لصق كود الـ JSON لفاتورة المشتريات.');
  }

  // 1. Markdown code block, 2. first { or [ to the matching last } or ], 3. the whole text.
  let jsonString: string;
  const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fenceMatch && fenceMatch[1]) {
    jsonString = fenceMatch[1].trim();
  } else {
    const firstBrace = trimmed.indexOf('{');
    const firstBracket = trimmed.indexOf('[');
    let startIdx = -1;
    let endIdx = -1;
    if (firstBrace !== -1 && (firstBracket === -1 || firstBrace < firstBracket)) {
      startIdx = firstBrace;
      endIdx = trimmed.lastIndexOf('}');
    } else if (firstBracket !== -1) {
      startIdx = firstBracket;
      endIdx = trimmed.lastIndexOf(']');
    }
    jsonString = startIdx !== -1 && endIdx > startIdx ? trimmed.slice(startIdx, endIdx + 1) : trimmed;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(stripJsonComments(jsonString));
  } catch {
    throw new Error('فشل قراءة الـ JSON. تأكد من نسخ الكود بشكل صحيح.');
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('بيانات الفاتورة يجب أن تكون كائناً أو مصفوفة صالحة.');
  }

  const rawObj = (Array.isArray(parsed) ? { items: parsed } : parsed) as Record<string, unknown>;
  const supplierName = text(pick(rawObj, ['supplierName', 'supplier', 'vendor', 'اسم المورد', 'المورد']));
  const supplierPhone = text(pick(rawObj, ['supplierPhone', 'phone', 'mobile', 'الهاتف', 'رقم الهاتف']));
  const invoiceNumber = text(pick(rawObj, ['invoiceNumber', 'invoiceNo', 'invoice_no', 'billNumber', 'رقم الفاتورة']));
  const invoiceDate = parseDate(pick(rawObj, ['invoiceDate', 'date', 'التاريخ', 'تاريخ']));
  const paymentType = text(pick(rawObj, ['paymentType', 'payment', 'طريقة الدفع']));

  const listKey = ['items', 'lines', 'products', 'الأصناف'].find((k) => Array.isArray(rawObj[k]));
  const rawItems = listKey ? (rawObj[listKey] as unknown[]) : [];

  const items: SmartInvoiceItemJson[] = [];
  rawItems.forEach((rawItem, index) => {
    if (!rawItem || typeof rawItem !== 'object') return;
    const it = rawItem as Record<string, unknown>;
    const name = text(pick(it, ['name', 'productName', 'item', 'description', 'الصنف', 'اسم الصنف']));
    if (!name) return;
    const where = `السطر ${index + 1} (${name})`;

    const code = text(pick(it, ['code', 'barcode', 'sku', 'كود', 'باركود']));
    const unitName = text(pick(it, ['unitName', 'unit', 'الوحدة']));

    const packSize = parseNum(pick(it, ['packSize', 'factor', 'pieces', 'عدد الحبات', 'حبات']), `${where} — عدد الحبات`) ?? 1;
    if (!Number.isInteger(packSize) || packSize < 1) throw new Error(`${where}: عدد الحبات داخل الوحدة يجب أن يكون عدداً صحيحاً موجباً.`);

    const qtyRaw = parseNum(pick(it, ['qty', 'quantity', 'count', 'الكمية']), `${where} — الكمية`);
    if (qtyRaw === undefined) throw new Error(`${where}: الكمية غير موجودة.`);
    if (qtyRaw <= 0) throw new Error(`${where}: الكمية يجب أن تكون أكبر من صفر.`);
    // Fractions are allowed (1.5 كرتونة); keep at most 3 decimals, like the purchase screen.
    const qty = Math.round(qtyRaw * 1000) / 1000;

    const bonusFlag = parseBool(pick(it, ['isBonus', 'bonus', 'free', 'بونص', 'مجاني']), `${where} — بونص`);
    const priceRaw = parseNum(pick(it, ['unitPrice', 'price', 'cost', 'سعر الشراء', 'السعر']), `${where} — سعر الشراء`);
    if (priceRaw !== undefined && priceRaw < 0) throw new Error(`${where}: سعر الشراء لا يكون سالباً.`);
    if (priceRaw === undefined && bonusFlag !== true) throw new Error(`${where}: سعر الشراء غير موجود.`);
    // Free only when the model says so, or when it explicitly gives a zero price.
    const isBonus = bonusFlag ?? priceRaw === 0;
    const unitPrice = isBonus ? 0 : priceRaw!;

    const retailPrice = parseNum(pick(it, ['retailPrice', 'salePrice', 'سعر البيع']), `${where} — سعر البيع`);
    if (retailPrice !== undefined && retailPrice < 0) throw new Error(`${where}: سعر البيع لا يكون سالباً.`);

    const expiryDate = parseDate(pick(it, ['expiryDate', 'expiry', 'exp', 'تاريخ الصلاحية']));

    const itemEntry: SmartInvoiceItemJson = { name, packSize, qty, unitPrice, isBonus };
    if (code) itemEntry.code = code;
    if (unitName) itemEntry.unitName = unitName;
    if (retailPrice !== undefined) itemEntry.retailPrice = retailPrice;
    if (expiryDate) itemEntry.expiryDate = expiryDate;
    items.push(itemEntry);
  });

  if (items.length === 0) {
    throw new Error('لم يتم العثور على أي أصناف صالحة في بيانات الفاتورة.');
  }

  const result: SmartInvoicePayload = { items };
  if (supplierName) result.supplierName = supplierName;
  if (supplierPhone) result.supplierPhone = supplierPhone;
  if (invoiceNumber) result.invoiceNumber = invoiceNumber;
  if (invoiceDate) result.invoiceDate = invoiceDate;
  if (paymentType) result.paymentType = paymentType;
  return result;
}

export function matchSupplier<T extends { id: number; name: string }>(
  supplierName: string | undefined | null,
  suppliers: T[]
): T | null {
  if (!supplierName || !supplierName.trim()) return null;
  const target = normalizeArabic(supplierName);
  if (!target) return null;

  // 1. Exact match normalized
  const exact = suppliers.find((s) => normalizeArabic(s.name) === target);
  if (exact) return exact;

  // 2. Token match (all tokens of query match target or vice-versa)
  const tokenMatch = suppliers.find((s) => {
    const sNorm = normalizeArabic(s.name);
    return matchesAll(sNorm, target) || matchesAll(target, s.name);
  });
  if (tokenMatch) return tokenMatch;

  // 3. Substring inclusion
  const substring = suppliers.find((s) => {
    const sNorm = normalizeArabic(s.name);
    return sNorm.includes(target) || target.includes(sNorm);
  });
  return substring ?? null;
}

export interface ProductUnitLike {
  id: number;
  name: string;
  factor: number;
  barcodes?: string[];
  isDefaultPurchase?: boolean;
}

export interface ProductLike {
  id: number;
  name: string;
  code?: string | null;
  units: ProductUnitLike[];
}

export interface MatchResult<P extends ProductLike, U extends ProductUnitLike> {
  product: P;
  unit: U;
  matchedBy: 'barcode' | 'code' | 'exact_name' | 'token_name';
  /** The chosen unit holds a different number of pieces than the invoice's packSize — show a warning, the stock/cost would be off. */
  unitMismatch: boolean;
}

function withUnitCheck<P extends ProductLike, U extends ProductUnitLike>(item: SmartInvoiceItemJson, r: Omit<MatchResult<P, U>, 'unitMismatch'>): MatchResult<P, U> {
  return { ...r, unitMismatch: item.packSize !== undefined && r.unit.factor !== item.packSize };
}

export function matchSmartInvoiceItem<P extends ProductLike, U extends ProductUnitLike = P['units'][number]>(
  item: SmartInvoiceItemJson,
  products: P[]
): MatchResult<P, U> | null {
  // 1. Match by barcode
  if (item.code) {
    const cleanCode = item.code.trim();
    for (const p of products) {
      for (const u of p.units) {
        if (u.barcodes && u.barcodes.some((b) => b.trim() === cleanCode)) {
          return withUnitCheck(item, { product: p, unit: u as U, matchedBy: 'barcode' });
        }
      }
    }

    // Match by product code
    const byCode = products.find((p) => p.code && p.code.trim().toLowerCase() === cleanCode.toLowerCase());
    if (byCode) {
      const u = selectUnit(byCode, item);
      return withUnitCheck(item, { product: byCode, unit: u as U, matchedBy: 'code' });
    }
  }

  // 2. Match by exact normalized name
  const itemNorm = normalizeArabic(item.name);
  if (!itemNorm) return null;

  const exact = products.find((p) => normalizeArabic(p.name) === itemNorm);
  if (exact) {
    const u = selectUnit(exact, item);
    return withUnitCheck(item, { product: exact, unit: u as U, matchedBy: 'exact_name' });
  }

  // 3. Match by token match
  const token = products.find((p) => {
    const pNorm = normalizeArabic(p.name);
    return matchesAll(pNorm, item.name) || matchesAll(itemNorm, p.name);
  });
  if (token) {
    const u = selectUnit(token, item);
    return withUnitCheck(item, { product: token, unit: u as U, matchedBy: 'token_name' });
  }

  return null;
}

function selectUnit<P extends ProductLike>(product: P, item: SmartInvoiceItemJson): ProductUnitLike {
  const units = product.units;
  if (units.length === 0) {
    return { id: 0, name: 'حبة', factor: 1 };
  }

  // If item specifies packSize > 1, look for unit with that factor
  if (item.packSize && item.packSize > 1) {
    const matchingFactor = units.find((u) => u.factor === item.packSize);
    if (matchingFactor) return matchingFactor;
  }

  // If item specifies unitName, look for unit with matching name
  if (item.unitName) {
    const normUnit = normalizeArabic(item.unitName);
    const matchingName = units.find((u) => normalizeArabic(u.name) === normUnit || normalizeArabic(u.name).includes(normUnit));
    if (matchingName) return matchingName;
  }

  // If packSize is 1, look for base unit (factor 1)
  if (item.packSize === 1) {
    const baseUnit = units.find((u) => u.factor === 1);
    if (baseUnit) return baseUnit;
  }

  // Fallback to default purchase unit or largest unit
  return units.find((u) => u.isDefaultPurchase) ?? units[units.length - 1]!;
}
