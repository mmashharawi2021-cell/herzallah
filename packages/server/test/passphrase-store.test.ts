/** Saved cloud-backup passphrase (Electron safeStorage on the desktop; a fake here — no Electron in tests). */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb, type Db } from '../src/db/client';
import { buildApp } from '../src/http/app';
import { AutoBackupScheduler } from '../src/services/auto-backup';
import { BackupManager, encryptBackup } from '../src/services/backup';
import { createSafeStoragePassphraseStore, type SafeStorageLike } from '../src/services/passphrase-store';
import { DEFAULT_PINS } from '../src/seed/defaults';
import { seedDemo } from '../src/seed/demo';

const PASS = 'كلمة-مرور-المحل-2026';

/** Stand-in for Electron safeStorage: reversible, but never the plain text on disk. */
function fakeSafeStorage(available = true): SafeStorageLike & { available: boolean; broken: boolean } {
  const s = {
    available, broken: false,
    isEncryptionAvailable: () => s.available,
    encryptString: (text: string) => Buffer.from(Buffer.from(text, 'utf8').map((b) => b ^ 0x5a)),
    decryptString: (buf: Buffer) => {
      if (s.broken) throw new Error('Error while decrypting the ciphertext provided to safeStorage.decryptString.');
      return Buffer.from(buf.map((b) => b ^ 0x5a)).toString('utf8');
    },
  };
  return s;
}

let dir: string;
let file: string;
let storeFile: string;
let db: Db;
let sqlite: Database.Database;
let app: FastifyInstance;
let manager: BackupManager;
let scheduler: AutoBackupScheduler | undefined;
const tokens = { owner: '', cashier: '' };
const one = <T>(q: string, ...p: unknown[]) => sqlite.prepare(q).get(...p) as T;
const call = (role: keyof typeof tokens, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: object) =>
  app.inject({ method, url, headers: { authorization: `Bearer ${tokens[role]}` }, ...(payload ? { payload } : {}) });

async function boot(safe: SafeStorageLike) {
  manager = new BackupManager(db, sqlite, file);
  manager.attachPassphraseStore(createSafeStoragePassphraseStore(storeFile, safe));
  await scheduler?.stop();
  scheduler = new AutoBackupScheduler(manager);
  app = buildApp(db, { backupManager: manager, autoBackup: scheduler });
  for (const role of ['owner', 'cashier'] as const) {
    const userId = one<{ id: number }>('SELECT id FROM users WHERE role = ?', role).id;
    tokens[role] = (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { userId, pin: DEFAULT_PINS[role] } })).json().token;
  }
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'herzallah-pass-'));
  file = path.join(dir, 'shop.db');
  storeFile = path.join(dir, 'userData', 'backup-passphrase.bin');
  ({ db, sqlite } = openDb(file));
  seedDemo(db);
});

afterEach(async () => {
  await scheduler?.stop();
  scheduler = undefined;
  await app?.close();
  if (sqlite.open) sqlite.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('safeStorage passphrase store', () => {
  it('saves only OS-encrypted bytes, loads them back, and clears them', () => {
    const safe = fakeSafeStorage();
    const store = createSafeStoragePassphraseStore(storeFile, safe);
    expect(store.available()).toBe(true);
    expect(store.has()).toBe(false);
    expect(store.load()).toBeNull();
    store.save(PASS);
    expect(store.has()).toBe(true);
    expect(fs.readFileSync(storeFile).toString('utf8')).not.toContain(PASS);
    expect(fs.readFileSync(storeFile).includes(Buffer.from(PASS, 'utf8'))).toBe(false);
    expect(store.load()).toBe(PASS);
    expect(fs.existsSync(`${storeFile}.tmp`)).toBe(false); // atomic write
    store.clear();
    expect(store.has()).toBe(false);
    expect(store.load()).toBeNull();
  });

  it('falls back quietly when safeStorage is unavailable or the file cannot be decrypted', () => {
    const safe = fakeSafeStorage(false);
    const store = createSafeStoragePassphraseStore(storeFile, safe);
    expect(store.available()).toBe(false);
    expect(() => store.save(PASS)).toThrow();
    expect(fs.existsSync(storeFile)).toBe(false);

    safe.available = true;
    store.save(PASS);
    safe.broken = true; // e.g. the file was copied to another Windows user
    expect(store.load()).toBeNull();
    const throwing = createSafeStoragePassphraseStore(storeFile, { isEncryptionAvailable: () => { throw new Error('no app'); }, encryptString: () => Buffer.alloc(0), decryptString: () => '' });
    expect(throwing.available()).toBe(false);
    expect(throwing.load()).toBeNull();
  });
});

describe('saved passphrase in the app', () => {
  it('unlocks the automatic backup right after a restart, without the owner typing it', async () => {
    const safe = fakeSafeStorage();
    createSafeStoragePassphraseStore(storeFile, safe).save(PASS);
    await boot(safe);
    expect(manager.isUnlocked()).toBe(true);
    manager.setConfig({ localFolder: path.join(dir, 'backups'), keep: 30, supabase: { url: 'https://supabase.test', key: 'k', bucket: 'b', enabled: true } });
    const status = (await call('owner', 'GET', '/api/backup/sync-status')).json();
    expect(status.locked).toBe(false);
  });

  it('starts locked (as before) when nothing is saved, safeStorage is missing, or the file is unreadable', async () => {
    for (const setup of [
      () => fakeSafeStorage(),
      () => fakeSafeStorage(false),
      () => { const s = fakeSafeStorage(); createSafeStoragePassphraseStore(storeFile, s).save(PASS); s.broken = true; return s; },
    ]) {
      const safe = setup();
      await boot(safe);
      expect(manager.isUnlocked()).toBe(false);
      await app.close();
      fs.rmSync(storeFile, { force: true });
    }
  });

  it('owner saves, updates and clears it; the API only ever returns booleans; the cashier cannot touch it', async () => {
    await boot(fakeSafeStorage());
    const settings = async () => (await call('owner', 'GET', '/api/settings')).json();
    expect((await settings()).backup).toMatchObject({ secureStorageAvailable: true, hasSavedPassphrase: false });

    expect((await call('cashier', 'PUT', '/api/settings/backup/saved-passphrase', { passphrase: PASS })).statusCode).toBe(403);
    expect((await call('cashier', 'DELETE', '/api/settings/backup/saved-passphrase')).statusCode).toBe(403);
    expect((await call('owner', 'PUT', '/api/settings/backup/saved-passphrase', { passphrase: 'short' })).statusCode).toBe(400);

    const saved = await call('owner', 'PUT', '/api/settings/backup/saved-passphrase', { passphrase: PASS });
    expect(saved.json()).toEqual({ secureStorageAvailable: true, hasSavedPassphrase: true });
    expect(manager.isUnlocked()).toBe(true);
    expect(fs.existsSync(storeFile)).toBe(true);
    const updated = await call('owner', 'PUT', '/api/settings/backup/saved-passphrase', { passphrase: `${PASS}-جديدة` });
    expect(updated.json().hasSavedPassphrase).toBe(true);

    // nothing anywhere carries the passphrase: settings, status, history, audit log, database file
    const everything = JSON.stringify([
      await settings(), (await call('owner', 'GET', '/api/backup/sync-status')).json(),
      (await call('cashier', 'GET', '/api/backup/sync-status')).json(), (await call('owner', 'GET', '/api/backups')).json(),
      sqlite.prepare('SELECT * FROM audit_log').all(), sqlite.prepare('SELECT * FROM settings').all(),
    ]);
    expect(everything).not.toContain(PASS);
    expect(fs.readFileSync(file).includes(Buffer.from(PASS, 'utf8'))).toBe(false);
    expect(one<{ n: number }>("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'backup.passphrase_saved'").n).toBe(2);

    const cleared = await call('owner', 'DELETE', '/api/settings/backup/saved-passphrase');
    expect(cleared.json()).toEqual({ secureStorageAvailable: true, hasSavedPassphrase: false });
    expect(fs.existsSync(storeFile)).toBe(false);
    expect(manager.isUnlocked()).toBe(true); // this session keeps working until the app closes
    await app.close();
    await boot(fakeSafeStorage());
    expect(manager.isUnlocked()).toBe(false); // after a restart it must be typed again
  });

  it('reports that saving is unavailable without OS encryption (browser / tests), without failing', async () => {
    await boot(fakeSafeStorage(false));
    expect((await call('owner', 'GET', '/api/settings')).json().backup).toMatchObject({ secureStorageAvailable: false, hasSavedPassphrase: false });
    const r = await call('owner', 'PUT', '/api/settings/backup/saved-passphrase', { passphrase: PASS });
    expect(r.statusCode).toBe(400);
    expect(r.json().error.code).toBe('backup.secure_storage_unavailable');
    expect(r.json().error.message).toMatch(/[؀-ۿ]/);
  });

  it('never fills a restore with the saved passphrase: the owner must type it', async () => {
    const safe = fakeSafeStorage();
    createSafeStoragePassphraseStore(storeFile, safe).save(PASS);
    await boot(safe);
    const encrypted = encryptBackup(fs.readFileSync(manager.createLocal('herzallah', false).path!), PASS);
    const upload = (passphrase?: string) => call('owner', 'POST', '/api/backups/restore-upload', { file: encrypted.toString('base64'), encrypted: true, ...(passphrase ? { passphrase } : {}) });
    expect((await upload()).json().error.code).toBe('backup.decrypt_failed');
    expect(fs.existsSync(`${file}.restore-pending`)).toBe(false);
    expect((await call('owner', 'POST', '/api/backup/cloud/restore', { name: 'latest-auto.enc', confirm: true })).statusCode).toBe(400);
    expect((await upload(PASS)).statusCode).toBe(200); // typed by the owner: works
  });
});
