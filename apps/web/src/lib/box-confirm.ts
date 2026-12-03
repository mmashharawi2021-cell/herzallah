import { ApiError } from './api';

type Confirm = (r: { title: string; message?: string; confirmLabel?: string; danger?: boolean }) => Promise<boolean>;

/**
 * Money leaving a box that does not hold it: the server refuses an owner with `cash.box_short` until confirmed
 * (a cashier gets the owner-PIN window instead). Asks, then resends once with `allowNegativeBox`.
 * Resolves null when the owner declines.
 */
export async function withBoxConfirm<T>(confirm: Confirm, run: (allowNegativeBox?: true) => Promise<T>): Promise<T | null> {
  try {
    return await run();
  } catch (e) {
    if (!(e instanceof ApiError) || e.code !== 'cash.box_short') throw e;
    const ok = await confirm({ title: 'رصيد الصندوق غير كافٍ', message: `${e.message} هل تريد المتابعة رغم ذلك؟`, confirmLabel: 'متابعة رغم ذلك', danger: true });
    return ok ? run(true) : null;
  }
}
