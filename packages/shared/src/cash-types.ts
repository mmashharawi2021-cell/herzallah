/** Arabic names of cash-box movements (`cash_transactions.doc_type`), shared by the cash screen and the reports. */
export const CASH_TYPE_LABELS: Record<string, string> = {
  sale: 'بيع', sale_void: 'إلغاء بيع', sale_return: 'مرتجع بيع', receipt: 'سند قبض',
  payment: 'سند صرف', purchase: 'شراء', purchase_return: 'مرتجع شراء', expense: 'مصروف',
  transfer: 'تحويل بين الصناديق', owner_deposit: 'إيداع المالك', owner_withdrawal: 'سحب المالك',
  opening_float: 'عهدة افتتاحية',
  receipt_void: 'إلغاء سند قبض', payment_void: 'إلغاء سند صرف', expense_void: 'إلغاء مصروف',
  admin: 'حركة إدارية',
};
export const cashTypeLabel = (type: string) => CASH_TYPE_LABELS[type] ?? 'حركة صندوق';
export const cashDirectionLabel = (direction: string) => (direction === 'in' ? 'وارد' : 'منصرف');
