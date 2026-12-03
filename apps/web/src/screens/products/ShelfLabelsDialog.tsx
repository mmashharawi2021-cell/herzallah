import { useState, useMemo } from 'react';
import { Printer, Tag, CheckSquare, Square, Eye } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogActions } from '@/components/ui/dialog';
import { Field, Input } from '@/components/ui/field';
import { Select } from '@/components/ui/controls';
import { esc, printHtml } from '@/lib/print';
import { generateBarcodeSvg } from '@/lib/barcode';
import { shekel } from '@/lib/format';
import type { Category, ProductRow, ShopInfo } from '@/lib/types';
import { useQuery } from '@tanstack/react-query';
import { fetchShop } from '@/lib/shop';
import { api } from '@/lib/api';

type LabelSize = '50x30' | 'a4';

interface SelectedItem {
  productId: number;
  productName: string;
  unitId: number;
  unitName: string;
  priceRetail: number;
  barcode: string;
  copies: number;
}

export function ShelfLabelsDialog({
  products,
  categories,
  onClose,
}: {
  products: ProductRow[];
  categories: Category[];
  onClose: () => void;
}) {
  const shop = useQuery({ queryKey: ['shop'], queryFn: fetchShop });
  const [size, setSize] = useState<LabelSize>('50x30');
  const [catFilter, setCatFilter] = useState('');
  const [searchFilter, setSearchFilter] = useState('');
  const [selectedMap, setSelectedMap] = useState<Record<string, SelectedItem>>({});

  // Filtered available product-unit options
  const availableItems = useMemo(() => {
    return products
      .filter((p) => p.active)
      .filter((p) => !catFilter || p.categoryId === Number(catFilter))
      .filter((p) => !searchFilter.trim() || p.name.includes(searchFilter.trim()) || p.code.includes(searchFilter.trim()))
      .flatMap((p) =>
        p.units.map((u) => ({
          key: `${p.id}-${u.id}`,
          productId: p.id,
          productName: p.name,
          categoryName: p.category,
          unitId: u.id,
          unitName: u.name,
          priceRetail: u.priceRetail,
          barcode: u.barcodes[0] ?? p.code,
        })),
      );
  }, [products, catFilter, searchFilter]);

  const toggleSelect = (item: (typeof availableItems)[number]) => {
    setSelectedMap((prev) => {
      const next = { ...prev };
      if (next[item.key]) {
        delete next[item.key];
      } else {
        next[item.key] = {
          productId: item.productId,
          productName: item.productName,
          unitId: item.unitId,
          unitName: item.unitName,
          priceRetail: item.priceRetail,
          barcode: item.barcode,
          copies: 1,
        };
      }
      return next;
    });
  };

  const selectAll = () => {
    const next = { ...selectedMap };
    for (const item of availableItems) {
      if (!next[item.key]) {
        next[item.key] = {
          productId: item.productId,
          productName: item.productName,
          unitId: item.unitId,
          unitName: item.unitName,
          priceRetail: item.priceRetail,
          barcode: item.barcode,
          copies: 1,
        };
      }
    }
    setSelectedMap(next);
  };

  const deselectAll = () => {
    setSelectedMap({});
  };

  const selectedList = Object.values(selectedMap);
  const totalLabels = selectedList.reduce((acc, item) => acc + item.copies, 0);

  const previewItem = selectedList[0] ?? availableItems[0];
  const shopName = shop.data?.shop?.name ?? 'حرز الله - عالم النظافة';

  const handlePrint = async () => {
    if (selectedList.length === 0) return;

    const labelsHtml = selectedList
      .flatMap((item) =>
        Array.from({ length: item.copies }).map(() => {
          const barcodeSvg = generateBarcodeSvg(item.barcode, 36);
          return `
            <div class="shelf-label">
              <div class="shop-title">${esc(shopName)}</div>
              <div class="item-name">${esc(item.productName)}</div>
              <div class="unit-badge">${esc(item.unitName)}</div>
              <div class="barcode-box">
                <div class="barcode-svg">${barcodeSvg}</div>
                <div class="barcode-text">${esc(item.barcode)}</div>
              </div>
              <div class="price-box">
                <span class="price-val">${shekel(item.priceRetail)}</span>
              </div>
            </div>
          `;
        }),
      )
      .join('\n');

    const isThermal = size === '50x30';
    const html = `
      <!DOCTYPE html>
      <html dir="rtl" lang="ar">
      <head>
        <meta charset="utf-8">
        <title>ملصقات أسعار الرفوف</title>
        <style>
          * { box-sizing: border-box; margin: 0; padding: 0; }
          body { font-family: 'Segoe UI', Tahoma, Cairo, Arial, sans-serif; background: #fff; color: #000; }
          @page {
            ${isThermal ? 'size: 50mm 30mm; margin: 0;' : 'size: A4 portrait; margin: 8mm 6mm;'}
          }
          ${
            isThermal
              ? `
            .shelf-label {
              width: 50mm;
              height: 30mm;
              padding: 2mm 3mm;
              page-break-after: always;
              display: flex;
              flex-direction: column;
              justify-content: space-between;
              text-align: center;
              overflow: hidden;
            }
          `
              : `
            .labels-container {
              display: grid;
              grid-template-columns: repeat(3, 1fr);
              gap: 3mm;
              justify-items: center;
            }
            .shelf-label {
              width: 64mm;
              height: 34mm;
              border: 1px dashed #cbd5e1;
              border-radius: 4px;
              padding: 2.5mm 3.5mm;
              display: flex;
              flex-direction: column;
              justify-content: space-between;
              text-align: center;
              page-break-inside: avoid;
              overflow: hidden;
            }
          `
          }
          .shop-title {
            font-size: 8.5pt;
            font-weight: 700;
            color: #475569;
            border-bottom: 1px solid #e2e8f0;
            padding-bottom: 1px;
            white-space: nowrap;
            overflow: hidden;
            text-overflow: ellipsis;
          }
          .item-name {
            font-size: 10.5pt;
            font-weight: 800;
            color: #0f172a;
            line-height: 1.15;
            margin-top: 1px;
            white-space: nowrap;
            overflow: hidden;
            text-overflow: ellipsis;
          }
          .unit-badge {
            font-size: 8pt;
            font-weight: 600;
            color: #64748b;
          }
          .barcode-box {
            display: flex;
            flex-direction: column;
            align-items: center;
            margin: 1px 0;
          }
          .barcode-svg {
            width: 100%;
            height: 18px;
          }
          .barcode-svg svg {
            width: 100%;
            height: 100%;
          }
          .barcode-text {
            font-family: monospace;
            font-size: 7.5pt;
            font-weight: bold;
            letter-spacing: 1px;
            color: #1e293b;
          }
          .price-box {
            border-top: 1.5px solid #0f172a;
            padding-top: 1px;
            display: flex;
            justify-content: center;
            align-items: baseline;
          }
          .price-val {
            font-size: 14pt;
            font-weight: 900;
            color: #000;
            font-family: 'Segoe UI', Tahoma, Arial, sans-serif;
          }
        </style>
      </head>
      <body>
        ${isThermal ? labelsHtml : `<div class="labels-container">${labelsHtml}</div>`}
      </body>
      </html>
    `;

    await printHtml(html);
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()} title="طباعة ملصقات أسعار الرفوف" className="w-[min(960px,calc(100vw-32px))]">
      <div className="space-y-4 short:space-y-2">
        {/* Controls Bar */}
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="مقاس الملصق">
            <Select value={size} onChange={(e) => setSize(e.target.value as LabelSize)}>
              <option value="50x30">ملصق حراري 50×30 مم (طابعة باركود)</option>
              <option value="a4">ورقة A4 شبكية (3 أعمدة × 8 صفوف)</option>
            </Select>
          </Field>
          <Field label="تصفية حسب التصنيف">
            <Select value={catFilter} onChange={(e) => setCatFilter(e.target.value)}>
              <option value="">كل التصنيفات</option>
              {categories.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="بحث بالاسم أو الكود">
            <Input placeholder="ابحث عن صنف…" value={searchFilter} onChange={(e) => setSearchFilter(e.target.value)} />
          </Field>
        </div>

        {/* Selection & Preview Area */}
        <div className="grid gap-4 lg:grid-cols-3">
          {/* Products List (2 cols) */}
          <div className="space-y-2 lg:col-span-2">
            <div className="flex items-center justify-between border-b border-border pb-2">
              <span className="text-sm font-bold text-muted">
                المتاح ({availableItems.length}) · المحدد ({selectedList.length}) · الإجمالي: {totalLabels} ملصق
              </span>
              <div className="flex gap-2">
                <Button size="md" variant="outline" onClick={selectAll}>
                  تحديد الكل
                </Button>
                <Button size="md" variant="outline" onClick={deselectAll}>
                  إلغاء التحديد
                </Button>
              </div>
            </div>

            <div className="max-h-[360px] space-y-1.5 overflow-y-auto pe-1 short:max-h-[170px]">
              {availableItems.map((item) => {
                const selected = !!selectedMap[item.key];
                return (
                  <div
                    key={item.key}
                    onClick={() => toggleSelect(item)}
                    className={`flex cursor-pointer items-center justify-between rounded-xl border p-2.5 transition-colors ${
                      selected ? 'border-primary bg-primary/5 text-ink' : 'border-border bg-surface hover:bg-canvas'
                    }`}
                  >
                    <div className="flex items-center gap-3">
                      {selected ? <CheckSquare className="size-5 text-primary" /> : <Square className="size-5 text-muted" />}
                      <div>
                        <div className="font-bold">{item.productName}</div>
                        <div className="text-xs text-muted">
                          {item.unitName} · باركود: <span className="font-mono">{item.barcode}</span>
                        </div>
                      </div>
                    </div>
                    <div className="flex items-center gap-3" onClick={(e) => e.stopPropagation()}>
                      <span className="num font-extrabold text-primary">{shekel(item.priceRetail)}</span>
                      {selected && (
                        <div className="flex items-center gap-1">
                          <span className="text-xs text-muted">نسخ:</span>
                          <input
                            type="number"
                            min="1"
                            max="99"
                            value={selectedMap[item.key]?.copies ?? 1}
                            onChange={(e) => {
                              const v = Math.max(1, Math.min(99, Number(e.target.value) || 1));
                              setSelectedMap((prev) => ({ ...prev, [item.key]: { ...prev[item.key]!, copies: v } }));
                            }}
                            className="h-8 w-14 rounded-lg border border-border bg-surface text-center font-bold outline-none focus:border-primary"
                          />
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
              {availableItems.length === 0 && <p className="py-8 text-center text-muted">لا توجد أصناف مطابقة للفلتر.</p>}
            </div>
          </div>

          {/* Real-time Label Preview (1 col) */}
          <div className="space-y-3 rounded-2xl border border-border bg-canvas p-4">
            <div className="flex items-center gap-2 font-extrabold text-primary">
              <Eye className="size-5" /> معاينة شكل الملصق
            </div>

            {previewItem ? (
              <div className="mx-auto flex h-[190px] w-[260px] flex-col justify-between rounded-xl border-2 border-dashed border-slate-400 bg-white p-3 text-center text-slate-900 shadow-md">
                <div className="truncate border-b border-slate-200 pb-1 text-xs font-bold text-slate-500">{shopName}</div>
                <div className="truncate text-base font-extrabold text-slate-950">{previewItem.productName}</div>
                <div className="text-xs font-semibold text-slate-600">الوحدة: {previewItem.unitName}</div>
                <div className="mx-auto w-full max-w-[200px]">
                  <div
                    className="h-7 w-full"
                    dangerouslySetInnerHTML={{ __html: generateBarcodeSvg(previewItem.barcode, 28) }}
                  />
                  <div className="font-mono text-[10px] font-bold text-slate-700">{previewItem.barcode}</div>
                </div>
                <div className="border-t-2 border-slate-900 pt-1 text-xl font-black text-black">
                  {shekel(previewItem.priceRetail)}
                </div>
              </div>
            ) : (
              <p className="py-12 text-center text-sm text-muted">اختر صنفاً لمعاينة ملصقه</p>
            )}

            <div className="rounded-xl bg-surface p-3 text-xs text-muted">
              💡 <b>ملاحظة:</b> في مقاس 50×30 مم، يُطبع كل ملصق في صفحة منفصلة للطابعات الحرارية مثل Xprinter و TSC. في مقاس A4، يتم توزيع الملصقات في شبكة جاهزة للقص.
            </div>
          </div>
        </div>

      </div>
      {/* Footer Actions: sticky, the print button is never cut at 1093 × 544 (3.7); printing is not paying → primary */}
      <DialogActions className="flex items-center justify-between gap-3">
        <div className="text-sm font-bold text-muted">
          إجمالي الملصقات المطلوب طباعتها: <span className="num text-base font-black text-primary">{totalLabels}</span>
        </div>
        <div className="flex gap-2">
          <Button variant="outline" onClick={onClose}>
            إلغاء
          </Button>
          <Button disabled={selectedList.length === 0} onClick={() => void handlePrint()}>
            <Printer className="size-5" /> طباعة الملصقات ({totalLabels})
          </Button>
        </div>
      </DialogActions>
    </Dialog>
  );
}
