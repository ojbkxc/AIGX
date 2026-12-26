import { describe, expect, it } from 'vitest';
import { matchesRegistryTarget, registryAccountFromQuery, registryCheckinHref, registryWorkbenchHref } from './registryCheckinNavigation';

const target = { id:'00000000-0000-4000-8000-000000000093', tenant_id:'own', provider:'local:demo', generation:11 };
const query = (path: string) => new URL(path, 'https://local.invalid').searchParams;

describe('plugin registry and upstream check-in links', () => {
  it('round-trips the same saved account in both directions, without using a check-in execution ID', () => {
    const detail = query(registryCheckinHref(target)), back = query(registryWorkbenchHref(target));
    expect(detail.has('account')).toBe(false);
    expect(registryAccountFromQuery(detail)).toEqual(target);
    expect(registryAccountFromQuery(back, 'account')).toEqual(target);
    expect(back.get('tab')).toBe('provider-accounts');
    for (const delta of [{id:'another'}, {tenant_id:'other'}, {provider:'another'}, {generation:10}]) {
      expect(matchesRegistryTarget({...target,...delta}, target)).toBe(false);
    }
  });
  it('fails closed for missing or duplicate selectors, foreign namespaces and invalid generation', () => {
    for (const key of ['registry_account','tenant','provider','generation']) {
      const params = query(registryCheckinHref(target));
      params.append(key, params.get(key)!);
      expect(registryAccountFromQuery(params)).toBeNull();
      params.delete(key);
      expect(registryAccountFromQuery(params)).toBeNull();
    }
    for (const value of ['0','1.0','+1','1e2',' 11','9007199254740992']) {
      const params = query(registryCheckinHref(target));
      params.set('generation',value);
      expect(registryAccountFromQuery(params)).toBeNull();
    }
    const mixed = query(registryCheckinHref(target)); mixed.set('account',target.id);
    expect(registryAccountFromQuery(mixed)).toBeNull();
    expect(registryAccountFromQuery(query(registryWorkbenchHref(target)))).toBeNull();
  });
});
