import { formatScaled, parseRate, toAsciiDigits } from '@herzallah/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, CloudUpload, DatabaseBackup, FileKey2, FolderOpen, ImageUp, KeyRound, Lock, Plus, RefreshCw, RotateCcw, Save, ShieldCheck, Store, Users, Wifi, WifiOff } from 'lucide-react';
import { useEffect, useState, type ChangeEvent, type ReactNode } from 'react';
import { useAskDialog } from '@/components/AskDialog';
import { SETTINGS_TAB_KEY } from '@/components/SyncStatusIndicator';
import { CloudRestoreSection } from './CloudRestore';
import { UiZoomSection } from './UiZoom';
import { UpdateAvailableNotice } from './UpdateNotice';
import { PricingSection } from './Pricing';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Field, Input } from '@/components/ui/field';
import { api, ApiError, fileToBase64 } from '@/lib/api';
import { dateText, timeText } from '@/lib/format';

type Tab = 'shop' | 'security' | 'payments' | 'backup';
type Role = 'owner' | 'cashier';
type Currency = 'ILS' | 'USD' | 'JOD';
type UserRow = { id:number;name:string;role:Role;active:boolean;defaultPin:boolean };
type Method = { id:number;name:string;kind:'cash'|'electronic'|'credit';currency:Currency;active:boolean;sort:number };
type SettingsData = {
  shop:{name:string;subtitle:string;activity:string;address:string;phone:string;logo:string|null;invoiceFooter:string};
  priceTierNames:{retail:string;wholesale:string;super_wholesale:string};printers:{thermal:string|null;a4:string|null};
  permissions:{cashierMaxDiscountPercent:number;cashierCanSellOnCredit:boolean;cashierCanAddPaymentMethod:boolean;ownerPinRequired:string[]};
  alerts:{expiryDays:number;ownerPinDailyThreshold:number};guardedActions:Record<string,string>;users:UserRow[];
  paymentMethods:Method[];currencies:Record<Currency,boolean>;exchangeRates:{currency:Currency;rateMicro:number}[];
  backup:{localFolder:string|null;localFolderLocked?:boolean;keep:number;supabase:{url:string|null;bucket:string;enabled:boolean;keyConfigured:boolean;keyInSecureStorage?:boolean};secureStorageAvailable?:boolean;hasSavedPassphrase?:boolean};
};
type BackupRow={id:number;createdAt:number;kind:'local'|'cloud';status:'ok'|'failed'|'pending';path:string|null;sizeBytes:number|null;encrypted:boolean;error:string|null};
const TABS:{id:Tab;label:string;icon:typeof Store}[]=[{id:'shop',label:'بيانات المحل والطباعة',icon:Store},{id:'security',label:'المستخدمون والصلاحيات',icon:Users},{id:'payments',label:'طرق الدفع والعملات',icon:DatabaseBackup},{id:'backup',label:'النسخ الاحتياطي وبدء العمل',icon:CloudUpload}];
const SELECT='h-12 w-full rounded-xl border-2 border-border bg-surface px-3 text-base font-bold outline-none focus:border-primary';
const errorText=(error:unknown)=>error instanceof ApiError?error.message:error instanceof Error?error.message:'تعذر حفظ الإعدادات';

function Section({title,children}:{title:string;children:ReactNode}){return <Card className="p-5"><h2 className="mb-4 text-xl font-extrabold text-primary">{title}</h2>{children}</Card>}
function Status({message,error}:{message?:string;error?:unknown}){if(!message&&!error)return null;return <p role={error?'alert':'status'} className={`rounded-xl px-4 py-3 font-bold ${error?'bg-danger/10 text-danger':'bg-pay/10 text-pay'}`}>{error?errorText(error):message}</p>}

export function SettingsScreen(){
  // the header save icon can open this screen on the backup tab («الاستعادة السحابية»)
  const [linked]=useState(()=>{try{const t=sessionStorage.getItem(SETTINGS_TAB_KEY);sessionStorage.removeItem(SETTINGS_TAB_KEY);return t==='backup'}catch{return false}});
  const [tab,setTab]=useState<Tab>(linked?'backup':'shop');
  const settings=useQuery({queryKey:['settings'],queryFn:()=>api<SettingsData>('/api/settings')});
  return <div className="grid min-h-[calc(100vh-120px)] grid-cols-[290px_minmax(0,1fr)] gap-4">
    <Card className="h-fit overflow-hidden"><h1 className="border-b border-border p-4 text-2xl font-extrabold text-primary">الإعدادات</h1><nav className="space-y-1 p-2">{TABS.map(item=><button key={item.id} onClick={()=>setTab(item.id)} className={`flex w-full items-center gap-2 rounded-xl px-3 py-3 text-start font-bold ${tab===item.id?'bg-primary text-white':'hover:bg-canvas'}`}><item.icon className="size-5"/>{item.label}</button>)}</nav></Card>
    <div className="min-w-0">{settings.isLoading?<Card className="p-8 text-center text-muted">جارٍ تحميل الإعدادات…</Card>:settings.isError?<Status error={settings.error}/>:settings.data&&<>
      {tab==='shop'&&<ShopSettings data={settings.data}/>} {tab==='security'&&<SecuritySettings data={settings.data}/>} {tab==='payments'&&<PaymentSettings data={settings.data}/>} {tab==='backup'&&<BackupSettings data={settings.data} focusCloud={linked}/>} </>}
    </div>
  </div>
}

function ShopSettings({data}:{data:SettingsData}){
  const qc=useQueryClient();const [shop,setShop]=useState(data.shop);const [tiers,setTiers]=useState(data.priceTierNames);const [printers,setPrinters]=useState(data.printers);const [message,setMessage]=useState('');
  const systemPrinters=useQuery({queryKey:['system-printers'],queryFn:()=>window.electronAPI!.getPrinters(),enabled:!!window.electronAPI});
  useEffect(()=>{setShop(data.shop);setTiers(data.priceTierNames);setPrinters(data.printers)},[data]);
  const save=useMutation({mutationFn:()=>api('/api/settings/profile',{method:'PUT',body:{shop,priceTierNames:tiers,printers}}),onSuccess:()=>{setMessage('تم حفظ بيانات المحل والطباعة');void qc.invalidateQueries({queryKey:['settings']});void qc.invalidateQueries({queryKey:['shop']})}});
  const logo=(event:ChangeEvent<HTMLInputElement>)=>{const file=event.target.files?.[0];if(!file)return;if(file.size>2_000_000){setMessage('حجم الشعار يجب ألا يتجاوز 2 ميغابايت');return}const reader=new FileReader();reader.onload=()=>setShop(s=>({...s,logo:String(reader.result)}));reader.readAsDataURL(file)};
  return <div className="space-y-4"><Section title="بيانات المحل"><div className="grid gap-4 md:grid-cols-2"><Field label="اسم المحل"><Input value={shop.name} onChange={e=>setShop({...shop,name:e.target.value})}/></Field><Field label="الاسم الفرعي"><Input value={shop.subtitle} onChange={e=>setShop({...shop,subtitle:e.target.value})}/></Field><Field label="النشاط"><Input value={shop.activity} onChange={e=>setShop({...shop,activity:e.target.value})}/></Field><Field label="العنوان"><Input value={shop.address} onChange={e=>setShop({...shop,address:e.target.value})}/></Field><Field label="الهاتف"><Input className="num" value={shop.phone} onChange={e=>setShop({...shop,phone:e.target.value})}/></Field><div><span className="mb-1.5 block text-base font-bold text-muted">الشعار</span>{/* Arabic button instead of the browser's "Choose File / No file chosen" (3.10) */}<label className="flex h-12 cursor-pointer items-center gap-3 rounded-xl border-2 border-dashed border-border bg-surface px-4 font-bold text-primary hover:border-primary"><ImageUp className="size-5"/><span>{shop.logo?'تغيير صورة الشعار…':'اختيار صورة الشعار…'}</span><span className="ms-auto text-sm font-normal text-muted">PNG / JPG / WEBP · حتى 2 ميغابايت</span><input type="file" className="sr-only" accept="image/png,image/jpeg,image/webp" onChange={logo}/></label></div></div>{shop.logo&&<div className="mt-4 flex items-center gap-4"><img className="size-24 rounded-xl border border-border object-contain" src={shop.logo} alt="معاينة شعار المحل"/><Button variant="outline" onClick={()=>setShop({...shop,logo:null})}>إزالة الشعار</Button></div>}<Field label="تذييل الفاتورة"><Input className="mt-4" value={shop.invoiceFooter} onChange={e=>setShop({...shop,invoiceFooter:e.target.value})}/></Field></Section>
    <Section title="أسماء شرائح الأسعار"><div className="grid gap-4 md:grid-cols-3"><Field label="اسم شريحة المفرق"><Input value={tiers.retail} onChange={e=>setTiers({...tiers,retail:e.target.value})}/></Field><Field label="اسم شريحة الجملة"><Input value={tiers.wholesale} onChange={e=>setTiers({...tiers,wholesale:e.target.value})}/></Field><Field label="اسم الشريحة الثالثة (الأرخص)"><Input value={tiers.super_wholesale} onChange={e=>setTiers({...tiers,super_wholesale:e.target.value})}/></Field></div></Section>
    <PricingSection/><UiZoomSection/><Section title="الطابعات الافتراضية"><div className="grid gap-4 md:grid-cols-2"><Field label="الطابعة الحرارية 80mm"><input className={SELECT} list="windows-printers" value={printers.thermal??''} onChange={e=>setPrinters({...printers,thermal:e.target.value||null})} placeholder="اسم الطابعة في Windows"/></Field><Field label="طابعة A4"><input className={SELECT} list="windows-printers" value={printers.a4??''} onChange={e=>setPrinters({...printers,a4:e.target.value||null})} placeholder="اسم الطابعة في Windows"/></Field></div><datalist id="windows-printers">{systemPrinters.data?.map(printer=><option key={printer.name} value={printer.name}>{printer.displayName}{printer.isDefault?' — الافتراضية':''}</option>)}</datalist>{!window.electronAPI&&<p className="mt-2 text-muted">تظهر قائمة طابعات Windows داخل نسخة سطح المكتب؛ يمكن إدخال الاسم يدوياً أثناء التطوير في المتصفح.</p>}</Section><Status message={message} error={save.error}/><Button variant="pay" size="lg" onClick={()=>save.mutate()} disabled={save.isPending}><Save className="size-5"/>حفظ الإعدادات</Button></div>
}

function SecuritySettings({data}:{data:SettingsData}){
  const qc=useQueryClient();const [permissions,setPermissions]=useState(data.permissions);const [alerts,setAlerts]=useState(data.alerts);const [newUser,setNewUser]=useState({name:'',role:'cashier' as Role,pin:''});const [message,setMessage]=useState('');const ask=useAskDialog();const [userError,setUserError]=useState<unknown>();
  useEffect(()=>{setPermissions(data.permissions);setAlerts(data.alerts)},[data]);
  const refresh=()=>void qc.invalidateQueries({queryKey:['settings']});
  const save=useMutation({mutationFn:()=>api('/api/settings/security',{method:'PUT',body:{permissions,alerts}}),onSuccess:()=>{setMessage('تم حفظ الصلاحيات والتنبيهات');refresh()}});
  const add=useMutation({mutationFn:()=>api('/api/settings/users',{body:newUser}),onSuccess:()=>{setNewUser({name:'',role:'cashier',pin:''});refresh()}});
  const update=(id:number,body:object,done?:string)=>{setUserError(undefined);setMessage('');return api(`/api/settings/users/${id}`,{method:'PATCH',body}).then(()=>{refresh();if(done)setMessage(done)}).catch(setUserError)};
  // window.prompt() throws in Electron: the PIN is asked in an in-app dialog
  const changePin=async(user:UserRow)=>{const pin=await ask.prompt({title:`تغيير رمز ${user.name}`,label:'الرمز الجديد (4–8 أرقام)',type:'password',numeric:true,confirmLabel:'حفظ الرمز',validate:v=>/^\d{4,8}$/.test(toAsciiDigits(v).trim())?undefined:'الرمز من 4 إلى 8 أرقام'});if(pin)await update(user.id,{pin:toAsciiDigits(pin).trim()},`تم تغيير رمز ${user.name}`)};
  const defaults=data.users.filter(u=>u.defaultPin);
  return <div className="space-y-4">{defaults.length>0&&<div className="flex gap-3 rounded-xl bg-warn-bg p-4 font-bold text-warn"><AlertTriangle className="size-6 shrink-0"/><div>رموز افتراضية ما زالت مستخدمة: {defaults.map(u=>u.name).join('، ')}. غيّرها قبل بدء العمل الفعلي.</div></div>}
    <Section title="المستخدمون"><div className="space-y-2">{data.users.map(user=><div key={user.id} className="grid items-center gap-2 rounded-xl border border-border p-3 md:grid-cols-[1fr_120px_120px_180px]"><b>{user.name}</b><span>{user.role==='owner'?'مالك':'كاشير'}</span><label className="flex items-center gap-2"><input type="checkbox" checked={user.active} onChange={e=>void update(user.id,{active:e.target.checked})}/>نشط</label><Button variant="outline" onClick={()=>void changePin(user)}><KeyRound className="size-4"/>تغيير الرمز</Button></div>)}</div><div className="mt-4 grid gap-2 md:grid-cols-[1fr_150px_180px_auto]"><Input placeholder="اسم مستخدم جديد" value={newUser.name} onChange={e=>setNewUser({...newUser,name:e.target.value})}/><select className={SELECT} value={newUser.role} onChange={e=>setNewUser({...newUser,role:e.target.value as Role})}><option value="cashier">كاشير</option><option value="owner">مالك</option></select><Input className="num" type="password" inputMode="numeric" placeholder="PIN من 4–8 أرقام" value={newUser.pin} onChange={e=>setNewUser({...newUser,pin:e.target.value})}/><Button onClick={()=>add.mutate()} disabled={!newUser.name||!newUser.pin||add.isPending}><Plus className="size-5"/>إضافة</Button></div><Status error={add.error||userError}/>{ask.dialog}</Section>
    <Section title="صلاحيات الكاشير"><div className="grid gap-4 md:grid-cols-3"><Field label="أقصى خصم %"><Input className="num" type="number" min="0" max="100" step="0.01" value={permissions.cashierMaxDiscountPercent} onChange={e=>setPermissions({...permissions,cashierMaxDiscountPercent:Number(e.target.value)})}/></Field><label className="flex items-center gap-2 font-bold"><input type="checkbox" checked={permissions.cashierCanSellOnCredit} onChange={e=>setPermissions({...permissions,cashierCanSellOnCredit:e.target.checked})}/>السماح بالبيع الآجل</label><label className="flex items-center gap-2 font-bold"><input type="checkbox" checked={permissions.cashierCanAddPaymentMethod} onChange={e=>setPermissions({...permissions,cashierCanAddPaymentMethod:e.target.checked})}/>إضافة طريقة دفع</label></div><h3 className="mb-2 mt-5 font-extrabold">عمليات تحتاج رمز المالك</h3><div className="grid gap-2 md:grid-cols-2">{Object.entries(data.guardedActions).map(([key,label])=><label key={key} className="flex items-center gap-2"><input type="checkbox" checked={permissions.ownerPinRequired.includes(key)} onChange={e=>setPermissions({...permissions,ownerPinRequired:e.target.checked?[...permissions.ownerPinRequired,key]:permissions.ownerPinRequired.filter(x=>x!==key)})}/>{label}</label>)}</div></Section>
    <Section title="التنبيهات"><div className="grid gap-4 md:grid-cols-2"><Field label="تنبيه الصلاحية قبل (يوم)"><Input className="num" type="number" min="1" value={alerts.expiryDays} onChange={e=>setAlerts({...alerts,expiryDays:Number(e.target.value)})}/></Field><Field label="عتبة تنبيه استخدام رمز المالك"><Input className="num" type="number" min="1" value={alerts.ownerPinDailyThreshold} onChange={e=>setAlerts({...alerts,ownerPinDailyThreshold:Number(e.target.value)})}/></Field></div></Section><Status message={message} error={save.error}/><Button variant="pay" size="lg" onClick={()=>save.mutate()} disabled={save.isPending}><Save className="size-5"/>حفظ الصلاحيات</Button></div>
}

function PaymentSettings({data}:{data:SettingsData}){
  const qc=useQueryClient();const [methods,setMethods]=useState(data.paymentMethods);const [active,setActive]=useState(data.currencies);const rate=(currency:'USD'|'JOD')=>data.exchangeRates.find(r=>r.currency===currency)?.rateMicro;const [rates,setRates]=useState({USD:rate('USD')?formatScaled(rate('USD')!,6).replaceAll(',',''):'',JOD:rate('JOD')?formatScaled(rate('JOD')!,6).replaceAll(',',''):''});const [newMethod,setNewMethod]=useState({name:'',kind:'electronic' as Method['kind'],currency:'ILS' as Currency});
  useEffect(()=>{setMethods(data.paymentMethods);setActive(data.currencies)},[data]);const refresh=()=>void qc.invalidateQueries({queryKey:['settings']});
  const saveCurrencies=useMutation({mutationFn:()=>api('/api/settings/currencies',{method:'PUT',body:{active,rates:{...(rates.USD?{USD:parseRate(rates.USD)}:{}),...(rates.JOD?{JOD:parseRate(rates.JOD)}:{})}}}),onSuccess:refresh});
  const saveMethods=useMutation({mutationFn:()=>Promise.all(methods.map(m=>api(`/api/settings/payment-methods/${m.id}`,{method:'PATCH',body:{name:m.name,active:m.active,sort:m.sort}}))),onSuccess:refresh});
  const add=useMutation({mutationFn:()=>api('/api/settings/payment-methods',{body:newMethod}),onSuccess:()=>{setNewMethod({name:'',kind:'electronic',currency:'ILS'});refresh()}});
  return <div className="space-y-4"><Section title="طرق الدفع"><div className="space-y-2">{methods.map((method,index)=><div key={method.id} className="grid items-center gap-2 md:grid-cols-[1fr_130px_100px_90px]" draggable onDragStart={e=>e.dataTransfer.setData('text/plain',String(index))} onDragOver={e=>e.preventDefault()} onDrop={e=>{const from=Number(e.dataTransfer.getData('text/plain'));const next=[...methods];const [m]=next.splice(from,1);if(m){next.splice(index,0,m);setMethods(next.map((x,i)=>({...x,sort:i+1})))}}}><Input value={method.name} onChange={e=>setMethods(methods.map(m=>m.id===method.id?{...m,name:e.target.value}:m))}/><span>{method.kind==='cash'?'نقدي':method.kind==='electronic'?'إلكتروني':'آجل'} · {method.currency}</span><label className="flex gap-2"><input type="checkbox" checked={method.active} onChange={e=>setMethods(methods.map(m=>m.id===method.id?{...m,active:e.target.checked}:m))}/>نشط</label><span className="text-muted">اسحب للترتيب</span></div>)}</div><div className="mt-4 grid gap-2 md:grid-cols-[1fr_140px_120px_auto]"><Input placeholder="طريقة دفع جديدة" value={newMethod.name} onChange={e=>setNewMethod({...newMethod,name:e.target.value})}/><select className={SELECT} value={newMethod.kind} onChange={e=>setNewMethod({...newMethod,kind:e.target.value as Method['kind']})}><option value="cash">نقدي</option><option value="electronic">إلكتروني</option><option value="credit">آجل</option></select><select className={SELECT} value={newMethod.currency} onChange={e=>setNewMethod({...newMethod,currency:e.target.value as Currency})}><option>ILS</option><option>USD</option><option>JOD</option></select><Button onClick={()=>add.mutate()} disabled={!newMethod.name||add.isPending}><Plus className="size-5"/>إضافة</Button></div><Status error={add.error}/><Button variant="pay" className="mt-4" onClick={()=>saveMethods.mutate()} disabled={saveMethods.isPending}><Save className="size-5"/>حفظ طرق الدفع</Button></Section>
    <Section title="العملات وأسعار الصرف"><div className="grid gap-4 md:grid-cols-3">{(['ILS','USD','JOD'] as Currency[]).map(currency=><div key={currency} className="rounded-xl border border-border p-3"><label className="flex items-center gap-2 font-extrabold"><input type="checkbox" disabled={currency==='ILS'} checked={active[currency]} onChange={e=>setActive({...active,[currency]:e.target.checked})}/>{currency}</label>{currency!=='ILS'&&<Field label="شيكل لكل وحدة"><Input className="num mt-2" inputMode="decimal" value={rates[currency]} onChange={e=>setRates({...rates,[currency]:e.target.value})}/></Field>}</div>)}</div><Status error={saveCurrencies.error}/><Button variant="pay" className="mt-4" onClick={()=>saveCurrencies.mutate()} disabled={saveCurrencies.isPending}><Save className="size-5"/>حفظ العملات والأسعار</Button></Section></div>
}

function BackupSettings({data,focusCloud}:{data:SettingsData;focusCloud:boolean}){
  const qc=useQueryClient();
  const history=useQuery({queryKey:['backups'],queryFn:()=>api<BackupRow[]>('/api/backups')});
  const syncStatus=useQuery({queryKey:['backup-sync-status'],queryFn:()=>api<{status:'synced'|'syncing'|'local_only'|'unconfigured';lastLocalAt:number|null;lastCloudAt:number|null;lastError?:string|null;locked?:boolean}>('/api/backup/sync-status'),refetchInterval:10_000});
  const [online,setOnline]=useState(()=>typeof navigator==='undefined'?true:navigator.onLine);
  useEffect(()=>{const on=()=>setOnline(true);const off=()=>setOnline(false);window.addEventListener('online',on);window.addEventListener('offline',off);return()=>{window.removeEventListener('online',on);window.removeEventListener('offline',off)}},[]);
  const [histTab,setHistTab]=useState<'local'|'cloud'>(focusCloud?'cloud':'local');
  const [restoreOpen,setRestoreOpen]=useState(focusCloud);
  const [resetOpen,setResetOpen]=useState(false);
  const [resetPin,setResetPin]=useState('');
  const [actionError,setActionError]=useState<unknown>();
  const [message,setMessage]=useState('');
  const ask=useAskDialog();
  const askPassphrase=()=>ask.prompt({title:'كلمة مرور فك التشفير',message:'اكتب كلمة المرور التي شُفّرت بها النسخة.',label:'كلمة المرور',type:'password',confirmLabel:'متابعة'});
  const refresh=()=>{void qc.invalidateQueries({queryKey:['settings']});void qc.invalidateQueries({queryKey:['backups']});void qc.invalidateQueries({queryKey:['backup-sync-status']})};
  const backup=useMutation({mutationFn:()=>api('/api/backups',{body:{}}),onSuccess:()=>{setActionError(undefined);setMessage('تم إنشاء نسخة محلية سليمة داخل مجلد النسخ المدمج');refresh()}});
  const verify=useMutation({mutationFn:()=>api<{ok:true;fileName:string;sizeBytes:number;productsCount:number;invoicesCount:number}>('/api/backup/verify-latest',{body:{}}),onSuccess:(r)=>{setActionError(undefined);setMessage(`آخر نسخة سليمة 100% (${r.fileName} · ${Math.ceil(r.sizeBytes/1024)} KB · ${r.productsCount} صنف · ${r.invoicesCount} فاتورة)`)},onError:(e)=>setActionError(e)});
  const syncNow=useMutation({mutationFn:()=>api('/api/backup/sync-now',{body:{}}),onSuccess:()=>{setActionError(undefined);setMessage('تم إرسال طلب المزامنة السحابية الآن');refresh()},onError:(e)=>setActionError(e)});
  const importCloudFile=async(event:ChangeEvent<HTMLInputElement>)=>{
    const input=event.target;const file=input.files?.[0];if(!file)return;
    setActionError(undefined);setMessage('');
    try{
      const parsed=JSON.parse(await file.text()) as {url?:string;bucket?:string;key?:string;passphrase?:string};
      await api('/api/settings/backup/import-cloud-file',{body:{url:parsed.url??'',bucket:parsed.bucket||'backups',key:parsed.key??'',passphrase:parsed.passphrase??''}});
      setMessage('تم تفعيل النسخ السحابي المشفر من الملف بنجاح وبدأت المزامنة تلقائياً.');
      refresh();
    }catch(e){
      setActionError(e instanceof ApiError?e:new Error('ملف إعداد السحابة غير صالح — تأكد من اختيار ملف .hzcloud صحيح'));
    }finally{input.value=''}
  };
  const restore=async(row:BackupRow)=>{if(!(await ask.confirm({title:'استعادة نسخة',message:'سيتم إنشاء نسخة أمان ثم جدولة الاستعادة عند إعادة تشغيل البرنامج. هل تتابع؟',confirmLabel:'متابعة الاستعادة'})))return;setActionError(undefined);setMessage('');let passphrase:string|undefined;if(row.kind==='cloud'){const p=await askPassphrase();if(p===null)return;passphrase=p}try{const result=await api<{restartRequired:boolean}>(`/api/backups/${row.id}/restore`,{body:{passphrase}});if(result.restartRequired)setMessage('تمت جدولة الاستعادة. أغلق البرنامج وافتحه لتطبيقها.');refresh()}catch(e){setActionError(e)}};
  const upload=async(event:ChangeEvent<HTMLInputElement>)=>{const input=event.target;const file=input.files?.[0];if(!file)return;setActionError(undefined);setMessage('');try{if(!(await ask.confirm({title:'تأكيد الاستعادة من ملف',message:`هل تريد فعلاً استعادة قاعدة البيانات من الملف «${file.name}»؟ سيتم حفظ نسخة أمان أولاً وتُطبّق الاستعادة عند إعادة تشغيل البرنامج.`,confirmLabel:'نعم، استعادة الآن',danger:true})))return;const encrypted=file.name.endsWith('.enc');let passphrase:string|undefined;if(encrypted){const p=await askPassphrase();if(p===null)return;passphrase=p}await api('/api/backups/restore-upload',{body:{file:await fileToBase64(file),encrypted,passphrase}});setMessage('تمت جدولة الاستعادة من الملف. أعد تشغيل البرنامج.');refresh()}catch(e){setActionError(e)}finally{input.value=''}};
  const reset=useMutation({mutationFn:()=>api('/api/demo/reset',{body:{ownerPin:resetPin,confirmation:'مسح البيانات التجريبية'}}),onSuccess:()=>{setMessage('تم مسح البيانات التجريبية. النظام جاهز للعمل الفعلي.');setResetPin('');setResetOpen(false);void qc.invalidateQueries()}});

  const cloudConfigured=data.backup.supabase.enabled&&!!data.backup.supabase.url&&!!data.backup.supabase.keyConfigured;
  const st=syncStatus.data;
  const localRows=(history.data??[]).filter(r=>r.kind==='local').slice(0,15);

  return <div className="space-y-4">
    <Status message={message} error={backup.error??actionError}/>

    {/* 1. النسخ المحلي المدمج */}
    <Section title="النسخ المحلي المدمج (ثابت وتلقائي)">
      <div className="rounded-xl border border-primary/25 bg-primary/5 p-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="flex items-center gap-2 font-extrabold text-primary"><Lock className="size-4"/>مجلد النسخ الاحتياطي المدمج داخل المستندات</span>
          {window.electronAPI?.openBackupFolder&&<Button size="md" variant="outline" onClick={()=>void window.electronAPI!.openBackupFolder!()}><FolderOpen className="size-4"/>فتح المجلد</Button>}
        </div>
        <div dir="ltr" className="mt-2 select-all rounded-lg border border-border bg-surface px-3 py-2 text-left font-mono text-sm font-bold text-ink">{data.backup.localFolder??'Documents\\حرز الله - عالم النظافة\\Backups'}</div>
      </div>
      <div className="mt-4 flex flex-wrap gap-2">
        <Button onClick={()=>backup.mutate()} disabled={backup.isPending}><DatabaseBackup className="size-5"/>نسخة احتياطية الآن</Button>
        <Button variant="outline" onClick={()=>verify.mutate()} disabled={verify.isPending}><ShieldCheck className="size-5"/>فحص سلامة آخر نسخة</Button>
      </div>
    </Section>

    {/* 2. النسخ السحابي المشفر (مدمج ومختصر) */}
    <Section title="النسخ السحابي المشفر">
      <div className="grid gap-3 md:grid-cols-2">
        <div className="flex items-center gap-3 rounded-xl border border-border bg-canvas px-4 py-3">
          {online?<Wifi className="size-6 shrink-0 text-pay"/>:<WifiOff className="size-6 shrink-0 text-danger"/>}
          <div>
            <div className="text-sm font-bold text-muted">حالة الاتصال بالإنترنت</div>
            <div className={`text-base font-extrabold ${online?'text-pay':'text-danger'}`}>{online?'متصل بالإنترنت':'غير متصل بالإنترنت'}</div>
          </div>
        </div>
        <div className="flex items-center gap-3 rounded-xl border border-border bg-canvas px-4 py-3">
          <CloudUpload className={`size-6 shrink-0 ${st?.status==='synced'?'text-pay':st?.status==='syncing'?'text-primary':'text-warn'}`}/>
          <div>
            <div className="text-sm font-bold text-muted">حالة مزامنة البيانات والتعديلات</div>
            <div className="text-base font-extrabold text-ink">
              {!cloudConfigured?'غير مفعّل بعد — أضف ملف تشفير السحابة':st?.status==='synced'?'تمت مزامنة جميع التعديلات والإضافات':st?.status==='syncing'?'جارٍ المزامنة الآن…':st?.locked?'بانتظار ملف التشفير أو كلمة المرور':'محفوظ محلياً — بانتظار المزامنة'}
            </div>
            {st?.lastCloudAt&&<div className="text-xs text-muted">آخر مزامنة: <span className="num">{dateText(new Date(st.lastCloudAt).toLocaleDateString('en-CA'))} {timeText(st.lastCloudAt)}</span></div>}
            {st?.lastError&&<div className="text-xs font-bold text-danger">{st.lastError}</div>}
          </div>
        </div>
      </div>
      <div className="mt-4 flex flex-wrap items-center gap-2">
        {cloudConfigured&&<Button variant="pay" onClick={()=>syncNow.mutate()} disabled={syncNow.isPending||!online}><CloudUpload className="size-5"/>مزامنة الآن</Button>}
        <label className="inline-flex h-11 cursor-pointer items-center gap-2 rounded-xl border-2 border-border bg-surface px-4 font-bold hover:border-primary">
          <FileKey2 className="size-5 text-primary"/>
          <span>{cloudConfigured?'تحديث ملف تشفير السحابة (.hzcloud)':'إضافة ملف تشفير السحابة (.hzcloud)'}</span>
          <input className="hidden" type="file" accept=".hzcloud,.json" onChange={e=>void importCloudFile(e)}/>
        </label>
      </div>
      <p className="mt-3 text-sm font-bold text-muted">البرنامج يرفع النسخ تلقائياً فقط ولا يستعيد أي نسخة احتياطية أبداً إلا بطلبك الصريح وتأكيدك.</p>
    </Section>

    {/* 3. الاستعادة اليدوية (مغلقة افتراضياً — لا تُفتح إلا بطلب صريح) */}
    <Card className="p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-extrabold text-primary">استعادة نسخة احتياطية (يدوياً فقط)</h2>
          <p className="text-sm text-muted">لا تتم أي استعادة تلقائية؛ افتح هذا القسم فقط إذا أردت استرجاع نسخة سابقة.</p>
        </div>
        <Button variant="outline" onClick={()=>setRestoreOpen(v=>!v)}>
          <RotateCcw className="size-4"/>
          {restoreOpen?'إخفاء قسم الاستعادة':'فتح خيارات الاستعادة'}
        </Button>
      </div>
      {restoreOpen&&<div className="mt-4 border-t border-border pt-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex gap-2">
            <Button size="md" variant={histTab==='local'?'primary':'outline'} onClick={()=>setHistTab('local')}>النسخ المحلية ({localRows.length})</Button>
            {cloudConfigured&&<Button size="md" variant={histTab==='cloud'?'primary':'outline'} onClick={()=>setHistTab('cloud')}>النسخ السحابية</Button>}
          </div>
          <label className="inline-flex h-10 cursor-pointer items-center gap-2 rounded-xl border-2 border-border bg-surface px-3.5 text-sm font-bold hover:border-primary"><RotateCcw className="size-4"/>استعادة من ملف خارجي<input className="hidden" type="file" accept=".db,.enc" onChange={e=>void upload(e)}/></label>
        </div>
        {histTab==='local'?(
          <div className="overflow-x-auto"><table className="w-full"><thead className="bg-bar text-white"><tr><th className="px-3 py-2 text-start">الوقت</th><th className="px-3 py-2 text-start">الحالة</th><th className="px-3 py-2 text-start">الحجم</th><th></th></tr></thead><tbody>{localRows.map(row=><tr key={row.id} className="border-b border-border"><td className="px-3 py-2"><span className="num">{dateText(new Date(row.createdAt).toLocaleDateString('en-CA'))} {timeText(row.createdAt)}</span></td><td className="px-3 py-2">{row.status==='ok'?'ناجح':`فشل: ${row.error??''}`}</td><td className="px-3 py-2"><span className="num">{row.sizeBytes?`${Math.ceil(row.sizeBytes/1024)} KB`:'—'}</span></td><td className="px-3 py-2">{row.status==='ok'&&<Button variant="outline" onClick={()=>void restore(row)}>استعادة</Button>}</td></tr>)}</tbody></table>{localRows.length===0&&<p className="p-4 text-center text-muted">لا توجد نسخ محلية مسجلة بعد</p>}</div>
        ):(
          <CloudRestoreSection configured={cloudConfigured} focus={focusCloud}/>
        )}
      </div>}
    </Card>

    {/* 4. التحديث ومسح التجريبي (مضغوط في الأسفل) */}
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-surface px-4 py-3">
      {window.electronAPI?(
        <div className="flex flex-wrap items-center gap-3">
          <UpdateAvailableNotice/>
          <Button variant="outline" onClick={async()=>{setMessage('جارٍ التحقق من التحديثات…');try{const result=await window.electronAPI!.checkForUpdates();setMessage(result.status==='offline'?'لا يوجد اتصال بالإنترنت حالياً':'تم التحقق من آخر إصدار')}catch(error){setMessage(errorText(error))}}}><RefreshCw className="size-4"/>التحقق من التحديثات</Button>
        </div>
      ):<span/>}
      <Button variant="ghost" className="text-danger" onClick={()=>setResetOpen(v=>!v)}>مسح البيانات التجريبية والبدء</Button>
    </div>
    {resetOpen&&<Section title="مسح البيانات التجريبية والبدء"><div className="rounded-xl bg-danger/10 p-4 text-danger"><b>تحذير:</b> يمسح هذا الإجراء المنتجات والحركات والفواتير التجريبية نهائياً. يتوقف الزر عن العمل بعد المسح الأول.</div><div className="mt-4 flex max-w-xl gap-2"><Input className="num" type="password" inputMode="numeric" placeholder="رمز المالك للتأكيد" value={resetPin} onChange={e=>setResetPin(e.target.value)}/><Button variant="danger" disabled={!resetPin||reset.isPending} onClick={async()=>{if(await ask.confirm({title:'تأكيد نهائي',message:'مسح كل البيانات التجريبية والبدء الفعلي؟',confirmLabel:'مسح البيانات',danger:true}))reset.mutate()}}>مسح البيانات التجريبية والبدء</Button></div><Status error={reset.error}/></Section>}
    {ask.dialog}
  </div>;
}
