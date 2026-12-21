import { describe, expect, it } from 'vitest';
import { readRoutingAliasParam, routingAliasKey, uniqueRoutingAlias } from './routingAlias';

describe('public routing alias identity', () => {
  it('rejects duplicate, blank, padded and control-character parameters', () => {
    for (const query of ['model=A&model=B', 'model=A&model=A', 'model=', 'model=%20A', 'model=A%1fB']) {
      expect(readRoutingAliasParam(new URLSearchParams(query))).toEqual({ alias: '', ambiguous: true });
    }
    expect(readRoutingAliasParam(new URLSearchParams('model=公共-A'))).toEqual({ alias: '公共-A', ambiguous: false });
  });

  it('matches the ASCII routing comparison and never guesses amongst duplicate rows', () => {
    expect(routingAliasKey('Álias-A')).toBe('Álias-a');
    expect(uniqueRoutingAlias(['Alpha', 'Bravo'], 'bRaVo', name => name)).toBe('Bravo');
    expect(uniqueRoutingAlias(['Bravo', 'bravo'], 'Bravo', name => name)).toBeUndefined();
    expect(uniqueRoutingAlias(['Alpha'], 'Bravo', name => name)).toBeUndefined();
  });
});
