import { describe, expect, it } from 'vitest';
import { legacyReviewReturn, registryModelReviewHref, matchesRegistryTarget, registryAccountFromQuery, registryCheckinHref, registryWorkbenchHref } from './registryCheckinNavigation';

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
  it('round-trips model review without turning a registry ID into an enrollment', () => {
    const enrollment = '00000000-0000-4000-8000-0000000000aa';
    const alias = 'repo/model+1';
    const unlinked = query(registryModelReviewHref(target, null, alias));
    expect(registryAccountFromQuery(unlinked)).toEqual(target);
    expect(unlinked.get('tab')).toBe('review');
    expect(unlinked.has('catalog_account')).toBe(false);
    expect(unlinked.has('model')).toBe(false);
    const bound = query(registryModelReviewHref(target, enrollment, alias));
    expect(bound.get('catalog_account')).toBe(enrollment);
    expect(bound.get('model')).toBe(alias);
    expect(registryAccountFromQuery(bound)).toEqual(target);
    expect(bound.has('account')).toBe(false);
  });
  it('accepts old catalog returns only for a unique current binding, never just the URL provider ID', () => {
    const eid = '00000000-0000-4000-8000-0000000000aa';
    const account = {...target, pre_enroll_account_id:eid};
    const read = (q: string, rows = [account]) => legacyReviewReturn(rows, new URLSearchParams(q));
    expect(read('catalogAccount=' + eid)).toBe(account);
    expect(read('catalogAccount='+eid+'&providerAccount='+account.id)).toBe(account);
    for (const bad of ['providerAccount='+account.id, 'catalogAccount=invalid', 'catalogAccount='+target.id,
      'catalogAccount='+eid+'&providerAccount='+eid, 'catalogAccount='+eid+'&providerAccount='+account.id+'&providerAccount='+account.id,
      'catalogAccount='+eid+'&generation=1','catalogAccount='+eid+'&account='+target.id]) expect(read(bad)).toBeNull();
    expect(read('catalogAccount='+eid+'&providerAccount='+target.id, [account,{...account,id:eid}])).toBeNull();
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
