import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Percent, Save, Search } from 'lucide-react';
import { useMemo, useState } from 'react';
import { formatShekel, parseShekel } from '@herzallah/shared';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Badge, Select, stopEnter } from '@/components/ui/controls';
import { ErrorText, Input } from '@/components/ui/field';
import { api, ApiError } from '@/lib/api';
import { cn, shekel, TIER_LABELS } from '@/lib/format';
import type { Category, ProductRow } from '@/lib/types';

type FilterKey = 'all' | 'below_cost' | 'no_price' | 'dirty';

interface PriceEdit {
  priceRetail: string;
  priceWholesale: string;
  priceSuperWholesale: string;
}

const toText = (a: number) => formatShekel(a).replace(/,/g, '');
const parseAgorot = (s: string): number | null => {
  try {
    const v = parseShekel(s.trim() || '0');
    return v >= 0 ? v : null;
  } catch {
    return null;
  }
};

/**
 * تبويب «تسعير الأصناف» (للمالك فقط — خطة v1.6.0 #8):
 * جدول الصنف × الوحدة × الأسعار الثلاثة + التكلفة والهامش، فلاتر (تحت التكلفة، بلا سعر، المعدّلة)،
 * تطبيق هامش سريع، وحفظ جماعي مُدقّق عبر updateUnitPrices دون تعديل أي فاتورة سابقة.
 */
export function PricingTab() {
  const qc = useQueryClient();
  const products = useQuery({ queryKey: ['products', '', '', ''], queryFn: () => api<ProductRow[]>('/api/products') });
  const cats = useQuery({ queryKey: ['categories'], queryFn: () => api<Category[]>('/api/categories') });

  const [q, setQ] = useState('');
  const [catId, setCatId] = useState('');
  const [filter, setFilter] = useState<FilterKey>('all');
  const [edits, setEdits] = useState<Record<number, PriceEdit>>({});
  const [marginPct, setMarginPct] = useState('');
  const [marginTier, setMarginTier] = useState<'priceRetail' | 'priceWholesale' | 'priceSuperWholesale'>('priceRetail');
  const [message, setMessage] = useState<string>();
  const [error, setError] = useState<string>();

  const rows = useMemo(() => {
    const all = products.data ?? [];
    return all
      .filter((p) => p.active)
      .filter((p) => !catId || p.categoryId === Number(catId))
      .filter((p) => !q.trim() || p.name.includes(q.trim()) || p.code.includes(q.trim()))
      .flatMap((p) =>
        p.units.map((u) => {
          const baseCost = p.avgCost && p.avgCost > 0 ? p.avgCost : 0;
          const unitCost = baseCost * u.factor;
          const ed = edits[u.id];
          const curRetail = ed ? (parseAgorot(ed.priceRetail) ?? 0) : u.priceRetail;
          const curWholesale = ed ? (parseAgorot(ed.priceWholesale) ?? 0) : u.priceWholesale;
          const curSuper = ed ? (parseAgorot(ed.priceSuperWholesale) ?? 0) : u.priceSuperWholesale;
          const belowCost = unitCost > 0 && (curRetail < unitCost || (curWholesale > 0 && curWholesale < unitCost));
          const noPrice = curRetail === 0;
          const dirty = Boolean(
            ed &&
            (curRetail !== u.priceRetail || curWholesale !== u.priceWholesale || curSuper !== u.priceSuperWholesale),
          );
          const margin = unitCost > 0 && curRetail > 0 ? Math.round(((curRetail - unitCost) / unitCost) * 100) : null;
          return { p, u, unitCost, ed, curRetail, curWholesale, curSuper, belowCost, noPrice, dirty, margin };
        }),
      )
      .filter((r) => {
        if (filter === 'below_cost') return r.belowCost;
        if (filter === 'no_price') return r.noPrice;
        if (filter === 'dirty') return r.dirty;
        return true;
      });
  }, [products.data, catId, q, filter, edits]);

  const dirtyList = useMemo(() => {
    const all = products.data ?? [];
    const out: { productId: number; unitId: number; priceRetail: number; priceWholesale: number; priceSuperWholesale: number }[] = [];
    for (const p of all) {
      for (const u of p.units) {
        const ed = edits[u.id];
        if (!ed) continue;
        const r = parseAgorot(ed.priceRetail);
        const w = parseAgorot(ed.priceWholesale);
        const s = parseAgorot(ed.priceSuperWholesale);
        if (r === null || w === null || s === null) continue;
        if (r !== u.priceRetail || w !== u.priceWholesale || s !== u.priceSuperWholesale) {
          out.push({ productId: p.id, unitId: u.id, priceRetail: r, priceWholesale: w, priceSuperWholesale: s });
        }
      }
    }
    return out;
  }, [products.data, edits]);

  const patchUnit = (u: ProductRow['units'][number], field: keyof PriceEdit, val: string) => {
    setMessage(undefined);
    setError(undefined);
    setEdits((prev) => ({
      ...prev,
      [u.id]: {
        priceRetail: prev[u.id]?.priceRetail ?? toText(u.priceRetail),
        priceWholesale: prev[u.id]?.priceWholesale ?? toText(u.priceWholesale),
        priceSuperWholesale: prev[u.id]?.priceSuperWholesale ?? toText(u.priceSuperWholesale),
        [field]: val,
      },
    }));
  };

  const applyMargin = () => {
    const pct = Number(marginPct);
    if (!Number.isFinite(pct) || pct < 0 || pct > 500) {
      setError('أدخل نسبة هامش صالحة (0 إلى 500%)');
      return;
    }
    setError(undefined);
    setEdits((prev) => {
      const next = { ...prev };
      for (const r of rows) {
        if (r.unitCost <= 0) continue;
        const computed = Math.round((r.unitCost * (100 + pct)) / 100);
        const existing = next[r.u.id] ?? {
          priceRetail: toText(r.u.priceRetail),
          priceWholesale: toText(r.u.priceWholesale),
          priceSuperWholesale: toText(r.u.priceSuperWholesale),
        };
        next[r.u.id] = { ...existing, [marginTier]: toText(computed) };
      }
      return next;
    });
    setMessage(`تم تطبيق هامش ${pct}% على الأصناف المعروضة ذات التكلفة المعروفة (اضغط حفظ للاعتماد)`);
  };

  const save = useMutation({
    mutationFn: () => {
      if (dirtyList.length === 0) throw new Error('لا توجد تعديلات أسعار للحفظ');
      return api<{ ok: boolean; updated: number }>('/api/product-units/prices/bulk', {
        method: 'PUT',
        body: { updates: dirtyList },
      });
    },
    onSuccess: (res) => {
      setEdits({});
      setError(undefined);
      setMessage(`تم حفظ وتدقيق أسعار ${res.updated} وحدة بنجاح (الفواتير السابقة لم تتأثر)`);
      void qc.invalidateQueries({ queryKey: ['products'] });
    },
    onError: (e) => setError(e instanceof ApiError || e instanceof Error ? e.message : 'تعذر حفظ الأسعار'),
  });

  return (
    <div className="space-y-4" onKeyDown={stopEnter}>
      <Card className="p-4 space-y-3">
        <div className="flex flex-wrap items-center gap-3">
          <div className="relative min-w-[240px] flex-1">
            <Search className="pointer-events-none absolute start-3 top-1/2 size-5 -translate-y-1/2 text-muted" />
            <Input className="ps-10" value={q} onChange={(e) => setQ(e.target.value)} placeholder="ابحث باسم الصنف أو الكود…" />
          </div>
          <Select className="w-48" value={catId} onChange={(e) => setCatId(e.target.value)}>
            <option value="">كل التصنيفات</option>
            {cats.data?.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </Select>
          <div className="flex flex-wrap gap-1.5">
            {([
              ['all', 'الكل'],
              ['below_cost', 'تحت التكلفة'],
              ['no_price', 'بلا سعر'],
              ['dirty', `المعدّلة (${dirtyList.length})`],
            ] as const).map(([k, label]) => (
              <Button key={k} type="button" variant={filter === k ? 'primary' : 'outline'} onClick={() => setFilter(k)}>
                {label}
              </Button>
            ))}
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-3">
          <div className="flex flex-wrap items-center gap-2">
            <Percent className="size-5 text-primary" />
            <span className="font-bold">تطبيق هامش سريع على المعروض:</span>
            <Select className="h-10 w-40" value={marginTier} onChange={(e) => setMarginTier(e.target.value as typeof marginTier)}>
              <option value="priceRetail">{TIER_LABELS.retail}</option>
              <option value="priceWholesale">{TIER_LABELS.wholesale}</option>
              <option value="priceSuperWholesale">{TIER_LABELS.super_wholesale}</option>
            </Select>
            <Input
              className="num h-10 w-24 text-right"
              dir="ltr"
              inputMode="decimal"
              value={marginPct}
              onChange={(e) => setMarginPct(e.target.value)}
              placeholder="20"
            />
            <span className="font-bold">%</span>
            <Button type="button" variant="outline" onClick={applyMargin}>تطبيق</Button>
          </div>
          <Button
            type="button"
            variant="pay"
            size="lg"
            disabled={dirtyList.length === 0 || save.isPending}
            onClick={() => save.mutate()}
          >
            <Save className="size-5" />
            حفظ الأسعار المعدّلة ({dirtyList.length})
          </Button>
        </div>

        {message && <div className="rounded-xl bg-primary/10 px-4 py-2 font-bold text-primary">{message}</div>}
        <ErrorText>{error}</ErrorText>
      </Card>

      <Card className="overflow-x-auto">
        <table className="w-full text-base">
          <thead className="bg-bar text-white">
            <tr>
              <th className="px-3 py-2.5 text-start">الصنف</th>
              <th className="px-2 py-2.5 text-start">الوحدة</th>
              <th className="px-2 py-2.5 text-start">التكلفة</th>
              <th className="px-2 py-2.5 text-start">{TIER_LABELS.retail} ₪</th>
              <th className="px-2 py-2.5 text-start">{TIER_LABELS.wholesale} ₪</th>
              <th className="px-2 py-2.5 text-start">{TIER_LABELS.super_wholesale} ₪</th>
              <th className="px-2 py-2.5 text-start">الهامش</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(({ p, u, unitCost, ed, belowCost, dirty, margin }) => (
              <tr key={u.id} className={cn('border-b border-border', dirty && 'bg-warn-bg/40', belowCost && 'bg-danger/5')}>
                <td className="px-3 py-2 font-bold">
                  {p.name}
                  <div className="text-xs font-normal text-muted">{p.code}{p.category ? ` · ${p.category}` : ''}</div>
                </td>
                <td className="px-2 py-2">{u.name}{u.factor > 1 ? ` (×${u.factor})` : ''}</td>
                <td className="px-2 py-2"><span className="num text-muted">{unitCost > 0 ? shekel(unitCost) : '—'}</span></td>
                <td className="px-2 py-2">
                  <Input
                    dir="ltr"
                    inputMode="decimal"
                    className={cn('num h-10 w-28 text-right', belowCost && 'border-danger')}
                    value={ed ? ed.priceRetail : toText(u.priceRetail)}
                    onChange={(e) => patchUnit(u, 'priceRetail', e.target.value)}
                  />
                </td>
                <td className="px-2 py-2">
                  <Input
                    dir="ltr"
                    inputMode="decimal"
                    className="num h-10 w-28 text-right"
                    value={ed ? ed.priceWholesale : toText(u.priceWholesale)}
                    onChange={(e) => patchUnit(u, 'priceWholesale', e.target.value)}
                  />
                </td>
                <td className="px-2 py-2">
                  <Input
                    dir="ltr"
                    inputMode="decimal"
                    className="num h-10 w-28 text-right"
                    value={ed ? ed.priceSuperWholesale : toText(u.priceSuperWholesale)}
                    onChange={(e) => patchUnit(u, 'priceSuperWholesale', e.target.value)}
                  />
                </td>
                <td className="px-2 py-2">
                  {margin !== null ? (
                    <Badge tone={margin < 0 ? 'danger' : margin < 10 ? 'warn' : 'primary'}>
                      <span className="num">{margin}%</span>
                    </Badge>
                  ) : (
                    <span className="text-muted">—</span>
                  )}
                </td>
              </tr>
            ))}
            {rows.length === 0 && (
              <tr><td colSpan={7} className="py-8 text-center text-muted">لا توجد أصناف مطابقة للفلتر الحالي</td></tr>
            )}
          </tbody>
        </table>
      </Card>
    </div>
  );
}
