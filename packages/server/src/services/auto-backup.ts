import { and, desc, eq } from 'drizzle-orm';
import { backups } from '../db/schema';
import { AUTO_OBJECT, type BackupManager } from './backup';
import { BusinessError } from './context';

export type SyncStatus = 'synced' | 'syncing' | 'local_only' | 'unconfigured';

export interface SyncStatusView {
  status: SyncStatus;
  /** Every committed write is already on disk (WAL + synchronous=FULL): the time of the last change. */
  lastLocalAt: number | null;
  /** Last successful upload of the live cloud copy (or of any cloud backup, after a restart). */
  lastCloudAt: number | null;
  /** Owner only: why the last attempt did not reach Supabase (short, Arabic, no keys or paths). */
  lastError?: string | null;
  /** Owner only: cloud configured but this session has no encryption passphrase yet. */
  locked?: boolean;
}

export const AUTO_BACKUP_DEBOUNCE_MS = 4_000;
export const AUTO_BACKUP_RETRY_MS = 60_000;

/**
 * Background cloud backup after every change (Offline-First):
 * - `markDirty()` is called after each successful write request; it only flips flags and (re)arms a 4 s debounce,
 *   so it never slows an API response.
 * - Uploads are single-flight: one VACUUM INTO + encrypt + upsert at a time; a change during an upload schedules
 *   exactly one more upload right after it.
 * - Failures (offline, timeout, Supabase error) never surface as dialogs: the state stays `local_only` and the
 *   upload is retried every 60 s while there are unsent changes (and immediately on `syncNow()`, e.g. back online).
 * - It never restores anything. Restores are manual (owner) only.
 */
export class AutoBackupScheduler {
  private changeSeq = 0;
  private syncedSeq = 0;
  private lastLocalAt: number | null = null;
  private lastCloudAt: number | null;
  private lastError: string | null = null;
  private running: Promise<void> | null = null;
  private again = false;
  private debounce: NodeJS.Timeout | null = null;
  private retry: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(private readonly manager: BackupManager, private readonly opts: { debounceMs?: number; retryMs?: number } = {}) {
    // After a restart the last known cloud time comes from the history (nothing is uploaded or downloaded at start).
    const last = manager.db.select({ at: backups.createdAt }).from(backups)
      .where(and(eq(backups.kind, 'cloud'), eq(backups.status, 'ok'))).orderBy(desc(backups.createdAt)).get();
    this.lastCloudAt = last?.at ?? null;
  }

  private get debounceMs() { return this.opts.debounceMs ?? AUTO_BACKUP_DEBOUNCE_MS; }
  private get retryMs() { return this.opts.retryMs ?? AUTO_BACKUP_RETRY_MS; }
  private get dirty() { return this.changeSeq !== this.syncedSeq; }

  /** A write succeeded: the data is saved locally; schedule the cloud copy. */
  markDirty() {
    if (this.stopped) return;
    this.changeSeq += 1;
    this.lastLocalAt = Date.now();
    if (this.debounce) clearTimeout(this.debounce);
    this.debounce = setTimeout(() => { this.debounce = null; this.flush().catch(() => undefined); }, this.debounceMs);
    this.debounce.unref?.();
  }

  /** Try now (button «مزامنة الآن», back online). Resolves when this attempt (and a queued follow-up) is done. */
  async syncNow() {
    if (this.debounce) { clearTimeout(this.debounce); this.debounce = null; }
    // nothing changed since the last upload but the user asks: upload once anyway (e.g. right after unlocking)
    if (!this.dirty) this.changeSeq += 1;
    await this.flush();
  }

  /** Waits for the upload in progress, then stops all timers (graceful shutdown, before the DB is closed). */
  async stop() {
    this.stopped = true;
    if (this.debounce) clearTimeout(this.debounce);
    if (this.retry) clearTimeout(this.retry);
    this.debounce = this.retry = null;
    this.again = false;
    await this.running;
  }

  private async flush(): Promise<void> {
    if (this.stopped) return;
    if (this.running) {
      this.again = true; // a change came in during the upload: one more right after it
      return this.running;
    }
    const { configured, unlocked } = this.manager.cloudState();
    if (!configured || this.manager.restorePending || !this.dirty) return;
    if (!unlocked) { this.armRetry(); return; } // picked up once the owner enters the passphrase
    if (this.retry) { clearTimeout(this.retry); this.retry = null; }
    const seq = this.changeSeq;
    this.running = (async () => {
      try {
        const { at } = await this.manager.syncAuto();
        this.syncedSeq = Math.max(this.syncedSeq, seq);
        this.lastCloudAt = at;
        this.lastError = null;
      } catch (error) {
        this.lastError = error instanceof BusinessError ? error.message : 'تعذر رفع النسخة التلقائية';
      }
    })();
    try {
      await this.running;
    } finally {
      this.running = null;
    }
    if (this.stopped) return;
    if (this.again) {
      this.again = false;
      return this.flush();
    }
    if (this.dirty) this.armRetry();
  }

  private armRetry() {
    if (this.retry || this.stopped) return;
    this.retry = setTimeout(() => { this.retry = null; this.flush().catch(() => undefined); }, this.retryMs);
    this.retry.unref?.();
  }

  status(role: 'owner' | 'cashier'): SyncStatusView {
    const { configured, unlocked } = this.manager.cloudState();
    const status: SyncStatus = !configured ? 'unconfigured'
      : this.running ? 'syncing'
        : !unlocked || this.dirty || this.manager.restorePending || this.lastCloudAt === null ? 'local_only'
          : 'synced';
    const view: SyncStatusView = { status, lastLocalAt: this.lastLocalAt, lastCloudAt: this.lastCloudAt };
    if (role === 'owner') {
      view.lastError = this.manager.restorePending ? 'توجد استعادة مجدولة؛ أعد تشغيل البرنامج لتطبيقها'
        : configured && !unlocked ? 'أدخل كلمة مرور تشفير النسخ السحابي لهذه الجلسة' : this.lastError;
      view.locked = configured && !unlocked;
    }
    return view;
  }
}

export { AUTO_OBJECT };
