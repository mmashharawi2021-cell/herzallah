import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { formatQty, matchesAll, normalizeArabic, type Agorot } from '@herzallah/shared';
import {
  auditLog, categories, productUnits, products, stockAdjustments, stockCountLines, stockCountSessions, unitBarcodes, users,
} from '../db/schema';
import { auditApprovals, authorize, getActiveUser } from './authz';
import { getOpenSession } from './cash';
import { BusinessError, type DbLike } from './context';
import { postStockCount, shortageValue, surplusValue, type CountLineInput } from './inventory';
import { findByBarcode } from './products';
import { nextNumber } from './sequences';

/**
 * جرد (stock-count sessions). Counting changes nothing in stock or accounts: lines are saved as they are counted (so a
 * count survives closing the program or a power cut) and only an approval by the owner (or with the owner's PIN)
 * posts the differences as one stock adjustment, through the same rules as every count (shortage at average cost,
 * FEFO; surplus at average / last cost).
 *
 * Movements during the count: each counted line keeps the system quantity of the moment it was counted. The
 * adjustment is counted − that snapshot, applied to the stock at approval, so a sale made after a shelf was counted
 * is never booked as a shortage. Lines whose stock moved since they were counted are flagged for review.
 */

export type CountLineStatus = 'uncounted' | 'matched' | 'short' | 'surplus';
export type CountFilter = 'all' | CountLineStatus | 'moved' | 'diff';

export interface CountLineView {
  productId: number; code: string; name: string; category: string | null;
  units: { id: number; name: string; factor: number }[];
  /** System quantity when loaded / counted (the reference of the difference). */
  systemBase: number;
  /** Stock right now (may differ after sales / purchases during the count). */
  currentBase: number;
  countedBase: number | null;
  diff: number | null;
  status: CountLineStatus;
  moved: boolean;
  systemText: string; countedText: string | null; diffText: string | null;
  countedAt: number | null; countedBy: string | null;
  /** Owner only: value of the difference (shortage at average cost, surplus at average / last cost). */
  valueDiff?: Agorot;
}

export interface CountSummary {
  lines: number; counted: number; uncounted: number; matched: number; short: number; surplus: number; moved: number;
  /** Owner only. */
  shortValue?: Agorot; surplusValue?: Agorot; netValue?: Agorot;
}

function loadSession(db: DbLike, id: number) {
  const s = db.select().from(stockCountSessions).where(eq(stockCountSessions.id, id)).get();
  if (!s) throw new BusinessError('الجرد غير موجود', 'count.not_found');
  return s;
}
function requireOpen(db: DbLike, id: number) {
  const s = loadSession(db, id);
  if (s.status !== 'open') throw new BusinessError(s.status === 'posted' ? 'هذا الجرد معتمد ولا يمكن تعديله' : 'هذا الجرد ملغى', 'count.closed');
  return s;
}

/**
 * Only one open count at a time: two open counts (or an open count and a direct count) would each book the same
 * shortage, because both measure counted − snapshot against the same stock.
 */
export function assertNoOpenCount(db: DbLike) {
  const open = db.select({ number: stockCountSessions.number }).from(stockCountSessions).where(eq(stockCountSessions.status, 'open')).get();
  if (open) throw new BusinessError(`يوجد جرد مفتوح رقم ${open.number}. أكمله واعتمده أو ألغِه أولاً.`, 'count.open_exists');
}

/** New count: every active product, or one category, with its current system quantity. */
export function createCountSession(db: DbLike, input: { userId: number; categoryId?: number | null; notes?: string }) {
  return db.transaction((tx) => {
    assertNoOpenCount(tx);
    let title = 'جرد كل الأصناف';
    if (input.categoryId) {
      const c = tx.select().from(categories).where(eq(categories.id, input.categoryId)).get();
      if (!c) throw new BusinessError('التصنيف غير موجود', 'category.not_found');
      title = `جرد تصنيف: ${c.name}`;
    }
    const number = nextNumber(tx, 'stock_count');
    const now = Date.now();
    const id = tx.insert(stockCountSessions).values({
      number, title, categoryId: input.categoryId ?? null, notes: input.notes ?? null, createdBy: input.userId, updatedAt: now,
    }).returning({ id: stockCountSessions.id }).get().id;
    const rows = tx.select({ id: products.id, qty: products.stockQty }).from(products)
      .where(and(eq(products.active, true), input.categoryId ? eq(products.categoryId, input.categoryId) : undefined)).all();
    for (const p of rows) tx.insert(stockCountLines).values({ sessionId: id, productId: p.id, systemBase: p.qty }).run();
    tx.insert(auditLog).values({ userId: input.userId, action: 'stock.count_session.create', entity: 'stock_count', entityId: id, after: { number, title, lines: rows.length } }).run();
    return { id, number };
  });
}

function lineRows(db: DbLike, sessionId: number) {
  return db.all<{
    productId: number; code: string; name: string; nameNormalized: string; category: string | null; countedBase: number | null; systemBase: number;
    countedAt: number | null; countedBy: string | null; approvalBase: number | null; valueDiff: number | null;
  }>(sql`
    SELECT l.product_id AS productId, p.code, p.name, p.name_normalized AS nameNormalized, c.name AS category, l.counted_base AS countedBase,
      l.system_base AS systemBase, l.counted_at AS countedAt, u.name AS countedBy,
      l.approval_base AS approvalBase, l.value_diff AS valueDiff
    FROM stock_count_lines l JOIN products p ON p.id = l.product_id LEFT JOIN categories c ON c.id = p.category_id
    LEFT JOIN users u ON u.id = l.counted_by
    WHERE l.session_id = ${sessionId} ORDER BY c.name, p.name`);
}

function buildLines(db: DbLike, sessionId: number, role: 'owner' | 'cashier', productIds?: number[]): (CountLineView & { search: string })[] {
  // a posted count shows what was frozen at approval, never today's stock or cost
  const posted = loadSession(db, sessionId).status === 'posted';
  const rows = lineRows(db, sessionId).filter((r) => !productIds || productIds.includes(r.productId));
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.productId);
  const prods = new Map(db.select().from(products).where(inArray(products.id, ids)).all().map((p) => [p.id, p]));
  const units = db.select({ id: productUnits.id, productId: productUnits.productId, name: productUnits.name, factor: productUnits.factor })
    .from(productUnits).where(and(inArray(productUnits.productId, ids), eq(productUnits.active, true))).orderBy(asc(productUnits.factor)).all();
  const codes = db.select({ unitId: unitBarcodes.unitId, barcode: unitBarcodes.barcode }).from(unitBarcodes)
    .where(inArray(unitBarcodes.unitId, units.map((u) => u.id))).all();
  return rows.map((r) => {
    const p = prods.get(r.productId)!;
    const us = units.filter((u) => u.productId === r.productId).map(({ productId: _, ...u }) => u);
    const diff = r.countedBase === null ? null : r.countedBase - r.systemBase;
    const status: CountLineStatus = diff === null ? 'uncounted' : diff === 0 ? 'matched' : diff < 0 ? 'short' : 'surplus';
    const view: CountLineView & { search: string } = {
      productId: r.productId, code: r.code, name: r.name, category: r.category, units: us,
      systemBase: r.systemBase, currentBase: posted ? r.approvalBase ?? r.systemBase : p.stockQty, countedBase: r.countedBase, diff, status,
      moved: r.countedBase !== null && (posted ? r.approvalBase !== null && r.approvalBase !== r.systemBase : p.stockQty !== r.systemBase),
      systemText: formatQty(r.systemBase, us), countedText: r.countedBase === null ? null : formatQty(r.countedBase, us),
      // «عجز 3 كرتونة + 9 حبة» / «زيادة …» instead of "-(3 كرتونة + 9 حبة)", which read badly in RTL (3.10)
      diffText: diff === null ? null : diff === 0 ? 'مطابق' : `${diff < 0 ? 'عجز' : 'زيادة'} ${formatQty(Math.abs(diff), us)}`, countedAt: r.countedAt, countedBy: r.countedBy,
      search: `${r.nameNormalized} ${r.code} ${codes.filter((c) => us.some((u) => u.id === c.unitId)).map((c) => c.barcode).join(' ')}`,
    };
    if (role === 'owner') view.valueDiff = posted ? r.valueDiff ?? 0 : !diff ? 0 : diff > 0 ? surplusValue(p, diff) : shortageValue(p, diff);
    return view;
  });
}

function summarize(lines: CountLineView[], role: 'owner' | 'cashier'): CountSummary {
  const s: CountSummary = {
    lines: lines.length, counted: lines.filter((l) => l.status !== 'uncounted').length, uncounted: lines.filter((l) => l.status === 'uncounted').length,
    matched: lines.filter((l) => l.status === 'matched').length, short: lines.filter((l) => l.status === 'short').length,
    surplus: lines.filter((l) => l.status === 'surplus').length, moved: lines.filter((l) => l.moved).length,
  };
  if (role === 'owner') {
    s.shortValue = lines.filter((l) => l.status === 'short').reduce((a, l) => a + (l.valueDiff ?? 0), 0);
    s.surplusValue = lines.filter((l) => l.status === 'surplus').reduce((a, l) => a + (l.valueDiff ?? 0), 0);
    s.netValue = s.shortValue + s.surplusValue;
  }
  return s;
}

/** A count with its lines (searched and filtered) and the summary of all its lines. */
export function getCountSession(db: DbLike, id: number, role: 'owner' | 'cashier', opts: { q?: string; filter?: CountFilter } = {}) {
  const s = loadSession(db, id);
  const all = buildLines(db, id, role);
  const q = opts.q?.trim();
  const filter = opts.filter ?? 'all';
  const lines = all
    .filter((l) => (q ? matchesAll(l.search, q) || normalizeArabic(l.code) === normalizeArabic(q) : true))
    .filter((l) => filter === 'all' ? true : filter === 'moved' ? l.moved : filter === 'diff' ? l.status === 'short' || l.status === 'surplus' : l.status === filter)
    .map(({ search: _, ...l }) => l);
  const names = db.select({ id: users.id, name: users.name }).from(users).all();
  const nameOf = (uid: number | null) => names.find((u) => u.id === uid)?.name ?? null;
  const adjustmentNumber = s.adjustmentId ? db.select({ n: stockAdjustments.number }).from(stockAdjustments).where(eq(stockAdjustments.id, s.adjustmentId)).get()?.n ?? null : null;
  return {
    id: s.id, number: s.number, status: s.status, title: s.title, categoryId: s.categoryId, notes: s.notes,
    createdAt: s.createdAt, createdBy: nameOf(s.createdBy), updatedAt: s.updatedAt,
    postedAt: s.postedAt, postedBy: nameOf(s.postedBy), approvedBy: nameOf(s.approvedBy), adjustmentNumber,
    summary: summarize(all, role), lines,
  };
}

export type CountSessionView = ReturnType<typeof getCountSession>;

export function listCountSessions(db: DbLike, role: 'owner' | 'cashier') {
  const rows = db.all<{ id: number; number: number; status: string; title: string; createdAt: number; createdBy: string; postedAt: number | null; lines: number; counted: number; adjustmentNumber: number | null; valueDelta: number | null }>(sql`
    SELECT s.id, s.number, s.status, s.title, s.created_at AS createdAt, u.name AS createdBy, s.posted_at AS postedAt,
      (SELECT COUNT(*) FROM stock_count_lines l WHERE l.session_id = s.id) AS lines,
      (SELECT COUNT(*) FROM stock_count_lines l WHERE l.session_id = s.id AND l.counted_base IS NOT NULL) AS counted,
      a.number AS adjustmentNumber,
      (SELECT SUM(value_delta) FROM stock_adjustment_items i WHERE i.adjustment_id = s.adjustment_id) AS valueDelta
    FROM stock_count_sessions s JOIN users u ON u.id = s.created_by LEFT JOIN stock_adjustments a ON a.id = s.adjustment_id
    ORDER BY s.id DESC LIMIT 200`);
  return rows.map(({ valueDelta, ...r }) => (role === 'owner' ? { ...r, valueDelta: valueDelta ?? 0 } : r));
}

/** Sets a line to an exact counted quantity (base units), or clears it (null = not counted). Adds the product if needed. */
export function setCountLine(db: DbLike, input: { sessionId: number; productId: number; countedBase: number | null; userId: number }, role: 'owner' | 'cashier') {
  return db.transaction((tx) => {
    requireOpen(tx, input.sessionId);
    if (input.countedBase !== null && (!Number.isSafeInteger(input.countedBase) || input.countedBase < 0)) {
      throw new BusinessError('الكمية المعدودة يجب أن تكون عدداً صحيحاً موجباً أو صفراً', 'count.qty');
    }
    const p = tx.select().from(products).where(eq(products.id, input.productId)).get();
    if (!p) throw new BusinessError('الصنف غير موجود', 'product.not_found');
    const now = Date.now();
    const values = { countedBase: input.countedBase, systemBase: p.stockQty, countedAt: input.countedBase === null ? null : now, countedBy: input.countedBase === null ? null : input.userId };
    tx.insert(stockCountLines).values({ sessionId: input.sessionId, productId: p.id, ...values })
      .onConflictDoUpdate({ target: [stockCountLines.sessionId, stockCountLines.productId], set: values }).run();
    tx.update(stockCountSessions).set({ updatedAt: now }).where(eq(stockCountSessions.id, input.sessionId)).run();
    return lineView(tx, input.sessionId, p.id, role);
  });
}

/** Barcode scan while counting: adds one scanned unit (a piece, or a whole carton) to the line. */
export function scanCount(db: DbLike, input: { sessionId: number; barcode: string; userId: number }, role: 'owner' | 'cashier') {
  return db.transaction((tx) => {
    requireOpen(tx, input.sessionId);
    const hit = findByBarcode(tx, input.barcode);
    if (!hit) throw new BusinessError(`لا يوجد صنف بالباركود ${input.barcode}`, 'barcode.not_found');
    const unit = tx.select().from(productUnits).where(eq(productUnits.id, hit.unitId)).get()!;
    const line = tx.select().from(stockCountLines).where(and(eq(stockCountLines.sessionId, input.sessionId), eq(stockCountLines.productId, hit.productId))).get();
    const p = tx.select().from(products).where(eq(products.id, hit.productId)).get()!;
    const now = Date.now();
    if (!line || line.countedBase === null) {
      // first count of this product: its snapshot is the stock now
      const values = { countedBase: unit.factor, systemBase: p.stockQty, countedAt: now, countedBy: input.userId };
      tx.insert(stockCountLines).values({ sessionId: input.sessionId, productId: p.id, ...values })
        .onConflictDoUpdate({ target: [stockCountLines.sessionId, stockCountLines.productId], set: values }).run();
    } else {
      tx.update(stockCountLines).set({ countedBase: line.countedBase + unit.factor, countedAt: now, countedBy: input.userId }).where(eq(stockCountLines.id, line.id)).run();
    }
    tx.update(stockCountSessions).set({ updatedAt: now }).where(eq(stockCountSessions.id, input.sessionId)).run();
    return { ...lineView(tx, input.sessionId, p.id, role), scannedUnit: { id: unit.id, name: unit.name, factor: unit.factor } };
  });
}

function lineView(db: DbLike, sessionId: number, productId: number, role: 'owner' | 'cashier'): CountLineView {
  const { search: _, ...line } = buildLines(db, sessionId, role, [productId])[0]!;
  return line;
}

export function cancelCountSession(db: DbLike, input: { id: number; userId: number }) {
  return db.transaction((tx) => {
    const s = requireOpen(tx, input.id);
    const actor = getActiveUser(tx, input.userId);
    if (actor.role !== 'owner' && s.createdBy !== input.userId) throw new BusinessError('إلغاء الجرد للمالك أو لمن أنشأه', 'auth.forbidden');
    tx.update(stockCountSessions).set({ status: 'cancelled', updatedAt: Date.now() }).where(eq(stockCountSessions.id, s.id)).run();
    tx.insert(auditLog).values({ userId: input.userId, action: 'stock.count_session.cancel', entity: 'stock_count', entityId: s.id, after: { number: s.number } }).run();
    return { id: s.id, number: s.number };
  });
}

/**
 * Final approval (the only step that changes stock): owner, or a cashier with the owner's PIN (always required).
 * Counted lines move stock by (counted − snapshot); uncounted lines are left as they are.
 */
export function approveCountSession(db: DbLike, input: { id: number; userId: number; ownerPin?: string; notes?: string }) {
  return db.transaction((tx) => {
    const s = requireOpen(tx, input.id);
    const approval = authorize(tx, { userId: input.userId, needed: ['stock.count_approve'], ownerPin: input.ownerPin });
    const counted = tx.select().from(stockCountLines).where(eq(stockCountLines.sessionId, s.id)).all().filter((l) => l.countedBase !== null);
    if (counted.length === 0) throw new BusinessError('لم يُجرد أي صنف بعد', 'count.empty');
    const lines: CountLineInput[] = [];
    let clamped = 0;
    for (const l of counted) {
      const p = tx.select().from(products).where(eq(products.id, l.productId)).get()!;
      tx.update(stockCountLines).set({ approvalBase: p.stockQty, valueDiff: 0 }).where(eq(stockCountLines.id, l.id)).run();
      const target = p.stockQty + (l.countedBase! - l.systemBase);
      if (target < 0) clamped += 1;
      const finalQty = Math.max(0, target);
      if (finalQty === p.stockQty) continue;
      const base = tx.select().from(productUnits).where(and(eq(productUnits.productId, p.id), eq(productUnits.factor, 1))).get();
      if (!base) throw new BusinessError(`الصنف «${p.name}» بلا وحدة أساسية`, 'product.base_unit');
      lines.push({ productId: p.id, parts: [{ unitId: base.id, qty: finalQty }] });
    }
    let adjustment: { id: number; number: number; valueDelta: Agorot } | null = null;
    if (lines.length) {
      const posted = postStockCount(tx, { lines, userId: input.userId, notes: input.notes?.trim() || `جرد رقم ${s.number}: ${s.title}` });
      adjustment = { id: posted.id, number: posted.number, valueDelta: posted.valueDelta };
      for (const pl of posted.lines) {
        tx.update(stockCountLines).set({ valueDiff: pl.valueDelta ?? 0 })
          .where(and(eq(stockCountLines.sessionId, s.id), eq(stockCountLines.productId, pl.productId))).run();
      }
      if (approval.approvedBy) tx.update(stockAdjustments).set({ approvedByUserId: approval.approvedBy }).where(eq(stockAdjustments.id, posted.id)).run();
    }
    const now = Date.now();
    tx.update(stockCountSessions).set({
      status: 'posted', postedAt: now, postedBy: input.userId, approvedBy: approval.approvedBy ?? input.userId, adjustmentId: adjustment?.id ?? null, updatedAt: now,
    }).where(eq(stockCountSessions.id, s.id)).run();
    const sessionId = getOpenSession(tx)?.id ?? null;
    tx.insert(auditLog).values({
      userId: input.userId, approvedByUserId: approval.approvedBy, sessionId, action: 'stock.count_session.approve', entity: 'stock_count', entityId: s.id,
      after: { number: s.number, counted: counted.length, adjusted: lines.length, adjustment: adjustment?.number ?? null, valueDelta: adjustment?.valueDelta ?? 0, clamped },
    }).run();
    if (approval.approvedBy) auditApprovals(tx, { userId: input.userId, approvedBy: approval.approvedBy, actions: approval.approvedActions, sessionId, entity: 'stock_count', entityId: s.id });
    return { id: s.id, number: s.number, counted: counted.length, adjusted: lines.length, adjustmentNumber: adjustment?.number ?? null, valueDelta: adjustment?.valueDelta ?? 0, clamped };
  });
}
