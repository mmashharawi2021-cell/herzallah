import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle, ArrowRight, Ban, CheckCircle2, ClipboardCheck, Eraser, FileSpreadsheet, FileText, Play, Printer, ScanBarcode, Search,
} from 'lucide-react';
import { formatQty } from '@herzallah/shared';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useAuth } from '@/auth/AuthContext';
import { useAskDialog } from '@/components/AskDialog';
import { useOwnerApproval } from '@/components/OwnerPinDialog';
import { Button } from '@/components/ui/button';
import { Card, CardHeader } from '@/components/ui/card';
import { Badge, Select, stopEnter } from '@/components/ui/controls';
import { Dialog } from '@/components/ui/dialog';
import { ErrorText, Field, Input } from '@/components/ui/field';
import { api, ApiError, downloadFile } from '@/lib/api';
import { cn, shekel, timeText } from '@/lib/format';
import { countHtml, printDoc, savePdf } from '@/lib/print';
import { fetchShop } from '@/lib/shop';
import type { Category, CountFilter, CountLine, CountSession, CountSessionRow, ShopInfo } from '@/lib/types';

/**
 * جرد المخزون بجلسات: يُحفظ كل سطر لحظة عدّه (يتحمّل إغلاق البرنامج وانقطاع الكهرباء) ولا يتغير المخزون ولا الحسابات
 * إلا عند الاعتماد النهائي من المالك (أو برمز المالك). «لم يُجرد» يختلف عن «معدود = 0».
 */

const errMsg = (e: unknown, fallback = 'حدث خطأ') => (e instanceof ApiError || e instanceof Error ? e.message : fallback);
const msDate = (ms: number) => {
  const d = new Date(ms);
  return `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`;
};
const STATUS_LABEL = { open: 'مفتوح', posted: 'معتمد', cancelled: 'ملغى' } as const;
const FILTERS: { key: CountFilter; label: string; count: (s: CountSession['summary']) => number }[] = [
  { key: 'all', label: 'الكل', count: (s) => s.lines },
  { key: 'uncounted', label: 'لم يُجرد', count: (s) => s.uncounted },
  { key: 'matched', label: 'مطابق', count: (s) => s.matched },
  { key: 'short', label: 'عجز', count: (s) => s.short },
  { key: 'surplus', label: 'زيادة', count: (s) => s.surplus },
  { key: 'moved', label: 'تحرك أثناء الجرد', count: (s) => s.moved },
];

export function StockCountPanel() {
  const [openId, setOpenId] = useState<number | null>(null);
  return openId ? <CountSessionView id={openId} onBack={() => setOpenId(null)} /> : <CountSessionsList onOpen={setOpenId} />;
}

// ------------------------------------------------------------------ list + new count

function CountSessionsList({ onOpen }: { onOpen: (id: number) => void }) {
  const isOwner = useAuth().user?.role === 'owner';
  const qc = useQueryClient();
  const list = useQuery({ queryKey: ['stock-counts'], queryFn: () => api<CountSessionRow[]>('/api/stock-counts') });
  const cats = useQuery({ queryKey: ['categories'], queryFn: () => api<Category[]>('/api/categories') });
  const [categoryId, setCategoryId] = useState('');
  const [notes, setNotes] = useState('');
  const create = useMutation({
    mutationFn: () => api<{ id: number }>('/api/stock-counts', { body: { categoryId: categoryId ? Number(categoryId) : null, notes: notes.trim() || undefined } }),
    onSuccess: (r) => {
      void qc.invalidateQueries({ queryKey: ['stock-counts'] });
      onOpen(r.id);
    },
  });
  const open = list.data?.filter((s) => s.status === 'open') ?? [];

  return (
    <div className="space-y-5">
      <Card>
        <CardHeader title="بدء جرد جديد" icon={<ClipboardCheck className="size-6" />} />
        <div className="space-y-4 p-5" onKeyDown={stopEnter}>
          <p className="text-base text-muted">
            يُحمَّل كل صنف بكميته في النظام. اعدد بالباركود أو بإدخال الكمية، واحفظ وأكمل لاحقاً متى شئت.
            لا يتغير المخزون ولا الحسابات إلا بعد <b className="text-ink">اعتماد الجرد</b> من المالك.
          </p>
          <div className="flex flex-wrap items-end gap-3">
            <div className="w-64"><Field label="نطاق الجرد">
              <Select value={categoryId} onChange={(e) => setCategoryId(e.target.value)}>
                <option value="">كل الأصناف</option>
                {cats.data?.map((c) => <option key={c.id} value={c.id}>تصنيف: {c.name}</option>)}
              </Select>
            </Field></div>
            <div className="min-w-64 flex-1"><Field label="ملاحظات (اختياري)">
              <Input value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="مثال: جرد نهاية الشهر" />
            </Field></div>
            <Button size="lg" disabled={create.isPending} onClick={() => create.mutate()}><Play className="size-5" /> بدء الجرد</Button>
          </div>
          {create.error && <ErrorText>{errMsg(create.error)}</ErrorText>}
          {open.length > 0 && (
            <p className="flex items-center gap-2 rounded-xl bg-warn-bg px-4 py-3 font-bold text-warn">
              <AlertTriangle className="size-5" /> يوجد {open.length} جرد مفتوح لم يُعتمد بعد — يمكنك إكماله من السجل أدناه.
            </p>
          )}
        </div>
      </Card>

      <Card>
        <CardHeader title="سجل الجرد" />
        <div className="overflow-x-auto p-5">
          {list.isLoading ? <p className="text-muted">جاري التحميل…</p> : !list.data?.length ? <p className="text-muted">لا يوجد جرد بعد.</p> : (
            <table className="w-full text-base">
              <thead className="border-b-2 border-border text-muted">
                <tr>
                  <th className="py-2 text-start">رقم</th><th className="py-2 text-start">التاريخ</th><th className="py-2 text-start">النطاق</th>
                  <th className="py-2 text-start">أنشأه</th><th className="py-2 text-start">المعدود</th><th className="py-2 text-start">الحالة</th>
                  <th className="py-2 text-start">التسوية</th>{isOwner && <th className="py-2 text-start">صافي القيمة</th>}<th />
                </tr>
              </thead>
              <tbody>
                {list.data.map((s) => (
                  <tr key={s.id} className="border-b border-border hover:bg-canvas">
                    <td className="py-2"><span className="num">{s.number}</span></td>
                    <td className="py-2"><span className="num">{msDate(s.createdAt)}</span></td>
                    <td className="py-2">{s.title}</td>
                    <td className="py-2">{s.createdBy}</td>
                    <td className="py-2"><span className="num">{s.counted} / {s.lines}</span></td>
                    <td className="py-2"><Badge tone={s.status === 'open' ? 'warn' : s.status === 'posted' ? 'primary' : 'muted'}>{STATUS_LABEL[s.status]}</Badge></td>
                    <td className="py-2">{s.adjustmentNumber ? <span className="num">{s.adjustmentNumber}</span> : '—'}</td>
                    {isOwner && <td className="py-2">{s.status === 'posted' ? <span className={cn('num font-bold', (s.valueDelta ?? 0) < 0 && 'text-danger')}>{shekel(s.valueDelta ?? 0)}</span> : '—'}</td>}
                    <td className="py-2 text-end"><Button variant="outline" onClick={() => onOpen(s.id)}>{s.status === 'open' ? 'متابعة الجرد' : 'عرض'}</Button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </Card>
    </div>
  );
}

// ------------------------------------------------------------------ one count

const PAGE = 150;

function CountSessionView({ id, onBack }: { id: number; onBack: () => void }) {
  const isOwner = useAuth().user?.role === 'owner';
  const qc = useQueryClient();
  const approval = useOwnerApproval();
  const ask = useAskDialog();
  const [q, setQ] = useState('');
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<CountFilter>('all');
  const [limit, setLimit] = useState(PAGE);
  const [scan, setScan] = useState('');
  const [scanMsg, setScanMsg] = useState<{ ok: boolean; text: string }>();
  const [error, setError] = useState<string>();
  const [confirm, setConfirm] = useState(false);
  const [done, setDone] = useState<string>();
  const scanRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const t = setTimeout(() => { setQuery(q.trim()); setLimit(PAGE); }, 250);
    return () => clearTimeout(t);
  }, [q]);

  const key = ['stock-count', id, query, filter] as const;
  const view = useQuery({
    queryKey: key,
    queryFn: () => api<CountSession>(`/api/stock-counts/${id}?${new URLSearchParams({ ...(query ? { q: query } : {}), filter })}`),
    placeholderData: keepPreviousData,
  });
  const shop = useQuery({ queryKey: ['shop'], queryFn: fetchShop });
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['stock-count', id] });
    void qc.invalidateQueries({ queryKey: ['stock-counts'] });
  };
  const c = view.data;
  const editable = c?.status === 'open';

  const saveLine = async (productId: number, countedBase: number | null) => {
    setError(undefined);
    try {
      await api(`/api/stock-counts/${id}/lines/${productId}`, { method: 'PUT', body: { countedBase } });
      refresh();
    } catch (e) {
      setError(errMsg(e));
    }
  };

  const doScan = async () => {
    const code = scan.trim();
    if (!code) return;
    setScan('');
    try {
      const r = await api<CountLine & { scannedUnit: { name: string; factor: number } }>(`/api/stock-counts/${id}/scan`, { body: { barcode: code } });
      setScanMsg({ ok: true, text: `${r.name}: +1 ${r.scannedUnit.name} ← المعدود الآن ${r.countedText}` });
      refresh();
    } catch (e) {
      setScanMsg({ ok: false, text: errMsg(e) });
    }
    scanRef.current?.focus();
  };

  const cancel = useMutation({
    mutationFn: () => api(`/api/stock-counts/${id}/cancel`, { body: {} }),
    onSuccess: () => { refresh(); setDone('تم إلغاء الجرد. لم يتغير شيء في المخزون.'); },
    onError: (e) => setError(errMsg(e)),
  });

  const approve = useMutation({
    mutationFn: async () => {
      const post = (ownerPin?: string) => api<{ counted: number; adjusted: number; adjustmentNumber: number | null; valueDelta?: number; clamped: number }>(
        `/api/stock-counts/${id}/approve`, { body: ownerPin ? { ownerPin } : {} });
      try {
        return await post();
      } catch (err) {
        if (!(err instanceof ApiError) || err.code !== 'auth.owner_required') throw err;
        const pin = await approval.request(err.actions ?? []);
        if (!pin) return null;
        return post(pin);
      }
    },
    onSuccess: (r) => {
      setConfirm(false);
      if (!r) return;
      setDone(`تم اعتماد الجرد: ${r.counted} صنف معدود، ${r.adjusted} صنف تمت تسويته${r.adjustmentNumber ? ` (تسوية رقم ${r.adjustmentNumber})` : ''}${r.valueDelta !== undefined ? ` — صافي فرق القيمة ${shekel(r.valueDelta)}` : ''}.`);
      refresh();
      for (const k of ['products', 'product', 'dashboard']) void qc.invalidateQueries({ queryKey: [k] });
    },
    onError: (e) => { setConfirm(false); setError(errMsg(e)); },
  });

  const filterLabel = useMemo(() => [filter !== 'all' ? FILTERS.find((f) => f.key === filter)?.label : '', query ? `بحث: ${query}` : ''].filter(Boolean).join(' — '), [filter, query]);
  const printOut = (mode: 'sheet' | 'report', pdf = false) => {
    if (!c) return;
    const html = countHtml(c, shop.data?.shop ?? null, mode, filterLabel || undefined);
    const name = `${mode === 'sheet' ? 'ورقة-جرد' : 'فروقات-جرد'}-${c.number}`;
    (pdf ? savePdf(html, `${name}.pdf`) : printDoc(html, { pageSize: 'a4' })).catch((e: unknown) => setError(errMsg(e, 'تعذرت الطباعة')));
  };

  if (!c) {
    return <Card><div className="p-5">{view.error ? <ErrorText>{errMsg(view.error)}</ErrorText> : <p className="text-muted">جاري التحميل…</p>}</div></Card>;
  }
  const s = c.summary;
  const progress = s.lines ? Math.round((s.counted / s.lines) * 100) : 0;

  return (
    <div className="space-y-4" onKeyDown={stopEnter}>
      <Card>
        <div className="flex flex-wrap items-center gap-3 border-b border-border p-4">
          <Button variant="ghost" onClick={onBack}><ArrowRight className="size-5" /> سجل الجرد</Button>
          <h2 className="text-xl font-extrabold text-primary">جرد رقم <span className="num">{c.number}</span> — {c.title}</h2>
          <Badge tone={c.status === 'open' ? 'warn' : c.status === 'posted' ? 'primary' : 'muted'}>{STATUS_LABEL[c.status]}</Badge>
          <span className="text-muted">بدأه {c.createdBy} في <span className="num">{msDate(c.createdAt)} {timeText(c.createdAt)}</span></span>
          {c.status === 'posted' && <span className="text-muted">— اعتمده {c.approvedBy}{c.adjustmentNumber ? <> (تسوية رقم <span className="num">{c.adjustmentNumber}</span>)</> : ' (بلا فروقات)'}</span>}
        </div>

        <div className="space-y-4 p-4">
          {/* progress + value summary */}
          <div className="flex flex-wrap items-center gap-4">
            <div className="min-w-56 flex-1">
              <div className="mb-1 flex justify-between text-base"><span>تم جرد <b className="num">{s.counted}</b> من <b className="num">{s.lines}</b></span><span className="num font-bold">{progress}%</span></div>
              <div className="h-3 overflow-hidden rounded-full bg-ink/10"><div className="h-full bg-primary" style={{ width: `${progress}%` }} /></div>
            </div>
            {s.netValue !== undefined && (
              <div className="flex flex-wrap gap-4 rounded-xl bg-canvas px-4 py-2 text-base">
                <span>قيمة العجز: <b className="num text-danger">{shekel(s.shortValue ?? 0)}</b></span>
                <span>قيمة الزيادة: <b className="num">{shekel(s.surplusValue ?? 0)}</b></span>
                <span>الصافي: <b className={cn('num', s.netValue < 0 && 'text-danger')}>{shekel(s.netValue)}</b></span>
              </div>
            )}
          </div>

          {editable && (
            <div className="flex flex-wrap items-center gap-3">
              <div className="relative w-full max-w-md">
                <ScanBarcode className="pointer-events-none absolute start-3 top-1/2 size-5 -translate-y-1/2 text-muted" />
                {/* the field is LTR (barcodes) inside an RTL page: its padding for the icon is on its right = inline end */}
                <Input
                  ref={scanRef}
                  autoFocus
                  data-autofocus
                  className="pe-10"
                  dir="ltr"
                  value={scan}
                  onChange={(e) => setScan(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void doScan(); } }}
                  placeholder="امسح الباركود: كل مسحة تضيف وحدة واحدة (حبة أو كرتونة)"
                />
              </div>
              {scanMsg && <span className={cn('font-bold', scanMsg.ok ? 'text-primary' : 'text-danger')}>{scanMsg.text}</span>}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <div className="relative w-full max-w-xs">
              <Search className="pointer-events-none absolute start-3 top-1/2 size-5 -translate-y-1/2 text-muted" />
              <Input className="ps-10" value={q} onChange={(e) => setQ(e.target.value)} placeholder="بحث: اسم أو كود أو باركود" />
            </div>
            {FILTERS.map((f) => (
              <button
                key={f.key}
                type="button"
                onClick={() => { setFilter(f.key); setLimit(PAGE); }}
                className={cn('rounded-full border-2 px-3 py-1.5 text-base font-bold', filter === f.key ? 'border-warn bg-warn-bg text-warn' : 'border-border bg-surface text-ink hover:border-primary')}
              >
                {f.label} <span className="num">{f.count(s)}</span>
              </button>
            ))}
          </div>

          <div className="flex flex-wrap gap-2">
            <Button variant="outline" onClick={() => printOut('sheet')}><Printer className="size-5" /> طباعة ورقة الجرد</Button>
            <Button variant="outline" onClick={() => printOut('report')}><Printer className="size-5" /> طباعة الفروقات</Button>
            <Button variant="outline" onClick={() => printOut('report', true)}><FileText className="size-5" /> PDF</Button>
            <Button variant="outline" onClick={() => downloadFile(`/api/stock-counts/${id}.xlsx`, `جرد-${c.number}.xlsx`).catch((e: unknown) => setError(errMsg(e, 'تعذر التصدير')))}><FileSpreadsheet className="size-5" /> Excel</Button>
            {editable && (
              <div className="ms-auto flex gap-2">
                <Button variant="danger" disabled={cancel.isPending} onClick={async () => { if (await ask.confirm({ title: 'إلغاء الجرد', message: 'إلغاء هذا الجرد؟ لن يتغير شيء في المخزون.', confirmLabel: 'إلغاء الجرد', danger: true })) cancel.mutate(); }}><Ban className="size-5" /> إلغاء الجرد</Button>
                <Button variant="pay" disabled={s.counted === 0} title={s.counted === 0 ? 'لم يُجرد أي صنف بعد' : undefined} onClick={() => { setError(undefined); setConfirm(true); }}>
                  <CheckCircle2 className="size-5" /> اعتماد الجرد
                </Button>
              </div>
            )}
          </div>
          <ErrorText>{error}</ErrorText>
          {done && <p className="flex items-center gap-2 rounded-xl border border-primary/30 bg-primary/10 px-4 py-3 text-base font-bold text-primary"><CheckCircle2 className="size-5" /> {done}</p>}
        </div>
      </Card>

      <Card>
        <div className="overflow-x-auto">
          <table className="w-full text-base">
            <thead className="border-b-2 border-border text-muted">
              <tr>
                <th className="px-3 py-2 text-start">الصنف</th>
                <th className="px-3 py-2 text-start">في النظام</th>
                <th className="px-3 py-2 text-start">الكمية الفعلية</th>
                <th className="px-3 py-2 text-start">الفرق</th>
                {isOwner && <th className="px-3 py-2 text-start">قيمة الفرق</th>}
                <th className="px-3 py-2 text-start">الحالة</th>
              </tr>
            </thead>
            <tbody>
              {c.lines.slice(0, limit).map((l) => (
                <CountRow key={`${l.productId}:${l.countedBase ?? 'x'}`} line={l} editable={editable} showValue={isOwner} onSave={(v) => void saveLine(l.productId, v)} />
              ))}
            </tbody>
          </table>
          {c.lines.length === 0 && <p className="p-5 text-muted">لا توجد أصناف بهذا البحث أو الفلتر.</p>}
          {c.lines.length > limit && (
            <div className="p-4 text-center"><Button variant="outline" onClick={() => setLimit((n) => n + PAGE)}>عرض المزيد ({c.lines.length - limit} صنفاً)</Button></div>
          )}
        </div>
      </Card>

      <Dialog open={confirm} onOpenChange={setConfirm} title="اعتماد الجرد" className="w-[min(520px,calc(100vw-32px))]">
        <div className="space-y-3 text-base">
          <p>سيتم تسوية المخزون للأصناف المعدودة (<b className="num">{s.counted}</b> صنفاً): عجز <b className="num">{s.short}</b>، زيادة <b className="num">{s.surplus}</b>، مطابق <b className="num">{s.matched}</b>.</p>
          {s.uncounted > 0 && <p className="text-muted">الأصناف التي لم تُجرد (<span className="num">{s.uncounted}</span>) تبقى كما هي.</p>}
          {s.moved > 0 && (
            <p className="flex items-start gap-2 rounded-xl bg-warn-bg px-3 py-2 font-bold text-warn">
              <AlertTriangle className="mt-0.5 size-5 shrink-0" />
              {s.moved} صنفاً تحرك (بيع/شراء) بعد عدّه. يُحسب الفرق من كمية النظام لحظة العد، فلا تُسجَّل المبيعات اللاحقة عجزاً.
            </p>
          )}
          {s.netValue !== undefined && <p>صافي فرق القيمة: <b className={cn('num', s.netValue < 0 && 'text-danger')}>{shekel(s.netValue)}</b></p>}
          <p className="text-muted">بعد الاعتماد لا يمكن تعديل هذا الجرد، ويُحفظ مع التسوية في السجل.</p>
          <div className="flex justify-end gap-2 pt-2">
            <Button variant="outline" onClick={() => setConfirm(false)}>رجوع</Button>
            <Button variant="pay" data-autofocus disabled={approve.isPending} onClick={() => approve.mutate()}><CheckCircle2 className="size-5" /> اعتماد وتسوية المخزون</Button>
          </div>
        </div>
      </Dialog>
      {approval.dialog}
      {ask.dialog}
    </div>
  );
}

// ------------------------------------------------------------------ one line

/** Counted quantity per unit (largest first), so 3 cartons + 5 pieces is typed as it is on the shelf. */
function splitUnits(base: number | null, units: CountLine['units']): Record<number, string> {
  const out: Record<number, string> = {};
  if (base === null) return out;
  let rest = base;
  const sorted = [...units].sort((a, b) => b.factor - a.factor);
  sorted.forEach((u, i) => {
    const q = i === sorted.length - 1 ? rest : Math.floor(rest / u.factor);
    rest -= q * u.factor;
    out[u.id] = q ? String(q) : '';
  });
  if (base === 0) out[sorted[sorted.length - 1]!.id] = '0';
  return out;
}

function CountRow({ line, editable, showValue, onSave }: { line: CountLine; editable: boolean; showValue: boolean; onSave: (base: number | null) => void }) {
  const [qty, setQty] = useState(() => splitUnits(line.countedBase, line.units));
  const [bad, setBad] = useState(false);
  const units = [...line.units].sort((a, b) => b.factor - a.factor);

  const commit = () => {
    const texts = units.map((u) => (qty[u.id] ?? '').trim());
    if (texts.every((t) => t === '')) {
      if (line.countedBase !== null) onSave(null);
      return;
    }
    let total = 0;
    for (const [i, u] of units.entries()) {
      const n = texts[i] === '' ? 0 : Number(texts[i]);
      if (!Number.isSafeInteger(n) || n < 0) { setBad(true); return; }
      total += n * u.factor;
    }
    setBad(false);
    if (total !== line.countedBase) onSave(total);
  };

  const tone = { uncounted: '', matched: 'bg-primary/5', short: 'bg-danger/5', surplus: 'bg-warn-bg/60' }[line.status];
  return (
    <tr className={cn('border-b border-border align-middle', tone)}>
      <td className="px-3 py-2">
        <div className="font-bold">{line.name}</div>
        <div className="text-sm text-muted"><span className="num">{line.code}</span>{line.category ? ` · ${line.category}` : ''}</div>
      </td>
      <td className="px-3 py-2">
        {line.systemText}
        {line.moved && <div className="text-sm font-bold text-warn">الآن في النظام: {formatQty(line.currentBase, line.units)}</div>}
      </td>
      <td className="px-3 py-1.5">
        {editable ? (
          <div
            className="flex flex-wrap items-center gap-2"
            onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) commit(); }}
          >
            {units.map((u) => (
              <label key={u.id} className="flex items-center gap-1.5">
                <Input className={cn('h-10 w-20 text-right', bad && 'border-danger')} dir="ltr" inputMode="numeric" value={qty[u.id] ?? ''}
                  placeholder={line.countedBase === null ? '—' : '0'}
                  onChange={(e) => setQty((x) => ({ ...x, [u.id]: e.target.value }))} />
                <span className="text-muted">{u.name}</span>
              </label>
            ))}
            {line.countedBase !== null && (
              <Button variant="ghost" size="icon" aria-label="إرجاع إلى «لم يُجرد»" title="إرجاع إلى «لم يُجرد»" onClick={() => onSave(null)}><Eraser className="size-5" /></Button>
            )}
          </div>
        ) : (
          line.countedText ?? <span className="text-muted">—</span>
        )}
      </td>
      <td className="px-3 py-2">{line.diff === null ? <span className="text-muted">—</span> : line.diff === 0 ? <span className="text-muted">مطابق</span> : <span className={cn('font-bold', line.diff < 0 ? 'text-danger' : 'text-warn')}>{line.diffText}</span>}</td>
      {showValue && <td className="px-3 py-2">{line.status === 'uncounted' ? '—' : <span className={cn('num font-bold', (line.valueDiff ?? 0) < 0 && 'text-danger')}>{shekel(line.valueDiff ?? 0)}</span>}</td>}
      <td className="px-3 py-2">
        <div className="flex flex-wrap gap-1">
          {line.status === 'uncounted' ? <Badge>لم يُجرد</Badge>
            : line.status === 'matched' ? <Badge tone="primary">مطابق</Badge>
            : line.status === 'short' ? <Badge tone="danger">عجز</Badge>
            : <Badge tone="warn">زيادة</Badge>}
          {line.countedBase === 0 && <Badge tone="danger">معدود = صفر</Badge>}
          {line.moved && <Badge tone="warn">تحرك أثناء الجرد</Badge>}
        </div>
        {line.countedBy && <div className="text-sm text-muted">{line.countedBy} <span className="num">{line.countedAt ? timeText(line.countedAt) : ''}</span></div>}
      </td>
    </tr>
  );
}
