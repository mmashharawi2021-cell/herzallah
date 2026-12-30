import { matchesAll, normalizeArabic } from '@herzallah/shared';
import { Check, ChevronDown, Search, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { cn } from '@/lib/format';

export interface SearchableOption {
  value: string;
  label: string;
  /** Optional secondary info (e.g. balance, phone, code) displayed next to the label and also searchable. */
  sublabel?: string;
  /** Extra search keywords (e.g. phone number, code) not shown in the label. */
  keywords?: string;
}

export function SearchableSelect({
  value,
  onChange,
  options,
  placeholder = '— اختر —',
  searchPlaceholder = 'ابحث بالاسم أو الهاتف…',
  emptyText = 'لا توجد نتائج مطابقة',
  disabled = false,
  clearable = true,
  className,
}: {
  value: string;
  onChange: (value: string) => void;
  options: SearchableOption[];
  placeholder?: string;
  searchPlaceholder?: string;
  emptyText?: string;
  disabled?: boolean;
  clearable?: boolean;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [activeIdx, setActiveIdx] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const selected = useMemo(() => options.find((o) => o.value === value) ?? null, [options, value]);

  const filtered = useMemo(() => {
    const query = q.trim();
    if (!query) return options;
    return options.filter((o) => {
      const hay = normalizeArabic(`${o.label} ${o.sublabel ?? ''} ${o.keywords ?? ''}`);
      return matchesAll(hay, query);
    });
  }, [options, q]);

  useEffect(() => {
    setActiveIdx(0);
  }, [q, open]);

  useEffect(() => {
    if (!open) return;
    const id = requestAnimationFrame(() => inputRef.current?.focus());
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => {
      cancelAnimationFrame(id);
      document.removeEventListener('mousedown', onDown);
    };
  }, [open]);

  const pick = (val: string) => {
    onChange(val);
    setOpen(false);
    setQ('');
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      e.stopPropagation();
      setActiveIdx((i) => Math.min(filtered.length - 1, i + 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      e.stopPropagation();
      setActiveIdx((i) => Math.max(0, i - 1));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      const item = filtered[activeIdx];
      if (item) pick(item.value);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
    }
  };

  return (
    <div ref={rootRef} className={cn('relative', className)}>
      <button
        type="button"
        disabled={disabled}
        onClick={() => { if (!disabled) setOpen((o) => !o); }}
        className={cn(
          'flex h-12 w-full items-center justify-between gap-2 rounded-xl border-2 border-border bg-surface px-3 text-start text-base font-semibold transition-colors outline-none',
          open && 'border-primary',
          disabled && 'cursor-not-allowed opacity-60',
        )}
      >
        <span className={cn('min-w-0 flex-1 truncate', !selected && 'text-muted')}>
          {selected ? (
            <>
              <span>{selected.label}</span>
              {selected.sublabel && <span className="ms-2 text-sm font-normal text-muted">({selected.sublabel})</span>}
            </>
          ) : placeholder}
        </span>
        <span className="flex shrink-0 items-center gap-1 text-muted">
          {clearable && selected && !disabled && (
            <span
              role="button"
              tabIndex={-1}
              aria-label="مسح الاختيار"
              onClick={(e) => { e.stopPropagation(); onChange(''); }}
              className="rounded p-0.5 hover:bg-canvas hover:text-danger"
            >
              <X className="size-4" />
            </span>
          )}
          <ChevronDown className={cn('size-5 transition-transform', open && 'rotate-180')} />
        </span>
      </button>

      {open && (
        <div className="absolute inset-x-0 top-full z-50 mt-1 overflow-hidden rounded-xl border-2 border-primary/40 bg-surface shadow-2xl">
          <div className="relative border-b border-border bg-canvas/60 p-2">
            <Search className="pointer-events-none absolute start-4 top-1/2 size-4 -translate-y-1/2 text-muted" />
            <input
              ref={inputRef}
              type="text"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              onKeyDown={onKeyDown}
              placeholder={searchPlaceholder}
              className="h-10 w-full rounded-lg border border-border bg-surface pe-8 ps-9 text-base font-semibold text-ink outline-none focus:border-primary"
            />
            {q && (
              <button
                type="button"
                aria-label="مسح البحث"
                onClick={() => { setQ(''); inputRef.current?.focus(); }}
                className="absolute end-4 top-1/2 -translate-y-1/2 text-muted hover:text-ink"
              >
                <X className="size-4" />
              </button>
            )}
          </div>
          <div ref={listRef} className="max-h-64 overflow-y-auto py-1">
            {filtered.length === 0 ? (
              <div className="px-4 py-4 text-center text-sm font-semibold text-muted">{emptyText}</div>
            ) : (
              filtered.map((o, idx) => {
                const isSelected = o.value === value;
                const isActive = idx === activeIdx;
                return (
                  <button
                    key={o.value}
                    type="button"
                    onMouseEnter={() => setActiveIdx(idx)}
                    onClick={() => pick(o.value)}
                    className={cn(
                      'flex w-full items-center justify-between gap-2 px-3.5 py-2.5 text-start text-base transition-colors',
                      isActive ? 'bg-warn-bg text-ink' : 'hover:bg-canvas',
                      isSelected && 'font-extrabold text-primary',
                    )}
                  >
                    <span className="min-w-0 flex-1 truncate">
                      <span>{o.label}</span>
                      {o.sublabel && <span className="ms-2 text-sm font-normal text-muted">({o.sublabel})</span>}
                    </span>
                    {isSelected && <Check className="size-4 shrink-0 text-primary" />}
                  </button>
                );
              })
            )}
          </div>
        </div>
      )}
    </div>
  );
}
