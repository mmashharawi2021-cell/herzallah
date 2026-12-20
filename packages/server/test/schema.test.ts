import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { openDb } from '../src/db/client';

let dir: string;
let sqlite: Database.Database;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'herzallah-'));
  sqlite = openDb(path.join(dir, 'shop.db')).sqlite;
  sqlite.exec(`
    INSERT INTO users (id, name, role, pin_hash) VALUES (1, 'المالك', 'owner', 'x');
    INSERT INTO customers (id, code, name, name_normalized, is_walk_in) VALUES (1, 'C1', 'زبون نقدي', 'زبون نقدي', 1);
    INSERT INTO products (id, code, name, name_normalized) VALUES (1, '1001', 'سائل جلي', 'سائل جلي');
    INSERT INTO product_units (id, product_id, name, factor) VALUES (1, 1, 'حبة', 1), (2, 1, 'كرتونة', 12);
  `);
});

afterEach(() => {
  sqlite.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const tables = () =>
  (sqlite.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '__drizzle%'`).all() as { name: string }[]).map(
    (r) => r.name,
  );

describe('database', () => {
  it('uses crash-safe pragmas', () => {
    expect(sqlite.pragma('journal_mode', { simple: true })).toBe('wal');
    expect(sqlite.pragma('synchronous', { simple: true })).toBe(2); // FULL
    expect(sqlite.pragma('foreign_keys', { simple: true })).toBe(1);
  });

  it('creates every table of the schema', () => {
    expect(tables().sort()).toEqual(
      [
        'audit_log', 'backups', 'batches', 'box_transfers', 'cash_sessions', 'cash_transactions', 'categories', 'clearing_vouchers', 'credit_notes',
        'customers', 'doc_sequences', 'exchange_rates', 'expense_categories', 'expenses', 'invoice_item_batches',
        'party_ledger', 'party_transfers', 'payment_methods', 'product_units', 'products', 'purchase_invoices', 'purchase_items',
        'purchase_return_items', 'purchase_returns', 'return_item_batches', 'sales_invoice_items', 'sales_invoices',
        'sales_return_items', 'sales_returns', 'session_counts', 'settings', 'stock_adjustment_items',
        'stock_adjustments', 'stock_count_lines', 'stock_count_sessions', 'stock_movements', 'suppliers', 'unit_barcodes', 'users', 'vouchers',
      ].sort(),
    );
  });

  it('has no REAL column anywhere (money and quantities are integers)', () => {
    const real: string[] = [];
    for (const t of tables()) {
      for (const c of sqlite.prepare(`PRAGMA table_info("${t}")`).all() as { name: string; type: string }[]) {
        if (/REAL|FLOA|DOUB|NUMERIC|DECIMAL/i.test(c.type)) real.push(`${t}.${c.name}`);
      }
    }
    expect(real).toEqual([]);
  });

  it('rejects a duplicate barcode, even on another unit', () => {
    sqlite.exec(`INSERT INTO unit_barcodes (unit_id, barcode) VALUES (1, '6281001')`);
    sqlite.exec(`INSERT INTO unit_barcodes (unit_id, barcode) VALUES (1, '6281002')`); // 2nd barcode same unit OK
    expect(() => sqlite.exec(`INSERT INTO unit_barcodes (unit_id, barcode) VALUES (2, '6281001')`)).toThrow(/UNIQUE/);
  });

  it('allows only one base unit (factor 1) per product', () => {
    expect(() => sqlite.exec(`INSERT INTO product_units (product_id, name, factor) VALUES (1, 'قطعة', 1)`)).toThrow(/UNIQUE/);
    expect(() => sqlite.exec(`INSERT INTO product_units (product_id, name, factor) VALUES (1, 'نصف', 0)`)).toThrow(/CHECK/);
  });

  it('keeps invoice numbers unique among non-voided invoices only', () => {
    const ins = (status: string, version = 1, replaces: number | null = null) =>
      sqlite
        .prepare(
          `INSERT INTO sales_invoices (number, version, replaces_invoice_id, status, customer_id, user_id) VALUES (1024, ?, ?, ?, 1, 1)`,
        )
        .run(version, replaces, status).lastInsertRowid as number;
    const first = ins('posted');
    expect(() => ins('posted')).toThrow(/UNIQUE/);
    sqlite.prepare(`UPDATE sales_invoices SET status='voided' WHERE id=?`).run(first);
    expect(() => ins('posted', 2, first)).not.toThrow();
    // drafts have no number and never collide
    sqlite.exec(`INSERT INTO sales_invoices (status, customer_id, user_id) VALUES ('draft', 1, 1), ('held', 1, 1)`);
  });

  it('rejects inconsistent invoice and line totals', () => {
    expect(() =>
      sqlite.exec(`INSERT INTO sales_invoices (status, customer_id, user_id, subtotal, invoice_discount, total) VALUES ('draft', 1, 1, 1000, 100, 1000)`),
    ).toThrow(/CHECK/);
    const inv = sqlite.prepare(`INSERT INTO sales_invoices (status, customer_id, user_id) VALUES ('draft', 1, 1)`).run().lastInsertRowid;
    expect(() =>
      sqlite.exec(
        `INSERT INTO sales_invoice_items (invoice_id, line_no, product_id, unit_id, factor, qty, base_qty, unit_price, discount, total) VALUES (${inv}, 1, 1, 2, 12, 2, 20, 9600, 0, 19200)`,
      ),
    ).toThrow(/CHECK/); // base_qty must be 24
  });

  it('allows a single open cash session', () => {
    sqlite.exec(`INSERT INTO cash_sessions (business_date, opened_by) VALUES ('2026-11-28', 1)`);
    expect(() => sqlite.exec(`INSERT INTO cash_sessions (business_date, opened_by) VALUES ('2026-11-29', 1)`)).toThrow(/UNIQUE/);
    sqlite.exec(`UPDATE cash_sessions SET status='closed'`);
    sqlite.exec(`INSERT INTO cash_sessions (business_date, opened_by) VALUES ('2026-11-29', 1)`);
  });

  it('stores foreign cash with original amount, rate and ILS equivalent', () => {
    sqlite.exec(`
      INSERT INTO payment_methods (id, name, kind, currency) VALUES (1, 'نقدي شيكل', 'cash', 'ILS'), (2, 'نقدي دولار', 'cash', 'USD');
      INSERT INTO cash_sessions (id, business_date, opened_by) VALUES (1, '2026-11-28', 1);
      INSERT INTO cash_transactions (session_id, payment_method_id, direction, currency, foreign_amount, exchange_rate_micro, ils_amount, doc_type, user_id)
        VALUES (1, 2, 'in', 'USD', 10000, 3650000, 36500, 'sale', 1);
    `);
    // ILS rows must have rate 1 and foreign == ils
    expect(() =>
      sqlite.exec(
        `INSERT INTO cash_transactions (session_id, payment_method_id, direction, currency, foreign_amount, exchange_rate_micro, ils_amount, doc_type, user_id) VALUES (1, 1, 'in', 'ILS', 100, 3650000, 365, 'sale', 1)`,
      ),
    ).toThrow(/CHECK/);
    // credit method must be ILS
    expect(() => sqlite.exec(`INSERT INTO payment_methods (name, kind, currency) VALUES ('آجل دولار', 'credit', 'USD')`)).toThrow(/CHECK/);
  });

  it('enforces foreign keys', () => {
    expect(() => sqlite.exec(`INSERT INTO unit_barcodes (unit_id, barcode) VALUES (999, 'x')`)).toThrow(/FOREIGN KEY/);
  });
});
