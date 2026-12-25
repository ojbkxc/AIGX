/**
 * P8 插件管理台 E2E 的状态化 API 桩（仅内存，不触生产、不访问外网）。
 *
 * 模拟已约定的只读与操作端点，供 plugin-overview / plugin-admin-flow 用例
 * 观察页面状态与下一步链接。**mock 不作为最终验收**：完整真实后端链路
 * （真实运行器 + 隔离上游 + 固定原包字节）由合入全部后端分支后的
 * lead/verifier 在隔离环境复跑。
 *
 * 各步骤契约与同事分支一致：
 * - 插件中心：/api/plugins/sources、/installs…
 * - 供应账号：/api/plugins/provider-accounts…
 * - 上游签到：/api/plugins/checkins…
 * - 模型审核：/api/plugins/accounts/pre-enrollments…（含 catalog 扩展字段与 sync）
 * - 离线证据：/api/plugins/package/source-match / source-locks
 */
import { createHash } from 'node:crypto';
import type { Page, Route } from '@playwright/test';

export type Json = Record<string, unknown>;
export type LockRecord = {
  id: string;
  version: string;
  target: string;
  catalog_sha256: string;
  archive_sha256: string;
  archive_bytes: number;
};

export type SourceMock = {
  id: string;
  url: string;
  revision: number;
  trusted_keys: Array<{ key_id: string; public_key: string }>;
  signature_format?: string;
  snapshot: null | {
    revision: number;
    source_revision: number;
    catalog_sha256: string;
    fetched_at_utc_ms: number;
    schema_version: 1 | 2;
    entries: Json[];
    omitted_entries?: number;
    upstream_discovery?: Json;
    official_task_transport?: boolean;
  };
};

export type InstallVersionMock = {
  version: string;
  package_kind: string;
  category: string;
  verification_state: string;
  signature_state: string;
  archive_sha256: string;
  installed: boolean;
  source_id?: string;
  source_revision?: number;
  snapshot_revision?: number;
  catalog_sha256?: string;
  archive_bytes?: number;
  module_sha256?: string;
  module_bytes?: number;
  signature_detail?: string;
  permissions?: Record<string, unknown>;
  permissions_digest?: string;
  approval?: Record<string, unknown>;
  installed_at_utc_ms?: number | null;
  last_activated_at_utc_ms?: number | null;
};

export type InstallMock = {
  plugin_id: string;
  revision: number;
  state: 'approved' | 'enabled' | 'disabled' | 'uninstalled';
  active_version: string | null;
  versions: Record<string, InstallVersionMock>;
};

export type ProviderAccountMock = {
  id: string;
  tenant_id: string;
  channel_id: string;
  provider: string;
  status: 'pending_login' | 'active' | 'disabled' | 'revoked';
  revision: number;
  generation: number;
  credential: { present: boolean; version: number | null; updated_at_ms: number | null; expires_at_ms: number | null };
  dispatch: { eligible: boolean; reason: string };
  source_lock: LockRecord | null;
  login_session: null;
};

export type CheckinMock = {
  account_id: string;
  plugin_id: string;
  plugin_version: string;
  package_digest: string;
  account_revision: number;
  account_active: boolean;
  capability: { state: 'supported' | 'unsupported' | 'unknown'; reason: string; method: string | null; declared: null };
  plan: { cron: string; timezone: string; auto_enabled: boolean; revision: number; exists: boolean; updated_utc_ms: number | null };
  latest: null | {
    occurrence_day: string;
    due_utc_ms: number;
    trigger: 'manual' | 'scheduled';
    status: 'claimed' | 'started' | 'indeterminate' | 'confirmed' | 'rejected';
    claimed_utc_ms: number;
    started_utc_ms: number | null;
    finished_utc_ms: number | null;
    verification: null | { outcome: 'checked_in' | 'not_checked_in' | 'unknown'; at_utc_ms: number };
  };
  history_count: number;
  calendar_window?: null;
};

export type PreAccountMock = {
  id: string;
  instance_id: string;
  revision: number;
  status: 'pre_enrolled' | 'revoked';
  runtime_authorized: false;
  source_lock: LockRecord;
};

export type CatalogMock = {
  account_id: string;
  account_revision: number;
  instance_id: string;
  source_lock: LockRecord;
  catalog_revision: number;
  model_ids: string[];
  origin: 'manual_staging' | 'plugin_sync';
  state: 'not_staged' | 'draft' | 'approved' | 'revoked';
  approved_model_ids: string[];
  approved_aliases: Array<{ alias: string; model_id: string }>;
  sync_state: 'manual' | 'fresh' | 'stale';
  sync_error: string | null;
  route_preflight: Array<{ model_id: string; route_eligible: boolean; reason: string }>;
  publication_blockers: string[];
  published: boolean;
  customer_visible: boolean;
  route_eligible: boolean;
  route_version: number;
  published_models: Array<{ public_model: string; model_id: string; account_id: string }>;
};

export type TaskPluginMock = {
  id: string;
  name: string;
  description: string;
  version: string;
  icon: string;
  defaultCron: string;
  defaultTimezone: string;
  defaultTimeout: number;
  domains: string[];
  declaresNotify: boolean;
  declaresCaptcha: boolean;
  fields: Json[];
  actions: Json[];
  statusFields: Json[];
  archiveSha256: string;
  moduleSha256: string;
  runtimeReady: boolean;
  notifyChannel: string;
  captchaChannel: string;
};

export type TaskJobMock = {
  id: string;
  pluginId: string;
  name: string;
  cronExpression: string;
  timezone: string;
  timeoutSeconds: number;
  proxyId?: string;
  enabled: boolean;
  values: Record<string, unknown>;
  savedSecrets: Record<string, boolean>;
  statusSummary: Record<string, string>;
  nextRunAt: number | null;
  lastRunAt: number | null;
  lastStatus: string | null;
  lastDurationMs: number | null;
  lastError: string | null;
  lastFailureCode?: string | null;
  createdAt: number;
  updatedAt: number;
};

export type TaskRunMock = {
  id: number;
  jobId: string;
  triggerType: string;
  triggerLabel: string;
  status: string;
  startedAt: number;
  finishedAt: number | null;
  durationMs: number | null;
  output: string;
  error: string | null;
  failureCode?: string;
};

export type CapacityMock = {
  settings: {
    mode: 'auto' | 'manual';
    maxConversations: number;
    maxInteractive: number;
    maxBackground: number;
    backgroundPerProvider: number;
    maxImages: number;
    maxConnections: number;
    memoryMib: number;
    queueRequests: number;
    queueMemoryMib: number;
    queueWaitSeconds: number;
    providerLimits: Record<string, number>;
  };
  revision: string;
  error: string | null;
  effective: {
    conversations: number; interactive: number; background: number; backgroundPerProvider: number;
    images: number; connections: number; memoryBytes: number; queueRequests: number;
    queueBytes: number; queueWaitSeconds: number; cpuPressure: boolean; memoryPressure: boolean;
  };
  resources: {
    totalBytes: number; availableBytes: number; processBytes: number; containerBytes: number | null;
    cpuPercent: number; cores: number; connectionCeiling: number;
  };
  usage: {
    conversations: number; interactive: number; background: number; images: number;
    connections: number; memoryBytes: number; queued: number; queueBytes: number;
    requests: number; imageRequests: number;
  };
  rejected: number;
};

export function defaultCapacity(): CapacityMock {
  return {
    settings: {
      mode: 'auto', maxConversations: 1024, maxInteractive: 64, maxBackground: 32,
      backgroundPerProvider: 8, maxImages: 16, maxConnections: 4096, memoryMib: 0,
      queueRequests: 2048, queueMemoryMib: 256, queueWaitSeconds: 10, providerLimits: {},
    },
    revision: 'a'.repeat(64),
    error: null,
    effective: {
      conversations: 512, interactive: 64, background: 32, backgroundPerProvider: 8,
      images: 16, connections: 4096, memoryBytes: 512 * 1024 * 1024, queueRequests: 2048,
      queueBytes: 256 * 1024 * 1024, queueWaitSeconds: 10, cpuPressure: false, memoryPressure: false,
    },
    resources: {
      totalBytes: 1024 * 1024 * 1024, availableBytes: 512 * 1024 * 1024, processBytes: 0,
      containerBytes: null, cpuPercent: 0, cores: 4, connectionCeiling: 32768,
    },
    usage: {
      conversations: 0, interactive: 0, background: 0, images: 0, connections: 0,
      memoryBytes: 0, queued: 0, queueBytes: 0, requests: 3, imageRequests: 0,
    },
    rejected: 0,
  };
}

export type PluginMockState = {
  runnerAttached: boolean;
  runtimeAuthorized: boolean;
  hostAvailable: boolean;
  sources: SourceMock[];
  installs: InstallMock[];
  accounts: ProviderAccountMock[];
  checkins: CheckinMock[];
  preAccounts: PreAccountMock[];
  catalogs: Record<string, CatalogMock>;
  locks: LockRecord[];
  taskPlugins: TaskPluginMock[];
  taskJobs: TaskJobMock[];
  taskRuns: Record<string, TaskRunMock[]>;
  taskNextId: number;
  capacity: CapacityMock;
  routeNetwork: { route_version: number; runner_ready: boolean; channels: Json[]; models: Json[] } | null;
  routeHistories: Record<string, Json>;
  taskGrants: { grants: Record<string, boolean>; grantedTasks: string[] } | null;
  magpieCatalog: MagpieCatalogMock | null;
  nextSerial: number;
};

export type MagpieCatalogMock = {
  schema: 1;
  source: string;
  fetched_at_utc_ms: number;
  updated_at: string | null;
  last_synced_at: string | null;
  policy_revision: number;
  counts: { total: number; official: number; recommended: number; community: number; installable: number };
  runtime: { available: boolean; reason: string; message?: string };
  refreshing?: boolean;
  entries: Array<{
    id: string;
    name: string;
    label: string;
    version: string | null;
    providers: string[];
    source: string;
    selector: string | null;
    publisher: 'official' | 'recommended' | 'third-party';
    tier: 'official' | 'recommended' | 'community';
    kind: string;
    installable: boolean;
    unavailable_reason: string | null;
    repository: string | null;
    repository_url: string | null;
    stars: number;
    downloads: number;
    summary: { zh?: string; en?: string };
    icon_url: string | null;
    blocked_reason: string | null;
    aigx_install_supported: boolean;
  }>;
};

export function emptyMagpieCatalog(): MagpieCatalogMock {
  return {
    schema: 1,
    source: 'magpie-community',
    fetched_at_utc_ms: 1700000000000,
    updated_at: null,
    last_synced_at: null,
    policy_revision: 1,
    counts: { total: 0, official: 0, recommended: 0, community: 0, installable: 0 },
    runtime: { available: false, reason: 'script_host_unavailable', message: 'script host disabled' },
    refreshing: false,
    entries: [],
  };
}

export const INSTANCE_ID = '00000000-0000-4000-8000-000000000099';

export function emptyPluginState(): PluginMockState {
  return {
    runnerAttached: false,
    runtimeAuthorized: false,
    hostAvailable: true,
    sources: [],
    installs: [],
    accounts: [],
    checkins: [],
    preAccounts: [],
    catalogs: {},
    locks: [],
    taskPlugins: [],
    taskJobs: [],
    taskRuns: {},
    taskNextId: 1,
    capacity: defaultCapacity(),
    routeNetwork: null,
    routeHistories: {},
    taskGrants: null,
    magpieCatalog: null,
    nextSerial: 1,
  };
}

function serializeSerial(serial: number): string {
  return serial.toString(16).padStart(12, '0');
}

function newUuid(state: PluginMockState): string {
  const serial = state.nextSerial++;
  return `00000000-0000-4000-8000-${serializeSerial(serial)}`;
}

function send(route: Route, status: number, body: unknown) {
  return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

function ok(route: Route, data: unknown) {
  return send(route, 200, { success: true, data });
}

function fail(route: Route, status: number, message = 'request failed') {
  return send(route, status, { success: false, error: message });
}

async function bodyJson(route: Route): Promise<Json> {
  const raw = route.request().postData();
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Json : {};
  } catch {
    return {};
  }
}

function defaultCatalog(account: PreAccountMock): CatalogMock {
  return {
    account_id: account.id,
    account_revision: account.revision,
    instance_id: account.instance_id,
    source_lock: account.source_lock,
    catalog_revision: 0,
    model_ids: [],
    origin: 'manual_staging',
    state: 'not_staged',
    approved_model_ids: [],
    approved_aliases: [],
    sync_state: 'manual',
    sync_error: null,
    route_preflight: [],
    publication_blockers: [],
    published: false,
    customer_visible: false,
    route_eligible: false,
    route_version: 0,
    published_models: [],
  };
}

export function catalogFor(state: PluginMockState, account: PreAccountMock): CatalogMock {
  const existing = state.catalogs[account.id];
  if (existing) return existing;
  const created = defaultCatalog(account);
  state.catalogs[account.id] = created;
  return created;
}

function multipartFile(raw: Buffer, name: string): Buffer {
  const marker = Buffer.from(`name="${name}"`);
  const markerAt = raw.indexOf(marker);
  if (markerAt < 0) return Buffer.alloc(0);
  const headerEnd = raw.indexOf('\r\n\r\n', markerAt);
  if (headerEnd < 0) return Buffer.alloc(0);
  const start = headerEnd + 4;
  const nextBoundary = raw.indexOf('\r\n--', start);
  const end = nextBoundary < 0 ? raw.length : nextBoundary;
  return raw.subarray(start, end);
}

function sourceLockFromRequest(route: Route, raw: Buffer): LockRecord {
  const headers = route.request().headers();
  const archive = multipartFile(raw, 'package');
  return {
    id: headers['x-plugin-id'] ?? 'fixture-plugin',
    version: headers['x-plugin-version'] ?? '1.0.0',
    target: 'wasm32-unknown-unknown',
    catalog_sha256: headers['x-plugin-catalog-sha256'] ?? 'a'.repeat(64),
    archive_sha256: createHash('sha256').update(archive).digest('hex'),
    archive_bytes: archive.length,
  };
}

function catalogResponse(catalog: CatalogMock): Json {
  return { catalog };
}

function installPayload(install: InstallMock): Json {
  return {
    mode: 'plugin_install_lifecycle',
    runner_attached: false,
    runtime_authorized: false,
    install,
  };
}

function accountView(account: ProviderAccountMock): Json {
  return { ...account };
}

export async function installPluginMock(page: Page, state: PluginMockState): Promise<void> {
  await page.route('**/api/plugin-task-grants', async route => {
    if (route.request().method() !== 'GET') return fail(route, 405, 'method not allowed');
    const grants = state.taskGrants ?? { grants: {}, grantedTasks: [] };
    return ok(route, { grants: grants.grants, grantedTasks: grants.grantedTasks });
  });
  await page.route('**/api/plugins/**', async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const method = request.method();

    /* ── 喜鹊（Magpie）插件目录 ── */
    if (path === '/api/plugins/magpie/catalog') {
      if (method === 'GET') return ok(route, state.magpieCatalog ?? emptyMagpieCatalog());
      return fail(route, 405, 'method not allowed');
    }
    if (path === '/api/plugins/magpie/catalog/refresh' && method === 'POST') {
      return ok(route, state.magpieCatalog ?? emptyMagpieCatalog());
    }

    /* ── 离线来源证据 ── */
    if (path === '/api/plugins/package/source-match' && method === 'POST') {
      const raw = request.postDataBuffer() ?? Buffer.alloc(0);
      const matched = sourceLockFromRequest(route, raw);
      return ok(route, {
        mode: 'offline_catalog_consistency',
        publisher_signature: 'not_checked',
        runtime_compatibility: 'not_checked',
        authorization: 'not_granted',
        matched,
      });
    }
    if (path === '/api/plugins/package/source-locks' && method === 'POST') {
      const raw = request.postDataBuffer() ?? Buffer.alloc(0);
      const lock = sourceLockFromRequest(route, raw);
      if (!state.locks.some(item => item.id === lock.id && item.version === lock.version)) {
        state.locks.push(lock);
      }
      return ok(route, {
        mode: 'offline_source_evidence',
        publisher_signature: 'not_checked',
        runtime_compatibility: 'not_checked',
        authorization: 'not_granted',
        lock,
      });
    }
    if (path === '/api/plugins/package/source-locks' && method === 'GET') {
      return ok(route, { mode: 'offline_source_evidence', locks: state.locks });
    }

    /* ── 运行容量（GET/PATCH，修订号 CAS） ── */
    if (path === '/api/plugins/capacity') {
      if (method === 'GET') return ok(route, state.capacity);
      if (method === 'PATCH') {
        const body = await bodyJson(route);
        if (body.revision !== state.capacity.revision) return fail(route, 409, 'revision conflict');
        if (body.settings === null || typeof body.settings !== 'object' || Array.isArray(body.settings)) {
          return fail(route, 400, 'invalid capacity settings');
        }
        const nextSettings = { ...state.capacity.settings, ...(body.settings as Record<string, unknown>) };
        state.capacity = {
          ...state.capacity,
          settings: nextSettings as CapacityMock['settings'],
          revision: 'b'.repeat(64),
        };
        return ok(route, state.capacity);
      }
    }

    /* ── Wave 1 A2A 插件扩展只读端点桩（避免未挂载桩时产生 404 控制台报错） ── */
    if (path === '/api/plugins/sources/meta' && method === 'GET') {
      return ok(route, { sources: {} });
    }
    if (path === '/api/plugins/startup' && method === 'GET') {
      return ok(route, { items: [] });
    }
    if (path === '/api/plugins/providers-state' && method === 'GET') {
      return ok(route, { providers: {} });
    }
    if (path === '/api/plugins/missing' && method === 'GET') {
      return ok(route, { items: [], totalAccounts: 0 });
    }
    if (path === '/api/plugins/settings' && method === 'GET') {
      return ok(route, {
        checkMode: 'follow',
        autoCheck: true,
        interval: 60,
        channelMode: 'follow',
        stable: true,
        beta: false,
        autoUpdate: false,
        proxyMode: 'system',
        proxyId: '',
      });
    }
    if (path === '/api/plugins/diagnostics' && method === 'GET') {
      return ok(route, {
        pluginsDir: '',
        target: 'wasm32-unknown-unknown',
        protocol: '1',
        host: { running: false, ready: false, runnerCount: 0, activeRunners: 0, lastError: null },
        runtime: { supported: false, host: 'none', reason: 'no_bun_host' },
      });
    }

    /* ── 插件中心：源与目录 ── */
    if (path === '/api/plugins/sources/refresh' && method === 'POST') {
      // 逐源刷新：每个源修订 +1，逐源返回真实结果（无源时空表）。
      const results = state.sources.map(source => {
        source.revision += 1;
        if (source.snapshot) source.snapshot = { ...source.snapshot, revision: source.snapshot.revision + 1, source_revision: source.revision };
        return { id: source.id, ok: true, revision: source.revision, snapshot_revision: source.snapshot?.revision ?? null };
      });
      return ok(route, {
        mode: 'plugin_source_catalog_snapshot',
        install_approved: false,
        runtime_authorized: false,
        refreshed: results.length,
        failed: 0,
        results,
      });
    }
    if (path === '/api/plugins/sources' && method === 'GET') {
      return ok(route, {
        mode: 'plugin_source_configuration',
        install_approved: false,
        runtime_authorized: false,
        sources: state.sources,
      });
    }
    const sourceMatch = path.match(/^\/api\/plugins\/sources\/([^/]+)(?:\/(refresh|verify))?$/);
    if (sourceMatch) {
      const sourceId = decodeURIComponent(sourceMatch[1]);
      const suffix = sourceMatch[2];
      const body = await bodyJson(route);
      if (method === 'PUT' && !suffix) {
        const url = typeof body.url === 'string' ? body.url : '';
        if (!url.startsWith('https://')) return fail(route, 400, 'HTTPS source required');
        const existing = state.sources.find(item => item.id === sourceId);
        let source: SourceMock;
        if (existing) {
          existing.url = url;
          existing.revision += 1;
          source = existing;
        } else {
          source = { id: sourceId, url, revision: 1, trusted_keys: [], snapshot: null };
          state.sources.push(source);
        }
        return ok(route, {
          mode: 'plugin_source_configuration', install_approved: false, runtime_authorized: false, source,
        });
      }
      const source = state.sources.find(item => item.id === sourceId);
      if (!source) return fail(route, 404, 'source not found');
      if (method === 'POST' && suffix === 'refresh') {
        source.snapshot = {
          revision: (source.snapshot?.revision ?? 0) + 1,
          source_revision: source.revision,
          catalog_sha256: createHash('sha256').update(`${sourceId}:${source.revision}`).digest('hex'),
          fetched_at_utc_ms: 1766000000000,
          schema_version: 2,
          entries: [{
            id: 'agent2api-wasm-atomcode', name: 'AtomCode', category: 'agent', enabled: true,
            prerelease: false, target: 'wasm32-unknown-unknown',
            asset_url: 'https://plugins.example.test/atomcode.zip',
            size: 123, sha256: 'b'.repeat(64), signature: { state: 'absent' },
          }],
          omitted_entries: 0,
        };
        return ok(route, {
          mode: 'plugin_source_catalog_snapshot', install_approved: false, runtime_authorized: false, source,
        });
      }
      if (method === 'POST' && suffix === 'verify') {
        const pluginId = typeof body.plugin_id === 'string' ? body.plugin_id : '';
        const version = typeof body.version === 'string' ? body.version : '';
        if (!source.snapshot) return fail(route, 409, 'snapshot missing');
        const preview = {
          source_id: source.id, plugin_id: pluginId, version,
          preview_revision: 1, source_revision: source.revision, snapshot_revision: source.snapshot.revision,
          catalog_sha256: source.snapshot.catalog_sha256, package_kind: 'provider_wasm', category: 'agent',
          target: 'wasm32-unknown-unknown', archive_sha256: 'b'.repeat(64), archive_bytes: 123,
          declared_sha256: 'b'.repeat(64), declared_bytes: 123, module_sha256: 'c'.repeat(64), module_bytes: 42,
          digest_state: 'matched', module_digest_state: 'matched_catalog', signature_state: 'unsigned',
          signature_detail: 'unsigned publisher package', verification_state: 'unsigned',
          permissions: {
            requires: [], origins: ['https://api.example.test'], helpers: [], domains: [], notify: false,
            captcha: false, roots: {}, additional_fields: [], uninspected_permission_fields: 0,
          },
          permissions_digest: 'd'.repeat(64), layout_findings: [], verified_at_utc_ms: 1766000000000,
        };
        return ok(route, {
          mode: 'package_verification_preview', install_approved: false, runtime_authorized: false, preview,
        });
      }
    }

    /* ── 插件中心：安装生命周期 ── */
    if (path === '/api/plugins/installs' && method === 'GET') {
      return ok(route, {
        mode: 'plugin_install_state',
        runner_attached: state.runnerAttached,
        runtime_authorized: state.runtimeAuthorized,
        installs: state.installs,
      });
    }
    if (path === '/api/plugins/installs/audit' && method === 'GET') {
      return ok(route, { mode: 'plugin_center_audit', events: [] });
    }
    if (path === '/api/plugins/route-network' && method === 'GET') {
      return ok(route, {
        network: state.routeNetwork ?? {
          route_version: 0,
          runner_ready: state.runnerAttached && state.runtimeAuthorized,
          channels: [],
          models: [],
        },
      });
    }
    const routeHistoryMatch = path.match(/^\/api\/plugins\/route-channels\/([^/]+)\/history$/);
    if (routeHistoryMatch && method === 'GET') {
      const channelId = decodeURIComponent(routeHistoryMatch[1]);
      const history = state.routeHistories[channelId];
      if (!history) return fail(route, 404, 'route history not found');
      return ok(route, { history });
    }
    const impactMatch = path.match(/^\/api\/plugins\/installs\/([^/]+)\/impact$/);
    if (impactMatch && method === 'GET') {
      const pluginId = decodeURIComponent(impactMatch[1]);
      const bound = state.accounts.filter(account => account.provider === pluginId);
      const aliases = new Set<string>();
      const routes = new Map<string, { channel_id: string; name: string; accounts: Set<string> }>();
      const models = Array.isArray(state.routeNetwork?.models) ? state.routeNetwork.models as Json[] : [];
      for (const model of models) {
        const publicModel = typeof model.public_model === 'string' ? model.public_model : '';
        const candidates = Array.isArray(model.candidates) ? model.candidates as Json[] : [];
        for (const candidate of candidates) {
          if (candidate.plugin_id !== pluginId) continue;
          if (publicModel) aliases.add(publicModel);
          const channelId = typeof candidate.channel_id === 'string' ? candidate.channel_id : '';
          const channelName = typeof candidate.channel_name === 'string' ? candidate.channel_name : '';
          const accountId = typeof candidate.account_id === 'string' ? candidate.account_id : '';
          if (!channelId || !channelName) continue;
          const entry = routes.get(channelId) ?? { channel_id: channelId, name: channelName, accounts: new Set<string>() };
          if (accountId) entry.accounts.add(accountId);
          routes.set(channelId, entry);
        }
      }
      return ok(route, {
        plugin_id: pluginId,
        accounts: {
          total: bound.length,
          eligible: bound.filter(account => account.dispatch.eligible).length,
          ids: bound.map(account => account.id),
        },
        public_aliases: [...aliases].sort(),
        routes: [...routes.values()]
          .sort((left, right) => left.channel_id.localeCompare(right.channel_id))
          .map(item => ({ channel_id: item.channel_id, name: item.name, account_count: item.accounts.size })),
      });
    }
    const installMatch = path.match(/^\/api\/plugins\/installs\/([^/]+)\/(approve|enable|disable|upgrade|rollback|uninstall)$/);
    if (installMatch && method === 'POST') {
      const pluginId = decodeURIComponent(installMatch[1]);
      const action = installMatch[2];
      const body = await bodyJson(route);
      const versionName = typeof body.version === 'string' ? body.version : '';
      let install = state.installs.find(item => item.plugin_id === pluginId);
      if (action === 'approve') {
        if (install && install.state !== 'uninstalled') return fail(route, 409, 'already approved');
        const version = versionName || '0.1.0-beta.2';
        const next: InstallMock = {
          plugin_id: pluginId, revision: 1, state: 'approved', active_version: null,
          versions: {
            [version]: {
              version, package_kind: 'provider_wasm', category: 'agent',
              verification_state: 'unsigned', signature_state: 'unsigned',
              archive_sha256: 'b'.repeat(64), installed: true,
            },
          },
        };
        if (install) Object.assign(install, next); else state.installs.push(next);
        install = install ?? next;
        return ok(route, {
          mode: 'plugin_install_approval', install_approved: true, enabled: false,
          runner_attached: false, runtime_authorized: false, install,
        });
      }
      if (!install) return fail(route, 404, 'install not found');
      if (typeof body.expected_revision === 'number' && body.expected_revision !== install.revision) {
        return fail(route, 409, 'revision conflict');
      }
      if (action === 'enable') {
        if (!install.versions[versionName]) return fail(route, 409, 'version not installed');
        install.state = 'enabled';
        install.active_version = versionName;
        install.versions[versionName].installed = true;
        install.versions[versionName].installed_at_utc_ms = 1766000000000;
        install.revision += 1;
        return ok(route, installPayload(install));
      }
      if (action === 'upgrade') {
        if (!versionName) return fail(route, 400, 'version required');
        install.versions[versionName] = install.versions[versionName] ?? {
          version: versionName, package_kind: 'provider_wasm', category: 'agent',
          verification_state: 'unsigned', signature_state: 'unsigned',
          archive_sha256: 'e'.repeat(64), installed: true,
        };
        install.versions[versionName].installed = true;
        install.versions[versionName].installed_at_utc_ms = 1766000000000;
        install.state = 'enabled';
        install.active_version = versionName;
        install.revision += 1;
        return ok(route, installPayload(install));
      }
      if (action === 'rollback') {
        if (!install.versions[versionName] || install.active_version === versionName) {
          return fail(route, 409, 'invalid rollback target');
        }
        install.active_version = versionName;
        install.revision += 1;
        return ok(route, installPayload(install));
      }
      if (action === 'disable') {
        install.state = 'disabled';
        install.revision += 1;
        return ok(route, installPayload(install));
      }
      if (action === 'uninstall') {
        install.state = 'uninstalled';
        install.active_version = null;
        install.versions = {};
        install.revision += 1;
        return ok(route, installPayload(install));
      }
    }

    /* ── 供应渠道账号 ── */
    if (path === '/api/plugins/provider-accounts') {
      if (method === 'GET') return ok(route, { mode: 'provider_accounts', accounts: state.accounts });
      if (method === 'POST') {
        const body = await bodyJson(route);
        const lock = state.locks[0] ?? null;
        const account: ProviderAccountMock = {
          id: newUuid(state),
          tenant_id: typeof body.tenant_id === 'string' ? body.tenant_id : 'tenant-a',
          channel_id: typeof body.channel_id === 'string' ? body.channel_id : 'ch-plugin-1',
          provider: typeof body.provider === 'string' && body.provider ? body.provider : 'agent2api-wasm-atomcode',
          status: 'pending_login', revision: 1, generation: 1,
          credential: { present: false, version: null, updated_at_ms: null, expires_at_ms: null },
          dispatch: { eligible: false, reason: 'login_pending' },
          source_lock: lock,
          login_session: null,
        };
        state.accounts.push(account);
        return ok(route, { account: accountView(account) });
      }
    }
    const accountMatch = path.match(/^\/api\/plugins\/provider-accounts\/([^/]+)(?:\/(login|renew|revoke|disable|enable))?$/);
    if (accountMatch) {
      const accountId = decodeURIComponent(accountMatch[1]);
      const action = accountMatch[2];
      const account = state.accounts.find(item => item.id === accountId);
      if (!account) return fail(route, 404, 'account not found');
      if (method === 'GET' && !action) return ok(route, { account: accountView(account) });
      const body = await bodyJson(route);
      if (typeof body.expected_revision === 'number' && body.expected_revision !== account.revision) {
        return fail(route, 409, 'revision conflict');
      }
      if (method === 'DELETE' && !action) {
        const index = state.accounts.findIndex(item => item.id === accountId);
        if (index >= 0) state.accounts.splice(index, 1);
        return ok(route, { removed: true, account: accountView(account) });
      }
      if (action === 'login' || action === 'renew') {
        account.status = 'active';
        account.credential = {
          present: true, version: (account.credential.version ?? 0) + 1,
          updated_at_ms: 1766000000000, expires_at_ms: 1766086400000,
        };
        account.dispatch = { eligible: true, reason: 'eligible' };
        account.revision += 1;
        return ok(route, { account: accountView(account), session: null });
      }
      if (action === 'revoke') {
        account.status = 'revoked';
        account.dispatch = { eligible: false, reason: 'account_revoked' };
        account.credential = { present: false, version: null, updated_at_ms: null, expires_at_ms: null };
        account.revision += 1;
        for (const catalog of Object.values(state.catalogs)) {
          if (catalog.state !== 'not_staged') {
            catalog.route_preflight = catalog.route_preflight.map(row => ({
              ...row, route_eligible: false, reason: 'account_revoked',
            }));
            catalog.route_eligible = false;
            catalog.published = false;
            catalog.customer_visible = false;
            catalog.publication_blockers = ['account_binding_missing'];
          }
        }
        return ok(route, { account: accountView(account) });
      }
      if (action === 'disable' || action === 'enable') {
        const disabled = action === 'disable';
        account.status = disabled ? 'disabled' : 'active';
        account.dispatch = disabled
          ? { eligible: false, reason: 'account_disabled' }
          : { eligible: account.credential.present, reason: account.credential.present ? 'eligible' : 'credential_missing' };
        account.revision += 1;
        return ok(route, { account: accountView(account) });
      }
    }

    /* ── 上游签到 ── */
    if (path === '/api/plugins/checkins' && method === 'GET') {
      return ok(route, {
        mode: 'admin_upstream_checkin',
        customer_checkin_separate: true,
        auto_checkin_default: false,
        host_available: state.hostAvailable,
        accounts: state.checkins,
      });
    }
    const checkinMatch = path.match(/^\/api\/plugins\/checkins\/accounts\/([^/]+)(?:\/(run|verify|capability|schedule|history))?$/);
    if (checkinMatch) {
      const accountId = decodeURIComponent(checkinMatch[1]);
      const action = checkinMatch[2];
      const row = state.checkins.find(item => item.account_id === accountId);
      if (!row) return fail(route, 404, 'checkin account not found');
      if (method === 'GET' && !action) return ok(route, { account: row, history: [] });
      if (method === 'GET' && action === 'history') return ok(route, { events: [], account: row });
      const body = await bodyJson(route);
      if (action === 'run') {
        if (!state.hostAvailable) {
          return ok(route, {
            account_id: row.account_id, outcome: 'runtime_unavailable', checked_in: false,
            reason: 'runner_unavailable', capability: row.capability, plan: row.plan, occurrence: row.latest,
          });
        }
        row.capability = { ...row.capability, state: 'supported', reason: 'declared_checkin', method: 'manual' };
        row.latest = {
          occurrence_day: '2026-12-18', due_utc_ms: 1766000000000, trigger: 'manual', status: 'confirmed',
          claimed_utc_ms: 1766000000000, started_utc_ms: 1766000000001, finished_utc_ms: 1766000000002,
          verification: { outcome: 'checked_in', at_utc_ms: 1766000000003 },
        };
        row.history_count += 1;
        return ok(route, {
          account_id: row.account_id, outcome: 'confirmed', checked_in: true, reason: null,
          capability: row.capability, plan: row.plan, occurrence: row.latest,
        });
      }
      if (action === 'verify') {
        return ok(route, {
          account_id: row.account_id, outcome: 'verified', verification: 'checked_in', checked_in: false,
          reason: null, capability: row.capability, plan: row.plan, occurrence: row.latest,
        });
      }
      if (action === 'capability') {
        const nextState = typeof body.state === 'string' ? body.state : row.capability.state;
        row.capability = {
          ...row.capability,
          state: nextState === 'supported' || nextState === 'unsupported' ? nextState : 'unknown',
          reason: typeof body.reason === 'string' ? body.reason : row.capability.reason,
        };
        return ok(route, { account: row });
      }
      if (action === 'schedule') {
        row.plan = {
          ...row.plan,
          cron: typeof body.cron === 'string' ? body.cron : row.plan.cron,
          timezone: typeof body.timezone === 'string' ? body.timezone : row.plan.timezone,
          auto_enabled: body.auto_enabled === true,
          exists: true,
          revision: row.plan.revision + 1,
          updated_utc_ms: 1766000000000,
        };
        return ok(route, { account: row });
      }
    }

    /* ── 账号模型目录投影（/model-manage?tab=review）──
       这里是 mock 的固定空投影：真实投影由组 2 的 /api/plugins/account-catalog 提供。 */
    if (path === '/api/plugins/account-catalog' && method === 'GET') {
      return ok(route, { route_version: 0, runner_ready: false, accounts: [], aliases: [] });
    }

    /* ── 账号预登记与模型草稿/审核/发布 ── */
    if (path === '/api/plugins/accounts/pre-enrollments') {
      if (method === 'GET') return ok(route, { accounts: state.preAccounts });
      if (method === 'POST') {
        const body = await bodyJson(route);
        const lock = body as unknown as LockRecord;
        if (!lock || typeof lock.id !== 'string' || typeof lock.version !== 'string' ||
            typeof lock.catalog_sha256 !== 'string' || typeof lock.archive_sha256 !== 'string' ||
            typeof lock.archive_bytes !== 'number') {
          return fail(route, 400, 'invalid source lock');
        }
        const account: PreAccountMock = {
          id: newUuid(state), instance_id: INSTANCE_ID, revision: 1, status: 'pre_enrolled',
          runtime_authorized: false, source_lock: lock,
        };
        state.preAccounts.push(account);
        state.checkins.push({
          account_id: account.id, plugin_id: lock.id, plugin_version: lock.version,
          package_digest: lock.archive_sha256, account_revision: 1, account_active: true,
          capability: { state: 'unknown', reason: 'unconfirmed', method: null, declared: null },
          plan: { cron: '0 8 * * *', timezone: 'Asia/Shanghai', auto_enabled: false, revision: 0, exists: false, updated_utc_ms: null },
          latest: null, history_count: 0,
        });
        return ok(route, { account });
      }
    }
    const preMatch = path.match(/^\/api\/plugins\/accounts\/pre-enrollments\/([^/]+)(?:\/(catalog(?:\/sync)?|revoke))?$/);
    if (preMatch) {
      const accountId = decodeURIComponent(preMatch[1]);
      const suffix = preMatch[2];
      const account = state.preAccounts.find(item => item.id === accountId);
      if (!account) return fail(route, 404, 'pre-enrollment not found');
      if (method === 'POST' && suffix === 'revoke') {
        account.revision = 2;
        account.status = 'revoked';
        return ok(route, { account });
      }
      if (suffix && suffix.startsWith('catalog')) {
        const catalog = catalogFor(state, account);
        catalog.account_revision = account.revision;
        catalog.source_lock = account.source_lock;
        if (method === 'GET') return ok(route, catalogResponse(catalog));
        if (method === 'POST' && suffix === 'catalog/sync') {
          const body = await bodyJson(route);
          const keys = Object.keys(body).sort().join(',');
          if (keys !== 'expected_account_revision,expected_catalog_revision' ||
              typeof body.expected_account_revision !== 'number' ||
              typeof body.expected_catalog_revision !== 'number') {
            return fail(route, 400, 'invalid sync input');
          }
          if (body.expected_account_revision !== account.revision) {
            return fail(route, 409, 'account revision conflict');
          }
          if (body.expected_catalog_revision !== catalog.catalog_revision) {
            return fail(route, 409, 'catalog revision conflict');
          }
          // The server derives plugin identity from the immutable source lock
          // and runs models.list itself; the browser never supplies outcomes.
          const syncedModels = account.source_lock.id === 'agent2api-wasm-atomcode'
            ? ['claude-3-5-sonnet'] : null;
          catalog.catalog_revision += 1;
          catalog.origin = 'plugin_sync';
          if (syncedModels) {
            catalog.model_ids = syncedModels;
            catalog.state = 'draft';
            catalog.sync_state = 'fresh';
            catalog.sync_error = null;
            catalog.approved_model_ids = [];
            catalog.approved_aliases = [];
            catalog.route_preflight = catalog.model_ids.map(id => ({
              model_id: id, route_eligible: false, reason: 'model_not_approved',
            }));
            catalog.publication_blockers = catalog.model_ids.length > 0 ? ['model_not_approved'] : ['not_staged'];
          } else {
            catalog.sync_state = 'stale';
            catalog.sync_error = 'account_unavailable';
            if (catalog.state === 'approved') {
              catalog.route_preflight = catalog.model_ids.map(id => ({
                model_id: id, route_eligible: false, reason: 'publication_blocked',
              }));
              catalog.publication_blockers = ['catalog_stale'];
            } else {
              catalog.state = 'draft';
              catalog.approved_model_ids = [];
              catalog.approved_aliases = [];
              catalog.route_preflight = catalog.model_ids.map(id => ({
                model_id: id, route_eligible: false, reason: 'model_not_approved',
              }));
              catalog.publication_blockers = catalog.model_ids.length > 0 ? ['model_not_approved'] : ['not_staged'];
            }
          }
          catalog.published = false;
          catalog.customer_visible = false;
          catalog.route_eligible = false;
          catalog.published_models = [];
          return ok(route, catalogResponse(catalog));
        }
        if (method === 'PUT') {
          const body = await bodyJson(route);
          const revision = typeof body.expected_catalog_revision === 'number' ? body.expected_catalog_revision : catalog.catalog_revision;
          if (revision !== catalog.catalog_revision) return fail(route, 409, 'catalog revision conflict');
          const action = typeof body.action === 'string' ? body.action : '';
          if (action === 'approve') {
            const ids = Array.isArray(body.model_ids) ? body.model_ids.filter((id): id is string => typeof id === 'string') : [];
            if (ids.length === 0 || !ids.every(id => catalog.model_ids.includes(id))) return fail(route, 400, 'invalid approve input');
            const aliases = Array.isArray(body.aliases)
              ? (body.aliases as unknown[]).map(item => {
                const row = item !== null && typeof item === 'object' ? item as Json : {};
                return { alias: typeof row.alias === 'string' ? row.alias : '', model_id: typeof row.model_id === 'string' ? row.model_id : '' };
              })
              : [];
            if (aliases.length === 0 || aliases.some(item => !item.alias || !ids.includes(item.model_id))) {
              return fail(route, 400, 'invalid aliases');
            }
            catalog.catalog_revision += 1;
            catalog.state = 'approved';
            catalog.approved_model_ids = ids;
            catalog.approved_aliases = aliases;
            catalog.published = false;
            catalog.customer_visible = false;
            catalog.route_eligible = false;
            catalog.route_preflight = catalog.model_ids.map(id => ({
              model_id: id, route_eligible: false, reason: 'not_published',
            }));
            catalog.publication_blockers = [];
            catalog.sync_state = catalog.sync_state === 'fresh' ? 'fresh' : 'manual';
            return ok(route, catalogResponse(catalog));
          }
          if (action === 'publish') {
            if (catalog.state !== 'approved' || catalog.published) return fail(route, 409, 'not publishable');
            catalog.catalog_revision += 1;
            catalog.published = true;
            catalog.route_eligible = true;
            catalog.route_version += 1;
            catalog.customer_visible = catalog.approved_aliases.length > 0;
            catalog.published_models = catalog.approved_aliases.map(binding => ({
              public_model: binding.alias, model_id: binding.model_id, account_id: account.id,
            }));
            catalog.route_preflight = catalog.model_ids.map(id => ({
              model_id: id,
              route_eligible: catalog.approved_model_ids.includes(id),
              reason: catalog.approved_model_ids.includes(id) ? 'eligible' : 'model_not_approved',
            }));
            catalog.publication_blockers = [];
            return ok(route, catalogResponse(catalog));
          }
          if (action === 'unpublish') {
            catalog.catalog_revision += 1;
            catalog.published = false;
            catalog.customer_visible = false;
            catalog.route_eligible = false;
            catalog.published_models = [];
            catalog.route_preflight = catalog.model_ids.map(id => ({
              model_id: id, route_eligible: false, reason: 'not_published',
            }));
            return ok(route, catalogResponse(catalog));
          }
          if (action === 'revoke') {
            catalog.catalog_revision += 1;
            catalog.state = 'revoked';
            catalog.approved_model_ids = [];
            catalog.approved_aliases = [];
            catalog.published = false;
            catalog.customer_visible = false;
            catalog.route_eligible = false;
            catalog.published_models = [];
            catalog.route_preflight = catalog.model_ids.map(id => ({
              model_id: id, route_eligible: false, reason: 'review_revoked',
            }));
            return ok(route, catalogResponse(catalog));
          }
          // 既有手工暂存契约（main 前端保存草稿）
          const ids = Array.isArray(body.model_ids) ? body.model_ids.filter((id): id is string => typeof id === 'string') : [];
          catalog.catalog_revision += 1;
          catalog.model_ids = ids;
          catalog.origin = 'manual_staging';
          catalog.state = ids.length > 0 ? 'draft' : 'not_staged';
          catalog.sync_state = 'manual';
          catalog.sync_error = null;
          catalog.approved_model_ids = [];
          catalog.approved_aliases = [];
          catalog.published = false;
          catalog.customer_visible = false;
          catalog.route_eligible = false;
          catalog.published_models = [];
          catalog.route_preflight = ids.map(id => ({ model_id: id, route_eligible: false, reason: 'model_not_approved' }));
          catalog.publication_blockers = ids.length > 0 ? ['model_not_approved'] : [];
          return ok(route, catalogResponse(catalog));
        }
      }
    }

    return fail(route, 404, 'mock endpoint not implemented');
  });

  /* 定时任务插件 / 任务实例（A2A v3.7.4 路径 `/api/task-plugins*`、`/api/task-jobs*`）。 */
  const taskPluginFieldsOf = (pluginId: string): Json[] => {
    const plugin = state.taskPlugins.find(item => item.id === pluginId);
    return Array.isArray(plugin?.fields) ? plugin.fields : [];
  };
  const applyTaskValues = (
    pluginId: string,
    values: unknown,
    savedSecrets: Record<string, boolean>,
    clearSecrets: unknown,
  ): { values: Record<string, unknown>; savedSecrets: Record<string, boolean> } => {
    const secretKeys = new Set(taskPluginFieldsOf(pluginId)
      .filter(item => item && typeof item === 'object' && ((item as Json).secret === true || (item as Json).type === 'password'))
      .map(item => String((item as Json).key)));
    const plain: Record<string, unknown> = {};
    const saved = { ...savedSecrets };
    if (Array.isArray(clearSecrets)) {
      for (const key of clearSecrets) if (typeof key === 'string') delete saved[key];
    }
    if (values !== null && typeof values === 'object' && !Array.isArray(values)) {
      for (const [key, value] of Object.entries(values as Record<string, unknown>)) {
        if (secretKeys.has(key)) {
          if (typeof value === 'string' && value.length > 0) saved[key] = true;
          continue;
        }
        plain[key] = value;
      }
    }
    return { values: plain, savedSecrets: saved };
  };
  const baseTaskOutcome = (overrides: Json = {}): Json => ({
    success: true, uncertain: false, durationMs: 5, output: '', error: null, message: null, level: null,
    qrText: null, qrImageDataUrl: null, imageDataUrl: null, statusPatch: null, patchForm: null,
    storageUpdated: false, ...overrides,
  });
  await page.route(/\/api\/task-/, async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const method = request.method();
    if (path === '/api/task-plugins' && method === 'GET') {
      return ok(route, {
        mode: 'scheduled_task_plugins',
        customer_checkin_separate: true,
        proxy_supported: false,
        plugins: state.taskPlugins,
      });
    }
    if (path === '/api/task-jobs' && method === 'GET') {
      return ok(route, { jobs: state.taskJobs, proxy_supported: false });
    }
    if (path === '/api/task-jobs' && method === 'POST') {
      const body = await bodyJson(route);
      const now = Date.now();
      const pluginId = typeof body.pluginId === 'string' ? body.pluginId : '';
      const applied = applyTaskValues(pluginId, body.values, {}, body.clearSecrets);
      const job: TaskJobMock = {
        id: `job-${state.taskNextId++}`,
        pluginId,
        name: typeof body.name === 'string' ? body.name : '',
        cronExpression: typeof body.cronExpression === 'string' ? body.cronExpression : '',
        timezone: typeof body.timezone === 'string' ? body.timezone : 'Asia/Shanghai',
        timeoutSeconds: typeof body.timeoutSeconds === 'number' ? body.timeoutSeconds : 30,
        enabled: body.enabled !== false,
        values: applied.values,
        savedSecrets: applied.savedSecrets,
        statusSummary: {},
        nextRunAt: null,
        lastRunAt: null,
        lastStatus: null,
        lastDurationMs: null,
        lastError: null,
        createdAt: now,
        updatedAt: now,
      };
      state.taskJobs.push(job);
      return ok(route, { job });
    }
    if (path === '/api/task-jobs/cron-preview' && method === 'POST') {
      return ok(route, { valid: true, nextRunAt: Date.now() + 3600_000, nextRuns: [Date.now() + 3600_000] });
    }
    if (path === '/api/task-jobs/validate-cron' && method === 'POST') {
      return ok(route, { nextRuns: [Date.now() + 3600_000] });
    }
    const runsMatch = path.match(/^\/api\/task-jobs\/([^/]+)\/runs$/);
    if (runsMatch) {
      const jobId = decodeURIComponent(runsMatch[1]);
      if (method === 'GET') return ok(route, { runs: state.taskRuns[jobId] ?? [] });
      if (method === 'DELETE') {
        state.taskRuns[jobId] = [];
        return ok(route, { cleared: true });
      }
    }
    const actionMatch = path.match(/^\/api\/task-jobs\/([^/]+)\/(run|stop|action|duplicate)$/);
    if (actionMatch && method === 'POST') {
      const jobId = decodeURIComponent(actionMatch[1]);
      const action = actionMatch[2];
      const job = state.taskJobs.find(item => item.id === jobId);
      if (!job) return fail(route, 404, 'task job not found');
      if (action === 'run') {
        const now = Date.now();
        const run: TaskRunMock = {
          id: (state.taskNextId++), jobId, triggerType: 'manual', triggerLabel: '手动',
          status: 'success', startedAt: now, finishedAt: now + 5, durationMs: 5, output: 'ok', error: null,
        };
        state.taskRuns[jobId] = [run, ...(state.taskRuns[jobId] ?? [])];
        job.lastStatus = 'success';
        job.lastRunAt = now;
        job.updatedAt += 1;
        return ok(route, { outcome: baseTaskOutcome(), job });
      }
      if (action === 'action') {
        const body = await bodyJson(route);
        const actionId = typeof body.actionId === 'string' ? body.actionId : '';
        const plugin = state.taskPlugins.find(item => item.id === job.pluginId);
        const declared = Array.isArray(plugin?.actions) ? plugin.actions : [];
        const def = declared.find(item => item !== null && typeof item === 'object' && (item as Json).id === actionId);
        if (!actionId || !def) return fail(route, 400, `插件未声明动作：${actionId}`);
        const outcome = baseTaskOutcome({ message: '按钮操作完成' });
        if (actionId === 'refresh-qr') {
          outcome.message = '扫码完成';
          outcome.qrText = 'otpauth://fixture';
          outcome.qrImageDataUrl = 'data:image/svg+xml;base64,PHN2Zy8+';
          outcome.statusPatch = { last_checkin: '已登录' };
          job.statusSummary = { ...job.statusSummary, last_checkin: '已登录' };
        }
        if (actionId === 'patch-note') outcome.patchForm = { note: 'patched' };
        job.updatedAt += 1;
        return ok(route, { outcome, job });
      }
      if (action === 'duplicate') {
        const copy: TaskJobMock = {
          ...job, id: `job-${state.taskNextId++}`, enabled: false, nextRunAt: null,
          savedSecrets: {}, statusSummary: {}, lastRunAt: null, lastStatus: null,
          lastDurationMs: null, lastError: null, createdAt: Date.now(), updatedAt: Date.now(),
        };
        state.taskJobs.push(copy);
        return ok(route, { job: copy });
      }
      if (action === 'stop') return ok(route, { stopped: true });
    }
    const jobMatch = path.match(/^\/api\/task-jobs\/([^/]+)$/);
    if (jobMatch) {
      const jobId = decodeURIComponent(jobMatch[1]);
      const index = state.taskJobs.findIndex(item => item.id === jobId);
      if (index < 0) return fail(route, 404, 'task job not found');
      const job = state.taskJobs[index];
      if (method === 'DELETE') {
        state.taskJobs.splice(index, 1);
        delete state.taskRuns[jobId];
        return ok(route, { deleted: jobId });
      }
      if (method === 'PATCH' || method === 'POST') {
        const body = await bodyJson(route);
        if (typeof body.enabled === 'boolean') job.enabled = body.enabled;
        job.nextRunAt = job.enabled ? Date.now() + 3600_000 : null;
        job.updatedAt += 1;
        return ok(route, { job });
      }
      if (method === 'PUT') {
        const body = await bodyJson(route);
        job.name = typeof body.name === 'string' ? body.name : job.name;
        job.cronExpression = typeof body.cronExpression === 'string' ? body.cronExpression : job.cronExpression;
        job.timezone = typeof body.timezone === 'string' ? body.timezone : job.timezone;
        job.timeoutSeconds = typeof body.timeoutSeconds === 'number' ? body.timeoutSeconds : job.timeoutSeconds;
        job.enabled = body.enabled !== false;
        const applied = applyTaskValues(job.pluginId, body.values, job.savedSecrets, body.clearSecrets);
        job.values = applied.values;
        job.savedSecrets = applied.savedSecrets;
        job.nextRunAt = job.enabled ? Date.now() + 3600_000 : null;
        job.updatedAt = Date.now();
        return ok(route, { job });
      }
    }
    return fail(route, 404, 'mock endpoint not implemented');
  });
}
