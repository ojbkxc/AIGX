import { authHeaders, handleUnauthorized } from './auth-session';

const SOURCES_PATH = '/api/plugins/sources';
const INSTALLS_PATH = '/api/plugins/installs';
const SLUG = /^[a-z0-9-]{1,64}$/;
const VERSION = /^[A-Za-z0-9.+-]{1,128}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const KEY_ID = /^[A-Za-z0-9._-]{1,64}$/;

const CATEGORIES = ['agent', 'web', 'scheduled_task', 'local_collector'] as const;
const VERIFICATION_STATES = ['verified', 'unsigned', 'signature_invalid', 'digest_mismatch', 'layout_rejected'] as const;
const SIGNATURE_STATES = ['not_checked', 'unsigned', 'signature_invalid', 'verified'] as const;
const DIGEST_STATES = ['not_checked', 'matched', 'mismatch'] as const;
const MODULE_DIGEST_STATES = ['not_checked', 'matched_catalog', 'computed_binding', 'mismatch'] as const;
const PLUGIN_STATES = ['approved', 'enabled', 'disabled', 'uninstalled'] as const;

export type Category = typeof CATEGORIES[number];
export type VerificationState = typeof VERIFICATION_STATES[number];
export type SignatureState = typeof SIGNATURE_STATES[number];
export type DigestState = typeof DIGEST_STATES[number];
export type ModuleDigestState = typeof MODULE_DIGEST_STATES[number];
export type PluginState = typeof PLUGIN_STATES[number];

export const SOURCE_SIGNATURE_FORMATS = ['detached_zip_sha256', 'a2a_task_v1'] as const;
export type SourceSignatureFormat = typeof SOURCE_SIGNATURE_FORMATS[number];

export type TrustedKey = { key_id: string; public_key: string };
export type DeclaredSignature = {
  state: 'absent' | 'malformed' | 'present';
  algorithm?: string;
  key_id?: string;
  value?: string;
};
export type CatalogRelease = {
  version: string;
  enabled: boolean;
  prerelease: boolean;
  target: string;
  asset_url: string;
  size: number;
  sha256: string;
  module_sha256?: string;
  signature: DeclaredSignature;
};
export type CatalogEntry = {
  id: string;
  name: string | null;
  category: string;
  enabled: boolean;
  releases: CatalogRelease[];
  omitted_releases: number;
  description?: string | null;
  repository?: string | null;
  homepage?: string | null;
  downloads?: number | null;
  stars?: number | null;
};
export type PluginSnapshot = {
  revision: number;
  source_revision: number;
  catalog_sha256: string;
  fetched_at_utc_ms: number;
  schema_version: 1 | 2;
  entries: CatalogEntry[];
  omitted_entries: number;
  upstream_discovery?: unknown;
  official_task_transport?: boolean;
};
export type PluginSource = {
  id: string;
  url: string;
  revision: number;
  trusted_keys: TrustedKey[];
  signature_format?: SourceSignatureFormat;
  snapshot: PluginSnapshot | null;
  /** Effective enabled flag from source meta (defaults to true when omitted). */
  enabled?: boolean;
  display_name?: string;
};

export type PermissionSet = {
  requires: string[];
  origins: string[];
  helpers: string[];
  domains: string[];
  notify: boolean;
  captcha: boolean;
  memory_mib?: number;
  concurrency?: number;
  additional_fields: string[];
  roots: Record<string, number>;
  uninspected_permission_fields: number;
};

export type PluginPreview = {
  source_id: string;
  plugin_id: string;
  version: string;
  preview_revision: number;
  source_revision: number;
  snapshot_revision: number;
  catalog_sha256: string;
  package_kind: string;
  category: Category;
  target: string;
  archive_sha256: string | null;
  archive_bytes: number | null;
  declared_sha256: string;
  declared_bytes: number;
  module_sha256: string | null;
  module_bytes: number | null;
  digest_state: DigestState;
  module_digest_state: ModuleDigestState;
  signature_state: SignatureState;
  signature_detail: string;
  verification_state: VerificationState;
  permissions: PermissionSet | null;
  permissions_digest: string | null;
  layout_findings: string[];
  verified_at_utc_ms: number;
  /** Set for previews derived from an A2A directory feed declaration. */
  feed_candidate?: boolean;
};

export type Approval = {
  approved_by: string;
  approved_at_utc_ms: number;
  revision: number;
  permissions_digest: string;
  archive_sha256: string;
  module_sha256: string;
  signature_state: SignatureState;
  permission_change_confirmed: boolean;
  permission_change_from?: string;
};

export type VersionRecord = {
  version: string;
  package_kind: string;
  category: Category;
  source_id: string;
  source_revision: number;
  snapshot_revision: number;
  catalog_sha256: string;
  archive_sha256: string;
  archive_bytes: number;
  module_sha256: string;
  module_bytes: number;
  signature_state: SignatureState;
  signature_detail: string;
  verification_state: VerificationState;
  permissions: PermissionSet;
  permissions_digest: string;
  approval: Approval;
  installed: boolean;
  installed_at_utc_ms: number | null;
  last_activated_at_utc_ms: number | null;
};

export type PluginUpdateCandidate = {
  current_version: string;
  candidate_version: string;
  source_id: string;
  archive_sha256: string;
  archive_bytes: number;
  already_approved: boolean;
};

const UPDATE_STATUSES = [
  'updatable', 'not_enabled', 'current_unverified', 'untrusted_source',
  'snapshot_missing', 'snapshot_stale', 'not_in_catalog', 'identity_mismatch',
  'up_to_date', 'unverified_candidate', 'undetermined',
] as const;

export type PluginInstall = {
  plugin_id: string;
  revision: number;
  state: PluginState;
  active_version: string | null;
  versions: Record<string, VersionRecord>;
  /** Per-install runner evidence (optional; older responses omit it). */
  runner_attached?: boolean;
  runtime_authorized?: boolean;
  updatable?: boolean;
  update_status?: typeof UPDATE_STATUSES[number];
  update?: PluginUpdateCandidate;
};

export type PluginAuditEvent = {
  seq: number;
  at_utc_ms: number;
  actor_id: string;
  action: string;
  source_id?: string;
  plugin_id?: string;
  version?: string;
  revision?: number;
  detail: Record<string, string>;
};

function objectOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function oneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === 'string' && (values as readonly string[]).includes(value);
}

function positiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function nonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function stringArray(value: unknown, max = 128): value is string[] {
  return Array.isArray(value) && value.length <= max && value.every(item => typeof item === 'string' && item.length <= 1024);
}

function isDigest(value: unknown): value is string {
  return typeof value === 'string' && DIGEST.test(value);
}

function isTimestamp(value: unknown): value is number | null {
  return value === null || (typeof value === 'number' && Number.isSafeInteger(value));
}

function isTrustedKey(value: unknown): value is TrustedKey {
  const row = objectOf(value);
  return !!row && typeof row.key_id === 'string' && KEY_ID.test(row.key_id)
    && typeof row.public_key === 'string' && /^[0-9a-f]{64}$/.test(row.public_key);
}

function isDeclaredSignature(value: unknown): value is DeclaredSignature {
  const row = objectOf(value);
  if (!row || !oneOf(['absent', 'malformed', 'present'] as const, row.state)) return false;
  if (row.state !== 'present') return row.algorithm === undefined && row.key_id === undefined && row.value === undefined;
  return row.algorithm === 'ed25519' && typeof row.key_id === 'string' && KEY_ID.test(row.key_id)
    && typeof row.value === 'string' && /^[0-9a-f]{128}$/.test(row.value);
}

function isCatalogRelease(value: unknown): value is CatalogRelease {
  const row = objectOf(value);
  return !!row && typeof row.version === 'string' && VERSION.test(row.version)
    && typeof row.enabled === 'boolean' && typeof row.prerelease === 'boolean'
    && typeof row.target === 'string' && row.target.length <= 64
    && typeof row.asset_url === 'string' && row.asset_url.startsWith('https://') && row.asset_url.length <= 2048
    && positiveInt(row.size) && isDigest(row.sha256)
    && (row.module_sha256 === undefined || isDigest(row.module_sha256))
    && isDeclaredSignature(row.signature);
}

export function supportsCatalogCategory(category: string): boolean {
  return oneOf(CATEGORIES, category);
}

function isCatalogEntry(value: unknown): value is CatalogEntry {
  const row = objectOf(value);
  return !!row && typeof row.id === 'string' && SLUG.test(row.id)
    && (row.name === null || typeof row.name === 'string')
    && typeof row.category === 'string' && /^[a-z][a-z0-9_-]{0,63}$/.test(row.category) && typeof row.enabled === 'boolean'
    && Array.isArray(row.releases) && row.releases.length <= 32 && row.releases.every(isCatalogRelease)
    && nonNegativeInt(row.omitted_releases);
}

function isSnapshot(value: unknown): value is PluginSnapshot {
  const row = objectOf(value);
  return !!row && positiveInt(row.revision) && positiveInt(row.source_revision)
    && isDigest(row.catalog_sha256) && typeof row.fetched_at_utc_ms === 'number'
    && (row.schema_version === 1 || row.schema_version === 2)
    && Array.isArray(row.entries) && row.entries.length <= 200 && row.entries.every(isCatalogEntry)
    && nonNegativeInt(row.omitted_entries);
}

function isSource(value: unknown): value is PluginSource {
  const row = objectOf(value);
  return !!row && typeof row.id === 'string' && SLUG.test(row.id)
    && typeof row.url === 'string' && row.url.startsWith('https://') && row.url.length <= 2048
    && positiveInt(row.revision)
    && Array.isArray(row.trusted_keys) && row.trusted_keys.length <= 8 && row.trusted_keys.every(isTrustedKey)
    && (row.signature_format === undefined || oneOf(SOURCE_SIGNATURE_FORMATS, row.signature_format))
    && (row.snapshot === undefined || row.snapshot === null || isSnapshot(row.snapshot));
}

export function isPermissionSet(value: unknown): value is PermissionSet {
  const row = objectOf(value);
  if (!row || !stringArray(row.requires) || !stringArray(row.origins) || !stringArray(row.helpers)
      || !stringArray(row.domains) || !stringArray(row.additional_fields)
      || typeof row.notify !== 'boolean' || typeof row.captcha !== 'boolean'
      || !nonNegativeInt(row.uninspected_permission_fields)) return false;
  if (row.memory_mib !== undefined && !positiveInt(row.memory_mib)) return false;
  if (row.concurrency !== undefined && !positiveInt(row.concurrency)) return false;
  const roots = objectOf(row.roots);
  return !!roots && Object.values(roots).every(nonNegativeInt);
}

function isPreview(value: unknown): value is PluginPreview {
  const row = objectOf(value);
  return !!row && typeof row.source_id === 'string' && SLUG.test(row.source_id)
    && typeof row.plugin_id === 'string' && SLUG.test(row.plugin_id)
    && typeof row.version === 'string' && VERSION.test(row.version)
    && positiveInt(row.preview_revision) && positiveInt(row.source_revision) && positiveInt(row.snapshot_revision)
    && isDigest(row.catalog_sha256) && typeof row.package_kind === 'string' && row.package_kind.length <= 32
    && oneOf(CATEGORIES, row.category) && typeof row.target === 'string' && row.target.length <= 64
    && (row.archive_sha256 === null || isDigest(row.archive_sha256))
    && (row.archive_bytes === null || positiveInt(row.archive_bytes))
    && isDigest(row.declared_sha256) && positiveInt(row.declared_bytes)
    && (row.module_sha256 === null || isDigest(row.module_sha256))
    && (row.module_bytes === null || positiveInt(row.module_bytes))
    && oneOf(DIGEST_STATES, row.digest_state) && oneOf(MODULE_DIGEST_STATES, row.module_digest_state)
    && oneOf(SIGNATURE_STATES, row.signature_state) && typeof row.signature_detail === 'string' && row.signature_detail.length <= 128
    && oneOf(VERIFICATION_STATES, row.verification_state)
    && (row.permissions === null || isPermissionSet(row.permissions))
    && (row.permissions_digest === null || isDigest(row.permissions_digest))
    && Array.isArray(row.layout_findings) && row.layout_findings.every(item => typeof item === 'string')
    && typeof row.verified_at_utc_ms === 'number'
    && (row.feed_candidate === undefined || typeof row.feed_candidate === 'boolean');
}

function isApproval(value: unknown): value is Approval {
  const row = objectOf(value);
  return !!row && typeof row.approved_by === 'string' && row.approved_by.length <= 128
    && typeof row.approved_at_utc_ms === 'number' && positiveInt(row.revision)
    && isDigest(row.permissions_digest) && isDigest(row.archive_sha256) && isDigest(row.module_sha256)
    && oneOf(SIGNATURE_STATES, row.signature_state) && typeof row.permission_change_confirmed === 'boolean'
    && (row.permission_change_from === undefined || (typeof row.permission_change_from === 'string' && VERSION.test(row.permission_change_from)));
}

function isVersionRecord(value: unknown): value is VersionRecord {
  const row = objectOf(value);
  return !!row && typeof row.version === 'string' && VERSION.test(row.version)
    && typeof row.package_kind === 'string' && oneOf(CATEGORIES, row.category)
    && typeof row.source_id === 'string' && SLUG.test(row.source_id)
    && positiveInt(row.source_revision) && positiveInt(row.snapshot_revision)
    && isDigest(row.catalog_sha256) && isDigest(row.archive_sha256) && positiveInt(row.archive_bytes)
    && isDigest(row.module_sha256) && positiveInt(row.module_bytes)
    && oneOf(SIGNATURE_STATES, row.signature_state) && typeof row.signature_detail === 'string'
    && oneOf(VERIFICATION_STATES, row.verification_state) && isPermissionSet(row.permissions)
    && isDigest(row.permissions_digest) && isApproval(row.approval)
    && typeof row.installed === 'boolean' && isTimestamp(row.installed_at_utc_ms)
    && isTimestamp(row.last_activated_at_utc_ms);
}

function isUpdateCandidate(value: unknown): value is PluginUpdateCandidate {
  const row = objectOf(value);
  return !!row && typeof row.current_version === 'string' && VERSION.test(row.current_version)
    && typeof row.candidate_version === 'string' && VERSION.test(row.candidate_version)
    && typeof row.source_id === 'string' && SLUG.test(row.source_id)
    && isDigest(row.archive_sha256) && positiveInt(row.archive_bytes)
    && typeof row.already_approved === 'boolean';
}

function isInstall(value: unknown): value is PluginInstall {
  const row = objectOf(value);
  if (!row || typeof row.plugin_id !== 'string' || !SLUG.test(row.plugin_id)
      || !positiveInt(row.revision) || !oneOf(PLUGIN_STATES, row.state)) return false;
  if (row.updatable !== undefined && typeof row.updatable !== 'boolean') return false;
  if (row.runner_attached !== undefined && typeof row.runner_attached !== 'boolean') return false;
  if (row.runtime_authorized !== undefined && typeof row.runtime_authorized !== 'boolean') return false;
  if (row.update_status !== undefined && !oneOf(UPDATE_STATUSES, row.update_status)) return false;
  if (row.update !== undefined && (row.updatable !== true || !isUpdateCandidate(row.update))) return false;
  if (row.updatable === true && !isUpdateCandidate(row.update)) return false;
  const versions = objectOf(row.versions);
  if (!versions || Object.keys(versions).length > 16) return false;
  if (!Object.entries(versions).every(([version, record]) => VERSION.test(version) && isVersionRecord(record)
      && record.version === version)) return false;
  if (row.state === 'uninstalled') return row.active_version === null && Object.keys(versions).length === 0;
  if (row.state === 'approved') return row.active_version === null;
  const active = typeof row.active_version === 'string' ? versions[row.active_version] as VersionRecord | undefined : undefined;
  if (!active || !active.installed) return false;
  if (row.updatable === true) {
    const update = row.update as PluginUpdateCandidate;
    if (row.state !== 'enabled' || update.current_version !== active.version
        || update.source_id !== active.source_id || update.candidate_version === active.version) return false;
  }
  return true;
}

function isAuditEvent(value: unknown): value is PluginAuditEvent {
  const row = objectOf(value);
  if (!row || !positiveInt(row.seq) || typeof row.at_utc_ms !== 'number'
      || typeof row.actor_id !== 'string' || typeof row.action !== 'string') return false;
  const detail = objectOf(row.detail);
  if (!detail || Object.keys(detail).length > 16
      || !Object.values(detail).every(item => typeof item === 'string')) return false;
  return (row.source_id === undefined || typeof row.source_id === 'string')
    && (row.plugin_id === undefined || typeof row.plugin_id === 'string')
    && (row.version === undefined || typeof row.version === 'string')
    && (row.revision === undefined || positiveInt(row.revision));
}

async function request(path: string, init: RequestInit): Promise<Record<string, unknown>> {
  const response = await fetch(path, {
    ...init, credentials: 'same-origin', redirect: 'error', cache: 'no-store',
  });
  if (response.status === 401) handleUnauthorized();
  if (!response.ok) {
    // The server returns a stable machine-readable `code` for actionable
    // refusals (unsigned ack, permission change, feed refresh/custody).
    let code: string | undefined;
    try {
      const body = objectOf(await response.json());
      if (typeof body?.code === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(body.code)) code = body.code;
    } catch {
      // Non-JSON error bodies keep the status-only message.
    }
    throw Object.assign(new Error('Plugin center request failed'), { status: response.status, code });
  }
  const payload = objectOf(await response.json());
  const data = objectOf(payload?.data);
  if (payload?.success !== true || !data) throw new Error('Invalid plugin center response');
  return data;
}

/** Machine-readable refusal code attached to a failed plugin center request, if any. */
export function pluginRequestCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

function jsonInit(method: 'POST' | 'PUT' | 'DELETE', body: unknown): RequestInit {
  return {
    method, body: JSON.stringify(body),
    headers: { ...authHeaders(), 'Content-Type': 'application/json' },
  };
}

export function pluginPreviewInstallable(preview: PluginPreview): boolean {
  return (preview.verification_state === 'verified' || preview.verification_state === 'unsigned')
    && preview.digest_state === 'matched'
    && (preview.module_digest_state === 'matched_catalog' || preview.module_digest_state === 'computed_binding')
    && (preview.signature_state === 'verified' || preview.signature_state === 'unsigned')
    && preview.permissions !== null && preview.permissions_digest !== null
    && preview.archive_sha256 !== null && preview.archive_bytes !== null
    && preview.module_sha256 !== null && preview.module_bytes !== null;
}

export async function listPluginSources(signal: AbortSignal): Promise<PluginSource[]> {
  const data = await request(SOURCES_PATH, { method: 'GET', headers: authHeaders(), signal });
  if (data.mode !== 'plugin_source_configuration' || data.install_approved !== false
      || typeof data.runtime_authorized !== 'boolean' || !Array.isArray(data.sources)
      || data.sources.length > 32 || !data.sources.every(isSource)) {
    throw new Error('Invalid plugin source list');
  }
  return data.sources.map(source => ({ ...source, snapshot: source.snapshot ?? null }));
}

export async function savePluginSource(
  id: string,
  input: {
    url: string;
    trusted_keys: TrustedKey[];
    expected_revision: number;
    signature_format?: SourceSignatureFormat;
  },
  signal: AbortSignal,
): Promise<PluginSource> {
  if (!SLUG.test(id) || !nonNegativeInt(input.expected_revision)
      || (input.signature_format !== undefined && !oneOf(SOURCE_SIGNATURE_FORMATS, input.signature_format))) {
    throw new Error('Invalid plugin source input');
  }
  const body = input.signature_format === undefined
    ? input
    : { url: input.url, trusted_keys: input.trusted_keys, expected_revision: input.expected_revision,
      signature_format: input.signature_format };
  const data = await request(`${SOURCES_PATH}/${encodeURIComponent(id)}`, {
    ...jsonInit('PUT', body), signal,
  });
  if (data.mode !== 'plugin_source_configuration' || data.install_approved !== false
      || typeof data.runtime_authorized !== 'boolean' || !isSource(data.source) || data.source.id !== id) {
    throw new Error('Invalid plugin source response');
  }
  return { ...data.source, snapshot: data.source.snapshot ?? null };
}

export async function removePluginSource(
  id: string, expectedRevision: number, signal: AbortSignal,
): Promise<void> {
  if (!SLUG.test(id) || !positiveInt(expectedRevision)) throw new Error('Invalid plugin source removal input');
  const data = await request(`${SOURCES_PATH}/${encodeURIComponent(id)}`, {
    ...jsonInit('DELETE', { expected_revision: expectedRevision }), signal,
  });
  if (data.mode !== 'plugin_source_configuration' || data.removed !== true
      || data.install_approved !== false || typeof data.runtime_authorized !== 'boolean'
      || !isSource(data.source) || data.source.id !== id || data.source.revision !== expectedRevision) {
    throw new Error('Invalid plugin source removal response');
  }
}

export async function refreshPluginSource(
  id: string, expectedRevision: number, signal: AbortSignal,
): Promise<PluginSource> {
  if (!SLUG.test(id) || !positiveInt(expectedRevision)) throw new Error('Invalid plugin source refresh input');
  const data = await request(`${SOURCES_PATH}/${encodeURIComponent(id)}/refresh`, {
    ...jsonInit('POST', { expected_revision: expectedRevision }), signal,
  });
  if (data.mode !== 'plugin_source_catalog_snapshot' || data.install_approved !== false
      || typeof data.runtime_authorized !== 'boolean' || !isSource(data.source) || data.source.id !== id
      || !data.source.snapshot) {
    throw new Error('Invalid plugin catalog snapshot response');
  }
  return { ...data.source, snapshot: data.source.snapshot };
}

export type PluginSourceRefreshResult = {
  id: string;
  ok: boolean;
  revision?: number;
  snapshot_revision?: number | null;
  status?: number;
  error?: string;
  code?: string;
  skipped?: boolean;
  reason?: string;
};

export type PluginSourceRefreshSummary = {
  refreshed: number;
  failed: number;
  skipped?: number;
  results: PluginSourceRefreshResult[];
};

/**
 * `POST /api/plugins/sources/refresh` — refresh every configured source once.
 * Per-source results are returned; a failed source is reported, not hidden.
 */
export async function refreshAllPluginSources(signal: AbortSignal): Promise<PluginSourceRefreshSummary> {
  const data = await request(`${SOURCES_PATH}/refresh`, {
    ...jsonInit('POST', {}), signal,
  });
  if (data.mode !== 'plugin_source_catalog_snapshot' || data.install_approved !== false
      || typeof data.runtime_authorized !== 'boolean'
      || !nonNegativeInt(data.refreshed) || !nonNegativeInt(data.failed)
      || !Array.isArray(data.results) || data.results.length > 64) {
    throw new Error('Invalid plugin source refresh response');
  }
  const results: PluginSourceRefreshResult[] = data.results.map(item => {
    const row = objectOf(item);
    if (!row || typeof row.id !== 'string' || typeof row.ok !== 'boolean') {
      throw new Error('Invalid plugin source refresh row');
    }
    return {
      id: row.id,
      ok: row.ok,
      revision: typeof row.revision === 'number' ? row.revision : undefined,
      snapshot_revision: typeof row.snapshot_revision === 'number' ? row.snapshot_revision : null,
      status: typeof row.status === 'number' ? row.status : undefined,
      error: typeof row.error === 'string' ? row.error : undefined,
      code: typeof row.code === 'string' ? row.code : undefined,
      skipped: row.skipped === true ? true : undefined,
      reason: typeof row.reason === 'string' ? row.reason : undefined,
    };
  });
  return {
    refreshed: data.refreshed,
    failed: data.failed,
    skipped: typeof data.skipped === 'number' ? data.skipped : 0,
    results,
  };
}

export async function verifyPluginRelease(
  id: string,
  input: {
    plugin_id: string;
    version: string;
    expected_source_revision: number;
    expected_snapshot_revision: number;
  },
  signal: AbortSignal,
): Promise<PluginPreview> {
  if (!SLUG.test(id) || !SLUG.test(input.plugin_id) || !VERSION.test(input.version)
      || !positiveInt(input.expected_source_revision) || !positiveInt(input.expected_snapshot_revision)) {
    throw new Error('Invalid plugin verification input');
  }
  const data = await request(`${SOURCES_PATH}/${encodeURIComponent(id)}/verify`, {
    ...jsonInit('POST', input), signal,
  });
  if (data.mode !== 'package_verification_preview' || data.install_approved !== false
      || typeof data.runtime_authorized !== 'boolean' || !isPreview(data.preview)
      || data.preview.source_id !== id || data.preview.plugin_id !== input.plugin_id
      || data.preview.version !== input.version
      || data.preview.source_revision !== input.expected_source_revision
      || data.preview.snapshot_revision !== input.expected_snapshot_revision) {
    throw new Error('Invalid plugin verification preview response');
  }
  return data.preview;
}

export async function listPluginInstalls(signal: AbortSignal): Promise<PluginInstall[]> {
  const data = await request(INSTALLS_PATH, { method: 'GET', headers: authHeaders(), signal });
  if (data.mode !== 'plugin_install_state' || typeof data.runner_attached !== 'boolean'
      || typeof data.runtime_authorized !== 'boolean' || !Array.isArray(data.installs)
      || data.installs.length > 128 || !data.installs.every(isInstall)) {
    throw new Error('Invalid plugin install list');
  }
  return data.installs;
}

export async function approvePluginInstall(
  pluginId: string,
  input: {
    source_id: string;
    version: string;
    expected_install_revision: number;
    expected_preview_revision: number;
    acknowledge_unsigned: boolean;
    confirm_permission_change: boolean;
  },
  signal: AbortSignal,
): Promise<PluginInstall> {
  if (!SLUG.test(pluginId) || !SLUG.test(input.source_id) || !VERSION.test(input.version)
      || !nonNegativeInt(input.expected_install_revision) || !positiveInt(input.expected_preview_revision)) {
    throw new Error('Invalid plugin approval input');
  }
  const data = await request(`${INSTALLS_PATH}/${encodeURIComponent(pluginId)}/approve`, {
    ...jsonInit('POST', input), signal,
  });
  if (data.mode !== 'plugin_install_approval' || data.install_approved !== true
      || typeof data.enabled !== 'boolean' || typeof data.runner_attached !== 'boolean'
      || typeof data.runtime_authorized !== 'boolean' || !isInstall(data.install)
      || data.install.plugin_id !== pluginId) {
    throw new Error('Invalid plugin approval response');
  }
  return data.install;
}

export type InstallAction = 'enable' | 'disable' | 'upgrade' | 'rollback' | 'uninstall';

// 启停、卸载允许后端幂等返回同一修订号。升级和回滚必须确实切换版本，
// 且已停用插件切换版本后仍可保持停用。
function matchesLifecycleReceipt(
  receipt: PluginInstall, action: InstallAction, input: { expected_revision: number; version?: string },
): boolean {
  if (receipt.revision < input.expected_revision) return false;
  switch (action) {
    case 'enable': return receipt.state === 'enabled' && receipt.active_version === input.version;
    case 'disable': return receipt.state === 'disabled';
    case 'uninstall': return receipt.state === 'uninstalled';
    case 'upgrade':
    case 'rollback':
      return receipt.revision > input.expected_revision && receipt.active_version === input.version
        && (receipt.state === 'enabled' || receipt.state === 'disabled');
  }
}

export async function pluginInstallAction(
  pluginId: string,
  action: InstallAction,
  input: { expected_revision: number; version?: string },
  signal: AbortSignal,
): Promise<PluginInstall> {
  if (!SLUG.test(pluginId) || !positiveInt(input.expected_revision)
      || ((action === 'enable' || action === 'upgrade' || action === 'rollback')
        ? !input.version || !VERSION.test(input.version) : input.version !== undefined)) {
    throw new Error('Invalid plugin install action input');
  }
  const body = input.version === undefined
    ? { expected_revision: input.expected_revision }
    : { expected_revision: input.expected_revision, version: input.version };
  const data = await request(`${INSTALLS_PATH}/${encodeURIComponent(pluginId)}/${action}`, {
    ...jsonInit('POST', body), signal,
  });
  if (data.mode !== 'plugin_install_lifecycle' || typeof data.runner_attached !== 'boolean'
      || typeof data.runtime_authorized !== 'boolean' || !isInstall(data.install)
      || data.install.plugin_id !== pluginId || !matchesLifecycleReceipt(data.install, action, input)) {
    throw new Error('Invalid plugin install lifecycle response');
  }
  return data.install;
}

export type InstallImpactRoute = {
  channel_id: string;
  name: string;
  account_count: number;
};

export type PluginInstallImpact = {
  plugin_id: string;
  accounts: { total: number; eligible: number; ids: string[] };
  public_aliases: string[];
  routes: InstallImpactRoute[];
};

function isInstallImpact(value: unknown, pluginId: string): value is PluginInstallImpact {
  const row = objectOf(value);
  if (!row || row.plugin_id !== pluginId) return false;
  const accounts = objectOf(row.accounts);
  if (!accounts || !nonNegativeInt(accounts.total) || !nonNegativeInt(accounts.eligible)
      || accounts.eligible > accounts.total || !Array.isArray(accounts.ids)
      || accounts.ids.length > 128 || accounts.ids.length !== accounts.total
      || !accounts.ids.every(id => typeof id === 'string' && id.length <= 64)) return false;
  if (!stringArray(row.public_aliases, 1024)) return false;
  if (!Array.isArray(row.routes) || row.routes.length > 128) return false;
  return row.routes.every(route => {
    const item = objectOf(route);
    return !!item && typeof item.channel_id === 'string' && item.channel_id.length <= 64
      && typeof item.name === 'string' && item.name.length <= 128
      && nonNegativeInt(item.account_count);
  });
}

/**
 * Read-only impact preview for disabling or uninstalling one plugin: the
 * accounts bound to it and the public aliases/routes that reference it.
 * Never writes; the lifecycle action itself stays revision-protected.
 */
export async function pluginInstallImpact(pluginId: string, signal: AbortSignal): Promise<PluginInstallImpact> {
  if (!SLUG.test(pluginId)) throw new Error('Invalid plugin install impact input');
  const data = await request(`${INSTALLS_PATH}/${encodeURIComponent(pluginId)}/impact`, {
    method: 'GET', headers: authHeaders(), signal,
  });
  if (!isInstallImpact(data, pluginId)) throw new Error('Invalid plugin install impact response');
  return data;
}

export async function listPluginAudit(signal: AbortSignal): Promise<PluginAuditEvent[]> {
  const data = await request(`${INSTALLS_PATH}/audit`, { method: 'GET', headers: authHeaders(), signal });
  if (data.mode !== 'plugin_center_audit' || !Array.isArray(data.events)
      || data.events.length > 256 || !data.events.every(isAuditEvent)) {
    throw new Error('Invalid plugin center audit response');
  }
  return data.events;
}

export function permissionChangeRequired(install: PluginInstall | undefined, permissionsDigest: string): string | null {
  if (!install) return null;
  if (install.active_version) {
    const active = install.versions[install.active_version];
    if (active && active.permissions_digest !== permissionsDigest) return active.version;
  }
  const other = Object.values(install.versions).find(version => version.permissions_digest !== permissionsDigest);
  return other ? other.version : null;
}

// Reuse the same-origin, no-redirect admin transport in the separate custody contract.
export { request as requestPluginCenter };
