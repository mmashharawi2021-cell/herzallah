import { clampUiZoom, stepUiZoom, UI_ZOOM_SLIDER_MAX, UI_ZOOM_SLIDER_MIN } from '@herzallah/shared';
import { Minus, Monitor, Plus, Wand2 } from 'lucide-react';
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { cn } from '@/lib/format';
import { useUiZoom } from '@/lib/ui-zoom';

const MIN = Math.round(UI_ZOOM_SLIDER_MIN * 100);
const MAX = Math.round(UI_ZOOM_SLIDER_MAX * 100);
const pct = (factor: number) => Math.round(factor * 100);

/**
 * «حجم الواجهة» slider (60 % – 120 %, 1 % steps) with «−» / «+» (5 %) and «تلقائي». Desktop only.
 * Dragging previews live (nothing written to disk); releasing saves once.
 *
 * The page shrinks or grows *under the pointer* while dragging, so the native range input would read a moving
 * track (in RTL that even feeds back and runs to the end). The drag is therefore measured in physical pixels
 * (clientX × devicePixelRatio, which follows the zoom) from where it started — the zoom no longer moves the value.
 * The input itself stays for the keyboard (arrows / Home / End) and screen readers.
 */
export function ZoomSlider({ className, autoFocus }: { className?: string; autoFocus?: boolean }) {
  const { supported, state, preview, commit } = useUiZoom();
  const factor = state?.factor ?? 1;
  const isAuto = state?.preference === 'auto';
  const [value, setValue] = useState(() => pct(factor));
  const [error, setError] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const drag = useRef<{ startPhys: number; startValue: number; trackPhys: number; rtl: boolean } | null>(null);
  const keyTimer = useRef<number | undefined>(undefined);
  const latest = useRef(value); // the value shown, read on release (handlers may be a render behind)
  latest.current = value;

  // follow outside changes (header ↔ settings, screen change on auto) unless the owner is dragging right now
  useEffect(() => { if (!drag.current) setValue(pct(factor)); }, [factor]);
  useEffect(() => () => window.clearTimeout(keyTimer.current), []);
  useEffect(() => { if (autoFocus) input.current?.focus(); }, [autoFocus]);
  if (!supported) return null;

  const save = (preference: 'auto' | number) => {
    setError(false);
    commit(preference).then((s) => setValue(pct(s.factor))).catch(() => setError(true));
  };
  const show = (next: number) => {
    if (next === latest.current) return;
    latest.current = next;
    setValue(next);
    preview(next / 100);
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    const el = input.current;
    if (!el || e.button !== 0) return;
    e.preventDefault();
    el.focus();
    const rect = el.getBoundingClientRect();
    const rtl = getComputedStyle(el).direction === 'rtl';
    const dpr = window.devicePixelRatio || 1;
    const frac = Math.min(1, Math.max(0, (rtl ? rect.right - e.clientX : e.clientX - rect.left) / rect.width));
    const start = Math.round(MIN + frac * (MAX - MIN));
    drag.current = { startPhys: e.clientX * dpr, startValue: start, trackPhys: Math.max(1, rect.width * dpr), rtl };
    e.currentTarget.setPointerCapture(e.pointerId);
    show(start);
  };
  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d) return;
    const moved = (e.clientX * (window.devicePixelRatio || 1) - d.startPhys) / d.trackPhys * (MAX - MIN);
    show(Math.round(clampUiZoom((d.startValue + (d.rtl ? -moved : moved)) / 100) * 100));
  };
  const onPointerUp = () => {
    if (!drag.current) return;
    drag.current = null;
    save(latest.current / 100);
  };

  return (
    <div className={cn('space-y-2', className)}>
      <div className="flex items-center justify-between gap-3">
        <span className="font-bold">حجم الواجهة</span>
        <span className="flex items-center gap-2">
          {isAuto && <span className="rounded-full bg-chip-bg px-2 py-0.5 text-sm font-bold text-chip-fg">تلقائي</span>}
          <b className="num text-xl text-primary" aria-live="polite">{value}%</b>
        </span>
      </div>
      <div className="flex items-center gap-2">
        <button type="button" onClick={() => save(stepUiZoom(factor, -1))} disabled={pct(factor) <= MIN}
          className="flex size-10 shrink-0 items-center justify-center rounded-lg border-2 border-border font-bold hover:border-primary hover:text-primary disabled:opacity-40"
          aria-label="تصغير 5%" title="تصغير 5%">
          <Minus className="size-5" aria-hidden />
        </button>
        <div className="relative flex-1 py-2">
          <input
            ref={input} type="range" min={MIN} max={MAX} step={1} value={value}
            aria-label="حجم الواجهة بالنسبة المئوية" aria-valuetext={`${value}%`}
            onChange={(e) => {
              // keyboard only (pointer drags go through the layer below): preview at once, save when keys stop
              show(Number(e.target.value));
              window.clearTimeout(keyTimer.current);
              const next = Number(e.target.value) / 100;
              keyTimer.current = window.setTimeout(() => save(next), 500);
            }}
            className="block h-2 w-full cursor-pointer accent-primary"
          />
          <div aria-hidden className="absolute inset-0 cursor-pointer touch-none"
            onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={onPointerUp} />
        </div>
        <button type="button" onClick={() => save(stepUiZoom(factor, 1))} disabled={pct(factor) >= MAX}
          className="flex size-10 shrink-0 items-center justify-center rounded-lg border-2 border-border font-bold hover:border-primary hover:text-primary disabled:opacity-40"
          aria-label="تكبير 5%" title="تكبير 5%">
          <Plus className="size-5" aria-hidden />
        </button>
      </div>
      <div className="flex items-center justify-between gap-2 text-sm text-muted">
        <span className="num">{MIN}%</span>
        <button type="button" onClick={() => save('auto')} aria-pressed={isAuto}
          className={cn('inline-flex h-9 items-center gap-1.5 rounded-lg border-2 px-3 text-base font-bold',
            isAuto ? 'border-primary bg-primary/10 text-primary' : 'border-border text-ink hover:border-primary hover:text-primary')}>
          <Wand2 className="size-4" aria-hidden /> تلقائي
        </button>
        <span className="num">{MAX}%</span>
      </div>
      {error && <p role="alert" className="font-bold text-danger">تعذر تغيير حجم الواجهة</p>}
    </div>
  );
}

/** Header button: screen icon + the current %, opens the slider over whatever screen is open (POS included). */
export function ZoomMenuButton() {
  const { supported, state } = useUiZoom();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', esc);
    return () => { document.removeEventListener('mousedown', close); document.removeEventListener('keydown', esc); };
  }, [open]);
  if (!supported) return null;

  const label = `حجم الواجهة ${pct(state?.factor ?? 1)}%`;
  return (
    <div ref={ref} className="relative">
      <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} aria-haspopup="dialog" aria-label={label} title={label}
        className="flex h-10 shrink-0 items-center gap-1 whitespace-nowrap rounded-lg px-2 text-base font-bold text-white/90 hover:bg-white/10">
        <Monitor className="size-5" aria-hidden />
        <span className="num text-sm">{pct(state?.factor ?? 1)}%</span>
      </button>
      {open && (
        <div role="dialog" aria-label="حجم الواجهة"
          className="absolute end-0 top-full z-40 mt-2 w-80 rounded-xl border border-border bg-surface p-4 text-ink shadow-xl">
          <ZoomSlider autoFocus />
          <p className="mt-3 text-sm text-muted">يُحفظ لهذا الجهاز فقط ولا يؤثر على الطباعة. صغّر حتى تظهر الشاشة كاملة دون تمرير.</p>
        </div>
      )}
    </div>
  );
}
