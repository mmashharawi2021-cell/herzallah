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

export interface ShiftDigestCardInput {
  shopName: string;
  logo?: string | null;
  dateText: string;
  shiftTitle?: string;
  totalSales: number;
  cashCollected: number;
  expectedCash: number;
  cashVariance?: number | null;
  electronicTransfers: { name: string; amount: number }[];
  dailyExpenses: number;
  estimatedNetProfit?: number | null;
}

export function buildShiftDigestText(input: ShiftDigestCardInput): string {
  const lines: string[] = [
    `🏪 *${input.shopName}*`,
    `📅 *ملخص الوردية:* ${input.dateText}`,
    '----------------------------',
    `💰 *إجمالي المبيعات:* ${formatShekel(input.totalSales)} ₪`,
    `💵 *النقد المقبوض في الدرج:* ${formatShekel(input.cashCollected)} ₪`,
    `📦 *الرصيد المتوقع في الصندوق:* ${formatShekel(input.expectedCash)} ₪`,
  ];
  if (input.cashVariance !== undefined && input.cashVariance !== null) {
    const diff = input.cashVariance;
    lines.push(`⚖️ *فارق الصندوق:* ${diff === 0 ? 'مطابق تماماً (0 ₪)' : diff > 0 ? `زيادة (+${formatShekel(diff)} ₪)` : `عجز (${formatShekel(diff)} ₪)`}`);
  }
  if (input.electronicTransfers.length > 0) {
    lines.push('📱 *التحويلات والمحافظ الإلكترونية:*');
    for (const t of input.electronicTransfers) {
      lines.push(`  • ${t.name}: ${formatShekel(t.amount)} ₪`);
    }
  }
  lines.push(`💸 *المصروفات اليومية:* ${formatShekel(input.dailyExpenses)} ₪`);
  if (input.estimatedNetProfit !== undefined && input.estimatedNetProfit !== null) {
    lines.push(`📈 *صافي الأرباح التقديري:* ${formatShekel(input.estimatedNetProfit)} ₪`);
  }
  lines.push('----------------------------');
  lines.push('تم إنشاء هذا التقرير تلقائياً من نظام حرز الله POS');
  return lines.join('\n');
}

export async function copyShiftDigestCard(input: ShiftDigestCardInput) {
  if (!navigator.clipboard?.write || typeof ClipboardItem === 'undefined') throw new Error('نسخ الصور غير مدعوم في هذا التشغيل');
  const canvas = document.createElement('canvas');
  canvas.width = 1080;
  canvas.height = 1080;
  const ctx = canvas.getContext('2d')!;

  // Background gradient
  const gradient = ctx.createLinearGradient(0, 0, 1080, 1080);
  gradient.addColorStop(0, '#0F172A');
  gradient.addColorStop(0.5, '#1E293B');
  gradient.addColorStop(1, '#0D9488');
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, 1080, 1080);

  // Outer glow card
  ctx.fillStyle = 'rgba(255,255,255,0.98)';
  roundRect(ctx, 50, 50, 980, 980, 36);
  ctx.fill();

  ctx.direction = 'rtl';
  ctx.textAlign = 'right';

  // Header Logo or Badge
  if (input.logo) {
    try {
      const logo = await loadImage(input.logo);
      ctx.save();
      ctx.beginPath();
      ctx.arc(150, 140, 56, 0, Math.PI * 2);
      ctx.clip();
      ctx.drawImage(logo, 94, 84, 112, 112);
      ctx.restore();
    } catch {
      drawFallbackLogo(ctx);
    }
  } else {
    drawFallbackLogo(ctx);
  }

  // Header Titles
  ctx.font = '800 52px Cairo, Arial';
  ctx.fillStyle = '#0F172A';
  ctx.fillText(input.shopName, 930, 140);

  ctx.fillStyle = '#0D9488';
  ctx.font = '700 30px Cairo, Arial';
  ctx.fillText(`ملخص إغلاق الوردية · ${input.dateText}`, 930, 195);

  // Divider
  ctx.strokeStyle = '#E2E8F0';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(90, 230);
  ctx.lineTo(990, 230);
  ctx.stroke();

  // Metrics Grid
  // Box 1: إجمالي المبيعات (Full width)
  drawMetricBox(ctx, 90, 255, 900, 120, 'إجمالي المبيعات اليومية', `${formatShekel(input.totalSales)} ₪`, '#0D9488', '#F0FDFA', '#0F172A');

  // Box 2: النقد في الدرج
  const varianceText = input.cashVariance === undefined || input.cashVariance === null
    ? ''
    : input.cashVariance === 0 ? ' (مطابق)' : input.cashVariance > 0 ? ` (+${formatShekel(input.cashVariance)} ₪)` : ` (${formatShekel(input.cashVariance)} ₪)`;
  const varianceColor = (input.cashVariance ?? 0) < 0 ? '#EF4444' : (input.cashVariance ?? 0) > 0 ? '#F59E0B' : '#10B981';

  drawMetricBox(ctx, 90, 395, 435, 130, 'النقد المقبوض في الدرج', `${formatShekel(input.cashCollected)} ₪`, '#3B82F6', '#EFF6FF', '#1E3A8A');
  drawMetricBox(ctx, 555, 395, 435, 130, 'المتوقع في الصندوق' + varianceText, `${formatShekel(input.expectedCash)} ₪`, varianceColor, '#F8FAFC', '#0F172A');

  // Box 3: المحافظ والتحويلات البنكية
  const electronicTotal = input.electronicTransfers.reduce((sum, t) => sum + t.amount, 0);
  const electronicNames = input.electronicTransfers.map((t) => `${t.name}: ${formatShekel(t.amount)} ₪`).join(' · ') || 'لا توجد تحويلات اليوم';
  drawMetricBox(ctx, 90, 545, 900, 120, `التحويلات والمحافظ (${formatShekel(electronicTotal)} ₪)`, electronicNames, '#8B5CF6', '#F5F3FF', '#4C1D95', 24);

  // Box 4: المصروفات وصافي الأرباح (إذا كان المالك)
  const isOwner = input.estimatedNetProfit !== undefined && input.estimatedNetProfit !== null;
  if (isOwner) {
    drawMetricBox(ctx, 90, 685, 435, 135, 'المصروفات اليومية', `${formatShekel(input.dailyExpenses)} ₪`, '#EF4444', '#FEF2F2', '#991B1B');
    drawMetricBox(ctx, 555, 685, 435, 135, 'صافي الأرباح التقديري', `${formatShekel(input.estimatedNetProfit!)} ₪`, '#10B981', '#ECFDF5', '#065F46');
  } else {
    // For Cashier, full-width expenses box, profit is 100% hidden
    drawMetricBox(ctx, 90, 685, 900, 135, 'المصروفات اليومية المسجلة', `${formatShekel(input.dailyExpenses)} ₪`, '#EF4444', '#FEF2F2', '#991B1B');
  }

  // Footer Badge
  ctx.fillStyle = '#64748B';
  ctx.font = '600 24px Cairo, Arial';
  ctx.textAlign = 'right';
  ctx.fillText('حرز الله — عالم النظافة · تقرير وردية معتمد للمشاركة عبر واتساب', 930, 960);

  const blob = await new Promise<Blob>((resolve, reject) =>
    canvas.toBlob((v) => (v ? resolve(v) : reject(new Error('تعذر إنشاء الصورة'))), 'image/png'),
  );
  await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
}

function drawFallbackLogo(ctx: CanvasRenderingContext2D) {
  ctx.fillStyle = '#0D9488';
  ctx.beginPath();
  ctx.arc(150, 140, 56, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = 'white';
  ctx.font = '800 48px Cairo, Arial';
  ctx.textAlign = 'center';
  ctx.fillText('ح', 150, 156);
  ctx.textAlign = 'right';
}

function drawMetricBox(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  label: string,
  value: string,
  accentColor: string,
  bgColor: string,
  valueColor: string,
  valueFontSize = 38,
) {
  ctx.save();
  ctx.fillStyle = bgColor;
  roundRect(ctx, x, y, w, h, 20);
  ctx.fill();

  ctx.strokeStyle = accentColor;
  ctx.lineWidth = 2;
  roundRect(ctx, x, y, w, h, 20);
  ctx.stroke();

  // Color pill bar at the start (right side in RTL)
  ctx.fillStyle = accentColor;
  roundRect(ctx, x + w - 10, y + 16, 6, h - 32, 3);
  ctx.fill();

  // Label
  ctx.fillStyle = '#64748B';
  ctx.font = '700 24px Cairo, Arial';
  ctx.fillText(label, x + w - 24, y + 42);

  // Value
  ctx.fillStyle = valueColor;
  ctx.font = `800 ${valueFontSize}px Cairo, Arial`;
  ctx.fillText(value, x + w - 24, y + 42 + valueFontSize + 8);
  ctx.restore();
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, r);
}

function loadImage(src: string) {
  return new Promise<HTMLImageElement>((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('تعذر تحميل شعار المحل'));
    image.src = src;
  });
}
