/**
 * Demo catalog for a Gaza cleaning-products shop. Prices in shekels (converted to agorot by the seeder).
 * Unit tuple: [name, factor, retail, wholesale, superWholesale, extraBarcodes?]
 * `buy`: purchase lines in the largest unit: [qty, expiryInDays | null]. Several entries = several batches.
 * Barcodes are generated in the in-store EAN-13 range (prefix 200) so they never collide with real products.
 */
export type DemoUnit = [name: string, factor: number, retail: number, wholesale: number, superWholesale: number];

export interface DemoProduct {
  name: string;
  category: string;
  trackExpiry: boolean;
  minStock: number; // base units
  units: DemoUnit[];
  supplier: 0 | 1;
  buy: [qty: number, expiryDays: number | null][];
  extraBarcode?: boolean; // give the base unit a second barcode
}

export const DEMO_SUPPLIERS = [
  { name: 'شركة النور للتوزيع', phone: '0599000001', address: 'غزة - الرمال' },
  { name: 'مصنع الأمل للمنظفات', phone: '0599000002', address: 'خانيونس - المنطقة الصناعية' },
];

export const DEMO_CUSTOMERS = [
  { key: 'wholesale', name: 'سوبرماركت الأمل', phone: '0597000101', address: 'غزة - الشجاعية', priceTier: 'wholesale', creditLimit: 3000 },
  { key: 'super', name: 'موزع النور للمنظفات', phone: '0597000202', address: 'دير البلح', priceTier: 'super_wholesale', creditLimit: 10000 },
  { key: 'retail', name: 'أم محمد', phone: '0597000303', address: 'غزة - النصر', priceTier: 'retail', creditLimit: 200 },
] as const;

const Y2 = 720;
const Y1 = 400;

export const DEMO_PRODUCTS: DemoProduct[] = [
  // مساحيق غسيل
  { name: 'مسحوق غسيل أريال أوتوماتيك 3 كغ', category: 'مساحيق غسيل', trackExpiry: true, minStock: 8, supplier: 0,
    units: [['حبة', 1, 45, 41, 39], ['كرتونة', 4, 172, 158, 150]], buy: [[1, Y2]], extraBarcode: true }, // below min
  { name: 'مسحوق غسيل تايد يدوي 1 كغ', category: 'مساحيق غسيل', trackExpiry: true, minStock: 24, supplier: 0,
    units: [['حبة', 1, 15, 13.5, 12.5], ['كرتونة', 12, 170, 155, 145]], buy: [[8, Y2]] },
  { name: 'جل غسيل برسيل 2.5 لتر', category: 'مساحيق غسيل', trackExpiry: true, minStock: 8, supplier: 0,
    units: [['حبة', 1, 38, 34, 32], ['كرتونة', 4, 145, 132, 124]], buy: [[6, Y2]] },
  { name: 'مسحوق غسيل النخلة 5 كغ', category: 'مساحيق غسيل', trackExpiry: true, minStock: 6, supplier: 1,
    units: [['حبة', 1, 35, 31, 29], ['كرتونة', 3, 100, 90, 85]], buy: [[5, Y2]] },
  { name: 'مسحوق غسيل أومو 500 غم', category: 'مساحيق غسيل', trackExpiry: true, minStock: 24, supplier: 0,
    units: [['حبة', 1, 7, 6, 5.5], ['درزن', 12, 78, 70, 64], ['كرتونة', 24, 150, 135, 124]], buy: [[4, Y2]] },

  // سائل جلي
  { name: 'سائل جلي فيري ليمون 1 لتر', category: 'سائل جلي', trackExpiry: true, minStock: 24, supplier: 0,
    units: [['حبة', 1, 12, 10.5, 10], ['كرتونة', 12, 138, 120, 114]], buy: [[3, 45], [6, Y1]], extraBarcode: true },
  { name: 'سائل جلي فيري تفاح 500 مل', category: 'سائل جلي', trackExpiry: true, minStock: 24, supplier: 0,
    units: [['حبة', 1, 7, 6, 5.5], ['درزن', 12, 80, 70, 64]], buy: [[6, Y1]] },
  { name: 'سائل جلي لمعة 4 لتر', category: 'سائل جلي', trackExpiry: true, minStock: 8, supplier: 1,
    units: [['حبة', 1, 18, 15, 14], ['كرتونة', 4, 68, 58, 54]], buy: [[6, Y1]] },
  { name: 'سائل جلي بريل 750 مل', category: 'سائل جلي', trackExpiry: true, minStock: 12, supplier: 0,
    units: [['حبة', 1, 9, 8, 7.5], ['كرتونة', 12, 104, 94, 88]], buy: [[4, Y1]] },

  // كلور ومطهرات
  { name: 'كلور كلوركس 4 لتر', category: 'كلور ومطهرات', trackExpiry: true, minStock: 8, supplier: 0,
    units: [['حبة', 1, 14, 12, 11], ['كرتونة', 4, 54, 46, 43]], buy: [[6, 20]], extraBarcode: true }, // expires < 30 days
  { name: 'كلور محلي 1 لتر', category: 'كلور ومطهرات', trackExpiry: true, minStock: 24, supplier: 1,
    units: [['حبة', 1, 4, 3.5, 3], ['كرتونة', 12, 45, 40, 35]], buy: [[10, Y1]] },
  { name: 'مطهر ديتول 500 مل', category: 'كلور ومطهرات', trackExpiry: true, minStock: 12, supplier: 0,
    units: [['حبة', 1, 22, 19.5, 18.5], ['كرتونة', 12, 255, 228, 216]], buy: [[1, 25], [2, Y1]] }, // FEFO: near batch first
  { name: 'منظف حمامات هاربيك 750 مل', category: 'كلور ومطهرات', trackExpiry: true, minStock: 12, supplier: 0,
    units: [['حبة', 1, 16, 14, 13], ['كرتونة', 12, 186, 165, 155]], buy: [[3, Y2]] },
  { name: 'مزيل دهون ماستر لمون 500 مل', category: 'كلور ومطهرات', trackExpiry: true, minStock: 12, supplier: 1,
    units: [['حبة', 1, 13, 11, 10.5], ['كرتونة', 12, 150, 130, 124]], buy: [[3, Y2]] },

  // معطرات
  { name: 'معطر جو جلايد لافندر 300 مل', category: 'معطرات', trackExpiry: true, minStock: 12, supplier: 0,
    units: [['حبة', 1, 14, 12, 11.5], ['كرتونة', 12, 162, 142, 136]], buy: [[3, Y2]] },
  { name: 'معطر جو ورد جوري 400 مل', category: 'معطرات', trackExpiry: true, minStock: 12, supplier: 1,
    units: [['حبة', 1, 8, 6.5, 6], ['درزن', 12, 90, 76, 70]], buy: [[5, Y2]] },
  { name: 'معطر ملابس داوني 1 لتر', category: 'معطرات', trackExpiry: true, minStock: 12, supplier: 0,
    units: [['حبة', 1, 24, 21.5, 20.5], ['كرتونة', 6, 140, 126, 120]], buy: [[1, Y2]] }, // below min
  { name: 'معطر ملابس كومفورت 2 لتر', category: 'معطرات', trackExpiry: true, minStock: 6, supplier: 0,
    units: [['حبة', 1, 30, 27, 25.5], ['كرتونة', 6, 175, 158, 150]], buy: [[4, Y2]] },

  // منظفات أرضيات
  { name: 'منظف أرضيات فلاش لافندر 3 لتر', category: 'منظفات أرضيات', trackExpiry: true, minStock: 8, supplier: 0,
    units: [['حبة', 1, 20, 17.5, 16.5], ['كرتونة', 4, 78, 68, 64]], buy: [[6, Y2]] },
  { name: 'منظف أرضيات صنوبر 4 لتر', category: 'منظفات أرضيات', trackExpiry: true, minStock: 8, supplier: 1,
    units: [['حبة', 1, 15, 12.5, 11.5], ['كرتونة', 4, 58, 48, 44]], buy: [[8, Y2]] },
  { name: 'ملمع زجاج مستر مسل 500 مل', category: 'منظفات أرضيات', trackExpiry: true, minStock: 12, supplier: 0,
    units: [['حبة', 1, 13, 11.5, 11], ['كرتونة', 12, 150, 135, 128]], buy: [[2, Y2]] },

  // منظفات سائبة (عبوات تعبئة محلية)
  { name: 'صابون سائل سائب عبوة 1 لتر', category: 'منظفات سائبة', trackExpiry: true, minStock: 40, supplier: 1,
    units: [['عبوة', 1, 6, 5, 4.5], ['جالون 20 لتر', 20, 100, 85, 78]], buy: [[10, Y1]] },
  { name: 'كلور سائب عبوة 1 لتر', category: 'منظفات سائبة', trackExpiry: true, minStock: 40, supplier: 1,
    units: [['عبوة', 1, 3, 2.5, 2.2], ['جالون 20 لتر', 20, 50, 42, 38]], buy: [[10, Y1]] },
  { name: 'منظف أرضيات سائب عبوة 1 لتر', category: 'منظفات سائبة', trackExpiry: true, minStock: 40, supplier: 1,
    units: [['عبوة', 1, 4, 3.3, 3], ['جالون 20 لتر', 20, 66, 56, 50]], buy: [[8, Y1]] },
  { name: 'سائل جلي سائب عبوة 1 لتر', category: 'منظفات سائبة', trackExpiry: true, minStock: 40, supplier: 1,
    units: [['عبوة', 1, 5, 4.2, 3.8], ['جالون 20 لتر', 20, 84, 72, 66]], buy: [[8, Y1]] },

  // أدوات تنظيف (no expiry)
  { name: 'إسفنج جلي حزمة 3 قطع', category: 'أدوات تنظيف', trackExpiry: false, minStock: 24, supplier: 1,
    units: [['حزمة', 1, 3, 2.5, 2.2], ['درزن', 12, 32, 27, 24]], buy: [[1, null]] }, // below min
  { name: 'ممسحة أرضيات مع عصا', category: 'أدوات تنظيف', trackExpiry: false, minStock: 6, supplier: 1,
    units: [['حبة', 1, 25, 21, 19], ['ربطة', 6, 140, 120, 108]], buy: [[3, null]] },
  { name: 'قفازات مطاط مقاس M', category: 'أدوات تنظيف', trackExpiry: false, minStock: 24, supplier: 1,
    units: [['زوج', 1, 5, 4, 3.6], ['درزن', 12, 55, 45, 40]], buy: [[5, null]] },
  { name: 'أكياس قمامة كبيرة رول 20', category: 'أدوات تنظيف', trackExpiry: false, minStock: 24, supplier: 1,
    units: [['رول', 1, 6, 5, 4.5], ['كرتونة', 24, 132, 110, 100]], buy: [[3, null]] },
  { name: 'مناديل مطبخ رول مزدوج', category: 'أدوات تنظيف', trackExpiry: false, minStock: 12, supplier: 0,
    units: [['ربطة', 1, 8, 6.8, 6.3], ['كرتونة', 12, 90, 78, 72]], buy: [[4, null]] },
];

/** Purchase cost of a unit = 88% of its super-wholesale price (realistic ~12% margin at the lowest tier). */
export const DEMO_COST_PERCENT = 88;
