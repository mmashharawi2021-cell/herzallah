import { useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { parseForeign, parseRate, RATE_SCALE, toIls } from '@herzallah/shared';
import { Input } from '@/components/ui/field';
import { api } from '@/lib/api';
import { cn, currencyLabel, shekel } from '@/lib/format';
import type { PaymentMethod } from '@/lib/types';

export interface PaymentLineValue {
  methodId: number;
  amount: number;
  rateMicro?: number;
  reference?: string;
}

/**
 * Mixed payment editor (cash ILS / USD / JOD with exchange rate, wallets with reference).
 * Used by receipt & payment vouchers and purchase invoices. Reports the lines, ILS total and validity.
 */
export function PaymentLines({ onChange, autoFocus }: { onChange: (v: { lines: PaymentLineValue[]; totalIls: number; invalid: boolean }) => void; autoFocus?: boolean }) {
  const methods = useQuery({ queryKey: ['payment-methods'], queryFn: () => api<PaymentMethod[]>('/api/payment-methods') });
  const rates = useQuery({ queryKey: ['exchange-rates'], queryFn: () => api<{ currency: 'USD' | 'JOD'; rateMicro: number }[]>('/api/exchange-rates') });
  const boxes = useMemo(() => (methods.data ?? []).filter((m) => m.kind !== 'credit'), [methods.data]);
  const [amounts, setAmounts] = useState<Record<number, string>>({});
  const [rateText, setRateText] = useState<Record<string, string>>({});
  const [refs, setRefs] = useState<Record<number, string>>({});

  useEffect(() => {
    if (rates.data) setRateText((r) => ({ ...Object.fromEntries(rates.data.map((x) => [x.currency, String(x.rateMicro / RATE_SCALE)])), ...r }));
  }, [rates.data]);

  const rows = boxes.map((b) => {
    const t = (amounts[b.id] ?? '').trim();
    let amount: number | null = 0;
    let ils: number | null = 0;
    let rateMicro: number | undefined;
    try {
      amount = t ? parseForeign(t, b.currency) : 0;
      if (amount < 0) amount = null;
    } catch {
      amount = null;
    }
    if (amount && b.currency !== 'ILS') {
      try {
        rateMicro = parseRate(rateText[b.currency] ?? '');
        ils = toIls(amount, b.currency, rateMicro);
      } catch {
        ils = null;
      }
    } else ils = amount;
    return { b, amount, ils, rateMicro };
  });
  const invalid = rows.some((r) => r.amount === null || r.ils === null);
  const totalIls = rows.reduce((a, r) => a + (r.ils ?? 0), 0);
  const key = JSON.stringify([amounts, rateText, refs]);
  useEffect(() => {
    onChange({
      lines: rows.filter((r) => r.amount).map((r) => ({ methodId: r.b.id, amount: r.amount!, rateMicro: r.rateMicro, reference: refs[r.b.id] || undefined })),
      totalIls, invalid,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, boxes.length]);

  return (
    <div className="space-y-2">
      {rows.map(({ b, ils, amount }, i) => (
        <div key={b.id} className="grid grid-cols-[1.2fr_1fr_1fr_0.8fr] items-center gap-3">
          <div className="font-bold">{b.name} <span className="text-sm font-normal text-muted">{currencyLabel(b.currency)}</span></div>
          <Input data-autofocus={autoFocus && i === 0 ? '' : undefined} className={cn('h-11 text-right num', amount === null && 'border-danger')} dir="ltr" inputMode="decimal" placeholder="0"
            value={amounts[b.id] ?? ''} onChange={(e) => setAmounts((a) => ({ ...a, [b.id]: e.target.value }))} onFocus={(e) => e.currentTarget.select()} />
          {b.currency !== 'ILS' ? (
            <label className="flex items-center gap-2 text-sm text-muted">سعر الصرف
              <Input className="h-11 text-right num" dir="ltr" inputMode="decimal" value={rateText[b.currency] ?? ''} onChange={(e) => setRateText((r) => ({ ...r, [b.currency]: e.target.value }))} />
            </label>
          ) : b.kind === 'electronic' ? (
            <Input className="h-11" placeholder="رقم الحوالة (اختياري)" value={refs[b.id] ?? ''} onChange={(e) => setRefs((r) => ({ ...r, [b.id]: e.target.value }))} />
          ) : <span />}
          <span className="num font-bold">{b.currency !== 'ILS' && ils ? `= ${shekel(ils)}` : ''}</span>
        </div>
      ))}
      <div className="flex items-center justify-between rounded-xl bg-canvas px-4 py-2 text-lg font-bold">
        <span>الإجمالي بالشيكل</span>
        <span className="num text-xl font-extrabold">{shekel(totalIls)}</span>
      </div>
    </div>
  );
}
