import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import Database from 'better-sqlite3';
import { desc, eq, sql } from 'drizzle-orm';
import { backups, settings } from '../db/schema';
import type { Db } from '../db/client';
import { BusinessError } from './context';
import type { PassphraseStore, SecretStore } from './passphrase-store';

/**
 * A copy of the database never carries the Supabase key (3.3): VACUUM INTO snapshots go to USB folders, the cloud and
 * pre-update folders. Removes `supabase.key` from the copy's `backup` setting. Returns true when one was removed.
 */
export function stripSecretsFromCopy(file: string): boolean {
  const copy = new Database(file);
  try {
    copy.pragma('secure_delete = ON'); // the old value is zeroed, not left behind in a free page
    const raw = copy.prepare("SELECT value FROM settings WHERE key = 'backup'").pluck().get() as string | undefined;
    if (!raw) return false;
    const value = JSON.parse(raw) as { supabase?: { key?: string | null } };
    if (!value?.supabase?.key) return false;
    value.supabase.key = null;
    copy.prepare("UPDATE settings SET value = ? WHERE key = 'backup'").run(JSON.stringify(value));
    return true;
  } finally {
    copy.close();
  }
}

const MAGIC = Buffer.from('HZBK001\0');
const SALT_BYTES = 16;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEEP_LOCAL = 30;
/** Every Supabase request gives up after 10 s: offline (common in Gaza) must never hang a close, an exit backup or an update. */
export const CLOUD_TIMEOUT_MS = 10_000;
async function cloudFetch(url: string, init: RequestInit = {}) {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(CLOUD_TIMEOUT_MS) });
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    throw new BusinessError(
      timedOut ? 'انتهت مهلة الاتصال بخدمة النسخ السحابي (10 ثوانٍ). تحقق من الإنترنت وحاول لاحقاً.' : 'تعذر الاتصال بخدمة النسخ السحابي. تحقق من الإنترنت.',
      timedOut ? 'backup.cloud_timeout' : 'backup.cloud_offline',
    );
  }
}

export interface BackupConfig {
  localFolder: string | null;
  keep: number;
  supabase: { url: string | null; key?: string | null; bucket: string; enabled: boolean };
}

function timestamp() {
  const d = new Date();
  const part = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${part(d.getMonth() + 1)}${part(d.getDate())}-${part(d.getHours())}${part(d.getMinutes())}${part(d.getSeconds())}-${String(d.getMilliseconds()).padStart(3, '0')}`;
}

function sqliteIsValid(file: string) {
  let source: Database.Database | undefined;
  try {
    source = new Database(file, { readonly: true, fileMustExist: true });
    const integrity = source.pragma('integrity_check', { simple: true });
    const hasSettings = source.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='settings'").pluck().get();
    if (integrity !== 'ok' || !hasSettings) throw new Error('invalid');
  } catch {
    throw new BusinessError('ملف النسخة الاحتياطية غير صالح أو تالف', 'backup.invalid');
  } finally {
    source?.close();
  }
}

/** Binary format: magic | salt | IV | auth tag | AES-256-GCM(gzip(sqlite)). */
export function encryptBackup(data: Buffer, passphrase: string) {
  if (passphrase.length < 8) throw new BusinessError('كلمة مرور النسخ السحابي يجب أن تكون 8 أحرف على الأقل', 'backup.passphrase_short');
  const salt = randomBytes(SALT_BYTES);
  const iv = randomBytes(IV_BYTES);
  const key = scryptSync(passphrase, salt, 32);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(gzipSync(data)), cipher.final()]);
  return Buffer.concat([MAGIC, salt, iv, cipher.getAuthTag(), encrypted]);
}

export function decryptBackup(data: Buffer, passphrase: string) {
  try {
    if (!data.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('magic');
    let offset = MAGIC.length;
    const salt = data.subarray(offset, offset += SALT_BYTES);
    const iv = data.subarray(offset, offset += IV_BYTES);
    const tag = data.subarray(offset, offset += TAG_BYTES);
    const decipher = createDecipheriv('aes-256-gcm', scryptSync(passphrase, salt, 32), iv);
    decipher.setAuthTag(tag);
    return gunzipSync(Buffer.concat([decipher.update(data.subarray(offset)), decipher.final()]));
  } catch {
    throw new BusinessError('كلمة مرور النسخة غير صحيحة أو الملف تالف', 'backup.decrypt_failed');
  }
}

/** The single cloud object the automatic backup overwrites (upsert) after every change — keeps Supabase from filling up. */
/** This computer's name as a safe file-name part (Windows names are ASCII, e.g. DESKTOP-0LNQJP7 → desktop-0lnqjp7). */
export function deviceId(name = os.hostname()): string {
  return name.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'device';
}
/**
 * One live automatic copy per computer (`latest-auto-<device>.enc`): a test or second computer that uses the same bucket
 * never overwrites the shop computer's copy. (1.3.0–1.3.1 used a shared `latest-auto.enc`, still listed for restore.)
 */
export const AUTO_OBJECT = `latest-auto-${deviceId()}.enc`;
/** For an automatic copy: its device id (null for the old shared name); undefined when it is not an automatic copy. */
function autoDevice(name: string): string | null | undefined {
  const m = /^latest-auto(?:-([a-z0-9-]+))?\.enc$/.exec(name);
  return m ? (m[1] ?? null) : undefined;
}
const OBJECT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,200}\.enc$/;

export interface CloudObject {
  name: string; size: number | null; createdAt: string | null; updatedAt: string | null; auto: boolean;
  /** Automatic copies: the computer that wrote it (null = the old shared name) and whether it is this computer. */
  device?: string | null; thisDevice?: boolean;
}

export class BackupManager {
  private passphrase: string | null = null;
  private timer: NodeJS.Timeout | null = null;
  /** A restore is staged: nothing may be uploaded from the database that is about to be replaced. */
  restorePending = false;

  constructor(
    readonly db: Db,
    readonly sqlite: Database.Database,
    readonly dbFile: string,
    private readonly fixedLocalFolder?: string,
  ) {}

  isLocalFolderLocked() { return Boolean(this.fixedLocalFolder); }
  effectiveLocalFolder() { return this.folder(); }

  private storedConfig() {
    return this.db.select().from(settings).where(eq(settings.key, 'backup')).get()?.value as Partial<BackupConfig> | undefined;
  }

  getConfig(): BackupConfig {
    const value = this.storedConfig();
    // the key lives in the OS-encrypted store on the desktop; SQLite holds it only where that store does not exist
    const key = (this.keyStoreReady() ? this.keyStore!.load() : null) ?? value?.supabase?.key ?? null;
    return {
      localFolder: this.fixedLocalFolder ? path.resolve(this.fixedLocalFolder) : (value?.localFolder ?? null),
      keep: KEEP_LOCAL,
      supabase: { url: value?.supabase?.url ?? null, key, bucket: value?.supabase?.bucket ?? 'backups', enabled: value?.supabase?.enabled ?? false },
    };
  }

  setConfig(config: BackupConfig, passphrase?: string) {
    if (passphrase) this.unlock(passphrase);
    let stored: BackupConfig = this.fixedLocalFolder ? { ...config, localFolder: null } : config;
    if (this.keyStoreReady()) {
      if (config.supabase.key && config.supabase.key !== this.keyStore!.load()) this.keyStore!.save(config.supabase.key);
      stored = { ...stored, supabase: { ...stored.supabase, key: null } };
    }
    this.writeConfig(stored);
  }

  private writeConfig(config: BackupConfig) {
    this.db.insert(settings).values({ key: 'backup', value: { ...config, keep: KEEP_LOCAL } })
      .onConflictDoUpdate({ target: settings.key, set: { value: { ...config, keep: KEEP_LOCAL }, updatedAt: Date.now() } }).run();
  }

  private keyStore: SecretStore | null = null;
  private keyStoreReady() { return !!this.keyStore?.available(); }

  /**
   * Desktop start: the Supabase key is kept with safeStorage (DPAPI) like the passphrase. A key saved in SQLite by an
   * older version (or brought back by a restore) is moved into the store, removed from the database, and scrubbed
   * from the local backup files this database knows about. Without OS encryption nothing changes.
   */
  attachKeyStore(store: SecretStore) {
    this.keyStore = store;
    if (!store.available()) return;
    const value = this.storedConfig();
    const legacy = value?.supabase?.key;
    if (!legacy) return;
    if (!store.load()) store.save(legacy);
    this.writeConfig({ ...this.getConfig(), supabase: { ...this.getConfig().supabase, key: null } });
    for (const row of this.db.select().from(backups).where(eq(backups.kind, 'local')).all()) {
      if (row.status !== 'ok' || !row.path || !fs.existsSync(row.path)) continue;
      try { stripSecretsFromCopy(row.path); } catch { /* a locked or foreign file: leave it as it is */ }
    }
  }

  /** Booleans only — the key itself never leaves the server. */
  cloudKeyState() {
    return { keyConfigured: !!this.getConfig().supabase.key, keyInSecureStorage: this.keyStoreReady() };
  }

  unlock(passphrase: string) {
    if (passphrase.length < 8) throw new BusinessError('كلمة مرور النسخ السحابي يجب أن تكون 8 أحرف على الأقل', 'backup.passphrase_short');
    this.passphrase = passphrase;
  }

  isUnlocked() { return this.passphrase !== null; }

  private passphraseStore: PassphraseStore | null = null;

  /** Desktop start: the passphrase saved with safeStorage (if any) unlocks this session in memory. */
  attachPassphraseStore(store: PassphraseStore) {
    this.passphraseStore = store;
    const saved = store.load();
    if (saved) this.passphrase = saved;
  }

  /** Owner: remember the passphrase on this computer (OS-encrypted file, never SQLite, never returned). */
  rememberPassphrase(passphrase: string) {
    if (!this.passphraseStore?.available()) {
      throw new BusinessError('الحفظ الآمن لكلمة المرور غير متاح في هذا التشغيل (يتطلب برنامج سطح المكتب على ويندوز).', 'backup.secure_storage_unavailable');
    }
    this.unlock(passphrase); // validates the length and unlocks the current session
    this.passphraseStore.save(passphrase);
  }

  /** Removes the saved copy. The current session stays unlocked until the app is closed. */
  forgetPassphrase() {
    this.passphraseStore?.clear();
  }

  savedPassphraseState() {
    return { secureStorageAvailable: !!this.passphraseStore?.available(), hasSavedPassphrase: !!this.passphraseStore?.has() };
  }

  /** Cloud sync is configured (enabled + URL + key + bucket); whether the passphrase of this session is known. */
  cloudState() {
    const c = this.getConfig().supabase;
    return { configured: !!(c.enabled && c.url && c.key && c.bucket), unlocked: this.isUnlocked() };
  }

  private cloudBase() {
    const c = this.getConfig().supabase;
    if (!c.enabled || !c.url || !c.key || !c.bucket) throw new BusinessError('أكمل إعدادات Supabase وفعّل النسخ السحابي', 'backup.cloud_config');
    return { url: c.url.replace(/\/$/, ''), key: c.key, bucket: c.bucket, config: c };
  }

  /**
   * Automatic backup after changes: a crash-consistent VACUUM INTO snapshot (overwritten each time), encrypted and
   * upserted to the single object `latest-auto.enc`. Dated manual / daily-close backups are untouched.
   */
  async syncAuto(): Promise<{ at: number; size: number }> {
    if (this.restorePending) throw new BusinessError('توجد استعادة مجدولة؛ أعد تشغيل البرنامج أولاً', 'backup.restore_pending');
    const { url, key, bucket, config } = this.cloudBase();
    if (!this.passphrase) throw new BusinessError('أدخل كلمة مرور تشفير النسخ السحابي لهذه الجلسة', 'backup.locked');
    const folder = path.join(this.folder(), 'auto');
    fs.mkdirSync(folder, { recursive: true });
    const file = path.join(folder, 'latest-auto.db');
    fs.rmSync(file, { force: true });
    this.sqlite.prepare('VACUUM INTO ?').run(file);
    stripSecretsFromCopy(file);
    sqliteIsValid(file);
    const encrypted = encryptBackup(fs.readFileSync(file), this.passphrase);
    await this.assertPrivateBucket(config);
    const response = await cloudFetch(`${url}/storage/v1/object/${encodeURIComponent(bucket)}/${AUTO_OBJECT}`, {
      method: 'POST', headers: { ...this.headers(key), 'content-type': 'application/octet-stream', 'x-upsert': 'true' }, body: encrypted,
    });
    if (!response.ok) throw new BusinessError(`فشل رفع النسخة التلقائية (${response.status})`, 'backup.cloud_failed');
    const at = Date.now();
    // one history row for the live object, refreshed on every upload
    const row = this.db.select().from(backups).where(eq(backups.path, AUTO_OBJECT)).get();
    if (row) this.db.update(backups).set({ status: 'ok', sizeBytes: encrypted.length, error: null, createdAt: at }).where(eq(backups.id, row.id)).run();
    else this.db.insert(backups).values({ kind: 'cloud', status: 'ok', path: AUTO_OBJECT, sizeBytes: encrypted.length, encrypted: true, createdAt: at }).run();
    return { at, size: encrypted.length };
  }

  /** Newest first: the encrypted backups stored in the Supabase bucket (the live auto object and the dated ones). */
  async listCloud(): Promise<CloudObject[]> {
    const { url, key, bucket } = this.cloudBase();
    const response = await cloudFetch(`${url}/storage/v1/object/list/${encodeURIComponent(bucket)}`, {
      method: 'POST', headers: { ...this.headers(key), 'content-type': 'application/json' },
      body: JSON.stringify({ prefix: '', limit: 100, offset: 0, sortBy: { column: 'updated_at', order: 'desc' } }),
    });
    if (!response.ok) throw new BusinessError(`تعذر قراءة قائمة النسخ السحابية (${response.status})`, 'backup.cloud_failed');
    const rows = await response.json() as { name: string; created_at?: string | null; updated_at?: string | null; metadata?: { size?: number } | null }[];
    return rows.filter((r) => OBJECT_NAME.test(r.name) && r.metadata)
      .map((r) => {
        const device = autoDevice(r.name);
        return {
          name: r.name, size: r.metadata?.size ?? null, createdAt: r.created_at ?? null, updatedAt: r.updated_at ?? null,
          auto: device !== undefined, ...(device !== undefined ? { device, thisDevice: r.name === AUTO_OBJECT } : {}),
        };
      })
      .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
  }

  /**
   * Manual restore of one cloud object (owner, after an explicit confirmation). Order: safety snapshot of the current
   * database first, then download, decrypt, integrity_check, and stage it for the next start (same path as every restore).
   */
  async restoreCloudObject(name: string, passphrase: string, userId: number) {
    if (!OBJECT_NAME.test(name)) throw new BusinessError('اسم النسخة السحابية غير صالح', 'backup.not_found');
    const { url, key, bucket } = this.cloudBase();
    this.createLocal('safety-before-restore', false);
    const response = await cloudFetch(`${url}/storage/v1/object/authenticated/${encodeURIComponent(bucket)}/${encodeURIComponent(name)}`, { headers: this.headers(key) });
    if (!response.ok) throw new BusinessError('تعذر تنزيل النسخة السحابية', 'backup.download_failed');
    return this.stageRestore(decryptBackup(Buffer.from(await response.arrayBuffer()), passphrase), userId, `cloud:${name}`, { safetyTaken: true });
  }

  private folder() {
    if (this.fixedLocalFolder) return path.resolve(this.fixedLocalFolder);
    const configured = this.getConfig().localFolder?.trim();
    return path.resolve(configured || path.join(path.dirname(this.dbFile), 'backups'));
  }

  /** Ensures the built-in backup folder exists on startup and creates today's local copy if none exists yet. */
  ensureInitialLocalBackup() {
    try {
      const folder = this.folder();
      fs.mkdirSync(folder, { recursive: true });
      const d = new Date();
      const todayStamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
      const files = fs.readdirSync(folder);
      const hasToday = files.some((f) => f.startsWith(`herzallah-${todayStamp}-`) && f.endsWith('.db'));
      if (!hasToday) this.createLocal('herzallah', false);
    } catch { /* startup must never fail if the backup folder is temporarily unavailable */ }
  }

  /** Verifies the newest local backup file in the built-in folder (integrity_check + row counts) without touching live data. */
  verifyLatestLocal() {
    const folder = this.folder();
    if (!fs.existsSync(folder)) throw new BusinessError('مجلد النسخ الاحتياطي غير موجود بعد', 'backup.not_found');
    const files = fs.readdirSync(folder)
      .filter((f) => f.endsWith('.db'))
      .map((name) => {
        const full = path.join(folder, name);
        const st = fs.statSync(full);
        return { name, full, sizeBytes: st.size, mtimeMs: st.mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    const latest = files[0];
    if (!latest) throw new BusinessError('لا توجد نسخة احتياطية محلية للفحص بعد — اضغط «نسخة احتياطية الآن»', 'backup.not_found');
    sqliteIsValid(latest.full);
    const copy = new Database(latest.full, { readonly: true, fileMustExist: true });
    try {
      const productsCount = (copy.prepare('SELECT COUNT(*) FROM products').pluck().get() as number) ?? 0;
      const invoicesCount = (copy.prepare("SELECT COUNT(*) FROM sales_invoices WHERE status = 'posted'").pluck().get() as number) ?? 0;
      return {
        ok: true as const,
        folder,
        fileName: latest.name,
        filePath: latest.full,
        sizeBytes: latest.sizeBytes,
        mtimeMs: latest.mtimeMs,
        productsCount,
        invoicesCount,
      };
    } finally {
      copy.close();
    }
  }

  createLocal(prefix = 'herzallah', autoSync = true) {
    const folder = this.folder();
    fs.mkdirSync(folder, { recursive: true });
    const file = path.join(folder, `${prefix}-${timestamp()}-${randomBytes(2).toString('hex')}.db`);
    let id: number | undefined;
    try {
      this.sqlite.prepare('VACUUM INTO ?').run(file);
      stripSecretsFromCopy(file);
      sqliteIsValid(file);
      id = this.db.insert(backups).values({ kind: 'local', status: 'ok', path: file, sizeBytes: fs.statSync(file).size })
        .returning({ id: backups.id }).get().id;
      if (prefix === 'herzallah') this.rotate(folder);
      if (prefix === 'herzallah' && autoSync && this.getConfig().supabase.enabled && this.passphrase) void this.syncLocal(id).catch(() => undefined);
      return this.db.select().from(backups).where(eq(backups.id, id)).get()!;
    } catch (error) {
      if (fs.existsSync(file)) fs.rmSync(file, { force: true });
      this.db.insert(backups).values({ kind: 'local', status: 'failed', path: file, error: error instanceof Error ? error.message : String(error) }).run();
      if (error instanceof BusinessError) throw error;
      throw new BusinessError('تعذر إنشاء النسخة الاحتياطية المحلية', 'backup.local_failed');
    }
  }

  /** A non-rotating, crash-consistent snapshot made immediately before an application update. */
  createPreUpdate(version: string) {
    const folder = this.folder();
    fs.mkdirSync(folder, { recursive: true });
    const safeVersion = version.replace(/[^0-9A-Za-z.-]/g, '-');
    const file = path.join(folder, `pre-update-v${safeVersion}-${timestamp()}.db`);
    try {
      this.sqlite.prepare('VACUUM INTO ?').run(file);
      stripSecretsFromCopy(file);
      sqliteIsValid(file);
      const id = this.db.insert(backups).values({ kind: 'local', status: 'ok', path: file, sizeBytes: fs.statSync(file).size })
        .returning({ id: backups.id }).get().id;
      return this.db.select().from(backups).where(eq(backups.id, id)).get()!;
    } catch (error) {
      if (fs.existsSync(file)) fs.rmSync(file, { force: true });
      this.db.insert(backups).values({ kind: 'local', status: 'failed', path: file, error: error instanceof Error ? error.message : String(error) }).run();
      throw new BusinessError('تعذر إنشاء نسخة الأمان قبل التحديث؛ أُلغي التثبيت لحماية البيانات', 'backup.pre_update_failed');
    }
  }

  private rotate(folder: string) {
    const files = fs.readdirSync(folder)
      .filter((name) => /^herzallah-\d{8}-\d{6}-\d{3}-[0-9a-f]{4}\.db$/.test(name))
      .map((name) => ({ name, file: path.join(folder, name), time: fs.statSync(path.join(folder, name)).mtimeMs }))
      .sort((a, b) => b.time - a.time);
    for (const old of files.slice(KEEP_LOCAL)) fs.rmSync(old.file, { force: true });
  }

  history() {
    return this.db.select().from(backups).orderBy(desc(backups.id)).limit(100).all();
  }

  private async assertPrivateBucket(config: BackupConfig['supabase']) {
    const response = await cloudFetch(`${config.url!.replace(/\/$/, '')}/storage/v1/bucket/${encodeURIComponent(config.bucket)}`, { headers: this.headers(config.key!) });
    if (!response.ok) throw new Error(`تعذر قراءة حاوية Supabase (${response.status})`);
    const bucket = await response.json() as { public?: boolean };
    if (bucket.public) throw new Error('يجب أن تكون حاوية Supabase خاصة (Private)');
  }

  private headers(key: string) { return { authorization: `Bearer ${key}`, apikey: key }; }

  async syncLatest() {
    const local = this.db.select().from(backups).where(eq(backups.kind, 'local')).orderBy(desc(backups.id)).all()
      .find((row) => row.status === 'ok' && row.path && fs.existsSync(row.path));
    if (!local) throw new BusinessError('أنشئ نسخة محلية أولاً', 'backup.none_local');
    return this.syncLocal(local.id);
  }

  async syncLocal(localId: number) {
    const config = this.getConfig();
    if (!config.supabase.enabled || !config.supabase.url || !config.supabase.key || !config.supabase.bucket) {
      throw new BusinessError('أكمل إعدادات Supabase وفعّل النسخ السحابي', 'backup.cloud_config');
    }
    if (!this.passphrase) throw new BusinessError('أدخل كلمة مرور تشفير النسخ السحابي لهذه الجلسة', 'backup.locked');
    const local = this.db.select().from(backups).where(eq(backups.id, localId)).get();
    if (!local?.path || !fs.existsSync(local.path)) throw new BusinessError('النسخة المحلية غير موجودة', 'backup.file_missing');
    const objectPath = `${path.basename(local.path)}.gz.enc`;
    const existing = this.db.select().from(backups).where(eq(backups.kind, 'cloud')).all().find((row) => row.status === 'ok' && row.path === objectPath);
    if (existing) return existing;
    const cloudId = this.db.insert(backups).values({ kind: 'cloud', status: 'pending', path: objectPath, encrypted: true }).returning({ id: backups.id }).get().id;
    try {
      await this.assertPrivateBucket(config.supabase);
      const encrypted = encryptBackup(fs.readFileSync(local.path), this.passphrase);
      const response = await cloudFetch(`${config.supabase.url.replace(/\/$/, '')}/storage/v1/object/${encodeURIComponent(config.supabase.bucket)}/${encodeURIComponent(objectPath)}`, {
        method: 'POST', headers: { ...this.headers(config.supabase.key), 'content-type': 'application/octet-stream', 'x-upsert': 'true' }, body: encrypted,
      });
      if (!response.ok) throw new Error(`فشل رفع النسخة السحابية (${response.status})`);
      this.db.update(backups).set({ status: 'ok', sizeBytes: encrypted.length, error: null }).where(eq(backups.id, cloudId)).run();
    } catch (error) {
      this.db.update(backups).set({ status: 'failed', error: error instanceof Error ? error.message : String(error) }).where(eq(backups.id, cloudId)).run();
      throw new BusinessError(error instanceof Error ? error.message : 'تعذر رفع النسخة السحابية', 'backup.cloud_failed');
    }
    return this.db.select().from(backups).where(eq(backups.id, cloudId)).get()!;
  }

  async restoreCloud(id: number, passphrase: string, userId: number) {
    const config = this.getConfig();
    const record = this.db.select().from(backups).where(eq(backups.id, id)).get();
    if (!record?.path || record.kind !== 'cloud' || record.status !== 'ok' || !config.supabase.url || !config.supabase.key) {
      throw new BusinessError('النسخة السحابية غير متاحة', 'backup.not_found');
    }
    const response = await cloudFetch(`${config.supabase.url.replace(/\/$/, '')}/storage/v1/object/authenticated/${encodeURIComponent(config.supabase.bucket)}/${encodeURIComponent(record.path)}`, { headers: this.headers(config.supabase.key) });
    if (!response.ok) throw new BusinessError('تعذر تنزيل النسخة السحابية', 'backup.download_failed');
    return this.stageRestore(decryptBackup(Buffer.from(await response.arrayBuffer()), passphrase), userId, `cloud:${record.path}`);
  }

  restoreLocal(id: number, userId: number) {
    const record = this.db.select().from(backups).where(eq(backups.id, id)).get();
    if (!record?.path || record.kind !== 'local' || record.status !== 'ok' || !fs.existsSync(record.path)) throw new BusinessError('النسخة المحلية غير موجودة', 'backup.not_found');
    return this.stageRestore(fs.readFileSync(record.path), userId, record.path);
  }

  restoreUpload(data: Buffer, encrypted: boolean, passphrase: string | undefined, userId: number) {
    return this.stageRestore(encrypted ? decryptBackup(data, passphrase ?? '') : data, userId, 'uploaded');
  }

  private stageRestore(data: Buffer, userId: number, source: string, opts: { safetyTaken?: boolean } = {}) {
    if (!opts.safetyTaken) this.createLocal('safety-before-restore', false);
    const pending = `${this.dbFile}.restore-pending`;
    const temp = `${pending}.tmp`;
    fs.writeFileSync(temp, data, { flag: 'w' });
    sqliteIsValid(temp);
    if (fs.existsSync(pending)) fs.rmSync(pending, { force: true });
    fs.renameSync(temp, pending);
    const restored = new Database(pending);
    try {
      const restoredUser = restored.prepare('SELECT id FROM users WHERE id=?').pluck().get(userId)
        ?? restored.prepare("SELECT id FROM users WHERE role='owner' AND active=1 ORDER BY id LIMIT 1").pluck().get();
      if (restoredUser) restored.prepare("INSERT INTO audit_log(user_id,action,entity,after,note) VALUES(?,'backup.restore','database',?,?)")
        .run(restoredUser, JSON.stringify({ source }), 'تمت جدولة الاستعادة الآمنة عند إعادة التشغيل');
    } finally { restored.close(); }
    this.restorePending = true;
    return { restartRequired: true, safetySnapshotCreated: true };
  }

  startBackgroundSync(intervalMs = 5 * 60_000) {
    if (this.timer) return;
    this.timer = setInterval(() => {
      if (this.getConfig().supabase.enabled && this.passphrase && !this.restorePending) void this.syncLatest().catch(() => undefined);
    }, intervalMs);
    this.timer.unref();
  }

  stopBackgroundSync() { if (this.timer) clearInterval(this.timer); this.timer = null; }
}
