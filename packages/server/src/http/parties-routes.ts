import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { amount, isoDate, lineQty, paymentLine, signedAmount } from './validation';
import type { Db } from '../db/client';
import { exportPurchaseDocument, exportStatement } from '../services/excel';
import { settings } from '../db/schema';
import { eq } from 'drizzle-orm';
import { getCreditNoteDetail, postPurchaseCreditNote, postSaleCreditNote, voidCreditNote } from '../services/credit-notes';
import { getClearingDetail, getPartyTransferDetail, getVoucherDetail, postClearing, postPartyTransfer, postReceipt, postSupplierPayment } from '../services/finance';
import { createCustomer, createSupplier, deleteCustomer, deleteSupplier, getCustomer, getStatement, getSupplier, listSuppliers, updateCustomer, updateSupplier } from '../services/parties';
import { updateUnitPrices } from '../services/products';
import { voidClearing, voidPartyTransfer, voidVoucher } from '../services/voids';
import {
  clearPurchaseFormDraft, editPurchase, getPurchaseDetail, getPurchaseFormDraft, getPurchaseReturnDetail, getSuggestedPurchaseDraft, listPurchases, postPurchase, postPurchaseReturn,
  savePurchaseFormDraft, voidPurchase, voidPurchaseReturn,
} from '../services/purchases';
import { requireOwner } from './catalog-routes';
import type { BackupManager } from '../services/backup';
import { BusinessError } from '../services/context';
import { archiveCustomer, previewCustomerDelete, purgeCustomer, requireOwnerPin } from '../services/doc-delete';
import { safetyCopy } from './route-helpers';

const id = z.object({ id: z.coerce.number().int() });
const money = signedAmount;
const date = isoDate;
const payments = z.array(paymentLine).max(10);
// Create: every field the form leaves empty gets its default. Update: only the fields sent change, so a request
// such as { name, active: false } never resets the opening balance, the tier or the credit limit.
const customerFields = {
  name: z.string().trim().min(1).max(100), phone: z.string().max(30).nullable().optional(), address: z.string().max(200).nullable().optional(),
  priceTier: z.enum(['retail', 'wholesale', 'super_wholesale']), creditLimit: amount,
  openingBalance: money, openingDate: date, notes: z.string().max(500).nullable().optional(), active: z.boolean(),
};
const customerBody = z.object({
  ...customerFields, priceTier: customerFields.priceTier.default('retail'), creditLimit: amount.default(0),
  openingBalance: money.default(0), openingDate: date.optional(), active: z.boolean().optional(),
});
const customerPatch = z.object(customerFields).partial();
const supplierFields = {
  name: z.string().trim().min(1).max(100), phone: z.string().max(30).nullable().optional(), address: z.string().max(200).nullable().optional(),
  openingBalance: money, openingDate: date, notes: z.string().max(500).nullable().optional(), active: z.boolean(),
};
const supplierBody = z.object({ ...supplierFields, openingBalance: money.default(0), openingDate: date.optional(), active: z.boolean().optional() });
const supplierPatch = z.object(supplierFields).partial();
const activeBody = z.object({ active: z.boolean() });
const listQuery = z.object({ q: z.string().max(100).optional(), includeInactive: z.enum(['true', 'false']).optional().transform((v) => v === 'true') });
/** Owner only: pay out more than the box holds (the UI asks first). A cashier needs the owner PIN instead. */
const allowNegativeBox = z.boolean().optional();
const period = z.object({ from: date.optional(), to: date.optional(), includeItemDetails: z.enum(['true', 'false']).optional().transform((v) => v === 'true') });
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

export function registerPartiesRoutes(r: FastifyInstance, db: Db, backupManager?: BackupManager) {
  // ---- customers
  r.get('/api/customers/:id', async (req) => getCustomer(db, id.parse(req.params).id));
  r.post('/api/customers', async (req) => {
    requireOwner(req);
    const b = customerBody.parse(req.body);
    return { id: createCustomer(db, { ...b, phone: b.phone ?? undefined, address: b.address ?? undefined, notes: b.notes ?? undefined, userId: req.user!.id }) };
  });
  r.put('/api/customers/:id', async (req) => {
    requireOwner(req);
    updateCustomer(db, id.parse(req.params).id, { ...customerPatch.parse(req.body), userId: req.user!.id });
    return { ok: true };
  });
  /** «تعطيل / إعادة تفعيل»: an inactive customer cannot buy, but receipts for old debts are still accepted. */
  r.post('/api/customers/:id/active', async (req) => {
    requireOwner(req);
    updateCustomer(db, id.parse(req.params).id, { active: activeBody.parse(req.body).active, userId: req.user!.id });
    return { ok: true };
  });
  r.delete('/api/customers/:id', async (req) => {
    requireOwner(req);
    deleteCustomer(db, id.parse(req.params).id, req.user!.id);
    return { ok: true };
  });
  /** Owner: what deleting this customer touches (counts + balance) — picks the plain delete or the two-choice dialog. */
  r.get('/api/customers/:id/delete-preview', async (req) => {
    requireOwner(req);
    return previewCustomerDelete(db, id.parse(req.params).id);
  });
  /** «حذف العميل والاحتفاظ بحركاته»: hidden everywhere, cannot buy; documents and balances untouched. */
  r.post('/api/customers/:id/archive', async (req) => {
    requireOwner(req);
    const body = z.object({ confirmBalance: z.boolean().optional() }).parse(req.body ?? {});
    return archiveCustomer(db, { customerId: id.parse(req.params).id, userId: req.user!.id, ...body });
  });
  /** «حذف العميل وإزالة جميع حركاته نهائياً»: owner PIN, local safety copy first, one transaction. */
  r.post('/api/customers/:id/purge', async (req) => {
    requireOwner(req);
    const body = z.object({ ownerPin: z.string().min(1).max(12).optional(), confirm: z.literal(true) }).parse(req.body ?? {});
    const customerId = id.parse(req.params).id;
    const p = previewCustomerDelete(db, customerId);
    if (p.isWalkIn) throw new BusinessError('لا يمكن حذف الزبون النقدي', 'customer.walk_in');
    if (p.clearings > 0) return purgeCustomer(db, { customerId, userId: req.user!.id, ownerPin: body.ownerPin }); // refused with its message
    requireOwnerPin(db, body.ownerPin, req.user!.id);
    const backupError = safetyCopy(backupManager, 'before-customer-delete');
    return { ...purgeCustomer(db, { customerId, userId: req.user!.id, ownerPin: body.ownerPin }), backupError };
  });
  r.get('/api/customers/:id/statement', async (req) => getStatement(db, 'customer', id.parse(req.params).id, { ...period.parse(req.query), role: req.user!.role }));
  r.get('/api/customers/:id/statement.xlsx', async (req, reply) => {
    const buf = await exportStatement(getStatement(db, 'customer', id.parse(req.params).id, { ...period.parse(req.query), role: req.user!.role }));
    return reply.header('content-type', XLSX).send(buf);
  });

  // ---- suppliers (owner)
  r.get('/api/suppliers', async (req) => {
    requireOwner(req);
    return listSuppliers(db, listQuery.parse(req.query));
  });
  r.get('/api/suppliers/:id', async (req) => {
    requireOwner(req);
    return getSupplier(db, id.parse(req.params).id);
  });
  r.post('/api/suppliers', async (req) => {
    requireOwner(req);
    const b = supplierBody.parse(req.body);
    return { id: createSupplier(db, { ...b, phone: b.phone ?? undefined, address: b.address ?? undefined, notes: b.notes ?? undefined, userId: req.user!.id }) };
  });
  r.put('/api/suppliers/:id', async (req) => {
    requireOwner(req);
    updateSupplier(db, id.parse(req.params).id, { ...supplierPatch.parse(req.body), userId: req.user!.id });
    return { ok: true };
  });
  r.post('/api/suppliers/:id/active', async (req) => {
    requireOwner(req);
    updateSupplier(db, id.parse(req.params).id, { active: activeBody.parse(req.body).active, userId: req.user!.id });
    return { ok: true };
  });
  r.delete('/api/suppliers/:id', async (req) => {
    requireOwner(req);
    deleteSupplier(db, id.parse(req.params).id, req.user!.id);
    return { ok: true };
  });
  r.get('/api/suppliers/:id/statement', async (req) => {
    requireOwner(req);
    return getStatement(db, 'supplier', id.parse(req.params).id, { ...period.parse(req.query), role: req.user!.role });
  });
  r.get('/api/suppliers/:id/statement.xlsx', async (req, reply) => {
    requireOwner(req);
    const buf = await exportStatement(getStatement(db, 'supplier', id.parse(req.params).id, { ...period.parse(req.query), role: req.user!.role }));
    return reply.header('content-type', XLSX).send(buf);
  });

  // ---- vouchers
  const docAt = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional();
  /** سند قبض — owner and cashier. */
  r.post('/api/vouchers/receipt', async (req) => {
    const b = z.object({ customerId: z.number().int(), payments: payments.min(1), discount: money.min(0).optional(), docAt, notes: z.string().max(500).optional(), ownerPin: z.string().min(1).max(12).optional() }).parse(req.body);
    const v = postReceipt(db, { ...b, userId: req.user!.id });
    return getVoucherDetail(db, v.id);
  });
  /** سند صرف لمورد — owner. */
  r.post('/api/vouchers/payment', async (req) => {
    requireOwner(req);
    const b = z.object({ supplierId: z.number().int(), payments: payments.min(1), discount: money.min(0).optional(), docAt, notes: z.string().max(500).optional(), allowNegativeBox }).parse(req.body);
    const v = postSupplierPayment(db, { ...b, userId: req.user!.id });
    return getVoucherDetail(db, v.id);
  });
  // a cashier opens receipts (customer side) only: supplier payments and clearings show supplier balances (invariant 10)
  r.get('/api/vouchers/:id', async (req) => getVoucherDetail(db, id.parse(req.params).id, req.user!.role));
  /** سند مقاصة (customer → supplier, no shop box) — owner. */
  r.post('/api/vouchers/clearing', async (req) => {
    requireOwner(req);
    const b = z.object({
      customerId: z.number().int(), supplierId: z.number().int(), amount: money.positive(), reference: z.string().max(60).optional(),
      date: date.optional(), docAt, notes: z.string().max(500).optional(), ownerPin: z.string().min(1).max(12).optional(), backdateReason: z.string().max(200).optional(),
    }).parse(req.body);
    const c = postClearing(db, { ...b, userId: req.user!.id });
    return getClearingDetail(db, c.id);
  });
  r.get('/api/vouchers/clearing/:id', async (req) => {
    requireOwner(req);
    return getClearingDetail(db, id.parse(req.params).id);
  });
  /** سند تحويل رصيد بين حسابين (عميل ↔ عميل أو مورد ↔ مورد) — owner + PIN. */
  r.post('/api/party-transfers', async (req) => {
    requireOwner(req);
    const b = z.object({
      partyType: z.enum(['customer', 'supplier']),
      fromPartyId: z.number().int(),
      toPartyId: z.number().int(),
      amount: money.positive(),
      date: date.optional(),
      docAt,
      referenceInvoiceId: z.number().int().optional(),
      reference: z.string().max(60).optional(),
      notes: z.string().max(500).optional(),
      ownerPin: z.string().min(1).max(12).optional(),
      backdateReason: z.string().max(200).optional(),
    }).parse(req.body);
    const res = postPartyTransfer(db, { ...b, userId: req.user!.id });
    return { ...getPartyTransferDetail(db, res.id), creditLimitExceeded: res.creditLimitExceeded };
  });
  r.get('/api/party-transfers/:id', async (req) => {
    requireOwner(req);
    return getPartyTransferDetail(db, id.parse(req.params).id);
  });
  r.post('/api/party-transfers/:id/void', async (req) => {
    requireOwner(req);
    const t = voidPartyTransfer(db, { transferId: id.parse(req.params).id, userId: req.user!.id, ...reason.parse(req.body ?? {}) });
    return getPartyTransferDetail(db, t.id);
  });

  // ---- post-invoice discounts (credit_notes, owner-only, Decision D4)
  r.post('/api/credit-notes/sale', async (req) => {
    requireOwner(req);
    const b = z.object({ invoiceId: z.number().int(), amount: money.positive(), docAt, reason: z.string().trim().max(300).optional() }).parse(req.body);
    const cn = postSaleCreditNote(db, { ...b, userId: req.user!.id });
    return getCreditNoteDetail(db, cn.id);
  });
  r.post('/api/credit-notes/purchase', async (req) => {
    requireOwner(req);
    const b = z.object({ purchaseId: z.number().int(), amount: money.positive(), docAt, reason: z.string().trim().max(300).optional() }).parse(req.body);
    const cn = postPurchaseCreditNote(db, { ...b, userId: req.user!.id });
    return getCreditNoteDetail(db, cn.id);
  });
  r.get('/api/credit-notes/:id', async (req) => {
    requireOwner(req);
    return getCreditNoteDetail(db, id.parse(req.params).id);
  });
  r.post('/api/credit-notes/:id/void', async (req) => {
    requireOwner(req);
    const cn = voidCreditNote(db, { id: id.parse(req.params).id, userId: req.user!.id, ...reason.parse(req.body ?? {}) });
    return getCreditNoteDetail(db, cn.id);
  });

  // ---- cancelling (owner): reversing entries in today's day, the document stays with status 'voided'
  const reason = z.object({ reason: z.string().trim().max(200).optional() });
  r.post('/api/vouchers/:id/void', async (req) => {
    requireOwner(req);
    const body = reason.extend({ allowNegativeBox }).parse(req.body ?? {});
    const v = voidVoucher(db, { voucherId: id.parse(req.params).id, userId: req.user!.id, ...body });
    return getVoucherDetail(db, v.id);
  });
  r.post('/api/vouchers/clearing/:id/void', async (req) => {
    requireOwner(req);
    const c = voidClearing(db, { clearingId: id.parse(req.params).id, userId: req.user!.id, ...reason.parse(req.body ?? {}) });
    return getClearingDetail(db, c.id);
  });

  // ---- purchases (owner)
  r.get('/api/purchases', async (req) => {
    requireOwner(req);
    return listPurchases(db, z.object({ supplierId: z.coerce.number().int().optional(), from: date.optional(), to: date.optional() }).parse(req.query));
  });
  r.get('/api/purchases/suggested-draft/:supplierId', async (req) => {
    requireOwner(req);
    const { supplierId } = z.object({ supplierId: z.coerce.number().int() }).parse(req.params);
    return getSuggestedPurchaseDraft(db, supplierId);
  });
  // purchase documents as Excel (owner): every line as entered
  const shopName = () => ((db.select().from(settings).where(eq(settings.key, 'shop')).get()?.value as { name?: string } | undefined)?.name ?? 'حرز الله');
  r.get('/api/purchases/:id.xlsx', async (req, reply) => {
    requireOwner(req);
    const detail = getPurchaseDetail(db, id.parse(req.params).id);
    const buf = await exportPurchaseDocument({ kind: 'purchase', detail }, shopName());
    return reply.header('content-type', XLSX).header('content-disposition', `attachment; filename="purchase-${detail.number}.xlsx"`).send(buf);
  });
  r.get('/api/purchase-returns/:id', async (req) => {
    requireOwner(req);
    return getPurchaseReturnDetail(db, id.parse(req.params).id);
  });
  r.get('/api/purchase-returns/:id.xlsx', async (req, reply) => {
    requireOwner(req);
    const detail = getPurchaseReturnDetail(db, id.parse(req.params).id);
    const buf = await exportPurchaseDocument({ kind: 'purchase_return', detail }, shopName());
    return reply.header('content-type', XLSX).header('content-disposition', `attachment; filename="purchase-return-${detail.number}.xlsx"`).send(buf);
  });
  r.get('/api/purchases/:id', async (req) => {
    requireOwner(req);
    return getPurchaseDetail(db, id.parse(req.params).id);
  });
  r.post('/api/purchases', async (req) => {
    requireOwner(req);
    const b = z.object({
      supplierId: z.number().int(), supplierInvoiceNo: z.string().max(40).optional(), date: date.optional(), discount: money.min(0).default(0),
      notes: z.string().max(500).optional(), payments: payments.default([]), allowNegativeBox,
      ownerPin: z.string().min(1).max(12).optional(), backdateReason: z.string().max(200).optional(),
      lines: z.array(z.object({ productId: z.number().int(), unitId: z.number().int(), qty: z.number().positive().max(1_000_000), unitCost: money.min(0), isBonus: z.boolean().optional(), expiryDate: date.nullable().optional() })).min(1).max(500),
    }).parse(req.body);
    const res = postPurchase(db, { ...b, userId: req.user!.id });
    clearPurchaseFormDraft(db, req.user!.id); // the typed invoice is now a posted document
    return { ...res, purchase: getPurchaseDetail(db, res.id) };
  });
  r.post('/api/purchases/:id/void', async (req) => {
    requireOwner(req);
    const b = reason.parse(req.body ?? {});
    const v = voidPurchase(db, { purchaseId: id.parse(req.params).id, userId: req.user!.id, ...b });
    return getPurchaseDetail(db, v.id);
  });
  r.post('/api/purchases/:id/edit', async (req) => {
    requireOwner(req);
    const b = z.object({
      supplierId: z.number().int(), supplierInvoiceNo: z.string().max(40).optional(), date: date.optional(), discount: money.min(0).default(0),
      notes: z.string().max(500).optional(), payments: payments.default([]), allowNegativeBox,
      ownerPin: z.string().min(1).max(12).optional(), backdateReason: z.string().max(200).optional(), reason: z.string().trim().max(200).optional(),
      lines: z.array(z.object({ productId: z.number().int(), unitId: z.number().int(), qty: z.number().positive().max(1_000_000), unitCost: money.min(0), isBonus: z.boolean().optional(), expiryDate: date.nullable().optional() })).min(1).max(500),
    }).parse(req.body);
    const res = editPurchase(db, { ...b, purchaseId: id.parse(req.params).id, userId: req.user!.id });
    return { ...res, purchase: getPurchaseDetail(db, res.id) };
  });
  // Unsaved purchase form, autosaved while typing (crash safety, like the POS drafts).
  r.get('/api/purchases/draft', async (req) => {
    requireOwner(req);
    return getPurchaseFormDraft(db, req.user!.id);
  });
  r.put('/api/purchases/draft', async (req) => {
    requireOwner(req);
    const text = (max: number) => z.string().max(max);
    const d = z.object({
      supplierId: text(20), invoiceNo: text(40), date: text(10), discount: text(20),
      lines: z.array(z.object({
        productId: z.number().int(), unitId: z.number().int(), qty: text(20), cost: text(20), isBonus: z.boolean(), expiry: text(10),
      })).max(500),
    }).parse(req.body);
    savePurchaseFormDraft(db, req.user!.id, d);
    return { ok: true };
  });
  r.delete('/api/purchases/draft', async (req) => {
    requireOwner(req);
    clearPurchaseFormDraft(db, req.user!.id);
    return { ok: true };
  });
  r.post('/api/purchase-returns', async (req) => {
    requireOwner(req);
    const b = z.object({
      purchaseId: z.number().int().optional(), supplierId: z.number().int(), notes: z.string().max(500).optional(),
      lines: z.array(z.object({ purchaseItemId: z.number().int().optional(), productId: z.number().int().optional(), unitId: z.number().int().optional(), qty: lineQty, unitCost: amount.optional() })).min(1).max(500),
      refund: z.discriminatedUnion('type', [z.object({ type: z.literal('account') }), z.object({ type: z.literal('cash'), methodId: z.number().int() })]),
    }).parse(req.body);
    const posted = postPurchaseReturn(db, { ...b, userId: req.user!.id });
    return { ...posted, detail: getPurchaseReturnDetail(db, posted.id) };
  });
  r.post('/api/purchase-returns/:id/void', async (req) => {
    requireOwner(req);
    const b = reason.extend({ allowNegativeBox }).parse(req.body ?? {});
    const v = voidPurchaseReturn(db, { returnId: id.parse(req.params).id, userId: req.user!.id, ...b });
    return getPurchaseReturnDetail(db, v.id);
  });
  r.patch('/api/products/:id/prices', async (req) => {
    requireOwner(req);
    const { units } = z.object({ units: z.array(z.object({ id: z.number().int(), priceRetail: money.min(0), priceWholesale: money.min(0), priceSuperWholesale: money.min(0) })).min(1) }).parse(req.body);
    updateUnitPrices(db, id.parse(req.params).id, units, req.user!.id);
    return { ok: true };
  });
}

