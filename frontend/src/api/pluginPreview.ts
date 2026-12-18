import { authHeaders, handleUnauthorized } from './auth-session';

export type ZipPreviewKind = 'package' | 'scheduled_task' | 'local_collector';
export type PreviewKind = 'catalog' | 'script_manifest' | 'scheduled_task_script' | ZipPreviewKind;

export const PREVIEW_FILE_LIMITS = { catalog: 4, package: 24, scheduled_task: 2, local_collector: 16 } as const;
export const SCRIPT_MANIFEST_LIMIT_KIB = 64;
export const TASK_SCRIPT_LIMIT_KIB = 256;
export const isKibPreview = (kind: PreviewKind): kind is 'script_manifest' | 'scheduled_task_script' =>
  kind === 'script_manifest' || kind === 'scheduled_task_script';
export const isZipPreview = (kind: PreviewKind): kind is ZipPreviewKind =>
  kind === 'package' || kind === 'scheduled_task' || kind === 'local_collector';
export const PLUGIN_DIGEST = /^[0-9a-f]{64}$/i;

type CatalogEntry = {
  index: number;
  id: string | null;
  name: string | null;
  category: string | null;
  releases: { version: string; channel: 'stable' | 'prerelease' }[];
  findings: string[];
};

export type CatalogPreview = {
  schemaVersion: 1 | 2;
  enabled: boolean;
  omittedEntries: number;
  entries: CatalogEntry[];
};

export type PackagePreview = {
  sha256: string;
  expectedDigest: 'matched' | 'mismatch' | 'not_supplied';
  layout: 'recognized' | 'rejected' | 'not_checked';
  findings: string[];
  pack: { id: string; version: string; protocol: number } | null;
  scheduledTask?: {
    id: string; version: string; defaultCron?: string; defaultTimezone?: string; defaultTimeout?: number;
    permissions: { domains: string[]; notify: boolean; captcha: boolean };
    fieldCount: number; actionCount: number; statusFieldCount: number;
  };
  localCollector?: {
    id: string; collectorId: string; version: string; protocol: number; abi: number;
    declaredCapabilities: string[]; rootCategoryCounts: Record<string, number>;
  };
  permissions: { abi: number; requires: string[]; origins: string[]; helpers: string[]; additional_fields: string[] } | null;
};

type ScriptManifestPreview = {
  name: string;
  version: string;
  candidates: { source: 'exports_server' | 'main' | 'exports_root' | 'exports' | 'conventional_name'; path: string }[];
};

export type PluginPreview =
  | { kind: 'script_manifest'; preview: ScriptManifestPreview }
  | { kind: 'catalog'; catalog: CatalogPreview }
  | { kind: 'package' | 'scheduled_task_script'; inspection: PackagePreview };

function objectOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

export async function previewPluginFile(
  kind: PreviewKind,
  file: File,
  digest: string,
  signal: AbortSignal,
): Promise<PluginPreview> {
  const rawTask = kind === 'scheduled_task_script';
  const headers = {
    ...authHeaders(),
    'Content-Type': rawTask ? 'text/javascript' : isZipPreview(kind) ? 'application/zip' : 'application/json',
    ...((kind === 'scheduled_task' || kind === 'local_collector' || rawTask) ? { 'X-Plugin-Package-Kind': kind } : {}),
    ...((isZipPreview(kind) || rawTask) && digest ? { 'X-Plugin-Sha256': digest } : {}),
  };
  const route = kind === 'catalog' ? 'catalog/preview' : kind === 'script_manifest' ? 'script/manifest/preview' : 'package/inspect';
  const response = await fetch(`/api/plugins/${route}`, {
    method: 'POST', body: file, headers, signal, credentials: 'same-origin', redirect: 'error', cache: 'no-store',
  });
  if (response.status === 401) handleUnauthorized();
  if (!response.ok) throw Object.assign(new Error('Plugin preview request failed'), { status: response.status });
  const payload = objectOf(await response.json());
  const data = objectOf(payload?.data);
  if (payload?.success === true && kind === 'catalog' && data?.mode === 'metadata_only') {
    const catalog = objectOf(data.catalog);
    if (catalog && (catalog.schemaVersion === 1 || catalog.schemaVersion === 2) &&
        typeof catalog.enabled === 'boolean' && typeof catalog.omittedEntries === 'number' && Array.isArray(catalog.entries)) {
      return { kind, catalog: catalog as CatalogPreview };
    }
  }
  if (payload?.success === true && ((isZipPreview(kind) && data?.mode === 'offline_archive_inspection')
      || (rawTask && data?.mode === 'offline_script_inspection'))) {
    const inspection = objectOf(data.inspection);
    if (inspection && typeof inspection.sha256 === 'string' && PLUGIN_DIGEST.test(inspection.sha256) &&
        ['matched', 'mismatch', 'not_supplied'].some(value => value === inspection.expectedDigest) &&
        ['recognized', 'rejected', 'not_checked'].some(value => value === inspection.layout) && Array.isArray(inspection.findings)) {
      const safe = inspection as PackagePreview;
      return rawTask ? { kind: 'scheduled_task_script', inspection: {
        sha256: safe.sha256, expectedDigest: safe.expectedDigest, layout: safe.layout, findings: safe.findings,
        scheduledTask: safe.scheduledTask, pack: null, permissions: null,
      } } : { kind: 'package', inspection: safe };
    }
  }
  if (payload?.success === true && kind === 'script_manifest' && data?.mode === 'script_manifest_metadata_only' &&
      data.entry_existence === 'not_checked' && data.runtime_compatibility === 'not_checked') {
    const preview = objectOf(data.preview);
    if (preview && typeof preview.name === 'string' && typeof preview.version === 'string' &&
        Array.isArray(preview.candidates) && preview.candidates.length <= 14 && preview.candidates.every(value => {
          const candidate = objectOf(value);
          return candidate && typeof candidate.path === 'string' && candidate.path.length <= 240 &&
            ['exports_server', 'main', 'exports_root', 'exports', 'conventional_name'].some(source => source === candidate.source);
        })) {
      return { kind, preview: preview as ScriptManifestPreview };
    }
  }
  throw new Error('Invalid plugin preview response');
}

export type PluginReceipt = {
  kind: 'provider_wasm' | 'scheduled_task' | 'local_collector';
  id: string;
  version: string;
  sha256: string;
  expected_digest_matched: boolean;
  state: 'inspected_pending';
};

function isReceipt(value: unknown): value is PluginReceipt {
  const row = objectOf(value);
  return !!row && ['provider_wasm', 'scheduled_task', 'local_collector'].some(kind => kind === row.kind)
    && typeof row.id === 'string' && /^[a-z0-9-]{1,64}$/.test(row.id)
    && typeof row.version === 'string' && /^[a-z0-9.+-]{1,128}$/i.test(row.version)
    && typeof row.sha256 === 'string' && PLUGIN_DIGEST.test(row.sha256)
    && typeof row.expected_digest_matched === 'boolean' && row.state === 'inspected_pending';
}

async function receiptRequest(options: RequestInit): Promise<Record<string, unknown>> {
  const response = await fetch('/api/plugins/package/receipts', {
    ...options, credentials: 'same-origin', redirect: 'error', cache: 'no-store',
  });
  if (response.status === 401) handleUnauthorized();
  if (!response.ok) throw Object.assign(new Error('Plugin receipt request failed'), { status: response.status });
  const payload = objectOf(await response.json());
  const data = objectOf(payload?.data);
  if (payload?.success !== true || !data) throw new Error('Invalid receipt response');
  return data;
}

export async function savePluginReceipt(kind: ZipPreviewKind, file: File, digest: string, signal: AbortSignal): Promise<PluginReceipt> {
  const data = await receiptRequest({
    method: 'POST', body: file, signal,
    headers: {
      ...authHeaders(), 'Content-Type': 'application/zip',
      ...(kind !== 'package' ? { 'X-Plugin-Package-Kind': kind } : {}),
      ...(digest ? { 'X-Plugin-Sha256': digest } : {}),
    },
  });
  if (!isReceipt(data.receipt)) throw new Error('Invalid saved receipt');
  return data.receipt;
}

export async function listPluginReceipts(signal: AbortSignal): Promise<PluginReceipt[]> {
  const data = await receiptRequest({ method: 'GET', headers: authHeaders(), signal });
  if (!Array.isArray(data.receipts) || data.receipts.length > 128 || !data.receipts.every(isReceipt)) {
    throw new Error('Invalid receipt list');
  }
  return data.receipts;
}

export const PLUGIN_SOURCE_ID = /^[a-z0-9-]{1,64}$/;
export const PLUGIN_SOURCE_VERSION = /^[A-Za-z0-9.+-]{1,128}$/;
const SOURCE_TARGET = 'wasm32-unknown-unknown';

export type PluginSourceSelection = {
  catalog: File | null;
  archive: File | null;
  id: string;
  version: string;
  pin: string;
};

export type PluginSourceMatch = {
  id: string;
  version: string;
  target: string;
  catalog_sha256: string;
  archive_sha256: string;
  archive_bytes: number;
};

export function canMatchPluginSource(input: PluginSourceSelection): boolean {
  const within = (file: File | null, mib: number) => !!file && file.size > 0 && file.size <= mib * 1024 * 1024;
  return within(input.catalog, PREVIEW_FILE_LIMITS.catalog) && within(input.archive, PREVIEW_FILE_LIMITS.package) &&
    PLUGIN_SOURCE_ID.test(input.id.trim()) && PLUGIN_SOURCE_VERSION.test(input.version.trim()) &&
    PLUGIN_DIGEST.test(input.pin.trim());
}

const SOURCE_MATCH_PATH = '/api/plugins/package/source-match';
const SOURCE_LOCK_PATH = '/api/plugins/package/source-locks';

export function isSourceEvidence(value: unknown): value is PluginSourceMatch {
  const row = objectOf(value);
  return !!row && typeof row.id === 'string' && PLUGIN_SOURCE_ID.test(row.id) &&
    typeof row.version === 'string' && PLUGIN_SOURCE_VERSION.test(row.version) &&
    row.target === SOURCE_TARGET && typeof row.catalog_sha256 === 'string' &&
    /^[0-9a-f]{64}$/.test(row.catalog_sha256) && typeof row.archive_sha256 === 'string' &&
    /^[0-9a-f]{64}$/.test(row.archive_sha256) && typeof row.archive_bytes === 'number' &&
    Number.isSafeInteger(row.archive_bytes) && row.archive_bytes > 0 &&
    row.archive_bytes <= PREVIEW_FILE_LIMITS.package * 1024 * 1024;
}

export function sameEvidence(left: PluginSourceMatch, right: PluginSourceMatch): boolean {
  return left.id === right.id && left.version === right.version && left.target === right.target &&
    left.catalog_sha256 === right.catalog_sha256 && left.archive_sha256 === right.archive_sha256 &&
    left.archive_bytes === right.archive_bytes;
}

function copyEvidence(row: PluginSourceMatch): PluginSourceMatch {
  return { id: row.id, version: row.version, target: row.target, catalog_sha256: row.catalog_sha256,
    archive_sha256: row.archive_sha256, archive_bytes: row.archive_bytes };
}

async function sourceResponse(response: Response): Promise<Record<string, unknown>> {
  if (response.status === 401) handleUnauthorized();
  if (!response.ok) throw Object.assign(new Error('Plugin source match request failed'), { status: response.status });
  const payload = objectOf(await response.json());
  const data = objectOf(payload?.data);
  if (payload?.success !== true || !data) throw new Error('Invalid plugin source match response');
  return data;
}

async function uploadSource(
  path: typeof SOURCE_MATCH_PATH | typeof SOURCE_LOCK_PATH,
  input: PluginSourceSelection, signal: AbortSignal,
): Promise<PluginSourceMatch> {
  const { catalog, archive } = input;
  const id = input.id.trim();
  const version = input.version.trim();
  const pin = input.pin.trim().toLowerCase();
  if (!catalog || !archive || !canMatchPluginSource(input)) throw new Error('Invalid source match input');
  const body = new FormData();
  body.append('catalog', catalog, 'catalog.json');
  body.append('package', archive, 'package.zip');
  const response = await fetch(path, {
    method: 'POST', body, signal, credentials: 'same-origin', redirect: 'error', cache: 'no-store',
    headers: { ...authHeaders(), 'X-Plugin-Id': id, 'X-Plugin-Version': version, 'X-Plugin-Catalog-Sha256': pin },
  });
  const data = await sourceResponse(response);
  const isLock = path === SOURCE_LOCK_PATH;
  const row = isLock ? data.lock : data.matched;
  if (data.mode !== (isLock ? 'offline_source_evidence' : 'offline_catalog_consistency') ||
      data.publisher_signature !== 'not_checked' || data.runtime_compatibility !== 'not_checked' ||
      data.authorization !== 'not_granted' || !isSourceEvidence(row) || row.id !== id ||
      row.version !== version || row.catalog_sha256 !== pin || row.archive_bytes !== archive.size) {
    throw new Error('Invalid plugin source match response');
  }
  return copyEvidence(row);
}

export function matchPluginSource(input: PluginSourceSelection, signal: AbortSignal): Promise<PluginSourceMatch> {
  return uploadSource(SOURCE_MATCH_PATH, input, signal);
}

export async function savePluginSourceLock(
  input: PluginSourceSelection, checked: PluginSourceMatch, signal: AbortSignal,
): Promise<PluginSourceMatch> {
  if (!isSourceEvidence(checked) || checked.id !== input.id.trim() ||
      checked.version !== input.version.trim() || checked.catalog_sha256 !== input.pin.trim().toLowerCase() ||
      checked.archive_bytes !== input.archive?.size) throw new Error('Source evidence must be checked before saving');
  const saved = await uploadSource(SOURCE_LOCK_PATH, input, signal);
  if (!sameEvidence(saved, checked)) throw new Error('Saved evidence differs from checked evidence');
  return saved;
}

export async function listPluginSourceLocks(signal: AbortSignal): Promise<PluginSourceMatch[]> {
  const data = await sourceResponse(await fetch(SOURCE_LOCK_PATH, {
    method: 'GET', signal, credentials: 'same-origin', redirect: 'error', cache: 'no-store', headers: authHeaders(),
  }));
  if (data.mode !== 'offline_source_evidence' || !Array.isArray(data.locks) ||
      data.locks.length > 128 || !data.locks.every(isSourceEvidence)) {
    throw new Error('Invalid plugin source evidence list');
  }
  return data.locks.map(copyEvidence);
}

export const CODEARTS_PREVIEW_ID = 'agent2api-wasm-codearts';
export const CODEARTS_PREVIEW_VERSION = '0.1.0-beta.1';
export type CodeArtsPreviewEvidence =
  | 'missing_source_lock'
  | 'missing_digest_matched_receipt'
  | 'evidence_verified_runner_unavailable';

export async function checkCodeArtsPreviewEvidence(signal: AbortSignal): Promise<CodeArtsPreviewEvidence> {
  const data = await sourceResponse(await fetch('/api/plugins/previews/codearts/evidence', {
    method: 'GET', signal, credentials: 'same-origin', redirect: 'error', cache: 'no-store', headers: authHeaders(),
  }));
  const { id, version, status } = data;
  if (id !== CODEARTS_PREVIEW_ID || version !== CODEARTS_PREVIEW_VERSION ||
      (status !== 'missing_source_lock' && status !== 'missing_digest_matched_receipt' &&
        status !== 'evidence_verified_runner_unavailable')) {
    throw new Error('Invalid CodeArts preview evidence');
  }
  return status;
}

const TRIAL_GRANT_PATH = '/api/plugins/trials/builtin/grant';
const TRIAL_GRANT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export type BuiltinTrialGrant = { grant: string; expires_in_seconds: number };

async function builtinTrialRequest(path: typeof TRIAL_GRANT_PATH | '/api/plugins/trials/builtin',
  method: 'POST' | 'DELETE', signal: AbortSignal, grant?: string): Promise<Record<string, unknown>> {
  const res = await fetch(path, { method, signal,
    headers: { ...authHeaders(), ...(grant ? { 'X-AIGX-Trial-Grant': grant } : {}) },
    credentials: 'same-origin', redirect: 'error', cache: 'no-store' });
  if (res.status === 401) handleUnauthorized();
  if (!res.ok) throw Object.assign(new Error('Built-in trial request failed'), { status: res.status });
  const payload = objectOf(await res.json());
  const data = objectOf(payload?.data);
  if (payload?.success !== true || !data) throw new Error('Invalid built-in trial response');
  return data;
}

export async function issueBuiltinTrialGrant(signal: AbortSignal): Promise<BuiltinTrialGrant> {
  const data = await builtinTrialRequest(TRIAL_GRANT_PATH, 'POST', signal);
  if (typeof data.grant !== 'string' || !TRIAL_GRANT_ID.test(data.grant) ||
      typeof data.expires_in_seconds !== 'number' || !Number.isInteger(data.expires_in_seconds) ||
      data.expires_in_seconds < 1 || data.expires_in_seconds > 30) {
    throw new Error('Invalid built-in trial authorization');
  }
  return { grant: data.grant, expires_in_seconds: data.expires_in_seconds };
}

export async function revokeBuiltinTrialGrant(grant: string, signal: AbortSignal): Promise<boolean> {
  if (!TRIAL_GRANT_ID.test(grant)) throw new Error('Invalid built-in trial authorization');
  const data = await builtinTrialRequest(TRIAL_GRANT_PATH, 'DELETE', signal, grant);
  if (typeof data.revoked_pending !== 'boolean') throw new Error('Invalid built-in trial revocation response');
  return data.revoked_pending;
}

export async function runBuiltinPluginTrial(grant: string, signal: AbortSignal): Promise<void> {
  if (!TRIAL_GRANT_ID.test(grant)) throw new Error('Invalid built-in trial authorization');
  const data = await builtinTrialRequest('/api/plugins/trials/builtin', 'POST', signal, grant);
  const trial = objectOf(data.trial);
  if (data.mode !== 'builtin_admin_trial' || data.customer_routing !== 'disabled' ||
      data.billing !== 'not_applicable' || data.third_party_execution !== 'not_granted' ||
      trial?.fixture !== 'builtin-fixture-v1' || trial.protocol !== 1 || trial.heartbeats !== 1 ||
      trial.terminated !== true || trial.output !== 'builtin fixture completed') {
    throw new Error('Invalid built-in trial response');
  }
}
