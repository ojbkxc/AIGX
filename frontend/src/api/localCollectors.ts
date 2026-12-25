import { authHeaders } from './auth-session';
import { requestPluginCenter } from './pluginCenter';

const COLLECTORS_PATH = '/api/plugins/collectors';

export type LocalCollectorRuntime = {
  plugin_id: string;
  state: string;
  active_version: string | null;
  revision: number;
  runner_attached: boolean;
  runtime_authorized: boolean;
  runner_version: string | null;
  installed_version?: string | null;
  requires?: string[];
  allowed_roots?: string[];
  last_scan_at_ms: number | null;
  last_item_count: number;
  total_scans: number;
  total_items: number;
  last_has_more: boolean;
  last_error: string | null;
  last_info: Record<string, unknown> | null;
};

export type LocalCollectorsList = {
  storage_available: boolean;
  collectors: LocalCollectorRuntime[];
};

export type CollectorInfoResponse = {
  plugin_id: string;
  version: string;
  generation: number;
  info: Record<string, unknown>;
};

export type CollectorPreviewResponse = {
  plugin_id: string;
  version: string;
  generation: number;
  preview: unknown;
};

export type CollectorScanResponse = {
  plugin_id: string;
  version: string;
  generation: number;
  scanned_items: number;
  has_more: boolean;
  file_updates_count: number;
  result: unknown;
  summary: {
    last_scan_at_ms: number | null;
    last_item_count: number;
    total_scans: number;
    total_items: number;
    last_has_more: boolean;
    last_error: string | null;
  };
};

function objectOf(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function numOrZero(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function parseRuntime(value: unknown): LocalCollectorRuntime | null {
  const row = objectOf(value);
  if (!row || typeof row.plugin_id !== 'string' || !row.plugin_id) return null;
  return {
    plugin_id: row.plugin_id,
    state: typeof row.state === 'string' ? row.state : 'unknown',
    active_version: typeof row.active_version === 'string' ? row.active_version : null,
    revision: numOrZero(row.revision),
    runner_attached: row.runner_attached === true,
    runtime_authorized: row.runtime_authorized === true,
    runner_version: typeof row.runner_version === 'string' ? row.runner_version : null,
    installed_version: typeof row.installed_version === 'string' ? row.installed_version : null,
    requires: Array.isArray(row.requires) ? row.requires.filter((v): v is string => typeof v === 'string') : [],
    allowed_roots: Array.isArray(row.allowed_roots) ? row.allowed_roots.filter((v): v is string => typeof v === 'string') : [],
    last_scan_at_ms: typeof row.last_scan_at_ms === 'number' ? row.last_scan_at_ms : null,
    last_item_count: numOrZero(row.last_item_count),
    total_scans: numOrZero(row.total_scans),
    total_items: numOrZero(row.total_items),
    last_has_more: row.last_has_more === true,
    last_error: typeof row.last_error === 'string' && row.last_error ? row.last_error : null,
    last_info: objectOf(row.last_info),
  };
}

export async function listLocalCollectors(signal?: AbortSignal): Promise<LocalCollectorsList> {
  const data = await requestPluginCenter(COLLECTORS_PATH, {
    method: 'GET',
    headers: authHeaders(),
    signal,
  });
  const rows = Array.isArray(data.collectors) ? data.collectors.map(parseRuntime).filter((r): r is LocalCollectorRuntime => r !== null) : [];
  return {
    storage_available: data.storage_available !== false,
    collectors: rows,
  };
}

export async function fetchCollectorInfo(pluginId: string, signal?: AbortSignal): Promise<CollectorInfoResponse> {
  const data = await requestPluginCenter(`${COLLECTORS_PATH}/${encodeURIComponent(pluginId)}/info`, {
    method: 'POST',
    headers: authHeaders(),
    signal,
  });
  return {
    plugin_id: typeof data.plugin_id === 'string' ? data.plugin_id : pluginId,
    version: typeof data.version === 'string' ? data.version : '',
    generation: numOrZero(data.generation),
    info: objectOf(data.info) ?? {},
  };
}

export async function previewLocalCollector(
  pluginId: string,
  limit = 20,
  signal?: AbortSignal,
): Promise<CollectorPreviewResponse> {
  const data = await requestPluginCenter(`${COLLECTORS_PATH}/${encodeURIComponent(pluginId)}/preview`, {
    method: 'POST',
    headers: { ...authHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ limit }),
    signal,
  });
  return {
    plugin_id: typeof data.plugin_id === 'string' ? data.plugin_id : pluginId,
    version: typeof data.version === 'string' ? data.version : '',
    generation: numOrZero(data.generation),
    preview: data.preview,
  };
}

export async function scanLocalCollector(
  pluginId: string,
  options: { reset_cursor?: boolean; limit?: number } = {},
  signal?: AbortSignal,
): Promise<CollectorScanResponse> {
  const data = await requestPluginCenter(`${COLLECTORS_PATH}/${encodeURIComponent(pluginId)}/scan`, {
    method: 'POST',
    headers: { ...authHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify(options),
    signal,
  });
  const summary = objectOf(data.summary);
  return {
    plugin_id: typeof data.plugin_id === 'string' ? data.plugin_id : pluginId,
    version: typeof data.version === 'string' ? data.version : '',
    generation: numOrZero(data.generation),
    scanned_items: numOrZero(data.scanned_items),
    has_more: data.has_more === true,
    file_updates_count: numOrZero(data.file_updates_count),
    result: data.result,
    summary: {
      last_scan_at_ms: summary && typeof summary.last_scan_at_ms === 'number' ? summary.last_scan_at_ms : null,
      last_item_count: summary ? numOrZero(summary.last_item_count) : numOrZero(data.scanned_items),
      total_scans: summary ? numOrZero(summary.total_scans) : 0,
      total_items: summary ? numOrZero(summary.total_items) : 0,
      last_has_more: summary ? summary.last_has_more === true : data.has_more === true,
      last_error: summary && typeof summary.last_error === 'string' && summary.last_error ? summary.last_error : null,
    },
  };
}
