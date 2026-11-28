import { describe, expect, it } from 'vitest';
import { applyPurchase, applyRemoval, applyReturnIn, applySale, type StockState } from '../src/wac';

const empty: StockState = { qty: 0, value: 0 };
const noProvisional = { cost: 0, baseQty: 1 };

describe('weighted average cost', () => {
  it('adds purchases to stock', () => {
    const r = applyPurchase(empty, 24, 10000);
    expect(r.state).toEqual({ qty: 24, value: 10000 });
    expect(r.costVariance).toBe(0);
    const r2 = applyPurchase(r.state, 12, 6000);
    expect(r2.state).toEqual({ qty: 36, value: 16000 });
  });

  it('costs a partial sale at the rounded average', () => {
    const s = applyPurchase(empty, 24, 10000).state;
    const sale = applySale(s, 7, noProvisional);
    expect(sale.cogs).toBe(2917); // 7 * 10000 / 24 = 2916.67
    expect(sale.state).toEqual({ qty: 17, value: 7083 });
  });

  it('takes the whole remaining value on the last unit (no residue)', () => {
    const s: StockState = { qty: 17, value: 7083 };
    const sale = applySale(s, 17, noProvisional);
    expect(sale.cogs).toBe(7083);
    expect(sale.state).toEqual({ qty: 0, value: 0 });
  });

  it('sums of many small sales equal the purchase cost exactly', () => {
    let s = applyPurchase(empty, 7, 1000).state; // 142.857 per unit
    let total = 0;
    for (let i = 0; i < 7; i++) {
      const r = applySale(s, 1, noProvisional);
      total += r.cogs;
      s = r.state;
    }
    expect(total).toBe(1000);
    expect(s).toEqual({ qty: 0, value: 0 });
  });

  it('costs the uncovered part of an over-sale at the provisional cost', () => {
    const sale = applySale(empty, 5, { cost: 1200, baseQty: 1 });
    expect(sale.cogs).toBe(6000);
    expect(sale.state).toEqual({ qty: -5, value: -6000 });

    const mixed = applySale({ qty: 2, value: 2000 }, 5, { cost: 28800, baseQty: 24 }); // 1200/unit
    expect(mixed.cogs).toBe(2000 + 3600);
    expect(mixed.state).toEqual({ qty: -3, value: -3600 });
  });

  it('covers negative stock on purchase and reports the cost variance', () => {
    const r = applyPurchase({ qty: -5, value: -6000 }, 10, 13000);
    expect(r.state).toEqual({ qty: 5, value: 6500 });
    expect(r.costVariance).toBe(500); // real 6500 for the 5 sold vs provisional 6000

    const exact = applyPurchase({ qty: -5, value: -6000 }, 5, 6000);
    expect(exact.state).toEqual({ qty: 0, value: 0 });
    expect(exact.costVariance).toBe(0);

    const stillNeg = applyPurchase({ qty: -10, value: -12000 }, 4, 5200); // 1300/unit
    expect(stillNeg.state).toEqual({ qty: -6, value: -7800 });
    expect(stillNeg.costVariance).toBe(-12000 + 5200 - -7800); // 1000
  });

  it('returns goods at their original cogs', () => {
    expect(applyReturnIn({ qty: 17, value: 7083 }, 2, 834)).toEqual({ qty: 19, value: 7917 });
  });

  it('removes stock at average cost and refuses to go negative', () => {
    const r = applyRemoval({ qty: 24, value: 10000 }, 7);
    expect(r.value).toBe(2917);
    expect(r.state).toEqual({ qty: 17, value: 7083 });
    expect(() => applyRemoval({ qty: 3, value: 300 }, 4)).toThrow();
  });

  it('rejects invalid quantities', () => {
    expect(() => applySale(empty, 0, noProvisional)).toThrow();
    expect(() => applyPurchase(empty, 1.5, 100)).toThrow();
    expect(() => applyPurchase(empty, 1, 1.5)).toThrow();
  });
});
