import { Monitor } from 'lucide-react';
import { useState } from 'react';
import { ZoomSlider } from '@/components/ZoomControl';
import { Card } from '@/components/ui/card';
import { cn } from '@/lib/format';
import { useUiZoom } from '@/lib/ui-zoom';

type Preference = 'auto' | number;
const CHOICES: { value: Preference; label: string; hint: string }[] = [
  { value: 'auto', label: 'تلقائي (مُستحسن)', hint: 'يناسب حجم الشاشة وتكبير ويندوز' },
  { value: 0.9, label: 'أصغر', hint: '90%' },
  { value: 1, label: 'عادي', hint: '100%' },
  { value: 1.1, label: 'أكبر', hint: '110%' },
];

/**
 * «حجم الواجهة» — desktop only, saved on this computer (not in the shop database). Automatic shrinks the page on
 * small or zoomed screens (e.g. a 1366 × 768 laptop with Windows at 125 %) so everything fits, never below 80 %.
 * The slider (60 % – 120 %) shares its state with the header button (`useUiZoom`): a change in one shows in the other.
 */
export function UiZoomSection() {
  const { supported, state, commit } = useUiZoom();
  const [error, setError] = useState<string>();
  if (!supported) return null;

  const choose = async (preference: Preference) => {
    setError(undefined);
    try { await commit(preference); } catch { setError('تعذر تغيير حجم الواجهة'); }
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
      <div className="mt-4 rounded-xl border-2 border-border p-4">
        <p className="mb-3 text-muted">أو اختر نسبة أدق بشريط السحب (من <span className="num">60%</span> إلى <span className="num">120%</span>). ويفتح الشريط نفسه من زر الشاشة في الشريط العلوي من أي شاشة.</p>
        <ZoomSlider className="max-w-xl" />
      </div>
    </Card>
  );
}
