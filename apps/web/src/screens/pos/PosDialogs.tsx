import { useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, Plus, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { formatForeign, parseForeign, parseRate, RATE_SCALE, toIls } from '@herzallah/shared';
import { Button, Kbd } from '@/components/ui/button';
import { Badge } from '@/components/ui/controls';
import { Dialog, DialogActions } from '@/components/ui/dialog';
import { useAuth } from '@/auth/AuthContext';
import { ErrorText, Input } from '@/components/ui/field';
import { api, ApiError } from '@/lib/api';
import { cn, currencyLabel, shekel, TIER_LABELS, timeText } from '@/lib/format';
import type { PrintTemplate } from '@/lib/print';
import type { Customer, PaymentMethod, Permissions } from '@/lib/types';

// ------------------------------------------------------------------ confirm

export function useConfirm() {
  const [msg, setMsg] = useState<string | null>(null);
  const resolver = useRef<(ok: boolean) => void>(undefined);
  const confirm = useCallback((m: string) => {
    setMsg(m);
    return new Promise<boolean>((r) => {
      resolver.current = r;
    });
  }, []);
  const done = (ok: boolean) => {
    resolver.current?.(ok);
    setMsg(null);
  };
  const dialog = (
    <Dialog open={msg !== null} onOpenChange={(o) => !o && done(false)} title="تأكيد" className="w-[min(520px,calc(100vw-32px))]">
      <p className="mb-6 text-lg">{msg}</p>
      <div className="flex justify-end gap-3">
        <Button variant="outline" size="lg" onClick={() => done(false)}>لا</Button>
        <Button size="lg" data-autofocus="" onClick={() => done(true)}>نعم، متابعة</Button>
      </div>
    </Dialog>
  );
  return { confirm, dialog };
}

/** Arrow-key navigation for result lists inside dialogs. */
function useListNav(count: number, onPick: (i: number) => void) {
  const [active, setActive] = useState(0);
  useEffect(() => setActive((a) => Math.min(a, Math.max(count - 1, 0))), [count]);
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') setActive((a) => Math.min(a + 1, count - 1));
    else if (e.key === 'ArrowUp') setActive((a) => Math.max(a - 1, 0));
    else if (e.key === 'Enter') {
      if (count > 0) onPick(active);
    } else return;
    e.preventDefault();
  };
  return { active, setActive, onKeyDown };
}

// ------------------------------------------------------------------ customer (F3)

export function CustomerDialog({ onPick, onClose }: { onPick: (c: Customer) => void; onClose: () => void }) {
  const [q, setQ] = useState('');
  const list = useQuery({ queryKey: ['customers', q], queryFn: () => api<Customer[]>(`/api/customers?q=${encodeURIComponent(q)}`), placeholderData: (p) => p });
  const rows = list.data ?? [];
  const nav = useListNav(rows.length, (i) => onPick(rows[i]!));
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()} title="اختيار العميل (F3)" className="w-[min(820px,calc(100vw-32px))]">
      <Input autoFocus placeholder="ابحث بالاسم أو الكود أو الهاتف… ثم Enter" value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={nav.onKeyDown} />
      <div className="mt-3 max-h-[55vh] overflow-y-auto rounded-xl border border-border">
        {rows.map((c, i) => (
          <button key={c.id} onMouseEnter={() => nav.setActive(i)} onClick={() => onPick(c)}
            className={cn('grid w-full grid-cols-[1fr_auto_auto_auto] items-center gap-4 border-b border-border px-4 py-3 text-start last:border-0', i === nav.active && 'bg-warn-bg')}>
            <span><span className="text-lg font-bold">{c.name}</span> <span className="text-sm text-muted">{c.code}{c.phone ? ` · ${c.phone}` : ''}</span></span>
            <Badge tone="primary">{TIER_LABELS[c.priceTier]}</Badge>
            <span className={cn('num font-bold', c.balance > 0 ? 'text-danger' : 'text-muted')}>{shekel(c.balance)}</span>
            <span className="text-sm text-muted">حد <span className="num">{shekel(c.creditLimit)}</span></span>
          </button>
        ))}
        {rows.length === 0 && <p className="p-6 text-center text-muted">لا يوجد عملاء مطابقون</p>}
      </div>
    </Dialog>
  );
}

// ------------------------------------------------------------------ payment (F10 / F12)

export interface PaymentLine {
  methodId: number;
  amount: number;
  rateMicro?: number;
  reference?: string;
}

interface Rate {
  currency: 'USD' | 'JOD';
  rateMicro: number;
}

export function PaymentDialog({
  total, customer, defaultMethodId, print, defaultTemplate, onConfirm, onClose, busy, error,
}: {
  total: number;
  customer: Customer;
  defaultMethodId: number | null;
  print: boolean;
  defaultTemplate: PrintTemplate;
  onConfirm: (payments: PaymentLine[], template: PrintTemplate | null) => void;
  onClose: () => void;
  busy: boolean;
  error?: string;
}) {
  const qc = useQueryClient();
  const { user } = useAuth();
  const methods = useQuery({ queryKey: ['payment-methods'], queryFn: () => api<PaymentMethod[]>('/api/payment-methods') });
  const perms = useQuery({ queryKey: ['permissions'], queryFn: () => api<Permissions>('/api/settings/permissions') });
  // «إضافة طريقة دفع» only when it can work: the owner, or a cashier the owner allowed (the server refuses otherwise)
  const canAddMethod = user?.role === 'owner' || perms.data?.cashierCanAddPaymentMethod === true;
  const rates = useQuery({ queryKey: ['exchange-rates'], queryFn: () => api<Rate[]>('/api/exchange-rates') });
  const boxes = useMemo(() => (methods.data ?? []).filter((m) => m.kind !== 'credit'), [methods.data]);
  const [amounts, setAmounts] = useState<Record<number, string>>({});
  const [rateText, setRateText] = useState<Record<string, string>>({});
  const [refs, setRefs] = useState<Record<number, string>>({});
  const [chosen, setTemplate] = useState<PrintTemplate | null>(defaultTemplate);
  const template = print ? chosen : null; // F10 (save) never prints
  const [newMethod, setNewMethod] = useState('');
  const [localError, setLocalError] = useState<string>();
  const initialized = useRef(false);

  useEffect(() => {
    if (initialized.current || !methods.data) return;
    initialized.current = true;
    const def = boxes.find((b) => b.id === defaultMethodId);
    if (def && def.currency === 'ILS') setAmounts({ [def.id]: formatForeign(total, 'ILS').replace(/,/g, '') });
  }, [methods.data, boxes, defaultMethodId, total]);
  useEffect(() => {
    if (!rates.data) return;
    setRateText((r) => ({ ...Object.fromEntries(rates.data.map((x) => [x.currency, String(x.rateMicro / RATE_SCALE)])), ...r }));
  }, [rates.data]);

  const lines = boxes.map((b) => {
    const t = (amounts[b.id] ?? '').trim();
    let amount: number | null = 0;
    let rateMicro: number | undefined;
    let ils: number | null = 0;
    try {
      amount = t ? parseForeign(t, b.currency) : 0;
      if (amount < 0) amount = null;
    } catch {
      amount = null;
    }
    if (amount && b.currency !== 'ILS') {
      try {
        rateMicro = parseRate(rateText[b.currency] ?? '');
        ils = toIls(amount, b.currency, rateMicro);
      } catch {
        ils = null;
      }
    } else ils = amount;
    return { b, amount, rateMicro, ils };
  });
  const invalid = lines.some((l) => l.amount === null || l.ils === null);
  const paid = lines.reduce((a, l) => a + (l.ils ?? 0), 0);
  const cashIls = lines.filter((l) => l.b.kind === 'cash' && l.b.currency === 'ILS').reduce((a, l) => a + (l.ils ?? 0), 0);
  const change = Math.max(0, paid - total);
  const remaining = Math.max(0, total - paid);
  const changeOk = change <= cashIls;
  const walkInShort = customer.isWalkIn && remaining > 0;
  const overLimit = !customer.isWalkIn && remaining > 0 && customer.balance + remaining > customer.creditLimit;

  const confirm = () => {
    if (invalid) return setLocalError('يوجد مبلغ أو سعر صرف غير صالح');
    if (walkInShort) return setLocalError('الزبون النقدي يجب أن يدفع كامل المبلغ (اختر عميلاً مسجلاً للبيع الآجل)');
    if (!changeOk) return setLocalError('الباقي يُعطى من النقد بالشيكل فقط');
    setLocalError(undefined);
    onConfirm(lines.filter((l) => l.amount).map((l) => ({ methodId: l.b.id, amount: l.amount!, rateMicro: l.rateMicro, reference: refs[l.b.id] || undefined })), template);
  };

  const addMethod = async () => {
    try {
      await api('/api/payment-methods', { body: { name: newMethod } });
      setNewMethod('');
      await qc.invalidateQueries({ queryKey: ['payment-methods'] });
      void qc.invalidateQueries({ queryKey: ['session'] });
    } catch (e) {
      setLocalError(e instanceof ApiError ? e.message : 'تعذر الإضافة');
    }
  };

  return (
    <Dialog open onOpenChange={(o) => !o && !busy && onClose()} title={print ? 'حفظ وطباعة (F12)' : 'حفظ بدون طباعة (F10)'} className="w-[min(860px,calc(100vw-32px))]">
      <div className="flex items-center justify-between rounded-xl bg-bar px-5 py-3 text-white short:py-1.5">
        <span className="text-xl font-bold">صافي الفاتورة</span>
        <span className="num text-4xl font-extrabold short:text-3xl">{shekel(total)}</span>
      </div>
      <div
        className="mt-4 space-y-2"
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            confirm();
          }
        }}
      >
        {lines.map(({ b, ils }, i) => (
          <div key={b.id} className="grid grid-cols-[1.2fr_1fr_1fr_1fr] items-center gap-3">
            <div className="font-bold">{b.name} <span className="text-sm font-normal text-muted">{currencyLabel(b.currency)}</span></div>
            <Input data-autofocus={b.id === defaultMethodId || (!defaultMethodId && i === 0) ? '' : undefined} className="h-11 text-right num" dir="ltr" inputMode="decimal"
              placeholder="0" value={amounts[b.id] ?? ''} onChange={(e) => setAmounts((a) => ({ ...a, [b.id]: e.target.value }))}
              onFocus={(e) => e.currentTarget.select()} />
            {b.currency !== 'ILS' ? (
              <label className="flex items-center gap-2 text-sm text-muted">سعر الصرف
                <Input className="h-11 text-right num" dir="ltr" inputMode="decimal" value={rateText[b.currency] ?? ''} onChange={(e) => setRateText((r) => ({ ...r, [b.currency]: e.target.value }))} />
              </label>
            ) : b.kind === 'electronic' ? (
              <Input className="h-11" placeholder="رقم الحوالة (اختياري)" value={refs[b.id] ?? ''} onChange={(e) => setRefs((r) => ({ ...r, [b.id]: e.target.value }))} />
            ) : <span />}
            <span className="num text-lg font-bold">{b.currency !== 'ILS' && ils ? `= ${shekel(ils)}` : ''}</span>
          </div>
        ))}
      </div>
      {canAddMethod && <div className="mt-3 flex items-center gap-2">
        <Input className="h-11 max-w-xs" placeholder="طريقة دفع إلكترونية جديدة…" value={newMethod} onChange={(e) => setNewMethod(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); if (newMethod.trim()) void addMethod(); } }} />
        <Button variant="outline" disabled={!newMethod.trim()} onClick={() => void addMethod()}><Plus className="size-4" /> إضافة</Button>
      </div>}

      {!customer.isWalkIn && remaining > 0 && (
        <p className={cn('mt-2 text-base', overLimit ? 'font-bold text-warn' : 'text-muted')}>
          رصيد {customer.name} بعد الفاتورة: <span className="num font-bold text-danger">{shekel(customer.balance + remaining)}</span> من حد <span className="num">{shekel(customer.creditLimit)}</span>
          {overLimit && ' — تجاوز الحد الائتماني يحتاج رمز المالك'}
        </p>
      )}

      {/* the confirm row stays visible at the bottom of the dialog, even when the payment lines scroll (small screens);
          the change for the customer and the print choice are part of it, so they are always seen before confirming (3.7) */}
      <DialogActions>
      <div className="grid grid-cols-3 gap-3 text-lg short:gap-2 short:text-base">
        <div className="rounded-xl bg-canvas px-4 py-3 short:py-1.5"><div className="text-sm font-bold text-muted">المدفوع</div><div className="num font-extrabold">{shekel(paid)}</div></div>
        <div className={cn('rounded-xl px-4 py-3 short:py-1.5', change > 0 ? 'bg-warn-bg' : 'bg-canvas')}><div className="text-sm font-bold text-muted">الباقي للزبون</div><div className="num text-xl font-extrabold">{shekel(change)}</div></div>
        <div className={cn('rounded-xl px-4 py-3 short:py-1.5', remaining > 0 ? 'bg-danger/10' : 'bg-canvas')}><div className="text-sm font-bold text-muted">المتبقي على الحساب</div><div className={cn('num font-extrabold', remaining > 0 && 'text-danger')}>{shekel(remaining)}</div></div>
      </div>
      <div className="mt-2 empty:hidden"><ErrorText>{localError ?? error}</ErrorText></div>
      <div className="mt-2 flex flex-wrap items-center justify-end gap-3">
        {print && <div className="me-auto flex flex-wrap items-center gap-2">
          <span className="text-base font-bold text-muted">الطباعة:</span>
          {([['thermal', 'حرارية 80mm'], ['a4', 'A4'], [null, 'بدون طباعة']] as const).map(([k, label]) => (
            <button key={String(k)} onClick={() => setTemplate(k)} className={cn('rounded-lg border-2 px-3 py-1.5 font-bold', template === k ? 'border-primary bg-primary text-on-primary' : 'border-border')}>{label}</button>
          ))}
        </div>}
        <Button variant="outline" size="lg" className="short:h-12" disabled={busy} onClick={onClose}>رجوع <Kbd>Esc</Kbd></Button>
        <Button variant="pay" size="xl" className="short:h-12" disabled={busy || invalid} onClick={confirm}>
          <CheckCircle2 className="size-6" /> {print ? 'حفظ وطباعة' : 'حفظ الفاتورة'} <Kbd className="bg-white/20 text-white">Enter</Kbd>
        </Button>
      </div>
      </DialogActions>
    </Dialog>
  );
}

// ------------------------------------------------------------------ held (F9)

interface Held {
  id: number;
  holdLabel: string | null;
  customer: string;
  total: number;
  lines: number;
  updatedAt: number;
  user: string;
}

export function HeldDialog({ onResume, onClose }: { onResume: (id: number) => void; onClose: () => void }) {
  const qc = useQueryClient();
  const held = useQuery({ queryKey: ['held'], queryFn: () => api<Held[]>('/api/drafts/held') });
  const rows = held.data ?? [];
  const nav = useListNav(rows.length, (i) => onResume(rows[i]!.id));
  const ref = useRef<HTMLDivElement>(null);
  const [deleteError, setDeleteError] = useState<string>();
  const remove = async (id: number) => {
    setDeleteError(undefined);
    try {
      await api(`/api/drafts/${id}`, { method: 'DELETE' });
    } catch (e) {
      setDeleteError(e instanceof ApiError ? e.message : 'تعذر حذف الفاتورة المعلقة');
    }
    void qc.invalidateQueries({ queryKey: ['held'] }); // e.g. already resumed on another till
  };
  return (
    <Dialog open initialFocus={ref} onOpenChange={(o) => !o && onClose()} title={`الفواتير المعلقة (${rows.length})`} description="↑↓ للاختيار ثم Enter للاسترجاع" className="w-[min(760px,calc(100vw-32px))]">
      <div ref={ref} tabIndex={0} onKeyDown={nav.onKeyDown} className="max-h-[55vh] overflow-y-auto rounded-xl border border-border outline-none">
        {rows.map((h, i) => (
          <div key={h.id} onMouseEnter={() => nav.setActive(i)} className={cn('flex items-center gap-4 border-b border-border px-4 py-3 last:border-0', i === nav.active && 'bg-warn-bg')}>
            <button className="flex-1 text-start" onClick={() => onResume(h.id)}>
              <div className="text-lg font-bold">{h.holdLabel ?? h.customer}</div>
              <div className="text-sm text-muted">{h.lines} أسطر · {h.user} · <span className="num">{timeText(h.updatedAt)}</span></div>
            </button>
            <span className="num text-lg font-extrabold">{shekel(h.total)}</span>
            <Button variant="ghost" size="icon" className="text-danger" aria-label="حذف" onClick={() => void remove(h.id)}>
              <Trash2 className="size-5" />
            </Button>
          </div>
        ))}
        {rows.length === 0 && <p className="p-6 text-center text-muted">لا توجد فواتير معلقة</p>}
        {deleteError && <div className="p-3"><ErrorText>{deleteError}</ErrorText></div>}
      </div>
    </Dialog>
  );
}

