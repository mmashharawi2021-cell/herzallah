import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Pencil, Power, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { useAuth } from '@/auth/AuthContext';
import { Button } from '@/components/ui/button';
import { NewBadge } from '@/components/NewFeatureHint';
import { markFeatureSeen } from '@/lib/whats-new';
import { Badge, Tabs } from '@/components/ui/controls';
import { Dialog } from '@/components/ui/dialog';
import { ErrorText } from '@/components/ui/field';
import { api } from '@/lib/api';
import { cn, dateText, shekel, timeText, todayText, TIER_LABELS } from '@/lib/format';
import type { Movement, ProductDetail } from '@/lib/types';
import { ProductFormDialog } from './ProductFormDialog';

type Tab = 'units' | 'batches' | 'movements';

export function ProductDetailDialog({ productId, onClose }: { productId: number; onClose: () => void }) {
  const { user } = useAuth();
  const isOwner = user?.role === 'owner';
  const qc = useQueryClient();
  const [tab, setTab] = useState<Tab>('units');
  const [editing, setEditing] = useState(false);
  const product = useQuery({ queryKey: ['product', productId], queryFn: () => api<ProductDetail>(`/api/products/${productId}`) });
  const lastCosts = useQuery({
    queryKey: ['product', productId, 'last-costs'],
    queryFn: () => api<{ bySupplier: { supplierId: number; supplierName: string; purchaseNumber: number; date: string; unitName: string; factor: number; unitCost: number; baseCostAgorot: number }[] }>(`/api/products/${productId}/last-costs`),
    enabled: isOwner && tab === 'units',
  });
  const movements = useQuery({ queryKey: ['product', productId, 'movements'], queryFn: () => api<Movement[]>(`/api/products/${productId}/movements`), enabled: tab === 'movements' });
  const toggle = useMutation({
    mutationFn: (active: boolean) => api(`/api/products/${productId}/active`, { body: { active } }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['products'] });
      void qc.invalidateQueries({ queryKey: ['product', productId] });
    },
  });

  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleteError, setDeleteError] = useState<string>();
  const [fractionOpen, setFractionOpen] = useState(false);
  const [subUnitName, setSubUnitName] = useState('غرام');
  const enableFractions = useMutation({
    mutationFn: () => api(`/api/products/${productId}/enable-fractions`, { body: { subUnitName, scale: 1000 } }),
    onSuccess: () => {
      setFractionOpen(false);
      setDeleteError(undefined);
      void qc.invalidateQueries({ queryKey: ['products'] });
      void qc.invalidateQueries({ queryKey: ['product', productId] });
      void qc.invalidateQueries({ queryKey: ['product-movements', productId] });
    },
    onError: (e) => setDeleteError(e instanceof Error ? e.message : 'تعذر تفعيل البيع بالكسور'),
  });
  const remove = useMutation({
    mutationFn: () => api(`/api/products/${productId}`, { method: 'DELETE' }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['products'] });
      void qc.invalidateQueries({ queryKey: ['dashboard'] });
      onClose();
    },
    onError: (e) => { setConfirmDelete(false); setDeleteError(e instanceof Error ? e.message : 'تعذر حذف الصنف'); },
  });

  const p = product.data;
  if (editing && p) return <ProductFormDialog product={p} onClose={() => setEditing(false)} onSaved={() => setEditing(false)} />;

  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={p ? <span className="flex flex-wrap items-center gap-3">{p.name} {!p.active && <Badge tone="danger">موقوف</Badge>}</span> : '…'}
      description={p ? `كود ${p.code}${p.category ? ` · ${p.category}` : ''} · المتوفر: ${p.qtyText}` : undefined}
      className="w-[min(1000px,calc(100vw-32px))]"
    >
      {product.isError && <ErrorText>تعذر تحميل الصنف</ErrorText>}
      {deleteError && <div className="mb-3"><ErrorText>{deleteError}</ErrorText></div>}
      {p && (
        <>
          <div className="mb-4 flex flex-wrap items-center gap-3">
            <Tabs<Tab>
              value={tab}
              onChange={setTab}
              items={[
                { key: 'units', label: 'الوحدات والأسعار' },
                { key: 'batches', label: 'دفعات الصلاحية', count: p.batches.filter((b) => b.qtyRemaining > 0).length },
                { key: 'movements', label: 'حركة الصنف' },
              ]}
            />
            {isOwner && (
              <div className="ms-auto flex flex-wrap items-center gap-2">
                {!confirmDelete ? (
                  <Button variant="danger" onClick={() => { setDeleteError(undefined); setConfirmDelete(true); }}>
                    <Trash2 className="size-5" /> حذف الصنف
                  </Button>
                ) : (
                  <>
                    <span className="font-bold text-danger">حذف «{p.name}» نهائياً؟</span>
                    <Button variant="danger" disabled={remove.isPending} onClick={() => remove.mutate()}>
                      <Trash2 className="size-5" /> نعم، احذف
                    </Button>
                    <Button variant="ghost" onClick={() => setConfirmDelete(false)}>تراجع</Button>
                  </>
                )}
                <Button variant="outline" onClick={() => toggle.mutate(!p.active)} disabled={toggle.isPending}>
                  <Power className="size-5" /> {p.active ? 'إيقاف الصنف' : 'تفعيل الصنف'}
                </Button>
                {p.units.every((u) => u.factor < 1000) && (
                  <Button variant="outline" onClick={() => { if (user) markFeatureSeen(user.id, 'v160.enable_fractions'); setFractionOpen((v) => !v); }}>
                    تفعيل البيع بالكسور <NewBadge featureId="v160.enable_fractions" />
                  </Button>
                )}
                <Button onClick={() => setEditing(true)}>
                  <Pencil className="size-5" /> تعديل
                </Button>
              </div>
            )}
          </div>
          {isOwner && fractionOpen && (
            <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-primary/30 bg-primary/5 px-4 py-3">
              <div className="text-sm font-bold text-primary">
                سيُقسّم الصنف إلى 1000 وحدة فرعية (مثل 1 كيلو = 1000 غرام) لبيع 0.5 أو 0.25 دون تغيير قيمة المخزون أو التكلفة.
              </div>
              <div className="flex items-center gap-2">
                <select value={subUnitName} onChange={(e) => setSubUnitName(e.target.value)} className="h-10 rounded-lg border border-border bg-surface px-3 font-bold">
                  <option value="غرام">غرام (للوزن / الكيلو)</option>
                  <option value="مل">مل (للسوائل / اللتر)</option>
                  <option value="جزء">جزء</option>
                </select>
                <Button variant="pay" disabled={enableFractions.isPending} onClick={() => enableFractions.mutate()}>تأكيد التفعيل</Button>
                <Button variant="ghost" onClick={() => setFractionOpen(false)}>إلغاء</Button>
              </div>
            </div>
          )}

          {isOwner && (
            <div className="mb-4 grid grid-cols-3 gap-3">
              <div className="rounded-xl bg-canvas px-4 py-3"><div className="text-sm font-bold text-muted">متوسط التكلفة (للوحدة الأساسية)</div><div className="num text-xl font-extrabold">{shekel(p.avgCost ?? 0)}</div></div>
              <div className="rounded-xl bg-canvas px-4 py-3"><div className="text-sm font-bold text-muted">قيمة المخزون</div><div className="num text-xl font-extrabold">{shekel(p.stockValue ?? 0)}</div></div>
              <div className="rounded-xl bg-canvas px-4 py-3"><div className="text-sm font-bold text-muted">آخر سعر شراء</div><div className="text-xl font-extrabold"><span className="num">{shekel(p.lastCostAgorot ?? 0)}</span> <span className="text-base text-muted">لـ {p.lastCostBaseQty} وحدة</span></div></div>
            </div>
          )}

          {tab === 'units' && (
            <table className="w-full text-base">
              <thead className="border-b-2 border-border text-muted">
                <tr><th className="py-2 text-start">الوحدة</th><th className="py-2 text-start">عدد الحبات</th><th className="py-2 text-start">{TIER_LABELS.retail}</th><th className="py-2 text-start">{TIER_LABELS.wholesale}</th><th className="py-2 text-start">{TIER_LABELS.super_wholesale}</th><th className="py-2 text-start">الباركودات</th></tr>
              </thead>
              <tbody>
                {p.units.map((u) => (
                  <tr key={u.id} className="border-b border-border">
                    <td className="py-2.5 font-bold">{u.name}</td>
                    <td className="py-2.5">{u.factor}</td>
                    <td className="py-2.5"><span className="num font-bold">{shekel(u.priceRetail)}</span></td>
                    <td className="py-2.5"><span className="num font-bold">{shekel(u.priceWholesale)}</span></td>
                    <td className="py-2.5"><span className="num font-bold">{shekel(u.priceSuperWholesale)}</span></td>
                    <td className="py-2.5">
                      <div className="flex flex-wrap gap-1">{u.barcodes.length ? u.barcodes.map((b) => <Badge key={b}><span className="num">{b}</span></Badge>) : <span className="text-muted">—</span>}</div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          {isOwner && tab === 'units' && lastCosts.data && lastCosts.data.bySupplier.length > 0 && (
            <div className="mt-5">
              <h3 className="mb-2 text-lg font-extrabold text-primary">أسعار الموردين (آخر شراء من كل مورد)</h3>
              <table className="w-full text-base">
                <thead className="border-b-2 border-border text-muted">
                  <tr>
                    <th className="py-2 text-start">المورد</th>
                    <th className="py-2 text-start">التاريخ</th>
                    <th className="py-2 text-start">فاتورة</th>
                    <th className="py-2 text-start">الوحدة</th>
                    <th className="py-2 text-start">آخر سعر شراء</th>
                    <th className="py-2 text-start">للحبة</th>
                  </tr>
                </thead>
                <tbody>
                  {lastCosts.data.bySupplier.map((s) => (
                    <tr key={s.supplierId} className="border-b border-border">
                      <td className="py-2 font-bold">{s.supplierName}</td>
                      <td className="py-2"><span className="num">{dateText(s.date)}</span></td>
                      <td className="py-2"><span className="num">#{s.purchaseNumber}</span></td>
                      <td className="py-2">{s.unitName}{s.factor > 1 ? ` (×${s.factor})` : ''}</td>
                      <td className="py-2"><span className="num font-bold">{shekel(s.unitCost)}</span></td>
                      <td className="py-2"><span className="num text-muted">{shekel(s.baseCostAgorot)}</span></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {tab === 'batches' && (
            p.batches.length === 0 ? (
              <p className="py-6 text-center text-lg text-muted">{p.trackExpiry ? 'لا توجد دفعات بعد.' : 'هذا الصنف لا يتتبع الصلاحية.'}</p>
            ) : (
              <table className="w-full text-base">
                <thead className="border-b-2 border-border text-muted">
                  <tr><th className="py-2 text-start">تاريخ الانتهاء</th><th className="py-2 text-start">المستلم</th><th className="py-2 text-start">المتبقي</th><th className="py-2 text-start">المصدر</th><th className="py-2 text-start">تاريخ الإدخال</th></tr>
                </thead>
                <tbody>
                  {p.batches.map((b) => {
                    const soon = b.expiryDate && b.qtyRemaining > 0 && (new Date(b.expiryDate).getTime() - Date.now()) / 86_400_000 <= 30;
                    return (
                      <tr key={b.id} className={cn('border-b border-border', b.qtyRemaining === 0 && 'text-muted')}>
                        <td className="py-2.5">{b.expiryDate ? <Badge tone={soon ? 'warn' : 'muted'}><span className="num">{dateText(b.expiryDate)}</span></Badge> : '—'}</td>
                        <td className="py-2.5">{b.receivedText}</td>
                        <td className="py-2.5 font-bold">{b.qtyRemaining === 0 ? 'نفدت' : b.qtyText}</td>
                        <td className="py-2.5">{{ purchase: 'شراء', opening: 'رصيد افتتاحي', adjustment: 'جرد' }[b.sourceType] ?? b.sourceType}</td>
                        <td className="py-2.5"><span className="num">{todayText(new Date(b.createdAt))}</span></td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )
          )}

          {tab === 'movements' && (
            <div className="max-h-[50vh] overflow-y-auto">
              <table className="w-full text-base">
                <thead className="sticky top-0 border-b-2 border-border bg-surface text-muted">
                  <tr>
                    <th className="py-2 text-start">التاريخ</th><th className="py-2 text-start">الحركة</th><th className="py-2 text-start">المستند</th>
                    <th className="py-2 text-start">وارد</th><th className="py-2 text-start">منصرف</th><th className="py-2 text-start">الرصيد</th>
                    {isOwner && <th className="py-2 text-start">القيمة</th>}
                    <th className="py-2 text-start">المستخدم</th>
                  </tr>
                </thead>
                <tbody>
                  {movements.data?.map((m) => (
                    <tr key={m.id} className="border-b border-border">
                      <td className="py-2"><span className="num">{todayText(new Date(m.createdAt))} {timeText(m.createdAt)}</span></td>
                      <td className="py-2 font-bold">{m.label}</td>
                      <td className="py-2"><span className="num">{m.docNumber ?? '—'}</span></td>
                      <td className="py-2 font-bold text-primary">{m.inText}</td>
                      <td className="py-2 font-bold">{m.outText}</td>
                      <td className="py-2 font-extrabold">{m.balanceText}</td>
                      {isOwner && <td className="py-2"><span className={cn('num', (m.value ?? 0) < 0 && 'text-danger')}>{shekel(m.value ?? 0)}</span></td>}
                      <td className="py-2 text-muted">{m.user}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {movements.data?.length === 0 && <p className="py-6 text-center text-muted">لا توجد حركات.</p>}
            </div>
          )}
        </>
      )}
    </Dialog>
  );
}
