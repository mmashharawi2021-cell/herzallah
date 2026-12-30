import type { ScreenKey } from '@/screens/AppShell';

export interface WhatsNewFeature {
  id: string;
  title: string;
  summary: string;
  example: string;
  screen: ScreenKey;
  screenLabel: string;
  /** 'owner' features are strictly hidden from cashier sessions. */
  role: 'all' | 'owner';
  tag: 'نقطة البيع' | 'المشتريات' | 'الحسابات' | 'الأصناف';
}

export interface WhatsNewRelease {
  version: string;
  date: string;
  headline: string;
  features: WhatsNewFeature[];
}

export const CURRENT_WHATS_NEW_VERSION = '1.7.1';

/**
 * سجل التحديثات والميزات الجديدة (يعمل أوفلاين بالكامل).
 * عند كل إصدار جديد أضف كائناً في أعلى المصفوفة وحدّث CURRENT_WHATS_NEW_VERSION فيظهر المساعد تلقائياً للمستخدم مرة واحدة.
 */
export const WHATS_NEW_RELEASES: WhatsNewRelease[] = [
  {
    version: '1.7.1',
    date: '30/12/2026',
    headline: 'شاشة نسخ احتياطي مختصرة + تفعيل السحابة بملف تشفير واحد (.hzcloud)',
    features: [
      {
        id: 'v171.simplified_cloud_backup',
        title: 'شاشة نسخ احتياطي مختصرة ومؤشّر اتصال ومزامنة مباشر',
        summary: 'أُخفيت جميع الإعدادات التقنية للسحابة، وأصبحت الشاشة تعرض فقط حالة الإنترنت وحالة مزامنة التعديلات وزر «مزامنة الآن» وزر «إضافة ملف تشفير السحابة (.hzcloud)» لحفظ المفاتيح بحماية ويندوز تلقائياً.',
        example: 'الإعدادات ← النسخ الاحتياطي ← اضغط «إضافة ملف تشفير السحابة (.hzcloud)» واختر الملف لبدء المزامنة فوراً.',
        screen: 'settings',
        screenLabel: 'فتح النسخ الاحتياطي',
        role: 'owner',
        tag: 'الحسابات',
      },
      {
        id: 'v171.explicit_manual_restore',
        title: 'الاستعادة يدوية فقط ومغلقة افتراضياً للحماية',
        summary: 'لا يستعيد البرنامج أي نسخة احتياطية تلقائياً أبداً؛ وقسم «استعادة نسخة احتياطية» مغلق افتراضياً ولا يُفتح إلا بطلبك الصريح مع تأكيد نهائي وحفظ نسخة أمان أولاً.',
        example: 'الإعدادات ← النسخ الاحتياطي ← قسم «استعادة نسخة احتياطية (يدوياً فقط)».',
        screen: 'settings',
        screenLabel: 'فتح النسخ الاحتياطي',
        role: 'owner',
        tag: 'الحسابات',
      },
    ],
  },
  {
    version: '1.7.0',
    date: '30/12/2026',
    headline: 'بحث فوري داخل القوائم المنسدلة + نسخ احتياطي مدمج وثابت في المستندات',
    features: [
      {
        id: 'v170.searchable_dropdowns',
        title: 'خانة بحث فوري داخل القوائم المنسدلة الطويلة',
        summary: 'عند اختيار المورد في المشتريات أو العميل/المورد في المقاصة والتحويل والتقارير، يمكنك الآن الكتابة مباشرة داخل القائمة فيختفي باقي العناصر وتصل للاسم فوراً.',
        example: 'المشتريات ← اضغط قائمة «المورد» واكتب أي جزء من اسمه أو رقمه.',
        screen: 'purchases',
        screenLabel: 'فتح المشتريات',
        role: 'owner',
        tag: 'المشتريات',
      },
      {
        id: 'v170.fixed_documents_backup',
        title: 'النسخ الاحتياطي المدمج والثابت في مجلد المستندات + أرشيف سحابي يومي',
        summary: 'أصبح النسخ المحلي مدمجاً وثابتاً تلقائياً داخل Documents\\حرز الله - عالم النظافة\\Backups (لا يتعطل ولا يُعدّل خطأً)، مع زر «فحص سلامة آخر نسخة» ورفع أرشيف يومي مستقل على السحابة.',
        example: 'الإعدادات ← النسخ الاحتياطي ← اضغط «فتح المجلد» أو «فحص سلامة آخر نسخة».',
        screen: 'settings',
        screenLabel: 'فتح النسخ الاحتياطي',
        role: 'owner',
        tag: 'الحسابات',
      },
      {
        id: 'v163.dashboard_split',
        title: 'بطاقة «ربح المبيعات اليوم» منفصلة عن «مصاريف اليوم»',
        summary: 'في لوحة التحكم يظهر ربح المبيعات اليومي (قبل المصاريف) بوضوح مستقل، وبجانبه بطاقة خاصة بمصاريف اليوم المخصومة من الصندوق/المحفظة، مع بقاء الصافي الشهري الكامل في تقرير الأرباح والخسائر.',
        example: 'لوحة التحكم: ربح المبيعات اليوم لحاله، ومصاريف اليوم في بطاقة مستقلة (والسحب الشخصي من «سحب المالك»).',
        screen: 'dashboard',
        screenLabel: 'فتح لوحة التحكم',
        role: 'owner',
        tag: 'الحسابات',
      },
      {
        id: 'v163.cash_party_notes',
        title: 'إظهار اسم المورد والعميل تلقائياً في حركات الصندوق',
        summary: 'حركات الشراء والبيع وسندات القبض والصرف في شاشة الصندوق تعرض الآن اسم المورد أو العميل تلقائياً في عمود الملاحظات بدلاً من الشرطة (—).',
        example: 'الصندوق ← حركات الصندوق: يظهر اسم المورد مباشرة بجانب فاتورة الشراء.',
        screen: 'cash',
        screenLabel: 'فتح الصندوق',
        role: 'owner',
        tag: 'الحسابات',
      },
      {
        id: 'v162.enable_fractions_all',
        title: 'تفعيل الكسور (0.5 / 0.25) لجميع الأصناف دفعة واحدة',
        summary: 'بضغطة واحدة من شاشة «الأصناف والمخزون» يمكنك تفعيل البيع والمرتجع بالكسور (0.5، 0.25، 0.75، إلخ) على كافة الأصناف الحالية وكل صنف جديد تلقائياً، مع عرض المخزون بشكل نظيف مثل «9.5 حبة».',
        example: 'الأصناف والمخزون ← اضغط «تفعيل الكسور لجميع الأصناف (0.5 / 0.25)» في الأعلى.',
        screen: 'products',
        screenLabel: 'فتح الأصناف للتفعيل',
        role: 'owner',
        tag: 'الأصناف',
      },
      {
        id: 'v160.fractional_sale',
        title: 'البيع والمرتجع بالكسور (نصف وربع كرتونة / كيلو)',
        summary: 'يمكنك الآن كتابة كمية كسرية في نقطة البيع والمرتجعات (مثل 0.5 أو 0.25) أو الضغط على أزرار ½ و¼ السريعة، مع حساب دقيق بالأغورة بدون كسر البنية المحاسبية.',
        example: 'مثال: 0.5 كرتونة صابون (12 حبة) تخصم 6 حبات تلقائياً، أو 0.5 كيلو كلور تخصم 500 غرام.',
        screen: 'pos',
        screenLabel: 'فتح نقطة البيع',
        role: 'all',
        tag: 'نقطة البيع',
      },
      {
        id: 'v160.enable_fractions',
        title: 'تفعيل البيع بالكسور للأصناف الحالية (غرام / مل)',
        summary: 'أي صنف مسجّل حالياً بالكيلو أو اللتر يمكنك تفعيل الكسور له بضغطة واحدة من بطاقة الصنف دون تغيير قيمة المخزون أو التكلفة أو الكشوفات السابقة.',
        example: 'افتح بطاقة الصنف ← اضغط «تفعيل البيع بالكسور» ← اختر غرام أو مل.',
        screen: 'products',
        screenLabel: 'فتح الأصناف',
        role: 'owner',
        tag: 'الأصناف',
      },
      {
        id: 'v160.pricing_tab',
        title: 'تبويب «تسعير الأصناف» وآخر سعر من كل مورد',
        summary: 'عدّل أسعار المفرق والجملة والسعر الخاص لعدة أصناف بسرعة من شاشة واحدة، واعرف آخر سعر شراء مدفوع لكل صنف من كل مورد داخل بطاقة الصنف.',
        example: 'الأصناف ← تبويب «تسعير الأصناف» للتعديل الجماعي السريع.',
        screen: 'products',
        screenLabel: 'فتح تسعير الأصناف',
        role: 'owner',
        tag: 'الأصناف',
      },
      {
        id: 'v160.purchase_edit',
        title: 'تعديل وإلغاء فاتورة الشراء (نسخة 2 بنفس الرقم)',
        summary: 'يمكنك تعديل فاتورة شراء مرحّلة (صنف، كمية، سعر، أو مورد) فتُلغى القديمة وتصدر نسخة 2 بنفس الرقم طالما بضاعتها كاملة ما زالت بالمخزن.',
        example: 'المشتريات ← فواتير الشراء ← افتح الفاتورة ← «تعديل الفاتورة».',
        screen: 'purchases',
        screenLabel: 'فتح المشتريات',
        role: 'owner',
        tag: 'المشتريات',
      },
      {
        id: 'v160.credit_notes',
        title: 'الخصم اللاحق بعد تسجيل الفاتورة (مبيعات ومشتريات)',
        summary: 'أضف خصماً لاحقاً على أي فاتورة: في المشتريات يُخفض تلقائياً تكلفة المتبقي بالمخزون ويُحسب الجزء المباع كـ «خصم مكتسب» في الأرباح.',
        example: 'من تفاصيل فاتورة الشراء اضغط «خصم لاحق من المورد» أو من الفواتير السابقة اضغط «خصم لاحق».',
        screen: 'purchases',
        screenLabel: 'فتح المشتريات',
        role: 'owner',
        tag: 'المشتريات',
      },
      {
        id: 'v160.party_transfer',
        title: 'سند تحويل رصيد بين الحسابات وخصم التسوية',
        summary: 'حوّل ديناً من عميل لعميل (أو مورد لمورد) مع ربط رقم الفاتورة بدون مساس بالصندوق، وأضف خصم تسوية (مثل 190 نقداً + 10 خصم = 200) مع تسجيل الوقت في الكشوفات.',
        example: 'العملاء ← زر «تحويل رصيد» أو حقل «خصم تسوية» داخل سند القبض.',
        screen: 'customers',
        screenLabel: 'فتح العملاء',
        role: 'owner',
        tag: 'الحسابات',
      },
      {
        id: 'v160.return_price_void',
        title: 'تعديل سعر المرتجع وإلغاء المرتجعات + حماية المرتجع النقدي',
        summary: 'يمكن تخفيض سعر مرتجع المبيعات (للأقل فقط) وتحديد سعر مرتجع المشتريات، وإلغاء أي مرتجع مسجّل خطأً، مع منع رد نقدي يتجاوز ما دفعه الزبون فعلاً.',
        example: 'الفواتير السابقة (F7) ← سجل المرتجعات ← زر «إلغاء» للمالك.',
        screen: 'pos',
        screenLabel: 'فتح نقطة البيع',
        role: 'all',
        tag: 'نقطة البيع',
      },
      {
        id: 'v160.statements_and_guard',
        title: 'البيان الواضح، «رصيد لنا عند المورد»، ونافذة التحذير المالية',
        summary: 'كشوفات الحساب تعرض بياناً مفصّلاً ومرتباً بالوقت، ويظهر رصيد الدفع بالزيادة كـ «رصيد لنا عند المورد»، مع نافذة تأكيد واضحة قبل العمليات المالية الحساسة.',
        example: 'افتح كشف حساب أي عميل أو مورد لمشاهدة البيان والوقت والرصيد الواضح.',
        screen: 'customers',
        screenLabel: 'فتح كشوفات الحساب',
        role: 'all',
        tag: 'الحسابات',
      },
    ],
  },
];

const seenVersionKey = (userId: number) => `herzallah.whats_new.seen_version.${userId}`;
const seenFeaturesKey = (userId: number) => `herzallah.whats_new.seen_features.${userId}`;

export function visibleFeaturesForRole(features: WhatsNewFeature[], role: 'owner' | 'cashier'): WhatsNewFeature[] {
  return role === 'owner' ? features : features.filter((f) => f.role === 'all');
}

export function hasSeenWhatsNew(userId: number, version = CURRENT_WHATS_NEW_VERSION): boolean {
  try {
    return localStorage.getItem(seenVersionKey(userId)) === version;
  } catch {
    return true;
  }
}

export function markWhatsNewSeen(userId: number, version = CURRENT_WHATS_NEW_VERSION): void {
  try {
    localStorage.setItem(seenVersionKey(userId), version);
  } catch { /* storage unavailable */ }
}

function readSeenFeatures(userId: number): Set<string> {
  try {
    const raw = localStorage.getItem(seenFeaturesKey(userId));
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? new Set(parsed.filter((x): x is string => typeof x === 'string')) : new Set();
  } catch {
    return new Set();
  }
}

export function isFeatureUnseen(userId: number, featureId: string): boolean {
  return !readSeenFeatures(userId).has(featureId);
}

export function markFeatureSeen(userId: number, featureId: string): void {
  try {
    const set = readSeenFeatures(userId);
    if (set.has(featureId)) return;
    set.add(featureId);
    localStorage.setItem(seenFeaturesKey(userId), JSON.stringify([...set]));
    window.dispatchEvent(new CustomEvent('herzallah:feature-seen', { detail: featureId }));
  } catch { /* storage unavailable */ }
}
