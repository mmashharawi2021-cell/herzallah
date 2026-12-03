import { describe, expect, it } from 'vitest';
import { DEFAULT_PRICING, derivePriceDrafts, priceFromCost, unitValue, type PriceUnitDraft } from '../src/pricing';

describe('product pricing helpers', () => {
  it('adds the tier profit to the cost, half-up to the agora', () => {
    expect(priceFromCost(1000, 2500)).toBe(1250); // 10 ₪ + 25 %
    expect(priceFromCost(333, 1500)).toBe(383); // 3.33 × 1.15 = 3.8295 → 3.83
    expect(priceFromCost(1000, 0)).toBe(1000);
    expect(Object.values(DEFAULT_PRICING).every(Number.isInteger)).toBe(true);
  });

  it('converts a value between units in both directions', () => {
    expect(unitValue(500, 1, 12)).toBe(6000); // piece → carton of 12
    expect(unitValue(10000, 12, 1)).toBe(833); // carton 100 ₪ → piece 8.333 → 8.33
    expect(unitValue(10000, 12, 24)).toBe(20000); // carton of 12 → carton of 24
    expect(unitValue(1000, 6, 1)).toBe(167); // 10 ₪ / 6 = 1.666… → 1.67
  });
});

describe('product form: linked unit prices', () => {
  const none = { cost: false, retail: false, wholesale: false, superWholesale: false };
  const unit = (factor: string, typed: Partial<Record<'cost' | 'retail' | 'wholesale' | 'superWholesale', string>> = {}): PriceUnitDraft => ({
    factor, cost: '', retail: '', wholesale: '', superWholesale: '', ...typed,
    manual: { ...none, ...Object.fromEntries(Object.keys(typed).map((k) => [k, true])) },
  });
  const pick = (u: PriceUnitDraft) => [u.cost, u.retail, u.wholesale, u.superWholesale];

  it('piece cost first: fills the carton and suggests every price from the profit %', () => {
    const [piece, carton] = derivePriceDrafts([unit('1', { cost: '10' }), unit('12')], DEFAULT_PRICING);
    expect(pick(piece!)).toEqual(['10', '12.50', '11.50', '11.00']);
    expect(pick(carton!)).toEqual(['120.00', '150.00', '138.00', '132.00']);
  });

  it('carton cost first: fills the piece (half-up), and prices follow each unit cost', () => {
    const [piece, carton] = derivePriceDrafts([unit('1'), unit('12', { cost: '100' })], DEFAULT_PRICING);
    expect(piece!.cost).toBe('8.33');
    expect(carton!.cost).toBe('100');
    expect(carton!.retail).toBe('125.00');
    expect(piece!.retail).toBe('10.41'); // 8.33 × 1.25 = 10.4125
  });

  it('a typed selling price wins and spreads to the other units by piece count', () => {
    const [piece, carton] = derivePriceDrafts([unit('1', { cost: '10' }), unit('12', { retail: '144' })], DEFAULT_PRICING);
    expect(carton!.retail).toBe('144'); // typed: untouched
    expect(piece!.retail).toBe('12.00'); // 144 / 12
    expect(piece!.wholesale).toBe('11.50'); // still from cost × 1.15
  });

  it('never changes a typed value; clearing it makes it calculated again; no margins = no suggestion', () => {
    const typed = derivePriceDrafts([unit('1', { cost: '10', retail: '99' }), unit('6')], DEFAULT_PRICING);
    expect(typed[0]!.retail).toBe('99');
    expect(typed[1]!.retail).toBe('594.00');
    const cleared = derivePriceDrafts([{ ...typed[0]!, retail: '', manual: { ...typed[0]!.manual, retail: false } }, typed[1]!], DEFAULT_PRICING);
    expect(cleared[0]!.retail).toBe('12.50');
    const noMargins = derivePriceDrafts([unit('1', { cost: '10' }), unit('6')], null);
    expect(pick(noMargins[1]!)).toEqual(['60.00', '', '', '']);
    const invalid = derivePriceDrafts([unit('1', { cost: 'abc' }), unit('6')], DEFAULT_PRICING);
    expect(invalid[1]!.cost).toBe(''); // nothing is derived from an invalid number
  });
});
