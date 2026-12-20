import { and, eq } from 'drizzle-orm';
import { normalizePercent } from '@herzallah/shared';
import { auditLog, settings, users } from '../db/schema';
import { verifyPin } from './auth';
import { BusinessError, type DbLike } from './context';

/** Actions a cashier can only perform with the owner's PIN (configurable in settings.permissions.ownerPinRequired). */
export const GUARDED_ACTIONS = {
  'discount.over_limit': 'خصم أكبر من الحد المسموح للكاشير',
  'price.override': 'تعديل السعر يدوياً',
  'price.below_cost': 'البيع بأقل من سعر التكلفة',
  'tier.downgrade': 'التبديل إلى شريحة أسعار أرخص من شريحة العميل',
  'credit.over_limit': 'تجاوز الحد الائتماني للعميل',
  'credit.not_allowed': 'البيع الآجل',
  'stock.negative': 'البيع بدون مخزون كافٍ',
  'sale.return': 'مرتجع مبيعات',
  'invoice.void': 'إلغاء فاتورة',
  'expense.post': 'تسجيل مصروف',
  'fx.rate_override': 'تغيير سعر الصرف عن السعر المعتمد',
  'stock.count_approve': 'اعتماد الجرد وتسوية المخزون',
  'cash.negative_box': 'صرف مبلغ أكبر من رصيد الصندوق',
  'discount.settlement': 'خصم تسوية عند القبض',
  'return.price': 'تعديل سعر المرتجع',
  'refund.over_paid': 'مرتجع نقدي يتجاوز المدفوع على الفاتورة',
  'doc.backdate': 'تسجيل مستند بتاريخ يوم مغلق أو قديم',
  'party.transfer': 'تحويل رصيد بين حسابين',
} as const;
export type GuardedAction = keyof typeof GUARDED_ACTIONS;

/** Always behind the owner PIN for a cashier, whatever the saved permissions say (older installs lack them). */
const ALWAYS_GUARDED: GuardedAction[] = [
  'price.below_cost',
  'fx.rate_override',
  'stock.count_approve',
  'cash.negative_box',
  'return.price',
  'refund.over_paid',
  'doc.backdate',
  'party.transfer',
];

export interface Permissions {
  cashierMaxDiscountPercent: number;
  cashierCanSellOnCredit: boolean;
  cashierCanAddPaymentMethod: boolean;
  ownerPinRequired: string[];
}

const FALLBACK: Permissions = {
  cashierMaxDiscountPercent: 5,
  cashierCanSellOnCredit: true,
  cashierCanAddPaymentMethod: true,
  ownerPinRequired: Object.keys(GUARDED_ACTIONS).filter((action) => action !== 'expense.post'),
};

export function getPermissions(db: DbLike): Permissions {
  const row = db.select().from(settings).where(eq(settings.key, 'permissions')).get();
  const perms = { ...FALLBACK, ...((row?.value as Partial<Permissions>) ?? {}) };
  const saved = Array.isArray(perms.ownerPinRequired) ? perms.ownerPinRequired : FALLBACK.ownerPinRequired;
  return {
    ...perms,
    // a saved 7.555 % (older installs, hand-edited settings) must never break percentOf at the till
    cashierMaxDiscountPercent: normalizePercent(perms.cashierMaxDiscountPercent, FALLBACK.cashierMaxDiscountPercent),
    // «السماح بالبيع الآجل» off: a cashier's credit sale always needs the owner PIN, whatever the list says
    ownerPinRequired: [...new Set([...saved, ...ALWAYS_GUARDED, ...(perms.cashierCanSellOnCredit === false ? ['credit.not_allowed' as const] : [])])],
  };
}

// ---------------------------------------------------------------- PIN brute-force guard

export const MAX_PIN_FAILURES = 5;
/** Lock after each run of 5 wrong PINs on the same target: 1 min, then 5 min, then 15 min (the cap). */
export const PIN_LOCK_STEPS_MS = [60_000, 5 * 60_000, 15 * 60_000] as const;
export const PIN_LOCK_MS = PIN_LOCK_STEPS_MS[0];
/** A quiet day forgets the escalation: the next lock starts again at one minute. */
export const PIN_LEVEL_RESET_MS = 24 * 60 * 60_000;
/** settings key holding the counters, so a restart (or a crash) never resets them. */
export const PIN_THROTTLE_SETTING = 'security.pin_throttle';

/**
 * The counter a PIN attempt belongs to: the account whose PIN is being guessed. Every owner PIN (owner login and
 * every owner-PIN check: approvals, verify-owner, demo reset) shares one counter, so login and approvals together
 * give a guesser 5 tries per lock, not 5 + 5. A cashier login has its own counter.
 */
export const OWNER_PIN_KEY = 'pin:owner';
export const userPinKey = (userId: number) => `pin:user:${userId}`;

interface PinFailure { count: number; level: number; lockedUntil: number; lastFailAt: number }
interface SqliteLike { inTransaction: boolean; prepare(sql: string): { run(...p: unknown[]): unknown; get(...p: unknown[]): unknown } }

/**
 * Wrong-PIN counters with an escalating lock, persisted in `settings` (key `security.pin_throttle`).
 * The counters live in memory and are written with the raw connection only outside a transaction (a service that
 * refuses a wrong PIN rolls its transaction back, which must not roll the failure back too): inside one, the write
 * is deferred to the next tick, after the synchronous transaction has ended.
 */
export class PinThrottle {
  private failures = new Map<string, PinFailure>();
  private flushScheduled = false;

  constructor(private readonly sqlite?: SqliteLike) {
    if (!sqlite) return;
    try {
      const row = sqlite.prepare('SELECT value FROM settings WHERE key = ?').get(PIN_THROTTLE_SETTING) as { value: string } | undefined;
      const saved = row ? (JSON.parse(row.value) as Record<string, Partial<PinFailure>>) : {};
      for (const [key, f] of Object.entries(saved)) {
        if (typeof f?.count !== 'number' || typeof f.lockedUntil !== 'number') continue;
        this.failures.set(key, { count: f.count, level: f.level ?? 0, lockedUntil: f.lockedUntil, lastFailAt: f.lastFailAt ?? 0 });
      }
    } catch { /* an unreadable value starts clean; never blocks a login */ }
  }

  /** Throws `auth.locked` while the key is locked (even for the right PIN). */
  check(key: string) {
    const f = this.failures.get(key);
    const now = Date.now();
    if (f && f.lockedUntil > now) {
      const seconds = Math.ceil((f.lockedUntil - now) / 1000);
      const wait = seconds > 90 ? `${Math.ceil(seconds / 60)} دقيقة` : `${seconds} ثانية`;
      throw new BusinessError(`محاولات كثيرة خاطئة. حاول بعد ${wait}`, 'auth.locked');
    }
  }

  fail(key: string) {
    const now = Date.now();
    const f = this.failures.get(key) ?? { count: 0, level: 0, lockedUntil: 0, lastFailAt: 0 };
    if (f.lastFailAt && now - f.lastFailAt > PIN_LEVEL_RESET_MS) { f.level = 0; f.count = 0; }
    f.count += 1;
    f.lastFailAt = now;
    if (f.count >= MAX_PIN_FAILURES) {
      f.lockedUntil = now + PIN_LOCK_STEPS_MS[Math.min(f.level, PIN_LOCK_STEPS_MS.length - 1)]!;
      f.level += 1;
      f.count = 0;
    }
    this.failures.set(key, f);
    this.persist();
  }

  ok(key: string) {
    if (this.failures.delete(key)) this.persist();
  }

  /** For tests and the settings screen: the current state of one counter. */
  state(key: string): PinFailure | undefined {
    const f = this.failures.get(key);
    return f ? { ...f } : undefined;
  }

  private persist() {
    if (!this.sqlite) return;
    if (this.sqlite.inTransaction) {
      if (this.flushScheduled) return;
      this.flushScheduled = true;
      setImmediate(() => { this.flushScheduled = false; this.persist(); });
      return;
    }
    try {
      this.sqlite.prepare(
        'INSERT INTO settings (key, value, created_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, created_at = excluded.created_at',
      ).run(PIN_THROTTLE_SETTING, JSON.stringify(Object.fromEntries(this.failures)), Date.now());
    } catch { /* closed database (shutdown): the in-memory counter still applies */ }
  }
}

/**
 * One throttle per database. A transaction (and every savepoint) shares the root drizzle `session`,
 * so a failure counted inside a rolled-back transaction still counts.
 */
const throttles = new WeakMap<object, PinThrottle>();
export function pinThrottle(db: DbLike): PinThrottle {
  const session = (db as unknown as { session?: { client?: SqliteLike } }).session;
  const key = (session ?? db) as object;
  let t = throttles.get(key);
  if (!t) throttles.set(key, (t = new PinThrottle(session?.client)));
  return t;
}

export function getActiveUser(db: DbLike, userId: number) {
  const u = db.select().from(users).where(and(eq(users.id, userId), eq(users.active, true))).get();
  if (!u) throw new BusinessError('المستخدم غير موجود أو موقوف', 'auth.user_invalid');
  return u;
}

/**
 * Returns the id of the active owner whose PIN matches, or null. Every path that accepts an owner PIN goes
 * through here, so the brute-force guard applies everywhere: wrong owner PINs (from any user, and wrong owner
 * logins too) share one counter, and while it is locked every owner-PIN check gets `auth.locked`, even with the
 * right PIN. `actorId` stays in the signature for the call sites' context.
 */
export function verifyOwnerPin(db: DbLike, pin: string | undefined, _actorId: number): number | null {
  if (!pin) return null;
  const throttle = pinThrottle(db);
  const key = OWNER_PIN_KEY;
  throttle.check(key);
  const owners = db.select().from(users).where(and(eq(users.role, 'owner'), eq(users.active, true))).all();
  const ownerId = owners.find((o) => verifyPin(pin, o.pinHash))?.id ?? null;
  if (ownerId) throttle.ok(key);
  else throttle.fail(key);
  return ownerId;
}

/** Thrown when an action needs the owner PIN; `actions` tells the UI what to show in the PIN window. */
export class OwnerApprovalRequired extends BusinessError {
  constructor(readonly actions: GuardedAction[]) {
    super(`هذه العملية تحتاج رمز المالك: ${actions.map((a) => GUARDED_ACTIONS[a]).join('، ')}`, 'auth.owner_required');
  }
}

/**
 * Central gate. `needed` = guarded actions this request triggers. Owners pass. Cashiers pass for actions
 * the owner has not put behind the PIN; otherwise a valid owner PIN is required, and each approved action
 * is written to audit_log with approved_by_user_id (the dashboard counts these, spec §19.4).
 * Returns the approving owner id (or null when no approval was needed).
 */
export function authorize(
  db: DbLike,
  input: {
    userId: number;
    needed: GuardedAction[];
    ownerPin?: string;
    sessionId?: number | null;
    entity?: string;
    details?: Record<string, unknown>;
  },
): { approvedBy: number | null; approvedActions: GuardedAction[] } {
  const user = getActiveUser(db, input.userId);
  const unique = [...new Set(input.needed)];
  if (user.role === 'owner' || unique.length === 0) return { approvedBy: null, approvedActions: [] };
  const perms = getPermissions(db);
  const gated = unique.filter((a) => perms.ownerPinRequired.includes(a));
  if (gated.length === 0) return { approvedBy: null, approvedActions: [] };
  const ownerId = verifyOwnerPin(db, input.ownerPin, input.userId);
  if (!ownerId) {
    if (input.ownerPin) throw new BusinessError('رمز المالك غير صحيح', 'auth.owner_pin_wrong');
    throw new OwnerApprovalRequired(gated);
  }
  return { approvedBy: ownerId, approvedActions: gated };
}

/**
 * Requires the actor to be an active owner AND re-verifies the owner PIN (used for high-risk
 * operations like backdating into a closed/old day or cash refund above paid amount).
 */
export function requireOwnerWithPin(
  db: DbLike,
  input: { userId: number; action: GuardedAction; ownerPin?: string },
): number {
  const user = getActiveUser(db, input.userId);
  if (user.role !== 'owner') {
    throw new BusinessError('هذه العملية متاحة للمالك فقط', 'auth.forbidden');
  }
  const ownerId = verifyOwnerPin(db, input.ownerPin, input.userId);
  if (!ownerId) {
    if (input.ownerPin) throw new BusinessError('رمز المالك غير صحيح', 'auth.owner_pin_wrong');
    throw new OwnerApprovalRequired([input.action]);
  }
  return ownerId;
}

export function auditApprovals(
  db: DbLike,
  input: { userId: number; approvedBy: number; actions: GuardedAction[]; sessionId?: number | null; entity: string; entityId: number; details?: Record<string, unknown> },
): void {
  for (const action of input.actions) {
    db.insert(auditLog)
      .values({
        userId: input.userId, approvedByUserId: input.approvedBy, sessionId: input.sessionId ?? null,
        action, entity: input.entity, entityId: input.entityId, after: input.details ?? null,
      })
      .run();
  }
}
