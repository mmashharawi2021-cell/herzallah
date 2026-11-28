import { eq } from 'drizzle-orm';
import { assertAgorot, normalizeArabic, type Agorot } from '@herzallah/shared';
import { categories, productUnits, products, unitBarcodes } from '../db/schema';
import { BusinessError, type DbLike } from './context';
import { nextNumber } from './sequences';

export interface UnitInput {
  name: string;
  factor: number;
  priceRetail: Agorot;
  priceWholesale: Agorot;
  priceSuperWholesale: Agorot;
  barcodes?: string[];
  isDefaultSale?: boolean;
  isDefaultPurchase?: boolean;
}

export function ensureCategory(db: DbLike, name: string): number {
  const found = db.select().from(categories).where(eq(categories.name, name)).get();
  if (found) return found.id;
  return db.insert(categories).values({ name }).returning({ id: categories.id }).get().id;
}

/** Creates a product with its units and barcodes. Exactly one unit must have factor 1 (the base unit). */
export function createProduct(
  db: DbLike,
  input: { name: string; categoryId?: number | null; minStockBase?: number; trackExpiry?: boolean; notes?: string; code?: string; units: UnitInput[] },
): { productId: number; unitIds: number[] } {
  if (input.units.filter((u) => u.factor === 1).length !== 1) {
    throw new BusinessError('يجب أن يكون للصنف وحدة أساسية واحدة بمعامل 1', 'product.base_unit');
  }
  return db.transaction((tx) => {
    const code = input.code ?? String(1000 + nextNumber(tx, 'product'));
    const productId = tx
      .insert(products)
      .values({
        code, name: input.name, nameNormalized: normalizeArabic(input.name), categoryId: input.categoryId ?? null,
        minStockBase: input.minStockBase ?? 0, trackExpiry: input.trackExpiry ?? false, notes: input.notes ?? null,
      })
      .returning({ id: products.id })
      .get().id;
    const unitIds = input.units.map((u) => {
      for (const p of [u.priceRetail, u.priceWholesale, u.priceSuperWholesale]) assertAgorot(p, 'السعر');
      const unitId = tx
        .insert(productUnits)
        .values({
          productId, name: u.name, factor: u.factor, priceRetail: u.priceRetail, priceWholesale: u.priceWholesale,
          priceSuperWholesale: u.priceSuperWholesale, isDefaultSale: u.isDefaultSale ?? u.factor === 1,
          isDefaultPurchase: u.isDefaultPurchase ?? false,
        })
        .returning({ id: productUnits.id })
        .get().id;
      for (const barcode of u.barcodes ?? []) tx.insert(unitBarcodes).values({ unitId, barcode }).run();
      return unitId;
    });
    return { productId, unitIds };
  });
}

/** Loads a unit and checks it belongs to the product. */
export function loadUnit(db: DbLike, productId: number, unitId: number) {
  const u = db.select().from(productUnits).where(eq(productUnits.id, unitId)).get();
  if (!u || u.productId !== productId) throw new BusinessError('الوحدة لا تخص هذا الصنف', 'unit.mismatch');
  return u;
}
