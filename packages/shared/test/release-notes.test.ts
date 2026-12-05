import { describe, expect, it } from 'vitest';
import { decodeHtmlEntities, isReleaseNoteAlert, parseReleaseNotes, releaseNotesSummary, type ReleaseNoteBlock } from '../src/release-notes';

const texts = (blocks: ReleaseNoteBlock[]) => blocks.map((b) => b.text);
const noTags = (blocks: ReleaseNoteBlock[]) => blocks.every((b) => !/<\/?[a-z][^>]*>/i.test(b.text));

/** About as long and detailed as the v1.5.0 notes. */
const MARKDOWN_150 = `# الإصدار 1.5.0
## المبيعات
- تبويب «المبيعات» الجديد بعد «نقطة البيع»: اليوم المفتوح افتراضياً، من/إلى تاريخ، اليوم، أمس، هذا الأسبوع، هذا الشهر.
- البحث برقم الفاتورة أو اسم العميل، وفلاتر الحالة والدفع والفئة والمستخدم.
- ملخص (العدد، الإجمالي، المدفوع، الآجل) دون أي تكلفة.
  - تفاصيل الفاتورة: الأسطر، الدفعات، المرتجعات، طباعة 80mm / A4 / PDF / واتساب / Excel.
* حذف نهائي للفاتورة (المالك + الرقم السري) مع **نسخة أمان محلية** قبل الحذف.

### العملاء
1. «حذف العميل»: حذف مباشر إن لم يُستخدم، أو أرشفة مع الإبقاء على المستندات.
2) أو حذف كل شيء برقم المالك السري.

## تنبيه
النسخ الاحتياطي يُنشأ تلقائياً قبل التثبيت — لا تغلق البرنامج أثناء التحديث.
---
راجع [دليل الاستخدام](https://example.com/guide) و \`F12\` للدفع.
`;

describe('release notes (parseReleaseNotes)', () => {
  it('keeps every Markdown heading, item and line, in order, without cutting anything', () => {
    const blocks = parseReleaseNotes(MARKDOWN_150);
    expect(blocks.map((b) => b.kind)).toEqual(['heading', 'heading', 'item', 'item', 'item', 'item', 'item', 'heading', 'item', 'item', 'heading', 'text', 'text']);
    expect(blocks[0]).toMatchObject({ kind: 'heading', level: 1, text: 'الإصدار 1.5.0' });
    expect(blocks[1]).toMatchObject({ level: 2, text: 'المبيعات' });
    expect(blocks[7]).toMatchObject({ level: 3, text: 'العملاء' });
    expect(blocks[5]).toMatchObject({ kind: 'item', depth: 1 }); // nested "  - "
    expect(blocks[2]).toMatchObject({ depth: 0 });
    // long lines arrive whole
    expect(blocks[2]!.text).toBe('تبويب «المبيعات» الجديد بعد «نقطة البيع»: اليوم المفتوح افتراضياً، من/إلى تاريخ، اليوم، أمس، هذا الأسبوع، هذا الشهر.');
    // inline markdown → plain text
    expect(blocks[6]!.text).toBe('حذف نهائي للفاتورة (المالك + الرقم السري) مع نسخة أمان محلية قبل الحذف.');
    expect(blocks[12]!.text).toBe('راجع دليل الاستخدام و F12 للدفع.');
    expect(texts(blocks)).not.toContain('---');
  });

  it('highlights security, backup and warning lines', () => {
    const blocks = parseReleaseNotes(MARKDOWN_150);
    expect(blocks[6]!).toMatchObject({ alert: true }); // نسخة أمان
    expect(blocks[10]!).toMatchObject({ kind: 'heading', text: 'تنبيه', alert: true });
    expect(blocks[11]!).toMatchObject({ alert: true }); // النسخ الاحتياطي
    expect(blocks[3]!).toMatchObject({ alert: false });
    expect(isReleaseNoteAlert('Security fix for the PIN throttle')).toBe(true);
    expect(isReleaseNoteAlert('⚠ أغلق اليوم قبل التحديث')).toBe(true);
    expect(isReleaseNoteAlert('شاشة جديدة للمبيعات')).toBe(false);
  });

  it('reads GitHub HTML (headings, lists, paragraphs, <br>, entities) with no raw tag left', () => {
    const html = `<h2>الإصدار 1.5.0 &mdash; المبيعات</h2>
<p>تحسينات &amp; إصلاحات<br>سطر ثانٍ</p>
<ul>
<li>تبويب &quot;المبيعات&quot; الجديد</li>
<li><p>حذف نهائي مع <strong>نسخة أمان</strong> &lt;محلية&gt;</p></li>
<li>قائمة فرعية:
<ul><li>تفاصيل الفاتورة &#8211; Excel</li><li>طباعة A4 &#x2713;</li></ul>
</li>
</ul>
<h3>العملاء</h3>
<ol><li>أرشفة العميل</li></ol>
<p><a href="https://example.com">رابط</a></p>
<script>alert(1)</script><!-- hidden -->`;
    const blocks = parseReleaseNotes(html);
    expect(noTags(blocks)).toBe(true);
    expect(blocks).toEqual([
      { kind: 'heading', level: 2, text: 'الإصدار 1.5.0 — المبيعات', alert: false },
      { kind: 'text', text: 'تحسينات & إصلاحات', alert: false },
      { kind: 'text', text: 'سطر ثانٍ', alert: false },
      { kind: 'item', depth: 0, text: 'تبويب "المبيعات" الجديد', alert: false },
      { kind: 'item', depth: 0, text: 'حذف نهائي مع نسخة أمان <محلية>', alert: true }, // escaped text stays text (rendered by React, never as HTML)
      { kind: 'item', depth: 0, text: 'قائمة فرعية:', alert: false },
      { kind: 'item', depth: 1, text: 'تفاصيل الفاتورة – Excel', alert: false },
      { kind: 'item', depth: 1, text: 'طباعة A4 ✓', alert: false },
      { kind: 'heading', level: 3, text: 'العملاء', alert: false },
      { kind: 'item', depth: 0, text: 'أرشفة العميل', alert: false },
      { kind: 'text', text: 'رابط', alert: false },
    ]);
  });

  it('maps <h1>, <h4>–<h6> to the three heading levels and drops unknown tags', () => {
    const blocks = parseReleaseNotes('<h1>عنوان</h1><h5>فرعي</h5><details><summary>المزيد</summary>نص</details>');
    expect(blocks).toEqual([
      { kind: 'heading', level: 1, text: 'عنوان', alert: false },
      { kind: 'heading', level: 3, text: 'فرعي', alert: false },
      { kind: 'text', text: 'المزيدنص', alert: false },
    ]);
  });

  it('collects several versions newest first, each under its own version heading', () => {
    const blocks = parseReleaseNotes([
      { version: '1.4.1', note: '- إصلاح الطباعة' },
      { version: '1.5.0', note: '<ul><li>المبيعات</li><li>حذف العميل</li></ul>' },
      { version: '1.4.2', note: null },
      { version: '1.10.0', note: '## كبير\n- ميزة' },
    ]);
    expect(blocks).toEqual([
      { kind: 'version', text: '1.10.0' },
      { kind: 'heading', level: 2, text: 'كبير', alert: false },
      { kind: 'item', depth: 0, text: 'ميزة', alert: false },
      { kind: 'version', text: '1.5.0' },
      { kind: 'item', depth: 0, text: 'المبيعات', alert: false },
      { kind: 'item', depth: 0, text: 'حذف العميل', alert: false },
      { kind: 'version', text: '1.4.2' },
      { kind: 'version', text: '1.4.1' },
      { kind: 'item', depth: 0, text: 'إصلاح الطباعة', alert: false },
    ]);
  });

  it('handles empty and malformed input', () => {
    expect(parseReleaseNotes(undefined)).toEqual([]);
    expect(parseReleaseNotes(null)).toEqual([]);
    expect(parseReleaseNotes('')).toEqual([]);
    expect(parseReleaseNotes('   \n\n  ')).toEqual([]);
    expect(parseReleaseNotes([])).toEqual([]);
    expect(parseReleaseNotes([null, 5, { note: 'بدون رقم' }] as never)).toEqual([{ kind: 'text', text: 'بدون رقم', alert: false }]);
    expect(parseReleaseNotes('a < b and c > d')).toEqual([{ kind: 'text', text: 'a < b and c > d', alert: false }]);
    expect(parseReleaseNotes('سطر\r\nسطر آخر')).toHaveLength(2);
  });

  it('decodes entities once (no double decoding) and leaves unknown ones', () => {
    expect(decodeHtmlEntities('&amp;lt; &quot;x&quot; &#39;y&#39; &nbsp;z &unknown; &#x1F600;')).toBe('&lt; "x" \'y\'  z &unknown; 😀');
  });

  it('keeps a very long changelog whole', () => {
    const many = Array.from({ length: 120 }, (_, i) => `- ميزة رقم ${i + 1} ${'تفاصيل '.repeat(30)}`).join('\n');
    const blocks = parseReleaseNotes(many);
    expect(blocks).toHaveLength(120);
    expect(blocks[119]!.text.startsWith('ميزة رقم 120')).toBe(true);
    expect(blocks[0]!.text.length).toBeGreaterThan(200);
  });

  it('summarises with the first item or sentence', () => {
    expect(releaseNotesSummary(parseReleaseNotes(MARKDOWN_150))).toBe(
      'تبويب «المبيعات» الجديد بعد «نقطة البيع»: اليوم المفتوح افتراضياً، من/إلى تاريخ، اليوم، أمس، هذا الأسبوع، هذا الشهر.');
    expect(releaseNotesSummary(parseReleaseNotes('## فقط عنوان'))).toBe('فقط عنوان');
    expect(releaseNotesSummary([])).toBe('');
  });
});
