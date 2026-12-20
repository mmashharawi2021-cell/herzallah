import { useState } from 'react';
import { useAuth } from '@/auth/AuthContext';
import { FeatureTip } from '@/components/NewFeatureHint';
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
  const [tab, setTab] = useState<Tab>('list');

  return (
    <div className="space-y-5">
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
      </div>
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
