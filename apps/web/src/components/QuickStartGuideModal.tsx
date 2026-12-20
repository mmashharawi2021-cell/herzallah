import { useState } from 'react';
import {
  ArrowLeft,
  BookOpen,
  Boxes,
  Coins,
  CreditCard,
  Database,
  FileText,
  HelpCircle,
  Keyboard,
  Package,
  RefreshCw,
  ShieldCheck,
  ShoppingCart,
  Sparkles,
  Zap,
} from 'lucide-react';
import { useAuth } from '@/auth/AuthContext';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/controls';
import { Dialog } from '@/components/ui/dialog';
import { TIER_LABELS } from '@/lib/format';
import { useAppVersion } from '@/lib/version';
import { WHATS_NEW_RELEASES, markFeatureSeen, visibleFeaturesForRole } from '@/lib/whats-new';
import type { ScreenKey } from '@/screens/AppShell';

type GuideTab = 'whatsnew' | 'pos' | 'purchases' | 'cash' | 'backup';

const TABS: { id: GuideTab; title: string; icon: typeof ShoppingCart }[] = [
  { id: 'whatsnew', title: '✨ ما الجديد', icon: Sparkles },
  { id: 'pos', title: '1. نقطة البيع والبيع السريع والباركود', icon: ShoppingCart },
  { id: 'purchases', title: '2. المشتريات والبونص وتنبيهات النواقص', icon: Boxes },
  { id: 'cash', title: '3. الصندوق والديون وسندات القبض والصرف', icon: Coins },
  { id: 'backup', title: '4. النسخ الاحتياطي والتحديثات التلقائية', icon: ShieldCheck },
];

export function QuickStartGuideModal({ open, onClose, onNavigate }: { open: boolean; onClose: () => void; onNavigate?: (s: ScreenKey) => void }) {
  const version = useAppVersion();
  const { user } = useAuth();
  const [tab, setTab] = useState<GuideTab>('whatsnew');

  return (
    <Dialog
      open={open}
      onOpenChange={(v) => !v && onClose()}
      title={
        <div className="flex items-center gap-2">
          <BookOpen className="size-6 text-primary" />
          <span>دليل الاستخدام السريع للنظام</span>
          <span className="rounded-full bg-primary/10 px-2.5 py-0.5 text-xs font-bold text-primary">v{version}</span>
        </div>
      }
      className="w-[min(900px,calc(100vw-32px))]"
    >
      <div className="space-y-4">
        {/* Navigation Tabs */}
        <div className="flex flex-wrap gap-1.5 border-b border-border pb-2">
          {TABS.map((t) => (
            <button
              key={t.id}
              onClick={() => setTab(t.id)}
              className={`flex items-center gap-2 rounded-xl px-3 py-2 text-sm font-extrabold transition-all ${
                tab === t.id ? 'bg-primary text-white shadow-sm' : 'bg-surface text-muted hover:bg-canvas hover:text-ink'
              }`}
            >
              <t.icon className="size-4" />
              <span>{t.title}</span>
            </button>
          ))}
        </div>

        {/* Tab 0: What's New */}
        {tab === 'whatsnew' && (
          <div className="space-y-4 text-sm leading-relaxed text-ink">
            {WHATS_NEW_RELEASES.map((rel) => {
              const items = visibleFeaturesForRole(rel.features, user?.role ?? 'cashier');
              return (
                <div key={rel.version} className="space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-primary/20 bg-primary/5 px-4 py-2.5">
                    <div className="font-extrabold text-primary">{rel.headline}</div>
                    <div className="flex items-center gap-2">
                      <Badge tone="primary">v{rel.version}</Badge>
                      <span className="num text-xs text-muted">{rel.date}</span>
                    </div>
                  </div>
                  <div className="grid gap-3 sm:grid-cols-2">
                    {items.map((f) => (
                      <div key={f.id} className="flex flex-col justify-between rounded-xl border border-border bg-surface p-3.5">
                        <div className="space-y-1.5">
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-extrabold text-primary">{f.title}</span>
                            <Badge tone="muted">{f.tag}</Badge>
                          </div>
                          <p className="text-xs text-muted">{f.summary}</p>
                          <div className="rounded-lg bg-canvas px-2.5 py-1.5 text-xs font-bold text-ink">{f.example}</div>
                        </div>
                        {onNavigate && (
                          <div className="mt-2.5 flex justify-end">
                            <Button size="md" variant="outline" onClick={() => { if (user) markFeatureSeen(user.id, f.id); onClose(); onNavigate(f.screen); }}>
                              {f.screenLabel} <ArrowLeft className="size-4" />
                            </Button>
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {/* Tab 1: POS & Quick-Pick */}
        {tab === 'pos' && (
          <div className="space-y-4 text-sm leading-relaxed text-ink">
            <div className="rounded-2xl border border-primary/20 bg-primary/5 p-4">
              <h3 className="mb-2 flex items-center gap-2 text-base font-extrabold text-primary">
                <Zap className="size-5" /> شاشة نقطة البيع (POS) وسرعة الإنجاز
              </h3>
              <p className="text-muted">
                صُممت شاشة البيع لتعمل بالكامل عبر لوحة المفاتيح وقارئ الباركود، مع دعم شاشة البيع السريع اللمسية للأصناف التي لا تحتوي باركود (المنظفات الصب السائبة وغيرها).
              </p>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="rounded-xl border border-border bg-surface p-3.5 space-y-2">
                <div className="font-extrabold text-primary flex items-center gap-2">
                  <Keyboard className="size-4" /> اختصارات لوحة المفاتيح
                </div>
                <ul className="space-y-1 text-xs text-muted">
                  <li><b className="text-ink">F1:</b> فاتورة جديدة (حفظ الحالية في المسودات)</li>
                  <li><b className="text-ink">F2:</b> التركيز الفوري على حقل البحث والباركود</li>
                  <li><b className="text-ink">F3:</b> اختيار العميل (نقدي أو آجل)</li>
                  <li><b className="text-ink">F4:</b> تغيير شريحة السعر ({TIER_LABELS.retail} / {TIER_LABELS.wholesale} / {TIER_LABELS.super_wholesale})</li>
                  <li><b className="text-ink">F6:</b> تسجيل مرتجع بيع</li>
                  <li><b className="text-ink">F7:</b> استعراض آخر فواتير اليوم</li>
                  <li><b className="text-ink">F8 / F9:</b> تعليق الفاتورة واستدعاء المعلقة</li>
                  <li><b className="text-ink">F10:</b> حفظ الفاتورة (بدون طباعة)</li>
                  <li><b className="text-ink">F12:</b> حفظ الفاتورة وطباعتها إيصال حراري 80mm</li>
                </ul>
              </div>

              <div className="rounded-xl border border-border bg-surface p-3.5 space-y-2">
                <div className="font-extrabold text-primary flex items-center gap-2">
                  <Sparkles className="size-4" /> البيع السريع وحماية التكلفة
                </div>
                <ul className="space-y-1.5 text-xs text-muted">
                  <li>
                    <b className="text-ink">شبكة البيع السريع:</b> تعرض 16 صنفاً من الأكثر مبيعاً أو المثبتة بدبوس 📌 من المالك لإضافتها للسلة بنقرة واحدة.
                  </li>
                  <li>
                    <b className="text-ink">قفل البيع بأقل من التكلفة:</b> يمنع الكاشير من تخفيض السعر عن متوسط التكلفة إلا بإذن المالك ورمز PIN، مع إخفاء أرقام التكلفة تماماً عن الكاشير.
                  </li>
                  <li>
                    <b className="text-ink">الأمان عند انقطاع الكهرباء:</b> كل تعديل على السلة يُحفظ فوراً في SQLite، وعند عودة التشغيل تُسترجع المسودة تلقائياً.
                  </li>
                </ul>
              </div>
            </div>
          </div>
        )}

        {/* Tab 2: Purchases, Bonus & Reorders */}
        {tab === 'purchases' && (
          <div className="space-y-4 text-sm leading-relaxed text-ink">
            <div className="rounded-2xl border border-emerald-500/20 bg-emerald-50/60 p-4 dark:bg-emerald-950/20">
              <h3 className="mb-2 flex items-center gap-2 text-base font-extrabold text-emerald-700 dark:text-emerald-300">
                <Boxes className="size-5" /> إدارة المشتريات والبونص المجاني والموردين
              </h3>
              <p className="text-muted">
                إدخال فواتير الشراء بدقة يحافظ على متوسط التكلفة المرجح (WAC) وتواريخ الصلاحية بطريقة ما يرد أولاً يصرف أولاً (FEFO).
              </p>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="rounded-xl border border-border bg-surface p-3.5 space-y-2">
                <div className="font-extrabold text-ink flex items-center gap-2">
                  <Package className="size-4 text-emerald-600" /> البونص المجاني (Zero Cost)
                </div>
                <p className="text-xs text-muted leading-normal">
                  عند تحديد خانة <b className="text-ink">"بونص"</b> لأي سطر في فاتورة الشراء، تُقفل تكلفته عند صفر شيكل. يدخل الصنف للمخزون بدفعات صلاحيته الصحيحة، مما يُخفض متوسط تكلفة الصنف طبيعياً دون المساس بالقيمة المالية المدفوعة للمورد.
                </p>
              </div>

              <div className="rounded-xl border border-border bg-surface p-3.5 space-y-2">
                <div className="font-extrabold text-ink flex items-center gap-2">
                  <CreditCard className="size-4 text-emerald-600" /> مسودة شراء فورية من النواقص
                </div>
                <p className="text-xs text-muted leading-normal">
                  في تقرير <b className="text-ink">"اقتراحات إعادة الطلب"</b>، انقر زر <b className="text-emerald-700 dark:text-emerald-300">"إنشاء مسودة فاتورة شراء"</b> بجانب أي مورد، وسيقوم النظام بإنشاء فاتورة شراء محملة بجميع أصناف المورد الناقصة وبأكبر وحدة شراء وبآخر أسعار الشراء.
                </p>
              </div>
            </div>

            <div className="rounded-xl bg-canvas p-3 text-xs text-muted">
              💬 <b>طلب المشتريات عبر واتساب:</b> يوفر تقرير إعادة الطلب زراً لنسخ رسالة طلبيات جاهزة ومقسمة بالكراتين لمشاركتها مباشرة مع مندوب المورد عبر الواتساب.
            </div>
          </div>
        )}

        {/* Tab 3: Cash & Debt */}
        {tab === 'cash' && (
          <div className="space-y-4 text-sm leading-relaxed text-ink">
            <div className="rounded-2xl border border-amber-500/20 bg-amber-50/60 p-4 dark:bg-amber-950/20">
              <h3 className="mb-2 flex items-center gap-2 text-base font-extrabold text-amber-700 dark:text-amber-300">
                <Coins className="size-5" /> حركة الصناديق والديون والمقاصة اليومية
              </h3>
              <p className="text-muted">
                إدارة نقدية دقيقة تفصل بين شيكل الكاش والعملات الأجنبية (دولار، دينار) والمحافظ الإلكترونية وتمنع أي تداخل مالي.
              </p>
            </div>

            <div className="space-y-2.5">
              <div className="rounded-xl border border-border bg-surface p-3 space-y-1">
                <div className="font-bold text-ink">🚪 فتح وإغلاق اليومية وعدّ الصناديق:</div>
                <p className="text-xs text-muted">
                  يبدأ اليوم بإدخال العهدة النقدية لكل صندوق، وينتهي بعدّ المبالغ الفعلية. يُحسب العجز أو الزيادة تلقائياً مع طباعة تقرير الإغلاق 80mm.
                </p>
              </div>

              <div className="rounded-xl border border-border bg-surface p-3 space-y-1">
                <div className="font-bold text-ink">📱 بطاقة ملخص الوردية للواتساب:</div>
                <p className="text-xs text-muted">
                  من شاشة الصندوق أو نافذة الإغلاق، يمكنك النقر على <b className="text-ink">"نسخ كصورة للواتساب"</b> لنسخ بطاقة ملخصة أنيقة تُظهر المبيعات، النقد، والمحافظ والمصروفات وصافي الربح للمالك (تُحجب الأرباح تلقائياً في جلسة الكاشير).
                </p>
              </div>

              <div className="rounded-xl border border-border bg-surface p-3 space-y-1">
                <div className="font-bold text-ink">🤝 سندات المقاصة المباشرة:</div>
                <p className="text-xs text-muted">
                  إذا قام عميل مدين بتسديد دفعة مباشرة لمورد دائن (بدون دخولها صندوق المحل)، استخدم <b className="text-ink">"سند مقاصة"</b> لتخفيض دين العميل ودين المورد بالتوازي دون لمس أي حركة نقدية في الصندوق.
                </p>
              </div>
            </div>
          </div>
        )}

        {/* Tab 4: Backup & Auto-updater */}
        {tab === 'backup' && (
          <div className="space-y-4 text-sm leading-relaxed text-ink">
            <div className="rounded-2xl border border-cyan-500/20 bg-cyan-50/60 p-4 dark:bg-cyan-950/20">
              <h3 className="mb-2 flex items-center gap-2 text-base font-extrabold text-cyan-700 dark:text-cyan-300">
                <ShieldCheck className="size-5" /> النسخ الاحتياطي المشفر والتحديثات الذاتية
              </h3>
              <p className="text-muted">
                حماية قصوى لقاعدة البيانات وسجلات الحسابات مع تحديثات تلقائية ذكية عبر GitHub Releases.
              </p>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="rounded-xl border border-border bg-surface p-3.5 space-y-2">
                <div className="font-extrabold text-ink flex items-center gap-2">
                  <Database className="size-4 text-cyan-600" /> النسخ الاحتياطي التلقائي
                </div>
                <ul className="space-y-1 text-xs text-muted">
                  <li>نسخة محلية كاملة ومفحوصة عند إغلاق اليوم وعند إغلاق البرنامج.</li>
                  <li>حفظ وتدوير آخر 30 نسخة احتياطية محلية تلقائياً.</li>
                  <li>تشفير سحابي متقدم بنظام <b className="text-ink">AES-256-GCM</b> بكلمة مرور خاصة لحمايتها على السحابة.</li>
                </ul>
              </div>

              <div className="rounded-xl border border-border bg-surface p-3.5 space-y-2">
                <div className="font-extrabold text-ink flex items-center gap-2">
                  <RefreshCw className="size-4 text-cyan-600" /> التحديثات الذاتية السلسة
                </div>
                <ul className="space-y-1 text-xs text-muted">
                  <li>إشعار زجاجي أنيق (iOS Floating Pill) يظهر عند توفر تحديث جديد.</li>
                  <li>تنزيل التحديث بعد موافقة المستخدم مع شريط تقدم حي.</li>
                  <li>أخذ لقطة أمان مسبقة تلقائياً قبل التثبيت لضمان سلامة البيانات 100%.</li>
                </ul>
              </div>
            </div>
          </div>
        )}

        {/* Footer */}
        <div className="flex items-center justify-between border-t border-border pt-3">
          <div className="text-xs text-muted">
            حرز الله — عالم النظافة · نظام محاسبة وإدارة نقاط البيع
          </div>
          <Button variant="outline" onClick={onClose}>
            إغلاق الدليل
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
