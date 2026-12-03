import { Delete, LogIn } from 'lucide-react';
import { useEffect, useState } from 'react';
import { toAsciiDigits } from '@herzallah/shared';
import { cn } from '@/lib/format';
import { Button } from './ui/button';

/**
 * Large PIN pad usable with mouse/touch or the keyboard (digits, Arabic-Indic digits, Backspace, Enter).
 * Digits are masked. `onSubmit` receives the PIN.
 */
export function PinPad({
  onSubmit, busy, submitLabel = 'دخول', maxLength = 8, autoFocusKeys = true,
}: {
  onSubmit: (pin: string) => void;
  busy?: boolean;
  submitLabel?: string;
  maxLength?: number;
  autoFocusKeys?: boolean;
}) {
  const [pin, setPin] = useState('');

  const press = (d: string) => setPin((p) => (p.length < maxLength ? p + d : p));
  const submit = () => {
    if (pin.length >= 4 && !busy) {
      onSubmit(pin);
      setPin('');
    }
  };

  useEffect(() => {
    if (!autoFocusKeys) return;
    const onKey = (e: KeyboardEvent) => {
      const k = toAsciiDigits(e.key);
      if (/^\d$/.test(k)) press(k);
      else if (e.key === 'Backspace') setPin((p) => p.slice(0, -1));
      else if (e.key === 'Enter') submit();
      else return;
      e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  return (
    <div className="mx-auto w-full max-w-xs">
      <div className="mb-5 flex h-16 items-center justify-center gap-3 rounded-2xl border-2 border-border bg-canvas short:mb-2 short:h-11" aria-label="رمز PIN" aria-live="polite">
        {Array.from({ length: Math.max(4, pin.length) }).map((_, i) => (
          <span key={i} className={cn('size-4 rounded-full', i < pin.length ? 'bg-primary' : 'bg-border')} />
        ))}
      </div>
      {/* short screens (1093 × 544): 48 px keys instead of 64, so the submit key stays on screen */}
      <div className="grid grid-cols-3 gap-3 short:gap-2" dir="ltr">
        {['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((d) => (
          <Button key={d} type="button" variant="outline" size="xl" className="text-2xl short:h-12" onClick={() => press(d)}>{d}</Button>
        ))}
        <Button type="button" variant="outline" size="xl" className="short:h-12" aria-label="مسح" onClick={() => setPin((p) => p.slice(0, -1))}>
          <Delete className="size-7" />
        </Button>
        <Button type="button" variant="outline" size="xl" className="text-2xl short:h-12" onClick={() => press('0')}>0</Button>
        <Button type="button" size="xl" className="short:h-12" aria-label={submitLabel} disabled={pin.length < 4 || busy} onClick={submit}>
          <LogIn className="size-7 -scale-x-100" />
        </Button>
      </div>
    </div>
  );
}
