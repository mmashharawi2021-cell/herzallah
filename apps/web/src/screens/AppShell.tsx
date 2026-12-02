import { useQuery, useQueryClient } from '@tanstack/react-query';
import { BarChart3, BookOpen, Boxes, Coins, LayoutDashboard, Lock, LogOut, Moon, Package, Settings, ShoppingCart, Sun, Truck, Users } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useAuth } from '@/auth/AuthContext';
import { Button } from '@/components/ui/button';
import { api } from '@/lib/api';
import { cn, todayText, weekday } from '@/lib/format';
import type { SessionState, ShopInfo } from '@/lib/types';
import { CloseDayDialog } from './SessionGate';
import { AboutDialog } from '@/components/AboutDialog';
import { QuickStartGuideModal } from '@/components/QuickStartGuideModal';
import { SETTINGS_TAB_KEY, SyncStatusIndicator } from '@/components/SyncStatusIndicator';
import { useAppVersion } from '@/lib/version';

const NAV = [
  { key: 'dashboard', label: 'لوحة التحكم', icon: LayoutDashboard, ready: true },
  { key: 'pos', label: 'نقطة البيع', icon: ShoppingCart, ready: true },
  { key: 'products', label: 'الأصناف', icon: Package, ready: true },
  { key: 'purchases', label: 'المشتريات', icon: Boxes, ready: true, ownerOnly: true },
  { key: 'customers', label: 'العملاء', icon: Users, ready: true },
  { key: 'suppliers', label: 'الموردين', icon: Truck, ready: true, ownerOnly: true },
  { key: 'cash', label: 'الصندوق', icon: Coins, ready: true },
  { key: 'reports', label: 'التقارير', icon: BarChart3, ready: true },
  { key: 'settings', label: 'الإعدادات', icon: Settings, ready: true, ownerOnly: true },
] as const;

export type ScreenKey = (typeof NAV)[number]['key'];

export function AppShell({ children, theme, onToggleTheme, screen, onNavigate }: { children: ReactNode; theme: 'light' | 'dark'; onToggleTheme: () => void; screen: ScreenKey; onNavigate: (s: ScreenKey) => void }) {
  const version = useAppVersion();
  const { user, logout } = useAuth();
  const qc = useQueryClient();
  const shop = useQuery({ queryKey: ['shop'], queryFn: () => api<ShopInfo>('/api/shop') });
  const session = useQuery({ queryKey: ['session'], queryFn: () => api<SessionState>('/api/session') });
  const [closing, setClosing] = useState(false);
  const [about, setAbout] = useState(false);
  const [guide, setGuide] = useState(false);

  return (
    <div className="min-h-screen">
      <header className="sticky top-0 z-30 flex items-center gap-2 bg-bar px-3 py-2 text-white shadow-md">
        <div className="me-2 flex shrink-0 items-center gap-2">
          <span className="text-2xl">🧼</span>
          <div className="leading-tight">
            <div className="text-lg font-extrabold">{shop.data?.shop?.name ?? 'حرز الله'}</div>
            <div className="hidden text-sm text-white/75 2xl:block">{shop.data?.shop?.subtitle ?? 'عالم النظافة'}</div>
          </div>
        </div>
        <nav className="flex min-w-0 gap-0.5 overflow-x-auto [scrollbar-width:none]">
          {NAV.filter((n) => !('ownerOnly' in n) || user?.role === 'owner').map((n) => (
            <button
              key={n.key}
              disabled={!n.ready}
              onClick={() => onNavigate(n.key)}
              aria-current={n.key === screen ? 'page' : undefined}
              title={n.ready ? undefined : 'قريباً'}
              className={cn(
                'flex shrink-0 items-center gap-1.5 rounded-lg px-2 py-2 text-[15px] font-bold 2xl:px-3 2xl:text-base',
                n.key === screen ? 'bg-white text-bar' : 'text-white/90 hover:bg-white/10',
                !n.ready && 'cursor-not-allowed opacity-50',
              )}
            >
              <n.icon className="size-[18px]" />
              {n.label}
            </button>
          ))}
        </nav>
        <div className="ms-auto flex shrink-0 items-center gap-1">
          <span className="hidden text-base font-semibold text-white/90 2xl:inline">
            {weekday()} <span className="num">{todayText()}</span>
          </span>
          <SyncStatusIndicator isOwner={user?.role === 'owner'} onOpenRestore={() => {
            try { sessionStorage.setItem(SETTINGS_TAB_KEY, 'backup'); } catch { /* storage unavailable */ }
            onNavigate('settings');
          }} />
          <span className="rounded-lg bg-white/10 px-3 py-1.5 text-base font-bold">👤 {user?.name}</span>
          <Button variant="nav" onClick={() => setGuide(true)} title="دليل الاستخدام السريع">
            <BookOpen className="size-5" /> <span className="hidden xl:inline">دليل الاستخدام</span>
          </Button>
          {session.data?.session && (
            <Button variant="nav" onClick={() => setClosing(true)} title="إغلاق اليوم مع عدّ الصندوق">
              <Lock className="size-5" /> <span className="hidden xl:inline">إغلاق اليوم</span>
            </Button>
          )}
          <Button variant="nav" size="icon" onClick={onToggleTheme} aria-label="تبديل الوضع الليلي">
            {theme === 'dark' ? <Sun className="size-5" /> : <Moon className="size-5" />}
          </Button>
          <Button variant="nav" size="icon" onClick={() => void logout()} aria-label="تسجيل الخروج" title="تسجيل الخروج">
            <LogOut className="size-5 -scale-x-100" />
          </Button>
        </div>
      </header>
      <main className="mx-auto max-w-[1600px] p-5">{children}</main>
      <footer className="mx-auto flex max-w-[1600px] items-center justify-end gap-4 px-5 pb-4">
        <button onClick={() => setGuide(true)} className="text-sm font-bold text-primary hover:underline">دليل الاستخدام السريع</button>
        <span className="text-muted">·</span>
        <button onClick={() => setAbout(true)} className="text-sm font-bold text-muted hover:text-primary hover:underline">حول النظام والدعم الفني · v{version}</button>
      </footer>
      <AboutDialog open={about} onClose={() => setAbout(false)} onOpenGuide={() => setGuide(true)} />
      <QuickStartGuideModal open={guide} onClose={() => setGuide(false)} />
      {closing && session.data?.session && (
        <CloseDayDialog
          state={session.data}
          onCancel={() => setClosing(false)}
          onDone={() => {
            setClosing(false);
            void qc.invalidateQueries();
          }}
        />
      )}
    </div>
  );
}
