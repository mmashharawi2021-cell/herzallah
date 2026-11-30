import { and, eq } from 'drizzle-orm';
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
} as const;
export type GuardedAction = keyof typeof GUARDED_ACTIONS;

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
  if (Array.isArray(perms.ownerPinRequired) && !perms.ownerPinRequired.includes('price.below_cost')) {
    perms.ownerPinRequired.push('price.below_cost');
  }
  return perms;
}

export function getActiveUser(db: DbLike, userId: number) {
  const u = db.select().from(users).where(and(eq(users.id, userId), eq(users.active, true))).get();
  if (!u) throw new BusinessError('المستخدم غير موجود أو موقوف', 'auth.user_invalid');
  return u;
}

/** Returns the id of the active owner whose PIN matches, or null. */
export function verifyOwnerPin(db: DbLike, pin: string | undefined): number | null {
  if (!pin) return null;
  const owners = db.select().from(users).where(and(eq(users.role, 'owner'), eq(users.active, true))).all();
  return owners.find((o) => verifyPin(pin, o.pinHash))?.id ?? null;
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
  const ownerId = verifyOwnerPin(db, input.ownerPin);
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
