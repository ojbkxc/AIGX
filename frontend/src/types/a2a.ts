// Ported from Agent2API v3.5.0-beta.1 (AGPL-3.0, Copyright (c) 2026 aimod-cc)
//
// AIGX × Agent2API v3.5.0-beta.1 对齐新增的类型面：工具服务、维护任务明细。
// 契约锚点均在各段注释里注明对应的 A2A 源文件。

// ==================== 工具服务（/api/tools/*，后端 tools 模块） ====================
// 契约锚点：A2A api/tools.rs + core/tool_services。

export type ToolProtocol = 'skill' | 'mcp' | 'api';

export type ToolCustomTransport = 'stdio' | 'http' | 'sse';

export interface ToolServiceItem {
  /** web-search / vision / image-generation / plugin-builder / cmcp-* / cskill-* */
  id: string;
  protocol: ToolProtocol;
  /** 唯一键（同一服务可有多协议行：id + protocol） */
  key: string;
  enabled: boolean;
  configured?: boolean;
  verification?: 'not_checked';
  capability_count: number;
  endpoint: string;
  package_name: string;
  version: string;
  timeout_seconds: number;
  recommended_variant?: string;
  variants?: ToolVariantItem[];
  /** 自定义 MCP / 自定义 Skill 标记 */
  custom?: boolean;
  transport?: ToolCustomTransport | string;
  name?: string;
  description?: string;
  standalone?: boolean;
  requires_api_key?: boolean;
  docs_url?: string;
  files?: string[];
  file_count?: number;
  package_missing?: boolean;
}

export interface ToolKvMaskedItem {
  key: string;
  masked_value: string;
}

export interface ToolKvInput {
  key: string;
  value?: string;
  keep?: boolean;
}

export interface CustomMcpPayload {
  server_name: string;
  name?: string;
  description?: string;
  transport: ToolCustomTransport;
  url?: string;
  headers?: ToolKvInput[];
  command?: string;
  args?: string[];
  env?: ToolKvInput[];
  cwd?: string;
  timeout_seconds?: number;
  enabled?: boolean;
}

export interface CustomMcpDetail {
  id: string;
  server_name: string;
  name: string;
  description: string;
  transport: ToolCustomTransport;
  url: string;
  headers: ToolKvMaskedItem[];
  command: string;
  args: string[];
  env: ToolKvMaskedItem[];
  cwd: string;
  timeout_seconds: number;
  enabled: boolean;
  snippet_config: Record<string, unknown>;
}

export interface CustomSkillDetail {
  id: string;
  slug: string;
  name: string;
  description: string;
  version: string;
  files: string[];
  total_bytes: number;
  source_kind: 'zip' | 'markdown' | string;
  package_missing: boolean;
  enabled: boolean;
  skill_md: string;
}

export interface CustomSkillInspectResult {
  format: 'zip' | 'markdown' | string;
  suggested_slug: string;
  name: string;
  description: string;
  version: string;
  files: string[];
  total_bytes: number;
  has_frontmatter: boolean;
  skill_md_preview: string;
}

export interface CustomCrudResponse<TDetail> {
  service: ToolServiceItem;
  mcp?: TDetail;
  skill?: TDetail;
  success?: boolean;
  uninstall_results?: ToolInstallOutcome[];
}

export interface ToolVariantItem {
  id: string;
  label: string;
  runtime: string;
  recommended: boolean;
  version: string;
  entrypoint: string;
}

// ── v3.5.0-beta.2：provider 多密钥 / 额度状态（tool_services::provider_keys）──
// 契约锚点：api/tools.rs put_provider（keys: ProviderKeyUpdate[]，最多 100）、
// test_provider?key_id=&operation=search|fetch。每把密钥按优先级从上到下使用，
// 额度耗尽 / 限流 / 无效状态与上游恢复时间（reset_at，unix 毫秒）随行返回。

/** 单把密钥在某操作维度（搜索 / 抓取）上的可用状态 */
export interface ProviderKeyStatus {
  status: 'ready' | 'quota_exhausted' | 'rate_limited' | 'invalid_provider_key';
  scope: 'all' | 'search' | 'fetch' | null;
  /** 上游给出的额度恢复时间（unix 毫秒）；null = 上游未提供，不自动重试 */
  reset_at: number | null;
  message: string | null;
}

/** 一把已保存的密钥行（明文不回，只回 key_hint） */
export interface ProviderKeyRow {
  id: string;
  priority: number;
  key_hint: string;
  updated_at: number | null;
  search: ProviderKeyStatus;
  fetch: ProviderKeyStatus;
}

/** 保存时的密钥更新项（id 缺省 = 新增；api_key 留空 = 保持原值） */
export interface ProviderKeyUpdate {
  id?: string;
  api_key?: string;
}

/** 搜索提供商行（密钥只回 configured / key_hint，不回明文） */
export interface ToolProviderRow {
  provider: string;
  display_name: string;
  auth_type?: 'api_key' | 'account';
  supports_search?: boolean;
  supports_fetch?: boolean;
  available?: boolean;
  configured: boolean;
  key_hint?: string | null;
  enabled: boolean;
  updated_at?: number | null;
  account_id?: string;
  account_name?: string;
  accounts?: Array<{ id: string; name: string; enabled: boolean }>;
  max_query_chars?: number | null;
  unavailable_reason?: string | null;
  // ── beta.2 多密钥扩展 ──
  /** 搜索维度是否可用（enabled && configured && 至少一把可用密钥） */
  usable?: boolean;
  fetch_usable?: boolean;
  /** 搜索 / 抓取当前优先使用的密钥 id（高亮用） */
  active_key_id?: string | null;
  active_fetch_key_id?: string | null;
  available_key_count?: number;
  available_fetch_key_count?: number;
  /** 单家最多可保存的密钥数 */
  max_keys?: number;
  /** 已保存的多密钥清单（单密钥后端可能不返回此字段） */
  keys?: ProviderKeyRow[];
}

export interface ToolProviderSelection {
  search_providers: string[];
  fetch_provider: string;
}

export interface ToolProviderTestResult {
  success: boolean;
  provider?: string;
  code?: string;
  error?: string;
  result_count?: number;
  duration_ms?: number;
}

/**
 * 视觉分析绑定（provider + upstream_model + 思考等级 + 内部 Key）
 *
 * 字段名以**后端实际下发**为准：`tool_services::vision::VisionConfig` 带
 * `#[serde(rename_all = "camelCase")]`，所以 `GET/PUT /api/tools/vision/config`
 * 的 `config` 是 camelCase（`providerLabel` / `upstreamModel` / `downstreamModel` /
 * `apiKeyId` / `apiKeyName`）。早前这里声明成 snake_case，前端读
 * `config.upstream_model` / `config.api_key_id` 永远是 `undefined` —— 编辑弹窗
 * 打开时「上游模型」「内部 Key」两格恒空（保存按钮因此被禁用），当前绑定摘要
 * 那一行也恒为空。
 *
 * 只有后端在 `vision_config()` 里动态补的两个键是 snake_case：
 * `configured` / `key_available`（`src/tool_services/vision.rs:162-163`）。
 */
export interface ToolVisionConfig {
  provider: string;
  providerLabel?: string;
  upstreamModel: string;
  downstreamModel?: string;
  reasoning?: string;
  apiKeyId?: string;
  apiKeyName?: string;
  configured?: boolean;
  /** 后端动态补的键（刻意 snake_case，与上游同口径） */
  key_available?: boolean;
}

export interface ToolVisionKeyOption {
  id: string;
  name: string;
  key_prefix?: string;
}

export interface ToolVisionPayload {
  config: ToolVisionConfig | null;
  keys: ToolVisionKeyOption[];
}

export interface ToolInstallTarget {
  key: string;
  label: string;
  path: string;
  detected: boolean;
  installed: boolean;
  supported?: boolean;
  probe_failed?: boolean;
  note?: string;
}

export interface ToolInstallOutcome {
  clientId: string;
  label: string;
  ok: boolean;
  path: string;
  error?: string | null;
}

export interface ToolApiKeyOption {
  id: string;
  name: string;
  masked: string;
}

export interface ToolInstallInfo {
  base_url: string;
  service: string;
  name: string;
  version: string;
  timeout_seconds: number;
  custom?: boolean;
  custom_mcp?: CustomMcpDetail;
  mcp: { server_name: string; url: string; tools: string[]; bridge_url: string };
  skill?: {
    name: string;
    version: string;
    recommended_variant?: string;
    variants?: ToolVariantItem[];
    standalone?: boolean;
    requires_api_key?: boolean;
    docs_url?: string;
    files?: string[];
    skill_md?: string;
    slug?: string;
    display_name?: string;
    description?: string;
    package_missing?: boolean;
  };
}

// ==================== 维护任务明细（/api/maintenance，后端 maintenance 模块） ====================
// 契约锚点：A2A api/maintenance.rs + core/maintenance/types.rs（serde camelCase）。

// 账号凭证维护（credentialMaintenance）基于插件账号 `ProviderAccounts::renew_flow` 重新接入：
// 刷新已过期或临期的凭证并记录逐账号结果，不自动禁用/删除账号。
// 三类插件检查各自独立成任务：
//   · pluginCatalogCheck  原生目录检查（原生目录源快照 + 已安装原生插件更新）
//   · magpiePluginCheck   喜鹊清单刷新（只刷新 Magpie 聚合清单）
//   · installedScriptCheck 已安装脚本更新检查（依赖插件中心运行时真实安装清单；
//                          未接入时后端如实返回「未接入」，不伪造条目）
export type MaintenanceTaskId =
  | 'accountWarmup'
  | 'credentialMaintenance'
  | 'modelRefresh'
  | 'updateCheck'
  | 'pluginCatalogCheck'
  | 'magpiePluginCheck'
  | 'installedScriptCheck';
export type MaintenanceRunStatus = 'running' | 'completed' | 'partial' | 'failed' | 'skipped' | 'interrupted';
export type MaintenanceResultStatus = 'refreshed' | 'skipped' | 'failed';
/** 插件目录检查的检查模式（对齐 A2A checkMode）。 */
export type MaintenanceCheckMode = 'follow' | 'custom';

/** 维护任务清单（概览条按顺序渲染）；与后端 maintenance 任务集合一致。 */
export const MAINTENANCE_TASKS: readonly MaintenanceTaskId[] = [
  'credentialMaintenance',
  'modelRefresh',
  'updateCheck',
  'pluginCatalogCheck',
  'magpiePluginCheck',
  'installedScriptCheck',
];

export interface MaintenanceTaskView {
  id: MaintenanceTaskId;
  enabled: boolean;
  interval: number;
  min: number;
  max: number;
  running: boolean;
  lastRunAt?: number | null;
  lastResult?: string | null;
  lastError?: string | null;
  nextRunAt?: number | null;
  retryAt?: number | null;
  /** 插件目录检查：检查模式（跟随软件版本检查 / 自定义）。 */
  checkMode?: MaintenanceCheckMode;
  /** 插件目录检查：自动升级开关（与插件设置共用同一持久化值；只升级已批准候选）。 */
  autoUpdate?: boolean;
  /** 改配置时后端是否已写盘（PATCH 响应携带；GET 概览没有该字段）。 */
  saved?: boolean;
  /** 调度摘要（A2A 任务卡字段；AIGX 的「定时任务」任务卡暂不提供时缺省）。 */
  scheduleSummary?: string | null;
  scheduleMode?: 'weekly' | 'daily' | 'hourly' | 'on_reset' | null;
}

/** 维护任务配置补丁（PATCH /api/scheduled-tasks/{id}）。 */
export interface MaintenanceTaskPatch {
  enabled?: boolean;
  interval?: number;
  checkMode?: MaintenanceCheckMode;
  autoUpdate?: boolean;
}

/** 单条账号级结果（明细表一行） */
export interface MaintenanceItemView {
  id: string;
  provider: string;
  providerLabel: string;
  accountId?: string | null;
  accountName?: string | null;
  /** refreshed / skipped / failed */
  status: string;
  message?: string | null;
  count?: number | null;
  refreshedAt?: number | null;
  durationMs?: number | null;
  fixed?: boolean | null;
  retryAt?: number | null;
  forced?: boolean;
  /** 软件检查的逐项版本信息（模型任务缺省）。 */
  currentVersion?: string | null;
  latestVersion?: string | null;
  /** 检查结论短标签（如「已是最新」「可更新 x.y.z」「检查失败」）。 */
  changeLabel?: string | null;
  /** 凭证维护：刷新前/后有效期（epoch ms）、凭证是否已更新。 */
  expiresBefore?: number | null;
  expiresAfter?: number | null;
  credentialChanged?: boolean | null;
  /** 失效项标记（refresh_token 被拒等，重试无意义）。 */
  invalid?: boolean;
  /** 账号预热明细字段（与后端 src/maintenance/types.rs 对齐）。 */
  warmupGroup?: string | null;
  warmupModel?: string | null;
  warmupPrompt?: string | null;
}

/** 一次维护执行（记录列表一行） */
export interface MaintenanceRunView {
  id: string;
  taskId: MaintenanceTaskId;
  /** automatic / manual / passive */
  source: string;
  retryOf?: string | null;
  startedAt: number;
  finishedAt?: number | null;
  durationMs?: number | null;
  status: MaintenanceRunStatus;
  refreshed: number;
  skipped: number;
  failed: number;
  total: number;
  error?: string | null;
  metadata?: MaintenanceItemView | null;
}

/** 一次执行的完整明细（带 results 数组） */
export interface MaintenanceDetailView extends MaintenanceRunView {
  results: MaintenanceItemView[];
}

export interface MaintenanceOverviewView {
  usageScheduleAvailable?: boolean;
  warmup?: MaintenanceTaskView | null;
  tasks: Array<MaintenanceTaskView | null>;
  latest?: Partial<Record<MaintenanceTaskId, MaintenanceRunView>>;
  records: { items: MaintenanceRunView[]; total: number; offset: number; limit: number };
  retentionDays: number;
  maxRecords: number;
}

/** GET /api/maintenance 的查询参数 */
export interface MaintenanceQueryParams {
  taskId?: string;
  source?: string;
  status?: string;
  keyword?: string;
  offset?: number;
  limit?: number;
}