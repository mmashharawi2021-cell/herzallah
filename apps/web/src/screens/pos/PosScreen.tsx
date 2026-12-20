import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ClipboardList, CreditCard, FilePlus2, History, Pause, Pin, RotateCcw, Save, Search, Trash2, Zap } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { formatShekel, parseShekel } from '@herzallah/shared';
import { useOwnerApproval } from '@/components/OwnerPinDialog';
import { FeatureTip } from '@/components/NewFeatureHint';
import { cn, shekel, TIER_LABELS } from '@/lib/format';
import { api, ApiError } from '@/lib/api';
import { printInvoice, type PrintTemplate } from '@/lib/print';
import type { DraftView, PaymentMethod, ProductRow, QuickPickItem, SaleDetail, ShopInfo } from '@/lib/types';
import { CustomerDialog, HeldDialog, PaymentDialog, useConfirm, type PaymentLine } from './PosDialogs';
import { InvoicesDialog, ReturnDialog } from './SalesDialogs';
import { fetchShop } from '@/lib/shop';
import { lineTotal, lineUnit, TIERS, usePos } from './usePos';
import { SessionBanner, useSessionGate } from '../SessionGate';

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

/** Inline quantity cell: allows whole or fractional quantities (e.g. 0.5, 0.25, 1.5, 2) and commits on blur/Enter. */
function QtyCell({ value, factor, onCommit, onEnter }: { value: number; factor: number; onCommit: (v: number) => boolean; onEnter: () => void }) {
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  const commit = () => {
    const normalized = text.trim().replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660)).replace(',', '.');
    const n = Number(normalized);
    if (!normalized || !Number.isFinite(n) || n <= 0 || !onCommit(n)) {
      setText(String(value));
    }
  };
  return (
    <div className="flex items-center gap-1">
      <input
        aria-label="الكمية" dir="ltr" inputMode="decimal" value={text}
        onFocus={(e) => e.currentTarget.select()}
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); commit(); onEnter(); } }}
        className="num h-10 w-20 rounded-lg border-2 border-transparent bg-transparent px-2 font-bold outline-none hover:border-border focus:border-primary focus:bg-surface"
      />
      {factor >= 2 && factor % 2 === 0 && (
        <button type="button" title="نصف وحدة (0.5)" onClick={(e) => { e.stopPropagation(); onCommit(0.5); }}
          className="rounded border border-border bg-canvas px-1.5 py-0.5 text-xs font-bold text-primary hover:bg-primary/10">½</button>
      )}
      {factor >= 4 && factor % 4 === 0 && (
        <button type="button" title="ربع وحدة (0.25)" onClick={(e) => { e.stopPropagation(); onCommit(0.25); }}
          className="rounded border border-border bg-canvas px-1.5 py-0.5 text-xs font-bold text-primary hover:bg-primary/10">¼</button>
      )}
    </div>
  );
}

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
  const shop = useQuery({ queryKey: ['shop'], queryFn: fetchShop });
  const gate = useSessionGate();
  const methods = useQuery({ queryKey: ['payment-methods'], queryFn: () => api<PaymentMethod[]>('/api/payment-methods') });
  const quickPicks = useQuery({ queryKey: ['quick-picks'], queryFn: () => api<QuickPickItem[]>('/api/pos/quick-picks') });
  // collapsed by default on short screens so the cart stays in view; the cashier's choice is remembered on this computer
  const [showQuickPicks, setShowQuickPicksState] = useState(() => {
    try { const saved = localStorage.getItem('herzallah.pos.quickPicks'); if (saved !== null) return saved === '1'; } catch { /* storage unavailable */ }
    return typeof window === 'undefined' || window.innerHeight >= 860;
  });
  const setShowQuickPicks = (v: boolean) => {
    setShowQuickPicksState(v);
    try { localStorage.setItem('herzallah.pos.quickPicks', v ? '1' : '0'); } catch { /* storage unavailable */ }
  };
  // the totals + buttons footer stays on screen; rows scrolled into view keep clear of it
  const footerRef = useRef<HTMLDivElement>(null);
  const [footerH, setFooterH] = useState(0);
  useEffect(() => {
    const el = footerRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setFooterH(el.getBoundingClientRect().height));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const pinMutation = useMutation({
    mutationFn: ({ productId, pinned }: { productId: number; pinned: boolean }) =>
      api<QuickPickItem[]>('/api/pos/quick-picks/pin', { method: 'POST', body: { productId, pinned } }),
    onSuccess: (data) => qc.setQueryData(['quick-picks'], data),
  });
  const [defaultMethod, setDefaultMethod] = useState<number | null>(null);
  const [selected, setSelected] = useState(0);
  const [modal, setModal] = useState<Modal>(null);
  const [scan, setScan] = useState('');
  const [hit, setHit] = useState(0);
  const [message, setMessage] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const [payBusy, setPayBusy] = useState(false);
  const [payError, setPayError] = useState<string>();
  const scanRef = useRef<HTMLInputElement>(null);
  const scanBoxRef = useRef<HTMLElement>(null);

  const cashMethod = methods.data?.find((m) => m.kind === 'cash' && m.currency === 'ILS');
  const creditMethod = methods.data?.find((m) => m.kind === 'credit');
  const method = defaultMethod ?? cashMethod?.id ?? null;
  const onCredit = method !== null && method === creditMethod?.id;

  const results = useQuery({
    queryKey: ['products', 'pos', scan],
    queryFn: () => api<ProductRow[]>(`/api/products?q=${encodeURIComponent(scan)}`),
    enabled: scan.trim().length > 0 && !/^\d{6,}$/.test(scan.trim()),
  });
  // A stopped product («إيقاف الصنف») is not offered for sale; the server refuses it too (product.inactive).
  const hits = (results.data ?? []).filter((p) => p.active).slice(0, 8);

  /**
   * The scan box is sticky under the header, so it never scrolls away above. On a short screen with an empty
   * invoice it can still sit under the sticky totals footer: then the page scrolls just enough to lift it under
   * the header (1093 × 544: box at 291–361, footer from 295). Nothing moves when it is already visible.
   */
  const showScanBox = () => {
    const box = scanBoxRef.current?.getBoundingClientRect();
    const footerTop = footerRef.current?.getBoundingClientRect().top ?? innerHeight;
    const headerH = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--header-h')) || 0;
    if (box && (box.bottom > footerTop || box.top < headerH - 1)) window.scrollBy({ top: box.top - headerH });
  };
  // focus without the browser's own jump, then lift the box only if the footer covers it
  const focusScan = () => setTimeout(() => { scanRef.current?.focus({ preventScroll: true }); showScanBox(); }, 0);
  const flash = (tone: 'ok' | 'error', text: string) => setMessage({ tone, text });
  useEffect(() => {
    if (!message) return;
    const t = setTimeout(() => setMessage(null), 6000);
    return () => clearTimeout(t);
  }, [message]);
  useEffect(() => setSelected((s) => Math.min(s, Math.max(state.lines.length - 1, 0))), [state.lines.length]);
  // the restored draft and the customer data change the layout after the first focus: check the scan box again
  useEffect(() => {
    if (!pos.loaded) return;
    const t = setTimeout(() => { if (document.activeElement === scanRef.current) showScanBox(); }, 50);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pos.loaded, footerH]);
  // bring the line the cashier is working on into view (not on the first render: the page opens at the top)
  const scrolledOnce = useRef(false);
  useEffect(() => {
    if (!pos.loaded) return; // the restored draft arrives after the first render
    if (!scrolledOnce.current) { scrolledOnce.current = true; return; }
    document.querySelector(`[data-pos-line="${selected}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [selected, state.lines.length, pos.loaded]);

  // ---- scanning / search
  const addFromScan = async () => {
    const t = scan.trim();
    if (!t) return;
    if (/^\d{4,}$/.test(t)) {
      try {
        const r = await api<{ productId: number; unitId: number; product: ProductRow }>(`/api/products/by-barcode/${t}`);
        if (!r.product.active) {
          setScan('');
          return flash('error', `الصنف «${r.product.name}» موقوف عن البيع`);
        }
        setSelected(pos.addProduct(r.product, r.unitId));
        setScan('');
        return;
      } catch {
        /* not a barcode → try search below */
      }
    }
    const list = hits.length ? hits : (await api<ProductRow[]>(`/api/products?q=${encodeURIComponent(t)}`)).filter((x) => x.active);
    const p = list[Math.min(hit, list.length - 1)];
    if (!p) return flash('error', `لا يوجد صنف مطابق لـ "${t}"`);
    setSelected(pos.addProduct(p));
    setScan('');
    setHit(0);
  };

  // ---- invoice actions
  const newInvoice = async () => {
    // hold() reports its own errors and returns false: the current invoice then stays on screen untouched
    if (state.lines.length > 0) await hold(true);
    else pos.reset();
    focusScan();
  };
  const hold = async (silent = false): Promise<boolean> => {
    if (state.lines.length === 0) { flash('error', 'لا يمكن تعليق فاتورة فارغة'); return false; }
    try {
      const id = await pos.flush();
      if (!id) { flash('error', 'تعذر حفظ الفاتورة قبل تعليقها، حاول مرة أخرى'); return false; }
      await api(`/api/drafts/${id}/hold`, { body: { label: state.customer && !state.customer.isWalkIn ? state.customer.name : undefined } });
    } catch (e) {
      flash('error', e instanceof ApiError ? e.message : 'تعذر تعليق الفاتورة، حاول مرة أخرى');
      focusScan();
      return false;
    }
    pos.reset();
    void qc.invalidateQueries({ queryKey: ['held'] });
    flash('ok', silent ? 'عُلّقت الفاتورة السابقة — تجدها في المعلقة (F9)' : 'تم تعليق الفاتورة (F9 للاسترجاع)');
    focusScan();
    return true;
  };
  const resume = async (id: number) => {
    try {
      if (state.lines.length > 0) { if (!(await hold(true))) return; }
      else if (state.draftId) await api(`/api/drafts/${state.draftId}`, { method: 'DELETE' }).catch(() => {});
      pos.hydrate(await api<DraftView>(`/api/drafts/${id}/resume`, { body: {} }));
      setModal(null);
      focusScan();
    } catch (e) {
      flash('error', e instanceof ApiError ? e.message : 'تعذر الاسترجاع');
    }
  };
  const openPay = async (print: boolean) => {
    if (state.lines.length === 0) return flash('error', 'الفاتورة فارغة');
    // A cashier's below-cost lines are not known here (the server never sends them); posting returns 403
    // `price.below_cost` and `pay()` asks the owner PIN then.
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

      {/* scan box: sticky under the header (3.5); z-25 puts it and its results above the sticky footer (z-20) */}
      <section ref={scanBoxRef} className="sticky z-[25] -mx-1 bg-canvas px-1 py-1" style={{ top: 'var(--header-h, 0px)' }}>
        <div className="flex items-center gap-3 rounded-xl border-[3px] border-scan bg-scan-bg px-4 py-2">
          <Search className="size-6 text-scan" />
          <input
            ref={scanRef}
            autoFocus
            value={scan}
            onChange={(e) => { setScan(e.target.value); setHit(0); showScanBox(); }}
            onFocus={showScanBox}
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
          <div className="absolute inset-x-1 top-full z-20 max-h-[calc(100dvh-var(--header-h,0px)-6rem)] overflow-y-auto rounded-xl border border-border bg-surface shadow-xl">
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

      {/* Quick-Pick Grid (شاشة البيع السريع / الأصناف المفضلة) */}
      <section className="rounded-xl border border-border bg-surface p-3 space-y-2">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <span className="text-lg font-extrabold text-primary flex items-center gap-1.5">
              <Zap className="size-5 text-amber-500 fill-amber-500" />
              البيع السريع (الأصناف المفضلة وبدون باركود)
            </span>
            <span className="rounded-full bg-primary/10 px-2.5 py-0.5 text-xs font-bold text-primary">
              {quickPicks.data?.length ?? 0} أصناف
            </span>
            {pos.isOwner && (
              <span className="hidden sm:inline text-xs text-muted font-medium">
                (اضغط رمز 📌 للتثبيت في المفضلة)
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={() => setShowQuickPicks(!showQuickPicks)}
            className="text-sm font-bold text-muted hover:text-primary transition-colors cursor-pointer"
          >
            {showQuickPicks ? 'إخفاء ▲' : 'إظهار ▼'}
          </button>
        </div>

        {showQuickPicks && (
          <div className="grid grid-cols-2 sm:grid-cols-4 md:grid-cols-6 lg:grid-cols-8 gap-2 pt-1">
            {quickPicks.data?.map((item) => {
              const price = state.tier === 'retail'
                ? item.priceRetail
                : state.tier === 'wholesale'
                ? item.priceWholesale
                : item.priceSuperWholesale;
              const colorClasses = [
                'border-teal-500/40 bg-teal-500/5 hover:border-teal-500 text-teal-950 dark:text-teal-100',
                'border-sky-500/40 bg-sky-500/5 hover:border-sky-500 text-sky-950 dark:text-sky-100',
                'border-amber-500/40 bg-amber-500/5 hover:border-amber-500 text-amber-950 dark:text-amber-100',
                'border-emerald-500/40 bg-emerald-500/5 hover:border-emerald-500 text-emerald-950 dark:text-emerald-100',
                'border-indigo-500/40 bg-indigo-500/5 hover:border-indigo-500 text-indigo-950 dark:text-indigo-100',
                'border-rose-500/40 bg-rose-500/5 hover:border-rose-500 text-rose-950 dark:text-rose-100',
                'border-purple-500/40 bg-purple-500/5 hover:border-purple-500 text-purple-950 dark:text-purple-100',
                'border-orange-500/40 bg-orange-500/5 hover:border-orange-500 text-orange-950 dark:text-orange-100',
              ][item.colorIndex % 8];

              return (
                <div
                  key={item.productId}
                  onClick={() => {
                    void pos.addQuickPick(item);
                    focusScan();
                  }}
                  className={cn(
                    'group relative flex flex-col justify-between rounded-xl border-2 p-2.5 cursor-pointer select-none transition-all duration-150 hover:shadow-md active:scale-95 text-start min-h-[76px]',
                    colorClasses
                  )}
                >
                  <div className="flex items-start justify-between gap-1">
                    <span className="text-sm font-black line-clamp-2 leading-snug">
                      {item.name}
                    </span>
                    {pos.isOwner && (
                      <button
                        type="button"
                        title={item.isPinned ? 'إلغاء التثبيت' : 'تثبيت في البيع السريع'}
                        onClick={(e) => {
                          e.stopPropagation();
                          pinMutation.mutate({ productId: item.productId, pinned: !item.isPinned });
                        }}
                        className={cn(
                          'shrink-0 p-0.5 rounded hover:bg-black/10 dark:hover:bg-white/10 transition-colors cursor-pointer',
                          item.isPinned ? 'text-primary' : 'text-muted/60 opacity-0 group-hover:opacity-100'
                        )}
                      >
                        <Pin className={cn('size-3.5', item.isPinned && 'fill-current text-primary')} />
                      </button>
                    )}
                  </div>
                  <div className="mt-1 flex items-baseline justify-between text-xs font-bold">
                    <span className="text-muted/80">{item.unitName}</span>
                    <span className="num font-black text-sm text-ink">{shekel(price)}</span>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      <FeatureTip
        featureId="v160.fractional_sale"
        title="جديد: البيع بالكسور"
        message="يمكنك الآن كتابة كمية كسرية مثل 0.5 أو 0.25 في عمود الكمية أو الضغط على أزرار ½ و¼ السريعة بجانب الوحدات المركبة."
      />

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
                <tr key={l.key} data-pos-line={i} onClick={() => setSelected(i)} style={{ scrollMarginBottom: footerH + 8, scrollMarginTop: 'calc(var(--header-h, 60px) + 90px)' }} className={cn('border-b border-border font-semibold', i === selected ? 'bg-warn-bg' : i % 2 ? 'bg-canvas/60' : '')}>
                  <td className="px-3 py-1.5">{i + 1}</td>
                  <td className="px-3 py-1.5 font-bold">
                    <div>{l.product.name}</div>
                    <div className="flex flex-wrap items-center gap-1.5 mt-0.5">
                      {l.overridden && <span className="text-xs text-warn bg-warn-bg px-1.5 py-0.5 rounded font-bold">(سعر معدّل)</span>}
                      {/* Owner only: a live badge would let a cashier find the cost by trying prices. The cashier's
                          sale is checked when it is posted (403 price.below_cost → owner PIN). */}
                      {pos.isOwner && pos.belowCostLines.includes(i) && (
                        <span className="text-xs text-amber-700 dark:text-amber-300 bg-amber-500/15 px-1.5 py-0.5 rounded font-bold">
                          ⚠️ السعر أقل من التكلفة
                        </span>
                      )}
                    </div>
                  </td>
                  <td className="px-3 py-1.5">
                    {(() => {
                      const hasMilli = l.product.units.some((x) => x.factor === 1000) && l.product.units.some((x) => x.factor === 1);
                      const visibleUnits = hasMilli
                        ? l.product.units.filter((x) => !(x.factor === 1 && x.name === 'جزء'))
                        : l.product.units;
                      return (
                        <select value={l.unitId} onChange={(e) => pos.setUnit(i, Number(e.target.value))} className="rounded-md bg-chip-bg px-2 py-0.5 text-[15px] font-bold text-chip-fg">
                          {visibleUnits.map((x) => {
                            const displayFactor = hasMilli && x.factor >= 1000 ? x.factor / 1000 : x.factor;
                            return <option key={x.id} value={x.id}>{x.name}{displayFactor > 1 ? ` ×${displayFactor}` : ''}</option>;
                          })}
                        </select>
                      );
                    })()}
                  </td>
                  <td className="px-3 py-1.5">
                    <QtyCell value={l.qty} factor={u.factor} onCommit={(v) => pos.setQty(i, v)} onEnter={focusScan} />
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

      {/* totals + buttons: same approved layout, kept on screen (sticky) so paying never needs scrolling */}
      <div ref={footerRef} className="sticky bottom-0 z-20 -mx-1 space-y-3 bg-canvas px-1 pb-3 pt-2 shadow-[0_-12px_16px_-16px_rgb(0_0_0/0.45)] short:space-y-2 short:pb-2 short:pt-1.5">
        {/* day skipped at the gate: selling needs an open day (the server refuses anyway); in the sticky footer so it is always in view */}
        {gate.attention && (
          <SessionBanner attention={gate.attention} businessDate={gate.businessDate} onOpen={gate.reopen} className="static mx-0 mt-0 mb-0 rounded-xl border px-4 py-2 short:py-1.5" />
        )}
      {/* totals (approved template: 1fr / 1.1fr) */}
      <section className="grid grid-cols-[1fr_1.1fr] gap-3 short:gap-2">
        <div className="rounded-xl border border-border bg-surface p-3 text-lg font-semibold short:px-3 short:py-1.5 short:text-base">
          <div className="flex justify-between border-b border-dashed border-border py-1.5 short:py-0.5"><span>عدد الأصناف / القطع</span><span className="num">{state.lines.length} / {pos.pieces}</span></div>
          <div className="flex justify-between border-b border-dashed border-border py-1.5 short:py-0.5"><span>المدفوع</span><span className="num">{money(paidPreview)}</span></div>
          <div className="flex justify-between border-b border-dashed border-border py-1.5 short:py-0.5"><span>المتبقي على الحساب</span><span className={cn('num', remainingPreview > 0 && 'text-danger')}>{money(remainingPreview)}</span></div>
          <div className="flex justify-between py-1.5 short:py-0.5"><span>رصيد العميل الجديد</span><span className={cn('num', prevBalance + remainingPreview > 0 && 'text-danger')}>{shekel(prevBalance + remainingPreview)}</span></div>
        </div>
        <div className="rounded-xl border border-border bg-surface p-3 text-lg font-semibold short:px-3 short:py-1.5 short:text-base">
          <div className="flex justify-between border-b border-dashed border-border py-1.5 short:py-0.5"><span>الإجمالي</span><span className="num">{money(pos.subtotal)}</span></div>
          <div className="flex items-center justify-between py-1"><span>خصم الفاتورة</span><AmountCell label="خصم الفاتورة" value={state.invoiceDiscount} onCommit={(v) => pos.setInvoiceDiscount(v)} className="text-left" /></div>
          <div className="mt-2 flex items-center justify-between rounded-xl bg-bar px-4 py-2.5 text-white short:mt-1 short:py-1">
            <span className="text-xl font-bold">الصافي</span>
            <b className="num text-[34px] font-extrabold short:text-[28px]">{shekel(pos.total)}</b>
          </div>
        </div>
      </section>

      {/* buttons (approved template: 4 columns, pay spans 2; one row of 8 on short screens) */}
      <section className="grid grid-cols-4 gap-2.5 short:grid-cols-8 short:gap-2">
        {[
          { label: 'حفظ وطباعة', key: 'F12', icon: CreditCard, onClick: () => openPay(true), cls: 'col-span-2 border-pay bg-pay text-white text-[22px] short:text-[18px]', kbd: 'bg-white/20 text-white' },
          { label: 'حفظ', key: 'F10', icon: Save, onClick: () => openPay(false), cls: 'border-primary text-primary' },
          { label: 'فاتورة جديدة', key: 'F1', icon: FilePlus2, onClick: () => void newInvoice(), cls: 'border-primary text-primary' },
          { label: 'تعليق', key: 'F8', icon: Pause, onClick: () => void hold() },
          { label: 'المعلقة', key: 'F9', icon: ClipboardList, onClick: () => setModal('held') },
          { label: 'مرتجع', key: 'F6', icon: RotateCcw, onClick: () => setModal('return') },
          { label: 'حذف السطر', key: 'Del', icon: Trash2, onClick: () => state.lines[selected] && pos.removeLine(selected), cls: 'border-danger/40 text-danger' },
        ].map((b) => (
          <button key={b.key} onClick={() => { b.onClick(); }} className={cn('flex flex-col items-center justify-center gap-0.5 rounded-xl border-2 border-border bg-surface px-2 py-3 text-[17px] font-extrabold text-ink hover:brightness-95 short:py-1.5 short:text-[15px]', b.cls)}>
            <span className="flex items-center gap-2"><b.icon className="size-5" /> {b.label}</span>
            <small className={cn('rounded-md bg-canvas px-2 text-[13px] font-bold text-muted', b.kbd)}>{b.key}</small>
          </button>
        ))}
      </section>
      </div>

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

