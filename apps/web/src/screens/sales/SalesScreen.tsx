import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Ban, Eye, FileSpreadsheet, FileText, Image as ImageIcon, Pencil, Printer, Receipt, RotateCcw, Search, Trash2, X } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import { useAuth } from '@/auth/AuthContext';
import { useAskDialog } from '@/components/AskDialog';
import { useOwnerApproval } from '@/components/OwnerPinDialog';
import { Button } from '@/components/ui/button';
import { Badge, Select } from '@/components/ui/controls';
import { DateInput } from '@/components/ui/date-input';
import { Dialog, DialogActions } from '@/components/ui/dialog';
import { ErrorText, Input } from '@/components/ui/field';
import { api, ApiError, downloadFile } from '@/lib/api';
import { withBoxConfirm } from '@/lib/box-confirm';
import { cn, dateText, shekel, timeText } from '@/lib/format';
import { a4Html, printInvoice, savePdf } from '@/lib/print';
import { fetchShop, useTierLabels } from '@/lib/shop';
import type { PriceTier, SaleDetail, SessionState } from '@/lib/types';
import { copyWhatsAppCard } from '@/lib/whatsapp-card';
import type { ScreenKey } from '../AppShell';
import { withApproval } from '../pos/SalesDialogs';

interface SaleRow {
  id: number; number: number; version: number; status: 'posted' | 'voided'; postedAt: number; date: string; customerId: number; customer: string;
  tier: PriceTier; total: number; paid: number; onAccount: number; userId: number; user: string; returns: number; returnsTotal: number;
}
interface Summary { count: number; voided: number; total: number; paid: number; onAccount: number; returnsTotal: number }
interface InvoiceReturn { id: number; number: number; createdAt: number; total: number; refundType: string; user: string }

const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const fromIso = (s: string) => { const [y, m, d] = s.split('-').map(Number) as [number, number, number]; return new Date(y, m - 1, d); };
const errMsg = (e: unknown, fallback: string) => (e instanceof ApiError || e instanceof Error ? e.message : fallback);

/** Quick ranges relative to the shop day: the week starts on Saturday (Gaza). */
function quickRange(kind: 'today' | 'yesterday' | 'week' | 'month', day: string): [string, string] {
  const d = fromIso(day);
  if (kind === 'today') return [day, day];
  if (kind === 'yesterday') { const y = new Date(d); y.setDate(d.getDate() - 1); return [iso(y), iso(y)]; }
  if (kind === 'week') { const s = new Date(d); s.setDate(d.getDate() - ((d.getDay() + 1) % 7)); return [iso(s), day]; }
  return [iso(new Date(d.getFullYear(), d.getMonth(), 1)), day];
}

/** «المبيعات»: every sales invoice of a period, with filters, totals and every action on an invoice. */
export function SalesScreen({ onNavigate }: { onNavigate: (s: ScreenKey) => void }) {
  const { user } = useAuth();
  const isOwner = user?.role === 'owner';
  const tiers = useTierLabels();
  const session = useQuery({ queryKey: ['session'], queryFn: () => api<SessionState>('/api/session') });
  const users = useQuery({ queryKey: ['auth-users'], queryFn: () => api<{ id: number; name: string; role: string }[]>('/api/auth/users') });
  const day = session.data?.session?.businessDate ?? iso(new Date());
  const [range, setRange] = useState<[string, string] | null>(null);
  const [from, to] = range ?? [day, day];
  const [q, setQ] = useState('');
  const [status, setStatus] = useState<'posted' | 'voided' | 'all'>('posted');
  const [payment, setPayment] = useState<'all' | 'paid' | 'credit'>('all');
  const [tier, setTier] = useState<'' | PriceTier>('');
  const [userId, setUserId] = useState('');
  const [openId, setOpenId] = useState<number | null>(null);
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();

  const qs = useMemo(() => {
    const p = new URLSearchParams({ from, to, status, paymentStatus: payment });
    if (q.trim()) p.set('q', q.trim());
    if (tier) p.set('priceTier', tier);
    if (userId) p.set('userId', userId);
    return p.toString();
  }, [from, to, status, payment, q, tier, userId]);
  const list = useQuery({ queryKey: ['sales', 'screen', qs], queryFn: () => api<SaleRow[]>(`/api/sales?${qs}&limit=1000`) });
  const summary = useQuery({ queryKey: ['sales', 'summary', qs], queryFn: () => api<Summary>(`/api/sales/summary?${qs}`) });
  const active = (k: Parameters<typeof quickRange>[0]) => { const [a, b] = quickRange(k, day); return a === from && b === to; };
  const filtered = !!(q.trim() || tier || userId || payment !== 'all' || status !== 'posted' || range);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="flex items-center gap-2 text-2xl font-extrabold text-primary"><Receipt className="size-7" /> المبيعات</h1>
        <span className="text-base text-muted">
          {from === to ? <>يوم <span className="num">{dateText(from)}</span></> : <>من <span className="num">{dateText(from)}</span> إلى <span className="num">{dateText(to)}</span></>}
        </span>
        <Button variant="outline" className="ms-auto" onClick={() => void downloadFile(`/api/sales.xlsx?${qs}`, `المبيعات-${from}${from === to ? '' : `-${to}`}.xlsx`).catch((e) => setError(errMsg(e, 'تعذر التصدير')))}>
          <FileSpreadsheet className="size-5" /> تصدير Excel
        </Button>
      </div>

      {/* summary: sales amounts only, no cost or profit (same for owner and cashier) */}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <SummaryCard label="عدد الفواتير" value={<span className="num">{summary.data?.count ?? '…'}</span>} hint={summary.data?.voided ? `+ ${summary.data.voided} ملغاة` : undefined} />
        <SummaryCard label="إجمالي المبيعات" value={<span className="num">{summary.data ? shekel(summary.data.total) : '…'}</span>} hint={summary.data?.returnsTotal ? `مرتجعات ${shekel(summary.data.returnsTotal)}` : undefined} />
        <SummaryCard label="المدفوع" value={<span className="num">{summary.data ? shekel(summary.data.paid) : '…'}</span>} />
        <SummaryCard label="الآجل" value={<span className={cn('num', (summary.data?.onAccount ?? 0) > 0 && 'text-danger')}>{summary.data ? shekel(summary.data.onAccount) : '…'}</span>} />
      </div>

      <div className="space-y-3 rounded-2xl border border-border bg-surface p-3">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-base font-bold text-muted">من</span>
          <DateInput className="w-44" aria-label="من تاريخ" value={from} onChange={(v) => v && setRange([v, v > to ? v : to])} />
          <span className="text-base font-bold text-muted">إلى</span>
          <DateInput className="w-44" aria-label="إلى تاريخ" value={to} onChange={(v) => v && setRange([v < from ? v : from, v])} />
          <div className="inline-flex flex-wrap gap-1 rounded-xl border border-border p-1">
            {([['today', 'اليوم'], ['yesterday', 'أمس'], ['week', 'هذا الأسبوع'], ['month', 'هذا الشهر']] as const).map(([k, label]) => (
              <button key={k} onClick={() => setRange(k === 'today' ? null : quickRange(k, day))}
                className={cn('rounded-lg px-3 py-1.5 text-base font-bold', active(k) ? 'bg-primary text-on-primary' : 'text-muted hover:text-primary')}>{label}</button>
            ))}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-[14rem] flex-1">
            <Search className="pointer-events-none absolute start-3 top-1/2 size-5 -translate-y-1/2 text-muted" />
            <Input className="ps-10" placeholder="رقم الفاتورة أو اسم العميل…" value={q} onChange={(e) => setQ(e.target.value)} aria-label="بحث" />
          </div>
          <Select className="w-40" aria-label="الحالة" value={status} onChange={(e) => setStatus(e.target.value as typeof status)}>
            <option value="posted">المرحّلة</option><option value="voided">الملغاة</option><option value="all">الكل</option>
          </Select>
          <Select className="w-44" aria-label="السداد" value={payment} onChange={(e) => setPayment(e.target.value as typeof payment)}>
            <option value="all">كل حالات السداد</option><option value="paid">مدفوعة بالكامل</option><option value="credit">آجل أو جزئي</option>
          </Select>
          <Select className="w-40" aria-label="الشريحة" value={tier} onChange={(e) => setTier(e.target.value as typeof tier)}>
            <option value="">كل الشرائح</option>
            {(['retail', 'wholesale', 'super_wholesale'] as const).map((t) => <option key={t} value={t}>{tiers[t]}</option>)}
          </Select>
          <Select className="w-40" aria-label="المستخدم" value={userId} onChange={(e) => setUserId(e.target.value)}>
            <option value="">كل المستخدمين</option>
            {(users.data ?? []).map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
          </Select>
          {filtered && (
            <Button variant="ghost" onClick={() => { setRange(null); setQ(''); setStatus('posted'); setPayment('all'); setTier(''); setUserId(''); }}>
              <X className="size-5" /> مسح الفلاتر
            </Button>
          )}
        </div>
      </div>

      <ErrorText>{error}</ErrorText>
      {notice && (
        <div className="flex items-center gap-2 rounded-xl bg-canvas px-4 py-2 text-base font-bold text-primary">
          {notice}<button className="ms-auto text-muted" aria-label="إخفاء" onClick={() => setNotice(undefined)}><X className="size-5" /></button>
        </div>
      )}
      <div className="overflow-x-auto rounded-2xl border border-border bg-surface">
        <table className="w-full text-base">
          <thead className="bg-bar text-white">
            <tr>
              <th className="px-3 py-2 text-start">رقم</th><th className="px-2 py-2 text-start">التاريخ</th><th className="px-2 py-2 text-start">العميل</th>
              <th className="px-2 py-2 text-start">الشريحة</th><th className="px-2 py-2 text-start">الصافي</th><th className="px-2 py-2 text-start">المدفوع</th>
              <th className="px-2 py-2 text-start">الآجل</th><th className="px-2 py-2 text-start">المستخدم</th><th className="px-2 py-2 text-start"><span className="sr-only">إجراءات</span></th>
            </tr>
          </thead>
          <tbody>
            {list.data?.map((r) => (
              <tr key={r.id} className={cn('cursor-pointer border-b border-border hover:bg-warn-bg/40', r.status === 'voided' && 'text-muted')} onClick={() => setOpenId(r.id)}>
                <td className="px-3 py-2 font-bold">
                  <span className={cn('num', r.status === 'voided' && 'line-through decoration-danger/60')}>{r.number}</span>
                  <span className="ms-1 inline-flex flex-wrap gap-1 align-middle">
                    {r.version > 1 && <Badge tone="primary">معدّلة {r.version}</Badge>}
                    {r.status === 'voided' && <Badge tone="danger">ملغاة</Badge>}
                    {r.returns > 0 && <Badge tone="warn">مرتجع</Badge>}
                  </span>
                </td>
                <td className="whitespace-nowrap px-2 py-2"><span className="num">{dateText(r.date)}</span><span className="num ms-1.5 text-sm text-muted">{timeText(r.postedAt)}</span></td>
                <td className="px-2 py-2 font-bold">{r.customer}</td>
                <td className="px-2 py-2">{tiers[r.tier]}</td>
                <td className="px-2 py-2"><span className="num font-extrabold">{shekel(r.total)}</span></td>
                <td className="px-2 py-2"><span className="num">{shekel(r.paid)}</span></td>
                <td className="px-2 py-2">{r.onAccount > 0 ? <span className="num font-bold text-danger">{shekel(r.onAccount)}</span> : '—'}</td>
                <td className="px-2 py-2 text-muted">{r.user}</td>
                <td className="px-2 py-1.5"><Button variant="outline" onClick={(e) => { e.stopPropagation(); setOpenId(r.id); }}><Eye className="size-4" /> عرض</Button></td>
              </tr>
            ))}
          </tbody>
        </table>
        {list.isLoading && <p className="p-6 text-center text-muted">جارٍ التحميل…</p>}
        {list.data?.length === 0 && <p className="p-6 text-center text-muted">لا توجد فواتير بهذه الفلاتر</p>}
        {(list.data?.length ?? 0) >= 1000 && <p className="p-3 text-center text-sm text-muted">تُعرض أحدث 1000 فاتورة؛ ضيّق الفترة لرؤية البقية (الملخص والتصدير يشملان الكل).</p>}
      </div>

      {openId !== null && <SaleDetailDialog id={openId} isOwner={isOwner} onClose={() => setOpenId(null)} onEdited={() => onNavigate('pos')} onDeleted={(m) => { setOpenId(null); setNotice(m); }} />}
    </div>
  );
}

function SummaryCard({ label, value, hint }: { label: string; value: ReactNode; hint?: string }) {
  return (
    <div className="rounded-2xl border border-border bg-surface px-4 py-3 short:py-2">
      <div className="text-sm font-bold text-muted">{label}</div>
      <div className="text-2xl font-extrabold short:text-xl">{value}</div>
      {hint && <div className="text-sm text-muted">{hint}</div>}
    </div>
  );
}

/** One invoice: lines, payments, returns, and every action (print, PDF, WhatsApp, Excel, edit, void, delete). */
function SaleDetailDialog({ id, isOwner, onClose, onEdited, onDeleted }: { id: number; isOwner: boolean; onClose: () => void; onEdited: () => void; onDeleted: (msg: string) => void }) {
  const qc = useQueryClient();
  const ask = useAskDialog();
  const { request: approve, dialog: approvalDialog } = useOwnerApproval();
  const shop = useQuery({ queryKey: ['shop'], queryFn: fetchShop });
  const tiers = useTierLabels();
  const detail = useQuery({ queryKey: ['sale', id], queryFn: () => api<SaleDetail>(`/api/sales/${id}`) });
  const returns = useQuery({ queryKey: ['sale', id, 'returns'], queryFn: () => api<InvoiceReturn[]>(`/api/sales/${id}/returns`) });
  const [error, setError] = useState<string>();
  const [toast, setToast] = useState<string>();
  const [busy, setBusy] = useState(false);
  const d = detail.data;
  const shopInfo = shop.data?.shop ?? null;
  const posted = d?.status === 'posted';
  const hasReturns = (returns.data?.length ?? 0) > 0;

  const run = async (fn: () => Promise<void>, fallback: string) => {
    setError(undefined);
    setBusy(true);
    try { await fn(); } catch (e) { setError(errMsg(e, fallback)); } finally { setBusy(false); }
  };
  const flash = (m: string) => { setToast(m); setTimeout(() => setToast(undefined), 3500); };

  const doVoid = () => run(async () => {
    if (!d) return;
    if (!(await ask.confirm({ title: `إلغاء الفاتورة ${d.number}`, message: 'ستعود البضاعة للمخزون ويُرد المدفوع من نفس الصناديق، ويُعكس أثرها على حساب العميل. تبقى الفاتورة في السجل كملغاة.', confirmLabel: 'إلغاء الفاتورة', danger: true }))) return;
    const r = await withBoxConfirm(ask.confirm, (allowNegativeBox) =>
      withApproval(approve, (ownerPin) => api(`/api/sales/${d.id}/void`, { body: { ownerPin, allowNegativeBox, reason: 'إلغاء من شاشة المبيعات' } })));
    if (r) { void qc.invalidateQueries(); flash('أُلغيت الفاتورة'); }
  }, 'تعذر الإلغاء');

  const doEdit = () => run(async () => {
    if (!d) return;
    await api(`/api/sales/${d.id}/edit`, { body: {} });
    void qc.invalidateQueries({ queryKey: ['drafts'] });
    onEdited();
  }, 'تعذر فتح الفاتورة للتعديل');

  const doDelete = () => run(async () => {
    if (!d) return;
    const preview = await api<{ number: number; versions: number; returns: number }>(`/api/sales/${d.id}/delete-preview`);
    if (preview.returns > 0 && !(await ask.confirm({
      title: 'على الفاتورة مرتجعات',
      message: <>على الفاتورة <b className="num">{preview.number}</b> عدد <b className="num">{preview.returns}</b> مرتجع. الحذف النهائي يحذف المرتجعات أيضاً ويعكس أثرها على المخزون والصندوق وحساب العميل.</>,
      confirmLabel: 'متابعة الحذف مع المرتجعات', danger: true,
    }))) return;
    const ok = await ask.confirm({
      title: `حذف الفاتورة ${preview.number} نهائياً`,
      message: (
        <div className="space-y-2">
          <p>سيتم حذف الفاتورة{preview.versions > 1 ? ` وكل نسخها المعدّلة (${preview.versions})` : ''} من النظام نهائياً، وعكس أثرها على المخزون ودفعات الصلاحية والصندوق وحساب العميل.</p>
          <p className="font-bold text-danger">لا يمكن التراجع عن هذا الإجراء. يُفضَّل «الإلغاء» إذا كنت تريد إبقاء أثر الفاتورة في السجل.</p>
        </div>
      ),
      confirmLabel: 'نعم، احذف نهائياً', danger: true,
    });
    if (!ok) return;
    const pin = await ask.prompt({ title: 'رمز المالك', message: 'أدخل رمز المالك لتأكيد الحذف النهائي.', label: 'رمز المالك', type: 'password', numeric: true, confirmLabel: 'حذف نهائي' });
    if (!pin) return;
    const res = await api<{ backupError?: string }>(`/api/sales/${d.id}/delete`, { body: { ownerPin: pin, includeReturns: preview.returns > 0, reason: 'حذف من شاشة المبيعات' } });
    void qc.invalidateQueries();
    onDeleted(`حُذفت الفاتورة ${preview.number} نهائياً${res.backupError ? ` — تنبيه: تعذر أخذ نسخة الأمان قبلها (${res.backupError})` : ''}`);
  }, 'تعذر حذف الفاتورة');

  const print = (template: 'thermal' | 'a4') => run(async () => { if (d) await printInvoice(d, shopInfo, template, shopInfo?.invoiceFooter); }, 'تعذرت الطباعة');
  const pdf = () => run(async () => { if (d) await savePdf(a4Html(d, shopInfo), `فاتورة-${d.number}.pdf`); }, 'تعذر حفظ PDF');
  const whatsapp = () => run(async () => {
    if (!d) return;
    await copyWhatsAppCard({ shopName: shopInfo?.name ?? 'حرز الله', logo: shopInfo?.logo, partyName: d.customer.name, document: `فاتورة مبيعات رقم ${d.number}`, previousBalance: d.previousBalance, amount: d.total, currentBalance: d.currentBalance });
    flash('نُسخت بطاقة الفاتورة كصورة — الصقها في واتساب');
  }, 'تعذر نسخ الصورة');
  const excel = () => run(async () => { if (d) await downloadFile(`/api/sales/${d.id}.xlsx`, `فاتورة-${d.number}.xlsx`); }, 'تعذر التصدير');

  return (
    <Dialog open onOpenChange={(o) => !o && !busy && onClose()} className="w-[min(1100px,calc(100vw-32px))]"
      title={d ? <span className="flex flex-wrap items-center gap-2">فاتورة رقم <span className="num">{d.number}</span>
        {d.version > 1 && <Badge tone="primary">معدّلة {d.version}</Badge>}{d.status === 'voided' && <Badge tone="danger">ملغاة</Badge>}</span> : 'فاتورة'}>
      {ask.dialog}
      {approvalDialog}
      {!d && <p className="p-6 text-center text-muted">{detail.isError ? errMsg(detail.error, 'تعذر تحميل الفاتورة') : 'جارٍ التحميل…'}</p>}
      {d && (
        <>
          <div className="mb-3 flex flex-wrap gap-x-6 gap-y-1 rounded-xl bg-canvas px-4 py-2 text-base">
            <span>العميل: <b>{d.customer.name}</b></span>
            <span>التاريخ: <b className="num">{d.date ? dateText(d.date) : '—'}</b>{d.postedAt && <span className="num ms-1.5 text-muted">{timeText(d.postedAt)}</span>}</span>
            <span>الشريحة: <b>{tiers[d.priceTier]}</b></span>
            <span>المستخدم: <b>{d.user}</b></span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-base">
              <thead className="border-b-2 border-border text-muted">
                <tr><th className="py-2 text-start">الصنف</th><th className="py-2 text-start">الوحدة</th><th className="py-2 text-start">الكمية</th><th className="py-2 text-start">السعر</th><th className="py-2 text-start">الخصم</th><th className="py-2 text-start">الإجمالي</th></tr>
              </thead>
              <tbody>
                {d.items.map((i) => (
                  <tr key={i.id} className="border-b border-border">
                    <td className="py-2 font-bold">{i.productName}{i.returnedBase > 0 && <span className="ms-2"><Badge tone="warn">مرتجع {i.returnedBase / i.factor}</Badge></span>}</td>
                    <td className="py-2">{i.unitName}</td>
                    <td className="py-2"><span className="num">{i.qty}</span></td>
                    <td className="py-2"><span className="num">{shekel(i.unitPrice)}</span></td>
                    <td className="py-2">{i.discount ? <span className="num">{shekel(i.discount)}</span> : '—'}</td>
                    <td className="py-2"><span className="num font-bold">{shekel(i.total)}</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="mt-3 grid gap-3 md:grid-cols-2">
            <div className="space-y-2">
              <div className="rounded-xl border border-border p-3">
                <div className="mb-1 font-bold text-muted">الدفعات</div>
                {d.payments.length === 0 ? <div className="text-muted">لا توجد دفعات (آجل بالكامل)</div> : d.payments.map((p, k) => (
                  <div key={k} className="flex justify-between gap-2"><span>{p.method}{p.reference ? ` — ${p.reference}` : ''}</span><span className="num font-bold">{shekel(p.ilsAmount)}</span></div>
                ))}
              </div>
              {hasReturns && (
                <div className="rounded-xl border border-warn/40 bg-warn-bg/40 p-3">
                  <div className="mb-1 flex items-center gap-1 font-bold text-warn"><RotateCcw className="size-4" /> المرتجعات</div>
                  {returns.data!.map((r) => (
                    <div key={r.id} className="flex justify-between gap-2">
                      <span>رقم <span className="num">{r.number}</span> · <span className="num">{dateText(iso(new Date(r.createdAt)))}</span> · {r.refundType === 'account' ? 'على الحساب' : 'نقداً'}</span>
                      <span className="num font-bold">{shekel(r.total)}</span>
                    </div>
                  ))}
                </div>
              )}
              {d.notes && <div className="text-muted">ملاحظات: {d.notes}</div>}
            </div>
            <div className="rounded-xl border border-border p-3 text-base">
              {([['المجموع', d.subtotal], ['خصم الفاتورة', d.invoiceDiscount], ['الصافي', d.total], ['المدفوع', d.paid], ['على الحساب', d.onAccount]] as const).map(([k, v]) => (
                <div key={k} className={cn('flex justify-between', k === 'الصافي' && 'text-lg font-extrabold')}><span>{k}</span><span className={cn('num', k === 'على الحساب' && v > 0 && 'font-bold text-danger')}>{shekel(v)}</span></div>
              ))}
              {!d.customer.isWalkIn && (
                <div className="mt-2 border-t border-border pt-2 text-muted">
                  <div className="flex justify-between"><span>الرصيد السابق</span><span className="num">{shekel(d.previousBalance)}</span></div>
                  <div className="flex justify-between"><span>الرصيد بعد الفاتورة</span><span className="num">{shekel(d.currentBalance)}</span></div>
                </div>
              )}
            </div>
          </div>
          <DialogActions>
            {toast && <div className="mb-2 rounded-xl bg-canvas px-3 py-1.5 text-base font-bold text-primary">{toast}</div>}
            <div className="mb-2 empty:hidden"><ErrorText>{error}</ErrorText></div>
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="outline" disabled={busy} onClick={() => void print('thermal')}><Printer className="size-4" /> 80mm</Button>
              <Button variant="outline" disabled={busy} onClick={() => void print('a4')}><Printer className="size-4" /> A4</Button>
              <Button variant="outline" disabled={busy} onClick={() => void pdf()}><FileText className="size-4" /> PDF</Button>
              <Button variant="outline" disabled={busy} onClick={() => void whatsapp()}><ImageIcon className="size-4" /> واتساب</Button>
              <Button variant="outline" disabled={busy} onClick={() => void excel()}><FileSpreadsheet className="size-4" /> Excel</Button>
              <span className="ms-auto" />
              {isOwner && posted && !hasReturns && <Button variant="outline" disabled={busy} onClick={() => void doEdit()}><Pencil className="size-4" /> تعديل</Button>}
              {posted && !hasReturns && <Button variant="danger" disabled={busy} onClick={() => void doVoid()}><Ban className="size-4" /> إلغاء</Button>}
              {isOwner && <Button variant="danger" disabled={busy} onClick={() => void doDelete()}><Trash2 className="size-4" /> حذف نهائي</Button>}
            </div>
          </DialogActions>
        </>
      )}
    </Dialog>
  );
}
