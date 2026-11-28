import type { Db } from '../db/client';

/** A database handle or an open transaction — every service accepts either, so services compose inside one transaction. */
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
export type DbLike = Db | Tx;

/** Business error with an Arabic message meant for the cashier/owner. */
export class BusinessError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = 'BusinessError';
  }
}

export function today(): string {
  return toDateString(new Date());
}

/** Local YYYY-MM-DD. */
export function toDateString(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function addDays(date: string, days: number): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  return toDateString(new Date(y, m - 1, d + days));
}
