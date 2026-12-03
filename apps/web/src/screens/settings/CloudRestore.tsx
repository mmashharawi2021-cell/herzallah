import { useMutation, useQuery } from '@tanstack/react-query';
import { CloudDownload, RefreshCw } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Dialog } from '@/components/ui/dialog';
import { ErrorText, Field, Input } from '@/components/ui/field';
import { api, ApiError } from '@/lib/api';
import { dateText, timeText } from '@/lib/format';
import type { CloudBackup } from '@/lib/types';

const sizeText = (bytes: number | null) => (bytes === null ? '—' : bytes >= 1_048_576 ? `${(bytes / 1_048_576).toFixed(1)} م.ب` : `${Math.max(1, Math.round(bytes / 1024))} ك.ب`);
const stamp = (iso: string | null) => {
  if (!iso) return '—';
  const d = new Date(iso);
  const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  return `${dateText(day)} ${timeText(d.getTime())}`;
};

/**
 * «استعادة من السحابة (Supabase)» — owner only, always manual. Lists the encrypted backups in the bucket (the live
 * automatic copy and the dated ones). Restoring asks for an explicit confirmation and the decryption passphrase;
 * the server takes a safety snapshot first, then downloads, decrypts, checks and stages the copy for the next start.
 */
export function CloudRestoreSection({ configured, focus }: { configured: boolean; focus: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const list = useQuery({ queryKey: ['cloud-backups'], queryFn: () => api<CloudBackup[]>('/api/backup/cloud'), enabled: configured, retry: false });
  const [selected, setSelected] = useState<CloudBackup | null>(null);
  const [passphrase, setPassphrase] = useState('');
  const [understood, setUnderstood] = useState(false);
  const [done, setDone] = useState<string>();
  const restore = useMutation({
    mutationFn: () => api<{ restartRequired: boolean }>('/api/backup/cloud/restore', { body: { name: selected!.name, passphrase, confirm: true } }),
    onSuccess: () => {
      setDone(`تمت جدولة الاستعادة من «${selected!.auto ? 'النسخة التلقائية' : selected!.name}». أُخذت نسخة أمان من البيانات الحالية. أغلق البرنامج وافتحه لتطبيقها.`);
      setSelected(null);
    },
  });

  useEffect(() => { if (focus) ref.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }); }, [focus]);
  const close = () => { setSelected(null); setPassphrase(''); setUnderstood(false); restore.reset(); };
  const error = restore.error instanceof ApiError ? restore.error.message : restore.error ? 'تعذرت الاستعادة' : undefined;

  return (
    <div ref={ref} id="cloud-restore">
      <Card className="p-5">
        <div className="mb-4 flex flex-wrap items-center gap-3">
          <h2 className="me-auto text-xl font-extrabold text-primary">استعادة من السحابة (Supabase)</h2>
          {configured && <Button variant="outline" disabled={list.isFetching} onClick={() => void list.refetch()}><RefreshCw className="size-5" /> تحديث القائمة</Button>}
        </div>
        <p className="mb-3 rounded-xl bg-warn-bg p-3 font-bold text-warn">لا تتم أي استعادة تلقائياً. الاستعادة تستبدل بيانات المحل الحالية بعد إعادة التشغيل، ويُؤخذ قبلها نسخة أمان محلية.</p>
        {done && <p role="status" className="mb-3 rounded-xl bg-pay/10 px-4 py-3 font-bold text-pay">{done}</p>}
        {!configured ? <p className="text-muted">فعّل النسخ السحابي وأدخل بيانات Supabase أعلاه لعرض النسخ المتاحة.</p>
          : list.isPending ? <p className="text-muted">جارٍ قراءة النسخ السحابية…</p>
            : list.isError ? <p role="alert" className="rounded-xl bg-danger/10 px-4 py-3 font-bold text-danger">{list.error instanceof ApiError ? list.error.message : 'تعذر الاتصال بالسحابة'}</p>
              : !list.data?.length ? <p className="text-muted">لا توجد نسخ سحابية بعد.</p>
                : (
                  <div className="overflow-x-auto">
                    <table className="w-full">
                      <thead className="bg-bar text-white"><tr><th className="px-3 py-2 text-start">النسخة</th><th className="px-3 py-2 text-start">آخر تحديث</th><th className="px-3 py-2 text-start">الحجم</th><th /></tr></thead>
                      <tbody>{list.data.map((b) => (
                        <tr key={b.name} className="border-b border-border">
                          <td className="px-3 py-2 font-bold">{b.auto
                            ? <>النسخة التلقائية {b.thisDevice ? '— هذا الجهاز' : b.device ? <>— جهاز <span dir="ltr" className="num">{b.device.toUpperCase()}</span></> : '(إصدار سابق)'}</>
                            : <span dir="ltr" className="num">{b.name}</span>}</td>
                          <td className="px-3 py-2"><span className="num">{stamp(b.updatedAt ?? b.createdAt)}</span></td>
                          <td className="px-3 py-2"><span className="num">{sizeText(b.size)}</span></td>
                          <td className="px-3 py-2 text-end"><Button variant="danger" onClick={() => { setDone(undefined); setSelected(b); }}><CloudDownload className="size-5" /> استعادة</Button></td>
                        </tr>
                      ))}</tbody>
                    </table>
                  </div>
                )}
      </Card>
      {selected && (
        <Dialog open onOpenChange={(o) => !o && !restore.isPending && close()} title="تأكيد الاستعادة من السحابة"
          description={selected.auto ? 'النسخة التلقائية (آخر حالة مرفوعة)' : selected.name} className="w-[min(560px,calc(100vw-32px))]">
          <div className="space-y-4" onKeyDown={(e) => { if (e.key === 'Enter') e.preventDefault(); }}>
            <p className="rounded-xl bg-danger/10 p-3 font-bold text-danger">ستُستبدل كل بيانات المحل الحالية بهذه النسخة عند إعادة تشغيل البرنامج. ستُؤخذ نسخة أمان من البيانات الحالية أولاً.</p>
            <Field label="كلمة مرور فك التشفير"><Input data-autofocus type="password" autoComplete="off" value={passphrase} onChange={(e) => setPassphrase(e.target.value)} /></Field>
            <label className="flex items-center gap-2 font-bold"><input type="checkbox" className="size-5" checked={understood} onChange={(e) => setUnderstood(e.target.checked)} /> أفهم أن البيانات الحالية ستُستبدل</label>
            <ErrorText>{error}</ErrorText>
            <div className="flex justify-end gap-3">
              <Button variant="outline" size="lg" disabled={restore.isPending} onClick={close}>إلغاء</Button>
              <Button variant="danger" size="lg" disabled={!understood || passphrase.length < 8 || restore.isPending} onClick={() => restore.mutate()}>
                <CloudDownload className="size-5" /> {restore.isPending ? 'جارٍ التنزيل والتحقق…' : 'استعادة'}
              </Button>
            </div>
          </div>
        </Dialog>
      )}
    </div>
  );
}
