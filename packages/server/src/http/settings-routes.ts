import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { normalizePercent } from '@herzallah/shared';
import type { Db } from '../db/client';
import { auditLog, backups } from '../db/schema';
import { clearDemoData } from '../seed/reset';
import { verifyOwnerPin } from '../services/authz';
import type { AutoBackupScheduler } from '../services/auto-backup';
import type { BackupManager } from '../services/backup';
import { BusinessError } from '../services/context';
import {
  createConfiguredPaymentMethod, createUser, getPricingSettings, getSettingsDashboard, updateConfiguredPaymentMethod, updatePricingSettings,
  updateCurrencySettings, updateProfileSettings, updateSecuritySettings, updateUser,
} from '../services/settings';
import { requireOwner } from './catalog-routes';

const pin = z.string().regex(/^\d{4,8}$/);
const optionalText = (max: number) => z.string().trim().max(max).nullable().optional();

function requireBackup(manager: BackupManager | undefined) {
  if (!manager) throw new BusinessError('خدمة النسخ الاحتياطي غير متاحة في هذا التشغيل', 'backup.unavailable');
  return manager;
}

export function registerSettingsRoutes(
  app: FastifyInstance, db: Db, backupManager?: BackupManager, autoBackup?: AutoBackupScheduler,
  revokeUserTokens: (userId: number, keep?: string) => void = () => {},
) {
  // ---- automatic cloud backup: status for everyone (the header icon), details and restore for the owner
  app.get('/api/backup/sync-status', (req) => {
    if (!autoBackup) return { status: 'unconfigured', lastLocalAt: null, lastCloudAt: null };
    return autoBackup.status(req.user!.role);
  });
  app.post('/api/backup/sync-now', (req) => {
    if (!autoBackup) return { status: 'unconfigured', lastLocalAt: null, lastCloudAt: null };
    autoBackup.syncNow().catch(() => undefined); // never blocks the request; the icon polls the status
    return autoBackup.status(req.user!.role);
  });
  app.get('/api/backup/cloud', async (req) => {
    requireOwner(req);
    return requireBackup(backupManager).listCloud();
  });
  /** Manual restore from Supabase — never automatic. Explicit confirmation + passphrase; safety snapshot first. */
  app.post('/api/backup/cloud/restore', async (req) => {
    requireOwner(req);
    const body = z.object({ name: z.string().min(1).max(220), passphrase: z.string().min(1).max(500), confirm: z.literal(true) }).parse(req.body);
    const result = await requireBackup(backupManager).restoreCloudObject(body.name, body.passphrase, req.user!.id);
    db.insert(auditLog).values({ userId: req.user!.id, action: 'backup.cloud_restore', entity: 'database', after: { name: body.name } }).run();
    return result;
  });

  app.post('/api/backup/verify-latest', (req) => {
    requireOwner(req);
    return requireBackup(backupManager).verifyLatestLocal();
  });
  /** Owner: import encrypted-cloud config file (.hzcloud / .json) — stores key & passphrase in OS safeStorage only. */
  app.post('/api/settings/backup/import-cloud-file', (req) => {
    requireOwner(req);
    const body = z.object({
      url: z.string().trim().url('رابط Supabase غير صالح'),
      bucket: z.string().trim().min(1).max(80).default('backups'),
      key: z.string().trim().min(10, 'مفتاح Supabase غير صالح').max(500),
      passphrase: z.string().min(8, 'كلمة مرور التشفير يجب أن تكون 8 أحرف على الأقل').max(500),
    }).parse(req.body);
    if (body.key.includes('ضع_') || body.passphrase.includes('ضع_')) {
      throw new BusinessError('افتح ملف الإعداد وضع المفتاح السري وكلمة مرور التشفير الحقيقية أولاً', 'backup.cloud_placeholder');
    }
    const manager = requireBackup(backupManager);
    const prev = manager.getConfig();
    manager.setConfig({
      localFolder: prev.localFolder,
      keep: prev.keep,
      supabase: { url: body.url, key: body.key, bucket: body.bucket, enabled: true },
    }, body.passphrase);
    if (manager.savedPassphraseState().secureStorageAvailable) {
      manager.rememberPassphrase(body.passphrase);
    }
    db.insert(auditLog).values({
      userId: req.user!.id,
      action: 'backup.cloud_file_imported',
      entity: 'setting',
      note: 'تم تفعيل النسخ السحابي من ملف الإعداد وحفظ المفاتيح بحماية النظام',
    }).run();
    if (autoBackup) autoBackup.syncNow().catch(() => undefined);
    return {
      ok: true,
      ...manager.cloudKeyState(),
      ...manager.savedPassphraseState(),
    };
  });
  app.get('/api/settings', (req) => {
    requireOwner(req);
    const dashboard = getSettingsDashboard(db);
    // only booleans about the saved passphrase — the passphrase itself never leaves the server
    const saved = backupManager?.savedPassphraseState() ?? { secureStorageAvailable: false, hasSavedPassphrase: false };
    const key = backupManager?.cloudKeyState();
    const supabase = key ? { ...dashboard.backup.supabase, ...key } : dashboard.backup.supabase;
    return {
      ...dashboard,
      backup: {
        ...dashboard.backup,
        localFolder: backupManager?.effectiveLocalFolder() ?? dashboard.backup.localFolder,
        localFolderLocked: backupManager?.isLocalFolderLocked() ?? false,
        supabase,
        ...saved,
      },
    };
  });
  /** Owner: remember the encryption passphrase on this computer (Electron safeStorage) for the automatic backup. */
  app.put('/api/settings/backup/saved-passphrase', (req) => {
    requireOwner(req);
    const { passphrase } = z.object({ passphrase: z.string().min(8).max(500) }).parse(req.body);
    const manager = requireBackup(backupManager);
    manager.rememberPassphrase(passphrase);
    db.insert(auditLog).values({ userId: req.user!.id, action: 'backup.passphrase_saved', entity: 'setting', note: 'حُفظت كلمة مرور التشفير على هذا الجهاز بحماية ويندوز' }).run();
    if (autoBackup) autoBackup.syncNow().catch(() => undefined);
    return manager.savedPassphraseState();
  });
  app.delete('/api/settings/backup/saved-passphrase', (req) => {
    requireOwner(req);
    const manager = requireBackup(backupManager);
    manager.forgetPassphrase();
    db.insert(auditLog).values({ userId: req.user!.id, action: 'backup.passphrase_cleared', entity: 'setting', note: 'مُسحت كلمة مرور التشفير المحفوظة من هذا الجهاز' }).run();
    return manager.savedPassphraseState();
  });

  app.put('/api/settings/profile', (req) => {
    requireOwner(req);
    const body = z.object({
      shop: z.object({ name: z.string().trim().min(1).max(80), subtitle: z.string().trim().min(1).max(80), activity: z.string().trim().max(120), address: z.string().trim().max(200), phone: z.string().trim().max(40), logo: z.string().max(2_800_000).nullable(), invoiceFooter: z.string().max(500) }),
      priceTierNames: z.object({ retail: z.string().trim().min(1).max(40), wholesale: z.string().trim().min(1).max(40), super_wholesale: z.string().trim().min(1).max(40) }),
      printers: z.object({ thermal: optionalText(200), a4: optionalText(200) }),
    }).parse(req.body);
    updateProfileSettings(db, body, req.user!.id);
    return { ok: true };
  });

  /** Profit % per tier (basis points) — read by the product form (owner-only, like every catalog write). */
  app.get('/api/settings/pricing', (req) => { requireOwner(req); return getPricingSettings(db); });
  app.put('/api/settings/pricing', (req) => {
    requireOwner(req);
    const bp = z.number().int().min(0).max(100_000); // 0 – 1000 %
    const body = z.object({ retailBp: bp, wholesaleBp: bp, superWholesaleBp: bp }).parse(req.body);
    return updatePricingSettings(db, body, req.user!.id);
  });

  app.put('/api/settings/security', (req) => {
    requireOwner(req);
    const body = z.object({
      permissions: z.object({ cashierMaxDiscountPercent: z.number().min(0).max(100).transform((p) => normalizePercent(p)), cashierCanSellOnCredit: z.boolean(), cashierCanAddPaymentMethod: z.boolean(), ownerPinRequired: z.array(z.string()).max(30) }),
      alerts: z.object({ expiryDays: z.number().int().min(1).max(730), ownerPinDailyThreshold: z.number().int().min(1).max(1000) }),
    }).parse(req.body);
    updateSecuritySettings(db, body, req.user!.id);
    return { ok: true };
  });

  app.post('/api/settings/users', (req) => {
    requireOwner(req);
    return createUser(db, z.object({ name: z.string().trim().min(1).max(80), role: z.enum(['owner', 'cashier']), pin }).parse(req.body), req.user!.id);
  });
  app.patch('/api/settings/users/:id', (req) => {
    requireOwner(req);
    const { id } = z.object({ id: z.coerce.number().int().positive() }).parse(req.params);
    const body = z.object({ name: z.string().trim().min(1).max(80).optional(), active: z.boolean().optional(), pin: pin.optional() }).parse(req.body);
    updateUser(db, id, body, req.user!.id);
    // deactivated or new PIN: every open session of that user ends now (the owner changing their own PIN stays signed in here)
    if (body.active === false || body.pin) revokeUserTokens(id, req.headers.authorization?.replace(/^Bearer /, ''));
    return { ok: true };
  });

  app.post('/api/settings/payment-methods', (req) => {
    requireOwner(req);
    const body = z.object({ name: z.string().trim().min(1).max(40), kind: z.enum(['cash', 'electronic', 'credit']), currency: z.enum(['ILS', 'USD', 'JOD']) }).parse(req.body);
    return createConfiguredPaymentMethod(db, body, req.user!.id);
  });
  app.patch('/api/settings/payment-methods/:id', (req) => {
    requireOwner(req);
    const { id } = z.object({ id: z.coerce.number().int().positive() }).parse(req.params);
    const body = z.object({ name: z.string().trim().min(1).max(40), active: z.boolean(), sort: z.number().int().min(0).max(1000) }).parse(req.body);
    updateConfiguredPaymentMethod(db, id, body, req.user!.id);
    return { ok: true };
  });
  app.put('/api/settings/currencies', (req) => {
    requireOwner(req);
    const body = z.object({ active: z.object({ ILS: z.boolean(), USD: z.boolean(), JOD: z.boolean() }), rates: z.object({ USD: z.number().int().positive().optional(), JOD: z.number().int().positive().optional() }) }).parse(req.body);
    updateCurrencySettings(db, body, req.user!.id);
    return { ok: true };
  });

  app.put('/api/settings/backup', (req) => {
    requireOwner(req);
    const manager = requireBackup(backupManager);
    const body = z.object({
      localFolder: z.string().trim().max(500).nullable(),
      supabase: z.object({ url: z.string().url().nullable(), key: z.string().trim().max(2000).nullable().optional(), bucket: z.string().trim().min(1).max(100), enabled: z.boolean() }),
      passphrase: z.string().max(500).optional(),
    }).parse(req.body);
    const current = manager.getConfig();
    manager.setConfig({ localFolder: body.localFolder, keep: 30, supabase: { ...body.supabase, key: body.supabase.key || current.supabase.key || null } }, body.passphrase);
    if (body.passphrase && autoBackup) autoBackup.syncNow().catch(() => undefined); // unlocked: send what is pending
    db.insert(auditLog).values({ userId: req.user!.id, action: 'settings.backup', entity: 'setting', after: { localFolder: body.localFolder, supabase: { url: body.supabase.url, bucket: body.supabase.bucket, enabled: body.supabase.enabled, keyConfigured: !!(body.supabase.key || current.supabase.key) } } }).run();
    return { ok: true, unlocked: manager.isUnlocked() };
  });

  app.get('/api/backups', (req) => { requireOwner(req); return requireBackup(backupManager).history(); });
  app.post('/api/backups', (req) => {
    requireOwner(req);
    const manager = requireBackup(backupManager);
    const body = z.object({ passphrase: z.string().max(500).optional() }).parse(req.body ?? {});
    if (body.passphrase) { manager.unlock(body.passphrase); if (autoBackup) autoBackup.syncNow().catch(() => undefined); }
    return manager.createLocal();
  });
  app.post('/api/backups/sync', async (req) => {
    requireOwner(req);
    const manager = requireBackup(backupManager);
    const body = z.object({ passphrase: z.string().max(500).optional() }).parse(req.body ?? {});
    if (body.passphrase) manager.unlock(body.passphrase);
    return manager.syncLatest();
  });
  app.post('/api/backups/:id/restore', async (req) => {
    requireOwner(req);
    const manager = requireBackup(backupManager);
    const { id } = z.object({ id: z.coerce.number().int().positive() }).parse(req.params);
    const body = z.object({ passphrase: z.string().max(500).optional() }).parse(req.body ?? {});
    const record = db.select().from(backups).where(eq(backups.id, id)).get();
    if (!record) throw new BusinessError('النسخة الاحتياطية غير موجودة', 'backup.not_found');
    return record.kind === 'cloud' ? manager.restoreCloud(id, body.passphrase ?? '', req.user!.id) : manager.restoreLocal(id, req.user!.id);
  });
  app.post('/api/backups/restore-upload', (req) => {
    requireOwner(req);
    const body = z.object({ file: z.string().min(1).max(200_000_000), encrypted: z.boolean().default(false), passphrase: z.string().max(500).optional() }).parse(req.body);
    return requireBackup(backupManager).restoreUpload(Buffer.from(body.file, 'base64'), body.encrypted, body.passphrase, req.user!.id);
  });

  app.post('/api/demo/reset', (req) => {
    requireOwner(req);
    const body = z.object({ ownerPin: pin, confirmation: z.literal('مسح البيانات التجريبية') }).parse(req.body);
    const approvedBy = verifyOwnerPin(db, body.ownerPin, req.user!.id);
    if (!approvedBy) throw new BusinessError('رمز المالك غير صحيح', 'auth.owner_pin_wrong');
    clearDemoData(db);
    db.insert(auditLog).values({ userId: req.user!.id, approvedByUserId: approvedBy, action: 'demo.reset', entity: 'database', note: 'تم مسح البيانات التجريبية والبدء الفعلي' }).run();
    return { ok: true };
  });
}
