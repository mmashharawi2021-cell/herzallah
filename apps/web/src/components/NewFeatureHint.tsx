import { Sparkles, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useAuth } from '@/auth/AuthContext';
import { Button } from '@/components/ui/button';
import { isFeatureUnseen, markFeatureSeen } from '@/lib/whats-new';

function useUnseen(featureId: string): [boolean, () => void] {
  const { user } = useAuth();
  const userId = user?.id ?? 0;
  const [unseen, setUnseen] = useState(() => (userId ? isFeatureUnseen(userId, featureId) : false));

  useEffect(() => {
    if (!userId) return setUnseen(false);
    const sync = () => setUnseen(isFeatureUnseen(userId, featureId));
    sync();
    window.addEventListener('herzallah:feature-seen', sync);
    return () => window.removeEventListener('herzallah:feature-seen', sync);
  }, [userId, featureId]);

  const dismiss = () => {
    if (userId) markFeatureSeen(userId, featureId);
    setUnseen(false);
  };

  return [unseen, dismiss];
}

/** شارة «جديد» صغيرة بجانب الأزرار والتبويبات الجديدة، تختفي تلقائياً بعد أول تفاعل. */
export function NewBadge({ featureId }: { featureId: string }) {
  const [unseen] = useUnseen(featureId);
  if (!unseen) return null;
  return (
    <span className="ms-1.5 inline-flex items-center rounded-full bg-warn-bg px-2 py-0.5 text-xs font-extrabold text-warn border border-warn/40">
      جديد
    </span>
  );
}

/** فقاعة/شريط إرشادي يظهر مرة واحدة داخل الشاشة للتعريف بميزة جديدة ويختفي عند الضغط على «فهمت». */
export function FeatureTip({ featureId, title, message }: { featureId: string; title: string; message: string }) {
  const [unseen, dismiss] = useUnseen(featureId);
  if (!unseen) return null;
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-warn/40 bg-warn-bg/80 px-4 py-2.5 text-sm">
      <div className="flex items-start gap-2.5">
        <Sparkles className="mt-0.5 size-5 shrink-0 text-warn" />
        <div>
          <span className="font-extrabold text-primary">{title}: </span>
          <span className="font-semibold text-ink">{message}</span>
        </div>
      </div>
      <div className="flex items-center gap-1.5">
        <Button size="md" variant="outline" onClick={dismiss}>فهمت</Button>
        <button type="button" aria-label="إغلاق" onClick={dismiss} className="rounded-lg p-1 text-muted hover:text-ink">
          <X className="size-4" />
        </button>
      </div>
    </div>
  );
}
