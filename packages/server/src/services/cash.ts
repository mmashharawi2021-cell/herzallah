import { and, eq, inArray, sql } from 'drizzle-orm';
import { formatForeign, RATE_SCALE, toIls, type Agorot, type Currency } from '@herzallah/shared';
import { auditLog, cashSessions, cashTransactions, exchangeRates, paymentMethods, sessionCounts, settings, users } from '../db/schema';
import { getActiveUser } from './authz';
import { BusinessError, today, type DbLike } from './context';

export interface PaymentInput {
  methodId: number;
  /** Amount in the method's currency minor units (agorot / cents / fils). */
  amount: number;
  /**
   * USD/JOD only: ILS per 1 unit × 1,000,000. Omit to use the stored rate (exchange_rates). A rate that differs
   * from the stored one is an override: a cashier needs the owner PIN (`fx.rate_override`).
   */
  rateMicro?: number;
  reference?: string;
}

export interface ResolvedPayment extends PaymentInput {
  currency: Currency;
  kind: 'cash' | 'electronic';
  rateMicro: number;
  ilsAmount: Agorot;
  /** The rate differs from the stored rate (or none is stored). */
  rateOverride?: boolean;
}

/** `['fx.rate_override']` when any payment line deviates from the stored exchange rate — add it to `authorize(... needed)`. */
export function fxOverrideActions(payments: ResolvedPayment[]): 'fx.rate_override'[] {
  return payments.some((p) => p.rateOverride) ? ['fx.rate_override'] : [];
}

export function getOpenSession(db: DbLike) {
  return db.select().from(cashSessions).where(eq(cashSessions.status, 'open')).get();
}

/**
 * The accounting date of new documents: the open day's business date (a day left open past midnight keeps its
 * date, like its expenses and its daily close), or the calendar date when no day is open.
 */
export function businessDate(db: DbLike): string {
  return getOpenSession(db)?.businessDate ?? today();
}

export function requireOpenSession(db: DbLike) {
  const s = getOpenSession(db);
  if (!s) throw new BusinessError('لا يوجد يوم مفتوح. افتح اليوم أولاً.', 'session.none_open');
  return s;
}

/**
 * Opens the shop day (spec §11). Fails if a session is already open (DB enforces one open session).
 * `floats` = opening cash per box in that box's currency minor units.
 */
export function openSession(
  db: DbLike,
  input: { userId: number; businessDate?: string; floats?: { methodId: number; amount: number }[] },
): number {
  return db.transaction((tx) => {
    if (getOpenSession(tx)) throw new BusinessError('يوجد يوم مفتوح بالفعل. أغلقه قبل فتح يوم جديد.', 'session.already_open');
    const id = tx
      .insert(cashSessions)
      .values({ businessDate: input.businessDate ?? today(), openedBy: input.userId })
      .returning({ id: cashSessions.id })
      .get().id;
    const floats = new Map((input.floats ?? []).map((f) => [f.methodId, f.amount]));
    const boxes = tx.select().from(paymentMethods).where(sql`${paymentMethods.kind} <> 'credit' AND ${paymentMethods.active} = 1`).all();
    for (const b of boxes) {
      tx.insert(sessionCounts).values({ sessionId: id, paymentMethodId: b.id, openingAmount: floats.get(b.id) ?? 0 }).run();
    }
    return id;
  });
}

/** «العملات المفعّلة» from the settings (a missing key = active). */
function activeCurrencies(db: DbLike): Partial<Record<Currency, boolean>> {
  const value = db.select().from(settings).where(eq(settings.key, 'currencies')).get()?.value;
  return value && typeof value === 'object' ? (value as Partial<Record<Currency, boolean>>) : {};
}

/** Validates payment lines and converts them to ILS. Credit (آجل) is never a payment line — it is the unpaid remainder. */
export function resolvePayments(db: DbLike, payments: PaymentInput[]): ResolvedPayment[] {
  const currencies = payments.length > 0 ? activeCurrencies(db) : {};
  return payments.map((p) => {
    const m = db.select().from(paymentMethods).where(eq(paymentMethods.id, p.methodId)).get();
    if (!m || !m.active) throw new BusinessError('طريقة الدفع غير موجودة أو موقوفة', 'payment.method_invalid');
    if (m.kind === 'credit') throw new BusinessError('الآجل ليس دفعة؛ المتبقي يُسجَّل على الحساب تلقائياً', 'payment.credit_line');
    if (currencies[m.currency as Currency] === false) {
      throw new BusinessError(`عملة «${m.name}» موقوفة في الإعدادات (العملات)`, 'payment.currency_disabled');
    }
    if (!Number.isSafeInteger(p.amount) || p.amount <= 0) throw new BusinessError('مبلغ الدفعة يجب أن يكون أكبر من صفر', 'payment.amount');
    const currency = m.currency as Currency;
    let rateMicro = RATE_SCALE;
    let rateOverride = false;
    if (currency !== 'ILS') {
      const stored = db.select().from(exchangeRates).where(eq(exchangeRates.currency, currency)).get()?.rateMicro;
      if (p.rateMicro === undefined || p.rateMicro === null) {
        if (!stored) throw new BusinessError(`أدخل سعر صرف ${m.name}`, 'payment.rate_missing');
        rateMicro = stored;
      } else {
        if (!Number.isSafeInteger(p.rateMicro) || p.rateMicro <= 0) {
          throw new BusinessError('سعر الصرف غير صالح', 'payment.rate_invalid');
        }
        rateMicro = p.rateMicro;
        rateOverride = rateMicro !== stored;
      }
    }
    const ilsAmount = toIls(p.amount, currency, rateMicro);
    if (!Number.isSafeInteger(ilsAmount)) throw new BusinessError('المبلغ المعادل بالشيكل كبير جداً', 'payment.amount');
    return { ...p, currency, kind: m.kind as 'cash' | 'electronic', rateMicro, ilsAmount, rateOverride };
  });
}

/**
 * Writes one cash_transactions row per payment line. A new rate typed by the owner becomes the stored rate;
 * a cashier's owner-approved override applies to that document only, and refunds/voids (which replay the
 * original rate) never touch the stored rate.
 */
export function recordCash(
  db: DbLike,
  input: { sessionId: number; direction: 'in' | 'out'; docType: string; docId: number; userId: number; payments: ResolvedPayment[] },
): void {
  const byOwner = input.payments.some((p) => p.rateOverride)
    && db.select({ role: users.role }).from(users).where(eq(users.id, input.userId)).get()?.role === 'owner';
  for (const p of input.payments) {
    db.insert(cashTransactions)
      .values({
        sessionId: input.sessionId, paymentMethodId: p.methodId, direction: input.direction, currency: p.currency,
        foreignAmount: p.amount, exchangeRateMicro: p.rateMicro, ilsAmount: p.ilsAmount,
        docType: input.docType, docId: input.docId, reference: p.reference ?? null, userId: input.userId,
      })
      .run();
    if (p.currency !== 'ILS' && p.rateOverride && byOwner) {
      db.insert(exchangeRates)
        .values({ currency: p.currency, rateMicro: p.rateMicro, updatedBy: input.userId })
        .onConflictDoUpdate({ target: exchangeRates.currency, set: { rateMicro: p.rateMicro, updatedBy: input.userId, updatedAt: Date.now() } })
        .run();
    }
  }
}

/** Expected balance of a box in its own currency minor units: opening float + in − out for that session. */
export function boxBalance(db: DbLike, sessionId: number, methodId: number): number {
  const opening =
    db.select({ v: sessionCounts.openingAmount }).from(sessionCounts)
      .where(and(eq(sessionCounts.sessionId, sessionId), eq(sessionCounts.paymentMethodId, methodId))).get()?.v ?? 0;
  const moved = db.get<{ v: number | null }>(sql`
    SELECT SUM(CASE WHEN direction = 'in' THEN foreign_amount ELSE -foreign_amount END) AS v
    FROM cash_transactions WHERE session_id = ${sessionId} AND payment_method_id = ${methodId}`);
  return opening + (moved.v ?? 0);
}

/**
 * Money about to leave boxes (refunds, expenses, supplier payments): a box never goes below zero silently.
 * A cashier gets `['cash.negative_box']` to add to `authorize` (the owner PIN approves it, audited); an owner must
 * confirm explicitly with `allowNegativeBox` (otherwise `cash.box_short`), and that override is written to audit_log.
 */
export function negativeBoxActions(
  db: DbLike,
  input: {
    sessionId: number; userId: number; docType: string; allowNegativeBox?: boolean;
    payments: Pick<ResolvedPayment, 'methodId' | 'amount' | 'currency'>[];
  },
): 'cash.negative_box'[] {
  const out = new Map<number, { amount: number; currency: Currency }>();
  for (const p of input.payments) {
    const o = out.get(p.methodId) ?? { amount: 0, currency: p.currency };
    o.amount += p.amount;
    out.set(p.methodId, o);
  }
  const short = [...out]
    .map(([methodId, o]) => ({ methodId, ...o, balance: boxBalance(db, input.sessionId, methodId) }))
    .filter((b) => b.amount > b.balance);
  if (short.length === 0) return [];
  if (getActiveUser(db, input.userId).role !== 'owner') return ['cash.negative_box'];
  if (!input.allowNegativeBox) {
    const text = short.map((b) => {
      const name = db.select({ name: paymentMethods.name }).from(paymentMethods).where(eq(paymentMethods.id, b.methodId)).get()?.name ?? '';
      return `«${name}» فيه ${formatForeign(b.balance, b.currency)} والمطلوب ${formatForeign(b.amount, b.currency)}`;
    }).join('، ');
    throw new BusinessError(`رصيد الصندوق غير كافٍ: ${text}. سيصبح رصيده سالباً.`, 'cash.box_short');
  }
  for (const b of short) {
    db.insert(auditLog).values({
      userId: input.userId, sessionId: input.sessionId, action: 'cash.negative_box', entity: 'payment_method', entityId: b.methodId,
      after: { docType: input.docType, amount: b.amount, balanceBefore: b.balance, currency: b.currency },
    }).run();
  }
  return [];
}

/** All boxes of a session with their expected balance (box currency minor units). */
export function sessionBoxes(db: DbLike, sessionId: number) {
  const rows = db
    .select({ methodId: sessionCounts.paymentMethodId, name: paymentMethods.name, kind: paymentMethods.kind, currency: paymentMethods.currency, sort: paymentMethods.sort, opening: sessionCounts.openingAmount, counted: sessionCounts.countedAmount, variance: sessionCounts.variance })
    .from(sessionCounts)
    .innerJoin(paymentMethods, eq(paymentMethods.id, sessionCounts.paymentMethodId))
    .where(eq(sessionCounts.sessionId, sessionId))
    .orderBy(paymentMethods.sort)
    .all();
  const totals = db.all<{ methodId: number; incoming: number; outgoing: number }>(sql`
    SELECT payment_method_id AS methodId,
      SUM(CASE WHEN direction = 'in' THEN foreign_amount ELSE 0 END) AS incoming,
      SUM(CASE WHEN direction = 'out' THEN foreign_amount ELSE 0 END) AS outgoing
    FROM cash_transactions WHERE session_id = ${sessionId} GROUP BY payment_method_id`);
  const byMethod = new Map(totals.map((row) => [row.methodId, row]));
  // A box that moved money in this session without a count row (e.g. re-activated after the day was opened)
  // still belongs to the close: opening 0.
  const listed = new Set(rows.map((r) => r.methodId));
  const extra = totals.filter((t) => !listed.has(t.methodId));
  if (extra.length > 0) {
    const methods = db.select().from(paymentMethods).where(inArray(paymentMethods.id, extra.map((t) => t.methodId))).all();
    rows.push(...methods.map((m) => ({ methodId: m.id, name: m.name, kind: m.kind, currency: m.currency, sort: m.sort, opening: 0, counted: null, variance: null })));
    rows.sort((a, b) => a.sort - b.sort || a.methodId - b.methodId);
  }
  return rows.map((r) => {
    const { incoming = 0, outgoing = 0 } = byMethod.get(r.methodId) ?? {};
    return { ...r, incoming, outgoing, currency: r.currency as Currency, expected: r.opening + incoming - outgoing };
  });
}

/**
 * Daily close with counting (spec §11): stores expected / counted / variance per box (in the box currency,
 * so USD and JOD reconcile against the physical notes) and closes the session.
 */
export function closeSession(
  db: DbLike,
  input: { userId: number; counts: { methodId: number; counted: number }[]; notes?: string },
): { sessionId: number; boxes: { methodId: number; expected: number; counted: number; variance: number }[] } {
  return db.transaction((tx) => {
    const session = requireOpenSession(tx);
    const counted = new Map(input.counts.map((c) => [c.methodId, c.counted]));
    const boxes = sessionBoxes(tx, session.id).map((b) => {
      const c = counted.get(b.methodId);
      if (c === undefined || !Number.isSafeInteger(c) || c < 0) {
        throw new BusinessError(`أدخل المبلغ الفعلي في صندوق "${b.name}"`, 'session.count_missing');
      }
      ensureSessionBox(tx, session.id, b.methodId);
      tx.update(sessionCounts)
        .set({ expectedAmount: b.expected, countedAmount: c, variance: c - b.expected })
        .where(and(eq(sessionCounts.sessionId, session.id), eq(sessionCounts.paymentMethodId, b.methodId)))
        .run();
      return { methodId: b.methodId, expected: b.expected, counted: c, variance: c - b.expected };
    });
    tx.update(cashSessions)
      .set({ status: 'closed', closedAt: Date.now(), closedBy: input.userId, notes: input.notes ?? null })
      .where(eq(cashSessions.id, session.id))
      .run();
    return { sessionId: session.id, boxes };
  });
}

/** Adds the box to a session's daily close (opening 0) if it is not there yet. */
export function ensureSessionBox(db: DbLike, sessionId: number, methodId: number) {
  const has = db.select({ id: sessionCounts.id }).from(sessionCounts)
    .where(and(eq(sessionCounts.sessionId, sessionId), eq(sessionCounts.paymentMethodId, methodId))).get();
  if (!has) db.insert(sessionCounts).values({ sessionId, paymentMethodId: methodId, openingAmount: 0 }).run();
}

/** Adds an electronic payment method (wallet / bank app) — allowed from the payment screen (spec §7.3). */
export function createPaymentMethod(db: DbLike, input: { name: string; userId: number }) {
  const name = input.name.trim();
  if (!name || name.length > 40) throw new BusinessError('اسم طريقة الدفع غير صالح', 'payment.method_name');
  if (db.select().from(paymentMethods).where(eq(paymentMethods.name, name)).get()) throw new BusinessError('طريقة الدفع موجودة مسبقاً', 'payment.method_exists');
  return db.transaction((tx) => {
    const sort = (tx.get<{ s: number | null }>(sql`SELECT MAX(sort) AS s FROM payment_methods WHERE kind <> 'credit'`).s ?? 0) + 1;
    const id = tx.insert(paymentMethods).values({ name, kind: 'electronic', currency: 'ILS', sort, createdBy: input.userId }).returning({ id: paymentMethods.id }).get().id;
    // a box for the open session so it shows in the daily close
    const s = getOpenSession(tx);
    if (s) tx.insert(sessionCounts).values({ sessionId: s.id, paymentMethodId: id, openingAmount: 0 }).run();
    return { id, name };
  });
}

export function listExchangeRates(db: DbLike) {
  return db.select().from(exchangeRates).all();
}
