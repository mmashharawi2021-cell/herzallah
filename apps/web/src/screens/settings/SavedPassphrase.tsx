import { useMutation, useQueryClient } from '@tanstack/react-query';
import { KeyRound, ShieldCheck, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { useAskDialog } from '@/components/AskDialog';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { ErrorText, Field, Input } from '@/components/ui/field';
import { api, ApiError } from '@/lib/api';

type State = { secureStorageAvailable: boolean; hasSavedPassphrase: boolean };

/**
 * Owner: remember the cloud-backup passphrase on this computer (Windows protection via Electron safeStorage) so the
 * automatic backup works right after every restart. The server only ever answers with the two booleans above.
 * Restores never use it: the owner always types the passphrase there.
 */
export function SavedPassphraseSection({ state }: { state: State }) {
  const qc = useQueryClient();
  const [passphrase, setPassphrase] = useState('');
  const [confirm, setConfirm] = useState('');
  const [message, setMessage] = useState<string>();
  const ask = useAskDialog();
  const done = (text: string) => { setMessage(text); setPassphrase(''); setConfirm(''); void qc.invalidateQueries({ queryKey: ['settings'] }); void qc.invalidateQueries({ queryKey: ['sync-status'] }); };
  const save = useMutation({
    mutationFn: () => {
      if (passphrase.length < 8) throw new Error('كلمة المرور 8 أحرف على الأقل');
      if (passphrase !== confirm) throw new Error('كلمتا المرور غير متطابقتين');
      return api<State>('/api/settings/backup/saved-passphrase', { method: 'PUT', body: { passphrase } });
    },
    onSuccess: () => done('حُفظت كلمة المرور على هذا الجهاز. سيعمل النسخ السحابي التلقائي بعد كل إعادة تشغيل.'),
  });
  const clear = useMutation({
    mutationFn: () => api<State>('/api/settings/backup/saved-passphrase', { method: 'DELETE' }),
    onSuccess: () => done('مُسحت كلمة المرور المحفوظة. بعد إعادة التشغيل ستحتاج إدخالها مرة في كل جلسة.'),
  });
  const error = [save.error, clear.error].map((e) => (e instanceof ApiError || e instanceof Error ? e.message : undefined)).find(Boolean);

  return (
    <Card className="p-5">
      <h2 className="mb-3 flex items-center gap-2 text-xl font-extrabold text-primary"><KeyRound className="size-6" /> كلمة مرور النسخ التلقائي على هذا الجهاز</h2>
      <p className="mb-3 rounded-xl bg-warn-bg p-3 font-bold text-warn">
        احتفظ بنسخة مكتوبة من كلمة مرور التشفير في مكان آمن خارج الحاسوب. إذا تلف الجهاز أو أُعيد تثبيت ويندوز لن تُقرأ الكلمة المحفوظة، ولا يمكن فك أي نسخة سحابية بدونها.
      </p>
      {!state.secureStorageAvailable ? (
        <p className="text-muted">الحفظ الآمن غير متاح في هذا التشغيل (يتطلب برنامج سطح المكتب على ويندوز). أدخل كلمة المرور مرة في كل جلسة من قسم النسخ السحابي أعلاه.</p>
      ) : (
        <>
          <p className="mb-3 flex items-center gap-2 font-bold">
            {state.hasSavedPassphrase
              ? <><ShieldCheck className="size-5 text-pay" /> كلمة المرور محفوظة على هذا الجهاز ومشفّرة بحماية ويندوز.</>
              : <>لا توجد كلمة مرور محفوظة: يتوقف النسخ السحابي التلقائي بعد كل إعادة تشغيل حتى تُدخلها.</>}
          </p>
          <div className="grid gap-3 md:grid-cols-2" onKeyDown={(e) => { if (e.key === 'Enter') e.preventDefault(); }}>
            <Field label={state.hasSavedPassphrase ? 'كلمة المرور الجديدة' : 'كلمة مرور التشفير'}><Input type="password" autoComplete="new-password" value={passphrase} onChange={(e) => setPassphrase(e.target.value)} /></Field>
            <Field label="تأكيد كلمة المرور"><Input type="password" autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} /></Field>
          </div>
          <div className="mt-3 flex flex-wrap gap-2">
            <Button variant="pay" disabled={save.isPending || !passphrase} onClick={() => { setMessage(undefined); save.mutate(); }}>
              <KeyRound className="size-5" /> {state.hasSavedPassphrase ? 'تحديث كلمة المرور المحفوظة' : 'حفظ كلمة المرور للنسخ التلقائي'}
            </Button>
            {state.hasSavedPassphrase && (
              <Button variant="danger" disabled={clear.isPending} onClick={async () => {
                if (await ask.confirm({ title: 'مسح كلمة المرور المحفوظة', confirmLabel: 'مسح', danger: true, message: 'مسح كلمة المرور المحفوظة من هذا الجهاز؟ سيتوقف النسخ التلقائي بعد إعادة التشغيل حتى تُدخلها.' })) { setMessage(undefined); clear.mutate(); }
              }}><Trash2 className="size-5" /> مسح كلمة المرور المحفوظة</Button>
            )}
          </div>
        </>
      )}
      {message && <p role="status" className="mt-3 rounded-xl bg-pay/10 px-4 py-3 font-bold text-pay">{message}</p>}
      <div className="mt-3"><ErrorText>{error}</ErrorText></div>
      {ask.dialog}
    </Card>
  );
}
