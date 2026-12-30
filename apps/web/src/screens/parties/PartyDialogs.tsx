import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeftRight, HandCoins, Image, Printer, Save, Trash2 } from 'lucide-react';
import { useDeferredValue, useState } from 'react';
import { formatShekel, parseShekel, similarNames } from '@herzallah/shared';
import { useOwnerApproval } from '@/components/OwnerPinDialog';
import { BalanceText } from '@/components/BalanceText';
import { PaymentLines, type PaymentLineValue } from '@/components/PaymentLines';
import { useRiskConfirm } from '@/components/RiskConfirmDialog';
import { Button } from '@/components/ui/button';
import { Select, stopEnter } from '@/components/ui/controls';
import { DateInput } from '@/components/ui/date-input';
import { Dialog, DialogActions } from '@/components/ui/dialog';
import { ErrorText, Field, Input, SimilarNameHint } from '@/components/ui/field';
import { SearchableSelect } from '@/components/ui/searchable-select';
import { nowHHMM, TimeInput } from '@/components/ui/time-input';
import { useAskDialog } from '@/components/AskDialog';
import { api, ApiError } from '@/lib/api';
import { withBoxConfirm } from '@/lib/box-confirm';
import { shekel, TIER_LABELS } from '@/lib/format';
import { clearingHtml, partyTransferHtml, printDoc, voucherHtml, type PrintTemplate } from '@/lib/print';
import type { ClearingDetail, Customer, PartyTransferDetail, PriceTier, ShopInfo, Supplier, VoucherDetail } from '@/lib/types';
import { fetchShop } from '@/lib/shop';
import { copyWhatsAppCard } from '@/lib/whatsapp-card';

export type PartyKind = 'customer' | 'supplier';
const msg = (e: unknown, f: string) => (e instanceof ApiError ? e.message : e instanceof Error ? e.message : f);
const parseMoney = (t: string, allowNegative = false) => {
  const v = parseShekel(t.trim() || '0');
  if (!allowNegative && v < 0) throw new Error('المبلغ لا يكون سالباً');
  return v;
};
const toText = (a: number | undefined) => (a ? formatShekel(a).replace(/,/g, '') : '');

// ------------------------------------------------------------------ add / edit

interface PartyRecord {
  id: number;
  name: string;
  phone: string | null;
  address: string | null;
  priceTier?: PriceTier;
  creditLimit?: number;
  openingBalance: number;
  openingDate?: string | null;
  notes: string | null;
  isWalkIn?: boolean;
}

export function PartyFormDialog({ kind, party, onClose, onSaved, onDeleted }: { kind: PartyKind; party?: PartyRecord; onClose: () => void; onSaved: (id: number) => void; onDeleted?: () => void }) {
  const qc = useQueryClient();
  const [name, setName] = useState(party?.name ?? '');
  const [phone, setPhone] = useState(party?.phone ?? '');
  const [address, setAddress] = useState(party?.address ?? '');
  const [tier, setTier] = useState<PriceTier>(party?.priceTier ?? 'wholesale');
  const [limit, setLimit] = useState(toText(party?.creditLimit));
  const [opening, setOpening] = useState(toText(party?.openingBalance));
  const [notes, setNotes] = useState(party?.notes ?? '');
  const [error, setError] = useState<string>();
  // similar names (active and stopped) warn but never block (phase 2 decision)
  const existing = useQuery({
    queryKey: [kind === 'customer' ? 'customers' : 'suppliers', 'all-names'],
    queryFn: () => api<{ id: number; name: string }[]>(`/api/${kind === 'customer' ? 'customers' : 'suppliers'}?includeInactive=true`),
  });
  const typedName = useDeferredValue(name);
  const similar = similarNames(typedName, existing.data ?? [], party?.id).map((x) => x.name);

  const save = useMutation({
    mutationFn: async () => {
      if (!name.trim()) throw new Error('الاسم مطلوب');
      const body = {
        name, phone: phone || null, address: address || null, notes: notes || null, openingBalance: parseMoney(opening, true),
        ...(kind === 'customer' ? { priceTier: tier, creditLimit: parseMoney(limit) } : {}),
      };
      const base = kind === 'customer' ? '/api/customers' : '/api/suppliers';
      if (party) {
        await api(`${base}/${party.id}`, { method: 'PUT', body });
        return party.id;
      }
      return (await api<{ id: number }>(base, { body })).id;
    },
    onSuccess: (id) => {
      void qc.invalidateQueries({ queryKey: [kind === 'customer' ? 'customers' : 'suppliers'] });
      void qc.invalidateQueries({ queryKey: ['statement'] });
      onSaved(id);
    },
    onError: (e) => setError(msg(e, 'تعذر الحفظ')),
  });

  const [confirmDelete, setConfirmDelete] = useState(false);
  const remove = useMutation({
    mutationFn: () => api(`/api/${kind === 'customer' ? 'customers' : 'suppliers'}/${party!.id}`, { method: 'DELETE' }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: [kind === 'customer' ? 'customers' : 'suppliers'] });
      onDeleted?.();
    },
    onError: (e) => { setConfirmDelete(false); setError(msg(e, kind === 'customer' ? 'تعذر حذف العميل' : 'تعذر حذف المورد')); },
  });

  const label = kind === 'customer' ? 'عميل' : 'مورد';
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()} title={party ? `تعديل ${label}: ${party.name}` : `${label} جديد`} className="w-[min(760px,calc(100vw-32px))]">
      <div className="grid grid-cols-2 gap-4" onKeyDown={stopEnter}>
        <Field label="الاسم *"><Input value={name} onChange={(e) => setName(e.target.value)} /><SimilarNameHint names={similar} /></Field>
        <Field label="الهاتف"><Input dir="ltr" className="text-right" value={phone} onChange={(e) => setPhone(e.target.value)} /></Field>
        <div className="col-span-2"><Field label="العنوان"><Input value={address} onChange={(e) => setAddress(e.target.value)} /></Field></div>
        {kind === 'customer' && !party?.isWalkIn && (
          <>
            <Field label="الشريحة السعرية الافتراضية">
              <Select value={tier} onChange={(e) => setTier(e.target.value as PriceTier)}>
                <option value="retail">{TIER_LABELS.retail}</option><option value="wholesale">{TIER_LABELS.wholesale}</option><option value="super_wholesale">{TIER_LABELS.super_wholesale}</option>
              </Select>
            </Field>
            <Field label="الحد الائتماني ₪" hint="0 = لا بيع آجل بدون رمز المالك"><Input dir="ltr" className="text-right num" inputMode="decimal" value={limit} onChange={(e) => setLimit(e.target.value)} /></Field>
          </>
        )}
        {!party?.isWalkIn && (
          <Field label="الرصيد الافتتاحي ₪" hint={kind === 'customer' ? 'موجب = على العميل للمحل' : 'موجب = على المحل للمورد'}>
            <Input dir="ltr" className="text-right num" inputMode="decimal" value={opening} onChange={(e) => setOpening(e.target.value)} />
          </Field>
        )}
        <div className="col-span-2"><Field label="ملاحظات"><Input value={notes} onChange={(e) => setNotes(e.target.value)} /></Field></div>
      </div>
      <div className="mt-4"><ErrorText>{error}</ErrorText></div>
      <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          {party && !party.isWalkIn && !confirmDelete && (
            <Button variant="danger" size="lg" onClick={() => { setError(undefined); setConfirmDelete(true); }}>
              <Trash2 className="size-5" /> حذف {label}
            </Button>
          )}
          {party && !party.isWalkIn && confirmDelete && (
            <>
              <span className="font-bold text-danger">حذف «{party.name}» نهائياً؟</span>
              <Button variant="danger" size="lg" disabled={remove.isPending} onClick={() => remove.mutate()}>
                <Trash2 className="size-5" /> نعم، احذف
              </Button>
              <Button variant="ghost" size="lg" onClick={() => setConfirmDelete(false)}>تراجع</Button>
            </>
          )}
        </div>
        <div className="flex gap-3">
          <Button variant="outline" size="lg" onClick={onClose}>إلغاء</Button>
          <Button size="lg" disabled={save.isPending} onClick={() => save.mutate()}><Save className="size-5" /> حفظ</Button>
        </div>
      </div>
    </Dialog>
  );
}

// ------------------------------------------------------------------ printed result

function PrintChoice({ title, text, html, onWhatsApp, onClose }: { title: string; text: string; html: (t: PrintTemplate) => string; onWhatsApp?: () => Promise<void>; onClose: () => void }) {
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()} title={title} className="w-[min(560px,calc(100vw-32px))]">
      <p className="mb-5 text-lg font-bold text-primary">{text}</p>
      <div className="flex flex-wrap justify-end gap-3">
        <Button variant="outline" size="lg" onClick={() => void printDoc(html('thermal'))}><Printer className="size-5" /> طباعة 80mm</Button>
        <Button variant="outline" size="lg" onClick={() => void printDoc(html('a4'))}><Printer className="size-5" /> طباعة A4</Button>
        {onWhatsApp&&<Button variant="outline" size="lg" onClick={()=>void onWhatsApp()}><Image className="size-5"/>نسخ كصورة للواتساب</Button>}
        <Button size="lg" data-autofocus="" onClick={onClose}>إغلاق</Button>
      </div>
    </Dialog>
  );
}

// ------------------------------------------------------------------ receipt / payment voucher

export function VoucherDialog({ kind, party, onClose }: { kind: PartyKind; party: { id: number; name: string; balance: number }; onClose: () => void }) {
  const qc = useQueryClient();
  const shop = useQuery({ queryKey: ['shop'], queryFn: fetchShop });
  const [pay, setPay] = useState<{ lines: PaymentLineValue[]; totalIls: number; invalid: boolean }>({ lines: [], totalIls: 0, invalid: false });
  const [discountText, setDiscountText] = useState('');
  const [docAt, setDocAt] = useState(nowHHMM);
  const [notes, setNotes] = useState('');
  const [error, setError] = useState<string>();
  const [saved, setSaved] = useState<VoucherDetail | null>(null);
  const receipt = kind === 'customer';
  const approval = useOwnerApproval();
  const ask = useAskDialog();
  const risk = useRiskConfirm();
  const disc = (() => { try { return Math.max(0, parseMoney(discountText)); } catch { return 0; } })();
  const totalSettled = pay.totalIls + disc;
  const afterBal = party.balance - totalSettled;
  const overPayingSupplier = !receipt && pay.totalIls > 0 && afterBal < 0;

  const save = useMutation({
    mutationFn: async () => {
      if (pay.invalid) throw new Error('يوجد مبلغ أو سعر صرف غير صالح');
      if (pay.totalIls <= 0) throw new Error('أدخل مبلغ السند');
      const discount = parseMoney(discountText);
      const ok = await risk.confirm({
        title: receipt ? 'تأكيد تسجيل سند قبض' : 'تأكيد تسجيل سند صرف للمورد',
        tone: 'warn',
        party: { type: kind, name: party.name, balanceBefore: party.balance, balanceAfter: party.balance - pay.totalIls - discount },
        amount: pay.totalIls + discount,
        warning: overPayingSupplier
          ? `تنبيه: المبلغ المدفوع أكبر من المستحق للمورد — سيصبح رصيد لنا عند المورد بمبلغ ${shekel(-afterBal)}.`
          : undefined,
        impacts: [
          receipt ? `سيدخل الصندوق: ${shekel(pay.totalIls)}.` : `سيخرج من الصندوق: ${shekel(pay.totalIls)}.`,
          ...(discount > 0 ? [`خصم تسوية (لا يمس الصندوق): ${shekel(discount)}.`] : []),
        ],
        confirmLabel: 'تأكيد وحفظ السند',
      });
      if (!ok.confirmed) return null;
      const post = (ownerPin?: string, allowNegativeBox?: true) => api<VoucherDetail>(receipt ? '/api/vouchers/receipt' : '/api/vouchers/payment', {
        body: {
          [receipt ? 'customerId' : 'supplierId']: party.id,
          payments: pay.lines,
          ...(discount > 0 ? { discount } : {}),
          ...(docAt.trim() ? { docAt: docAt.trim() } : {}),
          notes: notes || undefined,
          ...(ownerPin ? { ownerPin } : {}),
          ...(allowNegativeBox ? { allowNegativeBox } : {}),
        },
      });
      // a supplier payment larger than the box holds asks the owner to confirm first
      return withBoxConfirm(ask.confirm, async (allowNegativeBox) => {
        try {
          return await post(undefined, allowNegativeBox);
        } catch (err) {
          // e.g. a cashier typed an exchange rate different from the stored one
          if (!(err instanceof ApiError) || err.code !== 'auth.owner_required') throw err;
          const pin = await approval.request(err.actions ?? []);
          if (!pin) return null;
          return post(pin, allowNegativeBox);
        }
      });
    },
    onSuccess: (v) => {
      if (!v) return;
      setSaved(v);
      void qc.invalidateQueries();
    },
    onError: (e) => setError(msg(e, 'تعذر الحفظ')),
  });

  if (saved) {
    return <PrintChoice title="تم حفظ السند" text={`${receipt ? 'سند قبض' : 'سند صرف'} رقم ${saved.number} بمبلغ ${shekel(saved.amountIls)}`} html={(t) => voucherHtml(saved, shop.data?.shop ?? null, t)} onWhatsApp={()=>copyWhatsAppCard({shopName:shop.data?.shop?.name??'حرز الله',logo:shop.data?.shop?.logo,partyName:saved.party?.name??party.name,document:`${receipt?'سند قبض':'سند صرف'} رقم ${saved.number}`,previousBalance:(saved.balanceAfter??0)+saved.amountIls,amount:saved.amountIls,currentBalance:saved.balanceAfter??0})} onClose={onClose} />;
  }
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()} title={`${receipt ? 'سند قبض من' : 'سند صرف إلى'}: ${party.name}`}
      description={<BalanceText partyType={kind} balance={party.balance} />} className="w-[min(860px,calc(100vw-32px))]">
      <div onKeyDown={stopEnter}>
        <PaymentLines autoFocus onChange={setPay} />
        {overPayingSupplier && (
          <div className="mt-3 rounded-xl bg-warn-bg px-4 py-2.5 text-base font-bold text-warn">
            تنبيه: المبلغ يتجاوز المستحق للمورد — سيُسجَّل <span className="num">{shekel(-afterBal)}</span> كـ «رصيد لنا عند المورد».
          </div>
        )}
        <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-3">
          <Field label="خصم التسوية ₪ (اختياري)" hint="ينزل من الرصيد دون مرور بالصندوق">
            <Input dir="ltr" className="num text-right" inputMode="decimal" value={discountText} onChange={(e) => setDiscountText(e.target.value)} placeholder="0" />
          </Field>
          <Field label="الوقت (اليوم المفتوح)">
            <TimeInput value={docAt} onChange={setDocAt} />
          </Field>
          <Field label="البيان">
            <Input value={notes} onChange={(e) => setNotes(e.target.value)} placeholder={receipt ? 'دفعة من الحساب' : 'دفعة على الحساب'} />
          </Field>
        </div>
      </div>
      {/* sticky: the save button and the balance after the voucher stay on screen at 1093 × 544 (3.7) */}
      <DialogActions>
        <div className="mb-2 empty:hidden"><ErrorText>{error}</ErrorText></div>
        <div className="flex flex-wrap items-center justify-end gap-3">
          {pay.totalIls > 0 && <p className="me-auto text-base text-muted">الرصيد بعد السند: <BalanceText partyType={kind} balance={afterBal} /></p>}
          <Button variant="outline" size="lg" className="short:h-12" onClick={onClose}>إلغاء</Button>
          <Button size="lg" className="short:h-12" disabled={save.isPending} onClick={() => save.mutate()}><HandCoins className="size-5" /> حفظ السند</Button>
        </div>
      </DialogActions>
      {approval.dialog}
      {ask.dialog}
      {risk.dialog}
    </Dialog>
  );
}

// ------------------------------------------------------------------ clearing (customer → supplier)

export function ClearingDialog({ customerId, supplierId, onClose }: { customerId?: number; supplierId?: number; onClose: () => void }) {
  const qc = useQueryClient();
  const shop = useQuery({ queryKey: ['shop'], queryFn: fetchShop });
  const customers = useQuery({ queryKey: ['customers'], queryFn: () => api<Customer[]>('/api/customers') });
  const suppliers = useQuery({ queryKey: ['suppliers'], queryFn: () => api<Supplier[]>('/api/suppliers') });
  const [cId, setCId] = useState(customerId ? String(customerId) : '');
  const [sId, setSId] = useState(supplierId ? String(supplierId) : '');
  const [amount, setAmount] = useState('');
  const [reference, setReference] = useState('');
  const [date, setDate] = useState(() => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; });
  const [docAt, setDocAt] = useState(nowHHMM);
  const [notes, setNotes] = useState('');
  const [error, setError] = useState<string>();
  const [saved, setSaved] = useState<ClearingDetail | null>(null);
  const c = customers.data?.find((x) => x.id === Number(cId));
  const s = suppliers.data?.find((x) => x.id === Number(sId));
  const risk = useRiskConfirm();
  const approval = useOwnerApproval();

  const save = useMutation({
    mutationFn: async () => {
      if (!c || !s) throw new Error('اختر العميل والمورد');
      const a = parseMoney(amount);
      if (a <= 0) throw new Error('أدخل المبلغ');
      const ok = await risk.confirm({
        title: 'تأكيد تسجيل سند مقاصة',
        tone: 'warn',
        party: { type: 'customer', name: c.name, balanceBefore: c.balance, balanceAfter: c.balance - a },
        amount: a,
        impacts: [
          `المورد «${s.name}»: ينخفض المستحق له بمبلغ ${shekel(a)} (بعد المقاصة: ${shekel(Math.abs(s.balance - a))})`,
          'لا يتأثر أي صندوق نقدي أو إلكتروني في المحل.',
        ],
        confirmLabel: 'تأكيد وحفظ المقاصة',
      });
      if (!ok.confirmed) return null;
      const post = (ownerPin?: string) => api<ClearingDetail>('/api/vouchers/clearing', {
        body: { customerId: c.id, supplierId: s.id, amount: a, date, ...(docAt.trim() ? { docAt: docAt.trim() } : {}), reference: reference || undefined, notes: notes || undefined, ...(ownerPin ? { ownerPin, backdateReason: notes || 'تعديل تاريخ مقاصة' } : {}) },
      });
      try {
        return await post();
      } catch (err) {
        if (!(err instanceof ApiError) || err.code !== 'auth.owner_required') throw err;
        const pin = await approval.request(err.actions ?? []);
        if (!pin) return null;
        return post(pin);
      }
    },
    onSuccess: (v) => {
      if (!v) return;
      setSaved(v);
      void qc.invalidateQueries();
    },
    onError: (e) => setError(msg(e, 'تعذر الحفظ')),
  });

  if (saved) {
    return <PrintChoice title="تم حفظ سند المقاصة" text={`سند مقاصة رقم ${saved.number}: ${saved.customer.name} ← ${saved.supplier.name} بمبلغ ${shekel(saved.amount)}`} html={(t) => clearingHtml(saved, shop.data?.shop ?? null, t)} onClose={onClose} />;
  }
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()} title={<span className="flex items-center gap-2"><ArrowLeftRight className="size-7" /> سند مقاصة: تحويل مباشر من عميل إلى مورد</span>}
      description="العميل يحوّل المبلغ مباشرة لحساب المورد (تطبيق بنكي أو محفظة). يُخصم من ذمة العميل ومن المستحق للمورد، ولا يتأثر أي صندوق في المحل."
      className="w-[min(820px,calc(100vw-32px))]">
      <div className="grid grid-cols-2 gap-4" onKeyDown={stopEnter}>
        <Field label="العميل (المحوِّل)" hint={c ? `عليه: ${shekel(c.balance)}` : undefined}>
          <SearchableSelect
            value={cId}
            onChange={setCId}
            placeholder="— اختر العميل —"
            searchPlaceholder="ابحث عن العميل…"
            options={(customers.data ?? []).filter((x) => !x.isWalkIn).map((x) => ({
              value: String(x.id), label: x.name, sublabel: `عليه ${shekel(x.balance)}`, keywords: `${x.phone ?? ''} ${x.code}`,
            }))}
          />
        </Field>
        <Field label="المورد (المستفيد)" hint={s ? `له: ${shekel(s.balance)}` : undefined}>
          <SearchableSelect
            value={sId}
            onChange={setSId}
            placeholder="— اختر المورد —"
            searchPlaceholder="ابحث عن المورد…"
            options={(suppliers.data ?? []).map((x) => ({
              value: String(x.id), label: x.name, sublabel: `له ${shekel(x.balance)}`, keywords: x.phone ?? '',
            }))}
          />
        </Field>
        <Field label="المبلغ ₪"><Input data-autofocus="" dir="ltr" className="text-right num" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} /></Field>
        <Field label="رقم الحوالة (اختياري)"><Input value={reference} onChange={(e) => setReference(e.target.value)} /></Field>
        <Field label="التاريخ"><DateInput value={date} onChange={setDate} /></Field>
        <Field label="الوقت"><TimeInput value={docAt} onChange={setDocAt} /></Field>
        <div className="col-span-2"><Field label="ملاحظات"><Input value={notes} onChange={(e) => setNotes(e.target.value)} /></Field></div>
      </div>
      <DialogActions>
        <div className="mb-2 empty:hidden"><ErrorText>{error}</ErrorText></div>
        <div className="flex justify-end gap-3">
          <Button variant="outline" size="lg" className="short:h-12" onClick={onClose}>إلغاء</Button>
          <Button size="lg" className="short:h-12" disabled={save.isPending} onClick={() => save.mutate()}><ArrowLeftRight className="size-5" /> حفظ سند المقاصة</Button>
        </div>
      </DialogActions>
      {risk.dialog}
      {approval.dialog}
    </Dialog>
  );
}

// ------------------------------------------------------------------ party transfer (customer ↔ customer / supplier ↔ supplier)

export function PartyTransferDialog({
  partyType,
  fromPartyId,
  referenceInvoiceId,
  defaultAmount,
  onClose,
}: {
  partyType: PartyKind;
  fromPartyId?: number;
  referenceInvoiceId?: number;
  defaultAmount?: number;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const shop = useQuery({ queryKey: ['shop'], queryFn: fetchShop });
  const customers = useQuery({ queryKey: ['customers'], queryFn: () => api<Customer[]>('/api/customers'), enabled: partyType === 'customer' });
  const suppliers = useQuery({ queryKey: ['suppliers'], queryFn: () => api<Supplier[]>('/api/suppliers'), enabled: partyType === 'supplier' });
  const list = partyType === 'customer'
    ? (customers.data ?? []).filter((x) => !x.isWalkIn)
    : (suppliers.data ?? []).filter((x) => x.active !== false);

  const [fromId, setFromId] = useState(fromPartyId ? String(fromPartyId) : '');
  const [toId, setToId] = useState('');
  const [amount, setAmount] = useState(defaultAmount ? formatShekel(defaultAmount).replace(/,/g, '') : '');
  const [date, setDate] = useState(() => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; });
  const [docAt, setDocAt] = useState(nowHHMM);
  const [reference, setReference] = useState('');
  const [notes, setNotes] = useState('');
  const [error, setError] = useState<string>();
  const [saved, setSaved] = useState<PartyTransferDetail | null>(null);
  const risk = useRiskConfirm();

  const fromParty = list.find((x) => x.id === Number(fromId));
  const toParty = list.find((x) => x.id === Number(toId));
  const parsedAmt = (() => { try { return parseMoney(amount); } catch { return 0; } })();
  const toCustomer = partyType === 'customer' ? (toParty as Customer | undefined) : undefined;
  const exceedsLimit = Boolean(toCustomer && toCustomer.creditLimit > 0 && toCustomer.balance + parsedAmt > toCustomer.creditLimit);

  const save = useMutation({
    mutationFn: async () => {
      if (!fromParty || !toParty) throw new Error('اختر الحساب المحوَّل منه والحساب المحوَّل إليه');
      if (fromParty.id === toParty.id) throw new Error('لا يمكن التحويل من وإلى نفس الحساب');
      const a = parseMoney(amount);
      if (a <= 0) throw new Error('أدخل المبلغ');
      const ok = await risk.confirm({
        title: 'تأكيد سند تحويل رصيد بين حسابين',
        tone: 'warn',
        level: 'risky',
        party: { type: partyType, name: fromParty.name, balanceBefore: fromParty.balance, balanceAfter: fromParty.balance - a },
        amount: a,
        warning: exceedsLimit
          ? `تنبيه: سيتجاوز «${toParty.name}» الحد الائتماني (${shekel(toCustomer!.creditLimit)}).`
          : undefined,
        impacts: [
          `الحساب المحوَّل إليه «${toParty.name}»: سيزيد رصيده بمبلغ ${shekel(a)} (بعد التحويل: ${shekel(Math.abs(toParty.balance + a))})`,
          'لا يتأثر أي صندوق نقدي أو إلكتروني في المحل.',
        ],
        confirmLabel: 'تأكيد التحويل برمز المالك',
      });
      if (!ok.confirmed) return null;
      return api<PartyTransferDetail>('/api/party-transfers', {
        body: {
          partyType,
          fromPartyId: fromParty.id,
          toPartyId: toParty.id,
          amount: a,
          date,
          ...(docAt.trim() ? { docAt: docAt.trim() } : {}),
          ...(referenceInvoiceId ? { referenceInvoiceId } : {}),
          reference: reference || undefined,
          notes: notes || undefined,
          ownerPin: ok.ownerPin,
          backdateReason: notes || undefined,
        },
      });
    },
    onSuccess: (v) => {
      if (!v) return;
      setSaved(v);
      void qc.invalidateQueries();
    },
    onError: (e) => setError(msg(e, 'تعذر حفظ سند التحويل')),
  });

  if (saved) {
    return (
      <PrintChoice
        title="تم حفظ سند تحويل الرصيد"
        text={`سند تحويل رقم ${saved.number}: ${saved.fromParty.name} ← ${saved.toParty.name} بمبلغ ${shekel(saved.amount)}`}
        html={(t) => partyTransferHtml(saved, shop.data?.shop ?? null, t)}
        onClose={onClose}
      />
    );
  }

  const label = partyType === 'customer' ? 'العميل' : 'المورد';
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={<span className="flex items-center gap-2"><ArrowLeftRight className="size-7" /> سند تحويل رصيد ({label} ← {label})</span>}
      description="ينقل المبلغ بين حسابين من نفس النوع (مثلاً نقل دين فاتورة من عميل إلى آخر). لا يتأثر أي صندوق في المحل."
      className="w-[min(820px,calc(100vw-32px))]"
    >
      <div className="grid grid-cols-2 gap-4" onKeyDown={stopEnter}>
        <Field label={`من ${label}`} hint={fromParty ? `الرصيد الحالي: ${shekel(fromParty.balance)}` : undefined}>
          <SearchableSelect
            value={fromId}
            onChange={setFromId}
            disabled={Boolean(referenceInvoiceId)}
            placeholder={`— اختر ${label} —`}
            searchPlaceholder={`ابحث عن ${label}…`}
            options={list.map((x) => ({ value: String(x.id), label: x.name, sublabel: shekel(x.balance), keywords: x.phone ?? '' }))}
          />
        </Field>
        <Field label={`إلى ${label}`} hint={toParty ? `الرصيد الحالي: ${shekel(toParty.balance)}` : undefined}>
          <SearchableSelect
            value={toId}
            onChange={setToId}
            placeholder={`— اختر ${label} —`}
            searchPlaceholder={`ابحث عن ${label}…`}
            options={list.filter((x) => x.id !== Number(fromId)).map((x) => ({ value: String(x.id), label: x.name, sublabel: shekel(x.balance), keywords: x.phone ?? '' }))}
          />
        </Field>
        <Field label="المبلغ ₪"><Input data-autofocus="" dir="ltr" className="text-right num" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} /></Field>
        <Field label="رقم مرجعي (اختياري)"><Input value={reference} onChange={(e) => setReference(e.target.value)} /></Field>
        <Field label="التاريخ"><DateInput value={date} onChange={setDate} /></Field>
        <Field label="الوقت"><TimeInput value={docAt} onChange={setDocAt} /></Field>
        <div className="col-span-2"><Field label="البيان / السبب"><Input value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="سبب تحويل الرصيد" /></Field></div>
      </div>
      {exceedsLimit && (
        <div className="mt-3 rounded-xl bg-warn-bg px-4 py-2.5 text-base font-bold text-warn">
          تنبيه: بعد هذا التحويل سيتجاوز «{toParty?.name}» الحد الائتماني ({shekel(toCustomer!.creditLimit)}).
        </div>
      )}
      <DialogActions>
        <div className="mb-2 empty:hidden"><ErrorText>{error}</ErrorText></div>
        <div className="flex justify-end gap-3">
          <Button variant="outline" size="lg" className="short:h-12" onClick={onClose}>إلغاء</Button>
          <Button size="lg" className="short:h-12" disabled={save.isPending} onClick={() => save.mutate()}>
            <ArrowLeftRight className="size-5" /> حفظ سند التحويل
          </Button>
        </div>
      </DialogActions>
      {risk.dialog}
    </Dialog>
  );
}
