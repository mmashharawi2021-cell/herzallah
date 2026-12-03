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
} as const;
export type GuardedAction = keyof typeof GUARDED_ACTIONS;

/** Always behind the owner PIN for a cashier, whatever the saved permissions say (older installs lack them). */
const ALWAYS_GUARDED: GuardedAction[] = ['price.below_cost', 'fx.rate_override', 'stock.count_approve', 'cash.negative_box'];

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
export const PIN_LOCK_MS = 60_000;

/** 5 wrong PINs lock that key for a minute. In memory: a restart clears it (the app restarts rarely, PINs are 4–8 digits). */
export class PinThrottle {
  private failures = new Map<string, { count: number; lockedUntil: number }>();
  check(key: string) {
    const f = this.failures.get(key);
    if (f && f.lockedUntil > Date.now()) {
      throw new BusinessError(`محاولات كثيرة خاطئة. حاول بعد ${Math.ceil((f.lockedUntil - Date.now()) / 1000)} ثانية`, 'auth.locked');
    }
  }
  fail(key: string) {
    const f = this.failures.get(key) ?? { count: 0, lockedUntil: 0 };
    f.count += 1;
    if (f.count >= MAX_PIN_FAILURES) {
      f.count = 0;
      f.lockedUntil = Date.now() + PIN_LOCK_MS;
    }
    this.failures.set(key, f);
  }
  ok(key: string) {
    this.failures.delete(key);
  }
}

/**
 * One throttle per database. A transaction (and every savepoint) shares the root drizzle `session`,
 * so a failure counted inside a rolled-back transaction still counts.
 */
const throttles = new WeakMap<object, PinThrottle>();
export function pinThrottle(db: DbLike): PinThrottle {
  const key = ((db as unknown as { session?: object }).session ?? db) as object;
  let t = throttles.get(key);
  if (!t) throttles.set(key, (t = new PinThrottle()));
  return t;
}

export function getActiveUser(db: DbLike, userId: number) {
  const u = db.select().from(users).where(and(eq(users.id, userId), eq(users.active, true))).get();
  if (!u) throw new BusinessError('المستخدم غير موجود أو موقوف', 'auth.user_invalid');
  return u;
}

/**
 * Returns the id of the active owner whose PIN matches, or null. Every path that accepts an owner PIN goes
 * through here, so the brute-force guard applies everywhere: wrong PINs are counted per requesting user
 * (`actorId`), and a locked user gets `auth.locked` even with the right PIN until the lock expires.
 */
export function verifyOwnerPin(db: DbLike, pin: string | undefined, actorId: number): number | null {
  if (!pin) return null;
  const throttle = pinThrottle(db);
  const key = `owner:${actorId}`;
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
