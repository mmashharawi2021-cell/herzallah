// Response shapes of the local API (mirrors packages/server services).
export type Role = 'owner' | 'cashier';
export type PriceTier = 'retail' | 'wholesale' | 'super_wholesale';
export type Currency = 'ILS' | 'USD' | 'JOD';

export interface User {
  id: number;
  name: string;
  role: Role;
}

export interface ShopInfo {
  shop: { name: string; subtitle: string; activity?: string; address?: string; phone?: string; logo?: string | null; invoiceFooter?: string } | null;
  theme: 'light' | 'dark';
  printers?: { thermal: string | null; a4: string | null };
  /** Names saved in Settings for the three price tiers (3.9). */
  priceTierNames?: Record<PriceTier, string>;
}

export interface PaymentMethod {
  id: number;
  name: string;
  kind: 'cash' | 'electronic' | 'credit';
  currency: Currency;
  sort: number;
}

export interface SessionBox {
  methodId: number;
  name: string;
  kind: string;
  currency: Currency;
  opening: number;
  incoming: number;
  outgoing: number;
  expected: number;
}

export interface SessionState {
  today: string;
  session: { id: number; businessDate: string; status: string; openedAt: number } | null;
  stale: boolean;
  boxes: SessionBox[];
}

export interface Dashboard {
  date: string;
  role: Role;
  sales: { tier: PriceTier; count: number; total: number; paid: number; onAccount: number }[];
  salesTotal: number;
  boxes: { methodId: number; name: string; kind: string; currency: Currency; amount: number }[];
  lowStock: { productId: number; code: string; name: string; qtyText: string; minText: string; stockQty: number }[];
  expiring: { batchId: number; productId: number; name: string; expiryDate: string; daysLeft: number; qtyText: string }[];
  recentInvoices: { id: number; number: number; time: number; customer: string; tier: PriceTier; total: number; onAccount: number; user: string }[];
  owner?: {
    grossProfit: number;
    expenses: number;
    costVariance: number;
    stockAdjustments: number;
    netProfit: number;
    receivables: number;
    payables: number;
    stockValue: number;
    ownerPin: {
      count: number;
      threshold: number;
      alert: boolean;
      byUser: { userId: number; name: string; count: number }[];
      byAction: { action: string; label: string; count: number }[];
    };
    smartBriefing: {
      criticalExpiry: { count: number; items: { name: string; daysLeft: number; qtyText: string }[] };
      fastLowStock: { productId: number; name: string; sold30: number; sold30Text: string; qtyText: string }[];
      overdueReceivables: { customerId: number; name: string; overdue: number; total: number }[];
    };
  };
}

export interface ProductUnit {
  id: number;
  name: string;
  factor: number;
  priceRetail: number;
  priceWholesale: number;
  priceSuperWholesale: number;
  isDefaultSale: boolean;
  isDefaultPurchase: boolean;
  barcodes: string[];
}

export interface ProductRow {
  id: number;
  code: string;
  name: string;
  categoryId: number | null;
  category: string | null;
  active: boolean;
  trackExpiry: boolean;
  minStockBase: number;
  stockQty: number;
  qtyText: string;
  low: boolean;
  nearestExpiry: string | null;
  expiringSoon: boolean;
  units: ProductUnit[];
  stockValue?: number;
  avgCost?: number;
}

export interface Batch {
  id: number;
  expiryDate: string | null;
  qtyReceived: number;
  qtyRemaining: number;
  qtyText: string;
  receivedText: string;
  sourceType: string;
  createdAt: number;
}

export interface ProductDetail extends ProductRow {
  notes: string | null;
  batches: Batch[];
  lastCostAgorot?: number;
  lastCostBaseQty?: number;
}

export interface Movement {
  id: number;
  type: string;
  label: string;
  docNumber: number | null;
  createdAt: number;
  user: string;
  qtyIn: number;
  qtyOut: number;
  balance: number;
  inText: string;
  outText: string;
  balanceText: string;
  value?: number;
  valueAfter?: number;
}

export interface Category {
  id: number;
  name: string;
  products: number;
}

export interface SaleDetail {
  id: number;
  number: number;
  version: number;
  status: string;
  replacesInvoiceId: number | null;
  priceTier: PriceTier;
  postedAt: number | null;
  date: string | null;
  user: string;
  customer: { id: number; name: string; phone: string | null; address: string | null; isWalkIn: boolean; priceTier: PriceTier; creditLimit: number };
  items: {
    id: number; lineNo: number; productId: number; productName: string; productCode: string; unitId: number; unitName: string; factor: number;
    qty: number; baseQty: number; unitPrice: number; discount: number; total: number; returnedBase: number;
  }[];
  payments: { methodId: number; method: string; kind: string; currency: Currency; amount: number; rateMicro: number; ilsAmount: number; reference: string | null }[];
  subtotal: number;
  invoiceDiscount: number;
  total: number;
  paid: number;
  onAccount: number;
  returnsTotal?: number;
  netTotal?: number;
  remaining?: number;
  paymentStatus?: 'paid' | 'partial' | 'credit' | 'returned' | 'voided';
  maxCashRefundable?: number;
  previousBalance: number;
  currentBalance: number;
  notes: string | null;
  hasReturns: boolean;
}

export interface Customer {
  id: number;
  code: string;
  name: string;
  phone: string | null;
  priceTier: PriceTier;
  creditLimit: number;
  isWalkIn: boolean;
  balance: number;
}

export interface DraftView {
  id: number;
  status: 'draft' | 'held';
  holdLabel: string | null;
  customerId: number;
  priceTier: PriceTier;
  invoiceDiscount: number;
  notes: string | null;
  replacesInvoiceId: number | null;
  replacesNumber: number | null;
  lines: { productId: number; unitId: number; qty: number; unitPrice: number; discount: number }[];
  products: ProductRow[];
  belowCostLineIndices?: number[];
}

export interface QuickPickItem {
  productId: number;
  name: string;
  code: string;
  categoryId: number | null;
  categoryName: string | null;
  unitId: number;
  unitName: string;
  factor: number;
  priceRetail: number;
  priceWholesale: number;
  priceSuperWholesale: number;
  isPinned: boolean;
  colorIndex: number;
}

export interface SuggestedPurchaseDraft {
  supplierId: number;
  supplierName: string;
  lines: {
    productId: number;
    name: string;
    code: string;
    unitId: number;
    unitName: string;
    factor: number;
    suggestedQty: number;
    lastCostAgorot: number;
    stockQty: number;
    minStockBase: number;
  }[];
}

export interface Permissions {
  cashierMaxDiscountPercent: number;
  cashierCanSellOnCredit: boolean;
  cashierCanAddPaymentMethod: boolean;
  ownerPinRequired: string[];
}

export interface ReturnDetail {
  id: number;
  number: number;
  status?: 'posted' | 'voided';
  createdAt: number;
  invoiceNumber: number | null;
  customer: { id: number; name: string; phone: string | null; isWalkIn: boolean };
  user: string;
  refundType: 'cash' | 'account';
  refundMethod: string | null;
  items: { productName: string; unitName: string; factor: number; qty: number; unitPrice: number; total: number; toDamaged: boolean }[];
  total: number;
  notes: string | null;
}

export interface VoucherDetail {
  id: number;
  type: 'receipt' | 'payment';
  number: number;
  date: string;
  docAt?: string | null;
  createdAt: number;
  party: { type: 'customer' | 'supplier'; id: number; name: string; phone: string | null } | null;
  amountIls: number;
  discount?: number;
  totalSettled?: number;
  lines: { method: string; currency: Currency; amount: number; rateMicro: number; ilsAmount: number; reference: string | null }[];
  balanceAfter: number | null;
  user: string;
  notes: string | null;
}

export interface ClearingDetail {
  id: number;
  number: number;
  date: string;
  docAt?: string | null;
  createdAt: number;
  amount: number;
  reference: string | null;
  customer: { id: number; name: string; balanceAfter: number };
  supplier: { id: number; name: string; balanceAfter: number };
  user: string;
  notes: string | null;
}

export interface PartyTransferDetail {
  id: number;
  number: number;
  partyType: 'customer' | 'supplier';
  date: string;
  docAt?: string | null;
  createdAt: number;
  amount: number;
  referenceInvoiceId: number | null;
  referenceInvoiceNumber: number | null;
  reference: string | null;
  fromParty: { id: number; name: string; balanceAfter: number };
  toParty: { id: number; name: string; balanceAfter: number };
  user: string;
  notes: string | null;
  status: 'posted' | 'voided';
  creditLimitExceeded?: boolean;
}

export interface StatementRow {
  id: number;
  date: string;
  docAt?: string | null;
  docType: string;
  label: string;
  docNumber: number | null;
  docId: number | null;
  /** Voucher / clearing rows: still posted or cancelled. */
  docStatus: 'posted' | 'voided' | null;
  description: string | null;
  itemDetails?: string[];
  debit: number;
  credit: number;
  balance: number;
}

export interface Statement {
  partyType: 'customer' | 'supplier';
  party: { id: number; name: string; phone?: string | null; creditLimit?: number; priceTier?: PriceTier };
  from: string | null;
  to: string | null;
  openingBalance: number;
  openingBalanceLabel?: string;
  rows: StatementRow[];
  totalDebit: number;
  totalCredit: number;
  closingBalance: number;
  closingBalanceLabel?: string;
  closingBalanceShort?: string;
}

export interface Supplier {
  id: number;
  name: string;
  phone: string | null;
  address: string | null;
  active: boolean;
  openingBalance: number;
  balance: number;
  notes: string | null;
}

/** GET /api/backup/sync-status — the header save indicator. `lastError` / `locked` are sent to the owner only. */
export interface SyncStatusView {
  status: 'synced' | 'syncing' | 'local_only' | 'unconfigured';
  lastLocalAt: number | null;
  lastCloudAt: number | null;
  lastError?: string | null;
  locked?: boolean;
}

/** GET /api/backup/cloud — an encrypted backup stored in the Supabase bucket. */
export interface CloudBackup {
  name: string;
  size: number | null;
  createdAt: string | null;
  updatedAt: string | null;
  auto: boolean;
  /** Automatic copies: the computer that wrote it (null = the old shared copy) and whether it is this computer. */
  device?: string | null;
  thisDevice?: boolean;
}

/** GET /api/purchases/:id — a saved purchase invoice with every line as entered. */
export interface PurchaseDetail {
  id: number; number: number; version?: number; status?: 'posted' | 'voided'; canEdit?: boolean; editBlockReason?: string | null;
  supplierId: number; supplier: string; supplierPhone: string | null; supplierInvoiceNo: string | null;
  date: string; subtotal: number; discount: number; total: number; paid: number; user: string; notes: string | null;
  items: { id: number; productId: number; productName: string; unitId: number; unitName: string; factor: number; qty: number; baseQty: number; unitCost: number; isBonus: number | boolean; total: number; expiryDate: string | null; returnedBase: number }[];
  payments: { method: string; currency: string; amount: number; rateMicro: number; ilsAmount: number; reference: string | null }[];
  returns: { id: number; number: number; status?: 'posted' | 'voided'; createdAt: number; total: number }[];
  creditNotes?: { id: number; number: number; status: 'posted' | 'voided'; date: string; amount: number; stockAdjusted: number; profitEarned: number; reason: string | null }[];
}

/** GET /api/purchase-returns/:id — مرتجع مشتريات as a document. */
export interface PurchaseReturnDetail {
  id: number; number: number; status?: 'posted' | 'voided'; createdAt: number; purchaseId: number | null; purchaseNumber: number | null;
  supplierId: number; supplier: string; supplierPhone: string | null; total: number; user: string; notes: string | null;
  items: { productName: string; unitName: string; factor: number; qty: number; unitCost: number; total: number }[];
  refund: { type: 'cash'; method: string; amount: number } | { type: 'account' };
}

// ---- stock count sessions (جرد)
export type CountLineStatus = 'uncounted' | 'matched' | 'short' | 'surplus';
export type CountFilter = 'all' | CountLineStatus | 'moved' | 'diff';
export interface CountLine {
  productId: number; code: string; name: string; category: string | null;
  units: { id: number; name: string; factor: number }[];
  systemBase: number; currentBase: number; countedBase: number | null; diff: number | null;
  status: CountLineStatus; moved: boolean;
  systemText: string; countedText: string | null; diffText: string | null;
  countedAt: number | null; countedBy: string | null;
  /** Owner only. */
  valueDiff?: number;
}
export interface CountSummary {
  lines: number; counted: number; uncounted: number; matched: number; short: number; surplus: number; moved: number;
  shortValue?: number; surplusValue?: number; netValue?: number;
}
export interface CountSession {
  id: number; number: number; status: 'open' | 'posted' | 'cancelled'; title: string; categoryId: number | null; notes: string | null;
  createdAt: number; createdBy: string | null; updatedAt: number; postedAt: number | null; postedBy: string | null; approvedBy: string | null;
  adjustmentNumber: number | null; summary: CountSummary; lines: CountLine[];
}
export interface CountSessionRow {
  id: number; number: number; status: 'open' | 'posted' | 'cancelled'; title: string; createdAt: number; createdBy: string; postedAt: number | null;
  lines: number; counted: number; adjustmentNumber: number | null; valueDelta?: number;
}
