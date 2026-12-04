import { lazy, Suspense, useState } from 'react';
import { useAuth } from '@/auth/AuthContext';
import { useTheme } from '@/lib/theme';
import { AppShell, type ScreenKey } from '@/screens/AppShell';
import { DashboardScreen } from '@/screens/DashboardScreen';
import { LoginScreen } from '@/screens/LoginScreen';
import { PosScreen } from '@/screens/pos/PosScreen';
import { SessionGate } from '@/screens/SessionGate';

// Lazy-loaded heavy secondary screens for fast initial bundle & code-splitting
const PartiesScreen = lazy(() => import('@/screens/parties/PartiesScreen').then((m) => ({ default: m.PartiesScreen })));
const PurchasesScreen = lazy(() => import('@/screens/purchases/PurchasesScreen').then((m) => ({ default: m.PurchasesScreen })));
const CashScreen = lazy(() => import('@/screens/cash/CashScreen').then((m) => ({ default: m.CashScreen })));
const ProductsScreen = lazy(() => import('@/screens/products/ProductsScreen').then((m) => ({ default: m.ProductsScreen })));
const ReportsScreen = lazy(() => import('@/screens/reports/ReportsScreen').then((m) => ({ default: m.ReportsScreen })));
const SalesScreen = lazy(() => import('@/screens/sales/SalesScreen').then((m) => ({ default: m.SalesScreen })));
const SettingsScreen = lazy(() => import('@/screens/settings/SettingsScreen').then((m) => ({ default: m.SettingsScreen })));

function ScreenFallback() {
  return (
    <div className="space-y-4 animate-pulse p-2">
      <div className="h-10 w-48 rounded-xl bg-slate-200 dark:bg-slate-800" />
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        <div className="h-32 rounded-2xl bg-slate-100 dark:bg-slate-800/60" />
        <div className="h-32 rounded-2xl bg-slate-100 dark:bg-slate-800/60" />
        <div className="h-32 rounded-2xl bg-slate-100 dark:bg-slate-800/60" />
      </div>
      <div className="h-80 rounded-2xl bg-slate-100 dark:bg-slate-800/60" />
    </div>
  );
}

export function App() {
  const { user, loading } = useAuth();
  const { theme, toggle } = useTheme();
  const [screen, setScreen] = useState<ScreenKey>('dashboard');

  if (loading) return <div className="grid min-h-screen place-items-center text-xl text-muted">جارٍ التحميل…</div>;
  if (!user) return <LoginScreen theme={theme} onToggleTheme={toggle} />;
  return (
    <AppShell theme={theme} onToggleTheme={toggle} screen={screen} onNavigate={setScreen}>
      <SessionGate hideBanner={screen === 'pos'}>
        <Suspense fallback={<ScreenFallback />}>
          {screen === 'dashboard' && <DashboardScreen />}
          {screen === 'pos' && <PosScreen />}
          {screen === 'sales' && <SalesScreen onNavigate={setScreen} />}
          {screen === 'products' && <ProductsScreen />}
          {screen === 'customers' && <PartiesScreen key="customers" kind="customer" />}
          {screen === 'suppliers' && <PartiesScreen key="suppliers" kind="supplier" />}
          {screen === 'purchases' && <PurchasesScreen />}
          {screen === 'cash' && <CashScreen />}
          {screen === 'reports' && <ReportsScreen onNavigate={setScreen} />}
          {screen === 'settings' && <SettingsScreen />}
        </Suspense>
      </SessionGate>
    </AppShell>
  );
}
