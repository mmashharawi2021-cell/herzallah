import { useQuery } from '@tanstack/react-query';
import { CalendarDays, Copy, FileText, FileSpreadsheet, PackagePlus, Printer } from 'lucide-react';
import { useState } from 'react';
import { useAuth } from '@/auth/AuthContext';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Field, Input } from '@/components/ui/field';
import { api, downloadFile } from '@/lib/api';
import { cn, dateText, shekel, timeText } from '@/lib/format';
import { printDoc, reportHtml, savePdf } from '@/lib/print';
import type { ScreenKey } from '../AppShell';
import type { ShopInfo, SuggestedPurchaseDraft } from '@/lib/types';

type ReportId = 'profit-loss'|'debt-aging'|'inventory'|'top-performance'|'audit'|'close-variances'|'payment-methods'|'item-movement'|'party-statement'|'purchases'|'returns-adjustments'|'cash-movements'|'reorder'|'dead-stock'|'customer-profitability';
type Cell = string|number|null;
type Result = { id:ReportId;title:string;from:string;to:string;columns:{key:string;label:string;type?:string}[];rows:Record<string,Cell>[];summary?:Record<string,number>;note?:string };
type Option = { id:number;name:string;code?:string;role?:string };
const REPORTS: {id:ReportId;label:string;group:string;owner?:boolean}[] = [
  {id:'profit-loss',label:'الأرباح والخسائر',group:'مالية',owner:true},{id:'customer-profitability',label:'تحليل ربحية العملاء',group:'مالية',owner:true},{id:'debt-aging',label:'الديون وأعمارها',group:'مالية'},
  {id:'inventory',label:'المخزون وقيمته',group:'مخزون',owner:true},{id:'dead-stock',label:'الأصناف الراكدة',group:'مخزون'},{id:'top-performance',label:'الأكثر مبيعاً وربحاً والأقل حركة',group:'مبيعات'},
  {id:'audit',label:'سجل العمليات',group:'رقابة'},{id:'close-variances',label:'فروقات إغلاق الصندوق',group:'صندوق'},
  {id:'payment-methods',label:'المبيعات حسب طريقة الدفع',group:'مبيعات'},{id:'item-movement',label:'حركة الصنف',group:'مخزون'},
  {id:'party-statement',label:'كشف حساب عميل أو مورد',group:'ذمم'},{id:'purchases',label:'المشتريات حسب المورد',group:'مشتريات',owner:true},
  {id:'returns-adjustments',label:'المرتجعات والتلف وفروقات الجرد',group:'مخزون'},{id:'cash-movements',label:'حركة الصندوق اليومية',group:'صندوق'},
  {id:'reorder',label:'اقتراح طلبية',group:'مخزون'},
];
const iso=(d:Date)=>`${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
const SELECT='h-11 rounded-xl border-2 border-border bg-surface px-3 text-base font-bold outline-none focus:border-primary';
const SUMMARY_LABELS:Record<string,string>={sales:'المبيعات',returns:'المرتجعات',cogs:'تكلفة البضاعة',grossProfit:'مجمل الربح',expenses:'المصاريف',adjustments:'التلف وفروقات الجرد',netProfit:'صافي الربح',stockValue:'قيمة المخزون',count:'عدد الأصناف',totalSales:'إجمالي المبيعات',totalCogs:'إجمالي التكلفة',totalProfit:'إجمالي الأرباح'};

export function ReportsScreen({onNavigate}:{onNavigate:(screen:ScreenKey)=>void}){
  const {user}=useAuth();const now=new Date();const [id,setId]=useState<ReportId>('debt-aging');
  const [from,setFrom]=useState(iso(new Date(now.getFullYear(),now.getMonth(),1)));const [to,setTo]=useState(iso(now));
  const [group,setGroup]=useState<'daily'|'monthly'>('daily');const [userId,setUserId]=useState('');const [action,setAction]=useState('');
  const [productId,setProductId]=useState('');const [partyType,setPartyType]=useState<'customer'|'supplier'>('customer');const [partyId,setPartyId]=useState('');
  const available=REPORTS.filter(r=>!r.owner||user?.role==='owner');
  const products=useQuery({queryKey:['report-products'],queryFn:()=>api<Option[]>('/api/products'),enabled:id==='item-movement'});
  const users=useQuery({queryKey:['auth-users'],queryFn:()=>api<Option[]>('/api/auth/users'),enabled:id==='audit'});
  const parties=useQuery({queryKey:['report-parties',partyType],queryFn:()=>api<Option[]>(`/api/${partyType==='customer'?'customers':'suppliers'}`),enabled:id==='party-statement'});
  const params=new URLSearchParams({from,to,...(id==='profit-loss'?{group}:{}),...(userId?{userId}:{}),...(action?{action}:{}),...(productId?{productId}:{}),...(id==='party-statement'&&partyId?{partyType,partyId}:{})});
  const query=useQuery({queryKey:['report',id,params.toString()],queryFn:()=>api<Result>(`/api/reports/${id}?${params}`),enabled:from<=to});
  const shop=useQuery({queryKey:['shop'],queryFn:()=>api<ShopInfo>('/api/shop')});
  const groups=[...new Set(available.map(r=>r.group))];
  const preset=(kind:'today'|'week'|'month')=>{const d=new Date();setTo(iso(d));if(kind==='today')setFrom(iso(d));else if(kind==='week'){const start=new Date(d);start.setDate(d.getDate()-((d.getDay()+6)%7));setFrom(iso(start))}else setFrom(iso(new Date(d.getFullYear(),d.getMonth(),1)))};
  const display=(value:Cell,type?:string)=>{if(value===null||value==='')return '—';if(type==='money'&&typeof value==='number')return shekel(value);if(type==='date'&&typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value))return dateText(value);if(type==='datetime'&&typeof value==='number')return `${dateText(iso(new Date(value)))} ${timeText(value)}`;return String(value)};
  const print=()=>query.data&&printDoc(reportHtml(query.data,shop.data?.shop??null));
  const pdf=()=>query.data&&savePdf(reportHtml(query.data,shop.data?.shop??null),`${query.data.title}-${from}-${to}.pdf`);
  const supplierOrders=id==='reorder'&&query.data?[...query.data.rows.reduce((groups,row)=>{const supplier=String(row.supplier??'بدون مورد سابق');const items=groups.get(supplier)??[];items.push(row);groups.set(supplier,items);return groups},new Map<string,Record<string,Cell>[]>())]:[];
  const copyOrder=async(supplier:string,items:Record<string,Cell>[])=>{const lines=[`السلام عليكم ${supplier}،`,`نرجو تجهيز الطلبية التالية:`,...items.map((item,index)=>`${index+1}. ${item.name} — ${item.cartons} ${item.unitName}`),'وشكراً لكم.'];await navigator.clipboard.writeText(lines.join('\n'))};
  return <div className="grid min-h-[calc(100vh-120px)] grid-cols-[300px_minmax(0,1fr)] gap-4">
    <Card className="overflow-hidden"><h1 className="border-b border-border p-4 text-2xl font-extrabold text-primary">التقارير</h1><div className="max-h-[calc(100vh-190px)] overflow-y-auto p-2">{groups.map(category=><div key={category} className="mb-3"><div className="px-3 py-1 text-sm font-extrabold text-muted">{category}</div>{available.filter(r=>r.group===category).map(report=><button key={report.id} onClick={()=>{setId(report.id);setPartyId('')}} className={cn('w-full rounded-lg px-3 py-2 text-start font-bold',id===report.id?'bg-primary text-white':'hover:bg-canvas')}>{report.label}</button>)}</div>)}</div></Card>
    <div className="min-w-0 space-y-4"><Card className="p-4"><div className="flex flex-wrap items-end gap-3"><div className="me-auto"><h2 className="text-2xl font-extrabold">{available.find(r=>r.id===id)?.label}</h2><p className="text-muted">فلترة وطباعة وتصدير خلال الفترة المحددة</p></div>
      <div className="flex gap-1"><Button variant="outline" onClick={()=>preset('today')}>اليوم</Button><Button variant="outline" onClick={()=>preset('week')}>هذا الأسبوع</Button><Button variant="outline" onClick={()=>preset('month')}>هذا الشهر</Button></div>
      <Field label="من"><Input className="h-11 w-40 num" type="date" value={from} onChange={e=>setFrom(e.target.value)}/></Field><Field label="إلى"><Input className="h-11 w-40 num" type="date" value={to} onChange={e=>setTo(e.target.value)}/></Field>
      <Button variant="outline" disabled={!query.data} onClick={print}><Printer className="size-5"/>طباعة A4</Button><Button variant="outline" disabled={!query.data} onClick={pdf}><FileText className="size-5"/>تصدير PDF</Button><Button variant="outline" disabled={!query.data} onClick={()=>void downloadFile(`/api/reports/${id}.xlsx?${params}`,`${query.data?.title??'تقرير'}.xlsx`)}><FileSpreadsheet className="size-5"/>Excel</Button>
    </div>{supplierOrders.length>0&&<div className="mt-3 flex flex-wrap gap-3 rounded-xl bg-warn-bg p-3">{supplierOrders.map(([supplier,items])=>{const supplierId=(items[0]?.supplierId as number)||null;return <div key={supplier} className="flex flex-wrap items-center gap-2 rounded-lg bg-surface/80 p-1.5 border border-border"><Button variant="outline" onClick={()=>void copyOrder(supplier,items)}><Copy className="size-4"/>نسخ طلبية للمورد: {supplier}</Button>{supplierId&&<Button variant="pay" onClick={async()=>{try{const draft=await api<SuggestedPurchaseDraft>(`/api/purchases/suggested-draft/${supplierId}`);sessionStorage.setItem('pending_purchase_draft',JSON.stringify(draft));onNavigate('purchases')}catch(e){alert(e instanceof Error?e.message:'تعذر إنشاء مسودة الشراء')}}}><PackagePlus className="size-4"/>إنشاء مسودة فاتورة شراء</Button>}</div>})}</div>}<div className="mt-3 flex flex-wrap items-end gap-3">
      {id==='profit-loss'&&<Field label="التجميع"><select className={SELECT} value={group} onChange={e=>setGroup(e.target.value as 'daily'|'monthly')}><option value="daily">يومي</option><option value="monthly">شهري</option></select></Field>}
      {id==='audit'&&<><Field label="المستخدم"><select className={SELECT} value={userId} onChange={e=>setUserId(e.target.value)}><option value="">الكل</option>{users.data?.map(x=><option key={x.id} value={x.id}>{x.name}</option>)}</select></Field><Field label="نوع الإجراء"><Input className="h-11 w-52" value={action} onChange={e=>setAction(e.target.value)} placeholder="مثال: invoice.void"/></Field></>}
      {id==='item-movement'&&<Field label="الصنف"><select className={SELECT} value={productId} onChange={e=>setProductId(e.target.value)}><option value="">كل الأصناف</option>{products.data?.map(x=><option key={x.id} value={x.id}>{x.code} · {x.name}</option>)}</select></Field>}
      {id==='party-statement'&&<><Field label="النوع"><select className={SELECT} value={partyType} onChange={e=>{setPartyType(e.target.value as typeof partyType);setPartyId('')}}><option value="customer">عميل</option>{user?.role==='owner'&&<option value="supplier">مورد</option>}</select></Field><Field label="الحساب"><select className={SELECT} value={partyId} onChange={e=>setPartyId(e.target.value)}><option value="">اختر الحساب</option>{parties.data?.filter(x=>!('isWalkIn' in x)||!(x as Option&{isWalkIn?:boolean}).isWalkIn).map(x=><option key={x.id} value={x.id}>{x.name}</option>)}</select></Field><Button variant="outline" onClick={()=>onNavigate(partyType==='customer'?'customers':'suppliers')}>فتح شاشة الحسابات</Button></>}
    </div></Card>
    <Card className="overflow-hidden">{query.isPending?<div className="grid min-h-72 place-items-center text-lg text-muted"><CalendarDays className="size-8"/>جارٍ إعداد التقرير…</div>:query.isError?<p role="alert" className="m-4 rounded-xl bg-danger/10 p-4 font-bold text-danger">{query.error.message}</p>:query.data&&<>{query.data.note&&<p className="border-b border-border bg-warn-bg px-4 py-3 font-bold text-warn">{query.data.note}</p>}<div className="max-h-[calc(100vh-340px)] overflow-auto"><table className="w-full text-base"><thead className="sticky top-0 bg-bar text-white"><tr>{query.data.columns.map(c=><th key={c.key} className="whitespace-nowrap px-3 py-2.5 text-start">{c.label}</th>)}</tr></thead><tbody>{query.data.rows.map((row,index)=><tr key={index} className="border-b border-border even:bg-canvas/60">{query.data!.columns.map(c=><td key={c.key} className="px-3 py-2"><span className={cn(['money','number','qty'].includes(c.type??'')&&'num')}>{display(row[c.key]??null,c.type)}</span></td>)}</tr>)}</tbody></table>{query.data.rows.length===0&&<p className="p-8 text-center text-muted">لا توجد بيانات في الفترة المحددة</p>}</div>{query.data.summary&&<div className="flex flex-wrap gap-4 border-t border-border bg-canvas p-4">{Object.entries(query.data.summary).map(([key,value])=><div key={key}><span className="me-2 text-muted">{SUMMARY_LABELS[key]??key}</span><b className="num">{shekel(value)}</b></div>)}</div>}</>}</Card></div>
  </div>
}
