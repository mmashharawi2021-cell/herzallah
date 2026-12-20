import { useQuery, useQueryClient } from '@tanstack/react-query';
import { BarChart3, BookOpen, Boxes, Coins, LayoutDashboard, Lock, LogOut, Moon, Package, Receipt, Settings, ShoppingCart, Sparkles, Sun, Truck, Users } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useAuth } from '@/auth/AuthContext';
import { Button } from '@/components/ui/button';
import { api } from '@/lib/api';
import { cn, todayText, weekday } from '@/lib/format';
import type { SessionState, ShopInfo } from '@/lib/types';
import { CloseDayDialog } from './SessionGate';
import { HeaderNav } from './HeaderNav';
import { AboutDialog } from '@/components/AboutDialog';
import { QuickStartGuideModal } from '@/components/QuickStartGuideModal';
import { WhatsNewDialog } from '@/components/WhatsNewDialog';
import { SETTINGS_TAB_KEY, SyncStatusIndicator } from '@/components/SyncStatusIndicator';
import { ZoomMenuButton } from '@/components/ZoomControl';
import { fetchShop } from '@/lib/shop';
import { useAppVersion } from '@/lib/version';
import { CURRENT_WHATS_NEW_VERSION, hasSeenWhatsNew } from '@/lib/whats-new';

const NAV = [
  { key: 'dashboard', label: 'لوحة التحكم', icon: LayoutDashboard, ready: true },
  { key: 'pos', label: 'نقطة البيع', icon: ShoppingCart, ready: true },
  { key: 'sales', label: 'المبيعات', icon: Receipt, ready: true },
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
  const shop = useQuery({ queryKey: ['shop'], queryFn: fetchShop });
  const session = useQuery({ queryKey: ['session'], queryFn: () => api<SessionState>('/api/session') });
  const [closing, setClosing] = useState(false);
  const [about, setAbout] = useState(false);
  const [guide, setGuide] = useState(false);
  const [whatsNew, setWhatsNew] = useState(() => !!user && !hasSeenWhatsNew(user.id, CURRENT_WHATS_NEW_VERSION));
  useEffect(() => {
    if (user && !hasSeenWhatsNew(user.id, CURRENT_WHATS_NEW_VERSION)) setWhatsNew(true);
  }, [user?.id]);
  // --header-h: the sticky header's live height, so in-page sticky bars (e.g. the purchase add-item row) sit right under it
  const headerRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const el = headerRef.current;
    if (!el) return;
    const set = () => document.documentElement.style.setProperty('--header-h', `${Math.round(el.getBoundingClientRect().height)}px`);
    set();
    const ro = new ResizeObserver(set);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const navItems = NAV.filter((n) => !('ownerOnly' in n) || user?.role === 'owner');

  return (
    <div className="min-h-screen">
      <header ref={headerRef} className="sticky top-0 z-30 flex items-center gap-2 bg-bar px-3 py-2 text-white shadow-md">
        <div className="me-1 flex min-w-0 max-w-[14rem] shrink-0 items-center gap-2">
          <span className="text-2xl">🧼</span>
          <div className="min-w-0 leading-tight">
            <div className="truncate text-lg font-extrabold" title={shop.data?.shop?.name ?? 'حرز الله'}>{shop.data?.shop?.name ?? 'حرز الله'}</div>
            <div className="hidden text-sm text-white/75 2xl:block">{shop.data?.shop?.subtitle ?? 'عالم النظافة'}</div>
          </div>
        </div>
        {/* tabs take the remaining width; whatever does not fit goes to «المزيد» (never clipped, never scrolled) */}
        <HeaderNav items={navItems} active={screen} onNavigate={onNavigate} />
        <div className="flex shrink-0 items-center gap-0.5">
          {/* date: from 1280 px; the weekday from 1536 px (always in the tooltip) */}
          <span className="hidden whitespace-nowrap px-1 text-base font-semibold text-white/90 xl:inline" title={`${weekday()} ${todayText()}`}>
            <span className="hidden 2xl:inline">{weekday()} </span><span className="num">{todayText()}</span>
          </span>
          <ZoomMenuButton />
          <SyncStatusIndicator isOwner={user?.role === 'owner'} onOpenRestore={() => {
            try { sessionStorage.setItem(SETTINGS_TAB_KEY, 'backup'); } catch { /* storage unavailable */ }
            onNavigate('settings');
          }} />
          <span className="max-w-[9rem] truncate whitespace-nowrap rounded-lg bg-white/10 px-2.5 py-1.5 text-base font-bold" title={user?.name}>👤 {user?.name}</span>
          <Button variant="nav" size="icon" className="relative w-10" onClick={() => setWhatsNew(true)} title="ما الجديد في هذا الإصدار" aria-label="ما الجديد في هذا الإصدار">
            <Sparkles className="size-5 text-amber-300" />
            {user && !hasSeenWhatsNew(user.id, CURRENT_WHATS_NEW_VERSION) && (
              <span className="absolute end-1.5 top-1.5 size-2 rounded-full bg-amber-400" />
            )}
          </Button>
          <Button variant="nav" size="icon" className="w-10" onClick={() => setGuide(true)} title="دليل الاستخدام السريع" aria-label="دليل الاستخدام السريع">
            <BookOpen className="size-5" />
          </Button>
          {session.data?.session && (
            <Button variant="nav" onClick={() => setClosing(true)} title="إغلاق اليوم مع عدّ الصندوق" aria-label="إغلاق اليوم" className="px-2.5 min-[1800px]:px-4">
              <Lock className="size-5" /> <span className="hidden min-[1800px]:inline">إغلاق اليوم</span>
            </Button>
          )}
          <Button variant="nav" size="icon" className="w-10" onClick={onToggleTheme} aria-label="تبديل الوضع الليلي">
            {theme === 'dark' ? <Sun className="size-5" /> : <Moon className="size-5" />}
          </Button>
          <Button variant="nav" size="icon" className="w-10" onClick={() => void logout()} aria-label="تسجيل الخروج" title="تسجيل الخروج">
            <LogOut className="size-5 -scale-x-100" />
          </Button>
        </div>
      </header>
      <main className="mx-auto max-w-[1600px] p-5">{children}</main>
      <footer className="mx-auto flex max-w-[1600px] items-center justify-end gap-4 px-5 pb-4">
        <button onClick={() => setWhatsNew(true)} className="text-sm font-bold text-primary hover:underline">ما الجديد ✨</button>
        <span className="text-muted">·</span>
        <button onClick={() => setGuide(true)} className="text-sm font-bold text-primary hover:underline">دليل الاستخدام السريع</button>
        <span className="text-muted">·</span>
        <button onClick={() => setAbout(true)} className="text-sm font-bold text-muted hover:text-primary hover:underline">حول النظام والدعم الفني · v{version}</button>
      </footer>
      <AboutDialog open={about} onClose={() => setAbout(false)} onOpenGuide={() => setGuide(true)} />
      <QuickStartGuideModal open={guide} onClose={() => setGuide(false)} onNavigate={onNavigate} />
      {user && (
        <WhatsNewDialog open={whatsNew} userId={user.id} role={user.role} onNavigate={onNavigate} onClose={() => setWhatsNew(false)} />
      )}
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
