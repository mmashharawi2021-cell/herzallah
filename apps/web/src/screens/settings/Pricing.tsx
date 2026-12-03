import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Percent, Save } from 'lucide-react';
import { useEffect, useState } from 'react';
import { formatShekel, parseShekel, type PricingMargins } from '@herzallah/shared';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { ErrorText, Field, Input } from '@/components/ui/field';
import { api, ApiError } from '@/lib/api';
import { TIER_LABELS } from '@/lib/format';

const FIELDS: { key: keyof PricingMargins; label: () => string }[] = [
  { key: 'retailBp', label: () => `ربح ${TIER_LABELS.retail} %` },
  { key: 'wholesaleBp', label: () => `ربح ${TIER_LABELS.wholesale} %` },
  { key: 'superWholesaleBp', label: () => `ربح ${TIER_LABELS.super_wholesale} %` },
];
// basis points ↔ "25" / "12.5": the same exact two-decimal parser as money, no floats
const toText = (bp: number) => formatShekel(bp).replace(/,/g, '').replace(/\.00$/, '');
const toBp = (t: string) => { try { const v = parseShekel(t.trim() || '0'); return v >= 0 ? v : null; } catch { return null; } };

/** «نسب الربح الافتراضية»: used by the product form to suggest selling prices from the purchase cost. */
export function PricingSection() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['pricing-settings'], queryFn: () => api<PricingMargins>('/api/settings/pricing') });
  const [values, setValues] = useState<Record<keyof PricingMargins, string>>({ retailBp: '', wholesaleBp: '', superWholesaleBp: '' });
  const [message, setMessage] = useState<string>();
  useEffect(() => {
    if (q.data) setValues({ retailBp: toText(q.data.retailBp), wholesaleBp: toText(q.data.wholesaleBp), superWholesaleBp: toText(q.data.superWholesaleBp) });
  }, [q.data]);
  const save = useMutation({
    mutationFn: () => {
      const body = Object.fromEntries(FIELDS.map((f) => [f.key, toBp(values[f.key])])) as Record<keyof PricingMargins, number | null>;
      if (Object.values(body).some((v) => v === null)) throw new Error('نسبة الربح رقم موجب بخانتين عشريتين كحد أقصى');
      return api<PricingMargins>('/api/settings/pricing', { method: 'PUT', body });
    },
    onSuccess: (data) => { qc.setQueryData(['pricing-settings'], data); setMessage('تم حفظ نسب الربح'); },
  });
  const error = save.error instanceof ApiError || save.error instanceof Error ? save.error.message : undefined;

  return (
    <Card className="p-5">
      <h2 className="mb-2 flex items-center gap-2 text-xl font-extrabold text-primary"><Percent className="size-6" aria-hidden /> نسب الربح الافتراضية</h2>
      <p className="mb-4 text-muted">عند إضافة صنف جديد وكتابة سعر الشراء، تُقترح أسعار البيع تلقائياً بهذه النسب. يمكن تعديل أي سعر يدوياً قبل الحفظ.</p>
      <div className="grid gap-3 sm:grid-cols-3" onKeyDown={(e) => { if (e.key === 'Enter') e.preventDefault(); }}>
        {FIELDS.map((f) => (
          <Field key={f.key} label={f.label()}>
            <Input dir="ltr" inputMode="decimal" className="text-right num" value={values[f.key]}
              onChange={(e) => { setMessage(undefined); setValues((v) => ({ ...v, [f.key]: e.target.value })); }} />
          </Field>
        ))}
      </div>
      <div className="mt-3 flex items-center gap-3">
        <Button variant="pay" disabled={save.isPending || !q.data} onClick={() => save.mutate()}><Save className="size-5" /> حفظ النسب</Button>
        {message && <span role="status" className="font-bold text-pay">{message}</span>}
      </div>
      <div className="mt-2"><ErrorText>{error}</ErrorText></div>
    </Card>
  );
}
