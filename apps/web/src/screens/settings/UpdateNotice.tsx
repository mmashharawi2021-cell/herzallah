import { Download, ListChecks } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { openUpdateDialog, useUpdateState } from '@/lib/update-state';

/** Settings → «تحديث البرنامج»: when an update is available (or downloaded), open the full update dialog from here too. */
export function UpdateAvailableNotice() {
  const state = useUpdateState();
  if (state.status === 'idle') return null;
  return (
    <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border-2 border-primary/40 bg-primary/5 px-4 py-3">
      <p className="flex items-center gap-2 font-bold">
        <Download className="size-5 text-primary" aria-hidden />
        {state.status === 'downloaded' ? 'تم تنزيل الإصدار' : 'يتوفر الإصدار'} <span className="num text-primary">v{state.version}</span>
        {state.status === 'downloading' && <span className="text-muted">— جارٍ التحميل <span className="num">{Math.round(state.percent ?? 0)}%</span></span>}
      </p>
      <Button onClick={openUpdateDialog}><ListChecks className="size-5" aria-hidden /> عرض كل المميزات الجديدة</Button>
    </div>
  );
}
