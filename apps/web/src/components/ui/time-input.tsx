import { Clock } from 'lucide-react';
import { toAsciiDigits } from '@herzallah/shared';
import { cn } from '@/lib/format';

export function nowHHMM(): string {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/**
 * Simple HH:mm time input (24-hour, Western/Arabic-Indic digits) paired with DateInput (plan v1.6.0 #13).
 */
export function TimeInput({
  value,
  onChange,
  className,
  'aria-label': ariaLabel,
}: {
  value: string;
  onChange: (hhmm: string) => void;
  className?: string;
  'aria-label'?: string;
}) {
  const valid = !value.trim() || /^([01]\d|2[0-3]):[0-5]\d$/.test(value.trim());
  return (
    <div className={cn('relative flex h-12 w-32 items-center rounded-xl border-2 bg-surface focus-within:border-primary', valid ? 'border-border' : 'border-danger', className)}>
      <input
        dir="ltr"
        inputMode="numeric"
        aria-label={ariaLabel ?? 'الوقت'}
        title="الساعة:الدقيقة (HH:mm)"
        placeholder="HH:mm"
        maxLength={5}
        value={value}
        onChange={(e) => onChange(toAsciiDigits(e.target.value))}
        className="num h-full min-w-0 flex-1 bg-transparent px-3 text-lg font-semibold text-ink outline-none"
      />
      <Clock className="me-2.5 size-4 shrink-0 text-muted" />
    </div>
  );
}
