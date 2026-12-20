import { formatShekel, parseShekel } from '@herzallah/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { DateInput } from '@/components/ui/date-input';
import { Ban, Pencil, Printer, RotateCcw, Search } from 'lucide-react';
import { useState } from 'react';
import { useAuth } from '@/auth/AuthContext';
import { Button } from '@/components/ui/button';
import { Badge, Select } from '@/components/ui/controls';
import { Dialog } from '@/components/ui/dialog';
import { ErrorText, Field, Input } from '@/components/ui/field';
import { useAskDialog } from '@/components/AskDialog';
import { useRiskConfirm } from '@/components/RiskConfirmDialog';
import { api, ApiError } from '@/lib/api';
import { withBoxConfirm } from '@/lib/box-confirm';
import { cn, dateText, shekel, TIER_LABELS, timeText } from '@/lib/format';
import { a4Html, printInvoice, printReturn, savePdf } from '@/lib/print';
import { copyWhatsAppCard } from '@/lib/whatsapp-card';
import type { Customer, DraftView, PaymentMethod, ProductRow, ReturnDetail, SaleDetail, ShopInfo } from '@/lib/types';
import { fetchShop } from '@/lib/shop';
import { ProductPicker } from '../products/ProductPicker';

type Approve = (actions: string[]) => Promise<string | null>;

/** Runs an API call; on 403 owner_required asks for the owner PIN and retries once with it. */
export async function withApproval<T>(approve: Approve, run: (pin?: string) => Promise<T>): Promise<T | null> {
  try {
    return await run();
  } catch (e) {
    if (e instanceof ApiError && e.code === 'auth.owner_required') {
      const pin = await approve(e.actions);
      if (!pin) return null;
      return run(pin);
    }
    throw e;
  }
}

// ------------------------------------------------------------------ returns (F6)

export function ReturnDialog({ approve, customer, onClose, onDone }: { approve: Approve; customer: Customer | null; onClose: () => void; onDone: (msg: string) => void }) {
  const { user } = useAuth();
  const qc = useQueryClient();
  const methods = useQuery({ queryKey: ['payment-methods'], queryFn: () => api<PaymentMethod[]>('/api/payment-methods') });
  const refundMethods = (methods.data ?? []).filter((m) => m.kind !== 'credit' && m.currency === 'ILS');
  const [number, setNumber] = useState('');
  const [inv, setInv] = useState<SaleDetail | null>(null);
  const [free, setFree] = useState(false);
  const [qty, setQty] = useState<Record<number, string>>({});
  const [customPrice, setCustomPrice] = useState<Record<number, string>>({});
  const [damaged, setDamaged] = useState<Record<number, boolean>>({});
  const [freeLines, setFreeLines] = useState<{ product: ProductRow; unitId: number; qty: string; price: string; damaged: boolean }[]>([]);
  const [refund, setRefund] = useState<string>('cash');
  const [splitToAccount, setSplitToAccount] = useState(true);
  const [methodId, setMethodId] = useState<string>('');
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState<ReturnDetail | null>(null);
  const shop = useQuery({ queryKey: ['shop'], queryFn: fetchShop });
  const ask = useAskDialog();
  const risk = useRiskConfirm();
  const target = inv?.customer ?? customer;

  const load = async () => {
    setError(undefined);
    try {
      const d = await api<SaleDetail>(`/api/sales/by-number/${Number(number)}`);
      setInv(d);
      setQty({});
      setCustomPrice({});
      const hasRem = (d.remaining ?? d.onAccount) > 0;
      setRefund(!d.customer.isWalkIn && hasRem ? 'account' : 'cash');
    } catch (e) {
      setInv(null);
      setError(e instanceof ApiError ? e.message : 'تعذر تحميل الفاتورة');
    }
  };

  const submit = async () => {
    setError(undefined);
    let lines: { invoiceItemId?: number; productId?: number; unitId?: number; qty: number; unitPrice?: number; toDamaged: boolean }[];
    try {
      lines = free
        ? freeLines.map((l) => ({
            productId: l.product.id, unitId: l.unitId, qty: Number(l.qty), toDamaged: l.damaged,
            ...(l.price.trim() ? { unitPrice: parseShekel(l.price) } : {}),
          }))
        : (inv?.items ?? []).filter((i) => Number(qty[i.id] || 0) > 0).map((i) => ({
            invoiceItemId: i.id, qty: Number(qty[i.id]), toDamaged: !!damaged[i.id],
            ...(customPrice[i.id]?.trim() ? { unitPrice: parseShekel(customPrice[i.id]!) } : {}),
          }));
    } catch {
      return setError('سعر الإرجاع غير صالح');
    }
    if (lines.length === 0 || lines.some((l) => !Number.isSafeInteger(l.qty) || l.qty <= 0)) return setError('أدخل كميات صحيحة للمرتجع');
    const ok = await risk.confirm({
      title: 'تأكيد تسجيل مرتجع مبيعات',
      tone: 'warn',
      impacts: [
        refund === 'account'
          ? 'سيُخصم مبلغ المرتجع من رصيد العميل.'
          : splitToAccount && inv && !target?.isWalkIn
            ? `سيُرد نقداً بحد أقصى المدفوع على الفاتورة (${shekel(inv.maxCashRefundable ?? inv.paid)})، والباقي ينزل من حساب العميل.`
            : 'سيخرج مبلغ المرتجع نقداً من الصندوق المختار.',
        'تُعاد الأصناف السليمة إلى نفس دفعات المخزون.',
      ],
      confirmLabel: 'تأكيد وحفظ المرتجع',
    });
    if (!ok.confirmed) return;
    const mId = Number(methodId || refundMethods[0]?.id);
    setBusy(true);
    try {
      const r = await withBoxConfirm(ask.confirm, (allowNegativeBox) => withApproval(approve, (ownerPin) =>
        api<{ number: number; total: number; detail: ReturnDetail }>('/api/returns', {
          body: {
            invoiceId: free ? undefined : inv?.id, customerId: free ? target?.id : undefined, lines, ownerPin, allowNegativeBox,
            refund: refund === 'account' ? { type: 'account' } : { type: 'cash', methodId: mId, splitToAccount: !free && !target?.isWalkIn && splitToAccount },
          },
        }),
      ));
      if (!r) return;
      void qc.invalidateQueries();
      setSaved(r.detail);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'تعذر حفظ المرتجع');
    } finally {
      setBusy(false);
    }
  };

  if (saved) {
    const msg = `مرتجع رقم ${saved.number} بقيمة ${shekel(saved.total)} — ${saved.refundType === 'account' ? 'خُصم من حساب العميل' : 'رُدّ المبلغ للزبون'}`;
    return (
      <Dialog open onOpenChange={(o) => !o && onDone(msg)} title="تم حفظ المرتجع" className="w-[min(560px,calc(100vw-32px))]">
        <p className="mb-5 text-lg font-bold text-primary">{msg}</p>
        <div className="flex flex-wrap justify-end gap-3">
          <Button variant="outline" size="lg" onClick={() => void printReturn(saved, shop.data?.shop ?? null, 'thermal')}><Printer className="size-5" /> طباعة 80mm</Button>
          <Button variant="outline" size="lg" onClick={() => void printReturn(saved, shop.data?.shop ?? null, 'a4')}><Printer className="size-5" /> طباعة A4</Button>
          <Button size="lg" data-autofocus="" onClick={() => onDone(msg)}>إغلاق</Button>
        </div>
      </Dialog>
    );
  }

  return (
    <Dialog open onOpenChange={(o) => !o && !busy && onClose()} title="مرتجع مبيعات (F6)" className="w-[min(1000px,calc(100vw-32px))]">
      {ask.dialog}
      {risk.dialog}
      <div className="mb-4 flex flex-wrap items-end gap-3">
        {!free && (
          <>
            <Field label="رقم الفاتورة">
              <Input autoFocus className="w-48 text-right num" dir="ltr" inputMode="numeric" value={number} onChange={(e) => setNumber(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void load(); } }} />
            </Field>
            <Button size="lg" variant="outline" onClick={() => void load()}><Search className="size-5" /> عرض</Button>
          </>
        )}
        {user?.role === 'owner' && (
          <label className="ms-auto flex items-center gap-2 text-base font-bold">
            <input type="checkbox" className="size-5" checked={free} onChange={(e) => { setFree(e.target.checked); setInv(null); }} />
            مرتجع بدون فاتورة (للعميل الحالي: {customer?.name})
          </label>
        )}
      </div>

      {inv && !free && (
        <>
          <div className="mb-3 rounded-xl bg-canvas px-4 py-2 text-base">
            فاتورة <b className="num">{inv.number}</b> · {inv.customer.name} · {TIER_LABELS[inv.priceTier]} · <span className="num">{inv.date && dateText(inv.date)}</span> · الصافي <b className="num">{shekel(inv.total)}</b>
            {inv.invoiceDiscount > 0 && <span className="text-muted"> (خصم الفاتورة يُوزع نسبياً على المرتجع)</span>}
          </div>
          <table className="w-full text-base">
            <thead className="border-b-2 border-border text-muted">
              <tr><th className="py-2 text-start">الصنف</th><th className="py-2 text-start">الوحدة</th><th className="py-2 text-start">المباع</th><th className="py-2 text-start">المرتجع سابقاً</th><th className="py-2 text-start">كمية المرتجع</th><th className="py-2 text-start">سعر الإرجاع ₪</th><th className="py-2 text-start">تالف؟</th></tr>
            </thead>
            <tbody>
              {inv.items.map((i) => {
                const left = (i.baseQty - i.returnedBase) / i.factor;
                const defaultUnit = i.qty > 0 ? Math.round(i.total / i.qty) : i.unitPrice;
                return (
                  <tr key={i.id} className="border-b border-border">
                    <td className="py-2 font-bold">{i.productName}</td>
                    <td className="py-2">{i.unitName}</td>
                    <td className="py-2">{i.qty}</td>
                    <td className="py-2 text-muted">{i.returnedBase / i.factor || '—'}</td>
                    <td className="py-2">
                      <Input className="h-11 w-24 text-right" dir="ltr" inputMode="numeric" disabled={left <= 0} placeholder={left > 0 ? `≤ ${left}` : 'لا شيء'}
                        value={qty[i.id] ?? ''} onChange={(e) => setQty((q) => ({ ...q, [i.id]: e.target.value }))} />
                    </td>
                    <td className="py-2">
                      <Input className="h-11 w-28 text-right num" dir="ltr" inputMode="decimal" disabled={left <= 0} placeholder={formatShekel(defaultUnit)}
                        value={customPrice[i.id] ?? ''} onChange={(e) => setCustomPrice((p) => ({ ...p, [i.id]: e.target.value }))} />
                    </td>
                    <td className="py-2"><input type="checkbox" className="size-5" checked={!!damaged[i.id]} onChange={(e) => setDamaged((d) => ({ ...d, [i.id]: e.target.checked }))} /></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </>
      )}

      {free && (
        <div className="space-y-3">
          <ProductPicker autoFocus onPick={(p, unitId) => setFreeLines((ls) => [...ls, { product: p, unitId: unitId ?? p.units[0]!.id, qty: '1', price: '', damaged: false }])} />
          {freeLines.map((l, k) => (
            <div key={k} className="flex items-center gap-3">
              <span className="flex-1 font-bold">{l.product.name}</span>
              <Select className="h-11 w-40" value={l.unitId} onChange={(e) => setFreeLines((ls) => ls.map((x, j) => (j === k ? { ...x, unitId: Number(e.target.value) } : x)))}>
                {l.product.units.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
              </Select>
              <Input className="h-11 w-24 text-right" dir="ltr" value={l.qty} onChange={(e) => setFreeLines((ls) => ls.map((x, j) => (j === k ? { ...x, qty: e.target.value } : x)))} />
              <Input className="h-11 w-28 text-right num" dir="ltr" inputMode="decimal" placeholder="السعر ₪" value={l.price} onChange={(e) => setFreeLines((ls) => ls.map((x, j) => (j === k ? { ...x, price: e.target.value } : x)))} />
              <label className="flex items-center gap-1"><input type="checkbox" className="size-5" checked={l.damaged} onChange={(e) => setFreeLines((ls) => ls.map((x, j) => (j === k ? { ...x, damaged: e.target.checked } : x)))} /> تالف</label>
            </div>
          ))}
        </div>
      )}

      {(inv || free) && (
        <div className="mt-4 flex flex-wrap items-end gap-3">
          <Field label="رد المبلغ">
            <Select className="w-56" value={refund} onChange={(e) => setRefund(e.target.value)}>
              <option value="cash">نقداً / إلكترونياً</option>
              {!target?.isWalkIn && <option value="account">خصم من حساب العميل</option>}
            </Select>
          </Field>
          {refund === 'cash' && (
            <Field label="من صندوق">
              <Select className="w-56" value={methodId} onChange={(e) => setMethodId(e.target.value)}>
                {refundMethods.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
              </Select>
            </Field>
          )}
          {refund === 'cash' && inv && !free && !target?.isWalkIn && (
            <label className="flex items-center gap-2 text-sm font-bold text-warn">
              <input type="checkbox" checked={splitToAccount} onChange={(e) => setSplitToAccount(e.target.checked)} />
              الحد النقدي <span className="num">{shekel(inv.maxCashRefundable ?? inv.paid)}</span> (الباقي على الحساب)
            </label>
          )}
          <Button size="lg" className="ms-auto" disabled={busy} onClick={() => void submit()}><RotateCcw className="size-5" /> حفظ المرتجع</Button>
        </div>
      )}
      <div className="mt-4"><ErrorText>{error}</ErrorText></div>
    </Dialog>
  );
}

// ------------------------------------------------------------------ previous invoices

interface SaleRow {
  id: number;
  number: number;
  version: number;
  status: string;
  postedAt: number;
  customer: string;
  tier: 'retail' | 'wholesale' | 'super_wholesale';
  total: number;
  onAccount: number;
  user: string;
  returns: number;
}

export function InvoicesDialog({ approve, onClose, onEdit }: { approve: Approve; onClose: () => void; onEdit: (d: DraftView) => void }) {
  const { user } = useAuth();
  const qc = useQueryClient();
  const shop = useQuery({ queryKey: ['shop'], queryFn: fetchShop });
  const ask = useAskDialog();
  const today = new Date();
  const [date, setDate] = useState(`${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`);
  const [q, setQ] = useState('');
  const [view, setView] = useState<'sales' | 'returns'>('sales');
  const list = useQuery({ queryKey: ['sales', date, q], queryFn: () => api<SaleRow[]>(`/api/sales?date=${date}${q ? `&q=${encodeURIComponent(q)}` : ''}`) });
  const returns = useQuery({
    queryKey: ['returns', date], enabled: view === 'returns',
    queryFn: () => api<{ id: number; number: number; status?: 'posted' | 'voided'; createdAt: number; invoiceNumber: number | null; customer: string; total: number; refundType: string; user: string }[]>(`/api/returns?date=${date}`),
  });
  const reprintReturn = async (id: number, template: 'thermal' | 'a4') => printReturn(await api<ReturnDetail>(`/api/returns/${id}`), shop.data?.shop ?? null, template);
  const [error, setError] = useState<string>();
  const [discInvoice, setDiscInvoice] = useState<SaleRow | null>(null);
  const [discAmt, setDiscAmt] = useState('');
  const [discReason, setDiscReason] = useState('');
  const [discBusy, setDiscBusy] = useState(false);
  const postSaleDiscount = async () => {
    if (!discInvoice) return;
    let amt: number;
    try { amt = parseShekel(discAmt); } catch { return setError('قيمة الخصم غير صالحة'); }
    if (amt <= 0) return setError('أدخل قيمة خصم أكبر من صفر');
    setError(undefined);
    setDiscBusy(true);
    try {
      await api('/api/credit-notes/sale', { body: { invoiceId: discInvoice.id, amount: amt, reason: discReason.trim() || undefined } });
      setDiscInvoice(null);
      setDiscAmt('');
      setDiscReason('');
      void qc.invalidateQueries();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'تعذر تسجيل الخصم اللاحق');
    } finally {
      setDiscBusy(false);
    }
  };
  const doVoidReturn = async (ret: { id: number; number: number; customer: string; total: number }) => {
    const ok = await ask.confirm({
      title: `إلغاء مرتجع مبيعات رقم ${ret.number}`,
      message: `سيتم إلغاء مرتجع «${ret.customer}» بقيمة ${shekel(ret.total)} وعكس المخزون والحساب والصندوق.`,
      confirmLabel: 'إلغاء المرتجع',
      danger: true,
    });
    if (!ok) return;
    setError(undefined);
    try {
      await api(`/api/returns/${ret.id}/void`, { body: { reason: 'إلغاء من سجل المرتجعات' } });
      void qc.invalidateQueries();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'تعذر إلغاء المرتجع');
    }
  };

  const reprint = async (id: number, template: 'thermal' | 'a4') => {
    const d = await api<SaleDetail>(`/api/sales/${id}`);
    await printInvoice(d, shop.data?.shop ?? null, template, shop.data?.shop?.invoiceFooter);
  };
  const invoicePdf = async (id: number) => {
    const d = await api<SaleDetail>(`/api/sales/${id}`);
    await savePdf(a4Html(d, shop.data?.shop ?? null), `فاتورة-${d.number}.pdf`);
  };
  const invoiceImage = async (id: number) => {const d=await api<SaleDetail>(`/api/sales/${id}`);await copyWhatsAppCard({shopName:shop.data?.shop?.name??'حرز الله',logo:shop.data?.shop?.logo,partyName:d.customer.name,document:`فاتورة مبيعات رقم ${d.number}`,previousBalance:d.previousBalance,amount:d.total,currentBalance:d.currentBalance})};
  const doVoid = async (row: SaleRow) => {
    setError(undefined);
    try {
      const r = await withBoxConfirm(ask.confirm, (allowNegativeBox) =>
        withApproval(approve, (ownerPin) => api(`/api/sales/${row.id}/void`, { body: { ownerPin, allowNegativeBox, reason: 'إلغاء من شاشة الفواتير' } })));
      if (r) void qc.invalidateQueries();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'تعذر الإلغاء');
    }
  };
  const edit = async (row: SaleRow) => {
    setError(undefined);
    try {
      onEdit(await api<DraftView>(`/api/sales/${row.id}/edit`, { body: {} }));
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'تعذر فتح الفاتورة للتعديل');
    }
  };

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()} title="الفواتير السابقة (F7)" className="w-[min(1200px,calc(100vw-32px))]">
      {ask.dialog}
      <div className="mb-3 flex gap-3">
        <div className="inline-flex shrink-0 rounded-xl border border-border p-1">
          {(['sales', 'returns'] as const).map((v) => (
            <button key={v} onClick={() => setView(v)} className={cn('rounded-lg px-4 py-2 font-bold', view === v ? 'bg-primary text-on-primary' : 'text-muted')}>{v === 'sales' ? 'الفواتير' : 'سجل المرتجعات'}</button>
          ))}
        </div>
        <DateInput className="w-52" value={date} onChange={(v) => setDate(v)} />
        {view === 'sales' && <Input autoFocus placeholder="رقم الفاتورة أو اسم العميل…" value={q} onChange={(e) => setQ(e.target.value)} />}
      </div>
      <ErrorText>{error}</ErrorText>
      {view === 'returns' && (
        <div className="max-h-[60vh] overflow-y-auto">
          <table className="w-full text-base">
            <thead className="sticky top-0 bg-bar text-white"><tr><th className="px-3 py-2 text-start">رقم المرتجع</th><th className="px-2 py-2 text-start">الوقت</th><th className="px-2 py-2 text-start">الفاتورة</th><th className="px-2 py-2 text-start">العميل</th><th className="px-2 py-2 text-start">القيمة</th><th className="px-2 py-2 text-start">الرد</th><th className="px-2 py-2 text-start">طباعة</th></tr></thead>
            <tbody>
              {returns.data?.map((r) => (
                <tr key={r.id} className={cn('border-b border-border', r.status === 'voided' && 'text-muted line-through decoration-danger/60')}>
                  <td className="px-3 py-2 font-bold"><span className="num">{r.number}</span></td>
                  <td className="px-2 py-2"><span className="num">{timeText(r.createdAt)}</span></td>
                  <td className="px-2 py-2"><span className="num">{r.invoiceNumber ?? '—'}</span></td>
                  <td className="px-2 py-2 font-bold">{r.customer}</td>
                  <td className="px-2 py-2"><span className="num font-extrabold">{shekel(r.total)}</span></td>
                  <td className="px-2 py-2">{r.refundType === 'account' ? 'على الحساب' : 'نقداً'}</td>
                  <td className="px-2 py-1.5 no-underline"><div className="flex flex-wrap items-center gap-1">
                    {r.status === 'voided' ? <Badge tone="danger">ملغى</Badge> : (
                      <>
                        <Button variant="outline" onClick={() => void reprintReturn(r.id, 'thermal')}><Printer className="size-4" /> 80mm</Button>
                        <Button variant="outline" onClick={() => void reprintReturn(r.id, 'a4')}><Printer className="size-4" /> A4</Button>
                        {user?.role === 'owner' && <Button variant="danger" onClick={() => void doVoidReturn(r)}><Ban className="size-4" /> إلغاء</Button>}
                      </>
                    )}
                  </div></td>
                </tr>
              ))}
            </tbody>
          </table>
          {returns.data?.length === 0 && <p className="p-6 text-center text-muted">لا توجد مرتجعات في هذا اليوم</p>}
        </div>
      )}
      {view === 'sales' && <div className="max-h-[60vh] overflow-y-auto">
        <table className="w-full text-base">
          <thead className="sticky top-0 bg-bar text-white">
            <tr><th className="px-3 py-2 text-start">رقم</th><th className="px-2 py-2 text-start">الوقت</th><th className="px-2 py-2 text-start">العميل</th><th className="px-2 py-2 text-start">النوع</th>
              <th className="px-2 py-2 text-start">الصافي</th><th className="px-2 py-2 text-start">على الحساب</th><th className="px-2 py-2 text-start">الكاشير</th><th className="px-2 py-2 text-start">إجراءات</th></tr>
          </thead>
          <tbody>
            {list.data?.map((r) => (
              <tr key={r.id} className={cn('border-b border-border', r.status === 'voided' && 'text-muted line-through decoration-danger/60')}>
                <td className="px-3 py-2 font-bold"><span className="num">{r.number}</span>{r.version > 1 && <Badge tone="primary">معدّلة {r.version}</Badge>}</td>
                <td className="px-2 py-2"><span className="num">{timeText(r.postedAt)}</span></td>
                <td className="px-2 py-2 font-bold">{r.customer}</td>
                <td className="px-2 py-2">{TIER_LABELS[r.tier]}</td>
                <td className="px-2 py-2"><span className="num font-extrabold">{shekel(r.total)}</span></td>
                <td className="px-2 py-2">{r.onAccount > 0 ? <span className="num font-bold text-danger">{shekel(r.onAccount)}</span> : '—'}</td>
                <td className="px-2 py-2 text-muted">{r.user}</td>
                <td className="px-2 py-1.5 no-underline">
                  {r.status === 'voided' ? <Badge tone="danger">ملغاة</Badge> : (
                    <div className="flex flex-wrap gap-1">
                      <Button variant="outline" title="طباعة حرارية" onClick={() => void reprint(r.id, 'thermal')}><Printer className="size-4" /> 80mm</Button>
                      <Button variant="outline" title="طباعة A4" onClick={() => void reprint(r.id, 'a4')}><Printer className="size-4" /> A4</Button>
                      <Button variant="outline" title="تصدير PDF" onClick={() => void invoicePdf(r.id)}>PDF</Button>
                      <Button variant="outline" title="نسخ كصورة للواتساب" onClick={() => void invoiceImage(r.id)}>واتساب</Button>
                      {r.returns === 0 && <Button variant="danger" onClick={() => void doVoid(r)}><Ban className="size-4" /> إلغاء</Button>}
                      {user?.role === 'owner' && r.returns === 0 && <Button variant="outline" onClick={() => void edit(r)}><Pencil className="size-4" /> تعديل</Button>}
                      {user?.role === 'owner' && <Button variant="outline" onClick={() => { setDiscInvoice(r); setDiscAmt(''); setDiscReason(''); setError(undefined); }}>خصم لاحق</Button>}
                      {r.returns > 0 && <Badge tone="warn">عليها مرتجع</Badge>}
                    </div>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {list.data?.length === 0 && <p className="p-6 text-center text-muted">لا توجد فواتير في هذا اليوم</p>}
      </div>}
      {discInvoice && (
        <Dialog open onOpenChange={(o) => !o && !discBusy && setDiscInvoice(null)} title={`خصم لاحق على فاتورة رقم ${discInvoice.number}`} description={`${discInvoice.customer} · إجمالي الفاتورة ${shekel(discInvoice.total)}`} className="w-[min(520px,calc(100vw-32px))]">
          <div className="space-y-3">
            <Field label="قيمة الخصم اللاحق ₪"><Input autoFocus className="h-11 text-right num" dir="ltr" inputMode="decimal" value={discAmt} onChange={(e) => setDiscAmt(e.target.value)} /></Field>
            <Field label="السبب (اختياري)"><Input className="h-11" placeholder="خصم تسوية / اتفاق لاحق…" value={discReason} onChange={(e) => setDiscReason(e.target.value)} /></Field>
            <ErrorText>{error}</ErrorText>
            <div className="flex justify-end gap-2 pt-2">
              <Button variant="outline" disabled={discBusy} onClick={() => setDiscInvoice(null)}>إلغاء</Button>
              <Button variant="pay" disabled={discBusy} onClick={() => void postSaleDiscount()}>حفظ الخصم</Button>
            </div>
          </div>
        </Dialog>
      )}
    </Dialog>
  );
}
