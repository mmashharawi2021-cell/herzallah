import ExcelJS from 'exceljs';
import { sql } from 'drizzle-orm';
import { formatShekel, mulDivRound, normalizeArabic, parseShekel, toAsciiDigits, type Agorot } from '@herzallah/shared';
import { BusinessError, type DbLike } from './context';
import { newOpeningAdjustment, postOpeningStock } from './inventory';
import { createProduct, ensureCategory, listProducts } from './products';

/** One row per unit; rows with the same product name form one product. */
export const IMPORT_COLUMNS = [
  { key: 'code', header: 'كود الصنف', width: 12 },
  { key: 'name', header: 'اسم الصنف *', width: 38 },
  { key: 'category', header: 'التصنيف', width: 18 },
  { key: 'minStock', header: 'حد النقص (بالوحدة الأساسية)', width: 16 },
  { key: 'trackExpiry', header: 'تتبع الصلاحية (نعم/لا)', width: 14 },
  { key: 'unit', header: 'الوحدة *', width: 14 },
  { key: 'factor', header: 'المعامل *', width: 10 },
  { key: 'retail', header: 'سعر المفرق *', width: 12 },
  { key: 'wholesale', header: 'سعر الجملة *', width: 12 },
  { key: 'superWholesale', header: 'سعر جملة الجملة *', width: 14 },
  { key: 'barcodes', header: 'الباركودات (افصل بفاصلة)', width: 30 },
  { key: 'openingQty', header: 'الرصيد الافتتاحي (بهذه الوحدة)', width: 16 },
  { key: 'unitCost', header: 'تكلفة الوحدة', width: 12 },
  { key: 'expiry', header: 'تاريخ الصلاحية (يوم/شهر/سنة)', width: 18 },
] as const;
type ColKey = (typeof IMPORT_COLUMNS)[number]['key'];

const NAVY = 'FF0F3D5E';

function styleHeader(ws: ExcelJS.Worksheet) {
  const row = ws.getRow(1);
  row.height = 36;
  row.eachCell((c) => {
    c.font = { bold: true, color: { argb: 'FFFFFFFF' }, name: 'Cairo', size: 11 };
    c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: NAVY } };
    c.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true, readingOrder: 'rtl' };
  });
}

function productSheet(wb: ExcelJS.Workbook, name: string) {
  const ws = wb.addWorksheet(name, { views: [{ rightToLeft: true, state: 'frozen', ySplit: 1 }] });
  ws.columns = IMPORT_COLUMNS.map((c) => ({ key: c.key, header: c.header, width: c.width }));
  styleHeader(ws);
  for (let r = 2; r <= 2000; r++) {
    ws.getCell(r, 5).dataValidation = { type: 'list', allowBlank: true, formulae: ['"نعم,لا"'] };
  }
  return ws;
}

const EXAMPLE_ROWS: Partial<Record<ColKey, string | number>>[] = [
  { name: 'سائل جلي ليمون 1 لتر', category: 'سائل جلي', minStock: 24, trackExpiry: 'نعم', unit: 'حبة', factor: 1, retail: 12, wholesale: 10.5, superWholesale: 10, barcodes: '6281000000011', openingQty: 6, unitCost: 8.8, expiry: '31/12/2027' },
  { name: 'سائل جلي ليمون 1 لتر', unit: 'كرتونة', factor: 12, retail: 138, wholesale: 120, superWholesale: 114, barcodes: '6281000000028', openingQty: 5, unitCost: 100, expiry: '31/12/2027' },
  { name: 'صابون سائل سائب عبوة 1 لتر', category: 'منظفات سائبة', minStock: 40, trackExpiry: 'نعم', unit: 'عبوة', factor: 1, retail: 6, wholesale: 5, superWholesale: 4.5, barcodes: '', openingQty: 0 },
  { name: 'صابون سائل سائب عبوة 1 لتر', unit: 'جالون 20 لتر', factor: 20, retail: 100, wholesale: 85, superWholesale: 78, openingQty: 10, unitCost: 68, expiry: '30/06/2027' },
];

/** Arabic import template: empty products sheet + instructions with a worked example. */
export async function buildImportTemplate(): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'حرز الله — عالم النظافة';
  productSheet(wb, 'الأصناف');

  const help = wb.addWorksheet('تعليمات', { views: [{ rightToLeft: true }] });
  help.getColumn(1).width = 110;
  const lines = [
    'طريقة تعبئة ملف الأصناف',
    '• اكتب سطراً لكل وحدة. الأسطر التي تحمل نفس "اسم الصنف" تُعتبر صنفاً واحداً.',
    '• يجب أن يكون لكل صنف وحدة أساسية واحدة معاملها 1 (حبة، عبوة، زوج…)، والوحدات الأكبر معاملها عدد صحيح (درزن 12، كرتونة 24، جالون 20).',
    '• الأسعار بالشيكل بحد أقصى خانتين عشريتين. الأسعار الثلاث مطلوبة لكل وحدة.',
    '• الباركودات اختيارية، ويمكن كتابة أكثر من باركود للوحدة مفصولة بفاصلة. الباركود لا يتكرر في النظام.',
    '• التصنيف وحد النقص وتتبع الصلاحية تُقرأ من أول سطر للصنف.',
    '• الرصيد الافتتاحي اختياري: الكمية بنفس وحدة السطر، ومعها تكلفة الوحدة الواحدة، وتاريخ الصلاحية إن كان الصنف يتتبع الصلاحية.',
    '• التاريخ بصيغة يوم/شهر/سنة مثل 31/12/2027.',
    '• بعد رفع الملف ستظهر معاينة وتقرير بالأخطاء، ولا يُحفظ شيء قبل التأكيد.',
    '',
    'مثال (انسخه إلى ورقة "الأصناف" إن أردت):',
  ];
  lines.forEach((t, i) => {
    const c = help.getCell(i + 1, 1);
    c.value = t;
    c.font = { name: 'Cairo', size: i === 0 ? 16 : 12, bold: i === 0, color: i === 0 ? { argb: NAVY } : undefined };
    c.alignment = { readingOrder: 'rtl', wrapText: true };
  });
  const start = lines.length + 1;
  const ex = wb.addWorksheet('مثال', { views: [{ rightToLeft: true }] });
  ex.columns = IMPORT_COLUMNS.map((c) => ({ key: c.key, header: c.header, width: c.width }));
  styleHeader(ex);
  for (const r of EXAMPLE_ROWS) ex.addRow(r);
  help.getCell(start, 1).value = 'انظر ورقة "مثال" في هذا الملف.';
  return Buffer.from(await wb.xlsx.writeBuffer());
}

/** Current catalog in the same layout (owner): one row per active unit. */
export async function exportProducts(db: DbLike): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const ws = productSheet(wb, 'الأصناف');
  for (const p of listProducts(db, { role: 'owner' })) {
    p.units.forEach((u, i) => {
      ws.addRow({
        code: p.code, name: p.name, category: i === 0 ? p.category ?? '' : '', minStock: i === 0 ? p.minStockBase : '',
        trackExpiry: i === 0 ? (p.trackExpiry ? 'نعم' : 'لا') : '', unit: u.name, factor: u.factor,
        retail: Number(formatShekel(u.priceRetail).replace(/,/g, '')), wholesale: Number(formatShekel(u.priceWholesale).replace(/,/g, '')),
        superWholesale: Number(formatShekel(u.priceSuperWholesale).replace(/,/g, '')), barcodes: u.barcodes.join(', '),
      });
    });
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}

// ---------------------------------------------------------------- import

export interface ImportError {
  row: number;
  message: string;
}

export interface ImportedUnit {
  name: string;
  factor: number;
  priceRetail: Agorot;
  priceWholesale: Agorot;
  priceSuperWholesale: Agorot;
  barcodes: string[];
}

export interface ImportedProduct {
  rows: number[];
  code: string | null;
  name: string;
  category: string | null;
  minStockBase: number;
  trackExpiry: boolean;
  units: ImportedUnit[];
  opening: { unitName: string; factor: number; qty: number; baseQty: number; unitCost: Agorot; cost: Agorot; expiryDate: string | null }[];
}

export interface ImportPreview {
  products: ImportedProduct[];
  errors: ImportError[];
  rowCount: number;
  openingValue: Agorot;
}

function cellText(v: ExcelJS.CellValue): string {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'object') {
    if ('richText' in v) return v.richText.map((t) => t.text).join('');
    if ('result' in v) return cellText(v.result as ExcelJS.CellValue);
    if ('text' in v) return String(v.text);
    return '';
  }
  return toAsciiDigits(String(v)).trim();
}

function moneyCell(v: ExcelJS.CellValue, label: string): Agorot {
  if (typeof v === 'number') {
    const cents = Math.round(v * 100);
    if (Math.abs(v * 100 - cents) > 1e-6) throw new Error(`${label}: أكثر من خانتين عشريتين`);
    return cents;
  }
  const t = cellText(v);
  if (!t) throw new Error(`${label} مطلوب`);
  try {
    return parseShekel(t);
  } catch {
    throw new Error(`${label} غير صالح: "${t}"`);
  }
}

function intCell(v: ExcelJS.CellValue, label: string, required: boolean): number | null {
  const t = cellText(v);
  if (!t) {
    if (required) throw new Error(`${label} مطلوب`);
    return null;
  }
  const n = Number(t);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`${label} يجب أن يكون عدداً صحيحاً: "${t}"`);
  return n;
}

function dateCell(v: ExcelJS.CellValue): string | null {
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  const t = cellText(v);
  if (!t) return null;
  let m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(t);
  const iso = m ? `${m[3]}-${m[2]!.padStart(2, '0')}-${m[1]!.padStart(2, '0')}` : /^\d{4}-\d{2}-\d{2}/.test(t) ? t.slice(0, 10) : null;
  if (!iso) throw new Error(`تاريخ الصلاحية غير صالح: "${t}" (استخدم يوم/شهر/سنة)`);
  m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  const d = new Date(Number(m![1]), Number(m![2]) - 1, Number(m![3]));
  if (d.getMonth() !== Number(m![2]) - 1) throw new Error(`تاريخ غير موجود: "${t}"`);
  return iso;
}

/** Parses and validates the uploaded workbook. Nothing is written. */
export async function previewImport(db: DbLike, file: Buffer): Promise<ImportPreview> {
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(file as unknown as ArrayBuffer);
  } catch {
    throw new BusinessError('الملف ليس ملف Excel صالحاً (xlsx)', 'import.bad_file');
  }
  const ws = wb.getWorksheet('الأصناف') ?? wb.worksheets[0];
  if (!ws) throw new BusinessError('لا توجد ورقة أصناف في الملف', 'import.no_sheet');

  // Map columns by header text so reordered columns still work.
  const colOf = new Map<ColKey, number>();
  ws.getRow(1).eachCell((c, col) => {
    const h = normalizeArabic(cellText(c.value)).replace(/\s*\*$/, '');
    const def = IMPORT_COLUMNS.find((d) => normalizeArabic(d.header).replace(/\s*\*$/, '') === h);
    if (def) colOf.set(def.key, col);
  });
  for (const req of ['name', 'unit', 'factor', 'retail', 'wholesale', 'superWholesale'] as const) {
    if (!colOf.has(req)) throw new BusinessError(`عمود "${IMPORT_COLUMNS.find((c) => c.key === req)!.header}" غير موجود في الملف`, 'import.columns');
  }

  const errors: ImportError[] = [];
  const byName = new Map<string, ImportedProduct>();
  let rowCount = 0;
  ws.eachRow({ includeEmpty: false }, (row, r) => {
    if (r === 1) return;
    const get = (k: ColKey) => (colOf.has(k) ? row.getCell(colOf.get(k)!).value : null);
    const name = cellText(get('name'));
    if (!name && IMPORT_COLUMNS.every((c) => !cellText(get(c.key)))) return; // blank row
    rowCount++;
    try {
      if (!name) throw new Error('اسم الصنف مطلوب');
      const key = normalizeArabic(name);
      let p = byName.get(key);
      if (!p) {
        const te = cellText(get('trackExpiry'));
        if (te && !['نعم', 'لا'].includes(te)) throw new Error(`تتبع الصلاحية يكون "نعم" أو "لا"`);
        p = {
          rows: [], code: cellText(get('code')) || null, name, category: cellText(get('category')) || null,
          minStockBase: intCell(get('minStock'), 'حد النقص', false) ?? 0, trackExpiry: te === 'نعم', units: [], opening: [],
        };
        byName.set(key, p);
      }
      p.rows.push(r);
      const unitName = cellText(get('unit'));
      if (!unitName) throw new Error('اسم الوحدة مطلوب');
      const factor = intCell(get('factor'), 'المعامل', true)!;
      if (factor < 1) throw new Error('المعامل يجب أن يكون 1 أو أكثر');
      const unit: ImportedUnit = {
        name: unitName, factor,
        priceRetail: moneyCell(get('retail'), 'سعر المفرق'),
        priceWholesale: moneyCell(get('wholesale'), 'سعر الجملة'),
        priceSuperWholesale: moneyCell(get('superWholesale'), 'سعر جملة الجملة'),
        barcodes: cellText(get('barcodes')).split(/[,،\s]+/).map((b) => b.trim()).filter(Boolean),
      };
      if (p.units.some((u) => u.name === unit.name)) throw new Error(`الوحدة "${unit.name}" مكررة للصنف`);
      if (p.units.some((u) => u.factor === unit.factor)) throw new Error(`المعامل ${unit.factor} مكرر للصنف`);
      p.units.push(unit);

      const qty = intCell(get('openingQty'), 'الرصيد الافتتاحي', false);
      if (qty) {
        const unitCost = moneyCell(get('unitCost'), 'تكلفة الوحدة');
        const expiryDate = dateCell(get('expiry'));
        p.opening.push({ unitName, factor, qty, baseQty: qty * factor, unitCost, cost: mulDivRound(unitCost, qty, 1), expiryDate });
      }
    } catch (e) {
      errors.push({ row: r, message: e instanceof Error ? e.message : String(e) });
    }
  });

  // Product-level checks + uniqueness against the file and the database.
  const products = [...byName.values()];
  const existingNames = new Set(db.all<{ n: string }>(sql`SELECT name_normalized AS n FROM products`).map((r) => r.n));
  const existingCodes = new Set(db.all<{ c: string }>(sql`SELECT code AS c FROM products`).map((r) => r.c));
  const existingBarcodes = new Set(db.all<{ b: string }>(sql`SELECT barcode AS b FROM unit_barcodes`).map((r) => r.b));
  const seenBarcodes = new Map<string, string>();
  const seenCodes = new Set<string>();
  for (const p of products) {
    const row = p.rows[0]!;
    if (existingNames.has(normalizeArabic(p.name))) errors.push({ row, message: `الصنف "${p.name}" موجود مسبقاً في النظام` });
    if (p.code) {
      if (existingCodes.has(p.code) || seenCodes.has(p.code)) errors.push({ row, message: `كود الصنف ${p.code} مستخدم` });
      seenCodes.add(p.code);
    }
    if (p.units.length > 0 && p.units.filter((u) => u.factor === 1).length !== 1) {
      errors.push({ row, message: `الصنف "${p.name}" يحتاج وحدة أساسية واحدة بمعامل 1` });
    }
    for (const u of p.units) for (const b of u.barcodes) {
      if (existingBarcodes.has(b)) errors.push({ row, message: `الباركود ${b} مستخدم في النظام` });
      else if (seenBarcodes.has(b)) errors.push({ row, message: `الباركود ${b} مكرر في الملف (مع "${seenBarcodes.get(b)}")` });
      seenBarcodes.set(b, p.name);
    }
  }
  errors.sort((a, b) => a.row - b.row);
  const openingValue = products.flatMap((p) => p.opening).reduce((s, o) => s + o.cost, 0);
  return { products, errors, rowCount, openingValue };
}

/** Re-validates and saves everything in one transaction; refuses if any error remains. */
export async function commitImport(db: DbLike, file: Buffer, userId: number): Promise<{ products: number; openingValue: Agorot; adjustmentNumber: number | null }> {
  const preview = await previewImport(db, file);
  if (preview.errors.length > 0) throw new BusinessError(`يوجد ${preview.errors.length} خطأ في الملف، صحّحها ثم أعد الرفع`, 'import.has_errors');
  if (preview.products.length === 0) throw new BusinessError('الملف لا يحتوي على أصناف', 'import.empty');
  return db.transaction((tx) => {
    const hasOpening = preview.products.some((p) => p.opening.length > 0);
    const adj = hasOpening ? newOpeningAdjustment(tx, userId, 'استيراد من Excel') : null;
    for (const p of preview.products) {
      const { productId } = createProduct(tx, {
        name: p.name, code: p.code ?? undefined, categoryId: p.category ? ensureCategory(tx, p.category) : null,
        minStockBase: p.minStockBase, trackExpiry: p.trackExpiry,
        units: p.units.map((u) => ({ ...u, isDefaultPurchase: u.factor === Math.max(...p.units.map((x) => x.factor)) })),
      });
      for (const o of p.opening) {
        postOpeningStock(tx, { adjustmentId: adj!.id, productId, baseQty: o.baseQty, cost: o.cost, expiryDate: p.trackExpiry ? o.expiryDate : null, userId });
      }
    }
    return { products: preview.products.length, openingValue: preview.openingValue, adjustmentNumber: adj?.number ?? null };
  });
}

/** Account statement as an Arabic (RTL) Excel sheet. */
export async function exportStatement(st: ReturnType<typeof import('./parties').getStatement>): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('كشف حساب', { views: [{ rightToLeft: true, state: 'frozen', ySplit: 4 }] });
  const party = st.party;
  ws.mergeCells('A1:G1');
  ws.getCell('A1').value = `كشف حساب ${st.partyType === 'customer' ? 'العميل' : 'المورد'}: ${party.name}`;
  ws.getCell('A1').font = { bold: true, size: 14, color: { argb: NAVY }, name: 'Cairo' };
  ws.mergeCells('A2:G2');
  ws.getCell('A2').value = `الفترة: ${st.from ?? 'البداية'} — ${st.to ?? 'اليوم'} · الرصيد الافتتاحي: ${formatShekel(Math.abs(st.openingBalance))} ₪ (${st.openingBalanceLabel})`;
  const header = ['التاريخ', 'المستند', 'رقم المستند', 'البيان', 'عليه (مدين)', 'له (دائن)', 'الرصيد'];
  ws.getRow(4).values = header;
  styleHeaderRow(ws.getRow(4));
  ws.columns = [{ width: 13 }, { width: 22 }, { width: 12 }, { width: 54 }, { width: 15 }, { width: 15 }, { width: 18 }];
  const money = (a: number) => a / 100;
  for (const r of st.rows) {
    const desc = r.itemDetails?.length ? `${r.description ?? ''}\n${r.itemDetails.join(' · ')}`.trim() : (r.description ?? '');
    const row = ws.addRow([r.date, r.label, r.docNumber ?? '', desc, r.debit ? money(r.debit) : null, r.credit ? money(r.credit) : null, money(r.balance)]);
    [5, 6, 7].forEach((c) => (row.getCell(c).numFmt = '#,##0.00'));
  }
  const total = ws.addRow(['', 'الإجمالي', '', st.closingBalanceLabel, money(st.totalDebit), money(st.totalCredit), money(st.closingBalance)]);
  total.font = { bold: true };
  [5, 6, 7].forEach((c) => (total.getCell(c).numFmt = '#,##0.00'));
  return Buffer.from(await wb.xlsx.writeBuffer());
}

/**
 * A purchase invoice or purchase return as an RTL Excel document: header (shop, document, supplier), every line with
 * unit, quantity, cost and total, then discount / net / paid / remaining (or the refund). Money cells are real numbers.
 */
export async function exportPurchaseDocument(
  doc: { kind: 'purchase'; detail: import('./purchases').PurchaseDetail } | { kind: 'purchase_return'; detail: import('./purchases').PurchaseReturnDetail },
  shopName: string,
): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = shopName;
  const isPurchase = doc.kind === 'purchase';
  const d = doc.detail;
  const ws = wb.addWorksheet(isPurchase ? 'فاتورة شراء' : 'مرتجع مشتريات', { views: [{ rightToLeft: true }] });
  const money = (a: number) => a / 100;
  const MONEY = '#,##0.00 "₪"';
  ws.columns = [{ width: 6 }, { width: 42 }, { width: 16 }, { width: 12 }, { width: 16 }, { width: 16 }, { width: 14 }];
  ws.mergeCells('A1:G1');
  ws.getCell('A1').value = shopName;
  ws.getCell('A1').font = { bold: true, size: 16, color: { argb: NAVY }, name: 'Cairo' };
  ws.mergeCells('A2:G2');
  const title = isPurchase ? `فاتورة شراء رقم ${d.number}` : `مرتجع مشتريات رقم ${d.number}`;
  ws.getCell('A2').value = title;
  ws.getCell('A2').font = { bold: true, size: 14, name: 'Cairo' };
  const meta: [string, string | number][] = isPurchase
    ? [['المورد', d.supplier], ['هاتف المورد', d.supplierPhone ?? '—'], ['التاريخ', (d as import('./purchases').PurchaseDetail).date],
      ['رقم فاتورة المورد', (d as import('./purchases').PurchaseDetail).supplierInvoiceNo ?? '—'], ['المستخدم', d.user]]
    : [['المورد', d.supplier], ['هاتف المورد', d.supplierPhone ?? '—'], ['التاريخ', new Date((d as import('./purchases').PurchaseReturnDetail).createdAt).toLocaleDateString('en-CA')],
      ['من فاتورة شراء', (d as import('./purchases').PurchaseReturnDetail).purchaseNumber ?? 'مرتجع حر'], ['المستخدم', d.user]];
  meta.forEach(([k, v], i) => { const row = ws.getRow(3 + i); row.getCell(1).value = k; row.getCell(1).font = { bold: true }; ws.mergeCells(3 + i, 2, 3 + i, 4); row.getCell(2).value = v; });
  const headerRow = 3 + meta.length + 1;
  ws.getRow(headerRow).values = isPurchase
    ? ['#', 'الصنف', 'الوحدة', 'الكمية', 'سعر الوحدة', 'الإجمالي', 'الصلاحية']
    : ['#', 'الصنف', 'الوحدة', 'الكمية', 'سعر الوحدة', 'الإجمالي'];
  styleHeaderRow(ws.getRow(headerRow));
  ws.views = [{ rightToLeft: true, state: 'frozen', ySplit: headerRow }];
  d.items.forEach((it, i) => {
    const unit = `${it.unitName}${it.factor > 1 ? ` (${it.factor})` : ''}`;
    const bonus = isPurchase && (it as { isBonus?: boolean | number }).isBonus ? ' — بونص' : '';
    const row = ws.addRow(isPurchase
      ? [i + 1, it.productName + bonus, unit, it.qty, money(it.unitCost), money(it.total), (it as { expiryDate?: string | null }).expiryDate ?? '']
      : [i + 1, it.productName, unit, it.qty, money(it.unitCost), money(it.total)]);
    [5, 6].forEach((c) => (row.getCell(c).numFmt = MONEY));
  });
  ws.addRow([]);
  const totals: [string, number][] = isPurchase
    ? [['الإجمالي', (d as import('./purchases').PurchaseDetail).subtotal], ['الخصم', (d as import('./purchases').PurchaseDetail).discount],
      ['الصافي', d.total], ['المدفوع', (d as import('./purchases').PurchaseDetail).paid], ['المتبقي على الحساب', d.total - (d as import('./purchases').PurchaseDetail).paid]]
    : [['قيمة المرتجع', d.total]];
  for (const [label, value] of totals) {
    const row = ws.addRow(['', '', '', '', label, money(value)]);
    row.getCell(5).font = { bold: true };
    row.getCell(6).numFmt = MONEY;
    row.getCell(6).font = { bold: true };
  }
  if (isPurchase) {
    for (const p of (d as import('./purchases').PurchaseDetail).payments) ws.addRow(['', '', '', '', `دفعة: ${p.method}`, money(p.ilsAmount)]).getCell(6).numFmt = MONEY;
  } else {
    const r = (d as import('./purchases').PurchaseReturnDetail).refund;
    ws.addRow(['', '', '', '', 'طريقة التسوية', r.type === 'cash' ? `استرداد نقدي — ${r.method}` : 'خصم من حساب المورد']);
  }
  if (d.notes) ws.addRow(['', 'ملاحظات: ' + d.notes]);
  return Buffer.from(await wb.xlsx.writeBuffer());
}

const SHEKEL_FMT = '#,##0.00 "₪"';

/**
 * A sales invoice as an RTL Excel sheet, exactly as printed: lines, totals, payments, balances and returns.
 * Built from SaleDetail only, which carries no cost / profit, so the same file is safe for the cashier.
 */
export async function exportSaleDocument(
  d: import('./sales-admin').SaleDetail,
  opts: { shopName: string; tierNames: Record<string, string>; returns: { number: number; createdAt: number; total: number; refundType: string }[] },
): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = opts.shopName;
  const ws = wb.addWorksheet('فاتورة مبيعات', { views: [{ rightToLeft: true }] });
  const money = (a: number) => a / 100;
  ws.columns = [{ width: 6 }, { width: 14 }, { width: 40 }, { width: 16 }, { width: 12 }, { width: 16 }, { width: 14 }, { width: 16 }];
  ws.mergeCells('A1:H1');
  ws.getCell('A1').value = opts.shopName;
  ws.getCell('A1').font = { bold: true, size: 16, color: { argb: NAVY }, name: 'Cairo' };
  ws.mergeCells('A2:H2');
  ws.getCell('A2').value = `فاتورة مبيعات رقم ${d.number}${d.version > 1 ? ` (معدّلة — نسخة ${d.version})` : ''}${d.status === 'voided' ? ' — ملغاة' : ''}`;
  ws.getCell('A2').font = { bold: true, size: 14, name: 'Cairo', color: d.status === 'voided' ? { argb: 'FFB91C1C' } : undefined };
  const dmy = (iso: string | null) => (iso ? iso.split('-').reverse().join('/') : '—');
  const meta: [string, string][] = [
    ['العميل', d.customer.name], ['هاتف العميل', d.customer.phone ?? '—'], ['التاريخ', dmy(d.date)],
    ['الشريحة', opts.tierNames[d.priceTier] ?? d.priceTier], ['المستخدم', d.user],
  ];
  meta.forEach(([k, v], i) => {
    const row = ws.getRow(3 + i);
    row.getCell(1).value = k;
    row.getCell(1).font = { bold: true };
    ws.mergeCells(3 + i, 1, 3 + i, 2);
    ws.mergeCells(3 + i, 3, 3 + i, 4);
    row.getCell(3).value = v;
  });
  const headerRow = 3 + meta.length + 1;
  ws.getRow(headerRow).values = ['#', 'رمز الصنف', 'الصنف', 'الوحدة', 'الكمية', 'سعر الوحدة', 'الخصم', 'الإجمالي'];
  styleHeaderRow(ws.getRow(headerRow));
  ws.views = [{ rightToLeft: true, state: 'frozen', ySplit: headerRow }];
  d.items.forEach((it, i) => {
    const unit = `${it.unitName}${it.factor > 1 ? ` (${it.factor})` : ''}`;
    const returned = it.returnedBase > 0 ? ` — مرتجع ${it.returnedBase / it.factor}` : '';
    const row = ws.addRow([i + 1, it.productCode, it.productName + returned, unit, it.qty, money(it.unitPrice), money(it.discount), money(it.total)]);
    [6, 7, 8].forEach((c) => (row.getCell(c).numFmt = SHEKEL_FMT));
  });
  ws.addRow([]);
  const totals: [string, number][] = [
    ['المجموع', d.subtotal], ['خصم الفاتورة', d.invoiceDiscount], ['الصافي', d.total], ['المدفوع', d.paid], ['على الحساب', d.onAccount],
  ];
  if (!d.customer.isWalkIn) totals.push(['الرصيد السابق', d.previousBalance], ['الرصيد بعد الفاتورة', d.currentBalance]);
  for (const [label, value] of totals) {
    const row = ws.addRow(['', '', '', '', '', '', label, money(value)]);
    row.getCell(7).font = { bold: true };
    row.getCell(8).numFmt = SHEKEL_FMT;
    row.getCell(8).font = { bold: true };
  }
  if (d.payments.length) {
    ws.addRow([]);
    ws.addRow(['', '', 'الدفعات']).getCell(3).font = { bold: true };
    for (const p of d.payments) {
      const foreign = p.currency === 'ILS' ? '' : ` (${(p.amount / (p.currency === 'JOD' ? 1000 : 100)).toFixed(p.currency === 'JOD' ? 3 : 2)} ${p.currency})`;
      const row = ws.addRow(['', '', `${p.method}${foreign}${p.reference ? ` — ${p.reference}` : ''}`, '', '', '', '', money(p.ilsAmount)]);
      row.getCell(8).numFmt = SHEKEL_FMT;
    }
  }
  if (opts.returns.length) {
    ws.addRow([]);
    ws.addRow(['', '', 'المرتجعات']).getCell(3).font = { bold: true };
    for (const r of opts.returns) {
      const row = ws.addRow(['', '', `مرتجع رقم ${r.number} — ${new Date(r.createdAt).toLocaleDateString('en-GB')} — ${r.refundType === 'account' ? 'على الحساب' : 'نقداً'}`, '', '', '', '', money(r.total)]);
      row.getCell(8).numFmt = SHEKEL_FMT;
    }
  }
  if (d.notes) ws.addRow(['', '', 'ملاحظات: ' + d.notes]);
  return Buffer.from(await wb.xlsx.writeBuffer());
}

/** The sales list as filtered on the «المبيعات» screen. No cost / profit columns (the list has none). */
export async function exportSalesList(
  rows: import('./sales-admin').SaleListRow[],
  opts: { shopName: string; title: string; tierNames: Record<string, string>; summary: ReturnType<typeof import('./sales-admin').salesSummary> },
): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = opts.shopName;
  const ws = wb.addWorksheet('المبيعات', { views: [{ rightToLeft: true }] });
  const cols = ['رقم الفاتورة', 'التاريخ', 'الوقت', 'العميل', 'الشريحة', 'الصافي', 'المدفوع', 'على الحساب', 'المرتجعات', 'المستخدم', 'الحالة'];
  ws.columns = [{ width: 14 }, { width: 13 }, { width: 10 }, { width: 32 }, { width: 14 }, { width: 15 }, { width: 15 }, { width: 15 }, { width: 14 }, { width: 14 }, { width: 12 }];
  ws.mergeCells(1, 1, 1, cols.length);
  ws.getCell('A1').value = `${opts.shopName} — ${opts.title}`;
  ws.getCell('A1').font = { bold: true, size: 14, color: { argb: NAVY }, name: 'Cairo' };
  ws.getRow(3).values = cols;
  styleHeaderRow(ws.getRow(3));
  for (const r of [...rows].reverse()) {
    const t = new Date(r.postedAt);
    const row = ws.addRow([
      r.number + (r.version > 1 ? ` (${r.version})` : ''), r.date.split('-').reverse().join('/'),
      `${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`, r.customer, opts.tierNames[r.tier] ?? r.tier,
      r.total / 100, r.paid / 100, r.onAccount / 100, r.returnsTotal / 100, r.user, r.status === 'voided' ? 'ملغاة' : 'مرحّلة',
    ]);
    [6, 7, 8, 9].forEach((c) => (row.getCell(c).numFmt = SHEKEL_FMT));
    if (r.status === 'voided') row.font = { color: { argb: 'FF94A3B8' }, strike: true };
  }
  ws.views = [{ rightToLeft: true, state: 'frozen', ySplit: 3 }];
  ws.autoFilter = { from: { row: 3, column: 1 }, to: { row: 3, column: cols.length } };
  ws.addRow([]);
  const s = opts.summary;
  for (const [label, value, isMoney] of [['عدد الفواتير المرحّلة', s.count, false], ['الملغاة', s.voided, false], ['إجمالي المبيعات', s.total, true], ['المدفوع', s.paid, true], ['الآجل', s.onAccount, true], ['المرتجعات', s.returnsTotal, true]] as const) {
    const row = ws.addRow(['', '', '', label, '', isMoney ? value / 100 : value]);
    row.font = { bold: true };
    if (isMoney) row.getCell(6).numFmt = SHEKEL_FMT;
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}

/** A count (جرد) as an RTL Excel sheet: every line with system / counted / difference and status; values for the owner. */
export async function exportCountSession(view: import('./stock-counts').CountSessionView, role: 'owner' | 'cashier'): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet(`جرد ${view.number}`, { views: [{ rightToLeft: true }] });
  const owner = role === 'owner';
  const STATUS: Record<string, string> = { uncounted: 'لم يُجرد', matched: 'مطابق', short: 'عجز', surplus: 'زيادة' };
  const cols = ['الرمز', 'الصنف', 'التصنيف', 'كمية النظام', 'الكمية الفعلية', 'الفرق', 'الحالة', 'ملاحظة', ...(owner ? ['قيمة الفرق'] : [])];
  ws.mergeCells(1, 1, 1, cols.length);
  ws.getCell('A1').value = `${view.title} — رقم ${view.number} (${view.status === 'posted' ? 'معتمد' : view.status === 'cancelled' ? 'ملغى' : 'مفتوح'})`;
  ws.getCell('A1').font = { bold: true, size: 14, color: { argb: NAVY }, name: 'Cairo' };
  ws.getRow(3).values = cols;
  styleHeaderRow(ws.getRow(3));
  ws.columns = [{ width: 12 }, { width: 40 }, { width: 18 }, { width: 22 }, { width: 22 }, { width: 22 }, { width: 12 }, { width: 26 }, ...(owner ? [{ width: 16 }] : [])];
  for (const l of view.lines) {
    const row = ws.addRow([l.code, l.name, l.category ?? '', l.systemText, l.countedText ?? '', l.diffText ?? '', STATUS[l.status],
      l.moved ? 'تحرك المخزون بعد العدّ' : '', ...(owner ? [(l.valueDiff ?? 0) / 100] : [])]);
    if (owner) row.getCell(cols.length).numFmt = '#,##0.00 "₪"';
  }
  ws.views = [{ rightToLeft: true, state: 'frozen', ySplit: 3 }];
  ws.autoFilter = { from: { row: 3, column: 1 }, to: { row: 3, column: cols.length } };
  ws.addRow([]);
  const s = view.summary;
  for (const [label, value] of [['عدد الأصناف', s.lines], ['تم جردها', s.counted], ['لم تُجرد', s.uncounted], ['مطابقة', s.matched], ['عجز', s.short], ['زيادة', s.surplus]] as const) {
    ws.addRow(['', label, value]).font = { bold: true };
  }
  if (owner) {
    for (const [label, value] of [['قيمة العجز', s.shortValue ?? 0], ['قيمة الزيادة', s.surplusValue ?? 0], ['صافي الفرق', s.netValue ?? 0]] as const) {
      const row = ws.addRow(['', label, value / 100]);
      row.font = { bold: true };
      row.getCell(3).numFmt = '#,##0.00 "₪"';
    }
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}

function styleHeaderRow(row: ExcelJS.Row) {
  row.height = 26;
  row.eachCell((c) => {
    c.font = { bold: true, color: { argb: 'FFFFFFFF' }, name: 'Cairo' };
    c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: NAVY } };
    c.alignment = { vertical: 'middle', horizontal: 'center', readingOrder: 'rtl' };
  });
}
