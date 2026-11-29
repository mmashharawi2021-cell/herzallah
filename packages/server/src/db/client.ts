import Database from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import path from 'node:path';
import fs from 'node:fs';
import * as schema from './schema';

export type Db = BetterSQLite3Database<typeof schema>;

// Desktop supplies its packaged resources path explicitly. These candidates cover tests from the
// monorepo root and the server workspace's dev command without relying on import.meta in the CJS bundle.
function defaultMigrations() {
  const candidates = [path.resolve('packages/server/drizzle'), path.resolve('drizzle'), path.resolve('../../packages/server/drizzle')];
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? candidates[0]!;
}

/**
 * Opens the shop database with crash-safe pragmas (spec §4): WAL + synchronous=FULL so a
 * generator power cut never loses a committed invoice, foreign keys enforced, then migrates.
 */
export function openDb(file: string, opts: { migrationsFolder?: string } = {}): { db: Db; sqlite: Database.Database } {
  const pending = `${file}.restore-pending`;
  if (fs.existsSync(pending)) {
    const previous = `${file}.pre-restore`;
    if (fs.existsSync(previous)) fs.rmSync(previous, { force: true });
    if (fs.existsSync(file)) fs.renameSync(file, previous);
    try {
      fs.renameSync(pending, file);
      for (const suffix of ['-wal', '-shm']) if (fs.existsSync(`${file}${suffix}`)) fs.rmSync(`${file}${suffix}`, { force: true });
    } catch (error) {
      if (!fs.existsSync(file) && fs.existsSync(previous)) fs.renameSync(previous, file);
      throw error;
    }
  }
  const sqlite = new Database(file);
  sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('synchronous = FULL');
  sqlite.pragma('foreign_keys = ON');
  sqlite.pragma('busy_timeout = 5000');
  const db = drizzle(sqlite, { schema });
  migrate(db, { migrationsFolder: opts.migrationsFolder ?? defaultMigrations() });
  return { db, sqlite };
}
