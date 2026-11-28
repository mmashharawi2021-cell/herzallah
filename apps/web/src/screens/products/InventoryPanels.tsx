import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, ClipboardCheck, Download, FileSpreadsheet, Pencil, Plus, Save, Trash2, Upload, X } from 'lucide-react';
import { useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardHeader } from '@/components/ui/card';
import { Badge, Select, stopEnter } from '@/components/ui/controls';
import { ErrorText, Field, Input } from '@/components/ui/field';
import { api, ApiError, downloadFile, fileToBase64 } from '@/lib/api';
import { cn, dateText, shekel } from '@/lib/format';
import type { Category, ProductDetail, ProductRow } from '@/lib/types';
import { ProductPicker } from './ProductPicker';

const errMsg = (e: unknown, fallback: string) => (e instanceof ApiError ? e.message : fallback);

function Success({ children }: { children: React.ReactNode }) {
  return <p className="flex items-center gap-2 rounded-xl border border-primary/30 bg-primary/10 px-4 py-3 text-base font-bold text-primary"><CheckCircle2 className="size-5" /> {children}</p>;
}

// ------------------------------------------------------------------ categories

export function CategoriesPanel() {
  const qc = useQueryClient();
  const list = useQuery({ queryKey: ['categories'], queryFn: () => api<Category[]>('/api/categories') });
  const [name, setName] = useState('');
  const [editing, setEditing] = useState<{ id: number; name: string } | null>(null);
  const [error, setError] = useState<string>();
  const refresh = () => void qc.invalidateQueries({ queryKey: ['categories'] });
  const run = (fn: () => Promise<unknown>) => fn().then(() => { setError(undefined); refresh(); }).catch((e) => setError(errMsg(e, 'تعذر الحفظ')));

  return (
    <Card className="max-w-3xl">
      <CardHeader title="التصنيفات" />
      <div className="space-y-4 p-5">
        <div className="flex gap-3" onKeyDown={stopEnter}>
          <Input placeholder="اسم تصنيف جديد" value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && name.trim()) void run(async () => { await api('/api/categories', { body: { name } }); setName(''); }); }} />
          <Button size="lg" disabled={!name.trim()} onClick={() => void run(async () => { await api('/api/categories', { body: { name } }); setName(''); })}>
            <Plus className="size-5" /> إضافة
          </Button>
        </div>
        <ErrorText>{error}</ErrorText>
        <table className="w-full text-base">
          <thead className="border-b-2 border-border text-muted"><tr><th className="py-2 text-start">التصنيف</th><th className="py-2 text-start">عدد الأصناف</th><th className="w-32" /></tr></thead>
          <tbody>
            {list.data?.map((c) => (
              <tr key={c.id} className="border-b border-border">
                <td className="py-2">
                  {editing?.id === c.id ? (
                    <Input className="h-11" autoFocus value={editing.name} onChange={(e) => setEditing({ id: c.id, name: e.target.value })}
                      onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void run(async () => { await api(`/api/categories/${c.id}`, { method: 'PATCH', body: { name: editing.name } }); setEditing(null); }); } }} />
                  ) : <span className="font-bold">{c.name}</span>}
                </td>
                <td className="py-2">{c.products}</td>
                <td className="py-2">
                  <div className="flex justify-end gap-1">
                    {editing?.id === c.id ? (
                      <>
                        <Button variant="ghost" size="icon" aria-label="حفظ" onClick={() => void run(async () => { await api(`/api/categories/${c.id}`, { method: 'PATCH', body: { name: editing.name } }); setEditing(null); })}><Save className="size-5" /></Button>
                        <Button variant="ghost" size="icon" aria-label="إلغاء" onClick={() => setEditing(null)}><X className="size-5" /></Button>
                      </>
                    ) : (
                      <>
                        <Button variant="ghost" size="icon" aria-label="تعديل" onClick={() => setEditing({ id: c.id, name: c.name })}><Pencil className="size-5" /></Button>
                        <Button variant="ghost" size="icon" className="text-danger" aria-label="حذف" disabled={c.products > 0} title={c.products > 0 ? 'لا يمكن حذف تصنيف فيه أصناف' : undefined}
                          onClick={() => void run(() => api(`/api/categories/${c.id}`, { method: 'DELETE' }))}><Trash2 className="size-5" /></Button>
                      </>
                    )}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

// ------------------------------------------------------------------ damage

const REASONS = ['تالف', 'منتهي الصلاحية', 'كسر'] as const;

export function DamagePanel() {
  const qc = useQueryClient();
  const [productId, setProductId] = useState<number | null>(null);
  const product = useQuery({ queryKey: ['product', productId], queryFn: () => api<ProductDetail>(`/api/products/${productId}`), enabled: productId !== null });
  const [unitId, setUnitId] = useState('');
  const [qty, setQty] = useState('');
  const [reason, setReason] = useState<(typeof REASONS)[number]>('تالف');
  const [batchId, setBatchId] = useState('');
  const [notes, setNotes] = useState('');
  const [error, setError] = useState<string>();
  const [done, setDone] = useState<string>();
  const p = product.data;

  const save = useMutation({
    mutationFn: () => {
      const n = Number(qty);
      if (!Number.isSafeInteger(n) || n < 1) throw new Error('الكمية يجب أن تكون عدداً صحيحاً');
      return api<{ number: number; value: number }>('/api/stock/damage', {
        body: { productId, unitId: Number(unitId || p!.units[0]!.id), qty: n, reason, batchId: batchId ? Number(batchId) : undefined, notes: notes || undefined },
      });
    },
    onSuccess: (r) => {
      setDone(`سُجّل التلف رقم ${r.number} — الخسارة ${shekel(r.value)}`);
      setError(undefined);
      setQty('');
      setNotes('');
      setBatchId('');
      void qc.invalidateQueries({ queryKey: ['products'] });
      void qc.invalidateQueries({ queryKey: ['product'] });
      void qc.invalidateQueries({ queryKey: ['dashboard'] });
    },
    onError: (e) => { setDone(undefined); setError(e instanceof Error ? e.message : 'تعذر التسجيل'); },
  });

  return (
    <Card className="max-w-3xl">
      <CardHeader title="تسجيل تلف" />
      <div className="space-y-4 p-5" onKeyDown={stopEnter}>
        <ProductPicker autoFocus onPick={(x: ProductRow) => { setProductId(x.id); setUnitId(String(x.units[0]?.id ?? '')); setDone(undefined); }} />
        {p && (
          <>
            <div className="rounded-xl bg-canvas px-4 py-3 text-lg"><span className="font-extrabold">{p.name}</span> <span className="text-muted">— المتوفر: {p.qtyText}</span></div>
            <div className="grid grid-cols-3 gap-4">
              <Field label="الوحدة">
                <Select value={unitId} onChange={(e) => setUnitId(e.target.value)}>
                  {p.units.map((u) => <option key={u.id} value={u.id}>{u.name}{u.factor > 1 ? ` (${u.factor})` : ''}</option>)}
                </Select>
              </Field>
              <Field label="الكمية"><Input inputMode="numeric" dir="ltr" className="text-right" value={qty} onChange={(e) => setQty(e.target.value)} /></Field>
              <Field label="السبب">
                <Select value={reason} onChange={(e) => setReason(e.target.value as (typeof REASONS)[number])}>
                  {REASONS.map((r) => <option key={r}>{r}</option>)}
                </Select>
              </Field>
            </div>
            {p.trackExpiry && (
              <Field label="الدفعة" hint="افتراضياً تُخصم من الدفعة الأقرب انتهاءً">
                <Select value={batchId} onChange={(e) => setBatchId(e.target.value)}>
                  <option value="">تلقائي — الأقرب انتهاءً أولاً</option>
                  {p.batches.filter((b) => b.qtyRemaining > 0).map((b) => (
                    <option key={b.id} value={b.id}>{b.expiryDate ? `ينتهي ${dateText(b.expiryDate)}` : 'بدون تاريخ'} — متبقي {b.qtyText}</option>
                  ))}
                </Select>
              </Field>
            )}
            <Field label="ملاحظات"><Input value={notes} onChange={(e) => setNotes(e.target.value)} /></Field>
            <ErrorText>{error}</ErrorText>
            {done && <Success>{done}</Success>}
            <Button size="lg" variant="danger" disabled={!qty || save.isPending} onClick={() => save.mutate()}>
              <Trash2 className="size-5" /> تسجيل التلف
            </Button>
          </>
        )}
        {!p && done && <Success>{done}</Success>}
      </div>
    </Card>
  );
}

// ------------------------------------------------------------------ stock count

interface CountRow {
  product: ProductRow;
  qty: Record<number, string>;
  expiryDate: string;
}
interface CountPreview {
  productId: number;
  delta: number;
  systemText: string;
  countedText: string;
  deltaText: string;
  valueDelta?: number;
}

export function CountPanel() {
  const qc = useQueryClient();
  const [rows, setRows] = useState<CountRow[]>([]);
  const [preview, setPreview] = useState<CountPreview[] | null>(null);
  const [notes, setNotes] = useState('');
  const [error, setError] = useState<string>();
  const [done, setDone] = useState<string>();

  const lines = () =>
    rows.map((r) => ({
      productId: r.product.id,
      parts: r.product.units.map((u) => {
        const t = (r.qty[u.id] ?? '').trim();
        const n = t === '' ? 0 : Number(t);
        if (!Number.isSafeInteger(n) || n < 0) throw new Error(`كمية غير صالحة في "${r.product.name}"`);
        return { unitId: u.id, qty: n };
      }),
      expiryDate: r.expiryDate || null,
    }));
  const run = async (fn: () => Promise<void>) => {
    try {
      setError(undefined);
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'خطأ');
    }
  };
  const doPreview = () => run(async () => setPreview(await api<CountPreview[]>('/api/stock/count/preview', { body: { lines: lines() } })));
  const commit = () =>
    run(async () => {
      const r = await api<{ number: number; valueDelta: number }>('/api/stock/count', { body: { lines: lines(), notes: notes || undefined } });
      setDone(`تم حفظ الجرد رقم ${r.number} — صافي فرق القيمة ${shekel(r.valueDelta)}`);
      setRows([]);
      setPreview(null);
      setNotes('');
      void qc.invalidateQueries({ queryKey: ['products'] });
      void qc.invalidateQueries({ queryKey: ['product'] });
      void qc.invalidateQueries({ queryKey: ['dashboard'] });
    });

  return (
    <Card>
      <CardHeader title="الجرد الفعلي" icon={<ClipboardCheck className="size-6" />} />
      <div className="space-y-4 p-5" onKeyDown={stopEnter}>
        <p className="text-base text-muted">أضف الأصناف التي عددتها، وأدخل الكمية الفعلية بأي وحدة (مثلاً 3 كرتونة + 5 حبة). اعرض الفروقات ثم احفظ.</p>
        <div className="max-w-2xl">
          <ProductPicker
            autoFocus
            placeholder="أضف صنفاً للجرد: اسم أو كود أو باركود…"
            onPick={(p) => {
              setDone(undefined);
              setPreview(null);
              setRows((rs) => (rs.some((r) => r.product.id === p.id) ? rs : [...rs, { product: p, qty: {}, expiryDate: '' }]));
            }}
          />
        </div>
        {rows.length > 0 && (
          <table className="w-full text-base">
            <thead className="border-b-2 border-border text-muted">
              <tr>
                <th className="py-2 text-start">الصنف</th><th className="py-2 text-start">في النظام</th><th className="py-2 text-start">الكمية الفعلية</th>
                <th className="py-2 text-start">صلاحية الزيادة</th><th className="py-2 text-start">الفرق</th><th className="py-2 text-start">قيمة الفرق</th><th className="w-12" />
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => {
                const pv = preview?.find((x) => x.productId === r.product.id);
                return (
                  <tr key={r.product.id} className="border-b border-border align-top">
                    <td className="py-2.5 font-bold">{r.product.name}</td>
                    <td className="py-2.5">{r.product.qtyText}</td>
                    <td className="py-2">
                      <div className="flex flex-wrap items-center gap-2">
                        {[...r.product.units].reverse().map((u) => (
                          <label key={u.id} className="flex items-center gap-1.5">
                            <Input className="h-11 w-20 text-right" dir="ltr" inputMode="numeric" value={r.qty[u.id] ?? ''}
                              onChange={(e) => { setPreview(null); setRows((rs) => rs.map((x, j) => (j === i ? { ...x, qty: { ...x.qty, [u.id]: e.target.value } } : x))); }} />
                            <span className="text-muted">{u.name}</span>
                          </label>
                        ))}
                      </div>
                    </td>
                    <td className="py-2">
                      {r.product.trackExpiry ? (
                        <Input type="date" className="h-11 w-44" value={r.expiryDate} onChange={(e) => setRows((rs) => rs.map((x, j) => (j === i ? { ...x, expiryDate: e.target.value } : x)))} />
                      ) : <span className="text-muted">—</span>}
                    </td>
                    <td className="py-2.5">
                      {pv ? <Badge tone={pv.delta < 0 ? 'danger' : pv.delta > 0 ? 'warn' : 'muted'}>{pv.delta === 0 ? 'مطابق' : `${pv.delta > 0 ? 'زيادة' : 'عجز'} ${pv.deltaText.replace(/^-\(?|\)$/g, '')}`}</Badge> : <span className="text-muted">—</span>}
                    </td>
                    <td className="py-2.5">{pv?.valueDelta !== undefined ? <span className={cn('num font-bold', pv.valueDelta < 0 && 'text-danger')}>{shekel(pv.valueDelta)}</span> : '—'}</td>
                    <td className="py-2">
                      <Button variant="ghost" size="icon" className="text-danger" aria-label="إزالة" onClick={() => { setPreview(null); setRows((rs) => rs.filter((_, j) => j !== i)); }}><X className="size-5" /></Button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
        {rows.length > 0 && (
          <>
            <Field label="ملاحظات الجرد"><Input value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="مثال: جرد نهاية الشهر" /></Field>
            {preview && (
              <div className="rounded-xl bg-canvas px-4 py-3 text-lg font-bold">
                صافي فرق القيمة: <span className={cn('num', preview.reduce((s, x) => s + (x.valueDelta ?? 0), 0) < 0 && 'text-danger')}>{shekel(preview.reduce((s, x) => s + (x.valueDelta ?? 0), 0))}</span>
              </div>
            )}
            <div className="flex gap-3">
              <Button size="lg" variant="outline" onClick={() => void doPreview()}><ClipboardCheck className="size-5" /> عرض الفروقات</Button>
              <Button size="lg" disabled={!preview} onClick={() => void commit()} title={preview ? undefined : 'اعرض الفروقات أولاً'}><Save className="size-5" /> حفظ الجرد وتسوية المخزون</Button>
            </div>
          </>
        )}
        <ErrorText>{error}</ErrorText>
        {done && <Success>{done}</Success>}
      </div>
    </Card>
  );
}

// ------------------------------------------------------------------ Excel

interface ImportPreview {
  products: { rows: number[]; name: string; category: string | null; units: { name: string; factor: number; priceRetail: number; priceWholesale: number; priceSuperWholesale: number; barcodes: string[] }[]; opening: { unitName: string; qty: number; cost: number; expiryDate: string | null }[] }[];
  errors: { row: number; message: string }[];
  rowCount: number;
  openingValue: number;
}

export function ExcelPanel() {
  const qc = useQueryClient();
  const fileInput = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<{ name: string; data: string } | null>(null);
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [error, setError] = useState<string>();
  const [done, setDone] = useState<string>();
  const [busy, setBusy] = useState(false);

  const pick = async (f: File | undefined) => {
    if (!f) return;
    setBusy(true);
    setError(undefined);
    setDone(undefined);
    setPreview(null);
    try {
      const data = await fileToBase64(f);
      setFile({ name: f.name, data });
      setPreview(await api<ImportPreview>('/api/products/import/preview', { body: { file: data } }));
    } catch (e) {
      setError(errMsg(e, 'تعذر قراءة الملف'));
    } finally {
      setBusy(false);
      if (fileInput.current) fileInput.current.value = '';
    }
  };
  const commit = async () => {
    if (!file) return;
    setBusy(true);
    try {
      const r = await api<{ products: number; openingValue: number }>('/api/products/import/commit', { body: { file: file.data } });
      setDone(`تم استيراد ${r.products} صنفاً، وقيمة الرصيد الافتتاحي ${shekel(r.openingValue)}`);
      setPreview(null);
      setFile(null);
      void qc.invalidateQueries();
    } catch (e) {
      setError(errMsg(e, 'تعذر الاستيراد'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader title="استيراد وتصدير الأصناف (Excel)" icon={<FileSpreadsheet className="size-6" />} />
        <div className="flex flex-wrap items-center gap-3 p-5">
          <Button variant="outline" size="lg" onClick={() => void downloadFile('/api/products/import-template', 'قالب-استيراد-الأصناف.xlsx').catch((e) => setError(errMsg(e, 'تعذر التنزيل')))}>
            <Download className="size-5" /> تنزيل القالب
          </Button>
          <Button variant="outline" size="lg" onClick={() => void downloadFile('/api/products/export', 'الأصناف.xlsx').catch((e) => setError(errMsg(e, 'تعذر التنزيل')))}>
            <Download className="size-5" /> تصدير الأصناف الحالية
          </Button>
          <input ref={fileInput} type="file" accept=".xlsx" className="hidden" onChange={(e) => void pick(e.target.files?.[0])} />
          <Button size="lg" disabled={busy} onClick={() => fileInput.current?.click()}>
            <Upload className="size-5" /> رفع ملف للمعاينة
          </Button>
          {file && <span className="text-base text-muted">الملف: {file.name}</span>}
        </div>
      </Card>
      <ErrorText>{error}</ErrorText>
      {done && <Success>{done}</Success>}
      {preview && (
        <Card>
          <CardHeader
            title={`معاينة: ${preview.products.length} صنفاً من ${preview.rowCount} سطراً`}
            action={
              <Button size="lg" disabled={busy || preview.errors.length > 0 || preview.products.length === 0} onClick={() => void commit()} title={preview.errors.length ? 'صحّح الأخطاء أولاً' : undefined}>
                <Save className="size-5" /> تأكيد الاستيراد
              </Button>
            }
          />
          <div className="space-y-4 p-5">
            {preview.errors.length > 0 ? (
              <div className="rounded-xl border-2 border-danger/40 p-4">
                <h3 className="mb-2 text-lg font-extrabold text-danger">{preview.errors.length} خطأ — لن يُحفظ شيء حتى تصحيحها في الملف وإعادة رفعه</h3>
                <ul className="max-h-60 space-y-1 overflow-y-auto text-base">
                  {preview.errors.map((e, i) => <li key={i}><Badge tone="danger">سطر {e.row}</Badge> {e.message}</li>)}
                </ul>
              </div>
            ) : (
              <Success>لا توجد أخطاء. قيمة الرصيد الافتتاحي: {shekel(preview.openingValue)}</Success>
            )}
            <table className="w-full text-base">
              <thead className="border-b-2 border-border text-muted">
                <tr><th className="py-2 text-start">الأسطر</th><th className="py-2 text-start">الصنف</th><th className="py-2 text-start">التصنيف</th><th className="py-2 text-start">الوحدات والأسعار (مفرق / جملة / جملة الجملة)</th><th className="py-2 text-start">الرصيد الافتتاحي</th></tr>
              </thead>
              <tbody>
                {preview.products.map((p) => (
                  <tr key={p.name} className={cn('border-b border-border align-top', preview.errors.some((e) => p.rows.includes(e.row)) && 'bg-danger/5')}>
                    <td className="py-2 text-muted">{p.rows.join('، ')}</td>
                    <td className="py-2 font-bold">{p.name}</td>
                    <td className="py-2">{p.category ?? '—'}</td>
                    <td className="py-2">
                      {p.units.map((u) => (
                        <div key={u.name}>{u.name} ({u.factor}): <span className="num">{shekel(u.priceRetail)} / {shekel(u.priceWholesale)} / {shekel(u.priceSuperWholesale)}</span>{u.barcodes.length > 0 && <span className="text-sm text-muted"> · {u.barcodes.length} باركود</span>}</div>
                      ))}
                    </td>
                    <td className="py-2">
                      {p.opening.length ? p.opening.map((o, i) => <div key={i}>{o.qty} {o.unitName} · <span className="num">{shekel(o.cost)}</span>{o.expiryDate && <> · ينتهي <span className="num">{dateText(o.expiryDate)}</span></>}</div>) : <span className="text-muted">—</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}
    </div>
  );
}
