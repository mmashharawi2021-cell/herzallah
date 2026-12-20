import { ArrowLeft, Sparkles } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/controls';
import { Dialog, DialogActions } from '@/components/ui/dialog';
import {
  CURRENT_WHATS_NEW_VERSION,
  WHATS_NEW_RELEASES,
  isFeatureUnseen,
  markFeatureSeen,
  markWhatsNewSeen,
  visibleFeaturesForRole,
  type WhatsNewFeature,
} from '@/lib/whats-new';
import type { ScreenKey } from '@/screens/AppShell';

export function WhatsNewDialog({
  open,
  userId,
  role,
  onNavigate,
  onClose,
}: {
  open: boolean;
  userId: number;
  role: 'owner' | 'cashier';
  onNavigate: (s: ScreenKey) => void;
  onClose: () => void;
}) {
  const release = WHATS_NEW_RELEASES[0]!;
  const features = visibleFeaturesForRole(release.features, role);

  const dismissForever = () => {
    markWhatsNewSeen(userId, CURRENT_WHATS_NEW_VERSION);
    onClose();
  };

  const tryFeature = (f: WhatsNewFeature) => {
    markWhatsNewSeen(userId, CURRENT_WHATS_NEW_VERSION);
    markFeatureSeen(userId, f.id);
    onClose();
    onNavigate(f.screen);
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => !o && onClose()}
      title={
        <div className="flex flex-wrap items-center gap-2">
          <Sparkles className="size-6 text-warn" />
          <span>ما الجديد في الإصدار</span>
          <Badge tone="primary">v{release.version}</Badge>
        </div>
      }
      description={`${release.headline} · ${release.date} — (${features.length} ميزات متاحة لحسابك)`}
      className="w-[min(980px,calc(100vw-32px))]"
    >
      <div className="grid gap-3 sm:grid-cols-2">
        {features.map((f) => {
          const isNew = isFeatureUnseen(userId, f.id);
          return (
            <div key={f.id} className="flex flex-col justify-between rounded-xl border border-border bg-canvas/70 p-4">
              <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-base font-extrabold text-primary">{f.title}</span>
                  <div className="flex items-center gap-1.5">
                    <Badge tone="muted">{f.tag}</Badge>
                    {isNew && <Badge tone="warn">جديد</Badge>}
                  </div>
                </div>
                <p className="text-sm leading-relaxed text-ink">{f.summary}</p>
                <div className="rounded-lg bg-surface px-3 py-2 text-xs font-bold text-muted border border-border/70">
                  {f.example}
                </div>
              </div>
              <div className="mt-3 flex justify-end">
                <Button size="md" variant="outline" onClick={() => tryFeature(f)}>
                  {f.screenLabel} <ArrowLeft className="size-4" />
                </Button>
              </div>
            </div>
          );
        })}
      </div>

      <DialogActions>
        <Button size="lg" variant="outline" onClick={onClose}>تذكيري لاحقاً</Button>
        <Button size="lg" data-autofocus="" onClick={dismissForever}>فهمت، لنبدأ العمل</Button>
      </DialogActions>
    </Dialog>
  );
}
