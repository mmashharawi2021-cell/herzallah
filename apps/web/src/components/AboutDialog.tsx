import QRCode from 'qrcode';
import { BookOpen, ExternalLink, MessageCircle, RefreshCw, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { useAppVersion } from '@/lib/version';

export const SUPPORT_URL = 'https://mmashharawi2021-cell.github.io/';

async function openWebsite() {
  if (window.electronAPI) await window.electronAPI.openExternal(SUPPORT_URL);
  else window.open(SUPPORT_URL, '_blank', 'noopener,noreferrer');
}

export function AboutDialog({ open, onClose, onOpenGuide }: { open: boolean; onClose: () => void; onOpenGuide?: () => void }) {
  const version = useAppVersion();
  const [qr, setQr] = useState('');
  const [updateMessage, setUpdateMessage] = useState('');
  useEffect(() => { if (open) void QRCode.toDataURL(SUPPORT_URL, { width: 176, margin: 1, color: { dark: '#0F172A', light: '#FFFFFF' } }).then(setQr); }, [open]);
  return <Dialog open={open} onOpenChange={(value) => !value && onClose()} title="حول النظام والدعم الفني" className="w-[min(640px,calc(100vw-32px))]">
    <div className="overflow-hidden rounded-3xl border border-white/20 bg-gradient-to-br from-[#0F172A] via-[#13233d] to-[#0D9488] p-6 text-white shadow-2xl">
      <div className="flex items-start gap-5">
        <div className="min-w-0 flex-1 space-y-4">
          <div><div className="text-sm font-bold text-white/65">المطور</div><div className="text-xl font-extrabold">م. مهند أنور المشهراوي</div><div className="text-white/80">مهندس برمجيات ونظم معلومات جغرافية</div></div>
          <div><div className="text-sm font-bold text-white/65">رقم الجوال / واتساب للدعم الفني</div><div className="num mt-1 flex items-center gap-2 text-xl font-extrabold"><MessageCircle className="size-5"/>0599876261</div></div>
          <button className="flex max-w-full items-center gap-2 break-all text-start font-bold text-teal-200 underline underline-offset-4" onClick={() => void openWebsite()}><ExternalLink className="size-5 shrink-0"/>{SUPPORT_URL}</button>
          <div className="inline-flex rounded-full bg-white/10 px-4 py-1.5 font-extrabold">الإصدار v{version}</div>
        </div>
        {qr ? <img src={qr} alt="رمز QR لموقع المطور" className="size-40 shrink-0 rounded-2xl bg-white p-2"/> : <div className="size-40 shrink-0 animate-pulse rounded-2xl bg-white/10"/>}
      </div>
    </div>
    <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
      <div className="flex items-center gap-2">
        {onOpenGuide && (
          <Button variant="outline" onClick={() => { onClose(); onOpenGuide(); }}>
            <BookOpen className="size-4"/>دليل الاستخدام السريع
          </Button>
        )}
        {window.electronAPI&&<Button variant="outline" onClick={async()=>{setUpdateMessage('جارٍ التحقق…');try{const result=await window.electronAPI!.checkForUpdates();setUpdateMessage(result.status==='offline'?'لا يوجد اتصال بالإنترنت حالياً':result.status==='development'?'التحقق متاح في نسخة سطح المكتب المثبتة':'تم التحقق من آخر إصدار')}catch{setUpdateMessage('تعذر التحقق من التحديثات حالياً')}}}><RefreshCw className="size-4"/>التحقق من التحديثات</Button>}
        {updateMessage&&<span className="ms-2 text-sm font-bold text-muted">{updateMessage}</span>}
      </div>
      <Button variant="outline" onClick={onClose}><X className="size-4"/>إغلاق</Button>
    </div>
  </Dialog>;
}
