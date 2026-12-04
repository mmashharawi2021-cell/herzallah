import { eq } from 'drizzle-orm';
import { settings } from '../db/schema';
import type { BackupManager } from '../services/backup';
import type { DbLike } from '../services/context';

export const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

export function shopName(db: DbLike): string {
  return (db.select().from(settings).where(eq(settings.key, 'shop')).get()?.value as { name?: string } | undefined)?.name ?? 'حرز الله';
}

/**
 * A local safety copy before a permanent delete (not rotated with the daily copies). Without a backup manager (dev, tests)
 * nothing happens; a failure does not block the delete but is reported back.
 */
export function safetyCopy(manager: BackupManager | undefined, prefix: string): string | undefined {
  if (!manager) return undefined;
  try {
    manager.createLocal(prefix, false);
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}
