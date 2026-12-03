import { toAsciiDigits } from '@herzallah/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Search } from 'lucide-react';
import { useState } from 'react';
import { Input } from '@/components/ui/field';
import { api, ApiError } from '@/lib/api';
import { cn } from '@/lib/format';
import type { ProductRow } from '@/lib/types';

/**
 * Search box for picking a product by name / code / barcode (tokenized server search).
 * A scanner sends the barcode + Enter within milliseconds, before the search answers: Enter then resolves the exact
 * barcode directly (Arabic / Persian digits accepted) and passes the scanned unit; otherwise it waits for the search.
 */
export function ProductPicker({ onPick, placeholder = 'ابحث بالاسم أو الكود أو امسح الباركود…', autoFocus }: { onPick: (p: ProductRow, scannedUnitId?: number) => void; placeholder?: string; autoFocus?: boolean }) {
  const qc = useQueryClient();
  const [q, setQ] = useState('');
  const [active, setActive] = useState(0);
  const [missing, setMissing] = useState<string>();
  const search = (text: string) => ({
    queryKey: ['products', 'picker', text] as const,
    queryFn: () => api<ProductRow[]>(`/api/products?q=${encodeURIComponent(text)}`),
  });
  const results = useQuery({ ...search(q), enabled: q.trim().length > 0 });
  const list = (results.data ?? []).slice(0, 8);
  const pick = (p: ProductRow, unitId?: number) => {
    onPick(p, unitId);
    setQ('');
    setActive(0);
    setMissing(undefined);
  };
  const enter = async (text: string, index: number) => {
    const code = toAsciiDigits(text).trim();
    if (!code) return;
    // the visible list belongs to this very text: the user chose with the arrows
    if (results.data && !results.isFetching && list[index]) return pick(list[index]!);
    if (!/\s/.test(code) && code.length >= 3) {
      try {
        const hit = await api<{ unitId: number; product: ProductRow }>(`/api/products/by-barcode/${encodeURIComponent(code)}`);
        return pick(hit.product, hit.unitId);
      } catch (e) {
        if (!(e instanceof ApiError) || e.code !== 'barcode.not_found') throw e;
      }
    }
    const rows = (await qc.fetchQuery(search(text))).slice(0, 8);
    if (rows[index] ?? rows[0]) pick((rows[index] ?? rows[0])!);
    else setMissing(`لا يوجد صنف مطابق: ${text}`);
  };

  return (
    <div className="relative">
      <Search className="pointer-events-none absolute start-3 top-1/2 size-5 -translate-y-1/2 text-muted" />
      <Input
        autoFocus={autoFocus}
        className="ps-10"
        placeholder={placeholder}
        value={q}
        onChange={(e) => {
          setQ(e.target.value);
          setActive(0);
          setMissing(undefined);
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') setActive((a) => Math.min(a + 1, list.length - 1));
          else if (e.key === 'ArrowUp') setActive((a) => Math.max(a - 1, 0));
          else if (e.key === 'Enter') {
            e.preventDefault();
            void enter(q, active).catch(() => setMissing('تعذر البحث، حاول مرة أخرى'));
          } else if (e.key === 'Escape') setQ('');
          else return;
          e.preventDefault();
        }}
      />
      {missing && <div role="alert" className="mt-1 font-bold text-danger">{missing}</div>}
      {q.trim() && !missing && (
        <div className="absolute inset-x-0 top-full z-20 mt-1 max-h-80 overflow-y-auto rounded-xl border border-border bg-surface shadow-xl">
          {results.isFetching && list.length === 0 && <div className="p-3 text-muted">جارٍ البحث…</div>}
          {!results.isFetching && list.length === 0 && <div className="p-3 text-muted">لا توجد نتائج</div>}
          {list.map((p, i) => (
            <button
              key={p.id}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => pick(p)}
              className={cn('flex w-full items-center justify-between gap-3 px-4 py-2.5 text-start', i === active ? 'bg-warn-bg' : 'hover:bg-canvas')}
            >
              <span>
                <span className="font-bold">{p.name}</span> <span className="text-sm text-muted">#{p.code}</span>
              </span>
              <span className="text-sm text-muted">{p.qtyText}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
