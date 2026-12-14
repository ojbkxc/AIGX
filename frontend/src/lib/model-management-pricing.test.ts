import { expect, it } from 'vitest';
import {
  makeModelPricingDraft, modelManagementPriceCell, serializeModelPricingDraft,
  type ModelManagementPrice, type ModelPricingDraft,
} from './model-management-pricing';

const price: ModelManagementPrice = {
  model_name: 'fixture',
  price_type: 'token',
  input_price: 0.0001,
  output_price: 1000,
  cache_price: 0,
  count_price: 0.25,
  official_input_price: 0,
  official_output_price: 1100.375,
  official_cache_price: null,
};
const row = { id: 'fixture', model_ratio: 1.25, price };

function serialize(draft: Partial<ModelPricingDraft> = {}) {
  return serializeModelPricingDraft(row, { ...makeModelPricingDraft(row), ...draft });
}

it('round-trips a token model without conversion and never drops official or per-call metadata', () => {
  const draft = makeModelPricingDraft(row);
  expect(draft).toEqual({
    input: '0.0001', output: '1000', cache: '0', countPrice: '0.25', priceType: 'token',
    ratio: '1.25', officialInput: '0', officialOutput: '1100.375', officialCache: '',
  });
  expect(serialize()).toEqual({ ok: true, body: {
    model: 'fixture', input_price: 0.0001, output_price: 1000, cache_price: 0, count_price: 0.25,
    price_type: 'token', model_ratio: undefined, official_input_price: 0,
    official_output_price: 1100.375, official_cache_price: null,
  } });
});

it('distinguishes blank optional fields from zeros and an intentionally explicit ratio', () => {
  expect(serialize({ input: '', cache: ' ', countPrice: '', officialOutput: '', ratio: '0' })).toEqual({
    ok: true, body: expect.objectContaining({
      input_price: 0, cache_price: null, count_price: null, official_output_price: null, model_ratio: 0,
    }),
  });
  expect(serialize({ cache: '0', countPrice: '0', ratio: '', officialCache: '0' })).toEqual({
    ok: true, body: expect.objectContaining({
      cache_price: 0, count_price: 0, model_ratio: undefined, official_cache_price: 0,
    }),
  });
});

it('uses the stored currency units for per-call models and preserves hidden per-call and official fields in free mode', () => {
  expect(serialize({ input: '0.0123', priceType: 'count' })).toEqual({
    ok: true, body: expect.objectContaining({
      input_price: 0.0123, output_price: 0, cache_price: null, count_price: 0.25,
      official_output_price: 1100.375, price_type: 'count',
    }),
  });
  expect(serialize({ priceType: 'free', ratio: '99' })).toEqual({
    ok: true, body: expect.objectContaining({
      input_price: 0, output_price: 0, cache_price: null, count_price: 0.25,
      model_ratio: undefined, official_output_price: 1100.375, price_type: 'free',
    }),
  });
});

it.each([
  [{ input: '-1' }, 'price'],
  [{ output: 'NaN' }, 'price'],
  [{ countPrice: 'Infinity' }, 'price'],
  [{ ratio: '-1' }, 'ratio'],
  [{ officialCache: '-0.0001' }, 'official'],
  [{ input: '-1', ratio: '-1', officialOutput: '-1' }, 'price'],
] as const)('classifies a rejected edit (%j) as %s without yielding a request', (draft, error) => {
  expect(serialize(draft)).toEqual({ ok: false, error });
});

it('distinguishes unpriced, configured zero, priced and per-call cells without changing formats', () => {
  expect(modelManagementPriceCell(null)).toEqual({ kind: 'unpriced' });
  expect(modelManagementPriceCell(price)).toEqual({
    kind: 'token', compact: '¥0.0001/¥1000.00', perMillion: '0.0001 / 1000',
  });
  expect(modelManagementPriceCell({ ...price, price_type: 'free' })).toEqual({ kind: 'free' });
  const zeroToken = { ...price, input_price: 0, output_price: 0 };
  expect(modelManagementPriceCell({ ...zeroToken, count_price: 0 })).toEqual({ kind: 'free' });
  expect(modelManagementPriceCell(zeroToken)).toEqual({ kind: 'token', compact: '¥0/¥0', perMillion: '0 / 0' });
  expect(modelManagementPriceCell({ ...price, input_price: 0.25, price_type: 'count' })).toEqual({
    kind: 'count', compact: '¥0.25',
  });
});
