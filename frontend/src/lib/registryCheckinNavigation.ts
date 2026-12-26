// Provider-registry IDs and check-in execution (pre-enrollment) IDs are different
// namespaces. These URLs only select a saved registry row; they never grant or
// initiate a check-in. Do not derive either ID from an account's display name.
import { PLUGIN_PAGES } from './plugin-routes';
import { integer, PROVIDER_ID, UUID } from '../pages/accounts/types';

export type RegistryCheckinTarget = { id: string; tenant_id: string; provider: string; generation: number };
type AccountKey = 'registry_account' | 'account';

function targetParams(target: RegistryCheckinTarget, key: AccountKey) {
  return new URLSearchParams([[key, target.id], ['tenant', target.tenant_id],
    ['provider', target.provider], ['generation', String(target.generation)]]);
}

export function registryCheckinHref(target: RegistryCheckinTarget): string {
  return PLUGIN_PAGES.checkins + '?' + targetParams(target, 'registry_account');
}

/** An enrollment constrains a link when one is known. An unlinked registry
 * account can still be viewed without turning its ID into a catalog ID. */
export function registryModelReviewHref(target: RegistryCheckinTarget, enrollment?: string | null, alias?: string): string {
  const params = new URLSearchParams({ tab: 'review' });
  targetParams(target, 'registry_account').forEach((value, key) => params.set(key, value));
  if (enrollment) {
    params.set('catalog_account', enrollment);
    if (alias) params.set('model', alias);
  }
  return PLUGIN_PAGES.models + '?' + params;
}

export function registryWorkbenchHref(target: RegistryCheckinTarget): string {
  return PLUGIN_PAGES.accounts + '&' + targetParams(target, 'account');
}

export function matchesRegistryTarget(candidate: RegistryCheckinTarget, target: RegistryCheckinTarget): boolean {
  return candidate.id === target.id && candidate.tenant_id === target.tenant_id
    && candidate.provider === target.provider && candidate.generation === target.generation;
}

export function registryAccountFromQuery(params: URLSearchParams, key: AccountKey = 'registry_account'): RegistryCheckinTarget | null {
  if (params.has(key === 'account' ? 'registry_account' : 'account')) return null;
  for (const name of [key, 'tenant', 'provider', 'generation']) {
    if (params.getAll(name).length !== 1) return null;
  }
  const id = params.get(key)!, tenant_id = params.get('tenant')!, provider = params.get('provider')!;
  const counter = params.get('generation')!, generation = Number(counter);
  if (!UUID.test(id) || !/^[A-Za-z0-9_-]{1,64}$/.test(tenant_id) || !PROVIDER_ID.test(provider) ||
      !integer(generation, 1) || String(generation) !== counter) return null;
  return { id, tenant_id, provider, generation };
}

/** Old model-review return URLs carry an enrollment, not a registry ID.
 * Accept only an unambiguous binding in the current server registry. */
export function legacyReviewReturn<T extends RegistryCheckinTarget & { pre_enroll_account_id?: string | null }>(
  accounts: T[], params: URLSearchParams,
): T | null {
  const enrollment = params.get('catalogAccount');
  const from = params.getAll('providerAccount');
  if (!enrollment || !UUID.test(enrollment) || params.getAll('catalogAccount').length !== 1 ||
      from.length > 1 || (from.length === 1 && !UUID.test(from[0])) ||
      ['account', 'registry_account', 'catalog_account', 'tenant', 'provider', 'generation', 'fromProvider'].some(key => params.has(key))) return null;
  const matches = accounts.filter(row => row.pre_enroll_account_id === enrollment);
  return matches.length === 1 && (!from.length || from[0] === matches[0].id) ? matches[0] : null;
}
