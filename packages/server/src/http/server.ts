import { openDb } from '../db/client';
import { ensureDefaults } from '../seed/defaults';
import { buildApp } from './app';
import { AutoBackupScheduler } from '../services/auto-backup';
import { BackupManager } from '../services/backup';
import type { PassphraseStore, SecretStore } from '../services/passphrase-store';

export const DEFAULT_PORT = 4317;

/** Opens and migrates an installation database. Defaults are created only for a truly uninitialized DB. */
export function openShopDatabase(opts: { dbFile: string; migrationsFolder?: string }) {
  const opened = openDb(opts.dbFile, { migrationsFolder: opts.migrationsFolder });
  const userCount = opened.sqlite.prepare('SELECT COUNT(*) FROM users').pluck().get() as number;
  if (userCount === 0) ensureDefaults(opened.db);
  return { ...opened, wasUninitialized: userCount === 0 };
}

export interface RunningServer {
  close(): Promise<void>;
  prepareForUpdate(version: string): ReturnType<BackupManager['createPreUpdate']>;
}

/** Starts the local API on 127.0.0.1 only (never exposed to the network). */
export async function startServer(opts: {
  dbFile: string; port?: number; migrationsFolder?: string; logger?: boolean;
  passphraseStore?: PassphraseStore;
  /** Desktop: the Supabase key, kept with safeStorage instead of SQLite (3.3). */
  cloudKeyStore?: SecretStore;
  /** Desktop: per-launch secret the window sends with every request (3.2). */
  launchToken?: string;
  /** Desktop: fixed built-in local backup folder inside Documents (cannot be changed by user). */
  fixedBackupFolder?: string;
}) {
  const { db, sqlite } = openShopDatabase(opts);
  const backups = new BackupManager(db, sqlite, opts.dbFile, opts.fixedBackupFolder);
  if (opts.cloudKeyStore) backups.attachKeyStore(opts.cloudKeyStore); // moves an older plain-text key out of SQLite
  if (opts.passphraseStore) backups.attachPassphraseStore(opts.passphraseStore); // auto backup works right after a restart
  backups.ensureInitialLocalBackup();
  backups.startBackgroundSync();
  const autoBackup = new AutoBackupScheduler(backups);
  const app = buildApp(db, { logger: opts.logger, backupManager: backups, autoBackup, launchToken: opts.launchToken });
  app.addHook('onClose', async () => {
    await autoBackup.stop(); // let an upload in progress finish before the database closes
    backups.stopBackgroundSync();
    try {
      backups.createLocal('herzallah', false);
      if (backups.getConfig().supabase.enabled && backups.isUnlocked()) await backups.syncLatest();
    } catch { /* shutdown must continue even if the backup destination is unavailable */ }
    try { sqlite.pragma('wal_checkpoint(TRUNCATE)'); } catch { /* close still proceeds */ }
    sqlite.close();
  });
  await app.listen({ host: '127.0.0.1', port: opts.port ?? DEFAULT_PORT });
  return {
    close: () => app.close(),
    prepareForUpdate: (version: string) => backups.createPreUpdate(version),
  } satisfies RunningServer;
}
