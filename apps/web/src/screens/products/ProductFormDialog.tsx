import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Barcode, Plus, Save, Trash2, Wand2, X } from 'lucide-react';
import { useDeferredValue, useState } from 'react';
import { derivePriceDrafts, formatShekel, parseShekel, similarNames, tokenize, type PriceField, type PricingMargins } from '@herzallah/shared';
import { Button } from '@/components/ui/button';
import { Select, stopEnter } from '@/components/ui/controls';
import { Dialog } from '@/components/ui/dialog';
import { ErrorText, Field, Input, SimilarNameHint } from '@/components/ui/field';
import { api, ApiError } from '@/lib/api';
import { cn, TIER_LABELS } from '@/lib/format';
import type { Category, ProductDetail } from '@/lib/types';

interface UnitDraft {
  key: string;
  id?: number;
  name: string;
  factor: string;
  cost: string;
  retail: string;
  wholesale: string;
  superWholesale: string;
  barcodes: string[];
  pending: string;
  /** Fields the owner typed in this unit: never recalculated. The others follow the typed unit or the cost × profit %. */
  manual: Record<PriceField, boolean>;
}

const noneManual = (): Record<PriceField, boolean> => ({ cost: false, retail: false, wholesale: false, superWholesale: false });

const PRESETS = [
  { name: 'كرتونة', factor: 6 },
  { name: 'كرتونة', factor: 12 },
  { name: 'كرتونة', factor: 24 },
  { name: 'شوال', factor: 10 },
  { name: 'شوال', factor: 5 },
];

const priceText = (a: number) => formatShekel(a).replace(/,/g, '');
let seq = 0;
const blankUnit = (name = '', factor = '', cost = ''): UnitDraft => ({
  key: `n${++seq}`,
  name,
  factor,
  cost,
  retail: '',
  wholesale: '',
  superWholesale: '',
  barcodes: [],
  pending: '',
  manual: noneManual(),
});

function parsePrice(t: string): number | null {
  try {
    const v = parseShekel(t);
    return v >= 0 ? v : null;
  } catch {
    return null;
  }
}

const derive = (units: UnitDraft[], margins: PricingMargins | null) => derivePriceDrafts(units, margins);

/** Add / edit product. No <form>: Enter never submits, so a barcode scanner (which ends with Enter) is safe. */
export function ProductFormDialog({ product, onClose, onSaved }: { product?: ProductDetail; onClose: () => void; onSaved: (id: number) => void }) {
  const qc = useQueryClient();
  const categories = useQuery({ queryKey: ['categories'], queryFn: () => api<Category[]>('/api/categories') });
  const [name, setName] = useState(product?.name ?? '');
  // «يوجد اسم مشابه»: search by the longest word typed, then compare whole names (warning only)
  const typedName = useDeferredValue(name);
  const probe = tokenize(typedName).sort((x, y) => y.length - x.length)[0] ?? '';
  const nameMatches = useQuery({
    queryKey: ['products', 'similar', probe],
    queryFn: () => api<{ id: number; name: string }[]>(`/api/products?q=${encodeURIComponent(probe)}`),
    enabled: probe.length >= 3,
  });
  const similar = similarNames(typedName, nameMatches.data ?? [], product?.id).map((x) => x.name);
  const [code, setCode] = useState(product?.code ?? '');
  const [categoryId, setCategoryId] = useState<string>(product?.categoryId ? String(product.categoryId) : '');
  const [minStock, setMinStock] = useState(String(product?.minStockBase ?? 0));
  // a new product has no expiry date by default (most cleaning products); tick it only when needed
  const [trackExpiry, setTrackExpiry] = useState(product?.trackExpiry ?? false);

  const initialBaseCost = product?.lastCostAgorot && product?.lastCostBaseQty
    ? Math.round(product.lastCostAgorot / product.lastCostBaseQty)
    : product?.avgCost ?? null;

  const [units, setUnits] = useState<UnitDraft[]>(
    product
      ? product.units.map((u) => {
          const unitCost = initialBaseCost ? Math.round(initialBaseCost * u.factor) : null;
          return {
            key: `u${u.id}`,
            id: u.id,
            name: u.name,
            factor: String(u.factor),
            cost: unitCost ? priceText(unitCost) : '',
            retail: priceText(u.priceRetail),
            wholesale: priceText(u.priceWholesale),
            superWholesale: priceText(u.priceSuperWholesale),
            barcodes: u.barcodes,
            pending: '',
            // a saved product keeps its prices: they count as typed; only the base unit's cost is "typed"
            manual: { cost: u.factor === 1 && !!unitCost, retail: true, wholesale: true, superWholesale: true },
          };
        })
      : [blankUnit('حبة', '1')],
  );
  const [error, setError] = useState<string>();

  // profit % per tier from Settings (owner); without it nothing is suggested from the cost
  const pricing = useQuery({ queryKey: ['pricing-settings'], queryFn: () => api<PricingMargins>('/api/settings/pricing'), retry: false });
  const margins = pricing.data ?? null;
  const update = (fn: (us: UnitDraft[]) => UnitDraft[]) => setUnits((us) => derive(fn(us), margins));
  const patch = (key: string, p: Partial<UnitDraft>) => setUnits((us) => us.map((u) => (u.key === key ? { ...u, ...p } : u)));
  /** A typed money field: kept as typed; the same field of the other units and the suggested prices follow. */
  const setField = (key: string, field: PriceField, value: string) =>
    update((us) => us.map((u) => (u.key === key ? { ...u, [field]: value, manual: { ...u.manual, [field]: value.trim() !== '' } } : u)));
  const handleFactorChange = (key: string, newFactor: string) =>
    update((us) => us.map((u) => (u.key === key ? { ...u, factor: newFactor } : u)));
  const addPresetUnit = (pName: string, pFactor: number) => update((us) => [...us, blankUnit(pName, String(pFactor))]);
  const removeUnit = (key: string) => update((us) => us.filter((u) => u.key !== key));
  // suggestions follow a change of the profit % (e.g. loaded after the form opened)
  const [appliedMargins, setAppliedMargins] = useState<PricingMargins | null>(null);
  if (margins && margins !== appliedMargins) {
    setAppliedMargins(margins);
    setUnits((us) => derive(us, margins));
  }

  const addBarcode = (u: UnitDraft, code = u.pending.trim()) => {
    if (!code) return;
    const everywhere = units.flatMap((x) => x.barcodes);
    if (everywhere.includes(code)) {
      setError(`الباركود ${code} مضاف مسبقاً`);
      patch(u.key, { pending: '' });
      return;
    }
    setError(undefined);
    patch(u.key, { barcodes: [...u.barcodes, code], pending: '' });
  };
  const generate = async (u: UnitDraft) => {
    try {
      const { barcode } = await api<{ barcode: string }>('/api/barcodes/generate', { body: {} });
      addBarcode(u, barcode);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'تعذر توليد الباركود');
    }
  };

  const build = () => {
    if (!name.trim()) throw new Error('اسم الصنف مطلوب');
    const min = Number(minStock || 0);
    if (!Number.isSafeInteger(min) || min < 0) throw new Error('حد التنبيه للنواقص يجب أن يكون عدداً صحيحاً');

    const baseUnitItem = units.find((u) => u.factor === '1');
    // The server keeps one purchase cost per base unit. A cost typed on a pack unit (e.g. the carton)
    // used to be dropped; now it is converted to the per-piece cost (half-up) and saved.
    if (units.some((u) => u.cost.trim() && parsePrice(u.cost) === null)) throw new Error('سعر الشراء غير صالح (رقم بالشيكل، خانتان عشريتان كحد أقصى)');
    // the piece cost is always filled (typed, or derived half-up from a typed pack cost) — the server keeps it per piece
    const basePurchaseCost = baseUnitItem?.cost.trim() ? parsePrice(baseUnitItem.cost) : null;

    return {
      name: name.trim(),
      code: code.trim() || undefined,
      categoryId: categoryId ? Number(categoryId) : null,
      minStockBase: min,
      trackExpiry,
      purchaseCost: basePurchaseCost !== null ? basePurchaseCost : undefined,
      units: units.map((u) => {
        const factor = Number(u.factor);
        if (!u.name.trim()) throw new Error('اسم الوحدة مطلوب');
        if (!Number.isSafeInteger(factor) || factor < 1) throw new Error(`عدد حبات "${u.name}" يجب أن يكون عدداً صحيحاً ≥ 1`);
        const unitLabel = u.name.trim();
        if (!u.retail.trim()) throw new Error(`اكتب سعر البيع المفرق للوحدة "${unitLabel}"`);
        const retail = parsePrice(u.retail);
        if (retail === null) throw new Error(`سعر المفرق للوحدة "${unitLabel}" غير صالح (رقم بالشيكل، خانتان عشريتان كحد أقصى)`);
        // Wholesale / special left empty = same as retail, so the owner doesn't type one price three times.
        const tierPrice = (t: string, label: string) => {
          if (!t.trim()) return retail;
          const p = parsePrice(t);
          if (p === null) throw new Error(`سعر ${label} للوحدة "${unitLabel}" غير صالح (رقم بالشيكل، خانتان عشريتان كحد أقصى)`);
          return p;
        };
        const prices = [retail, tierPrice(u.wholesale, 'الجملة'), tierPrice(u.superWholesale, 'الخاص')];
        const pend = u.pending.trim();
        return {
          id: u.id,
          name: u.name.trim(),
          factor,
          priceRetail: prices[0]!,
          priceWholesale: prices[1]!,
          priceSuperWholesale: prices[2]!,
          barcodes: pend ? [...u.barcodes, pend] : u.barcodes,
        };
      }),
    };
  };

  const save = useMutation({
    mutationFn: async () => {
      const body = build();
      if (product) {
        await api(`/api/products/${product.id}`, { method: 'PUT', body });
        return product.id;
      }
      return (await api<{ productId: number }>('/api/products', { body })).productId;
    },
    onSuccess: (id) => {
      void qc.invalidateQueries({ queryKey: ['products'] });
      void qc.invalidateQueries({ queryKey: ['product'] });
      void qc.invalidateQueries({ queryKey: ['dashboard'] });
      onSaved(id);
    },
    onError: (e) => setError(e instanceof Error ? e.message : 'تعذر الحفظ'),
  });

  const baseUnit = units.find((u) => u.factor === '1');

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()} title={product ? `تعديل: ${product.name}` : 'صنف جديد'} className="w-[min(1240px,calc(100vw-32px))]">
      <div className="grid grid-cols-[2fr_1fr_1.2fr_1fr] gap-4" onKeyDown={stopEnter}>
        <Field label="اسم الصنف *">
          <Input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="مثال: سائل جلي ليمون 1 لتر" />
          <SimilarNameHint names={similar} />
        </Field>
        <Field label="كود الصنف" hint={product ? undefined : 'اتركه فارغاً للترقيم التلقائي'}>
          <Input value={code} onChange={(e) => setCode(e.target.value)} dir="ltr" className="text-right" />
        </Field>
        <Field label="التصنيف">
          <Select value={categoryId} onChange={(e) => setCategoryId(e.target.value)}>
            <option value="">— بدون تصنيف —</option>
            {categories.data?.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </Select>
        </Field>
        <Field label={`حد التنبيه للنواقص (${baseUnit?.name || 'حبة'})`}>
          <Input inputMode="numeric" value={minStock} onChange={(e) => setMinStock(e.target.value)} dir="ltr" className="text-right" />
        </Field>
      </div>
      <label className="mt-3 inline-flex cursor-pointer items-center gap-3 text-base font-bold">
        <input type="checkbox" className="size-5 accent-[var(--color-primary)]" checked={trackExpiry} onChange={(e) => setTrackExpiry(e.target.checked)} />
        له تاريخ انتهاء صلاحية (يُسجَّل التاريخ مع كل دفعة شراء)
      </label>

      <h3 className="mb-2 mt-6 text-xl font-extrabold text-primary">الوحدات والأسعار</h3>
      <div className="overflow-hidden rounded-xl border border-border" onKeyDown={stopEnter}>
        <table className="w-full text-base">
          <thead className="bg-canvas text-muted">
            <tr>
              <th className="px-3 py-2 text-start">الوحدة</th>
              <th className="w-32 px-2 py-2 text-start">عدد الحبات بداخلها</th>
              <th className="w-28 px-2 py-2 text-start">سعر الشراء ₪</th>
              <th className="w-28 px-2 py-2 text-start">{TIER_LABELS.retail} ₪</th>
              <th className="w-28 px-2 py-2 text-start">{TIER_LABELS.wholesale} ₪</th>
              <th className="w-28 px-2 py-2 text-start">{TIER_LABELS.super_wholesale} ₪</th>
              <th className="px-2 py-2 text-start">الباركودات</th>
              <th className="w-12" />
            </tr>
          </thead>
          <tbody>
            {units.map((u) => {
              const isBase = u.factor === '1';
              return (
                <tr key={u.key} className="border-t border-border align-top">
                  <td className="px-3 py-2">
                    <Input className="h-11" value={u.name} onChange={(e) => patch(u.key, { name: e.target.value })} />
                    {isBase && <div className="mt-1 text-xs font-bold text-primary">الوحدة الأساسية</div>}
                  </td>
                  <td className="w-32 px-2 py-2">
                    <Input
                      className="h-11 text-right"
                      dir="ltr"
                      inputMode="numeric"
                      disabled={isBase && !!u.id}
                      value={u.factor}
                      onChange={(e) => handleFactorChange(u.key, e.target.value)}
                    />
                    {!isBase && (
                      <div className="mt-1 text-xs text-muted num font-bold">
                        = {u.factor || '؟'} {baseUnit?.name || 'حبة'}
                      </div>
                    )}
                  </td>
                  <td className="w-28 px-2 py-2">
                    <Input
                      className={cn('h-11 text-right num', !u.manual.cost && 'text-muted', u.cost && parsePrice(u.cost) === null && 'border-danger')}
                      dir="ltr"
                      inputMode="decimal"
                      placeholder="0.00"
                      value={u.cost}
                      onChange={(e) => setField(u.key, 'cost', e.target.value)}
                    />
                  </td>
                  <td className="w-28 px-2 py-2">
                    <Input
                      className={cn('h-11 text-right num', !u.manual.retail && 'text-muted', u.retail && parsePrice(u.retail) === null && 'border-danger')}
                      dir="ltr"
                      inputMode="decimal"
                      value={u.retail}
                      onChange={(e) => setField(u.key, 'retail', e.target.value)}
                    />
                  </td>
                  <td className="w-28 px-2 py-2">
                    <Input
                      className={cn('h-11 text-right num', !u.manual.wholesale && 'text-muted', u.wholesale && parsePrice(u.wholesale) === null && 'border-danger')}
                      dir="ltr"
                      inputMode="decimal"
                      value={u.wholesale}
                      placeholder={u.retail.trim() || undefined}
                      title="فارغ = نفس سعر المفرق"
                      onChange={(e) => setField(u.key, 'wholesale', e.target.value)}
                    />
                  </td>
                  <td className="w-28 px-2 py-2">
                    <Input
                      className={cn('h-11 text-right num', !u.manual.superWholesale && 'text-muted', u.superWholesale && parsePrice(u.superWholesale) === null && 'border-danger')}
                      dir="ltr"
                      inputMode="decimal"
                      value={u.superWholesale}
                      placeholder={u.retail.trim() || undefined}
                      title="فارغ = نفس سعر المفرق"
                      onChange={(e) => setField(u.key, 'superWholesale', e.target.value)}
                    />
                  </td>
                  <td className="px-2 py-2">
                    <div className="flex gap-2">
                      <div className="relative flex-1">
                        <Barcode className="pointer-events-none absolute start-3 top-1/2 size-5 -translate-y-1/2 text-muted" />
                        <Input
                          className="h-11 ps-10"
                          placeholder="امسح الباركود أو اكتبه ثم Enter"
                          value={u.pending}
                          onChange={(e) => patch(u.key, { pending: e.target.value })}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              e.stopPropagation();
                              addBarcode(u);
                            }
                          }}
                        />
                      </div>
                      <Button type="button" variant="outline" size="icon" title="توليد باركود محلي" onClick={() => void generate(u)}>
                        <Wand2 className="size-5" />
                      </Button>
                    </div>
                    {u.barcodes.length > 0 && (
                      <div className="mt-2 flex flex-wrap gap-1.5">
                        {u.barcodes.map((b) => (
                          <span key={b} className="num inline-flex items-center gap-1 rounded-lg bg-primary/10 px-2 py-1 text-sm font-bold text-primary">
                            {b}
                            <button type="button" aria-label={`حذف ${b}`} onClick={() => patch(u.key, { barcodes: u.barcodes.filter((x) => x !== b) })}>
                              <X className="size-4" />
                            </button>
                          </span>
                        ))}
                      </div>
                    )}
                  </td>
                  <td className="px-2 py-2">
                    {!isBase && (
                      <Button type="button" variant="ghost" size="icon" className="text-danger" aria-label="حذف الوحدة" onClick={() => removeUnit(u.key)}>
                        <Trash2 className="size-5" />
                      </Button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        <p className="px-1 pt-2 text-sm text-muted">
          الأرقام الرمادية محسوبة تلقائياً: اكتب سعر الحبة أو الكرتونة وتُحسب الوحدات الأخرى بعدد الحبات.
          {margins && <> الأسعار غير المكتوبة تُقترح من سعر الشراء بنسب الربح: {TIER_LABELS.retail} <span className="num">{margins.retailBp / 100}%</span> · {TIER_LABELS.wholesale} <span className="num">{margins.wholesaleBp / 100}%</span> · {TIER_LABELS.super_wholesale} <span className="num">{margins.superWholesaleBp / 100}%</span> (تُعدَّل من الإعدادات).</>}
        </p>
      </div>
      <p className="mt-2 text-sm text-muted">
        «سعر الشراء» هنا يُحفظ كآخر سعر شراء ويُقترح في فواتير الشراء القادمة. أما «متوسط التكلفة» في قائمة الأصناف فيُحسب تلقائياً من فواتير الشراء الفعلية ولا يتغير من هنا.
      </p>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <span className="text-base font-bold text-muted">إضافة وحدة سريعة:</span>
        {PRESETS.map((p) => (
          <Button key={`${p.name}-${p.factor}`} type="button" variant="outline" onClick={() => addPresetUnit(p.name, p.factor)}>
            <Plus className="size-4" /> {p.name} ({p.factor})
          </Button>
        ))}
        <Button type="button" variant="outline" onClick={() => update((us) => [...us, blankUnit()])}>
          <Plus className="size-4" /> وحدة أخرى
        </Button>
      </div>

      <div className="mt-5"><ErrorText>{error}</ErrorText></div>
      <div className="mt-5 flex justify-end gap-3">
        <Button type="button" variant="outline" size="lg" onClick={onClose}>إلغاء</Button>
        <Button type="button" size="lg" disabled={save.isPending} onClick={() => save.mutate()}>
          <Save className="size-5" /> حفظ الصنف
        </Button>
      </div>
    </Dialog>
  );
}
