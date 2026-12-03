import { auditLog, boxTransfers } from '../db/schema';
import { auditApprovals, authorize, getActiveUser } from './authz';
import { boxBalance, fxOverrideActions, recordCash, requireOpenSession, resolvePayments } from './cash';
import { BusinessError, type DbLike } from './context';
import { nextNumber } from './sequences';

/** A null endpoint represents the owner's funds outside the shop's boxes. */
export function postTransfer(db: DbLike, input: {
  fromMethodId: number | null; toMethodId: number | null;
  amount: number; rateMicro?: number; notes?: string; userId: number; ownerPin?: string;
}) {
  return db.transaction((tx) => {
    const { fromMethodId, toMethodId, userId, amount, rateMicro } = input;
    const actor = getActiveUser(tx, userId);
    if (fromMethodId === toMethodId) {
      throw new BusinessError('اختر صندوقين مختلفين أو صندوقاً واحداً لحركة المالك', 'transfer.endpoints');
    }
    if ((fromMethodId === null || toMethodId === null) && actor.role !== 'owner') {
      throw new BusinessError('هذه العملية متاحة للمالك فقط', 'auth.forbidden');
    }
    const session = requireOpenSession(tx);
    const [from] = resolvePayments(tx, fromMethodId === null ? [] : [{ methodId: fromMethodId, amount, rateMicro }]);
    const [to] = resolvePayments(tx, toMethodId === null ? [] : [{ methodId: toMethodId, amount, rateMicro }]);
    const payment = (from ?? to)!;
    const approval = authorize(tx, { userId, needed: fxOverrideActions([payment]), ownerPin: input.ownerPin });
    if (from && to && from.currency !== to.currency) {
      throw new BusinessError('يجب أن يكون الصندوقان بنفس العملة', 'transfer.currency');
    }
    // Owner deposit / withdrawal works with every box (cash in any currency, bank, wallets): money the owner puts in
    // or takes out. A withdrawal still needs enough balance in that box (checked below).
    if (from && boxBalance(tx, session.id, from.methodId) < amount) {
      throw new BusinessError('رصيد الصندوق غير كافٍ', 'transfer.insufficient_balance');
    }
    const docType = !from ? 'owner_deposit' : !to ? 'owner_withdrawal' : 'transfer';
    const number = nextNumber(tx, 'transfer');
    const row = {
      number, sessionId: session.id, fromMethodId, toMethodId, ilsAmount: payment.ilsAmount,
      notes: input.notes ?? null, userId,
    };
    const { id } = tx.insert(boxTransfers).values(row).returning({ id: boxTransfers.id }).get();
    const cash = { sessionId: session.id, docType, docId: id, userId };
    if (from) recordCash(tx, { ...cash, direction: 'out', payments: [from] });
    if (to) recordCash(tx, { ...cash, direction: 'in', payments: [to] });
    tx.insert(auditLog).values({
      userId, sessionId: session.id, action: docType, entity: 'box_transfer', entityId: id,
      after: { ...row, currency: payment.currency, foreignAmount: amount, rateMicro: payment.rateMicro },
    }).run();
    if (approval.approvedBy !== null) {
      auditApprovals(tx, { userId, approvedBy: approval.approvedBy, actions: approval.approvedActions, sessionId: session.id, entity: 'box_transfer', entityId: id });
    }
    return { id, number };
  });
}
