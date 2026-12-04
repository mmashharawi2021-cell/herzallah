import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import cors from '@fastify/cors';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { z, ZodError } from 'zod';
import { AmountError } from '@herzallah/shared';
import type { Db } from '../db/client';
import { paymentMethods, sessionCounts, cashSessions, settings, users } from '../db/schema';
import { verifyPin } from '../services/auth';
import { OWNER_PIN_KEY, OwnerApprovalRequired, getActiveUser, pinThrottle, userPinKey, verifyOwnerPin } from '../services/authz';
import { closeSession, getOpenSession, openSession, sessionBoxes } from '../services/cash';
import { BusinessError, today } from '../services/context';
import { getDashboard } from '../services/dashboard';
import { getTierNames } from '../services/settings';
import { amount } from './validation';
import { registerCatalogRoutes } from './catalog-routes';
import { registerCountRoutes } from './count-routes';
import { registerCashRoutes } from './cash-routes';
import { registerPartiesRoutes } from './parties-routes';
import { registerPosRoutes } from './pos-routes';
import { registerReportRoutes } from './report-routes';
import { registerSettingsRoutes } from './settings-routes';
import type { AutoBackupScheduler } from '../services/auto-backup';
import type { BackupManager } from '../services/backup';

export interface AuthUser {
  id: number;
  name: string;
  role: 'owner' | 'cashier';
}

declare module 'fastify' {
  interface FastifyRequest {
    user?: AuthUser;
  }
}

const TOKEN_TTL_MS = 14 * 60 * 60 * 1000; // a long shop day

const FIELD_LABELS: Record<string, string> = {
  lines: 'السطر', items: 'السطر', units: 'الوحدة', payments: 'الدفعة',
  supplierId: 'المورد', customerId: 'العميل', productId: 'الصنف', unitId: 'الوحدة', qty: 'الكمية',
  unitCost: 'سعر الشراء', unitPrice: 'السعر', expiryDate: 'تاريخ الصلاحية', date: 'التاريخ', discount: 'الخصم',
  supplierInvoiceNo: 'رقم فاتورة المورد', amount: 'المبلغ', rateMicro: 'سعر الصرف', reference: 'رقم الحوالة',
  name: 'الاسم', phone: 'الهاتف', notes: 'الملاحظات', factor: 'عدد الحبات', barcodes: 'الباركود',
  priceRetail: 'سعر المفرق', priceWholesale: 'سعر الجملة', priceSuperWholesale: 'السعر الخاص', methodId: 'طريقة الدفع',
};

/** "بيانات غير صالحة: السطر 2 ← تاريخ الصلاحية" — names the exact field instead of a bare generic message. */
function describeZodIssue(err: ZodError): string {
  const issue = err.issues[0];
  if (!issue || issue.path.length === 0) return 'بيانات غير صالحة';
  const parts: string[] = [];
  for (let i = 0; i < issue.path.length; i++) {
    const seg = issue.path[i];
    if (typeof seg === 'number') {
      if (parts.length) parts[parts.length - 1] += ` ${seg + 1}`;
      continue;
    }
    parts.push(FIELD_LABELS[String(seg)] ?? String(seg));
  }
  return `بيانات غير صالحة: ${parts.join(' ← ')}`;
}

/**
 * Requests that change the shop's data and therefore schedule the automatic cloud backup. Excluded: login/PIN
 * checks, the backup endpoints themselves, previews, and the keystroke-level POS/purchase form autosaves (posting a
 * draft is a sale and does count).
 */
function changesData(method: string, route: string | undefined, status: number) {
  if (status < 200 || status >= 300 || !route || !['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) return false;
  if (['/api/auth/', '/api/backup/', '/api/backups'].some((prefix) => route.startsWith(prefix))) return false;
  if (route.startsWith('/api/drafts')) return route === '/api/drafts/:id/post';
  return !['/api/purchases/draft', '/api/stock/count/preview', '/api/products/import/preview', '/api/barcodes/generate'].includes(route);
}

/** Header carrying the per-launch secret that the desktop app hands to its own window (preload). */
export const LAUNCH_HEADER = 'x-herzallah-launch';

export interface BuildAppOptions {
  logger?: boolean;
  backupManager?: BackupManager;
  autoBackup?: AutoBackupScheduler;
  /**
   * Desktop: a random secret created at every start and given only to the app window (via preload). When set,
   * every /api request must carry it in `x-herzallah-launch`, and only then is the window's file:// origin
   * (`Origin: null`) accepted by CORS. Without it (browser dev, tests) `null` / file:// origins are refused.
   */
  launchToken?: string;
}

function sameSecret(a: string | undefined, b: string) {
  if (typeof a !== 'string') return false;
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export function buildApp(db: Db, opts: BuildAppOptions = {}): FastifyInstance {
  const app = Fastify({ logger: opts.logger ?? false, bodyLimit: 25 * 1024 * 1024 });
  const launchToken = opts.launchToken;
  void app.register(cors, {
    origin(origin, callback) {
      const local = !origin || /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
      // a sandboxed iframe or any local .html file also sends `null`: trusted only together with the launch secret
      const desktop = !!launchToken && (origin === 'null' || !!origin?.startsWith('file://'));
      callback(null, local || desktop);
    },
  });
  if (launchToken) {
    app.addHook('onRequest', async (req, reply) => {
      if (req.method === 'OPTIONS' || !req.url.startsWith('/api/')) return;
      if (!sameSecret(req.headers[LAUNCH_HEADER] as string | undefined, launchToken)) {
        return reply.status(403).send({ error: { code: 'auth.launch', message: 'هذا الطلب لم يصدر من نافذة البرنامج' } });
      }
    });
  }
  const tokens = new Map<string, { userId: number; expires: number }>();
  /** Signs a user out everywhere (deactivated, or PIN changed); `keep` = the token of the request doing it. */
  const revokeUserTokens = (userId: number, keep?: string) => {
    for (const [token, t] of tokens) if (t.userId === userId && token !== keep) tokens.delete(token);
  };
  if (opts.autoBackup) {
    const scheduler = opts.autoBackup;
    // after the reply is sent: never adds latency to the request
    app.addHook('onResponse', async (req, reply) => {
      if (changesData(req.method, req.routeOptions.url, reply.statusCode)) scheduler.markDirty();
    });
  }
  const throttle = pinThrottle(db); // login attempts; owner-PIN attempts are counted inside verifyOwnerPin

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof OwnerApprovalRequired) {
      return reply.status(403).send({ error: { code: err.code, message: err.message, actions: err.actions } });
    }
    if (err instanceof BusinessError) {
      // a deactivated user is signed out at once (the web logs out on 401)
      const status = err.code === 'auth.required' || err.code === 'auth.user_invalid' ? 401 : err.code === 'auth.forbidden' ? 403 : 400;
      return reply.status(status).send({ error: { code: err.code, message: err.message } });
    }
    if (err instanceof ZodError) {
      return reply.status(400).send({ error: { code: 'validation', message: describeZodIssue(err), issues: err.issues } });
    }
    // agorot / quantity math that integers cannot hold (shared money.ts): the input is wrong, not the server
    if (err instanceof AmountError) {
      return reply.status(400).send({ error: { code: err.code, message: err.message } });
    }
    // Fastify's own client errors: broken or empty JSON, wrong content type, body too large
    const statusCode = (err as { statusCode?: unknown }).statusCode;
    if (typeof statusCode === 'number' && statusCode >= 400 && statusCode < 500) {
      const message = statusCode === 413 ? 'حجم الطلب كبير جداً' : 'طلب غير صالح: البيانات المرسلة ناقصة أو تالفة';
      return reply.status(statusCode === 413 ? 413 : 400).send({ error: { code: 'request.invalid', message } });
    }
    app.log.error(err);
    return reply.status(500).send({ error: { code: 'internal', message: 'حدث خطأ غير متوقع' } });
  });
  app.setNotFoundHandler((_req, reply) =>
    reply.status(404).send({ error: { code: 'not_found', message: 'المسار المطلوب غير موجود' } }));

  const authenticate = async (req: FastifyRequest) => {
    const token = req.headers.authorization?.replace(/^Bearer /, '');
    const t = token ? tokens.get(token) : undefined;
    if (!t || t.expires < Date.now()) {
      if (token) tokens.delete(token);
      throw new BusinessError('انتهت الجلسة، سجّل الدخول من جديد', 'auth.required');
    }
    let u;
    try {
      u = getActiveUser(db, t.userId);
    } catch (error) {
      tokens.delete(token!); // deactivated since login: this token is dead for good
      throw error;
    }
    req.user = { id: u.id, name: u.name, role: u.role };
  };

  // ---------- public ----------
  app.get('/api/health', async () => ({ ok: true }));

  app.get('/api/shop', async () => {
    const row = db.select().from(settings).where(eq(settings.key, 'shop')).get();
    const theme = db.select().from(settings).where(eq(settings.key, 'theme')).get();
    const printers = db.select().from(settings).where(eq(settings.key, 'printers')).get();
    return { shop: row?.value ?? null, theme: theme?.value ?? 'light', printers: printers?.value ?? { thermal: null, a4: null }, priceTierNames: getTierNames(db) };
  });

  app.get('/api/auth/users', async () =>
    db.select({ id: users.id, name: users.name, role: users.role }).from(users).where(eq(users.active, true)).orderBy(users.id).all(),
  );

  app.post('/api/auth/login', async (req) => {
    const body = z.object({ userId: z.number().int(), pin: z.string().min(1).max(12) }).parse(req.body);
    const u = db.select().from(users).where(eq(users.id, body.userId)).get();
    // an owner login shares the owner-PIN counter with every approval (3.1): one budget of guesses, not two
    const key = u?.role === 'owner' ? OWNER_PIN_KEY : userPinKey(body.userId);
    throttle.check(key);
    if (!u || !u.active || !verifyPin(body.pin, u.pinHash)) {
      throttle.fail(key);
      throw new BusinessError('رمز الدخول غير صحيح', 'auth.bad_pin');
    }
    throttle.ok(key);
    const token = randomBytes(32).toString('hex');
    tokens.set(token, { userId: u.id, expires: Date.now() + TOKEN_TTL_MS });
    return { token, user: { id: u.id, name: u.name, role: u.role } satisfies AuthUser };
  });

  // ---------- authenticated ----------
  app.register(async (r) => {
    r.addHook('preHandler', authenticate);

    r.get('/api/auth/me', async (req) => req.user);

    r.post('/api/auth/logout', async (req) => {
      const token = req.headers.authorization?.replace(/^Bearer /, '');
      if (token) tokens.delete(token);
      return { ok: true };
    });

    /** Owner PIN window (no logout). Used by the UI to pre-check; the real approval is re-verified by each service. */
    r.post('/api/auth/verify-owner', async (req) => {
      const { pin } = z.object({ pin: z.string().min(1).max(12) }).parse(req.body);
      const ownerId = verifyOwnerPin(db, pin, req.user!.id); // same brute-force guard as every ownerPin path
      if (!ownerId) throw new BusinessError('رمز المالك غير صحيح', 'auth.owner_pin_wrong');
      return { ok: true, ownerId };
    });

    r.get('/api/payment-methods', async () =>
      db.select().from(paymentMethods).where(eq(paymentMethods.active, true)).orderBy(paymentMethods.sort, paymentMethods.id).all(),
    );

    r.get('/api/session', async () => {
      const s = getOpenSession(db);
      const date = today();
      return {
        today: date,
        session: s ?? null,
        stale: !!s && s.businessDate < date,
        boxes: s ? sessionBoxes(db, s.id) : [],
      };
    });

    /** Suggested opening floats = counted amounts of the last closed session. */
    r.get('/api/session/suggested-floats', async () => {
      const last = db.select().from(cashSessions).where(eq(cashSessions.status, 'closed')).orderBy(cashSessions.id).all().at(-1);
      if (!last) return [];
      return db
        .select({ methodId: sessionCounts.paymentMethodId, amount: sessionCounts.countedAmount })
        .from(sessionCounts)
        .where(eq(sessionCounts.sessionId, last.id))
        .all();
    });

    r.post('/api/session/open', async (req) => {
      const body = z
        .object({ floats: z.array(z.object({ methodId: z.number().int(), amount })).default([]) })
        .parse(req.body ?? {});
      const id = openSession(db, { userId: req.user!.id, floats: body.floats });
      return { sessionId: id };
    });

    r.post('/api/session/close', async (req) => {
      const body = z
        .object({ counts: z.array(z.object({ methodId: z.number().int(), counted: amount })), notes: z.string().max(500).optional() })
        .parse(req.body);
      const result = closeSession(db, { userId: req.user!.id, counts: body.counts, notes: body.notes });
      let backupError: string | undefined;
      if (opts.backupManager) {
        try { opts.backupManager.createLocal(); } catch (error) { backupError = error instanceof Error ? error.message : String(error); }
      }
      return { ...result, backupError };
    });

    r.get('/api/dashboard', async (req) => getDashboard(db, req.user!.role));

    registerCatalogRoutes(r, db);
    registerCountRoutes(r, db);
    registerPosRoutes(r, db, opts.backupManager);
    registerPartiesRoutes(r, db, opts.backupManager);
    registerCashRoutes(r, db);
    registerReportRoutes(r, db);
    registerSettingsRoutes(r, db, opts.backupManager, opts.autoBackup, revokeUserTokens);
  });

  return app;
}
