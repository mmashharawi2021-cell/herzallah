import { ChevronDown, type LucideIcon } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { cn } from '@/lib/format';

export interface NavItem<K extends string> { key: K; label: string; icon: LucideIcon }

const GAP = 2; // px, matches gap-0.5

/**
 * Responsive "priority+" tab bar (like a Bootstrap navbar that never clips): every tab is measured, as many as fit
 * are shown in full, and the rest move into an «المزيد» dropdown. No horizontal scrolling, no cut-off labels, at
 * any window width or shop/user name length. The active tab, if it is in the dropdown, highlights the button.
 */
export function HeaderNav<K extends string>({ items, active, onNavigate }: { items: readonly NavItem<K>[]; active: K; onNavigate: (k: K) => void }) {
  const boxRef = useRef<HTMLDivElement>(null);
  const measureRef = useRef<HTMLDivElement>(null);
  const moreRef = useRef<HTMLDivElement>(null);
  const [fit, setFit] = useState(items.length);
  const [open, setOpen] = useState(false);

  const compute = useCallback(() => {
    const box = boxRef.current;
    const measure = measureRef.current;
    if (!box || !measure) return;
    const nodes = [...measure.children] as HTMLElement[];
    const moreWidth = nodes.at(-1)!.getBoundingClientRect().width;
    const widths = nodes.slice(0, -1).map((n) => n.getBoundingClientRect().width);
    const available = box.clientWidth;
    let used = 0;
    let count = 0;
    for (let i = 0; i < widths.length; i++) {
      const rest = widths.length - (i + 1);
      const need = used + widths[i]! + (count > 0 ? GAP : 0) + (rest > 0 ? GAP + moreWidth : 0);
      if (need > available) break;
      used += widths[i]! + (count > 0 ? GAP : 0);
      count = i + 1;
    }
    setFit(count);
  }, []);

  useLayoutEffect(() => { compute(); }, [compute, items]);
  useEffect(() => {
    const ro = new ResizeObserver(() => compute());
    if (boxRef.current) ro.observe(boxRef.current);
    void document.fonts?.ready.then(() => compute()); // Cairo loads after the first paint
    return () => ro.disconnect();
  }, [compute]);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => { if (!moreRef.current?.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', esc);
    return () => { document.removeEventListener('mousedown', close); document.removeEventListener('keydown', esc); };
  }, [open]);
  useEffect(() => { if (fit >= items.length) setOpen(false); }, [fit, items.length]);

  const shown = items.slice(0, fit);
  const hidden = items.slice(fit);
  const activeHidden = hidden.some((n) => n.key === active);
  const tab = (n: NavItem<K>) => (
    <button
      key={n.key}
      type="button"
      onClick={() => onNavigate(n.key)}
      aria-current={n.key === active ? 'page' : undefined}
      className={cn(
        // compact below 1800 px (all 9 tabs fit from 1280 px); icons and the larger size come back on wide screens
        'flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg px-2 py-2 text-sm font-bold min-[1800px]:px-2.5 min-[1800px]:text-[15px]',
        n.key === active ? 'bg-white text-bar' : 'text-white/90 hover:bg-white/10',
      )}
    >
      <n.icon className="hidden size-[18px] shrink-0 min-[1800px]:block" aria-hidden />
      {n.label}
    </button>
  );
  const moreButton = (props: { onClick?: () => void; measuring?: boolean }) => (
    <button
      type="button"
      onClick={props.onClick}
      aria-haspopup="menu"
      aria-expanded={props.measuring ? undefined : open}
      tabIndex={props.measuring ? -1 : undefined}
      className={cn(
        'flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg px-2 py-2 text-sm font-bold min-[1800px]:px-2.5 min-[1800px]:text-[15px]',
        !props.measuring && activeHidden ? 'bg-white text-bar' : 'text-white/90 hover:bg-white/10',
      )}
    >
      المزيد <ChevronDown className={cn('size-4 transition-transform', open && !props.measuring && 'rotate-180')} aria-hidden />
    </button>
  );

  return (
    <nav aria-label="التنقل الرئيسي" ref={boxRef} className="relative flex min-w-0 flex-1 items-center gap-0.5">
      <div className="flex min-w-0 items-center gap-0.5 overflow-hidden">{shown.map(tab)}</div>
      {hidden.length > 0 && (
        <div ref={moreRef} className="relative shrink-0">
          {moreButton({ onClick: () => setOpen((o) => !o) })}
          {open && (
            <div role="menu" className="absolute end-0 top-full z-50 mt-2 min-w-52 rounded-xl border border-border bg-surface p-1.5 text-ink shadow-xl">
              {hidden.map((n) => (
                <button
                  key={n.key}
                  type="button"
                  role="menuitem"
                  onClick={() => { setOpen(false); onNavigate(n.key); }}
                  aria-current={n.key === active ? 'page' : undefined}
                  className={cn(
                    'flex w-full items-center gap-2 rounded-lg px-3 py-2.5 text-start text-base font-bold',
                    n.key === active ? 'bg-primary text-on-primary' : 'hover:bg-primary/10 hover:text-primary',
                  )}
                >
                  <n.icon className="size-5 shrink-0" aria-hidden /> {n.label}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
      {/* invisible copy at natural width: the real widths of every tab and of «المزيد» */}
      <div aria-hidden className="pointer-events-none invisible absolute h-0 w-0 overflow-hidden">
        <div ref={measureRef} className="flex w-max gap-0.5">
          {items.map((n) => <span key={n.key} className="flex">{tab(n)}</span>)}
          <span className="flex">{moreButton({ measuring: true })}</span>
        </div>
      </div>
    </nav>
  );
}
