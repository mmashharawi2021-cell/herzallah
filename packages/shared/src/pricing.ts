import { mulDivRound } from './digits';
import { formatShekel, parseShekel, type Agorot } from './money';

/**
 * Selling-price helpers for the product form. Percentages are integer basis points (25 % = 2500) so no float
 * touches money. The owner sets one profit % per price tier in Settings («نسب الربح الافتراضية»).
 */
export interface PricingMargins { retailBp: number; wholesaleBp: number; superWholesaleBp: number }

export const DEFAULT_PRICING: PricingMargins = { retailBp: 2500, wholesaleBp: 1500, superWholesaleBp: 1000 };

/** cost × (1 + bp / 10 000), half-up to the agora. */
export function priceFromCost(cost: Agorot, bp: number): Agorot {
  return mulDivRound(cost, 10_000 + bp, 10_000);
}

/** The same field of another unit of the product: value for `fromFactor` pieces → value for `toFactor` pieces, half-up. */
export function unitValue(value: Agorot, fromFactor: number, toFactor: number): Agorot {
  return mulDivRound(value, toFactor, fromFactor);
}

// ---------------------------------------------------------------- product form: linked unit prices

export type PriceField = 'cost' | 'retail' | 'wholesale' | 'superWholesale';
/** One unit row of the product form, as typed (shekel text). `manual` = the owner typed that field in this unit. */
export interface PriceUnitDraft {
  factor: string; cost: string; retail: string; wholesale: string; superWholesale: string;
  manual: Record<PriceField, boolean>;
}
const TIER_BP = [['retail', 'retailBp'], ['wholesale', 'wholesaleBp'], ['superWholesale', 'superWholesaleBp']] as const;

const parsePrice = (t: string): Agorot | null => {
  try { const v = parseShekel(t); return v >= 0 ? v : null; } catch { return null; }
};
const priceText = (a: Agorot) => formatShekel(a).replace(/,/g, '');
const factorOf = (u: PriceUnitDraft) => { const f = Number(u.factor); return Number.isSafeInteger(f) && f > 0 ? f : null; };

/**
 * Recalculates every value the owner did not type. Per field, the typed value of one unit (the smallest pack first)
 * fills the other units by their piece counts, in both directions (carton 100 ₪ → piece 8.33 ₪; piece 5 ₪ → carton of
 * 12 = 60 ₪). A selling price typed in no unit is suggested from that unit's cost × (1 + the tier's profit %).
 * Typed values are never changed; a cleared field becomes calculated again.
 */
export function derivePriceDrafts<T extends PriceUnitDraft>(units: T[], margins: PricingMargins | null): T[] {
  const source = (field: PriceField) => units
    .filter((u) => u.manual[field] && factorOf(u) && parsePrice(u[field]) !== null)
    .sort((a, b) => factorOf(a)! - factorOf(b)!)[0];
  const next = units.map((u) => ({ ...u }));
  const fill = (field: PriceField, compute: (u: T, f: number) => Agorot | null) => {
    for (const u of next) {
      const f = factorOf(u);
      if (u.manual[field] || !f) continue;
      const v = compute(u, f);
      u[field] = v === null ? '' : priceText(v);
    }
  };
  const costSrc = source('cost');
  fill('cost', (_u, f) => (costSrc ? unitValue(parsePrice(costSrc.cost)!, factorOf(costSrc)!, f) : null));
  for (const [field, bp] of TIER_BP) {
    const src = source(field);
    fill(field, (u, f) => {
      if (src) return unitValue(parsePrice(src[field])!, factorOf(src)!, f);
      const cost = u.cost.trim() ? parsePrice(u.cost) : null;
      return margins && cost !== null ? priceFromCost(cost, margins[bp]) : null;
    });
  }
  return next;
}
