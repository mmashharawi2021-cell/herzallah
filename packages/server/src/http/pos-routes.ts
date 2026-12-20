import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { amount, fractionalQty, isoDate, paymentLine } from './validation';
import type { Db } from '../db/client';
import { getPermissions } from '../services/authz';
import { createPaymentMethod, listExchangeRates } from '../services/cash';
import { BusinessError } from '../services/context';
import { deleteDraft, draftFromInvoice, getCurrentDraft, getDraft, holdDraft, listHeld, postDraft, resumeHeld, saveDraft } from '../services/drafts';
import { listCustomers } from '../services/parties';
import { getReturnDetail, listReturns, postSalesReturn, voidSalesReturn } from '../services/returns';
import { getQuickPicks, toggleQuickPickPin } from '../services/products';
import { findActiveByNumber, getSaleDetail, invoiceReturns, listSales, salesSummary, voidSale } from '../services/sales-admin';
import type { BackupManager } from '../services/backup';
import { deleteInvoice, previewInvoiceDelete, requireOwnerPin } from '../services/doc-delete';
import { exportSaleDocument, exportSalesList } from '../services/excel';
import { getTierNames } from '../services/settings';
import { requireOwner } from './catalog-routes';
import { safetyCopy, shopName, XLSX } from './route-helpers';

const id = z.object({ id: z.coerce.number().int() });
const tier = z.enum(['retail', 'wholesale', 'super_wholesale']);
const draftBody = z.object({
  id: z.number().int().nullable().optional(),
  customerId: z.number().int(),
  priceTier: tier,
  invoiceDiscount: amount.default(0),
  notes: z.string().max(500).nullable().optional(),
  lines: z.array(z.object({
    productId: z.number().int(), unitId: z.number().int(), qty: fractionalQty,
    unitPrice: amount, discount: amount.default(0),
  })).max(500),
});
const payments = z.array(paymentLine).max(10).default([]);
const ownerPin = z.string().min(1).max(12).optional();

export function registerPosRoutes(r: FastifyInstance, db: Db, backupManager?: BackupManager) {
  r.get('/api/settings/permissions', async () => getPermissions(db));
  r.get('/api/exchange-rates', async () => listExchangeRates(db));
  r.get('/api/pos/quick-picks', async () => getQuickPicks(db));
  r.post('/api/pos/quick-picks/pin', async (req) => {
    requireOwner(req);
    const { productId, pinned } = z.object({ productId: z.number().int(), pinned: z.boolean() }).parse(req.body);
    return toggleQuickPickPin(db, productId, pinned);
  });
  r.post('/api/payment-methods', async (req) => {
    const { name } = z.object({ name: z.string().trim().min(1).max(40) }).parse(req.body);
    if (req.user!.role !== 'owner' && !getPermissions(db).cashierCanAddPaymentMethod) {
      throw new BusinessError('إضافة طرق الدفع غير مسموحة للكاشير', 'auth.forbidden');
    }
    return createPaymentMethod(db, { name, userId: req.user!.id });
  });

  r.get('/api/customers', async (req) => listCustomers(db, z.object({
    q: z.string().max(100).optional(), includeInactive: z.enum(['true', 'false']).optional().transform((v) => v === 'true'),
  }).parse(req.query)));

  // ---- drafts (autosave / hold / resume)
  r.get('/api/drafts/current', async (req) => getCurrentDraft(db, req.user!.id));
  r.put('/api/drafts', async (req) => {
    const body = draftBody.parse(req.body);
    return saveDraft(db, { ...body, userId: req.user!.id });
  });
  r.get('/api/drafts/held', async (req) => listHeld(db, req.user!.id));
  r.get('/api/drafts/:id', async (req) => getDraft(db, id.parse(req.params).id, req.user!.id));
  r.post('/api/drafts/:id/hold', async (req) => {
    holdDraft(db, id.parse(req.params).id, req.user!.id, z.object({ label: z.string().max(60).optional() }).parse(req.body ?? {}).label);
    return { ok: true };
  });
  r.post('/api/drafts/:id/resume', async (req) => resumeHeld(db, id.parse(req.params).id, req.user!.id));
  r.delete('/api/drafts/:id', async (req) => {
    deleteDraft(db, id.parse(req.params).id, req.user!.id);
    return { ok: true };
  });
  r.post('/api/drafts/:id/post', async (req) => {
    const body = z.object({ payments, ownerPin, allowNegativeStock: z.boolean().optional() }).parse(req.body ?? {});
    const res = postDraft(db, { draftId: id.parse(req.params).id, userId: req.user!.id, ...body });
    return { ...res, invoice: getSaleDetail(db, res.id) };
  });

  // ---- posted invoices
  const salesFilter = z.object({
    date: isoDate.optional(), from: isoDate.optional(), to: isoDate.optional(), q: z.string().max(60).optional(),
    status: z.enum(['posted', 'voided', 'all']).optional(), paymentStatus: z.enum(['all', 'paid', 'credit']).optional(),
    priceTier: tier.optional(), userId: z.coerce.number().int().positive().optional(),
    limit: z.coerce.number().int().min(1).max(2000).optional(),
  });
  r.get('/api/sales', async (req) => listSales(db, salesFilter.parse(req.query)));
  r.get('/api/sales/summary', async (req) => salesSummary(db, salesFilter.parse(req.query)));
  r.get('/api/sales.xlsx', async (req, reply) => {
    const f = salesFilter.parse(req.query);
    const rows = listSales(db, { ...f, limit: f.limit ?? 2000 });
    const dmy = (d?: string) => (d ? d.split('-').reverse().join('/') : '');
    const title = f.from || f.to ? `المبيعات من ${dmy(f.from) || '—'} إلى ${dmy(f.to) || '—'}` : `مبيعات ${dmy(f.date) || 'اليوم'}`;
    const buf = await exportSalesList(rows, { shopName: shopName(db), title, tierNames: getTierNames(db), summary: salesSummary(db, f) });
    return reply.header('content-type', XLSX).header('content-disposition', 'attachment; filename="sales.xlsx"').send(buf);
  });
  r.get('/api/sales/by-number/:number', async (req) => {
    const { number } = z.object({ number: z.coerce.number().int() }).parse(req.params);
    const inv = findActiveByNumber(db, number);
    if (!inv) throw new BusinessError(`لا توجد فاتورة فعالة بالرقم ${number}`, 'invoice.not_found');
    return getSaleDetail(db, inv.id);
  });
  /** Invoice as Excel: built from SaleDetail (no cost / profit), the same file for owner and cashier. */
  r.get('/api/sales/:id.xlsx', async (req, reply) => {
    const invoiceId = id.parse(req.params).id;
    const detail = getSaleDetail(db, invoiceId);
    const buf = await exportSaleDocument(detail, { shopName: shopName(db), tierNames: getTierNames(db), returns: invoiceReturns(db, invoiceId) });
    return reply.header('content-type', XLSX).header('content-disposition', `attachment; filename="sale-${detail.number}.xlsx"`).send(buf);
  });
  r.get('/api/sales/:id/returns', async (req) => invoiceReturns(db, id.parse(req.params).id));
  r.get('/api/sales/:id', async (req) => getSaleDetail(db, id.parse(req.params).id));
  /** Owner: what a permanent delete would remove (versions, returns). */
  r.get('/api/sales/:id/delete-preview', async (req) => {
    requireOwner(req);
    return previewInvoiceDelete(db, id.parse(req.params).id);
  });
  /** Owner + owner PIN: permanent delete of an invoice (all its versions, and its returns when confirmed). Local safety copy first. */
  r.post('/api/sales/:id/delete', async (req) => {
    requireOwner(req);
    const body = z.object({ ownerPin, includeReturns: z.boolean().optional(), reason: z.string().max(200).optional() }).parse(req.body ?? {});
    const invoiceId = id.parse(req.params).id;
    previewInvoiceDelete(db, invoiceId); // 400 / not found before any backup is taken
    requireOwnerPin(db, body.ownerPin, req.user!.id); // a wrong PIN takes no backup
    const backupError = safetyCopy(backupManager, 'before-invoice-delete');
    return { ...deleteInvoice(db, { invoiceId, userId: req.user!.id, ...body }), backupError };
  });
  r.post('/api/sales/:id/void', async (req) => {
    const body = z.object({ ownerPin, reason: z.string().max(200).optional(), allowNegativeBox: z.boolean().optional() }).parse(req.body ?? {});
    voidSale(db, { invoiceId: id.parse(req.params).id, userId: req.user!.id, ...body });
    return getSaleDetail(db, id.parse(req.params).id);
  });
  /** Owner: load a posted invoice into the POS as an editable draft (reissued with the same number). */
  r.post('/api/sales/:id/edit', async (req) => {
    requireOwner(req);
    return draftFromInvoice(db, id.parse(req.params).id, req.user!.id);
  });

  // ---- returns
  r.post('/api/returns', async (req) => {
    const body = z.object({
      invoiceId: z.number().int().optional(),
      customerId: z.number().int().optional(),
      lines: z.array(z.object({
        invoiceItemId: z.number().int().optional(), productId: z.number().int().optional(), unitId: z.number().int().optional(),
        qty: fractionalQty, unitPrice: amount.optional(), toDamaged: z.boolean().optional(),
      })).min(1).max(200),
      refund: z.discriminatedUnion('type', [
        z.object({ type: z.literal('cash'), methodId: z.number().int(), splitToAccount: z.boolean().optional() }),
        z.object({ type: z.literal('account') }),
      ]),
      ownerPin,
      notes: z.string().max(500).optional(),
      allowNegativeBox: z.boolean().optional(),
    }).parse(req.body);
    const r = postSalesReturn(db, { ...body, userId: req.user!.id });
    return { ...r, detail: getReturnDetail(db, r.id) };
  });
  r.get('/api/returns', async (req) => {
    const { date } = z.object({ date: isoDate }).parse(req.query);
    const [y, m, d] = date.split('-').map(Number) as [number, number, number];
    return listReturns(db, { from: new Date(y, m - 1, d).getTime(), to: new Date(y, m - 1, d + 1).getTime() });
  });
  r.get('/api/returns/:id', async (req) => getReturnDetail(db, id.parse(req.params).id));
  r.post('/api/returns/:id/void', async (req) => {
    requireOwner(req);
    const body = z.object({ reason: z.string().trim().max(200).optional() }).parse(req.body ?? {});
    const v = voidSalesReturn(db, { returnId: id.parse(req.params).id, userId: req.user!.id, ...body });
    return getReturnDetail(db, v.id);
  });
}
