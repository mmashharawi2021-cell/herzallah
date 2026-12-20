import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { assertAgorot, fromQtyMilli, lineTotal, milliLineTotal, milliToBaseQty, toBaseQty, toQtyMilli, type Agorot } from '@herzallah/shared';
import { customers, productUnits, products, salesInvoiceItems, salesInvoices, users, type PriceTier } from '../db/schema';
import { getActiveUser } from './authz';
import type { PaymentInput } from './cash';
import { BusinessError, type DbLike } from './context';
import { listProducts, loadUnit, type ProductRow } from './products';
import { belowCostLines, postSale } from './sales';
import { getSaleDetail, reissueSale } from './sales-admin';

export interface DraftLineInput {
  productId: number;
  unitId: number;
  qty: number;
  unitPrice: Agorot;
  discount?: Agorot;
}

export interface DraftInput {
  customerId: number;
  priceTier: PriceTier;
  lines: DraftLineInput[];
  invoiceDiscount?: Agorot;
  notes?: string | null;
}

export interface DraftView extends DraftInput {
  id: number;
  status: 'draft' | 'held';
  holdLabel: string | null;
  replacesInvoiceId: number | null;
  replacesNumber: number | null;
  updatedAt: number | null;
  /** Product rows for every line (units, prices, stock) so the POS can render and re-price. */
  products: ProductRow[];
  belowCostLineIndices?: number[];
}

/**
 * Below-cost line indices of a saved draft, for the owner's live badge only. A cashier always gets [] — a live
 * flag would let them binary-search the cost by trying prices; their sale is checked when posted (`postSale`).
 */
export function draftBelowCostLines(db: DbLike, invoiceId: number, invoiceDiscount: Agorot, actorId: number): number[] {
  if (getActiveUser(db, actorId).role !== 'owner') return [];
  const items = db.select().from(salesInvoiceItems).where(eq(salesInvoiceItems.invoiceId, invoiceId)).orderBy(salesInvoiceItems.lineNo).all();
  return belowCostLines(db, items, invoiceDiscount);
}

type DraftRow = typeof salesInvoices.$inferSelect;

/**
 * Who may touch a draft / held invoice: the owner reaches every draft; a cashier reaches their own drafts and
 * invoices held by other cashiers (hold on one till, resume on another) — never a draft or held invoice of an owner.
 */
function canAccessDraft(db: DbLike, d: DraftRow, actorId: number): boolean {
  const actor = getActiveUser(db, actorId);
  if (actor.role === 'owner' || d.userId === actorId) return true;
  if (d.status !== 'held') return false;
  const author = db.select({ role: users.role }).from(users).where(eq(users.id, d.userId)).get();
  return author?.role !== 'owner';
}

/** Loads a draft/held invoice the actor may access, in one of `statuses`. */
function loadDraft(db: DbLike, id: number, actorId: number, statuses: string[], notFound = 'المسودة غير موجودة'): DraftRow {
  const d = db.select().from(salesInvoices).where(eq(salesInvoices.id, id)).get();
  if (!d || !statuses.includes(d.status)) throw new BusinessError(notFound, 'draft.not_found');
  if (!canAccessDraft(db, d, actorId)) throw new BusinessError('هذه الفاتورة تخص مستخدماً آخر', 'auth.forbidden');
  return d;
}

function writeItems(db: DbLike, invoiceId: number, lines: DraftLineInput[]) {
  db.delete(salesInvoiceItems).where(eq(salesInvoiceItems.invoiceId, invoiceId)).run();
  let subtotal = 0;
  lines.forEach((l, i) => {
    const unit = loadUnit(db, l.productId, l.unitId);
    assertAgorot(l.unitPrice, 'السعر');
    const isFrac = !Number.isInteger(l.qty);
    if (!isFrac) {
      const gross = lineTotal(l.unitPrice, l.qty);
      const discount = Math.min(Math.max(l.discount ?? 0, 0), gross);
      db.insert(salesInvoiceItems).values({
        invoiceId, lineNo: i + 1, productId: l.productId, unitId: l.unitId, factor: unit.factor, qty: l.qty,
        qtyMilli: null, displayUnitId: null, displayUnitPrice: null,
        baseQty: toBaseQty(l.qty, unit.factor), unitPrice: l.unitPrice, discount, total: gross - discount, cogs: 0,
      }).run();
      subtotal = assertAgorot(subtotal + gross - discount, 'إجمالي الفاتورة');
      return;
    }
    const qtyMilli = toQtyMilli(l.qty);
    const baseQty = milliToBaseQty(qtyMilli, unit.factor);
    const gross = milliLineTotal(l.unitPrice, qtyMilli);
    const lineDisc = Math.min(Math.max(l.discount ?? 0, 0), gross);
    const baseUnit = db.select().from(productUnits).where(and(eq(productUnits.productId, l.productId), eq(productUnits.factor, 1))).get() ?? unit;
    const baseUnitPrice = Math.ceil(gross / baseQty);
    const roundingAdj = baseUnitPrice * baseQty - gross;
    db.insert(salesInvoiceItems).values({
      invoiceId, lineNo: i + 1, productId: l.productId, unitId: baseUnit.id, factor: 1, qty: baseQty,
      qtyMilli, displayUnitId: unit.id, displayUnitPrice: l.unitPrice,
      baseQty, unitPrice: baseUnitPrice, discount: roundingAdj + lineDisc, total: gross - lineDisc, cogs: 0,
    }).run();
    subtotal = assertAgorot(subtotal + gross - lineDisc, 'إجمالي الفاتورة');
  });
  return subtotal;
}

/**
 * Autosave of the open POS invoice (spec §7.4): called on every edit, persists everything in SQLite
 * (WAL + synchronous=FULL) so a generator cut never loses the invoice. Creates the draft if `id` is null.
 */
export function saveDraft(db: DbLike, input: DraftInput & { id?: number | null; userId: number }): { id: number; belowCostLineIndices: number[] } {
  return db.transaction((tx) => {
    if (!tx.select().from(customers).where(eq(customers.id, input.customerId)).get()) throw new BusinessError('العميل غير موجود', 'customer.not_found');
    let id = input.id ?? null;
    if (id) {
      loadDraft(tx, id, input.userId, ['draft']);
    } else {
      id = tx.insert(salesInvoices).values({ status: 'draft', customerId: input.customerId, priceTier: input.priceTier, userId: input.userId, updatedAt: Date.now() })
        .returning({ id: salesInvoices.id }).get().id;
    }
    const subtotal = writeItems(tx, id, input.lines);
    const invoiceDiscount = Math.min(Math.max(input.invoiceDiscount ?? 0, 0), subtotal);
    const total = subtotal - invoiceDiscount;
    // The author stays the draft's user (an owner editing a cashier's draft does not take it over).
    tx.update(salesInvoices).set({
      customerId: input.customerId, priceTier: input.priceTier, subtotal, invoiceDiscount, total, paid: 0, onAccount: total,
      notes: input.notes ?? null, updatedAt: Date.now(),
    }).where(eq(salesInvoices.id, id)).run();
    return { id, belowCostLineIndices: draftBelowCostLines(tx, id, invoiceDiscount, input.userId) };
  });
}

function toView(db: DbLike, inv: typeof salesInvoices.$inferSelect, actorId: number): DraftView {
  const items = db.select().from(salesInvoiceItems).where(eq(salesInvoiceItems.invoiceId, inv.id)).orderBy(salesInvoiceItems.lineNo).all();
  const replaces = inv.replacesInvoiceId ? db.select({ number: salesInvoices.number }).from(salesInvoices).where(eq(salesInvoices.id, inv.replacesInvoiceId)).get() : undefined;
  return {
    id: inv.id, status: inv.status as 'draft' | 'held', holdLabel: inv.holdLabel, customerId: inv.customerId, priceTier: inv.priceTier,
    invoiceDiscount: inv.invoiceDiscount, notes: inv.notes, replacesInvoiceId: inv.replacesInvoiceId, replacesNumber: replaces?.number ?? null,
    updatedAt: inv.updatedAt,
    lines: items.map((i) => {
      if (i.qtyMilli != null && i.displayUnitId != null && i.displayUnitPrice != null) {
        const gross = milliLineTotal(i.displayUnitPrice, i.qtyMilli);
        return { productId: i.productId, unitId: i.displayUnitId, qty: fromQtyMilli(i.qtyMilli), unitPrice: i.displayUnitPrice, discount: Math.max(0, gross - i.total) };
      }
      return { productId: i.productId, unitId: i.unitId, qty: i.qty, unitPrice: i.unitPrice, discount: i.discount };
    }),
    products: items.length ? listProducts(db, { role: 'cashier', ids: [...new Set(items.map((i) => i.productId))] }) : [],
    belowCostLineIndices: draftBelowCostLines(db, inv.id, inv.invoiceDiscount, actorId),
  };
}

/** The user's open draft (restored automatically after a restart / power cut). */
export function getCurrentDraft(db: DbLike, userId: number): DraftView | null {
  const inv = db.select().from(salesInvoices).where(and(eq(salesInvoices.status, 'draft'), eq(salesInvoices.userId, userId)))
    .orderBy(desc(salesInvoices.updatedAt), desc(salesInvoices.id)).get();
  return inv ? toView(db, inv, userId) : null;
}

export function getDraft(db: DbLike, id: number, actorId: number): DraftView {
  return toView(db, loadDraft(db, id, actorId, ['draft', 'held']), actorId);
}

/** Held invoices the actor may resume (a cashier does not see an owner's held invoices). */
export function listHeld(db: DbLike, actorId: number) {
  const isOwner = getActiveUser(db, actorId).role === 'owner';
  return db.all<{ id: number; holdLabel: string | null; customer: string; total: number; lines: number; updatedAt: number; user: string }>(sql`
    SELECT i.id, i.hold_label AS holdLabel, c.name AS customer, i.total, (SELECT COUNT(*) FROM sales_invoice_items WHERE invoice_id = i.id) AS lines,
      i.updated_at AS updatedAt, u.name AS user
    FROM sales_invoices i JOIN customers c ON c.id = i.customer_id JOIN users u ON u.id = i.user_id
    WHERE i.status = 'held' AND (${isOwner ? 1 : 0} = 1 OR u.role <> 'owner') ORDER BY i.updated_at DESC`);
}

export function holdDraft(db: DbLike, id: number, actorId: number, label?: string) {
  loadDraft(db, id, actorId, ['draft']);
  const lines = db.get<{ n: number }>(sql`SELECT COUNT(*) AS n FROM sales_invoice_items WHERE invoice_id = ${id}`).n;
  if (lines === 0) throw new BusinessError('لا يمكن تعليق فاتورة فارغة', 'draft.empty');
  db.update(salesInvoices).set({ status: 'held', holdLabel: label?.trim() || null, updatedAt: Date.now() }).where(eq(salesInvoices.id, id)).run();
}

/** Resumes a held invoice as the user's current draft. The user's current draft must be empty. */
export function resumeHeld(db: DbLike, id: number, userId: number): DraftView {
  return db.transaction((tx) => {
    const current = getCurrentDraft(tx, userId);
    if (current && current.lines.length > 0) throw new BusinessError('علّق الفاتورة الحالية أولاً أو احفظها', 'draft.current_not_empty');
    loadDraft(tx, id, userId, ['held'], 'الفاتورة المعلقة غير موجودة');
    if (current) deleteDraft(tx, current.id, userId);
    tx.update(salesInvoices).set({ status: 'draft', userId, updatedAt: Date.now() }).where(eq(salesInvoices.id, id)).run();
    return getDraft(tx, id, userId);
  });
}

export function deleteDraft(db: DbLike, id: number, actorId: number) {
  loadDraft(db, id, actorId, ['draft', 'held']);
  db.delete(salesInvoices).where(eq(salesInvoices.id, id)).run(); // items cascade
}

/** Owner: open a posted invoice for editing as a draft linked by replaces_invoice_id. */
export function draftFromInvoice(db: DbLike, invoiceId: number, userId: number): DraftView {
  return db.transaction((tx) => {
    const current = getCurrentDraft(tx, userId);
    if (current && current.lines.length > 0) throw new BusinessError('علّق الفاتورة الحالية أولاً أو احفظها', 'draft.current_not_empty');
    if (current) deleteDraft(tx, current.id, userId);
    const inv = getSaleDetail(tx, invoiceId);
    if (inv.status !== 'posted') throw new BusinessError('لا يمكن تعديل فاتورة ملغاة', 'invoice.not_posted');
    if (inv.hasReturns) throw new BusinessError('لا يمكن تعديل فاتورة عليها مرتجع', 'invoice.has_returns');
    const { id } = saveDraft(tx, {
      userId, customerId: inv.customer.id, priceTier: inv.priceTier, invoiceDiscount: inv.invoiceDiscount, notes: inv.notes,
      lines: inv.items.map((i) => ({ productId: i.productId, unitId: i.unitId, qty: i.qty, unitPrice: i.unitPrice, discount: i.discount })),
    });
    tx.update(salesInvoices).set({ replacesInvoiceId: invoiceId }).where(eq(salesInvoices.id, id)).run();
    return getDraft(tx, id, userId);
  });
}

/** Pays and posts the draft (new invoice, or reissue of the invoice it replaces), then removes the draft. */
export function postDraft(
  db: DbLike,
  input: { draftId: number; userId: number; payments?: PaymentInput[]; ownerPin?: string; allowNegativeStock?: boolean },
) {
  return db.transaction((tx) => {
    const d = loadDraft(tx, input.draftId, input.userId, ['draft']);
    const items = tx.select().from(salesInvoiceItems).where(eq(salesInvoiceItems.invoiceId, d.id)).orderBy(salesInvoiceItems.lineNo).all();
    const sale = {
      customerId: d.customerId, priceTier: d.priceTier, invoiceDiscount: d.invoiceDiscount, notes: d.notes ?? undefined,
      lines: items.map((i) => {
      if (i.qtyMilli != null && i.displayUnitId != null && i.displayUnitPrice != null) {
        const gross = milliLineTotal(i.displayUnitPrice, i.qtyMilli);
        return { productId: i.productId, unitId: i.displayUnitId, qty: fromQtyMilli(i.qtyMilli), unitPrice: i.displayUnitPrice, discount: Math.max(0, gross - i.total) };
      }
      return { productId: i.productId, unitId: i.unitId, qty: i.qty, unitPrice: i.unitPrice, discount: i.discount };
    }),
      payments: input.payments, userId: input.userId, ownerPin: input.ownerPin, allowNegativeStock: input.allowNegativeStock,
    };
    if (d.replacesInvoiceId) {
      const original = tx.select({ status: salesInvoices.status, number: salesInvoices.number }).from(salesInvoices).where(eq(salesInvoices.id, d.replacesInvoiceId)).get();
      if (original?.status !== 'posted') {
        throw new BusinessError(
          `الفاتورة رقم ${original?.number ?? ''} أُلغيت أو عُدّلت بعد فتح هذه المسودة للتعديل. احذف المسودة وافتح الفاتورة من جديد من شاشة الفواتير.`,
          'draft.stale_edit',
        );
      }
    }
    tx.delete(salesInvoices).where(eq(salesInvoices.id, d.id)).run();
    return d.replacesInvoiceId ? reissueSale(tx, { ...sale, invoiceId: d.replacesInvoiceId }) : postSale(tx, sale);
  });
}
