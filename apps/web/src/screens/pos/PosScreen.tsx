import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ClipboardList, CreditCard, FilePlus2, History, Pause, RotateCcw, Save, Search, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { formatShekel, parseShekel } from '@herzallah/shared';
import { useOwnerApproval } from '@/components/OwnerPinDialog';
import { cn, shekel, TIER_LABELS } from '@/lib/format';
import { api, ApiError } from '@/lib/api';
import { printInvoice, type PrintTemplate } from '@/lib/print';
import type { DraftView, PaymentMethod, ProductRow, SaleDetail, ShopInfo } from '@/lib/types';
import { CustomerDialog, HeldDialog, PaymentDialog, useConfirm, type PaymentLine } from './PosDialogs';
import { InvoicesDialog, ReturnDialog } from './SalesDialogs';
import { lineTotal, lineUnit, TIERS, usePos } from './usePos';

type Modal = null | 'customer' | 'pay' | 'payPrint' | 'held' | 'return' | 'invoices';

const money = (a: number) => formatShekel(a).replace(/,/g, '');
const tryParse = (t: string) => {
  try {
    const v = parseShekel(t);
    return v >= 0 ? v : null;
  } catch {
    return null;
  }
};

/** Inline amount cell: edits as text, commits on blur/Enter (commit may be refused → reverts). */
function AmountCell({ value, onCommit, className, label }: { value: number; onCommit: (v: number) => Promise<boolean> | boolean; className?: string; label: string }) {
  const [text, setText] = useState(money(value));
  useEffect(() => setText(money(value)), [value]);
  const commit = async () => {
    const v = tryParse(text);
    if (v === null || v === value || !(await onCommit(v))) setText(money(value));
  };
  return (
    <input aria-label={label} dir="ltr" inputMode="decimal" value={text} onChange={(e) => setText(e.target.value)} onFocus={(e) => e.currentTarget.select()}
      onBlur={() => void commit()} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); (e.target as HTMLInputElement).blur(); } }}
      className={cn('num h-10 w-24 rounded-lg border-2 border-transparent bg-transparent px-2 font-bold outline-none hover:border-border focus:border-primary focus:bg-surface', className)} />
  );
}

export function PosScreen() {
  const qc = useQueryClient();
  const { request, dialog: approvalDialog } = useOwnerApproval();
  const { confirm, dialog: confirmDialog } = useConfirm();
  const pos = usePos(request);
  const { state } = pos;
  const shop = useQuery({ queryKey: ['shop'], queryFn: () => api<ShopInfo>('/api/shop') });
  const methods = useQuery({ queryKey: ['payment-methods'], queryFn: () => api<PaymentMethod[]>('/api/payment-methods') });
  const [defaultMethod, setDefaultMethod] = useState<number | null>(null);
  const [selected, setSelected] = useState(0);
  const [modal, setModal] = useState<Modal>(null);
  const [scan, setScan] = useState('');
  const [hit, setHit] = useState(0);
  const [message, setMessage] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const [payBusy, setPayBusy] = useState(false);
  const [payError, setPayError] = useState<string>();
  const scanRef = useRef<HTMLInputElement>(null);

  const cashMethod = methods.data?.find((m) => m.kind === 'cash' && m.currency === 'ILS');
  const creditMethod = methods.data?.find((m) => m.kind === 'credit');
  const method = defaultMethod ?? cashMethod?.id ?? null;
  const onCredit = method !== null && method === creditMethod?.id;

  const results = useQuery({
    queryKey: ['products', 'pos', scan],
    queryFn: () => api<ProductRow[]>(`/api/products?q=${encodeURIComponent(scan)}`),
    enabled: scan.trim().length > 0 && !/^\d{6,}$/.test(scan.trim()),
  });
  const hits = (results.data ?? []).slice(0, 8);

  const focusScan = () => setTimeout(() => scanRef.current?.focus(), 0);
  const flash = (tone: 'ok' | 'error', text: string) => setMessage({ tone, text });
  useEffect(() => {
    if (!message) return;
    const t = setTimeout(() => setMessage(null), 6000);
    return () => clearTimeout(t);
  }, [message]);
  useEffect(() => setSelected((s) => Math.min(s, Math.max(state.lines.length - 1, 0))), [state.lines.length]);

  // ---- scanning / search
  const addFromScan = async () => {
    const t = scan.trim();
    if (!t) return;
    if (/^\d{4,}$/.test(t)) {
      try {
        const r = await api<{ productId: number; unitId: number; product: ProductRow }>(`/api/products/by-barcode/${t}`);
        setSelected(pos.addProduct(r.product, r.unitId));
        setScan('');
        return;
      } catch {
        /* not a barcode → try search below */
      }
    }
    const list = hits.length ? hits : await api<ProductRow[]>(`/api/products?q=${encodeURIComponent(t)}`);
    const p = list[Math.min(hit, list.length - 1)];
    if (!p) return flash('error', `لا يوجد صنف مطابق لـ "${t}"`);
    setSelected(pos.addProduct(p));
    setScan('');
    setHit(0);
  };

  // ---- invoice actions
  const newInvoice = async () => {
    if (state.lines.length > 0) await hold(true);
    else pos.reset();
    focusScan();
  };
  const hold = async (silent = false) => {
    if (state.lines.length === 0) return flash('error', 'لا يمكن تعليق فاتورة فارغة');
    const id = await pos.flush();
    if (!id) return;
    await api(`/api/drafts/${id}/hold`, { body: { label: state.customer && !state.customer.isWalkIn ? state.customer.name : undefined } });
    pos.reset();
    void qc.invalidateQueries({ queryKey: ['held'] });
    flash('ok', silent ? 'عُلّقت الفاتورة السابقة — تجدها في المعلقة (F9)' : 'تم تعليق الفاتورة (F9 للاسترجاع)');
    focusScan();
  };
  const resume = async (id: number) => {
    try {
      if (state.lines.length > 0) await hold(true);
      else if (state.draftId) await api(`/api/drafts/${state.draftId}`, { method: 'DELETE' }).catch(() => {});
      pos.hydrate(await api<DraftView>(`/api/drafts/${id}/resume`, { body: {} }));
      setModal(null);
      focusScan();
    } catch (e) {
      flash('error', e instanceof ApiError ? e.message : 'تعذر الاسترجاع');
    }
  };
  const openPay = (print: boolean) => {
    if (state.lines.length === 0) return flash('error', 'الفاتورة فارغة');
    setPayError(undefined);
    setModal(print ? 'payPrint' : 'pay');
  };

  /** Posts the draft; asks the owner PIN / negative-stock consent when the server requires it. */
  const pay = async (payments: PaymentLine[], template: PrintTemplate | null) => {
    setPayBusy(true);
    setPayError(undefined);
    try {
      const id = await pos.flush();
      const body: Record<string, unknown> = { payments, ownerPin: state.ownerPin };
      for (let attempt = 0; attempt < 4; attempt++) {
        try {
          const r = await api<{ number: number; change: number; invoice: SaleDetail }>(`/api/drafts/${id}/post`, { body });
          setModal(null);
          pos.reset();
          void qc.invalidateQueries({ queryKey: ['dashboard'] });
          void qc.invalidateQueries({ queryKey: ['products'] });
          void qc.invalidateQueries({ queryKey: ['customers'] });
          void qc.invalidateQueries({ queryKey: ['session'] });
          flash('ok', `حُفظت الفاتورة ${r.number}${r.change > 0 ? ` — الباقي للزبون: ${shekel(r.change)}` : ''}`);
          focusScan();
          if (template) await printInvoice(r.invoice, shop.data?.shop ?? null, template, shop.data?.shop?.invoiceFooter);
          return;
        } catch (e) {
          if (!(e instanceof ApiError)) throw e;
          if (e.code === 'auth.owner_required') {
            const pin = await request(e.actions);
            if (!pin) return;
            body.ownerPin = pin;
          } else if (e.code === 'stock.insufficient') {
            if (!(await confirm(`${e.message}. هل تريد البيع رغم ذلك؟`))) return;
            body.allowNegativeStock = true;
          } else throw e;
        }
      }
    } catch (e) {
      setPayError(e instanceof ApiError ? e.message : 'تعذر حفظ الفاتورة');
    } finally {
      setPayBusy(false);
    }
  };

  // ---- keyboard (zero-mouse)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (modal) return;
      const inScan = document.activeElement === scanRef.current;
      const editing = document.activeElement instanceof HTMLInputElement && !inScan;
      const keys: Record<string, () => void> = {
        F1: () => void newInvoice(),
        F2: () => { scanRef.current?.focus(); scanRef.current?.select(); },
        F3: () => setModal('customer'),
        F4: () => void pos.cycleTier(),
        F6: () => setModal('return'),
        F7: () => setModal('invoices'),
        F8: () => void hold(),
        F9: () => setModal('held'),
        F10: () => openPay(false),
        F12: () => openPay(true),
      };
      if (keys[e.key]) {
        e.preventDefault();
        keys[e.key]!();
        return;
      }
      if (editing) return;
      const line = state.lines[selected];
      if (e.key === 'Delete' && line && (!inScan || !scan)) {
        e.preventDefault();
        pos.removeLine(selected);
      } else if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && (!inScan || !scan.trim())) {
        e.preventDefault();
        setSelected((s) => Math.max(0, Math.min(state.lines.length - 1, s + (e.key === 'ArrowDown' ? 1 : -1))));
      } else if ((e.key === '+' || e.key === '-') && line && (!inScan || !scan)) {
        e.preventDefault();
        pos.setQty(selected, line.qty + (e.key === '+' ? 1 : -1));
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const c = state.customer;
  const prevBalance = c?.balance ?? 0;
  const paidPreview = onCredit ? 0 : pos.total;
  const remainingPreview = pos.total - paidPreview;

  return (
    <div className="space-y-3">
      {/* header (approved template: 4 columns) */}
      <section className="rounded-xl border border-border bg-surface p-3">
        <div className="grid grid-cols-4 gap-3">
          <div>
            <div className="mb-1 text-sm font-bold text-muted">نوع البيع (F4)</div>
            <div className="flex overflow-hidden rounded-xl border-2 border-primary">
              {TIERS.map((t) => (
                <button key={t} onClick={() => void pos.setTier(t)} className={cn('flex-1 py-2 text-[17px] font-extrabold', state.tier === t ? 'bg-primary text-on-primary' : 'text-primary hover:bg-primary/10')}>
                  {TIER_LABELS[t]}
                </button>
              ))}
            </div>
          </div>
          <button className="col-span-2 text-start" onClick={() => setModal('customer')}>
            <div className="mb-1 text-sm font-bold text-muted">العميل (F3)</div>
            <div className="rounded-xl border-[1.5px] border-border bg-surface px-3 py-2 text-base font-bold hover:border-primary">
              {c?.name ?? '—'} <span className="font-semibold text-muted">— شريحة {c ? TIER_LABELS[c.priceTier] : ''}</span>
            </div>
          </button>
          <div>
            <div className="mb-1 flex items-center justify-between text-sm font-bold text-muted">
              رقم الفاتورة
              <button className="flex items-center gap-1 text-primary hover:underline" onClick={() => setModal('invoices')}><History className="size-4" /> السابقة (F7)</button>
            </div>
            <div className="rounded-xl border-[1.5px] border-border px-3 py-2 text-base font-bold">
              {state.replacesNumber ? <span className="text-warn">تعديل الفاتورة <span className="num">{state.replacesNumber}</span></span> : <span className="text-muted">جديدة</span>}
            </div>
          </div>
          <div>
            <div className="mb-1 text-sm font-bold text-muted">طريقة الدفع</div>
            <select value={method ?? ''} onChange={(e) => setDefaultMethod(Number(e.target.value))} className="h-[42px] w-full rounded-xl border-[1.5px] border-border bg-surface px-3 text-base font-bold">
              {methods.data?.filter((m) => m.kind !== 'credit' || !c?.isWalkIn).map((m) => <option key={m.id} value={m.id}>{m.kind === 'cash' ? '💵 ' : m.kind === 'credit' ? '📒 ' : '📱 '}{m.name}</option>)}
            </select>
          </div>
          <div>
            <div className="mb-1 text-sm font-bold text-muted">الرصيد السابق</div>
            <div className={cn('num rounded-xl border-[1.5px] border-border px-3 py-2 text-base font-bold', prevBalance > 0 && 'text-danger')}>{shekel(prevBalance)}</div>
          </div>
          <div>
            <div className="mb-1 text-sm font-bold text-muted">الحد الائتماني</div>
            <div className="num rounded-xl border-[1.5px] border-border px-3 py-2 text-base font-bold">{shekel(c?.creditLimit ?? 0)}</div>
          </div>
          <div>
            <div className="mb-1 text-sm font-bold text-muted">ملاحظات</div>
            <input value={state.notes} onChange={(e) => pos.setNotes(e.target.value)} placeholder="—" className="h-[42px] w-full rounded-xl border-[1.5px] border-border bg-surface px-3 text-base font-semibold outline-none focus:border-primary" />
          </div>
        </div>
      </section>

      {/* scan box */}
      <section className="relative">
        <div className="flex items-center gap-3 rounded-xl border-[3px] border-scan bg-scan-bg px-4 py-2">
          <Search className="size-6 text-scan" />
          <input
            ref={scanRef}
            autoFocus
            value={scan}
            onChange={(e) => { setScan(e.target.value); setHit(0); }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') { e.preventDefault(); void addFromScan(); }
              else if (e.key === 'Escape') setScan('');
              else if (scan.trim() && hits.length && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
                e.preventDefault();
                e.stopPropagation();
                setHit((h) => Math.max(0, Math.min(hits.length - 1, h + (e.key === 'ArrowDown' ? 1 : -1))));
              }
            }}
            placeholder="امسح الباركود أو اكتب اسم الصنف أو رقمه…"
            className="h-12 flex-1 bg-transparent text-xl font-semibold text-ink outline-none placeholder:text-muted"
          />
          <b className="text-lg text-scan">F2</b>
        </div>
        {scan.trim() && hits.length > 0 && (
          <div className="absolute inset-x-0 top-full z-20 mt-1 overflow-hidden rounded-xl border border-border bg-surface shadow-xl">
            {hits.map((p, i) => (
              <button key={p.id} onMouseDown={(e) => e.preventDefault()} onClick={() => { setSelected(pos.addProduct(p)); setScan(''); focusScan(); }}
                className={cn('flex w-full items-center justify-between px-4 py-2.5 text-start text-lg', i === hit ? 'bg-warn-bg' : 'hover:bg-canvas')}>
                <span><b>{p.name}</b> <span className="text-sm text-muted">#{p.code}</span></span>
                <span className="text-base text-muted">{p.qtyText} · <span className="num font-bold text-ink">{shekel(p.units[0] ? (state.tier === 'retail' ? p.units[0].priceRetail : state.tier === 'wholesale' ? p.units[0].priceWholesale : p.units[0].priceSuperWholesale) : 0)}</span></span>
              </button>
            ))}
          </div>
        )}
      </section>

      {message && (
        <div role="status" className={cn('rounded-xl px-4 py-2.5 text-lg font-bold', message.tone === 'ok' ? 'bg-primary/10 text-primary' : 'bg-danger/10 text-danger')}>{message.text}</div>
      )}
      {pos.saveError && <div className="rounded-xl bg-danger/10 px-4 py-2 font-bold text-danger">لم تُحفظ المسودة: {pos.saveError}</div>}

      {/* lines */}
      <section className="overflow-hidden rounded-xl border border-border bg-surface">
        <table className="w-full text-[17px]">
          <thead className="bg-bar text-white">
            <tr>
              <th className="w-12 px-3 py-2.5 text-start">#</th><th className="px-3 py-2.5 text-start">الصنف</th><th className="px-3 py-2.5 text-start">الوحدة</th>
              <th className="px-3 py-2.5 text-start">الكمية</th><th className="px-3 py-2.5 text-start">السعر</th><th className="px-3 py-2.5 text-start">الخصم</th>
              <th className="px-3 py-2.5 text-start">الإجمالي</th><th className="px-3 py-2.5 text-start">المتوفر</th>
            </tr>
          </thead>
          <tbody>
            {state.lines.map((l, i) => {
              const u = lineUnit(l);
              const short = l.product.stockQty < l.qty * u.factor;
              return (
                <tr key={l.key} onClick={() => setSelected(i)} className={cn('border-b border-border font-semibold', i === selected ? 'bg-warn-bg' : i % 2 ? 'bg-canvas/60' : '')}>
                  <td className="px-3 py-1.5">{i + 1}</td>
                  <td className="px-3 py-1.5 font-bold">{l.product.name}{l.overridden && <span className="ms-2 text-sm text-warn">(سعر معدّل)</span>}</td>
                  <td className="px-3 py-1.5">
                    <select value={l.unitId} onChange={(e) => pos.setUnit(i, Number(e.target.value))} className="rounded-md bg-chip-bg px-2 py-0.5 text-[15px] font-bold text-chip-fg">
                      {l.product.units.map((x) => <option key={x.id} value={x.id}>{x.name}{x.factor > 1 ? ` ×${x.factor}` : ''}</option>)}
                    </select>
                  </td>
                  <td className="px-3 py-1.5">
                    <input aria-label="الكمية" dir="ltr" inputMode="numeric" value={l.qty} onFocus={(e) => e.currentTarget.select()}
                      onChange={(e) => pos.setQty(i, Number(e.target.value))} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); focusScan(); } }}
                      className="num h-10 w-20 rounded-lg border-2 border-transparent bg-transparent px-2 font-bold outline-none hover:border-border focus:border-primary focus:bg-surface" />
                  </td>
                  <td className="px-3 py-1.5"><AmountCell label="السعر" value={l.unitPrice} onCommit={(v) => pos.setPrice(i, v)} /></td>
                  <td className="px-3 py-1.5"><AmountCell label="الخصم" value={l.discount} onCommit={(v) => pos.setDiscount(i, v)} /></td>
                  <td className="px-3 py-1.5"><span className="num font-extrabold">{money(lineTotal(l))}</span></td>
                  <td className={cn('px-3 py-1.5', short && 'font-bold text-warn')}>{l.product.qtyText}{short && ' ⚠'}</td>
                </tr>
              );
            })}
            {state.lines.length === 0 && (
              <tr><td colSpan={8} className="py-10 text-center text-lg text-muted">امسح باركود أو ابحث عن صنف لبدء الفاتورة</td></tr>
            )}
          </tbody>
        </table>
      </section>

      {/* totals (approved template: 1fr / 1.1fr) */}
      <section className="grid grid-cols-[1fr_1.1fr] gap-3">
        <div className="rounded-xl border border-border bg-surface p-3 text-lg font-semibold">
          <div className="flex justify-between border-b border-dashed border-border py-1.5"><span>عدد الأصناف / القطع</span><span className="num">{state.lines.length} / {pos.pieces}</span></div>
          <div className="flex justify-between border-b border-dashed border-border py-1.5"><span>المدفوع</span><span className="num">{money(paidPreview)}</span></div>
          <div className="flex justify-between border-b border-dashed border-border py-1.5"><span>المتبقي على الحساب</span><span className={cn('num', remainingPreview > 0 && 'text-danger')}>{money(remainingPreview)}</span></div>
          <div className="flex justify-between py-1.5"><span>رصيد العميل الجديد</span><span className={cn('num', prevBalance + remainingPreview > 0 && 'text-danger')}>{shekel(prevBalance + remainingPreview)}</span></div>
        </div>
        <div className="rounded-xl border border-border bg-surface p-3 text-lg font-semibold">
          <div className="flex justify-between border-b border-dashed border-border py-1.5"><span>الإجمالي</span><span className="num">{money(pos.subtotal)}</span></div>
          <div className="flex items-center justify-between py-1"><span>خصم الفاتورة</span><AmountCell label="خصم الفاتورة" value={state.invoiceDiscount} onCommit={(v) => pos.setInvoiceDiscount(v)} className="text-left" /></div>
          <div className="mt-2 flex items-center justify-between rounded-xl bg-bar px-4 py-2.5 text-white">
            <span className="text-xl font-bold">الصافي</span>
            <b className="num text-[34px] font-extrabold">{shekel(pos.total)}</b>
          </div>
        </div>
      </section>

      {/* buttons (approved template: 4 columns, pay spans 2) */}
      <section className="grid grid-cols-4 gap-2.5">
        {[
          { label: 'حفظ وطباعة', key: 'F12', icon: CreditCard, onClick: () => openPay(true), cls: 'col-span-2 border-pay bg-pay text-white text-[22px]', kbd: 'bg-white/20 text-white' },
          { label: 'حفظ', key: 'F10', icon: Save, onClick: () => openPay(false), cls: 'border-primary text-primary' },
          { label: 'فاتورة جديدة', key: 'F1', icon: FilePlus2, onClick: () => void newInvoice(), cls: 'border-primary text-primary' },
          { label: 'تعليق', key: 'F8', icon: Pause, onClick: () => void hold() },
          { label: 'المعلقة', key: 'F9', icon: ClipboardList, onClick: () => setModal('held') },
          { label: 'مرتجع', key: 'F6', icon: RotateCcw, onClick: () => setModal('return') },
          { label: 'حذف السطر', key: 'Del', icon: Trash2, onClick: () => state.lines[selected] && pos.removeLine(selected), cls: 'border-danger/40 text-danger' },
        ].map((b) => (
          <button key={b.key} onClick={() => { b.onClick(); }} className={cn('flex flex-col items-center justify-center gap-0.5 rounded-xl border-2 border-border bg-surface px-2 py-3 text-[17px] font-extrabold text-ink hover:brightness-95', b.cls)}>
            <span className="flex items-center gap-2"><b.icon className="size-5" /> {b.label}</span>
            <small className={cn('rounded-md bg-canvas px-2 text-[13px] font-bold text-muted', b.kbd)}>{b.key}</small>
          </button>
        ))}
      </section>

      {modal === 'customer' && (
        <CustomerDialog onClose={() => { setModal(null); focusScan(); }} onPick={(cu) => {
          pos.setCustomer(cu);
          if (cu.isWalkIn && onCredit) setDefaultMethod(cashMethod?.id ?? null);
          setModal(null);
          focusScan();
        }} />
      )}
      {(modal === 'pay' || modal === 'payPrint') && c && (
        <PaymentDialog total={pos.total} customer={c} defaultMethodId={onCredit ? null : method} print={modal === 'payPrint'}
          defaultTemplate={state.tier === 'retail' ? 'thermal' : 'a4'} busy={payBusy} error={payError}
          onClose={() => { setModal(null); focusScan(); }} onConfirm={(p, t) => void pay(p, t)} />
      )}
      {modal === 'held' && <HeldDialog onClose={() => { setModal(null); focusScan(); }} onResume={(id) => void resume(id)} />}
      {modal === 'return' && (
        <ReturnDialog approve={request} customer={c} onClose={() => { setModal(null); focusScan(); }} onDone={(m) => { setModal(null); flash('ok', m); void pos.refreshCustomers(); focusScan(); }} />
      )}
      {modal === 'invoices' && (
        <InvoicesDialog approve={request} onClose={() => { setModal(null); focusScan(); }} onEdit={(d) => { pos.hydrate(d); setModal(null); flash('ok', `فُتحت الفاتورة ${d.replacesNumber} للتعديل — احفظها بالدفع لإعادة إصدارها بنفس الرقم`); focusScan(); }} />
      )}
      {approvalDialog}
      {confirmDialog}
    </div>
  );
}

