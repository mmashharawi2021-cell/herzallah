/** v1.4.0: pricing margins, purchase documents (print / Excel) and the stock-count module. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb, type Db } from '../src/db/client';
import { buildApp } from '../src/http/app';
import { DEFAULT_PINS } from '../src/seed/defaults';
import { seedDemo } from '../src/seed/demo';

let dir: string;
let db: Db;
let sqlite: Database.Database;
let app: FastifyInstance;
const tokens = { owner: '', cashier: '' };
type Role = keyof typeof tokens;
const one = <T>(q: string, ...p: unknown[]) => sqlite.prepare(q).get(...p) as T;
const call = (role: Role, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: object) =>
  app.inject({ method, url, headers: { authorization: `Bearer ${tokens[role]}` }, ...(payload ? { payload } : {}) });

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'herzallah-v140-'));
  ({ db, sqlite } = openDb(path.join(dir, 'shop.db')));
  seedDemo(db);
  app = buildApp(db);
  for (const role of ['owner', 'cashier'] as const) {
    const userId = one<{ id: number }>('SELECT id FROM users WHERE role = ?', role).id;
    tokens[role] = (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { userId, pin: DEFAULT_PINS[role] } })).json().token;
  }
});

afterEach(async () => {
  await app.close();
  sqlite.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('profit % per tier (نسب الربح الافتراضية)', () => {
  it('serves the defaults, saves integer basis points, and is owner-only', async () => {
    expect((await call('owner', 'GET', '/api/settings/pricing')).json()).toEqual({ retailBp: 2500, wholesaleBp: 1500, superWholesaleBp: 1000 });
    const saved = await call('owner', 'PUT', '/api/settings/pricing', { retailBp: 3000, wholesaleBp: 1250, superWholesaleBp: 800 });
    expect(saved.json()).toEqual({ retailBp: 3000, wholesaleBp: 1250, superWholesaleBp: 800 });
    expect((await call('owner', 'GET', '/api/settings')).json().pricing).toEqual({ retailBp: 3000, wholesaleBp: 1250, superWholesaleBp: 800 });
    expect((await call('owner', 'PUT', '/api/settings/pricing', { retailBp: 12.5, wholesaleBp: 0, superWholesaleBp: 0 })).statusCode).toBe(400);
    expect((await call('owner', 'PUT', '/api/settings/pricing', { retailBp: -1, wholesaleBp: 0, superWholesaleBp: 0 })).statusCode).toBe(400);
    expect((await call('cashier', 'GET', '/api/settings/pricing')).statusCode).toBe(403);
    expect((await call('cashier', 'PUT', '/api/settings/pricing', { retailBp: 0, wholesaleBp: 0, superWholesaleBp: 0 })).statusCode).toBe(403);
    expect(one<{ n: number }>("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'settings.update' AND after LIKE '%pricing%'").n).toBe(1);
  });
});
