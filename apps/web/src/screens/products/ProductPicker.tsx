import { useQuery } from '@tanstack/react-query';
import { Search } from 'lucide-react';
import { useState } from 'react';
import { Input } from '@/components/ui/field';
import { api } from '@/lib/api';
import { cn } from '@/lib/format';
import type { ProductRow } from '@/lib/types';

/**
 * Search box for picking a product by name / code / barcode (tokenized server search).
 * A scanner's exact barcode + Enter picks the single match directly.
 */
export function ProductPicker({ onPick, placeholder = 'ابحث بالاسم أو الكود أو امسح الباركود…', autoFocus }: { onPick: (p: ProductRow) => void; placeholder?: string; autoFocus?: boolean }) {
  const [q, setQ] = useState('');
  const [active, setActive] = useState(0);
  const results = useQuery({
    queryKey: ['products', 'picker', q],
    queryFn: () => api<ProductRow[]>(`/api/products?q=${encodeURIComponent(q)}`),
    enabled: q.trim().length > 0,
  });
  const list = (results.data ?? []).slice(0, 8);
  const pick = (p: ProductRow) => {
    onPick(p);
    setQ('');
    setActive(0);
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
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') setActive((a) => Math.min(a + 1, list.length - 1));
          else if (e.key === 'ArrowUp') setActive((a) => Math.max(a - 1, 0));
          else if (e.key === 'Enter') {
            e.preventDefault();
            if (list[active]) pick(list[active]);
          } else if (e.key === 'Escape') setQ('');
          else return;
          e.preventDefault();
        }}
      />
      {q.trim() && (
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
