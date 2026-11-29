import { formatShekel } from '@herzallah/shared';

export interface WhatsAppCardInput {
  shopName: string; logo?: string | null; partyName: string; document: string; previousBalance: number; amount: number; currentBalance: number;
}

export async function copyWhatsAppCard(input: WhatsAppCardInput) {
  if (!navigator.clipboard?.write || typeof ClipboardItem === 'undefined') throw new Error('نسخ الصور غير مدعوم في هذا التشغيل');
  const canvas = document.createElement('canvas');canvas.width=1080;canvas.height=1080;const ctx=canvas.getContext('2d')!;
  const gradient=ctx.createLinearGradient(0,0,1080,1080);gradient.addColorStop(0,'#0F172A');gradient.addColorStop(1,'#0D9488');ctx.fillStyle=gradient;ctx.fillRect(0,0,1080,1080);
  ctx.fillStyle='rgba(255,255,255,.96)';roundRect(ctx,70,70,940,940,42);ctx.fill();ctx.direction='rtl';ctx.textAlign='right';ctx.fillStyle='#0F172A';
  if(input.logo){const logo=await loadImage(input.logo);ctx.save();ctx.beginPath();ctx.arc(170,170,64,0,Math.PI*2);ctx.clip();ctx.drawImage(logo,106,106,128,128);ctx.restore()}else{ctx.fillStyle='#0D9488';ctx.beginPath();ctx.arc(170,170,64,0,Math.PI*2);ctx.fill();ctx.fillStyle='white';ctx.font='800 50px Cairo, Arial';ctx.textAlign='center';ctx.fillText('ح',170,188);ctx.textAlign='right'}
  ctx.font='800 58px Cairo, Arial';ctx.fillStyle='#0F172A';ctx.fillText(input.shopName,930,175);ctx.fillStyle='#0D9488';ctx.font='700 34px Cairo, Arial';ctx.fillText(input.document,930,235);
  ctx.strokeStyle='#CBD5E1';ctx.lineWidth=2;ctx.beginPath();ctx.moveTo(150,280);ctx.lineTo(930,280);ctx.stroke();
  const row=(label:string,value:string,y:number,strong=false)=>{ctx.fillStyle='#64748B';ctx.font='600 32px Cairo, Arial';ctx.fillText(label,930,y);ctx.fillStyle=strong?'#0D9488':'#0F172A';ctx.font=`${strong?'800':'700'} 42px Cairo, Arial`;ctx.fillText(value,930,y+55)};
  row('الحساب',input.partyName,365);row('الرصيد السابق',`${formatShekel(input.previousBalance)} ₪`,510);row('قيمة المستند',`${formatShekel(input.amount)} ₪`,655,true);row('الرصيد الحالي',`${formatShekel(input.currentBalance)} ₪`,800,true);
  ctx.fillStyle='#64748B';ctx.font='600 25px Cairo, Arial';ctx.fillText('بطاقة مختصرة للمشاركة عبر واتساب',930,940);
  const blob=await new Promise<Blob>((resolve,reject)=>canvas.toBlob(value=>value?resolve(value):reject(new Error('تعذر إنشاء الصورة')),'image/png'));
  await navigator.clipboard.write([new ClipboardItem({'image/png':blob})]);
}

function roundRect(ctx:CanvasRenderingContext2D,x:number,y:number,w:number,h:number,r:number){ctx.beginPath();ctx.roundRect(x,y,w,h,r)}

function loadImage(src:string){return new Promise<HTMLImageElement>((resolve,reject)=>{const image=new Image();image.onload=()=>resolve(image);image.onerror=()=>reject(new Error('تعذر تحميل شعار المحل'));image.src=src})}
