import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Db } from '../db/client';
import {
  boxTransfers, cashTransactions, expenseCategories, expenses, paymentMethods, purchaseInvoices,
  purchaseReturns, salesInvoices, salesReturns, users, vouchers,
} from '../db/schema';
import { postTransfer } from '../services/box-transfers';
import { OWNER_FUND_TYPES } from '../services/reports';
import { requireOpenSession } from '../services/cash';
import { postExpense } from '../services/finance';
import { voidExpense } from '../services/voids';
import { requireOwner } from './catalog-routes';
import { positiveAmount, rateMicro } from './validation';

const positive = z.number().int().positive();
const notes = z.string().trim().max(500).optional();
/** Box movements that reveal supplier dealings (purchase cost, supplier payments). A cashier sees them as neutral "admin" rows. */
export const SUPPLIER_CASH_TYPES = ['purchase', 'purchase_void', 'purchase_return', 'purchase_return_void', 'payment', 'payment_void'];
export const MASKED_CASH_TYPE = 'admin';
const movementFilter = z.object({ methodId: z.coerce.number().int().positive().optional(), type: z.string().max(40).optional() });

export function registerCashRoutes(app: FastifyInstance, db: Db) {
  app.get('/api/expense-categories', () => db.select().from(expenseCategories).orderBy(expenseCategories.name).all());
  app.get('/api/expenses', () => {
    const session = requireOpenSession(db);
    return db.select().from(expenses).where(eq(expenses.sessionId, session.id)).orderBy(desc(expenses.id)).all();
  });
  app.post('/api/expenses', (req) => {
    const body = z.object({
      categoryId: positive, payment: z.object({ methodId: positive, amount: positiveAmount, rateMicro: rateMicro.optional() }),
      notes, ownerPin: z.string().min(1).max(12).optional(), allowNegativeBox: z.boolean().optional(),
    }).parse(req.body);
    return postExpense(db, { ...body, userId: req.user!.id });
  });
  app.post('/api/expenses/:id/void', (req) => {
    requireOwner(req);
    const { id } = z.object({ id: z.coerce.number().int().positive() }).parse(req.params);
    const { reason } = z.object({ reason: z.string().trim().max(200).optional() }).parse(req.body ?? {});
    return voidExpense(db, { expenseId: id, userId: req.user!.id, reason });
  });
  app.post('/api/box-transfers', (req) => {
    const body = z.object({
      fromMethodId: positive.nullable(), toMethodId: positive.nullable(),
      amount: positiveAmount, rateMicro: rateMicro.optional(), notes, ownerPin: z.string().min(1).max(12).optional(),
    }).parse(req.body);
    if (body.fromMethodId === null || body.toMethodId === null) requireOwner(req);
    return postTransfer(db, { ...body, userId: req.user!.id });
  });
  app.get('/api/cash-movements', (req) => {
    const filter = movementFilter.parse(req.query);
    const session = requireOpenSession(db);
    const m = cashTransactions;
    const owner = req.user!.role === 'owner';
    // A cashier filters by the masked type, never by the supplier types themselves.
    if (!owner && filter.type && SUPPLIER_CASH_TYPES.includes(filter.type)) return [];
    const typeFilter = filter.type === undefined ? undefined
      : !owner && filter.type === MASKED_CASH_TYPE ? inArray(m.docType, SUPPLIER_CASH_TYPES) : eq(m.docType, filter.type);
    const rows = db.select({
      id: m.id, methodId: m.paymentMethodId, boxName: paymentMethods.name, type: m.docType, docId: m.docId,
      direction: m.direction, currency: m.currency, amount: m.foreignAmount, ilsAmount: m.ilsAmount,
      rateMicro: m.exchangeRateMicro, createdAt: m.createdAt, userName: users.name, reference: m.reference,
      expenseNumber: expenses.number, transferNumber: boxTransfers.number, category: expenseCategories.name,
      expenseNotes: expenses.notes, transferNotes: boxTransfers.notes,
      status: sql<string | null>`coalesce(${expenses.status}, ${vouchers.status})`,
      documentNumber: sql<number | null>`coalesce(
        ${expenses.number}, ${boxTransfers.number}, ${salesInvoices.number}, ${salesReturns.number},
        ${vouchers.number}, ${purchaseInvoices.number}, ${purchaseReturns.number}
      )`,
      partyName: sql<string | null>`coalesce(
        (SELECT name FROM suppliers WHERE id = ${purchaseInvoices.supplierId}),
        (SELECT name FROM suppliers WHERE id = ${purchaseReturns.supplierId}),
        CASE WHEN ${vouchers.partyType} = 'supplier' THEN (SELECT name FROM suppliers WHERE id = ${vouchers.partyId})
             WHEN ${vouchers.partyType} = 'customer' THEN (SELECT name FROM customers WHERE id = ${vouchers.partyId}) END,
        (SELECT name FROM customers WHERE id = ${salesInvoices.customerId} AND is_walk_in = 0),
        (SELECT name FROM customers WHERE id = ${salesReturns.customerId} AND is_walk_in = 0)
      )`,
    }).from(m)
      .innerJoin(paymentMethods, eq(paymentMethods.id, m.paymentMethodId))
      .innerJoin(users, eq(users.id, m.userId))
      .leftJoin(expenses, and(inArray(m.docType, ['expense', 'expense_void']), eq(expenses.id, m.docId)))
      .leftJoin(expenseCategories, eq(expenses.categoryId, expenseCategories.id))
      .leftJoin(boxTransfers, and(eq(boxTransfers.id, m.docId),
        inArray(m.docType, ['transfer', 'owner_deposit', 'owner_withdrawal'])))
      .leftJoin(salesInvoices, and(inArray(m.docType, ['sale', 'sale_void']), eq(salesInvoices.id, m.docId)))
      .leftJoin(salesReturns, and(eq(m.docType, 'sale_return'), eq(salesReturns.id, m.docId)))
      .leftJoin(vouchers, and(inArray(m.docType, ['receipt', 'payment', 'receipt_void', 'payment_void']), eq(vouchers.id, m.docId)))
      .leftJoin(purchaseInvoices, and(inArray(m.docType, ['purchase', 'purchase_void']), eq(purchaseInvoices.id, m.docId)))
      .leftJoin(purchaseReturns, and(inArray(m.docType, ['purchase_return', 'purchase_return_void']), eq(purchaseReturns.id, m.docId)))
      .where(and(eq(m.sessionId, session.id),
        filter.methodId === undefined ? undefined : eq(m.paymentMethodId, filter.methodId),
        typeFilter))
      .orderBy(desc(m.id)).all();
    if (owner) return rows;
    // The amount stays (the drawer count must match reality); who/what/why stays with the owner.
    return rows.map((row) => SUPPLIER_CASH_TYPES.includes(row.type) ? {
      ...row, type: MASKED_CASH_TYPE, docId: null, documentNumber: null, reference: null, partyName: null,
      expenseNumber: null, transferNumber: null, category: null, expenseNotes: null, transferNotes: null,
    } : OWNER_FUND_TYPES.includes(row.type) ? { ...row, transferNotes: null, partyName: null } : row);
  });
}
