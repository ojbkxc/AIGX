import { authHeaders, handleUnauthorized } from './auth-session';

export type PreviewKind = 'catalog' | 'script_manifest' | 'package' | 'scheduled_task' | 'local_collector';

export const PREVIEW_FILE_LIMITS = { catalog: 4, package: 24, scheduled_task: 2, local_collector: 16 } as const;
export const SCRIPT_MANIFEST_LIMIT_KIB = 64;
export const isZipPreview = (kind: PreviewKind): kind is Exclude<PreviewKind, 'catalog' | 'script_manifest'> =>
  kind !== 'catalog' && kind !== 'script_manifest';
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
  | { kind: 'package'; inspection: PackagePreview };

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
  const headers = {
    ...authHeaders(),
    'Content-Type': isZipPreview(kind) ? 'application/zip' : 'application/json',
    ...((kind === 'scheduled_task' || kind === 'local_collector') ? { 'X-Plugin-Package-Kind': kind } : {}),
    ...(isZipPreview(kind) && digest ? { 'X-Plugin-Sha256': digest } : {}),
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
  if (payload?.success === true && isZipPreview(kind) && data?.mode === 'offline_archive_inspection') {
    const inspection = objectOf(data.inspection);
    if (inspection && typeof inspection.sha256 === 'string' && PLUGIN_DIGEST.test(inspection.sha256) &&
        ['matched', 'mismatch', 'not_supplied'].some(value => value === inspection.expectedDigest) &&
        ['recognized', 'rejected', 'not_checked'].some(value => value === inspection.layout) && Array.isArray(inspection.findings)) {
      return { kind: 'package', inspection: inspection as PackagePreview };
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

export type ZipPreviewKind = Exclude<PreviewKind, 'catalog' | 'script_manifest'>;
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
