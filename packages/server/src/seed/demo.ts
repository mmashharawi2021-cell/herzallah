import { eq } from 'drizzle-orm';
import { mulDivRound, parseRate, parseShekel, type Agorot } from '@herzallah/shared';
import { exchangeRates, settings } from '../db/schema';
import { getOpenSession, openSession } from '../services/cash';
import { addDays, today, type DbLike } from '../services/context';
import { postExpense, postReceipt } from '../services/finance';
import { createCustomer, createSupplier } from '../services/parties';
import { createProduct, ensureCategory } from '../services/products';
import { postPurchase, type PurchaseLineInput } from '../services/purchases';
import { postSale } from '../services/sales';
import { ensureDefaults } from './defaults';
import { DEMO_COST_PERCENT, DEMO_CUSTOMERS, DEMO_PRODUCTS, DEMO_SUPPLIERS } from './demo-data';

export const DEMO_FLAG = 'demo.seeded';

const ils = (n: number): Agorot => parseShekel(String(n));

/** EAN-13 with check digit; prefix 200 = in-store range, never a real product. */
export function demoBarcode(productIndex: number, unitIndex: number, variant = 0): string {
  const body = `200${String(productIndex).padStart(5, '0')}${unitIndex}${variant}00`.slice(0, 12);
  const sum = [...body].reduce((acc, d, i) => acc + Number(d) * (i % 2 === 0 ? 1 : 3), 0);
  return body + ((10 - (sum % 10)) % 10);
}

export interface DemoSummary {
  skipped: boolean;
  products: number;
  purchases: number;
  sales: number;
}

/**
 * Seeds a realistic demo shop (spec §16) through the real business services, so stock, WAC, batches,
 * ledgers and boxes are consistent. Idempotent: does nothing if already seeded.
 */
export function seedDemo(db: DbLike, opts: { date?: string } = {}): DemoSummary {
  return db.transaction((tx) => {
    const d = ensureDefaults(tx);
    if (tx.select().from(settings).where(eq(settings.key, DEMO_FLAG)).get()) {
      return { skipped: true, products: 0, purchases: 0, sales: 0 };
    }
    const day = opts.date ?? today();
    const owner = d.ownerId;
    const cashier = d.cashierId;

    // Catalog
    const catalog = new Map<string, { productId: number; units: Map<string, number> }>();
    DEMO_PRODUCTS.forEach((p, pi) => {
      const categoryId = ensureCategory(tx, p.category);
      const { productId, unitIds } = createProduct(tx, {
        name: p.name, categoryId, minStockBase: p.minStock, trackExpiry: p.trackExpiry,
        units: p.units.map(([name, factor, r, w, s], ui) => ({
          name, factor, priceRetail: ils(r), priceWholesale: ils(w), priceSuperWholesale: ils(s),
          isDefaultPurchase: ui === p.units.length - 1,
          barcodes: [demoBarcode(pi + 1, ui), ...(p.extraBarcode && ui === 0 ? [demoBarcode(pi + 1, ui, 1)] : [])],
        })),
      });
      catalog.set(p.name, { productId, units: new Map(p.units.map(([name], i) => [name, unitIds[i]!])) });
    });
    const line = (name: string, unit: string, qty: number, extra: Partial<{ discount: Agorot; unitPrice: Agorot }> = {}) => {
      const c = catalog.get(name);
      const unitId = c?.units.get(unit);
      if (!c || !unitId) throw new Error(`demo: unknown ${name} / ${unit}`);
      return { productId: c.productId, unitId, qty, ...extra };
    };

    // Parties
    const supplierIds = DEMO_SUPPLIERS.map((s) => createSupplier(tx, { ...s, userId: owner, openingDate: addDays(day, -30) }));
    const cust = Object.fromEntries(
      DEMO_CUSTOMERS.map((c) => [
        c.key,
        createCustomer(tx, {
          name: c.name, phone: c.phone, address: c.address, priceTier: c.priceTier,
          creditLimit: ils(c.creditLimit), userId: owner, openingDate: addDays(day, -30),
        }),
      ]),
    ) as Record<(typeof DEMO_CUSTOMERS)[number]['key'], number>;

    // Exchange rates are owner-maintained; cashiers always pay at these (an override needs the owner PIN).
    for (const [currency, rate] of [['USD', '3.65'], ['JOD', '5.15']] as const) {
      tx.insert(exchangeRates).values({ currency, rateMicro: parseRate(rate), updatedBy: owner }).onConflictDoNothing().run();
    }

    // Open today's session: 500 ₪ cash float, and current balances of the bank and wallet accounts.
    if (!getOpenSession(tx)) {
      openSession(tx, {
        userId: cashier, businessDate: day,
        floats: [
          { methodId: d.methods['نقدي شيكل']!, amount: ils(500) },
          { methodId: d.methods['بنك فلسطين']!, amount: ils(5000) },
          { methodId: d.methods['بال باي']!, amount: ils(300) },
        ],
      });
    }

    // Purchases (5 days ago): one invoice per supplier, all lines in the largest unit.
    const purchaseLines: PurchaseLineInput[][] = [[], []];
    for (const p of DEMO_PRODUCTS) {
      const [bigName, , , , superPrice] = p.units[p.units.length - 1]!;
      for (const [qty, expiryDays] of p.buy) {
        purchaseLines[p.supplier]!.push({
          ...line(p.name, bigName, qty),
          unitCost: mulDivRound(ils(superPrice), DEMO_COST_PERCENT, 100),
          expiryDate: expiryDays === null ? null : addDays(day, expiryDays),
        });
      }
    }
    const purchaseDate = addDays(day, -5);
    postPurchase(tx, {
      supplierId: supplierIds[0]!, supplierInvoiceNo: 'N-5531', date: purchaseDate, lines: purchaseLines[0]!,
      discount: ils(50), payments: [{ methodId: d.methods['بنك فلسطين']!, amount: ils(2000), reference: 'TRX-88213' }], userId: owner,
    });
    postPurchase(tx, {
      supplierId: supplierIds[1]!, supplierInvoiceNo: 'A-1209', date: purchaseDate, lines: purchaseLines[1]!, userId: owner,
      notes: 'آجل — يُسدد خلال 30 يوماً',
    });

    // Sales (today, by the cashier)
    const cashIls = d.methods['نقدي شيكل']!;
    const sales = [
      // retail walk-in, paid 100 ₪ cash → change
      postSale(tx, {
        customerId: d.walkInId, userId: cashier,
        lines: [line('سائل جلي فيري ليمون 1 لتر', 'حبة', 3), line('كلور كلوركس 4 لتر', 'حبة', 1), line('معطر جو ورد جوري 400 مل', 'حبة', 2)],
        payments: [{ methodId: cashIls, amount: ils(100) }],
      }),
      // retail walk-in paying $15 + shekels
      postSale(tx, {
        customerId: d.walkInId, userId: cashier,
        lines: [line('مسحوق غسيل أريال أوتوماتيك 3 كغ', 'حبة', 1), line('معطر ملابس داوني 1 لتر', 'حبة', 1)],
        payments: [{ methodId: d.methods['نقدي دولار']!, amount: 1500, rateMicro: parseRate('3.65') }, { methodId: cashIls, amount: ils(20) }],
      }),
      // retail walk-in, PalPay + cash, small line discount
      postSale(tx, {
        customerId: d.walkInId, userId: cashier,
        lines: [line('منظف أرضيات فلاش لافندر 3 لتر', 'حبة', 2, { discount: ils(2) }), line('إسفنج جلي حزمة 3 قطع', 'حزمة', 4)],
        payments: [{ methodId: d.methods['بال باي']!, amount: ils(30), reference: 'PP-55102' }, { methodId: cashIls, amount: ils(20) }],
      }),
      // wholesale customer: partial cash, rest on account
      postSale(tx, {
        customerId: cust.wholesale, userId: cashier, invoiceDiscount: ils(4),
        lines: [
          line('سائل جلي فيري ليمون 1 لتر', 'كرتونة', 2), line('كلور كلوركس 4 لتر', 'كرتونة', 3),
          line('مسحوق غسيل تايد يدوي 1 كغ', 'كرتونة', 1), line('مطهر ديتول 500 مل', 'كرتونة', 1),
        ],
        payments: [{ methodId: cashIls, amount: ils(300) }],
      }),
      // super-wholesale distributor: bank transfer + on account
      postSale(tx, {
        customerId: cust.super, userId: cashier,
        lines: [
          line('صابون سائل سائب عبوة 1 لتر', 'جالون 20 لتر', 5), line('كلور سائب عبوة 1 لتر', 'جالون 20 لتر', 4),
          line('مسحوق غسيل تايد يدوي 1 كغ', 'كرتونة', 2), line('منظف أرضيات صنوبر 4 لتر', 'كرتونة', 3),
        ],
        payments: [{ methodId: d.methods['بنك فلسطين']!, amount: ils(200), reference: 'BOP-77410' }],
      }),
      // registered retail customer, fully on account (within 200 ₪ limit)
      postSale(tx, {
        customerId: cust.retail, userId: cashier,
        lines: [line('سائل جلي سائب عبوة 1 لتر', 'عبوة', 3), line('قفازات مطاط مقاس M', 'زوج', 2), line('كلور محلي 1 لتر', 'حبة', 4)],
      }),
    ];

    // Receipt from the wholesale customer, and expenses
    postReceipt(tx, { customerId: cust.wholesale, userId: cashier, payments: [{ methodId: d.methods['جوال باي']!, amount: ils(150), reference: 'JP-30017' }], notes: 'دفعة من الحساب' });
    postExpense(tx, { categoryId: d.expenseCategories['كهرباء/مولد']!, payment: { methodId: cashIls, amount: ils(120) }, userId: cashier, notes: 'اشتراك المولد الأسبوعي' });
    postExpense(tx, { categoryId: d.expenseCategories['إنترنت']!, payment: { methodId: d.methods['بال باي']!, amount: ils(80) }, userId: owner, notes: 'اشتراك الإنترنت الشهري' });

    tx.insert(settings).values({ key: DEMO_FLAG, value: { at: Date.now(), date: day } }).run();
    return { skipped: false, products: DEMO_PRODUCTS.length, purchases: 2, sales: sales.length };
  });
}
