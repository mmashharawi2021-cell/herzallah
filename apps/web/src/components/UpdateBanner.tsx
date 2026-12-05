import { parseReleaseNotes, releaseNotesSummary, type ReleaseNoteBlock } from '@herzallah/shared';
import { AlertTriangle, ArrowLeft, Download, ListChecks, Loader2, RefreshCw, ShieldCheck, X } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogActions } from '@/components/ui/dialog';
import { cn } from '@/lib/format';
import { onOpenUpdateDialog, useUpdateState } from '@/lib/update-state';
import { useAppVersion } from '@/lib/version';

/**
 * Update notification (desktop): a compact pill at the top with «عرض كل المميزات الجديدة», which opens the full
 * update dialog — current → new version, every release note (all versions since the installed one), and the
 * download / progress / install actions kept visible at the bottom on small screens. Settings → «تحديث البرنامج»
 * opens the same dialog. Notes are parsed to text blocks (`parseReleaseNotes`): never rendered as HTML.
 */
export function UpdateBanner() {
  const state = useUpdateState();
  const appVersion = useAppVersion();
  const [isConnecting, setIsConnecting] = useState(false);
  const [isInstalling, setIsInstalling] = useState(false);
  const [localError, setLocalError] = useState('');
  const [dismissedVersion, setDismissedVersion] = useState<string | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const blocks = useMemo(() => parseReleaseNotes(state.releaseNotes), [state.releaseNotes]);

  useEffect(() => { if (state.status === 'downloading' || state.status === 'downloaded') setIsConnecting(false); }, [state.status]);
  useEffect(() => onOpenUpdateDialog(() => setDialogOpen(true)), []);

  if (!window.electronAPI || state.status === 'idle') return null;

  const handleDownload = async () => {
    setLocalError('');
    setIsConnecting(true);
    try {
      await window.electronAPI!.startUpdateDownload();
    } catch (err) {
      console.error('autoUpdater download error:', err);
      setLocalError(err instanceof Error ? err.message : 'تعذر بدء تحميل التحديث. تحقق من الاتصال بالإنترنت.');
      setIsConnecting(false);
    }
  };

  const handleInstall = async () => {
    setLocalError('');
    setIsInstalling(true);
    try {
      await window.electronAPI!.installUpdateNow();
    } catch (reason) {
      console.error('autoUpdater install error:', reason);
      setLocalError(reason instanceof Error ? reason.message : 'تعذر تجهيز التحديث للتثبيت');
      setIsInstalling(false);
    }
  };

  const summary = releaseNotesSummary(blocks);
  const features = blocks.filter((b) => b.kind === 'item').length;
  const downloading = state.status === 'downloading' || isConnecting;
  const progressPercent = Math.round(state.percent ?? 0);
  const errorMessage = localError || state.error;
  const showPill = !dialogOpen && !(dismissedVersion && dismissedVersion === state.version);

  return (
    <>
      {showPill && (
        // under the header (never over the tabs or the logout button); at the very top on the login screen
        <aside dir="rtl" role="status" aria-live="polite" style={{ top: 'calc(var(--header-h, 0px) + 0.75rem)' }}
          className="pointer-events-none fixed inset-x-0 z-[100] mx-auto max-w-2xl px-4">
          <div className="pointer-events-auto rounded-2xl border border-border bg-surface/95 p-3 text-ink shadow-[0_12px_40px_rgba(0,0,0,0.18)]">
            <div className="flex items-start gap-3">
              <div className="flex size-10 shrink-0 select-none items-center justify-center rounded-xl bg-primary text-on-primary">
                <Download className="size-5" aria-hidden />
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-base font-extrabold text-primary">
                    {state.status === 'downloaded' ? 'التحديث جاهز للتثبيت' : 'تحديث جديد متاح'}
                  </span>
                  <span className="num rounded-full bg-chip-bg px-2 py-0.5 text-sm font-bold text-chip-fg">v{state.version}</span>
                  {features > 0 && <span className="text-sm font-semibold text-muted"><span className="num">{features}</span> ميزة وتحسين</span>}
                </div>
                {summary && <p className="mt-0.5 line-clamp-1 text-sm text-muted" title={summary}>{summary}</p>}
              </div>
              <button type="button" onClick={() => setDismissedVersion(state.version ?? 'current')} title="إخفاء" aria-label="إخفاء إشعار التحديث"
                className="flex size-8 shrink-0 items-center justify-center rounded-full text-muted hover:bg-ink/5 hover:text-ink">
                <X className="size-4" />
              </button>
            </div>
            <div className="mt-2.5 flex flex-wrap items-center gap-2">
              <Button size="md" className="h-10" onClick={() => setDialogOpen(true)}>
                <ListChecks className="size-5" aria-hidden /> عرض كل المميزات الجديدة
              </Button>
              {state.status === 'available' && !isConnecting && (
                <Button size="md" variant="outline" className="h-10" onClick={() => void handleDownload()}>
                  <Download className="size-4" aria-hidden /> تنزيل التحديث
                </Button>
              )}
              {downloading && <Progress percent={progressPercent} className="min-w-[12rem] flex-1" />}
              {state.status === 'downloaded' && !isConnecting && (
                <Button size="md" variant="outline" className="h-10" disabled={isInstalling} onClick={() => void handleInstall()}>
                  {isInstalling ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <RefreshCw className="size-4" aria-hidden />}
                  {isInstalling ? 'جارٍ التجهيز…' : 'تثبيت وإعادة التشغيل'}
                </Button>
              )}
            </div>
            {errorMessage && <p className="mt-2 text-sm font-semibold text-danger">تعذر التحديث: {errorMessage}</p>}
          </div>
        </aside>
      )}

      <Dialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        title={<>تحديث جديد متاح — الإصدار <span className="num">v{state.version}</span></>}
        description={state.status === 'downloaded' ? 'تم تنزيل التحديث وهو جاهز للتثبيت.' : 'اقرأ ما الجديد، ثم نزّل التحديث متى شئت.'}
        className="w-[min(760px,calc(100vw-32px))]"
      >
        <div className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border border-border bg-canvas px-4 py-3">
          <span className="text-muted">الإصدار الحالي</span>
          <b className="num text-lg">v{state.currentVersion ?? appVersion}</b>
          <ArrowLeft className="size-5 text-muted" aria-label="إلى" />
          <span className="text-muted">الإصدار الجديد</span>
          <b className="num text-lg text-primary">v{state.version}</b>
        </div>

        <h3 className="mb-2 flex items-center gap-2 text-lg font-extrabold">
          <ListChecks className="size-5 text-primary" aria-hidden /> المميزات والتحسينات
          {features > 0 && <span className="text-base font-semibold text-muted">(<span className="num">{features}</span>)</span>}
        </h3>
        <ReleaseNotesView blocks={blocks} />

        <p className="mt-4 flex items-start gap-2 rounded-xl bg-warn-bg px-3 py-2 font-semibold text-warn">
          <ShieldCheck className="mt-0.5 size-5 shrink-0" aria-hidden />
          قبل التثبيت يُنشئ البرنامج نسخة أمان كاملة من بياناتك تلقائياً، ثم يُغلق ويُعاد تشغيله. لا تُطفئ الجهاز أثناء التثبيت.
        </p>
        {errorMessage && <p role="alert" className="mt-3 font-bold text-danger">تعذر التحديث: {errorMessage}</p>}

        <DialogActions className="flex flex-wrap items-center gap-2">
          {state.status === 'available' && !isConnecting && (
            <Button size="lg" data-autofocus onClick={() => void handleDownload()}>
              <Download className="size-5" aria-hidden /> تنزيل التحديث
            </Button>
          )}
          {downloading && <Progress percent={progressPercent} className="min-w-[14rem] flex-1" large />}
          {state.status === 'downloaded' && !isConnecting && (
            <Button size="lg" data-autofocus disabled={isInstalling} onClick={() => void handleInstall()}>
              {isInstalling ? <Loader2 className="size-5 animate-spin" aria-hidden /> : <RefreshCw className="size-5" aria-hidden />}
              {isInstalling ? 'جارٍ التجهيز…' : 'التثبيت الآن وإعادة التشغيل'}
            </Button>
          )}
          <Button size="lg" variant="outline" className="ms-auto" onClick={() => setDialogOpen(false)}>لاحقاً</Button>
        </DialogActions>
      </Dialog>
    </>
  );
}

function Progress({ percent, className, large }: { percent: number; className?: string; large?: boolean }) {
  return (
    <div className={cn('flex items-center gap-2', className)} role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} aria-label="تحميل التحديث">
      <Loader2 className={cn('shrink-0 animate-spin text-primary', large ? 'size-5' : 'size-4')} aria-hidden />
      <div className="flex-1">
        <div className={cn('mb-1 font-bold', large ? 'text-base' : 'text-sm')}>
          {percent > 0 ? <>جارٍ التحميل… <span className="num">{percent}%</span></> : 'جارٍ الاتصال وبدء التحميل…'}
        </div>
        <div className={cn('w-full overflow-hidden rounded-full bg-ink/10', large ? 'h-2.5' : 'h-1.5')}>
          <div className="h-full rounded-full bg-primary transition-all duration-300 ease-out" style={{ width: `${Math.max(4, percent)}%` }} />
        </div>
      </div>
    </div>
  );
}

/** Every note, as text (headings, bullets with nesting, paragraphs); security / backup / warning lines in amber. */
export function ReleaseNotesView({ blocks }: { blocks: readonly ReleaseNoteBlock[] }) {
  if (!blocks.length) return <p className="text-muted">لا توجد ملاحظات منشورة لهذا الإصدار.</p>;
  return (
    <div className="space-y-1.5 text-base leading-relaxed [overflow-wrap:anywhere]">
      {blocks.map((b, i) => {
        if (b.kind === 'version') {
          return (
            <h4 key={i} className={cn('rounded-lg bg-chip-bg px-3 py-1.5 text-lg font-extrabold text-chip-fg', i > 0 && 'mt-4')}>
              الإصدار <span className="num">v{b.text}</span>
            </h4>
          );
        }
        const alert = b.alert ? 'rounded-lg bg-warn-bg px-2 py-1 font-bold text-warn' : '';
        // no second warning sign when the line already starts with one (⚠️ / ❗)
        const icon = b.alert && !/^[⚠❗]/u.test(b.text) ? <AlertTriangle className="mt-1 size-4 shrink-0" aria-label="تنبيه" /> : null;
        if (b.kind === 'heading') {
          return (
            <div key={i} role="heading" aria-level={b.level + 3}
              className={cn('flex items-start gap-1.5 pt-2 font-extrabold', b.level === 1 ? 'text-xl text-primary' : b.level === 2 ? 'text-lg text-primary' : 'text-base', alert)}>
              {icon}{b.text}
            </div>
          );
        }
        if (b.kind === 'item') {
          return (
            <div key={i} className={cn('flex items-start gap-2', alert)} style={{ marginInlineStart: `${b.depth * 1.25}rem` }}>
              {icon ?? <span className="mt-2.5 size-1.5 shrink-0 rounded-full bg-primary" aria-hidden />}
              <span>{b.text}</span>
            </div>
          );
        }
        return <p key={i} className={cn('flex items-start gap-1.5', alert)}>{icon}{b.text}</p>;
      })}
    </div>
  );
}
