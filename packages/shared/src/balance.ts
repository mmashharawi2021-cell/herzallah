import type { Agorot } from './money';

export type PartyKind = 'customer' | 'supplier';

export interface BalanceDescriptor {
  /** Signed absolute amount in agorot (always >= 0). */
  abs: Agorot;
  /** Full Arabic phrase (e.g. «مستحق على العميل», «رصيد لنا عند المورد»). */
  label: string;
  /** Short directional word («عليه» / «له» / «لنا» / «متوازن»). */
  short: string;
  /** Semantic tone for UI badges/colors. */
  tone: 'debt' | 'credit' | 'zero';
}

/**
 * Translates a signed party ledger balance into clear Arabic merchant words:
 *  - customer: >0 owes the shop («مستحق على العميل» / «عليه»), <0 credit in customer's favor («رصيد لصالح العميل» / «له»)
 *  - supplier: >0 shop owes supplier («مستحق للمورد» / «له»), <0 credit in shop's favor («رصيد لنا عند المورد» / «لنا»)
 */
export function balanceWords(partyType: PartyKind, balance: Agorot): BalanceDescriptor {
  if (balance === 0) {
    return { abs: 0, label: 'متوازن', short: 'متوازن', tone: 'zero' };
  }
  if (partyType === 'customer') {
    return balance > 0
      ? { abs: balance, label: 'مستحق على العميل', short: 'عليه', tone: 'debt' }
      : { abs: -balance, label: 'رصيد لصالح العميل', short: 'له', tone: 'credit' };
  }
  return balance > 0
    ? { abs: balance, label: 'مستحق للمورد', short: 'له', tone: 'debt' }
    : { abs: -balance, label: 'رصيد لنا عند المورد', short: 'لنا', tone: 'credit' };
}
