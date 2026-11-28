import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Barcode, Plus, Save, Trash2, Wand2, X } from 'lucide-react';
import { useState } from 'react';
import { formatShekel, parseShekel } from '@herzallah/shared';
import { Button } from '@/components/ui/button';
import { Select, stopEnter } from '@/components/ui/controls';
import { Dialog } from '@/components/ui/dialog';
import { ErrorText, Field, Input } from '@/components/ui/field';
import { api, ApiError } from '@/lib/api';
import { cn } from '@/lib/format';
import type { Category, ProductDetail } from '@/lib/types';

interface UnitDraft {
  key: string;
  id?: number;
  name: string;
  factor: string;
  retail: string;
  wholesale: string;
  superWholesale: string;
  barcodes: string[];
  pending: string;
}

const PRESETS = [
  { name: 'درزن', factor: 12 },
  { name: 'كرتونة', factor: 24 },
  { name: 'جالون 20 لتر', factor: 20 },
];

const priceText = (a: number) => formatShekel(a).replace(/,/g, '');
let seq = 0;
const blankUnit = (name = '', factor = ''): UnitDraft => ({ key: `n${++seq}`, name, factor, retail: '', wholesale: '', superWholesale: '', barcodes: [], pending: '' });

function parsePrice(t: string): number | null {
  try {
    const v = parseShekel(t);
    return v >= 0 ? v : null;
  } catch {
    return null;
  }
}

/** Add / edit product. No <form>: Enter never submits, so a barcode scanner (which ends with Enter) is safe. */
export function ProductFormDialog({ product, onClose, onSaved }: { product?: ProductDetail; onClose: () => void; onSaved: (id: number) => void }) {
  const qc = useQueryClient();
  const categories = useQuery({ queryKey: ['categories'], queryFn: () => api<Category[]>('/api/categories') });
  const [name, setName] = useState(product?.name ?? '');
  const [code, setCode] = useState(product?.code ?? '');
  const [categoryId, setCategoryId] = useState<string>(product?.categoryId ? String(product.categoryId) : '');
  const [minStock, setMinStock] = useState(String(product?.minStockBase ?? 0));
  const [trackExpiry, setTrackExpiry] = useState(product?.trackExpiry ?? true);
  const [units, setUnits] = useState<UnitDraft[]>(
    product
      ? product.units.map((u) => ({
          key: `u${u.id}`, id: u.id, name: u.name, factor: String(u.factor), retail: priceText(u.priceRetail),
          wholesale: priceText(u.priceWholesale), superWholesale: priceText(u.priceSuperWholesale), barcodes: u.barcodes, pending: '',
        }))
      : [blankUnit('حبة', '1')],
  );
  const [error, setError] = useState<string>();

  const patch = (key: string, p: Partial<UnitDraft>) => setUnits((us) => us.map((u) => (u.key === key ? { ...u, ...p } : u)));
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
    if (!Number.isSafeInteger(min) || min < 0) throw new Error('حد النقص يجب أن يكون عدداً صحيحاً');
    return {
      name: name.trim(),
      code: code.trim() || undefined,
      categoryId: categoryId ? Number(categoryId) : null,
      minStockBase: min,
      trackExpiry,
      units: units.map((u) => {
        const factor = Number(u.factor);
        if (!u.name.trim()) throw new Error('اسم الوحدة مطلوب');
        if (!Number.isSafeInteger(factor) || factor < 1) throw new Error(`معامل "${u.name}" يجب أن يكون عدداً صحيحاً ≥ 1`);
        const prices = [u.retail, u.wholesale, u.superWholesale].map(parsePrice);
        if (prices.some((p) => p === null)) throw new Error(`أسعار "${u.name}" غير صالحة (بالشيكل، خانتان عشريتان)`);
        const pend = u.pending.trim();
        return {
          id: u.id, name: u.name.trim(), factor, priceRetail: prices[0]!, priceWholesale: prices[1]!, priceSuperWholesale: prices[2]!,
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
    <Dialog open onOpenChange={(o) => !o && onClose()} title={product ? `تعديل: ${product.name}` : 'صنف جديد'} className="w-[min(1100px,calc(100vw-32px))]">
      <div className="grid grid-cols-[2fr_1fr_1.2fr_1fr] gap-4" onKeyDown={stopEnter}>
        <Field label="اسم الصنف *">
          <Input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="مثال: سائل جلي ليمون 1 لتر" />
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
        <Field label={`حد النقص (${baseUnit?.name || 'بالوحدة الأساسية'})`}>
          <Input inputMode="numeric" value={minStock} onChange={(e) => setMinStock(e.target.value)} dir="ltr" className="text-right" />
        </Field>
      </div>
      <label className="mt-3 inline-flex cursor-pointer items-center gap-3 text-base font-bold">
        <input type="checkbox" className="size-5 accent-[var(--color-primary)]" checked={trackExpiry} onChange={(e) => setTrackExpiry(e.target.checked)} />
        يتتبع تاريخ الصلاحية (يُسجَّل التاريخ مع كل دفعة شراء)
      </label>

      <h3 className="mb-2 mt-6 text-xl font-extrabold text-primary">الوحدات والأسعار</h3>
      <div className="overflow-hidden rounded-xl border border-border" onKeyDown={stopEnter}>
        <table className="w-full text-base">
          <thead className="bg-canvas text-muted">
            <tr>
              <th className="px-3 py-2 text-start">الوحدة</th>
              <th className="w-24 px-2 py-2 text-start">المعامل</th>
              <th className="w-28 px-2 py-2 text-start">مفرق ₪</th>
              <th className="w-28 px-2 py-2 text-start">جملة ₪</th>
              <th className="w-28 px-2 py-2 text-start">جملة الجملة ₪</th>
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
                    {isBase && <div className="mt-1 text-sm font-bold text-primary">الوحدة الأساسية</div>}
                  </td>
                  <td className="px-2 py-2">
                    <Input className="h-11 text-right" dir="ltr" inputMode="numeric" disabled={isBase && !!u.id} value={u.factor} onChange={(e) => patch(u.key, { factor: e.target.value })} />
                  </td>
                  {(['retail', 'wholesale', 'superWholesale'] as const).map((k) => (
                    <td key={k} className="px-2 py-2">
                      <Input className={cn('h-11 text-right num', u[k] && parsePrice(u[k]) === null && 'border-danger')} dir="ltr" inputMode="decimal" value={u[k]} onChange={(e) => patch(u.key, { [k]: e.target.value })} />
                    </td>
                  ))}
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
                      <Button type="button" variant="ghost" size="icon" className="text-danger" aria-label="حذف الوحدة" onClick={() => setUnits((us) => us.filter((x) => x.key !== u.key))}>
                        <Trash2 className="size-5" />
                      </Button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <span className="text-base font-bold text-muted">إضافة وحدة:</span>
        {PRESETS.filter((p) => !units.some((u) => u.name === p.name)).map((p) => (
          <Button key={p.name} type="button" variant="outline" onClick={() => setUnits((us) => [...us, blankUnit(p.name, String(p.factor))])}>
            <Plus className="size-4" /> {p.name} ({p.factor})
          </Button>
        ))}
        <Button type="button" variant="outline" onClick={() => setUnits((us) => [...us, blankUnit()])}>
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
