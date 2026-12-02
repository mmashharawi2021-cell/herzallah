import { describe, expect, it } from 'vitest';
import {
  getSmartInvoiceAIPrompt,
  matchSmartInvoiceItem,
  matchSupplier,
  parseSmartInvoiceJson,
  type ProductLike,
} from '../src/smart-invoice';

describe('smart-invoice', () => {
  describe('getSmartInvoiceAIPrompt', () => {
    it('returns a comprehensive Arabic AI prompt containing JSON schema and instructions', () => {
      const prompt = getSmartInvoiceAIPrompt();
      expect(prompt).toContain('JSON');
      expect(prompt).toContain('supplierName');
      expect(prompt).toContain('packSize');
      expect(prompt).toContain('unitPrice');
      expect(prompt).toContain('isBonus');
    });
  });

  describe('parseSmartInvoiceJson', () => {
    it('parses pure JSON string correctly', () => {
      const json = JSON.stringify({
        supplierName: 'شركة القدس للتوريدات',
        supplierPhone: '0599123456',
        invoiceNumber: 'INV-2026-99',
        invoiceDate: '2026-11-30',
        paymentType: 'credit',
        items: [
          {
            name: 'سائل جلي فيري ليمون 650 مل',
            unitName: 'كرتونة',
            packSize: 12,
            qty: 10,
            unitPrice: 55,
            retailPrice: 5.5,
            isBonus: false,
          },
        ],
      });

      const res = parseSmartInvoiceJson(json);
      expect(res.supplierName).toBe('شركة القدس للتوريدات');
      expect(res.supplierPhone).toBe('0599123456');
      expect(res.invoiceNumber).toBe('INV-2026-99');
      expect(res.invoiceDate).toBe('2026-11-30');
      expect(res.paymentType).toBe('credit');
      expect(res.items).toHaveLength(1);
      expect(res.items[0]).toEqual({
        code: undefined,
        name: 'سائل جلي فيري ليمون 650 مل',
        unitName: 'كرتونة',
        packSize: 12,
        qty: 10,
        unitPrice: 55,
        retailPrice: 5.5,
        isBonus: false,
        expiryDate: undefined,
      });
    });

    it('extracts JSON enclosed within markdown code fences', () => {
      const raw = `
هذه بيانات الفاتورة المستخرجة:
\`\`\`json
{
  "supplierName": "شركة السلام التجارية",
  "invoiceNumber": "88412",
  "date": "2026-12-01",
  "items": [
    {
      "code": "7290001",
      "name": "مسحوق غسيل إريال 2.5 كجم",
      "unit": "شوال",
      "factor": 4,
      "quantity": 20,
      "price": 95.5,
      "bonus": false
    },
    {
      "name": "معطر ملابس داوني 1 لتر",
      "unitPrice": 0,
      "qty": 2
    }
  ]
}
\`\`\`
بالتوفيق!
`;
      const res = parseSmartInvoiceJson(raw);
      expect(res.supplierName).toBe('شركة السلام التجارية');
      expect(res.invoiceNumber).toBe('88412');
      expect(res.invoiceDate).toBe('2026-12-01');
      expect(res.items).toHaveLength(2);
      expect(res.items[0]!.code).toBe('7290001');
      expect(res.items[0]!.name).toBe('مسحوق غسيل إريال 2.5 كجم');
      expect(res.items[0]!.unitName).toBe('شوال');
      expect(res.items[0]!.packSize).toBe(4);
      expect(res.items[0]!.qty).toBe(20);
      expect(res.items[0]!.unitPrice).toBe(95.5);
      expect(res.items[0]!.isBonus).toBe(false);

      // Second item with 0 price should automatically be isBonus: true
      expect(res.items[1]!.name).toBe('معطر ملابس داوني 1 لتر');
      expect(res.items[1]!.unitPrice).toBe(0);
      expect(res.items[1]!.isBonus).toBe(true);
    });

    it('converts DD/MM/YYYY date to YYYY-MM-DD', () => {
      const raw = JSON.stringify({
        date: '25/12/2026',
        items: [{ name: 'كلور حرز الله', qty: 5, price: 10 }],
      });
      const res = parseSmartInvoiceJson(raw);
      expect(res.invoiceDate).toBe('2026-12-25');
    });

    it('handles raw array of items at top level', () => {
      const raw = JSON.stringify([
        { name: 'صابون لوكس 120 جم', packSize: 48, qty: 2, unitPrice: 80 },
      ]);
      const res = parseSmartInvoiceJson(raw);
      expect(res.items).toHaveLength(1);
      expect(res.items[0]!.name).toBe('صابون لوكس 120 جم');
      expect(res.items[0]!.packSize).toBe(48);
    });

    it('throws meaningful Arabic error on invalid or empty JSON', () => {
      expect(() => parseSmartInvoiceJson('')).toThrow('النص المدخل فارغ');
      expect(() => parseSmartInvoiceJson('ليس كود جيسون')).toThrow('فشل قراءة الـ JSON');
      expect(() => parseSmartInvoiceJson('{"items": []}')).toThrow('لم يتم العثور على أي أصناف صالحة');
    });
  });

  describe('matchSupplier', () => {
    const suppliers = [
      { id: 1, name: 'شركة القدس للمنظفات' },
      { id: 2, name: 'مؤسسة البركة التجارية' },
      { id: 3, name: 'محلات الأمل' },
    ];

    it('matches exact normalized supplier name', () => {
      expect(matchSupplier('شركة القدس للمنظفات', suppliers)?.id).toBe(1);
      expect(matchSupplier('شركه القدس للمنظفات', suppliers)?.id).toBe(1);
    });

    it('matches by token match or inclusion', () => {
      expect(matchSupplier('القدس للمنظفات', suppliers)?.id).toBe(1);
      expect(matchSupplier('مؤسسة البركة', suppliers)?.id).toBe(2);
      expect(matchSupplier('الامل', suppliers)?.id).toBe(3);
    });

    it('returns null for unknown suppliers', () => {
      expect(matchSupplier('مورد غير معروف أبداً', suppliers)).toBeNull();
      expect(matchSupplier('', suppliers)).toBeNull();
    });
  });

  describe('matchSmartInvoiceItem', () => {
    const products: ProductLike[] = [
      {
        id: 101,
        name: 'سائل جلي فيري ليمون 650 مل',
        code: 'FAIRY-650',
        units: [
          { id: 1, name: 'حبة', factor: 1, barcodes: ['729000111222'] },
          { id: 2, name: 'كرتونة', factor: 12, barcodes: ['729000111233'], isDefaultPurchase: true },
        ],
      },
      {
        id: 102,
        name: 'كلور حرز الله المركز 4 لتر',
        code: 'CHLOR-4L',
        units: [
          { id: 3, name: 'جالون', factor: 1, barcodes: ['625000999000'] },
          { id: 4, name: 'طرد (4 جالون)', factor: 4, barcodes: [] },
        ],
      },
    ];

    it('matches product and unit by exact barcode', () => {
      const res = matchSmartInvoiceItem(
        { code: '729000111233', name: 'أي اسم مختلف', qty: 1, unitPrice: 50 },
        products
      );
      expect(res).not.toBeNull();
      expect(res?.product.id).toBe(101);
      expect(res?.unit.id).toBe(2);
      expect(res?.matchedBy).toBe('barcode');
    });

    it('matches product by code and picks unit matching packSize', () => {
      const res = matchSmartInvoiceItem(
        { code: 'CHLOR-4L', name: 'كلور', packSize: 4, qty: 5, unitPrice: 30 },
        products
      );
      expect(res).not.toBeNull();
      expect(res?.product.id).toBe(102);
      expect(res?.unit.id).toBe(4);
      expect(res?.matchedBy).toBe('code');
    });

    it('matches product by normalized Arabic name and unit by factor', () => {
      const res = matchSmartInvoiceItem(
        { name: 'سائل جلي فيري ليمون', packSize: 12, qty: 2, unitPrice: 55 },
        products
      );
      expect(res).not.toBeNull();
      expect(res?.product.id).toBe(101);
      expect(res?.unit.factor).toBe(12);
      expect(res?.matchedBy).toBe('token_name');
    });

    it('matches base unit when packSize is 1', () => {
      const res = matchSmartInvoiceItem(
        { name: 'سائل جلي فيري ليمون 650 مل', packSize: 1, qty: 5, unitPrice: 5 },
        products
      );
      expect(res).not.toBeNull();
      expect(res?.product.id).toBe(101);
      expect(res?.unit.factor).toBe(1);
    });

    it('returns null for completely unmatched product', () => {
      const res = matchSmartInvoiceItem(
        { name: 'صابون غسيل يدوي غير موجود', qty: 1, unitPrice: 10 },
        products
      );
      expect(res).toBeNull();
    });
  });
});

describe('fractional quantities', () => {
  it('keeps a fractional qty such as 1.5 cartons instead of rounding it', () => {
    const res = parseSmartInvoiceJson(JSON.stringify({ items: [{ name: 'شامبو', packSize: 24, qty: 1.5, unitPrice: 370 }, { name: 'بانتين', packSize: 24, qty: 0.5, unitPrice: 332 }] }));
    expect(res.items.map((i) => i.qty)).toEqual([1.5, 0.5]);
  });
});

describe('strict values (no silent 0 / bonus)', () => {
  const parse = (item: Record<string, unknown>) => parseSmartInvoiceJson(JSON.stringify({ items: [{ name: 'صابون', qty: 2, ...item }] })).items[0]!;

  it('reads booleans strictly: "false" stays false', () => {
    expect(parse({ unitPrice: 10, isBonus: 'false' }).isBonus).toBe(false);
    expect(parse({ unitPrice: 10, isBonus: 'FALSE' }).isBonus).toBe(false);
    expect(parse({ unitPrice: 10, isBonus: 0 }).isBonus).toBe(false);
    expect(parse({ unitPrice: 0, isBonus: 'true' })).toMatchObject({ isBonus: true, unitPrice: 0 });
    expect(parse({ unitPrice: 10, bonus: 'نعم' })).toMatchObject({ isBonus: true, unitPrice: 0 });
    expect(() => parse({ unitPrice: 10, isBonus: 'ربما' })).toThrow('السطر 1 (صابون) — بونص');
  });

  it('reads Arabic digits, thousands separators and currency signs', () => {
    expect(parse({ unitPrice: '1,250.50' }).unitPrice).toBe(1250.5);
    expect(parse({ unitPrice: '١٬٢٥٠٫٥' }).unitPrice).toBe(1250.5);
    expect(parse({ unitPrice: '45 ₪' }).unitPrice).toBe(45);
    expect(parse({ unitPrice: 10, qty: '٣' }).qty).toBe(3);
    expect(parse({ unitPrice: 10, packSize: '٢٤' }).packSize).toBe(24);
  });

  it('rejects unreadable or missing numbers with a clear message instead of a free line', () => {
    expect(() => parse({ unitPrice: 'خمسة وأربعون' })).toThrow('السطر 1 (صابون) — سعر الشراء');
    expect(() => parse({})).toThrow('سعر الشراء غير موجود');
    expect(() => parse({ unitPrice: 10, qty: 'abc' })).toThrow('الكمية');
    expect(() => parse({ unitPrice: 10, qty: 0 })).toThrow('أكبر من صفر');
    expect(() => parse({ unitPrice: -5 })).toThrow('لا يكون سالباً');
    expect(() => parse({ unitPrice: 10, packSize: 1.5 })).toThrow('عدد الحبات');
    expect(() => parseSmartInvoiceJson(JSON.stringify({ items: [{ name: 'صابون', unitPrice: 10 }] }))).toThrow('الكمية غير موجودة');
  });

  it('treats "null" text as missing and validates calendar dates', () => {
    const res = parseSmartInvoiceJson(JSON.stringify({ supplierPhone: 'null', date: '5/1/2026', items: [{ name: 'صابون', qty: 1, unitPrice: 3, code: 'null', expiryDate: '31/02/2027' }] }));
    expect(res.supplierPhone).toBeUndefined();
    expect(res.invoiceDate).toBe('2026-01-05');
    expect(res.items[0]!.code).toBeUndefined();
    expect(res.items[0]!.expiryDate).toBeUndefined();
  });

  it('tolerates // and /* */ comments and trailing commas outside strings, keeping URLs inside strings', () => {
    const raw = '```json\n{\n  "supplierName": "http://x.ps/a", // المورد\n  "items": [ /* أول */ { "name": "صابون", "qty": 5, // الكمية\n "unitPrice": 45.0, }, ],\n}\n```';
    const res = parseSmartInvoiceJson(raw);
    expect(res.supplierName).toBe('http://x.ps/a');
    expect(res.items[0]).toMatchObject({ qty: 5, unitPrice: 45 });
  });

  it('ships a prompt whose JSON example has no comments and parses as is', () => {
    const prompt = getSmartInvoiceAIPrompt();
    const example = /```json\s*([\s\S]*?)```/.exec(prompt)![1]!;
    expect(example).not.toMatch(/\/\//);
    expect(() => JSON.parse(example)).not.toThrow();
    expect(parseSmartInvoiceJson(prompt.replace('YYYY-MM-DD', '2026-12-01')).items).toHaveLength(1);
  });
});

describe('unit mismatch warning', () => {
  const catalog = [{ id: 1, name: 'شامبو بانتين 400 مل', code: 'P1', units: [{ id: 10, name: 'حبة', factor: 1 }, { id: 11, name: 'كرتونة', factor: 24 }] }];
  it('flags a matched unit whose pieces differ from the invoice packSize', () => {
    const off = matchSmartInvoiceItem({ name: 'شامبو بانتين 400 مل', unitName: 'كرتونة', packSize: 12, qty: 1, unitPrice: 200 }, catalog);
    expect(off).toMatchObject({ unit: { id: 11 }, unitMismatch: true });
    const ok = matchSmartInvoiceItem({ name: 'شامبو بانتين 400 مل', unitName: 'كرتونة', packSize: 24, qty: 1, unitPrice: 400 }, catalog);
    expect(ok).toMatchObject({ unit: { id: 11 }, unitMismatch: false });
  });
});
