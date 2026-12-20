import { balanceWords, type Agorot, type PartyKind } from '@herzallah/shared';
import { cn, shekel } from '@/lib/format';

/** Displays a party balance with clear Arabic directional wording («مستحق على العميل», «رصيد لنا عند المورد», etc.). */
export function BalanceText({
  partyType,
  balance,
  short = false,
  className,
}: {
  partyType: PartyKind;
  balance: Agorot;
  short?: boolean;
  className?: string;
}) {
  const desc = balanceWords(partyType, balance);
  const toneClass =
    desc.tone === 'debt' ? 'text-danger' : desc.tone === 'credit' ? 'text-primary' : 'text-muted';
  if (desc.abs === 0) {
    return <span className={cn('font-bold text-muted', className)}>0.00 ₪ (متوازن)</span>;
  }
  return (
    <span className={cn('inline-flex items-baseline gap-1.5 font-bold', toneClass, className)}>
      <span className="num">{shekel(desc.abs)}</span>
      <span className="text-sm font-semibold">({short ? desc.short : desc.label})</span>
    </span>
  );
}
