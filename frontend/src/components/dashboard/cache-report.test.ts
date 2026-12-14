import { describe, expect, it } from 'vitest';
import { requestCacheRate } from './cache-report';

describe('request cache rate', () => {
  it('keeps a measured zero and rejects a padded zero', () => {
    expect(requestCacheRate({ requests: 5, rate: 0 })).toBe(0);
    expect(requestCacheRate({ requests: 0, rate: 0 })).toBeNull();
  });

  it('does not invent a denominator or a rate', () => {
    expect(requestCacheRate({ rate: 20 })).toBeNull();
    expect(requestCacheRate({ requests: 5 })).toBeNull();
    expect(requestCacheRate({ requests: 5, rate: Number.NaN })).toBeNull();
    expect(requestCacheRate({ requests: 5, rate: 40 })).toBe(40);
  });
});
