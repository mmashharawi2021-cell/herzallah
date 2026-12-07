/** Labels of report summary values, shared by the report screen, its print/PDF template and its Excel export. */
export const REPORT_SUMMARY_LABELS: Record<string, string> = {
  sales: 'المبيعات', returns: 'المرتجعات', revenue: 'صافي المبيعات', cogs: 'تكلفة البضاعة', grossProfit: 'مجمل الربح',
  expenses: 'المصاريف', adjustments: 'التلف وفروقات الجرد', netProfit: 'صافي الربح', stockValue: 'قيمة المخزون',
  count: 'عدد الأصناف', invoices: 'عدد الفواتير', totalSales: 'إجمالي المبيعات', totalCogs: 'إجمالي التكلفة', totalProfit: 'إجمالي الأرباح',
  ownerDeposits: 'مجموع الإيداعات', ownerWithdrawals: 'مجموع السحوبات', ownerNet: 'الصافي (إيداع − سحب)',
};

/** Summary values that are counts, not agorot (never shown as ₪). */
const COUNT_KEYS = new Set(['count', 'invoices']);
export const isCountSummary = (key: string) => COUNT_KEYS.has(key);
export const summaryLabel = (key: string) => REPORT_SUMMARY_LABELS[key] ?? key;
