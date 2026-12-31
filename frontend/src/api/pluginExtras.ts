/**
 * API client for A2A Plugins Page parity endpoints (`/api/plugins/*`, `/api/cline/headers`, `/api/zcode/captcha-pool`).
 */
import { authHeaders } from './auth-session';
import { requestPluginCenter, type VersionRecord } from './pluginCenter';

export type PluginSettings = {
  checkMode: 'follow' | 'custom';
  autoCheck: boolean;
  interval: number;
  channelMode: 'follow' | 'custom';
  stable: boolean;
  beta: boolean;
  autoUpdate: boolean;
  proxyMode: 'system' | 'direct' | 'pool';
  proxyId: string;
  saved?: boolean;
};

export type PluginDiagnostics = {
  pluginsDir: string;
  target: string;
  protocol: string;
  host: {
    running: boolean;
    ready: boolean;
    runnerCount: number;
    activeRunners: number;
    failedRunners?: number;
    lastError: string | null;
  };
  runtime: {
    supported: boolean;
    host: string;
    reason: string;
  };
};

export type PluginStartupItem = {
  id: string;
  version: string;
  family: string;
  state: string;
  ready: boolean;
  error: string | null;
  activeLeases: number | null;
  consecutiveFailures: number | null;
};

export type PluginReloadResult = {
  id: string;
  reloaded: boolean;
  runner_attached: boolean;
  runtime_authorized: boolean;
  error: string | null;
};

export type PluginExportZip = {
  filename: string;
  zipBase64: string;
  sha256: string;
  bytes: number;
  version: string;
};

export type SourceMeta = {
  displayName?: string;
  enabled: boolean;
};

export type MissingPluginItem = {
  pluginId: string;
  providerIds: string[];
  accountCount: number;
  accountIds: string[];
  reason: 'uninstalled' | 'disabled';
};

export type MissingPluginsPayload = {
  items: MissingPluginItem[];
  totalAccounts: number;
};

export type ClineHeadersPayload = {
  overrides: Record<string, string>;
  defaults: Record<string, string>;
  effective: Record<string, string>;
  matchedChannels?: number;
};

export type ZcodeCaptchaPoolPayload = {
  zcodeCaptchaPoolTarget: number;
  zcodeCaptchaPoolPollMs: number;
  zcodeCaptchaPoolMaxPerRound: number;
  poolIntegrated?: boolean;
};

function asObj(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function asStrMap(value: unknown): Record<string, string> {
  const obj = asObj(value);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}

function jsonInit(method: string, body?: unknown, signal?: AbortSignal): RequestInit {
  return {
    method,
    headers: {
      ...authHeaders(),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal,
  };
}

export async function getPluginSettings(signal?: AbortSignal): Promise<PluginSettings> {
  const d = await requestPluginCenter('/api/plugins/settings', jsonInit('GET', undefined, signal));
  return {
    checkMode: d.checkMode === 'custom' ? 'custom' : 'follow',
    autoCheck: d.autoCheck !== false,
    interval: typeof d.interval === 'number' && Number.isFinite(d.interval) ? d.interval : 60,
    channelMode: d.channelMode === 'custom' ? 'custom' : 'follow',
    stable: d.stable !== false,
    beta: d.beta === true,
    autoUpdate: d.autoUpdate === true,
    proxyMode: d.proxyMode === 'direct' || d.proxyMode === 'pool' ? d.proxyMode : 'system',
    proxyId: typeof d.proxyId === 'string' ? d.proxyId : '',
  };
}

export async function patchPluginSettings(
  patch: Partial<Omit<PluginSettings, 'saved'>>,
  signal?: AbortSignal,
): Promise<PluginSettings> {
  const d = await requestPluginCenter('/api/plugins/settings', jsonInit('PATCH', patch, signal));
  return {
    checkMode: d.checkMode === 'custom' ? 'custom' : 'follow',
    autoCheck: d.autoCheck !== false,
    interval: typeof d.interval === 'number' && Number.isFinite(d.interval) ? d.interval : 60,
    channelMode: d.channelMode === 'custom' ? 'custom' : 'follow',
    stable: d.stable !== false,
    beta: d.beta === true,
    autoUpdate: d.autoUpdate === true,
    proxyMode: d.proxyMode === 'direct' || d.proxyMode === 'pool' ? d.proxyMode : 'system',
    proxyId: typeof d.proxyId === 'string' ? d.proxyId : '',
    saved: d.saved !== false,
  };
}

export async function getPluginDiagnostics(signal?: AbortSignal): Promise<PluginDiagnostics> {
  const d = await requestPluginCenter('/api/plugins/diagnostics', jsonInit('GET', undefined, signal));
  const host = asObj(d.host);
  const runtime = asObj(d.runtime);
  return {
    pluginsDir: typeof d.pluginsDir === 'string' ? d.pluginsDir : '',
    target: typeof d.target === 'string' ? d.target : '',
    protocol: typeof d.protocol === 'string' ? d.protocol : '1',
    host: {
      running: host.running === true,
      ready: host.ready === true,
      runnerCount: typeof host.runnerCount === 'number' ? host.runnerCount : 0,
      activeRunners: typeof host.activeRunners === 'number' ? host.activeRunners : 0,
      failedRunners: typeof host.failedRunners === 'number' ? host.failedRunners : 0,
      lastError: typeof host.lastError === 'string' && host.lastError ? host.lastError : null,
    },
    runtime: {
      supported: runtime.supported === true,
      host: typeof runtime.host === 'string' ? runtime.host : 'none',
      reason: typeof runtime.reason === 'string' ? runtime.reason : 'no_bun_host',
    },
  };
}

export async function getPluginStartup(signal?: AbortSignal): Promise<PluginStartupItem[]> {
  const d = await requestPluginCenter('/api/plugins/startup', jsonInit('GET', undefined, signal));
  if (!Array.isArray(d.items)) throw new Error('Invalid plugin startup response');
  const counter = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
  return d.items.map((raw): PluginStartupItem => {
    const r = asObj(raw);
    return {
      id: typeof r.id === 'string' ? r.id : '',
      version: typeof r.version === 'string' ? r.version : '',
      family: typeof r.family === 'string' ? r.family : '',
      state: typeof r.state === 'string' && ['failed', 'ready', 'draining', 'disabled', 'not_ready'].includes(r.state)
        && r.ready === (r.state === 'ready') ? r.state : '',
      ready: r.ready === true && r.state === 'ready',
      error: typeof r.error === 'string' && r.error ? r.error : null,
      activeLeases: counter(r.activeLeases),
      consecutiveFailures: counter(r.consecutiveFailures),
    };
  }).filter((item) => item.id && item.version && item.family && item.state);
}

export async function reloadPlugin(id: string, signal?: AbortSignal): Promise<PluginReloadResult> {
  const d = await requestPluginCenter('/api/plugins/reload', jsonInit('POST', { id }, signal));
  if (d.id !== id || typeof d.reloaded !== 'boolean' || typeof d.runner_attached !== 'boolean'
    || typeof d.runtime_authorized !== 'boolean' || (d.runtime_authorized && !d.runner_attached)
    || (d.reloaded && d.error != null)) throw new Error('Invalid plugin reload response');
  return {
    id,
    reloaded: d.reloaded === true,
    runner_attached: d.runner_attached === true,
    runtime_authorized: d.runtime_authorized === true,
    error: typeof d.error === 'string' && d.error ? d.error : null,
  };
}

export async function getPluginProvidersState(
  signal?: AbortSignal,
): Promise<Record<string, Record<string, boolean>>> {
  const d = await requestPluginCenter('/api/plugins/providers-state', jsonInit('GET', undefined, signal));
  const raw = asObj(d.providers);
  const out: Record<string, Record<string, boolean>> = {};
  for (const [packId, mapVal] of Object.entries(raw)) {
    const inner = asObj(mapVal);
    out[packId] = {};
    for (const [provId, enabled] of Object.entries(inner)) {
      if (typeof enabled === 'boolean') out[packId][provId] = enabled;
    }
  }
  return out;
}

export async function setPluginProviderEnabled(
  id: string,
  provider: string,
  enabled: boolean,
  signal?: AbortSignal,
): Promise<Record<string, Record<string, boolean>>> {
  const d = await requestPluginCenter(
    '/api/plugins/provider',
    jsonInit('POST', { id, provider, enabled }, signal),
  );
  const raw = asObj(d.providers);
  const out: Record<string, Record<string, boolean>> = {};
  for (const [packId, mapVal] of Object.entries(raw)) {
    const inner = asObj(mapVal);
    out[packId] = {};
    for (const [provId, val] of Object.entries(inner)) {
      if (typeof val === 'boolean') out[packId][provId] = val;
    }
  }
  return out;
}

export async function exportPluginZip(id: string, signal?: AbortSignal): Promise<PluginExportZip> {
  const d = await requestPluginCenter(
    `/api/plugins/${encodeURIComponent(id)}/export`,
    jsonInit('GET', undefined, signal),
  );
  return {
    filename: typeof d.filename === 'string' ? d.filename : `${id}.zip`,
    zipBase64: typeof d.zipBase64 === 'string' ? d.zipBase64 : '',
    sha256: typeof d.sha256 === 'string' ? d.sha256 : '',
    bytes: typeof d.bytes === 'number' ? d.bytes : 0,
    version: typeof d.version === 'string' ? d.version : '',
  };
}

/** An upgrade may have completed between rendering the dialog and GET /export. */
export function downloadInstalledPluginZip(
  receipt: PluginExportZip,
  expected: Pick<VersionRecord, 'version' | 'archive_sha256' | 'archive_bytes' | 'installed'>,
): void {
  if (!expected.installed || receipt.version !== expected.version
      || !receipt.sha256 || receipt.sha256 !== expected.archive_sha256 || receipt.bytes !== expected.archive_bytes) {
    throw new Error('Plugin export does not match the selected installation');
  }
  downloadBase64Zip(receipt.filename, receipt.zipBase64, receipt.bytes);
}

export function downloadBase64Zip(filename: string, zipBase64: string, expectedBytes: number): void {
  const binary = atob(zipBase64);
  if (!binary.startsWith('PK\x03\x04') || binary.length !== expectedBytes) {
    throw new Error('Invalid ZIP payload');
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  const blob = new Blob([bytes], { type: 'application/zip' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  try {
    link.click();
  } finally {
    link.remove();
    URL.revokeObjectURL(url);
  }
}

export function downloadTextFile(filename: string, content: string, mime = 'text/javascript;charset=utf-8'): void {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  try {
    link.click();
  } finally {
    link.remove();
    URL.revokeObjectURL(url);
  }
}

export async function getPluginSourcesMeta(signal?: AbortSignal): Promise<Record<string, SourceMeta>> {
  const d = await requestPluginCenter('/api/plugins/sources/meta', jsonInit('GET', undefined, signal));
  const raw = asObj(d.sources);
  const out: Record<string, SourceMeta> = {};
  for (const [id, val] of Object.entries(raw)) {
    const m = asObj(val);
    out[id] = {
      displayName: typeof m.displayName === 'string' && m.displayName ? m.displayName : undefined,
      enabled: m.enabled !== false,
    };
  }
  return out;
}

export async function patchPluginSourceMeta(
  id: string,
  patch: { displayName?: string; enabled?: boolean },
  signal?: AbortSignal,
): Promise<SourceMeta> {
  const d = await requestPluginCenter(
    `/api/plugins/sources/${encodeURIComponent(id)}`,
    jsonInit('PATCH', patch, signal),
  );
  const m = asObj(d.meta);
  return {
    displayName: typeof m.displayName === 'string' && m.displayName ? m.displayName : undefined,
    enabled: m.enabled !== false,
  };
}

export async function getMissingPlugins(signal?: AbortSignal): Promise<MissingPluginsPayload> {
  const d = await requestPluginCenter('/api/plugins/missing', jsonInit('GET', undefined, signal));
  const items: MissingPluginItem[] = Array.isArray(d.items)
    ? d.items.map((raw): MissingPluginItem => {
      const r = asObj(raw);
      return {
        pluginId: typeof r.pluginId === 'string' ? r.pluginId : '',
        providerIds: Array.isArray(r.providerIds) ? r.providerIds.filter((v): v is string => typeof v === 'string') : [],
        accountCount: typeof r.accountCount === 'number' ? r.accountCount : 0,
        accountIds: Array.isArray(r.accountIds) ? r.accountIds.filter((v): v is string => typeof v === 'string') : [],
        reason: r.reason === 'disabled' ? 'disabled' : 'uninstalled',
      };
    }).filter((item) => item.pluginId.length > 0)
    : [];
  return {
    items,
    totalAccounts: typeof d.totalAccounts === 'number' ? d.totalAccounts : items.reduce((sum, i) => sum + i.accountCount, 0),
  };
}

export async function removeMissingPluginAccounts(
  pluginId: string,
  signal?: AbortSignal,
): Promise<{ pluginId: string; removed: number }> {
  const d = await requestPluginCenter(
    '/api/plugins/missing/remove-accounts',
    jsonInit('POST', { pluginId, confirm: true }, signal),
  );
  return {
    pluginId: typeof d.pluginId === 'string' ? d.pluginId : pluginId,
    removed: typeof d.removed === 'number' ? d.removed : 0,
  };
}

export async function getClineHeaders(signal?: AbortSignal): Promise<ClineHeadersPayload> {
  const d = await requestPluginCenter('/api/cline/headers', jsonInit('GET', undefined, signal));
  return {
    overrides: asStrMap(d.overrides),
    defaults: asStrMap(d.defaults),
    effective: asStrMap(d.effective),
    matchedChannels: typeof d.matchedChannels === 'number' ? d.matchedChannels : 0,
  };
}

export async function putClineHeaders(
  overrides: Record<string, string>,
  signal?: AbortSignal,
): Promise<ClineHeadersPayload> {
  const d = await requestPluginCenter('/api/cline/headers', jsonInit('PUT', { overrides }, signal));
  return {
    overrides: asStrMap(d.overrides),
    defaults: asStrMap(d.defaults),
    effective: asStrMap(d.effective),
    matchedChannels: typeof d.matchedChannels === 'number' ? d.matchedChannels : 0,
  };
}

export async function getZcodeCaptchaPool(signal?: AbortSignal): Promise<ZcodeCaptchaPoolPayload> {
  const d = await requestPluginCenter('/api/zcode/captcha-pool', jsonInit('GET', undefined, signal));
  return {
    zcodeCaptchaPoolTarget: typeof d.zcodeCaptchaPoolTarget === 'number' ? d.zcodeCaptchaPoolTarget : 3,
    zcodeCaptchaPoolPollMs: typeof d.zcodeCaptchaPoolPollMs === 'number' ? d.zcodeCaptchaPoolPollMs : 2500,
    zcodeCaptchaPoolMaxPerRound: typeof d.zcodeCaptchaPoolMaxPerRound === 'number' ? d.zcodeCaptchaPoolMaxPerRound : 1,
    poolIntegrated: d.poolIntegrated === true,
  };
}

export async function putZcodeCaptchaPool(
  patch: Partial<ZcodeCaptchaPoolPayload>,
  signal?: AbortSignal,
): Promise<ZcodeCaptchaPoolPayload> {
  const d = await requestPluginCenter('/api/zcode/captcha-pool', jsonInit('PUT', patch, signal));
  return {
    zcodeCaptchaPoolTarget: typeof d.zcodeCaptchaPoolTarget === 'number' ? d.zcodeCaptchaPoolTarget : 3,
    zcodeCaptchaPoolPollMs: typeof d.zcodeCaptchaPoolPollMs === 'number' ? d.zcodeCaptchaPoolPollMs : 2500,
    zcodeCaptchaPoolMaxPerRound: typeof d.zcodeCaptchaPoolMaxPerRound === 'number' ? d.zcodeCaptchaPoolMaxPerRound : 1,
    poolIntegrated: d.poolIntegrated === true,
  };
}
