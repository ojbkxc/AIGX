/**
 * 插件页骨架：把 AIGX 现有真实接口的返回，映射成 A2A v3.7.4 统一行模型。
 *
 * **纯函数、零副作用、不直接发请求**：调用方（pages/plugins 的主 hook）拿
 * `api/pluginCenter.ts` / `api/magpieCatalog.ts` 的解析结果喂进来。这样映射口径
 * 可以被单测固定，也不会把「取数」与「转换」耦合在一起。
 *
 * 口径约束（照 A2A plugins-rows.ts，但按 AIGX 能力裁剪）：
 * - AIGX 没有脚本安装宿主 → 不产生 `script-installed` 行；Magpie 目录只产生
 *   `magpie-catalog`（“可浏览”行），其安装/更新按钮一律由 UI 按宿主缺失禁用，
 *   绝不把“目录可安装”写成“已安装/可更新”。
 * - 已安装状态来自 `/api/plugins/installs` 的真实安装记录（`isInstalled` /
 *   `isUpdatable` 与 workspace/types 同口径）；无记录但有目录条目 → `false`；
 *   安装接口不可用 → `null`（未知），**不要把未知当成未安装**。
 * - 指标（stars/downloads）缺失保持 `null`（未知），不填 0。
 *
 * 归属：本文件由 fe-architect 建（#2 骨架）；plugins-page（#3）接手实现与扩充，
 * 但 `PluginRow` / `RowCounts` / `buildPluginRows` / `countRows` 这些导出签名
 * 不要删/改名（其他 pane 也依赖）。
 */
import type { PluginInstall, PluginSnapshot, PluginSource } from '../../api/pluginCenter';
import type { MagpieCatalogEntry } from '../../api/magpieCatalog';

/** 统一 bucket（照 A2A UnifiedBucket）。 */
export type PluginRowBucket =
  | 'community'
  | 'wasm-community'
  | 'custom-sources'
  | 'magpie-official'
  | 'magpie-recommended'
  | 'magpie-third-party';

/** 行种类（AIGX 实际只用这三类）。 */
export type PluginRowKind = 'native-installed' | 'native-catalog' | 'magpie-catalog';

/** 安装状态：true 已安装 / false 未安装 / null 未知（安装接口不可用）。 */
export type InstalledFlag = boolean | null;

/**
 * 插件家族（router 的 category）。原生行来自目录条目/上游发现的 family，
 * Magpie 行一律 `provider`（Magpie 目录只列 provider 包，kind 字段不保证）。
 */
export type PluginFamily = 'agent' | 'web' | 'provider' | 'scheduled_task' | 'local_collector';

/** 支持作者：白名单赞助平台的 https 链接（由服务端目录投影校验，最多 3 条）。 */
export type PluginFundingLink = { url: string; label: string; platform: string };

/** 统一行模型（字段尽量对齐 A2A UnifiedPluginRow，缺的字段用 null 表示“未知”）。 */
export type PluginRow = {
  kind: PluginRowKind;
  bucket: PluginRowBucket;
  /** 插件家族：providers rail 只收 agent/web/provider；installed/collectors/scheduled 用 family 分区。 */
  family: PluginFamily;
  /** 稳定唯一键（kind+source+id scoped）。 */
  key: string;
  /** 目录条目 id（原生行 = package id；Magpie 行 = entry.name）。详情链接的 entry 参数用这个，不是 key。 */
  entryId: string;
  /** Optional exact provider identifiers from parsed catalog metadata, never display labels or URLs. */
  providerIds?: readonly string[];
  /** Optional provider label pairs for multi-provider packs. */
  providers?: readonly { id: string; label: string }[];
  description?: string | null;
  repository?: string | null;
  homepage?: string | null;
  funding?: readonly PluginFundingLink[];
  notes?: string | null;
  releasePage?: string | null;
  prerelease?: boolean;
  origins?: readonly string[];
  requires?: readonly string[];
  domains?: readonly string[];
  installedAtMs?: number | null;
  installed: InstalledFlag;
  /** 真实安装生命周期状态（仅来自 installs 记录）。 */
  installState?: PluginInstall['state'];
  runtimeAuthorized?: boolean;
  runnerAttached?: boolean;
  activeVersion?: string | null;
  installRevision?: number;
  installedArchiveSha256?: string;
  updateCandidate?: PluginInstall['update'];
  updateNotes?: { version: string; notes?: string | null; page?: string | null };
  updatable: boolean;
  errored: boolean;
  name: string;
  version?: string;
  versions: readonly string[];
  stars: number | null;
  downloads: number | null;
  publishedAt: string | null;
  publishedAtMs: number;
  /** 搜索用：小写拼接文本。 */
  searchText: string;
  /** 来源展示名（生态/分级/自定义源名）。 */
  sourceName?: string;
  /** Catalog facts never grant permission to install or run a package. */
  magpie?: Pick<MagpieCatalogEntry, 'id' | 'selector' | 'kind' | 'installable' | 'unavailable_reason'>;
  /** 目录真实来源分级（Magpie 带 official/recommended/community；原生行缺省由 bucket 推导）。 */
  tier?: 'official' | 'recommended' | 'community';
  /** Magpie 的该值仅供官方/推荐筛选，不能当作本地安装包校验结果。 */
  trust?: 'verified' | 'unverified';
  /** 该行在 AIGX 中可否安装（Magpie 目录恒 false；原生目录看是否有可安装版本）。 */
  aigxInstallSupported: boolean;
  /** 禁用/不可用的可读原因（用于按钮禁用提示，不伪造可安装）。 */
  unavailableReason?: string;
  /** 后端 blocked_reason 原始码（如 script_host_unavailable）——次要诊断信息，不直接当主文案。 */
  blockedReasonCode?: string | null;
  /** 链回 AIGX 原有详情/管理页的路径（有则卡片提供“查看详情”）。 */
  detailPath?: string;
};

/** 计数：核心四态（照 A2A，但“已安装/可更新/异常”只算真实已安装行）。 */
export type RowCounts = {
  total: number;
  installed: number;
  updatable: number;
  error: number;
};

export function emptyRowCounts(): RowCounts {
  return { total: 0, installed: 0, updatable: 0, error: 0 };
}

/** 来源分级（UI 过滤维度；先由 bucket 推导，Magpie 行用目录真实 tier 覆盖）。 */
export type PluginTier = 'official' | 'recommended' | 'community';

/** 生态分段（UI 过滤维度）。 */
export type PluginEcosystem = 'a2a' | 'magpie' | 'custom';

/** 行 → 生态分段（与原 srcid 口径一致：原生 upstream_discovery = Agent2API，其余原生 = 自定义源）。 */
export function ecosystemOf(row: PluginRow): PluginEcosystem {
  if (row.kind === 'magpie-catalog') return 'magpie';
  return row.bucket === 'community' || row.bucket === 'wasm-community' ? 'a2a' : 'custom';
}

/** 行 → 来源分级（优先使用目录真实 tier，不按可信度自封）。 */
export function tierOf(row: PluginRow): PluginTier {
  if (row.tier) return row.tier;
  switch (row.bucket) {
    case 'community': return 'official';
    case 'magpie-official': return 'official';
    case 'magpie-recommended': return 'recommended';
    default: return 'community';
  }
}

/** 安装状态过滤键（true/false 确定；null = 未知）。 */
export function installStatusOf(row: PluginRow): 'installed' | 'missing' | 'unknown' {
  if (row.installed === true) return 'installed';
  if (row.installed === false) return 'missing';
  return 'unknown';
}

/** 是否 provider 家族（agent/web/provider）——providers rail 只收这些。 */
export function isProviderRow(row: PluginRow): boolean {
  return PROVIDER_FAMILIES.has(row.family);
}

/** A2A 原生 provider 家族（与 ProvidersPanel.isProviderFamily 一致）。 */
const PROVIDER_FAMILIES = new Set(['agent', 'web', 'provider']);

/** 任意 family 字符串 → 规范化 PluginFamily（与后端 center.rs read_family 口径一致：空/未知 → agent）。 */
function normalizeFamily(raw: string | undefined): PluginFamily {
  switch (raw) {
    case 'web': return 'web';
    case 'scheduled_task': return 'scheduled_task';
    case 'local_collector': return 'local_collector';
    case 'provider': return 'provider';
    case 'agent':
    default: return 'agent';
  }
}

function lowerJoin(values: Array<string | null | undefined>): string {
  return values.filter((v): v is string => typeof v === 'string' && v.length > 0)
    .join(' ').toLocaleLowerCase();
}

function upstreamFeedKind(snapshot: PluginSnapshot): string | undefined {
  const disc = snapshot.upstream_discovery;
  if (typeof disc === 'object' && disc !== null) {
    const kind = (disc as { feed_kind?: unknown }).feed_kind;
    if (typeof kind === 'string') return kind;
  }
  return undefined;
}

function bucketOfNative(snapshot: PluginSnapshot, feedKind: string | undefined): PluginRowBucket {
  // 无 upstream_discovery = 纯目录快照（自定义源）→ custom-sources；
  // 有发现清单的官方源 → community；其余社区 feed → wasm-community。
  if (snapshot.upstream_discovery === undefined) return 'custom-sources';
  return feedKind === 'official' ? 'community' : 'wasm-community';
}

function obj(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

/**
 * 一个目录条目 / 上游发现包体统一后的扁平结构。
 * 生产默认 A2A 源是 **entries: [] + upstream_discovery.packages**（packages 才有数据）；
 * entries 形态的源则直接给 entries。两者字段略有差异，这里抹平。
 */
type NormalizedEntry = {
  id: string;
  name: string;
  family: PluginFamily;
  enabled: boolean;
  /** release 级可用性：{ version, enabled, sha256, size, prerelease, notes, page, publishedAt }。 */
  releases: Array<{ version: string; enabled: boolean; sha256?: string; size?: number; prerelease?: boolean; notes?: string | null; page?: string | null; publishedAt?: string | null }>;
  description?: string | null;
  repository?: string | null;
  homepage?: string | null;
  providers?: Array<{ id: string; label: string }>;
  funding?: PluginFundingLink[];
  downloads?: number | null;
  stars?: number | null;
};

function parseFundingLinks(value: unknown): PluginFundingLink[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: PluginFundingLink[] = [];
  for (const item of value) {
    const row = obj(item);
    if (!row || typeof row.url !== 'string' || !row.url.startsWith('https://')) continue;
    if (typeof row.label !== 'string' || typeof row.platform !== 'string') continue;
    out.push({ url: row.url, label: row.label, platform: row.platform });
    if (out.length >= 3) break;
  }
  return out.length > 0 ? out : undefined;
}

function strOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function numOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/** 从 snapshot 取规范化条目：entries 非空用 entries，否则转 upstream_discovery.packages；按 id 去重。 */
export function snapshotEntries(snapshot: PluginSnapshot): NormalizedEntry[] {
  const out: NormalizedEntry[] = [];
  const seen = new Set<string>();
  const push = (item: NormalizedEntry) => {
    if (seen.has(item.id)) return;
    seen.add(item.id);
    out.push(item);
  };

  if (snapshot.entries.length > 0) {
    for (const entry of snapshot.entries) {
      push({
        id: entry.id,
        name: entry.name ?? entry.id,
        family: normalizeFamily(entry.category),
        enabled: entry.enabled,
        releases: entry.releases.map((r) => ({ version: r.version, enabled: r.enabled, sha256: r.sha256, size: r.size, prerelease: r.prerelease })),
        description: entry.description ?? null,
        repository: entry.repository ?? null,
        homepage: entry.homepage ?? null,
        downloads: entry.downloads ?? null,
        stars: entry.stars ?? null,
      });
    }
    return out;
  }

  // 生产形状：entries 为空，数据在 upstream_discovery.packages。
  const disc = obj(snapshot.upstream_discovery);
  const packages = disc && Array.isArray(disc.packages) ? disc.packages : [];
  for (const raw of packages) {
    const p = obj(raw);
    if (!p || typeof p.id !== 'string' || p.id.length === 0) continue;
    const name = typeof p.name === 'string' && p.name.length > 0 ? p.name : p.id;
    const family = normalizeFamily(typeof p.family === 'string' ? p.family : undefined);
    const enabled = p.enabled === true;
    const releases: NormalizedEntry['releases'] = [];
    if (Array.isArray(p.releases)) {
      for (const rel of p.releases) {
        const r = obj(rel);
        if (!r) continue;
        const artifact = obj(r.artifact);
        const version = artifact && typeof artifact.version === 'string' ? artifact.version : undefined;
        if (!version) continue;
        // 目录声明：release 可安装性看 包 enabled + release.prerelease。
        releases.push({
          version,
          sha256: strOrNull(artifact?.sha256) ?? undefined,
          size: numOrNull(artifact?.size) ?? undefined,
          enabled: enabled && r.prerelease !== true,
          prerelease: r.prerelease === true,
          notes: strOrNull(r.notes),
          page: strOrNull(r.page),
          publishedAt: strOrNull(r.published_at) ?? strOrNull(r.publishedAt),
        });
      }
    }
    const rawProviders = Array.isArray(p.providers) ? p.providers : [];
    const providers: Array<{ id: string; label: string }> = [];
    for (const item of rawProviders) {
      if (typeof item === 'string' && item.trim()) {
        providers.push({ id: item.trim(), label: item.trim() });
      } else {
        const provObj = obj(item);
        if (provObj && typeof provObj.id === 'string' && provObj.id.trim()) {
          const id = provObj.id.trim();
          providers.push({ id, label: strOrNull(provObj.label) ?? strOrNull(provObj.name) ?? id });
        }
      }
    }
    push({
      id: p.id,
      name,
      family,
      enabled,
      releases,
      description: strOrNull(p.description),
      repository: strOrNull(p.repository),
      homepage: strOrNull(p.homepage) ?? strOrNull(p.repository_url),
      providers: providers.length > 0 ? providers : undefined,
      funding: parseFundingLinks(p.funding),
      downloads: numOrNull(p.downloads),
      stars: numOrNull(p.stars),
    });
  }
  return out;
}

function isInstallActive(install: PluginInstall): boolean {
  if (install.state === 'uninstalled') return false;
  if (install.state === 'approved') return true;
  return Object.values(install.versions).some((record) => record.installed);
}

// An approval with several versions and no active version has no unambiguous quick-enable target.
function displayVersionRecord(install: PluginInstall) {
  if (install.active_version) return install.versions[install.active_version];
  const records = Object.values(install.versions);
  return records.length === 1 ? records[0] : undefined;
}

function detailPathForFamily(family: PluginFamily): string {
  if (family === 'local_collector') return '/plugin-installations?kind=local_collector';
  if (family === 'scheduled_task') return '/plugin-installations?kind=scheduled_task';
  return '/plugin-installations';
}

function isInstallErrored(install: PluginInstall | undefined): boolean {
  if (!install || install.state !== 'enabled') return false;
  return install.runtime_authorized === false || install.runner_attached === false;
}

/**
 * 某来源下的原生行（按条目去重；已安装状态来自 installs 真实记录）。
 * 覆盖全部 family：providers（agent/web/provider）+ scheduled_task + local_collector；
 * 行集合的 rail 归属由调用方（PluginsPage）按 family 分区。
 */
function parsePublishedMs(raw: string | null | undefined): number {
  if (!raw) return 0;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

function nativeRowsFromSource(source: PluginSource, installs: readonly PluginInstall[] | null): PluginRow[] {
  const snapshot = source.snapshot;
  if (!snapshot) return [];
  const feedKind = upstreamFeedKind(snapshot);
  const bucket = bucketOfNative(snapshot, feedKind);
  const installsKnown = installs !== null;
  const installById = new Map((installs ?? []).map((i) => [i.plugin_id, i]));
  const rows: PluginRow[] = [];

  for (const entry of snapshotEntries(snapshot)) {
    const matched = installsKnown ? installById.get(entry.id) : undefined;
    // The install registry is keyed by package ID globally, whereas catalogue rows are scoped
    // to a source and archive. Never attach one origin's actions/permissions to a namesake.
    const saved = matched && isInstallActive(matched) ? displayVersionRecord(matched) : undefined;
    const sameFamily = !saved?.category || saved.category === entry.family
      || (entry.family === 'provider' && (saved.category === 'agent' || saved.category === 'web'));
    const activeMatch = saved && sameFamily && saved.source_id === source.id && entry.releases.some(release =>
      release.version === saved.version && !!release.sha256 && release.sha256 === saved.archive_sha256
      && release.size !== undefined && release.size > 0 && release.size === saved.archive_bytes) ? matched : undefined;
    const installed: InstalledFlag = !installsKnown || (matched && isInstallActive(matched) && !activeMatch)
      ? null : Boolean(activeMatch);
    const versions = entry.releases.map((release) => release.version);
    const version = (activeMatch ? saved?.version : undefined) ?? versions[versions.length - 1] ?? versions[0];
    const update = activeMatch?.update;
    const candidate = update && activeMatch.state === 'enabled' && activeMatch.updatable === true
      && update.source_id === source.id && update.current_version === activeMatch.active_version
      && update.candidate_version !== activeMatch.active_version
      ? entry.releases.find((release) => release.enabled && release.version === update.candidate_version
        && release.sha256 === update.archive_sha256 && release.size === update.archive_bytes)
      : undefined;
    const matchedRelease = entry.releases.find((r) => r.version === version) ?? entry.releases[entry.releases.length - 1];
    // 只使用真实发行发布时间（published_at），绝不用本地抓取时间冒充「最近更新」。
    const publishedMs = parsePublishedMs(matchedRelease?.publishedAt)
      || Math.max(0, ...entry.releases.map((r) => parsePublishedMs(r.publishedAt)));
    const activeVerRec = activeMatch ? saved : undefined;
    const installableVersions = entry.enabled
      ? entry.releases.filter((release) => release.enabled).map((release) => release.version)
      : [];
    const aigxInstallSupported = installableVersions.length > 0;
    const detailPath = detailPathForFamily(entry.family);
    const providers = entry.providers;
    rows.push({
      kind: installed === true ? 'native-installed' : 'native-catalog',
      bucket,
      family: entry.family,
      key: `native:${source.id}:${entry.id}`,
      entryId: entry.id,
      providerIds: providers ? providers.map((p) => p.id) : undefined,
      providers,
      description: entry.description ?? null,
      repository: entry.repository ?? null,
      homepage: entry.homepage ?? null,
      funding: entry.funding,
      notes: matchedRelease?.notes ?? null,
      releasePage: matchedRelease?.page ?? null,
      prerelease: matchedRelease?.prerelease === true,
      origins: activeVerRec?.permissions?.origins ?? undefined,
      requires: activeVerRec?.permissions?.requires ?? undefined,
      domains: activeVerRec?.permissions?.domains ?? undefined,
      installedAtMs: activeVerRec?.installed_at_utc_ms ?? null,
      installed,
      installState: activeMatch?.state,
      runtimeAuthorized: activeMatch?.runtime_authorized,
      runnerAttached: activeMatch?.runner_attached,
      activeVersion: activeMatch?.active_version ?? null,
      installRevision: activeMatch?.revision,
      installedArchiveSha256: activeVerRec?.installed ? activeVerRec.archive_sha256 : undefined,
      updateCandidate: update,
      updatable: Boolean(candidate),
      updateNotes: candidate && (candidate.notes || candidate.page)
        ? { version: candidate.version, notes: candidate.notes, page: candidate.page } : undefined,
      errored: isInstallErrored(activeMatch),
      name: entry.name,
      version,
      versions,
      stars: entry.stars ?? null,
      downloads: entry.downloads ?? null,
      publishedAt: publishedMs > 0 ? new Date(publishedMs).toISOString() : null,
      publishedAtMs: publishedMs,
      searchText: lowerJoin([
        entry.id, entry.name, entry.description, entry.repository, source.id, source.display_name, version, ...versions,
        ...(providers ? providers.map((p) => `${p.id} ${p.label}`) : []),
        matchedRelease?.notes ?? '',
      ]),
      sourceName: source.id,
      trust: feedKind === 'official' ? 'verified' : 'unverified',
      aigxInstallSupported,
      unavailableReason: aigxInstallSupported ? undefined : '该条目当前没有可安装版本',
      detailPath,
    });
  }
  return rows;
}

/** 孤立安装记录：插件已安装，但其来源快照已删除或未包含该条目。 */
function orphanInstallRows(
  installs: readonly PluginInstall[],
  seenIds: ReadonlySet<string>,
): PluginRow[] {
  const rows: PluginRow[] = [];
  for (const inst of installs) {
    if (!isInstallActive(inst) || seenIds.has(inst.plugin_id)) continue;
    const activeRec = displayVersionRecord(inst);
    const family = normalizeFamily(activeRec?.category);
    const versions = Object.keys(inst.versions);
    const version = activeRec?.version;
    const sourceName = activeRec?.source_id || 'installed';
    rows.push({
      kind: 'native-installed',
      bucket: 'custom-sources',
      family,
      key: `native-orphan:${inst.plugin_id}`,
      entryId: inst.plugin_id,
      origins: activeRec?.permissions?.origins ?? undefined,
      requires: activeRec?.permissions?.requires ?? undefined,
      domains: activeRec?.permissions?.domains ?? undefined,
      installedAtMs: activeRec?.installed_at_utc_ms ?? null,
      installed: true,
      installState: inst.state,
      runtimeAuthorized: inst.runtime_authorized,
      runnerAttached: inst.runner_attached,
      activeVersion: inst.active_version ?? null,
      installRevision: activeRec ? inst.revision : undefined,
      installedArchiveSha256: activeRec?.installed ? activeRec.archive_sha256 : undefined,
      updatable: false, // No matching live catalogue row to substantiate this candidate.
      errored: isInstallErrored(inst),
      name: inst.plugin_id,
      version,
      versions,
      stars: null,
      downloads: null,
      publishedAt: null,
      publishedAtMs: 0,
      searchText: lowerJoin([inst.plugin_id, sourceName, version, ...versions]),
      sourceName,
      trust: activeRec?.signature_state === 'verified' ? 'verified' : 'unverified',
      aigxInstallSupported: true,
      detailPath: detailPathForFamily(family),
    });
  }
  return rows;
}

function magpieBucket(entry: MagpieCatalogEntry): PluginRowBucket {
  if (entry.tier === 'official') return 'magpie-official';
  if (entry.tier === 'recommended') return 'magpie-recommended';
  return 'magpie-third-party';
}

/**
 * 后端 blocked_reason 码 → 中文主文案。
 * 后端（src/plugin_package/magpie_catalog.rs:52）对 Magpie 目录条目固定给
 * `script_host_unavailable`；不能把原始码直接显示给用户（蓝图 §4.3/§10 要求
 * 中文原因），原码保留在 `blockedReasonCode` 作次要诊断信息。
 */
export const BLOCKED_REASON_TEXT: Record<string, string> = {
  script_host_unavailable: 'AIGX 当前无 Magpie 脚本宿主，仅支持目录浏览与筛选',
};

export function blockedReasonLabel(code: string | null | undefined): string | undefined {
  if (!code) return undefined;
  return BLOCKED_REASON_TEXT[code];
}

/**
 * Magpie 目录 → 行。`installed` 恒为 null（AIGX 无 Magpie 安装记录）——
 * 诚实表达“未知”，绝不能填 false 冒充“确定未安装”。
 */
export function buildMagpieRows(entries: readonly MagpieCatalogEntry[], language = 'zh'): PluginRow[] {
  return entries.map((entry) => {
    const summary = entry.summary;
    const blockedCode = entry.blocked_reason ?? null;
    return {
      kind: 'magpie-catalog' as const,
      bucket: magpieBucket(entry),
      family: 'provider' as const,
      // Same-source forks can share names. A changed selector or version
      // must close an open detail view instead of silently replacing its target.
      key: 'magpie:' + JSON.stringify([entry.id, entry.source, entry.name, entry.selector, entry.version]),
      magpie: { id: entry.id, selector: entry.selector, kind: entry.kind, installable: entry.installable,
        unavailable_reason: entry.unavailable_reason },
      entryId: entry.name,
      providerIds: entry.providers,
      description: (language.toLowerCase().startsWith('en') ? summary?.en || summary?.zh : summary?.zh || summary?.en) || null,
      repository: entry.repository ?? null,
      homepage: entry.repository_url ?? null,
      installed: null,
      updatable: false,
      errored: false,
      name: entry.label || entry.name,
      version: entry.version ?? undefined,
      versions: entry.version ? [entry.version] : [],
      stars: entry.stars,
      downloads: entry.downloads,
      publishedAt: null,
      publishedAtMs: 0,
      searchText: lowerJoin([
        entry.id, entry.name, entry.label, entry.source, entry.selector, entry.kind, entry.repository, entry.repository_url,
        entry.version, ...entry.providers, summary?.zh, summary?.en,
      ]),
      sourceName: entry.source,
      // 保留目录真实 tier（mappers.tierOf 优先读它，不被 bucket 粗分掉推荐级）。
      tier: entry.tier,
      // 官方/推荐视为可信是上游名单口径；第三方不赋 verified（不按 tier 自封）。
      trust: entry.tier === 'official' || entry.tier === 'recommended' ? 'verified' : 'unverified',
      aigxInstallSupported: entry.aigx_install_supported,
      blockedReasonCode: blockedCode,
      // 已知码 → 中文主文案；未知码不直接裸露，回退目录原因 / 默认中文文案。
      unavailableReason: entry.aigx_install_supported
        ? undefined
        : (blockedReasonLabel(blockedCode) ?? entry.unavailable_reason ?? 'AIGX 当前无 Magpie 脚本宿主，仅支持目录浏览与筛选'),
    };
  });
}

/** Task plugin summary shape accepted by `buildTaskPluginRows` (decoupled from API module). */
export type TaskPluginRowInput = {
  id: string;
  name: string;
  description?: string;
  version: string;
  domains?: readonly string[];
  runtimeReady?: boolean;
  enabled?: boolean;
};

/** Converts `/api/task-plugins` records into overview `PluginRow` entries so rails aggregate all 3 families. */
export function buildTaskPluginRows(
  plugins: readonly TaskPluginRowInput[],
  drafts: readonly TaskPluginRowInput[] = [],
): PluginRow[] {
  const out: PluginRow[] = [];
  const seen = new Set<string>();
  for (const p of plugins) {
    seen.add(p.id);
    out.push({
      kind: 'native-installed',
      bucket: 'custom-sources',
      family: 'scheduled_task',
      key: `task-installed:${p.id}`,
      entryId: p.id,
      description: p.description || null,
      domains: p.domains,
      installed: true,
      installState: p.enabled === false ? 'disabled' : 'enabled',
      runtimeAuthorized: p.enabled !== false && p.runtimeReady === true,
      runnerAttached: p.runtimeReady,
      activeVersion: p.enabled === false ? null : p.version,
      updatable: false,
      errored: p.enabled !== false && p.runtimeReady === false,
      name: p.name || p.id,
      version: p.version,
      versions: p.version ? [p.version] : [],
      stars: null,
      downloads: null,
      publishedAt: null,
      publishedAtMs: 0,
      searchText: lowerJoin([p.id, p.name, p.description, p.version, ...(p.domains ?? [])]),
      sourceName: 'local',
      trust: 'unverified',
      aigxInstallSupported: true,
      detailPath: '/scheduled-tasks?tab=plugins',
    });
  }
  for (const d of drafts) {
    if (seen.has(d.id)) continue;
    out.push({
      kind: 'native-installed',
      bucket: 'custom-sources',
      family: 'scheduled_task',
      key: `task-draft:${d.id}`,
      entryId: d.id,
      description: d.description || null,
      domains: d.domains,
      installed: true,
      installState: 'disabled',
      runtimeAuthorized: false,
      runnerAttached: false,
      activeVersion: d.version,
      updatable: false,
      errored: false,
      name: d.name || d.id,
      version: d.version,
      versions: d.version ? [d.version] : [],
      stars: null,
      downloads: null,
      publishedAt: null,
      publishedAtMs: 0,
      searchText: lowerJoin([d.id, d.name, d.description, d.version, ...(d.domains ?? [])]),
      sourceName: 'local',
      trust: 'unverified',
      aigxInstallSupported: true,
      detailPath: '/scheduled-tasks?tab=plugins',
    });
  }
  return out;
}

/**
 * 合并 sources（原生目录）+ magpie catalog → 全部行。
 * `installs === null` 表示安装接口不可用 → 原生行 installed 一律 null（未知）。
 */
export function buildPluginRows(
  sources: readonly PluginSource[],
  installs: readonly PluginInstall[] | null,
  magpie: readonly MagpieCatalogEntry[],
  language?: string,
): PluginRow[] {
  const rows: PluginRow[] = [];
  const seenNativeIds = new Set<string>();
  for (const source of sources) {
    for (const row of nativeRowsFromSource(source, installs)) {
      if (row.installed === true) seenNativeIds.add(row.entryId);
      rows.push(row);
    }
  }
  if (installs !== null) {
    rows.push(...orphanInstallRows(installs, seenNativeIds));
  }
  rows.push(...buildMagpieRows(magpie, language));
  return rows;
}

/** 汇总计数：total + 按 entryId 去重后的真实已安装/可更新/异常数（未知不算已安装）。 */
export function countRows(rows: readonly PluginRow[]): RowCounts {
  const counts = emptyRowCounts();
  const seenInstalled = new Set<string>();
  const seenUpdatable = new Set<string>();
  const seenError = new Set<string>();
  for (const row of rows) {
    counts.total += 1;
    if (row.installed === true) {
      const id = row.kind === 'magpie-catalog' ? row.key : row.entryId;
      if (!seenInstalled.has(id)) {
        seenInstalled.add(id);
        counts.installed += 1;
      }
      if (row.updatable && !seenUpdatable.has(id)) {
        seenUpdatable.add(id);
        counts.updatable += 1;
      }
      if (row.errored && !seenError.has(id)) {
        seenError.add(id);
        counts.error += 1;
      }
    }
  }
  return counts;
}
