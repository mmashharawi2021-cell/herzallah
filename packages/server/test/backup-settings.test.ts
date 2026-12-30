import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb, type Db } from '../src/db/client';
import { buildApp } from '../src/http/app';
import { DEFAULT_PINS } from '../src/seed/defaults';
import { seedDemo } from '../src/seed/demo';
import { BackupManager, decryptBackup, encryptBackup } from '../src/services/backup';

let dir: string;
let dbFile: string;
let db: Db;
let sqlite: Database.Database;
let app: FastifyInstance;
let backups: BackupManager;
let owner: { authorization: string };
let cashier: { authorization: string };

async function login(role: 'owner' | 'cashier') {
  const users = (await app.inject('/api/auth/users')).json<{ id: number; role: string }[]>();
  const response = await app.inject({
    method: 'POST', url: '/api/auth/login',
    payload: { userId: users.find((user) => user.role === role)!.id, pin: DEFAULT_PINS[role] },
  });
  return { authorization: `Bearer ${response.json().token}` };
}

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'herzallah-settings-'));
  dbFile = path.join(dir, 'shop.db');
  ({ db, sqlite } = openDb(dbFile));
  seedDemo(db);
  backups = new BackupManager(db, sqlite, dbFile);
  backups.setConfig({ localFolder: path.join(dir, 'copies'), keep: 30, supabase: { url: null, bucket: 'backups', enabled: false } });
  app = buildApp(db, { backupManager: backups });
  owner = await login('owner');
  cashier = await login('cashier');
});

afterEach(async () => {
  await app.close();
  if (sqlite.open) sqlite.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('encrypted backups and settings', () => {
  it('round-trips gzip + AES-256-GCM and rejects a wrong passphrase', () => {
    const original = Buffer.from('SQLite backup contents \0 with Arabic: حرز الله');
    const encrypted = encryptBackup(original, 'a-strong-passphrase');
    expect(encrypted).not.toContain(original);
    expect(decryptBackup(encrypted, 'a-strong-passphrase')).toEqual(original);
    expect(() => decryptBackup(encrypted, 'wrong-passphrase')).toThrowError(expect.objectContaining({ code: 'backup.decrypt_failed' }));
  });

  it('creates valid VACUUM INTO snapshots and rotates standard local backups to the latest 30', () => {
    for (let index = 0; index < 32; index++) backups.createLocal('herzallah', false);
    const files = fs.readdirSync(path.join(dir, 'copies')).filter((name) => name.startsWith('herzallah-'));
    expect(files).toHaveLength(30);
    const snapshot = new Database(path.join(dir, 'copies', files[0]!), { readonly: true });
    expect(snapshot.pragma('integrity_check', { simple: true })).toBe('ok');
    expect(snapshot.prepare("SELECT COUNT(*) FROM settings").pluck().get()).toBeGreaterThan(0);
    snapshot.close();
  });

  it('takes a safety snapshot, stages restore, and applies it with an audit event on restart', async () => {
    sqlite.prepare("INSERT INTO settings(key,value) VALUES('restore_marker',?)").run(JSON.stringify('before'));
    const source = backups.createLocal('herzallah', false);
    sqlite.prepare("UPDATE settings SET value=? WHERE key='restore_marker'").run(JSON.stringify('current'));

    expect(backups.restoreLocal(source.id, 1)).toEqual({ restartRequired: true, safetySnapshotCreated: true });
    expect(fs.existsSync(`${dbFile}.restore-pending`)).toBe(true);
    const safety = fs.readdirSync(path.join(dir, 'copies')).find((name) => name.startsWith('safety-before-restore-'));
    expect(safety).toBeTruthy();
    const safetyDb = new Database(path.join(dir, 'copies', safety!), { readonly: true });
    expect(JSON.parse(safetyDb.prepare("SELECT value FROM settings WHERE key='restore_marker'").pluck().get() as string)).toBe('current');
    safetyDb.close();

    await app.close();
    sqlite.close();
    ({ db, sqlite } = openDb(dbFile));
    app = buildApp(db);
    expect(JSON.parse(sqlite.prepare("SELECT value FROM settings WHERE key='restore_marker'").pluck().get() as string)).toBe('before');
    expect(sqlite.prepare("SELECT COUNT(*) FROM audit_log WHERE action='backup.restore'").pluck().get()).toBe(1);
  });

  it('enforces owner-only settings and backup endpoints and never returns the Supabase key', async () => {
    for (const url of ['/api/settings', '/api/backups']) {
      expect((await app.inject({ url, headers: cashier })).statusCode).toBe(403);
      expect((await app.inject({ url, headers: owner })).statusCode).toBe(200);
    }
    expect((await app.inject({ method: 'POST', url: '/api/backups', headers: cashier })).statusCode).toBe(403);
    const configured = await app.inject({
      method: 'PUT', url: '/api/settings/backup', headers: owner,
      payload: { localFolder: path.join(dir, 'copies'), supabase: { url: 'https://example.supabase.co', key: 'service-secret', bucket: 'private-backups', enabled: true }, passphrase: 'backup-passphrase' },
    });
    expect(configured.statusCode).toBe(200);
    const dashboard = (await app.inject({ url: '/api/settings', headers: owner })).json();
    expect(JSON.stringify(dashboard)).not.toContain('service-secret');
    expect(dashboard.backup).toMatchObject({ supabase: { bucket: 'private-backups', enabled: true, keyConfigured: true } });
  });

  it('locks fixedLocalFolder (Documents) against user edits, auto-creates today backup, and verifies latest backup integrity', async () => {
    const fixedDir = path.join(dir, 'Documents', 'حرز الله - عالم النظافة', 'Backups');
    const lockedMgr = new BackupManager(db, sqlite, dbFile, fixedDir);
    expect(lockedMgr.isLocalFolderLocked()).toBe(true);
    expect(lockedMgr.effectiveLocalFolder()).toBe(path.resolve(fixedDir));

    // Attempting to override localFolder via setConfig is ignored
    lockedMgr.setConfig({
      localFolder: path.join(dir, 'evil-override'),
      keep: 30,
      supabase: { url: null, key: null, bucket: 'backups', enabled: false },
    });
    expect(lockedMgr.effectiveLocalFolder()).toBe(path.resolve(fixedDir));

    // ensureInitialLocalBackup creates the Documents subfolder and writes a valid today .db backup
    lockedMgr.ensureInitialLocalBackup();
    expect(fs.existsSync(fixedDir)).toBe(true);
    const verified = lockedMgr.verifyLatestLocal();
    expect(verified.ok).toBe(true);
    expect(verified.folder).toBe(path.resolve(fixedDir));
    expect(verified.fileName.endsWith('.db')).toBe(true);
    expect(verified.productsCount).toBeGreaterThan(0);

    // HTTP route /api/backup/verify-latest is owner-only
    const lockedApp = buildApp(db, { backupManager: lockedMgr });
    try {
      const ownerLogin = (await lockedApp.inject({ method: 'POST', url: '/api/auth/login', payload: { userId: 1, pin: DEFAULT_PINS.owner } })).json() as { token: string };
      const cashierLogin = (await lockedApp.inject({ method: 'POST', url: '/api/auth/login', payload: { userId: 2, pin: DEFAULT_PINS.cashier } })).json() as { token: string };
      expect((await lockedApp.inject({ method: 'POST', url: '/api/backup/verify-latest', headers: { authorization: `Bearer ${cashierLogin.token}` } })).statusCode).toBe(403);
      const res = await lockedApp.inject({ method: 'POST', url: '/api/backup/verify-latest', headers: { authorization: `Bearer ${ownerLogin.token}` } });
      expect(res.statusCode).toBe(200);
      expect(res.json().ok).toBe(true);
    } finally {
      await lockedApp.close();
    }
  });
});
