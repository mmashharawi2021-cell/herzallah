import { formatScaled, parseForeign, parseRate } from '@herzallah/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, Copy, Image as ImageIcon } from 'lucide-react';
import { useState, type ComponentProps } from 'react';
import { useAuth } from '@/auth/AuthContext';
import { useOwnerApproval } from '@/components/OwnerPinDialog';
import { useAskDialog } from '@/components/AskDialog';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Field, Input } from '@/components/ui/field';
import { api, ApiError } from '@/lib/api';
import { withBoxConfirm } from '@/lib/box-confirm';
import { currencyLabel, dateText, money, timeText } from '@/lib/format';
import type { Currency, Dashboard, SessionBox, SessionState, ShopInfo } from '@/lib/types';
import { buildShiftDigestText, copyShiftDigestCard, type ShiftDigestCardInput } from '@/lib/whatsapp-card';
import { fetchShop } from '@/lib/shop';
import { CloseDayDialog } from '../SessionGate';

const TYPES: Record<string, string> = {
  sale: 'بيع', sale_void: 'إلغاء بيع', sale_return: 'مرتجع بيع', receipt: 'سند قبض',
  payment: 'سند صرف', purchase: 'شراء', purchase_return: 'مرتجع شراء', expense: 'مصروف',
  transfer: 'تحويل بين الصناديق', owner_deposit: 'إيداع المالك', owner_withdrawal: 'سحب المالك',
  opening_float: 'عهدة افتتاحية',
  receipt_void: 'إلغاء سند قبض', payment_void: 'إلغاء سند صرف', expense_void: 'إلغاء مصروف',
  admin: 'حركة إدارية',
};
/** Supplier-related movements arrive masked as `admin` in a cashier session (amount only, no supplier details). */
const SUPPLIER_TYPES = ['purchase', 'purchase_return', 'payment', 'payment_void'];
/** Documents the owner can cancel from the movement card (reversing entries; the document stays as «ملغى»). */
const CANCELLABLE: Record<string, (docId: number) => string> = {
  receipt: (id) => `/api/vouchers/${id}/void`, payment: (id) => `/api/vouchers/${id}/void`, expense: (id) => `/api/expenses/${id}/void`,
};
const typeLabel = (m: { type: string; direction: string }) =>
  m.type === 'admin' ? (m.direction === 'in' ? 'قبض إداري في الصندوق' : 'صرف إداري من الصندوق') : TYPES[m.type] ?? 'حركة صندوق';
type Operation = 'expense' | 'transfer' | 'owner_deposit' | 'owner_withdrawal';
type Category = { id: number; name: string };
type Movement = {
  id: number; methodId: number; boxName: string; type: string; docId: number | null;
  direction: 'in' | 'out'; currency: Currency; amount: number; ilsAmount: number; rateMicro: number;
  createdAt: number; userName: string; reference: string | null; documentNumber: number | null;
  category: string | null; expenseNotes: string | null; transferNotes: string | null;
  /** receipt / payment / expense rows: 'posted' or 'voided'. */
  status?: string | null;
};

function Select(props: ComponentProps<'select'>) {
  return <select className="h-12 w-full rounded-xl border-2 border-border bg-surface px-3 text-base outline-none focus:border-primary" {...props} />;
}

function BoxOptions({ boxes }: { boxes: SessionBox[] }) {
  return <>{boxes.map((b) => <option key={b.methodId} value={b.methodId}>{b.name} · {currencyLabel(b.currency)}</option>)}</>;
}

function CashEntry({ operation, boxes, onClose }: { operation: Operation; boxes: SessionBox[]; onClose: () => void }) {
  const qc = useQueryClient();
  const approval = useOwnerApproval();
  const boxAsk = useAskDialog();
  const [method, setMethod] = useState('');
  const [destination, setDestination] = useState('');
  const [category, setCategory] = useState('');
  const [amount, setAmount] = useState('');
  const [rate, setRate] = useState<string>();
  const [notes, setNotes] = useState('');
  const isExpense = operation === 'expense';
  const isTransfer = operation === 'transfer';
  // every box: expenses, transfers and the owner's deposits / withdrawals (cash, bank, wallets)
  const eligible = boxes;
  const box = eligible.find((b) => b.methodId === Number(method));
  const targets = box ? boxes.filter((b) => b.currency === box.currency && b.methodId !== box.methodId) : [];
  const foreign = box !== undefined && box.currency !== 'ILS';
  const categories = useQuery({
    queryKey: ['expense-categories'], queryFn: () => api<Category[]>('/api/expense-categories'), enabled: isExpense,
  });
  const rates = useQuery({
    queryKey: ['exchange-rates'], queryFn: () => api<{ currency: Currency; rateMicro: number }[]>('/api/exchange-rates'),
  });
  const suggested = rates.data?.find((r) => r.currency === box?.currency);
  const rateText = rate ?? (suggested ? formatScaled(suggested.rateMicro, 6).replaceAll(',', '') : '');
  const save = useMutation({
    mutationFn: async () => {
      if (!box) return false;
      const payment = { methodId: box.methodId, amount: parseForeign(amount, box.currency), rateMicro: foreign ? parseRate(rateText) : undefined };
      if (payment.amount <= 0) throw new Error('أدخل مبلغاً أكبر من صفر');
      if (isExpense) {
        const post = (ownerPin?: string, allowNegativeBox?: true) => api('/api/expenses', { body: { categoryId: Number(category), payment, notes, ownerPin, allowNegativeBox } });
        const done = await withBoxConfirm(boxAsk.confirm, async (allowNegativeBox) => {
          try {
            await post(undefined, allowNegativeBox);
          } catch (err) {
            // a cashier: above the limit or more than the box holds → owner PIN
            if (!(err instanceof ApiError) || err.code !== 'auth.owner_required') throw err;
            const pin = await approval.request(err.actions ?? []);
            if (!pin) return false;
            await post(pin, allowNegativeBox);
          }
          return true;
        });
        if (!done) return false;
      } else {
        const post = (ownerPin?: string) => api('/api/box-transfers', { body: {
          fromMethodId: operation === 'owner_deposit' ? null : box.methodId,
          toMethodId: isTransfer ? Number(destination) : operation === 'owner_deposit' ? box.methodId : null,
          amount: payment.amount, rateMicro: payment.rateMicro, notes, ownerPin,
        } });
        try {
          await post();
        } catch (err) {
          if (!(err instanceof ApiError) || err.code !== 'auth.owner_required') throw err;
          const pin = await approval.request(err.actions ?? []);
          if (!pin) return false;
          await post(pin);
        }
      }
      return true;
    },
    onSuccess: (saved) => {
      if (!saved) return;
      void qc.invalidateQueries();
      onClose();
    },
  });
  return <>
    <Dialog open title={TYPES[operation]} dismissable={!save.isPending} onOpenChange={(open) => !open && onClose()}>
      <div className="space-y-4">
        <Field label={isTransfer ? 'من صندوق' : 'الصندوق'}>
          <Select data-autofocus value={method} onChange={(e) => { setMethod(e.target.value); setDestination(''); setRate(undefined); }}>
            <option value="">اختر الصندوق</option><BoxOptions boxes={eligible} />
          </Select>
        </Field>
        {isTransfer && <Field label="إلى صندوق">
          <Select value={destination} onChange={(e) => setDestination(e.target.value)} disabled={targets.length === 0}>
            <option value="">{box && targets.length === 0 ? 'لا يوجد صندوق آخر بنفس العملة' : 'اختر الصندوق'}</option>
            <BoxOptions boxes={targets} />
          </Select>
        </Field>}
        {isExpense && <Field label="تصنيف المصروف">
          <Select value={category} onChange={(e) => setCategory(e.target.value)}>
            <option value="">{categories.isError ? 'تعذر تحميل التصنيفات' : 'اختر التصنيف'}</option>
            {categories.data?.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </Select>
        </Field>}
        <Field label={box ? `المبلغ (${currencyLabel(box.currency)})` : 'المبلغ'}>
          <Input className="num" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
        </Field>
        {foreign && <Field label="سعر الصرف بالشيكل">
          <Input className="num" inputMode="decimal" value={rateText} onChange={(e) => setRate(e.target.value)} />
        </Field>}
        <Field label="ملاحظات"><Input value={notes} maxLength={500} onChange={(e) => setNotes(e.target.value)} /></Field>
        {save.error && <p role="alert" className="rounded-lg bg-warn-bg p-3 text-warn">{save.error.message}</p>}
        <Button variant="pay" className="w-full" disabled={!box || !amount.trim() || (foreign && !rateText.trim()) ||
          (isExpense && !category) || (isTransfer && !destination) || save.isPending} onClick={() => save.mutate()}>
          {save.isPending ? 'جارٍ الحفظ…' : 'حفظ'}
        </Button>
      </div>
    </Dialog>
    {approval.dialog}
    {boxAsk.dialog}
  </>;
}

const documentNumber = (m: Movement) => m.documentNumber ?? m.docId;

export function CashScreen() {
  const { user } = useAuth();
  const qc = useQueryClient();
  const shop = useQuery({ queryKey: ['shop'], queryFn: fetchShop });
  const dashboard = useQuery({ queryKey: ['dashboard'], queryFn: () => api<Dashboard>('/api/dashboard') });
  const session = useQuery({ queryKey: ['session'], queryFn: () => api<SessionState>('/api/session') });
  const sessionId = session.data?.session?.id;
  const movements = useQuery({
    queryKey: ['cash-movements', sessionId], queryFn: () => api<Movement[]>('/api/cash-movements'), enabled: sessionId !== undefined,
  });
  const [operation, setOperation] = useState<Operation>();
  const [closing, setClosing] = useState(false);
  const [boxFilter, setBoxFilter] = useState('');
  const [typeFilter, setTypeFilter] = useState('');
  const [selected, setSelected] = useState<Movement>();
  const [toast, setToast] = useState<string | null>(null);
  const [cancelError, setCancelError] = useState<string>();
  const ask = useAskDialog();
  const cancelDoc = useMutation({
    // cancelling a receipt takes its money back out of the box: confirm when the box does not hold it (cash.box_short)
    mutationFn: (m: Movement) => withBoxConfirm(ask.confirm, (allowNegativeBox) => api(CANCELLABLE[m.type]!(m.docId!), { body: { allowNegativeBox } })),
    onSuccess: () => { setSelected(undefined); void qc.invalidateQueries(); },
    onError: (e) => setCancelError(e instanceof ApiError ? e.message : 'تعذر إلغاء المستند'),
  });
  const today = session.data;
  const rows = (movements.data ?? []).filter((m) => (!boxFilter || m.methodId === Number(boxFilter)) && (!typeFilter || m.type === typeFilter));

  const showToast = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(null), 3500);
  };

  const getDigestInput = (): ShiftDigestCardInput => {
    if (!today?.session) throw new Error('لا توجد جلسة نشطة');
    const cashBox = today.boxes.find((b) => b.kind === 'cash' && b.currency === 'ILS') ?? today.boxes[0];
    const electronicTransfers = today.boxes
      .filter((b) => b.kind === 'electronic')
      .map((b) => ({ name: b.name, amount: b.incoming }));
    const dailyExpenses = (movements.data ?? [])
      .filter((m) => m.type === 'expense' || m.type === 'expense_void')
      .reduce((sum, m) => sum + (m.type === 'expense' ? m.ilsAmount : -m.ilsAmount), 0);

    return {
      shopName: shop.data?.shop?.name ?? 'حرز الله - عالم النظافة',
      logo: shop.data?.shop?.logo,
      dateText: dateText(today.session.businessDate),
      totalSales: dashboard.data?.salesTotal ?? 0,
      cashCollected: cashBox?.incoming ?? 0,
      expectedCash: cashBox?.expected ?? 0,
      cashVariance: null,
      electronicTransfers,
      dailyExpenses,
      estimatedNetProfit: user?.role === 'owner' ? (dashboard.data?.owner?.netProfit ?? null) : null,
    };
  };

  const handleCopyCard = async () => {
    try {
      await copyShiftDigestCard(getDigestInput());
      showToast('تم نسخ بطاقة ملخص الوردية كصورة للواتساب بنجاح 📋');
    } catch (e) {
      showToast('تعذر نسخ الصورة: ' + (e instanceof Error ? e.message : 'خطأ غير معروف'));
    }
  };

  const handleCopyText = async () => {
    try {
      const text = buildShiftDigestText(getDigestInput());
      await navigator.clipboard.writeText(text);
      showToast('تم نسخ نص ملخص الوردية للواتساب بنجاح 📋');
    } catch (e) {
      showToast('تعذر نسخ النص: ' + (e instanceof Error ? e.message : 'خطأ غير معروف'));
    }
  };

  if (!today?.session) return null;
  return <div className="space-y-5">
    {toast && (
      <div className="fixed bottom-6 start-1/2 z-50 flex -translate-x-1/2 items-center gap-2 rounded-2xl bg-slate-900/95 px-5 py-3 text-base font-bold text-teal-300 shadow-2xl backdrop-blur-md">
        <Check className="size-5 text-teal-400" />
        <span>{toast}</span>
      </div>
    )}
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h1 className="text-2xl font-extrabold">الصندوق <span className="num text-base text-muted">{dateText(today.session.businessDate)}</span></h1>
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" onClick={() => void handleCopyCard()} title="نسخ ملخص الوردية كصورة للواتساب">
          <ImageIcon className="size-4" /> نسخ كصورة للواتساب
        </Button>
        <Button variant="outline" onClick={() => void handleCopyText()} title="نسخ ملخص الوردية كنص للواتساب">
          <Copy className="size-4" /> نسخ النص
        </Button>
        <Button onClick={() => setOperation('expense')}>تسجيل مصروف</Button>
        <Button variant="outline" onClick={() => setOperation('transfer')}>تحويل بين الصناديق</Button>
        {user?.role === 'owner' && <>
          <Button variant="outline" onClick={() => setOperation('owner_withdrawal')}>سحب المالك</Button>
          <Button variant="outline" onClick={() => setOperation('owner_deposit')}>إيداع المالك</Button>
        </>}
        <Button variant="outline" onClick={() => setClosing(true)}>إغلاق اليوم</Button>
      </div>
    </div>
    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
      {today.boxes.map((box) => <section key={box.methodId} className="rounded-xl border border-border bg-surface p-4">
        <h2 className="text-lg font-extrabold text-primary">{box.name}</h2>
        <dl className="mt-2 space-y-1">
          {([['الافتتاحي', box.opening], ['الوارد', box.incoming], ['المنصرف', box.outgoing], ['الرصيد المتوقع', box.expected]] as const).map(([label, value]) =>
            <div key={label} className="flex justify-between gap-2 border-b border-border py-1 last:border-0 last:font-extrabold">
              <dt>{label}</dt><dd className="num">{money(value, box.currency)}</dd>
            </div>)}
        </dl>
      </section>)}
    </div>
    <section className="overflow-hidden rounded-xl border border-border bg-surface">
      <div className="flex flex-wrap items-end gap-3 p-4">
        <h2 className="me-auto self-center text-xl font-extrabold">حركات الصندوق</h2>
        <Field label="الصندوق"><Select value={boxFilter} onChange={(e) => setBoxFilter(e.target.value)}>
          <option value="">جميع الصناديق</option><BoxOptions boxes={today.boxes} />
        </Select></Field>
        <Field label="نوع الحركة"><Select value={typeFilter} onChange={(e) => setTypeFilter(e.target.value)}>
          <option value="">كل الحركات</option>{Object.entries(TYPES).filter(([key]) => user?.role === 'owner' ? key !== 'admin' : !SUPPLIER_TYPES.includes(key)).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </Select></Field>
      </div>
      {movements.isPending ? <p className="p-4 text-muted">جارٍ تحميل الحركات…</p>
        : movements.isError ? <p role="alert" className="bg-warn-bg p-4 text-warn">تعذر تحميل حركات الصندوق</p>
        : !rows.length ? <p className="p-4 text-muted">لا توجد حركات مطابقة</p>
        : <div className="overflow-x-auto">
          <table className="w-full text-start">
            <thead className="bg-bar text-white"><tr>
              {['الوقت', 'الصندوق', 'النوع', 'المستند', 'الاتجاه', 'المبلغ', 'المستخدم'].map((label) => <th key={label} scope="col" className="px-4 py-3 text-start">{label}</th>)}
            </tr></thead>
            <tbody>{rows.map((m) => <tr key={m.id} className="border-b border-border last:border-0 even:bg-canvas">
              <td className="px-4 py-2"><span className="num">{timeText(m.createdAt)}</span></td>
              <td className="px-4 py-2">{m.boxName}</td><td className="px-4 py-2">{typeLabel(m)}</td>
              <td className="px-4 py-2">{m.docId === null ? '—' : <button type="button" className="num font-bold text-primary underline" onClick={() => setSelected(m)}>{documentNumber(m)}</button>}</td>
              <td className="px-4 py-2">{m.direction === 'in' ? 'وارد' : 'منصرف'}</td>
              <td className="px-4 py-2"><span className="num">{money(m.amount, m.currency)}</span></td>
              <td className="px-4 py-2">{m.userName}</td>
            </tr>)}</tbody>
          </table>
        </div>}
    </section>
    {operation && <CashEntry operation={operation} boxes={today.boxes} onClose={() => setOperation(undefined)} />}
    {closing && <CloseDayDialog state={today} onCancel={() => setClosing(false)} onDone={() => {
      setClosing(false);
      void qc.invalidateQueries();
    }} />}
    {selected && <Dialog open title={<>{typeLabel(selected)}{' '}<span className="num">{documentNumber(selected)}</span></>}
      onOpenChange={(open) => { if (!open) { setSelected(undefined); setCancelError(undefined); } }}>
      <div className="space-y-2">
        {selected.status === 'voided' && <p className="rounded-lg bg-danger/10 px-3 py-2 font-bold text-danger">هذا المستند ملغى</p>}
        {selected.category && <p>{selected.category}</p>}
        {movements.data?.filter((m) => m.type === selected.type && m.docId === selected.docId).map((m) =>
          <div key={m.id} className="flex justify-between gap-3 border-b border-border py-2">
            <span>{m.direction === 'in' ? 'وارد' : 'منصرف'} · {m.boxName}</span>
            <span className="num">{money(m.amount, m.currency)}</span>
          </div>)}
        {(selected.expenseNotes || selected.transferNotes || selected.reference) &&
          <p className="wrap-break-word">{selected.expenseNotes || selected.transferNotes || selected.reference}</p>}
        {cancelError && <p role="alert" className="rounded-lg bg-warn-bg p-3 text-warn">{cancelError}</p>}
        {user?.role === 'owner' && selected.docId !== null && selected.status === 'posted' && CANCELLABLE[selected.type] && (
          <div className="flex justify-end pt-2">
            <Button variant="danger" disabled={cancelDoc.isPending} onClick={async () => {
              if (await ask.confirm({ title: 'إلغاء المستند', message: 'إلغاء هذا المستند؟ سيُسجَّل قيد عكسي في صناديق اليوم ويبقى المستند برقمه بحالة «ملغى».', confirmLabel: 'إلغاء المستند', danger: true })) cancelDoc.mutate(selected);
            }}>إلغاء المستند</Button>
          </div>
        )}
      </div>
    </Dialog>}
    {ask.dialog}
  </div>;
}
