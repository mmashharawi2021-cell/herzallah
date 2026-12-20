import { useQuery, useQueryClient } from '@tanstack/react-query';
import { DateInput } from '@/components/ui/date-input';
import { ArrowLeftRight, Ban, FileSpreadsheet, FileText, HandCoins, Pencil, Plus, Printer, RotateCcw, Search, Trash2, X } from 'lucide-react';
import { useState } from 'react';
import { useAuth } from '@/auth/AuthContext';
import { useAskDialog } from '@/components/AskDialog';
import { withBoxConfirm } from '@/lib/box-confirm';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/controls';
import { Card } from '@/components/ui/card';
import { ErrorText, Input } from '@/components/ui/field';
import { api, ApiError, downloadFile } from '@/lib/api';
import { cn, dateText, shekel, TIER_LABELS } from '@/lib/format';
import { BalanceText } from '@/components/BalanceText';
import { FeatureTip } from '@/components/NewFeatureHint';
import { printDoc, savePdf, statementHtml } from '@/lib/print';
import { copyWhatsAppCard } from '@/lib/whatsapp-card';
import type { Customer, ShopInfo, Statement, StatementRow, Supplier } from '@/lib/types';
import { fetchShop } from '@/lib/shop';
import { CustomerDeleteDialog } from './CustomerDeleteDialog';
import { ClearingDialog, PartyFormDialog, PartyTransferDialog, VoucherDialog, type PartyKind } from './PartyDialogs';

const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

type Row = { id: number; name: string; phone: string | null; balance: number; priceTier?: Customer['priceTier']; creditLimit?: number; isWalkIn?: boolean; active?: boolean };

/** Customers or suppliers: list with balances, and the selected party's statement + vouchers. */
export function PartiesScreen({ kind }: { kind: PartyKind }) {
  const { user } = useAuth();
  const isOwner = user?.role === 'owner';
  const [q, setQ] = useState('');
  const [showInactive, setShowInactive] = useState(false);
  const [selected, setSelected] = useState<number | null>(null);
  const [dialog, setDialog] = useState<null | 'new' | 'edit' | 'voucher' | 'clearing' | 'transfer' | 'delete'>(null);
  const [notice, setNotice] = useState<string>();
  const base = kind === 'customer' ? '/api/customers' : '/api/suppliers';
  const list = useQuery({
    queryKey: [kind === 'customer' ? 'customers' : 'suppliers', q, showInactive],
    queryFn: () => api<Row[]>(`${base}?q=${encodeURIComponent(q)}${showInactive ? '&includeInactive=true' : ''}`),
    placeholderData: (p) => p,
  });
  const rows = (list.data ?? []).filter((r) => !r.isWalkIn);
  const party = rows.find((r) => r.id === selected) ?? null;
  const totalBalance = rows.reduce((a, r) => a + Math.max(r.balance, 0), 0);
  const inactiveCount = rows.filter((r) => r.active === false).length;
  const label = kind === 'customer' ? 'العملاء' : 'الموردين';

  return (
    <div className="space-y-3">
      {isOwner && (
        <FeatureTip
          featureId="v160.party_transfer"
          title="جديد في الحسابات"
          message="أضيف «سند تحويل رصيد» بين الحسابات بدون مساس بالصندوق، وحقل «خصم تسوية» والوقت في سندات القبض والصرف والمقاصة، مع بيان مفصّل في كشف الحساب."
        />
      )}
      <div className="grid h-[calc(100vh-120px)] grid-cols-[380px_1fr] gap-4">
      <Card className="flex min-h-0 flex-col">
        <div className="space-y-3 border-b border-border p-4">
          <div className="flex items-center justify-between">
            <h1 className="text-2xl font-extrabold text-primary">{label}</h1>
            {isOwner && <Button onClick={() => setDialog('new')}><Plus className="size-5" /> {kind === 'customer' ? 'عميل' : 'مورد'} جديد</Button>}
          </div>
          <div className="relative">
            <Search className="pointer-events-none absolute start-3 top-1/2 size-5 -translate-y-1/2 text-muted" />
            <Input autoFocus className="ps-10" placeholder="بحث بالاسم أو الهاتف…" value={q} onChange={(e) => setQ(e.target.value)} />
          </div>
          <div className="flex justify-between text-base"><span className="text-muted">{kind === 'customer' ? 'إجمالي الديون على العملاء' : 'إجمالي المستحق للموردين'}</span><b className="num text-danger">{shekel(totalBalance)}</b></div>
          <label className="flex items-center gap-2 text-base">
            <input type="checkbox" className="size-5" checked={showInactive} onChange={(e) => setShowInactive(e.target.checked)} />
            إظهار المعطّلين{showInactive && inactiveCount > 0 ? ` (${inactiveCount})` : ''}
          </label>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto">
          {rows.map((r) => (
            <button key={r.id} onClick={() => setSelected(r.id)} className={cn('flex w-full items-center justify-between gap-3 border-b border-border px-4 py-3 text-start', r.id === selected ? 'bg-warn-bg' : 'hover:bg-canvas')}>
              <span>
                <span className="block text-lg font-bold">{r.name} {r.active === false && <Badge tone="warn">معطّل</Badge>}</span>
                <span className="text-sm text-muted">{r.priceTier ? TIER_LABELS[r.priceTier] : ''}{r.phone ? ` · ${r.phone}` : ''}</span>
              </span>
              <span className={cn('num font-extrabold', r.balance > 0 ? 'text-danger' : 'text-muted')}>{shekel(r.balance)}</span>
            </button>
          ))}
          {rows.length === 0 && <p className="p-6 text-center text-muted">لا توجد نتائج</p>}
        </div>
      </Card>

      <div className="min-h-0 space-y-3 overflow-y-auto">
        {notice && (
          <div className="flex items-center gap-2 rounded-xl border border-border bg-surface px-4 py-2 text-base font-bold text-primary">
            {notice}<button className="ms-auto text-muted" aria-label="إخفاء" onClick={() => setNotice(undefined)}><X className="size-5" /></button>
          </div>
        )}
        {party ? (
          <PartyPanel kind={kind} party={party} isOwner={isOwner} onAction={setDialog} onHidden={() => !showInactive && setSelected(null)} />
        ) : (
          <Card className="grid h-full place-items-center text-xl text-muted">اختر {kind === 'customer' ? 'عميلاً' : 'مورداً'} لعرض كشف الحساب</Card>
        )}
      </div>

      {dialog === 'new' && <PartyFormDialog kind={kind} onClose={() => setDialog(null)} onSaved={(id) => { setDialog(null); setSelected(id); }} />}
      {dialog === 'edit' && party && <EditLoader kind={kind} id={party.id} onClose={() => setDialog(null)} onDeleted={() => { setDialog(null); setSelected(null); }} />}
      {dialog === 'delete' && party && kind === 'customer' && (
        <CustomerDeleteDialog customerId={party.id} onClose={() => setDialog(null)} onDeleted={(m) => { setDialog(null); setSelected(null); setNotice(m); }} />
      )}
      {dialog === 'voucher' && party && <VoucherDialog kind={kind} party={party} onClose={() => setDialog(null)} />}
      {dialog === 'clearing' && party && (
        <ClearingDialog customerId={kind === 'customer' ? party.id : undefined} supplierId={kind === 'supplier' ? party.id : undefined} onClose={() => setDialog(null)} />
      )}
      {dialog === 'transfer' && party && (
        <PartyTransferDialog partyType={kind} fromPartyId={party.id} onClose={() => setDialog(null)} />
      )}
      </div>
    </div>
  );
}

function EditLoader({ kind, id, onClose, onDeleted }: { kind: PartyKind; id: number; onClose: () => void; onDeleted: () => void }) {
  const q = useQuery({ queryKey: [kind, id], queryFn: () => api<Parameters<typeof PartyFormDialog>[0]['party']>(`/api/${kind === 'customer' ? 'customers' : 'suppliers'}/${id}`) });
  if (!q.data) return null;
  return <PartyFormDialog kind={kind} party={q.data} onClose={onClose} onSaved={onClose} onDeleted={onDeleted} />;
}

function PartyPanel({ kind, party, isOwner, onAction, onHidden }: { kind: PartyKind; party: Row; isOwner: boolean; onAction: (d: 'edit' | 'voucher' | 'clearing' | 'transfer' | 'delete') => void; onHidden: () => void }) {
  const shop = useQuery({ queryKey: ['shop'], queryFn: fetchShop });
  const now = new Date();
  const [from, setFrom] = useState(iso(new Date(now.getFullYear(), now.getMonth(), 1)));
  const [to, setTo] = useState(iso(now));
  const [includeItemDetails, setIncludeItemDetails] = useState(false);
  const [error, setError] = useState<string>();
  const url = `/api/${kind === 'customer' ? 'customers' : 'suppliers'}/${party.id}/statement`;
  const st = useQuery({
    queryKey: ['statement', kind, party.id, from, to, includeItemDetails],
    queryFn: () => api<Statement>(`${url}?from=${from}&to=${to}${includeItemDetails ? '&includeItemDetails=true' : ''}`),
  });
  const printStatement = () => st.data && printDoc(statementHtml(st.data, shop.data?.shop ?? null));
  const saveStatement = () => st.data && savePdf(statementHtml(st.data, shop.data?.shop ?? null), `كشف-حساب-${party.name}-${from}-${to}.pdf`);
  const qc = useQueryClient();
  const [cancelling, setCancelling] = useState<number | null>(null);
  const ask = useAskDialog();
  /** Owner: cancel a receipt / payment / clearing voucher (reversing entries, the voucher stays as «ملغى»). */
  const cancelDoc = async (r: StatementRow) => {
    if (!r.docId || !(await ask.confirm({ title: 'إلغاء المستند', message: `إلغاء ${r.label} رقم ${r.docNumber ?? ''}؟ سيتم تسجيل قيد عكسي في يوم اليوم.`, confirmLabel: 'إلغاء المستند', danger: true }))) return;
    setError(undefined);
    setCancelling(r.id);
    try {
      if (r.docType === 'clearing') await api(`/api/vouchers/clearing/${r.docId}/void`, { body: {} });
      else if (r.docType === 'transfer_out' || r.docType === 'transfer_in') await api(`/api/party-transfers/${r.docId}/void`, { body: {} });
      // a receipt's money leaves the box again: confirm when the box does not hold it (cash.box_short)
      else await withBoxConfirm(ask.confirm, (allowNegativeBox) => api(`/api/vouchers/${r.docId}/void`, { body: { allowNegativeBox } }));
      void qc.invalidateQueries();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'تعذر إلغاء السند');
    } finally {
      setCancelling(null);
    }
  };
  const [toggling, setToggling] = useState(false);
  /** Owner: «تعطيل» hides the party from lists and stops new sales to a customer; its balance and history stay. */
  const toggleActive = async () => {
    const deactivate = party.active !== false;
    const who = kind === 'customer' ? 'العميل' : 'المورد';
    const message = deactivate
      ? `سيختفي ${who} «${party.name}» من القوائم${kind === 'customer' ? ' ولن يمكن البيع له' : ''}. يبقى رصيده وكشف حسابه${kind === 'customer' ? '، ويمكن استلام سندات قبض منه لتحصيل ديونه' : ''}.`
      : `سيعود ${who} «${party.name}» إلى القوائم.`;
    if (!(await ask.confirm({ title: deactivate ? `تعطيل ${who}` : `إعادة تفعيل ${who}`, message, confirmLabel: deactivate ? 'تعطيل' : 'إعادة تفعيل' }))) return;
    setError(undefined);
    setToggling(true);
    try {
      await api(`/api/${kind === 'customer' ? 'customers' : 'suppliers'}/${party.id}/active`, { body: { active: !deactivate } });
      void qc.invalidateQueries();
      if (deactivate) onHidden();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'تعذر حفظ التغيير');
    } finally {
      setToggling(false);
    }
  };
  const copyStatement = () => st.data && copyWhatsAppCard({shopName:shop.data?.shop?.name??'حرز الله',logo:shop.data?.shop?.logo,partyName:party.name,document:`كشف حساب من ${from} إلى ${to}`,previousBalance:st.data.openingBalance,amount:Math.abs(st.data.totalDebit-st.data.totalCredit),currentBalance:st.data.closingBalance});

  return (
    <div className="space-y-4">
      <Card className="p-5">
        <div className="flex flex-wrap items-start gap-4">
          <div>
            <h2 className="text-3xl font-extrabold">{party.name}</h2>
            <div className="mt-1 flex flex-wrap gap-2 text-base text-muted">
              {party.active === false && <Badge tone="warn">معطّل</Badge>}
              {party.priceTier && <Badge tone="primary">{TIER_LABELS[party.priceTier]}</Badge>}
              {party.phone && <span className="num">{party.phone}</span>}
              {party.creditLimit !== undefined && <span>الحد الائتماني: <b className="num">{shekel(party.creditLimit)}</b></span>}
            </div>
          </div>
          <div className="ms-auto text-start">
            <div className="text-base font-bold text-muted">الرصيد الحالي</div>
            <BalanceText partyType={kind} balance={party.balance} className="text-3xl" />
          </div>
        </div>
        <div className="mt-4 flex flex-wrap gap-2">
          {(kind === 'customer' || isOwner) && (
            <Button size="lg" onClick={() => onAction('voucher')}><HandCoins className="size-5" /> {kind === 'customer' ? 'سند قبض' : 'سند صرف'}</Button>
          )}
          {isOwner && <Button size="lg" variant="outline" onClick={() => onAction('clearing')}><ArrowLeftRight className="size-5" /> سند مقاصة</Button>}
          {isOwner && <Button size="lg" variant="outline" onClick={() => onAction('transfer')}><ArrowLeftRight className="size-5" /> تحويل رصيد</Button>}
          {isOwner && <Button size="lg" variant="outline" onClick={() => onAction('edit')}><Pencil className="size-5" /> تعديل البيانات</Button>}
          {isOwner && (
            <Button size="lg" variant="outline" disabled={toggling} onClick={() => void toggleActive()}>
              {party.active === false ? <><RotateCcw className="size-5" /> إعادة تفعيل</> : <><Ban className="size-5" /> تعطيل</>}
            </Button>
          )}
          {isOwner && kind === 'customer' && !party.isWalkIn && (
            <Button size="lg" variant="danger" onClick={() => onAction('delete')}><Trash2 className="size-5" /> حذف العميل</Button>
          )}
        </div>
      </Card>

      <Card>
        <div className="flex flex-wrap items-center gap-3 border-b border-border px-5 py-3">
          <h3 className="me-auto text-xl font-bold">كشف الحساب</h3>
          <label className="flex items-center gap-2 font-bold text-muted">من <DateInput className="h-11 w-44" value={from} onChange={(v) => setFrom(v)} /></label>
          <label className="flex items-center gap-2 font-bold text-muted">إلى <DateInput className="h-11 w-44" value={to} onChange={(v) => setTo(v)} /></label>
          <label className="flex items-center gap-1.5 text-sm font-bold text-muted">
            <input type="checkbox" checked={includeItemDetails} onChange={(e) => setIncludeItemDetails(e.target.checked)} />
            تفاصيل الأصناف
          </label>
          <Button variant="outline" onClick={printStatement}><Printer className="size-5" /> طباعة A4</Button>
          <Button variant="outline" onClick={saveStatement}><FileText className="size-5" /> تصدير PDF</Button>
          <Button variant="outline" onClick={()=>void copyStatement()}>نسخ كصورة للواتساب</Button>
          <Button variant="outline" onClick={() => void downloadFile(`${url}.xlsx?from=${from}&to=${to}${includeItemDetails ? '&includeItemDetails=true' : ''}`, `كشف-حساب-${party.name}.xlsx`).catch((e) => setError(e.message))}>
            <FileSpreadsheet className="size-5" /> Excel
          </Button>
        </div>
        <ErrorText>{error}</ErrorText>
        {st.data && (
          <table className="w-full text-base">
            <thead className="bg-bar text-white">
              <tr><th className="px-4 py-2.5 text-start">التاريخ</th><th className="px-3 py-2.5 text-start">المستند</th><th className="px-3 py-2.5 text-start">رقم</th><th className="px-3 py-2.5 text-start">البيان</th>
                <th className="px-3 py-2.5 text-start">عليه (مدين)</th><th className="px-3 py-2.5 text-start">له (دائن)</th><th className="px-3 py-2.5 text-start">الرصيد</th></tr>
            </thead>
            <tbody>
              <tr className="border-b border-border bg-canvas font-bold"><td className="px-4 py-2" colSpan={6}>رصيد افتتاحي للفترة {st.data.openingBalanceLabel ? `(${st.data.openingBalanceLabel})` : ''}</td><td className="px-3 py-2"><span className="num">{shekel(st.data.openingBalance)}</span></td></tr>
              {st.data.rows.map((r) => (
                <tr key={r.id} className="border-b border-border">
                  <td className="px-4 py-2"><span className="num">{dateText(r.date)}{r.docAt ? ` ${r.docAt}` : ''}</span></td>
                  <td className="px-3 py-2 font-bold">
                    <span className="flex flex-wrap items-center gap-2">{r.label}
                      {r.docStatus === 'voided' && ['receipt', 'payment', 'clearing', 'transfer_out', 'transfer_in'].includes(r.docType) && <Badge tone="danger">ملغى</Badge>}
                      {isOwner && r.docStatus === 'posted' && ['receipt', 'payment', 'clearing', 'transfer_out', 'transfer_in'].includes(r.docType) && (
                        <Button variant="ghost" className="h-8 px-2 text-sm text-danger" disabled={cancelling === r.id} onClick={() => void cancelDoc(r)}><Ban className="size-4" /> إلغاء</Button>
                      )}
                    </span>
                  </td>
                  <td className="px-3 py-2"><span className="num">{r.docNumber ?? ''}</span></td>
                  <td className="px-3 py-2 text-muted">
                    <div>{r.description}</div>
                    {r.itemDetails && r.itemDetails.length > 0 && (
                      <div className="mt-1 text-xs text-muted/80">{r.itemDetails.join(' · ')}</div>
                    )}
                  </td>
                  <td className="px-3 py-2"><span className="num">{r.debit ? shekel(r.debit) : ''}</span></td>
                  <td className="px-3 py-2"><span className="num">{r.credit ? shekel(r.credit) : ''}</span></td>
                  <td className="px-3 py-2"><span className={cn('num font-extrabold', r.balance > 0 && 'text-danger')}>{shekel(r.balance)}</span></td>
                </tr>
              ))}
              <tr className="bg-canvas font-extrabold">
                <td className="px-4 py-2.5" colSpan={4}>الإجمالي — <BalanceText partyType={kind} balance={st.data.closingBalance} /></td>
                <td className="px-3 py-2.5"><span className="num">{shekel(st.data.totalDebit)}</span></td>
                <td className="px-3 py-2.5"><span className="num">{shekel(st.data.totalCredit)}</span></td>
                <td className="px-3 py-2.5"><span className={cn('num', st.data.closingBalance > 0 && 'text-danger')}>{shekel(st.data.closingBalance)}</span></td>
              </tr>
            </tbody>
          </table>
        )}
        {st.data?.rows.length === 0 && <p className="p-6 text-center text-muted">لا توجد حركات في هذه الفترة</p>}
      </Card>
      {ask.dialog}
    </div>
  );
}
