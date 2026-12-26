import { isAccountLabel, PROVIDER_ID, UUID } from '../pages/accounts/types';

/** A provider account and its check-in enrollment have distinct IDs. Keep the
 * registry projection read-only and never pass provider_account_id to a claim. */
export type RegistryCheckinAccount = {
  provider_account_id: string;
  tenant_id: string;
  provider: string;
  plugin_id: string;
  label: string | null;
  generation: number;
  revision: number;
  status: 'pending_login' | 'active' | 'disabled' | 'revoked';
  binding_state: 'linked' | 'unlinked' | 'mismatch';
  checkin_account_id: string | null;
};
const nonempty = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
const positive = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
function registryRow(value: unknown): value is RegistryCheckinAccount {
  if (!value || typeof value !== 'object') return false;
  const r = value as Record<string, unknown>;
  return nonempty(r.provider_account_id) && UUID.test(r.provider_account_id)
    && nonempty(r.tenant_id) && /^[A-Za-z0-9_-]{1,64}$/.test(r.tenant_id) && nonempty(r.provider) && PROVIDER_ID.test(r.provider) && nonempty(r.plugin_id)
    && (r.label === null || (typeof r.label === 'string' && isAccountLabel(r.label))) && positive(r.generation) && positive(r.revision)
    && (r.status === 'pending_login' || r.status === 'active' || r.status === 'disabled' || r.status === 'revoked')
    && (r.binding_state === 'linked'
      ? nonempty(r.checkin_account_id) && UUID.test(r.checkin_account_id)
      : (r.binding_state === 'unlinked' || r.binding_state === 'mismatch') && r.checkin_account_id === null);
}
export function readRegistryCheckins(value: unknown): RegistryCheckinAccount[] {
  if (!Array.isArray(value) || !value.every(registryRow) ||
    new Set(value.map(row => row.provider_account_id)).size !== value.length) {
    throw new Error('Invalid check-in account directory');
  }
  const linked = value.filter(row => row.binding_state === 'linked');
  if (new Set(linked.map(row => row.checkin_account_id)).size !== linked.length) {
    throw new Error('Ambiguous check-in account directory');
  }
  return value;
}
