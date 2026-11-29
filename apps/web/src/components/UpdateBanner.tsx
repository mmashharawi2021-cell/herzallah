import { Download, RefreshCw } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';

export function UpdateBanner() {
  const [state, setState] = useState<UpdateState>({ status: 'idle' });
  const [error, setError] = useState('');
  useEffect(() => {
    const updater = window.electronAPI;
    if (!updater) return;
    void updater.getUpdateState().then(setState);
    return updater.onUpdateState(setState);
  }, []);
  if (!window.electronAPI || state.status === 'idle') return null;
  const download = async () => { setError(''); try { await window.electronAPI!.startUpdateDownload(); } catch { setError('تعذر تحميل التحديث حالياً. تحقق من الاتصال وحاول مجدداً.'); } };
  const install = async () => { setError(''); try { await window.electronAPI!.installUpdateNow(); } catch (reason) { setError(reason instanceof Error ? reason.message : 'تعذر تجهيز التحديث للتثبيت'); } };
  return <aside className="fixed inset-x-4 top-3 z-[100] mx-auto max-w-4xl rounded-2xl border border-teal-300/40 bg-[#0F172A] p-4 text-white shadow-2xl" role="status">
    <div className="flex flex-wrap items-center gap-4">
      <div className="min-w-0 flex-1"><div className="text-lg font-extrabold">يتوفر تحديث جديد <span className="num">v{state.version}</span></div>{state.releaseNotes&&<p className="mt-1 max-h-20 overflow-y-auto whitespace-pre-line text-sm text-white/75">{state.releaseNotes}</p>}{state.status==='downloading'&&<div className="mt-2 h-2 overflow-hidden rounded-full bg-white/15"><div className="h-full bg-[#0D9488] transition-all" style={{width:`${Math.max(2,state.percent??0)}%`}}/></div>}{error&&<p className="mt-1 text-sm text-red-200">{error}</p>}</div>
      {state.status==='available'&&<Button variant="pay" onClick={()=>void download()}><Download className="size-5"/>تحميل التحديث</Button>}
      {state.status==='downloading'&&<span className="font-bold"><span className="num">{Math.round(state.percent??0)}%</span> جارٍ التحميل…</span>}
      {state.status==='downloaded'&&<Button variant="pay" onClick={()=>void install()}><RefreshCw className="size-5"/>تثبيت وإعادة التشغيل الآن</Button>}
    </div>
  </aside>;
}
