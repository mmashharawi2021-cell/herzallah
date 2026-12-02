import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Db } from '../db/client';
import {
  boxTransfers, cashTransactions, expenseCategories, expenses, paymentMethods, purchaseInvoices,
  purchaseReturns, salesInvoices, salesReturns, users, vouchers,
} from '../db/schema';
import { postTransfer } from '../services/box-transfers';
import { requireOpenSession } from '../services/cash';
import { postExpense } from '../services/finance';
import { requireOwner } from './catalog-routes';

const positive = z.number().int().positive();
const notes = z.string().trim().max(500).optional();
const movementFilter = z.object({ methodId: z.coerce.number().int().positive().optional(), type: z.string().max(40).optional() });

export function registerCashRoutes(app: FastifyInstance, db: Db) {
  app.get('/api/expense-categories', () => db.select().from(expenseCategories).orderBy(expenseCategories.name).all());
  app.get('/api/expenses', () => {
    const session = requireOpenSession(db);
    return db.select().from(expenses).where(eq(expenses.sessionId, session.id)).orderBy(desc(expenses.id)).all();
  });
  app.post('/api/expenses', (req) => {
    const body = z.object({
      categoryId: positive, payment: z.object({ methodId: positive, amount: positive, rateMicro: positive.optional() }),
      notes, ownerPin: z.string().min(1).max(12).optional(),
    }).parse(req.body);
    return postExpense(db, { ...body, userId: req.user!.id });
  });
  app.post('/api/box-transfers', (req) => {
    const body = z.object({
      fromMethodId: positive.nullable(), toMethodId: positive.nullable(),
      amount: positive, rateMicro: positive.optional(), notes, ownerPin: z.string().min(1).max(12).optional(),
    }).parse(req.body);
    if (body.fromMethodId === null || body.toMethodId === null) requireOwner(req);
    return postTransfer(db, { ...body, userId: req.user!.id });
  });
  app.get('/api/cash-movements', (req) => {
    const filter = movementFilter.parse(req.query);
    const session = requireOpenSession(db);
    const m = cashTransactions;
    return db.select({
      id: m.id, methodId: m.paymentMethodId, boxName: paymentMethods.name, type: m.docType, docId: m.docId,
      direction: m.direction, currency: m.currency, amount: m.foreignAmount, ilsAmount: m.ilsAmount,
      rateMicro: m.exchangeRateMicro, createdAt: m.createdAt, userName: users.name, reference: m.reference,
      expenseNumber: expenses.number, transferNumber: boxTransfers.number, category: expenseCategories.name,
      expenseNotes: expenses.notes, transferNotes: boxTransfers.notes,
      documentNumber: sql<number | null>`coalesce(
        ${expenses.number}, ${boxTransfers.number}, ${salesInvoices.number}, ${salesReturns.number},
        ${vouchers.number}, ${purchaseInvoices.number}, ${purchaseReturns.number}
      )`,
    }).from(m)
      .innerJoin(paymentMethods, eq(paymentMethods.id, m.paymentMethodId))
      .innerJoin(users, eq(users.id, m.userId))
      .leftJoin(expenses, and(eq(m.docType, 'expense'), eq(expenses.id, m.docId)))
      .leftJoin(expenseCategories, eq(expenses.categoryId, expenseCategories.id))
      .leftJoin(boxTransfers, and(eq(boxTransfers.id, m.docId),
        inArray(m.docType, ['transfer', 'owner_deposit', 'owner_withdrawal'])))
      .leftJoin(salesInvoices, and(inArray(m.docType, ['sale', 'sale_void']), eq(salesInvoices.id, m.docId)))
      .leftJoin(salesReturns, and(eq(m.docType, 'sale_return'), eq(salesReturns.id, m.docId)))
      .leftJoin(vouchers, and(inArray(m.docType, ['receipt', 'payment']), eq(vouchers.id, m.docId)))
      .leftJoin(purchaseInvoices, and(eq(m.docType, 'purchase'), eq(purchaseInvoices.id, m.docId)))
      .leftJoin(purchaseReturns, and(eq(m.docType, 'purchase_return'), eq(purchaseReturns.id, m.docId)))
      .where(and(eq(m.sessionId, session.id),
        filter.methodId === undefined ? undefined : eq(m.paymentMethodId, filter.methodId),
        filter.type === undefined ? undefined : eq(m.docType, filter.type)))
      .orderBy(desc(m.id)).all();
  });
}
