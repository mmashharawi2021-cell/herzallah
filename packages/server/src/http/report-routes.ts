import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { isoDate } from './validation';
import type { Db } from '../db/client';
import { exportReportExcel, getReport, REPORT_IDS } from '../services/reports';

const querySchema = z.object({
  from: isoDate.optional(), to: isoDate.optional(),
  group: z.enum(['daily', 'monthly']).optional(), userId: z.coerce.number().int().positive().optional(),
  action: z.string().trim().min(1).max(80).optional(), productId: z.coerce.number().int().positive().optional(),
  partyType: z.enum(['customer', 'supplier']).optional(), partyId: z.coerce.number().int().positive().optional(),
});

export function registerReportRoutes(app: FastifyInstance, db: Db) {
  app.get('/api/reports/:id', (req) => {
    const { id } = z.object({ id: z.enum(REPORT_IDS) }).parse(req.params);
    return getReport(db, id, req.user!.role, querySchema.parse(req.query));
  });
  app.get('/api/reports/:id.xlsx', async (req, reply) => {
    const { id } = z.object({ id: z.enum(REPORT_IDS) }).parse(req.params);
    const report = getReport(db, id, req.user!.role, querySchema.parse(req.query));
    const buffer = await exportReportExcel(report);
    return reply
      .header('content-type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      .header('content-disposition', `attachment; filename="report-${id}.xlsx"`)
      .send(buffer);
  });
}
