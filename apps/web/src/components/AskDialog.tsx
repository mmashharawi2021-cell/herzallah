import { useCallback, useRef, useState, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { stopEnter } from '@/components/ui/controls';
import { Dialog } from '@/components/ui/dialog';
import { ErrorText, Field, Input } from '@/components/ui/field';

/**
 * In-app replacements for window.confirm / window.prompt. Electron does not support `prompt()` at all (it throws), and the
 * native confirm box is English-titled and out of the RTL layout. Usage:
 *   const ask = useAskDialog();
 *   if (!(await ask.confirm({ title, message }))) return;
 *   const pin = await ask.prompt({ title, label, type: 'password', validate });  // null when cancelled
 *   ...render {ask.dialog}
 */
type Request =
  | { kind: 'confirm'; title: ReactNode; message?: ReactNode; confirmLabel?: string; danger?: boolean }
  | { kind: 'prompt'; title: ReactNode; message?: ReactNode; label: string; confirmLabel?: string; type?: 'text' | 'password'; numeric?: boolean; validate?: (value: string) => string | undefined };

export function useAskDialog() {
  const [req, setReq] = useState<Request | null>(null);
  const [value, setValue] = useState('');
  const [error, setError] = useState<string>();
  const resolver = useRef<(v: string | boolean | null) => void>(undefined);

  const open = useCallback(<T,>(r: Request) => {
    setValue('');
    setError(undefined);
    setReq(r);
    return new Promise<T>((resolve) => {
      resolver.current = resolve as (v: string | boolean | null) => void;
    });
  }, []);
  const confirm = useCallback((r: Omit<Extract<Request, { kind: 'confirm' }>, 'kind'>) => open<boolean>({ kind: 'confirm', ...r }), [open]);
  const prompt = useCallback((r: Omit<Extract<Request, { kind: 'prompt' }>, 'kind'>) => open<string | null>({ kind: 'prompt', ...r }), [open]);

  const finish = (v: string | boolean | null) => {
    resolver.current?.(v);
    resolver.current = undefined;
    setReq(null);
  };
  const accept = () => {
    if (req?.kind !== 'prompt') return finish(true);
    const problem = req.validate?.(value) ?? (value.trim() === '' ? 'هذا الحقل مطلوب' : undefined);
    if (problem) return setError(problem);
    finish(value);
  };

  const dialog = (
    <Dialog
      open={req !== null}
      onOpenChange={(o) => !o && finish(req?.kind === 'prompt' ? null : false)}
      title={req?.title ?? ''}
      className="w-[min(480px,calc(100vw-32px))]"
    >
      <div className="space-y-4" onKeyDown={req?.kind === 'prompt' ? undefined : stopEnter}>
        {req?.message && <div className="text-base">{req.message}</div>}
        {req?.kind === 'prompt' && (
          <Field label={req.label}>
            <Input
              data-autofocus
              type={req.type ?? 'text'}
              dir={req.type === 'password' || req.numeric ? 'ltr' : undefined}
              inputMode={req.numeric ? 'numeric' : undefined}
              autoComplete="off"
              value={value}
              onChange={(e) => { setValue(e.target.value); setError(undefined); }}
              // typing a PIN / passphrase then Enter is the natural finish here (nothing is posted until accepted)
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); accept(); } }}
            />
          </Field>
        )}
        <ErrorText>{error}</ErrorText>
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={() => finish(req?.kind === 'prompt' ? null : false)}>رجوع</Button>
          <Button variant={req?.kind === 'confirm' && req.danger ? 'danger' : 'primary'} data-autofocus={req?.kind === 'confirm' ? true : undefined} onClick={accept}>
            {req?.confirmLabel ?? 'موافق'}
          </Button>
        </div>
      </div>
    </Dialog>
  );
  return { confirm, prompt, dialog };
}
