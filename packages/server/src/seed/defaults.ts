import { eq } from 'drizzle-orm';
import { customers, expenseCategories, paymentMethods, settings, users } from '../db/schema';
import type { DbLike } from '../services/context';
import { hashPin } from '../services/auth';
import { createCustomer } from '../services/parties';

/** Initial PINs — the owner must change them from settings on first run. */
export const DEFAULT_PINS = { owner: '1234', cashier: '1111' } as const;

export const DEFAULT_PAYMENT_METHODS = [
  { name: 'نقدي شيكل', kind: 'cash', currency: 'ILS', sort: 1 },
  { name: 'نقدي دولار', kind: 'cash', currency: 'USD', sort: 2 },
  { name: 'نقدي دينار', kind: 'cash', currency: 'JOD', sort: 3 },
  { name: 'بنك فلسطين', kind: 'electronic', currency: 'ILS', sort: 4 },
  { name: 'بال باي', kind: 'electronic', currency: 'ILS', sort: 5 },
  { name: 'جوال باي', kind: 'electronic', currency: 'ILS', sort: 6 },
  { name: 'آجل', kind: 'credit', currency: 'ILS', sort: 9 },
] as const;

export const DEFAULT_EXPENSE_CATEGORIES = ['إيجار', 'كهرباء/مولد', 'رواتب', 'إنترنت', 'نقل', 'أخرى'];

export const DEFAULT_SETTINGS: Record<string, unknown> = {
  shop: {
    name: 'حرز الله',
    subtitle: 'عالم النظافة',
    activity: 'جملة ومفرق منظفات',
    address: 'غزة',
    phone: '',
    logo: null,
    invoiceFooter: 'شكراً لزيارتكم — البضاعة المباعة تُستبدل خلال 3 أيام مع الفاتورة',
  },
  priceTierNames: { retail: 'مفرق', wholesale: 'جملة', super_wholesale: 'جملة الجملة' },
  /** Default profit per tier (basis points) used by the product form to suggest selling prices from the cost. */
  pricing: { retailBp: 2500, wholesaleBp: 1500, superWholesaleBp: 1000 },
  permissions: {
    cashierMaxDiscountPercent: 5,
    cashierCanSellOnCredit: true,
    cashierCanAddPaymentMethod: true,
    ownerPinRequired: ['discount.over_limit', 'discount.settlement', 'price.override', 'price.below_cost', 'sale.return', 'credit.over_limit', 'stock.negative', 'invoice.void', 'tier.downgrade'],
  },
  alerts: { expiryDays: 60, ownerPinDailyThreshold: 5 },
  printers: { thermal: null, a4: null },
  backup: { localFolder: null, keep: 30, supabase: { url: null, bucket: 'backups', enabled: false } },
  currencies: { ILS: true, USD: true, JOD: true },
  theme: 'light',
};

export interface Defaults {
  ownerId: number;
  cashierId: number;
  walkInId: number;
  methods: Record<string, number>;
  expenseCategories: Record<string, number>;
}

/** Idempotent: creates users, payment methods, expense categories, settings and the walk-in customer if missing. */
export function ensureDefaults(db: DbLike): Defaults {
  return db.transaction((tx) => {
    const ensureUser = (name: string, role: 'owner' | 'cashier', pin: string) =>
      tx.select().from(users).where(eq(users.name, name)).get()?.id ??
      tx.insert(users).values({ name, role, pinHash: hashPin(pin) }).returning({ id: users.id }).get().id;
    const ownerId = ensureUser('المالك', 'owner', DEFAULT_PINS.owner);
    const cashierId = ensureUser('الكاشير', 'cashier', DEFAULT_PINS.cashier);

    for (const m of DEFAULT_PAYMENT_METHODS) tx.insert(paymentMethods).values({ ...m, createdBy: ownerId }).onConflictDoNothing().run();
    for (const name of DEFAULT_EXPENSE_CATEGORIES) tx.insert(expenseCategories).values({ name }).onConflictDoNothing().run();
    for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) tx.insert(settings).values({ key, value }).onConflictDoNothing().run();

    const walkInId =
      tx.select().from(customers).where(eq(customers.isWalkIn, true)).get()?.id ??
      createCustomer(tx, { name: 'زبون نقدي', isWalkIn: true, userId: ownerId });

    const methods = Object.fromEntries(tx.select().from(paymentMethods).all().map((m) => [m.name, m.id]));
    const cats = Object.fromEntries(tx.select().from(expenseCategories).all().map((c) => [c.name, c.id]));
    return { ownerId, cashierId, walkInId, methods, expenseCategories: cats };
  });
}
