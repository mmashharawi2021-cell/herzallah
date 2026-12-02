import { useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowRight,
  Check,
  CheckCircle2,
  Copy,
  Loader2,
  PackagePlus,
  Sparkles,
} from 'lucide-react';
import {
  formatShekel,
  getSmartInvoiceAIPrompt,
  mulDivRound,
  normalizeArabic,
  parseShekel,
  matchSmartInvoiceItem,
  matchSupplier,
  parseSmartInvoiceJson,
  type SmartInvoiceItemJson,
  type SmartInvoicePayload,
} from '@herzallah/shared';
import { Button } from '@/components/ui/button';
import { Badge, Select } from '@/components/ui/controls';
import { Dialog } from '@/components/ui/dialog';
import { ErrorText, Field, Input } from '@/components/ui/field';
import { api, ApiError } from '@/lib/api';
import { cn, shekel } from '@/lib/format';
import type { ProductDetail, ProductRow, Supplier } from '@/lib/types';

export interface PurchaseLineItem {
  key: number;
  product: ProductDetail;
  unitId: number;
  qty: string;
  cost: string;
  isBonus: boolean;
  expiry: string;
}

interface SmartPurchaseImportModalProps {
  onClose: () => void;
  onImport: (data: {
    supplierId: string;
    invoiceNo: string;
    date: string;
    lines: PurchaseLineItem[];
  }) => void;
  existingSuppliers: Supplier[];
}

interface ReviewItem {
  key: string;
  original: SmartInvoiceItemJson;
  matched: { product: ProductRow; unitId: number; factor: number; matchedBy: string } | null;
  name: string;
  unitName: string;
  packSize: number;
  qty: number;
  unitPrice: number;
  retailPrice: number;
  isBonus: boolean;
  expiryDate: string;
  /** The owner removed the automatic match: create a new product, never re-match it on confirm. */
  unlinked?: boolean;
}

/** The matched unit holds a different number of pieces than the invoice says (stock and cost would be off). */
const unitMismatch = (it: ReviewItem) => !!it.matched && it.original.packSize !== undefined && it.matched.factor !== it.original.packSize;

const toText = (a: number) => formatShekel(a).replace(/,/g, '');

/** Shekels typed/parsed as a number → exact agorot (no float ×100). More than 2 decimals is an error. */
function toAgorot(shekels: number, label: string): number {
  try {
    return parseShekel(String(shekels));
  } catch {
    throw new Error(`${label}: المبلغ ${shekels} غير صالح (خانتان عشريتان كحد أقصى)`);
  }
}
const safeAgorot = (shekels: number) => { try { return parseShekel(String(shekels)); } catch { return 0; } };
/** Line total in agorot for a qty with up to 3 decimals, half-up — the same rule as the server's fractional lines. */
const lineAgorot = (unitPriceAgorot: number, qty: number) => mulDivRound(unitPriceAgorot, Math.round(qty * 1000), 1000);

/** Local YYYY-MM-DD (toISOString is UTC: after midnight in Gaza it would still be yesterday). */
function localToday(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function SmartPurchaseImportModal({
  onClose,
  onImport,
  existingSuppliers,
}: SmartPurchaseImportModalProps) {
  const [step, setStep] = useState<'paste' | 'review'>('paste');
  const [rawInput, setRawInput] = useState('');
  const [error, setError] = useState<string>();
  const [copiedPrompt, setCopiedPrompt] = useState(false);
  const [loading, setLoading] = useState(false);

  // Review step state
  const [supplierName, setSupplierName] = useState('');
  const [supplierPhone, setSupplierPhone] = useState('');
  const [matchedSupplierId, setMatchedSupplierId] = useState<number | null>(null);
  const [invoiceNo, setInvoiceNo] = useState('');
  const [invoiceDate, setInvoiceDate] = useState('');
  const [reviewItems, setReviewItems] = useState<ReviewItem[]>([]);
  /** Products created by an earlier confirm attempt that failed later on (review key → product id): reused on retry. */
  const createdProducts = useRef(new Map<string, number>());

  const handleCopyPrompt = async () => {
    try {
      await navigator.clipboard.writeText(getSmartInvoiceAIPrompt());
      setCopiedPrompt(true);
      setTimeout(() => setCopiedPrompt(false), 3000);
    } catch (e) {
      console.error('Failed to copy prompt', e);
    }
  };

  const handleParseAndMatch = async () => {
    setError(undefined);
    try {
      setLoading(true);
      const payload: SmartInvoicePayload = parseSmartInvoiceJson(rawInput);

      // Match supplier
      const matchedSup = matchSupplier(payload.supplierName, existingSuppliers);
      if (matchedSup) {
        setMatchedSupplierId(matchedSup.id);
        setSupplierName(matchedSup.name);
      } else {
        setMatchedSupplierId(null);
        setSupplierName(payload.supplierName || '');
      }
      setSupplierPhone(payload.supplierPhone || '');
      setInvoiceNo(payload.invoiceNumber || '');
      setInvoiceDate(payload.invoiceDate || localToday());

      // Fetch all products to match items
      const products = await api<ProductRow[]>('/api/products');

      const items: ReviewItem[] = payload.items.map((it, idx) => {
        const match = matchSmartInvoiceItem(it, products);
        const packSize = Math.max(1, Math.round(it.packSize ?? 1));
        const unitPrice = Math.max(0, it.unitPrice);
        const baseCost = unitPrice / packSize;
        const retailDefault = it.retailPrice && it.retailPrice > 0
          ? it.retailPrice
          : Math.ceil(baseCost * 1.25);

        return {
          key: `rev-${idx}-${Date.now()}`,
          original: it,
          matched: match
            ? {
                product: match.product,
                unitId: match.unit.id,
                factor: match.unit.factor,
                matchedBy: match.matchedBy,
              }
            : null,
          name: match ? match.product.name : it.name,
          unitName: match ? match.unit.name : it.unitName || (packSize > 1 ? 'كرتونة' : 'حبة'),
          packSize: match ? match.unit.factor : packSize,
          qty: it.qty,
          unitPrice,
          retailPrice: retailDefault,
          isBonus: Boolean(it.isBonus),
          expiryDate: it.expiryDate || '',
        };
      });

      setReviewItems(items);
      setStep('review');
    } catch (err) {
      if (err instanceof Error) {
        setError(err.message);
      } else {
        setError('تعذر قراءة بيانات الفاتورة');
      }
    } finally {
      setLoading(false);
    }
  };

  const updateReviewItem = (key: string, patch: Partial<ReviewItem>) => {
    setReviewItems((list) =>
      list.map((it) => (it.key === key ? { ...it, ...patch } : it))
    );
  };

  /** Owner rejects an automatic match: the line becomes a new, fully editable product again. */
  const unlinkReviewItem = (key: string) => {
    setReviewItems((list) =>
      list.map((it) => {
        if (it.key !== key) return it;
        const packSize = Math.max(1, Math.round(it.original.packSize ?? 1));
        const retail = it.original.retailPrice && it.original.retailPrice > 0
          ? it.original.retailPrice
          : Math.ceil((it.unitPrice / packSize) * 1.25);
        return {
          ...it,
          matched: null,
          unlinked: true,
          name: it.original.name,
          unitName: it.original.unitName || (packSize > 1 ? 'كرتونة' : 'حبة'),
          packSize,
          retailPrice: retail,
        };
      })
    );
  };

  /** Picks which unit of the matched product this invoice line is bought in. */
  const changeMatchedUnit = (key: string, unitId: number) => {
    setReviewItems((list) =>
      list.map((it) => {
        if (it.key !== key || !it.matched) return it;
        const unit = it.matched.product.units.find((u) => u.id === unitId);
        if (!unit) return it;
        return {
          ...it,
          matched: { ...it.matched, unitId: unit.id, factor: unit.factor },
          unitName: unit.name,
          packSize: unit.factor,
        };
      })
    );
  };

  const handleConfirmImport = async () => {
    setError(undefined);
    try {
      setLoading(true);

      // 1. Resolve Supplier
      let finalSupplierId = matchedSupplierId;
      if (!finalSupplierId) {
        if (!supplierName.trim()) {
          throw new Error('يرجى تحديد أو إدخال اسم المورد');
        }
        // Create new supplier
        const createdSupplier = await api<{ id: number }>('/api/suppliers', {
          body: {
            name: supplierName.trim(),
            phone: supplierPhone.trim() || undefined,
          },
        });
        finalSupplierId = createdSupplier.id;
        // Remember it so a retry after a later failure reuses this supplier instead of creating a duplicate.
        setMatchedSupplierId(createdSupplier.id);
      }

      // 2. Resolve Products and build purchase lines
      const lines: PurchaseLineItem[] = [];

      // Re-match items still marked "new" against the current catalog: a previous attempt that failed
      // half-way may already have created some of them (their barcodes would now be "taken").
      const currentProducts = reviewItems.some((it) => !it.matched)
        ? await api<ProductRow[]>('/api/products')
        : [];

      for (const reviewItem of reviewItems) {
        let item = reviewItem;
        const createdId = createdProducts.current.get(item.key);
        const created = createdId ? currentProducts.find((p) => p.id === createdId) : undefined;
        if (!item.matched && created) {
          const unit = created.units.find((u) => u.isDefaultPurchase) ?? created.units[created.units.length - 1]!;
          item = { ...item, matched: { product: created, unitId: unit.id, factor: unit.factor, matchedBy: 'code' } };
        } else if (!item.matched && !item.unlinked) {
          // barcode / code, or the same normalized name (a product without a code created by a failed attempt)
          const again = matchSmartInvoiceItem(item.original, currentProducts);
          const sameName = currentProducts.find((p) => normalizeArabic(p.name) === normalizeArabic(item.name.trim()));
          if (sameName && !(again && (again.matchedBy === 'barcode' || again.matchedBy === 'code'))) {
            const unit = sameName.units.find((u) => u.factor === item.packSize) ?? sameName.units.find((u) => u.isDefaultPurchase) ?? sameName.units[sameName.units.length - 1]!;
            item = { ...item, matched: { product: sameName, unitId: unit.id, factor: unit.factor, matchedBy: 'exact_name' } };
          } else if (again && (again.matchedBy === 'barcode' || again.matchedBy === 'code')) {
            item = {
              ...item,
              matched: { product: again.product, unitId: again.unit.id, factor: again.unit.factor, matchedBy: again.matchedBy },
            };
          }
        }
        let productDetail: ProductDetail;
        let selectedUnitId: number;

        const unitCostAgorot = toAgorot(item.unitPrice, `${item.name} — سعر الشراء`);
        const packSize = Math.max(1, Math.round(item.packSize));
        const baseCostAgorot = mulDivRound(unitCostAgorot, 1, packSize);
        const retailBaseAgorot = toAgorot(item.retailPrice, `${item.name} — سعر البيع`);

        if (item.matched) {
          // Existing product
          productDetail = await api<ProductDetail>(`/api/products/${item.matched.product.id}`);
          selectedUnitId = item.matched.unitId;
        } else {
          // Create new product
          const newProductUnits = [
            {
              name: 'حبة',
              factor: 1,
              priceRetail: retailBaseAgorot,
              priceWholesale: retailBaseAgorot,
              priceSuperWholesale: retailBaseAgorot,
              barcodes: item.original.code && packSize === 1 ? [item.original.code] : [],
              isDefaultSale: true,
              isDefaultPurchase: packSize === 1,
            },
          ];

          if (packSize > 1) {
            newProductUnits.push({
              name: item.unitName.trim() || 'كرتونة',
              factor: packSize,
              priceRetail: retailBaseAgorot * packSize,
              priceWholesale: retailBaseAgorot * packSize,
              priceSuperWholesale: retailBaseAgorot * packSize,
              barcodes: item.original.code ? [item.original.code] : [],
              isDefaultSale: false,
              isDefaultPurchase: true,
            });
          }

          const created = await api<{ productId: number }>('/api/products', {
            body: {
              name: item.name.trim(),
              code: item.original.code || undefined,
              trackExpiry: Boolean(item.expiryDate),
              purchaseCost: baseCostAgorot,
              units: newProductUnits,
            },
          });

          createdProducts.current.set(item.key, created.productId);
          productDetail = await api<ProductDetail>(`/api/products/${created.productId}`);
          const defaultUnit = productDetail.units.find((u) => u.isDefaultPurchase) ?? productDetail.units[productDetail.units.length - 1]!;
          selectedUnitId = defaultUnit.id;
        }

        lines.push({
          key: Date.now() + Math.random(),
          product: productDetail,
          unitId: selectedUnitId,
          qty: String(item.qty),
          cost: item.isBonus ? '0.00' : toText(unitCostAgorot),
          isBonus: item.isBonus,
          expiry: item.expiryDate || '',
        });
      }

      onImport({
        supplierId: String(finalSupplierId),
        invoiceNo: invoiceNo.trim(),
        date: invoiceDate || localToday(),
        lines,
      });

      onClose();
    } catch (err) {
      if (err instanceof ApiError || err instanceof Error) {
        setError(err.message);
      } else {
        setError('حدث خطأ أثناء استيراد الفاتورة');
      }
    } finally {
      setLoading(false);
    }
  };

  const totalInvoiceCost = reviewItems.reduce(
    (sum, it) => sum + (it.isBonus ? 0 : lineAgorot(safeAgorot(it.unitPrice), it.qty)),
    0
  );
  const matchedCount = reviewItems.filter((it) => it.matched).length;
  const newCount = reviewItems.length - matchedCount;

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={
        <div className="flex items-center gap-2 text-xl font-extrabold text-primary">
          <Sparkles className="size-6 text-amber-500" />
          <span>استيراد فاتورة مشتريات ذكي (100% بدون إنترنت)</span>
        </div>
      }
      description={
        step === 'paste'
          ? 'صوّر فاتورة المشتريات الورقية بهاتفك وأرسلها إلى ChatGPT أو Gemini مع البرومبت المنسوخ، ثم الصق كود الـ JSON هنا لتجهيز الفاتورة وإنشاء الأصناف الجديدة بضغطة واحدة.'
          : 'راجع الأصناف المطابقة والأصناف الجديدة قبل الاعتماد النهائي.'
      }
      className="w-[min(980px,calc(100vw-32px))]"
    >
      {step === 'paste' && (
        <div className="mt-4 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-primary/20 bg-primary/5 p-3.5">
            <div className="text-sm">
              <span className="font-bold text-primary">الخطوة 1: </span>
              انسخ البرومبت الجاهز وأرسله مع صورة الفاتورة في ChatGPT أو Gemini
            </div>
            <Button
              type="button"
              variant="outline"
              size="md"
              onClick={handleCopyPrompt}
              className="gap-2 font-bold"
            >
              {copiedPrompt ? (
                <>
                  <Check className="size-4 text-emerald-600" />
                  <span className="text-emerald-700">تم نسخ البرومبت بنجاح!</span>
                </>
              ) : (
                <>
                  <Copy className="size-4" />
                  <span>نسخ برومبت استخراج الفاتورة</span>
                </>
              )}
            </Button>
          </div>

          <Field label="كود JSON المستخرج من الفاتورة *">
            <textarea
              dir="ltr"
              rows={10}
              value={rawInput}
              onChange={(e) => setRawInput(e.target.value)}
              placeholder={`ألصق كود JSON هنا...
مثال:
{
  "supplierName": "شركة القدس للتوريدات",
  "invoiceNumber": "88412",
  "items": [
    { "name": "فيري ليمون 650 مل", "unitName": "كرتونة", "packSize": 12, "qty": 10, "unitPrice": 55 }
  ]
}`}
              className="w-full rounded-xl border border-border bg-surface p-3 font-mono text-sm leading-relaxed focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary"
            />
          </Field>

          {error && (
            <div className="flex items-center gap-2 rounded-xl bg-danger/10 p-3 text-sm font-semibold text-danger">
              <AlertCircle className="size-5 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          <div className="flex justify-end gap-3 pt-2">
            <Button type="button" variant="ghost" onClick={onClose}>
              إلغاء
            </Button>
            <Button
              type="button"
              size="lg"
              disabled={loading || !rawInput.trim()}
              onClick={handleParseAndMatch}
              className="gap-2"
            >
              {loading ? <Loader2 className="size-5 animate-spin" /> : <Sparkles className="size-5" />}
              <span>معاينة ومطابقة الفاتورة</span>
            </Button>
          </div>
        </div>
      )}

      {step === 'review' && (
        <div className="mt-4 space-y-4">
          {/* Header Summary & Supplier */}
          <div className="grid grid-cols-1 gap-3 rounded-xl border border-border bg-surface/50 p-3.5 sm:grid-cols-3">
            <div>
              <label className="mb-1 block text-xs font-bold text-muted">المورد</label>
              {matchedSupplierId ? (
                <div className="flex items-center gap-2">
                  <span className="font-bold">{supplierName}</span>
                  <Badge tone="primary">مورد مسجل</Badge>
                </div>
              ) : (
                <div className="space-y-1">
                  <Input
                    value={supplierName}
                    onChange={(e) => setSupplierName(e.target.value)}
                    placeholder="اسم المورد الجديد"
                    className="h-9 text-sm font-bold"
                  />
                  <div className="flex items-center gap-1.5 text-xs text-amber-600">
                    <Badge tone="warn">مورد جديد سيتم إنشاؤه</Badge>
                  </div>
                </div>
              )}
            </div>

            <div>
              <label className="mb-1 block text-xs font-bold text-muted">رقم الفاتورة</label>
              <Input
                value={invoiceNo}
                onChange={(e) => setInvoiceNo(e.target.value)}
                placeholder="رقم الفاتورة"
                className="h-9 text-sm"
              />
            </div>

            <div>
              <label className="mb-1 block text-xs font-bold text-muted">تاريخ الفاتورة</label>
              <Input
                type="date"
                value={invoiceDate}
                onChange={(e) => setInvoiceDate(e.target.value)}
                className="h-9 text-sm"
              />
            </div>
          </div>

          {/* Stats Bar */}
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-bar px-4 py-2.5 text-white">
            <div className="flex items-center gap-3 text-sm">
              <span>إجمالي الأصناف: <b>{reviewItems.length}</b></span>
              <span className="text-white/60">|</span>
              <span className="text-emerald-300">مطابقة بالمخزن: <b>{matchedCount}</b></span>
              <span className="text-white/60">|</span>
              <span className="text-cyan-200">أصناف جديدة: <b>{newCount}</b></span>
            </div>
            <div className="text-base font-bold">
              إجمالي المشتريات: <b className="num text-xl">{shekel(totalInvoiceCost)}</b>
            </div>
          </div>

          {/* Review Table */}
          <div className="max-h-[50vh] overflow-auto rounded-xl border border-border">
            <table className="w-full text-sm">
              <thead className="sticky top-0 bg-bar text-xs text-white">
                <tr>
                  <th className="px-3 py-2 text-start">الحالة</th>
                  <th className="px-3 py-2 text-start">الصنف</th>
                  <th className="px-2 py-2 text-start">الوحدة</th>
                  <th className="px-2 py-2 text-start">عدد الحبات بداخلها</th>
                  <th className="px-2 py-2 text-start">الكمية</th>
                  <th className="px-2 py-2 text-start">سعر الشراء ₪</th>
                  <th className="px-2 py-2 text-start">سعر بيع الحبة ₪</th>
                  <th className="px-2 py-2 text-start">بونص</th>
                  <th className="px-3 py-2 text-start">الإجمالي ₪</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {reviewItems.map((item) => {
                  const lineTotal = item.isBonus ? 0 : lineAgorot(safeAgorot(item.unitPrice), item.qty);
                  const isNew = !item.matched;
                  return (
                    <tr
                      key={item.key}
                      className={cn(
                        'hover:bg-primary/5',
                        isNew ? 'bg-amber-500/5' : ''
                      )}
                    >
                      <td className="px-3 py-2.5">
                        {item.matched ? (
                          <div className="flex flex-col items-start gap-1">
                            {item.matched.matchedBy === 'barcode' || item.matched.matchedBy === 'code' ? (
                              <Badge tone="primary">مطابق</Badge>
                            ) : (
                              <Badge tone="warn">مطابق بالاسم — تأكد</Badge>
                            )}
                            {unitMismatch(item) && (
                              <span role="alert" className="flex items-center gap-1 rounded bg-warn-bg px-1.5 py-0.5 text-xs font-bold text-warn">
                                <AlertCircle className="size-3.5" />
                                الفاتورة: {item.original.packSize} حبة بالوحدة، والوحدة المختارة {item.matched.factor} — اختر الوحدة الصحيحة
                              </span>
                            )}
                            <button
                              type="button"
                              onClick={() => unlinkReviewItem(item.key)}
                              className="text-xs font-semibold text-primary underline underline-offset-2 hover:text-primary/80"
                            >
                              ليس هذا الصنف — صنف جديد
                            </button>
                          </div>
                        ) : (
                          <Badge tone="warn">جديد</Badge>
                        )}
                      </td>

                      <td className="px-3 py-2.5">
                        {isNew ? (
                          <Input
                            value={item.name}
                            onChange={(e) => updateReviewItem(item.key, { name: e.target.value })}
                            className="h-8 text-xs font-bold"
                          />
                        ) : (
                          <div>
                            <div className="font-bold">{item.name}</div>
                            {item.original.name !== item.name && (
                              <div className="text-xs text-muted">بالفاتورة: {item.original.name}</div>
                            )}
                          </div>
                        )}
                      </td>

                      <td className="px-2 py-2.5">
                        {isNew ? (
                          <Input
                            value={item.unitName}
                            onChange={(e) => updateReviewItem(item.key, { unitName: e.target.value })}
                            className="h-8 w-20 text-xs"
                          />
                        ) : (
                          <Select
                            value={item.matched!.unitId}
                            onChange={(e) => changeMatchedUnit(item.key, Number(e.target.value))}
                            className="h-8 w-28 text-xs"
                          >
                            {item.matched!.product.units.map((u) => (
                              <option key={u.id} value={u.id}>
                                {u.factor > 1 ? `${u.name} (${u.factor})` : u.name}
                              </option>
                            ))}
                          </Select>
                        )}
                      </td>

                      <td className="px-2 py-2.5">
                        {isNew ? (
                          <Input
                            type="number"
                            min={1}
                            value={item.packSize}
                            onChange={(e) => updateReviewItem(item.key, { packSize: Number(e.target.value) || 1 })}
                            className="h-8 w-20 text-center text-xs num"
                          />
                        ) : (
                          <span className="text-center font-mono">{item.packSize}</span>
                        )}
                      </td>

                      <td className="px-2 py-2.5">
                        <Input
                          type="number"
                          min={1}
                          value={item.qty}
                          onChange={(e) => updateReviewItem(item.key, { qty: Number(e.target.value) || 1 })}
                          className="h-8 w-16 text-center text-xs num"
                        />
                      </td>

                      <td className="px-2 py-2.5">
                        <Input
                          type="number"
                          step="0.01"
                          min={0}
                          value={item.unitPrice}
                          disabled={item.isBonus}
                          onChange={(e) => updateReviewItem(item.key, { unitPrice: Number(e.target.value) || 0 })}
                          className="h-8 w-20 text-center text-xs num"
                        />
                      </td>

                      <td className="px-2 py-2.5">
                        {isNew ? (
                          <Input
                            type="number"
                            step="0.1"
                            min={0}
                            value={item.retailPrice}
                            onChange={(e) => updateReviewItem(item.key, { retailPrice: Number(e.target.value) || 0 })}
                            className="h-8 w-20 text-center text-xs font-bold text-primary num"
                          />
                        ) : (
                          <span className="text-xs text-muted">—</span>
                        )}
                      </td>

                      <td className="px-2 py-2.5 text-center">
                        <input
                          type="checkbox"
                          checked={item.isBonus}
                          onChange={(e) => updateReviewItem(item.key, { isBonus: e.target.checked })}
                          className="size-4 rounded"
                        />
                      </td>

                      <td className="px-3 py-2.5">
                        <span className="font-bold num">{shekel(lineTotal)}</span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {error && (
            <div className="flex items-center gap-2 rounded-xl bg-danger/10 p-3 text-sm font-semibold text-danger">
              <AlertCircle className="size-5 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          <div className="flex items-center justify-between pt-2">
            <Button
              type="button"
              variant="outline"
              size="md"
              onClick={() => setStep('paste')}
              className="gap-2"
            >
              <ArrowRight className="size-4" />
              <span>رجوع لتعديل النص</span>
            </Button>

            <div className="flex items-center gap-3">
              <Button type="button" variant="ghost" onClick={onClose}>
                إلغاء
              </Button>
              <Button
                type="button"
                size="lg"
                disabled={loading}
                onClick={handleConfirmImport}
                className="gap-2 bg-emerald-700 hover:bg-emerald-800"
              >
                {loading ? (
                  <Loader2 className="size-5 animate-spin" />
                ) : (
                  <CheckCircle2 className="size-5" />
                )}
                <span>إنشاء الأصناف وتعبئة الفاتورة ({reviewItems.length})</span>
              </Button>
            </div>
          </div>
        </div>
      )}
    </Dialog>
  );
}
