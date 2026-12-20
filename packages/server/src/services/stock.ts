import { and, asc, eq, gt, sql } from 'drizzle-orm';
import { applyPurchase, applyReturnIn, applySale, type Agorot } from '@herzallah/shared';
import { batches, products, stockMovements, STOCK_MOVEMENT_TYPES } from '../db/schema';
import { BusinessError, type DbLike } from './context';

type MovementType = (typeof STOCK_MOVEMENT_TYPES)[number];

export interface BatchAllocation {
  batchId: number;
  qtyBase: number;
}

function loadProduct(db: DbLike, productId: number) {
  const p = db.select().from(products).where(eq(products.id, productId)).get();
  if (!p) throw new BusinessError(`الصنف رقم ${productId} غير موجود`, 'product.not_found');
  return p;
}

function recordMovement(
  db: DbLike,
  m: { productId: number; type: MovementType; refType: string; refId: number | null; qtyBase: number; value: number; qtyAfter: number; valueAfter: number; userId: number },
) {
  db.insert(stockMovements).values(m).run();
}

/**
 * Stock coming in at a real cost (purchase, opening stock, positive count).
 * Applies weighted average, covers negative stock first (spec §6), records the movement and,
 * for expiry-tracked products, creates a batch for the units that are actually on the shelf.
 * A cost variance (provisional vs real cost of oversold units) is booked as its own movement.
 */
export function receiveStock(
  db: DbLike,
  input: {
    productId: number;
    baseQty: number;
    cost: Agorot;
    expiryDate: string | null;
    type: Extract<MovementType, 'purchase' | 'opening' | 'count'>;
    refType: string;
    refId: number | null;
    userId: number;
    updateLastCost?: boolean;
  },
): { batchId: number | null; costVariance: Agorot } {
  const p = loadProduct(db, input.productId);
  const before = { qty: p.stockQty, value: p.stockValue };
  const { state, costVariance } = applyPurchase(before, input.baseQty, input.cost);

  recordMovement(db, {
    productId: p.id, type: input.type, refType: input.refType, refId: input.refId,
    qtyBase: input.baseQty, value: input.cost,
    qtyAfter: state.qty, valueAfter: before.value + input.cost,
    userId: input.userId,
  });
  if (costVariance !== 0) {
    recordMovement(db, {
      productId: p.id, type: 'cost_variance', refType: input.refType, refId: input.refId,
      qtyBase: 0, value: -costVariance, qtyAfter: state.qty, valueAfter: state.value, userId: input.userId,
    });
  }

  db.update(products)
    .set({
      stockQty: state.qty,
      stockValue: state.value,
      ...(input.updateLastCost !== false ? { lastCostAgorot: input.cost, lastCostBaseQty: input.baseQty } : {}),
    })
    .where(eq(products.id, p.id))
    .run();

  let batchId: number | null = null;
  const shelfQty = Math.max(0, Math.min(input.baseQty, state.qty));
  if (p.trackExpiry && shelfQty > 0) {
    batchId = db
      .insert(batches)
      .values({
        productId: p.id, expiryDate: input.expiryDate, qtyReceived: shelfQty, qtyRemaining: shelfQty,
        sourceType: input.type === 'purchase' ? 'purchase' : input.type === 'opening' ? 'opening' : 'adjustment',
        sourceId: input.refId,
      })
      .returning({ id: batches.id })
      .get().id;
  }
  return { batchId, costVariance };
}

/**
 * Stock going out at weighted-average cost (sale). Consumes expiry batches FEFO
 * (earliest expiry first, unknown expiry last). `allowNegative` is the owner override.
 */
export function issueStock(
  db: DbLike,
  input: {
    productId: number;
    baseQty: number;
    type: Extract<MovementType, 'sale' | 'damage' | 'count'>;
    refType: string;
    refId: number | null;
    userId: number;
    allowNegative?: boolean;
    /** Take from this batch only (damage of a specific batch). Default: FEFO across batches. */
    batchId?: number;
  },
): { cogs: Agorot; allocations: BatchAllocation[] } {
  const p = loadProduct(db, input.productId);
  if (input.baseQty > p.stockQty && !input.allowNegative) {
    throw new BusinessError(`الكمية غير متوفرة من "${p.name}" (المتوفر ${p.stockQty})`, 'stock.insufficient');
  }
  const before = { qty: p.stockQty, value: p.stockValue };
  const { state, cogs } = applySale(before, input.baseQty, { cost: p.lastCostAgorot, baseQty: p.lastCostBaseQty });

  recordMovement(db, {
    productId: p.id, type: input.type, refType: input.refType, refId: input.refId,
    qtyBase: -input.baseQty, value: -cogs, qtyAfter: state.qty, valueAfter: state.value, userId: input.userId,
  });
  db.update(products).set({ stockQty: state.qty, stockValue: state.value }).where(eq(products.id, p.id)).run();

  const allocations: BatchAllocation[] = [];
  if (p.trackExpiry) {
    let need = input.baseQty;
    const open = db
      .select()
      .from(batches)
      .where(and(eq(batches.productId, p.id), gt(batches.qtyRemaining, 0), input.batchId ? eq(batches.id, input.batchId) : undefined))
      .orderBy(sql`${batches.expiryDate} IS NULL`, asc(batches.expiryDate), asc(batches.id))
      .all();
    if (input.batchId && (open[0]?.qtyRemaining ?? 0) < input.baseQty) {
      throw new BusinessError('الكمية المطلوبة أكبر من المتبقي في الدفعة المحددة', 'stock.batch_insufficient');
    }
    for (const b of open) {
      if (need === 0) break;
      const take = Math.min(need, b.qtyRemaining);
      db.update(batches).set({ qtyRemaining: b.qtyRemaining - take }).where(eq(batches.id, b.id)).run();
      allocations.push({ batchId: b.id, qtyBase: take });
      need -= take;
    }
    // Any remainder is owner-approved negative stock with no batch.
  }
  return { cogs, allocations };
}

/**
 * Goods returning to the shelf at their original cogs, restoring the original batches (spec §19.2). For an
 * expiry-tracked product, the part with no known batch (a free return, units sold while stock was negative) goes into
 * a new batch without expiry, so batches always add up to the stock. Returns the batches actually restored.
 */
export function returnStock(
  db: DbLike,
  input: {
    productId: number;
    baseQty: number;
    cogs: Agorot;
    allocations: BatchAllocation[];
    type: Extract<MovementType, 'sale_return' | 'sale_void'>;
    refType: string;
    refId: number | null;
    userId: number;
  },
): BatchAllocation[] {
  const p = loadProduct(db, input.productId);
  const state = applyReturnIn({ qty: p.stockQty, value: p.stockValue }, input.baseQty, input.cogs);
  recordMovement(db, {
    productId: p.id, type: input.type, refType: input.refType, refId: input.refId,
    qtyBase: input.baseQty, value: input.cogs, qtyAfter: state.qty, valueAfter: state.value, userId: input.userId,
  });
  db.update(products).set({ stockQty: state.qty, stockValue: state.value }).where(eq(products.id, p.id)).run();
  for (const a of input.allocations) {
    db.update(batches).set({ qtyRemaining: sql`${batches.qtyRemaining} + ${a.qtyBase}` }).where(eq(batches.id, a.batchId)).run();
  }
  if (!p.trackExpiry) return input.allocations;
  const restored = input.allocations.reduce((a, x) => a + x.qtyBase, 0);
  const extra = topUpBatches(db, p.id, input.baseQty - restored, 'adjustment', input.refId);
  return extra ? [...input.allocations, extra] : input.allocations;
}

/**
 * Expiry-tracked products: when the batches hold less than the stock on the shelf, the missing units (at most `limit`)
 * go into a new batch with unknown expiry (sold last under FEFO). Returns the new batch, if any.
 */
export function topUpBatches(db: DbLike, productId: number, limit: number, sourceType: string, sourceId: number | null): BatchAllocation | null {
  const p = loadProduct(db, productId);
  const held = db.get<{ v: number | null }>(sql`SELECT SUM(qty_remaining) AS v FROM batches WHERE product_id = ${productId}`).v ?? 0;
  const missing = Math.min(limit, Math.max(0, p.stockQty) - held);
  if (missing <= 0) return null;
  const batchId = db.insert(batches).values({
    productId, expiryDate: null, qtyReceived: missing, qtyRemaining: missing, sourceType, sourceId,
  }).returning({ id: batches.id }).get().id;
  return { batchId, qtyBase: missing };
}

/** Takes `baseQty` from expiry batches: the given batch first (if it holds enough), otherwise FEFO. */
export function consumeBatches(db: DbLike, productId: number, baseQty: number, preferBatchId?: number | null): BatchAllocation[] {
  const open = db.select().from(batches).where(and(eq(batches.productId, productId), gt(batches.qtyRemaining, 0)))
    .orderBy(sql`${batches.expiryDate} IS NULL`, asc(batches.expiryDate), asc(batches.id)).all();
  const preferred = preferBatchId ? open.find((b) => b.id === preferBatchId) : undefined;
  const ordered = preferred && preferred.qtyRemaining >= baseQty ? [preferred] : open;
  const out: BatchAllocation[] = [];
  let need = baseQty;
  for (const b of ordered) {
    if (need === 0) break;
    const take = Math.min(need, b.qtyRemaining);
    db.update(batches).set({ qtyRemaining: b.qtyRemaining - take }).where(eq(batches.id, b.id)).run();
    out.push({ batchId: b.id, qtyBase: take });
    need -= take;
  }
  return out;
}

/**
 * Purchase return: goods leave stock at their purchase value (what the supplier credits), not at the
 * average, so supplier balance and stock value stay consistent. If that empties the stock or would make
 * the value negative, the residue is booked as a cost_variance movement. Never allows negative stock.
 */
export function removeStockAtValue(
  db: DbLike,
  input: { productId: number; baseQty: number; value: Agorot; supplierValue?: Agorot; refType: string; refId: number; userId: number; preferBatchId?: number | null },
): { allocations: BatchAllocation[]; variance: Agorot } {
  const p = loadProduct(db, input.productId);
  if (input.baseQty > p.stockQty) throw new BusinessError(`الكمية المرتجعة أكبر من المتوفر من "${p.name}" (${p.stockQty})`, 'stock.insufficient');
  const supplierVal = input.supplierValue ?? input.value;
  const qty = p.stockQty - input.baseQty;
  let value = p.stockValue - input.value;
  let residue = 0;
  if (qty === 0 || value < 0) {
    residue = value; // positive: value left with no stock → loss; negative: removed more than held → gain
    value = 0;
  }
  recordMovement(db, {
    productId: p.id, type: 'purchase_return', refType: input.refType, refId: input.refId,
    qtyBase: -input.baseQty, value: -supplierVal, qtyAfter: qty, valueAfter: p.stockValue - supplierVal, userId: input.userId,
  });
  const totalVariance = (supplierVal - input.value) - residue;
  if (totalVariance !== 0) {
    recordMovement(db, { productId: p.id, type: 'cost_variance', refType: input.refType, refId: input.refId, qtyBase: 0, value: totalVariance, qtyAfter: qty, valueAfter: value, userId: input.userId });
  }
  db.update(products).set({ stockQty: qty, stockValue: value }).where(eq(products.id, p.id)).run();
  return { allocations: p.trackExpiry ? consumeBatches(db, p.id, input.baseQty, input.preferBatchId) : [], variance: totalVariance };
}

/** Reverses a purchase return when voided: puts goods back in stock at their removed stock value and reverses any price variance. */
export function restorePurchaseReturnStock(
  db: DbLike,
  input: { productId: number; baseQty: number; stockValue: Agorot; supplierValue: Agorot; batchId: number | null; refId: number; userId: number },
) {
  const p = loadProduct(db, input.productId);
  const qty = p.stockQty + input.baseQty;
  const value = p.stockValue + input.stockValue;
  recordMovement(db, {
    productId: p.id, type: 'purchase_return', refType: 'purchase_return_void', refId: input.refId,
    qtyBase: input.baseQty, value: input.supplierValue, qtyAfter: qty, valueAfter: p.stockValue + input.supplierValue, userId: input.userId,
  });
  const priceVarianceRev = input.stockValue - input.supplierValue;
  if (priceVarianceRev !== 0) {
    recordMovement(db, {
      productId: p.id, type: 'cost_variance', refType: 'purchase_return_void', refId: input.refId,
      qtyBase: 0, value: priceVarianceRev, qtyAfter: qty, valueAfter: value, userId: input.userId,
    });
  }
  db.update(products).set({ stockQty: qty, stockValue: value }).where(eq(products.id, p.id)).run();
  if (p.trackExpiry) {
    let restored = 0;
    if (input.batchId) {
      const b = db.select().from(batches).where(eq(batches.id, input.batchId)).get();
      if (b && b.productId === p.id) {
        const room = b.qtyReceived - b.qtyRemaining;
        const add = Math.min(input.baseQty, room);
        if (add > 0) {
          db.update(batches).set({ qtyRemaining: b.qtyRemaining + add }).where(eq(batches.id, b.id)).run();
          restored = add;
        }
      }
    }
    if (input.baseQty - restored > 0) {
      topUpBatches(db, p.id, input.baseQty - restored, 'adjustment', input.refId);
    }
  }
}
