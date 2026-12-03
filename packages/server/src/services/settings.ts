import { and, eq, ne, sql } from 'drizzle-orm';
import { DEFAULT_PRICING, type PricingMargins } from '@herzallah/shared';
import { auditLog, exchangeRates, paymentMethods, sessionCounts, settings, users } from '../db/schema';
import { DEFAULT_PINS, DEFAULT_SETTINGS } from '../seed/defaults';
import { hashPin, verifyPin } from './auth';
import { GUARDED_ACTIONS } from './authz';
import { ensureSessionBox, getOpenSession } from './cash';
import { BusinessError, type DbLike } from './context';

type SettingKey = 'shop' | 'priceTierNames' | 'permissions' | 'alerts' | 'printers' | 'backup' | 'currencies' | 'pricing';

function valueOf<T>(db: DbLike, key: SettingKey, fallback: T): T {
  return (db.select().from(settings).where(eq(settings.key, key)).get()?.value as T | undefined) ?? fallback;
}

function saveSetting(db: DbLike, key: SettingKey, value: unknown, userId: number) {
  const before = db.select().from(settings).where(eq(settings.key, key)).get()?.value ?? null;
  db.transaction((tx) => {
    tx.insert(settings).values({ key, value }).onConflictDoUpdate({ target: settings.key, set: { value, updatedAt: Date.now() } }).run();
    tx.insert(auditLog).values({ userId, action: 'settings.update', entity: 'setting', before, after: { key, value: key === 'backup' ? 'تم تحديث إعدادات النسخ الاحتياطي' : value } }).run();
  });
}

export type TierNames = { retail: string; wholesale: string; super_wholesale: string };

/** The price-tier names the owner saved in Settings (defaults for any missing/empty one) — used by every screen, print and report (3.9). */
export function getTierNames(db: DbLike): TierNames {
  const saved = valueOf<Partial<TierNames>>(db, 'priceTierNames', {});
  const defaults = DEFAULT_SETTINGS.priceTierNames as TierNames;
  const pick = (k: keyof TierNames) => (typeof saved?.[k] === 'string' && saved[k]!.trim() ? saved[k]!.trim() : defaults[k]);
  return { retail: pick('retail'), wholesale: pick('wholesale'), super_wholesale: pick('super_wholesale') };
}

export function getSettingsDashboard(db: DbLike) {
  const backup = valueOf(db, 'backup', DEFAULT_SETTINGS.backup) as { localFolder?: string | null; keep?: number; supabase?: { url?: string | null; key?: string | null; bucket?: string; enabled?: boolean } };
  return {
    shop: valueOf(db, 'shop', DEFAULT_SETTINGS.shop),
    priceTierNames: valueOf(db, 'priceTierNames', DEFAULT_SETTINGS.priceTierNames),
    permissions: valueOf(db, 'permissions', DEFAULT_SETTINGS.permissions),
    alerts: valueOf(db, 'alerts', DEFAULT_SETTINGS.alerts),
    pricing: getPricingSettings(db),
    printers: valueOf(db, 'printers', DEFAULT_SETTINGS.printers),
    currencies: valueOf(db, 'currencies', { ILS: true, USD: true, JOD: true }),
    backup: {
      localFolder: backup.localFolder ?? null, keep: 30,
      supabase: { url: backup.supabase?.url ?? null, bucket: backup.supabase?.bucket ?? 'backups', enabled: backup.supabase?.enabled ?? false, keyConfigured: !!backup.supabase?.key },
    },
    users: db.select({ id: users.id, name: users.name, role: users.role, active: users.active, pinHash: users.pinHash }).from(users).orderBy(users.id).all()
      .map(({ pinHash, ...user }) => ({ ...user, defaultPin: verifyPin(DEFAULT_PINS[user.role], pinHash) })),
    paymentMethods: db.select().from(paymentMethods).orderBy(paymentMethods.sort, paymentMethods.id).all(),
    exchangeRates: db.select().from(exchangeRates).all(),
    guardedActions: GUARDED_ACTIONS,
  };
}

/** «نسب الربح الافتراضية»: profit per tier in basis points, used to suggest selling prices from the purchase cost. */
export function getPricingSettings(db: DbLike): PricingMargins {
  return { ...DEFAULT_PRICING, ...(valueOf(db, 'pricing', DEFAULT_PRICING) as Partial<PricingMargins>) };
}

export function updatePricingSettings(db: DbLike, input: PricingMargins, userId: number) {
  saveSetting(db, 'pricing', input, userId);
  return getPricingSettings(db);
}

export function updateProfileSettings(db: DbLike, input: {
  shop: Record<string, unknown>; priceTierNames: Record<string, string>; printers: Record<string, string | null>;
}, userId: number) {
  db.transaction((tx) => {
    saveSetting(tx, 'shop', input.shop, userId);
    saveSetting(tx, 'priceTierNames', input.priceTierNames, userId);
    saveSetting(tx, 'printers', input.printers, userId);
  });
}

export function updateSecuritySettings(db: DbLike, input: {
  permissions: { cashierMaxDiscountPercent: number; cashierCanSellOnCredit: boolean; cashierCanAddPaymentMethod: boolean; ownerPinRequired: string[] };
  alerts: { expiryDays: number; ownerPinDailyThreshold: number };
}, userId: number) {
  const allowed = new Set(Object.keys(GUARDED_ACTIONS));
  if (input.permissions.ownerPinRequired.some((action) => !allowed.has(action))) throw new BusinessError('إجراء صلاحية غير معروف', 'settings.permission');
  db.transaction((tx) => {
    saveSetting(tx, 'permissions', input.permissions, userId);
    saveSetting(tx, 'alerts', input.alerts, userId);
  });
}

export function createUser(db: DbLike, input: { name: string; role: 'owner' | 'cashier'; pin: string }, userId: number) {
  const name = input.name.trim();
  if (db.select().from(users).where(eq(users.name, name)).get()) throw new BusinessError('اسم المستخدم موجود مسبقاً', 'user.exists');
  return db.transaction((tx) => {
    const id = tx.insert(users).values({ name, role: input.role, pinHash: hashPin(input.pin) }).returning({ id: users.id }).get().id;
    tx.insert(auditLog).values({ userId, action: 'user.create', entity: 'user', entityId: id, after: { name, role: input.role } }).run();
    return { id };
  });
}

export function updateUser(db: DbLike, id: number, input: { name?: string; active?: boolean; pin?: string }, userId: number) {
  const before = db.select().from(users).where(eq(users.id, id)).get();
  if (!before) throw new BusinessError('المستخدم غير موجود', 'user.not_found');
  if (input.active === false && before.role === 'owner') {
    const other = db.select().from(users).where(and(eq(users.role, 'owner'), eq(users.active, true), ne(users.id, id))).get();
    if (!other) throw new BusinessError('لا يمكن إيقاف المالك الوحيد', 'user.last_owner');
  }
  const name = input.name?.trim();
  if (name && db.select().from(users).where(and(eq(users.name, name), ne(users.id, id))).get()) throw new BusinessError('اسم المستخدم موجود مسبقاً', 'user.exists');
  const changes = { ...(name ? { name } : {}), ...(input.active !== undefined ? { active: input.active } : {}), ...(input.pin ? { pinHash: hashPin(input.pin) } : {}) };
  db.transaction((tx) => {
    tx.update(users).set(changes).where(eq(users.id, id)).run();
    tx.insert(auditLog).values({ userId, action: input.pin ? 'user.pin_change' : 'user.update', entity: 'user', entityId: id, before: { name: before.name, active: before.active }, after: { name: name ?? before.name, active: input.active ?? before.active } }).run();
  });
}

export function createConfiguredPaymentMethod(db: DbLike, input: { name: string; kind: 'cash' | 'electronic' | 'credit'; currency: 'ILS' | 'USD' | 'JOD' }, userId: number) {
  if (input.kind === 'credit' && input.currency !== 'ILS') throw new BusinessError('طريقة الآجل تكون بالشيكل', 'payment.credit_currency');
  if (db.select().from(paymentMethods).where(eq(paymentMethods.name, input.name.trim())).get()) throw new BusinessError('طريقة الدفع موجودة مسبقاً', 'payment.method_exists');
  return db.transaction((tx) => {
    const sort = (tx.get<{ value: number | null }>(sql`SELECT MAX(sort) value FROM payment_methods`).value ?? 0) + 1;
    const id = tx.insert(paymentMethods).values({ ...input, name: input.name.trim(), sort, createdBy: userId }).returning({ id: paymentMethods.id }).get().id;
    const session = getOpenSession(tx);
    if (session && input.kind !== 'credit') tx.insert(sessionCounts).values({ sessionId: session.id, paymentMethodId: id }).run();
    tx.insert(auditLog).values({ userId, action: 'payment_method.create', entity: 'payment_method', entityId: id, after: input }).run();
    return { id };
  });
}

export function updateConfiguredPaymentMethod(db: DbLike, id: number, input: { name: string; active: boolean; sort: number }, userId: number) {
  const before = db.select().from(paymentMethods).where(eq(paymentMethods.id, id)).get();
  if (!before) throw new BusinessError('طريقة الدفع غير موجودة', 'payment.method_invalid');
  const duplicate = db.select().from(paymentMethods).where(and(eq(paymentMethods.name, input.name.trim()), ne(paymentMethods.id, id))).get();
  if (duplicate) throw new BusinessError('طريقة الدفع موجودة مسبقاً', 'payment.method_exists');
  db.transaction((tx) => {
    tx.update(paymentMethods).set({ name: input.name.trim(), active: input.active, sort: input.sort }).where(eq(paymentMethods.id, id)).run();
    // re-activated while a day is open: it must appear in that day's close (like a newly created box)
    const session = getOpenSession(tx);
    if (session && input.active && before.kind !== 'credit') ensureSessionBox(tx, session.id, id);
    tx.insert(auditLog).values({ userId, action: 'payment_method.update', entity: 'payment_method', entityId: id, before, after: input }).run();
  });
}

export function updateCurrencySettings(db: DbLike, input: { active: Record<'ILS' | 'USD' | 'JOD', boolean>; rates: Partial<Record<'USD' | 'JOD', number>> }, userId: number) {
  if (!input.active.ILS) throw new BusinessError('لا يمكن إيقاف عملة الشيكل الأساسية', 'currency.ils_required');
  db.transaction((tx) => {
    saveSetting(tx, 'currencies', input.active, userId);
    for (const currency of ['USD', 'JOD'] as const) {
      const rateMicro = input.rates[currency];
      if (rateMicro !== undefined) tx.insert(exchangeRates).values({ currency, rateMicro, updatedBy: userId })
        .onConflictDoUpdate({ target: exchangeRates.currency, set: { rateMicro, updatedBy: userId, updatedAt: Date.now() } }).run();
    }
  });
}
