/**
 * Audit phase 3 — security hardening (3.1 – 3.4). None of these behaviours existed before phase 3:
 *  3.1 one owner-PIN counter (login + approvals), escalating 1 → 5 → 15 min, persisted in SQLite
 *  3.2 `Origin: null` / file:// trusted only with the desktop's per-launch secret, which every request must carry
 *  3.3 the Supabase key kept outside SQLite (safeStorage) and never inside a database copy
 *  3.4 a deactivated user gets 401; deactivation / PIN change ends that user's sessions
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb, type Db } from '../src/db/client';
import { buildApp, LAUNCH_HEADER } from '../src/http/app';
import { OWNER_PIN_KEY, PIN_LOCK_STEPS_MS, PIN_THROTTLE_SETTING, pinThrottle } from '../src/services/authz';
import { BackupManager, stripSecretsFromCopy } from '../src/services/backup';
import { createSafeStorageSecretStore, type SafeStorageLike } from '../src/services/passphrase-store';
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
const idOf = (role: Role) => one<{ id: number }>('SELECT id FROM users WHERE role = ? ORDER BY id LIMIT 1', role).id;
const call = (role: Role, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: object) =>
  app.inject({ method, url, headers: { authorization: `Bearer ${tokens[role]}` }, ...(payload ? { payload } : {}) });
const login = (userId: number, pin: string, target = app) => target.inject({ method: 'POST', url: '/api/auth/login', payload: { userId, pin } });
/** Lets a deferred throttle write (inside a transaction) reach SQLite. */
const tick = () => new Promise((resolve) => setImmediate(resolve));

async function signIn() {
  for (const role of ['owner', 'cashier'] as const) tokens[role] = (await login(idOf(role), DEFAULT_PINS[role])).json().token;
}

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'herzallah-audit3-'));
  file = path.join(dir, 'shop.db');
  ({ db, sqlite } = openDb(file));
  seedDemo(db);
  app = buildApp(db);
  await signIn();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await app.close();
  if (sqlite.open) sqlite.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

// ------------------------------------------------------------------------------------------------ 3.1
describe('3.1 owner PIN: one shared counter, escalating lock, kept across restarts', () => {
  const postedInvoice = () => one<{ id: number }>("SELECT id FROM sales_invoices WHERE status = 'posted' ORDER BY id LIMIT 1").id;

  it('owner logins and cashier owner-PIN approvals draw on the same 5 guesses', async () => {
    const owner = idOf('owner');
    for (let i = 0; i < 3; i++) expect((await login(owner, String(7000 + i))).json().error.code).toBe('auth.bad_pin');
    for (let i = 0; i < 2; i++) {
      expect((await call('cashier', 'POST', `/api/sales/${postedInvoice()}/void`, { ownerPin: String(9100 + i) })).json().error.code).toBe('auth.owner_pin_wrong');
    }
    // 5th wrong guess reached: the owner login, the PIN pre-check and approvals are all locked, even with the right PIN
    expect((await login(owner, DEFAULT_PINS.owner)).json().error.code).toBe('auth.locked');
    expect((await call('cashier', 'POST', '/api/auth/verify-owner', { pin: DEFAULT_PINS.owner })).json().error.code).toBe('auth.locked');
    expect((await call('cashier', 'POST', `/api/sales/${postedInvoice()}/void`, { ownerPin: DEFAULT_PINS.owner })).json().error.code).toBe('auth.locked');
    // a cashier login is a different account: not locked
    expect((await login(idOf('cashier'), DEFAULT_PINS.cashier)).statusCode).toBe(200);
  });

  it('locks for 1, then 5, then 15 minutes (cap); a correct PIN resets the escalation', async () => {
    const owner = idOf('owner');
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const wrongRun = async () => { for (let i = 0; i < 5; i++) await login(owner, '0000'); };
    const lockedAfter = async (ms: number) => { now += ms; return (await login(owner, DEFAULT_PINS.owner)).json()?.error?.code === 'auth.locked'; };

    await wrongRun();
    expect(await lockedAfter(PIN_LOCK_STEPS_MS[0] - 5_000)).toBe(true);
    now += 10_000; // lock over; do not log in yet (that would reset)
    await wrongRun();
    expect(await lockedAfter(4 * 60_000)).toBe(true); // second lock is 5 minutes
    now += 2 * 60_000;
    await wrongRun();
    expect(await lockedAfter(14 * 60_000)).toBe(true); // third: 15 minutes
    now += 2 * 60_000;
    await wrongRun();
    expect(await lockedAfter(14 * 60_000)).toBe(true); // capped at 15
    expect(await lockedAfter(2 * 60_000)).toBe(false); // right PIN accepted → escalation forgotten
    expect(pinThrottle(db).state(OWNER_PIN_KEY)).toBeUndefined();
    await wrongRun();
    expect(await lockedAfter(PIN_LOCK_STEPS_MS[0] + 1000)).toBe(false); // back to a 1-minute lock
  });

  it('a wrong PIN inside a rolled-back service transaction is still saved; a restart keeps the lock', async () => {
    for (let i = 0; i < 5; i++) await call('cashier', 'POST', `/api/sales/${postedInvoice()}/void`, { ownerPin: String(9200 + i) });
    await tick();
    const saved = JSON.parse(one<{ value: string }>('SELECT value FROM settings WHERE key = ?', PIN_THROTTLE_SETTING).value);
    expect(saved[OWNER_PIN_KEY].lockedUntil).toBeGreaterThan(Date.now());

    // restart: close everything, open the same file again (a fresh in-memory throttle reads SQLite)
    await app.close();
    sqlite.close();
    ({ db, sqlite } = openDb(file));
    app = buildApp(db);
    expect((await login(idOf('owner'), DEFAULT_PINS.owner)).json().error.code).toBe('auth.locked');
    expect((await login(idOf('cashier'), DEFAULT_PINS.cashier)).statusCode).toBe(200);
  });

  it('PINs of 4 to 8 digits keep working', async () => {
    const cashier = idOf('cashier');
    expect((await call('owner', 'PATCH', `/api/settings/users/${cashier}`, { pin: '12345678' })).statusCode).toBe(200);
    expect((await login(cashier, '12345678')).statusCode).toBe(200);
    expect((await call('owner', 'PATCH', `/api/settings/users/${cashier}`, { pin: '4321' })).statusCode).toBe(200);
    expect((await login(cashier, '4321')).statusCode).toBe(200);
  });
});

// ------------------------------------------------------------------------------------------------ 3.2
describe('3.2 CORS: Origin null only with the per-launch secret', () => {
  const preflight = (target: FastifyInstance, origin: string) => target.inject({
    method: 'OPTIONS', url: '/api/auth/users',
    headers: { origin, 'access-control-request-method': 'GET', 'access-control-request-headers': LAUNCH_HEADER },
  });

  it('without a launch secret (browser dev, tests) a null or file:// origin is not allowed; localhost is', async () => {
    expect((await preflight(app, 'null')).headers['access-control-allow-origin']).toBeUndefined();
    expect((await preflight(app, 'file://')).headers['access-control-allow-origin']).toBeUndefined();
    expect((await preflight(app, 'http://localhost:5173')).headers['access-control-allow-origin']).toBe('http://localhost:5173');
  });

  it('with a launch secret every /api request must carry it; the desktop window (Origin null) is allowed', async () => {
    const desktop = buildApp(db, { launchToken: 'secret-of-this-launch' });
    try {
      const pre = await preflight(desktop, 'null');
      expect(pre.headers['access-control-allow-origin']).toBe('null');
      // a sandboxed iframe / local html page: CORS lets the preflight through, but without the secret nothing answers
      const blocked = await desktop.inject({ method: 'GET', url: '/api/auth/users', headers: { origin: 'null' } });
      expect(blocked.statusCode).toBe(403);
      expect(blocked.json().error.code).toBe('auth.launch');
      expect((await desktop.inject({ method: 'POST', url: '/api/auth/login', payload: { userId: idOf('owner'), pin: DEFAULT_PINS.owner } })).statusCode).toBe(403);
      const wrong = await desktop.inject({ method: 'GET', url: '/api/health', headers: { [LAUNCH_HEADER]: 'secret-of-this-launcX' } });
      expect(wrong.statusCode).toBe(403);
      const ok = await desktop.inject({ method: 'GET', url: '/api/auth/users', headers: { origin: 'null', [LAUNCH_HEADER]: 'secret-of-this-launch' } });
      expect(ok.statusCode).toBe(200);
      expect(ok.headers['access-control-allow-origin']).toBe('null');
    } finally {
      await desktop.close();
    }
  });
});

// ------------------------------------------------------------------------------------------------ 3.3
describe('3.3 Supabase key: safeStorage on the desktop, never inside a database copy', () => {
  const KEY = 'sb_secret_THE-SERVICE-KEY-1234567890';
  function fakeSafeStorage(available = true): SafeStorageLike {
    return {
      isEncryptionAvailable: () => available,
      encryptString: (text: string) => Buffer.from(Buffer.from(text, 'utf8').map((b) => b ^ 0x33)),
      decryptString: (buf: Buffer) => Buffer.from(buf.map((b) => b ^ 0x33)).toString('utf8'),
    };
  }
  const storedKey = () => JSON.parse(one<{ value: string }>("SELECT value FROM settings WHERE key = 'backup'").value).supabase?.key ?? null;
  const copyKey = (copy: string) => {
    const raw = fs.readFileSync(copy);
    return raw.includes(Buffer.from(KEY));
  };
  const saveLegacyKey = () => sqlite.prepare("INSERT INTO settings (key, value, created_at) VALUES ('backup', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .run(JSON.stringify({ localFolder: null, keep: 30, supabase: { url: 'https://x.supabase.co', key: KEY, bucket: 'backups', enabled: false } }), Date.now());

  it('an older key saved in SQLite moves into the secure store, leaves the database and the existing local backups', async () => {
    saveLegacyKey();
    const plain = new BackupManager(db, sqlite, file);
    const old = plain.createLocal(); // made by the older version: the copy is now stripped anyway, so put the key back in it
    const legacy = new (await import('better-sqlite3')).default(old.path!);
    legacy.prepare("UPDATE settings SET value = ? WHERE key = 'backup'").run(JSON.stringify({ supabase: { url: 'https://x.supabase.co', key: KEY, bucket: 'backups', enabled: false } }));
    legacy.close();
    expect(copyKey(old.path!)).toBe(true);

    const keyFile = path.join(dir, 'userData', 'supabase-key.bin');
    const manager = new BackupManager(db, sqlite, file);
    manager.attachKeyStore(createSafeStorageSecretStore(keyFile, fakeSafeStorage()));
    expect(storedKey()).toBeNull();
    expect(manager.getConfig().supabase.key).toBe(KEY);
    expect(fs.readFileSync(keyFile).includes(Buffer.from(KEY))).toBe(false); // encrypted on disk
    expect(copyKey(old.path!)).toBe(false); // scrubbed from the old backup file

    const fresh = manager.createLocal();
    expect(copyKey(fresh.path!)).toBe(false);
    const preUpdate = manager.createPreUpdate('9.9.9');
    expect(copyKey(preUpdate.path!)).toBe(false);
  });

  it('PUT /api/settings/backup stores the key in the secure store; the API only says it is configured', async () => {
    const keyFile = path.join(dir, 'userData', 'supabase-key.bin');
    const manager = new BackupManager(db, sqlite, file);
    manager.attachKeyStore(createSafeStorageSecretStore(keyFile, fakeSafeStorage()));
    await app.close();
    app = buildApp(db, { backupManager: manager });
    await signIn();
    const put = await call('owner', 'PUT', '/api/settings/backup', { localFolder: null, supabase: { url: 'https://x.supabase.co', key: KEY, bucket: 'backups', enabled: false } });
    expect(put.statusCode).toBe(200);
    expect(storedKey()).toBeNull();
    expect(manager.getConfig().supabase.key).toBe(KEY);
    const settings = await call('owner', 'GET', '/api/settings');
    expect(settings.body.includes(KEY)).toBe(false);
    expect(settings.json().backup.supabase).toMatchObject({ keyConfigured: true, keyInSecureStorage: true });
    // saving again with an empty key keeps it
    await call('owner', 'PUT', '/api/settings/backup', { localFolder: null, supabase: { url: 'https://x.supabase.co', key: null, bucket: 'backups', enabled: false } });
    expect(manager.getConfig().supabase.key).toBe(KEY);
  });

  it('without OS encryption (browser dev) the key stays in SQLite, but local copies still do not carry it', () => {
    saveLegacyKey();
    const manager = new BackupManager(db, sqlite, file);
    manager.attachKeyStore(createSafeStorageSecretStore(path.join(dir, 'k.bin'), fakeSafeStorage(false)));
    expect(storedKey()).toBe(KEY);
    expect(manager.getConfig().supabase.key).toBe(KEY);
    const copy = manager.createLocal();
    expect(copyKey(copy.path!)).toBe(false);
    expect(stripSecretsFromCopy(copy.path!)).toBe(false); // nothing left to strip
  });
});

// ------------------------------------------------------------------------------------------------ 3.4
describe('3.4 sessions: deactivated users and PIN changes', () => {
  it('a user deactivated behind the session gets 401 (the web logs out), not 400', async () => {
    sqlite.prepare('UPDATE users SET active = 0 WHERE id = ?').run(idOf('cashier'));
    const me = await call('cashier', 'GET', '/api/auth/me');
    expect(me.statusCode).toBe(401);
    expect(me.json().error.code).toBe('auth.user_invalid');
    sqlite.prepare('UPDATE users SET active = 1 WHERE id = ?').run(idOf('cashier'));
    expect((await call('cashier', 'GET', '/api/auth/me')).statusCode).toBe(401); // that token is gone for good
  });

  it('deactivating a user or changing their PIN ends their open sessions; the owner changing their own PIN stays signed in', async () => {
    const cashier = idOf('cashier');
    expect((await call('owner', 'PATCH', `/api/settings/users/${cashier}`, { pin: '2468' })).statusCode).toBe(200);
    expect((await call('cashier', 'GET', '/api/auth/me')).statusCode).toBe(401);
    tokens.cashier = (await login(cashier, '2468')).json().token;
    expect((await call('cashier', 'GET', '/api/auth/me')).statusCode).toBe(200);
    expect((await call('owner', 'PATCH', `/api/settings/users/${cashier}`, { active: false })).statusCode).toBe(200);
    expect((await call('cashier', 'GET', '/api/auth/me')).statusCode).toBe(401);

    const owner = idOf('owner');
    const second = (await login(owner, DEFAULT_PINS.owner)).json().token as string; // the owner on another window
    expect((await call('owner', 'PATCH', `/api/settings/users/${owner}`, { pin: '97531' })).statusCode).toBe(200);
    expect((await call('owner', 'GET', '/api/auth/me')).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${second}` } })).statusCode).toBe(401);
  });
});

// ------------------------------------------------------------------------------------------------ 3.9 / 3.10 (server side)
describe('3.9 saved price-tier names reach the shop info and the reports', () => {
  it('/api/shop returns the saved names; the profit report labels tiers with them', async () => {
    sqlite.prepare("UPDATE settings SET value = ? WHERE key = 'priceTierNames'")
      .run(JSON.stringify({ retail: 'قطاعي', wholesale: 'جملة', super_wholesale: 'سعر خاص' }));
    const shop = (await app.inject({ method: 'GET', url: '/api/shop' })).json();
    expect(shop.priceTierNames).toEqual({ retail: 'قطاعي', wholesale: 'جملة', super_wholesale: 'سعر خاص' });
    const from = '2000-01-01';
    const to = '2100-01-01';
    const report = (await call('owner', 'GET', `/api/reports/profit-loss?from=${from}&to=${to}`)).json();
    const tiers = new Set(report.rows.map((r: { tier: string }) => r.tier));
    expect(tiers.has('قطاعي')).toBe(true);
    expect(tiers.has('مفرق')).toBe(false);
  });
});

describe('3.10 stock count differences read «عجز / زيادة»', () => {
  it('diffText says short or surplus with the quantity, never a minus sign', async () => {
    const p = one<{ id: number; q: number }>('SELECT id, stock_qty AS q FROM products WHERE active = 1 AND stock_qty > 3 ORDER BY id LIMIT 1');
    const count = (await call('owner', 'POST', '/api/stock-counts', {})).json().id as number;
    const line = async () => (await call('owner', 'GET', `/api/stock-counts/${count}`)).json().lines.find((l: { productId: number }) => l.productId === p.id);
    await call('owner', 'PUT', `/api/stock-counts/${count}/lines/${p.id}`, { countedBase: p.q - 2 });
    expect((await line()).diffText).toMatch(/^عجز \d/);
    await call('owner', 'PUT', `/api/stock-counts/${count}/lines/${p.id}`, { countedBase: p.q + 1 });
    expect((await line()).diffText).toMatch(/^زيادة \d/);
    await call('owner', 'PUT', `/api/stock-counts/${count}/lines/${p.id}`, { countedBase: p.q });
    expect((await line()).diffText).toBe('مطابق');
  });
});

// ------------------------------------------------------------------------------------------------ notes carried from phase 2
describe('phase-2 notes: box checks on a receipt void and on cash paid for a purchase', () => {
  const box = async (methodId: number) =>
    ((await call('owner', 'GET', '/api/session')).json().boxes as { methodId: number; expected: number }[]).find((b) => b.methodId === methodId)?.expected;

  it('voiding a receipt whose money already left the box needs the owner to confirm', async () => {
    const wallet = (await call('owner', 'POST', '/api/payment-methods', { name: 'محفظة اختبار' })).json().id as number;
    const customer = one<{ id: number }>('SELECT id FROM customers WHERE is_walk_in = 0 ORDER BY id LIMIT 1').id;
    const receipt = (await call('owner', 'POST', '/api/vouchers/receipt', { customerId: customer, payments: [{ methodId: wallet, amount: 5000 }] })).json();
    const category = one<{ id: number }>('SELECT id FROM expense_categories LIMIT 1').id;
    expect((await call('owner', 'POST', '/api/expenses', { categoryId: category, payment: { methodId: wallet, amount: 4000 } })).statusCode).toBe(200);
    expect(await box(wallet)).toBe(1000);
    const refused = await call('owner', 'POST', `/api/vouchers/${receipt.id}/void`, {});
    expect(refused.json().error.code).toBe('cash.box_short');
    expect(one<{ s: string }>('SELECT status AS s FROM vouchers WHERE id = ?', receipt.id).s).toBe('posted');
    expect((await call('owner', 'POST', `/api/vouchers/${receipt.id}/void`, { allowNegativeBox: true })).statusCode).toBe(200);
    expect(await box(wallet)).toBe(-4000);
    expect(one<{ n: number }>("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'cash.negative_box' AND entity_id = ?", wallet).n).toBe(1);
  });

  it('a purchase paid from a box that does not hold the cash needs the owner to confirm', async () => {
    const wallet = (await call('owner', 'POST', '/api/payment-methods', { name: 'محفظة شراء' })).json().id as number;
    const supplier = one<{ id: number }>('SELECT id FROM suppliers ORDER BY id LIMIT 1').id;
    const p = one<{ id: number; unitId: number }>('SELECT p.id, u.id AS unitId FROM products p JOIN product_units u ON u.product_id = p.id AND u.factor = 1 WHERE p.track_expiry = 0 AND p.active = 1 ORDER BY p.id LIMIT 1');
    const body = { supplierId: supplier, lines: [{ productId: p.id, unitId: p.unitId, qty: 2, unitCost: 1000 }], payments: [{ methodId: wallet, amount: 2000 }] };
    const before = one<{ n: number }>('SELECT COUNT(*) AS n FROM purchase_invoices').n;
    expect((await call('owner', 'POST', '/api/purchases', body)).json().error.code).toBe('cash.box_short');
    expect(one<{ n: number }>('SELECT COUNT(*) AS n FROM purchase_invoices').n).toBe(before);
    expect((await call('owner', 'POST', '/api/purchases', { ...body, allowNegativeBox: true })).statusCode).toBe(200);
    expect(await box(wallet)).toBe(-2000);
  });
});

describe('phase-2 note: date-range reports follow the business date of the day', () => {
  it('a sale made after midnight on a day left open counts on that day', async () => {
    const inv = one<{ id: number; session: number }>("SELECT id, session_id AS session FROM sales_invoices WHERE status = 'posted' ORDER BY id LIMIT 1");
    const afterMidnight = new Date(2020, 0, 3, 0, 30).getTime(); // 00:30 on 3 Jan, local time
    sqlite.prepare("UPDATE cash_sessions SET business_date = '2020-01-02' WHERE id = ?").run(inv.session);
    sqlite.prepare('UPDATE sales_invoices SET posted_at = ? WHERE session_id = ?').run(afterMidnight, inv.session);
    const total = one<{ t: number }>("SELECT SUM(total) AS t FROM sales_invoices WHERE status = 'posted' AND session_id = ?", inv.session).t;
    const sales = async (day: string) => (await call('owner', 'GET', `/api/reports/profit-loss?from=${day}&to=${day}`)).json().rows
      .reduce((a: number, r: { sales: number }) => a + r.sales, 0);
    expect(await sales('2020-01-02')).toBe(total);
    expect(await sales('2020-01-03')).toBe(0);
    const perDay = (await call('owner', 'GET', '/api/reports/profit-loss?from=2020-01-01&to=2020-01-05')).json().rows;
    expect(perDay.every((r: { period: string }) => r.period === '2020-01-02')).toBe(true);
  });
});
