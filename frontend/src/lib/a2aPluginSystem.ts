/**
 * A2A v3.7.4 全插件系统兼容总览的纯数据层。
 *
 * 口径（与 docs/PLUGIN-A2A-V374-FULL-GAP-MATRIX.md 对齐）：
 * - 所有插件实例、来源、目录、安装、账号、模型、签到、路由数据只来自后端实时
 *   响应；这里不硬编码任何包 ID、版本、默认源或签名。
 * - 四态：通过 / 不适用 / 未验证 / 阻塞。没有真实运行/健康证据接口时永远不产出
 *   「通过」；目录声明、预览、合成样本、单测与静态检查都不会被提升为通过。
 * - 固定的只有 A2A v3.7.4 契约级插件族、缺口矩阵文档快照（实现状态），它们不是
 *   包名白名单，也不会进入任何运行时判断。
 */
import type { TFunction } from 'i18next';

/* ─────────────────────────── 通用解析小件 ─────────────────────────── */

function obj(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function str(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function strList(value: unknown, limit: number): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string').slice(0, limit);
}

/* ─────────────────────────── 来源 / 目录 / 发现 ─────────────────────────── */

export type CatalogReleaseView = {
  version: string;
  enabled: boolean;
  prerelease: boolean;
  target: string;
  sha256: string;
  signatureState: string;
};

export type CatalogEntryView = {
  id: string;
  name: string | null;
  category: string;
  enabled: boolean;
  releases: CatalogReleaseView[];
};

export type DiscoveryPackageView = {
  id: string;
  name: string;
  family: string;
  enabled: boolean;
  requireSigned: boolean | null;
  status: string;
  releases: number;
};

export type UpstreamDiscoveryView = {
  feedKind: string;
  reportedRevision: number | null;
  packages: DiscoveryPackageView[];
};

export type SnapshotView = {
  revision: number;
  sourceRevision: number;
  catalogSha256: string;
  fetchedAtUtcMs: number;
  schemaVersion: number;
  entries: CatalogEntryView[];
  omittedEntries: number;
  upstreamDiscovery: UpstreamDiscoveryView | null;
  officialTaskTransport: boolean;
};

export type SourceView = {
  id: string;
  url: string;
  revision: number;
  trustedKeys: number;
  signatureFormat: string;
  snapshot: SnapshotView | null;
};

export type SourcesData = {
  installApproved: boolean;
  runtimeAuthorized: boolean;
  sources: SourceView[];
};

const MAX_SOURCES = 64;
const MAX_ENTRIES = 4096;
const MAX_RELEASES = 64;
const MAX_PACKAGES = 4096;

export function parseUpstreamDiscovery(raw: unknown): UpstreamDiscoveryView | null | undefined {
  if (raw === undefined || raw === null) return null;
  const row = obj(raw);
  if (!row || typeof row.feed_kind !== 'string' || !Array.isArray(row.packages)) return undefined;
  if (row.packages.length > MAX_PACKAGES) return undefined;
  const packages: DiscoveryPackageView[] = [];
  for (const item of row.packages) {
    const pkg = obj(item);
    if (!pkg || typeof pkg.id !== 'string' || typeof pkg.name !== 'string'
      || typeof pkg.family !== 'string' || typeof pkg.status !== 'string') return undefined;
    packages.push({
      id: pkg.id,
      name: pkg.name,
      family: pkg.family,
      enabled: pkg.enabled === true,
      requireSigned: typeof pkg.require_signed === 'boolean' ? pkg.require_signed : null,
      status: pkg.status,
      releases: Array.isArray(pkg.releases) ? pkg.releases.length : 0,
    });
  }
  return {
    feedKind: row.feed_kind,
    reportedRevision: num(row.reported_revision),
    packages,
  };
}

export function parsePluginSources(data: Record<string, unknown>): SourcesData | null {
  if (!Array.isArray(data.sources) || data.sources.length > MAX_SOURCES) return null;
  const sources: SourceView[] = [];
  for (const item of data.sources) {
    const row = obj(item);
    if (!row || typeof row.id !== 'string' || typeof row.url !== 'string') return null;
    const revision = num(row.revision);
    if (revision === null) return null;
    let snapshot: SnapshotView | null = null;
    if (row.snapshot !== null && row.snapshot !== undefined) {
      const snap = obj(row.snapshot);
      if (!snap || !Array.isArray(snap.entries) || snap.entries.length > MAX_ENTRIES) return null;
      const snapRevision = num(snap.revision);
      if (snapRevision === null) return null;
      const entries: CatalogEntryView[] = [];
      for (const entryRaw of snap.entries) {
        const entry = obj(entryRaw);
        if (!entry || typeof entry.id !== 'string' || typeof entry.category !== 'string') return null;
        const releases: CatalogReleaseView[] = [];
        if (Array.isArray(entry.releases)) {
          for (const releaseRaw of entry.releases.slice(0, MAX_RELEASES)) {
            const release = obj(releaseRaw);
            if (!release || typeof release.version !== 'string') continue;
            const signature = obj(release.signature);
            releases.push({
              version: release.version,
              enabled: release.enabled === true,
              prerelease: release.prerelease === true,
              target: str(release.target) ?? '',
              sha256: str(release.sha256) ?? '',
              signatureState: signature && typeof signature.state === 'string' ? signature.state : 'absent',
            });
          }
        }
        entries.push({
          id: entry.id,
          name: str(entry.name),
          category: entry.category,
          enabled: entry.enabled === true,
          releases,
        });
      }
      const discovery = parseUpstreamDiscovery(snap.upstream_discovery);
      if (discovery === undefined) return null;
      snapshot = {
        revision: snapRevision,
        sourceRevision: num(snap.source_revision) ?? 0,
        catalogSha256: str(snap.catalog_sha256) ?? '',
        fetchedAtUtcMs: num(snap.fetched_at_utc_ms) ?? 0,
        schemaVersion: num(snap.schema_version) ?? 1,
        entries,
        omittedEntries: num(snap.omitted_entries) ?? 0,
        upstreamDiscovery: discovery,
        officialTaskTransport: snap.official_task_transport === true,
      };
    }
    sources.push({
      id: row.id,
      url: row.url,
      revision,
      trustedKeys: Array.isArray(row.trusted_keys) ? row.trusted_keys.length : 0,
      signatureFormat: str(row.signature_format) ?? 'detached_zip_sha256',
      snapshot,
    });
  }
  return {
    installApproved: data.install_approved === true,
    runtimeAuthorized: data.runtime_authorized === true,
    sources,
  };
}

/* ─────────────────────────── 安装与生命周期 ─────────────────────────── */

export type PermissionsView = {
  requires: string[];
  origins: string[];
  helpers: string[];
  memoryMib: number | null;
  concurrency: number | null;
};

export type VersionView = {
  version: string;
  packageKind: string;
  category: string;
  verificationState: string;
  signatureState: string;
  installed: boolean;
  approved: boolean;
  approvalRevision: number | null;
  archiveSha256: string;
  permissions: PermissionsView | null;
};

export type InstallView = {
  pluginId: string;
  revision: number;
  state: string;
  activeVersion: string | null;
  versions: VersionView[];
};

export type InstallsData = {
  runnerAttached: boolean;
  runtimeAuthorized: boolean;
  installs: InstallView[];
};

function parsePermissions(raw: unknown): PermissionsView | null {
  const row = obj(raw);
  if (!row) return null;
  return {
    requires: strList(row.requires, 128),
    origins: strList(row.origins, 128),
    helpers: strList(row.helpers, 128),
    memoryMib: num(row.memory_mib),
    concurrency: num(row.concurrency),
  };
}

export function parseInstalls(data: Record<string, unknown>): InstallsData | null {
  if (!Array.isArray(data.installs) || data.installs.length > 128) return null;
  const installs: InstallView[] = [];
  for (const item of data.installs) {
    const row = obj(item);
    if (!row || typeof row.plugin_id !== 'string' || typeof row.state !== 'string') return null;
    if (row.versions !== undefined && row.versions !== null && obj(row.versions) === undefined) return null;
    const versionsObj = obj(row.versions) ?? {};
    const versions: VersionView[] = [];
    for (const [versionKey, value] of Object.entries(versionsObj).slice(0, 32)) {
      const record = obj(value);
      if (!record) continue;
      const approval = obj(record.approval);
      versions.push({
        version: str(record.version) ?? versionKey,
        packageKind: str(record.package_kind) ?? '',
        category: str(record.category) ?? '',
        verificationState: str(record.verification_state) ?? '',
        signatureState: str(record.signature_state) ?? '',
        installed: record.installed === true,
        approved: approval !== undefined,
        approvalRevision: approval ? num(approval.revision) : null,
        archiveSha256: str(record.archive_sha256) ?? '',
        permissions: parsePermissions(record.permissions),
      });
    }
    installs.push({
      pluginId: row.plugin_id,
      revision: num(row.revision) ?? 0,
      state: row.state,
      activeVersion: str(row.active_version),
      versions,
    });
  }
  return {
    runnerAttached: data.runner_attached === true,
    runtimeAuthorized: data.runtime_authorized === true,
    installs,
  };
}

/* ─────────────────────────── 账号 / 预登记 ─────────────────────────── */

export type ProviderAccountView = {
  id: string;
  tenantId: string;
  channelId: string;
  provider: string;
  status: string;
  revision: number;
  credential: { present: boolean; expiresAtMs: number | null } | null;
  dispatch: { eligible: boolean; reason: string } | null;
  loginSession: { kind: string; phase: string } | null;
};

export function parseProviderAccounts(data: Record<string, unknown>): ProviderAccountView[] | null {
  if (!Array.isArray(data.accounts) || data.accounts.length > 128) return null;
  const rows: ProviderAccountView[] = [];
  for (const item of data.accounts) {
    const row = obj(item);
    if (!row || typeof row.id !== 'string' || typeof row.status !== 'string') return null;
    const credential = obj(row.credential);
    const dispatch = obj(row.dispatch);
    const session = obj(row.login_session);
    rows.push({
      id: row.id,
      tenantId: str(row.tenant_id) ?? '',
      channelId: str(row.channel_id) ?? '',
      provider: str(row.provider) ?? '',
      status: row.status,
      revision: num(row.revision) ?? 0,
      credential: credential ? {
        present: credential.present === true,
        expiresAtMs: num(credential.expires_at_ms),
      } : null,
      dispatch: dispatch && typeof dispatch.reason === 'string' ? {
        eligible: dispatch.eligible === true,
        reason: dispatch.reason,
      } : null,
      loginSession: session && typeof session.kind === 'string' && typeof session.phase === 'string'
        ? { kind: session.kind, phase: session.phase }
        : null,
    });
  }
  return rows;
}

export type PreEnrollView = {
  id: string;
  status: string;
  revision: number;
  packageId: string;
  version: string;
  archiveSha256: string;
};

export function parsePreEnrollments(data: Record<string, unknown>): PreEnrollView[] | null {
  if (!Array.isArray(data.accounts) || data.accounts.length > 128) return null;
  const rows: PreEnrollView[] = [];
  for (const item of data.accounts) {
    const row = obj(item);
    if (!row || typeof row.id !== 'string' || typeof row.status !== 'string') return null;
    const lock = obj(row.source_lock);
    rows.push({
      id: row.id,
      status: row.status,
      revision: num(row.revision) ?? 1,
      packageId: lock ? str(lock.id) ?? '' : '',
      version: lock ? str(lock.version) ?? '' : '',
      archiveSha256: lock ? str(lock.archive_sha256) ?? '' : '',
    });
  }
  return rows;
}

/* ─────────────────────────── 模型目录 ─────────────────────────── */

export type PreflightView = { modelId: string; routeEligible: boolean; reason: string };

export type CatalogView = {
  catalogRevision: number;
  modelIds: string[];
  state: string;
  syncState: string | null;
  syncError: string | null;
  approvedModelIds: number;
  approvedAliases: number;
  blockers: string[];
  preflight: PreflightView[];
  published: boolean;
  customerVisible: boolean;
  routeEligible: boolean;
  publishedModels: string[];
  routeVersion: number | null;
};

export function parseCatalog(data: Record<string, unknown>): CatalogView | null {
  const row = obj(data.catalog);
  if (!row || !Array.isArray(row.model_ids) || row.model_ids.length > 1024) return null;
  if (!row.model_ids.every(item => typeof item === 'string')) return null;
  const modelIds = row.model_ids as string[];
  const preflight: PreflightView[] = [];
  if (Array.isArray(row.route_preflight) && row.route_preflight.length <= 1024) {
    for (const item of row.route_preflight) {
      const entry = obj(item);
      if (!entry || typeof entry.model_id !== 'string' || typeof entry.route_eligible !== 'boolean'
        || typeof entry.reason !== 'string') return null;
      preflight.push({ modelId: entry.model_id, routeEligible: entry.route_eligible, reason: entry.reason });
    }
  }
  const publishedModels: string[] = [];
  if (Array.isArray(row.published_models)) {
    for (const item of row.published_models.slice(0, 64)) {
      if (typeof item === 'string') publishedModels.push(item);
      else {
        const model = obj(item);
        const name = model ? str(model.public_model) : null;
        if (name) publishedModels.push(name);
      }
    }
  }
  return {
    catalogRevision: num(row.catalog_revision) ?? 0,
    modelIds,
    state: typeof row.state === 'string' ? row.state : modelIds.length === 0 ? 'not_staged' : 'draft',
    syncState: typeof row.sync_state === 'string' ? row.sync_state : null,
    syncError: typeof row.sync_error === 'string' ? row.sync_error : null,
    approvedModelIds: Array.isArray(row.approved_model_ids) ? row.approved_model_ids.length : 0,
    approvedAliases: Array.isArray(row.approved_aliases) ? row.approved_aliases.length : 0,
    blockers: strList(row.publication_blockers, 64),
    preflight,
    published: row.published === true,
    customerVisible: row.customer_visible === true,
    routeEligible: row.route_eligible === true,
    publishedModels,
    routeVersion: num(row.route_version),
  };
}

/* ─────────────────────────── 签到 / 任务 ─────────────────────────── */

export type CheckinAccountView = {
  accountId: string;
  pluginId: string;
  pluginVersion: string;
  accountActive: boolean;
  capability: { state: string; reason: string; method: string | null } | null;
  plan: { cron: string; timezone: string; autoEnabled: boolean; exists: boolean } | null;
  latest: { day: string; status: string; verification: string | null } | null;
  historyCount: number;
};

export type CheckinsData = {
  accounts: CheckinAccountView[];
  hostAvailable: boolean | null;
  autoDefault: boolean | null;
  customerSeparate: boolean | null;
};

export function parseCheckins(data: Record<string, unknown>): CheckinsData | null {
  if (!Array.isArray(data.accounts) || data.accounts.length > 128) return null;
  const accounts: CheckinAccountView[] = [];
  for (const item of data.accounts) {
    const row = obj(item);
    if (!row || typeof row.account_id !== 'string') return null;
    const capability = obj(row.capability);
    const plan = obj(row.plan);
    const latest = row.latest === null || row.latest === undefined ? null : obj(row.latest);
    const verification = latest ? obj(latest.verification) : undefined;
    accounts.push({
      accountId: row.account_id,
      pluginId: str(row.plugin_id) ?? '',
      pluginVersion: str(row.plugin_version) ?? '',
      accountActive: row.account_active === true,
      capability: capability && typeof capability.state === 'string' ? {
        state: capability.state,
        reason: str(capability.reason) ?? '',
        method: str(capability.method),
      } : null,
      plan: plan ? {
        cron: str(plan.cron) ?? '',
        timezone: str(plan.timezone) ?? '',
        autoEnabled: plan.auto_enabled === true,
        exists: plan.exists === true,
      } : null,
      latest: latest && typeof latest.status === 'string' ? {
        day: str(latest.occurrence_day) ?? '',
        status: latest.status,
        verification: verification && typeof verification.outcome === 'string' ? verification.outcome : null,
      } : null,
      historyCount: num(row.history_count) ?? 0,
    });
  }
  return {
    accounts,
    hostAvailable: typeof data.host_available === 'boolean' ? data.host_available : null,
    autoDefault: typeof data.auto_checkin_default === 'boolean' ? data.auto_checkin_default : null,
    customerSeparate: typeof data.customer_checkin_separate === 'boolean' ? data.customer_checkin_separate : null,
  };
}

export type TaskGrantsView = {
  grantedTasks: string[];
  grants: Record<string, boolean>;
};

export function parseTaskGrants(data: Record<string, unknown>): TaskGrantsView | null {
  if (!Array.isArray(data.grantedTasks) || data.grantedTasks.length > 1024) return null;
  const granted = data.grantedTasks.filter((item): item is string => typeof item === 'string');
  const grants: Record<string, boolean> = {};
  const rawGrants = obj(data.grants);
  if (rawGrants) {
    for (const [key, value] of Object.entries(rawGrants).slice(0, 1024)) {
      if (typeof value === 'boolean') grants[key] = value;
    }
  }
  return { grantedTasks: granted, grants };
}

/* ─────────────────────────── 路由网络 / 历史 / 回滚 ─────────────────────────── */

export type RouteChannelAccountView = {
  accountId: string;
  role: string;
  priority: number;
  weight: number;
  available: boolean;
  accountStatus: string;
  reason: string | null;
};

export type RouteChannelView = {
  channelId: string;
  name: string;
  mode: string;
  revision: number;
  accounts: RouteChannelAccountView[];
};

export type RouteCandidateView = {
  publicModel: string;
  modelId: string;
  accountId: string;
  pluginId: string;
  pluginVersion: string;
  target: string;
  catalogRevision: number;
  routeVersion: number;
  channelId: string | null;
  channelName: string | null;
  mode: string | null;
  role: string | null;
  priority: number | null;
  weight: number | null;
  eligible: boolean;
  reason: string;
};

export type RouteModelView = {
  publicModel: string;
  candidates: RouteCandidateView[];
};

export type RouteNetworkView = {
  routeVersion: number;
  runnerReady: boolean;
  channels: RouteChannelView[];
  models: RouteModelView[];
};

export function parseRouteNetwork(data: Record<string, unknown>): RouteNetworkView | null {
  const network = obj(data.network);
  if (!network || !Array.isArray(network.channels) || !Array.isArray(network.models)) return null;
  if (network.channels.length > 64 || network.models.length > 512) return null;
  const channels: RouteChannelView[] = [];
  for (const item of network.channels) {
    const row = obj(item);
    if (!row || typeof row.channel_id !== 'string' || !Array.isArray(row.accounts)) return null;
    const accounts: RouteChannelAccountView[] = [];
    for (const accountRaw of row.accounts.slice(0, 64)) {
      const account = obj(accountRaw);
      if (!account || typeof account.account_id !== 'string' || typeof account.role !== 'string') return null;
      accounts.push({
        accountId: account.account_id,
        role: account.role,
        priority: num(account.priority) ?? 0,
        weight: num(account.weight) ?? 0,
        available: account.available === true,
        accountStatus: str(account.account_status) ?? '',
        reason: str(account.reason),
      });
    }
    channels.push({
      channelId: row.channel_id,
      name: str(row.name) ?? '',
      mode: str(row.mode) ?? '',
      revision: num(row.revision) ?? 0,
      accounts,
    });
  }
  const models: RouteModelView[] = [];
  for (const item of network.models) {
    const row = obj(item);
    if (!row || typeof row.public_model !== 'string' || !Array.isArray(row.candidates)) return null;
    const candidates: RouteCandidateView[] = [];
    for (const candidateRaw of row.candidates.slice(0, 64)) {
      const candidate = obj(candidateRaw);
      if (!candidate || typeof candidate.model_id !== 'string' || typeof candidate.account_id !== 'string'
        || typeof candidate.eligible !== 'boolean' || typeof candidate.reason !== 'string') return null;
      candidates.push({
        publicModel: str(candidate.public_model) ?? row.public_model,
        modelId: candidate.model_id,
        accountId: candidate.account_id,
        pluginId: str(candidate.plugin_id) ?? '',
        pluginVersion: str(candidate.plugin_version) ?? '',
        target: str(candidate.target) ?? '',
        catalogRevision: num(candidate.catalog_revision) ?? 0,
        routeVersion: num(candidate.route_version) ?? 0,
        channelId: str(candidate.channel_id),
        channelName: str(candidate.channel_name),
        mode: str(candidate.mode),
        role: str(candidate.role),
        priority: num(candidate.priority),
        weight: num(candidate.weight),
        eligible: candidate.eligible,
        reason: candidate.reason,
      });
    }
    models.push({ publicModel: row.public_model, candidates });
  }
  return {
    routeVersion: num(network.route_version) ?? 0,
    runnerReady: network.runner_ready === true,
    channels,
    models,
  };
}

export type RouteHistoryView = {
  channelId: string;
  currentRevision: number;
  routeVersion: number;
  retention: number;
  revisions: Array<{ revision: number; name: string; mode: string; accountCount: number }>;
};

export function parseRouteHistory(data: Record<string, unknown>): RouteHistoryView | null {
  const history = obj(data.history);
  if (!history || typeof history.channel_id !== 'string' || !Array.isArray(history.revisions)) return null;
  const revisions: RouteHistoryView['revisions'] = [];
  for (const item of history.revisions.slice(0, 32)) {
    const row = obj(item);
    if (!row || num(row.revision) === null) continue;
    revisions.push({
      revision: num(row.revision) ?? 0,
      name: str(row.name) ?? '',
      mode: str(row.mode) ?? '',
      accountCount: Array.isArray(row.accounts) ? row.accounts.length : 0,
    });
  }
  return {
    channelId: history.channel_id,
    currentRevision: num(history.current_revision) ?? 0,
    routeVersion: num(history.route_version) ?? 0,
    retention: num(history.retention) ?? 0,
    revisions,
  };
}

/* ─────────────────────────── 来源固定记录 ─────────────────────────── */

export type SourceLockView = { id: string; version: string; archiveSha256: string; archiveBytes: number | null };

export function parseSourceLocks(data: Record<string, unknown>): SourceLockView[] | null {
  if (!Array.isArray(data.locks) || data.locks.length > 256) return null;
  const locks: SourceLockView[] = [];
  for (const item of data.locks) {
    const row = obj(item);
    if (!row || typeof row.id !== 'string') return null;
    locks.push({
      id: row.id,
      version: str(row.version) ?? '',
      archiveSha256: str(row.archive_sha256) ?? '',
      archiveBytes: num(row.archive_bytes),
    });
  }
  return locks;
}

/* ─────────────────────────── 插件族阶段矩阵 ─────────────────────────── */

export type FamilyKey = 'agent_wasm' | 'web_wasm' | 'quickjs_task' | 'local_collector' | 'script_provider' | 'magpie_non_provider';
export type FamilyVerdict = 'passed' | 'not_applicable' | 'unverified' | 'blocked';

export const A2A_FAMILY_DEFS: ReadonlyArray<{
  key: FamilyKey;
  labelKey: string;
  category: string | null;
}> = [
  { key: 'agent_wasm', labelKey: 'Agent 提供商 WASM', category: 'agent' },
  { key: 'web_wasm', labelKey: 'Web 提供商 WASM', category: 'web' },
  { key: 'quickjs_task', labelKey: 'QuickJS 定时任务', category: 'scheduled_task' },
  { key: 'local_collector', labelKey: '本机用量采集', category: 'local_collector' },
  { key: 'script_provider', labelKey: '脚本 provider（Magpie/OpenCode/Pi）', category: null },
  { key: 'magpie_non_provider', labelKey: 'Magpie 非 provider 扩展', category: null },
];

/** 后端 category / 上游 family 字符串到契约族的映射；未知值返回 null，不猜测。 */
export function normalizeFamilyCategory(raw: string | null | undefined): FamilyKey | null {
  if (!raw) return null;
  const value = raw.trim().toLowerCase();
  if (value === 'agent' || value === 'provider' || value === 'agent_wasm') return 'agent_wasm';
  if (value === 'web' || value === 'web_wasm') return 'web_wasm';
  if (value === 'scheduled_task' || value === 'scheduled-task' || value === 'task' || value === 'quickjs_task') {
    return 'quickjs_task';
  }
  if (value === 'local_collector' || value === 'local-collector' || value === 'collector') return 'local_collector';
  if (value === 'script_provider' || value === 'provider_script' || value === 'magpie_provider') return 'script_provider';
  return null;
}

export type FamilyCounts = {
  catalogEntries: number;
  catalogReleases: number;
  discoveryPackages: number;
  verified: number;
  unsigned: number;
  signatureInvalid: number;
  digestOrLayoutInvalid: number;
  verificationNotChecked: number;
  installs: number;
  approvals: number;
  installed: number;
  enabled: number;
  approvedState: number;
  disabled: number;
  uninstalled: number;
  multiVersionInstalls: number;
  maxVersions: number;
};

export type FamilyRow = {
  key: FamilyKey;
  labelKey: string;
  counts: FamilyCounts;
  verdict: FamilyVerdict;
  reasonKey: string;
};

function emptyCounts(): FamilyCounts {
  return {
    catalogEntries: 0,
    catalogReleases: 0,
    discoveryPackages: 0,
    verified: 0,
    unsigned: 0,
    signatureInvalid: 0,
    digestOrLayoutInvalid: 0,
    verificationNotChecked: 0,
    installs: 0,
    approvals: 0,
    installed: 0,
    enabled: 0,
    approvedState: 0,
    disabled: 0,
    uninstalled: 0,
    multiVersionInstalls: 0,
    maxVersions: 0,
  };
}

export function buildFamilyRows(input: {
  sources: SourcesData | null;
  installs: InstallsData | null;
}): FamilyRow[] {
  const { sources, installs } = input;
  const byKey = new Map<FamilyKey, FamilyCounts>(
    A2A_FAMILY_DEFS.map(def => [def.key, emptyCounts()]),
  );

  if (sources) {
    for (const source of sources.sources) {
      const snapshot = source.snapshot;
      if (!snapshot) continue;
      for (const entry of snapshot.entries) {
        const key = normalizeFamilyCategory(entry.category);
        if (!key) continue;
        const counts = byKey.get(key);
        if (!counts) continue;
        counts.catalogEntries += 1;
        counts.catalogReleases += entry.releases.length;
      }
      const discovery = snapshot.upstreamDiscovery;
      if (discovery) {
        for (const pkg of discovery.packages) {
          const key = normalizeFamilyCategory(pkg.family);
          if (!key) continue;
          const counts = byKey.get(key);
          if (!counts) continue;
          counts.discoveryPackages += 1;
        }
      }
    }
  }

  if (installs) {
    for (const install of installs.installs) {
      const mappedKeys = new Set<FamilyKey>();
      for (const version of install.versions) {
        const key = normalizeFamilyCategory(version.category);
        if (!key) continue;
        mappedKeys.add(key);
        const counts = byKey.get(key);
        if (!counts) continue;
        if (version.approved) counts.approvals += 1;
        if (version.installed) counts.installed += 1;
        switch (version.verificationState) {
          case 'verified': counts.verified += 1; break;
          case 'unsigned': counts.unsigned += 1; break;
          case 'signature_invalid': counts.signatureInvalid += 1; break;
          case 'digest_mismatch':
          case 'layout_rejected': counts.digestOrLayoutInvalid += 1; break;
          default: counts.verificationNotChecked += 1; break;
        }
      }
      const versionCount = install.versions.length;
      for (const key of mappedKeys) {
        const counts = byKey.get(key);
        if (!counts) continue;
        counts.installs += 1;
        if (install.state === 'enabled') counts.enabled += 1;
        if (install.state === 'approved') counts.approvedState += 1;
        if (install.state === 'disabled') counts.disabled += 1;
        if (install.state === 'uninstalled') counts.uninstalled += 1;
        if (versionCount > 1) counts.multiVersionInstalls += 1;
        counts.maxVersions = Math.max(counts.maxVersions, versionCount);
      }
    }
  }

  const sourcesReady = sources !== null;
  const installsReady = installs !== null;
  const runnerAttached = installs?.runnerAttached ?? false;
  const runtimeAuthorized = installs?.runtimeAuthorized ?? false;

  return A2A_FAMILY_DEFS.map(def => {
    const counts = byKey.get(def.key) ?? emptyCounts();
    const dataTotal = counts.catalogEntries + counts.discoveryPackages + counts.installs;
    let verdict: FamilyVerdict;
    let reasonKey: string;

    if (def.key === 'script_provider') {
      verdict = 'blocked';
      reasonKey = '脚本 provider 宿主尚未接入（无 Bun 宿主），目录未解析；不能视为可用';
    } else if (def.key === 'magpie_non_provider') {
      verdict = 'not_applicable';
      reasonKey = '上游 script host 只注册 provider，非 provider 扩展不加载';
    } else if (!sourcesReady && !installsReady) {
      verdict = 'blocked';
      reasonKey = '来源与安装状态接口不可用，无法核对';
    } else if (counts.enabled > 0 && installsReady && (!runnerAttached || !runtimeAuthorized)) {
      verdict = 'blocked';
      reasonKey = '存在已启用配置，但运行器未就绪（不参与路由）';
    } else if (dataTotal === 0) {
      verdict = 'unverified';
      reasonKey = '后端未返回该族的来源目录或安装记录';
    } else {
      verdict = 'unverified';
      reasonKey = '仅有配置、目录或安装证据；运行健康与真实账号/上游验收未完成';
    }
    return { key: def.key, labelKey: def.labelKey, counts, verdict, reasonKey };
  });
}

export type FamilySummary = {
  total: number;
  passed: number;
  notApplicable: number;
  unverified: number;
  blocked: number;
};

export function summarizeFamilyRows(rows: FamilyRow[]): FamilySummary {
  const summary: FamilySummary = { total: rows.length, passed: 0, notApplicable: 0, unverified: 0, blocked: 0 };
  for (const row of rows) {
    if (row.verdict === 'passed') summary.passed += 1;
    else if (row.verdict === 'not_applicable') summary.notApplicable += 1;
    else if (row.verdict === 'blocked') summary.blocked += 1;
    else summary.unverified += 1;
  }
  return summary;
}

export const FAMILY_VERDICT_LABEL_KEY: Record<FamilyVerdict, string> = {
  passed: '通过',
  not_applicable: '不适用',
  unverified: '未验证',
  blocked: '阻塞',
};

/* ─────────────────────────── 实时数据摘要（通用聚合） ─────────────────────────── */

export function countValues(values: Array<string | null | undefined>): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const value of values) {
    const key = value && value.length > 0 ? value : 'unknown';
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

export type RouteSummary = {
  modelCount: number;
  candidateCount: number;
  eligibleCount: number;
  excludedReasons: Record<string, number>;
  primaryCount: number;
  backupCount: number;
  availableChannelAccounts: number;
  unavailableChannelAccounts: number;
};

export function summarizeRouteNetwork(network: RouteNetworkView | null): RouteSummary {
  const summary: RouteSummary = {
    modelCount: 0,
    candidateCount: 0,
    eligibleCount: 0,
    excludedReasons: {},
    primaryCount: 0,
    backupCount: 0,
    availableChannelAccounts: 0,
    unavailableChannelAccounts: 0,
  };
  if (!network) return summary;
  summary.modelCount = network.models.length;
  for (const model of network.models) {
    for (const candidate of model.candidates) {
      summary.candidateCount += 1;
      if (candidate.eligible) summary.eligibleCount += 1;
      else summary.excludedReasons[candidate.reason] = (summary.excludedReasons[candidate.reason] ?? 0) + 1;
      if (candidate.role === 'primary') summary.primaryCount += 1;
      if (candidate.role === 'backup') summary.backupCount += 1;
    }
  }
  for (const channel of network.channels) {
    for (const account of channel.accounts) {
      if (account.available) summary.availableChannelAccounts += 1;
      else summary.unavailableChannelAccounts += 1;
    }
  }
  return summary;
}

export type PermissionAggregate = {
  distinctRequires: Array<{ name: string; count: number }>;
  distinctHelpers: Array<{ name: string; count: number }>;
  distinctOrigins: Array<{ name: string; count: number }>;
};

export function aggregatePermissions(installs: InstallsData | null): PermissionAggregate {
  const requires = new Map<string, number>();
  const helpers = new Map<string, number>();
  const origins = new Map<string, number>();
  const bump = (map: Map<string, number>, name: string) => map.set(name, (map.get(name) ?? 0) + 1);
  if (installs) {
    for (const install of installs.installs) {
      for (const version of install.versions) {
        const permissions = version.permissions;
        if (!permissions) continue;
        for (const name of permissions.requires) bump(requires, name);
        for (const name of permissions.helpers) bump(helpers, name);
        for (const name of permissions.origins) bump(origins, name);
      }
    }
  }
  const sorted = (map: Map<string, number>) => [...map.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  return {
    distinctRequires: sorted(requires),
    distinctHelpers: sorted(helpers),
    distinctOrigins: sorted(origins),
  };
}

/* ─────────────────────────── A2A v3.7.4 契约基线与缺口快照 ─────────────────────────── */

export const A2A_V374_BASELINE = {
  upstream: 'Agent2API v3.7.4',
  commit: 'ba2afa31f8b6f81df4b37682f774e7399563aa49',
  baselineDoc: 'docs/PLUGIN-A2A-V374-CATALOG-BASELINE.md',
  gapDoc: 'docs/PLUGIN-A2A-V374-FULL-GAP-MATRIX.md',
  snapshotDate: '2026-12-20',
} as const;

/** 缺口矩阵域级快照（与 docs/PLUGIN-A2A-V374-FULL-GAP-MATRIX.md §1 同步）。 */
export const A2A_V374_GAP_DOMAINS: ReadonlyArray<{
  id: string;
  labelKey: string;
  items: number;
  done: number;
  partial: number;
  missing: number;
  blocked: number;
}> = [
  { id: 'A', labelKey: '插件类型与运行宿主', items: 8, done: 2, partial: 4, missing: 0, blocked: 2 },
  { id: 'B', labelKey: '清单与加载契约', items: 15, done: 5, partial: 5, missing: 5, blocked: 0 },
  { id: 'C', labelKey: '宿主能力清单', items: 60, done: 22, partial: 10, missing: 26, blocked: 2 },
  { id: 'D', labelKey: '来源、目录、签名与信任分发', items: 20, done: 7, partial: 10, missing: 3, blocked: 0 },
  { id: 'E', labelKey: '生命周期、审批、升级回滚、卸载与审计', items: 12, done: 10, partial: 1, missing: 0, blocked: 1 },
  { id: 'F', labelKey: '账号登录、续期、撤销与凭据保管', items: 23, done: 12, partial: 3, missing: 6, blocked: 2 },
  { id: 'G', labelKey: '模型目录、别名、路由主备权重与热更新', items: 21, done: 14, partial: 4, missing: 2, blocked: 1 },
  { id: 'H', labelKey: '签到、任务、活动、奖励与日历', items: 17, done: 12, partial: 1, missing: 4, blocked: 0 },
  { id: 'I', labelKey: '隔离、取消、超时、崩溃与计费', items: 10, done: 8, partial: 2, missing: 0, blocked: 0 },
  { id: 'J', labelKey: '管理台与前端展示', items: 7, done: 4, partial: 3, missing: 0, blocked: 0 },
];

export const A2A_V374_GAP_TOTAL = {
  items: 193,
  done: 96,
  partial: 43,
  missing: 46,
  blocked: 8,
} as const;

export const A2A_V374_P0_GAPS: ReadonlyArray<{ key: string; labelKey: string }> = [
  { key: 'script-host', labelKey: '脚本 provider 宿主整体缺失（Magpie/OpenCode/Pi 无 Bun 宿主）' },
  { key: 'official-install', labelKey: '官方与社区目录已可发现并校验安装（未签名需显式确认）；内嵌签名未作为信任来源' },
  { key: 'host-capabilities', labelKey: '大量宿主能力仅策略接受无实现（websocket、managed login、desktop.launch 等）' },
  { key: 'tasks-collectors', labelKey: '任务与采集缺少生产调度/执行调用方' },
  { key: 'routing-storage', labelKey: '多实例插件元数据一致性未实现（当前仅单实例 SQLite/PostgreSQL）' },
  { key: 'real-acceptance', labelKey: '真实账号、真实上游与全量目录验收为 0' },
];

/* ─────────────────────────── 四态汇总（组件共享） ─────────────────────────── */

export const LIVE_VERDICT_TONE = {
  passed: 'success',
  not_applicable: 'neutral',
  unverified: 'warning',
  blocked: 'danger',
} as const satisfies Record<FamilyVerdict, 'success' | 'neutral' | 'warning' | 'danger'>;

export const LIVE_RESOURCE_STATE_TEXT: Record<'ready' | 'disabled' | 'not_integrated' | 'error', string> = {
  ready: '已读取',
  disabled: '当前部署未启用',
  not_integrated: '后端尚未接入（404）',
  error: '读取失败',
};

export function liveResourceStateLabel(
  state: 'ready' | 'disabled' | 'not_integrated' | 'error',
  t: TFunction,
): string {
  return t(LIVE_RESOURCE_STATE_TEXT[state]);
}
