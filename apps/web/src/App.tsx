import { useState } from 'react';
import { useAuth } from '@/auth/AuthContext';
import { useTheme } from '@/lib/theme';
import { AppShell, type ScreenKey } from '@/screens/AppShell';
import { DashboardScreen } from '@/screens/DashboardScreen';
import { LoginScreen } from '@/screens/LoginScreen';
import { PartiesScreen } from '@/screens/parties/PartiesScreen';
import { PosScreen } from '@/screens/pos/PosScreen';
import { PurchasesScreen } from '@/screens/purchases/PurchasesScreen';
import { CashScreen } from '@/screens/cash/CashScreen';
import { ProductsScreen } from '@/screens/products/ProductsScreen';
import { SessionGate } from '@/screens/SessionGate';
import { ReportsScreen } from '@/screens/reports/ReportsScreen';
import { SettingsScreen } from '@/screens/settings/SettingsScreen';

export function App() {
  const { user, loading } = useAuth();
  const { theme, toggle } = useTheme();
  const [screen, setScreen] = useState<ScreenKey>('dashboard');

  if (loading) return <div className="grid min-h-screen place-items-center text-xl text-muted">جارٍ التحميل…</div>;
  if (!user) return <LoginScreen theme={theme} onToggleTheme={toggle} />;
  return (
    <AppShell theme={theme} onToggleTheme={toggle} screen={screen} onNavigate={setScreen}>
      <SessionGate>
        {screen === 'dashboard' && <DashboardScreen />}
        {screen === 'pos' && <PosScreen />}
        {screen === 'products' && <ProductsScreen />}
        {screen === 'customers' && <PartiesScreen key="customers" kind="customer" />}
        {screen === 'suppliers' && <PartiesScreen key="suppliers" kind="supplier" />}
        {screen === 'purchases' && <PurchasesScreen />}
        {screen === 'cash' && <CashScreen />}
        {screen === 'reports' && <ReportsScreen onNavigate={setScreen} />}
        {screen === 'settings' && <SettingsScreen />}
      </SessionGate>
    </AppShell>
  );
}
