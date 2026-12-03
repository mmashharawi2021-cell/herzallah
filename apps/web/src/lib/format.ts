import { CURRENCY_LABELS, formatForeign, formatShekel } from '@herzallah/shared';
import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';
import type { Currency, PriceTier } from './types';

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export const DEFAULT_TIER_LABELS: Readonly<Record<PriceTier, string>> = { retail: 'مفرق', wholesale: 'جملة', super_wholesale: 'جملة الجملة' };
/**
 * The price-tier names saved in Settings → «أسماء شرائح الأسعار» (3.9). One live object for every screen and print
 * template: `fetchShop()` (lib/shop.ts) refreshes it each time the shop info is loaded (login screen, after saving).
 */
export const TIER_LABELS: Record<PriceTier, string> = { ...DEFAULT_TIER_LABELS };
export function setTierLabels(names: Partial<Record<PriceTier, string>> | null | undefined) {
  for (const tier of Object.keys(DEFAULT_TIER_LABELS) as PriceTier[]) {
    const name = names?.[tier]?.trim();
    TIER_LABELS[tier] = name || DEFAULT_TIER_LABELS[tier];
  }
}

const SYMBOL: Record<Currency, string> = { ILS: '₪', USD: '$', JOD: 'د.أ' };

/** 12345 → "123.45 ₪" */
export function shekel(agorot: number): string {
  return `${formatShekel(agorot)} ₪`;
}

/** Amount in a currency's minor units → "15.00 $" / "50.250 د.أ" */
export function money(minor: number, currency: Currency): string {
  return currency === 'ILS' ? shekel(minor) : `${formatForeign(minor, currency)} ${SYMBOL[currency]}`;
}

export function currencyLabel(c: Currency) {
  return CURRENCY_LABELS[c];
}

const pad = (n: number) => String(n).padStart(2, '0');

/** "2026-11-28" → "28/11/2026" */
export function dateText(iso: string): string {
  const [y, m, d] = iso.split('-');
  return `${d}/${m}/${y}`;
}

export function todayText(d = new Date()): string {
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}`;
}

export function timeText(ms: number): string {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const WEEKDAYS = ['الأحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];
export function weekday(d = new Date()) {
  return WEEKDAYS[d.getDay()]!;
}
