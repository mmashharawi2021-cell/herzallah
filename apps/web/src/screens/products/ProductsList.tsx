import { useQuery } from '@tanstack/react-query';
import { CalendarClock, Plus, Search, Tag } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useAuth } from '@/auth/AuthContext';
import { Button, Kbd } from '@/components/ui/button';
import { Badge, Select, Tabs } from '@/components/ui/controls';
import { ErrorText, Input } from '@/components/ui/field';
import { api } from '@/lib/api';
import { cn, dateText, shekel, TIER_LABELS } from '@/lib/format';
import type { Category, ProductRow } from '@/lib/types';
import { ProductDetailDialog } from './ProductDetailDialog';
import { ProductFormDialog } from './ProductFormDialog';
import { ShelfLabelsDialog } from './ShelfLabelsDialog';

type Status = 'all' | 'low' | 'expiring' | 'inactive';

export function ProductsList() {
  const { user } = useAuth();
  const isOwner = user?.role === 'owner';
  const [q, setQ] = useState('');
  const [categoryId, setCategoryId] = useState('');
  const [status, setStatus] = useState<Status>('all');
  const [open, setOpen] = useState<number | null>(null);
  const [creating, setCreating] = useState(false);
  const [labelsOpen, setLabelsOpen] = useState(false);
  const search = useRef<HTMLInputElement>(null);

  const categories = useQuery({ queryKey: ['categories'], queryFn: () => api<Category[]>('/api/categories') });
  const params = new URLSearchParams({ status, ...(q.trim() ? { q } : {}), ...(categoryId ? { categoryId } : {}) });
  const products = useQuery({ queryKey: ['products', status, q, categoryId], queryFn: () => api<ProductRow[]>(`/api/products?${params}`), placeholderData: (prev) => prev });
  const counts = useQuery({ queryKey: ['products', 'counts'], queryFn: () => api<ProductRow[]>('/api/products?status=all') });

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'F2') {
        e.preventDefault();
        search.current?.focus();
        search.current?.select();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const rows = products.data ?? [];
  const all = counts.data ?? [];

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <div className="relative min-w-[320px] flex-1">
          <Search className="pointer-events-none absolute start-3 top-1/2 size-5 -translate-y-1/2 text-muted" />
          <Input
            ref={search}
            autoFocus
            className="ps-10 pe-14"
            placeholder="ابحث بالاسم أو الكود أو الباركود…"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                if (rows.length === 1) setOpen(rows[0]!.id);
              }
            }}
          />
          <Kbd className="absolute end-3 top-1/2 -translate-y-1/2">F2</Kbd>
        </div>
        <Select className="w-56" value={categoryId} onChange={(e) => setCategoryId(e.target.value)} aria-label="التصنيف">
          <option value="">كل التصنيفات</option>
          {categories.data?.map((c) => <option key={c.id} value={c.id}>{c.name} ({c.products})</option>)}
        </Select>
        <Button size="lg" variant="outline" onClick={() => setLabelsOpen(true)}>
          <Tag className="size-5" /> ملصقات الرفوف
        </Button>
        {isOwner && (
          <Button size="lg" onClick={() => setCreating(true)}>
            <Plus className="size-5" /> صنف جديد
          </Button>
        )}
      </div>

      <Tabs<Status>
        value={status}
        onChange={setStatus}
        items={[
          { key: 'all', label: 'الكل', count: all.filter((p) => p.active).length },
          { key: 'low', label: 'تحت حد النقص', count: all.filter((p) => p.active && p.low).length },
          { key: 'expiring', label: 'قريب الانتهاء', count: all.filter((p) => p.active && p.expiringSoon).length },
          { key: 'inactive', label: 'موقوف' },
        ]}
      />

      {products.isError && <ErrorText>تعذر تحميل الأصناف</ErrorText>}
      <div className="overflow-hidden rounded-2xl border border-border bg-surface">
        <table className="w-full text-base">
          <thead className="bg-bar text-white">
            <tr>
              <th className="px-4 py-3 text-start">كود</th>
              <th className="px-3 py-3 text-start">الصنف</th>
              <th className="px-3 py-3 text-start">التصنيف</th>
              <th className="px-3 py-3 text-start">المتوفر</th>
              <th className="px-3 py-3 text-start">الوحدة</th>
              <th className="px-3 py-3 text-start">{TIER_LABELS.retail}</th>
              <th className="px-3 py-3 text-start">{TIER_LABELS.wholesale}</th>
              <th className="px-3 py-3 text-start">{TIER_LABELS.super_wholesale}</th>
              <th className="px-3 py-3 text-start">أقرب انتهاء</th>
              {isOwner && <th className="px-3 py-3 text-start">متوسط التكلفة</th>}
              {isOwner && <th className="px-3 py-3 text-start">قيمة المخزون</th>}
            </tr>
          </thead>
          <tbody>
            {rows.map((p) =>
              p.units.map((u, i) => (
                <tr
                  key={`${p.id}-${u.id}`}
                  onClick={() => setOpen(p.id)}
                  className={cn('cursor-pointer hover:bg-warn-bg/60', i === p.units.length - 1 && 'border-b border-border', !p.active && 'opacity-60')}
                >
                  {i === 0 && (
                    <>
                      <td rowSpan={p.units.length} className="px-4 py-2 align-top"><span className="num text-muted">{p.code}</span></td>
                      <td rowSpan={p.units.length} className="px-3 py-2 align-top font-bold">
                        {p.name} {!p.active && <Badge tone="danger">موقوف</Badge>}
                      </td>
                      <td rowSpan={p.units.length} className="px-3 py-2 align-top text-muted">{p.category ?? '—'}</td>
                      <td rowSpan={p.units.length} className="px-3 py-2 align-top">
                        {p.low ? <Badge tone="warn">⚠ {p.qtyText}</Badge> : <span className="font-bold">{p.qtyText}</span>}
                      </td>
                    </>
                  )}
                  <td className="px-3 py-1.5 text-muted">{u.name}{u.factor > 1 && ` (${u.factor})`}</td>
                  <td className="px-3 py-1.5"><span className="num font-bold">{shekel(u.priceRetail)}</span></td>
                  <td className="px-3 py-1.5"><span className="num font-bold">{shekel(u.priceWholesale)}</span></td>
                  <td className="px-3 py-1.5"><span className="num font-bold">{shekel(u.priceSuperWholesale)}</span></td>
                  {i === 0 && (
                    <>
                      <td rowSpan={p.units.length} className="px-3 py-2 align-top">
                        {p.nearestExpiry ? (
                          <Badge tone={p.expiringSoon ? 'warn' : 'muted'}>
                            {p.expiringSoon && <CalendarClock className="size-4" />}
                            <span className="num">{dateText(p.nearestExpiry)}</span>
                          </Badge>
                        ) : (
                          <span className="text-muted">—</span>
                        )}
                      </td>
                      {isOwner && <td rowSpan={p.units.length} className="px-3 py-2 align-top"><span className="num">{shekel(p.avgCost ?? 0)}</span></td>}
                      {isOwner && <td rowSpan={p.units.length} className="px-3 py-2 align-top"><span className="num font-bold">{shekel(p.stockValue ?? 0)}</span></td>}
                    </>
                  )}
                </tr>
              )),
            )}
          </tbody>
        </table>
        {rows.length === 0 && !products.isLoading && <p className="py-10 text-center text-lg text-muted">لا توجد أصناف مطابقة.</p>}
      </div>
      <p className="text-base text-muted">{rows.length} صنفاً</p>

      {open !== null && <ProductDetailDialog productId={open} onClose={() => setOpen(null)} />}
      {creating && <ProductFormDialog onClose={() => setCreating(false)} onSaved={(id) => { setCreating(false); setOpen(id); }} />}
      {labelsOpen && <ShelfLabelsDialog products={rows} categories={categories.data ?? []} onClose={() => setLabelsOpen(false)} />}
    </div>
  );
}
