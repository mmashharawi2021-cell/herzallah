/**
 * Automatic cloud backup after every change + manual-only cloud restore.
 * No real network: `fetch` is a fake Supabase Storage; timers are faked so the 4 s debounce / 60 s retry cost nothing.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb, type Db } from '../src/db/client';
import { buildApp } from '../src/http/app';
import { startServer } from '../src/http/server';
import { AUTO_BACKUP_DEBOUNCE_MS, AUTO_BACKUP_RETRY_MS, AutoBackupScheduler } from '../src/services/auto-backup';
import { AUTO_OBJECT, BackupManager, decryptBackup, deviceId, encryptBackup } from '../src/services/backup';
import { DEFAULT_PINS } from '../src/seed/defaults';
import { seedDemo } from '../src/seed/demo';

const PASS = 'كلمة-سر-السحابة-2026';
const CLOUD = { url: 'https://supabase.test', key: 'service-key-secret', bucket: 'herzallah', enabled: true };

/** Fake Supabase Storage: bucket info, upload (upsert), list, authenticated download. */
function fakeSupabase() {
  const objects = new Map<string, { body: Buffer; updatedAt: string }>();
  const calls: { method: string; url: string }[] = [];
  let offline = false;
  let gate: Promise<void> | null = null;
  let inFlight = 0;
  let maxInFlight = 0;
  let onDownload: (() => void) | null = null;
  const fetchMock = vi.fn(async (input: string | URL, init: RequestInit = {}) => {
    const url = String(input);
    const method = init.method ?? 'GET';
    calls.push({ method, url });
    if (!(init.signal instanceof AbortSignal)) throw new Error('every Supabase request must carry a timeout signal');
    if (offline) throw new TypeError('fetch failed');
    const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200, headers: { 'content-type': 'application/json' } });
    if (url.endsWith(`/storage/v1/bucket/${CLOUD.bucket}`)) return json({ id: CLOUD.bucket, public: false });
    if (url.includes(`/storage/v1/object/list/${CLOUD.bucket}`)) {
      return json([...objects].map(([name, o]) => ({ name, id: name, created_at: o.updatedAt, updated_at: o.updatedAt, metadata: { size: o.body.length } })));
    }
    const download = url.match(/\/storage\/v1\/object\/authenticated\/[^/]+\/(.+)$/);
    if (download) {
      onDownload?.();
      const o = objects.get(decodeURIComponent(download[1]!));
      return o ? new Response(new Uint8Array(o.body)) : new Response('not found', { status: 404 });
    }
    const upload = url.match(/\/storage\/v1\/object\/[^/]+\/(.+)$/);
    if (upload && method === 'POST') {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        if (gate) await gate;
        objects.set(decodeURIComponent(upload[1]!), { body: Buffer.from(init.body as Uint8Array), updatedAt: new Date().toISOString() });
      } finally { inFlight -= 1; }
      return json({ Key: upload[1] });
    }
    return new Response('unexpected', { status: 500 });
  });
  return {
    fetchMock, objects, calls,
    uploads: () => calls.filter((c) => c.method === 'POST' && /\/object\/(?!list)/.test(c.url)).length,
    get maxInFlight() { return maxInFlight; },
    setOffline: (v: boolean) => { offline = v; },
    hold: () => { let release!: () => void; gate = new Promise<void>((r) => { release = r; }); return () => { gate = null; release(); }; },
    beforeDownload: (fn: () => void) => { onDownload = fn; },
  };
}

let dir: string;
let file: string;
let db: Db;
let sqlite: Database.Database;
let manager: BackupManager;
let scheduler: AutoBackupScheduler;
let app: FastifyInstance;
let cloud: ReturnType<typeof fakeSupabase>;
const tokens = { owner: '', cashier: '' };
type Role = keyof typeof tokens;
const one = <T>(q: string, ...p: unknown[]) => sqlite.prepare(q).get(...p) as T;
const call = (role: Role, method: 'GET' | 'POST' | 'PUT', url: string, payload?: object) =>
  app.inject({ method, url, headers: { authorization: `Bearer ${tokens[role]}` }, ...(payload ? { payload } : {}) });
const status = async (role: Role = 'owner') => (await call(role, 'GET', '/api/backup/sync-status')).json();
const settle = () => new Promise((r) => setImmediate(r)); // onResponse hooks run just after the reply
const cash = () => one<{ id: number }>("SELECT id FROM payment_methods WHERE name = 'نقدي شيكل'").id;
const piece = () => one<{ productId: number; unitId: number; price: number }>(`
  SELECT p.id AS productId, u.id AS unitId, u.price_retail AS price FROM products p JOIN product_units u ON u.product_id = p.id AND u.factor = 1
  WHERE p.stock_qty > 20 ORDER BY p.id LIMIT 1`);
/** A real write through the API (a cash sale). */
async function sell(qty = 1) {
  const p = piece();
  const walkIn = one<{ id: number }>('SELECT id FROM customers WHERE is_walk_in = 1').id;
  const d = (await call('cashier', 'PUT', '/api/drafts', { customerId: walkIn, priceTier: 'retail', lines: [{ productId: p.productId, unitId: p.unitId, qty, unitPrice: p.price }] })).json();
  const r = await call('cashier', 'POST', `/api/drafts/${d.id}/post`, { payments: [{ methodId: cash(), amount: p.price * qty }] });
  expect(r.statusCode).toBe(200);
  await settle();
  return r.json();
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  cloud = fakeSupabase();
  vi.stubGlobal('fetch', cloud.fetchMock);
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'herzallah-auto-'));
  file = path.join(dir, 'shop.db');
  ({ db, sqlite } = openDb(file));
  seedDemo(db);
  manager = new BackupManager(db, sqlite, file);
  manager.setConfig({ localFolder: path.join(dir, 'backups'), keep: 30, supabase: CLOUD }, PASS);
  scheduler = new AutoBackupScheduler(manager);
  app = buildApp(db, { backupManager: manager, autoBackup: scheduler });
  for (const role of ['owner', 'cashier'] as const) {
    const userId = one<{ id: number }>('SELECT id FROM users WHERE role = ?', role).id;
    tokens[role] = (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { userId, pin: DEFAULT_PINS[role] } })).json().token;
  }
});

afterEach(async () => {
  await scheduler.stop();
  await app.close();
  if (sqlite.open) sqlite.close();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('automatic cloud backup after every change', () => {
  it('goes local_only → syncing → synced after a 4 s debounce and uploads one live encrypted object', async () => {
    expect((await status()).status).toBe('local_only'); // never uploaded yet
    await sell();
    const pending = await status();
    expect(pending.status).toBe('local_only');
    expect(pending.lastLocalAt).toBeTypeOf('number');

    const release = cloud.hold();
    await vi.advanceTimersByTimeAsync(AUTO_BACKUP_DEBOUNCE_MS - 1);
    expect(cloud.uploads()).toBe(0); // still inside the debounce window
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(cloud.uploads()).toBe(1));
    expect((await status()).status).toBe('syncing');
    release();
    await vi.waitFor(async () => expect((await status()).status).toBe('synced'));
    const done = await status();
    expect(done.lastCloudAt).toBeTypeOf('number');
    expect(done.lastError).toBeNull();

    // the only object is the live one, and it is a valid encrypted snapshot of the shop
    expect([...cloud.objects.keys()]).toEqual([AUTO_OBJECT]);
    const restored = path.join(dir, 'check.db');
    fs.writeFileSync(restored, decryptBackup(cloud.objects.get(AUTO_OBJECT)!.body, PASS));
    const copy = new Database(restored, { readonly: true });
    expect(copy.pragma('integrity_check', { simple: true })).toBe('ok');
    expect(copy.prepare("SELECT COUNT(*) FROM sales_invoices WHERE status = 'posted'").pluck().get())
      .toBe(one<{ n: number }>("SELECT COUNT(*) AS n FROM sales_invoices WHERE status = 'posted'").n);
    copy.close();
    expect(one<{ n: number }>('SELECT COUNT(*) AS n FROM backups WHERE path = ?', AUTO_OBJECT).n).toBe(1); // one history row, refreshed
  });

  it('batches a burst of changes into one upload, overwrites the same object, and ignores keystroke autosaves and logins', async () => {
    for (let i = 0; i < 5; i++) {
      await sell();
      await vi.advanceTimersByTimeAsync(1_000); // each change re-arms the 4 s debounce
    }
    expect(cloud.uploads()).toBe(0);
    await vi.advanceTimersByTimeAsync(AUTO_BACKUP_DEBOUNCE_MS);
    await vi.waitFor(async () => expect((await status()).status).toBe('synced'));
    expect(cloud.uploads()).toBe(1);

    // POS draft autosave on every keystroke, held invoices, PIN checks: not data changes
    const p = piece();
    const walkIn = one<{ id: number }>('SELECT id FROM customers WHERE is_walk_in = 1').id;
    const d = (await call('cashier', 'PUT', '/api/drafts', { customerId: walkIn, priceTier: 'retail', lines: [{ ...p, qty: 1, unitPrice: p.price }] })).json();
    for (let q = 2; q < 8; q++) await call('cashier', 'PUT', '/api/drafts', { id: d.id, customerId: walkIn, priceTier: 'retail', lines: [{ ...p, qty: q, unitPrice: p.price }] });
    await call('cashier', 'POST', `/api/drafts/${d.id}/hold`, {});
    await call('cashier', 'POST', '/api/auth/verify-owner', { pin: DEFAULT_PINS.owner });
    await settle();
    await vi.advanceTimersByTimeAsync(AUTO_BACKUP_DEBOUNCE_MS * 2);
    expect(cloud.uploads()).toBe(1);
    expect((await status()).status).toBe('synced');

    // other kinds of writes do count: a customer, an expense, settings
    expect((await call('owner', 'POST', '/api/customers', { name: 'عميل جديد للنسخ' })).statusCode).toBe(200);
    await settle();
    expect((await status()).status).toBe('local_only');
    await vi.advanceTimersByTimeAsync(AUTO_BACKUP_DEBOUNCE_MS);
    await vi.waitFor(() => expect(cloud.uploads()).toBe(2));
    expect([...cloud.objects.keys()]).toEqual([AUTO_OBJECT]); // upsert: still one file
  });

  it('runs one upload at a time; changes during an upload cause exactly one more upload right after', async () => {
    await sell();
    const release = cloud.hold();
    await vi.advanceTimersByTimeAsync(AUTO_BACKUP_DEBOUNCE_MS);
    await vi.waitFor(() => expect(cloud.uploads()).toBe(1));
    // three more sales while the first upload is still running
    for (let i = 0; i < 3; i++) {
      await sell();
      await vi.advanceTimersByTimeAsync(AUTO_BACKUP_DEBOUNCE_MS);
    }
    expect(cloud.uploads()).toBe(1);
    expect((await status()).status).toBe('syncing');
    release();
    await vi.waitFor(async () => expect((await status()).status).toBe('synced'));
    expect(cloud.uploads()).toBe(2);
    expect(cloud.maxInFlight).toBe(1);
    await vi.advanceTimersByTimeAsync(AUTO_BACKUP_RETRY_MS * 2);
    expect(cloud.uploads()).toBe(2); // nothing left to send
  });

  it('offline: stays «محفوظ محلياً» quietly, retries every 60 s, and syncs once the connection is back', async () => {
    cloud.setOffline(true);
    const response = await sell(); // the sale itself is never affected
    expect(response.number).toBeGreaterThan(0);
    await vi.advanceTimersByTimeAsync(AUTO_BACKUP_DEBOUNCE_MS);
    await vi.waitFor(async () => expect((await status()).lastError).toBeTruthy());
    const owner = await status('owner');
    expect(owner.status).toBe('local_only');
    expect(owner.lastError).toMatch(/[؀-ۿ]/);
    const cashier = await status('cashier');
    expect(cashier.status).toBe('local_only');
    expect(cashier).not.toHaveProperty('lastError');
    expect(cashier).not.toHaveProperty('locked');
    expect(JSON.stringify(cashier) + JSON.stringify(owner)).not.toContain(CLOUD.key);
    expect(JSON.stringify(owner)).not.toContain(dir);

    const attempts = cloud.calls.length;
    await vi.advanceTimersByTimeAsync(AUTO_BACKUP_RETRY_MS);
    await vi.waitFor(() => expect(cloud.calls.length).toBeGreaterThan(attempts)); // automatic retry
    expect((await status()).status).toBe('local_only');

    cloud.setOffline(false);
    await vi.advanceTimersByTimeAsync(AUTO_BACKUP_RETRY_MS);
    await vi.waitFor(async () => expect((await status()).status).toBe('synced'));
    expect(cloud.objects.has(AUTO_OBJECT)).toBe(true);
  });

  it('«مزامنة الآن» is available to the cashier and returns immediately; unconfigured cloud reports «unconfigured»', async () => {
    await sell();
    const now = await call('cashier', 'POST', '/api/backup/sync-now', {});
    expect(now.statusCode).toBe(200);
    expect(['syncing', 'local_only', 'synced']).toContain(now.json().status);
    await vi.waitFor(async () => expect((await status('cashier')).status).toBe('synced'));

    manager.setConfig({ localFolder: path.join(dir, 'backups'), keep: 30, supabase: { ...CLOUD, enabled: false } });
    expect((await status('cashier')).status).toBe('unconfigured');
    await sell();
    await vi.advanceTimersByTimeAsync(AUTO_BACKUP_DEBOUNCE_MS + AUTO_BACKUP_RETRY_MS);
    expect(cloud.uploads()).toBe(1);
  });

  it('waits for the passphrase after a restart: «محفوظ محلياً», then uploads as soon as the owner unlocks', async () => {
    await scheduler.stop();
    await app.close();
    manager = new BackupManager(db, sqlite, file); // a new session: passphrase is memory-only
    scheduler = new AutoBackupScheduler(manager);
    app = buildApp(db, { backupManager: manager, autoBackup: scheduler });
    for (const role of ['owner', 'cashier'] as const) {
      const userId = one<{ id: number }>('SELECT id FROM users WHERE role = ?', role).id;
      tokens[role] = (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { userId, pin: DEFAULT_PINS[role] } })).json().token;
    }
    await sell();
    await vi.advanceTimersByTimeAsync(AUTO_BACKUP_DEBOUNCE_MS + AUTO_BACKUP_RETRY_MS);
    expect(cloud.uploads()).toBe(0);
    expect(await status()).toMatchObject({ status: 'local_only', locked: true });
    expect((await call('owner', 'PUT', '/api/settings/backup', { localFolder: path.join(dir, 'backups'), supabase: { url: CLOUD.url, bucket: CLOUD.bucket, enabled: true }, passphrase: PASS })).statusCode).toBe(200);
    await vi.waitFor(() => expect(cloud.uploads()).toBe(1)); // unlocking sends the pending sale right away
    // saving the backup settings is itself a change: one more upload after the debounce, then everything is in the cloud
    await vi.advanceTimersByTimeAsync(AUTO_BACKUP_DEBOUNCE_MS);
    await vi.waitFor(async () => expect((await status()).status).toBe('synced'));
    expect(cloud.uploads()).toBe(2);
  });
});

describe('one automatic copy per computer', () => {
  it('names the live copy after this computer, so a test PC on the same bucket never overwrites the shop copy', async () => {
    expect(deviceId('DESKTOP-0LNQJP7')).toBe('desktop-0lnqjp7');
    expect(deviceId('Shop PC #2')).toBe('shop-pc-2');
    expect(deviceId('حاسوب')).toBe('device');
    expect(AUTO_OBJECT).toMatch(/^latest-auto-[a-z0-9-]+.enc$/);
    // the shop computer's copy and the old shared copy are already in the bucket
    const shop = { body: Buffer.from('shop'), updatedAt: new Date().toISOString() };
    cloud.objects.set('latest-auto-desktop-0lnqjp7.enc', shop);
    cloud.objects.set('latest-auto.enc', { body: Buffer.from('old'), updatedAt: new Date().toISOString() });
    await sell();
    await vi.advanceTimersByTimeAsync(AUTO_BACKUP_DEBOUNCE_MS);
    await vi.waitFor(async () => expect((await status()).status).toBe('synced'));
    expect(cloud.objects.get('latest-auto-desktop-0lnqjp7.enc')).toBe(shop); // untouched
    const list = (await call('owner', 'GET', '/api/backup/cloud')).json() as { name: string; auto: boolean; device: string | null; thisDevice: boolean }[];
    const byName = Object.fromEntries(list.map((o) => [o.name, o]));
    expect(byName[AUTO_OBJECT]).toMatchObject({ auto: true, thisDevice: true });
    if (AUTO_OBJECT !== 'latest-auto-desktop-0lnqjp7.enc') expect(byName['latest-auto-desktop-0lnqjp7.enc']).toMatchObject({ auto: true, device: 'desktop-0lnqjp7', thisDevice: false });
    expect(byName['latest-auto.enc']).toMatchObject({ auto: true, device: null, thisDevice: false });
  });
});

describe('cloud restore is manual only', () => {
  it('never restores or even downloads anything when the app starts, runs for a while, or comes back online', async () => {
    await scheduler.stop();
    await app.close();
    sqlite.close();
    // the cloud already holds a backup — a tempting target for an "automatic" restore
    cloud.objects.set(AUTO_OBJECT, { body: encryptBackup(fs.readFileSync(file), PASS), updatedAt: new Date().toISOString() });
    const before = cloud.calls.length;
    const server = await startServer({ dbFile: file, port: 0 });
    await vi.advanceTimersByTimeAsync(10 * 60_000); // past the 5-minute background sync interval
    await server.close();
    const during = cloud.calls.slice(before);
    expect(during.filter((c) => c.url.includes('/object/authenticated/') || c.url.includes('/object/list/'))).toEqual([]);
    expect(fs.existsSync(`${file}.restore-pending`)).toBe(false);
    ({ db, sqlite } = openDb(file));
    expect(one<{ n: number }>("SELECT COUNT(*) AS n FROM audit_log WHERE action IN ('backup.restore', 'backup.cloud_restore')").n).toBe(0);
    manager = new BackupManager(db, sqlite, file);
    scheduler = new AutoBackupScheduler(manager);
    app = buildApp(db, { backupManager: manager, autoBackup: scheduler });
  });

  it('lists the cloud backups for the owner and restores one only after confirmation + passphrase, safety snapshot first', async () => {
    // a dated backup and the live automatic one
    const dated = manager.createLocal('herzallah', false);
    await manager.syncLocal(dated.id);
    await sell();
    await vi.advanceTimersByTimeAsync(AUTO_BACKUP_DEBOUNCE_MS);
    await vi.waitFor(async () => expect((await status()).status).toBe('synced'));
    const salesInCloud = one<{ n: number }>("SELECT COUNT(*) AS n FROM sales_invoices WHERE status = 'posted'").n;

    const list = await call('owner', 'GET', '/api/backup/cloud');
    expect(list.statusCode).toBe(200);
    const names = list.json().map((o: { name: string; size: number; auto: boolean }) => o.name);
    expect(names).toContain(AUTO_OBJECT);
    expect(names.some((n: string) => n.startsWith('herzallah-') && n.endsWith('.enc'))).toBe(true);
    expect(list.json().every((o: { size: number }) => o.size > 0)).toBe(true);

    // cashier: neither the list nor the restore
    expect((await call('cashier', 'GET', '/api/backup/cloud')).statusCode).toBe(403);
    expect((await call('cashier', 'POST', '/api/backup/cloud/restore', { name: AUTO_OBJECT, passphrase: PASS, confirm: true })).statusCode).toBe(403);
    // owner without the explicit confirmation / with a wrong passphrase / with a path-like name
    expect((await call('owner', 'POST', '/api/backup/cloud/restore', { name: AUTO_OBJECT, passphrase: PASS })).statusCode).toBe(400);
    expect((await call('owner', 'POST', '/api/backup/cloud/restore', { name: AUTO_OBJECT, passphrase: 'wrong-pass-123', confirm: true })).json().error.code).toBe('backup.decrypt_failed');
    expect((await call('owner', 'POST', '/api/backup/cloud/restore', { name: '../shop.db.enc', passphrase: PASS, confirm: true })).json().error.code).toBe('backup.not_found');
    expect(fs.existsSync(`${file}.restore-pending`)).toBe(false);

    // a sale after the last upload: the restore brings the shop back to the cloud state
    await sell();
    const safetyFolder = path.join(dir, 'backups');
    const safetyCount = () => fs.readdirSync(safetyFolder).filter((f) => f.startsWith('safety-before-restore')).length;
    const safetiesBefore = safetyCount();
    let safetyBeforeDownload = false;
    cloud.beforeDownload(() => { safetyBeforeDownload = safetyCount() > safetiesBefore; });
    const ok = await call('owner', 'POST', '/api/backup/cloud/restore', { name: AUTO_OBJECT, passphrase: PASS, confirm: true });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ restartRequired: true, safetySnapshotCreated: true });
    expect(safetyBeforeDownload).toBe(true); // the current data was snapshotted before anything was downloaded
    expect(fs.existsSync(`${file}.restore-pending`)).toBe(true);

    // nothing more is uploaded from the database that is about to be replaced
    const uploads = cloud.uploads();
    await sell();
    await vi.advanceTimersByTimeAsync(AUTO_BACKUP_DEBOUNCE_MS + AUTO_BACKUP_RETRY_MS);
    expect(cloud.uploads()).toBe(uploads);
    expect((await status()).lastError).toContain('استعادة مجدولة');

    await scheduler.stop();
    await app.close();
    sqlite.close();
    ({ db, sqlite } = openDb(file)); // restart applies it
    expect(one<{ n: number }>("SELECT COUNT(*) AS n FROM sales_invoices WHERE status = 'posted'").n).toBe(salesInCloud);
    expect(one<{ n: number }>("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'backup.restore'").n).toBe(1);
    expect(sqlite.pragma('integrity_check', { simple: true })).toBe('ok');
    manager = new BackupManager(db, sqlite, file);
    scheduler = new AutoBackupScheduler(manager);
    app = buildApp(db, { backupManager: manager, autoBackup: scheduler });
  });
});
