import type { api } from '../api';
import type { ManagedModel, ManagedModelPrice } from '../types';
import { formatPerMillion, parsePerMillionInput, toPerMillion } from './pricingUnits';

/** Dual pricing and official references are optional in older catalogs. */
export type ModelManagementPrice = ManagedModelPrice & {
  count_price?: number | null;
  official_input_price?: number | null;
  official_output_price?: number | null;
  official_cache_price?: number | null;
};

export interface ModelPricingDraft {
  input: string;
  output: string;
  cache: string;
  countPrice: string;
  priceType: string;
  ratio: string;
  officialInput: string;
  officialOutput: string;
  officialCache: string;
}

type PricedRow = Pick<ManagedModel, 'id' | 'model_ratio'> & { price?: ModelManagementPrice | null };
type PriceRequest = Parameters<typeof api.upsertModelPrice>[0];
type ValidationError = 'price' | 'ratio' | 'official';

export function makeModelPricingDraft(model: PricedRow): ModelPricingDraft {
  const p = model.price;
  return {
    input: p?.input_price ? String(toPerMillion(p.input_price)) : '',
    output: p?.output_price ? String(toPerMillion(p.output_price)) : '',
    cache: p?.cache_price != null ? String(toPerMillion(p.cache_price)) : '',
    countPrice: p?.count_price != null ? String(p.count_price) : '',
    priceType: p?.price_type || 'token',
    ratio: typeof model.model_ratio === 'number' && model.model_ratio !== 1 ? String(model.model_ratio) : '',
    officialInput: p?.official_input_price != null ? String(p.official_input_price) : '',
    officialOutput: p?.official_output_price != null ? String(p.official_output_price) : '',
    officialCache: p?.official_cache_price != null ? String(p.official_cache_price) : '',
  };
}

/** Preserve the endpoint's existing null, unchanged and zero distinctions. */
export function serializeModelPricingDraft(
  model: Pick<PricedRow, 'id' | 'model_ratio'>,
  draft: ModelPricingDraft,
): { ok: true; body: PriceRequest } | { ok: false; error: ValidationError } {
  const { input, output, cache, countPrice, priceType, ratio, officialInput, officialOutput, officialCache } = draft;
  const free = priceType === 'free';
  const count = priceType === 'count';
  const inVal = free ? 0 : parsePerMillionInput(input);
  const outVal = free || count ? 0 : parsePerMillionInput(output);
  const cacheVal = free || count || cache.trim() === '' ? null : parsePerMillionInput(cache);
  // Independent per-call price remains set even when hidden in free mode.
  const countVal = countPrice.trim() === '' ? null : Number(countPrice);
  if (!Number.isFinite(inVal) || !Number.isFinite(outVal) || inVal < 0 || outVal < 0) {
    return { ok: false, error: 'price' };
  }
  if (countVal !== null && (!Number.isFinite(countVal) || countVal < 0)) {
    return { ok: false, error: 'price' };
  }
  const ratioVal = free || ratio.trim() === '' ? undefined : Number(ratio);
  if (ratioVal !== undefined && (!Number.isFinite(ratioVal) || ratioVal < 0)) {
    return { ok: false, error: 'ratio' };
  }
  const parseOptionalNonNeg = (raw: string): number | null | undefined => {
    const text = raw.trim();
    if (text === '') return null;
    const n = Number(text);
    return Number.isFinite(n) && n >= 0 ? n : undefined;
  };
  const officialIn = parseOptionalNonNeg(officialInput);
  const officialOut = parseOptionalNonNeg(officialOutput);
  const officialCacheVal = parseOptionalNonNeg(officialCache);
  if (officialIn === undefined || officialOut === undefined || officialCacheVal === undefined) {
    return { ok: false, error: 'official' };
  }

  // This endpoint replaces the price row, so the reference prices must be
  // written back (including null for fields the operator explicitly cleared).
  return {
    ok: true,
    body: {
      model: model.id,
      input_price: inVal,
      output_price: outVal,
      cache_price: cacheVal,
      count_price: countVal,
      price_type: priceType,
      model_ratio: ratioVal === model.model_ratio ? undefined : ratioVal,
      official_input_price: officialIn,
      official_output_price: officialOut,
      official_cache_price: officialCacheVal,
    },
  };
}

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
