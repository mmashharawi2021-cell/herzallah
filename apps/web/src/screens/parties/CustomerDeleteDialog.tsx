import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Archive, ShieldAlert, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { stopEnter } from '@/components/ui/controls';
import { Dialog, DialogActions } from '@/components/ui/dialog';
import { ErrorText, Field, Input } from '@/components/ui/field';
import { api, ApiError } from '@/lib/api';
import { cn, shekel } from '@/lib/format';

interface Preview {
  id: number; name: string; isWalkIn: boolean; invoices: number; voidedInvoices: number; drafts: number; returns: number;
  receipts: number; clearings: number; balance: number; openingBalance: number; clean: boolean;
}

/**
 * «حذف العميل» (owner). No activity at all → the plain delete. Otherwise two clear choices:
 * keep its documents (recommended: hidden everywhere, nothing in the books changes) or remove everything
 * (owner PIN, local safety copy, refused while a clearing voucher exists).
 */
export function CustomerDeleteDialog({ customerId, onClose, onDeleted }: { customerId: number; onClose: () => void; onDeleted: (msg: string) => void }) {
  const qc = useQueryClient();
  const preview = useQuery({ queryKey: ['customer-delete-preview', customerId], queryFn: () => api<Preview>(`/api/customers/${customerId}/delete-preview`), gcTime: 0 });
  const [choice, setChoice] = useState<'keep' | 'purge'>('keep');
  const [ackBalance, setAckBalance] = useState(false);
  const [ackPurge, setAckPurge] = useState(false);
  const [pin, setPin] = useState('');
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const p = preview.data;

  const run = async (fn: () => Promise<string>) => {
    setError(undefined);
    setBusy(true);
    try {
      const msg = await fn();
      void qc.invalidateQueries();
      onDeleted(msg);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'تعذر حذف العميل');
    } finally {
      setBusy(false);
    }
  };
  const plainDelete = () => run(async () => { await api(`/api/customers/${customerId}`, { method: 'DELETE' }); return `حُذف العميل «${p!.name}»`; });
  const keep = () => run(async () => {
    await api(`/api/customers/${customerId}/archive`, { body: { confirmBalance: p!.balance !== 0 } });
    return `حُذف العميل «${p!.name}» من القوائم، وبقيت فواتيره وسنداته في السجلات والتقارير`;
  });
  const purge = () => run(async () => {
    const r = await api<{ invoices: number; returns: number; receipts: number; backupError?: string }>(`/api/customers/${customerId}/purge`, { body: { ownerPin: pin, confirm: true } });
    return `حُذف العميل «${p!.name}» مع ${r.invoices} فاتورة و${r.returns} مرتجع و${r.receipts} سند قبض${r.backupError ? ` — تنبيه: تعذر أخذ نسخة الأمان قبل الحذف (${r.backupError})` : ''}`;
  });

  const blockedPurge = (p?.clearings ?? 0) > 0;
  const canConfirm = !!p && !busy && (choice === 'keep' ? p.balance === 0 || ackBalance : !blockedPurge && ackPurge && /^\d{4,8}$/.test(pin));

  return (
    <Dialog open onOpenChange={(o) => !o && !busy && onClose()} className="w-[min(760px,calc(100vw-32px))]"
      title={<span className="flex items-center gap-2"><Trash2 className="size-7" /> حذف العميل{p ? ` «${p.name}»` : ''}</span>}>
      <div onKeyDown={stopEnter}>
        {!p && <p className="p-6 text-center text-muted">{preview.isError ? (preview.error as Error).message : 'جارٍ التحميل…'}</p>}

        {p?.clean && (
          <>
            <p className="text-base">لا توجد على العميل أي فواتير أو سندات أو رصيد. سيُحذف نهائياً.</p>
            <DialogActions>
              <div className="mb-2 empty:hidden"><ErrorText>{error}</ErrorText></div>
              <div className="flex justify-end gap-2">
                <Button variant="outline" onClick={onClose}>رجوع</Button>
                <Button variant="danger" data-autofocus disabled={busy} onClick={() => void plainDelete()}><Trash2 className="size-5" /> حذف العميل</Button>
              </div>
            </DialogActions>
          </>
        )}

        {p && !p.clean && (
          <>
            <div className="mb-3 grid grid-cols-3 gap-2 text-center sm:grid-cols-6">
              {([['فواتير', p.invoices], ['ملغاة', p.voidedInvoices], ['مرتجعات', p.returns], ['سندات قبض', p.receipts], ['سندات مقاصة', p.clearings]] as const).map(([k, v]) => (
                <div key={k} className="rounded-xl bg-canvas px-2 py-2"><div className="text-sm text-muted">{k}</div><div className="num text-xl font-extrabold">{v}</div></div>
              ))}
              <div className="rounded-xl bg-canvas px-2 py-2"><div className="text-sm text-muted">الرصيد الحالي</div><div className={cn('num text-xl font-extrabold', p.balance > 0 && 'text-danger')}>{shekel(p.balance)}</div></div>
            </div>

            <div className="space-y-3">
              <label className={cn('block cursor-pointer rounded-2xl border-2 p-4', choice === 'keep' ? 'border-primary bg-primary/5' : 'border-border')}>
                <div className="flex items-center gap-2">
                  <input type="radio" name="delete-mode" className="size-5" checked={choice === 'keep'} onChange={() => setChoice('keep')} />
                  <Archive className="size-5 text-primary" />
                  <span className="text-lg font-extrabold">حذف العميل والاحتفاظ بحركاته</span>
                  <span className="rounded-lg bg-primary px-2 py-0.5 text-sm font-bold text-on-primary">مُستحسن محاسبياً</span>
                </div>
                <p className="mt-1 ps-7 text-base text-muted">يختفي العميل من قوائم العملاء نهائياً ولا يمكن البيع له. تبقى فواتيره وسنداته وتقارير الأرباح والمخزون والصناديق كما هي، ويظهر اسمه في المستندات القديمة.</p>
                {choice === 'keep' && p.balance !== 0 && (
                  <div className="mt-2 ms-7 rounded-xl bg-warn-bg px-3 py-2 text-base font-bold text-warn">
                    <div className="flex items-start gap-2"><AlertTriangle className="mt-0.5 size-5 shrink-0" /><span>للعميل رصيد <span className="num">{shekel(p.balance)}</span>. سيبقى هذا الرصيد في التقارير (أعمار الديون، الذمم) ولن تستطيع استلام سند قبض منه بعد الحذف.</span></div>
                    <label className="mt-2 flex items-center gap-2"><input type="checkbox" className="size-5" checked={ackBalance} onChange={(e) => setAckBalance(e.target.checked)} /> فهمت، احذفه مع بقاء الرصيد</label>
                  </div>
                )}
              </label>

              <label className={cn('block cursor-pointer rounded-2xl border-2 p-4', choice === 'purge' ? 'border-danger bg-danger/5' : 'border-border')}>
                <div className="flex items-center gap-2">
                  <input type="radio" name="delete-mode" className="size-5" checked={choice === 'purge'} onChange={() => setChoice('purge')} />
                  <ShieldAlert className="size-5 text-danger" />
                  <span className="text-lg font-extrabold">حذف العميل وإزالة جميع حركاته نهائياً</span>
                </div>
                <p className="mt-1 ps-7 text-base text-muted">تُحذف فواتيره ومرتجعاته وسندات القبض وقيود حسابه، ويُعكس أثرها على المخزون ودفعات الصلاحية والصناديق. تؤخذ نسخة أمان محلية تلقائياً قبل التنفيذ.</p>
                {choice === 'purge' && blockedPurge && (
                  <div className="mt-2 ms-7 flex items-start gap-2 rounded-xl bg-warn-bg px-3 py-2 text-base font-bold text-warn">
                    <AlertTriangle className="mt-0.5 size-5 shrink-0" />
                    على العميل {p.clearings} سند مقاصة مرتبط بحساب مورد، فالسند يغيّر رصيد المورد أيضاً. احذفه أو ألغِه من حساب المورد أولاً، أو اختر الخيار الأول.
                  </div>
                )}
                {choice === 'purge' && !blockedPurge && (
                  <div className="mt-2 ms-7 space-y-2">
                    <div className="rounded-xl border border-danger/40 px-3 py-2 text-base font-bold text-danger">لا يمكن التراجع عن هذا الحذف. ستتغير أرقام المبيعات والأرباح والصناديق للأيام السابقة.</div>
                    <label className="flex items-center gap-2 text-base font-bold"><input type="checkbox" className="size-5" checked={ackPurge} onChange={(e) => setAckPurge(e.target.checked)} /> أفهم أن جميع حركات العميل ستُحذف نهائياً</label>
                    <Field label="رمز المالك">
                      <Input type="password" dir="ltr" inputMode="numeric" autoComplete="off" className="w-48 text-left num" value={pin} onChange={(e) => setPin(e.target.value)} />
                    </Field>
                  </div>
                )}
              </label>
            </div>

            <DialogActions>
              <div className="mb-2 empty:hidden"><ErrorText>{error}</ErrorText></div>
              <div className="flex flex-wrap justify-end gap-2">
                <Button variant="outline" onClick={onClose} disabled={busy}>رجوع</Button>
                <Button variant="danger" disabled={!canConfirm} onClick={() => void (choice === 'keep' ? keep() : purge())}>
                  <Trash2 className="size-5" /> {choice === 'keep' ? 'حذف العميل والاحتفاظ بحركاته' : 'حذف العميل وكل حركاته'}
                </Button>
              </div>
            </DialogActions>
          </>
        )}
      </div>
    </Dialog>
  );
}
