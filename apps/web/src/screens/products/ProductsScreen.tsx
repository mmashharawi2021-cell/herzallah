import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useAuth } from '@/auth/AuthContext';
import { useAskDialog } from '@/components/AskDialog';
import { FeatureTip } from '@/components/NewFeatureHint';
import { Button } from '@/components/ui/button';
import { api, ApiError } from '@/lib/api';
import { markFeatureSeen } from '@/lib/whats-new';
import { Tabs } from '@/components/ui/controls';
import { CategoriesPanel, DamagePanel, ExcelPanel } from './InventoryPanels';
import { PricingTab } from './PricingTab';
import { StockCountPanel } from './StockCountPanel';
import { ProductsList } from './ProductsList';

type Tab = 'list' | 'pricing' | 'categories' | 'damage' | 'count' | 'excel';

/** Products & inventory. The cashier browses the list (without costs) and counts stock (approval needs the owner); the rest is owner-only. */
export function ProductsScreen() {
  const { user } = useAuth();
  const isOwner = user?.role === 'owner';
  const qc = useQueryClient();
  const ask = useAskDialog();
  const [tab, setTab] = useState<Tab>('list');
  const [fracMsg, setFracMsg] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);
  const enableAllFractions = useMutation({
    mutationFn: () => api<{ updatedCount: number; skippedCount: number }>('/api/products/enable-fractions-all', { body: { subUnitName: 'جزء', scale: 1000 } }),
    onSuccess: (r) => {
      setFracMsg({
        tone: 'ok',
        text: r.updatedCount > 0
          ? `تم تفعيل البيع بالكسور (0.5 / 0.25 وغيرها) لـ ${r.updatedCount} صنف بنجاح، وكل صنف جديد سيقبل الكسور تلقائياً.`
          : 'البيع بالكسور مفعّل بالفعل لجميع الأصناف.',
      });
      void qc.invalidateQueries();
    },
    onError: (e) => setFracMsg({ tone: 'err', text: e instanceof ApiError ? e.message : 'تعذر تفعيل الكسور لجميع الأصناف' }),
  });
  const handleEnableAllFractions = async () => {
    const ok = await ask.confirm({
      title: 'تفعيل البيع بالكسور لجميع الأصناف',
      message: 'سيتم تفعيل البيع بالكسور (مثل 0.5 و0.25 و0.75) على كافة الأصناف الحالية وكل صنف جديد مستقبلاً، دون تغيير قيمة المخزون أو متوسط التكلفة أو الكشوفات السابقة.',
      confirmLabel: 'تفعيل للجميع',
    });
    if (ok) enableAllFractions.mutate();
  };

  return (
    <div className="space-y-5">
      {ask.dialog}
      <div className="flex flex-wrap items-center gap-4">
        <h1 className="text-3xl font-extrabold text-primary">الأصناف والمخزون</h1>
        <Tabs<Tab>
          value={tab}
          onChange={(t) => { setTab(t); if (t === 'pricing' && user) markFeatureSeen(user.id, 'v160.pricing_tab'); }}
          items={isOwner ? [
            { key: 'list', label: 'الأصناف' },
            { key: 'pricing', label: 'تسعير الأصناف' },
            { key: 'categories', label: 'التصنيفات' },
            { key: 'damage', label: 'تسجيل تلف' },
            { key: 'count', label: 'الجرد' },
            { key: 'excel', label: 'استيراد / تصدير Excel' },
          ] : [
            { key: 'list', label: 'الأصناف' },
            { key: 'count', label: 'الجرد' },
          ]}
        />
        {isOwner && (
          <Button variant="outline" className="ms-auto" disabled={enableAllFractions.isPending} onClick={() => void handleEnableAllFractions()}>
            {enableAllFractions.isPending ? 'جارٍ التفعيل…' : 'تفعيل الكسور لجميع الأصناف (0.5 / 0.25)'}
          </Button>
        )}
      </div>
      {fracMsg && (
        <div className={`rounded-xl px-4 py-2.5 text-base font-bold ${fracMsg.tone === 'ok' ? 'bg-primary/10 text-primary' : 'bg-danger/10 text-danger'}`}>
          {fracMsg.text}
        </div>
      )}
      {isOwner && (
        <FeatureTip
          featureId="v160.pricing_tab"
          title="جديد في الأصناف"
          message="أضيف تبويب «تسعير الأصناف» للتعديل السريع لأسعار عدة أصناف معاً، وزر «تفعيل البيع بالكسور» وعرض «آخر سعر من كل مورد» داخل بطاقة الصنف."
        />
      )}
      {tab === 'list' && <ProductsList />}
      {isOwner && tab === 'pricing' && <PricingTab />}
      {isOwner && tab === 'categories' && <CategoriesPanel />}
      {isOwner && tab === 'damage' && <DamagePanel />}
      {tab === 'count' && <StockCountPanel />}
      {isOwner && tab === 'excel' && <ExcelPanel />}
    </div>
  );
}
