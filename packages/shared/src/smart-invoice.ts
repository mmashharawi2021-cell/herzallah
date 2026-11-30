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

export function getSmartInvoiceAIPrompt(): string {
  return `أنت مدقق ومستخرج فواتير مشتريات لمحل منظفات ومواد منزلية في غزة (حرز الله - عالم النظافة).
يرجى قراءة صورة الفاتورة المرفقة واستخراج جميع البيانات بدقة تامة وبصيغة JSON فقط دون أي مقدمات أو كلام إضافي:

\`\`\`json
{
  "supplierName": "اسم المورد أو الشركة",
  "supplierPhone": "رقم الهاتف إن وجد أو null",
  "invoiceNumber": "رقم الفاتورة إن وجد",
  "invoiceDate": "YYYY-MM-DD",
  "paymentType": "credit أو cash",
  "items": [
    {
      "code": "كود الصنف أو الباركود إن وجد أو null",
      "name": "اسم الصنف التجاري بدقة وسعة العبوة (مثال: سائل جلي فيري ليمون 650 مل)",
      "unitName": "اسم الوحدة بالفاتورة (مثال: كرتونة أو شوال أو حبة أو جالون)",
      "packSize": 12, // عدد الحبات بداخل الوحدة (مثلاً الكرتونة 12 حبة، وإذا كانت بالقطعة/حبة اكتب 1)
      "qty": 5, // الكمية المشتراة من هذه الوحدة (عدد الكراتين أو الحبات)
      "unitPrice": 45.0, // سعر شراء الوحدة بالشيكل ₪
      "retailPrice": 5.0, // سعر بيع الحبة مفرق المتوقع ₪ إن أمكن تقديره
      "isBonus": false, // true إذا كان الصنف بونص / مجاني أو سعره 0
      "expiryDate": "YYYY-MM-DD أو null إذا لم يذكر"
    }
  ]
}
\`\`\`

ملاحظات مهمة:
1. الأسعار بالشيكل (₪) كما هي في الفاتورة.
2. حقل packSize ضروري جداً: يمثل عدد الحبات داخل الكرتونة/الطرد (إن لم يذكر صراحة قدره حسب المعتاد في المنظفات أو ضعه 1).
3. أعد فقط كود الـ JSON داخل علامات \`\`\`json ... \`\`\`.`;
}

/**
 * Extracts and parses JSON from raw text, markdown fences, or conversational output.
 */
export function parseSmartInvoiceJson(rawInput: string): SmartInvoicePayload {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    throw new Error('النص المدخل فارغ. يرجى لصق كود الـ JSON لفاتورة المشتريات.');
  }

  // 1. Try extracting from markdown code block ```json ... ``` or ``` ... ```
  let jsonString = '';
  const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fenceMatch && fenceMatch[1]) {
    jsonString = fenceMatch[1].trim();
  } else {
    // 2. Find first { or [ and matching last } or ]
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

    if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
      jsonString = trimmed.slice(startIdx, endIdx + 1);
    } else {
      jsonString = trimmed;
    }
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonString);
  } catch (err) {
    throw new Error('فشل قراءة الـ JSON. تأكد من نسخ الكود بشكل صحيح.');
  }

  if (!parsed || (typeof parsed !== 'object' && !Array.isArray(parsed))) {
    throw new Error('بيانات الفاتورة يجب أن تكون كائناً أو مصفوفة صالحة.');
  }

  const rawObj = (Array.isArray(parsed) ? { items: parsed } : parsed) as Record<string, unknown>;

  const supplierName = String(
    rawObj.supplierName ?? rawObj.supplier ?? rawObj.vendor ?? rawObj['اسم المورد'] ?? rawObj['المورد'] ?? ''
  ).trim() || undefined;

  const supplierPhone = String(
    rawObj.supplierPhone ?? rawObj.phone ?? rawObj.mobile ?? rawObj['الهاتف'] ?? rawObj['رقم الهاتف'] ?? ''
  ).trim() || undefined;

  const invoiceNumber = String(
    rawObj.invoiceNumber ?? rawObj.invoiceNo ?? rawObj.invoice_no ?? rawObj.billNumber ?? rawObj['رقم الفاتورة'] ?? ''
  ).trim() || undefined;

  let invoiceDate = String(
    rawObj.invoiceDate ?? rawObj.date ?? rawObj['التاريخ'] ?? rawObj['تاريخ'] ?? ''
  ).trim();

  // Normalize date format if DD/MM/YYYY
  if (/^\d{2}\/\d{2}\/\d{4}$/.test(invoiceDate)) {
    const [d, m, y] = invoiceDate.split('/');
    invoiceDate = `${y}-${m}-${d}`;
  } else if (!/^\d{4}-\d{2}-\d{2}$/.test(invoiceDate)) {
    invoiceDate = '';
  }

  const paymentType = String(
    rawObj.paymentType ?? rawObj.payment ?? rawObj['طريقة الدفع'] ?? ''
  ).trim() || undefined;

  const rawItems = Array.isArray(rawObj.items)
    ? rawObj.items
    : Array.isArray(rawObj.lines)
    ? rawObj.lines
    : Array.isArray(rawObj.products)
    ? rawObj.products
    : Array.isArray(rawObj['الأصناف'])
    ? rawObj['الأصناف']
    : [];

  const items: SmartInvoiceItemJson[] = [];

  for (const rawItem of rawItems) {
    if (!rawItem || typeof rawItem !== 'object') continue;
    const it = rawItem as Record<string, unknown>;

    const name = String(it.name ?? it.productName ?? it.item ?? it.description ?? it['الصنف'] ?? it['اسم الصنف'] ?? '').trim();
    if (!name) continue;

    const code = String(it.code ?? it.barcode ?? it.sku ?? it['كود'] ?? it['باركود'] ?? '').trim() || undefined;
    const unitName = String(it.unitName ?? it.unit ?? it['الوحدة'] ?? '').trim() || undefined;

    let packSize = Number(it.packSize ?? it.factor ?? it.pieces ?? it['عدد الحبات'] ?? it['حبات'] ?? 1);
    if (!Number.isFinite(packSize) || packSize < 1) packSize = 1;
    packSize = Math.round(packSize);

    let qty = Number(it.qty ?? it.quantity ?? it.count ?? it['الكمية'] ?? 1);
    // Fractions are allowed (1.5 كرتونة); keep at most 3 decimals, like the purchase screen.
    if (!Number.isFinite(qty) || qty <= 0) qty = 1;
    qty = Math.round(qty * 1000) / 1000;

    let unitPrice = Number(it.unitPrice ?? it.price ?? it.cost ?? it['سعر الشراء'] ?? it['السعر'] ?? 0);
    if (!Number.isFinite(unitPrice) || unitPrice < 0) unitPrice = 0;

    let retailPrice: number | undefined = Number(it.retailPrice ?? it.salePrice ?? it['سعر البيع'] ?? 0);
    if (!Number.isFinite(retailPrice) || retailPrice < 0) retailPrice = undefined;

    const isBonus = Boolean(it.isBonus ?? it.bonus ?? it.free ?? it['بونص'] ?? it['مجاني'] ?? (unitPrice === 0));

    let expiryDate: string | undefined = String(it.expiryDate ?? it.expiry ?? it.exp ?? it['تاريخ الصلاحية'] ?? '').trim();
    if (/^\d{2}\/\d{2}\/\d{4}$/.test(expiryDate)) {
      const [d, m, y] = expiryDate.split('/');
      expiryDate = `${y}-${m}-${d}`;
    } else if (!/^\d{4}-\d{2}-\d{2}$/.test(expiryDate)) {
      expiryDate = undefined;
    }

    const itemEntry: SmartInvoiceItemJson = {
      name,
      packSize,
      qty,
      unitPrice,
      isBonus,
    };
    if (code) itemEntry.code = code;
    if (unitName) itemEntry.unitName = unitName;
    if (retailPrice !== undefined) itemEntry.retailPrice = retailPrice;
    if (expiryDate) itemEntry.expiryDate = expiryDate;

    items.push(itemEntry);
  }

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
          return { product: p, unit: u as U, matchedBy: 'barcode' };
        }
      }
    }

    // Match by product code
    const byCode = products.find((p) => p.code && p.code.trim().toLowerCase() === cleanCode.toLowerCase());
    if (byCode) {
      const u = selectUnit(byCode, item);
      return { product: byCode, unit: u as U, matchedBy: 'code' };
    }
  }

  // 2. Match by exact normalized name
  const itemNorm = normalizeArabic(item.name);
  if (!itemNorm) return null;

  const exact = products.find((p) => normalizeArabic(p.name) === itemNorm);
  if (exact) {
    const u = selectUnit(exact, item);
    return { product: exact, unit: u as U, matchedBy: 'exact_name' };
  }

  // 3. Match by token match
  const token = products.find((p) => {
    const pNorm = normalizeArabic(p.name);
    return matchesAll(pNorm, item.name) || matchesAll(itemNorm, p.name);
  });
  if (token) {
    const u = selectUnit(token, item);
    return { product: token, unit: u as U, matchedBy: 'token_name' };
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
