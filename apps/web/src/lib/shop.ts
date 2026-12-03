import { useQuery } from '@tanstack/react-query';
import { api } from './api';
import { setTierLabels, TIER_LABELS } from './format';
import type { ShopInfo } from './types';

/** Loads the public shop info and applies its saved price-tier names to `TIER_LABELS` (screens and prints). */
export async function fetchShop(): Promise<ShopInfo> {
  const info = await api<ShopInfo>('/api/shop');
  setTierLabels(info.priceTierNames);
  return info;
}

/** Tier names for rendering; the component re-renders when the shop info (and so the names) change. */
export function useTierLabels() {
  useQuery({ queryKey: ['shop'], queryFn: fetchShop });
  return TIER_LABELS;
}
