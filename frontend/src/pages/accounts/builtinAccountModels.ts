import { object, request } from '../../api/pluginRouteNetwork';
import { isSourceEvidence, sameEvidence } from '../../api/pluginPreview';
import { getProviderAccount } from './api';
import { UUID, PRE_ENROLLMENTS_PATH, type Account } from './types';

export type PrivateCatalog = {
  revision: number;
  enrollmentRevision: number;
  ids: string[];
  state: 'not_staged' | 'draft' | 'approved' | 'revoked';
  published: boolean;
  review?: { approved: string[]; aliases: Map<string, string[]> };
};

const bytes = new TextEncoder();
function modelIds(value: unknown): value is string[] {
  if (!Array.isArray(value) || value.length > 1024 || new Set(value).size !== value.length) return false;
  let total = 0;
  return value.every(id => {
    if (typeof id !== 'string' || id.trim() !== id || !id) return false;
    const length = bytes.encode(id).length;
    total += length;
    return length <= 512 && total <= 256 * 1024 && !Array.from(id).some(ch => {
      const code = ch.charCodeAt(0);
      return code < 32 || (code >= 127 && code <= 159);
    });
  });
}

function catalogPath(account: Account) {
  const id = account.pre_enroll_account_id;
  if (!id || !UUID.test(id)) throw new Error('Missing private catalog');
  return `${PRE_ENROLLMENTS_PATH}/${encodeURIComponent(id)}/catalog`;
}

/** The provider account and its linked enrollment have independent revision spaces. */
async function verifyLinked(signal: AbortSignal, expected: Account) {
  const current = await getProviderAccount(signal, expected.id);
  if (current.id !== expected.id || current.provider !== expected.provider || current.tenant_id !== expected.tenant_id ||
      current.revision !== expected.revision || current.generation !== expected.generation ||
      current.status !== expected.status || current.status === 'revoked' ||
      current.pre_enroll_account_id !== expected.pre_enroll_account_id ||
      !sameEvidence(current.source_lock, expected.source_lock)) {
    throw new Error('Account changed');
  }
}

function parseCatalog(data: unknown, account: Account): PrivateCatalog {
  const row = object(object(data)?.catalog);
  if (!row || row.account_id !== account.pre_enroll_account_id ||
      row.account_revision !== 1 || !isSourceEvidence(row.source_lock) ||
      !sameEvidence(row.source_lock, account.source_lock) ||
      typeof row.catalog_revision !== 'number' || !Number.isInteger(row.catalog_revision) ||
      row.catalog_revision < 0 || row.catalog_revision > 4096 || !modelIds(row.model_ids) ||
      (row.state !== 'not_staged' && row.state !== 'draft' && row.state !== 'approved' && row.state !== 'revoked') ||
      typeof row.published !== 'boolean' ||
      (row.catalog_revision === 0 && (row.model_ids.length || row.state !== 'not_staged' || row.published))) {
    throw new Error('Invalid private catalog receipt');
  }
  // Older servers may omit both per-model projections. Never infer an
  // individual model's review or publication from the whole catalog state.
  let review: PrivateCatalog['review'];
  if (row.approved_model_ids !== undefined || row.published_models !== undefined) {
    if (!modelIds(row.approved_model_ids) || !Array.isArray(row.published_models) ||
        row.published_models.length > 1024) throw new Error('Invalid model review receipt');
    const staged = new Set(row.model_ids);
    const approved = new Set(row.approved_model_ids);
    if (row.approved_model_ids.some(id => !staged.has(id)) ||
        (approved.size && row.state !== 'approved') ||
        (row.published_models.length && (!row.published || row.state !== 'approved'))) {
      throw new Error('Inconsistent model review receipt');
    }
    const aliases = new Map<string, string[]>();
    const seen = new Set<string>();
    for (const item of row.published_models) {
      const entry = object(item);
      if (!entry || entry.account_id !== row.account_id || typeof entry.model_id !== 'string' ||
          !approved.has(entry.model_id) || typeof entry.public_model !== 'string' ||
          !modelIds([entry.public_model]) || seen.has(entry.public_model)) throw new Error('Invalid published alias');
      seen.add(entry.public_model);
      aliases.set(entry.model_id, [...(aliases.get(entry.model_id) ?? []), entry.public_model]);
    }
    review = { approved: [...approved], aliases };
  }
  return { revision: row.catalog_revision, enrollmentRevision: row.account_revision,
    ids: row.model_ids, state: row.state, published: row.published, ...(review ? { review } : {}) };
}

export async function readPrivateModels(signal: AbortSignal, account: Account): Promise<PrivateCatalog> {
  const path = catalogPath(account);
  await verifyLinked(signal, account);
  return parseCatalog(await request(signal, path), account);
}

export function privateModelsEditable(catalog: PrivateCatalog) {
  return !catalog.published && catalog.revision < 4096 &&
    (catalog.state === 'draft' || catalog.state === 'not_staged');
}

function version(catalog: PrivateCatalog) {
  return { expected_account_revision: catalog.enrollmentRevision, expected_catalog_revision: catalog.revision };
}

export async function inspectPrivateModels(signal: AbortSignal, account: Account, catalog: PrivateCatalog): Promise<string[]> {
  const path = catalogPath(account);
  await verifyLinked(signal, account);
  if (account.status !== 'active' || !account.credential.present || account.login_session?.phase === 'pending') {
    throw new Error('Account not ready');
  }
  const row = object((await request(signal, path + '/inspect', version(catalog))).inspection);
  if (!row || row.account_id !== account.pre_enroll_account_id ||
      row.account_revision !== catalog.enrollmentRevision || row.catalog_revision !== catalog.revision ||
      row.method !== 'models.list' || row.error_code !== null ||
      row.remote_refresh_verified !== false || row.catalog_changed !== false || !modelIds(row.model_ids)) {
    throw new Error('No verified model inspection');
  }
  return row.model_ids;
}

export function canSavePrivateModels(catalog: PrivateCatalog, ids: string[]) {
  const body = { ...version(catalog), model_ids: ids };
  // The stage handler accepts an 8 KiB JSON body, smaller than the inspection receipt bound.
  return privateModelsEditable(catalog) && modelIds(ids) &&
    bytes.encode(JSON.stringify(body)).length <= 8 * 1024;
}

export async function savePrivateModels(
  signal: AbortSignal, account: Account, catalog: PrivateCatalog, ids: string[],
): Promise<PrivateCatalog> {
  if (!canSavePrivateModels(catalog, ids) || account.login_session?.phase === 'pending') {
    throw new Error('Private catalog edit unavailable');
  }
  const path = catalogPath(account);
  await verifyLinked(signal, account);
  const saved = parseCatalog(await request(signal, path, { ...version(catalog), model_ids: ids }, 'PUT'), account);
  if (saved.revision !== catalog.revision + 1 || saved.state !== 'draft' || saved.published ||
      saved.ids.length !== ids.length || saved.ids.some((id, i) => id !== ids[i])) {
    throw new Error('Unexpected private catalog result');
  }
  return saved;
}
