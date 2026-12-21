import { authHeaders } from './auth-session';
import { requestPluginCenter } from './pluginCenter';

const CATALOG_PATH = '/api/plugins/magpie/catalog';

export type MagpieCatalogTier = 'official' | 'recommended' | 'community';
export type MagpieCatalogPublisher = 'official' | 'recommended' | 'third-party';

export type MagpieCatalogSummary = {
  zh?: string;
  en?: string;
};

export type MagpieCatalogEntry = {
  id: string;
  name: string;
  label: string;
  version: string | null;
  providers: string[];
  source: string;
  selector: string | null;
  publisher: MagpieCatalogPublisher | null;
  tier: MagpieCatalogTier;
  kind: string | null;
  installable: boolean;
  unavailable_reason: string | null;
  repository: string | null;
  repository_url: string | null;
  stars: number | null;
  downloads: number | null;
  summary: MagpieCatalogSummary | null;
  icon_url: string | null;
  blocked_reason: string | null;
  aigx_install_supported: boolean;
};

export type MagpieCatalogCounts = {
  total: number;
  official: number;
  recommended: number;
  community: number;
  installable: number;
};

export type MagpieCatalogRuntime = {
  available: boolean;
  reason: string | null;
  message: string | null;
};

export type MagpieCatalog = {
  schema: number;
  source: string;
  fetched_at_utc_ms: number | null;
  updated_at: string | null;
  last_synced_at: string | null;
  policy_revision: string | number | null;
  counts: MagpieCatalogCounts;
  runtime: MagpieCatalogRuntime;
  refreshing: boolean;
  entries: MagpieCatalogEntry[];
};

function objectOf(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function text(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function nonEmptyText(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function nonNegativeInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string');
}

function tierOf(value: unknown, publisher: unknown): MagpieCatalogTier | null {
  if (value === 'official' || value === 'recommended' || value === 'community') return value;
  if (publisher === 'official') return 'official';
  if (publisher === 'recommended') return 'recommended';
  if (publisher === 'third-party') return 'community';
  return null;
}

function publisherOf(value: unknown): MagpieCatalogPublisher | null {
  return value === 'official' || value === 'recommended' || value === 'third-party' ? value : null;
}

function parseEntry(value: unknown): MagpieCatalogEntry | null {
  const row = objectOf(value);
  if (!row) return null;
  const id = nonEmptyText(row.id);
  const name = nonEmptyText(row.name);
  if (!id || !name) return null;
  const tier = tierOf(row.tier, row.publisher);
  if (!tier) return null;
  const summaryRow = objectOf(row.summary);
  const summary = summaryRow
    ? {
      ...(nonEmptyText(summaryRow.zh) ? { zh: nonEmptyText(summaryRow.zh) as string } : {}),
      ...(nonEmptyText(summaryRow.en) ? { en: nonEmptyText(summaryRow.en) as string } : {}),
    }
    : null;
  return {
    id,
    name,
    label: nonEmptyText(row.label) ?? name,
    version: nonEmptyText(row.version),
    providers: stringList(row.providers),
    source: nonEmptyText(row.source) ?? '',
    selector: text(row.selector),
    publisher: publisherOf(row.publisher),
    tier,
    kind: text(row.kind),
    installable: row.installable === true,
    unavailable_reason: text(row.unavailable_reason),
    repository: text(row.repository),
    repository_url: text(row.repository_url),
    stars: finiteNumber(row.stars),
    downloads: finiteNumber(row.downloads),
    summary: summary && (summary.zh || summary.en) ? summary : null,
    icon_url: text(row.icon_url),
    blocked_reason: text(row.blocked_reason),
    aigx_install_supported: row.aigx_install_supported === true,
  };
}

export function parseMagpieCatalog(value: unknown): MagpieCatalog | null {
  const data = objectOf(value);
  if (!data || !Array.isArray(data.entries) || data.entries.length > 4096) return null;
  const entries: MagpieCatalogEntry[] = [];
  for (const raw of data.entries) {
    const entry = parseEntry(raw);
    if (!entry) return null;
    entries.push(entry);
  }
  const derived: MagpieCatalogCounts = {
    total: entries.length,
    official: entries.filter(entry => entry.tier === 'official').length,
    recommended: entries.filter(entry => entry.tier === 'recommended').length,
    community: entries.filter(entry => entry.tier === 'community').length,
    installable: entries.filter(entry => entry.installable).length,
  };
  const countsRow = objectOf(data.counts);
  const count = (key: keyof MagpieCatalogCounts): number =>
    (countsRow && nonNegativeInteger(countsRow[key])) ?? derived[key];
  const runtimeRow = objectOf(data.runtime);
  const runtime: MagpieCatalogRuntime = {
    available: runtimeRow?.available === true,
    reason: text(runtimeRow?.reason),
    message: text(runtimeRow?.message),
  };
  return {
    schema: nonNegativeInteger(data.schema) ?? 1,
    source: nonEmptyText(data.source) ?? 'magpie',
    fetched_at_utc_ms: finiteNumber(data.fetched_at_utc_ms),
    updated_at: text(data.updated_at),
    last_synced_at: text(data.last_synced_at),
    policy_revision: typeof data.policy_revision === 'number' || typeof data.policy_revision === 'string'
      ? data.policy_revision : null,
    counts: {
      total: count('total'),
      official: count('official'),
      recommended: count('recommended'),
      community: count('community'),
      installable: count('installable'),
    },
    runtime,
    refreshing: data.refreshing === true,
    entries,
  };
}

function parseResponse(data: Record<string, unknown>): MagpieCatalog {
  const catalog = parseMagpieCatalog(data);
  if (!catalog) throw new Error('Invalid Magpie catalog response');
  return catalog;
}

export async function listMagpieCatalog(signal?: AbortSignal): Promise<MagpieCatalog> {
  const data = await requestPluginCenter(CATALOG_PATH, {
    method: 'GET', headers: authHeaders(), signal,
  });
  return parseResponse(data);
}

export async function refreshMagpieCatalog(signal?: AbortSignal): Promise<MagpieCatalog> {
  const data = await requestPluginCenter(`${CATALOG_PATH}/refresh`, {
    method: 'POST', headers: authHeaders(), signal,
  });
  return parseResponse(data);
}
