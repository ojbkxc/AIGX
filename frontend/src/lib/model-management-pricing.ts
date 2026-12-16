import type { ManagedModelPrice } from '../types';
import { formatPerMillion } from './pricingUnits';

/** Dual pricing and official references are optional in older catalogs. */
export type ModelManagementPrice = ManagedModelPrice & {
  count_price?: number | null;
  official_input_price?: number | null;
  official_output_price?: number | null;
  official_cache_price?: number | null;
};

/** Match the existing compact table format, not the wider precision tooltip. */
function compactPrice(n: number | null | undefined): string {
  if (n == null) return '—';
  if (n < 0.01) return String(parseFloat(n.toFixed(4)));
  if (n < 1) return String(parseFloat(n.toFixed(3)));
  return n.toFixed(2);
}

type ModelPriceCell =
  | { kind: 'unpriced' }
  | { kind: 'free' }
  | { kind: 'count'; compact: string }
  | { kind: 'token'; compact: string; perMillion: string };

export function modelManagementPriceCell(price: ModelManagementPrice | null | undefined): ModelPriceCell {
  if (!price) return { kind: 'unpriced' };
  const countPositive = price.count_price != null && Number.isFinite(price.count_price) && price.count_price > 0;
  if (price.price_type === 'free') return { kind: 'free' };
  if (price.price_type === 'count') {
    if (price.input_price === 0 && !countPositive) return { kind: 'free' };
    return { kind: 'count', compact: `¥${compactPrice(price.input_price)}` };
  }
  if (price.input_price === 0 && price.output_price === 0 &&
      (price.cache_price == null || price.cache_price === 0) && !countPositive) {
    return { kind: 'free' };
  }
  return {
    kind: 'token',
    compact: `¥${compactPrice(price.input_price)}/¥${compactPrice(price.output_price)}`,
    perMillion: `${formatPerMillion(price.input_price)} / ${formatPerMillion(price.output_price)}`,
  };
}
