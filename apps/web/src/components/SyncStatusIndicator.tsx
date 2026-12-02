import { useQuery, useQueryClient } from '@tanstack/react-query';
import { CloudCheck, CloudOff, HardDrive, RefreshCw } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { api } from '@/lib/api';
import { cn, dateText, timeText } from '@/lib/format';
import type { SyncStatusView } from '@/lib/types';

/** sessionStorage hand-off: the Settings screen opens on this tab once (owner's «الاستعادة السحابية» link). */
export const SETTINGS_TAB_KEY = 'herzallah.settings.tab';

const LOOK: Record<SyncStatusView['status'], { label: string; icon: typeof CloudCheck; tone: string }> = {
  synced: { label: 'تم الحفظ', icon: CloudCheck, tone: 'text-emerald-300' },
  syncing: { label: 'جاري الحفظ...', icon: RefreshCw, tone: 'text-white' },
  local_only: { label: 'محفوظ محلياً', icon: HardDrive, tone: 'text-amber-300' },
  unconfigured: { label: 'محفوظ محلياً', icon: CloudOff, tone: 'text-amber-300' },
};

function when(ms: number | null) {
  if (!ms) return '—';
  const d = new Date(ms);
  const iso = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  return `${dateText(iso)} ${timeText(ms)}`;
}

/**
 * Header badge for the automatic backup: synced (cloud ✓) / syncing (spinning) / saved locally (amber, waiting for the
 * internet or the cloud settings). Click → details, «مزامنة الآن», and for the owner a link to the cloud restore.
 */
export function SyncStatusIndicator({ isOwner, onOpenRestore }: { isOwner: boolean; onOpenRestore: () => void }) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [online, setOnline] = useState(() => (typeof navigator === 'undefined' ? true : navigator.onLine));
  const ref = useRef<HTMLDivElement>(null);
  const q = useQuery({
    queryKey: ['sync-status'],
    queryFn: () => api<SyncStatusView>('/api/backup/sync-status'),
    // fast while something is pending, slow when everything is in the cloud
    refetchInterval: (query) => (query.state.data?.status === 'synced' || query.state.data?.status === 'unconfigured' ? 10_000 : 2_000),
    refetchIntervalInBackground: true,
  });
  const syncNow = async () => {
    try {
      qc.setQueryData(['sync-status'], await api<SyncStatusView>('/api/backup/sync-now', { body: {} }));
    } catch { /* the icon keeps showing «محفوظ محلياً»; never a blocking error */ }
    void qc.invalidateQueries({ queryKey: ['sync-status'] });
  };

  useEffect(() => {
    const up = () => { setOnline(true); void syncNow(); }; // back online: send what is pending right away
    const down = () => setOnline(false);
    window.addEventListener('online', up);
    window.addEventListener('offline', down);
    return () => { window.removeEventListener('online', up); window.removeEventListener('offline', down); };
  }, []);

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', esc);
    return () => { document.removeEventListener('mousedown', close); document.removeEventListener('keydown', esc); };
  }, [open]);

  const data = q.data;
  const look = LOOK[data?.status ?? 'local_only'];
  const Icon = look.icon;
  const detail = !data ? 'جارٍ قراءة حالة الحفظ…'
    : data.status === 'synced' ? 'كل التغييرات محفوظة على الجهاز وعلى السحابة.'
      : data.status === 'syncing' ? 'جاري رفع آخر نسخة مشفرة في الخلفية. يمكنك متابعة العمل.'
        : data.status === 'unconfigured' ? 'البيانات محفوظة بأمان على الجهاز. النسخ السحابي غير مُعدّ بعد.'
          : 'البيانات محفوظة بأمان على الجهاز، وستُرفع إلى السحابة تلقائياً عند توفر الإنترنت.';

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        aria-label={`حالة الحفظ: ${look.label}`}
        title={look.label}
        className="flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg px-2 py-1.5 text-base font-bold text-white/90 hover:bg-white/10"
      >
        <Icon className={cn('size-5', look.tone, data?.status === 'syncing' && 'animate-spin')} aria-hidden />
        {/* the short label only on wide screens; the coloured icon + tooltip + popover always */}
        <span className="hidden min-[1800px]:inline">{look.label}</span>
      </button>
      {open && (
        <div role="dialog" aria-label="حالة الحفظ والنسخ السحابي"
          className="absolute end-0 top-full z-40 mt-2 w-80 rounded-xl border border-border bg-surface p-4 text-ink shadow-xl">
          <div className="mb-2 flex items-center gap-2 text-lg font-extrabold">
            <Icon className={cn('size-5', data?.status === 'synced' ? 'text-pay' : data?.status === 'syncing' ? 'text-primary animate-spin' : 'text-warn')} aria-hidden />
            {look.label}
          </div>
          <p className="mb-3 text-base text-muted">{detail}</p>
          <dl className="mb-3 space-y-1 text-base">
            <div className="flex justify-between gap-3"><dt className="text-muted">آخر حفظ سحابي</dt><dd><span className="num">{when(data?.lastCloudAt ?? null)}</span></dd></div>
            <div className="flex justify-between gap-3"><dt className="text-muted">آخر تغيير محلي</dt><dd><span className="num">{when(data?.lastLocalAt ?? null)}</span></dd></div>
            <div className="flex justify-between gap-3"><dt className="text-muted">الاتصال</dt><dd className={online ? 'font-bold' : 'font-bold text-warn'}>{online ? 'متصل' : 'غير متصل بالإنترنت'}</dd></div>
          </dl>
          {isOwner && data?.lastError && <p role="status" className="mb-3 rounded-lg bg-warn-bg px-3 py-2 text-sm font-bold text-warn">{data.lastError}</p>}
          <div className="flex flex-wrap gap-2">
            <button type="button" onClick={() => void syncNow()} disabled={data?.status === 'unconfigured' || data?.status === 'syncing'}
              className="flex h-10 items-center gap-1.5 rounded-lg border-2 border-border px-3 font-bold hover:border-primary hover:text-primary disabled:opacity-50">
              <RefreshCw className="size-4" aria-hidden /> مزامنة الآن
            </button>
            {isOwner && (
              <button type="button" onClick={() => { setOpen(false); onOpenRestore(); }}
                className="flex h-10 items-center rounded-lg px-3 font-bold text-primary underline underline-offset-4">
                الاستعادة السحابية
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
