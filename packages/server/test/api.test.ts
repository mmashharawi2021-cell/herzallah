import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { openDb, type Db } from '../src/db/client';
import { buildApp } from '../src/http/app';
import { DEFAULT_PINS, ensureDefaults } from '../src/seed/defaults';
import { seedDemo } from '../src/seed/demo';

let dir: string;
let db: Db;
let sqlite: Database.Database;
let app: FastifyInstance;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'herzallah-api-'));
  ({ db, sqlite } = openDb(path.join(dir, 'shop.db')));
  app = buildApp(db);
});
afterEach(async () => {
  await app.close();
  sqlite.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

async function login(role: 'owner' | 'cashier', pin: string = DEFAULT_PINS[role]) {
  const users = (await app.inject({ method: 'GET', url: '/api/auth/users' })).json() as { id: number; role: string }[];
  const u = users.find((x) => x.role === role)!;
  return app.inject({ method: 'POST', url: '/api/auth/login', payload: { userId: u.id, pin } });
}
const auth = (token: string) => ({ authorization: `Bearer ${token}` });

describe('API', () => {
  it('logs in with a PIN and rejects a wrong one', async () => {
    ensureDefaults(db);
    const ok = await login('cashier');
    expect(ok.statusCode).toBe(200);
    expect(ok.json().user).toMatchObject({ name: 'الكاشير', role: 'cashier' });
    const bad = await login('cashier', '9999');
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.code).toBe('auth.bad_pin');
  });

  it('locks the login after 5 wrong PINs', async () => {
    ensureDefaults(db);
    for (let i = 0; i < 5; i++) await login('cashier', '9999');
    const locked = await login('cashier'); // even the right PIN is refused while locked
    expect(locked.json().error.code).toBe('auth.locked');
  });

  it('requires a token for protected routes', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/dashboard' });
    expect(r.statusCode).toBe(401);
    const r2 = await app.inject({ method: 'GET', url: '/api/dashboard', headers: auth('nope') });
    expect(r2.statusCode).toBe(401);
  });

  it('verifies the owner PIN from a cashier session without logging out', async () => {
    ensureDefaults(db);
    const { token } = (await login('cashier')).json();
    const wrong = await app.inject({ method: 'POST', url: '/api/auth/verify-owner', headers: auth(token), payload: { pin: DEFAULT_PINS.cashier } });
    expect(wrong.json().error.code).toBe('auth.owner_pin_wrong');
    const ok = await app.inject({ method: 'POST', url: '/api/auth/verify-owner', headers: auth(token), payload: { pin: DEFAULT_PINS.owner } });
    expect(ok.json()).toMatchObject({ ok: true });
    const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: auth(token) });
    expect(me.json().role).toBe('cashier'); // still the cashier
  });

  it('opens a day, refuses a second one, then closes it with counting', async () => {
    ensureDefaults(db);
    const { token } = (await login('cashier')).json();
    expect((await app.inject({ method: 'GET', url: '/api/session', headers: auth(token) })).json().session).toBeNull();
    const methods = (await app.inject({ method: 'GET', url: '/api/payment-methods', headers: auth(token) })).json() as { id: number; name: string; kind: string }[];
    const cash = methods.find((m) => m.name === 'نقدي شيكل')!;
    const open = await app.inject({ method: 'POST', url: '/api/session/open', headers: auth(token), payload: { floats: [{ methodId: cash.id, amount: 50000 }] } });
    expect(open.statusCode).toBe(200);
    const again = await app.inject({ method: 'POST', url: '/api/session/open', headers: auth(token), payload: {} });
    expect(again.json().error.code).toBe('session.already_open');

    const s = (await app.inject({ method: 'GET', url: '/api/session', headers: auth(token) })).json();
    expect(s.stale).toBe(false);
    expect(s.boxes.find((b: { name: string }) => b.name === 'نقدي شيكل').expected).toBe(50000);

    const missing = await app.inject({ method: 'POST', url: '/api/session/close', headers: auth(token), payload: { counts: [] } });
    expect(missing.json().error.code).toBe('session.count_missing');
    const counts = s.boxes.map((b: { methodId: number; name: string; expected: number }) => ({ methodId: b.methodId, counted: b.name === 'نقدي شيكل' ? 49500 : b.expected }));
    const closed = await app.inject({ method: 'POST', url: '/api/session/close', headers: auth(token), payload: { counts } });
    expect(closed.json().boxes.find((b: { methodId: number }) => b.methodId === cash.id)).toMatchObject({ expected: 50000, counted: 49500, variance: -500 });
    const floats = (await app.inject({ method: 'GET', url: '/api/session/suggested-floats', headers: auth(token) })).json();
    expect(floats.find((f: { methodId: number }) => f.methodId === cash.id).amount).toBe(49500);
  });

  it('serves the full dashboard to the owner and strips money-sensitive data for the cashier', async () => {
    seedDemo(db);
    sqlite.prepare("UPDATE party_ledger SET date='2026-10-01' WHERE party_type='customer' AND doc_type='sale' AND party_id=(SELECT id FROM customers WHERE name='سوبرماركت الأمل')").run();
    // one owner-approved action today
    sqlite.exec(`INSERT INTO audit_log (user_id, approved_by_user_id, action) SELECT c.id, o.id, 'discount.over_limit' FROM users c, users o WHERE c.role='cashier' AND o.role='owner'`);

    const owner = (await login('owner')).json().token;
    const dres = await app.inject({ method: 'GET', url: '/api/dashboard', headers: auth(owner) });
    const d = dres.json();
    expect(d.sales.map((s: { tier: string; total: number }) => [s.tier, s.total])).toEqual([['retail', 22600], ['wholesale', 75700], ['super_wholesale', 96400]]);
    expect(d.owner).toMatchObject({ receivables: 111200, payables: 925624, expenses: 20000 });
    expect(d.owner.netProfit).toBe(d.owner.grossProfit - 20000);
    expect(d.owner.ownerPin).toMatchObject({ count: 1, alert: false, byUser: [{ name: 'الكاشير', count: 1 }] });
    expect(d.owner.smartBriefing.criticalExpiry).toMatchObject({ count: expect.any(Number), items: expect.any(Array) });
    expect(d.owner.smartBriefing.criticalExpiry.items[0]).toMatchObject({ name: expect.any(String), daysLeft: expect.any(Number) });
    expect(d.owner.smartBriefing.fastLowStock).toHaveLength(3);
    expect(d.owner.smartBriefing.fastLowStock[0]).toMatchObject({ sold30: expect.any(Number), sold30Text: expect.any(String), qtyText: expect.any(String) });
    expect(d.owner.smartBriefing.overdueReceivables[0]).toMatchObject({ name: 'سوبرماركت الأمل', overdue: expect.any(Number) });
    expect(d.lowStock.map((p: { name: string }) => p.name)).toContain('معطر ملابس داوني 1 لتر');
    expect(d.expiring[0]).toMatchObject({ name: 'كلور كلوركس 4 لتر', daysLeft: 20 });
    expect(d.boxes.find((b: { name: string }) => b.name === 'نقدي دولار')).toMatchObject({ currency: 'USD', amount: 1500 });
    expect(d.recentInvoices).toHaveLength(6);

    const cashier = (await login('cashier')).json().token;
    const c = (await app.inject({ method: 'GET', url: '/api/dashboard', headers: auth(cashier) })).json();
    expect(c.owner).toBeUndefined();
    expect(JSON.stringify(c)).not.toMatch(/cogs|Profit|stockValue|payables|receivables/);
    expect(c.sales).toEqual(d.sales);
  });

  it('builds the owner smart briefing from critical expiry, sales velocity, and FIFO overdue debt', async () => {
    seedDemo(db);
    sqlite.prepare("UPDATE party_ledger SET date='2026-10-01' WHERE party_type='customer' AND doc_type='sale' AND party_id=(SELECT id FROM customers WHERE name='سوبرماركت الأمل')").run();
    const owner = (await login('owner')).json().token;
    const briefing = (await app.inject({ method: 'GET', url: '/api/dashboard', headers: auth(owner) })).json().owner.smartBriefing;
    expect(briefing.criticalExpiry.count).toBeGreaterThan(0);
    expect(briefing.criticalExpiry.items.every((item: { daysLeft: number }) => item.daysLeft <= 30)).toBe(true);
    expect(briefing.fastLowStock).toHaveLength(3);
    expect(briefing.fastLowStock.map((item: { sold30: number }) => item.sold30).toSorted((a: number, b: number) => b - a)).toEqual(briefing.fastLowStock.map((item: { sold30: number }) => item.sold30));
    expect(briefing.overdueReceivables[0]).toMatchObject({ name: 'سوبرماركت الأمل', overdue: expect.any(Number) });
  });
});
