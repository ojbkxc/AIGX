import { expect, it } from 'vitest';
import {
  modelManagementPriceCell, type ModelManagementPrice,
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
