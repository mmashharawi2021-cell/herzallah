import { sql } from 'drizzle-orm';
import { check, index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { bool, createdAt, id, inList } from './_common';

export const USER_ROLES = ['owner', 'cashier'] as const;

export const users = sqliteTable(
  'users',
  {
    id: id(),
    name: text('name').notNull().unique(),
    role: text('role', { enum: USER_ROLES }).notNull(),
    pinHash: text('pin_hash').notNull(),
    active: bool('active', true),
    createdAt: createdAt(),
  },
  (t) => [check('users_role_chk', sql`${t.role} IN (${inList(USER_ROLES)})`)],
);

/** Key/value settings (shop info, printers, permissions, tier names, thresholds…) as JSON. */
export const settings = sqliteTable('settings', {
  key: text('key').primaryKey(),
  value: text('value', { mode: 'json' }).notNull(),
  updatedAt: createdAt(),
});

/** Independent sequence per document type: sale, sale_return, purchase, purchase_return, receipt, payment, adjustment, expense, transfer. */
export const docSequences = sqliteTable('doc_sequences', {
  docType: text('doc_type').primaryKey(),
  nextNumber: integer('next_number').notNull().default(1),
});

/**
 * Audit trail. `approvedByUserId` is set whenever an action needed the owner PIN — the owner
 * dashboard counts these per day and per requesting user (spec §19.4).
 */
export const auditLog = sqliteTable(
  'audit_log',
  {
    id: id(),
    createdAt: createdAt(),
    userId: integer('user_id').notNull().references(() => users.id),
    approvedByUserId: integer('approved_by_user_id').references(() => users.id),
    sessionId: integer('session_id'),
    action: text('action').notNull(), // e.g. invoice.void, price.override, discount.over_limit, tier.downgrade
    entity: text('entity'),
    entityId: integer('entity_id'),
    before: text('before', { mode: 'json' }),
    after: text('after', { mode: 'json' }),
    note: text('note'),
  },
  (t) => [index('audit_at_idx').on(t.createdAt), index('audit_approved_idx').on(t.approvedByUserId, t.createdAt)],
);

export const BACKUP_KINDS = ['local', 'cloud'] as const;
export const BACKUP_STATUS = ['ok', 'failed', 'pending'] as const;

export const backups = sqliteTable('backups', {
  id: id(),
  createdAt: createdAt(),
  kind: text('kind', { enum: BACKUP_KINDS }).notNull(),
  status: text('status', { enum: BACKUP_STATUS }).notNull(),
  path: text('path'),
  sizeBytes: integer('size_bytes'),
  encrypted: bool('encrypted'),
  error: text('error'),
});
