import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { openDb, type Db } from '../src/db/client';
import { boxBalance, getOpenSession } from '../src/services/cash';
import { addDays, today } from '../src/services/context';
import { partyBalance } from '../src/services/ledger';
import { verifyPin } from '../src/services/auth';
import { DEFAULT_PINS } from '../src/seed/defaults';
import { seedDemo } from '../src/seed/demo';
import { clearDemoData } from '../src/seed/reset';

let dir: string;
let db: Db;
let sqlite: Database.Database;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'herzallah-seed-'));
  ({ db, sqlite } = openDb(path.join(dir, 'shop.db')));
});
afterEach(() => {
  sqlite.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const all = <T>(q: string, ...p: unknown[]) => sqlite.prepare(q).all(...p) as T[];
const one = <T>(q: string, ...p: unknown[]) => sqlite.prepare(q).get(...p) as T;
const count = (table: string) => one<{ n: number }>(`SELECT COUNT(*) n FROM ${table}`).n;
const methodId = (name: string) => one<{ id: number }>(`SELECT id FROM payment_methods WHERE name = ?`, name).id;
const customerId = (name: string) => one<{ id: number }>(`SELECT id FROM customers WHERE name = ?`, name).id;

describe('demo seed', () => {
  it('seeds an empty database and is idempotent', () => {
    const first = seedDemo(db);
    expect(first).toMatchObject({ skipped: false, products: 30, purchases: 2, sales: 6 });
    const counts = ['products', 'product_units', 'unit_barcodes', 'customers', 'suppliers', 'sales_invoices', 'stock_movements', 'party_ledger', 'cash_transactions', 'users', 'payment_methods'].map(count);
    expect(seedDemo(db).skipped).toBe(true);
    expect(['products', 'product_units', 'unit_barcodes', 'customers', 'suppliers', 'sales_invoices', 'stock_movements', 'party_ledger', 'cash_transactions', 'users', 'payment_methods'].map(count)).toEqual(counts);
    expect(count('customers')).toBe(4); // walk-in + 3
    expect(count('suppliers')).toBe(2);
    expect(count('unit_barcodes')).toBeGreaterThan(count('product_units')); // some units have 2 barcodes
  });

  it('keeps every product stock equal to the sum of its movements, with no residue', () => {
    seedDemo(db);
    const rows = all<{ name: string; stock_qty: number; stock_value: number; mq: number; mv: number }>(`
      SELECT p.name, p.stock_qty, p.stock_value, COALESCE(SUM(m.qty_base),0) mq, COALESCE(SUM(m.value),0) mv
      FROM products p LEFT JOIN stock_movements m ON m.product_id = p.id GROUP BY p.id`);
    expect(rows).toHaveLength(30);
    for (const r of rows) {
      expect({ name: r.name, qty: r.mq, value: r.mv }).toEqual({ name: r.name, qty: r.stock_qty, value: r.stock_value });
      expect(r.stock_qty).toBeGreaterThanOrEqual(0);
      if (r.stock_qty === 0) expect(r.stock_value).toBe(0);
    }
  });

  it('keeps expiry batches in sync with stock and consumes them FEFO', () => {
    seedDemo(db);
    const mismatch = all(`
      SELECT p.name, p.stock_qty, COALESCE(SUM(b.qty_remaining),0) rem FROM products p
      LEFT JOIN batches b ON b.product_id = p.id WHERE p.track_expiry = 1 GROUP BY p.id HAVING rem <> p.stock_qty`);
    expect(mismatch).toEqual([]);
    expect(one<{ n: number }>(`SELECT COUNT(*) n FROM batches b JOIN products p ON p.id=b.product_id WHERE p.track_expiry=0`).n).toBe(0);

    // Dettol: 12 near-expiry (25 days) + 24 later; wholesale sold 12 → the near batch is used up first.
    const dettol = all<{ expiry_date: string; qty_remaining: number }>(`
      SELECT b.expiry_date, b.qty_remaining FROM batches b JOIN products p ON p.id=b.product_id
      WHERE p.name = 'مطهر ديتول 500 مل' ORDER BY b.expiry_date`);
    expect(dettol).toEqual([
      { expiry_date: addDays(today(), 25), qty_remaining: 0 },
      { expiry_date: addDays(today(), 400), qty_remaining: 24 },
    ]);
    // every sold line of a tracked product is fully allocated to batches
    const unallocated = all(`
      SELECT i.id FROM sales_invoice_items i JOIN products p ON p.id=i.product_id
      LEFT JOIN invoice_item_batches ib ON ib.invoice_item_id=i.id
      WHERE p.track_expiry=1 GROUP BY i.id HAVING COALESCE(SUM(ib.qty_base),0) <> i.base_qty`);
    expect(unallocated).toEqual([]);
  });

  it('has expiry alerts within 30 days and low-stock alerts', () => {
    seedDemo(db);
    const soon = all<{ name: string }>(`
      SELECT DISTINCT p.name FROM batches b JOIN products p ON p.id=b.product_id
      WHERE b.qty_remaining > 0 AND b.expiry_date <= ?`, addDays(today(), 30));
    expect(soon.map((r) => r.name)).toContain('كلور كلوركس 4 لتر');
    const low = all<{ name: string }>(`SELECT name FROM products WHERE stock_qty <= min_stock_base`).map((r) => r.name);
    expect(low).toEqual(expect.arrayContaining(['مسحوق غسيل أريال أوتوماتيك 3 كغ', 'معطر ملابس داوني 1 لتر', 'إسفنج جلي حزمة 3 قطع']));
  });

  it('records cogs on every sold line equal to the stock value that left', () => {
    seedDemo(db);
    const cogs = one<{ v: number }>(`SELECT SUM(cogs) v FROM sales_invoice_items`).v;
    const out = one<{ v: number }>(`SELECT -SUM(value) v FROM stock_movements WHERE type='sale'`).v;
    expect(cogs).toBe(out);
    expect(cogs).toBeGreaterThan(0);
    const revenue = one<{ v: number }>(`SELECT SUM(total) v FROM sales_invoices WHERE status='posted'`).v;
    expect(revenue).toBeGreaterThan(cogs); // the demo shop makes a profit
  });

  it('reconciles customer and supplier balances with invoices, payments and receipts', () => {
    seedDemo(db);
    const wholesale = customerId('سوبرماركت الأمل');
    // 2×120 + 3×46 + 155 + 228 = 761, −4 discount = 757, paid 300 → 457 on account, then receipt 150
    expect(one<{ total: number; on_account: number }>(`SELECT total, on_account FROM sales_invoices WHERE customer_id=?`, wholesale)).toEqual({ total: 75700, on_account: 45700 });
    expect(partyBalance(db, 'customer', wholesale)).toBe(30700);
    // 5×78 + 4×38 + 2×145 + 3×44 = 964, bank 200 → 764
    expect(partyBalance(db, 'customer', customerId('موزع النور للمنظفات'))).toBe(76400);
    expect(partyBalance(db, 'customer', customerId('أم محمد'))).toBe(4100);
    expect(partyBalance(db, 'customer', customerId('زبون نقدي'))).toBe(0);

    for (const c of all<{ id: number }>(`SELECT id FROM customers`)) {
      const onAccount = one<{ v: number }>(`SELECT COALESCE(SUM(on_account),0) v FROM sales_invoices WHERE customer_id=? AND status='posted'`, c.id).v;
      const receipts = one<{ v: number }>(`SELECT COALESCE(SUM(amount_ils),0) v FROM vouchers WHERE type='receipt' AND party_id=?`, c.id).v;
      expect(partyBalance(db, 'customer', c.id)).toBe(onAccount - receipts);
    }
    for (const s of all<{ id: number }>(`SELECT id FROM suppliers`)) {
      const owed = one<{ v: number }>(`SELECT COALESCE(SUM(total - paid),0) v FROM purchase_invoices WHERE supplier_id=?`, s.id).v;
      expect(partyBalance(db, 'supplier', s.id)).toBe(owed);
    }
    // total stock value received = sum of purchase stock costs = sum of purchase totals
    expect(one<{ v: number }>(`SELECT SUM(stock_cost) v FROM purchase_items`).v).toBe(one<{ v: number }>(`SELECT SUM(total) v FROM purchase_invoices`).v);
  });

  it('reconciles every box of the open session', () => {
    seedDemo(db);
    const s = getOpenSession(db)!;
    // ILS cash: 500 float + 66 + (74.75−54.75 → 14.25 after change) + 20 + 300 − 120 expense
    expect(boxBalance(db, s.id, methodId('نقدي شيكل'))).toBe(50000 + 6600 + 1425 + 2000 + 30000 - 12000);
    expect(boxBalance(db, s.id, methodId('نقدي دولار'))).toBe(1500); // $15.00 as notes
    const usd = one<{ ils_amount: number; exchange_rate_micro: number }>(`SELECT ils_amount, exchange_rate_micro FROM cash_transactions WHERE currency='USD'`);
    expect(usd).toEqual({ ils_amount: 5475, exchange_rate_micro: 3650000 });
    expect(boxBalance(db, s.id, methodId('بال باي'))).toBe(30000 + 3000 - 8000); // float + sale − internet expense
    expect(boxBalance(db, s.id, methodId('جوال باي'))).toBe(15000);
    expect(boxBalance(db, s.id, methodId('بنك فلسطين'))).toBe(500000 + 20000 - 200000); // float + sale − supplier payment

    // every sale's payments (ILS) match its `paid`
    const bad = all(`
      SELECT i.id FROM sales_invoices i LEFT JOIN cash_transactions t ON t.doc_type='sale' AND t.doc_id=i.id
      GROUP BY i.id HAVING COALESCE(SUM(t.ils_amount),0) <> i.paid`);
    expect(bad).toEqual([]);
  });

  it('creates default users with working PINs and payment methods', () => {
    seedDemo(db);
    const owner = one<{ pin_hash: string; role: string }>(`SELECT pin_hash, role FROM users WHERE name='المالك'`);
    expect(owner.role).toBe('owner');
    expect(verifyPin(DEFAULT_PINS.owner, owner.pin_hash)).toBe(true);
    expect(verifyPin('9999', owner.pin_hash)).toBe(false);
    expect(all<{ name: string }>(`SELECT name FROM payment_methods ORDER BY sort`).map((r) => r.name)).toEqual([
      'نقدي شيكل', 'نقدي دولار', 'نقدي دينار', 'بنك فلسطين', 'بال باي', 'جوال باي', 'آجل',
    ]);
  });

  it('clears demo data but keeps defaults, and can seed again', () => {
    seedDemo(db);
    clearDemoData(db);
    for (const t of ['products', 'sales_invoices', 'purchase_invoices', 'stock_movements', 'batches', 'party_ledger', 'cash_transactions', 'cash_sessions', 'suppliers', 'vouchers', 'expenses']) {
      expect({ t, n: count(t) }).toEqual({ t, n: 0 });
    }
    expect(count('users')).toBe(2);
    expect(count('payment_methods')).toBe(7);
    expect(count('customers')).toBe(1); // walk-in kept
    expect(one<{ n: number }>(`SELECT COUNT(*) n FROM settings WHERE key='shop'`).n).toBe(1);
    expect(() => clearDemoData(db)).toThrow(); // refuses once real use could have started
    expect(seedDemo(db).skipped).toBe(false);
    expect(count('products')).toBe(30);
  });
});
