import { and, desc, eq, gt, sql } from 'drizzle-orm';
import { auditLog, batches, customers, products, sessionCounts, stockMovements } from '../db/schema';
import { verifyOwnerPin } from './authz';
import { getOpenSession } from './cash';
import { BusinessError, type DbLike } from './context';
import { topUpBatches } from './stock';

/**
 * Permanent deletes (owner, owner PIN). Unlike void / cancel, the documents disappear: their stock movements, ledger rows and
 * cash rows are removed and the running state is rebuilt so that, afterwards,
 *   stock_qty = Σ stock_movements,  Σ batches = max(0, stock_qty),  box = opening + Σ cash_transactions (per session),
 *   customer balance = Σ party_ledger.
 * Everything runs in one transaction and is summarised in audit_log.
 */

interface Removed {
  invoices: number[];
  invoiceNumbers: number[];
  returns: number[];
  receipts: number[];
  cashRows: number;
  ledgerRows: number;
  stockRows: number;
  products: number[];
}

const emptyRemoved = (): Removed => ({ invoices: [], invoiceNumbers: [], returns: [], receipts: [], cashRows: 0, ledgerRows: 0, stockRows: 0, products: [] });

/** The owner PIN is always typed for a permanent delete (through verifyOwnerPin and its throttle). */
export function requireOwnerPin(db: DbLike, pin: string | undefined, actorId: number) {
  if (!pin) throw new BusinessError('أدخل رمز المالك لتأكيد الحذف النهائي', 'auth.pin_required');
  const ownerId = verifyOwnerPin(db, pin, actorId);
  if (!ownerId) throw new BusinessError('رمز المالك غير صحيح', 'auth.wrong_pin');
  return ownerId;
}

const idList = (ids: number[]) => sql.join(ids.map((i) => sql`${i}`), sql`, `);

/**
 * Removes the cash rows of the given documents. Closed days keep their physical count (it was counted by hand); their
 * stored expected amount and variance are recomputed from what is left, so every day stays opening + Σ moves.
 */
function deleteCash(db: DbLike, docs: { docType: string; ids: number[] }[], removed: Removed) {
  const touched = new Map<string, { sessionId: number; methodId: number }>();
  for (const d of docs) {
    if (d.ids.length === 0) continue;
    const rows = db.all<{ sessionId: number; methodId: number }>(sql`
      SELECT DISTINCT session_id AS sessionId, payment_method_id AS methodId FROM cash_transactions
      WHERE doc_type = ${d.docType} AND doc_id IN (${idList(d.ids)})`);
    for (const r of rows) touched.set(`${r.sessionId}:${r.methodId}`, r);
    removed.cashRows += db.run(sql`DELETE FROM cash_transactions WHERE doc_type = ${d.docType} AND doc_id IN (${idList(d.ids)})`).changes;
  }
  for (const { sessionId, methodId } of touched.values()) {
    const s = db.get<{ status: string } | undefined>(sql`SELECT status FROM cash_sessions WHERE id = ${sessionId}`);
    if (s?.status !== 'closed') continue;
    const c = db.select().from(sessionCounts).where(and(eq(sessionCounts.sessionId, sessionId), eq(sessionCounts.paymentMethodId, methodId))).get();
    if (!c) continue;
    const moved = db.get<{ v: number | null }>(sql`
      SELECT SUM(CASE WHEN direction = 'in' THEN foreign_amount ELSE -foreign_amount END) AS v
      FROM cash_transactions WHERE session_id = ${sessionId} AND payment_method_id = ${methodId}`).v ?? 0;
    const expected = c.openingAmount + moved;
    db.update(sessionCounts).set({ expectedAmount: expected, variance: c.countedAmount === null ? null : c.countedAmount - expected })
      .where(eq(sessionCounts.id, c.id)).run();
  }
}

function deleteLedger(db: DbLike, docs: { docType: string; ids: number[] }[], removed: Removed) {
  for (const d of docs) {
    if (d.ids.length === 0) continue;
    removed.ledgerRows += db.run(sql`DELETE FROM party_ledger WHERE party_type = 'customer' AND doc_type = ${d.docType} AND doc_id IN (${idList(d.ids)})`).changes;
  }
}

/**
 * Removes the stock movements of the given documents and rebuilds each product: quantity and value lose exactly what the
 * deleted movements added; batches get back what the sales took and lose what the returns put back (net per batch), and the
 * batches are then trimmed / topped up so they add up to max(0, stock) again.
 */
function deleteStock(
  db: DbLike,
  input: { refs: { refType: string; ids: number[] }[]; batchNet: Map<number, number>; userId: number; refId: number },
  removed: Removed,
) {
  const net = new Map<number, { qty: number; value: number }>();
  for (const r of input.refs) {
    if (r.ids.length === 0) continue;
    const rows = db.all<{ productId: number; qty: number; value: number }>(sql`
      SELECT product_id AS productId, SUM(qty_base) AS qty, SUM(value) AS value FROM stock_movements
      WHERE ref_type = ${r.refType} AND ref_id IN (${idList(r.ids)}) GROUP BY product_id`);
    for (const row of rows) {
      const n = net.get(row.productId) ?? { qty: 0, value: 0 };
      n.qty += row.qty;
      n.value += row.value;
      net.set(row.productId, n);
    }
    removed.stockRows += db.run(sql`DELETE FROM stock_movements WHERE ref_type = ${r.refType} AND ref_id IN (${idList(r.ids)})`).changes;
  }
  // batches: give back what the deleted sales took, take away what the deleted returns put back (never below 0, never above received)
  for (const [batchId, qty] of input.batchNet) {
    if (qty === 0) continue;
    db.run(sql`UPDATE batches SET qty_remaining = MIN(qty_received, MAX(0, qty_remaining + ${qty})) WHERE id = ${batchId}`);
  }
  const productIds = new Set([...net.keys(), ...db.all<{ productId: number }>(sql`
    SELECT DISTINCT product_id AS productId FROM batches WHERE id IN (${input.batchNet.size ? idList([...input.batchNet.keys()]) : sql`NULL`})`).map((r) => r.productId)]);
  for (const productId of productIds) {
    const p = db.select().from(products).where(eq(products.id, productId)).get();
    if (!p) continue;
    const n = net.get(productId) ?? { qty: 0, value: 0 };
    const qty = p.stockQty - n.qty;
    let value = p.stockValue - n.value;
    let residue = 0;
    // no stock ⇒ no value; positive stock never carries a negative value (same rule as wac.ts / removeStockAtValue)
    if ((qty === 0 && value !== 0) || (qty > 0 && value < 0)) {
      residue = value;
      value = 0;
    }
    if (residue !== 0) {
      db.insert(stockMovements).values({
        productId, type: 'cost_variance', refType: 'delete', refId: input.refId, qtyBase: 0, value: -residue, qtyAfter: qty, valueAfter: value, userId: input.userId,
      }).run();
    }
    db.update(products).set({ stockQty: qty, stockValue: value }).where(eq(products.id, productId)).run();
    if (p.trackExpiry) reconcileBatches(db, productId, qty, input.refId);
    removed.products.push(productId);
  }
}

/** Σ batches = max(0, stock): extra units leave the batches with no / latest expiry first; missing units get a no-expiry batch. */
function reconcileBatches(db: DbLike, productId: number, stockQty: number, refId: number) {
  const held = db.get<{ v: number | null }>(sql`SELECT SUM(qty_remaining) AS v FROM batches WHERE product_id = ${productId}`).v ?? 0;
  const target = Math.max(0, stockQty);
  if (held < target) {
    topUpBatches(db, productId, target - held, 'adjustment', refId);
    return;
  }
  let extra = held - target;
  if (extra === 0) return;
  const open = db.select().from(batches).where(and(eq(batches.productId, productId), gt(batches.qtyRemaining, 0)))
    .orderBy(sql`${batches.expiryDate} IS NULL DESC`, desc(batches.expiryDate), desc(batches.id)).all();
  for (const b of open) {
    if (extra === 0) break;
    const take = Math.min(extra, b.qtyRemaining);
    db.update(batches).set({ qtyRemaining: b.qtyRemaining - take }).where(eq(batches.id, b.id)).run();
    extra -= take;
  }
}

/** Every version of an invoice (edits share the number and link through replaces_invoice_id). */
function invoiceChain(db: DbLike, invoiceId: number): number[] {
  const seen = new Set<number>([invoiceId]);
  const queue = [invoiceId];
  while (queue.length) {
    const cur = queue.pop()!;
    const links = db.all<{ id: number }>(sql`
      SELECT id FROM sales_invoices WHERE status IN ('posted', 'voided') AND replaces_invoice_id = ${cur}
      UNION SELECT replaces_invoice_id AS id FROM sales_invoices WHERE id = ${cur} AND replaces_invoice_id IS NOT NULL`);
    for (const l of links) if (!seen.has(l.id)) { seen.add(l.id); queue.push(l.id); }
  }
  return [...seen];
}

/**
 * Deletes invoices (posted / voided / drafts) and the given returns with everything they wrote. Returns of the invoices are
 * included automatically. Survivors that pointed at a deleted invoice (replaces_invoice_id) are unlinked.
 */
function purgeSales(db: DbLike, input: { invoiceIds: number[]; returnIds: number[]; userId: number; refId: number }, removed: Removed) {
  const invoiceIds = [...new Set(input.invoiceIds)];
  const returnIds = new Set(input.returnIds);
  if (invoiceIds.length) {
    for (const r of db.all<{ id: number }>(sql`SELECT id FROM sales_returns WHERE invoice_id IN (${idList(invoiceIds)})`)) returnIds.add(r.id);
  }
  const rets = [...returnIds];
  const batchNet = new Map<number, number>();
  if (invoiceIds.length) {
    // only posted / voided invoices took stock; a void already put it back (its own movements are deleted too)
    for (const a of db.all<{ batchId: number; qty: number; status: string }>(sql`
      SELECT b.batch_id AS batchId, SUM(b.qty_base) AS qty, i.status FROM invoice_item_batches b
      JOIN sales_invoice_items it ON it.id = b.invoice_item_id JOIN sales_invoices i ON i.id = it.invoice_id
      WHERE i.id IN (${idList(invoiceIds)}) AND i.status = 'posted' GROUP BY b.batch_id, i.status`)) {
      batchNet.set(a.batchId, (batchNet.get(a.batchId) ?? 0) + a.qty);
    }
  }
  if (rets.length) {
    for (const a of db.all<{ batchId: number; qty: number }>(sql`
      SELECT b.batch_id AS batchId, SUM(b.qty_base) AS qty FROM return_item_batches b
      JOIN sales_return_items ri ON ri.id = b.return_item_id WHERE ri.return_id IN (${idList(rets)}) AND ri.to_damaged = 0 GROUP BY b.batch_id`)) {
      batchNet.set(a.batchId, (batchNet.get(a.batchId) ?? 0) - a.qty);
    }
  }
  deleteStock(db, { refs: [{ refType: 'sale', ids: invoiceIds }, { refType: 'sale_return', ids: rets }], batchNet, userId: input.userId, refId: input.refId }, removed);
  deleteLedger(db, [
    { docType: 'sale', ids: invoiceIds }, { docType: 'sale_payment', ids: invoiceIds }, { docType: 'sale_void', ids: invoiceIds },
    { docType: 'sale_void_refund', ids: invoiceIds }, { docType: 'sale_return', ids: rets }, { docType: 'return_refund', ids: rets },
  ], removed);
  deleteCash(db, [{ docType: 'sale', ids: invoiceIds }, { docType: 'sale_void', ids: invoiceIds }, { docType: 'sale_return', ids: rets }], removed);
  if (rets.length) db.run(sql`DELETE FROM sales_returns WHERE id IN (${idList(rets)})`);
  if (invoiceIds.length) {
    // open edits (drafts that reissue one of these invoices) go too; survivors are unlinked
    const drafts = db.all<{ id: number }>(sql`SELECT id FROM sales_invoices WHERE status IN ('draft', 'held') AND replaces_invoice_id IN (${idList(invoiceIds)})`).map((r) => r.id);
    const all = [...new Set([...invoiceIds, ...drafts])];
    db.run(sql`UPDATE sales_invoices SET replaces_invoice_id = NULL WHERE replaces_invoice_id IN (${idList(all)}) AND id NOT IN (${idList(all)})`);
    db.run(sql`UPDATE sales_invoices SET replaces_invoice_id = NULL WHERE id IN (${idList(all)})`);
    db.run(sql`DELETE FROM sales_invoices WHERE id IN (${idList(all)})`);
  }
  removed.invoices.push(...invoiceIds);
  removed.returns.push(...rets);
}

// ------------------------------------------------------------------------------------------------- invoice

export interface InvoiceDeletePreview {
  id: number; number: number; versions: number; returns: number; status: string;
}

export function previewInvoiceDelete(db: DbLike, invoiceId: number): InvoiceDeletePreview {
  const inv = db.get<{ id: number; number: number | null; status: string } | undefined>(sql`SELECT id, number, status FROM sales_invoices WHERE id = ${invoiceId}`);
  if (!inv || inv.number === null || !['posted', 'voided'].includes(inv.status)) throw new BusinessError('الفاتورة غير موجودة', 'invoice.not_found');
  const chain = invoiceChain(db, invoiceId);
  const returns = db.get<{ n: number }>(sql`SELECT COUNT(*) AS n FROM sales_returns WHERE invoice_id IN (${idList(chain)})`).n;
  return { id: inv.id, number: inv.number, versions: chain.length, returns, status: inv.status };
}

/**
 * Permanent delete of a sales invoice (every version of it) and its returns. Refused when returns exist unless
 * `includeReturns` confirms them. Owner only, with the owner PIN.
 */
export function deleteInvoice(db: DbLike, input: { invoiceId: number; userId: number; ownerPin?: string; includeReturns?: boolean; reason?: string }) {
  return db.transaction((tx) => {
    const approvedBy = requireOwnerPin(tx, input.ownerPin, input.userId);
    const preview = previewInvoiceDelete(tx, input.invoiceId);
    if (preview.returns > 0 && !input.includeReturns) {
      throw new BusinessError(`على الفاتورة ${preview.number} ${preview.returns} مرتجع. حذفها نهائياً يحذف المرتجعات معها ويعكس أثرها على المخزون والصندوق والذمم.`, 'invoice.has_returns_delete');
    }
    const chain = invoiceChain(tx, input.invoiceId);
    const before = tx.all<{ id: number; number: number; version: number; status: string; customerId: number; total: number; paid: number }>(sql`
      SELECT id, number, version, status, customer_id AS customerId, total, paid FROM sales_invoices WHERE id IN (${idList(chain)}) ORDER BY version`);
    const removed = emptyRemoved();
    removed.invoiceNumbers.push(preview.number);
    purgeSales(tx, { invoiceIds: chain, returnIds: [], userId: input.userId, refId: input.invoiceId }, removed);
    tx.insert(auditLog).values({
      userId: input.userId, approvedByUserId: approvedBy, sessionId: getOpenSession(tx)?.id ?? null, action: 'invoice.delete', entity: 'sales_invoice', entityId: input.invoiceId,
      before: { versions: before, returns: removed.returns }, after: { ...summary(removed), reason: input.reason ?? null },
    }).run();
    return summary(removed);
  });
}

function summary(r: Removed) {
  return {
    invoices: r.invoices.length, invoiceNumbers: r.invoiceNumbers, returns: r.returns.length, receipts: r.receipts.length,
    cashRows: r.cashRows, ledgerRows: r.ledgerRows, stockRows: r.stockRows, products: [...new Set(r.products)].length,
  };
}

// ------------------------------------------------------------------------------------------------- customer

export interface CustomerDeletePreview {
  id: number; name: string; isWalkIn: boolean; deleted: boolean;
  invoices: number; voidedInvoices: number; drafts: number; returns: number; receipts: number; clearings: number;
  balance: number; openingBalance: number;
  /** Nothing at all: the plain delete works. */
  clean: boolean;
}

export function previewCustomerDelete(db: DbLike, customerId: number): CustomerDeletePreview {
  const c = db.get<{ id: number; name: string; isWalkIn: number; deletedAt: number | null; openingBalance: number } | undefined>(sql`
    SELECT id, name, is_walk_in AS isWalkIn, deleted_at AS deletedAt, opening_balance AS openingBalance FROM customers WHERE id = ${customerId}`);
  if (!c) throw new BusinessError('العميل غير موجود', 'customer.not_found');
  const n = db.get<{ invoices: number; voided: number; drafts: number; returns: number; receipts: number; clearings: number; balance: number | null; ledger: number }>(sql`
    SELECT (SELECT COUNT(*) FROM sales_invoices WHERE customer_id = ${customerId} AND status = 'posted') AS invoices,
      (SELECT COUNT(*) FROM sales_invoices WHERE customer_id = ${customerId} AND status = 'voided') AS voided,
      (SELECT COUNT(*) FROM sales_invoices WHERE customer_id = ${customerId} AND status IN ('draft', 'held')) AS drafts,
      (SELECT COUNT(*) FROM sales_returns WHERE customer_id = ${customerId}) AS returns,
      (SELECT COUNT(*) FROM vouchers WHERE party_type = 'customer' AND party_id = ${customerId}) AS receipts,
      (SELECT COUNT(*) FROM clearing_vouchers WHERE customer_id = ${customerId}) AS clearings,
      (SELECT SUM(debit - credit) FROM party_ledger WHERE party_type = 'customer' AND party_id = ${customerId}) AS balance,
      (SELECT COUNT(*) FROM party_ledger WHERE party_type = 'customer' AND party_id = ${customerId} AND (debit <> 0 OR credit <> 0)) AS ledger`);
  const clean = n.invoices + n.voided + n.drafts + n.returns + n.receipts + n.clearings === 0 && n.ledger === 0 && c.openingBalance === 0;
  return {
    id: c.id, name: c.name, isWalkIn: !!c.isWalkIn, deleted: c.deletedAt !== null,
    invoices: n.invoices, voidedInvoices: n.voided, drafts: n.drafts, returns: n.returns, receipts: n.receipts, clearings: n.clearings,
    balance: n.balance ?? 0, openingBalance: c.openingBalance, clean,
  };
}

/**
 * «حذف العميل والاحتفاظ بحركاته»: the customer disappears from every list and cannot buy, while invoices, receipts,
 * reports, stock and boxes stay exactly as they are (old documents still show the name). A non-zero balance needs
 * `confirmBalance` (the UI warns first).
 */
export function archiveCustomer(db: DbLike, input: { customerId: number; userId: number; confirmBalance?: boolean }) {
  return db.transaction((tx) => {
    const p = previewCustomerDelete(tx, input.customerId);
    if (p.isWalkIn) throw new BusinessError('لا يمكن حذف الزبون النقدي', 'customer.walk_in');
    if (p.deleted) throw new BusinessError('العميل محذوف بالفعل', 'customer.deleted');
    if (p.balance !== 0 && !input.confirmBalance) {
      throw new BusinessError(`للعميل «${p.name}» رصيد غير صفري. سيبقى الرصيد في التقارير بعد الحذف؛ أكّد للمتابعة.`, 'customer.has_balance');
    }
    // open drafts / held invoices of this customer cannot be posted any more: remove them (they never moved anything)
    tx.run(sql`DELETE FROM sales_invoices WHERE customer_id = ${input.customerId} AND status IN ('draft', 'held')`);
    tx.update(customers).set({ deletedAt: Date.now(), active: false }).where(eq(customers.id, input.customerId)).run();
    tx.insert(auditLog).values({
      userId: input.userId, sessionId: getOpenSession(tx)?.id ?? null, action: 'customer.archive', entity: 'customer', entityId: input.customerId,
      before: { name: p.name, balance: p.balance, invoices: p.invoices, receipts: p.receipts, returns: p.returns },
    }).run();
    return { ok: true as const };
  });
}

/**
 * «حذف العميل وإزالة جميع حركاته نهائياً»: invoices (every version), returns, receipts (and their voids), ledger rows,
 * cash rows and stock movements of the customer go, stock / batches / boxes are rebuilt, then the customer row itself.
 * Refused while a clearing voucher (customer → supplier) exists: it is part of a supplier account.
 */
export function purgeCustomer(db: DbLike, input: { customerId: number; userId: number; ownerPin?: string }) {
  return db.transaction((tx) => {
    const approvedBy = requireOwnerPin(tx, input.ownerPin, input.userId);
    const p = previewCustomerDelete(tx, input.customerId);
    if (p.isWalkIn) throw new BusinessError('لا يمكن حذف الزبون النقدي', 'customer.walk_in');
    if (p.clearings > 0) {
      throw new BusinessError(
        `لا يمكن حذف حركات العميل «${p.name}» نهائياً لأن عليه ${p.clearings} سند مقاصة مرتبط بحساب مورد. السند يغيّر رصيد المورد أيضاً، فاحذفه أو ألغِه من حساب المورد أولاً، أو اختر «حذف العميل والاحتفاظ بحركاته».`,
        'customer.has_clearing',
      );
    }
    const removed = emptyRemoved();
    const invoiceIds = tx.all<{ id: number; number: number | null }>(sql`SELECT id, number FROM sales_invoices WHERE customer_id = ${input.customerId} ORDER BY id`);
    const returnIds = tx.all<{ id: number }>(sql`SELECT id FROM sales_returns WHERE customer_id = ${input.customerId}`).map((r) => r.id);
    removed.invoiceNumbers.push(...new Set(invoiceIds.flatMap((i) => (i.number === null ? [] : [i.number]))));
    purgeSales(tx, { invoiceIds: invoiceIds.map((i) => i.id), returnIds, userId: input.userId, refId: input.customerId }, removed);

    const receipts = tx.all<{ id: number }>(sql`SELECT id FROM vouchers WHERE party_type = 'customer' AND party_id = ${input.customerId}`).map((r) => r.id);
    deleteCash(tx, [{ docType: 'receipt', ids: receipts }, { docType: 'receipt_void', ids: receipts }], removed);
    if (receipts.length) tx.run(sql`DELETE FROM vouchers WHERE id IN (${idList(receipts)})`);
    removed.receipts.push(...receipts);
    // whatever is left on the account (opening balance, receipt rows, older rows): the account goes with the customer
    removed.ledgerRows += tx.run(sql`DELETE FROM party_ledger WHERE party_type = 'customer' AND party_id = ${input.customerId}`).changes;
    tx.delete(customers).where(eq(customers.id, input.customerId)).run();
    tx.insert(auditLog).values({
      userId: input.userId, approvedByUserId: approvedBy, sessionId: getOpenSession(tx)?.id ?? null, action: 'customer.purge', entity: 'customer', entityId: input.customerId,
      before: { name: p.name, balance: p.balance, invoices: p.invoices, voidedInvoices: p.voidedInvoices, returns: p.returns, receipts: p.receipts },
      after: summary(removed),
    }).run();
    return summary(removed);
  });
}
