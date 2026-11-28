import { mulDivRound } from './digits';
import { assertAgorot, assertPositiveInt, type Agorot } from './money';

/** Per-product stock: quantity in base units and total value in agorot. */
export interface StockState {
  qty: number;
  value: Agorot;
}

/** Cost used for the part of a sale that exceeds available stock: `cost` agorot for `baseQty` base units. */
export interface ProvisionalCost {
  cost: Agorot;
  baseQty: number;
}

function normalize(s: StockState): StockState {
  // Invariant: no stock ⇒ no value.
  return s.qty === 0 ? { qty: 0, value: 0 } : s;
}

/**
 * Purchase `baseQty` units costing `lineCost` in total.
 * If stock was negative (sold before being received), the purchase first covers that deficit.
 * The remaining qty is valued at the new real cost and any difference against the provisional
 * value is returned as `costVariance` (positive = provisional COGS was too low ⇒ extra cost).
 * Posted COGS on old invoices is never changed.
 */
export function applyPurchase(
  s: StockState,
  baseQty: number,
  lineCost: Agorot,
): { state: StockState; costVariance: Agorot } {
  assertPositiveInt(baseQty, 'الكمية');
  assertAgorot(lineCost, 'التكلفة');
  if (s.qty >= 0) {
    return { state: normalize({ qty: s.qty + baseQty, value: s.value + lineCost }), costVariance: 0 };
  }
  const qty = s.qty + baseQty;
  const value = mulDivRound(qty, lineCost, baseQty);
  return { state: normalize({ qty, value }), costVariance: s.value + lineCost - value };
}

/**
 * Sell `baseQty` units. Covered part is costed at the weighted average (the last unit takes the
 * whole remaining value). The uncovered part (owner-approved negative stock) is costed at `provisional`.
 */
export function applySale(
  s: StockState,
  baseQty: number,
  provisional: ProvisionalCost,
): { state: StockState; cogs: Agorot } {
  assertPositiveInt(baseQty, 'الكمية');
  const available = Math.max(s.qty, 0);
  const covered = Math.min(baseQty, available);
  const uncovered = baseQty - covered;

  let cogs = 0;
  if (covered > 0) cogs += covered === s.qty ? s.value : mulDivRound(covered, s.value, s.qty);
  if (uncovered > 0) {
    assertPositiveInt(provisional.baseQty, 'كمية التكلفة المؤقتة');
    cogs += mulDivRound(uncovered, assertAgorot(provisional.cost), provisional.baseQty);
  }
  return { state: normalize({ qty: s.qty - baseQty, value: s.value - cogs }), cogs };
}

/** Goods coming back (sales return / void) at the COGS recorded when they were sold. */
export function applyReturnIn(s: StockState, baseQty: number, cogs: Agorot): StockState {
  assertPositiveInt(baseQty, 'الكمية');
  assertAgorot(cogs, 'التكلفة');
  return normalize({ qty: s.qty + baseQty, value: s.value + cogs });
}

/** Damage, purchase return, negative count adjustment: removes at average cost. Never goes negative. */
export function applyRemoval(s: StockState, baseQty: number): { state: StockState; value: Agorot } {
  assertPositiveInt(baseQty, 'الكمية');
  if (baseQty > s.qty) throw new Error(`الكمية المطلوبة (${baseQty}) أكبر من المتوفر (${s.qty})`);
  const r = applySale(s, baseQty, { cost: 0, baseQty: 1 });
  return { state: r.state, value: r.cogs };
}
