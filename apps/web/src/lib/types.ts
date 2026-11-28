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
  shop: { name: string; subtitle: string; activity?: string; address?: string; phone?: string } | null;
  theme: 'light' | 'dark';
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
