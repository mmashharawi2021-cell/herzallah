import { ShieldCheck } from 'lucide-react';
import { useCallback, useRef, useState } from 'react';
import { api, ApiError } from '@/lib/api';
import { Dialog } from './ui/dialog';
import { ErrorText } from './ui/field';
import { PinPad } from './PinPad';

export const ACTION_LABELS: Record<string, string> = {
  'discount.over_limit': 'خصم أكبر من الحد المسموح للكاشير',
  'price.override': 'تعديل السعر يدوياً',
  'price.below_cost': 'البيع بأقل من سعر التكلفة',
  'tier.downgrade': 'التبديل إلى شريحة أسعار أرخص',
  'credit.over_limit': 'تجاوز الحد الائتماني للعميل',
  'credit.not_allowed': 'البيع الآجل',
  'stock.negative': 'البيع بدون مخزون كافٍ',
  'sale.return': 'مرتجع مبيعات',
  'invoice.void': 'إلغاء فاتورة',
  'expense.post': 'تسجيل مصروف',
  'fx.rate_override': 'تغيير سعر الصرف عن السعر المعتمد',
  'stock.count_approve': 'اعتماد الجرد وتسوية المخزون',
  'cash.negative_box': 'صرف مبلغ أكبر من رصيد الصندوق',
};

/**
 * Owner approval window (spec §12) — the cashier stays logged in. `request(actions)` resolves with the
 * owner PIN (pre-checked by the server) or null if cancelled. The caller re-sends its request with
 * `ownerPin`; the service re-verifies it and writes the approval to audit_log.
 *
 *   const { request, dialog } = useOwnerApproval();
 *   try { await save() } catch (e) { if (e.code === 'auth.owner_required') { const pin = await request(e.actions); if (pin) await save(pin) } }
 */
export function useOwnerApproval() {
  const [actions, setActions] = useState<string[] | null>(null);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const resolver = useRef<(pin: string | null) => void>(undefined);

  const request = useCallback((needed: string[]) => {
    setError(undefined);
    setActions(needed);
    return new Promise<string | null>((resolve) => {
      resolver.current = resolve;
    });
  }, []);

  const finish = (pin: string | null) => {
    resolver.current?.(pin);
    resolver.current = undefined;
    setActions(null);
  };

  const submit = async (pin: string) => {
    setBusy(true);
    setError(undefined);
    try {
      await api('/api/auth/verify-owner', { body: { pin } });
      finish(pin);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'تعذر التحقق');
    } finally {
      setBusy(false);
    }
  };

  const dialog = (
    <Dialog
      open={actions !== null}
      onOpenChange={(o) => !o && finish(null)}
      title={
        <span className="flex items-center gap-2">
          <ShieldCheck className="size-7" /> موافقة المالك
        </span>
      }
      description="هذه العملية تحتاج رمز المالك. ستُسجَّل الموافقة في سجل العمليات."
      className="w-[min(440px,calc(100vw-32px))]"
    >
      <ul className="mb-4 space-y-1 rounded-xl bg-warn-bg px-4 py-3 text-base font-bold text-warn">
        {(actions ?? []).map((a) => (
          <li key={a}>• {ACTION_LABELS[a] ?? a}</li>
        ))}
      </ul>
      <div className="mb-4">
        <ErrorText>{error}</ErrorText>
      </div>
      {actions !== null && <PinPad onSubmit={submit} busy={busy} submitLabel="موافقة" />}
    </Dialog>
  );

  return { request, dialog };
}
