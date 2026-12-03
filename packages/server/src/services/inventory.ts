import { eq } from 'drizzle-orm';
import { assertAgorot, formatQty, mulDivRound, toBaseQty, type Agorot } from '@herzallah/shared';
import { auditLog, productUnits, products, stockAdjustmentItems, stockAdjustments } from '../db/schema';
import { getOpenSession } from './cash';
import { BusinessError, type DbLike } from './context';
import { loadUnit } from './products';
import { nextNumber } from './sequences';
import { issueStock, receiveStock } from './stock';

export const DAMAGE_REASONS = ['تالف', 'منتهي الصلاحية', 'كسر'] as const;
export type DamageReason = (typeof DAMAGE_REASONS)[number];

function newAdjustment(db: DbLike, type: 'damage' | 'count' | 'opening', userId: number, reason: string | null, notes?: string) {
  const number = nextNumber(db, 'adjustment');
  const id = db.insert(stockAdjustments).values({ number, type, reason, userId, notes: notes ?? null }).returning({ id: stockAdjustments.id }).get().id;
  return { id, number };
}

/**
 * Damage write-off (spec §8): removes stock at weighted-average cost (a loss), from the given batch or
 * FEFO. Never allows negative stock. Audited.
 */
export function postDamage(
  db: DbLike,
  input: { productId: number; unitId: number; qty: number; reason: DamageReason; batchId?: number; userId: number; notes?: string },
): { id: number; number: number; baseQty: number; value: Agorot } {
  if (!DAMAGE_REASONS.includes(input.reason)) throw new BusinessError('سبب التلف غير صالح', 'damage.reason');
  return db.transaction((tx) => {
    const unit = loadUnit(tx, input.productId, input.unitId);
    const baseQty = toBaseQty(input.qty, unit.factor);
    const p = tx.select().from(products).where(eq(products.id, input.productId)).get()!;
    if (baseQty > p.stockQty) throw new BusinessError(`كمية التلف أكبر من المتوفر (${p.stockQty})`, 'damage.too_much');
    const adj = newAdjustment(tx, 'damage', input.userId, input.reason, input.notes);
    const { cogs, allocations } = issueStock(tx, {
      productId: input.productId, baseQty, type: 'damage', refType: 'adjustment', refId: adj.id, userId: input.userId, batchId: input.batchId,
    });
    for (const a of allocations.length ? allocations : [{ batchId: null, qtyBase: baseQty }]) {
      const share = allocations.length ? mulDivRound(cogs, a.qtyBase, baseQty) : cogs;
      tx.insert(stockAdjustmentItems).values({ adjustmentId: adj.id, productId: input.productId, qtyDelta: -a.qtyBase, valueDelta: -share, batchId: a.batchId }).run();
    }
    // Fix rounding of per-batch shares so items sum exactly to the movement value.
    const items = tx.select().from(stockAdjustmentItems).where(eq(stockAdjustmentItems.adjustmentId, adj.id)).all();
    const diff = -cogs - items.reduce((s, i) => s + i.valueDelta, 0);
    if (diff !== 0) tx.update(stockAdjustmentItems).set({ valueDelta: items[0]!.valueDelta + diff }).where(eq(stockAdjustmentItems.id, items[0]!.id)).run();

    tx.insert(auditLog).values({
      userId: input.userId, sessionId: getOpenSession(tx)?.id ?? null, action: 'stock.damage', entity: 'stock_adjustment', entityId: adj.id,
      after: { product: p.name, qty: input.qty, unit: unit.name, baseQty, value: cogs, reason: input.reason, batchId: input.batchId ?? null },
    }).run();
    return { ...adj, baseQty, value: cogs };
  });
}

export interface CountLineInput {
  productId: number;
  /** Physical quantity, possibly split across units: e.g. 3 كرتونة + 5 حبة. */
  parts: { unitId: number; qty: number }[];
  /** Expiry for any surplus found (new batch); optional. */
  expiryDate?: string | null;
}

export interface CountPreviewLine {
  productId: number;
  name: string;
  systemQty: number;
  countedQty: number;
  delta: number;
  systemText: string;
  countedText: string;
  deltaText: string;
  /** Owner only. */
  valueDelta?: Agorot;
}

function countedBase(db: DbLike, line: CountLineInput): number {
  let total = 0;
  for (const part of line.parts) {
    if (!Number.isSafeInteger(part.qty) || part.qty < 0) throw new BusinessError('الكمية الفعلية يجب أن تكون عدداً صحيحاً', 'count.qty');
    if (part.qty === 0) continue;
    total += toBaseQty(part.qty, loadUnit(db, line.productId, part.unitId).factor);
  }
  return total;
}

/** Value of a surplus found in a count: at current average cost, or last purchase cost if no stock. */
export function surplusValue(p: typeof products.$inferSelect, delta: number): Agorot {
  if (p.stockQty > 0) return mulDivRound(delta, p.stockValue, p.stockQty);
  return mulDivRound(delta, p.lastCostAgorot, p.lastCostBaseQty);
}

export function shortageValue(p: typeof products.$inferSelect, delta: number): Agorot {
  if (p.stockQty <= 0) return 0;
  return -delta === p.stockQty ? -p.stockValue : -mulDivRound(-delta, p.stockValue, p.stockQty);
}

/** Computes differences without saving (the count screen shows this before confirming). */
export function previewCount(db: DbLike, lines: CountLineInput[], role: 'owner' | 'cashier'): CountPreviewLine[] {
  return lines.map((line) => {
    const p = db.select().from(products).where(eq(products.id, line.productId)).get();
    if (!p) throw new BusinessError('الصنف غير موجود', 'product.not_found');
    const units = db.select().from(productUnits).where(eq(productUnits.productId, p.id)).all().filter((u) => u.active);
    const counted = countedBase(db, line);
    const delta = counted - p.stockQty;
    return {
      productId: p.id, name: p.name, systemQty: p.stockQty, countedQty: counted, delta,
      systemText: formatQty(p.stockQty, units), countedText: formatQty(counted, units), deltaText: formatQty(delta, units),
      ...(role === 'owner' ? { valueDelta: delta > 0 ? surplusValue(p, delta) : delta < 0 ? shortageValue(p, delta) : 0 } : {}),
    };
  });
}

/**
 * Physical stock count (spec §6): sets each product to the counted quantity. Shortages leave at WAC
 * (FEFO batches), surpluses enter at the current average cost (new batch with the given expiry).
 * One adjustment document, one audit_log entry with every difference.
 */
export function postStockCount(
  db: DbLike,
  input: { lines: CountLineInput[]; userId: number; notes?: string },
): { id: number; number: number; lines: CountPreviewLine[]; valueDelta: Agorot } {
  if (input.lines.length === 0) throw new BusinessError('ورقة الجرد فارغة', 'count.empty');
  const ids = input.lines.map((l) => l.productId);
  if (new Set(ids).size !== ids.length) throw new BusinessError('الصنف مكرر في ورقة الجرد', 'count.duplicate');
  return db.transaction((tx) => {
    const preview = previewCount(tx, input.lines, 'owner');
    const adj = newAdjustment(tx, 'count', input.userId, 'جرد فعلي', input.notes);
    let total = 0;
    input.lines.forEach((line, i) => {
      const pv = preview[i]!;
      const p = tx.select().from(products).where(eq(products.id, line.productId)).get()!;
      let value = 0;
      let batchId: number | null = null;
      if (pv.delta > 0) {
        value = surplusValue(p, pv.delta);
        batchId = receiveStock(tx, {
          productId: p.id, baseQty: pv.delta, cost: value, expiryDate: line.expiryDate ?? null, type: 'count',
          refType: 'adjustment', refId: adj.id, userId: input.userId, updateLastCost: false,
        }).batchId;
      } else if (pv.delta < 0) {
        value = -issueStock(tx, { productId: p.id, baseQty: -pv.delta, type: 'count', refType: 'adjustment', refId: adj.id, userId: input.userId }).cogs;
      }
      total += value;
      tx.insert(stockAdjustmentItems).values({
        adjustmentId: adj.id, productId: p.id, systemBaseQty: pv.systemQty, countedBaseQty: pv.countedQty,
        qtyDelta: pv.delta, valueDelta: value, batchId, expiryDate: line.expiryDate ?? null,
      }).run();
      pv.valueDelta = value;
    });
    tx.insert(auditLog).values({
      userId: input.userId, sessionId: getOpenSession(tx)?.id ?? null, action: 'stock.count', entity: 'stock_adjustment', entityId: adj.id,
      after: { lines: preview.map((l) => ({ product: l.name, system: l.systemQty, counted: l.countedQty, delta: l.delta, value: l.valueDelta })), valueDelta: total },
    }).run();
    return { ...adj, lines: preview, valueDelta: total };
  });
}

/** Opening stock for a new product (import / first setup): enters at the given total cost. */
export function postOpeningStock(
  db: DbLike,
  input: { adjustmentId: number; productId: number; baseQty: number; cost: Agorot; expiryDate: string | null; userId: number },
) {
  assertAgorot(input.cost, 'التكلفة');
  const { batchId } = receiveStock(db, {
    productId: input.productId, baseQty: input.baseQty, cost: input.cost, expiryDate: input.expiryDate,
    type: 'opening', refType: 'adjustment', refId: input.adjustmentId, userId: input.userId,
  });
  db.insert(stockAdjustmentItems).values({
    adjustmentId: input.adjustmentId, productId: input.productId, qtyDelta: input.baseQty, valueDelta: input.cost, batchId, expiryDate: input.expiryDate,
  }).run();
}

export function newOpeningAdjustment(db: DbLike, userId: number, notes?: string) {
  return newAdjustment(db, 'opening', userId, 'رصيد افتتاحي', notes);
}
