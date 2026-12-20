import { amountToArabicWords, balanceWords, formatShekel, isCountSummary, summaryLabel } from '@herzallah/shared';
import { dateText, money, TIER_LABELS, timeText } from './format';
import type { ClearingDetail, CountSession, PartyTransferDetail, PurchaseDetail, PurchaseReturnDetail, ReturnDetail, SaleDetail, ShopInfo, Statement, VoucherDetail } from './types';
import { fetchShop } from '@/lib/shop';

/**
 * Printable invoices, matching the approved mockup (.superpowers/.../print.html):
 *  - thermal 80mm (default for retail)
 *  - A4 (default for wholesale / super-wholesale) with letterhead, previous/current balance and amount in words.
 * Printed through a hidden iframe so the POS stays on screen; in Electron the same HTML is printed silently.
 */
export type PrintTemplate = 'thermal' | 'a4';

/** HTML-escapes text placed in a print template (shop name, products, notes…). */
export const esc = (s: string | null | undefined) =>
  (s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const n = (a: number) => formatShekel(a);
/** The shop logo on A4 documents, only when one was uploaded (a data:image URL); nothing at all otherwise. */
const logoHtml = (shop: ShopInfo['shop']) =>
  shop?.logo && /^data:image\/(png|jpe?g|gif|webp|svg\+xml);base64,[A-Za-z0-9+/=]+$/.test(shop.logo) ? `<img class="logo" src="${esc(shop.logo)}" alt="">` : '';

const BASE_CSS = `
  @page { margin: 0; }
  * { box-sizing: border-box; }
  body { margin: 0; direction: rtl; font-family: 'Cairo', Tahoma, Arial, sans-serif; color: #000; background: #fff; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  .c { text-align: center; }
  .num { direction: ltr; unicode-bidi: isolate; font-variant-numeric: tabular-nums; white-space: nowrap; text-align: right; }
  table { width: 100%; border-collapse: collapse; }
  .dev-signature { margin-top: 10px; padding-top: 5px; border-top: 1px solid #cbd5e1; text-align: center; direction: rtl; font-size: 9px; color: #475569; white-space: nowrap; }
`;
const DEVELOPER_SIGNATURE = '<div class="dev-signature">برمجة وتطوير: م. مهند المشهراوي | جوال: <span class="num">0599876261</span></div>';

export function thermalHtml(inv: SaleDetail, shop: ShopInfo['shop'], footer?: string): string {
  const rows = inv.items
    .map((i) => `<tr><td>${esc(i.productName)}${i.factor > 1 ? ` <small>(${esc(i.unitName)})</small>` : ''}</td><td class="num">${i.qty}</td><td class="num">${n(i.unitPrice)}</td><td class="num">${n(i.total)}</td></tr>${i.discount ? `<tr><td colspan="3" style="font-size:11px">خصم</td><td class="num">-${n(i.discount)}</td></tr>` : ''}`)
    .join('');
  const pays = inv.payments.map((p) => `<div class="r"><span>${esc(p.method)}</span><span class="num">${money(p.amount, p.currency)}</span></div>`).join('');
  return `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>فاتورة ${inv.number}</title><style>${BASE_CSS}
    @page { size: 80mm auto; }
    .th { width: 80mm; padding: 4mm 4mm 8mm; font-size: 13px; }
    .dash { border-top: 1.5px dashed #000; margin: 6px 0; }
    .th td, .th th { padding: 2px 3px; text-align: right; vertical-align: top; }
    .th table { table-layout: fixed; }
    .th col.q { width: 14%; } .th col.p { width: 20%; } .th col.t { width: 23%; }
    .th th { font-size: 12px; white-space: nowrap; }
    .th th { border-bottom: 1px solid #000; }
    .r { display: flex; justify-content: space-between; }
    .big { font-size: 22px; font-weight: 800; }
  </style></head><body><div class="th">
    <div class="c" style="font-size:20px;font-weight:800">${esc(shop?.name ?? 'حرز الله')}</div>
    <div class="c" style="font-weight:700">${esc(shop?.subtitle ?? 'عالم النظافة')}</div>
    <div class="c">${esc([shop?.address, shop?.phone].filter(Boolean).join(' — '))}</div>
    <div class="dash"></div>
    <div>فاتورة: <span class="num">${inv.number}${inv.version > 1 ? `/${inv.version}` : ''}</span> &nbsp;&nbsp; <span class="num">${inv.date ? dateText(inv.date) : ''} ${inv.postedAt ? timeText(inv.postedAt) : ''}</span></div>
    <div>الكاشير: ${esc(inv.user)}${inv.customer.isWalkIn ? '' : ` · العميل: ${esc(inv.customer.name)}`}</div>
    <div class="dash"></div>
    <table><colgroup><col><col class="q"><col class="p"><col class="t"></colgroup><tr><th>الصنف</th><th>كمية</th><th>سعر</th><th>مجموع</th></tr>${rows}</table>
    <div class="dash"></div>
    <div class="r"><span>الإجمالي</span><span class="num">${n(inv.subtotal)}</span></div>
    ${inv.invoiceDiscount ? `<div class="r"><span>الخصم</span><span class="num">${n(inv.invoiceDiscount)}</span></div>` : ''}
    <div class="r big"><span>الصافي</span><span class="num">${n(inv.total)} ₪</span></div>
    ${pays}
    ${inv.onAccount > 0 ? `<div class="r"><span>على الحساب</span><span class="num">${n(inv.onAccount)}</span></div>` : ''}
    ${inv.status === 'voided' ? '<div class="c big">— ملغاة —</div>' : ''}
    <div class="dash"></div>
    ${footer ? `<div class="c" style="font-size:12px">${esc(footer)}</div>` : '<div class="c">شكراً لزيارتكم 🌸</div>'}
    ${DEVELOPER_SIGNATURE}
  </div></body></html>`;
}

export function a4Html(inv: SaleDetail, shop: ShopInfo['shop']): string {
  const rows = inv.items
    .map((i, k) => `<tr><td>${k + 1}</td><td>${esc(i.productName)}</td><td>${esc(i.unitName)}${i.factor > 1 ? ` ×${i.factor}` : ''}</td><td class="num">${i.qty}</td><td class="num">${n(i.unitPrice)}</td><td class="num">${n(i.discount)}</td><td class="num">${n(i.total)}</td></tr>`)
    .join('');
  const title = inv.priceTier === 'retail' ? 'فاتورة مبيعات' : `فاتورة مبيعات ${TIER_LABELS[inv.priceTier]}`;
  const showBalance = !inv.customer.isWalkIn;
  return `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>فاتورة ${inv.number}</title><style>${BASE_CSS}
    @page { size: A4; margin: 12mm; }
    .a4 { font-size: 13px; }
    .hdr { display: flex; justify-content: space-between; align-items: center; border-bottom: 3px solid #0f3d5e; padding-bottom: 8px; }
    .hdr h3 { margin: 0; color: #0f3d5e; font-size: 22px; }
    .logo { width: 60px; height: 60px; object-fit: contain; border-radius: 8px; }
    .meta { display: grid; grid-template-columns: 1fr 1fr; gap: 4px 16px; margin: 10px 0; background: #f1f5f9; padding: 8px; border-radius: 6px; }
    th { background: #0f3d5e; color: #fff; padding: 6px; text-align: right; }
    td { border-bottom: 1px solid #ddd; padding: 6px; }
    .bal { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin-top: 10px; }
    .box { border: 1.5px solid #0f3d5e; border-radius: 6px; padding: 8px; }
    .box div { display: flex; justify-content: space-between; padding: 2px 0; }
    .sig { display: flex; justify-content: space-between; margin-top: 26px; }
  </style></head><body><div class="a4">
    <div class="hdr">
      <div><h3>${esc(shop?.name ?? 'حرز الله')} — ${esc(shop?.subtitle ?? 'عالم النظافة')}</h3><div>${esc([shop?.activity, shop?.address, shop?.phone].filter(Boolean).join(' · '))}</div></div>
      ${logoHtml(shop)}
    </div>
    <div class="c" style="font-size:18px;font-weight:800;margin-top:8px">${title}${inv.status === 'voided' ? ' — ملغاة' : ''}</div>
    <div class="meta">
      <div><b>رقم الفاتورة:</b> <span class="num">${inv.number}${inv.version > 1 ? ` (نسخة ${inv.version})` : ''}</span></div><div><b>التاريخ:</b> <span class="num">${inv.date ? dateText(inv.date) : ''}</span></div>
      <div><b>العميل:</b> ${esc(inv.customer.name)}</div><div><b>الهاتف:</b> <span class="num">${esc(inv.customer.phone ?? '—')}</span></div>
    </div>
    <table><tr><th>#</th><th>الصنف</th><th>الوحدة</th><th>الكمية</th><th>السعر</th><th>الخصم</th><th>الإجمالي</th></tr>${rows}</table>
    <div class="bal">
      ${showBalance ? `<div class="box">
        <div><span>الرصيد السابق</span><b class="num">${n(inv.previousBalance)}</b></div>
        <div><span>+ هذه الفاتورة</span><b class="num">${n(inv.total)}</b></div>
        <div><span>− المدفوع</span><b class="num">${n(inv.paid)}</b></div>
        <div style="border-top:1.5px solid #0f3d5e;margin-top:4px;padding-top:4px"><span>الرصيد الحالي</span><b class="num" style="color:#b91c1c">${n(inv.currentBalance)} ₪</b></div>
      </div>` : `<div class="box">${inv.payments.map((p) => `<div><span>${esc(p.method)}</span><b class="num">${money(p.amount, p.currency)}</b></div>`).join('')}</div>`}
      <div class="box">
        <div><span>الإجمالي</span><b class="num">${n(inv.subtotal)}</b></div>
        <div><span>خصم الفاتورة</span><b class="num">${n(inv.invoiceDiscount)}</b></div>
        <div style="font-size:17px"><span>الصافي</span><b class="num">${n(inv.total)} ₪</b></div>
        <div style="font-size:12px">${esc(amountToArabicWords(inv.total))}</div>
      </div>
    </div>
    <div class="sig"><span>توقيع المستلم: ____________</span><span>توقيع المحاسب: ____________</span></div>
    ${DEVELOPER_SIGNATURE}
  </div></body></html>`;
}

const DOC_A4_CSS = `
    @page { size: A4; margin: 12mm; }
    .a4 { font-size: 13px; }
    .hdr { display: flex; justify-content: space-between; align-items: center; border-bottom: 3px solid #0f3d5e; padding-bottom: 8px; }
    .hdr h3 { margin: 0; color: #0f3d5e; font-size: 22px; }
    .meta { display: grid; grid-template-columns: 1fr 1fr; gap: 4px 16px; margin: 10px 0; background: #f1f5f9; padding: 8px; border-radius: 6px; }
    th { background: #0f3d5e; color: #fff; padding: 6px; text-align: right; }
    td { border-bottom: 1px solid #ddd; padding: 6px; }
    .bal { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin-top: 10px; }
    .box { border: 1.5px solid #0f3d5e; border-radius: 6px; padding: 8px; }
    .box div { display: flex; justify-content: space-between; padding: 2px 0; }
    .sig { display: flex; justify-content: space-between; margin-top: 26px; }
    .tag { display: inline-block; border: 1px solid #b45309; color: #b45309; border-radius: 4px; padding: 0 4px; font-size: 11px; }
`;
const letterhead = (shop: ShopInfo['shop']) => `<div class="hdr">
      <div><h3>${esc(shop?.name ?? 'حرز الله')} — ${esc(shop?.subtitle ?? 'عالم النظافة')}</h3><div>${esc([shop?.activity, shop?.address, shop?.phone].filter(Boolean).join(' · '))}</div></div>
    </div>`;

/** A saved purchase invoice exactly as entered: supplier, every line (unit, qty, cost, bonus, expiry), discount, payments. */
export function purchaseHtml(p: PurchaseDetail, shop: ShopInfo['shop']): string {
  const rows = p.items.map((i, k) => `<tr><td>${k + 1}</td><td>${esc(i.productName)}${i.isBonus ? ' <span class="tag">بونص</span>' : ''}</td><td>${esc(i.unitName)}${i.factor > 1 ? ` ×${i.factor}` : ''}</td><td class="num">${i.qty}</td><td class="num">${n(i.unitCost)}</td><td class="num">${n(i.total)}</td><td class="num">${i.expiryDate ? dateText(i.expiryDate) : '—'}</td></tr>`).join('');
  const remaining = p.total - p.paid;
  return `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>فاتورة شراء ${p.number}</title><style>${BASE_CSS}${DOC_A4_CSS}</style></head><body><div class="a4">
    ${letterhead(shop)}
    <div class="c" style="font-size:18px;font-weight:800;margin-top:8px">فاتورة شراء</div>
    <div class="meta">
      <div><b>رقم الفاتورة:</b> <span class="num">${p.number}</span></div><div><b>التاريخ:</b> <span class="num">${dateText(p.date)}</span></div>
      <div><b>المورد:</b> ${esc(p.supplier)}</div><div><b>هاتف المورد:</b> <span class="num">${esc(p.supplierPhone ?? '—')}</span></div>
      <div><b>رقم فاتورة المورد:</b> <span class="num">${esc(p.supplierInvoiceNo ?? '—')}</span></div><div><b>أدخلها:</b> ${esc(p.user)}</div>
    </div>
    <table><tr><th>#</th><th>الصنف</th><th>الوحدة</th><th>الكمية</th><th>سعر الوحدة</th><th>الإجمالي</th><th>الصلاحية</th></tr>${rows}</table>
    <div class="bal">
      <div class="box">
        <div><b>المدفوع</b><b class="num">${n(p.paid)}</b></div>
        ${p.payments.map((x) => `<div><span>${esc(x.method)}${x.reference ? ` (${esc(x.reference)})` : ''}</span><span class="num">${money(x.amount, x.currency as 'ILS')}</span></div>`).join('')}
        <div style="border-top:1.5px solid #0f3d5e;margin-top:4px;padding-top:4px"><span>المتبقي على الحساب</span><b class="num" style="${remaining > 0 ? 'color:#b91c1c' : ''}">${n(remaining)} ₪</b></div>
      </div>
      <div class="box">
        <div><span>الإجمالي</span><b class="num">${n(p.subtotal)}</b></div>
        <div><span>الخصم</span><b class="num">${n(p.discount)}</b></div>
        <div style="font-size:17px"><span>الصافي</span><b class="num">${n(p.total)} ₪</b></div>
        <div style="font-size:12px">${esc(amountToArabicWords(p.total))}</div>
      </div>
    </div>
    ${p.notes ? `<p><b>ملاحظات:</b> ${esc(p.notes)}</p>` : ''}
    ${p.returns.length ? `<p style="font-size:12px">مرتجعات على هذه الفاتورة: ${p.returns.map((r) => `رقم <span class="num">${r.number}</span> (<span class="num">${n(r.total)}</span> ₪)`).join('، ')}</p>` : ''}
    <div class="sig"><span>توقيع المستلم: ____________</span><span>توقيع المورد: ____________</span></div>
    ${DEVELOPER_SIGNATURE}
  </div></body></html>`;
}

/** مرتجع مشتريات: the goods returned to the supplier and how it was settled (refund or account). */
export function purchaseReturnHtml(r: PurchaseReturnDetail, shop: ShopInfo['shop']): string {
  const rows = r.items.map((i, k) => `<tr><td>${k + 1}</td><td>${esc(i.productName)}</td><td>${esc(i.unitName)}${i.factor > 1 ? ` ×${i.factor}` : ''}</td><td class="num">${i.qty}</td><td class="num">${n(i.unitCost)}</td><td class="num">${n(i.total)}</td></tr>`).join('');
  const d = new Date(r.createdAt);
  const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  return `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>مرتجع مشتريات ${r.number}</title><style>${BASE_CSS}${DOC_A4_CSS}</style></head><body><div class="a4">
    ${letterhead(shop)}
    <div class="c" style="font-size:18px;font-weight:800;margin-top:8px">مرتجع مشتريات</div>
    <div class="meta">
      <div><b>رقم المرتجع:</b> <span class="num">${r.number}</span></div><div><b>التاريخ:</b> <span class="num">${dateText(day)} ${timeText(r.createdAt)}</span></div>
      <div><b>المورد:</b> ${esc(r.supplier)}</div><div><b>من فاتورة شراء:</b> ${r.purchaseNumber ? `<span class="num">${r.purchaseNumber}</span>` : 'مرتجع حر'}</div>
    </div>
    <table><tr><th>#</th><th>الصنف</th><th>الوحدة</th><th>الكمية</th><th>سعر الوحدة</th><th>الإجمالي</th></tr>${rows}</table>
    <div class="bal">
      <div class="box"><div><span>طريقة التسوية</span><b>${r.refund.type === 'cash' ? `استرداد نقدي — ${esc(r.refund.method)}` : 'خصم من حساب المورد'}</b></div></div>
      <div class="box">
        <div style="font-size:17px"><span>قيمة المرتجع</span><b class="num">${n(r.total)} ₪</b></div>
        <div style="font-size:12px">${esc(amountToArabicWords(r.total))}</div>
      </div>
    </div>
    ${r.notes ? `<p><b>ملاحظات:</b> ${esc(r.notes)}</p>` : ''}
    <div class="sig"><span>توقيع المورد: ____________</span><span>توقيع المحاسب: ____________</span></div>
    ${DEVELOPER_SIGNATURE}
  </div></body></html>`;
}

/** Prints HTML through a hidden iframe (no new window). Resolves after the print dialog closes. */
export async function printHtml(html: string, options?: { pageSize?: PrintTemplate; printerName?: string; silent?: boolean }): Promise<void> {
  if (window.electronAPI) {
    const pageSize = options?.pageSize ?? (html.includes('size: 80mm') ? 'thermal' : 'a4');
    let printerName = options?.printerName;
    if (!printerName) {
      try {
        const shop = await fetchShop();
        printerName = pageSize === 'thermal' ? shop.printers?.thermal ?? undefined : shop.printers?.a4 ?? undefined;
      } catch { /* printing can still use the Windows default printer */ }
    }
    await window.electronAPI.printHtml({ html, printerName, silent: options?.silent ?? true, pageSize: pageSize === 'thermal' ? '80mm' : 'A4' });
    return;
  }
  return new Promise((resolve) => {
    const frame = document.createElement('iframe');
    frame.setAttribute('aria-hidden', 'true');
    Object.assign(frame.style, { position: 'fixed', width: '0', height: '0', border: '0', insetInlineStart: '-9999px' });
    document.body.appendChild(frame);
    const doc = frame.contentDocument!;
    doc.open();
    doc.write(html);
    doc.close();
    const go = () => {
      frame.contentWindow!.focus();
      frame.contentWindow!.print();
      setTimeout(() => {
        frame.remove();
        resolve();
      }, 500);
    };
    // wait for fonts/layout
    if (doc.readyState === 'complete') setTimeout(go, 150);
    else frame.onload = () => setTimeout(go, 150);
  });
}

/** Saves directly through Electron; browser development keeps the native print-dialog PDF fallback. */
export function savePdf(html: string, defaultFilename: string): Promise<unknown> {
  if (window.electronAPI) return window.electronAPI.savePdf({ html, defaultFilename });
  return printHtml(html, { pageSize: 'a4', silent: false });
}

export function defaultTemplate(inv: SaleDetail): PrintTemplate {
  return inv.priceTier === 'retail' ? 'thermal' : 'a4';
}

export function printInvoice(inv: SaleDetail, shop: ShopInfo['shop'], template: PrintTemplate = defaultTemplate(inv), footer?: string) {
  return printHtml(template === 'thermal' ? thermalHtml(inv, shop, footer) : a4Html(inv, shop), { pageSize: template });
}

// ------------------------------------------------------------------ shared document frames

const THERMAL_CSS = `${BASE_CSS}
  @page { size: 80mm auto; }
  .th { width: 80mm; padding: 4mm 4mm 8mm; font-size: 13px; }
  .dash { border-top: 1.5px dashed #000; margin: 6px 0; }
  .th td, .th th { padding: 2px 3px; text-align: right; vertical-align: top; }
  .th th { border-bottom: 1px solid #000; font-size: 12px; white-space: nowrap; }
  .r { display: flex; justify-content: space-between; }
  .big { font-size: 22px; font-weight: 800; }`;

const A4_CSS = `${BASE_CSS}
  @page { size: A4; margin: 12mm; }
  .a4 { font-size: 13px; }
  .hdr { display: flex; justify-content: space-between; align-items: center; border-bottom: 3px solid #0f3d5e; padding-bottom: 8px; }
  .hdr h3 { margin: 0; color: #0f3d5e; font-size: 22px; }
  .logo { width: 60px; height: 60px; object-fit: contain; border-radius: 8px; }
  .meta { display: grid; grid-template-columns: 1fr 1fr; gap: 4px 16px; margin: 10px 0; background: #f1f5f9; padding: 8px; border-radius: 6px; }
  th { background: #0f3d5e; color: #fff; padding: 6px; text-align: right; }
  td { border-bottom: 1px solid #ddd; padding: 6px; }
  .box { border: 1.5px solid #0f3d5e; border-radius: 6px; padding: 8px; margin-top: 10px; }
  .box div { display: flex; justify-content: space-between; padding: 2px 0; }
  .sig { display: flex; justify-content: space-between; margin-top: 26px; }`;

function thermalFrame(shop: ShopInfo['shop'], title: string, body: string) {
  return `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>${esc(title)}</title><style>${THERMAL_CSS}</style></head><body><div class="th">
    <div class="c" style="font-size:20px;font-weight:800">${esc(shop?.name ?? 'حرز الله')}</div>
    <div class="c" style="font-weight:700">${esc(shop?.subtitle ?? 'عالم النظافة')}</div>
    <div class="c">${esc([shop?.address, shop?.phone].filter(Boolean).join(' — '))}</div>
    <div class="dash"></div>
    <div class="c" style="font-size:16px;font-weight:800">${esc(title)}</div>
    ${body}
    ${DEVELOPER_SIGNATURE}
  </div></body></html>`;
}

export function closeDayHtml(shop: ShopInfo['shop'], date: string, boxes: {
  name: string; currency: Parameters<typeof money>[1]; expected: number; counted: number; variance: number;
}[]) {
  return thermalFrame(shop, 'تقرير إغلاق اليوم', `
    <div class="c num">${dateText(date)}</div><div class="dash"></div>
    ${boxes.map((b) => `<div><b>${esc(b.name)}</b></div>
      <table><tbody>
        <tr><td>المتوقع</td><td class="num">${money(b.expected, b.currency)}</td></tr>
        <tr><td>الفعلي</td><td class="num">${money(b.counted, b.currency)}</td></tr>
        <tr><td>الفرق</td><td class="num">${money(b.variance, b.currency)}</td></tr>
      </tbody></table><div class="dash"></div>`).join('')}`);
}

function a4Frame(shop: ShopInfo['shop'], title: string, body: string, signatures = ['توقيع المستلم', 'توقيع المحاسب']) {
  return `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>${esc(title)}</title><style>${A4_CSS}</style></head><body><div class="a4">
    <div class="hdr">
      <div><h3>${esc(shop?.name ?? 'حرز الله')} — ${esc(shop?.subtitle ?? 'عالم النظافة')}</h3><div>${esc([shop?.activity, shop?.address, shop?.phone].filter(Boolean).join(' · '))}</div></div>
      ${logoHtml(shop)}
    </div>
    <div class="c" style="font-size:18px;font-weight:800;margin-top:8px">${esc(title)}</div>
    ${body}
    ${signatures.length ? `<div class="sig">${signatures.map((s) => `<span>${esc(s)}: ____________</span>`).join('')}</div>` : ''}
    ${DEVELOPER_SIGNATURE}
  </div></body></html>`;
}

export interface PrintableReport {
  title: string;
  from: string;
  to: string;
  columns: { key: string; label: string; type?: string }[];
  rows: Record<string, string | number | null>[];
  summary?: Record<string, number>;
  note?: string;
}

export function reportHtml(report: PrintableReport, shop: ShopInfo['shop']) {
  const cell = (value: string | number | null, type?: string) => {
    if (value === null || value === '') return '—';
    if (type === 'money' && typeof value === 'number') return esc(`${formatShekel(value)} ₪`);
    if (type === 'date' && typeof value === 'string' && /^\d{4}-\d{2}(-\d{2})?$/.test(value)) return esc(value.length === 7 ? value : dateText(value));
    if (type === 'datetime' && typeof value === 'number') return `<span class="num">${new Date(value).toLocaleString('en-GB')}</span>`;
    return esc(String(value));
  };
  const rows = report.rows.map((row) => `<tr>${report.columns.map((c) => `<td class="${['money', 'number', 'qty'].includes(c.type ?? '') ? 'num' : ''}">${cell(row[c.key] ?? null, c.type)}</td>`).join('')}</tr>`).join('');
  const summary = report.summary ? `<div class="box">${Object.entries(report.summary).map(([key, value]) => `<div><span>${esc(summaryLabel(key))}</span><b class="num">${esc(isCountSummary(key) ? String(value) : `${formatShekel(value)} ₪`)}</b></div>`).join('')}</div>` : '';
  return a4Frame(shop, report.title, `<div class="meta"><div><b>من:</b> <span class="num">${dateText(report.from)}</span></div><div><b>إلى:</b> <span class="num">${dateText(report.to)}</span></div></div>
    ${report.note ? `<p>${esc(report.note)}</p>` : ''}<table><thead><tr>${report.columns.map((c) => `<th>${esc(c.label)}</th>`).join('')}</tr></thead><tbody>${rows}</tbody></table>${summary}`, []);
}

const when = (ms: number) => {
  const d = new Date(ms);
  const iso = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  return `${dateText(iso)} ${timeText(ms)}`;
};

// ------------------------------------------------------------------ sales return

export function returnHtml(r: ReturnDetail, shop: ShopInfo['shop'], template: PrintTemplate): string {
  const title = `مستند مرتجع مبيعات رقم ${r.number}`;
  const refund = r.refundType === 'account' ? 'خصم من حساب العميل' : `رُدّ نقداً${r.refundMethod ? ` (${r.refundMethod})` : ''}`;
  if (template === 'thermal') {
    const rows = r.items.map((i) => `<tr><td>${esc(i.productName)}${i.factor > 1 ? ` <small>(${esc(i.unitName)})</small>` : ''}${i.toDamaged ? ' <small>[تالف]</small>' : ''}</td><td class="num">${i.qty}</td><td class="num">${n(i.total)}</td></tr>`).join('');
    return thermalFrame(shop, title, `
      <div class="dash"></div>
      <div>التاريخ: <span class="num">${when(r.createdAt)}</span></div>
      ${r.invoiceNumber ? `<div>عن الفاتورة: <span class="num">${r.invoiceNumber}</span></div>` : ''}
      <div>العميل: ${esc(r.customer.name)} · الكاشير: ${esc(r.user)}</div>
      <div class="dash"></div>
      <table><tr><th>الصنف</th><th>كمية</th><th>القيمة</th></tr>${rows}</table>
      <div class="dash"></div>
      <div class="r big"><span>قيمة المرتجع</span><span class="num">${n(r.total)} ₪</span></div>
      <div>${esc(refund)}</div>
      <div class="dash"></div>
      <div class="c" style="font-size:12px">توقيع المستلم: ____________</div>`);
  }
  const rows = r.items.map((i, k) => `<tr><td>${k + 1}</td><td>${esc(i.productName)}</td><td>${esc(i.unitName)}${i.factor > 1 ? ` ×${i.factor}` : ''}</td><td class="num">${i.qty}</td><td class="num">${n(i.unitPrice)}</td><td class="num">${n(i.total)}</td><td>${i.toDamaged ? 'تالف' : 'للمخزون'}</td></tr>`).join('');
  return a4Frame(shop, title, `
    <div class="meta">
      <div><b>رقم المرتجع:</b> <span class="num">${r.number}</span></div><div><b>التاريخ:</b> <span class="num">${when(r.createdAt)}</span></div>
      <div><b>العميل:</b> ${esc(r.customer.name)}</div><div><b>عن الفاتورة:</b> <span class="num">${r.invoiceNumber ?? '—'}</span></div>
    </div>
    <table><tr><th>#</th><th>الصنف</th><th>الوحدة</th><th>الكمية</th><th>السعر</th><th>القيمة</th><th>الحالة</th></tr>${rows}</table>
    <div class="box">
      <div style="font-size:17px"><span>قيمة المرتجع</span><b class="num">${n(r.total)} ₪</b></div>
      <div><span>طريقة الرد</span><b>${esc(refund)}</b></div>
      <div style="font-size:12px">${esc(amountToArabicWords(r.total))}</div>
    </div>`, ['توقيع العميل', 'توقيع المحاسب']);
}

export function printReturn(r: ReturnDetail, shop: ShopInfo['shop'], template: PrintTemplate) {
  return printHtml(returnHtml(r, shop, template), { pageSize: template });
}

// ------------------------------------------------------------------ vouchers

const docDateTime = (date: string, docAt?: string | null, fallbackMs?: number) => {
  const t = docAt?.trim() || (fallbackMs ? timeText(fallbackMs) : '');
  return t ? `${dateText(date)} الساعة ${t}` : dateText(date);
};

export function voucherHtml(v: VoucherDetail, shop: ShopInfo['shop'], template: PrintTemplate): string {
  const title = `${v.type === 'receipt' ? 'سند قبض' : 'سند صرف'} رقم ${v.number}`;
  const who = v.type === 'receipt' ? 'استلمنا من' : 'صرفنا إلى';
  const paidLabel = v.type === 'receipt' ? 'المقبوض' : 'المدفوع';
  const disc = v.discount ?? 0;
  const settled = v.totalSettled ?? (v.amountIls + disc);
  const lines = v.lines.map((l) => `<div class="r"><span>${esc(l.method)}${l.reference ? ` <small>(${esc(l.reference)})</small>` : ''}</span><span class="num">${money(l.amount, l.currency)}${l.currency !== 'ILS' ? ` = ${n(l.ilsAmount)} ₪` : ''}</span></div>`).join('');
  const balDesc = v.balanceAfter !== null && v.party ? balanceWords(v.party.type, v.balanceAfter) : null;
  const balLabel = v.party?.type === 'supplier' ? 'الرصيد بعد السند' : 'رصيد العميل بعد السند';
  const dt = docDateTime(v.date, v.docAt, v.createdAt);
  if (template === 'thermal') {
    return thermalFrame(shop, title, `
      <div class="dash"></div>
      <div>التاريخ: <span class="num">${esc(dt)}</span></div>
      <div>${who}: <b>${esc(v.party?.name ?? '—')}</b></div>
      <div class="dash"></div>
      ${lines}
      <div class="dash"></div>
      <div class="r big"><span>${paidLabel}</span><span class="num">${n(v.amountIls)} ₪</span></div>
      ${disc > 0 ? `<div class="r"><span>خصم التسوية</span><span class="num">${n(disc)} ₪</span></div><div class="r"><span><b>إجمالي المسدد</b></span><span class="num"><b>${n(settled)} ₪</b></span></div>` : ''}
      <div style="font-size:11px">${esc(amountToArabicWords(settled))}</div>
      ${balDesc ? `<div class="r"><span>${balLabel}</span><span class="num">${n(balDesc.abs)} (${esc(balDesc.short)})</span></div>` : ''}
      ${v.notes ? `<div>البيان: ${esc(v.notes)}</div>` : ''}
      <div class="dash"></div>
      <div class="c" style="font-size:12px">المستلم: ${esc(v.user)} · التوقيع: ________</div>`);
  }
  return a4Frame(shop, title, `
    <div class="meta">
      <div><b>رقم السند:</b> <span class="num">${v.number}</span></div><div><b>التاريخ:</b> <span class="num">${esc(dt)}</span></div>
      <div><b>${who}:</b> ${esc(v.party?.name ?? '—')}</div><div><b>الهاتف:</b> <span class="num">${esc(v.party?.phone ?? '—')}</span></div>
    </div>
    <div class="box">${lines}
      <div style="font-size:17px;border-top:1.5px solid #0f3d5e;margin-top:4px;padding-top:4px"><span>${paidLabel}</span><b class="num">${n(v.amountIls)} ₪</b></div>
      ${disc > 0 ? `<div><span>خصم التسوية</span><b class="num">${n(disc)} ₪</b></div><div style="font-size:16px"><span>إجمالي المسدد</span><b class="num">${n(settled)} ₪</b></div>` : ''}
      <div style="font-size:12px">${esc(amountToArabicWords(settled))}</div>
    </div>
    ${balDesc ? `<div class="box"><div><span>${balLabel} (${esc(balDesc.label)})</span><b class="num">${n(balDesc.abs)} ₪</b></div></div>` : ''}
    ${v.notes ? `<p><b>البيان:</b> ${esc(v.notes)}</p>` : ''}`, [v.type === 'receipt' ? 'توقيع المستلم' : 'توقيع المستفيد', 'توقيع المحاسب']);
}

export function clearingHtml(c: ClearingDetail, shop: ShopInfo['shop'], template: PrintTemplate): string {
  const title = `سند مقاصة رقم ${c.number}`;
  const dt = docDateTime(c.date, c.docAt, c.createdAt);
  const text = `حوّل العميل ${c.customer.name} مبلغ ${n(c.amount)} ₪ مباشرة إلى المورد ${c.supplier.name}${c.reference ? ` (رقم الحوالة ${c.reference})` : ''}، فخُصم من ذمة العميل ومن المستحق للمورد. لم يمر المبلغ بصندوق المحل.`;
  if (template === 'thermal') {
    return thermalFrame(shop, title, `
      <div class="dash"></div>
      <div>التاريخ: <span class="num">${esc(dt)}</span></div>
      <div class="dash"></div>
      <div>${esc(text)}</div>
      <div class="dash"></div>
      <div class="r big"><span>المبلغ</span><span class="num">${n(c.amount)} ₪</span></div>
      <div class="r"><span>رصيد العميل بعد السند</span><span class="num">${n(c.customer.balanceAfter)}</span></div>
      <div class="r"><span>المستحق للمورد بعد السند</span><span class="num">${n(c.supplier.balanceAfter)}</span></div>
      <div class="dash"></div>
      <div class="c" style="font-size:12px">${esc(c.user)} · التوقيع: ________</div>`);
  }
  return a4Frame(shop, title, `
    <div class="meta">
      <div><b>رقم السند:</b> <span class="num">${c.number}</span></div><div><b>التاريخ:</b> <span class="num">${esc(dt)}</span></div>
      <div><b>العميل (المحوِّل):</b> ${esc(c.customer.name)}</div><div><b>المورد (المستفيد):</b> ${esc(c.supplier.name)}</div>
    </div>
    <p style="font-size:14px;line-height:1.9">${esc(text)}</p>
    <div class="box">
      <div style="font-size:17px"><span>المبلغ</span><b class="num">${n(c.amount)} ₪</b></div>
      <div style="font-size:12px">${esc(amountToArabicWords(c.amount))}</div>
    </div>
    <div class="box">
      <div><span>رصيد العميل بعد السند</span><b class="num">${n(c.customer.balanceAfter)} ₪</b></div>
      <div><span>المستحق للمورد بعد السند</span><b class="num">${n(c.supplier.balanceAfter)} ₪</b></div>
    </div>`, ['توقيع العميل', 'توقيع المحاسب']);
}

export function partyTransferHtml(t: PartyTransferDetail, shop: ShopInfo['shop'], template: PrintTemplate): string {
  const title = `سند تحويل رصيد رقم ${t.number}`;
  const dt = docDateTime(t.date, t.docAt, t.createdAt);
  const kindWord = t.partyType === 'customer' ? 'العميل' : 'المورد';
  const invText = t.referenceInvoiceNumber ? ` (مرجع فاتورة رقم ${t.referenceInvoiceNumber})` : '';
  const text = `تم تحويل رصيد بمبلغ ${n(t.amount)} ₪ من حساب ${kindWord} «${t.fromParty.name}» إلى حساب ${kindWord} «${t.toParty.name}»${invText}${t.reference ? ` — مرجع ${t.reference}` : ''}. لا يترتب على هذا السند أي حركة نقدية في الصندوق.`;
  const fromDesc = balanceWords(t.partyType, t.fromParty.balanceAfter);
  const toDesc = balanceWords(t.partyType, t.toParty.balanceAfter);
  if (template === 'thermal') {
    return thermalFrame(shop, title, `
      <div class="dash"></div>
      <div>التاريخ: <span class="num">${esc(dt)}</span></div>
      <div class="dash"></div>
      <div>${esc(text)}</div>
      <div class="dash"></div>
      <div class="r big"><span>المبلغ</span><span class="num">${n(t.amount)} ₪</span></div>
      <div class="r"><span>${esc(t.fromParty.name)} بعد</span><span class="num">${n(fromDesc.abs)} (${esc(fromDesc.short)})</span></div>
      <div class="r"><span>${esc(t.toParty.name)} بعد</span><span class="num">${n(toDesc.abs)} (${esc(toDesc.short)})</span></div>
      ${t.notes ? `<div>ملاحظات: ${esc(t.notes)}</div>` : ''}
      <div class="dash"></div>
      <div class="c" style="font-size:12px">${esc(t.user)} · التوقيع: ________</div>`);
  }
  return a4Frame(shop, title, `
    <div class="meta">
      <div><b>رقم السند:</b> <span class="num">${t.number}</span></div><div><b>التاريخ:</b> <span class="num">${esc(dt)}</span></div>
      <div><b>من ${kindWord}:</b> ${esc(t.fromParty.name)}</div><div><b>إلى ${kindWord}:</b> ${esc(t.toParty.name)}</div>
      ${t.referenceInvoiceNumber ? `<div><b>فاتورة مرجعية:</b> <span class="num">${t.referenceInvoiceNumber}</span></div>` : ''}
      ${t.reference ? `<div><b>المرجع:</b> <span class="num">${esc(t.reference)}</span></div>` : ''}
    </div>
    <p style="font-size:14px;line-height:1.9">${esc(text)}</p>
    <div class="box">
      <div style="font-size:17px"><span>مبلغ التحويل</span><b class="num">${n(t.amount)} ₪</b></div>
      <div style="font-size:12px">${esc(amountToArabicWords(t.amount))}</div>
      <div><span>رصيد ${esc(t.fromParty.name)} بعد السند (${esc(fromDesc.label)})</span><b class="num">${n(fromDesc.abs)} ₪</b></div>
      <div><span>رصيد ${esc(t.toParty.name)} بعد السند (${esc(toDesc.label)})</span><b class="num">${n(toDesc.abs)} ₪</b></div>
    </div>
    ${t.notes ? `<p><b>ملاحظات:</b> ${esc(t.notes)}</p>` : ''}`, [`توقيع ${t.fromParty.name}`, `توقيع ${t.toParty.name}`, 'توقيع المحاسب']);
}

// ------------------------------------------------------------------ account statement (A4)

export function statementHtml(st: Statement, shop: ShopInfo['shop']): string {
  const who = st.partyType === 'customer' ? 'العميل' : 'المورد';
  const openDesc = balanceWords(st.partyType, st.openingBalance);
  const closeDesc = balanceWords(st.partyType, st.closingBalance);
  const rows = st.rows.map((r) => {
    const details = r.itemDetails?.length
      ? `<div style="font-size:10px;color:#475569;margin-top:2px">${esc(r.itemDetails.join(' · '))}</div>`
      : '';
    return `<tr><td class="num">${dateText(r.date)}</td><td>${esc(r.label)}</td><td class="num">${r.docNumber ?? ''}</td><td>${esc(r.description ?? '')}${details}</td><td class="num">${r.debit ? n(r.debit) : ''}</td><td class="num">${r.credit ? n(r.credit) : ''}</td><td class="num"><b>${n(r.balance)}</b></td></tr>`;
  }).join('');
  return a4Frame(shop, `كشف حساب ${who}: ${st.party.name}`, `
    <div class="meta">
      <div><b>الفترة:</b> <span class="num">${st.from ? dateText(st.from) : 'البداية'}</span> — <span class="num">${st.to ? dateText(st.to) : 'اليوم'}</span></div>
      <div><b>تاريخ الطباعة:</b> <span class="num">${when(Date.now())}</span></div>
      <div><b>الرصيد الافتتاحي:</b> <span class="num">${n(openDesc.abs)} ₪</span> (${esc(openDesc.label)})</div>
      <div><b>الرصيد الختامي:</b> <span class="num" style="color:${closeDesc.tone === 'debt' ? '#b91c1c' : '#0f172a'}">${n(closeDesc.abs)} ₪</span> (${esc(closeDesc.label)})</div>
    </div>
    <table style="font-size:12px">
      <tr><th>التاريخ</th><th>المستند</th><th>رقم</th><th>البيان</th><th>عليه (مدين)</th><th>له (دائن)</th><th>الرصيد</th></tr>
      <tr><td colspan="6"><b>رصيد افتتاحي للفترة (${esc(openDesc.label)})</b></td><td class="num"><b>${n(st.openingBalance)}</b></td></tr>
      ${rows}
      <tr style="background:#f1f5f9"><td colspan="4"><b>الإجمالي — ${esc(closeDesc.label)}</b></td><td class="num"><b>${n(st.totalDebit)}</b></td><td class="num"><b>${n(st.totalCredit)}</b></td><td class="num"><b>${n(st.closingBalance)}</b></td></tr>
    </table>
    <p style="font-size:12px"><b>${esc(closeDesc.label)}:</b> ${esc(amountToArabicWords(closeDesc.abs))}</p>`, ['توقيع المحاسب']);
}

export const printDoc = printHtml;

const COUNT_STATUS: Record<string, string> = { uncounted: 'لم يُجرد', matched: 'مطابق', short: 'عجز', surplus: 'زيادة' };
const msDate = (ms: number) => { const d = new Date(ms); return `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`; };

/**
 * Stock count printouts. `sheet` = blank counting sheet (no system quantity: a blind count), `report` = differences
 * report with system / counted / difference (and value for the owner: the lines carry `valueDiff` only for the owner).
 */
export function countHtml(c: CountSession, shop: ShopInfo['shop'], mode: 'sheet' | 'report', filterLabel?: string): string {
  const showValue = c.lines.some((l) => l.valueDiff !== undefined);
  const title = mode === 'sheet' ? 'ورقة جرد' : 'تقرير فروقات الجرد';
  const head = mode === 'sheet'
    ? '<tr><th>#</th><th>الكود</th><th>الصنف</th><th>التصنيف</th><th>الوحدات</th><th style="width:22%">الكمية الفعلية</th><th style="width:14%">ملاحظات</th></tr>'
    : `<tr><th>#</th><th>الكود</th><th>الصنف</th><th>في النظام</th><th>المعدود</th><th>الفرق</th>${showValue ? '<th>قيمة الفرق</th>' : ''}<th>الحالة</th></tr>`;
  const rows = c.lines.map((l, k) => mode === 'sheet'
    ? `<tr><td>${k + 1}</td><td class="num">${esc(l.code)}</td><td>${esc(l.name)}</td><td>${esc(l.category ?? '—')}</td><td>${esc([...l.units].reverse().map((u) => (u.factor > 1 ? `${u.name} (${u.factor})` : u.name)).join(' / '))}</td><td style="border:1px solid #94a3b8"></td><td style="border:1px solid #94a3b8"></td></tr>`
    : `<tr style="${l.status === 'short' ? 'background:#fef2f2' : l.status === 'surplus' ? 'background:#fffbeb' : ''}"><td>${k + 1}</td><td class="num">${esc(l.code)}</td><td>${esc(l.name)}${l.moved ? ' <span class="tag">تحرك أثناء الجرد</span>' : ''}</td><td>${esc(l.systemText)}</td><td>${esc(l.countedText ?? '—')}</td><td>${esc(l.diffText ?? '—')}</td>${showValue ? `<td class="num">${l.valueDiff !== undefined && l.status !== 'uncounted' ? n(l.valueDiff) : '—'}</td>` : ''}<td>${COUNT_STATUS[l.status]}</td></tr>`).join('');
  const s = c.summary;
  const summary = mode === 'report' ? `<div class="bal"><div class="box">
      <div><span>عدد الأصناف</span><b class="num">${s.lines}</b></div><div><span>تم جردها</span><b class="num">${s.counted}</b></div>
      <div><span>لم تُجرد (لن تتغير)</span><b class="num">${s.uncounted}</b></div><div><span>مطابق / عجز / زيادة</span><b class="num">${s.matched} / ${s.short} / ${s.surplus}</b></div>
    </div>${s.netValue !== undefined ? `<div class="box">
      <div><span>قيمة العجز</span><b class="num" style="color:#b91c1c">${n(s.shortValue ?? 0)}</b></div><div><span>قيمة الزيادة</span><b class="num">${n(s.surplusValue ?? 0)}</b></div>
      <div style="font-size:16px"><span>الصافي</span><b class="num">${n(s.netValue)} ₪</b></div></div>` : ''}</div>` : '';
  const state = c.status === 'posted' ? `معتمد${c.adjustmentNumber ? ` — تسوية رقم ${c.adjustmentNumber}` : ''}` : c.status === 'cancelled' ? 'ملغى' : 'مفتوح (لم يُعتمد)';
  return `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>${title} ${c.number}</title><style>${BASE_CSS}${DOC_A4_CSS} td { font-size: 12px; } tr { page-break-inside: avoid; }</style></head><body><div class="a4">
    ${letterhead(shop)}
    <div class="c" style="font-size:18px;font-weight:800;margin-top:8px">${title}</div>
    <div class="meta">
      <div><b>رقم الجرد:</b> <span class="num">${c.number}</span></div><div><b>التاريخ:</b> <span class="num">${msDate(c.createdAt)}</span></div>
      <div><b>النطاق:</b> ${esc(c.title)}${filterLabel ? ` — ${esc(filterLabel)}` : ''}</div><div><b>الحالة:</b> ${esc(state)}</div>
      <div><b>أنشأه:</b> ${esc(c.createdBy ?? '—')}</div><div><b>اعتمده:</b> ${esc(c.approvedBy ?? '—')}</div>
    </div>
    <table>${head}${rows}</table>
    ${summary}
    ${c.notes ? `<p><b>ملاحظات:</b> ${esc(c.notes)}</p>` : ''}
    <div class="sig"><span>${mode === 'sheet' ? 'اسم العادّ' : 'الجارد'}: ____________</span><span>توقيع المالك: ____________</span></div>
    ${DEVELOPER_SIGNATURE}
  </div></body></html>`;
}
