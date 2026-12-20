import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import { mulDivRound, percentOf } from '@herzallah/shared';
import { useAuth } from '@/auth/AuthContext';
import { api } from '@/lib/api';
import type { Customer, DraftView, Permissions, PriceTier, ProductRow, ProductUnit, QuickPickItem } from '@/lib/types';

export const TIERS: PriceTier[] = ['retail', 'wholesale', 'super_wholesale'];
export const TIER_RANK: Record<PriceTier, number> = { retail: 0, wholesale: 1, super_wholesale: 2 };

export function tierPrice(u: ProductUnit, tier: PriceTier) {
  return tier === 'retail' ? u.priceRetail : tier === 'wholesale' ? u.priceWholesale : u.priceSuperWholesale;
}
export function defaultUnit(p: ProductRow) {
  return p.units.find((u) => u.isDefaultSale) ?? p.units.find((u) => u.factor === 1) ?? p.units[0]!;
}

export interface PosLine {
  key: string;
  product: ProductRow;
  unitId: number;
  qty: number;
  unitPrice: number;
  discount: number;
  /** Price typed by hand: not re-priced when the tier changes. */
  overridden: boolean;
}

export interface PosState {
  draftId: number | null;
  customer: Customer | null;
  tier: PriceTier;
  lines: PosLine[];
  invoiceDiscount: number;
  notes: string;
  replacesNumber: number | null;
  /** Actions the owner already approved for this invoice, and the PIN to send when posting. */
  approved: string[];
  ownerPin?: string;
}

let keySeq = 0;
const newKey = () => `l${++keySeq}`;

export const lineUnit = (l: PosLine) => l.product.units.find((u) => u.id === l.unitId)!;
export const lineGross = (l: PosLine) => mulDivRound(l.unitPrice, Math.round(l.qty * 1000), 1000);
export const lineTotal = (l: PosLine) => lineGross(l) - l.discount;

/**
 * POS invoice state with crash-safe autosave: every change is written to the draft in SQLite
 * (debounced 150 ms, serialized). Approvals (owner PIN) are asked immediately when the cashier lowers a
 * price, discounts above the limit or switches to a cheaper tier; the server re-checks everything on posting.
 */
export function usePos(requestApproval: (actions: string[]) => Promise<string | null>) {
  const { user } = useAuth();
  const customers = useQuery({ queryKey: ['customers'], queryFn: () => api<Customer[]>('/api/customers') });
  const perms = useQuery({ queryKey: ['permissions'], queryFn: () => api<Permissions>('/api/settings/permissions') });
  const walkIn = customers.data?.find((c) => c.isWalkIn) ?? null;

  const empty = useCallback(
    (): PosState => ({ draftId: null, customer: walkIn, tier: walkIn?.priceTier ?? 'retail', lines: [], invoiceDiscount: 0, notes: '', replacesNumber: null, approved: [] }),
    [walkIn],
  );
  const [state, setState] = useState<PosState>(() => empty());
  const [belowCostLines, setBelowCostLines] = useState<number[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [saveError, setSaveError] = useState<string>();
  const dirty = useRef(false);
  const chain = useRef<Promise<number | null>>(Promise.resolve(null));
  const stateRef = useRef(state);
  stateRef.current = state;

  // ---- restore the open draft (after restart / power cut)
  const hydrate = useCallback(
    (d: DraftView | null) => {
      if (!d) {
        setState(empty());
        return;
      }
      const products = new Map(d.products.map((p) => [p.id, p]));
      const customer = customers.data?.find((c) => c.id === d.customerId) ?? walkIn;
      setState({
        draftId: d.id, customer, tier: d.priceTier, invoiceDiscount: d.invoiceDiscount, notes: d.notes ?? '', replacesNumber: d.replacesNumber, approved: [],
        lines: d.lines.flatMap((l) => {
          const p = products.get(l.productId);
          if (!p) return [];
          const u = p.units.find((x) => x.id === l.unitId);
          return [{ key: newKey(), product: p, unitId: l.unitId, qty: l.qty, unitPrice: l.unitPrice, discount: l.discount, overridden: !!u && l.unitPrice !== tierPrice(u, d.priceTier) }];
        }),
      });
      setBelowCostLines(d.belowCostLineIndices ?? []);
    },
    [customers.data, walkIn, empty],
  );

  useEffect(() => {
    if (loaded || !customers.data) return;
    void api<DraftView | null>('/api/drafts/current').then((d) => {
      hydrate(d);
      setLoaded(true);
    });
  }, [customers.data, loaded, hydrate]);

  // ---- autosave
  const saveNow = useCallback(() => {
    chain.current = chain.current.then(async () => {
      const s = stateRef.current;
      if (!s.customer) return s.draftId;
      try {
        const r = await api<{ id: number; belowCostLineIndices?: number[] }>('/api/drafts', {
          method: 'PUT',
          body: {
            id: s.draftId, customerId: s.customer.id, priceTier: s.tier, invoiceDiscount: s.invoiceDiscount, notes: s.notes || null,
            lines: s.lines.map((l) => ({ productId: l.product.id, unitId: l.unitId, qty: l.qty, unitPrice: l.unitPrice, discount: l.discount })),
          },
        });
        setSaveError(undefined);
        if (r.belowCostLineIndices) setBelowCostLines(r.belowCostLineIndices);
        if (r.id !== stateRef.current.draftId) setState((x) => ({ ...x, draftId: r.id }));
        stateRef.current = { ...stateRef.current, draftId: r.id };
        return r.id;
      } catch (e) {
        setSaveError(e instanceof Error ? e.message : 'تعذر حفظ المسودة');
        return s.draftId;
      }
    });
    return chain.current;
  }, []);

  useEffect(() => {
    if (!dirty.current || !loaded) return;
    dirty.current = false;
    const t = setTimeout(() => void saveNow(), 150);
    return () => {
      clearTimeout(t);
      dirty.current = true;
    };
  }, [state.customer, state.tier, state.lines, state.invoiceDiscount, state.notes, loaded, saveNow]);

  /** Waits for pending saves and writes the latest state; returns the draft id. */
  const flush = useCallback(async () => {
    dirty.current = false;
    return saveNow();
  }, [saveNow]);

  const update = useCallback((fn: (s: PosState) => PosState) => {
    dirty.current = true;
    setState(fn);
  }, []);

  // ---- approvals
  const isOwner = user?.role === 'owner';
  const ensure = useCallback(
    async (action: string) => {
      if (isOwner) return true;
      if (perms.data && !perms.data.ownerPinRequired.includes(action)) return true;
      if (stateRef.current.approved.includes(action)) return true;
      const pin = await requestApproval([action]);
      if (!pin) return false;
      setState((s) => ({ ...s, ownerPin: pin, approved: [...s.approved, action] }));
      stateRef.current = { ...stateRef.current, ownerPin: pin, approved: [...stateRef.current.approved, action] };
      return true;
    },
    [isOwner, perms.data, requestApproval],
  );
  const maxDiscount = perms.data?.cashierMaxDiscountPercent ?? 5;

  // ---- actions
  const reprice = (lines: PosLine[], tier: PriceTier) =>
    lines.map((l) => (l.overridden ? l : { ...l, unitPrice: tierPrice(lineUnit(l), tier), discount: Math.min(l.discount, l.qty * tierPrice(lineUnit(l), tier)) }));

  /** Adds a product (scan/search). Same product + unit + list price → qty + 1 on the existing line. */
  const addProduct = (p: ProductRow, unitId = defaultUnit(p).id): number => {
    const s = stateRef.current;
    const u = p.units.find((x) => x.id === unitId)!;
    const idx = s.lines.findIndex((l) => l.product.id === p.id && l.unitId === unitId && !l.overridden);
    if (idx >= 0) {
      update((x) => ({ ...x, lines: x.lines.map((l, i) => (i === idx ? { ...l, product: p, qty: l.qty + 1 } : l)) }));
      return idx;
    }
    update((x) => ({ ...x, lines: [...x.lines, { key: newKey(), product: p, unitId, qty: 1, unitPrice: tierPrice(u, x.tier), discount: 0, overridden: false }] }));
    return s.lines.length;
  };

  const setQty = (i: number, qty: number): boolean => {
    const l = stateRef.current.lines[i];
    if (!l || !Number.isFinite(qty) || qty <= 0) return false;
    const milli = Math.round(qty * 1000);
    if (milli <= 0 || Math.abs(milli - qty * 1000) > 1e-6) return false;
    const u = lineUnit(l);
    if ((milli * u.factor) % 1000 !== 0) return false;
    const cleanQty = milli / 1000;
    const gross = mulDivRound(l.unitPrice, milli, 1000);
    update((x) => ({ ...x, lines: x.lines.map((y, j) => (j === i ? { ...y, qty: cleanQty, discount: Math.min(y.discount, gross) } : y)) }));
    return true;
  };
  const setUnit = (i: number, unitId: number) =>
    update((x) => ({
      ...x,
      lines: x.lines.map((l, j) => {
        if (j !== i) return l;
        const u = l.product.units.find((y) => y.id === unitId)!;
        return { ...l, unitId, unitPrice: tierPrice(u, x.tier), discount: 0, overridden: false };
      }),
    }));
  const removeLine = (i: number) => update((x) => ({ ...x, lines: x.lines.filter((_, j) => j !== i) }));

  /** Manual price. Lowering it below the list price needs the owner (cashier). Returns false if refused. */
  const setPrice = async (i: number, price: number) => {
    const l = stateRef.current.lines[i];
    if (!l) return false;
    const list = tierPrice(lineUnit(l), stateRef.current.tier);
    if (price < list && !(await ensure('price.override'))) return false;
    update((x) => ({ ...x, lines: x.lines.map((y, j) => (j === i ? { ...y, unitPrice: price, overridden: price !== list, discount: Math.min(y.discount, mulDivRound(price, Math.round(y.qty * 1000), 1000)) } : y)) }));
    return true;
  };
  const setDiscount = async (i: number, discount: number) => {
    const l = stateRef.current.lines[i];
    if (!l) return false;
    const d = Math.min(Math.max(discount, 0), lineGross(l));
    if (d > percentOf(lineGross(l), maxDiscount) && !(await ensure('discount.over_limit'))) return false;
    update((x) => ({ ...x, lines: x.lines.map((y, j) => (j === i ? { ...y, discount: d } : y)) }));
    return true;
  };
  const setInvoiceDiscount = async (discount: number) => {
    const sub = stateRef.current.lines.reduce((a, l) => a + lineTotal(l), 0);
    const d = Math.min(Math.max(discount, 0), sub);
    if (d > percentOf(sub, maxDiscount) && !(await ensure('discount.over_limit'))) return false;
    update((x) => ({ ...x, invoiceDiscount: d }));
    return true;
  };

  /** F4 / customer selection. A tier cheaper than the customer's needs the owner (cashier). */
  const setTier = async (tier: PriceTier) => {
    const c = stateRef.current.customer;
    if (c && TIER_RANK[tier] > TIER_RANK[c.priceTier] && !(await ensure('tier.downgrade'))) return false;
    update((x) => ({ ...x, tier, lines: reprice(x.lines, tier) }));
    return true;
  };
  const cycleTier = () => setTier(TIERS[(TIERS.indexOf(stateRef.current.tier) + 1) % TIERS.length]!);
  const setCustomer = (c: Customer) => update((x) => ({ ...x, customer: c, tier: c.priceTier, lines: reprice(x.lines, c.priceTier) }));
  const setNotes = (notes: string) => update((x) => ({ ...x, notes }));

  const addQuickPick = async (item: QuickPickItem) => {
    const s = stateRef.current;
    const existing = s.lines.find((l) => l.product.id === item.productId);
    if (existing) {
      return addProduct(existing.product, item.unitId);
    }
    try {
      const p = await api<ProductRow>(`/api/products/${item.productId}`);
      return addProduct(p, item.unitId);
    } catch {
      return -1;
    }
  };

  const reset = () => {
    dirty.current = false;
    setBelowCostLines([]);
    setState(empty());
  };

  const subtotal = state.lines.reduce((a, l) => a + lineTotal(l), 0);
  const total = subtotal - state.invoiceDiscount;

  return {
    state, loaded, saveError, customers: customers.data ?? [], walkIn, isOwner, maxDiscount,
    subtotal, total, pieces: state.lines.reduce((a, l) => a + l.qty, 0), belowCostLines,
    addProduct, addQuickPick, setQty, setUnit, removeLine, setPrice, setDiscount, setInvoiceDiscount, setTier, cycleTier, setCustomer, setNotes,
    flush, reset, hydrate, refreshCustomers: customers.refetch, ensure,
  };
}

export type Pos = ReturnType<typeof usePos>;
