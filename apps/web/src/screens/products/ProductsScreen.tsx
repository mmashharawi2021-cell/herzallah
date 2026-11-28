import { useState } from 'react';
import { useAuth } from '@/auth/AuthContext';
import { Tabs } from '@/components/ui/controls';
import { CategoriesPanel, CountPanel, DamagePanel, ExcelPanel } from './InventoryPanels';
import { ProductsList } from './ProductsList';

type Tab = 'list' | 'categories' | 'damage' | 'count' | 'excel';

/** Products & inventory. The cashier only browses the list (without costs); everything else is owner-only. */
export function ProductsScreen() {
  const { user } = useAuth();
  const isOwner = user?.role === 'owner';
  const [tab, setTab] = useState<Tab>('list');

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-4">
        <h1 className="text-3xl font-extrabold text-primary">الأصناف والمخزون</h1>
        {isOwner && (
          <Tabs<Tab>
            value={tab}
            onChange={setTab}
            items={[
              { key: 'list', label: 'الأصناف' },
              { key: 'categories', label: 'التصنيفات' },
              { key: 'damage', label: 'تسجيل تلف' },
              { key: 'count', label: 'الجرد' },
              { key: 'excel', label: 'استيراد / تصدير Excel' },
            ]}
          />
        )}
      </div>
      {(tab === 'list' || !isOwner) && <ProductsList />}
      {isOwner && tab === 'categories' && <CategoriesPanel />}
      {isOwner && tab === 'damage' && <DamagePanel />}
      {isOwner && tab === 'count' && <CountPanel />}
      {isOwner && tab === 'excel' && <ExcelPanel />}
    </div>
  );
}
