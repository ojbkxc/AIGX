import { readDisplayProfileForIdentity } from '../pages/accounts/api';
import { displayName } from '../pages/accounts/mappers';
import type { AccountDisplayProfile } from '../pages/accounts/types';
import { UUID, PROVIDER_ID, isAccountLabel, integer } from '../pages/accounts/types';
import type { AccountCatalogAccount } from './pluginAccountCatalog';

export type ModelRegistryRow = {
  provider_account_id: string; tenant_id: string; provider: string; plugin_id: string;
  display_profile?: AccountDisplayProfile;
  generation: number; revision: number; label: string | null;
  status: 'pending_login' | 'active' | 'disabled' | 'revoked';
  binding_state: 'linked' | 'unlinked' | 'mismatch'; catalog_account_id: string | null;
};
export const modelRegistryTarget = (r: ModelRegistryRow) =>
  ({ id: r.provider_account_id, tenant_id: r.tenant_id, provider: r.provider, generation: r.generation });

export const modelRegistryName = (r: ModelRegistryRow) =>
  displayName({ id: r.provider_account_id, provider: r.provider, label: r.label, display_profile: r.display_profile });

export function readModelRegistryRows(v: unknown, accounts: AccountCatalogAccount[], profiles?: unknown): ModelRegistryRow[] {
  if (!Array.isArray(v)) throw Error('Invalid model account directory');
  const ids = new Set<string>(), bindings = new Set<string>();
  const enrollments = new Map(accounts.map(a => [a.account_id, a]));
  if (enrollments.size !== accounts.length) throw Error('Ambiguous catalog accounts');
  const receipts = new Map<string, unknown[]>();
  if (Array.isArray(profiles)) for (const receipt of profiles) {
    const id = receipt?.account_id;
    if (typeof id !== 'string') continue;
    const group = receipts.get(id);
    if (group) group.push(receipt); else receipts.set(id, [receipt]);
  }
  return v.map((r: unknown) => {
    if (r == null || typeof r !== 'object') throw Error('Invalid registry entry');
    const a = r as Record<string, unknown>;
    if (typeof a.provider_account_id !== 'string' || !UUID.test(a.provider_account_id) || ids.has(a.provider_account_id)
      || typeof a.tenant_id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(a.tenant_id)
      || typeof a.provider !== 'string' || !PROVIDER_ID.test(a.provider)
      || typeof a.plugin_id !== 'string' || !a.plugin_id.trim() || !integer(a.generation, 1) || !integer(a.revision, 1)
      || !(a.label === null || (typeof a.label === 'string' && isAccountLabel(a.label)))
      || typeof a.status !== 'string' || !['pending_login','active','disabled','revoked'].includes(a.status)
      || typeof a.binding_state !== 'string' || !['linked','unlinked','mismatch'].includes(a.binding_state)) throw Error('Invalid registry identity');
    ids.add(a.provider_account_id);
    if (a.binding_state === 'linked') {
      const id = a.catalog_account_id;
      if (typeof id !== 'string' || !UUID.test(id) || bindings.has(id)) throw Error('Ambiguous catalog binding');
      const e = enrollments.get(id);
      if (!e || e.provider_account_id !== a.provider_account_id || e.tenant_id !== a.tenant_id ||
        e.provider !== a.plugin_id || e.source_lock.id !== a.plugin_id || e.provider_account_status !== a.status) throw Error('Unverified catalog binding');
      bindings.add(id);
    } else if (a.catalog_account_id !== null) throw Error('Invalid catalog binding');
    const row = { ...a } as ModelRegistryRow;
    delete row.display_profile;
    const group = receipts.get(row.provider_account_id);
    if (group && row.status !== 'pending_login' && row.status !== 'revoked') {
      row.display_profile = readDisplayProfileForIdentity({ ...modelRegistryTarget(row), revision: row.revision }, group);
    }
    return row;
  });
}
