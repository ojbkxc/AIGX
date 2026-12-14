import { expect, it } from 'vitest';
import { ratioChanges } from './RatioPanel';

it('keeps zero distinct from absence and patches only changed keys', () => {
  expect(ratioChanges({ unchanged: 1, old: 0, edited: 2 }, { unchanged: 1, edited: 0, inserted: 1 }))
    .toEqual({ old: { expected: 0, value: null }, edited: { expected: 2, value: 0 }, inserted: { expected: null, value: 1 } });
});
