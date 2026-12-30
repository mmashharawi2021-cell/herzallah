import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { DateInput } from '@/components/ui/date-input';
import { AlertTriangle, FileSpreadsheet, FileText, PackagePlus, Plus, Printer, RotateCcw, Save, Sparkles, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { formatShekel, parseShekel, mulDivRound, parseScaled } from '@herzallah/shared';
import { PaymentLines, type PaymentLineValue } from '@/components/PaymentLines';
import { FeatureTip } from '@/components/NewFeatureHint';
import { Button } from '@/components/ui/button';
import { Card, CardHeader } from '@/components/ui/card';
import { Badge, Select, stopEnter, Tabs } from '@/components/ui/controls';
import { Dialog } from '@/components/ui/dialog';
import { ErrorText, Field, Input } from '@/components/ui/field';
import { SearchableSelect } from '@/components/ui/searchable-select';
import { api, ApiError, downloadFile } from '@/lib/api';
import { useAskDialog } from '@/components/AskDialog';
import { withBoxConfirm } from '@/lib/box-confirm';
import { printDoc, purchaseHtml, purchaseReturnHtml, savePdf } from '@/lib/print';
import { cn, dateText, shekel, timeText, TIER_LABELS } from '@/lib/format';
import type { PaymentMethod, ProductDetail, ProductRow, PurchaseDetail, PurchaseReturnDetail, ShopInfo, SuggestedPurchaseDraft, Supplier } from '@/lib/types';
import { ProductPicker } from '../products/ProductPicker';
import { ProductFormDialog } from '../products/ProductFormDialog';
import { fetchShop } from '@/lib/shop';
import { SmartPurchaseImportModal } from './SmartPurchaseImportModal';

const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const toText = (a: number) => formatShekel(a).replace(/,/g, '');
const parse = (t: string) => {
  try {
    const v = parseShekel(t.trim() || '0');
    return v >= 0 ? v : null;
  } catch {
    return null;
  }
};
const errMsg = (e: unknown, f: string) => (e instanceof ApiError ? e.message : e instanceof Error ? e.message : f);

interface CostChange {
  productId: number;
  name: string;
  avgBefore: number;
  avgAfter: number;
  units: { id: number; name: string; factor: number; priceRetail: number; priceWholesale: number; priceSuperWholesale: number; costAfter: number }[];
}

type Tab = 'new' | 'list' | 'return';

export function PurchasesScreen() {
  const [tab, setTab] = useState<Tab>('new');
  const [editing, setEditing] = useState<PurchaseDetail | null>(null);
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-4">
        <h1 className="text-3xl font-extrabold text-primary">المشتريات</h1>
        <Tabs<Tab> value={tab} onChange={setTab} items={[{ key: 'new', label: editing ? `تعديل فاتورة شراء ${editing.number}` : 'فاتورة شراء جديدة' }, { key: 'list', label: 'فواتير الشراء' }, { key: 'return', label: 'مرتجع مشتريات حر' }]} />
      </div>
      <FeatureTip
        featureId="v160.purchase_edit"
        title="جديد في المشتريات"
        message="من «فواتير الشراء» يمكنك الآن تعديل أي فاتورة شراء (نسخة 2 بنفس الرقم) طالما بضاعتها بالمخزن، أو إضافة «خصم لاحق من المورد» وإلغاء مرتجعات المشتريات."
      />
      {tab === 'new' && <PurchaseForm editing={editing} onCancelEdit={() => setEditing(null)} />}
      {tab === 'list' && <PurchasesList onEdit={(p) => { setEditing(p); setTab('new'); }} />}
      {tab === 'return' && <FreePurchaseReturn />}
    </div>
  );
}

// ------------------------------------------------------------------ new purchase

/** Shape of the autosaved, not-yet-posted purchase form (GET/PUT /api/purchases/draft). */
interface PurchaseFormDraftData {
  supplierId: string;
  invoiceNo: string;
  date: string;
  discount: string;
  lines: { productId: number; unitId: number; qty: string; cost: string; isBonus: boolean; expiry: string }[];
}

interface Line {
  key: number;
  product: ProductDetail;
  unitId: number;
  qty: string;
  cost: string;
  isBonus: boolean;
  expiry: string;
}

function unitCostHint(p: ProductDetail, factor: number) {
  const last = p.lastCostAgorot && p.lastCostBaseQty ? Math.round((p.lastCostAgorot * factor) / p.lastCostBaseQty) : null;
  const avg = p.avgCost ? p.avgCost * factor : null;
  return { last, avg };
}

function PurchaseForm({ editing, onCancelEdit }: { editing: PurchaseDetail | null; onCancelEdit: () => void }) {
  const qc = useQueryClient();
  const suppliers = useQuery({ queryKey: ['suppliers'], queryFn: () => api<Supplier[]>('/api/suppliers') });
  const [supplierId, setSupplierId] = useState('');
  const [invoiceNo, setInvoiceNo] = useState('');
  const [date, setDate] = useState(iso(new Date()));
  const [lines, setLines] = useState<Line[]>([]);
  const [discount, setDiscount] = useState('');
  const [pay, setPay] = useState<{ lines: PaymentLineValue[]; totalIls: number; invalid: boolean }>({ lines: [], totalIls: 0, invalid: false });
  const [error, setError] = useState<string>();
  const [result, setResult] = useState<{ number: number; total: number; paid: number; costChanges: CostChange[]; purchase?: PurchaseDetail } | null>(null);
  const [formKey, setFormKey] = useState(0);
  const [creatingProduct, setCreatingProduct] = useState(false);
  const [smartImportOpen, setSmartImportOpen] = useState(false);

  // ---- crash safety: the typed invoice is autosaved in the database and restored on return
  const [fromSuggestion] = useState(() => !!sessionStorage.getItem('pending_purchase_draft'));
  const [restored, setRestored] = useState(false); // autosave starts only after the saved draft was loaded
  const [restoredNotice, setRestoredNotice] = useState<string | null>(null);
  const draftBody = () => ({
    supplierId, invoiceNo: invoiceNo.slice(0, 40), date: date.slice(0, 10), discount: discount.slice(0, 20),
    lines: lines.map((l) => ({ productId: l.product.id, unitId: l.unitId, qty: l.qty.slice(0, 20), cost: l.cost.slice(0, 20), isBonus: l.isBonus, expiry: l.expiry.slice(0, 10) })),
  });
  const latestDraft = useRef<ReturnType<typeof draftBody> | null>(null);
  const posting = useRef(false); // no autosave while the invoice is being posted (it would resurrect it)
  latestDraft.current = restored ? draftBody() : null;

  useEffect(() => {
    if (fromSuggestion) { setRestored(true); return; }
    let cancelled = false;
    void (async () => {
      try {
        const d = await api<(PurchaseFormDraftData & { savedAt: number }) | null>('/api/purchases/draft');
        if (cancelled || !d) return;
        const restoredLines = (await Promise.all(d.lines.map(async (l, i): Promise<Line | null> => {
          try {
            const p = await api<ProductDetail>(`/api/products/${l.productId}`);
            if (!p.units.some((u) => u.id === l.unitId)) return null;
            return { key: Date.now() + i + Math.random(), product: p, unitId: l.unitId, qty: l.qty, cost: l.cost, isBonus: l.isBonus, expiry: l.expiry };
          } catch { return null; } // product deleted meanwhile
        }))).filter((x): x is Line => x !== null);
        if (cancelled) return;
        setSupplierId(d.supplierId);
        setInvoiceNo(d.invoiceNo);
        if (d.date) setDate(d.date);
        setDiscount(d.discount);
        setLines(restoredLines);
        if (restoredLines.length > 0) setRestoredNotice(`تم استرجاع فاتورة لم تُحفظ بعد (${restoredLines.length} صنف) — آخر تعديل ${dateText(iso(new Date(d.savedAt)))} ${timeText(d.savedAt)}`);
      } catch { /* no draft or offline server: start empty */ } finally {
        if (!cancelled) setRestored(true);
      }
    })();
    return () => { cancelled = true; };
  }, [fromSuggestion]);

  // Debounced autosave on every edit…
  useEffect(() => {
    if (!restored) return;
    const t = setTimeout(() => {
      if (posting.current) return;
      void api('/api/purchases/draft', { method: 'PUT', body: draftBody() }).catch(() => {});
    }, 500);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [restored, supplierId, invoiceNo, date, discount, lines]);
  // …and an immediate save when leaving the screen (tab switch), so the last keystrokes are kept.
  useEffect(() => () => {
    if (latestDraft.current && !posting.current) void api('/api/purchases/draft', { method: 'PUT', body: latestDraft.current }).catch(() => {});
  }, []);

  const startNewInvoice = () => {
    setLines([]);
    setInvoiceNo('');
    setDiscount('');
    setSupplierId('');
    setDate(iso(new Date()));
    setRestoredNotice(null);
    setError(undefined);
    void api('/api/purchases/draft', { method: 'DELETE' }).catch(() => {});
  };

  useEffect(() => {
    if (!editing) return;
    setSupplierId(String(editing.supplierId));
    setInvoiceNo(editing.supplierInvoiceNo ?? '');
    setDate(editing.date);
    setDiscount(editing.discount > 0 ? toText(editing.discount) : '');
    setRestoredNotice(null);
    setError(undefined);
    void Promise.all(
      editing.items.map(async (it) => {
        const d = await api<ProductDetail>(`/api/products/${it.productId}`);
        return {
          key: Date.now() + Math.random(),
          product: d,
          unitId: it.unitId,
          qty: String(it.qty),
          cost: toText(it.unitCost),
          isBonus: !!it.isBonus,
          expiry: it.expiryDate ?? '',
        };
      }),
    ).then((loaded) => setLines(loaded));
  }, [editing]);

  useEffect(() => {
    const raw = sessionStorage.getItem('pending_purchase_draft');
    if (!raw) return;
    sessionStorage.removeItem('pending_purchase_draft');
    try {
      const draft = JSON.parse(raw) as SuggestedPurchaseDraft;
      if (draft.supplierId) setSupplierId(String(draft.supplierId));
      if (Array.isArray(draft.lines) && draft.lines.length > 0) {
        void Promise.all(
          draft.lines.map(async (l) => {
            const d = await api<ProductDetail>(`/api/products/${l.productId}`);
            return {
              key: Date.now() + Math.random(),
              product: d,
              unitId: l.unitId,
              qty: String(l.suggestedQty),
              cost: toText(l.lastCostAgorot),
              isBonus: false,
              expiry: '',
            };
          })
        ).then((newLines) => {
          setLines(newLines);
        });
      }
    } catch (e) {
      console.error('Failed to parse pending purchase draft', e);
    }
  }, []);

  /** A scanned barcode brings its own unit (piece or carton); a picked name uses the default purchase unit. */
  const add = async (p: ProductRow, scannedUnitId?: number) => {
    const d = await api<ProductDetail>(`/api/products/${p.id}`);
    const unit = d.units.find((u) => u.id === scannedUnitId) ?? d.units.find((u) => u.isDefaultPurchase) ?? d.units[d.units.length - 1]!;
    let costAgorot = unitCostHint(d, unit.factor).last;
    if (supplierId) {
      try {
        const lc = await api<{ bySupplier: { supplierId: number; baseCostAgorot: number; unitId: number; unitCost: number }[] }>(`/api/products/${p.id}/last-costs`);
        const sup = lc.bySupplier.find((s) => s.supplierId === Number(supplierId));
        if (sup) {
          costAgorot = sup.unitId === unit.id ? sup.unitCost : sup.baseCostAgorot * unit.factor;
        }
      } catch { /* fallback to overall last cost */ }
    }
    setLines((ls) => [...ls, { key: Math.max(Date.now(), ...ls.map((l) => l.key + 1)), product: d, unitId: unit.id, qty: '1', cost: costAgorot ? toText(costAgorot) : '', isBonus: false, expiry: '' }]);
  };
  const patch = (k: number, p: Partial<Line>) => setLines((ls) => ls.map((l) => (l.key === k ? { ...l, ...p } : l)));
  /** Same integer math as the server (fractionalLine): qty in thousandths × cost ÷ 1000, half-up; never a float product (3.10). */
  const lineTotal = (l: Line) => {
    const cost = parse(l.cost);
    if (cost === null) return 0;
    try {
      const milli = parseScaled(l.qty.trim() || '0', 3, 'الكمية');
      return milli > 0 ? mulDivRound(cost, milli, 1000) : 0;
    } catch {
      return 0; // not a valid quantity yet (the row shows its own error when saving)
    }
  };
  const subtotal = lines.reduce((a, l) => a + lineTotal(l), 0);
  const disc = parse(discount) ?? 0;
  const total = subtotal - disc;
  const onAccount = total - pay.totalIls;

  const boxAsk = useAskDialog();
  const save = useMutation({
    mutationFn: async () => {
      if (!supplierId) throw new Error('اختر المورد');
      posting.current = true;
      if (lines.length === 0) throw new Error('أضف أصنافاً');
      const body = {
        supplierId: Number(supplierId), supplierInvoiceNo: invoiceNo || undefined, date, discount: disc, payments: pay.lines,
        lines: lines.map((l) => {
          const qty = Number(l.qty.trim());
          const cost = parse(l.cost);
          const unit = l.product.units.find((u) => u.id === l.unitId)!;
          if (!l.qty.trim() || !Number.isFinite(qty) || qty <= 0 || !/^\d+(\.\d{1,3})?$/.test(l.qty.trim())) {
            throw new Error(`كمية غير صالحة في "${l.product.name}" (رقم موجب، مثل 2 أو 1.5)`);
          }
          // A fraction is fine as long as it is a whole number of pieces (1.5 × 24 = 36).
          if (!Number.isInteger(qty) && Math.abs(Math.round(qty * unit.factor) - qty * unit.factor) > 1e-9) {
            throw new Error(`الكمية ${qty} ${unit.name} في "${l.product.name}" لا تساوي عدداً صحيحاً من الحبات (${unit.name} = ${unit.factor} حبة)`);
          }
          if (cost === null) throw new Error(`سعر شراء غير صالح في "${l.product.name}"`);
          if (l.product.trackExpiry && !l.expiry) throw new Error(`أدخل تاريخ صلاحية "${l.product.name}"`);
          return { productId: l.product.id, unitId: l.unitId, qty, unitCost: cost, isBonus: l.isBonus, expiryDate: l.expiry || null };
        }),
      };
      if (pay.invalid) throw new Error('يوجد مبلغ دفع غير صالح');
      if (pay.totalIls > total) throw new Error('المدفوع أكبر من إجمالي الفاتورة');
      // more cash than the box holds: the server asks the owner to confirm (cash.box_short), then we resend
      const endpoint = editing ? `/api/purchases/${editing.id}/edit` : '/api/purchases';
      const posted = await withBoxConfirm(boxAsk.confirm, (allowNegativeBox) =>
        api<{ number: number; total: number; paid: number; costChanges: CostChange[]; purchase?: PurchaseDetail }>(endpoint, { body: { ...body, allowNegativeBox } }));
      if (!posted) throw new Error('لم تُحفظ الفاتورة: رصيد الصندوق غير كافٍ');
      return posted;
    },
    onSettled: () => { posting.current = false; },
    onSuccess: (r) => {
      if (editing) onCancelEdit();
      setResult(r);
      setRestoredNotice(null);
      setLines([]);
      setDiscount('');
      setInvoiceNo('');
      setError(undefined);
      setFormKey((k) => k + 1);
      void qc.invalidateQueries();
    },
    onError: (e) => setError(errMsg(e, 'تعذر الحفظ')),
  });

  return (
    <div className="space-y-4" onKeyDown={stopEnter}>
      {boxAsk.dialog}
      {editing && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-primary/40 bg-primary/10 px-4 py-3 font-bold text-primary">
          <span>تعديل فاتورة شراء رقم <span className="num">{editing.number}</span> — ستُحفظ بنفس الرقم كنسخة <span className="num">{(editing.version ?? 1) + 1}</span> وتُلغى النسخة السابقة</span>
          <Button variant="outline" onClick={() => { onCancelEdit(); startNewInvoice(); }}>إلغاء التعديل</Button>
        </div>
      )}
      {restoredNotice && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-warn/40 bg-warn-bg px-4 py-3 font-bold text-warn">
          <span>{restoredNotice}</span>
          <div className="flex gap-2">
            <Button variant="outline" onClick={() => setRestoredNotice(null)}>متابعة الفاتورة</Button>
            <Button variant="danger" onClick={startNewInvoice}>تفريغها وبدء فاتورة جديدة</Button>
          </div>
        </div>
      )}
      <Card className="p-4">
        <div className="grid grid-cols-4 gap-4">
          <div className="col-span-2">
            <Field label="المورد *">
              <SearchableSelect
                value={supplierId}
                onChange={setSupplierId}
                placeholder="— اختر المورد —"
                searchPlaceholder="ابحث عن المورد بالاسم أو الهاتف…"
                options={(suppliers.data ?? []).map((s) => ({
                  value: String(s.id),
                  label: s.name,
                  sublabel: `له ${formatShekel(s.balance)} ₪`,
                  keywords: s.phone ?? '',
                }))}
              />
            </Field>
          </div>
          <Field label="رقم فاتورة المورد"><Input value={invoiceNo} onChange={(e) => setInvoiceNo(e.target.value)} /></Field>
          <Field label="التاريخ"><DateInput value={date} onChange={(v) => setDate(v)} /></Field>
        </div>
      </Card>

      <Card>
        {/* add-item row floats under the header while scrolling down a long invoice (no need to go back up) */}
        <div className="sticky top-[var(--header-h,60px)] z-20 flex flex-wrap items-center gap-3 rounded-t-2xl border-b border-border bg-surface p-4 shadow-[0_10px_14px_-14px_rgb(0_0_0/0.45)] short:p-2.5">
          <div className="min-w-[300px] flex-1">
            <ProductPicker onPick={(p, unitId) => void add(p, unitId).catch((e: unknown) => setError(errMsg(e, 'تعذر إضافة الصنف')))} placeholder="أضف صنفاً: اسم أو كود أو امسح الباركود…" />
          </div>
          <Button
            type="button"
            size="lg"
            variant="outline"
            onClick={() => setSmartImportOpen(true)}
            className="shrink-0 gap-2 border-primary/30 text-primary hover:bg-primary/5"
          >
            <Sparkles className="size-5 text-amber-500" /> استيراد فاتورة ذكي (لصق)
          </Button>
          <Button type="button" size="lg" onClick={() => setCreatingProduct(true)} className="shrink-0">
            <Plus className="size-5" /> صنف جديد
          </Button>
        </div>
        <table className="w-full text-base">
          <thead className="bg-bar text-white">
            <tr><th className="px-3 py-2.5 text-start">الصنف</th><th className="px-2 py-2.5 text-start">الوحدة</th><th className="px-2 py-2.5 text-start">الكمية</th>
              <th className="px-2 py-2.5 text-start">سعر الشراء للوحدة</th><th className="px-2 py-2.5 text-start">للمقارنة</th><th className="px-2 py-2.5 text-start">الصلاحية</th><th className="px-2 py-2.5 text-start">الإجمالي</th><th className="w-10" /></tr>
          </thead>
          <tbody>
            {lines.map((l) => {
              const unit = l.product.units.find((u) => u.id === l.unitId)!;
              const hint = unitCostHint(l.product, unit.factor);
              const cost = parse(l.cost);
              const higher = cost !== null && hint.last !== null && cost > hint.last;
              return (
                <tr key={l.key} className="border-b border-border align-top">
                  <td className="px-3 py-2 font-bold">{l.product.name}{l.isBonus && <div><Badge tone="warn">بونص</Badge></div>}<div className="text-sm font-normal text-muted">المتوفر: {l.product.qtyText}</div></td>
                  <td className="px-2 py-2">
                    <Select className="h-11 w-36" value={l.unitId} onChange={(e) => {
                      const u = l.product.units.find((x) => x.id === Number(e.target.value))!;
                      const h = unitCostHint(l.product, u.factor);
                      patch(l.key, { unitId: u.id, cost: l.isBonus ? '0.00' : h.last ? toText(h.last) : l.cost });
                    }}>
                      {l.product.units.map((u) => <option key={u.id} value={u.id}>{u.name}{u.factor > 1 ? ` ×${u.factor}` : ''}</option>)}
                    </Select>
                  </td>
                  <td className="px-2 py-2"><Input className="h-11 w-24 text-right" dir="ltr" inputMode="decimal" value={l.qty} onChange={(e) => patch(l.key, { qty: e.target.value })} /></td>
                  <td className="px-2 py-2"><Input className={cn('h-11 w-32 text-right num', cost === null && 'border-danger', higher && 'border-warn')} dir="ltr" inputMode="decimal" value={l.cost} disabled={l.isBonus} onChange={(e) => patch(l.key, { cost: e.target.value })} /><label className="mt-2 flex items-center gap-2 whitespace-nowrap font-bold"><input type="checkbox" checked={l.isBonus} onChange={(e) => patch(l.key, { isBonus: e.target.checked, cost: e.target.checked ? '0.00' : hint.last !== null ? toText(hint.last) : '' })} />بونص / مجاني</label></td>
                  <td className="px-2 py-2 text-sm">
                    <div>آخر شراء: <b className="num">{hint.last !== null ? shekel(hint.last) : '—'}</b></div>
                    <div className="text-muted">التكلفة الحالية: <span className="num">{hint.avg !== null ? shekel(hint.avg) : '—'}</span></div>
                    {higher && <Badge tone="warn">أغلى من آخر شراء</Badge>}
                  </td>
                  <td className="px-2 py-2">{l.product.trackExpiry ? <DateInput className="h-11 w-44" aria-label="تاريخ الصلاحية" value={l.expiry} onChange={(v) => patch(l.key, { expiry: v })} /> : <span className="text-muted">—</span>}</td>
                  <td className="px-2 py-2"><span className="num font-extrabold">{shekel(lineTotal(l))}</span></td>
                  <td className="px-2 py-2"><Button variant="ghost" size="icon" className="text-danger" aria-label="حذف" onClick={() => setLines((ls) => ls.filter((x) => x.key !== l.key))}><X className="size-5" /></Button></td>
                </tr>
              );
            })}
            {lines.length === 0 && <tr><td colSpan={8} className="py-8 text-center text-muted">ابحث عن صنف لإضافته لفاتورة الشراء</td></tr>}
          </tbody>
        </table>
      </Card>

      <div className="grid grid-cols-[1.4fr_1fr] gap-4">
        <Card>
          <CardHeader title="الدفع (اتركه فارغاً لتكون الفاتورة آجلة على المورد)" />
          <div className="p-4"><PaymentLines key={formKey} onChange={setPay} /></div>
        </Card>
        <Card className="space-y-2 p-4 text-lg font-semibold">
          <div className="flex justify-between border-b border-dashed border-border py-1.5"><span>الإجمالي</span><span className="num">{shekel(subtotal)}</span></div>
          <div className="flex items-center justify-between py-1"><span>خصم الفاتورة</span><Input className="h-10 w-32 text-right num" dir="ltr" inputMode="decimal" value={discount} onChange={(e) => setDiscount(e.target.value)} placeholder="0" /></div>
          <div className="flex items-center justify-between rounded-xl bg-bar px-4 py-2.5 text-white"><span className="text-xl font-bold">الصافي</span><b className="num text-3xl font-extrabold">{shekel(total)}</b></div>
          <div className="flex justify-between py-1"><span>المدفوع</span><span className="num">{shekel(pay.totalIls)}</span></div>
          <div className="flex justify-between py-1"><span>المتبقي على الحساب</span><span className={cn('num', onAccount > 0 && 'text-danger')}>{shekel(onAccount)}</span></div>
          <ErrorText>{error}</ErrorText>
          <Button size="xl" className="w-full" disabled={save.isPending} onClick={() => save.mutate()}><Save className="size-6" /> حفظ فاتورة الشراء</Button>
        </Card>
      </div>

      {result && <CostChangesDialog result={result} onClose={() => setResult(null)} />}
      {smartImportOpen && (
        <SmartPurchaseImportModal
          onClose={() => setSmartImportOpen(false)}
          existingSuppliers={suppliers.data ?? []}
          onImport={({ supplierId: sId, invoiceNo: invNo, date: d, lines: importedLines }) => {
            setSupplierId(sId);
            if (invNo) setInvoiceNo(invNo);
            if (d) setDate(d);
            setLines((prev) => [...prev, ...importedLines]);
          }}
        />
      )}
      {creatingProduct && (
        <ProductFormDialog
          onClose={() => setCreatingProduct(false)}
          onSaved={async (id) => {
            setCreatingProduct(false);
            try {
              const d = await api<ProductDetail>(`/api/products/${id}`);
              const unit = d.units.find((u) => u.isDefaultPurchase) ?? d.units[d.units.length - 1]!;
              const { last } = unitCostHint(d, unit.factor);
              setLines((ls) => [
                ...ls,
                {
                  key: Date.now() + Math.random(),
                  product: d,
                  unitId: unit.id,
                  qty: '1',
                  cost: last ? toText(last) : '',
                  isBonus: false,
                  expiry: '',
                },
              ]);
            } catch (err) {
              console.error('Failed to load created product', err);
            }
          }}
        />
      )}
    </div>
  );
}

/** After a purchase: optional review of products whose average cost changed (no automatic price change). */
function CostChangesDialog({ result, onClose }: { result: { number: number; total: number; paid: number; costChanges: CostChange[]; purchase?: PurchaseDetail }; onClose: () => void }) {
  const qc = useQueryClient();
  const [prices, setPrices] = useState<Record<number, Record<'priceRetail' | 'priceWholesale' | 'priceSuperWholesale', string>>>(() =>
    Object.fromEntries(result.costChanges.flatMap((c) => c.units.map((u) => [u.id, { priceRetail: toText(u.priceRetail), priceWholesale: toText(u.priceWholesale), priceSuperWholesale: toText(u.priceSuperWholesale) }]))));
  const [saved, setSaved] = useState<number[]>([]);
  const [error, setError] = useState<string>();
  const saveProduct = async (c: CostChange) => {
    try {
      const units = c.units.map((u) => {
        const p = prices[u.id]!;
        const vals = [p.priceRetail, p.priceWholesale, p.priceSuperWholesale].map(parse);
        if (vals.some((v) => v === null)) throw new Error(`سعر غير صالح في "${c.name}"`);
        return { id: u.id, priceRetail: vals[0]!, priceWholesale: vals[1]!, priceSuperWholesale: vals[2]! };
      });
      await api(`/api/products/${c.productId}/prices`, { method: 'PATCH', body: { units } });
      setSaved((s) => [...s, c.productId]);
      setError(undefined);
      void qc.invalidateQueries({ queryKey: ['products'] });
    } catch (e) {
      setError(errMsg(e, 'تعذر الحفظ'));
    }
  };

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()} title={`تم حفظ فاتورة الشراء رقم ${result.number}`}
      description={`الإجمالي ${shekel(result.total)} · المدفوع ${shekel(result.paid)} · على الحساب ${shekel(result.total - result.paid)}`} className="w-[min(1100px,calc(100vw-32px))]">
      {result.purchase && (
        <div className="mb-3 flex justify-end">
          <DocExportButtons html={(shop) => purchaseHtml(result.purchase!, shop)} fileName={`فاتورة-شراء-${result.number}`} xlsxUrl={`/api/purchases/${result.purchase.id}.xlsx`} />
        </div>
      )}
      {result.costChanges.length === 0 ? (
        <p className="text-lg text-muted">لم تتغير تكلفة أي صنف.</p>
      ) : (
        <>
          <p className="mb-3 flex items-center gap-2 rounded-xl bg-warn-bg px-4 py-3 font-bold text-warn">
            <AlertTriangle className="size-5" /> تغيّرت تكلفة {result.costChanges.length} صنفاً بالمتوسط المرجح. راجع أسعار البيع إن أردت — لا يتغير شيء تلقائياً.
          </p>
          <div className="max-h-[55vh] space-y-3 overflow-y-auto" onKeyDown={stopEnter}>
            {result.costChanges.map((c) => (
              <div key={c.productId} className="rounded-xl border border-border p-3">
                <div className="mb-2 flex flex-wrap items-center gap-3">
                  <b className="text-lg">{c.name}</b>
                  <span className="text-muted">تكلفة الوحدة الأساسية: <span className="num">{shekel(c.avgBefore)}</span> ← <b className="num text-ink">{shekel(c.avgAfter)}</b></span>
                  <div className="ms-auto">{saved.includes(c.productId) ? <Badge tone="primary">حُفظت الأسعار</Badge> : <Button variant="outline" onClick={() => void saveProduct(c)}><Save className="size-4" /> حفظ الأسعار</Button>}</div>
                </div>
                <table className="w-full text-base">
                  <thead className="text-muted"><tr><th className="py-1 text-start">الوحدة</th><th className="py-1 text-start">التكلفة الجديدة</th><th className="py-1 text-start">{TIER_LABELS.retail}</th><th className="py-1 text-start">{TIER_LABELS.wholesale}</th><th className="py-1 text-start">{TIER_LABELS.super_wholesale}</th></tr></thead>
                  <tbody>
                    {c.units.map((u) => (
                      <tr key={u.id}>
                        <td className="py-1 font-bold">{u.name}</td>
                        <td className="py-1"><span className="num">{shekel(u.costAfter)}</span></td>
                        {(['priceRetail', 'priceWholesale', 'priceSuperWholesale'] as const).map((k) => {
                          const v = parse(prices[u.id]![k]);
                          return (
                            <td key={k} className="py-1">
                              <Input className={cn('h-10 w-28 text-right num', v !== null && v < u.costAfter && 'border-danger')} dir="ltr" value={prices[u.id]![k]}
                                onChange={(e) => setPrices((p) => ({ ...p, [u.id]: { ...p[u.id]!, [k]: e.target.value } }))} />
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ))}
          </div>
        </>
      )}
      <div className="mt-3"><ErrorText>{error}</ErrorText></div>
      <div className="mt-4 flex justify-end"><Button size="lg" onClick={onClose}>تم</Button></div>
    </Dialog>
  );
}

// ------------------------------------------------------------------ purchases list + return from invoice

interface PurchaseRow { id: number; number: number; version?: number; status?: 'posted' | 'voided'; supplier: string; supplierInvoiceNo: string | null; date: string; total: number; paid: number; user: string; returns: number }
/** «طباعة A4 / حفظ PDF / Excel» for a purchase document (the invoice or a return) exactly as it was saved. */
function DocExportButtons({ html, fileName, xlsxUrl, compact }: { html: (shop: ShopInfo['shop']) => string; fileName: string; xlsxUrl: string; compact?: boolean }) {
  const shop = useQuery({ queryKey: ['shop'], queryFn: fetchShop });
  const [error, setError] = useState<string>();
  const run = (fn: () => Promise<unknown>) => { setError(undefined); fn().catch((e) => setError(errMsg(e, 'تعذر التصدير'))); };
  const size = compact ? 'md' : 'lg';
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button size={size} variant="outline" onClick={() => run(() => printDoc(html(shop.data?.shop ?? null), { pageSize: 'a4' }))}><Printer className="size-5" /> طباعة A4</Button>
      <Button size={size} variant="outline" onClick={() => run(() => savePdf(html(shop.data?.shop ?? null), `${fileName}.pdf`))}><FileText className="size-5" /> حفظ PDF</Button>
      <Button size={size} variant="outline" onClick={() => run(() => downloadFile(xlsxUrl, `${fileName}.xlsx`))}><FileSpreadsheet className="size-5" /> Excel</Button>
      {error && <ErrorText>{error}</ErrorText>}
    </div>
  );
}

/** Buttons for a purchase return loaded on demand (from the invoice's list of returns). */
function ReturnDocButtons({ id, number }: { id: number; number: number }) {
  const r = useQuery({ queryKey: ['purchase-return', id], queryFn: () => api<PurchaseReturnDetail>(`/api/purchase-returns/${id}`) });
  if (!r.data) return <span className="text-muted">…</span>;
  const detail = r.data;
  return <DocExportButtons compact html={(shop) => purchaseReturnHtml(detail, shop)} fileName={`مرتجع-مشتريات-${number}`} xlsxUrl={`/api/purchase-returns/${id}.xlsx`} />;
}

function PurchasesList({ onEdit }: { onEdit: (p: PurchaseDetail) => void }) {
  const now = new Date();
  const [from, setFrom] = useState(iso(new Date(now.getFullYear(), now.getMonth(), 1)));
  const [to, setTo] = useState(iso(now));
  const [open, setOpen] = useState<number | null>(null);
  const list = useQuery({ queryKey: ['purchases', from, to], queryFn: () => api<PurchaseRow[]>(`/api/purchases?from=${from}&to=${to}`) });
  return (
    <Card>
      <div className="flex items-center gap-3 border-b border-border p-4">
        <label className="flex items-center gap-2 font-bold text-muted">من <DateInput className="h-11 w-44" value={from} onChange={(v) => setFrom(v)} /></label>
        <label className="flex items-center gap-2 font-bold text-muted">إلى <DateInput className="h-11 w-44" value={to} onChange={(v) => setTo(v)} /></label>
      </div>
      <table className="w-full text-base">
        <thead className="bg-bar text-white"><tr><th className="px-4 py-2.5 text-start">رقم</th><th className="px-3 py-2.5 text-start">التاريخ</th><th className="px-3 py-2.5 text-start">المورد</th><th className="px-3 py-2.5 text-start">فاتورة المورد</th><th className="px-3 py-2.5 text-start">الإجمالي</th><th className="px-3 py-2.5 text-start">المدفوع</th><th className="px-3 py-2.5 text-start">على الحساب</th></tr></thead>
        <tbody>
          {list.data?.map((p) => (
            <tr key={p.id} onClick={() => setOpen(p.id)} className={cn('cursor-pointer border-b border-border hover:bg-warn-bg/60', p.status === 'voided' && 'text-muted line-through decoration-danger/60')}>
              <td className="px-4 py-2 font-bold">
                <span className="num">{p.number}</span>{' '}
                {(p.version ?? 1) > 1 && <Badge tone="primary">معدّلة {p.version}</Badge>}{' '}
                {p.status === 'voided' && <Badge tone="danger">ملغاة</Badge>}{' '}
                {p.returns > 0 && <Badge tone="warn">عليها مرتجع</Badge>}
              </td>
              <td className="px-3 py-2"><span className="num">{dateText(p.date)}</span></td>
              <td className="px-3 py-2 font-bold">{p.supplier}</td>
              <td className="px-3 py-2 text-muted">{p.supplierInvoiceNo ?? '—'}</td>
              <td className="px-3 py-2"><span className="num font-extrabold">{shekel(p.total)}</span></td>
              <td className="px-3 py-2"><span className="num">{shekel(p.paid)}</span></td>
              <td className="px-3 py-2"><span className={cn('num', p.total - p.paid > 0 && 'font-bold text-danger')}>{shekel(p.total - p.paid)}</span></td>
            </tr>
          ))}
        </tbody>
      </table>
      {list.data?.length === 0 && <p className="p-6 text-center text-muted">لا توجد فواتير شراء في هذه الفترة</p>}
      {open !== null && <PurchaseDetailDialog id={open} onEdit={(detail) => { setOpen(null); onEdit(detail); }} onClose={() => setOpen(null)} />}
    </Card>
  );
}

function RefundFields({ refund, setRefund, methodId, setMethodId }: { refund: string; setRefund: (v: string) => void; methodId: string; setMethodId: (v: string) => void }) {
  const methods = useQuery({ queryKey: ['payment-methods'], queryFn: () => api<PaymentMethod[]>('/api/payment-methods') });
  return (
    <div className="flex flex-wrap items-end gap-3">
      <Field label="القيمة"><Select className="w-64" value={refund} onChange={(e) => setRefund(e.target.value)}><option value="account">تُخصم من المستحق للمورد</option><option value="cash">المورد يرد المبلغ لصندوق</option></Select></Field>
      {refund === 'cash' && (
        <Field label="الصندوق"><Select className="w-56" value={methodId} onChange={(e) => setMethodId(e.target.value)}>
          {methods.data?.filter((m) => m.kind !== 'credit' && m.currency === 'ILS').map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
        </Select></Field>
      )}
    </div>
  );
}

function PurchaseDetailDialog({ id, onEdit, onClose }: { id: number; onEdit: (p: PurchaseDetail) => void; onClose: () => void }) {
  const qc = useQueryClient();
  const d = useQuery({ queryKey: ['purchase', id], queryFn: () => api<PurchaseDetail>(`/api/purchases/${id}`) });
  const methods = useQuery({ queryKey: ['payment-methods'], queryFn: () => api<PaymentMethod[]>('/api/payment-methods') });
  const [returning, setReturning] = useState(false);
  const [discounting, setDiscounting] = useState(false);
  const [discAmount, setDiscAmount] = useState('');
  const [discReason, setDiscReason] = useState('');
  const [qty, setQty] = useState<Record<number, string>>({});
  const [customCost, setCustomCost] = useState<Record<number, string>>({});
  const [refund, setRefund] = useState('account');
  const [methodId, setMethodId] = useState('');
  const [error, setError] = useState<string>();
  const [done, setDone] = useState<string>();
  const [savedReturn, setSavedReturn] = useState<PurchaseReturnDetail | null>(null);
  const ask = useAskDialog();
  const p = d.data;
  const voidRet = async (r: { id: number; number: number; total: number }) => {
    const ok = await ask.confirm({
      title: `إلغاء مرتجع مشتريات رقم ${r.number}`,
      message: `سيتم إلغاء المرتجع بقيمة ${shekel(r.total)} وإعادة البضاعة للمخزون وعكس حساب المورد.`,
      confirmLabel: 'إلغاء المرتجع',
      danger: true,
    });
    if (!ok) return;
    setError(undefined);
    try {
      await withBoxConfirm(ask.confirm, (allowNegativeBox) =>
        api(`/api/purchase-returns/${r.id}/void`, { body: { reason: 'إلغاء من تفاصيل فاتورة الشراء', allowNegativeBox } }));
      void qc.invalidateQueries();
    } catch (e) {
      setError(errMsg(e, 'تعذر إلغاء المرتجع'));
    }
  };
  const submitDiscount = async () => {
    if (!p) return;
    let amt: number;
    try { amt = parseShekel(discAmount); } catch { return setError('قيمة الخصم غير صالحة'); }
    if (amt <= 0) return setError('أدخل قيمة خصم أكبر من صفر');
    setError(undefined);
    try {
      const cn = await api<{ number: number; amount: number; stockAdjusted: number; profitEarned: number }>('/api/credit-notes/purchase', {
        body: { purchaseId: p.id, amount: amt, reason: discReason.trim() || undefined },
      });
      setDone(`إشعار خصم لاحق رقم ${cn.number} بقيمة ${shekel(cn.amount)} (تخفيض مخزون ${shekel(cn.stockAdjusted)} · خصم مكتسب ${shekel(cn.profitEarned)})`);
      setDiscounting(false);
      setDiscAmount('');
      setDiscReason('');
      void qc.invalidateQueries();
    } catch (e) {
      setError(errMsg(e, 'تعذر حفظ الخصم اللاحق'));
    }
  };
  const voidCreditNote = async (c: { id: number; number: number; amount: number }) => {
    const ok = await ask.confirm({
      title: `إلغاء إشعار خصم رقم ${c.number}`,
      message: `سيتم إلغاء الخصم اللاحق بقيمة ${shekel(c.amount)} وعكس تخفيض المخزون وحساب المورد.`,
      confirmLabel: 'إلغاء الخصم',
      danger: true,
    });
    if (!ok) return;
    setError(undefined);
    try {
      await api(`/api/credit-notes/${c.id}/void`, { body: { reason: 'إلغاء من تفاصيل فاتورة الشراء' } });
      void qc.invalidateQueries();
    } catch (e) {
      setError(errMsg(e, 'تعذر إلغاء الخصم'));
    }
  };
  const voidPurchaseDoc = async () => {
    if (!p) return;
    const ok = await ask.confirm({
      title: `إلغاء فاتورة شراء رقم ${p.number}`,
      message: `سيتم إلغاء الفاتورة بالكامل وسحب بضاعتها من المخزون وعكس حساب المورد والمدفوعات.`,
      confirmLabel: 'إلغاء الفاتورة',
      danger: true,
    });
    if (!ok) return;
    setError(undefined);
    try {
      await api(`/api/purchases/${p.id}/void`, { body: { reason: 'إلغاء من تفاصيل فاتورة الشراء' } });
      void qc.invalidateQueries();
    } catch (e) {
      setError(errMsg(e, 'تعذر إلغاء الفاتورة'));
    }
  };
  const submit = async () => {
    if (!p) return;
    let lines: { purchaseItemId: number; qty: number; unitCost?: number }[];
    try {
      lines = p.items.filter((i) => Number(qty[i.id] || 0) > 0).map((i) => ({
        purchaseItemId: i.id, qty: Number(qty[i.id]),
        ...(customCost[i.id]?.trim() ? { unitCost: parseShekel(customCost[i.id]!) } : {}),
      }));
    } catch {
      return setError('سعر الإرجاع غير صالح');
    }
    if (lines.length === 0) return setError('أدخل كميات المرتجع');
    try {
      const mId = Number(methodId || methods.data?.find((m) => m.kind === 'cash' && m.currency === 'ILS')?.id);
      const r = await api<{ number: number; total: number; detail: PurchaseReturnDetail }>('/api/purchase-returns', { body: { purchaseId: p.id, supplierId: p.supplierId, lines, refund: refund === 'cash' ? { type: 'cash', methodId: mId } : { type: 'account' } } });
      setDone(`مرتجع مشتريات رقم ${r.number} بقيمة ${shekel(r.total)}`);
      setSavedReturn(r.detail);
      setReturning(false);
      setQty({});
      setCustomCost({});
      setError(undefined);
      void qc.invalidateQueries();
    } catch (e) {
      setError(errMsg(e, 'تعذر الحفظ'));
    }
  };
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()} title={p ? `فاتورة شراء رقم ${p.number} — ${p.supplier}` : '…'}
      description={p ? `التاريخ ${dateText(p.date)} · فاتورة المورد ${p.supplierInvoiceNo ?? '—'} · الإجمالي ${shekel(p.total)} · المدفوع ${shekel(p.paid)}` : undefined} className="w-[min(1050px,calc(100vw-32px))]">
      {ask.dialog}
      {p && (
        <>
          <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
            <span className="text-muted">الخصم <span className="num">{shekel(p.discount)}</span> · المتبقي على الحساب <span className="num">{shekel(p.total - p.paid)}</span></span>
            <DocExportButtons html={(shop) => purchaseHtml(p, shop)} fileName={`فاتورة-شراء-${p.number}`} xlsxUrl={`/api/purchases/${p.id}.xlsx`} />
          </div>
          <table className="w-full text-base" onKeyDown={stopEnter}>
            <thead className="border-b-2 border-border text-muted"><tr><th className="py-2 text-start">الصنف</th><th className="py-2 text-start">الوحدة</th><th className="py-2 text-start">الكمية</th><th className="py-2 text-start">السعر</th><th className="py-2 text-start">الإجمالي</th><th className="py-2 text-start">الصلاحية</th><th className="py-2 text-start">مُرتجع</th>{returning && <><th className="py-2 text-start">كمية المرتجع</th><th className="py-2 text-start">سعر الإرجاع ₪</th></>}</tr></thead>
            <tbody>
              {p.items.map((i) => {
                const left = (i.baseQty - i.returnedBase) / i.factor;
                return (
                  <tr key={i.id} className="border-b border-border">
                    <td className="py-2 font-bold">{i.productName}</td><td className="py-2">{i.unitName}</td><td className="py-2">{i.qty}</td>
                    <td className="py-2"><span className="num">{shekel(i.unitCost)}</span></td><td className="py-2"><span className="num">{shekel(i.total)}</span></td>
                    <td className="py-2">{i.expiryDate ? <span className="num">{dateText(i.expiryDate)}</span> : '—'}</td>
                    <td className="py-2 text-muted">{i.returnedBase ? i.returnedBase / i.factor : '—'}</td>
                    {returning && (
                      <>
                        <td className="py-2"><Input className="h-10 w-24 text-right" dir="ltr" disabled={left <= 0} placeholder={`≤ ${Math.floor(left)}`} value={qty[i.id] ?? ''} onChange={(e) => setQty((q) => ({ ...q, [i.id]: e.target.value }))} /></td>
                        <td className="py-2"><Input className="h-10 w-24 text-right num" dir="ltr" inputMode="decimal" disabled={left <= 0} placeholder={formatShekel(i.unitCost)} value={customCost[i.id] ?? ''} onChange={(e) => setCustomCost((c) => ({ ...c, [i.id]: e.target.value }))} /></td>
                      </>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
          {done && (
            <div className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-xl bg-primary/10 px-4 py-2">
              <span className="font-bold text-primary">{done}</span>
              {savedReturn && <DocExportButtons compact html={(shop) => purchaseReturnHtml(savedReturn, shop)} fileName={`مرتجع-مشتريات-${savedReturn.number}`} xlsxUrl={`/api/purchase-returns/${savedReturn.id}.xlsx`} />}
            </div>
          )}
          {p.returns.length > 0 && (
            <div className="mt-3 rounded-xl border border-border p-3">
              <div className="mb-2 font-bold">مرتجعات هذه الفاتورة</div>
              {p.returns.map((r) => (
                <div key={r.id} className={cn('flex flex-wrap items-center justify-between gap-3 border-b border-border py-2 last:border-0', r.status === 'voided' && 'text-muted line-through')}>
                  <span>مرتجع رقم <span className="num">{r.number}</span> · <span className="num">{dateText(new Date(r.createdAt).toLocaleDateString('en-CA'))}</span> · <span className="num">{shekel(r.total)}</span> {r.status === 'voided' && <Badge tone="danger">ملغى</Badge>}</span>
                  <div className="flex flex-wrap items-center gap-2 no-underline">
                    <ReturnDocButtons id={r.id} number={r.number} />
                    {r.status !== 'voided' && <Button size="md" variant="danger" onClick={() => void voidRet(r)}>إلغاء</Button>}
                  </div>
                </div>
              ))}
            </div>
          )}
          {(p.creditNotes?.length ?? 0) > 0 && (
            <div className="mt-3 rounded-xl border border-border p-3">
              <div className="mb-2 font-bold">خصومات لاحقة على هذه الفاتورة</div>
              {p.creditNotes!.map((c) => (
                <div key={c.id} className={cn('flex flex-wrap items-center justify-between gap-3 border-b border-border py-2 last:border-0', c.status === 'voided' && 'text-muted line-through')}>
                  <span>
                    إشعار رقم <span className="num">{c.number}</span> · <span className="num">{dateText(c.date)}</span> · <span className="num font-bold">{shekel(c.amount)}</span>
                    <span className="ms-2 text-sm text-muted">(مخزون: <span className="num">{shekel(c.stockAdjusted)}</span> · خصم مكتسب: <span className="num">{shekel(c.profitEarned)}</span>)</span>
                    {c.reason && <span className="ms-2 text-sm text-muted">— {c.reason}</span>}
                    {c.status === 'voided' && <Badge tone="danger">ملغى</Badge>}
                  </span>
                  {c.status !== 'voided' && <Button size="md" variant="danger" onClick={() => void voidCreditNote(c)}>إلغاء</Button>}
                </div>
              ))}
            </div>
          )}
          {discounting && (
            <div className="mt-3 flex flex-wrap items-end gap-3 rounded-xl border border-primary/30 bg-primary/5 p-3">
              <Field label="قيمة الخصم اللاحق ₪"><Input className="h-11 w-36 text-right num" dir="ltr" inputMode="decimal" value={discAmount} onChange={(e) => setDiscAmount(e.target.value)} /></Field>
              <div className="flex-1"><Field label="السبب (اختياري)"><Input className="h-11" placeholder="خصم كمية / تسوية سعر…" value={discReason} onChange={(e) => setDiscReason(e.target.value)} /></Field></div>
              <Button size="lg" variant="pay" onClick={() => void submitDiscount()}>حفظ الخصم</Button>
              <Button size="lg" variant="outline" onClick={() => setDiscounting(false)}>إلغاء</Button>
            </div>
          )}
          {p.status !== 'voided' && !p.canEdit && p.editBlockReason && (
            <p className="mt-2 text-sm text-muted">ملاحظة التعديل الكامل: {p.editBlockReason}</p>
          )}
          <div className="mt-3"><ErrorText>{error}</ErrorText></div>
          <div className="mt-4 flex flex-wrap items-end justify-between gap-3">
            {returning ? <RefundFields refund={refund} setRefund={setRefund} methodId={methodId} setMethodId={setMethodId} /> : <span />}
            {p.status !== 'voided' && (
              <div className="flex flex-wrap gap-2">
                {!returning && !discounting && p.canEdit && (
                  <>
                    <Button size="lg" variant="outline" onClick={() => onEdit(p)}>تعديل الفاتورة</Button>
                    <Button size="lg" variant="danger" onClick={() => void voidPurchaseDoc()}>إلغاء الفاتورة</Button>
                  </>
                )}
                {!returning && !discounting && <Button size="lg" variant="outline" onClick={() => setDiscounting(true)}>خصم لاحق من المورد</Button>}
                {returning
                  ? <Button size="lg" onClick={() => void submit()}><RotateCcw className="size-5" /> حفظ مرتجع المشتريات</Button>
                  : <Button size="lg" variant="outline" onClick={() => setReturning(true)}><RotateCcw className="size-5" /> مرتجع للمورد من هذه الفاتورة</Button>}
              </div>
            )}
          </div>
        </>
      )}
    </Dialog>
  );
}

// ------------------------------------------------------------------ free purchase return

function FreePurchaseReturn() {
  const qc = useQueryClient();
  const suppliers = useQuery({ queryKey: ['suppliers'], queryFn: () => api<Supplier[]>('/api/suppliers') });
  const methods = useQuery({ queryKey: ['payment-methods'], queryFn: () => api<PaymentMethod[]>('/api/payment-methods') });
  const [supplierId, setSupplierId] = useState('');
  const [lines, setLines] = useState<{ product: ProductRow; unitId: number; qty: string }[]>([]);
  const [refund, setRefund] = useState('account');
  const [methodId, setMethodId] = useState('');
  const [error, setError] = useState<string>();
  const [freeReturn, setFreeReturn] = useState<PurchaseReturnDetail | null>(null);
  const [done, setDone] = useState<string>();
  const submit = async () => {
    try {
      if (!supplierId) throw new Error('اختر المورد');
      const body = lines.map((l) => ({ productId: l.product.id, unitId: l.unitId, qty: Number(l.qty) }));
      if (body.length === 0 || body.some((l) => !Number.isSafeInteger(l.qty) || l.qty < 1)) throw new Error('أدخل الأصناف والكميات');
      const mId = Number(methodId || methods.data?.find((m) => m.kind === 'cash' && m.currency === 'ILS')?.id);
      const r = await api<{ number: number; total: number; detail: PurchaseReturnDetail }>('/api/purchase-returns', { body: { supplierId: Number(supplierId), lines: body, refund: refund === 'cash' ? { type: 'cash', methodId: mId } : { type: 'account' } } });
      setDone(`مرتجع مشتريات رقم ${r.number} بقيمة ${shekel(r.total)} (بآخر سعر شراء)`);
      setFreeReturn(r.detail);
      setLines([]);
      setError(undefined);
      void qc.invalidateQueries();
    } catch (e) {
      setError(errMsg(e, 'تعذر الحفظ'));
    }
  };
  return (
    <Card className="max-w-4xl space-y-4 p-5" onKeyDown={stopEnter}>
      <p className="text-muted">لإرجاع بضاعة لمورد دون تحديد فاتورة الشراء. تُحسب القيمة بآخر سعر شراء للصنف.</p>
      <Field label="المورد">
        <SearchableSelect
          value={supplierId}
          onChange={setSupplierId}
          placeholder="— اختر المورد —"
          searchPlaceholder="ابحث عن المورد بالاسم أو الهاتف…"
          options={(suppliers.data ?? []).map((s) => ({
            value: String(s.id),
            label: s.name,
            sublabel: `له ${formatShekel(s.balance)} ₪`,
            keywords: s.phone ?? '',
          }))}
        />
      </Field>
      <ProductPicker onPick={(p, unitId) => setLines((ls) => [...ls, { product: p, unitId: unitId ?? p.units[p.units.length - 1]!.id, qty: '1' }])} />
      {lines.map((l, k) => (
        <div key={k} className="flex items-center gap-3">
          <span className="flex-1 font-bold">{l.product.name} <span className="text-sm font-normal text-muted">المتوفر {l.product.qtyText}</span></span>
          <Select className="h-11 w-40" value={l.unitId} onChange={(e) => setLines((ls) => ls.map((x, j) => (j === k ? { ...x, unitId: Number(e.target.value) } : x)))}>
            {l.product.units.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
          </Select>
          <Input className="h-11 w-24 text-right" dir="ltr" value={l.qty} onChange={(e) => setLines((ls) => ls.map((x, j) => (j === k ? { ...x, qty: e.target.value } : x)))} />
          <Button variant="ghost" size="icon" className="text-danger" onClick={() => setLines((ls) => ls.filter((_, j) => j !== k))}><X className="size-5" /></Button>
        </div>
      ))}
      <RefundFields refund={refund} setRefund={setRefund} methodId={methodId} setMethodId={setMethodId} />
      {done && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-primary/10 px-4 py-2">
          <span className="font-bold text-primary">{done}</span>
          {freeReturn && <DocExportButtons compact html={(shop) => purchaseReturnHtml(freeReturn, shop)} fileName={`مرتجع-مشتريات-${freeReturn.number}`} xlsxUrl={`/api/purchase-returns/${freeReturn.id}.xlsx`} />}
        </div>
      )}
      <ErrorText>{error}</ErrorText>
      <Button size="lg" onClick={() => void submit()}><PackagePlus className="size-5" /> حفظ مرتجع المشتريات</Button>
    </Card>
  );
}
