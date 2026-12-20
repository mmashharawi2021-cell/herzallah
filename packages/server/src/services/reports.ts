import ExcelJS from 'exceljs';
import {
  allocate, cashDirectionLabel, cashTypeLabel, CURRENCY_LABELS, formatForeign, formatQty, isCountSummary, summaryLabel, type Currency,
} from '@herzallah/shared';
import { sql } from 'drizzle-orm';
import { getTierNames } from './settings';
import { getStatement } from './parties';
import { BusinessError, addDays, today, type DbLike } from './context';

export const REPORT_IDS = [
  'profit-loss', 'debt-aging', 'inventory', 'top-performance', 'audit', 'close-variances',
  'payment-methods', 'item-movement', 'party-statement', 'purchases', 'returns-adjustments',
  'cash-movements', 'reorder', 'dead-stock', 'customer-profitability', 'owner-funds',
] as const;
export type ReportId = (typeof REPORT_IDS)[number];
export type ReportRole = 'owner' | 'cashier';
export type ReportCell = string | number | null;
export interface ReportColumn { key: string; label: string; type?: 'text' | 'number' | 'money' | 'date' | 'datetime' | 'qty' }
export interface ReportResult {
  id: ReportId; title: string; from: string; to: string; columns: ReportColumn[];
  rows: Record<string, ReportCell>[]; summary?: Record<string, number>; note?: string;
}
export interface ReportOptions {
  from?: string; to?: string; group?: 'daily' | 'monthly'; userId?: number; action?: string;
  productId?: number; partyType?: 'customer' | 'supplier'; partyId?: number;
}

const TITLES: Record<ReportId, string> = {
  'profit-loss': 'الأرباح والخسائر', 'debt-aging': 'الديون وأعمارها', inventory: 'المخزون وقيمته',
  'top-performance': 'الأكثر مبيعاً وربحاً والأقل حركة', audit: 'سجل العمليات',
  'close-variances': 'فروقات إغلاق الصندوق', 'payment-methods': 'المبيعات حسب طريقة الدفع',
  'item-movement': 'حركة الصنف', 'party-statement': 'كشف حساب عميل أو مورد',
  purchases: 'المشتريات حسب المورد', 'returns-adjustments': 'المرتجعات والتلف وفروقات الجرد',
  'cash-movements': 'حركة الصندوق اليومية', reorder: 'اقتراح طلبية',
  'dead-stock': 'الأصناف الراكدة', 'customer-profitability': 'تحليل ربحية العملاء',
  'owner-funds': 'إيداعات وسحوبات المالك',
};
/** Tier names as saved in Settings (3.9), read per report. */
const tierName = (db: DbLike, tier: string) => (getTierNames(db) as Record<string, string>)[tier] ?? tier;
const DAY = 86_400_000;

/**
 * The business date a sale / return / cash row belongs to: the day (cash session) it was posted in, so a sale made
 * after midnight on a day left open counts on that day, as in the dashboard and the ledger (phase-2 decision 2.12).
 * Falls back to the local calendar date for a row without a session. SQL text over a table alias.
 */
const bizDate = (alias: string, timeCol: string) =>
  `COALESCE((SELECT business_date FROM cash_sessions WHERE id=${alias}.session_id), date(datetime(${alias}.${timeCol}/1000,'unixepoch','localtime')))`;
/** `alias` row inside the report's business-day range (dates are validated yyyy-mm-dd by range()). */
const inDays = (alias: string, timeCol: string, r: { from: string; to: string }) => `${bizDate(alias, timeCol)} BETWEEN '${r.from}' AND '${r.to}'`;

function range(options: ReportOptions) {
  const to = options.to ?? today();
  const from = options.from ?? `${to.slice(0, 8)}01`;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || from > to) {
    throw new BusinessError('فترة التقرير غير صالحة', 'report.range');
  }
  const at = (date: string, next = false) => {
    const [y, m, d] = date.split('-').map(Number) as [number, number, number];
    return new Date(y, m - 1, d + (next ? 1 : 0)).getTime();
  };
  return { from, to, fromMs: at(from), toMs: at(to, true) };
}

function unitsOf(db: DbLike, productId: number) {
  return db.all<{ id: number; name: string; factor: number }>(sql`SELECT id, name, factor FROM product_units WHERE product_id=${productId} AND active=1`);
}
function base(id: ReportId, r: ReturnType<typeof range>, columns: ReportColumn[], rows: Record<string, ReportCell>[], extra: Partial<ReportResult> = {}): ReportResult {
  return { id, title: TITLES[id], from: r.from, to: r.to, columns, rows, ...extra };
}
function ownerOnly(role: ReportRole, what: string) {
  if (role !== 'owner') throw new BusinessError(`${what} متاح للمالك فقط`, 'auth.forbidden');
}
/** Cash-box document types that reveal what the shop pays suppliers (purchase cost) — never shown to a cashier. */
const SUPPLIER_CASH_TYPES = ['purchase', 'purchase_return', 'payment', 'payment_void'];
/** The owner's own money in / out: a cashier sees the amount (the drawer must reconcile), never the owner's note. */
export const OWNER_FUND_TYPES = ['owner_deposit', 'owner_withdrawal'];
function money(key: string, label: string): ReportColumn { return { key, label, type: 'money' }; }
function qty(key: string, label: string): ReportColumn { return { key, label, type: 'qty' }; }

function profitLoss(db: DbLike, role: ReportRole, options: ReportOptions): ReportResult {
  if (role !== 'owner') throw new BusinessError('تقرير الأرباح والخسائر متاح للمالك فقط', 'auth.forbidden');
  const r = range(options);
  const monthly = options.group === 'monthly';
  const period = monthly ? `substr(${bizDate('i', 'posted_at')},1,7)` : bizDate('i', 'posted_at');
  const sales = db.all<{ period: string; tier: string; sales: number; cogs: number }>(sql.raw(`
    SELECT ${period} period, i.price_tier tier, SUM(i.total) sales, SUM(x.cogs) cogs
    FROM sales_invoices i JOIN (SELECT invoice_id, SUM(cogs) cogs FROM sales_invoice_items GROUP BY invoice_id) x ON x.invoice_id=i.id
    WHERE i.status='posted' AND ${inDays('i', 'posted_at', r)}
    GROUP BY period, tier ORDER BY period, tier`));
  const returnPeriod = monthly ? `substr(${bizDate('r', 'created_at')},1,7)` : bizDate('r', 'created_at');
  const returns = db.all<{ period: string; tier: string; returns: number; restocked: number }>(sql.raw(`
    SELECT ${returnPeriod} period, COALESCE(i.price_tier,'retail') tier, SUM(ri.total) returns,
      SUM(CASE WHEN ri.to_damaged=0 THEN ri.cogs ELSE 0 END) restocked
    FROM sales_return_items ri JOIN sales_returns r ON r.id=ri.return_id LEFT JOIN sales_invoices i ON i.id=r.invoice_id
    WHERE r.status='posted' AND ${inDays('r', 'created_at', r)} GROUP BY period, tier`));
  const keys = new Set([...sales, ...returns].map((x) => `${x.period}|${x.tier}`));
  const rows = [...keys].sort().map((key) => {
    const [p, tier] = key.split('|') as [string, string];
    const s = sales.find((x) => x.period === p && x.tier === tier);
    const ret = returns.find((x) => x.period === p && x.tier === tier);
    const revenue = (s?.sales ?? 0) - (ret?.returns ?? 0);
    const netCogs = (s?.cogs ?? 0) - (ret?.restocked ?? 0);
    return { period: p, tier: tierName(db, tier), sales: s?.sales ?? 0, returns: ret?.returns ?? 0, revenue, cogs: netCogs, grossProfit: revenue - netCogs };
  });
  const expenses = db.get<{ v: number | null }>(sql`SELECT SUM(amount) v FROM expenses WHERE status='posted' AND date>=${r.from} AND date<=${r.to}`).v ?? 0;
  const adjustments = -(db.get<{ v: number | null }>(sql`SELECT SUM(value) v FROM stock_movements WHERE type IN ('damage','count','cost_variance') AND created_at>=${r.fromMs} AND created_at<${r.toMs}`).v ?? 0);
  // D3 & D4: settlement discounts (vouchers) + post-invoice discounts (credit_notes)
  const discountAllowed =
    (db.get<{ v: number | null }>(sql`SELECT SUM(discount) v FROM vouchers WHERE type='receipt' AND status='posted' AND date>=${r.from} AND date<=${r.to}`).v ?? 0) +
    (db.get<{ v: number | null }>(sql`SELECT SUM(amount) v FROM credit_notes WHERE kind='sale' AND status='posted' AND date>=${r.from} AND date<=${r.to}`).v ?? 0);
  const discountEarned =
    (db.get<{ v: number | null }>(sql`SELECT SUM(discount) v FROM vouchers WHERE type='payment' AND status='posted' AND date>=${r.from} AND date<=${r.to}`).v ?? 0) +
    (db.get<{ v: number | null }>(sql`SELECT SUM(profit_earned) v FROM credit_notes WHERE kind='purchase' AND status='posted' AND date>=${r.from} AND date<=${r.to}`).v ?? 0);
  const totals = rows.reduce((a, x) => ({ sales: a.sales + Number(x.sales), returns: a.returns + Number(x.returns), cogs: a.cogs + Number(x.cogs), grossProfit: a.grossProfit + Number(x.grossProfit) }), { sales: 0, returns: 0, cogs: 0, grossProfit: 0 });
  return base('profit-loss', r, [
    { key: 'period', label: monthly ? 'الشهر' : 'اليوم', type: 'date' }, { key: 'tier', label: 'شريحة البيع' },
    money('sales', 'المبيعات'), money('returns', 'المرتجعات'), money('revenue', 'صافي المبيعات'), money('cogs', 'تكلفة البضاعة'), money('grossProfit', 'مجمل الربح'),
  ], rows, { summary: { ...totals, discountAllowed, discountEarned, expenses, adjustments, netProfit: totals.grossProfit - discountAllowed + discountEarned - expenses - adjustments } });
}

interface AgingDebit { date: string; remaining: number }
export function allocateFifoAging(entries: { date: string; debit: number; credit: number }[], asOf: string) {
  const queue: AgingDebit[] = [];
  let unapplied = 0;
  for (const entry of entries) {
    let debit = entry.debit;
    if (unapplied) { const used = Math.min(unapplied, debit); debit -= used; unapplied -= used; }
    if (debit > 0) queue.push({ date: entry.date, remaining: debit });
    let credit = entry.credit;
    while (credit > 0 && queue.length) {
      const oldest = queue[0]!;
      const used = Math.min(credit, oldest.remaining);
      oldest.remaining -= used; credit -= used;
      if (oldest.remaining === 0) queue.shift();
    }
    unapplied += credit;
  }
  const end = Date.parse(`${asOf}T00:00:00`);
  const buckets = { current: 0, days31: 0, days61: 0, days90: 0 };
  for (const open of queue) {
    const age = Math.max(0, Math.floor((end - Date.parse(`${open.date}T00:00:00`)) / DAY));
    if (age <= 30) buckets.current += open.remaining;
    else if (age <= 60) buckets.days31 += open.remaining;
    else if (age <= 90) buckets.days61 += open.remaining;
    else buckets.days90 += open.remaining;
  }
  return { ...buckets, total: queue.reduce((a, x) => a + x.remaining, 0) - unapplied };
}

function debtAging(db: DbLike, role: ReportRole, options: ReportOptions): ReportResult {
  const r = range(options);
  const customers = db.all<{ id: number; code: string; name: string }>(sql`SELECT id, code, name FROM customers WHERE active=1 AND is_walk_in=0 ORDER BY name`);
  const rows: Record<string, ReportCell>[] = customers.flatMap((customer) => {
    const entries = db.all<{ date: string; debit: number; credit: number }>(sql`SELECT date, debit, credit FROM party_ledger WHERE party_type='customer' AND party_id=${customer.id} AND date<=${r.to} ORDER BY date,id`);
    const aged = allocateFifoAging(entries, r.to);
    return aged.total > 0 ? [{ partyType: 'عميل', code: customer.code, name: customer.name, ...aged }] : [];
  });
  const suppliers = db.all<{ name: string; balance: number }>(sql`
    SELECT s.name, COALESCE(SUM(l.credit-l.debit),0) balance FROM suppliers s LEFT JOIN party_ledger l
      ON l.party_type='supplier' AND l.party_id=s.id AND l.date<=${r.to} WHERE s.active=1 GROUP BY s.id HAVING balance<>0 ORDER BY s.name`);
  if (role === 'owner') rows.push(...suppliers.map((s) => ({ partyType: 'مورد', code: '', name: s.name, current: null, days31: null, days61: null, days90: null, total: s.balance })));
  return base('debt-aging', r, [
    { key: 'partyType', label: 'النوع' }, { key: 'code', label: 'الرمز' }, { key: 'name', label: 'الاسم' },
    money('current', '0–30'), money('days31', '31–60'), money('days61', '61–90'), money('days90', '90+'), money('total', 'الإجمالي'),
  ], rows, { note: 'تُوزع الدفعات والمرتجعات والمقاصات على أقدم مديونية أولاً حتى تاريخ نهاية التقرير.' });
}

function inventory(db: DbLike, role: ReportRole, options: ReportOptions): ReportResult {
  if (role !== 'owner') throw new BusinessError('تقرير قيمة المخزون متاح للمالك فقط', 'auth.forbidden');
  const r = range(options);
  const expiryLimit = addDays(r.to, 60);
  const raw = db.all<{ id: number; code: string; name: string; stockQty: number; stockValue: number; minStock: number; lastSale: string | null; expiry: string | null }>(sql`
    SELECT p.id,p.code,p.name,p.stock_qty stockQty,p.stock_value stockValue,p.min_stock_base minStock,
      (SELECT MAX(date(datetime(m.created_at/1000,'unixepoch','localtime'))) FROM stock_movements m WHERE m.product_id=p.id AND m.type='sale') lastSale,
      (SELECT MIN(expiry_date) FROM batches b WHERE b.product_id=p.id AND b.qty_remaining>0 AND b.expiry_date IS NOT NULL) expiry
    FROM products p WHERE p.active=1 ORDER BY p.name`);
  const rows = raw.map((p) => ({
    code: p.code, name: p.name, quantity: formatQty(p.stockQty, unitsOf(db, p.id)),
    unitCost: p.stockQty > 0 ? Math.round(p.stockValue / p.stockQty) : 0, value: p.stockValue,
    status: p.stockQty <= p.minStock ? 'تحت الحد' : 'متوفر', lastSale: p.lastSale ?? null,
    expiry: p.expiry && p.expiry <= expiryLimit ? p.expiry : null,
  }));
  return base('inventory', r, [{ key: 'code', label: 'الرمز' }, { key: 'name', label: 'الصنف' }, { key: 'quantity', label: 'الكمية' }, money('unitCost', 'تكلفة الوحدة الأساسية'), money('value', 'القيمة'), { key: 'status', label: 'الحالة' }, { key: 'lastSale', label: 'آخر بيع', type: 'date' }, { key: 'expiry', label: 'أقرب صلاحية', type: 'date' }], rows, { summary: { stockValue: rows.reduce((a, x) => a + Number(x.value), 0) } });
}

function topPerformance(db: DbLike, role: ReportRole, options: ReportOptions): ReportResult {
  const r = range(options);
  const lines = db.all<{ invoiceId: number; productId: number; name: string; quantity: number; total: number; cogs: number; invoiceDiscount: number }>(sql`
    SELECT i.id invoiceId,x.product_id productId,p.name,x.base_qty quantity,x.total,x.cogs,i.invoice_discount invoiceDiscount
    FROM sales_invoice_items x JOIN sales_invoices i ON i.id=x.invoice_id JOIN products p ON p.id=x.product_id
    WHERE i.status='posted' AND ${sql.raw(inDays('i', 'posted_at', r))} ORDER BY i.id,x.line_no`);
  const productMap = new Map<number, { kind: string; name: string; quantity: number; sales: number; profit: number }>();
  for (const invoiceId of new Set(lines.map((line) => line.invoiceId))) {
    const invoiceLines = lines.filter((line) => line.invoiceId === invoiceId);
    const invoiceDiscount = invoiceLines[0]!.invoiceDiscount;
    const discounts = invoiceDiscount === 0 ? invoiceLines.map(() => 0) : allocate(invoiceDiscount, invoiceLines.map((line) => line.total));
    invoiceLines.forEach((line, index) => {
      const row = productMap.get(line.productId) ?? { kind: 'صنف', name: line.name, quantity: 0, sales: 0, profit: 0 };
      const netSales = line.total - discounts[index]!;
      row.quantity += line.quantity;
      row.sales += netSales;
      row.profit += netSales - line.cogs;
      productMap.set(line.productId, row);
    });
  }
  const products = [...productMap.values()].sort((a, b) => b.sales - a.sales);
  const customers = db.all<{ kind: string; name: string; quantity: number; sales: number; profit: number }>(sql`
    SELECT 'عميل' kind,c.name,COUNT(*) quantity,SUM(i.total) sales,SUM(i.total-(SELECT COALESCE(SUM(cogs),0) FROM sales_invoice_items WHERE invoice_id=i.id)) profit
    FROM sales_invoices i JOIN customers c ON c.id=i.customer_id WHERE i.status='posted' AND ${sql.raw(inDays('i', 'posted_at', r))}
    GROUP BY c.id ORDER BY sales DESC`);
  const classify = (items: typeof products) => items.map((x, index) => ({
    ...x, movement: index < Math.min(5, items.length) ? 'الأكثر حركة' : index >= Math.max(5, items.length - 5) ? 'الأقل حركة' : 'متوسط الحركة',
  }));
  const rows: Record<string, ReportCell>[] = [...classify(products), ...classify(customers)];
  const columns: ReportColumn[] = [{ key: 'kind', label: 'النوع' }, { key: 'name', label: 'الاسم' }, qty('quantity', 'الكمية/الفواتير'), money('sales', 'المبيعات'), { key: 'movement', label: 'التصنيف' }];
  if (role === 'owner') columns.splice(4, 0, money('profit', 'الربح'));
  else for (const row of rows) delete row.profit;
  return base('top-performance', r, columns, rows);
}

function audit(db: DbLike, options: ReportOptions): ReportResult {
  const r = range(options);
  const rows = db.all<Record<string, ReportCell>>(sql`
    SELECT a.created_at createdAt,u.name user,COALESCE(o.name,'') approvedBy,a.action,a.entity,a.entity_id entityId,a.note
    FROM audit_log a JOIN users u ON u.id=a.user_id LEFT JOIN users o ON o.id=a.approved_by_user_id
    WHERE a.created_at>=${r.fromMs} AND a.created_at<${r.toMs}
      AND (${options.userId ?? null} IS NULL OR a.user_id=${options.userId ?? null})
      AND (${options.action ?? null} IS NULL OR a.action=${options.action ?? null}) ORDER BY a.id DESC`);
  return base('audit', r, [{ key: 'createdAt', label: 'الوقت', type: 'datetime' }, { key: 'user', label: 'المستخدم' }, { key: 'approvedBy', label: 'اعتمدها' }, { key: 'action', label: 'الإجراء' }, { key: 'entity', label: 'الكيان' }, { key: 'entityId', label: 'الرقم', type: 'number' }, { key: 'note', label: 'ملاحظة' }], rows);
}

function closeVariances(db: DbLike, options: ReportOptions): ReportResult {
  const r=range(options); const rows=db.all<Record<string,ReportCell>>(sql`SELECT s.business_date date,m.name box,m.currency,c.expected_amount expected,c.counted_amount counted,c.variance,u.name closedBy FROM session_counts c JOIN cash_sessions s ON s.id=c.session_id JOIN payment_methods m ON m.id=c.payment_method_id LEFT JOIN users u ON u.id=s.closed_by WHERE s.status='closed' AND s.business_date>=${r.from} AND s.business_date<=${r.to} ORDER BY s.business_date DESC,m.sort`)
    .map(x=>({...x,currencyText:currencyName(x.currency),expectedText:boxAmount(x.expected,x.currency),countedText:boxAmount(x.counted,x.currency),varianceText:boxAmount(x.variance,x.currency)}));
  return base('close-variances',r,[{key:'date',label:'التاريخ',type:'date'},{key:'box',label:'الصندوق'},{key:'currencyText',label:'العملة'},boxAmountColumn('expectedText','المتوقع'),boxAmountColumn('countedText','الفعلي'),boxAmountColumn('varianceText','الفرق'),{key:'closedBy',label:'أغلقه'}],rows);
}
function paymentMethodsReport(db:DbLike,options:ReportOptions):ReportResult{const r=range(options);const rows=db.all<Record<string,ReportCell>>(sql`SELECT p.name method,t.currency,SUM(t.foreign_amount) amount,SUM(t.ils_amount) ilsAmount,COUNT(DISTINCT t.doc_id) salesCount FROM cash_transactions t JOIN payment_methods p ON p.id=t.payment_method_id JOIN sales_invoices i ON t.doc_type='sale' AND i.id=t.doc_id AND i.status='posted' WHERE t.direction='in' AND ${sql.raw(inDays('t', 'created_at', r))} GROUP BY p.id,t.currency ORDER BY p.sort`).map(x=>({...x,currencyText:currencyName(x.currency),amountText:boxAmount(x.amount,x.currency)}));return base('payment-methods',r,[{key:'method',label:'طريقة الدفع'},{key:'currencyText',label:'العملة'},boxAmountColumn('amountText','المبلغ بالعملة'),money('ilsAmount','المعادل بالشيكل'),{key:'salesCount',label:'عدد الفواتير',type:'number'}],rows)}
function itemMovement(db:DbLike,role:ReportRole,options:ReportOptions):ReportResult{const r=range(options);const rows=db.all<Record<string,ReportCell>>(sql`SELECT m.created_at createdAt,p.code,p.name,m.type,CASE WHEN m.qty_base>0 THEN m.qty_base ELSE 0 END qtyIn,CASE WHEN m.qty_base<0 THEN -m.qty_base ELSE 0 END qtyOut,m.qty_after balance,m.value,m.value_after valueAfter FROM stock_movements m JOIN products p ON p.id=m.product_id WHERE m.created_at>=${r.fromMs} AND m.created_at<${r.toMs} AND (${options.productId??null} IS NULL OR p.id=${options.productId??null}) ORDER BY p.name,m.id`);const columns:ReportColumn[]=[{key:'createdAt',label:'الوقت',type:'datetime'},{key:'code',label:'الرمز'},{key:'name',label:'الصنف'},{key:'type',label:'الحركة'},qty('qtyIn','وارد'),qty('qtyOut','منصرف'),qty('balance','الرصيد')];if(role==='owner')columns.push(money('value','القيمة'),money('valueAfter','القيمة بعد الحركة'));else rows.forEach(x=>{delete x.value;delete x.valueAfter});return base('item-movement',r,columns,rows)}
function partyStatement(db:DbLike,role:ReportRole,options:ReportOptions):ReportResult{const r=range(options);const type=options.partyType;const id=options.partyId;if(type==='supplier')ownerOnly(role,'كشف حساب المورد');if(type&&id){const st=getStatement(db,type,id,{from:r.from,to:r.to,role});const rows=st.rows.map(x=>({date:x.date,party:st.party.name,document:x.label,description:x.description,debit:x.debit,credit:x.credit,balance:x.balance}));return base('party-statement',r,[{key:'date',label:'التاريخ',type:'date'},{key:'party',label:'الحساب'},{key:'document',label:'المستند'},{key:'description',label:'البيان'},money('debit','عليه (مدين)'),money('credit','له (دائن)'),money('balance','الرصيد')],rows,{note:`الرصيد الختامي: ${st.closingBalanceLabel}`})}const rows=db.all<Record<string,ReportCell>>(sql`SELECT 'customer' partyType,id,name FROM customers WHERE active=1 AND is_walk_in=0 UNION ALL SELECT 'supplier',id,name FROM suppliers WHERE active=1 AND ${role === 'owner' ? 1 : 0}=1 ORDER BY name`);return base('party-statement',r,[{key:'partyType',label:'النوع'},{key:'id',label:'الرقم',type:'number'},{key:'name',label:'الحساب'}],rows,{note:'اختر نوع الحساب والحساب لعرض كشفه خلال الفترة.'})}
function purchases(db:DbLike,role:ReportRole,options:ReportOptions):ReportResult{ownerOnly(role,'تقرير المشتريات');const r=range(options);const rows=db.all<Record<string,ReportCell>>(sql`SELECT i.date,s.name supplier,COUNT(*) invoices,SUM(i.total) total,SUM(i.paid) paid,SUM(i.total-i.paid) onAccount FROM purchase_invoices i JOIN suppliers s ON s.id=i.supplier_id WHERE i.status='posted' AND i.date>=${r.from} AND i.date<=${r.to} GROUP BY i.date,s.id ORDER BY i.date DESC,s.name`);return base('purchases',r,[{key:'date',label:'التاريخ',type:'date'},{key:'supplier',label:'المورد'},{key:'invoices',label:'الفواتير',type:'number'},money('total','المشتريات'),money('paid','المدفوع'),money('onAccount','الآجل')],rows)}
function returnsAdjustments(db:DbLike,role:ReportRole,options:ReportOptions):ReportResult{const r=range(options);const rows=db.all<Record<string,ReportCell>>(sql`SELECT date(datetime(x.at/1000,'unixepoch','localtime')) date,x.kind,x.number,x.name,x.quantity,x.value FROM (SELECT r.created_at at,'مرتجع مبيعات' kind,r.number,p.name,ri.base_qty quantity,-ri.total value FROM sales_returns r JOIN sales_return_items ri ON ri.return_id=r.id JOIN products p ON p.id=ri.product_id UNION ALL SELECT r.created_at,'مرتجع مشتريات',r.number,p.name,-ri.base_qty,-ri.total FROM purchase_returns r JOIN purchase_return_items ri ON ri.return_id=r.id JOIN products p ON p.id=ri.product_id UNION ALL SELECT a.created_at,'تلف/جرد',a.number,p.name,ai.qty_delta,ai.value_delta FROM stock_adjustments a JOIN stock_adjustment_items ai ON ai.adjustment_id=a.id JOIN products p ON p.id=ai.product_id WHERE a.type IN ('damage','count')) x WHERE x.at>=${r.fromMs} AND x.at<${r.toMs} ORDER BY x.at DESC`);const columns:ReportColumn[]=[{key:'date',label:'التاريخ',type:'date'},{key:'kind',label:'النوع'},{key:'number',label:'الرقم',type:'number'},{key:'name',label:'الصنف'},qty('quantity','الكمية')];
  // damage/count values are at average cost and purchase-return values at purchase cost: owner only
  if(role==='owner')columns.push(money('value','القيمة'));else rows.forEach(x=>{delete x.value});return base('returns-adjustments',r,columns,rows)}
/** An amount in its own box currency (agorot / cents / fils) as text; an ILS column carries the number. */
const boxAmount = (minor: ReportCell | undefined, currency: ReportCell | undefined) => formatForeign(Number(minor), currency as Currency);
const currencyName = (currency: ReportCell | undefined) => CURRENCY_LABELS[currency as Currency] ?? String(currency);
const boxAmountColumn = (key: string, label: string): ReportColumn => ({ key, label, type: 'number' });

/** `type` / `direction` stay as codes in the rows; the Arabic names are their own columns. Owner notes are owner-only. */
function cashMovements(db: DbLike, role: ReportRole, options: ReportOptions): ReportResult {
  const r = range(options);
  const rows = db.all<Record<string, ReportCell>>(sql`
    SELECT s.business_date date, t.created_at createdAt, m.name box, t.doc_type type, t.direction, t.currency,
      t.foreign_amount amount, t.ils_amount ilsAmount, u.name user,
      COALESCE(NULLIF(e.notes,''), NULLIF(b.notes,''), NULLIF(t.reference,'')) notes
    FROM cash_transactions t JOIN cash_sessions s ON s.id=t.session_id
    JOIN payment_methods m ON m.id=t.payment_method_id JOIN users u ON u.id=t.user_id
    LEFT JOIN expenses e ON e.id=t.doc_id AND t.doc_type IN ('expense','expense_void')
    LEFT JOIN box_transfers b ON b.id=t.doc_id AND t.doc_type IN ('transfer','owner_deposit','owner_withdrawal')
    WHERE s.business_date>=${r.from} AND s.business_date<=${r.to} ORDER BY t.id DESC`)
    .filter((x) => role === 'owner' || !SUPPLIER_CASH_TYPES.includes(String(x.type)))
    .map((x) => ({
      ...x, typeText: cashTypeLabel(String(x.type)), directionText: cashDirectionLabel(String(x.direction)),
      currencyText: currencyName(x.currency), amountText: boxAmount(x.amount, x.currency),
      notes: role !== 'owner' && OWNER_FUND_TYPES.includes(String(x.type)) ? null : x.notes ?? null,
    }));
  return base('cash-movements', r, [
    { key: 'date', label: 'اليوم', type: 'date' }, { key: 'createdAt', label: 'الوقت', type: 'datetime' },
    { key: 'box', label: 'الصندوق' }, { key: 'typeText', label: 'الحركة' }, { key: 'directionText', label: 'الاتجاه' },
    { key: 'currencyText', label: 'العملة' }, boxAmountColumn('amountText', 'المبلغ'),
    money('ilsAmount', 'المعادل بالشيكل'), { key: 'notes', label: 'ملاحظات' }, { key: 'user', label: 'المستخدم' },
  ], rows);
}

/** Money the owner put into / took out of any box, with the note typed at the time (closed days included). */
function ownerFunds(db: DbLike, role: ReportRole, options: ReportOptions): ReportResult {
  ownerOnly(role, 'تقرير إيداعات وسحوبات المالك');
  const r = range(options);
  const raw = db.all<{
    date: string; createdAt: number; number: number; type: string; box: string; currency: Currency;
    amount: number; ils: number; notes: string | null;
  }>(sql`
    SELECT s.business_date date, t.created_at createdAt, b.number, t.doc_type type, m.name box, t.currency,
      t.foreign_amount amount, t.ils_amount ils, NULLIF(b.notes,'') notes
    FROM cash_transactions t JOIN cash_sessions s ON s.id=t.session_id JOIN box_transfers b ON b.id=t.doc_id
    JOIN payment_methods m ON m.id=t.payment_method_id
    WHERE t.doc_type IN ('owner_deposit','owner_withdrawal') AND s.business_date>=${r.from} AND s.business_date<=${r.to}
    ORDER BY t.id DESC`);
  const total = (type: string) => raw.reduce((sum, x) => sum + (x.type === type ? x.ils : 0), 0);
  const ownerDeposits = total('owner_deposit');
  const ownerWithdrawals = total('owner_withdrawal');
  return base('owner-funds', r, [
    { key: 'date', label: 'اليوم', type: 'date' }, { key: 'createdAt', label: 'الوقت', type: 'datetime' },
    { key: 'number', label: 'الرقم', type: 'number' }, { key: 'box', label: 'الصندوق' },
    { key: 'currencyText', label: 'العملة' }, boxAmountColumn('amountText', 'المبلغ'),
    money('deposit', 'إيداع (بالشيكل)'), money('withdrawal', 'سحب (بالشيكل)'),
    { key: 'notes', label: 'ملاحظات' },
  ], raw.map((x) => ({
    date: x.date, createdAt: x.createdAt, number: x.number, type: x.type, typeText: cashTypeLabel(x.type), box: x.box,
    currencyText: currencyName(x.currency), amountText: boxAmount(x.amount, x.currency),
    deposit: x.type === 'owner_deposit' ? x.ils : null, withdrawal: x.type === 'owner_withdrawal' ? x.ils : null,
    notes: x.notes,
  })), { summary: { ownerDeposits, ownerWithdrawals, ownerNet: ownerDeposits - ownerWithdrawals } });
}
export interface SupplierOrderRow { supplierId: number | null; supplier: string; name: string; cartons: number; unitName: string }
export function groupSupplierOrders(rows: SupplierOrderRow[]) {
  const groups = new Map<string, { supplierId: number | null; supplier: string; items: Omit<SupplierOrderRow, 'supplierId' | 'supplier'>[] }>();
  for (const row of rows) {
    const key = `${row.supplierId ?? 'none'}:${row.supplier}`;
    const group = groups.get(key) ?? { supplierId: row.supplierId, supplier: row.supplier, items: [] };
    group.items.push({ name: row.name, cartons: row.cartons, unitName: row.unitName });
    groups.set(key, group);
  }
  return [...groups.values()];
}
/** Cashier: no supplier column (who the shop buys from is purchase data, invariant 10). */
function reorder(db:DbLike,role:ReportRole,options:ReportOptions):ReportResult{
  const r=range(options);const days=Math.max(1,Math.floor((r.toMs-r.fromMs)/DAY));
  const raw=db.all<{id:number;code:string;name:string;stock:number;minStock:number;sold:number;supplierId:number|null;supplier:string|null}>(sql`
    SELECT p.id,p.code,p.name,p.stock_qty stock,p.min_stock_base minStock,
      COALESCE(SUM(CASE WHEN i.status='posted' AND ${sql.raw(inDays('i', 'posted_at', r))} THEN x.base_qty ELSE 0 END),0) sold,
      (SELECT pi.supplier_id FROM purchase_items pit JOIN purchase_invoices pi ON pi.id=pit.purchase_id WHERE pit.product_id=p.id AND pi.status='posted' ORDER BY pi.date DESC,pi.id DESC LIMIT 1) supplierId,
      (SELECT s.name FROM purchase_items pit JOIN purchase_invoices pi ON pi.id=pit.purchase_id JOIN suppliers s ON s.id=pi.supplier_id WHERE pit.product_id=p.id AND pi.status='posted' ORDER BY pi.date DESC,pi.id DESC LIMIT 1) supplier
    FROM products p LEFT JOIN sales_invoice_items x ON x.product_id=p.id LEFT JOIN sales_invoices i ON i.id=x.invoice_id
    WHERE p.active=1 AND p.min_stock_base>0 GROUP BY p.id HAVING p.stock_qty<=p.min_stock_base ORDER BY supplier,p.name`);
  const rows=raw.map(p=>{const daily=Math.round(p.sold/days);const suggested=Math.max(0,p.minStock+daily*30-p.stock);const units=unitsOf(db,p.id);const carton=[...units].sort((a,b)=>b.factor-a.factor)[0]!;return{productId:p.id,code:p.code,name:p.name,...(role==='owner'?{supplierId:p.supplierId,supplier:p.supplier??'بدون مورد سابق'}:{}),current:formatQty(p.stock,units),minimum:formatQty(p.minStock,units),sold:p.sold,daily,suggested,suggestedText:formatQty(suggested,units),cartons:Math.ceil(suggested/carton.factor),unitName:carton.name}});
  return base('reorder',r,[...(role==='owner'?[{key:'supplier',label:'آخر مورد'}]:[]),{key:'code',label:'الرمز'},{key:'name',label:'الصنف'},{key:'current',label:'المتوفر'},{key:'minimum',label:'الحد الأدنى'},qty('sold','مبيعات الفترة'),qty('daily','متوسط يومي'),{key:'suggestedText',label:'الكمية المقترحة'},{key:'cartons',label:'وحدات الطلب',type:'number'},{key:'unitName',label:'وحدة الطلب'}],rows,{note:role==='owner'?'الاقتراح يرفع المخزون إلى الحد الأدنى مع تغطية 30 يوماً، ومجموعات الطلب تعتمد آخر مورد شراء.':'الاقتراح يرفع المخزون إلى الحد الأدنى مع تغطية 30 يوماً.'})
}

function deadStock(db: DbLike, role: ReportRole, options: ReportOptions): ReportResult {
  const r = range(options);
  const daysFilter = options.from && options.to ? Math.max(1, Math.floor((r.toMs - r.fromMs) / DAY)) : 60;
  const cutoffMs = Date.now() - (daysFilter * DAY);

  const raw = db.all<{
    id: number; code: string; name: string; category: string | null; stockQty: number; stockValue: number;
    lastSaleMs: number | null; nearestExpiry: string | null;
  }>(sql`
    SELECT p.id, p.code, p.name, c.name category, p.stock_qty stockQty, p.stock_value stockValue,
      (SELECT MAX(i.posted_at) FROM sales_invoice_items x JOIN sales_invoices i ON i.id=x.invoice_id WHERE x.product_id=p.id AND i.status='posted') lastSaleMs,
      (SELECT MIN(b.expiry_date) FROM batches b WHERE b.product_id=p.id AND b.qty_remaining>0 AND b.expiry_date IS NOT NULL) nearestExpiry
    FROM products p
    LEFT JOIN categories c ON c.id = p.category_id
    WHERE p.active = 1 AND p.stock_qty > 0
    ORDER BY p.stock_value DESC, p.name ASC
  `);

  const filtered = raw.filter((p) => p.lastSaleMs === null || p.lastSaleMs < cutoffMs);
  const now = Date.now();
  const rows = filtered.map((p) => {
    const units = unitsOf(db, p.id);
    const daysSince = p.lastSaleMs ? Math.floor((now - p.lastSaleMs) / DAY) : null;
    return {
      code: p.code,
      name: p.name,
      category: p.category ?? 'عام',
      stockText: formatQty(p.stockQty, units),
      daysSinceText: daysSince !== null ? `${daysSince} يوم` : 'راكد تماماً (لم يُبع)',
      lastSaleDate: p.lastSaleMs ? new Date(p.lastSaleMs).toLocaleDateString('en-CA') : 'لم يُبع مطلقاً',
      nearestExpiry: p.nearestExpiry ?? '—',
      stockValue: p.stockValue,
    };
  });

  const columns: ReportColumn[] = [
    { key: 'code', label: 'الرمز' },
    { key: 'name', label: 'الصنف' },
    { key: 'category', label: 'التصنيف' },
    { key: 'stockText', label: 'الرصيد المتوفر' },
    { key: 'daysSinceText', label: 'مدة الركود' },
    { key: 'lastSaleDate', label: 'آخر بيع' },
    { key: 'nearestExpiry', label: 'أقرب صلاحية' },
  ];

  if (role === 'owner') {
    columns.push(money('stockValue', 'قيمة رأس المال المجمد'));
  } else {
    rows.forEach((x) => { delete (x as { stockValue?: number }).stockValue; });
    rows.sort((a, b) => a.name.localeCompare(b.name, 'ar')); // the value ranking itself is confidential
  }

  const totalValue = rows.reduce((acc, r) => acc + (Number(r.stockValue) || 0), 0);
  return base('dead-stock', r, columns, rows, {
    summary: { count: rows.length, ...(role === 'owner' ? { stockValue: totalValue } : {}) },
    note: `الأصناف المتوفرة في المخزن بدون حركة بيع منذ ${daysFilter} يوماً فأكثر.`,
  });
}

function customerProfitability(db: DbLike, role: ReportRole, options: ReportOptions): ReportResult {
  if (role !== 'owner') throw new BusinessError('تقرير تحليل ربحية العملاء متاح للمالك فقط', 'auth.forbidden');
  const r = range(options);

  const sales = db.all<{
    id: number; name: string; tier: string; totalSales: number; totalPaid: number; invoiceCount: number; totalCogs: number;
  }>(sql`
    SELECT c.id, c.name, c.price_tier tier,
      COALESCE(SUM(i.total), 0) totalSales,
      COALESCE(SUM(i.paid), 0) totalPaid,
      COUNT(DISTINCT i.id) invoiceCount,
      COALESCE(SUM(x.cogs), 0) totalCogs
    FROM customers c
    JOIN sales_invoices i ON i.customer_id = c.id AND i.status = 'posted' AND ${sql.raw(inDays('i', 'posted_at', r))}
    JOIN (SELECT invoice_id, SUM(cogs) cogs FROM sales_invoice_items GROUP BY invoice_id) x ON x.invoice_id = i.id
    WHERE c.is_walk_in = 0
    GROUP BY c.id
  `);

  const returns = db.all<{
    customerId: number; totalReturns: number; restockedCogs: number;
  }>(sql`
    SELECT r.customer_id customerId,
      COALESCE(SUM(ri.total), 0) totalReturns,
      COALESCE(SUM(CASE WHEN ri.to_damaged = 0 THEN ri.cogs ELSE 0 END), 0) restockedCogs
    FROM sales_returns r
    JOIN sales_return_items ri ON ri.return_id = r.id
    WHERE ${sql.raw(inDays('r', 'created_at', r))} AND r.customer_id IS NOT NULL
    GROUP BY r.customer_id
  `);

  const rows = sales.map((s) => {
    const ret = returns.find((x) => x.customerId === s.id);
    const revenue = s.totalSales - (ret?.totalReturns ?? 0);
    const netCogs = s.totalCogs - (ret?.restockedCogs ?? 0);
    const profit = revenue - netCogs;
    const margin = revenue > 0 ? Math.round((profit / revenue) * 1000) / 10 : 0;
    const bal = db.get<{ v: number | null }>(sql`SELECT SUM(debit - credit) v FROM party_ledger WHERE party_type='customer' AND party_id=${s.id}`).v ?? 0;
    return {
      name: s.name,
      tier: tierName(db, s.tier),
      invoiceCount: s.invoiceCount,
      sales: s.totalSales,
      revenue,
      cogs: netCogs,
      profit,
      marginText: `${margin}%`,
      balance: bal,
      paid: s.totalPaid,
    };
  });

  rows.sort((a, b) => b.profit - a.profit);

  const totals = rows.reduce(
    (a, x) => ({
      sales: a.sales + x.sales,
      revenue: a.revenue + x.revenue,
      cogs: a.cogs + x.cogs,
      grossProfit: a.grossProfit + x.profit,
      invoices: a.invoices + x.invoiceCount,
    }),
    { sales: 0, revenue: 0, cogs: 0, grossProfit: 0, invoices: 0 }
  );

  return base('customer-profitability', r, [
    { key: 'name', label: 'العميل' },
    { key: 'tier', label: 'الشريحة' },
    { key: 'invoiceCount', label: 'عدد الفواتير', type: 'number' },
    money('revenue', 'صافي المبيعات'),
    money('cogs', 'التكلفة المحققة'),
    money('profit', 'صافي الربح'),
    { key: 'marginText', label: 'نسبة الهامش' },
    money('balance', 'الرصيد المدين الحالي'),
  ], rows, {
    summary: { ...totals, netProfit: totals.grossProfit },
    note: 'ترتيب العملاء حسب صافي الربح المحقق (المبيعات مطروحاً منها المرتجعات وتكلفة البضاعة المباعة).',
  });
}

export function getReport(db: DbLike, id: ReportId, role: ReportRole, options: ReportOptions = {}): ReportResult {
  switch(id){case'profit-loss':return profitLoss(db,role,options);case'debt-aging':return debtAging(db,role,options);case'inventory':return inventory(db,role,options);case'top-performance':return topPerformance(db,role,options);case'audit':return audit(db,options);case'close-variances':return closeVariances(db,options);case'payment-methods':return paymentMethodsReport(db,options);case'item-movement':return itemMovement(db,role,options);case'party-statement':return partyStatement(db,role,options);case'purchases':return purchases(db,role,options);case'returns-adjustments':return returnsAdjustments(db,role,options);case'cash-movements':return cashMovements(db,role,options);case'reorder':return reorder(db,role,options);case'dead-stock':return deadStock(db,role,options);case'customer-profitability':return customerProfitability(db,role,options);case'owner-funds':return ownerFunds(db,role,options)}
}

/**
 * A report as an RTL Excel sheet: title + period, frozen filterable header, money as real ₪ numbers, dates and times
 * as real Excel dates (not raw milliseconds), and the report's summary totals below the rows (counts stay counts).
 */
export async function exportReportExcel(report: ReportResult) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'حرز الله';
  const ws = wb.addWorksheet(report.title.slice(0, 31), { views: [{ rightToLeft: true }] });
  const width = Math.max(2, report.columns.length);
  const MONEY = '#,##0.00 "₪"';
  ws.mergeCells(1, 1, 1, width);
  const title = ws.getCell(1, 1);
  title.value = report.title;
  title.font = { bold: true, size: 18, color: { argb: 'FF0F3D5E' } };
  title.alignment = { horizontal: 'center' };
  ws.mergeCells(2, 1, 2, width);
  ws.getCell(2, 1).value = `الفترة: ${report.from} — ${report.to}${report.note ? ` · ${report.note}` : ''}`;
  ws.getCell(2, 1).alignment = { horizontal: 'center', wrapText: true };
  ws.addRow(report.columns.map((c) => c.label));
  const header = ws.getRow(3);
  header.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  header.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F3D5E' } };
  const cellValue = (c: ReportColumn, v: ReportCell | undefined): ExcelJS.CellValue => {
    if (v === null || v === undefined || v === '') return '';
    if (c.type === 'money' && typeof v === 'number') return v / 100;
    if (c.type === 'datetime' && typeof v === 'number') return new Date(v);
    if (c.type === 'date' && typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)) {
      const [y, m, d] = v.split('-').map(Number) as [number, number, number];
      return new Date(Date.UTC(y, m - 1, d));
    }
    return v;
  };
  for (const row of report.rows) ws.addRow(report.columns.map((c) => cellValue(c, row[c.key])));
  report.columns.forEach((c, index) => {
    const column = ws.getColumn(index + 1);
    const longest = Math.max(c.label.length + 4, ...report.rows.map((r) => String(r[c.key] ?? '').length + 2));
    column.width = Math.min(40, Math.max(c.type === 'datetime' ? 18 : 14, longest));
    if (c.type === 'money') column.numFmt = MONEY;
    if (c.type === 'date') column.numFmt = 'dd/mm/yyyy';
    if (c.type === 'datetime') column.numFmt = 'dd/mm/yyyy hh:mm';
    column.alignment = { horizontal: 'right' };
  });
  ws.autoFilter = { from: { row: 3, column: 1 }, to: { row: 3, column: report.columns.length } };
  ws.views = [{ rightToLeft: true, state: 'frozen', ySplit: 3 }];
  if (report.summary && Object.keys(report.summary).length) {
    ws.addRow([]);
    for (const [key, value] of Object.entries(report.summary)) {
      const row = ws.addRow([summaryLabel(key), isCountSummary(key) ? value : value / 100]);
      row.font = { bold: true };
      if (!isCountSummary(key)) row.getCell(2).numFmt = MONEY;
    }
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}
