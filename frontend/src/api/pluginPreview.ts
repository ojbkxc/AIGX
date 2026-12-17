import { authHeaders, handleUnauthorized } from './auth-session';

export type PreviewKind = 'catalog' | 'package' | 'scheduled_task' | 'local_collector';

export const PREVIEW_FILE_LIMITS = { catalog: 4, package: 24, scheduled_task: 2, local_collector: 16 } as const;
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

export type PluginPreview =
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
    'Content-Type': kind === 'catalog' ? 'application/json' : 'application/zip',
    ...((kind === 'scheduled_task' || kind === 'local_collector') ? { 'X-Plugin-Package-Kind': kind } : {}),
    ...(kind !== 'catalog' && digest ? { 'X-Plugin-Sha256': digest } : {}),
  };
  const route = kind === 'catalog' ? 'catalog/preview' : 'package/inspect';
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
  if (payload?.success === true && kind !== 'catalog' && data?.mode === 'offline_archive_inspection') {
    const inspection = objectOf(data.inspection);
    if (inspection && typeof inspection.sha256 === 'string' && PLUGIN_DIGEST.test(inspection.sha256) &&
        ['matched', 'mismatch', 'not_supplied'].some(value => value === inspection.expectedDigest) &&
        ['recognized', 'rejected', 'not_checked'].some(value => value === inspection.layout) && Array.isArray(inspection.findings)) {
      return { kind: 'package', inspection: inspection as PackagePreview };
    }
  }
  throw new Error('Invalid plugin preview response');
}
