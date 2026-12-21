import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, CalendarClock, ChevronDown, Coins, HandCoins, PackageMinus, Receipt, ShieldAlert, ShieldCheck, TrendingUp, Truck, Warehouse } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Card, CardHeader } from '@/components/ui/card';
import { ErrorText } from '@/components/ui/field';
import { api } from '@/lib/api';
import { cn, dateText, money, shekel, TIER_LABELS, timeText } from '@/lib/format';
import type { Dashboard } from '@/lib/types';

function Kpi({ title, value, icon, tone = 'ink', children }: { title: string; value: string; icon: ReactNode; tone?: 'ink' | 'primary' | 'danger'; children?: ReactNode }) {
  return (
    <Card className="p-5">
      <div className="flex items-center gap-2 text-base font-bold text-muted">
        <span className="text-primary">{icon}</span>
        {title}
      </div>
      <div className={cn('num mt-2 text-3xl font-extrabold', tone === 'danger' ? 'text-danger' : tone === 'primary' ? 'text-primary' : 'text-ink')}>{value}</div>
      {children && <div className="mt-3 space-y-1 border-t border-border pt-3 text-base">{children}</div>}
    </Card>
  );
}

function Line({ label, value, className }: { label: ReactNode; value: ReactNode; className?: string }) {
  return (
    <div className={cn('flex items-center justify-between gap-3', className)}>
      <span className="text-muted">{label}</span>
      <span className="num whitespace-nowrap font-bold">{value}</span>
    </div>
  );
}

/** A briefing row: the name, then its details in plain text with only the numbers in `num` (3.8). */
function BriefItem({ name, children }: { name: string; children: ReactNode }) {
  return (
    <div className="border-b border-dashed border-border py-1.5 last:border-0">
      <div className="font-bold">{name}</div>
      <div className="text-base text-muted">{children}</div>
    </div>
  );
}

function Empty({ children }: { children: ReactNode }) {
  return <p className="px-5 py-8 text-center text-lg text-muted">{children}</p>;
}

export function DashboardScreen() {
  const [briefingOpen, setBriefingOpen] = useState(true);
  const q = useQuery({ queryKey: ['dashboard'], queryFn: () => api<Dashboard>('/api/dashboard'), refetchInterval: 30_000 });
  if (q.isLoading) return <div className="grid min-h-[50vh] place-items-center text-xl text-muted">جارٍ التحميل…</div>;
  if (q.isError || !q.data) return <ErrorText>تعذر تحميل لوحة التحكم.</ErrorText>;
  const d = q.data;
  const o = d.owner;
  const salesCount = d.sales.reduce((a, s) => a + s.count, 0);

  return (
    <div className="space-y-5">
      <div className="flex items-baseline gap-3">
        <h1 className="text-3xl font-extrabold text-primary">لوحة التحكم</h1>
        <span className="text-lg text-muted">
          ملخص يوم <span className="num">{dateText(d.date)}</span>
        </span>
      </div>

      {o && <Card className="overflow-hidden border-2 border-primary/20">
        <button className="flex w-full items-center gap-3 bg-primary px-5 py-3 text-start text-white" onClick={() => setBriefingOpen((value) => !value)} aria-expanded={briefingOpen}>
          <span className="text-xl font-extrabold">نبض المحل اليومي</span><span className="text-white/70">صلاحية قريبة · نواقص تُباع بسرعة · ديون متأخرة</span><ChevronDown className={cn('ms-auto size-5 transition', briefingOpen && 'rotate-180')}/>
        </button>
        {briefingOpen && <div className="grid gap-0 divide-y divide-border lg:grid-cols-3 lg:divide-x lg:divide-x-reverse lg:divide-y-0">
          <div className="p-4"><h3 className="flex items-center gap-2 font-extrabold text-warn"><CalendarClock className="size-5"/>تنتهي صلاحيتها خلال 30 يوماً <span className="num">({o.smartBriefing.criticalExpiry.count})</span></h3>{o.smartBriefing.criticalExpiry.items.length?o.smartBriefing.criticalExpiry.items.map((item)=><BriefItem key={`${item.name}-${item.daysLeft}`} name={item.name}>{item.daysLeft<=0?'انتهت صلاحيتها':<>تنتهي بعد <span className="num font-bold text-ink">{item.daysLeft}</span> يوم</>} · الكمية: {item.qtyText}</BriefItem>):<p className="mt-2 text-muted">لا توجد دفعات تنتهي خلال 30 يوماً.</p>}</div>
          <div className="p-4"><h3 className="flex items-center gap-2 font-extrabold text-warn"><PackageMinus className="size-5"/>نواقص تُباع بسرعة</h3>{o.smartBriefing.fastLowStock.length?o.smartBriefing.fastLowStock.map((item)=><BriefItem key={item.productId} name={item.name}>بيع آخر 30 يوماً: {item.sold30Text} · المتوفر: {item.qtyText}</BriefItem>):<p className="mt-2 text-muted">لا توجد نواقص سريعة الحركة حالياً.</p>}</div>
          <div className="p-4"><h3 className="flex items-center gap-2 font-extrabold text-danger"><HandCoins className="size-5"/>ديون مضى عليها أكثر من 30 يوماً</h3>{o.smartBriefing.overdueReceivables.length?o.smartBriefing.overdueReceivables.map((item)=><Line key={item.customerId} label={item.name} value={shekel(item.overdue)}/>):<p className="mt-2 text-muted">لا توجد ديون أقدم من 30 يوماً.</p>}</div>
        </div>}
      </Card>}

      {/* KPIs */}
      <section className={cn('grid gap-4', o ? 'grid-cols-2 lg:grid-cols-3' : 'grid-cols-2 xl:grid-cols-4')}>
        <Kpi title="مبيعات اليوم" value={shekel(d.salesTotal)} icon={<Receipt className="size-5" />} tone="primary">
          {d.sales.map((s) => (
            <Line key={s.tier} label={`${TIER_LABELS[s.tier]} (${s.count})`} value={shekel(s.total)} />
          ))}
        </Kpi>
        {o ? (
          <>
            <Kpi title="ربح المبيعات اليوم (قبل المصاريف)" value={shekel(o.grossProfit)} icon={<TrendingUp className="size-5" />} tone={o.grossProfit < 0 ? 'danger' : 'primary'}>
              <Line label="صافي بعد المصاريف" value={shekel(o.netProfit)} />
              {o.costVariance !== 0 && <Line label="فروقات التكلفة" value={shekel(o.costVariance)} />}
              {o.stockAdjustments !== 0 && <Line label="تلف وفروقات جرد" value={shekel(o.stockAdjustments)} />}
            </Kpi>
            <Kpi title="مصاريف اليوم" value={shekel(o.expenses)} icon={<Receipt className="size-5" />}>
              <div className="text-xs text-muted">تُخصم من الصندوق/المحفظة المختارة وتدخل في الصافي الشهري (السحوبات الشخصية من «سحب المالك»).</div>
            </Kpi>
            <Kpi title="الديون في السوق" value={shekel(o.receivables)} icon={<HandCoins className="size-5" />} tone="danger">
              <Line label="مبيعات اليوم الآجلة" value={shekel(d.sales.reduce((a, s) => a + s.onAccount, 0))} />
            </Kpi>
            <Kpi title="على المحل للموردين" value={shekel(o.payables)} icon={<Truck className="size-5" />} tone="danger" />
            <Kpi title="قيمة المخزون بالتكلفة" value={shekel(o.stockValue)} icon={<Warehouse className="size-5" />} />
          </>
        ) : (
          <>
            <Kpi title="عدد فواتير اليوم" value={String(salesCount)} icon={<Receipt className="size-5" />} />
            <Kpi title="أصناف تحت حد النقص" value={String(d.lowStock.length)} icon={<PackageMinus className="size-5" />} />
            <Kpi title="أصناف قريبة الانتهاء" value={String(d.expiring.length)} icon={<CalendarClock className="size-5" />} />
          </>
        )}
      </section>

      <section className={cn('grid gap-4', o ? 'xl:grid-cols-[1fr_2fr]' : '')}>
        {o && (
          <Card className={cn(o.ownerPin.alert && 'border-2 border-warn')}>
            <CardHeader
              title="استخدام رمز المالك اليوم"
              icon={o.ownerPin.alert ? <ShieldAlert className="size-6 text-warn" /> : <ShieldCheck className="size-6" />}
            />
            <div className="p-5">
              <div className="flex items-baseline gap-2">
                <span className={cn('num text-5xl font-extrabold', o.ownerPin.alert ? 'text-warn' : 'text-ink')}>{o.ownerPin.count}</span>
                <span className="text-lg text-muted">مرة · حد التنبيه {o.ownerPin.threshold}</span>
              </div>
              {o.ownerPin.alert && (
                <p className="mt-3 flex items-center gap-2 rounded-xl bg-warn-bg px-4 py-3 text-base font-bold text-warn">
                  <AlertTriangle className="size-5 shrink-0" /> استخدام متكرر لرمز المالك اليوم — راجع سجل العمليات.
                </p>
              )}
              {o.ownerPin.count > 0 ? (
                <div className="mt-4 grid grid-cols-2 gap-4 text-base">
                  <div>
                    <div className="mb-1 font-bold text-muted">من طلبه</div>
                    {o.ownerPin.byUser.map((u) => <Line key={u.userId} label={u.name} value={u.count} />)}
                  </div>
                  <div>
                    <div className="mb-1 font-bold text-muted">لأي عملية</div>
                    {o.ownerPin.byAction.map((a) => <Line key={a.action} label={a.label} value={a.count} />)}
                  </div>
                </div>
              ) : (
                <p className="mt-3 text-base text-muted">لم يُستخدم رمز المالك اليوم.</p>
              )}
            </div>
          </Card>
        )}

        <Card>
          <CardHeader title="أرصدة الصناديق الآن" icon={<Coins className="size-6" />} />
          {d.boxes.length === 0 ? (
            <Empty>لا يوجد يوم مفتوح.</Empty>
          ) : (
            <div className="grid grid-cols-2 gap-3 p-5 lg:grid-cols-3">
              {d.boxes.map((b) => (
                <div key={b.methodId} className="rounded-xl border border-border bg-canvas px-4 py-3">
                  <div className="text-base font-bold text-muted">{b.name}</div>
                  <div className={cn('num mt-1 text-2xl font-extrabold', b.amount < 0 && 'text-danger')}>{money(b.amount, b.currency)}</div>
                </div>
              ))}
            </div>
          )}
        </Card>
      </section>

      <section className="grid gap-4 xl:grid-cols-2">
        <Card>
          <CardHeader title={`أصناف تحت حد النقص (${d.lowStock.length})`} icon={<PackageMinus className="size-6" />} />
          {d.lowStock.length === 0 ? (
            <Empty>لا توجد نواقص.</Empty>
          ) : (
            <table className="w-full text-base">
              <thead>
                <tr className="border-b border-border text-muted"><th className="px-5 py-2 text-start">الصنف</th><th className="px-3 py-2 text-start">المتوفر</th><th className="px-3 py-2 text-start">حد النقص</th></tr>
              </thead>
              <tbody>
                {d.lowStock.map((p) => (
                  <tr key={p.productId} className="border-b border-border last:border-0">
                    <td className="px-5 py-2.5 font-bold">{p.name}</td>
                    <td className="px-3 py-2.5"><span className="rounded-lg bg-warn-bg px-2 py-0.5 font-bold text-warn">⚠ {p.qtyText}</span></td>
                    <td className="px-3 py-2.5 text-muted">{p.minText}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>

        <Card>
          <CardHeader title={`أصناف قريبة الانتهاء (${d.expiring.length})`} icon={<CalendarClock className="size-6" />} />
          {d.expiring.length === 0 ? (
            <Empty>لا توجد أصناف قريبة الانتهاء.</Empty>
          ) : (
            <table className="w-full text-base">
              <thead>
                <tr className="border-b border-border text-muted"><th className="px-5 py-2 text-start">الصنف</th><th className="px-3 py-2 text-start">الكمية</th><th className="px-3 py-2 text-start">ينتهي في</th><th className="px-3 py-2 text-start">المتبقي</th></tr>
              </thead>
              <tbody>
                {d.expiring.map((b) => (
                  <tr key={b.batchId} className="border-b border-border last:border-0">
                    <td className="px-5 py-2.5 font-bold">{b.name}</td>
                    <td className="px-3 py-2.5">{b.qtyText}</td>
                    <td className="num px-3 py-2.5">{dateText(b.expiryDate)}</td>
                    <td className="px-3 py-2.5">
                      <span className={cn('rounded-lg px-2 py-0.5 font-bold', b.daysLeft <= 30 ? 'bg-warn-bg text-warn' : 'text-muted')}>
                        {b.daysLeft < 0 ? 'منتهي' : `${b.daysLeft} يوماً`}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>
      </section>

      <Card>
        <CardHeader title="آخر الفواتير" icon={<Receipt className="size-6" />} />
        {d.recentInvoices.length === 0 ? (
          <Empty>لا توجد فواتير بعد.</Empty>
        ) : (
          <table className="w-full text-base">
            <thead>
              <tr className="border-b border-border text-muted">
                <th className="px-5 py-2 text-start">رقم</th><th className="px-3 py-2 text-start">الوقت</th><th className="px-3 py-2 text-start">العميل</th>
                <th className="px-3 py-2 text-start">النوع</th><th className="px-3 py-2 text-start">الصافي</th><th className="px-3 py-2 text-start">على الحساب</th><th className="px-3 py-2 text-start">الكاشير</th>
              </tr>
            </thead>
            <tbody>
              {d.recentInvoices.map((i) => (
                <tr key={i.id} className="border-b border-border last:border-0 even:bg-canvas/60">
                  <td className="num px-5 py-2.5 font-bold">{i.number}</td>
                  <td className="num px-3 py-2.5">{timeText(i.time)}</td>
                  <td className="px-3 py-2.5 font-bold">{i.customer}</td>
                  <td className="px-3 py-2.5">{TIER_LABELS[i.tier]}</td>
                  <td className="num px-3 py-2.5 font-extrabold">{shekel(i.total)}</td>
                  <td className={cn('num px-3 py-2.5 font-bold', i.onAccount > 0 ? 'text-danger' : 'text-muted')}>{i.onAccount > 0 ? shekel(i.onAccount) : '—'}</td>
                  <td className="px-3 py-2.5 text-muted">{i.user}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
    </div>
  );
}
