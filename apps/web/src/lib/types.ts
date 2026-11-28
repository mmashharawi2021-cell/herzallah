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
