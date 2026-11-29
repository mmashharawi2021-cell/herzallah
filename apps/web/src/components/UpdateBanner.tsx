import { Download, Loader2, RefreshCw, X } from 'lucide-react';
import { useEffect, useState } from 'react';

function cleanNotes(raw?: string): string {
  if (!raw) return '';
  return raw
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<\/p>/gi, ' ')
    .replace(/<\/li>/gi, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

export function UpdateBanner() {
  const [state, setState] = useState<UpdateState>({ status: 'idle' });
  const [isConnecting, setIsConnecting] = useState(false);
  const [isInstalling, setIsInstalling] = useState(false);
  const [localError, setLocalError] = useState('');
  const [dismissedVersion, setDismissedVersion] = useState<string | null>(null);

  useEffect(() => {
    const updater = window.electronAPI;
    if (!updater) return;
    void updater.getUpdateState().then((s) => {
      setState(s);
      if (s.status === 'downloading') setIsConnecting(false);
    });
    return updater.onUpdateState((s) => {
      setState(s);
      if (s.status === 'downloading' || s.status === 'downloaded') setIsConnecting(false);
    });
  }, []);

  if (!window.electronAPI || state.status === 'idle') return null;
  if (dismissedVersion && dismissedVersion === state.version) return null;

  const handleDownload = async () => {
    setLocalError('');
    setIsConnecting(true);
    try {
      await window.electronAPI!.startUpdateDownload();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'تعذر بدء تحميل التحديث. تحقق من الاتصال بالإنترنت.';
      console.error('autoUpdater download error:', err);
      setLocalError(msg);
      setIsConnecting(false);
    }
  };

  const handleInstall = async () => {
    setLocalError('');
    setIsInstalling(true);
    try {
      await window.electronAPI!.installUpdateNow();
    } catch (reason) {
      const msg = reason instanceof Error ? reason.message : 'تعذر تجهيز التحديث للتثبيت';
      console.error('autoUpdater install error:', reason);
      setLocalError(msg);
      setIsInstalling(false);
    }
  };

  const summaryText = cleanNotes(state.releaseNotes);
  const progressPercent = Math.round(state.percent ?? 0);
  const errorMessage = localError || state.error;

  return (
    <aside
      dir="rtl"
      role="status"
      aria-live="polite"
      className="fixed top-3 inset-x-0 mx-auto z-[100] max-w-xl px-4 pointer-events-none transition-all duration-300 ease-out animate-in fade-in slide-in-from-top-3"
    >
      <div className="pointer-events-auto rounded-[24px] border border-white/40 dark:border-white/10 bg-white/80 dark:bg-slate-900/85 backdrop-blur-2xl shadow-[0_12px_40px_rgba(0,0,0,0.12),0_2px_8px_rgba(0,0,0,0.06)] dark:shadow-[0_16px_50px_rgba(0,0,0,0.6)] p-3.5 sm:px-4 sm:py-3 transition-all">
        <div className="flex items-center justify-between gap-3">
          {/* Right side: Icon + Title & Summary */}
          <div className="flex items-center gap-3 min-w-0 flex-1">
            <div className="size-9 shrink-0 rounded-2xl bg-gradient-to-br from-teal-500 to-emerald-600 flex items-center justify-center text-white shadow-md ring-1 ring-white/30 select-none">
              <span className="font-extrabold text-base leading-none">ح</span>
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2">
                <span className="text-sm font-extrabold tracking-tight text-slate-900 dark:text-white">
                  تحديث جديد متاح
                </span>
                <span className="num text-xs font-bold px-1.5 py-0.5 rounded-full bg-teal-500/10 dark:bg-teal-400/15 text-teal-700 dark:text-teal-300 ring-1 ring-teal-500/20">
                  v{state.version}
                </span>
              </div>
              {summaryText && (
                <p className="text-xs text-slate-500 dark:text-slate-400 line-clamp-1 mt-0.5 font-medium leading-relaxed">
                  {summaryText}
                </p>
              )}
            </div>
          </div>

          {/* Left side: Action Button + Dismiss */}
          <div className="flex items-center gap-2 shrink-0">
            {state.status === 'available' && !isConnecting && (
              <button
                type="button"
                onClick={() => void handleDownload()}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full text-xs font-bold text-white bg-gradient-to-r from-teal-600 to-emerald-600 hover:from-teal-500 hover:to-emerald-500 active:scale-95 shadow-sm transition-all cursor-pointer"
              >
                <Download className="size-3.5" />
                <span>تحديث الآن</span>
              </button>
            )}

            {(state.status === 'downloading' || isConnecting) && (
              <div className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full text-xs font-bold bg-teal-500/10 dark:bg-teal-400/10 text-teal-700 dark:text-teal-300">
                <Loader2 className="size-3.5 animate-spin text-teal-600 dark:text-teal-400" />
                <span>
                  {progressPercent > 0 ? (
                    <>
                      <span className="num font-bold">{progressPercent}%</span> جارٍ التحميل…
                    </>
                  ) : (
                    'جاري الاتصال وبدء التحميل...'
                  )}
                </span>
              </div>
            )}

            {state.status === 'downloaded' && !isConnecting && (
              <button
                type="button"
                disabled={isInstalling}
                onClick={() => void handleInstall()}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full text-xs font-bold text-white bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-500 hover:to-teal-500 active:scale-95 shadow-sm transition-all cursor-pointer"
              >
                {isInstalling ? (
                  <Loader2 className="size-3.5 animate-spin" />
                ) : (
                  <RefreshCw className="size-3.5" />
                )}
                <span>{isInstalling ? 'جارٍ التجهيز…' : 'تثبيت وإعادة التشغيل'}</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => setDismissedVersion(state.version ?? 'current')}
              title="إخفاء"
              className="size-7 rounded-full flex items-center justify-center text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
            >
              <X className="size-4" />
            </button>
          </div>
        </div>

        {/* Slim progress bar during download */}
        {(state.status === 'downloading' || isConnecting) && (
          <div className="mt-2.5 h-1.5 w-full bg-slate-200/80 dark:bg-slate-800 rounded-full overflow-hidden">
            <div
              className="h-full bg-gradient-to-r from-teal-500 to-emerald-500 rounded-full transition-all duration-300 ease-out"
              style={{ width: `${Math.max(4, progressPercent)}%` }}
            />
          </div>
        )}

        {/* Error hint */}
        {errorMessage && (
          <p className="mt-2 text-xs font-semibold text-rose-600 dark:text-rose-400">
            تعذر التحديث: {errorMessage}
          </p>
        )}
      </div>
    </aside>
  );
}
