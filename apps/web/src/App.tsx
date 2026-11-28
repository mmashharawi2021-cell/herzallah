import { useAuth } from '@/auth/AuthContext';
import { useTheme } from '@/lib/theme';
import { AppShell } from '@/screens/AppShell';
import { DashboardScreen } from '@/screens/DashboardScreen';
import { LoginScreen } from '@/screens/LoginScreen';
import { SessionGate } from '@/screens/SessionGate';

export function App() {
  const { user, loading } = useAuth();
  const { theme, toggle } = useTheme();

  if (loading) return <div className="grid min-h-screen place-items-center text-xl text-muted">جارٍ التحميل…</div>;
  if (!user) return <LoginScreen theme={theme} onToggleTheme={toggle} />;
  return (
    <AppShell theme={theme} onToggleTheme={toggle}>
      <SessionGate>
        <DashboardScreen />
      </SessionGate>
    </AppShell>
  );
}
