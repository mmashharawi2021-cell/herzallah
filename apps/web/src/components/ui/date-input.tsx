import { useEffect, useRef, useState } from 'react';
import { CalendarDays } from 'lucide-react';
import { isoToDayMonthYear, parseDayMonthYear } from '@herzallah/shared';
import { cn } from '@/lib/format';

/**
 * Date field that always reads and writes day/month/year (3.6). The native `<input type="date">` follows the
 * Windows / Electron locale and showed 12/03/2026 for 3 December on the shop laptop; this one never depends on it.
 * The calendar button still opens the native picker (hidden input) for choosing with the mouse.
 * `value` / `onChange` use ISO "yyyy-mm-dd" ('' = empty), exactly like the native input did.
 */
export function DateInput({
  value, onChange, className, required, 'aria-label': ariaLabel, min, max,
}: {
  value: string;
  onChange: (iso: string) => void;
  className?: string;
  required?: boolean;
  'aria-label'?: string;
  min?: string;
  max?: string;
}) {
  const [text, setText] = useState(() => isoToDayMonthYear(value));
  const [invalid, setInvalid] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const editing = useRef(false);

  // a new value from outside (picker, reset, another field) replaces the text unless the user is typing it
  useEffect(() => {
    if (!editing.current) { setText(isoToDayMonthYear(value)); setInvalid(false); }
  }, [value]);

  const commit = (raw: string) => {
    if (!raw.trim()) { setInvalid(false); if (value !== '') onChange(''); return true; }
    const iso = parseDayMonthYear(raw);
    if (!iso) { setInvalid(true); return false; }
    setInvalid(false);
    if (iso !== value) onChange(iso);
    return true;
  };

  return (
    <div className={cn('relative flex h-12 w-full items-center rounded-xl border-2 bg-surface focus-within:border-primary', invalid ? 'border-danger' : 'border-border', className)}>
      <input
        dir="ltr"
        inputMode="numeric"
        aria-label={ariaLabel}
        aria-invalid={invalid || undefined}
        required={required}
        title="يوم/شهر/سنة"
        placeholder="يوم/شهر/سنة"
        value={text}
        onFocus={() => { editing.current = true; }}
        onChange={(e) => {
          setText(e.target.value);
          // a complete date applies at once (reports refresh while typing); a partial one waits for blur
          const iso = parseDayMonthYear(e.target.value);
          if (iso) { setInvalid(false); if (iso !== value) onChange(iso); }
          else if (!e.target.value.trim()) commit('');
        }}
        onBlur={() => {
          editing.current = false;
          if (commit(text)) setText(isoToDayMonthYear(parseDayMonthYear(text) ?? (text.trim() ? value : '')));
        }}
        onKeyDown={(e) => {
          // forms never submit on Enter (barcode scanners); Enter just confirms the date
          if (e.key === 'Enter') { e.preventDefault(); commit(text); }
        }}
        className="num h-full min-w-0 flex-1 bg-transparent px-3 text-lg font-semibold text-ink outline-none placeholder:text-base placeholder:font-normal placeholder:text-muted/70"
      />
      <button
        type="button"
        tabIndex={-1}
        aria-label="اختيار التاريخ من التقويم"
        title="التقويم"
        onClick={() => { try { picker.current?.showPicker(); } catch { picker.current?.focus(); } }}
        className="flex h-full shrink-0 items-center px-2 text-muted hover:text-primary"
      >
        <CalendarDays className="size-5" />
      </button>
      <input
        ref={picker}
        type="date"
        tabIndex={-1}
        aria-hidden="true"
        min={min}
        max={max}
        value={value}
        onChange={(e) => { editing.current = false; onChange(e.target.value); setText(isoToDayMonthYear(e.target.value)); setInvalid(false); }}
        className="pointer-events-none absolute bottom-0 left-0 h-0 w-0 opacity-0"
      />
    </div>
  );
}
