import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { assertAgorot, formatQty, matchesAll, mulDivRound, normalizeArabic, toAsciiDigits, type Agorot } from '@herzallah/shared';
import { auditLog, batches, categories, productUnits, products, settings, stockMovements, unitBarcodes } from '../db/schema';
import { BusinessError, addDays, today, type DbLike } from './context';
import { nextNumber } from './sequences';
import { topUpBatches } from './stock';

export interface UnitInput {
  /** Existing unit id when editing; omit for a new unit. */
  id?: number;
  name: string;
  factor: number;
  priceRetail: Agorot;
  priceWholesale: Agorot;
  priceSuperWholesale: Agorot;
  barcodes?: string[];
  isDefaultSale?: boolean;
  isDefaultPurchase?: boolean;
}

export interface ProductInput {
  name: string;
  categoryId?: number | null;
  minStockBase?: number;
  trackExpiry?: boolean;
  notes?: string | null;
  code?: string;
  purchaseCost?: Agorot | null;
  units: UnitInput[];
}

// ---------------------------------------------------------------- categories

export function ensureCategory(db: DbLike, name: string): number {
  const clean = name.trim();
  const found = db.select().from(categories).where(eq(categories.name, clean)).get();
  if (found) return found.id;
  return db.insert(categories).values({ name: clean }).returning({ id: categories.id }).get().id;
}

export function listCategories(db: DbLike) {
  return db.all<{ id: number; name: string; sort: number; products: number }>(sql`
    SELECT c.id, c.name, c.sort, COUNT(p.id) AS products FROM categories c
    LEFT JOIN products p ON p.category_id = c.id GROUP BY c.id ORDER BY c.sort, c.name`);
}

export function renameCategory(db: DbLike, id: number, name: string) {
  const clean = name.trim();
  if (!clean) throw new BusinessError('اسم التصنيف مطلوب', 'category.name');
  const dup = db.select().from(categories).where(eq(categories.name, clean)).get();
  if (dup && dup.id !== id) throw new BusinessError('يوجد تصنيف بنفس الاسم', 'category.duplicate');
  db.update(categories).set({ name: clean }).where(eq(categories.id, id)).run();
}

/**
 * Deletes an empty category. A stock count loaded from it keeps its title: cancelled counts and counts with nothing
 * counted simply lose the link; an open or approved count that has counted lines blocks the delete.
 */
export function deleteCategory(db: DbLike, id: number) {
  db.transaction((tx) => {
    if (!tx.select({ id: categories.id }).from(categories).where(eq(categories.id, id)).get()) throw new BusinessError('التصنيف غير موجود', 'category.not_found');
    const used = tx.get<{ n: number }>(sql`SELECT COUNT(*) AS n FROM products WHERE category_id = ${id}`).n;
    if (used > 0) throw new BusinessError(`لا يمكن حذف تصنيف يحتوي على ${used} صنفاً`, 'category.in_use');
    const counted = tx.get<{ n: number | null } | undefined>(sql`
      SELECT MIN(s.number) AS n FROM stock_count_sessions s
      WHERE s.category_id = ${id} AND s.status <> 'cancelled'
        AND EXISTS (SELECT 1 FROM stock_count_lines l WHERE l.session_id = s.id AND l.counted_base IS NOT NULL)`)?.n;
    if (counted) {
      throw new BusinessError(`لا يمكن حذف التصنيف لأن الجرد رقم ${counted} عليه أصناف معدودة. ألغِ الجرد أولاً أو أبقِ التصنيف.`, 'category.in_count');
    }
    tx.run(sql`UPDATE stock_count_sessions SET category_id = NULL WHERE category_id = ${id}`);
    tx.delete(categories).where(eq(categories.id, id)).run();
  });
}

// ---------------------------------------------------------------- barcodes

/** EAN-13 check digit for a 12-digit body. */
export function ean13CheckDigit(body12: string): number {
  const sum = [...body12].reduce((acc, d, i) => acc + Number(d) * (i % 2 === 0 ? 1 : 3), 0);
  return (10 - (sum % 10)) % 10;
}

/**
 * Generates a unique in-store EAN-13 barcode (prefix 200 = reserved for in-store use, never a real
 * product) for items without a factory barcode, e.g. locally filled bulk bottles.
 */
export function generateBarcode(db: DbLike): string {
  for (;;) {
    const n = nextNumber(db, 'barcode');
    const body = `200${String(n).padStart(9, '0')}`; // 200 + 9 digits = 12, + check digit
    const code = body + ean13CheckDigit(body);
    if (!db.select().from(unitBarcodes).where(eq(unitBarcodes.barcode, code)).get()) return code;
  }
}

function cleanBarcodes(list: string[] | undefined): string[] {
  return [...new Set((list ?? []).map((b) => b.trim()).filter(Boolean))];
}

/** Throws a clear Arabic error if any barcode is repeated in the input or used by another product. */
function checkBarcodes(db: DbLike, units: UnitInput[], productId: number | null) {
  const all = units.flatMap((u) => cleanBarcodes(u.barcodes));
  const dupInInput = all.find((b, i) => all.indexOf(b) !== i);
  if (dupInInput) throw new BusinessError(`الباركود ${dupInInput} مكرر داخل نفس الصنف`, 'barcode.duplicate');
  if (all.length === 0) return;
  const taken = db
    .select({ barcode: unitBarcodes.barcode, productId: productUnits.productId, name: products.name })
    .from(unitBarcodes)
    .innerJoin(productUnits, eq(productUnits.id, unitBarcodes.unitId))
    .innerJoin(products, eq(products.id, productUnits.productId))
    .where(inArray(unitBarcodes.barcode, all))
    .all()
    .find((r) => r.productId !== productId);
  if (taken) throw new BusinessError(`الباركود ${taken.barcode} مستخدم للصنف "${taken.name}"`, 'barcode.taken');
}

// ---------------------------------------------------------------- products

function validate(input: ProductInput) {
  if (!input.name?.trim()) throw new BusinessError('اسم الصنف مطلوب', 'product.name');
  if (input.units.length === 0) throw new BusinessError('أضف وحدة واحدة على الأقل', 'product.units');
  if (input.units.filter((u) => u.factor === 1).length !== 1) {
    throw new BusinessError('يجب أن يكون للصنف وحدة أساسية واحدة بمعامل 1', 'product.base_unit');
  }
  const names = input.units.map((u) => u.name.trim());
  if (names.some((n) => !n)) throw new BusinessError('اسم الوحدة مطلوب', 'unit.name');
  if (new Set(names).size !== names.length) throw new BusinessError('أسماء الوحدات مكررة', 'unit.duplicate');
  const factors = input.units.map((u) => u.factor);
  if (factors.some((f) => !Number.isSafeInteger(f) || f < 1)) throw new BusinessError('معامل التحويل يجب أن يكون عدداً صحيحاً ≥ 1', 'unit.factor');
  if (new Set(factors).size !== factors.length) throw new BusinessError('لا يمكن أن تتساوى وحدتان في معامل التحويل', 'unit.factor_duplicate');
  for (const u of input.units) for (const p of [u.priceRetail, u.priceWholesale, u.priceSuperWholesale]) {
    assertAgorot(p, 'السعر');
    if (p < 0) throw new BusinessError('السعر لا يكون سالباً', 'unit.price');
  }
  if (input.purchaseCost !== undefined && input.purchaseCost !== null) {
    assertAgorot(input.purchaseCost, 'سعر الشراء');
    if (input.purchaseCost < 0) throw new BusinessError('سعر الشراء لا يكون سالباً', 'product.purchase_cost');
  }
  if (!Number.isSafeInteger(input.minStockBase ?? 0) || (input.minStockBase ?? 0) < 0) throw new BusinessError('حد النقص غير صالح', 'product.min');
}

function unitValues(productId: number, u: UnitInput, hasDefaultSale: boolean, hasDefaultPurchase: boolean) {
  return {
    productId, name: u.name.trim(), factor: u.factor, priceRetail: u.priceRetail, priceWholesale: u.priceWholesale,
    priceSuperWholesale: u.priceSuperWholesale,
    isDefaultSale: hasDefaultSale ? !!u.isDefaultSale : u.factor === 1,
    isDefaultPurchase: hasDefaultPurchase ? !!u.isDefaultPurchase : false,
    active: true,
  };
}

/** Creates a product with its units and barcodes. Exactly one unit must have factor 1 (the base unit). */
export function createProduct(db: DbLike, input: ProductInput): { productId: number; unitIds: number[] } {
  validate(input);
  return db.transaction((tx) => {
    checkBarcodes(tx, input.units, null);
    const code = input.code?.trim() || String(1000 + nextNumber(tx, 'product'));
    if (tx.select().from(products).where(eq(products.code, code)).get()) throw new BusinessError(`كود الصنف ${code} مستخدم`, 'product.code_taken');
    const productId = tx
      .insert(products)
      .values({
        code, name: input.name.trim(), nameNormalized: normalizeArabic(input.name), categoryId: input.categoryId ?? null,
        minStockBase: input.minStockBase ?? 0, trackExpiry: input.trackExpiry ?? false, notes: input.notes ?? null,
        ...(input.purchaseCost !== undefined && input.purchaseCost !== null ? { lastCostAgorot: input.purchaseCost, lastCostBaseQty: 1 } : {}),
      })
      .returning({ id: products.id })
      .get().id;
    const hasSale = input.units.some((u) => u.isDefaultSale);
    const hasPurchase = input.units.some((u) => u.isDefaultPurchase);
    const unitIds = input.units.map((u) => {
      const unitId = tx.insert(productUnits).values(unitValues(productId, u, hasSale, hasPurchase)).returning({ id: productUnits.id }).get().id;
      for (const barcode of cleanBarcodes(u.barcodes)) tx.insert(unitBarcodes).values({ unitId, barcode }).run();
      return unitId;
    });
    const autoFrac = tx.select().from(settings).where(eq(settings.key, 'pos.auto_fractions')).get();
    if (autoFrac?.value === true && input.units.every((u) => u.factor < 1000)) {
      enableProductFractions(tx, { productId, subUnitName: 'جزء', scale: 1000, userId: 1 });
    }
    return { productId, unitIds };
  });
}

/**
 * Edits a product. Units sent with an `id` are updated, new ones inserted; units left out are deleted
 * when never used in a document, otherwise deactivated (history keeps its factor snapshot).
 * Barcodes of each unit are replaced by the given list. Price changes are audited.
 */
export function updateProduct(db: DbLike, productId: number, input: ProductInput, userId: number): void {
  validate(input);
  db.transaction((tx) => {
    const before = getProductDetail(tx, productId, 'owner');
    checkBarcodes(tx, input.units, productId);
    if (input.code && input.code !== before.code) {
      const dup = tx.select().from(products).where(eq(products.code, input.code.trim())).get();
      if (dup) throw new BusinessError(`كود الصنف ${input.code} مستخدم`, 'product.code_taken');
    }
    const baseBefore = before.units.find((u) => u.factor === 1);
    const baseAfter = input.units.find((u) => u.factor === 1);
    if (baseBefore && baseAfter?.id !== baseBefore.id) {
      throw new BusinessError('لا يمكن تغيير الوحدة الأساسية لصنف موجود', 'product.base_unit_change');
    }
    tx.update(products)
      .set({
        name: input.name.trim(), nameNormalized: normalizeArabic(input.name), categoryId: input.categoryId ?? null,
        minStockBase: input.minStockBase ?? 0, trackExpiry: input.trackExpiry ?? false, notes: input.notes ?? null,
        ...(input.code ? { code: input.code.trim() } : {}),
        ...(input.purchaseCost !== undefined && input.purchaseCost !== null ? { lastCostAgorot: input.purchaseCost, lastCostBaseQty: 1 } : {}),
      })
      .where(eq(products.id, productId))
      .run();
    // Expiry tracking switched on: the stock already on the shelf becomes one batch without expiry (so FEFO and the
    // batches add up to the stock); switched off: the batches no longer hold anything.
    const track = input.trackExpiry ?? false;
    if (track && !before.trackExpiry) topUpBatches(tx, productId, Number.MAX_SAFE_INTEGER, 'adjustment', null);
    if (!track && before.trackExpiry) tx.update(batches).set({ qtyRemaining: 0 }).where(eq(batches.productId, productId)).run();

    const keep = new Set(input.units.filter((u) => u.id).map((u) => u.id!));
    for (const old of before.units.filter((u) => !keep.has(u.id))) {
      tx.delete(unitBarcodes).where(eq(unitBarcodes.unitId, old.id)).run();
      const used = tx.get<{ n: number }>(sql`
        SELECT (SELECT COUNT(*) FROM sales_invoice_items WHERE unit_id = ${old.id}) + (SELECT COUNT(*) FROM purchase_items WHERE unit_id = ${old.id})
             + (SELECT COUNT(*) FROM sales_return_items WHERE unit_id = ${old.id}) + (SELECT COUNT(*) FROM purchase_return_items WHERE unit_id = ${old.id}) AS n`).n;
      // Used in documents → keep the row (history) but free its name for reuse.
      if (used > 0) tx.update(productUnits).set({ active: false, name: `${old.name} (موقوفة #${old.id})` }).where(eq(productUnits.id, old.id)).run();
      else tx.delete(productUnits).where(eq(productUnits.id, old.id)).run();
    }
    const hasSale = input.units.some((u) => u.isDefaultSale);
    const hasPurchase = input.units.some((u) => u.isDefaultPurchase);
    for (const u of input.units) {
      const values = unitValues(productId, u, hasSale, hasPurchase);
      let unitId = u.id;
      if (unitId) {
        if (!before.units.some((x) => x.id === unitId)) throw new BusinessError('وحدة لا تخص هذا الصنف', 'unit.mismatch');
        tx.update(productUnits).set(values).where(eq(productUnits.id, unitId)).run();
        tx.delete(unitBarcodes).where(eq(unitBarcodes.unitId, unitId)).run();
      } else {
        unitId = tx.insert(productUnits).values(values).returning({ id: productUnits.id }).get().id;
      }
      for (const barcode of cleanBarcodes(u.barcodes)) tx.insert(unitBarcodes).values({ unitId, barcode }).run();
    }
    const after = getProductDetail(tx, productId, 'owner');
    const prices = (d: typeof before) => d.units.map((u) => ({ unit: u.name, factor: u.factor, retail: u.priceRetail, wholesale: u.priceWholesale, superWholesale: u.priceSuperWholesale }));
    tx.insert(auditLog).values({ userId, action: 'product.update', entity: 'product', entityId: productId, before: { name: before.name, units: prices(before) }, after: { name: after.name, units: prices(after) } }).run();
  });
}

export function setProductActive(db: DbLike, productId: number, active: boolean, userId: number) {
  db.transaction((tx) => {
    if (!tx.select({ id: products.id }).from(products).where(eq(products.id, productId)).get()) throw new BusinessError('الصنف غير موجود', 'product.not_found');
    tx.update(products).set({ active }).where(eq(products.id, productId)).run();
    tx.insert(auditLog).values({ userId, action: active ? 'product.activate' : 'product.deactivate', entity: 'product', entityId: productId }).run();
  });
}

/**
 * Permanently deletes a product that never moved (e.g. created by mistake or duplicated by an import).
 * Any stock, batch, stock movement, sale, purchase, return or adjustment line blocks it — such a product
 * can only be deactivated ("إيقاف الصنف") so history, stock value and COGS stay intact.
 */
export function deleteProduct(db: DbLike, productId: number, userId: number) {
  db.transaction((tx) => {
    const p = tx.get<{ name: string; code: string; stockQty: number } | undefined>(
      sql`SELECT name, code, stock_qty AS stockQty FROM products WHERE id = ${productId}`);
    if (!p) throw new BusinessError('الصنف غير موجود', 'product.not_found');
    const used = tx.get<{ n: number }>(sql`
      SELECT (SELECT COUNT(*) FROM stock_movements WHERE product_id = ${productId})
           + (SELECT COUNT(*) FROM batches WHERE product_id = ${productId})
           + (SELECT COUNT(*) FROM stock_adjustment_items WHERE product_id = ${productId})
           + (SELECT COUNT(*) FROM purchase_items WHERE product_id = ${productId})
           + (SELECT COUNT(*) FROM purchase_return_items WHERE product_id = ${productId})
           + (SELECT COUNT(*) FROM sales_invoice_items WHERE product_id = ${productId})
           + (SELECT COUNT(*) FROM sales_return_items WHERE product_id = ${productId}) AS n`)!.n;
    if (used > 0 || p.stockQty !== 0) {
      throw new BusinessError(`لا يمكن حذف الصنف «${p.name}» لأن عليه حركات (مشتريات أو مبيعات أو مخزون). يمكنك إيقافه بدلاً من الحذف.`, 'product.has_activity');
    }
    // Stock counts: a line counted in an open or approved count is history and blocks the delete; lines never counted
    // and every line of a cancelled count are cleared first.
    const counted = tx.get<{ n: number | null } | undefined>(sql`
      SELECT MIN(s.number) AS n FROM stock_count_lines l JOIN stock_count_sessions s ON s.id = l.session_id
      WHERE l.product_id = ${productId} AND l.counted_base IS NOT NULL AND s.status <> 'cancelled'`)?.n;
    if (counted) {
      throw new BusinessError(`لا يمكن حذف الصنف «${p.name}» لأنه معدود في الجرد رقم ${counted}. ألغِ الجرد أو أوقف الصنف بدلاً من الحذف.`, 'product.in_count');
    }
    tx.run(sql`DELETE FROM stock_count_lines WHERE product_id = ${productId}`);
    const before = getProductDetail(tx, productId, 'owner');
    const unitIds = before.units.map((u) => u.id);
    const allUnitIds = tx.all<{ id: number }>(sql`SELECT id FROM product_units WHERE product_id = ${productId}`).map((r) => r.id);
    if (allUnitIds.length) tx.delete(unitBarcodes).where(inArray(unitBarcodes.unitId, allUnitIds)).run();
    tx.delete(productUnits).where(eq(productUnits.productId, productId)).run();
    tx.delete(products).where(eq(products.id, productId)).run();
    // Drop it from the POS quick-pick grid if it was pinned.
    const qp = tx.select().from(settings).where(eq(settings.key, 'pos.quick_picks')).get();
    if (Array.isArray(qp?.value) && (qp.value as number[]).includes(productId)) {
      const updated = (qp.value as number[]).filter((id) => id !== productId);
      tx.update(settings).set({ value: updated, updatedAt: Date.now() }).where(eq(settings.key, 'pos.quick_picks')).run();
    }
    tx.insert(auditLog).values({
      userId, action: 'product.delete', entity: 'product', entityId: productId,
      before: { name: p.name, code: p.code, units: before.units.map((u) => ({ id: u.id, name: u.name, factor: u.factor, retail: u.priceRetail, barcodes: u.barcodes })), unitIds },
    }).run();
  });
}

/** Loads a unit and checks it belongs to the product. */
export function loadUnit(db: DbLike, productId: number, unitId: number) {
  const u = db.select().from(productUnits).where(eq(productUnits.id, unitId)).get();
  if (!u || u.productId !== productId) {
    if (!db.select({ id: products.id }).from(products).where(eq(products.id, productId)).get()) throw new BusinessError('الصنف غير موجود', 'product.not_found');
    throw new BusinessError('الوحدة لا تخص هذا الصنف', 'unit.mismatch');
  }
  if (!u.active) throw new BusinessError(`الوحدة "${u.name}" موقوفة`, 'unit.inactive');
  return u;
}

function unitsWithBarcodes(db: DbLike, productIds: number[]) {
  if (productIds.length === 0) return new Map<number, ProductUnitView[]>();
  const units = db.select().from(productUnits).where(and(inArray(productUnits.productId, productIds), eq(productUnits.active, true))).orderBy(asc(productUnits.factor)).all();
  const codes = units.length
    ? db.select().from(unitBarcodes).where(inArray(unitBarcodes.unitId, units.map((u) => u.id))).orderBy(asc(unitBarcodes.id)).all()
    : [];
  const map = new Map<number, ProductUnitView[]>();
  for (const u of units) {
    const view: ProductUnitView = {
      id: u.id, name: u.name, factor: u.factor, priceRetail: u.priceRetail, priceWholesale: u.priceWholesale,
      priceSuperWholesale: u.priceSuperWholesale, isDefaultSale: u.isDefaultSale, isDefaultPurchase: u.isDefaultPurchase,
      barcodes: codes.filter((c) => c.unitId === u.id).map((c) => c.barcode),
    };
    map.set(u.productId, [...(map.get(u.productId) ?? []), view]);
  }
  return map;
}

export interface ProductUnitView {
  id: number;
  name: string;
  factor: number;
  priceRetail: Agorot;
  priceWholesale: Agorot;
  priceSuperWholesale: Agorot;
  isDefaultSale: boolean;
  isDefaultPurchase: boolean;
  barcodes: string[];
}

export type ProductStatus = 'all' | 'low' | 'expiring' | 'inactive';

export interface ProductRow {
  id: number;
  code: string;
  name: string;
  categoryId: number | null;
  category: string | null;
  active: boolean;
  trackExpiry: boolean;
  minStockBase: number;
  stockQty: number;
  qtyText: string;
  low: boolean;
  nearestExpiry: string | null;
  expiringSoon: boolean;
  units: ProductUnitView[];
  /** Owner only. */
  stockValue?: Agorot;
  /** Owner only: weighted-average cost of one base unit (agorot, rounded). */
  avgCost?: Agorot;
}

function expiryDays(db: DbLike): number {
  const row = db.get<{ value: string } | undefined>(sql`SELECT value FROM settings WHERE key = 'alerts'`);
  return (row ? (JSON.parse(row.value) as { expiryDays?: number }).expiryDays : undefined) ?? 60;
}

/**
 * Product list with tokenized Arabic search over name, code and barcodes (spec §19.5).
 * Cost fields are only included for the owner — the cashier response never contains them.
 */
export function listProducts(
  db: DbLike,
  opts: { q?: string; categoryId?: number | null; status?: ProductStatus; role: 'owner' | 'cashier'; ids?: number[] },
): ProductRow[] {
  const status = opts.status ?? 'all';
  const rows = db.all<{
    id: number; code: string; name: string; nameNormalized: string; categoryId: number | null; category: string | null; active: number;
    trackExpiry: number; minStockBase: number; stockQty: number; stockValue: number; nearestExpiry: string | null;
  }>(sql`
    SELECT p.id, p.code, p.name, p.name_normalized AS nameNormalized, p.category_id AS categoryId, c.name AS category, p.active,
      p.track_expiry AS trackExpiry, p.min_stock_base AS minStockBase, p.stock_qty AS stockQty, p.stock_value AS stockValue,
      (SELECT MIN(b.expiry_date) FROM batches b WHERE b.product_id = p.id AND b.qty_remaining > 0 AND b.expiry_date IS NOT NULL) AS nearestExpiry
    FROM products p LEFT JOIN categories c ON c.id = p.category_id
    ${opts.ids ? (opts.ids.length ? sql`WHERE p.id IN (${sql.join(opts.ids.map((i) => sql`${i}`), sql`, `)})` : sql`WHERE 0`) : sql``}
    ORDER BY p.name`);
  const units = unitsWithBarcodes(db, rows.map((r) => r.id));
  const limit = addDays(today(), expiryDays(db));
  const q = opts.q?.trim();

  return rows
    .filter((r) => (opts.categoryId ? r.categoryId === opts.categoryId : true))
    .filter((r) => (status === 'inactive' ? !r.active : status === 'all' ? true : !!r.active))
    .map((r): ProductRow => {
      const us = units.get(r.id) ?? [];
      const row: ProductRow = {
        id: r.id, code: r.code, name: r.name, categoryId: r.categoryId, category: r.category, active: !!r.active,
        trackExpiry: !!r.trackExpiry, minStockBase: r.minStockBase, stockQty: r.stockQty, qtyText: formatQty(r.stockQty, us),
        low: r.minStockBase > 0 && r.stockQty <= r.minStockBase, nearestExpiry: r.nearestExpiry,
        expiringSoon: !!r.nearestExpiry && r.nearestExpiry <= limit, units: us,
      };
      if (opts.role === 'owner') {
        row.stockValue = r.stockValue;
        row.avgCost = r.stockQty > 0 ? Math.round(r.stockValue / r.stockQty) : 0;
      }
      return Object.assign(row, { _search: `${r.nameNormalized} ${r.code} ${us.flatMap((u) => u.barcodes).join(' ')}` });
    })
    .filter((r) => (status === 'low' ? r.low : status === 'expiring' ? r.expiringSoon : true))
    .filter((r) => (q ? matchesAll((r as ProductRow & { _search: string })._search, q) : true))
    .map(({ _search, ...r }: ProductRow & { _search?: string }) => r);
}

export function getProductDetail(db: DbLike, productId: number, role: 'owner' | 'cashier') {
  const p = db.select().from(products).where(eq(products.id, productId)).get();
  if (!p) throw new BusinessError('الصنف غير موجود', 'product.not_found');
  const [row] = listProducts(db, { role, ids: [productId], status: p.active ? 'all' : 'inactive' });
  const productBatches = db
    .select()
    .from(batches)
    .where(eq(batches.productId, productId))
    .orderBy(sql`${batches.qtyRemaining} = 0`, sql`${batches.expiryDate} IS NULL`, asc(batches.expiryDate), asc(batches.id))
    .all()
    .map((b) => ({ ...b, qtyText: formatQty(b.qtyRemaining, row!.units), receivedText: formatQty(b.qtyReceived, row!.units) }));
  return {
    ...row!, notes: p.notes, batches: productBatches,
    ...(role === 'owner' ? { lastCostAgorot: p.lastCostAgorot, lastCostBaseQty: p.lastCostBaseQty } : {}),
  };
}

/** Exact barcode lookup (scanner) → product + unit. */
export function findByBarcode(db: DbLike, barcode: string) {
  return db
    .select({ productId: productUnits.productId, unitId: productUnits.id })
    .from(unitBarcodes)
    .innerJoin(productUnits, eq(productUnits.id, unitBarcodes.unitId))
    .where(eq(unitBarcodes.barcode, toAsciiDigits(barcode).trim())) // ١٢٣ / ۱۲۳ from an Arabic keyboard
    .get();
}

const MOVEMENT_LABELS: Record<string, string> = {
  opening: 'رصيد افتتاحي', purchase: 'شراء', purchase_return: 'مرتجع شراء', sale: 'بيع', sale_return: 'مرتجع بيع',
  sale_void: 'إلغاء فاتورة', damage: 'تلف', count: 'تسوية جرد', cost_variance: 'فرق تكلفة',
  cost_adjust: 'تعديل تكلفة (خصم لاحق)', unit_rescale: 'تفعيل البيع بالكسور',
};

/** Item movement card: in / out / running balance (spec §13.8). Values only for the owner. */
export function productMovements(db: DbLike, productId: number, role: 'owner' | 'cashier') {
  const units = unitsWithBarcodes(db, [productId]).get(productId) ?? [];
  const rows = db.all<{ id: number; type: string; refType: string | null; refId: number | null; qtyBase: number; value: number; qtyAfter: number; valueAfter: number; createdAt: number; user: string; docNumber: number | null }>(sql`
    SELECT m.id, m.type, m.ref_type AS refType, m.ref_id AS refId, m.qty_base AS qtyBase, m.value, m.qty_after AS qtyAfter,
      m.value_after AS valueAfter, m.created_at AS createdAt, u.name AS user,
      CASE m.ref_type
        WHEN 'sale' THEN (SELECT number FROM sales_invoices WHERE id = m.ref_id)
        WHEN 'purchase' THEN (SELECT number FROM purchase_invoices WHERE id = m.ref_id)
        WHEN 'adjustment' THEN (SELECT number FROM stock_adjustments WHERE id = m.ref_id)
      END AS docNumber
    FROM stock_movements m JOIN users u ON u.id = m.user_id WHERE m.product_id = ${productId} ORDER BY m.id`);
  return rows.map((r) => ({
    id: r.id, type: r.type, label: MOVEMENT_LABELS[r.type] ?? r.type, docNumber: r.docNumber, createdAt: r.createdAt, user: r.user,
    qtyIn: r.qtyBase > 0 ? r.qtyBase : 0, qtyOut: r.qtyBase < 0 ? -r.qtyBase : 0, balance: r.qtyAfter,
    inText: r.qtyBase > 0 ? formatQty(r.qtyBase, units) : '', outText: r.qtyBase < 0 ? formatQty(-r.qtyBase, units) : '', balanceText: formatQty(r.qtyAfter, units),
    ...(role === 'owner' ? { value: r.value, valueAfter: r.valueAfter } : {}),
  }));
}

/** Quick price update (after a purchase changed the cost). Owner only; audited with before/after. */
export function updateUnitPrices(
  db: DbLike,
  productId: number,
  units: { id: number; priceRetail: Agorot; priceWholesale: Agorot; priceSuperWholesale: Agorot }[],
  userId: number,
) {
  db.transaction((tx) => {
    const before = tx.select().from(productUnits).where(eq(productUnits.productId, productId)).all();
    for (const u of units) {
      const old = before.find((b) => b.id === u.id);
      if (!old) throw new BusinessError('وحدة لا تخص هذا الصنف', 'unit.mismatch');
      for (const p of [u.priceRetail, u.priceWholesale, u.priceSuperWholesale]) if (!Number.isSafeInteger(p) || p < 0) throw new BusinessError('سعر غير صالح', 'unit.price');
      tx.update(productUnits).set({ priceRetail: u.priceRetail, priceWholesale: u.priceWholesale, priceSuperWholesale: u.priceSuperWholesale }).where(eq(productUnits.id, u.id)).run();
    }
    tx.insert(auditLog).values({
      userId, action: 'product.prices', entity: 'product', entityId: productId,
      before: before.map((b) => ({ unit: b.name, retail: b.priceRetail, wholesale: b.priceWholesale, superWholesale: b.priceSuperWholesale })),
      after: units,
    }).run();
  });
}

export interface QuickPickItem {
  productId: number;
  name: string;
  code: string;
  categoryId: number | null;
  categoryName: string | null;
  unitId: number;
  unitName: string;
  factor: number;
  priceRetail: number;
  priceWholesale: number;
  priceSuperWholesale: number;
  isPinned: boolean;
  colorIndex: number;
}

export function getQuickPicks(db: DbLike): QuickPickItem[] {
  const row = db.select().from(settings).where(eq(settings.key, 'pos.quick_picks')).get();
  const pinnedIds: number[] = Array.isArray(row?.value) ? (row.value as number[]) : [];

  const items: QuickPickItem[] = [];
  const seenIds = new Set<number>();

  if (pinnedIds.length > 0) {
    for (const pid of pinnedIds) {
      if (items.length >= 16) break;
      const p = db.all<{
        id: number; name: string; code: string; categoryId: number | null; categoryName: string | null;
      }>(sql`
        SELECT p.id, p.name, p.code, p.category_id categoryId, c.name categoryName
        FROM products p
        LEFT JOIN categories c ON c.id = p.category_id
        WHERE p.id = ${pid} AND p.active = 1
      `)[0];
      if (p) {
        const units = db.all<{
          id: number; name: string; factor: number; priceRetail: number; priceWholesale: number; priceSuperWholesale: number; isDefaultSale: boolean;
        }>(sql`
          SELECT id, name, factor, price_retail priceRetail, price_wholesale priceWholesale, price_super_wholesale priceSuperWholesale, is_default_sale isDefaultSale
          FROM product_units WHERE product_id = ${p.id} AND active = 1
        `);
        const u = units.find((x) => x.isDefaultSale) ?? units.find((x) => x.factor === 1) ?? units[0];
        if (u) {
          seenIds.add(p.id);
          items.push({
            productId: p.id,
            name: p.name,
            code: p.code,
            categoryId: p.categoryId,
            categoryName: p.categoryName,
            unitId: u.id,
            unitName: u.name,
            factor: u.factor,
            priceRetail: u.priceRetail,
            priceWholesale: u.priceWholesale,
            priceSuperWholesale: u.priceSuperWholesale,
            isPinned: true,
            colorIndex: (p.categoryId ?? items.length) % 8,
          });
        }
      }
    }
  }

  // Auto-populate up to 16 with top-selling items
  if (items.length < 16) {
    const topSold = db.all<{
      id: number; name: string; code: string; categoryId: number | null; categoryName: string | null; totalSold: number;
    }>(sql`
      SELECT p.id, p.name, p.code, p.category_id categoryId, c.name categoryName, COALESCE(SUM(si.base_qty), 0) totalSold
      FROM products p
      LEFT JOIN categories c ON c.id = p.category_id
      LEFT JOIN sales_invoice_items si ON si.product_id = p.id
      LEFT JOIN sales_invoices inv ON inv.id = si.invoice_id AND inv.status = 'posted'
      WHERE p.active = 1
      GROUP BY p.id
      ORDER BY totalSold DESC, p.id ASC
    `);

    for (const p of topSold) {
      if (items.length >= 16) break;
      if (seenIds.has(p.id)) continue;
      const units = db.all<{
        id: number; name: string; factor: number; priceRetail: number; priceWholesale: number; priceSuperWholesale: number; isDefaultSale: boolean;
      }>(sql`
        SELECT id, name, factor, price_retail priceRetail, price_wholesale priceWholesale, price_super_wholesale priceSuperWholesale, is_default_sale isDefaultSale
        FROM product_units WHERE product_id = ${p.id} AND active = 1
      `);
      const u = units.find((x) => x.isDefaultSale) ?? units.find((x) => x.factor === 1) ?? units[0];
      if (u) {
        seenIds.add(p.id);
        items.push({
          productId: p.id,
          name: p.name,
          code: p.code,
          categoryId: p.categoryId,
          categoryName: p.categoryName,
          unitId: u.id,
          unitName: u.name,
          factor: u.factor,
          priceRetail: u.priceRetail,
          priceWholesale: u.priceWholesale,
          priceSuperWholesale: u.priceSuperWholesale,
          isPinned: false,
          colorIndex: (p.categoryId ?? items.length) % 8,
        });
      }
    }
  }

  return items;
}

export function toggleQuickPickPin(db: DbLike, productId: number, pinned: boolean): QuickPickItem[] {
  const row = db.select().from(settings).where(eq(settings.key, 'pos.quick_picks')).get();
  const current: number[] = Array.isArray(row?.value) ? (row.value as number[]) : [];
  let updated: number[];
  if (pinned && !db.select({ id: products.id }).from(products).where(eq(products.id, productId)).get()) {
    throw new BusinessError('الصنف غير موجود', 'product.not_found');
  }
  if (pinned) {
    if (!current.includes(productId)) {
      updated = [...current, productId].slice(0, 16);
    } else {
      updated = current;
    }
  } else {
    updated = current.filter((id) => id !== productId);
  }
  db.insert(settings).values({ key: 'pos.quick_picks', value: updated, updatedAt: Date.now() })
    .onConflictDoUpdate({ target: settings.key, set: { value: updated, updatedAt: Date.now() } }).run();
  return getQuickPicks(db);
}

/**
 * Owner-only (v1.6.0, Decision D9): enables fractional selling for an existing bulk/weight/volume product
 * (e.g. chlorine currently tracked in base unit "كيلو" factor=1) by rescaling all units by `scale` (default 1000)
 * and inserting a new base sub-unit (e.g. "غرام" or "مل", factor=1).
 * Stock value, WAC per kg, historical invoices, and ledger remain 100% unchanged; a single zero-value
 * `unit_rescale` stock movement keeps SUM(stock_movements.qty_base) === products.stock_qty.
 */
export function enableProductFractions(
  db: DbLike,
  input: { productId: number; subUnitName?: string; scale?: 100 | 1000; userId: number },
): { productId: number; subUnitId: number; scale: number } {
  const scale = input.scale ?? 1000;
  const subUnitName = (input.subUnitName?.trim() || 'غرام').slice(0, 30);
  if (scale !== 100 && scale !== 1000) throw new BusinessError('معامل التقسيم يجب أن يكون 100 أو 1000', 'product.rescale_invalid');

  return db.transaction((tx) => {
    const prod = tx.select().from(products).where(eq(products.id, input.productId)).get();
    if (!prod) throw new BusinessError('الصنف غير موجود', 'product.not_found');

    const openCount = tx.get<{ c: number }>(sql`
      SELECT COUNT(*) AS c FROM stock_count_lines l
      JOIN stock_count_sessions s ON s.id = l.session_id
      WHERE l.product_id = ${prod.id} AND s.status = 'open'`).c;
    if (openCount > 0) {
      throw new BusinessError('يوجد جرد مفتوح يحتوي على هذا الصنف — أغلقه أو ألغه قبل تفعيل الكسور', 'product.open_count');
    }

    const units = tx.select().from(productUnits).where(eq(productUnits.productId, prod.id)).all();
    const baseUnit = units.find((u) => u.factor === 1);
    if (!baseUnit) throw new BusinessError('لا توجد وحدة أساسية لهذا الصنف', 'product.no_base_unit');
    if (units.some((u) => u.factor >= scale)) {
      throw new BusinessError('البيع بالكسور مفعّل مسبقاً على هذا الصنف', 'product.already_fractional');
    }

    // Rescale all existing units (largest factor first to avoid any unique index collision on (product_id, factor))
    const hasSaleDefault = units.some((u) => u.isDefaultSale);
    const hasPurchaseDefault = units.some((u) => u.isDefaultPurchase);
    const sortedDesc = [...units].sort((a, b) => b.factor - a.factor);
    for (const u of sortedDesc) {
      const nextFactor = u.factor * scale;
      if (!Number.isSafeInteger(nextFactor)) throw new BusinessError('معامل التحويل كبير جداً', 'product.rescale_overflow');
      tx.update(productUnits).set({
        factor: nextFactor,
        ...(!hasSaleDefault && u.id === baseUnit.id ? { isDefaultSale: true } : {}),
        ...(!hasPurchaseDefault && u.id === sortedDesc[0]!.id ? { isDefaultPurchase: true } : {}),
      }).where(eq(productUnits.id, u.id)).run();
    }

    // Insert new base sub-unit (factor = 1)
    const subUnitId = tx.insert(productUnits).values({
      productId: prod.id,
      name: subUnitName,
      factor: 1,
      priceRetail: mulDivRound(baseUnit.priceRetail, 1, scale),
      priceWholesale: mulDivRound(baseUnit.priceWholesale, 1, scale),
      priceSuperWholesale: mulDivRound(baseUnit.priceSuperWholesale, 1, scale),
      isDefaultSale: false,
      isDefaultPurchase: false,
      active: true,
    }).returning({ id: productUnits.id }).get().id;

    // Rescale stockQty, minStockBase, lastCostBaseQty (keeping stockValue and lastCostAgorot unchanged!)
    const oldQty = prod.stockQty;
    const newQty = oldQty * scale;
    const newMin = prod.minStockBase * scale;
    const newLastBaseQty = prod.lastCostBaseQty * scale;
    tx.update(products).set({
      stockQty: newQty,
      minStockBase: newMin,
      lastCostBaseQty: newLastBaseQty,
    }).where(eq(products.id, prod.id)).run();

    // Rescale all batches for this product
    tx.run(sql`UPDATE batches SET qty_received = qty_received * ${scale}, qty_remaining = qty_remaining * ${scale} WHERE product_id = ${prod.id}`);

    // Record zero-value unit_rescale movement so SUM(stock_movements.qty_base) === products.stock_qty
    if (oldQty !== 0) {
      tx.insert(stockMovements).values({
        productId: prod.id,
        type: 'unit_rescale',
        refType: 'product',
        refId: prod.id,
        qtyBase: newQty - oldQty,
        value: 0,
        qtyAfter: newQty,
        valueAfter: prod.stockValue,
        userId: input.userId,
      }).run();
    }

    tx.insert(auditLog).values({
      userId: input.userId,
      action: 'product.enable_fractions',
      entity: 'product',
      entityId: prod.id,
      before: { baseUnit: baseUnit.name, stockQty: oldQty, stockValue: prod.stockValue },
      after: { subUnitName, scale, stockQty: newQty, stockValue: prod.stockValue },
    }).run();

    return { productId: prod.id, subUnitId, scale };
  });
}

/**
 * Owner-only (v1.6.2): enables fractional selling (0.5, 0.25, 0.75, etc.) on ALL existing products
 * in one atomic transaction and turns on `pos.auto_fractions` so every new product supports fractions automatically.
 */
export function enableAllProductsFractions(
  db: DbLike,
  input: { userId: number; subUnitName?: string; scale?: 100 | 1000 },
): { updatedCount: number; skippedCount: number } {
  const scale = input.scale ?? 1000;
  const subUnitName = (input.subUnitName?.trim() || 'جزء').slice(0, 30);
  return db.transaction((tx) => {
    const openCount = tx.get<{ c: number }>(sql`SELECT COUNT(*) AS c FROM stock_count_sessions WHERE status = 'open'`).c;
    if (openCount > 0) {
      throw new BusinessError('يوجد جرد مفتوح حالياً — أغلقه أو ألغه قبل تفعيل الكسور لجميع الأصناف', 'product.open_count');
    }
    const allProds = tx.select({ id: products.id }).from(products).all();
    let updatedCount = 0;
    let skippedCount = 0;
    for (const p of allProds) {
      const units = tx.select({ factor: productUnits.factor }).from(productUnits).where(eq(productUnits.productId, p.id)).all();
      if (units.some((u) => u.factor >= scale) || !units.some((u) => u.factor === 1)) {
        skippedCount++;
        continue;
      }
      enableProductFractions(tx, { productId: p.id, subUnitName, scale, userId: input.userId });
      updatedCount++;
    }
    tx.insert(settings).values({ key: 'pos.auto_fractions', value: true, updatedAt: Date.now() })
      .onConflictDoUpdate({ target: settings.key, set: { value: true, updatedAt: Date.now() } }).run();
    tx.insert(auditLog).values({
      userId: input.userId,
      action: 'product.enable_fractions_all',
      entity: 'product',
      entityId: null,
      after: { updatedCount, skippedCount, scale, subUnitName },
    }).run();
    return { updatedCount, skippedCount };
  });
}
