import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb, type Db } from '../src/db/client';
import { buildApp } from '../src/http/app';
import { BackupManager } from '../src/services/backup';
import { listProducts } from '../src/services/products';
import { DEFAULT_PINS } from '../src/seed/defaults';
import { seedDemo } from '../src/seed/demo';

let dir: string;
let file: string;
let db: Db;
let sqlite: Database.Database;
let app: FastifyInstance;
const tokens = { owner: '', cashier: '' };
type Role = keyof typeof tokens;

const one = <T>(q: string, ...p: unknown[]) => sqlite.prepare(q).get(...p) as T;
const all = <T>(q: string, ...p: unknown[]) => sqlite.prepare(q).all(...p) as T[];
const call = (role: Role, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: object) =>
  app.inject({ method, url, headers: { authorization: `Bearer ${tokens[role]}` }, ...(payload ? { payload } : {}) });
const method = (name: string) => one<{ id: number }>('SELECT id FROM payment_methods WHERE name = ?', name).id;
const walkIn = () => one<{ id: number }>('SELECT id FROM customers WHERE is_walk_in = 1').id;

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'herzallah-phase2-'));
  file = path.join(dir, 'shop.db');
  ({ db, sqlite } = openDb(file));
  seedDemo(db);
  app = buildApp(db);
  for (const role of ['owner', 'cashier'] as const) {
    const userId = one<{ id: number }>('SELECT id FROM users WHERE role = ?', role).id;
    tokens[role] = (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { userId, pin: DEFAULT_PINS[role] } })).json().token;
  }
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await app.close();
  sqlite.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

// ------------------------------------------------------------------------------------------------ cash screen
describe('cash-movements: supplier dealings are masked for a cashier', () => {
  type Movement = { methodId: number; type: string; direction: string; amount: number; docId: number | null; documentNumber: number | null; reference: string | null; expenseNotes: string | null; transferNotes: string | null };
  const SUPPLIER = ['purchase', 'purchase_return', 'payment'];

  it('keeps the amounts (the drawer still reconciles) but hides who, what and why', async () => {
    const supplierId = one<{ id: number }>('SELECT id FROM suppliers ORDER BY id LIMIT 1').id;
    expect((await call('owner', 'POST', '/api/vouchers/payment', { supplierId, payments: [{ methodId: method('نقدي شيكل'), amount: 2500 }], notes: 'دفعة لشركة النور' })).statusCode).toBe(200);

    const owner = (await call('owner', 'GET', '/api/cash-movements')).json() as Movement[];
    const cashier = (await call('cashier', 'GET', '/api/cash-movements')).json() as Movement[];
    const ownerSupplier = owner.filter((m) => SUPPLIER.includes(m.type));
    expect(ownerSupplier.length).toBeGreaterThan(0);
    expect(ownerSupplier.every((m) => m.documentNumber !== null)).toBe(true);

    expect(cashier).toHaveLength(owner.length);
    expect(cashier.some((m) => SUPPLIER.includes(m.type))).toBe(false);
    const masked = cashier.filter((m) => m.type === 'admin');
    expect(masked).toHaveLength(ownerSupplier.length);
    for (const m of masked) expect(m).toMatchObject({ docId: null, documentNumber: null, reference: null, expenseNotes: null, transferNotes: null });
    expect(JSON.stringify(cashier)).not.toContain('دفعة لشركة النور');

    // same money per box and direction → the cashier's count matches the expected drawer
    const totals = (rows: Movement[]) => {
      const t = new Map<string, number>();
      for (const m of rows) t.set(`${m.methodId}:${m.direction}`, (t.get(`${m.methodId}:${m.direction}`) ?? 0) + m.amount);
      return Object.fromEntries([...t].sort());
    };
    expect(totals(cashier)).toEqual(totals(owner));
    expect((await call('cashier', 'GET', '/api/session')).json().boxes).toEqual((await call('owner', 'GET', '/api/session')).json().boxes);

    // filters: a cashier cannot single out purchases, but can list the masked rows
    expect((await call('cashier', 'GET', '/api/cash-movements?type=purchase')).json()).toEqual([]);
    expect((await call('cashier', 'GET', '/api/cash-movements?type=admin')).json()).toHaveLength(masked.length);
    expect((await call('owner', 'GET', '/api/cash-movements?type=payment')).json().length).toBeGreaterThan(0);
  });
});

// ------------------------------------------------------------------------------------------------ below cost
describe('below-cost guard: exact integers, invoice discount included, no live oracle for the cashier', () => {
  /** A non-expiry product with a pack unit; its stock is set to an exact value so rounding matters. */
  function setup() {
    const row = one<{ productId: number; baseUnit: number; packUnit: number; factor: number }>(`
      SELECT p.id AS productId, b.id AS baseUnit, k.id AS packUnit, k.factor FROM products p
      JOIN product_units b ON b.product_id = p.id AND b.factor = 1 AND b.active = 1
      JOIN product_units k ON k.product_id = p.id AND k.factor > 1 AND k.active = 1
      WHERE p.track_expiry = 0 ORDER BY p.id LIMIT 1`);
    const qty = row.factor * 10;
    // average 1000 + 1/factor agorot a piece: the old guard rounded it to 1000, so a pack 1 agora under cost passed
    const value = qty * 1000 + 10;
    sqlite.prepare('UPDATE products SET stock_qty = ?, stock_value = ? WHERE id = ?').run(qty, value, row.productId);
    return { ...row, packCost: row.factor * 1000 + 1 }; // exact cost of one pack (= factor × value / qty)
  }
  const setPrice = (unitId: number, price: number) =>
    sqlite.prepare('UPDATE product_units SET price_retail = ?, price_wholesale = ?, price_super_wholesale = ? WHERE id = ?').run(price, price, price, unitId);
  const draft = async (role: Role, lines: object[], invoiceDiscount = 0) =>
    (await call(role, 'PUT', '/api/drafts', { customerId: walkIn(), priceTier: 'retail', invoiceDiscount, lines })).json() as { id: number; belowCostLineIndices: number[] };
  const pay = (role: Role, id: number, amount: number, ownerPin?: string) =>
    call(role, 'POST', `/api/drafts/${id}/post`, { ownerPin, payments: [{ methodId: method('نقدي شيكل'), amount }] });

  it('flags a pack one agora under its exact cost (the rounded per-piece cost missed it) and not one at cost', async () => {
    const s = setup();
    setPrice(s.packUnit, s.packCost); // exactly the cost of one pack
    const d = await draft('owner', [{ productId: s.productId, unitId: s.packUnit, qty: 1, unitPrice: s.packCost }]);
    expect(d.belowCostLineIndices).toEqual([]);
    setPrice(s.packUnit, s.packCost - 1);
    const below = await draft('owner', [{ productId: s.productId, unitId: s.packUnit, qty: 1, unitPrice: s.packCost - 1 }]);
    expect(below.belowCostLineIndices).toEqual([0]);
  });

  it('counts the invoice discount share and asks the owner PIN only when the cashier posts', async () => {
    const s = setup();
    setPrice(s.baseUnit, 1040);
    const line = { productId: s.productId, unitId: s.baseUnit, qty: 1, unitPrice: 1040 };
    // 1040 − 50 = 990 < 1000 + 1/factor (50 is within the cashier's 5% discount limit)
    const ownerDraft = await draft('owner', [line], 50);
    expect(ownerDraft.belowCostLineIndices).toEqual([0]); // the owner keeps the live badge
    expect((await call('owner', 'DELETE', `/api/drafts/${ownerDraft.id}`)).statusCode).toBe(200);

    const d = await draft('cashier', [line], 50);
    expect(d.belowCostLineIndices).toEqual([]); // no live oracle for the cashier
    expect((await call('cashier', 'GET', '/api/drafts/current')).json().belowCostLineIndices).toEqual([]);
    const refused = await pay('cashier', d.id, 990);
    expect(refused.statusCode).toBe(403);
    expect(refused.json().error.actions).toEqual(['price.below_cost']);
    const approved = await pay('cashier', d.id, 990, DEFAULT_PINS.owner);
    expect(approved.statusCode).toBe(200);
    expect(one<{ n: number }>("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'price.below_cost' AND entity_id = ?", approved.json().id).n).toBe(1);

    // without the invoice discount the same line is above cost: no approval needed
    const fine = await draft('cashier', [line]);
    expect((await pay('cashier', fine.id, 1040)).statusCode).toBe(200);
  });
});

// ------------------------------------------------------------------------------------------------ purchase returns
describe('purchase returns are counted per purchase line', () => {
  const ownerPost = (url: string, body: object) => call('owner', 'POST', url, body);
  function product() {
    return one<{ productId: number; unitId: number }>(`
      SELECT p.id AS productId, u.id AS unitId FROM products p JOIN product_units u ON u.product_id = p.id AND u.factor = 1
      WHERE p.track_expiry = 0 ORDER BY p.id LIMIT 1`);
  }
  const supplierId = () => one<{ id: number }>('SELECT id FROM suppliers ORDER BY id LIMIT 1').id;

  it('keeps two lines of the same product apart', async () => {
    const p = product();
    const posted = await ownerPost('/api/purchases', {
      supplierId: supplierId(), lines: [{ ...p, qty: 2, unitCost: 500 }, { ...p, qty: 3, unitCost: 520 }],
    });
    expect(posted.statusCode).toBe(200);
    const purchaseId = posted.json().id as number;
    const detail = async () => (await call('owner', 'GET', `/api/purchases/${purchaseId}`)).json().items as { id: number; returnedBase: number }[];
    const [a, b] = await detail();
    const ret = (itemId: number, qty: number) =>
      ownerPost('/api/purchase-returns', { purchaseId, supplierId: supplierId(), lines: [{ purchaseItemId: itemId, qty }], refund: { type: 'account' } });

    expect((await ret(a!.id, 2)).statusCode).toBe(200);
    expect((await detail()).map((i) => i.returnedBase)).toEqual([2, 0]); // was [2, 2] before
    expect((await ret(b!.id, 3)).statusCode).toBe(200); // refused before: B looked half returned
    expect((await detail()).map((i) => i.returnedBase)).toEqual([2, 3]);
    expect((await ret(a!.id, 1)).json().error.code).toBe('purchase_return.too_much');
    // value of each return = its own line's cost
    expect(all<{ total: number }>('SELECT total FROM purchase_return_items ORDER BY id').map((r) => r.total)).toEqual([1000, 1560]);
  });

  it('handles return rows from before migration 0002 (NULL purchase_item_id): backfill when unambiguous, spread otherwise', async () => {
    const p = product();
    const single = (await ownerPost('/api/purchases', { supplierId: supplierId(), lines: [{ ...p, qty: 4, unitCost: 500 }] })).json();
    const twin = (await ownerPost('/api/purchases', { supplierId: supplierId(), lines: [{ ...p, qty: 2, unitCost: 500 }, { ...p, qty: 3, unitCost: 500 }] })).json();
    for (const [purchaseId, itemId, qty] of [[single.id, single.purchase.items[0].id, 1], [twin.id, twin.purchase.items[0].id, 2], [twin.id, twin.purchase.items[1].id, 1]]) {
      expect((await ownerPost('/api/purchase-returns', { purchaseId, supplierId: supplierId(), lines: [{ purchaseItemId: itemId, qty }], refund: { type: 'account' } })).statusCode).toBe(200);
    }
    sqlite.prepare('UPDATE purchase_return_items SET purchase_item_id = NULL').run(); // as posted by v1.2.2

    // the migration's backfill statement links only the unambiguous row
    const migration = fs.readFileSync(path.resolve('packages/server/drizzle/0002_purchase_return_item_link.sql'), 'utf8');
    sqlite.exec(migration.split('--> statement-breakpoint').at(-1)!);
    expect(all<{ linked: number }>('SELECT purchase_item_id IS NOT NULL AS linked FROM purchase_return_items ORDER BY id').map((r) => r.linked)).toEqual([1, 0, 0]);

    const items = async (id: number) => (await call('owner', 'GET', `/api/purchases/${id}`)).json().items.map((i: { returnedBase: number }) => i.returnedBase);
    expect(await items(single.id)).toEqual([1]);
    // 3 legacy pieces over lines of 2 and 3: filled in line order, never counted twice (total stays 3)
    expect(await items(twin.id)).toEqual([2, 1]);
  });
});

// ------------------------------------------------------------------------------------------------ free return
describe('free sales return of a product with unknown cost', () => {
  it('refuses to restock at zero value but accepts it as damaged', async () => {
    const created = await call('owner', 'POST', '/api/products', {
      name: 'صنف جديد لم يُشترَ', units: [{ name: 'حبة', factor: 1, priceRetail: 1000, priceWholesale: 1000, priceSuperWholesale: 1000 }],
    });
    expect(created.statusCode).toBe(200);
    const productId = created.json().productId as number;
    const unitId = one<{ id: number }>('SELECT id FROM product_units WHERE product_id = ?', productId).id;
    const ret = (toDamaged: boolean) => call('owner', 'POST', '/api/returns', {
      customerId: walkIn(), lines: [{ productId, unitId, qty: 1, toDamaged }], refund: { type: 'cash', methodId: method('نقدي شيكل') },
    });
    expect((await ret(false)).json().error.code).toBe('return.cost_unknown');
    expect(one<{ q: number; v: number }>('SELECT stock_qty AS q, stock_value AS v FROM products WHERE id = ?', productId)).toEqual({ q: 0, v: 0 });
    expect((await ret(true)).statusCode).toBe(200);
  });
});

// ------------------------------------------------------------------------------------------------ backup timeout
describe('cloud backup never hangs offline', () => {
  it('passes a timeout signal to every Supabase request and reports a timeout in Arabic', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    });
    vi.stubGlobal('fetch', fetchMock);
    const backups = new BackupManager(db, sqlite, file);
    backups.setConfig({ localFolder: path.join(dir, 'backups'), keep: 30, supabase: { url: 'https://example.invalid', key: 'k', bucket: 'b', enabled: true } }, 'passphrase-123');
    backups.createLocal('herzallah', false);
    await expect(backups.syncLatest()).rejects.toMatchObject({ message: expect.stringContaining('انتهت مهلة الاتصال') });
    const cloud = all<{ id: number }>("SELECT id FROM backups WHERE kind = 'cloud'");
    sqlite.prepare("UPDATE backups SET status = 'ok' WHERE id = ?").run(cloud[0]!.id);
    await expect(backups.restoreCloud(cloud[0]!.id, 'passphrase-123', 1)).rejects.toMatchObject({ code: 'backup.cloud_timeout' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

// ------------------------------------------------------------------------------------------------ listProducts
describe('listProducts by ids', () => {
  it('filters in SQL and keeps cost fields owner-only', () => {
    const ids = all<{ id: number }>('SELECT id FROM products ORDER BY id LIMIT 2').map((r) => r.id);
    expect(listProducts(db, { role: 'owner', ids: [] })).toEqual([]);
    const rows = listProducts(db, { role: 'owner', ids });
    expect(rows.map((r) => r.id).sort()).toEqual(ids);
    expect(rows[0]).toHaveProperty('avgCost');
    expect(listProducts(db, { role: 'cashier', ids })[0]).not.toHaveProperty('avgCost');
  });
});
