import { and, eq } from 'drizzle-orm';
import { cashSessions } from '../db/schema';
import { getActiveUser, requireOwnerWithPin } from './authz';
import { businessDate } from './cash';
import { addDays, BusinessError, today, type DbLike } from './context';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Guards document posting dates (plan v1.6.0):
 *  - Invalid format or future date (> today and > open business date): rejected.
 *  - Open business date (or today): allowed for any active user.
 *  - Past date within 30 days on a non-closed day: allowed for owner, rejected for cashier.
 *  - Closed cash session date OR older than 30 days: requires owner + ownerPin (`doc.backdate`) + reason,
 *    and returns `backdated: true` so the caller records it in `audit_log`.
 */
export function assertPostingDate(
  db: DbLike,
  input: { date: string; userId: number; ownerPin?: string; reason?: string | null },
): { date: string; backdated: boolean; approvedBy: number | null } {
  const d = input.date?.trim();
  if (!d || !ISO_DATE.test(d)) {
    throw new BusinessError('تاريخ غير صالح', 'date.invalid');
  }
  // Verify calendar validity (e.g. reject 2026-02-31)
  const [y, m, day] = d.split('-').map(Number);
  const dt = new Date(y!, m! - 1, day!);
  if (dt.getFullYear() !== y || dt.getMonth() !== m! - 1 || dt.getDate() !== day) {
    throw new BusinessError('تاريخ غير صالح', 'date.invalid');
  }

  const openDate = businessDate(db);
  const calToday = today();
  const maxAllowed = openDate > calToday ? openDate : calToday;

  if (d > maxAllowed) {
    throw new BusinessError('لا يمكن تسجيل مستند بتاريخ مستقبلي', 'date.future');
  }

  // Same as open business date (or today if no open session) → always allowed
  if (d === openDate || d === calToday) {
    return { date: d, backdated: false, approvedBy: null };
  }

  // Past date
  const user = getActiveUser(db, input.userId);
  if (user.role !== 'owner') {
    throw new BusinessError('التسجيل بتاريخ سابق متاح للمالك فقط', 'auth.forbidden');
  }

  const oldestNormal = addDays(maxAllowed, -30);
  const closedSession = db
    .select({ id: cashSessions.id })
    .from(cashSessions)
    .where(and(eq(cashSessions.businessDate, d), eq(cashSessions.status, 'closed')))
    .get();

  const needsBackdateApproval = Boolean(closedSession) || d < oldestNormal;
  if (!needsBackdateApproval) {
    return { date: d, backdated: false, approvedBy: null };
  }

  if (!input.reason?.trim()) {
    throw new BusinessError(
      closedSession ? 'التاريخ يعود ليوم مغلق — أدخل سبب التسجيل بأثر رجعي' : 'التاريخ أقدم من 30 يوماً — أدخل سبب التسجيل بأثر رجعي',
      'date.backdate_reason_required',
    );
  }
  const approvedBy = requireOwnerWithPin(db, { userId: input.userId, action: 'doc.backdate', ownerPin: input.ownerPin });
  return { date: d, backdated: true, approvedBy };
}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Local current time as HH:mm. */
export function currentTimeHHMM(): string {
  const now = new Date();
  return `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
}

/**
 * Validates optional document time `HH:mm` (D7):
 *  - If omitted, defaults to current local HH:mm.
 *  - Format must be HH:mm (00:00–23:59).
 *  - If `date === today()`, rejects a future time (> current HH:mm).
 */
export function assertDocTime(date: string, docAt?: string | null): string {
  if (!docAt || !docAt.trim()) return currentTimeHHMM();
  const t = docAt.trim();
  if (!HHMM.test(t)) throw new BusinessError('صيغة الوقت غير صالحة (المطلوب HH:mm)', 'time.invalid');
  if (date === today() && t > currentTimeHHMM()) {
    throw new BusinessError('لا يمكن تسجيل مستند بوقت مستقبلي', 'time.future');
  }
  return t;
}

