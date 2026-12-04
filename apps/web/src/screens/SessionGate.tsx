import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Check, Clock, Copy, DoorOpen, Image as ImageIcon, Lock } from 'lucide-react';
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { formatForeign, parseForeign } from '@herzallah/shared';
import { useAuth } from '@/auth/AuthContext';
import { Button } from '@/components/ui/button';
import { Dialog, DialogActions } from '@/components/ui/dialog';
import { ErrorText, Input } from '@/components/ui/field';
import { api, ApiError } from '@/lib/api';
import { cn, currencyLabel, dateText, money } from '@/lib/format';
import { closeDayHtml, printHtml } from '@/lib/print';
import type { Currency, Dashboard, PaymentMethod, SessionState, ShopInfo } from '@/lib/types';
import { fetchShop } from '@/lib/shop';
import { buildShiftDigestText, copyShiftDigestCard, type ShiftDigestCardInput } from '@/lib/whatsapp-card';

/** Parses a typed amount in a currency; returns null when invalid, 0 when empty. */
function parseAmount(text: string, currency: Currency): number | null {
  if (text.trim() === '') return 0;
  try {
    const v = parseForeign(text, currency);
    return v < 0 ? null : v;
  } catch {
    return null;
  }
}

function AmountRow({ label, currency, value, onChange, extra, invalid }: { label: string; currency: Currency; value: string; onChange: (v: string) => void; extra?: ReactNode; invalid?: boolean }) {
  return (
    <div className="grid grid-cols-[1fr_200px] items-center gap-4 border-b border-border py-3 last:border-0 short:py-1.5">
      <div>
        <div className="text-lg font-bold">{label}</div>
        <div className="text-sm text-muted short:hidden">{currencyLabel(currency)}</div>
        {extra}
      </div>
      <Input inputMode="decimal" dir="ltr" aria-label={label} className={cn('text-left num short:h-10', invalid && 'border-danger')} placeholder="0" value={value} onChange={(e) => onChange(e.target.value)} />
    </div>
  );
}

/** Mandatory "open day" dialog (spec §11): floats per box, pre-filled from the last close. */
function OpenDayDialog({ onDone, onSkip }: { onDone: () => void; onSkip?: () => void }) {
  const methods = useQuery({ queryKey: ['payment-methods'], queryFn: () => api<PaymentMethod[]>('/api/payment-methods') });
  const suggested = useQuery({ queryKey: ['suggested-floats'], queryFn: () => api<{ methodId: number; amount: number | null }[]>('/api/session/suggested-floats') });
  const boxes = useMemo(() => (methods.data ?? []).filter((m) => m.kind !== 'credit'), [methods.data]);
  const [values, setValues] = useState<Record<number, string>>({});
  const [error, setError] = useState<string>();

  useEffect(() => {
    if (!methods.data || !suggested.data) return;
    const init: Record<number, string> = {};
    for (const b of boxes) {
      const s = suggested.data.find((x) => x.methodId === b.id)?.amount;
      init[b.id] = s ? formatForeign(s, b.currency).replace(/,/g, '') : '';
    }
    setValues(init);
  }, [methods.data, suggested.data, boxes]);

  const parsed = boxes.map((b) => ({ b, v: parseAmount(values[b.id] ?? '', b.currency) }));
  const invalid = parsed.some((p) => p.v === null);

  const open = useMutation({
    mutationFn: () => api('/api/session/open', { body: { floats: parsed.filter((p) => p.v).map((p) => ({ methodId: p.b.id, amount: p.v })) } }),
    onSuccess: onDone,
    onError: (e) => setError(e instanceof ApiError ? e.message : 'تعذر فتح اليوم'),
  });

  return (
    <Dialog open dismissable={!!onSkip} onOpenChange={(o) => !o && onSkip?.()} title={<span className="flex items-center gap-2"><DoorOpen className="size-7" /> فتح اليوم</span>} description="أدخل المبلغ الموجود في كل صندوق قبل بدء البيع. الصناديق الفارغة اتركها صفراً.">
      <div className="mb-2">
        {boxes.map((b) => (
          <AmountRow key={b.id} label={b.name} currency={b.currency} value={values[b.id] ?? ''} invalid={parseAmount(values[b.id] ?? '', b.currency) === null} onChange={(v) => setValues((s) => ({ ...s, [b.id]: v }))} />
        ))}
      </div>
      {/* the confirm button stays on screen (1093 × 544): the box list scrolls above it */}
      <DialogActions>
        <div className="mb-2 empty:hidden"><ErrorText>{error ?? (invalid ? 'يوجد مبلغ غير صالح' : undefined)}</ErrorText></div>
        <div className="flex flex-wrap gap-2">
          <Button size="lg" className="min-w-0 flex-1 short:h-12" disabled={invalid || open.isPending || boxes.length === 0} onClick={() => open.mutate()}>
            <DoorOpen className="size-6" /> فتح اليوم وبدء العمل
          </Button>
          {onSkip && <SkipButton onClick={onSkip} />}
        </div>
      </DialogActions>
    </Dialog>
  );
}

/** Close-day dialog shared by the cash screen, header and stale-day gate. */
export function CloseDayDialog({ state, mandatory, onDone, onCancel, onSkip }: { state: SessionState; mandatory?: boolean; onDone: () => void; onCancel?: () => void; onSkip?: () => void }) {
  const { user } = useAuth();
  const shop = useQuery({ queryKey: ['shop'], queryFn: fetchShop });
  const dashboard = useQuery({ queryKey: ['dashboard'], queryFn: () => api<Dashboard>('/api/dashboard') });
  const [values, setValues] = useState<Record<number, string>>({});
  const [error, setError] = useState<string>();
  const [toast, setToast] = useState<string | null>(null);
  const rows = state.boxes.map((b) => {
    const counted = parseAmount(values[b.methodId] ?? '', b.currency);
    return { b, counted, filled: (values[b.methodId] ?? '').trim() !== '' };
  });
  const ready = rows.every((r) => r.filled && r.counted !== null);

  const getDigest = (): ShiftDigestCardInput => {
    const cashBox = state.boxes.find((b) => b.kind === 'cash' && b.currency === 'ILS') ?? state.boxes[0];
    const electronicTransfers = state.boxes
      .filter((b) => b.kind === 'electronic')
      .map((b) => ({ name: b.name, amount: b.incoming }));
    const countedVal = parseAmount(values[cashBox?.methodId ?? 0] ?? '', cashBox?.currency ?? 'ILS');
    const cashVariance = countedVal !== null && cashBox ? countedVal - cashBox.expected : null;

    return {
      shopName: shop.data?.shop?.name ?? 'حرز الله - عالم النظافة',
      logo: shop.data?.shop?.logo,
      dateText: dateText(state.session!.businessDate),
      totalSales: dashboard.data?.salesTotal ?? 0,
      cashCollected: cashBox?.incoming ?? 0,
      expectedCash: cashBox?.expected ?? 0,
      cashVariance,
      electronicTransfers,
      dailyExpenses: dashboard.data?.owner?.expenses ?? 0,
      estimatedNetProfit: user?.role === 'owner' ? (dashboard.data?.owner?.netProfit ?? null) : null,
    };
  };

  const handleCopyCard = async () => {
    try {
      await copyShiftDigestCard(getDigest());
      setToast('تم نسخ بطاقة ملخص الوردية كصورة للواتساب بنجاح 📋');
      setTimeout(() => setToast(null), 3500);
    } catch (e) {
      setToast('تعذر نسخ الصورة: ' + (e instanceof Error ? e.message : 'خطأ غير معروف'));
    }
  };

  const handleCopyText = async () => {
    try {
      const text = buildShiftDigestText(getDigest());
      await navigator.clipboard.writeText(text);
      setToast('تم نسخ نص ملخص الوردية للواتساب بنجاح 📋');
      setTimeout(() => setToast(null), 3500);
    } catch (e) {
      setToast('تعذر نسخ النص: ' + (e instanceof Error ? e.message : 'خطأ غير معروف'));
    }
  };

  const close = useMutation({
    mutationFn: () => api<{ boxes: { methodId: number; expected: number; counted: number; variance: number }[] }>(
      '/api/session/close', { body: { counts: rows.map((r) => ({ methodId: r.b.methodId, counted: r.counted })) } }),
    onSuccess: (result) => {
      const boxes = result.boxes.flatMap((count) => {
        const box = state.boxes.find((b) => b.methodId === count.methodId);
        return box ? [{ ...box, ...count }] : [];
      });
      if (state.session) void printHtml(closeDayHtml(shop.data?.shop ?? null, state.session.businessDate, boxes));
      onDone();
    },
    onError: (e) => setError(e instanceof ApiError ? e.message : 'تعذر إغلاق اليوم'),
  });

  return (
    <Dialog
      open
      dismissable={!mandatory || !!onSkip}
      onOpenChange={(o) => !o && (mandatory ? onSkip?.() : onCancel?.())}
      title={<span className="flex items-center gap-2"><Lock className="size-7" /> إغلاق يوم {state.session ? dateText(state.session.businessDate) : ''}</span>}
      description="عُدّ المبلغ الفعلي في كل صندوق وأدخله. سيظهر العجز أو الزيادة تلقائياً."
      className="w-[min(760px,calc(100vw-32px))]"
    >
      {mandatory && (
        <div className="mb-4 flex items-center gap-3 rounded-xl bg-warn-bg px-4 py-3 text-base font-bold text-warn">
          <AlertTriangle className="size-6 shrink-0" /> يوم {state.session && dateText(state.session.businessDate)} لم يُغلق. يجب إغلاقه بالعدّ قبل فتح يوم جديد.
        </div>
      )}
      <table className="mb-4 w-full text-base">
        <thead>
          <tr className="border-b-2 border-border text-muted">
            <th className="py-2 text-start">الصندوق</th>
            <th className="py-2 text-start">المتوقع</th>
            <th className="w-44 py-2 text-start">الفعلي</th>
            <th className="py-2 text-start">الفرق</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(({ b, counted, filled }) => {
            const diff = filled && counted !== null ? counted - b.expected : null;
            return (
              <tr key={b.methodId} className="border-b border-border">
                <td className="py-2 font-bold">{b.name}</td>
                <td className="py-2 font-semibold"><span className="num">{money(b.expected, b.currency)}</span></td>
                <td className="py-2">
                  <Input inputMode="decimal" dir="ltr" className={cn('h-11 text-left num', filled && counted === null && 'border-danger')} value={values[b.methodId] ?? ''} onChange={(e) => setValues((s) => ({ ...s, [b.methodId]: e.target.value }))} />
                </td>
                <td className={cn('py-2 font-extrabold', diff === null ? 'text-muted' : diff < 0 ? 'text-danger' : diff > 0 ? 'text-warn' : 'text-ink')}>
                  {diff === null ? '—' : diff === 0 ? 'مطابق' : <>{diff > 0 ? 'زيادة ' : 'عجز '}<span className="num">{money(Math.abs(diff), b.currency)}</span></>}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {toast && (
        <div className="mb-3 flex items-center gap-2 rounded-xl bg-slate-900/90 px-4 py-2.5 text-sm font-bold text-teal-300">
          <Check className="size-4 text-teal-400" />
          <span>{toast}</span>
        </div>
      )}
      {/* the action row stays visible at the bottom of the dialog when the box list scrolls (small screens) */}
      <div className="sticky -bottom-6 z-10 -mx-6 -mb-6 border-t border-border bg-surface px-6 pb-6 pt-3 short:-bottom-4 short:-mx-4 short:-mb-4 short:px-4 short:pb-4">
      <div className="mb-2"><ErrorText>{error}</ErrorText></div>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" size="md" onClick={() => void handleCopyCard()} title="نسخ ملخص الوردية كصورة للواتساب">
            <ImageIcon className="size-4" /> نسخ كصورة للواتساب
          </Button>
          <Button type="button" variant="outline" size="md" onClick={() => void handleCopyText()} title="نسخ ملخص الوردية كنص للواتساب">
            <Copy className="size-4" /> نسخ النص
          </Button>
        </div>
        <div className="flex flex-wrap gap-2">
          {mandatory && onSkip && <SkipButton onClick={onSkip} />}
          <Button size="lg" className="min-w-44" disabled={!ready || close.isPending} onClick={() => close.mutate()}>
            <Lock className="size-6" /> إغلاق اليوم
          </Button>
        </div>
      </div>
      </div>
    </Dialog>
  );
}

function SkipButton({ onClick }: { onClick: () => void }) {
  return (
    <Button size="lg" variant="outline" className="short:h-12" onClick={onClick} title="تصفح الشاشات الآن، وافتح أو أغلق اليوم لاحقاً من الشريط العلوي">
      <Clock className="size-5" /> تجاهل مؤقتاً
    </Button>
  );
}

type Attention = 'open' | 'stale' | null;
const GateCtx = createContext<{ attention: Attention; businessDate: string | null; reopen: () => void }>({ attention: null, businessDate: null, reopen: () => {} });

/** What the day needs (no open day / a stale day to close) and the one-click way back to its dialog. */
export function useSessionGate() {
  return useContext(GateCtx);
}

/** Fired by `lib/api.ts` when the server answers `session.none_open`: the open-day dialog comes back by itself. */
export const SESSION_REQUIRED_EVENT = 'herzallah:session-required';

/**
 * Asks to open the day (or close a stale one) — the user may skip it for this login to browse reports, products, customers,
 * purchases, settings. While skipped, a non-blocking bar under the header says what is missing with a button that reopens
 * the dialog; the server still refuses every operation that needs an open day (requireOpenSession), and such a refusal
 * reopens the dialog too. Logging out and in again starts with the dialog (the gate remounts).
 */
export function SessionGate({ children, hideBanner }: { children: ReactNode; hideBanner?: boolean }) {
  const qc = useQueryClient();
  const session = useQuery({ queryKey: ['session'], queryFn: () => api<SessionState>('/api/session'), refetchInterval: 60_000 });
  const [skipped, setSkipped] = useState<Attention>(null);
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['session'] });
    void qc.invalidateQueries({ queryKey: ['dashboard'] });
    void qc.invalidateQueries({ queryKey: ['suggested-floats'] });
  };
  const s = session.data;
  const attention: Attention = !s ? null : !s.session ? 'open' : s.stale ? 'stale' : null;
  const reopen = useCallback(() => {
    setSkipped(null);
    void qc.invalidateQueries({ queryKey: ['session'] });
  }, [qc]);
  useEffect(() => {
    window.addEventListener(SESSION_REQUIRED_EVENT, reopen);
    return () => window.removeEventListener(SESSION_REQUIRED_EVENT, reopen);
  }, [reopen]);
  const ctx = useMemo(() => ({ attention, businessDate: s?.session?.businessDate ?? null, reopen }), [attention, s?.session?.businessDate, reopen]);

  if (session.isLoading) return <div className="grid min-h-[60vh] place-items-center text-xl text-muted">جارٍ التحميل…</div>;
  if (session.isError) return <div className="p-8"><ErrorText>تعذر قراءة حالة اليوم من الخادم المحلي.</ErrorText></div>;
  // a skip only covers the situation that was skipped (opening a day, then finding it stale later, asks again)
  const showDialog = attention !== null && skipped !== attention;
  return (
    <GateCtx.Provider value={ctx}>
      {attention && !showDialog && !hideBanner && <SessionBanner attention={attention} businessDate={ctx.businessDate} onOpen={reopen} />}
      {children}
      {showDialog && attention === 'open' && <OpenDayDialog onDone={refresh} onSkip={() => setSkipped('open')} />}
      {showDialog && attention === 'stale' && <CloseDayDialog state={s!} mandatory onDone={refresh} onSkip={() => setSkipped('stale')} />}
    </GateCtx.Provider>
  );
}

/** The non-blocking reminder (under the sticky header, or inline on the POS screen). */
export function SessionBanner({ attention, businessDate, onOpen, className }: { attention: 'open' | 'stale'; businessDate: string | null; onOpen: () => void; className?: string }) {
  return (
    <div role="status" className={cn('sticky z-20 -mx-5 -mt-5 mb-4 flex flex-wrap items-center gap-3 border-b border-warn/40 bg-warn-bg px-5 py-2 text-base font-bold text-warn', className)} style={{ top: 'var(--header-h)' }}>
      <AlertTriangle className="size-5 shrink-0" />
      <span className="min-w-0 flex-1">
        {attention === 'open'
          ? 'اليوم غير مفتوح: يمكنك تصفح الشاشات، لكن البيع والقبض والصرف وكل عملية على الصندوق تحتاج فتح اليوم.'
          : <>يوم <span className="num">{businessDate ? dateText(businessDate) : ''}</span> لم يُغلق بعد. أغلقه بالعدّ قبل بدء يوم جديد.</>}
      </span>
      <Button size="md" onClick={onOpen}>
        {attention === 'open' ? <><DoorOpen className="size-5" /> فتح اليوم الآن</> : <><Lock className="size-5" /> إغلاق اليوم الآن</>}
      </Button>
    </div>
  );
}
