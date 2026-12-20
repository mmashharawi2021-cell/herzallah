import { balanceWords, matchesAll, normalizeArabic, type Agorot } from '@herzallah/shared';
import { eq, sql } from 'drizzle-orm';
import { auditLog, customers, suppliers, type PriceTier } from '../db/schema';
import { BusinessError, today, type DbLike } from './context';
import { postLedger } from './ledger';
import { nextNumber } from './sequences';

export function createCustomer(
  db: DbLike,
  input: {
    name: string; phone?: string; address?: string; priceTier?: PriceTier; creditLimit?: Agorot;
    openingBalance?: Agorot; openingDate?: string; isWalkIn?: boolean; notes?: string; userId: number;
  },
): number {
  return db.transaction((tx) => {
    const code = `C${String(nextNumber(tx, 'customer')).padStart(4, '0')}`;
    const openingDate = input.openingDate ?? today();
    const id = tx
      .insert(customers)
      .values({
        code, name: input.name, nameNormalized: normalizeArabic(input.name), phone: input.phone ?? null,
        address: input.address ?? null, priceTier: input.priceTier ?? 'retail', creditLimit: input.creditLimit ?? 0,
        openingBalance: input.openingBalance ?? 0, openingDate, isWalkIn: input.isWalkIn ?? false, notes: input.notes ?? null,
      })
      .returning({ id: customers.id })
      .get().id;
    const ob = input.openingBalance ?? 0;
    postLedger(tx, {
      partyType: 'customer', partyId: id, date: openingDate, docType: 'opening', docId: null,
      debit: ob > 0 ? ob : 0, credit: ob < 0 ? -ob : 0, description: 'رصيد افتتاحي', userId: input.userId,
    });
    return id;
  });
}

export function createSupplier(
  db: DbLike,
  input: { name: string; phone?: string; address?: string; openingBalance?: Agorot; openingDate?: string; notes?: string; userId: number },
): number {
  return db.transaction((tx) => {
    const openingDate = input.openingDate ?? today();
    const id = tx
      .insert(suppliers)
      .values({
        name: input.name, nameNormalized: normalizeArabic(input.name), phone: input.phone ?? null, address: input.address ?? null,
        openingBalance: input.openingBalance ?? 0, openingDate, notes: input.notes ?? null,
      })
      .returning({ id: suppliers.id })
      .get().id;
    const ob = input.openingBalance ?? 0; // positive = shop owes supplier = credit
    postLedger(tx, {
      partyType: 'supplier', partyId: id, date: openingDate, docType: 'opening', docId: null,
      credit: ob > 0 ? ob : 0, debit: ob < 0 ? -ob : 0, description: 'رصيد افتتاحي', userId: input.userId,
    });
    return id;
  });
}

/** Customers with current balance, searchable (tokenized) by name / code / phone. */
export function listCustomers(db: DbLike, opts: { q?: string; includeInactive?: boolean } = {}) {
  const rows = db.all<{ id: number; code: string; name: string; nameNormalized: string; phone: string | null; priceTier: PriceTier; creditLimit: number; isWalkIn: number; active: number; balance: number }>(sql`
    SELECT c.id, c.code, c.name, c.name_normalized AS nameNormalized, c.phone, c.price_tier AS priceTier, c.credit_limit AS creditLimit,
      c.is_walk_in AS isWalkIn, c.active,
      COALESCE((SELECT SUM(debit - credit) FROM party_ledger l WHERE l.party_type = 'customer' AND l.party_id = c.id), 0) AS balance
    FROM customers c WHERE c.deleted_at IS NULL ORDER BY c.is_walk_in DESC, c.name`);
  const q = opts.q?.trim();
  return rows
    .filter((r) => opts.includeInactive || r.active)
    .filter((r) => !q || matchesAll(`${r.nameNormalized} ${r.code.toLowerCase()} ${r.phone ?? ''}`, q))
    .map(({ nameNormalized: _, ...r }) => ({ ...r, isWalkIn: !!r.isWalkIn, active: !!r.active }));
}

// ---------------------------------------------------------------- edit

function setOpeningLedger(db: DbLike, partyType: 'customer' | 'supplier', partyId: number, amount: Agorot, date: string, userId: number) {
  db.run(sql`DELETE FROM party_ledger WHERE party_type = ${partyType} AND party_id = ${partyId} AND doc_type = 'opening'`);
  // customer: positive = owes the shop (debit); supplier: positive = shop owes (credit)
  const owesShop = partyType === 'customer' ? amount : -amount;
  postLedger(db, {
    partyType, partyId, date, docType: 'opening', docId: null,
    debit: owesShop > 0 ? owesShop : 0, credit: owesShop < 0 ? -owesShop : 0, description: 'رصيد افتتاحي', userId,
  });
}

/** Only the fields given change: a partial update (e.g. { active: false }) keeps balance, tier, limit and contact data. */
export function updateCustomer(
  db: DbLike,
  id: number,
  input: { name?: string; phone?: string | null; address?: string | null; priceTier?: PriceTier; creditLimit?: Agorot; openingBalance?: Agorot; openingDate?: string; notes?: string | null; active?: boolean; userId: number },
) {
  db.transaction((tx) => {
    const c = tx.select().from(customers).where(eq(customers.id, id)).get();
    if (!c) throw new BusinessError('العميل غير موجود', 'customer.not_found');
    if (c.deletedAt !== null) throw new BusinessError(`العميل «${c.name}» محذوف ولا يمكن تعديله`, 'customer.deleted');
    const creditLimit = input.creditLimit ?? c.creditLimit;
    const openingBalance = input.openingBalance ?? c.openingBalance;
    if (c.isWalkIn && (creditLimit > 0 || openingBalance !== 0)) throw new BusinessError('الزبون النقدي لا يملك حساباً آجلاً', 'customer.walk_in');
    if (c.isWalkIn && input.active === false) throw new BusinessError('لا يمكن تعطيل الزبون النقدي', 'customer.walk_in');
    const openingDate = input.openingDate ?? c.openingDate ?? today();
    const name = input.name?.trim() || c.name;
    tx.update(customers).set({
      name, nameNormalized: normalizeArabic(name),
      ...(input.phone !== undefined ? { phone: input.phone || null } : {}),
      ...(input.address !== undefined ? { address: input.address || null } : {}),
      ...(input.notes !== undefined ? { notes: input.notes || null } : {}),
      priceTier: input.priceTier ?? c.priceTier, creditLimit, openingBalance, openingDate,
      ...(input.active !== undefined ? { active: input.active } : {}),
    }).where(eq(customers.id, id)).run();
    if (openingBalance !== c.openingBalance || openingDate !== c.openingDate) setOpeningLedger(tx, 'customer', id, openingBalance, openingDate, input.userId);
    if (input.active !== undefined && input.active !== c.active) {
      tx.insert(auditLog).values({ userId: input.userId, action: input.active ? 'customer.activate' : 'customer.deactivate', entity: 'customer', entityId: id, after: { name } }).run();
    }
  });
}

export function updateSupplier(
  db: DbLike,
  id: number,
  input: { name?: string; phone?: string | null; address?: string | null; openingBalance?: Agorot; openingDate?: string; notes?: string | null; active?: boolean; userId: number },
) {
  db.transaction((tx) => {
    const s = tx.select().from(suppliers).where(eq(suppliers.id, id)).get();
    if (!s) throw new BusinessError('المورد غير موجود', 'supplier.not_found');
    const openingBalance = input.openingBalance ?? s.openingBalance;
    const openingDate = input.openingDate ?? s.openingDate ?? today();
    const name = input.name?.trim() || s.name;
    tx.update(suppliers).set({
      name, nameNormalized: normalizeArabic(name),
      ...(input.phone !== undefined ? { phone: input.phone || null } : {}),
      ...(input.address !== undefined ? { address: input.address || null } : {}),
      ...(input.notes !== undefined ? { notes: input.notes || null } : {}),
      openingBalance, openingDate,
      ...(input.active !== undefined ? { active: input.active } : {}),
    }).where(eq(suppliers.id, id)).run();
    if (openingBalance !== s.openingBalance || openingDate !== s.openingDate) setOpeningLedger(tx, 'supplier', id, openingBalance, openingDate, input.userId);
    if (input.active !== undefined && input.active !== s.active) {
      tx.insert(auditLog).values({ userId: input.userId, action: input.active ? 'supplier.activate' : 'supplier.deactivate', entity: 'supplier', entityId: id, after: { name } }).run();
    }
  });
}

/**
 * Permanently deletes a supplier that has no activity at all (e.g. a duplicate created by mistake).
 * Any purchase, return, voucher, clearing or ledger movement — or a non-zero opening balance — blocks it;
 * such a supplier can only be deactivated, so balances and history are never lost.
 */
export function deleteSupplier(db: DbLike, id: number, userId: number) {
  db.transaction((tx) => {
    const s = tx.get<{ name: string; phone: string | null; openingBalance: number } | undefined>(
      sql`SELECT name, phone, opening_balance AS openingBalance FROM suppliers WHERE id = ${id}`);
    if (!s) throw new BusinessError('المورد غير موجود', 'supplier.not_found');
    const used = tx.get<{ n: number }>(sql`
      SELECT (SELECT COUNT(*) FROM purchase_invoices WHERE supplier_id = ${id})
           + (SELECT COUNT(*) FROM purchase_returns WHERE supplier_id = ${id})
           + (SELECT COUNT(*) FROM clearing_vouchers WHERE supplier_id = ${id})
           + (SELECT COUNT(*) FROM vouchers WHERE party_type = 'supplier' AND party_id = ${id})
           + (SELECT COUNT(*) FROM party_ledger WHERE party_type = 'supplier' AND party_id = ${id} AND doc_type <> 'opening') AS n`)!.n;
    if (used > 0) {
      throw new BusinessError(`لا يمكن حذف المورد «${s.name}» لأن عليه حركات (فواتير أو سندات). يمكنك تعطيله بدلاً من الحذف.`, 'supplier.has_activity');
    }
    const opening = tx.get<{ n: number }>(sql`
      SELECT COALESCE(SUM(ABS(credit - debit)), 0) AS n FROM party_ledger WHERE party_type = 'supplier' AND party_id = ${id}`)!.n;
    if (s.openingBalance !== 0 || opening !== 0) {
      throw new BusinessError(`لا يمكن حذف المورد «${s.name}» لأن له رصيداً افتتاحياً. صفّر الرصيد الافتتاحي أولاً ثم احذفه.`, 'supplier.has_balance');
    }
    tx.run(sql`DELETE FROM party_ledger WHERE party_type = 'supplier' AND party_id = ${id}`);
    tx.delete(suppliers).where(eq(suppliers.id, id)).run();
    tx.insert(auditLog).values({ userId, action: 'supplier.delete', entity: 'supplier', entityId: id, before: { name: s.name, phone: s.phone } }).run();
  });
}

/**
 * Deletes a customer created by mistake: only when it never had a document (invoice, return, voucher, clearing,
 * held/draft invoice, ledger movement) and no opening balance. The walk-in customer is never deleted.
 */
export function deleteCustomer(db: DbLike, id: number, userId: number) {
  db.transaction((tx) => {
    const c = tx.get<{ name: string; phone: string | null; openingBalance: number; isWalkIn: number } | undefined>(
      sql`SELECT name, phone, opening_balance AS openingBalance, is_walk_in AS isWalkIn FROM customers WHERE id = ${id}`);
    if (!c) throw new BusinessError('العميل غير موجود', 'customer.not_found');
    if (c.isWalkIn) throw new BusinessError('لا يمكن حذف الزبون النقدي', 'customer.walk_in');
    const used = tx.get<{ n: number }>(sql`
      SELECT (SELECT COUNT(*) FROM sales_invoices WHERE customer_id = ${id})
           + (SELECT COUNT(*) FROM sales_returns WHERE customer_id = ${id})
           + (SELECT COUNT(*) FROM clearing_vouchers WHERE customer_id = ${id})
           + (SELECT COUNT(*) FROM vouchers WHERE party_type = 'customer' AND party_id = ${id})
           + (SELECT COUNT(*) FROM party_ledger WHERE party_type = 'customer' AND party_id = ${id} AND doc_type <> 'opening') AS n`)!.n;
    if (used > 0) {
      throw new BusinessError(`لا يمكن حذف العميل «${c.name}» لأن عليه حركات (فواتير أو سندات أو فواتير معلقة). يمكنك تعطيله بدلاً من الحذف.`, 'customer.has_activity');
    }
    const opening = tx.get<{ n: number }>(sql`
      SELECT COALESCE(SUM(ABS(debit - credit)), 0) AS n FROM party_ledger WHERE party_type = 'customer' AND party_id = ${id}`)!.n;
    if (c.openingBalance !== 0 || opening !== 0) {
      throw new BusinessError(`لا يمكن حذف العميل «${c.name}» لأن له رصيداً افتتاحياً. صفّر الرصيد الافتتاحي أولاً ثم احذفه.`, 'customer.has_balance');
    }
    tx.run(sql`DELETE FROM party_ledger WHERE party_type = 'customer' AND party_id = ${id}`);
    tx.delete(customers).where(eq(customers.id, id)).run();
    tx.insert(auditLog).values({ userId, action: 'customer.delete', entity: 'customer', entityId: id, before: { name: c.name, phone: c.phone } }).run();
  });
}

/** Suppliers with balance (positive = the shop owes them). */
export function listSuppliers(db: DbLike, opts: { q?: string; includeInactive?: boolean } = {}) {
  const rows = db.all<{ id: number; name: string; nameNormalized: string; phone: string | null; address: string | null; active: number; openingBalance: number; balance: number; notes: string | null }>(sql`
    SELECT s.id, s.name, s.name_normalized AS nameNormalized, s.phone, s.address, s.active, s.opening_balance AS openingBalance, s.notes,
      COALESCE((SELECT SUM(credit - debit) FROM party_ledger l WHERE l.party_type = 'supplier' AND l.party_id = s.id), 0) AS balance
    FROM suppliers s ORDER BY s.name`);
  const q = opts.q?.trim();
  return rows
    .filter((r) => opts.includeInactive || r.active)
    .filter((r) => !q || matchesAll(`${r.nameNormalized} ${r.phone ?? ''}`, q))
    .map(({ nameNormalized: _, ...r }) => ({ ...r, active: !!r.active }));
}

export function getCustomer(db: DbLike, id: number) {
  const c = db.get<{ id: number; name: string; isWalkIn: number; active: number; [k: string]: unknown } | undefined>(sql`
    SELECT id, code, name, phone, address, price_tier AS priceTier, credit_limit AS creditLimit, opening_balance AS openingBalance,
      opening_date AS openingDate, is_walk_in AS isWalkIn, active, notes, deleted_at AS deletedAt FROM customers WHERE id = ${id}`);
  if (!c) throw new BusinessError('العميل غير موجود', 'customer.not_found');
  return { ...c, isWalkIn: !!c.isWalkIn, active: !!c.active, deleted: c.deletedAt != null };
}

export function getSupplier(db: DbLike, id: number) {
  const s = db.get<{ id: number; name: string; active: number; [k: string]: unknown } | undefined>(sql`
    SELECT id, name, phone, address, opening_balance AS openingBalance, opening_date AS openingDate, active, notes FROM suppliers WHERE id = ${id}`);
  if (!s) throw new BusinessError('المورد غير موجود', 'supplier.not_found');
  return { ...s, active: !!s.active };
}

// ---------------------------------------------------------------- statement

export const DOC_LABELS: Record<string, string> = {
  opening: 'رصيد افتتاحي', sale: 'فاتورة مبيعات', sale_payment: 'دفعة على فاتورة', sale_return: 'مرتجع مبيعات', return_refund: 'رد مبلغ مرتجع',
  sale_void: 'إلغاء فاتورة', sale_void_refund: 'رد مدفوع فاتورة ملغاة', receipt: 'سند قبض', payment: 'سند صرف', purchase: 'فاتورة شراء',
  purchase_payment: 'دفعة على فاتورة شراء', purchase_return: 'مرتجع مشتريات', purchase_return_refund: 'استرداد مرتجع مشتريات', clearing: 'سند مقاصة',
  purchase_void: 'إلغاء فاتورة شراء', purchase_payment_void: 'عكس دفعة فاتورة شراء',
  receipt_void: 'إلغاء سند قبض', payment_void: 'إلغاء سند صرف', clearing_void: 'إلغاء سند مقاصة',
  sale_return_void: 'إلغاء مرتجع مبيعات', return_refund_void: 'عكس رد مرتجع مبيعات',
  purchase_return_void: 'إلغاء مرتجع مشتريات', purchase_return_refund_void: 'عكس استرداد مرتجع مشتريات',
  settlement_discount: 'خصم تسوية', settlement_discount_void: 'إلغاء خصم تسوية',
  credit_note: 'خصم لاحق على فاتورة', credit_note_void: 'إلغاء خصم لاحق على فاتورة',
  transfer_out: 'سند تحويل رصيد (صادر)', transfer_in: 'سند تحويل رصيد (وارد)', transfer_void: 'إلغاء سند تحويل رصيد',
};

export interface StatementRow {
  id: number;
  date: string;
  docAt: string | null;
  docType: string;
  label: string;
  docNumber: number | null;
  /** The ledger document id (voucher / clearing id for those rows) — lets the owner open or cancel it. */
  docId: number | null;
  /** For voucher and clearing rows: whether the document is still posted or was cancelled. */
  docStatus: 'posted' | 'voided' | null;
  description: string | null;
  /** Optional expanded item lines when printing with item details. */
  itemDetails?: string[];
  debit: Agorot;
  credit: Agorot;
  balance: Agorot;
}

/** Builds a rich, role-safe Arabic description for a statement row on read (no schema change). */
function enrichStatementRow(
  db: DbLike,
  r: Omit<StatementRow, 'label' | 'balance'>,
  opts: { partyType: 'customer' | 'supplier'; role: 'owner' | 'cashier'; includeItemDetails?: boolean },
): { description: string | null; itemDetails?: string[] } {
  const isCashier = opts.role === 'cashier';
  const id = r.docId;
  if (!id) return { description: r.description };

  // Vouchers (receipt / payment / void)
  if (r.docType === 'receipt' || r.docType === 'payment' || r.docType === 'receipt_void' || r.docType === 'payment_void') {
    const v = db.get<{ number: number; notes: string | null; userRole: string } | undefined>(sql`
      SELECT v.number, v.notes, u.role AS userRole FROM vouchers v JOIN users u ON u.id = v.user_id WHERE v.id = ${id}`);
    const baseType = r.docType.replace('_void', '');
    const methods = db.all<{ name: string; reference: string | null }>(sql`
      SELECT m.name, t.reference FROM cash_transactions t JOIN payment_methods m ON m.id = t.payment_method_id
      WHERE t.doc_type = ${baseType} AND t.doc_id = ${id} ORDER BY t.id`);
    const parts: string[] = [];
    if (r.docType.endsWith('_void')) {
      parts.push(`إلغاء ${baseType === 'receipt' ? 'سند قبض' : 'سند صرف'} ${v?.number ?? r.docNumber ?? ''}`.trim());
      if (r.description && r.description.includes('—')) parts.push(r.description.split('—').slice(1).join('—').trim());
    } else {
      const mText = [...new Set(methods.map((m) => m.name))].join(' + ');
      const refs = methods.map((m) => m.reference?.trim()).filter(Boolean);
      if (mText) parts.push(mText);
      if (refs.length) parts.push(`مرجع: ${refs.join('، ')}`);
      // Cashier: omit notes authored by owner
      if (v?.notes?.trim() && !(isCashier && v.userRole === 'owner')) parts.push(v.notes.trim());
    }
    return { description: parts.length ? parts.join(' · ') : r.description };
  }

  // Sales invoices
  if (r.docType === 'sale' || r.docType === 'sale_payment' || r.docType === 'sale_void' || r.docType === 'sale_void_refund') {
    const inv = db.get<{ number: number | null; paid: number; onAccount: number; notes: string | null; userRole: string } | undefined>(sql`
      SELECT i.number, i.paid, i.on_account AS onAccount, i.notes, u.role AS userRole
      FROM sales_invoices i JOIN users u ON u.id = i.user_id WHERE i.id = ${id}`);
    if (r.docType === 'sale_payment') {
      const methods = db.all<{ name: string; reference: string | null }>(sql`
        SELECT m.name, t.reference FROM cash_transactions t JOIN payment_methods m ON m.id = t.payment_method_id
        WHERE t.doc_type = 'sale' AND t.doc_id = ${id} AND t.direction = 'in' ORDER BY t.id`);
      const mText = [...new Set(methods.map((m) => m.name))].join(' + ');
      return { description: mText ? `دفعة فاتورة ${inv?.number ?? r.docNumber ?? ''} — ${mText}` : r.description };
    }
    if (r.docType === 'sale_void' || r.docType === 'sale_void_refund') {
      const voidAudit = db.get<{ after: string | null } | undefined>(sql`
        SELECT after FROM audit_log WHERE entity = 'sales_invoice' AND entity_id = ${id} AND action IN ('invoice.void', 'invoice.reissue') ORDER BY id DESC LIMIT 1`);
      let reason = '';
      if (voidAudit?.after) {
        try {
          const parsed = typeof voidAudit.after === 'string' ? JSON.parse(voidAudit.after) : voidAudit.after;
          if (parsed?.reason) reason = String(parsed.reason).trim();
        } catch { /* ignore */ }
      }
      const prefix = r.docType === 'sale_void_refund' ? `رد مدفوع فاتورة ملغاة ${inv?.number ?? ''}` : `إلغاء فاتورة ${inv?.number ?? ''}`;
      return { description: reason ? `${prefix.trim()} — ${reason}` : (r.description ?? prefix.trim()) };
    }
    const items = db.all<{ name: string; qty: number; unitName: string }>(sql`
      SELECT p.name, si.qty, u.name AS unitName
      FROM sales_invoice_items si JOIN products p ON p.id = si.product_id JOIN product_units u ON u.id = si.unit_id
      WHERE si.invoice_id = ${id} ORDER BY si.line_no`);
    const payMode = inv ? (inv.onAccount === 0 ? 'نقدي' : inv.paid === 0 ? 'آجل' : 'دفع جزئي') : '';
    const itemSummary = items.length === 0 ? ''
      : items.length === 1 ? items[0]!.name
      : `${items.length} أصناف: ${items[0]!.name}…`;
    const parts = [payMode, itemSummary].filter(Boolean);
    if (inv?.notes?.trim() && !(isCashier && inv.userRole === 'owner')) parts.push(inv.notes.trim());
    const itemDetails = opts.includeItemDetails ? items.map((i) => `${i.name} (${i.qty} ${i.unitName})`) : undefined;
    return { description: parts.length ? parts.join(' — ') : r.description, itemDetails };
  }

  // Purchases (owner only; cashier never gets supplier statements, but guard defensively)
  if (r.docType === 'purchase' || r.docType === 'purchase_payment') {
    if (isCashier) return { description: DOC_LABELS[r.docType] ?? r.docType };
    const p = db.get<{ number: number; supplierInvoiceNo: string | null; notes: string | null } | undefined>(sql`
      SELECT number, supplier_invoice_no AS supplierInvoiceNo, notes FROM purchase_invoices WHERE id = ${id}`);
    if (r.docType === 'purchase_payment') {
      const methods = db.all<{ name: string }>(sql`
        SELECT m.name FROM cash_transactions t JOIN payment_methods m ON m.id = t.payment_method_id
        WHERE t.doc_type = 'purchase' AND t.doc_id = ${id} ORDER BY t.id`);
      const mText = [...new Set(methods.map((m) => m.name))].join(' + ');
      return { description: mText ? `دفعة فاتورة شراء ${p?.number ?? ''} — ${mText}` : r.description };
    }
    const items = db.all<{ name: string; qty: number; unitName: string }>(sql`
      SELECT pr.name, pi.qty, u.name AS unitName
      FROM purchase_items pi JOIN products pr ON pr.id = pi.product_id JOIN product_units u ON u.id = pi.unit_id
      WHERE pi.purchase_id = ${id} ORDER BY pi.id`);
    const parts: string[] = [];
    if (p?.supplierInvoiceNo?.trim()) parts.push(`فاتورة المورد ${p.supplierInvoiceNo.trim()}`);
    if (items.length === 1) parts.push(items[0]!.name);
    else if (items.length > 1) parts.push(`${items.length} أصناف: ${items[0]!.name}…`);
    if (p?.notes?.trim()) parts.push(p.notes.trim());
    const itemDetails = opts.includeItemDetails ? items.map((i) => `${i.name} (${i.qty} ${i.unitName})`) : undefined;
    return { description: parts.length ? parts.join(' — ') : r.description, itemDetails };
  }

  // Sales returns
  if (r.docType === 'sale_return' || r.docType === 'return_refund') {
    const ret = db.get<{ number: number; invoiceNumber: number | null; notes: string | null; userRole: string } | undefined>(sql`
      SELECT sr.number, i.number AS invoiceNumber, sr.notes, u.role AS userRole
      FROM sales_returns sr LEFT JOIN sales_invoices i ON i.id = sr.invoice_id JOIN users u ON u.id = sr.user_id
      WHERE sr.id = ${id}`);
    const parts: string[] = [];
    parts.push(ret?.invoiceNumber ? `من فاتورة ${ret.invoiceNumber}` : 'مرتجع حر');
    if (ret?.notes?.trim() && !(isCashier && ret.userRole === 'owner')) parts.push(ret.notes.trim());
    return { description: parts.join(' · ') };
  }

  // Purchase returns
  if (r.docType === 'purchase_return' || r.docType === 'purchase_return_refund') {
    if (isCashier) return { description: DOC_LABELS[r.docType] ?? r.docType };
    const ret = db.get<{ number: number; purchaseNumber: number | null; notes: string | null } | undefined>(sql`
      SELECT pr.number, pi.number AS purchaseNumber, pr.notes
      FROM purchase_returns pr LEFT JOIN purchase_invoices pi ON pi.id = pr.purchase_id
      WHERE pr.id = ${id}`);
    const parts: string[] = [];
    parts.push(ret?.purchaseNumber ? `من فاتورة شراء ${ret.purchaseNumber}` : 'مرتجع مشتريات حر');
    if (ret?.notes?.trim()) parts.push(ret.notes.trim());
    return { description: parts.join(' · ') };
  }

  // Clearing vouchers (CRITICAL for cashier: NEVER expose supplier name or owner notes!)
  if (r.docType === 'clearing' || r.docType === 'clearing_void') {
    const cl = db.get<{ number: number; reference: string | null; notes: string | null; supplierName: string; customerName: string } | undefined>(sql`
      SELECT c.number, c.reference, c.notes, s.name AS supplierName, cu.name AS customerName
      FROM clearing_vouchers c JOIN suppliers s ON s.id = c.supplier_id JOIN customers cu ON cu.id = c.customer_id
      WHERE c.id = ${id}`);
    const isVoid = r.docType === 'clearing_void';
    if (isCashier) {
      const parts = [isVoid ? `إلغاء سند مقاصة ${cl?.number ?? r.docNumber ?? ''}` : 'تحويل مباشر'];
      if (cl?.reference?.trim()) parts.push(`حوالة ${cl.reference.trim()}`);
      return { description: parts.join(' — ') };
    }
    const parts: string[] = [];
    if (isVoid) {
      parts.push(`إلغاء سند مقاصة ${cl?.number ?? r.docNumber ?? ''}`);
      if (r.description && r.description.includes('—')) parts.push(r.description.split('—').slice(1).join('—').trim());
    } else if (cl) {
      parts.push(opts.partyType === 'customer' ? `تحويل مباشر للمورد ${cl.supplierName}` : `تحويل مباشر من العميل ${cl.customerName}`);
      if (cl.reference?.trim()) parts.push(`حوالة ${cl.reference.trim()}`);
      if (cl.notes?.trim()) parts.push(cl.notes.trim());
    }
    return { description: parts.length ? parts.join(' · ') : r.description };
  }

  return { description: r.description };
}

/**
 * Account statement for a period (ledger): opening balance before `from`, every movement in the period
 * with a running balance, totals and closing balance. Customer balance = debit − credit (owes the shop);
 * supplier balance = credit − debit (the shop owes).
 */
export function getStatement(
  db: DbLike,
  partyType: 'customer' | 'supplier',
  partyId: number,
  opts: { from?: string; to?: string; role?: 'owner' | 'cashier'; includeItemDetails?: boolean } = {},
) {
  const role = opts.role ?? 'owner';
  if (partyType === 'supplier' && role !== 'owner') {
    throw new BusinessError('كشف حساب المورد متاح للمالك فقط', 'auth.forbidden');
  }
  const party = partyType === 'customer' ? getCustomer(db, partyId) : getSupplier(db, partyId);
  const from = opts.from ?? '0000-01-01';
  const to = opts.to ?? '9999-12-31';
  if (from > to) throw new BusinessError('فترة كشف الحساب غير صالحة: تاريخ البداية بعد تاريخ النهاية', 'report.range');
  const sign = partyType === 'customer' ? 1 : -1;
  const before = db.get<{ v: number | null }>(sql`
    SELECT SUM(debit - credit) AS v FROM party_ledger WHERE party_type = ${partyType} AND party_id = ${partyId} AND date < ${from}`).v ?? 0;
  const rows = db.all<Omit<StatementRow, 'label' | 'balance'>>(sql`
    SELECT l.id, l.date,
      COALESCE(
        CASE
          WHEN l.doc_type IN ('receipt', 'payment', 'settlement_discount') THEN (SELECT doc_at FROM vouchers WHERE id = l.doc_id)
          WHEN l.doc_type = 'clearing' THEN (SELECT doc_at FROM clearing_vouchers WHERE id = l.doc_id)
          WHEN l.doc_type IN ('transfer_out', 'transfer_in') THEN (SELECT doc_at FROM party_transfers WHERE id = l.doc_id)
        END,
        strftime('%H:%M', l.created_at / 1000, 'unixepoch', 'localtime')
      ) AS docAt,
      l.doc_type AS docType, l.doc_id AS docId, l.description, l.debit, l.credit,
      CASE
        WHEN l.doc_type IN ('receipt', 'payment', 'receipt_void', 'payment_void') THEN (SELECT status FROM vouchers WHERE id = l.doc_id)
        WHEN l.doc_type IN ('clearing', 'clearing_void') THEN (SELECT status FROM clearing_vouchers WHERE id = l.doc_id)
        WHEN l.doc_type IN ('transfer_out', 'transfer_in', 'transfer_void') THEN (SELECT status FROM party_transfers WHERE id = l.doc_id)
      END AS docStatus,
      CASE
        WHEN l.doc_type IN ('sale', 'sale_payment', 'sale_void', 'sale_void_refund') THEN (SELECT number FROM sales_invoices WHERE id = l.doc_id)
        WHEN l.doc_type IN ('sale_return', 'return_refund') THEN (SELECT number FROM sales_returns WHERE id = l.doc_id)
        WHEN l.doc_type IN ('receipt', 'payment', 'receipt_void', 'payment_void', 'settlement_discount', 'settlement_discount_void') THEN (SELECT number FROM vouchers WHERE id = l.doc_id)
        WHEN l.doc_type IN ('purchase', 'purchase_payment') THEN (SELECT number FROM purchase_invoices WHERE id = l.doc_id)
        WHEN l.doc_type IN ('purchase_return', 'purchase_return_refund') THEN (SELECT number FROM purchase_returns WHERE id = l.doc_id)
        WHEN l.doc_type IN ('clearing', 'clearing_void') THEN (SELECT number FROM clearing_vouchers WHERE id = l.doc_id)
        WHEN l.doc_type IN ('transfer_out', 'transfer_in', 'transfer_void') THEN (SELECT number FROM party_transfers WHERE id = l.doc_id)
      END AS docNumber
    FROM party_ledger l
    WHERE l.party_type = ${partyType} AND l.party_id = ${partyId} AND l.date >= ${from} AND l.date <= ${to}
    ORDER BY l.date, docAt, l.id`);
  let running = sign * before;
  const out: StatementRow[] = rows.map((r) => {
    running += sign * (r.debit - r.credit);
    const enriched = enrichStatementRow(db, r, { partyType, role, includeItemDetails: opts.includeItemDetails });
    return {
      ...r,
      description: enriched.description,
      ...(enriched.itemDetails ? { itemDetails: enriched.itemDetails } : {}),
      label: DOC_LABELS[r.docType] ?? r.docType,
      balance: running,
    };
  });
  const totalDebit = out.reduce((a, r) => a + r.debit, 0);
  const totalCredit = out.reduce((a, r) => a + r.credit, 0);
  const closingDesc = balanceWords(partyType, running);
  const openingDesc = balanceWords(partyType, sign * before);
  return {
    partyType,
    party,
    from: opts.from ?? null,
    to: opts.to ?? null,
    openingBalance: sign * before,
    openingBalanceLabel: openingDesc.label,
    rows: out,
    totalDebit,
    totalCredit,
    closingBalance: running,
    closingBalanceLabel: closingDesc.label,
    closingBalanceShort: closingDesc.short,
  };
}
