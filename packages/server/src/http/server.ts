import { openDb } from '../db/client';
import { ensureDefaults } from '../seed/defaults';
import { buildApp } from './app';
import { BackupManager } from '../services/backup';

export const DEFAULT_PORT = 4317;

/** Starts the local API on 127.0.0.1 only (never exposed to the network). */
export async function startServer(opts: { dbFile: string; port?: number; migrationsFolder?: string; logger?: boolean }) {
  const { db, sqlite } = openDb(opts.dbFile, { migrationsFolder: opts.migrationsFolder });
  ensureDefaults(db);
  const backups = new BackupManager(db, sqlite, opts.dbFile);
  backups.startBackgroundSync();
  const app = buildApp(db, { logger: opts.logger, backupManager: backups });
  app.addHook('onClose', async () => {
    backups.stopBackgroundSync();
    try {
      backups.createLocal('herzallah', false);
      if (backups.getConfig().supabase.enabled && backups.isUnlocked()) await backups.syncLatest();
    } catch { /* shutdown must continue even if the backup destination is unavailable */ }
    sqlite.close();
  });
  await app.listen({ host: '127.0.0.1', port: opts.port ?? DEFAULT_PORT });
  return app;
}
