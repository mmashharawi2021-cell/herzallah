import { AlertTriangle, ShieldAlert } from 'lucide-react';
import { useCallback, useRef, useState } from 'react';
import { balanceWords, type Agorot, type PartyKind } from '@herzallah/shared';
import { Button } from '@/components/ui/button';
import { Dialog, DialogActions } from '@/components/ui/dialog';
import { ErrorText, Field, Input } from '@/components/ui/field';
import { cn, shekel } from '@/lib/format';

export type RiskLevel = 'financial' | 'risky' | 'final';

export interface RiskConfirmOptions {
  title: string;
  /** Amber for financial operations; red only for delete/void/cancel. */
  tone?: 'warn' | 'danger';
  level?: RiskLevel;
  party?: { type: PartyKind; name: string; balanceBefore: Agorot; balanceAfter: Agorot };
  amount?: Agorot;
  impacts?: string[];
  warning?: string;
  confirmLabel?: string;
  /** Required word when level === 'final'. */
  confirmWord?: string;
}

export interface RiskConfirmResult {
  confirmed: boolean;
  ownerPin?: string;
}

/**
 * Financial & risky action confirmation dialog (plan v1.6.0, D8):
 *  - Shows party, amount, before -> after balance in clear Arabic words, cash/stock impacts.
 *  - Focuses the «رجوع» button by default so Enter never confirms accidentally.
 *  - Sticky DialogActions footer for 1093x544 screens.
 */
export function useRiskConfirm() {
  const [opts, setOpts] = useState<RiskConfirmOptions | null>(null);
  const [pin, setPin] = useState('');
  const [word, setWord] = useState('');
  const [err, setErr] = useState<string>();
  const resolver = useRef<((res: RiskConfirmResult) => void) | null>(null);

  const confirm = useCallback((options: RiskConfirmOptions): Promise<RiskConfirmResult> => {
    setPin('');
    setWord('');
    setErr(undefined);
    setOpts(options);
    return new Promise((resolve) => {
      resolver.current = resolve;
    });
  }, []);

  const close = (res: RiskConfirmResult) => {
    const fn = resolver.current;
    resolver.current = null;
    setOpts(null);
    fn?.(res);
  };

  const submit = () => {
    if (!opts) return;
    const level = opts.level ?? 'financial';
    if ((level === 'risky' || level === 'final') && pin.trim().length < 4) {
      setErr('أدخل رمز المالك (4 أرقام على الأقل)');
      return;
    }
    if (level === 'final' && opts.confirmWord && word.trim() !== opts.confirmWord) {
      setErr(`اكتب كلمة «${opts.confirmWord}» للتأكيد`);
      return;
    }
    close({ confirmed: true, ownerPin: pin.trim() || undefined });
  };

  const dialog = opts ? (() => {
    const tone = opts.tone ?? 'warn';
    const level = opts.level ?? 'financial';
    const isDanger = tone === 'danger';
    const before = opts.party ? balanceWords(opts.party.type, opts.party.balanceBefore) : null;
    const after = opts.party ? balanceWords(opts.party.type, opts.party.balanceAfter) : null;
    return (
      <Dialog
        open
        onOpenChange={(open) => { if (!open) close({ confirmed: false }); }}
        title={
          <span className={cn('flex items-center gap-2', isDanger ? 'text-danger' : 'text-warn')}>
            {isDanger ? <ShieldAlert className="size-6" /> : <AlertTriangle className="size-6" />}
            {opts.title}
          </span>
        }
      >
        <div className="space-y-3 text-base">
          {opts.warning && (
            <div className={cn('rounded-xl p-3 font-bold', isDanger ? 'bg-danger/10 text-danger' : 'bg-warn-bg text-warn')}>
              {opts.warning}
            </div>
          )}
          <div className="space-y-2 rounded-xl border border-border bg-canvas p-4">
            {opts.party && (
              <div className="flex justify-between gap-3">
                <span className="text-muted">{opts.party.type === 'customer' ? 'العميل' : 'المورد'}</span>
                <span className="font-extrabold">{opts.party.name}</span>
              </div>
            )}
            {opts.amount !== undefined && (
              <div className="flex justify-between gap-3">
                <span className="text-muted">المبلغ</span>
                <span className="num text-lg font-extrabold text-primary">{shekel(opts.amount)}</span>
              </div>
            )}
            {opts.party && before && after && (
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-dashed border-border pt-2">
                <span className="text-muted">الرصيد قبل ← بعد</span>
                <span className="font-bold">
                  <span className="num">{shekel(before.abs)}</span> ({before.short})
                  <span className="mx-2 text-muted">←</span>
                  <span className={cn('num', after.tone === 'debt' && 'text-danger', after.tone === 'credit' && 'text-primary')}>
                    {shekel(after.abs)}
                  </span>{' '}
                  ({after.label})
                </span>
              </div>
            )}
          </div>
          {opts.impacts && opts.impacts.length > 0 && (
            <ul className="list-disc space-y-1 ps-5 text-sm font-semibold text-muted">
              {opts.impacts.map((line, i) => <li key={i}>{line}</li>)}
            </ul>
          )}
          {(level === 'risky' || level === 'final') && (
            <Field label="رمز المالك للتأكيد">
              <Input
                type="password"
                inputMode="numeric"
                className="num"
                value={pin}
                onChange={(e) => { setPin(e.target.value); setErr(undefined); }}
                placeholder="أدخل رمز المالك"
              />
            </Field>
          )}
          {level === 'final' && opts.confirmWord && (
            <Field label={`اكتب «${opts.confirmWord}» للمتابعة`}>
              <Input
                value={word}
                onChange={(e) => { setWord(e.target.value); setErr(undefined); }}
                placeholder={opts.confirmWord}
              />
            </Field>
          )}
          <ErrorText>{err}</ErrorText>
        </div>
        <DialogActions>
          <Button type="button" variant="outline" data-autofocus="" onClick={() => close({ confirmed: false })}>
            رجوع
          </Button>
          <Button type="button" variant={isDanger ? 'danger' : 'pay'} onClick={submit}>
            {opts.confirmLabel ?? 'تأكيد وتنفيذ'}
          </Button>
        </DialogActions>
      </Dialog>
    );
  })() : null;

  return { confirm, dialog };
}
