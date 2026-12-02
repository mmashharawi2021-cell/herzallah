import { Monitor } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Card } from '@/components/ui/card';
import { cn } from '@/lib/format';

type Preference = 'auto' | 0.9 | 1 | 1.1;
const CHOICES: { value: Preference; label: string; hint: string }[] = [
  { value: 'auto', label: 'تلقائي (مُستحسن)', hint: 'يناسب حجم الشاشة وتكبير ويندوز' },
  { value: 0.9, label: 'أصغر', hint: '90%' },
  { value: 1, label: 'عادي', hint: '100%' },
  { value: 1.1, label: 'أكبر', hint: '110%' },
];

/**
 * «حجم الواجهة» — desktop only, saved on this computer (not in the shop database). Automatic shrinks the page on
 * small or zoomed screens (e.g. a 1366 × 768 laptop with Windows at 125 %) so everything fits, never below 80 %.
 */
export function UiZoomSection() {
  const api = window.electronAPI;
  const [state, setState] = useState<{ preference: Preference; factor: number } | null>(null);
  const [error, setError] = useState<string>();
  useEffect(() => { void api?.getUiZoom?.().then(setState).catch(() => undefined); }, [api]);
  if (!api?.getUiZoom || !api.setUiZoom) return null;

  const choose = async (preference: Preference) => {
    setError(undefined);
    try { setState(await api.setUiZoom!(preference)); } catch { setError('تعذر تغيير حجم الواجهة'); }
  };

  return (
    <Card className="p-5">
      <h2 className="mb-2 flex items-center gap-2 text-xl font-extrabold text-primary"><Monitor className="size-6" aria-hidden /> حجم الواجهة على هذا الجهاز</h2>
      <p className="mb-4 text-muted">
        يُحفظ لهذا الحاسوب فقط. الوضع التلقائي يصغّر الواجهة قليلاً على الشاشات الصغيرة حتى تظهر كل الأزرار دون تمرير.
        {state && <> الحجم الحالي: <b className="num">{Math.round(state.factor * 100)}%</b></>}
      </p>
      <div role="radiogroup" aria-label="حجم الواجهة" className="grid gap-2 sm:grid-cols-4">
        {CHOICES.map((c) => {
          const selected = state?.preference === c.value;
          return (
            <button key={String(c.value)} type="button" role="radio" aria-checked={selected} onClick={() => void choose(c.value)}
              className={cn('rounded-xl border-2 px-4 py-3 text-start font-bold transition-colors',
                selected ? 'border-primary bg-primary/10 text-primary' : 'border-border hover:border-primary')}>
              <div className="text-base">{c.label}</div>
              <div className="text-sm font-semibold text-muted">{c.hint}</div>
            </button>
          );
        })}
      </div>
      {error && <p role="alert" className="mt-3 font-bold text-danger">{error}</p>}
    </Card>
  );
}
