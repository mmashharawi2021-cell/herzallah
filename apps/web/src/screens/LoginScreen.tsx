import { useQuery } from '@tanstack/react-query';
import { ArrowRight, Crown, Moon, ShoppingCart, Sun } from 'lucide-react';
import { useState } from 'react';
import { useAuth } from '@/auth/AuthContext';
import { PinPad } from '@/components/PinPad';
import { Button } from '@/components/ui/button';
import { ErrorText } from '@/components/ui/field';
import { api, ApiError } from '@/lib/api';
import { todayText, weekday } from '@/lib/format';
import type { ShopInfo, User } from '@/lib/types';
import { AboutDialog } from '@/components/AboutDialog';
import { useAppVersion } from '@/lib/version';

/** Quick login: pick your name, type your PIN. */
export function LoginScreen({ theme, onToggleTheme }: { theme: 'light' | 'dark'; onToggleTheme: () => void }) {
  const version = useAppVersion();
  const { login } = useAuth();
  const users = useQuery({ queryKey: ['users'], queryFn: () => api<User[]>('/api/auth/users') });
  const shop = useQuery({ queryKey: ['shop'], queryFn: () => api<ShopInfo>('/api/shop') });
  const [selected, setSelected] = useState<User | null>(null);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [about, setAbout] = useState(false);

  const submit = async (pin: string) => {
    if (!selected) return;
    setBusy(true);
    setError(undefined);
    try {
      await login(selected.id, pin);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'تعذر تسجيل الدخول');
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="relative grid min-h-screen place-items-center bg-canvas p-6">
      <Button variant="outline" size="icon" className="absolute end-6 top-6" onClick={onToggleTheme} aria-label="تبديل الوضع الليلي">
        {theme === 'dark' ? <Sun className="size-6" /> : <Moon className="size-6" />}
      </Button>

      <div className="w-full max-w-xl rounded-3xl border border-border bg-surface p-8 shadow-xl">
        <header className="mb-8 text-center">
          <div className="mx-auto mb-3 grid size-16 place-items-center rounded-2xl bg-bar text-3xl">🧼</div>
          <h1 className="text-4xl font-extrabold text-primary">{shop.data?.shop?.name ?? 'حرز الله'}</h1>
          <p className="mt-1 text-xl font-bold text-muted">{shop.data?.shop?.subtitle ?? 'عالم النظافة'}</p>
          <p className="mt-3 text-base text-muted">
            {weekday()} · <span className="num">{todayText()}</span>
          </p>
        </header>

        {users.isError && <ErrorText>تعذر الاتصال بالخادم المحلي. تأكد من تشغيل البرنامج.</ErrorText>}

        {!selected ? (
          <>
            <h2 className="mb-4 text-center text-xl font-bold">من يستخدم البرنامج؟</h2>
            <div className="grid grid-cols-2 gap-4">
              {users.data?.map((u) => (
                <button
                  key={u.id}
                  onClick={() => setSelected(u)}
                  className="flex flex-col items-center gap-2 rounded-2xl border-2 border-border bg-surface p-6 text-xl font-extrabold transition hover:border-primary hover:text-primary focus-visible:border-primary focus-visible:outline-none"
                >
                  {u.role === 'owner' ? <Crown className="size-10 text-primary" /> : <ShoppingCart className="size-10 text-primary" />}
                  {u.name}
                  <span className="text-base font-semibold text-muted">{u.role === 'owner' ? 'كل الصلاحيات' : 'البيع والصندوق'}</span>
                </button>
              ))}
            </div>
          </>
        ) : (
          <>
            <div className="mb-5 flex items-center justify-center gap-3">
              <Button variant="ghost" size="icon" onClick={() => { setSelected(null); setError(undefined); }} aria-label="رجوع">
                <ArrowRight className="size-6" />
              </Button>
              <h2 className="text-2xl font-extrabold">{selected.name}</h2>
            </div>
            <p className="mb-4 text-center text-lg text-muted">أدخل رمز الدخول (PIN)</p>
            <div className="mb-4"><ErrorText>{error}</ErrorText></div>
            <PinPad onSubmit={submit} busy={busy} />
          </>
        )}
      </div>
      <button onClick={() => setAbout(true)} className="absolute bottom-5 text-sm font-bold text-muted underline-offset-4 hover:text-primary hover:underline">حول النظام والدعم الفني · v{version}</button>
      <AboutDialog open={about} onClose={() => setAbout(false)} />
    </main>
  );
}
