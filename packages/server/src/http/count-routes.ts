import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Db } from '../db/client';
import { exportCountSession } from '../services/excel';
import {
  approveCountSession, cancelCountSession, createCountSession, getCountSession, listCountSessions, scanCount, setCountLine,
} from '../services/stock-counts';

const id = z.object({ id: z.coerce.number().int().positive() });
const FILTERS = ['all', 'uncounted', 'matched', 'short', 'surplus', 'moved', 'diff'] as const;

/** جرد: anyone can count; only the owner (or with the owner's PIN) approves. Values are owner-only. */
export function registerCountRoutes(r: FastifyInstance, db: Db) {
  r.get('/api/stock-counts', async (req) => listCountSessions(db, req.user!.role));
  r.post('/api/stock-counts', async (req) => {
    const body = z.object({ categoryId: z.number().int().positive().nullable().optional(), notes: z.string().trim().max(500).optional() }).parse(req.body ?? {});
    return createCountSession(db, { ...body, userId: req.user!.id });
  });
  r.get('/api/stock-counts/:id', async (req) => {
    const q = z.object({ q: z.string().max(100).optional(), filter: z.enum(FILTERS).default('all') }).parse(req.query);
    return getCountSession(db, id.parse(req.params).id, req.user!.role, q);
  });
  r.put('/api/stock-counts/:id/lines/:productId', async (req) => {
    const { productId } = z.object({ productId: z.coerce.number().int().positive() }).parse(req.params);
    const { countedBase } = z.object({ countedBase: z.number().int().min(0).max(100_000_000).nullable() }).parse(req.body);
    return setCountLine(db, { sessionId: id.parse(req.params).id, productId, countedBase, userId: req.user!.id }, req.user!.role);
  });
  r.post('/api/stock-counts/:id/scan', async (req) => {
    const { barcode } = z.object({ barcode: z.string().trim().min(1).max(40) }).parse(req.body);
    return scanCount(db, { sessionId: id.parse(req.params).id, barcode, userId: req.user!.id }, req.user!.role);
  });
  r.post('/api/stock-counts/:id/cancel', async (req) => cancelCountSession(db, { id: id.parse(req.params).id, userId: req.user!.id }));
  r.post('/api/stock-counts/:id/approve', async (req) => {
    const body = z.object({ ownerPin: z.string().min(1).max(12).optional(), notes: z.string().trim().max(500).optional() }).parse(req.body ?? {});
    const res = approveCountSession(db, { id: id.parse(req.params).id, userId: req.user!.id, ...body });
    if (req.user!.role === 'owner') return res;
    const { valueDelta: _, ...forCashier } = res; // the cashier never sees stock values
    return forCashier;
  });
  r.get('/api/stock-counts/:id.xlsx', async (req, reply) => {
    const view = getCountSession(db, id.parse(req.params).id, req.user!.role);
    const buf = await exportCountSession(view, req.user!.role);
    return reply.header('content-type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      .header('content-disposition', `attachment; filename="stock-count-${view.number}.xlsx"`).send(buf);
  });
}
