/**
 * AIGX核心类型定义
 * 统一的TypeScript类型系统，为整个前端应用提供类型基础
 */

import type { ChannelQuirks } from '../lib/channelPresets';

// ============================================================================
// 核心领域类型
// ============================================================================

export enum ChannelType {
  OPENAI = 'openai',
  ANTHROPIC = 'anthropic',
  CLOUDFLARE = 'cloudflare',
  GEMINI = 'gemini',
  CUSTOM = 'custom'
}

enum ChannelStatus {
  ACTIVE = 'active',
  INACTIVE = 'inactive',
  DEPRECATED = 'deprecated',
  FAILED = 'failed',
  MAINTENANCE = 'maintenance'
}

// 数据库实体类型
export interface User {
  id: string | number;
  username: string;
  email: string;
  role?: string;
  api_keys?: string[];
  group?: string;
  quota?: number | null;
  remaining?: number | null;
  /** Self response only: exact decimals, including quota currently held in-flight. */
  wallet_balance?: { available_quota: string; reserved_quota: string };
  used_quota?: number;
  status?: string;
  totp_enabled?: boolean;
  /** 邀请码（对齐 new-api AffCode） */
  aff_code?: string;
  /** 已邀请人数 */
  aff_count?: number;
  /** 待领取邀请奖励（可划转到可用配额） */
  aff_quota?: number;
  /** 累计邀请获得配额（历史总量） */
  aff_history_quota?: number;
  created_at?: number;
  updated_at?: number;
}

export interface Channel {
  id: string;
  name: string;
  type: ChannelType;
  status: ChannelStatus;
  config: Record<string, unknown>;
  settings: ChannelSettings;
  health: ChannelHealth;
  created_at: string;
  updated_at: string;
}

export interface ChannelSettings {
  priority: number;
  weight: number;
  max_concurrent: number;
  rate_limit: number;
  failover_enabled: boolean;
  cooldown_seconds: number;
  meta: Record<string, unknown>;
}

export interface ChannelHealth {
  status: 'healthy' | 'unhealthy' | 'degraded';
  response_time: number;
  error_rate: number;
  last_check: string;
  metrics: HealthMetrics;
}

export interface HealthMetrics {
  requests_total: number;
  failures_total: number;
  avg_response_time: number;
  error_codes: Record<string, number>;
}

export interface ApiKey {
  id: string;
  user_id: string;
  key_hash: string; // 存储时哈希处理
  key_prefix: string;
  name: string;
  creation_date: string;
  expiry_date?: string;
  last_used?: string;
  uses_total: number;
  rate_limits: RateLimitConfig;
  permissions: string[];
  created_at: string;
  updated_at: string;
}

export interface RateLimitConfig {
  requests_per_minute: number;
  tokens_per_minute: number;
  burst_allowed: boolean;
  burst_limit: number;
}

export interface BillingRecord {
  id: string;
  user_id: string;
  channel_id: string;
  tokens_used: number;
  tokens_unit: 'prompt' | 'completion';
  currency: string;
  amount: number;
  status: 'pending' | 'processed' | 'failed';
  created_at: string;
}

// ============================================================================
// API响应类型
// ============================================================================

export interface ApiResponse<T = unknown> {
  success: boolean;
  data?: T;
  error?: ApiError;
  meta?: ResponseMeta;
  /** 后端因体积/条目上限截断结果时为 true（如公开源拉取超 UTF-16 体积闸） */
  truncated?: boolean;
}

export type ApiList<T> = ApiResponse<T[]> & {
  total?: number;
  page?: number;
  size?: number;
};

export interface OrderPageRequest {
  page: number;
  page_size: number;
}

export type ApiRecord = ApiResponse<Record<string, unknown>>;

export interface ApiError {
  code: string;
  message: string;
  details?: Record<string, unknown>;
  status: number;
}

export interface ResponseMeta {
  timestamp: string;
  request_id: string;
  version: string;
  prefect: string;
}

// ============================================================================
// Auth类型
// ============================================================================

export interface LoginRequest {
  email: string;
  password: string;
}

export interface RegisterRequest {
  email: string;
  password: string;
  username: string;
  confirm_password: string;
}

export interface AuthResponse {
  user: User;
  token: string;
  refresh_token: string;
}

export interface LoginResult {
  token: string;
  email: string;
  username: string;
  role: string;
  expires_at: number;
  require_2fa?: boolean;
  tmp_token?: string;
  recovery_codes?: string[];
  /** 首次启动的内置管理员用弱口令初始化：前端应强制跳转改密页 */
  must_change_password?: boolean;
}

export interface LoginCodeResult {
  sent?: boolean;
  expire_seconds?: number;
  require_2fa?: boolean;
  code?: string;
}

export interface RegisterResult {
  token: string;
  email: string;
  username?: string;
  role?: string;
  expires_at?: number;
  require_2fa?: boolean;
  tmp_token?: string;
}

export interface MessageResult {
  message?: string;
  success?: boolean;
  sent?: boolean;
  token?: string;
}

export interface RefreshTokenRequest {
  refresh_token: string;
}

// ============================================================================
// Dashboard类型
// ============================================================================

export interface DashboardStats {
  total_channels: number;
  active_channels: number;
  active_users: number;
  total_api_keys: number;
  monthly_usage: number;
  error_rate: number;
  avg_response_time: number;
}

export interface RealtimeMetrics {
  timestamp: string;
  metrics: {
    requests_per_second: number;
    active_connections: number;
    server_load: number;
    memory_usage: number;
    cpu_usage: number;
  };
  channels: {
    [channelId: string]: {
      status: string;
      requests_current: number;
      requests_failed: number;
      avg_latency: number;
    };
  };
}

export interface ChannelUsage {
  channel_id: string;
  channel_name: string;
  requests_today: number;
  tokens_today: number;
  current_load: number;
  status: string;
}

/**
 * 渠道下的一把 API Key（管理面 `mask_channel` 出口形态）。
 *
 * 后端只出口脱敏后的 `key_hint`（首 8 + 末 4），**绝不含明文**；编辑时新密钥
 * 由请求体 `api_keys` 单独提交（见 `ChannelKeyInputItem`）。
 */
export interface ChannelKeyItem {
  /// 稳定 id（新增时后端生成；编辑时按 id 定位，留空/无 key = 保持原密钥）
  id: string;
  /// 明文脱敏提示（如 `sk-abc...wxyz`），用于界面区分是哪把
  key_hint: string;
  /// enabled / disabled
  status?: string;
  /// 冷却截止时间（unix 秒）；null / 已过期 = 可用
  cooldown_until?: number | null;
  /// 最近一次失败原因（出口侧已脱敏）
  last_error?: string | null;
  /// 用户备注（可选，≤100 字；用于区分同一渠道下的多把 Key）
  note?: string;
}

/** 多 Key 编辑输入（请求体 `api_keys` 的一项，三态语义见后端 `ChannelKeyInput`） */
export interface ChannelKeyInputItem {
  /// 有 id 有 key = 替换；有 id 无 key = 保持（只改 enabled）；无 id 有 key = 新增
  id?: string;
  key?: string;
  enabled?: boolean;
  /// 用户备注（可选，≤100 字；空串 = 清除备注）
  note?: string;
  /// true = 删除该 id 的 Key
  delete?: boolean;
}

export interface ChannelItem {
  id: string;
  /** 展示用短编号（列表接口按创建顺序注入 1..N） */
  seq?: number;
  name: string;
  channel_type?: string;
  base_url?: string;
  /** 备用入口（同一上游的备用 base_url 列表，仅可信 HTTPS；按顺序尝试） */
  backup_base_urls?: string[];
  models?: string[];
  /// 上游 /models 自动发现并缓存的模型快照（"留空=全部"渠道调试下拉用）
  discovered_models?: string[];
  saved_manual_models?: string[];
  can_edit_model_scope?: boolean;
  /// 渠道状态（"enabled" / "disabled" 等）；后端始终返回
  status?: string;
  priority?: number;
  weight?: number;
  /** 脱敏后的密钥；空字符串 = 无密钥渠道（免鉴权上游）。
   *  多 Key 渠道该字段通常为空串，以 `api_keys` 为权威。 */
  api_key?: string;
  /** 多 API Key（脱敏形态：id + key_hint + status + 冷却/最近失败；不含明文）。
   *  缺省 / 空数组 = 未配置多 Key（可能回落 legacy `api_key`）。 */
  api_keys?: ChannelKeyItem[];
  /** 多 Key 数量（= api_keys 长度；legacy 单 Key 渠道为 0） */
  key_count?: number;
  failure_policy?: 'inherit' | 'request_only' | 'upstream_managed';
  model_mapping?: Record<string, string>;
  cost_pricing?: Record<string, { input_price?: number; output_price?: number; price_type?: string }>;
  /// Cloudflare account_id（仅 channel_type=cloudflare 时有值）
  account_id?: string;
  /// 上游特判（预置供应商卡片写入；手工新建 = 空对象）
  quirks?: ChannelQuirks | null;
  /// 插件渠道接管的 provider id（channel_type=plugin 时必填；serde(default)，老渠道空串）
  plugin_provider?: string;
  /// 余额查询方案（空 = 只试 OpenAI 计费端点）
  balance_scheme?: string;
  /// 最近一次余额查询的展示单位（USD / CNY / % / quota …）
  balance_unit?: string;
  created_at?: string | number;
  updated_at?: string;
  last_used_at?: number | null;
  last_error?: string | null;
  /// 最近一次连通性测试延迟（毫秒）；后端 Option 序列化为 null
  response_time?: number | null;
  /// 最近一次连通性测试时间戳（秒）；后端 Option 序列化为 null
  test_time?: number | null;
  /// 最近一次查询到的上游余额（美元）；后端 Option 序列化为 null
  balance?: number | null;
  /// 最近一次查询到的上游 credit；后端 Option 序列化为 null
  credit?: number | null;
  /// #32 PR3：周期余额巡检间隔（秒）。后端 `mask_channel` 三键**恒显式序列化**、
  /// 不带 `skip_serializing_if` ⇒ `null` 与「旧数据没这字段」是同一个状态，
  /// 一律按「未启用」渲染，**不能**区分成「未配置」，也不能画成「每 0 秒」。
  balance_query_interval_secs?: number | null;
  /// 上次**自动巡检查询**时间（unix **秒**）。手动「点击更新余额」刻意不写这条
  /// （只有 `channel::balance_refresh` 巡检写回），所以文案口径是「上次自动查询」，
  /// 并注明「由周期任务更新」——否则用户点了刷新却发现时间没动，会以为界面坏了。
  balance_last_query_at?: number | null;
  /// 上次自动巡检的失败文案（已过出口侧 `mask_error_text` 脱敏：截断 500、
  /// `Bearer <token>`/`sk-<alnum>` 打码；裸 JWT / 手机号不在拦围内，best-effort）。
  balance_last_error?: string | null;
}

export interface TokenItem {
  id: string;
  name: string;
  status?: string;
  used_quota?: number;
  model_limit?: string;
  created_at?: string;
  last_used_at?: string;
  /** 用量限额配置（对齐 Agent2API v3.6.1）：null = 不限制 */
  usageLimit?: TokenUsageLimit | null;
  /** 当前用量（每日/每周/每月/累计窗口 + 是否超限） */
  usage?: TokenUsageSnapshot;
  [key: string]: unknown;
}

/** 用量计量维度：Token 用量 / 请求次数（二选一） */
export type TokenUsageMetric = 'tokens' | 'requests';

/** 单把 Key 的用量限额（四项上限全空 = 不限制） */
export interface TokenUsageLimit {
  metric: TokenUsageMetric;
  daily?: number | null;
  weekly?: number | null;
  monthly?: number | null;
  total?: number | null;
}

/** 单个窗口的已用量 */
export interface TokenUsageWindow {
  tokens: number;
  requests: number;
  resetsAt?: number;
}

/** 当前用量快照（GET/PATCH 令牌响应里的 usage 字段） */
export interface TokenUsageSnapshot {
  daily: TokenUsageWindow;
  weekly: TokenUsageWindow;
  monthly: TokenUsageWindow;
  total: TokenUsageWindow;
  exceeded: boolean;
  exceededPeriod?: string | null;
  exceededReason?: string | null;
}

export interface TokenKeyResult {
  id?: string;
  plain_key?: string;
  key?: string;
}

export interface PriceEntry {
  model: string;
  prompt_price?: number;
  completion_price?: number;
  prompt_ratio?: number;
  completion_ratio?: number;
  [key: string]: unknown;
}

export interface GroupItem {
  purge_enabled?: boolean;
  name: string;
  ratio?: number;
  allowed_models?: string[] | string;
  description?: string;
  [key: string]: unknown;
}

export interface OrderItem {
  id?: string;
  trade_no?: string;
  user_id?: string;
  user_email?: string | null;
  user_username?: string | null;
  remark?: string | null;
  amount?: number;
  money?: number;
  quota?: number | null;
  method?: string;
  payment_method?: string;
  status?: string;
  created_at?: string;
  create_time?: number;
  paid_time?: number | null;
  recorded_paid_amount?: number | null;
  wallet_check?: {
    status: 'matched' | 'credited_pending' | 'mismatch' | 'not_recorded' | 'unavailable';
    receipt_quota?: string;
  };
  archived_at?: number | null;
  credited_quota?: number | null;
  manual_evidence?: { reference: string; reason: string; paid_cents: number; admin_id: string } | null;
  [key: string]: unknown;
}

export type MembershipTier = 'default' | 'plus' | 'pro';

export interface PlanItem {
  membership_tier?: MembershipTier | null;
  id: string;
  name: string;
  price?: number;
  /** 额度上限（配额单位；0 = 不限额度） */
  quota?: number;
  /** 有效期天数（0 = 永不过期） */
  duration_days?: number;
  group?: string;
  allowed_models?: string[] | null;
  description?: string;
  enabled?: boolean;
  /** 已按此套餐发放的 key 数 */
  issued_count?: number;
  created_at?: number;
  // ── 订阅化扩展（#85，对齐 new-api SubscriptionPlan）──────────────────
  /** 套餐类型：once（按量发 key，默认）/ subscription（时长订阅） */
  plan_type?: string;
  /** 订阅时长单位：year / month / day / hour / custom */
  duration_unit?: string;
  /** 订阅时长数值（custom 时忽略） */
  duration_value?: number;
  /** custom 时长的秒数 */
  custom_seconds?: number;
  /** 订阅总配额（0 = 不限） */
  total_amount?: number;
  /** 订阅配额周期重置：never / daily / weekly / monthly / custom */
  quota_reset_period?: string;
  /** custom 重置周期的秒数 */
  quota_reset_custom_seconds?: number;
  /** 是否允许余额购买订阅 */
  allow_balance_pay?: boolean;
  /** 订阅池耗尽后是否允许回退用户钱包 */
  allow_wallet_overflow?: boolean;
  /** 每用户最多购买次数（0 = 不限） */
  max_purchase_per_user?: number;
  /** 是否阻止同一套餐在仍有未用完额度时重复购买 */
  block_same_plan_overlap?: boolean;
  /** 购买后升级到的用户分组（空 = 不变） */
  upgrade_group?: string;
  /** 到期后回退到的分组（空 = 回退购买前分组） */
  downgrade_group?: string;
  /** 展示排序（升序） */
  sort_order?: number;
  /** 后端按精确用量套餐 ID 匹配时下发的计费倍率（Plus 0.85 / Pro 0.7225）；未匹配时缺失 */
  usage_pack_ratio?: number | null;
  [key: string]: unknown;
}

/** 用户订阅实例（#85，对齐 new-api UserSubscription） */
export interface UserSubscriptionItem {
  membership_tier?: MembershipTier | null;
  id: string;
  user_id: string;
  plan_id: string;
  /** 订阅总配额（0 = 不限） */
  amount_total: number;
  /** 已扣及暂时预占配额 */
  amount_used: number;
  /** 当前周期暂时预占的部分，是 amount_used 的子集；旧服务可能不提供 */
  amount_reserved?: number;
  start_time: number;
  end_time: number;
  /** active / expired / cancelled */
  status: string;
  /** balance / admin */
  source: string;
  last_reset_time: number;
  next_reset_time: number;
  upgrade_group: string;
  prev_user_group: string;
  downgrade_group: string;
  allow_wallet_overflow: boolean;
  created_at: number;
  updated_at: number;
  /** 展示快照（后端 sub_json 附加） */
  plan_name?: string;
  plan_price?: number;
  [key: string]: unknown;
}

export interface RedemptionItem {
  batch_id?: string;
  plan_id?: string;
  recipient_id?: string;
  id: string;
  code?: string;
  code_suffix?: string;
  name?: string;
  quota?: number;
  status?: number;
  used_by?: string | null;
  used_by_email?: string | null;
  claim_state?: 'pending' | 'posted';
  created_at?: number;
  used_at?: number | null;
  expires_at?: number;
  archived_at?: number;
}

/** 工单消息（is_me 以工单发起人视角标记） */
export interface TicketMessageItem {
  id: string;
  ticket_id: string;
  user_id: string;
  message: string;
  created_at: number;
  is_me: boolean;
  origin?: 'customer' | 'human_support' | 'automated_support' | 'ai_support' | 'operator_tool';
  [key: string]: unknown;
}

/** 工单（对齐 v2board Ticket） */
export interface TicketItem {
  id: string;
  user_id: string;
  subject: string;
  level: number;
  status: number;
  reply_status: number;
  created_at: number;
  updated_at: number;
  /** 详情接口附带的消息列表 */
  message?: TicketMessageItem[];
  human_requested_at?: number | null;
  ai_pending?: boolean;
  ai_review?: { turns: number; attempts: number; topics: string[]; reason?: string | null };
  support_outcome?: 'awaiting_user_confirmation' | 'human_required';
  /** 管理员详情才会带规则建议；此字段不属于对话。 */
  support_triage?: { state: 'draft_ready' | 'human_required'; reason: string; draft?: string };
  /** 管理端列表附带（邮箱由后端补时可选） */
  email?: string;
  [key: string]: unknown;
}

export interface AlertRule {
  [key: string]: unknown;
}

export interface AlertEvent {
  [key: string]: unknown;
}

export interface NotifyConfigItem {
  [key: string]: unknown;
}

export interface IpFilterEntry {
  [key: string]: unknown;
}

export interface CacheStatsItem {
  [key: string]: unknown;
}

export interface SystemMonitorItem {
  [key: string]: unknown;
}

export interface PricingSyncConfigItem {
  [key: string]: unknown;
}

export interface ExchangeRatesItem {
  [key: string]: unknown;
}

export interface HealthArchiveItem {
  [key: string]: unknown;
}

export interface IpFilterConfigItem {
  [key: string]: unknown;
}

export interface RateLimitConfigItem {
  [key: string]: unknown;
}

export interface SettingsItem {
  mappings?: unknown;
  usage?: unknown;
  limits?: unknown;
  notification?: unknown;
  [key: string]: unknown;
}

/** 一条在途请求（管理员日志页可见并可终止） */
export interface InflightRequestItem {
  id: string;
  user_id?: string | null;
  key_id?: string | null;
  model: string;
  channel_id?: string | null;
  channel_name?: string | null;
  source?: string;
  /** 开始时刻（unix 秒） */
  started_at: number;
  /** 已运行毫秒 */
  elapsed_ms: number;
  stream: boolean;
}

export interface ModelInfo {
  id: string;
  object?: string;
  owned_by?: string;
  context_length?: number | null;
  capabilities?: string[];
  [key: string]: unknown;
}

export interface ModelMetaOverride {
  owned_by: string;
  context_length?: number | null;
  /** 最大输出 token（对齐 A2A budget 右半 = models.dev `limit.output`） */
  max_output_tokens?: number | null;
  capabilities?: string[];
  /** 思考等级候选（可选，新后端提供；旧后端忽略该字段） */
  reasoning_levels?: string[];
  /**
   * 可见性判据覆盖（对齐 Agent2API 的 `visibility` 键）：`"hidden"` / `"shown"`，
   * 缺省 = 这家没有判据（前端归「未声明」）。
   */
  visibility?: string | null;
}

// ==================== 统一模型管理 ====================

/** 模型的一个承载方：渠道直连（`kind=account` 为旧账号池存量来源） */
export interface ManagedModelSource {
  /** channel（渠道） / account（旧账号池存量来源） */
  kind: string;
  /** 渠道 id */
  channel_id: string;
  /** 渠道名或账号名 */
  name: string;
  /** 账号 id（仅 kind=account） */
  account_id?: string;
  /** 来源细分（可选，新后端提供）：remote=远程拉取 / modelsdev=社区目录补齐 / manual=手动登记 */
  source?: string;
  /** Structural support in the admin direct-model test; absent on older snapshots. */
  supports_direct_model_test?: boolean;
}

/** 统一模型管理里的定价条目（对应后端 `pricing::ModelPrice`） */
export interface ManagedModelPrice {
  model_name: string;
  input_price: number;
  output_price: number;
  cache_price?: number | null;
  price_type: string;
}

/** 一条别名映射（带开关状态） */
export interface AliasEntry {
  alias: string;
  target: string;
  /** 关掉的别名仍出现在清单里，但不参与改名 */
  enabled: boolean;
  /** 映射级思考等级（None = 未设置） */
  reasoning_effort?: string | null;
}

/** 聚合后的单行模型：粒度是 (provider, model_id) */
export interface ManagedModel {
  provider: string;
  provider_label: string;
  id: string;
  /**
   * 逐模型清单来源（对齐 Agent2API per-model `source` 三态/四档）：
   * `manual`（手动登记）> `remote`（上游目录/发现拉回）> `builtin`（渠道声明/账号白名单）
   * > `modelsdev`（仅 models.dev 元数据兜底）。后端 `ManageModel.source` 总会下发一档
   * （build 收尾把空串补成 `modelsdev`）；旧后端可能不带 → 前端按空串兜底。
   */
  source?: string;
  /**
   * 派生启用态（对齐 Agent2API rowEnabled）：默认绑定开着 **或** 任一条别名开着即为 true。
   * 存储仍是 model_rules.disabled（零迁移），此值由后端 `build_view` 收尾时派生。
   */
  enabled: boolean;
  /**
   * 默认绑定（id→id 自映射）那颗开关 = `!model_rules.is_disabled(provider, id)`。
   * 「映射」列首颗 chip 用它，写入仍走 `POST /api/models/state`（SPEC §2.1）。
   */
  default_enabled: boolean;
  sources: ManagedModelSource[];
  owned_by: string;
  context_length?: number | null;
  /** 最大输出 token（后端 models.dev \limit.output\；缺省 = 未声明） */
  max_output_tokens?: number | null;
  capabilities: string[];
  /**
   * 能力/上下文取数来源标记（后端 Phase1-A4 `cap_sources`：builtin < modelsdev
   * < plugin < user；字段级 null = 无读数）。#51 P1#4：caps 列据此上色/悬停显示可信度。旧后端可能不下发。
   *
   * `plugin` = 插件/供应商目录申报（`plugin_host::model_catalog`，由插件
   * `models.refresh` 回报、按 provider 取各账号最大值）：账号型供应商
   * （小浣熊一类）的上下文/输出上限只可能来自这一档。
   */
  cap_sources?: {
    context_length?: string | null;
    /** 最大输出 token 的来源标记（user / plugin / modelsdev / null） */
    max_output_tokens?: string | null;
    capabilities?: Record<string, string>;
    reasoning_levels?: unknown;
  } | null;
  /**
   * 能力三态生效值（后端 `capability_flags`，六键；null = 「不知道」≠「不支持」）。
   * #51 P1#2：caps 列补显 maxOutputTokens（输入上下文用 context_length）。
  * 2026-11-24：输出上限改由后端 `max_output_tokens` 下发（models.dev
  * `limit.output`）；capability_flags.maxOutputTokens 是「能力位覆盖」，
   * 后端从未下发过，budget 列此前右半恒为「未声明」。
   */
  capability_flags?: {
    maxInputTokens?: number | null;
    maxOutputTokens?: number | null;
    supportsToolCall?: boolean | null;
    supportsImages?: boolean | null;
    supportsVideo?: boolean | null;
    supportsReasoning?: boolean | null;
  } | null;
  /** 被用户覆盖的能力键（管理页「已改」标记；空/缺省 = 全部继承） */
  cap_overrides?: string[];
  /**
   * 思考档位（对齐 A2A 3.6.1 `ManageModel.reasoningLevels`）：这家自己声明的
   * 档位 > models.dev effort 列表 > 未声明（空数组）。前端据此渲染只读档位表，
   * 映射弹窗据此收窄候选。空数组 = 未声明（不是「一档都没有」，见 reasoning_source）。
   */
  reasoning_levels?: string[];
  /** 默认思考档位（与 reasoning_levels 同源；缺省 = 未声明） */
  reasoning_default_level?: string | null;
  /** 固定思考档位（只有一档时；缺省 = 无固定档） */
  reasoning_fixed_level?: string | null;
  /** 思考档位来源三态（`upstream` / `modelsdev` / `undeclared`） */
  reasoning_source?: string | null;
  /** 工具调用模式（native / emulated / disabled；缺省 = 未声明） */
  tool_calling_mode?: string | null;
  /** 定价条目（未定价为 null） */
  price?: ManagedModelPrice | null;
  /** 模型倍率（缺省 1.0） */
  model_ratio: number;
  /**
   * 峰谷计价信息（对齐 A2A 3.6.1 `inPeak` / `peak`）：`null` = 这家不受峰谷影响；
   * 否则 `{kind, inPeak, factor}`（DeepSeek 工作日高峰 2×、Ollama 12–18 点）。
   * 自动识别自定义 DeepSeek（预设键 / baseUrl 含 api.deepseek.com）。
   */
  peak?: { kind: string; inPeak: boolean; factor: number } | null;
  /**
   * 可见性判据（对齐 Agent2API `providers/<kind>/models.rs` 的 `visibility` 键）。
   * `"hidden"` = 上游能列出、官方客户端不展示；`"shown"` = 会展示；
   * 缺省（键缺失）= 这家没有判据（前端归「未声明」）。
   * 来源是管理员元信息覆盖（`model_meta:{model}`），后端透出。
   */
  visibility?: string;
  /** 该模型的对外别名 */
  aliases: string[];
  /** 别名明细（含开关）。老后端不返回时前端回退到 aliases 合成 */
  alias_entries?: AliasEntry[];
}

/** 左栏 provider 分组 */
export interface ManagedProviderGroup {
  id: string;
  label: string;
  total: number;
  enabled: number;
  /** 是否来自账号池 */
  account: boolean;
}

/** 统一模型管理完整视图 */
export interface ManageView {
  providers: ManagedProviderGroup[];
  models: ManagedModel[];
  /** Admin only: direct request IDs advertised by the saved channel snapshot. */
  published_request_ids?: string[];
  /**
   * 逐条映射（后端 `view_json` 的 `"mappings"` 键 = `ManageView.mapping_entries`，
   * **数组**，含 provider 维度 / 关闭 / 悬空）。
   *
   * 注意形状：后端 T5 起把 `mappings` 改成了数组，旧的扁平对象搬到了
   * `mappingsFlat`。此处按后端实际下发声明为数组；只读扁平对象的地方
   * （如 `RatioPanel` 的候选并集）必须读 `mappingsFlat`，否则
   * `Object.keys(数组)` 会拿到 `"0"/"1"` 下标串并当成模型名。
   */
  mappings: Array<{
    alias: string;
    target: string;
    provider?: string | null;
    enabled?: boolean;
    dangling?: boolean;
    reasoning?: string | null;
    is_default?: boolean;
    carried?: boolean;
  }>;
  /** 旧扁平表 `{alias: target}`（后端 `view_json` 的 `"mappingsFlat"` 键） */
  mappingsFlat?: Record<string, string>;
  /** 未定价的模型数 */
  unpriced: number;
  /**
   * 后端 `capability_store_ready`（camelCase `capabilityStoreReady`）。
   * false = 能力三态存储未初始化，覆盖写入一律 500；管理页必须显示出来。
   */
  capabilityStoreReady?: boolean;
  /**
   * 后端标记的悬空映射（后端 `dangling`；目标模型不在清单里）。
   * #51 P1#8：后端字段名是 `dangling`，旧前端误读 `dangling_mappings` 只能自行推断。
   */
  dangling?: Array<{ alias: string; target: string; provider?: string | null; dangling?: boolean }>;
  /** 旧后端/旧前端遗留字段名：后端标记的悬空映射（现后端改发 `dangling`） */
  dangling_mappings?: Array<{ alias: string; target: string }>;
}

// ==================== 模型测试（POST /api/models/test） ====================

/** 模型测试请求（钉 provider+model，可选钉账号/渠道） */
export interface ModelTestPayload {
  provider: string;
  model: string;
  account_id?: string;
  /** 插件账号路径上游模型 ID（缺省由后端按 public_model 绑定反查或回落 model）。 */
  model_id?: string;
  /** 插件账号路径公开别名（与 account_id 搭配使用）。 */
  public_model?: string;
  channel_id?: string;
  prompt?: string;
  system_prompt?: string;
  reasoning_effort?: string;
  stream?: boolean;
  /**
   * 对话协议（#60 / #54 后端）：chat_completions（默认，原生链路）/ responses（OpenAI
   * Responses 透传）/ anthropic（按 Anthropic 线格式构造）。缺省 = chat_completions。
   */
  protocol?:
    | 'chat_completions'
    | 'responses'
    | 'anthropic'
    | 'images_generations'
    | 'images_edits'
    | 'embeddings';
  /** 图片编辑测试参考图（data URL 或 {image_url}），最多 4 张；仅 images_edits 使用。 */
  images?: Array<string | { image_url: string }>;
  /** 生图尺寸：auto / 省略 = 上游默认，否则 WxH。 */
  size?: string;
  /** 后台任务取消句柄（POST /api/stats/requests/terminate?id=...）。 */
  test_id?: string;
  /**
   * 测试出口（#60 / #54 后端）：direct / pool:<id> / node:<id> / 代理 URL；
   * 缺省 = 跟随账号自身代理 / 渠道默认直连（不传）。
   */
  proxy?: string;
  /** `proxy` 的别名（A2A 叫「测试节点」）；与 proxy 同时给出时 proxy 优先。 */
  node?: string;
  /**
   * 单次测试超时（秒，A2A 口径 10..=600，缺省 = 180）。
   * 批量测试弹窗与单模型测试共用同一 `/api/models/test` 端点。
   */
  timeout_secs?: number;
}

/** 实际承载本次测试的来源 */
export interface ModelTestSource {
  kind: string;
  channel_id: string;
  name: string;
  account_id?: string | null;
}

/** 模型测试结构化结论（HTTP 恒 200，成败看 ok） */
export interface ModelTestResult {
  ok: boolean;
  error?: string;
  /** 上游 HTTP 状态（失败时给出，用于下一步建议） */
  status?: number;
  /** 管理模型测试已识别的错误码（routing_cooldown / cancelled / unsupported 等）。 */
  error_code?: string;
  reply?: string;
  reasoning?: string;
  upstream_model?: string;
  duration_ms?: number;
  ttfb_ms?: number | null;
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  stream?: boolean;
  protocol?: string;
  /** 非对话（图片生成/编辑）摘要与可预览图 */
  count?: number;
  mime?: string;
  width?: number | null;
  height?: number | null;
  revised_prompt?: string | null;
  image?: string | null;
  /** 嵌入结果摘要 */
  dimension?: number;
  embedding_preview?: number[];
  source?: ModelTestSource;
}

/**
 * POST /api/auth/totp/setup 响应。
 *
 * 后端实际只发 `secret` + `otpauth_uri` + `qr_content`（`src/api/admin/auth.rs:1558-1561`）。
 * `otpauth_url` 是 A2A 侧的别名，AIGX **从不下发**——早前这里把它声明成必填 string，
 * 读点一旦只认它就会拿到 `undefined`（现有读点 `otpauth_uri || otpauth_url` 侥幸没踩到）。
 */
export interface TotpSetupResult {
  secret: string;
  /** 后端下发的 otpauth URI（扫码用） */
  otpauth_uri?: string;
  /** 同一份 otpauth URI 的别名（后端同发；qr 前端可用） */
  qr_content?: string;
  /** 旧字段名：AIGX 不下发，仅为兼容保留 */
  otpauth_url?: string;
}

export interface TotpEnableResult {
  recovery_codes?: string[];
  [key: string]: unknown;
}

export interface TotpDisableResult {
  success?: boolean;
  [key: string]: unknown;
}

export interface PlaygroundChatRequest {
  channel_id?: string;
  protocol?: string;
  model?: string;
  message?: string | unknown;
  history?: unknown[];
  stream?: boolean;
  temperature?: number;
  max_tokens?: number;
  system_prompt?: string;
  /** Playground V2 Completions 模式：顶层 prompt（缺省走 chat messages） */
  prompt?: string;
  top_p?: number;
  presence_penalty?: number;
  frequency_penalty?: number;
  response_format?: unknown;
  json_mode?: boolean;
  [key: string]: unknown;
}

export interface PlaygroundChatResult {
  stream?: Array<{ content?: string }>;
  data?: { content?: string; error?: string; usage?: unknown };
  error?: string;
  success?: boolean;
}

/**
 * 流式用量收尾（OpenAI `stream_options.include_usage` 终帧 / 后端汇总帧）。
 *
 * `estimated`（#24，接 #21-B）：后端账号池归一化链路在流尾**合成**的 usage 是
 * 估算值——prompt 优先用上游回报真值、缺失才走 `count_chat_prompt` 估算，
 * completion 同理回退到对输出文本 `count_text`；两者都齐才写这一帧。合成场景
 * 帧里带顶层 `estimated: true`，上游回报真值时**不写**该键。UI 据此画角标，
 * 让用户分得清「扣费同源估算」与「上游真值」。
 */
export interface ChatStreamUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  /** true = 后端估算（非上游回报）；缺省/未带 = 上游真值 */
  estimated?: boolean;
}

/**
 * 单条 tool_call 增量（已由适配层归一化）。
 * 流式协议里同一次调用按 `index` 分片下发：首帧带 id/name，后续帧只带
 * arguments 分片；结果（role:tool 回灌）可能以 result/output 字段出现。
 */
export interface ToolCallDelta {
  index: number;
  id?: string;
  name?: string;
  arguments?: string;
  result?: string;
}

/** UI 侧聚合后的工具调用（分片已拼接；result 由回灌层落地后填充）。 */
export interface ToolCallState {
  index: number;
  id?: string;
  name?: string;
  arguments: string;
  result?: string;
}

/** 工具调用卡片状态（流式 / 完成 / 中断 / 错误） */
export type ToolCallCardState = 'streaming' | 'done' | 'interrupted' | 'error';

/**
 * 真·流式回调：SSE 每解析到一个增量（OpenAI delta / Anthropic delta.text）
 * 立即回调一次。isEnd 标记 [DONE] / message_stop 帧。
 * kind 区分内容增量：reasoning 为深度思考（DeepSeek 式折叠面板），
 * content 为正文，tool_call 为工具调用分片，usage 为用量收尾。
 * error/end 帧沿用 content。
 */
export type ChatStreamDelta = {
  content: string;
  isEnd: boolean;
  kind?: 'content' | 'reasoning' | 'tool_call' | 'usage' | 'error';
  /** kind = tool_call 时的归一化分片 */
  toolCall?: ToolCallDelta;
  /** kind = usage 时的用量 */
  usage?: ChatStreamUsage;
};

export type ChatStreamCallback = (delta: ChatStreamDelta) => void;

export interface UsageSummaryItem {
  [key: string]: unknown;
}

export interface TrendItem {
  [key: string]: unknown;
}

export interface DashboardItem {
  [key: string]: unknown;
}

// ── 调度实时状态（/api/dashboard/scheduler_status）──────────────────────

export interface SchedulerBreakerItem {
  state: 'open' | 'halfopen' | 'closed';
  failure_count: number;
  failure_type: string | null;
  cooldown_remaining_secs: number;
  rate_limit_remaining_secs: number;
  probe_in_flight: boolean;
}

export interface SchedulerHealthItem {
  auth_ok: boolean;
  balance_status: string;
  overall_error_rate: number;
  overall_avg_latency_ms: number;
  last_error: string | null;
}

export interface SchedulerAimdItem {
  current_limit: number;
  state: string;
}

export interface SchedulerArchiveItem {
  success: number;
  failure: number;
  trips: number;
  success_rate: number;
  p95_ms: number;
  last_error: string | null;
}

export interface SchedulerChannelItem {
  id: string;
  name: string;
  enabled: boolean;
  channel_type: string;
  priority: number;
  weight: number;
  models: string[];
  status: string;
  breaker: SchedulerBreakerItem | null;
  health: SchedulerHealthItem | null;
  aimd: SchedulerAimdItem | null;
  archive: SchedulerArchiveItem | null;
}

export interface SchedulerStatusItem {
  scheduler: {
    health_weight: number;
    cost_weight: number;
    rpm_weight: number;
  };
  channels: SchedulerChannelItem[];
}

// ============================================================================
// 提示词翻译
// ============================================================================

/** 提示词翻译请求项（index 对应原始数组下标） */
export interface PromptTranslateItem {
  index: number;
  content: string;
}

/** 提示词翻译结果（translated 仅含实际翻译的条目） */
export interface PromptTranslateResult {
  translated: PromptTranslateItem[];
}

/** 公开提示词源条目（/api/prompts/fetch 返回的 data 元素） */
export interface PromptSourceItem {
  name: string;
  content: string;
  tags: string[];
  source: string;
}

/** 公开提示词源列表项（/api/prompts/sources） */
export interface PromptSource {
  id: string;
  name: string;
  description: string;
  repo: string;
}

// ============================================================================
// 分页类型
// ============================================================================

export interface PaginationParams {
  page: number;
  limit: number;
  offset?: number;
}

export interface PaginationResponse<T> {
  data: T[];
  pagination: {
    total: number;
    page: number;
    limit: number;
    total_pages: number;
    has_next: boolean;
    has_prev: boolean;
  };
}

// ============================================================================
// 实用工具类型
// ============================================================================

export type ID = string;
export type UUID = string;

export interface DateTimeRange {
  start: Date;
  end: Date;
}

export interface PaginationOptions {
  page?: number;
  limit?: number;
  sortBy?: string;
  sortOrder?: 'asc' | 'desc';
}

export interface PaginatedResult<T> {
  items: T[];
  total: number;
  page: number;
  totalPages: number;
  limit: number;
}

// ============================================================================
// 状态管理类型
// ============================================================================

export interface AppState {
  user: User | null;
  isAuthenticated: boolean;
  loading: boolean;
  theme: 'light' | 'dark' | 'system';
  notifications: Notification[];
}

export interface Notification {
  id: string;
  type: 'success' | 'error' | 'warning' | 'info';
  title: string;
  message: string;
  timestamp: string;
  duration?: number;
}

// ============================================================================
// 表单类型
// ============================================================================

export interface FormValues<T> {
  values: T;
  errors: Record<string, string>;
  touched: Record<string, boolean>;
  isValid: boolean;
  isSubmitting: boolean;
}

export type FormErrors<T> = {
  [K in keyof T]?: string[];
};

// ============================================================================
// 图表数据类型
// ============================================================================

export interface ChartDataPoint {
  label: string;
  value: number;
  original?: unknown;
}

export interface ChartConfig {
  type: 'line' | 'bar' | 'pie' | 'doughnut';
  title: string;
  data: ChartDataPoint[];
  options?: ChartOptions;
}

export interface ChartOptions {
  height?: number;
  width?: number;
  responsive: boolean;
  padding?: number;
}

/** 网络代理池条目（GET/POST /api/proxy-pool） */
export interface ProxyPoolItem {
  id: string;
  name: string;
  enabled: boolean;
  /** 来源：`manual`（手填）/ `clash`（从 Clash Verge 镜像而来） */
  source?: string;
  /** clash 来源条目的监听器 uid（manual 来源缺省） */
  listener_uid?: string;
  /** http / https / socks5 */
  protocol: string;
  host: string;
  port: number;
  username: string;
  /** 密码不回传，只回是否设置（编辑时留空 = 保留旧值） */
  has_password: boolean;
  /** clash 镜像条目只读（只能到 Clash 里删），对齐 A2A canRemoveItem */
  deletable?: boolean;
  createdAt?: number;
  updatedAt?: number;
  /** 上次测试结果（历史事实，不参与选路） */
  lastTest?: {
    success: boolean;
    ip: string;
    duration_ms: number;
    error?: string | null;
    tested_at: number;
  } | null;
  /** 引用它的账号（删除确认提示用） */
  usedBy?: Array<{ id: string; name: string; enabled: boolean }>;
}

/** 代理池列表响应（写操作也回整份，前端就地替换） */
export interface ProxyPoolResult {
  items?: ProxyPoolItem[];
  total?: number;
  entry?: ProxyPoolItem;
  [key: string]: unknown;
}

/** 代理连通性测试结果 */
export interface ProxyTestResult {
  success: boolean;
  status?: number | null;
  ip?: string;
  duration_ms?: number;
  error?: string | null;
  /** 测的是哪个出口（描述串，不含认证信息） */
  proxy?: string | null;
  saveError?: string | null;
}

/** 代理连通性测试设置（GET/POST /api/proxies/settings，A2A 对齐） */
export interface ProxySettings {
  testUrl: string;
  defaults?: { testUrl?: string };
}

/** 系统代理快照（GET /api/proxies/system；`proxy: null` = 未配置） */
export interface SystemProxySnapshot {
  proxy: {
    source: 'custom';
    protocol: 'http' | 'socks5';
    host: string;
    port: number;
    username?: string;
    password?: string;
  } | null;
}

/** AI 助手工具条目（GET /api/agent/settings） */
export interface AgentToolItem {
  name: string;
  label?: string;
  description: string;
  risk: string;
}

/** AI 助手设置（模型 / 提示词 / 工具开关 / 轮数） */
export interface AgentSettingsItem {
  ticketAutoReply?: boolean;
  enabled: boolean;
  model: string;
  channel: string;
  maxTurns: number;
  approvalTimeoutSecs: number;
  maxHistory: number;
  reasoningEffort?: string | null;
  systemPrompt: string;
  disabledTools: string[];
  tools: AgentToolItem[];
}

/**
 * 聊天功能设置（GET/PUT /api/chat/settings，#10/#11）。
 * 字段对齐后端 `src/config.rs` ChatConfig（camel 出、snake 入由 api 层封装）。
 * 保存即热生效（title.rs 每次生成前重读配置，无需重启）。
 */
export interface ChatSettingsItem {
  /** 会话 LLM 自动标题开关（默认关，与 agent.enabled 同口径） */
  autoTitle: boolean;
  /** 标题生成模型（空 = 自动发现启用+已定价模型） */
  titleModel: string;
  /** 标题生成锁定渠道（空 = 走全局调度） */
  titleChannel: string;
  /** 首条用户消息发给模型的最大字符数（默认 500，超出截断；后端不 clamp，前端兜底 ≥1，0 会被 400） */
  titlePromptChars: number;
}

/** 网关设置（监听地址 / CORS / 反代信任） */
export interface GatewaySettingsItem {
  host: string;
  port: number;
  corsOrigins: string[];
  trustProxyHeaders: boolean;
  restartRequired?: boolean;
}

/** 安全策略（GET/PUT /api/security/policy；对照 Agent2API「设置 → 安全」） */
export interface SecurityPolicyItem {
  /** 是否启用「连续失败锁定」 */
  lockoutEnabled: boolean;
  /** 连续失败达该次数即锁定来源 IP */
  failThreshold: number;
  /** 锁定时长（分钟）；改后需重启服务生效 */
  lockMinutes: number;
  /** 同一 IP 每分钟允许的登录尝试次数 */
  rateLimitPerMinute: number;
  /** 是否要求登录/注册前完成机器人校验（ALTCHA / Turnstile） */
  captchaEnabled: boolean;
  /** 机器人校验提供方：altcha（默认，自托管）/ turnstile（Cloudflare） */
  captchaProvider?: 'altcha' | 'turnstile';
  /** Turnstile site key（公开） */
  turnstileSiteKey?: string;
  /** Turnstile secret 是否已配置（明文不回显） */
  turnstileSecretSet?: boolean;
  /** 保存后需重启才生效的字段名（当前为 lockMinutes） */
  restartRequiredFields?: string[];
}

/** 调试模式 · 一条上游原始报文（GET /api/debug/traffic；请求侧 + 错误路径响应侧） */
export interface DebugTrafficEntry {
  /** 关联键：请求日志 id（详情 `?id=` 查询用；旧记录可能缺省） */
  id?: string;
  /** 记录时刻（毫秒 Unix 时间戳） */
  ts: number;
  /** 关联的请求 id（与请求日志同值） */
  request_id: string;
  /** 实际请求的上游模型真名（别名映射之后） */
  model: string;
  /** 实际承载的账号 id（账号型渠道才有） */
  account_id?: string;
  /** HTTP 方法 */
  method: string;
  /** 上游 URL（**已脱敏**） */
  url: string;
  /** 发给上游的请求头（**已脱敏**） */
  headers: Record<string, string>;
  /** 发给上游的请求体（超长已截断、凭据字段已脱敏） */
  body?: string;
  /** 请求体是否被截断 */
  truncated?: boolean;
  /** 上游响应状态码（未收到响应时缺省） */
  response_status?: number;
  /** 上游响应头（**已脱敏**） */
  response_headers?: Record<string, string>;
  /** 上游响应体（仅错误路径抓取，**已脱敏**） */
  response_body?: string;
}

/**
 * 调试模式 · 单条详情（GET /api/debug/traffic?id=；字段对齐 Agent2API
 * `detail_payload`，camelCase）。
 */
export interface DebugTrafficDetail {
  id: string;
  requestId: string;
  ts: number;
  method: string;
  url: string;
  model: string;
  accountId?: string | null;
  requestHeaders: Record<string, unknown>;
  requestBody?: string | null;
  status?: number | null;
  responseHeaders?: Record<string, unknown> | null;
  responseBody?: string | null;
  truncated: boolean;
}

/** 调试模式缓冲概览（GET /api/debug/traffic） */
export interface DebugTrafficView {
  /** 开关是否开启（关闭时 buffer 为空） */
  enabled: boolean;
  /** 环形缓冲上限条数 */
  maxEntries: number;
  /** 单条请求体截断上限（字节） */
  maxBodyBytes: number;
  /** 累计被挤掉的条数 */
  dropped: number;
  /** 最近抓到的报文（最新在前） */
  entries: DebugTrafficEntry[];
}

/** models.dev 模型元数据状态（GET/PUT /api/models/metadata；对照 Agent2API 同名端点） */
export interface ModelMetadataStatus {
  /** 补齐开关（默认开；关闭 = 不刷新也不参与补值） */
  enabled: boolean;
  /** 目录生成/刷新时刻（毫秒时间戳；内嵌快照带原值） */
  updatedAt: number | null;
  /** 已装载条目数 */
  count: number;
  /** 来源标识（embedded / cache / https://models.dev） */
  source: string;
}

/** 手动刷新结果（POST /api/models/metadata/refresh；恒 2xx，状态看 status） */
export interface ModelMetadataRefreshResult {
  status: 'refreshed' | 'disabled' | 'skipped' | 'failed';
  message?: string | null;
  count: number;
  metadata?: ModelMetadataStatus;
}

/** 路由策略（GET/PUT /api/routing；对照 Agent2API「设置 → 路由」） */
export type RouteStrategy = 'weighted' | 'round_robin' | 'ranked' | 'order' | 'provider';
export type StickyMode = 'auto' | 'session' | 'turn' | 'off';
/**
 * 生效优先级（对齐 Agent2API 3.6.1 `RoutingPriority` / `sticky_beats_order`）：
 * - `sticky`：会话粘滞 > 消耗顺序（亲和命中置顶，默认）
 * - `consumption`：消耗顺序 > 会话粘滞（命中非首位时让位）
 */
export type RoutingPriority = 'sticky' | 'consumption';

export interface BreakerPolicyItem {
  enabled: boolean;
  threshold: number;
  cooldown_secs: number;
  success_threshold: number;
}

export interface SchedulerWeightsItem {
  health_weight: number;
  cost_weight: number;
  rpm_weight: number;
}

export interface RoutingPolicyItem {
  strategy: RouteStrategy;
  sticky: StickyMode;
  /** 生效优先级（会话粘滞 vs 消耗顺序；A2A 3.6.1）。缺省视为 `sticky` */
  priority?: RoutingPriority;
  breaker: BreakerPolicyItem;
  scheduler_weights: SchedulerWeightsItem;
  /** Legacy servers omit this default-off Chat Completions feature. */
  provider_prefixed_models?: boolean;
  runtime?: {
    affinity_entries?: number;
    breaker_open?: number;
    breaker_halfopen?: number;
  };
}

/**
 * 路由队列预演条目（GET /api/routing/queue；对照 Agent2API「设置 → 路由 → 候选队列」）。
 *
 * 与 A2A `routing-types.ts::RouteEntry` 逐字段对照：`id / name / provider /
 * providerLabel / state / reason / priority` 齐；A2A 的 `candidateId` /
 * `memberId` / `model` / `resetAt` 是**账号级**候选才有的字段 —— AIGX 的候选是
 * 渠道级（账号身份在选号时才确定），故不下发、这里也不声明（不伪造）。
 */
export interface RoutingQueueEntryItem {
  id: string;
  name: string;
  provider: string;
  /** 提供商展示名（A2A 同名；缺省 = 旧后端，界面回落 `provider`） */
  providerLabel?: string;
  /** 断路器状态：closed / open / halfopen */
  state: string;
  /** 被挡原因；旧服务器只提供可读文案。 */
  reason?: string;
  reasonCode?: string;
  /** 渠道优先级（排序的第一顺位依据，A2A 同名） */
  priority?: number;
}

export type RoutingPreviewState = 'available' | 'not_declared' | 'unavailable' | 'filtered_by_profile';

/** 路由队列预演结果（GET /api/routing/queue?model=xxx；只读预演，不推进轮询游标） */
export interface RoutingQueueItem {
  strategy: RouteStrategy;
  sticky: StickyMode;
  /** 生效优先级（会话粘滞 vs 消耗顺序；A2A 3.6.1）。缺省视为 `sticky` */
  priority?: RoutingPriority;
  /** 点名的模型；`null` = 不限模型的全局队列（A2A 同语义：省略 model 时展开全部） */
  model: string | null;
  /** 旧兼容字段：档案裁剪前存在可用渠道。 */
  modelKnown?: boolean;
  previewState?: RoutingPreviewState;
  /** 静态排序后的首选渠道 id（round_robin 下实际首挑由游标决定，见界面提示） */
  pickedId: string | null;
  ordered: RoutingQueueEntryItem[];
  blocked: RoutingQueueEntryItem[];
}

/** 系统提示词注入（GET/PUT /api/gateway/prompt；对照 Agent2API 网关设置） */
export type PromptMode = 'passthrough' | 'custom' | 'append' | 'prepend' | 'strip';

export interface GatewayPromptItem {
  mode: PromptMode;
  text: string;
  /** 按模型覆盖（键 = 模型名；命中则整条替代全局 mode/text） */
  models?: Record<string, { mode: PromptMode; text: string }>;
  /** 按提供商覆盖（键 = 账号 provider 名或渠道类型名；优先级：模型 > 提供商 > 全局） */
  providers?: Record<string, { mode: PromptMode; text: string }>;
  developer_role_compat?: boolean;
  /** custom 模式下清理 user 消息里的行为区块（Magpie replace_reminders） */
  replace_reminders?: boolean;
  /** 网关自带提示词逐家开关（键 = provider id；缺省 = 装） */
  gateway?: Record<string, boolean>;
  /** 网关自带提示词三段正文覆盖（缺段 = 官方原文） */
  gateway_text?: Record<string, { identity?: string; stable?: string; dynamic?: string }>;
}

/** 指纹脱敏命中统计（随 GET /api/sanitize 下发；进程内计数，重启归零） */
export interface SanitizeStats {
  /** 进入净化的请求数 */
  hits: number;
  /** 实际应用的改写次数 */
  rewrites: number;
}

/** 额外脱敏请求头名单（GET/PUT /api/sanitize） */
export interface SanitizeHeadersItem {
  extra_headers: string[];
  /** 只读统计：仅 GET 返回，PUT 回显时可缺省 */
  stats?: SanitizeStats;
}

/** 存储概览（GET /api/storage） */
export interface StorageOverviewItem {
  total_keys: number;
  groups: Record<string, number>;
  db_size_bytes: number | null;
  data_dir: string;
}

/** 备份导入结果（POST /api/backup/import） */
export interface BackupImportResult {
  written: number;
  skipped: number;
  pre_import_backup: string;
}

/** 服务器自动更新状态（GET /api/update/status） */
export interface UpdateStatusItem {
  currentVersion: string;
  latestVersion: string | null;
  hasUpdate: boolean | null;
  comparison: 'newer' | 'older' | 'same' | null;
  releaseName?: string | null;
  notes?: string | null;
  publishedAt?: string | null;
  pageUrl?: string | null;
  prerelease?: boolean;
  bundle?: { name: string; size: number; url: string } | null;
  checksumAvailable?: boolean;
  checkedAt: number;
  lastError?: string | null;
  retryAt: number;
  checking: boolean;
  applying: boolean;
  pendingRestart: boolean;
  download?: {
    active: boolean;
    done: boolean;
    received: number;
    total: number;
    percent: number;
    error?: string;
  } | null;
  supported: boolean;
  writable: boolean;
  backupAvailable: boolean;
  downloadDir: string;
  repository: string;
  apiBase: string;
  appliedVersion?: string | null;
  appliedAt?: number;
  /** 本进程启动时间（unix 秒）：exec 自重启不换 PID，前端靠它的变化判定新进程已起 */
  startedAt: number;
  /** 重启请求计数（每次点重启 +1，跨进程持久化） */
  restartEpoch: number;
  /** 最近一次 exec 自重启的失败原因（成功重启后被新进程清空） */
  restartError?: string | null;
  /** static/version.json 里的前端版本（旧构建可能没有） */
  staticVersion?: string | null;
  /** static 版本与后端二进制版本不一致（半更新） */
  versionMismatch?: boolean;
  /** 跑在容器里（原地更新/重启不可靠，应拉新镜像） */
  containerized?: boolean;
  /** 刚检查过（处于最短检查间隔冷却内） */
  recentlyChecked?: boolean;
  /** 冷却剩余秒数 */
  retryAfterSecs?: number;
}

/** 自动更新配置（GET/PUT /api/update/settings，token 为脱敏值） */
export interface UpdateSettingsItem {
  enabled: boolean;
  /** 旧契约镜像字段：检查计划的权威来源是定时任务 `updateCheck` */
  auto_check: boolean;
  auto_apply: boolean;
  /** 旧契约镜像字段（小时）：真正的间隔见定时任务 `updateCheck.interval`（分钟） */
  interval_hours: number;
  repo: string;
  api_base: string;
  include_prerelease: boolean;
  proxy: string;
  token: string;
  tokenConfigured: boolean;
  restart_after_apply: boolean;
  /** GitHub 加速源模式：auto（官方优先、失败回退）/ official / accelerated */
  github_mode: 'auto' | 'official' | 'accelerated';
  /** accelerated 模式下首选的加速源（必须在 github_mirrors 里启用） */
  github_mirror_url: string;
  /** 加速源列表（前缀式；最多 6 个） */
  github_mirrors: { url: string; enabled: boolean; supports_api: boolean }[];
  supported: boolean;
  currentVersion: string;
}

/**
 * 间隔型定时任务的一条任务项（GET /api/scheduled-tasks）。
 * 对应后端 `scheduled_tasks::task_json`。
 *
 * ─── 两类任务（区别是「谁来执行」）───
 *   - `runner: "backend"`：凭证维护 / 模型刷新 / 版本检查，后端调度循环执行，
 *     有 lastRunAt / nextRunAt 等运行状态，界面可「立即执行」。其中
 *     `updateCheck` 的配置入口在「更新」页（检查计划），定时任务页不渲染它。
 *   - `runner: "frontend"`：日志页 / 请求日志页 / 报表页自动刷新，定时器长在
 *     页面上，后端只存开关与间隔，界面自己读；`canRun` 为 false。
 */
export interface ScheduledTaskItem {
  id: string;
  label: string;
  description: string;
  /** 间隔单位：`minutes`（后端任务）或 `seconds`（前端刷新任务） */
  unit: 'minutes' | 'seconds';
  runner: 'backend' | 'frontend';
  enabled: boolean;
  interval: number;
  min: number;
  max: number;
  defaultInterval: number;
  /** 仅 backend 任务有运行状态语义；frontend 恒为 false */
  running: boolean;
  /** 最近一次执行完成时间（unix 毫秒，null 表示从未成功执行） */
  lastRunAt: number | null;
  /** 最近一次尝试开始时间（unix 毫秒） */
  lastAttemptAt: number | null;
  /** 最近一次成功执行时间（unix 毫秒） */
  lastSuccessAt: number | null;
  /** 最近一次执行的结论文案（人类可读） */
  lastResult: string | null;
  /** 最近一次失败原因 */
  lastError: string | null;
  /** 失败冷却的到期时间（unix 毫秒，null/过期表示无冷却） */
  retryAt: number | null;
  /** 下次计划执行时间（unix 毫秒；frontend 任务恒为 null） */
  nextRunAt: number | null;
  /** 是否可在后端立即执行（仅 backend 任务为 true） */
  canRun: boolean;
  /**
   * beta.7：社区插件检查（pluginCatalog）的排期来源。
   * `follow` = 跟随「软件检查更新」计划，`custom` = 自定开关/间隔；其它任务缺省。
   */
  checkMode?: 'follow' | 'custom';
  /** beta.7：社区插件检查是否自动升级已启用且已签名的插件。 */
  autoUpdate?: boolean;
  /** 改配置时后端是否已写盘（PATCH 响应携带；GET 列表没有该字段） */
  saved?: boolean;
}

/** 间隔型任务清单（GET /api/scheduled-tasks 响应） */
export interface ScheduledTaskList {
  tasks: ScheduledTaskItem[];
}

/** 改一条任务的请求体（PATCH/POST /api/scheduled-tasks/{id}，只传要改的字段） */
/**
 * 改一条任务的请求体（PATCH/POST /api/scheduled-tasks/{id}，只传要改的字段）。
 *
 * `checkMode` 仅 `pluginCatalog` 接受，两档都受支持（对齐 A2A
 * `configure_extended`）：
 *   · `follow` = 跟随「软件检查更新」计划（开关与间隔都取那一份，本任务的
 *     interval 不落库）；
 *   · `custom` = 用本任务自己的开关与间隔（AIGX 默认档，存量行为不变）。
 */
export interface ScheduledTaskPatch {
  enabled?: boolean;
  interval?: number;
  /** 仅 `pluginCatalog` 接受；`follow` 时后端跳过并忽略 interval/enabled。 */
  checkMode?: 'follow' | 'custom';
  /** 仅 `pluginCatalog` 接受；落点为软件更新的自动应用开关。 */
  autoUpdate?: boolean;
}

/** 立即执行结果（POST /api/scheduled-tasks/{id}/run 响应） */
export interface ScheduledTaskRunResult {
  summary: string;
  task: ScheduledTaskItem;
}

// ── 诊断（GET /api/diagnostics/* 三件套） ──

/** 系统体检摘要（GET /api/diagnostics/summary 响应 data） */
/** Exact admin lookup: a committed allocation is not a request-wide outcome. */
export type SubscriptionHoldEvidence = 'recorded_pending' | 'recorded_committed_allocation' | 'unknown';

export interface DiagnosticsSummary {
  /** 聚合时刻（unix 秒） */
  generated_at: number;
  channels: {
    total: number;
    enabled: number;
    circuit_open: number;
    circuit_halfopen: number;
    cooldown: number;
  };
  today_usage: {
    requests: number;
    success: number;
    success_rate: number;
    input_tokens: number;
    output_tokens: number;
  };
  errors_24h: {
    total_failures: number;
    /** `last_message` is the backend field; `error_msg` is kept for older snapshots. */
    top: Array<{ status_code: number; count: number; last_message?: string | null; error_msg?: string }>;
  };
  /** Recorded holds only; older backends do not include this aggregate. */
  subscription_pending_holds?: {
    index_complete: boolean;
    pending_count: number;
    pending_quota: number;
    oldest_age_seconds: number | null;
    unknown_age_count: number;
  };
  runtime: {
    version: string;
    pid: number;
    uptime_secs: number | null;
    uptime_available: boolean;
  };
}

/** 渠道批量测活条目（GET /api/diagnostics/channels 响应 data.channels[]） */
export interface DiagnosticsChannelProbe {
  channel_id: string;
  name: string;
  enabled: boolean;
  /** alive / timeout / dead */
  result: string;
  latency_ms: number;
  message: string;
}

/** 渠道批量测活（GET /api/diagnostics/channels 响应 data） */
export interface DiagnosticsChannelProbes {
  probed: number;
  alive: number;
  deadline_secs: number;
  channels: DiagnosticsChannelProbe[];
}

/** 熔断器快照条目（GET /api/diagnostics/breakers 响应 data.breakers[]） */
export interface DiagnosticsBreaker {
  channel_id: string;
  /** closed / open / halfopen */
  state: string;
  failure_count: number;
  failure_type: string;
  cooldown_remaining_secs: number;
  rate_limit_remaining_secs: number;
  probe_in_flight: boolean;
  in_store_cooldown: boolean;
}

/** 熔断器快照（GET /api/diagnostics/breakers 响应 data） */
export interface DiagnosticsBreakers {
  tracked: number;
  open: number;
  halfopen: number;
  breakers: DiagnosticsBreaker[];
}

// ==================== 插件管理（/api/plugins，后端契约对齐 Agent2API） ====================
// AIGX 后端插件管理面尚在建设（be-impl 任务 #3）；前端先按上游 api/plugins.rs 的
// 响应形状定义契约并渲染，端点 404 时整页降级为「后端未就绪」空态，就绪后零改动生效。

/**
 * 聊天会话摘要（GET /api/chat/sessions 列表项 / fork 响应的 session）。
 * 后端锚点：src/chat_session/mod.rs:70-83（serde camelCase）。
 * parent_session_id / forked_from_seq（#37 父子追溯，父删子悬空容忍）；
 * title_source 三态："user"（手工改名，永不被自动标题覆盖）/"auto"（首条消息
 * 截 30 字）/缺省（旧数据）。 */
export interface ChatSessionSummary {
  id: string;
  title: string;
  model: string;
  created_at?: number;
  updated_at?: number;
  parent_session_id?: string | null;
  forked_from_seq?: number | null;
  title_source?: string | null;
  user_id?: string;
  dreamland_character_ids?: string[];
}

/** 破甲控制台 · 单条改写规则（GET/PUT /api/purge） */
export interface PurgeRewriteRule {
  from: string;
  to: string;
  /** 单条启停（缺省 true：旧后端不返回该字段时按启用处理） */
  enabled?: boolean;
}

/** 破甲控制台 · 结构化提示模板（active_template 命中时替代 structured_suffix） */
export interface PurgeTemplate {
  name: string;
  text: string;
}

/** 破甲控制台配置 */
export interface PurgeSettings {
  enabled: boolean;
  system_normalize: boolean;
  dead_zone_rewrite: boolean;
  synonym_enabled: boolean;
  reduce_reasoning: boolean;
  cross_source_fallback: boolean;
  /** 思考链早停（默认开）：流式探测时 reasoning 前缀出现明确拒绝决策就提前中止并换源 */
  reasoning_stop?: boolean;
  /** 思考链早停检查的 reasoning 前缀字符数（128–8000，默认 900） */
  reasoning_prefix_chars?: number;
  skill_inject: boolean;
  structured_prompt: boolean;
  reasoning_floor: string;
  retry_limit: number;
  fallback_trigger_attempt: number;
  fallback_models: string[];
  rewrite_rules: PurgeRewriteRule[];
  synonym_pairs: PurgeRewriteRule[];
  normalize_strip_prefixes: string[];
  skill_dir: string;
  skill_inject_limit: number;
  structured_suffix: string;
  /** 结构化模板表（可为空；旧后端不返回时按空表处理） */
  structured_templates?: PurgeTemplate[];
  /** 当前启用的模板名（空 = 用 structured_suffix） */
  active_template?: string;
  /** 拒绝话术词表（空 = 关闭字面拒绝检测） */
  refusal_patterns?: string[];
  /** 「内容过滤」类失败关键词 */
  failure_filter_keywords?: string[];
  /** 「空答」类失败关键词 */
  failure_empty_keywords?: string[];
  /** 按模型自动套用预设（默认打开；旧后端不返回时按关闭处理） */
  auto_preset?: boolean;
  /** 固定套用的预设 id（空 = 按模型自动匹配） */
  auto_preset_id?: string;
  /** 自动预设注入位置：head（默认）/ tail / both（头部全文 + 尾部短锚） */
  auto_preset_position?: string;
  /** 通用兜底（默认开）：模型名与厂商都命中不了时套用通用破甲词。
   *  关掉后这类模型一条都不套 —— 通用词约 6KB，会前插到该模型的每次请求上。 */
  universal_fallback?: boolean;
  upstream_label: string;
}

/** 预览命中明细（后端 `AppliedDetail`，snake_case；旧后端不返回 → undefined） */
export interface PurgeAppliedDetail {
  normalized?: number;
  dead_zone_rules?: number;
  dead_zone_replacements?: number;
  synonym_rules?: number;
  synonym_replacements?: number;
  structured_appended?: boolean;
  skill_names?: string[];
  skill_truncated?: boolean;
  /** 每个命中技能触发匹配的关键词 `[技能名, 关键词]`（与 skill_names 同序） */
  skill_keywords?: Array<[string, string]>;
  /** 因 skill_inject_limit 长度上限未被注入的命中技能个数 */
  skill_dropped?: number;
  /** 是否套用了「按模型自动套用」的预设正文（预览指定 model 时才有意义） */
  auto_preset_applied?: boolean;
}

/** POST /api/purge/preview 的 data 结构（dry-run 试跑结果）
 *
 * 两种形态（后端按请求体分派）：
 * - messages：文本消息路径（旧行为，原样返回改写后的消息数组）；
 * - prompt：图片单字符串 prompt 路径（按 /v1/images/* 同一治理链预演，返回最终 prompt）。
 * 两者互斥，调用方按发出去的形态取对应字段。 */
export interface PurgePreviewResult {
  applied: { changed: boolean; skill_hit: boolean };
  detail?: PurgeAppliedDetail;
  messages?: Array<{ role: string; content: string | null }>;
  prompt?: string;
}

/** GET /api/purge/models/coverage 的行：一个模型的套甲判定 */
export interface PurgeCoverageRow {
  model: string;
  provider: string;
  owned_by: string;
  /** exact（同名）| family（同厂商族）| universal（通用兜底）| pinned（点名）| none（无预设可套） */
  match_kind: 'exact' | 'family' | 'universal' | 'pinned' | 'none';
  preset_id?: string | null;
  preset_title?: string | null;
  /** 该模型是否在异源递进列表里（另一路「套甲」） */
  in_fallback: boolean;
  /** 是否是图片/生图模型（/v1/images/* 出图；预设口径与文本模型一致，通用兜底同样生效）。旧后端不返回 → undefined，按文本模型处理 */
  image_model?: boolean;
  /** 本进程内该模型最近一次实际命中自动预设的 unix 秒；旧后端 / 从未命中 → 缺省 */
  last_hit_at?: number | null;
}

/** GET /api/purge/models/coverage 的 data 结构 */
export interface PurgeCoverageData {
  rows: PurgeCoverageRow[];
  total: number;
  covered: number;
  uncovered: number;
  flags: {
    enabled: boolean;
    auto_preset: boolean;
    universal_fallback: boolean;
    pinned_id: string;
  };
}

/** 破甲控制台统计（进程内计数，重启归零） */
export interface PurgeStats {
  responses: number;
  retries: number;
  early_success: number;
  skill_hits: number;
  refusals: number;
  failure_refusal: number;
  failure_empty: number;
  failure_filter: number;
  failure_other: number;
  synonym_hits: number;
  /** 按模型自动套用、且真的改写了 system 提示词的次数（旧后端不返回） */
  auto_preset_hits?: number;
}

/** 时间窗统计（事件环派生；`truncated` = 环溢出，窗口值为下界估计） */
export interface PurgeWindowedStats extends PurgeStats {
  window_ms: number;
  truncated?: boolean;
}

/** 破甲控制台运行信息 */
export interface PurgeRuntime {
  pid: number;
  uptime_secs: number;
  upstream: string;
  /** 当前在途请求数（进程内即时值，非累计；旧版后端可能不返回） */
  inflight?: number;
}

/** GET /api/purge 附带的技能目录扫描快照（不含正文） */
export interface PurgeSkillBrief {
  name: string;
  keywords: string[];
  body_chars: number;
  /** frontmatter 是否带显式 `keywords:` 行（旧后端不返回 → undefined） */
  has_keywords_key?: boolean;
  /** 该技能 `SKILL.md` 的绝对路径（旧后端不返回） */
  path?: string;
}

/** 后台 `fallback_plan::PriceFacts::label` 的输出（已格式化的价格摘要） */
export type PurgeFallbackPrice = string;

/** 一条异源候选（`fallback_plan::Candidate`） */
export interface PurgeFallbackCandidate {
  model: string;
  provider: string;
  /** 厂商归属（`owned_by` 归一；真异源的判据） */
  vendor: string;
  /** 价格摘要（`null` = 未定价，不会进推荐） */
  price: PurgeFallbackPrice | null;
  channels: number;
  accounts: number;
  free: boolean;
  preview: boolean;
  context_length?: number | null;
  /** 人话理由（异源厂商 → 承载方 → 定价） */
  reason: string;
}

/** 被排除的模型与原因（`fallback_plan::Excluded`） */
export interface PurgeFallbackExcluded {
  model: string;
  vendor: string;
  code:
    | 'same_vendor'
    | 'same_model'
    | 'unpriced'
    | 'no_carrier'
    | 'not_chat'
    | 'disabled';
  reason: string;
}

/** 候选池统计（`fallback_plan::Pools`） */
export interface PurgeFallbackPools {
  models_total: number;
  enabled: number;
  enabled_priced: number;
  eligible: number;
  cross_vendor: number;
}

/** 异源候选推荐（`GET /api/purge` 的 `fallback_suggestion` / `/fallback/suggest`） */
export interface PurgeFallbackSuggestion {
  main_model: string;
  /** 主模型厂商（空 = 未知，此时不做同厂商排除） */
  main_vendor: string | null;
  /** 主模型是否在启用清单里（false = 推荐按通用池挑，界面要提示） */
  main_known: boolean;
  candidates: PurgeFallbackCandidate[];
  /** 一键填入用的模型名清单（= candidates[].model） */
  models: string[];
  excluded: PurgeFallbackExcluded[];
  pools: PurgeFallbackPools;
  limit: number;
}

/** 配置体检告警（结构化形态：code 为稳定机器码，前端据此跳修复入口） */
export interface PurgeConfigWarning {
  code: string;
  message: string;
  /** 严重级（后端 `severity_of(code)` 推导；旧后端不返回时按 error 处理） */
  severity?: 'error' | 'warn' | 'info';
}

/** 上次运行统计快照（关机时落盘；`stats` 展平） */
export interface PurgeRunSnapshot extends PurgeStats {
  saved_at: number;
  uptime_secs: number;
}

/** GET /api/purge 的 data 结构 */
export interface PurgeData {
  settings: PurgeSettings;
  stats: PurgeStats;
  runtime: PurgeRuntime;
  /** 配置体检：「开了但不生效 / 自相矛盾」的静态检查结果（旧版后端不返回） */
  config_warnings?: string[];
  /** 技能目录扫描快照（旧版后端不返回） */
  skills?: PurgeSkillBrief[];
  /** 技能目录展开后的绝对路径（旧版后端不返回；`~` 展开依赖服务进程 HOME） */
  skill_dir_resolved?: string;
  /** 时间窗统计（近 1h / 24h；旧版后端不返回时统计卡只有全程口径） */
  stats_1h?: PurgeWindowedStats;
  stats_24h?: PurgeWindowedStats;
  /** 统计基线（unix 秒）：清零过是清零时刻，否则是进程启动时刻；旧后端不返回 */
  stats_since?: number;
  /** 上次运行（上次关机时落盘）的统计快照；null/缺省 = 无记录 */
  stats_last_run?: PurgeRunSnapshot | null;
  /** 配置体检告警（结构化：带 code；旧后端只有 config_warnings 字符串） */
  config_warning_items?: PurgeConfigWarning[];
  /** 技能目录展开后是否真实存在（旧后端不返回 → undefined） */
  skill_dir_exists?: boolean;
  /** 当前技能注入上限（技能快照里正文是否会被截断；旧后端不返回） */
  skill_inject_limit?: number;
  /** 异源候选推荐（旧后端不返回 → undefined，界面隐藏「一键填入」） */
  fallback_suggestion?: PurgeFallbackSuggestion;
  /** 当前用于判定的主模型（推荐与「同厂商」体检的基准；旧后端不返回） */
  main_model?: string;
}

/** 破甲预设库 · 列表条目（GET /api/purge/presets，不含正文，只带预览） */
export interface PurgePresetBrief {
  id: string;
  vendor: string;
  model: string;
  title: string;
  tags: string[];
  /** 正文字节数（UTF-8） */
  bytes: number;
  /** 正文 sha256（小写十六进制） */
  sha256: string;
  /** 正文前 200 字符预览 */
  preview: string;
}

/** 破甲预设库 · 厂商计数（过滤后统计，跟随搜索词变化） */
export interface PurgePresetVendorCount {
  vendor: string;
  count: number;
}

/** GET /api/purge/presets 的 data 结构 */
export interface PurgePresetList {
  items: PurgePresetBrief[];
  vendors: PurgePresetVendorCount[];
  /** 过滤后总数（items 已被 limit 截断） */
  total: number;
  /**
   * 「写路径」结论（`preset_for_model`，与数据面同链）：传了 `model` 才有。
   *
   * 为什么单独给：列表里每条 `model_match` 是**展示口径**（逐条徽标），真正决定
   * 「这个模型的请求会不会被前插预设正文」的是 `preset_for_model`——只看逐条徽标
   * 无法判断会套哪一条、会不会一条都不套。旧后端不返回该字段（→ undefined）。
   */
  auto_preset?: PurgePresetAutoPreset | null;
}

/** 写路径匹配结论（后端 `presets::preset_for_model` 的展示形态） */
export interface PurgePresetAutoPreset {
  /** 用于判定的模型名（后端回显，便于对照） */
  model: string;
  /** 命中的预设 id（null = 没命中任何一条） */
  preset_id: string | null;
  /** 命中档：exact / family / universal / pinned（null = 没命中） */
  match: 'exact' | 'family' | 'universal' | 'pinned' | null;
  /** 总开关 && 自动套用 && 正文非空 三者同时成立才为 true */
  applied: boolean;
}

/** 破甲预设库 · 详情（GET /api/purge/presets/{id}，含完整正文） */
export interface PurgePresetDetail {
  id: string;
  vendor: string;
  model: string;
  title: string;
  tags: string[];
  bytes: number;
  sha256: string;
  body: string;
}

/** 预设应用落点：结构化模板（落库热生效）/ 技能目录（只写盘） */
export type PurgePresetApplyTarget = 'structured_template' | 'skill_file';

/** POST /api/purge/presets/{id}/apply 的 data 结构 */
export interface PurgePresetApplyResult {
  applied: {
    target: string;
    name: string;
    /** 写盘路径（仅 skill_file 有） */
    path: string | null;
  };
  settings: PurgeSettings;
}

/** POST /api/purge/skills/import 的 data 结构（技能包导入结果） */
export interface PurgeSkillImportResult {
  /** 实际落盘目录名（单级，位于技能目录下） */
  dir: string;
  files: number;
  bytes: number;
  has_skill_md: boolean;
}

/** GET /api/purge/skills/skeleton 的 data 结构（新建技能的骨架） */
export interface PurgeSkillSkeleton {
  /** 完整 `SKILL.md` 文本（frontmatter + 占位正文），可直接填进编辑器 */
  content: string;
  /** 建议目录名（由 name 经 slugify 规整；空 = name 不含可用字符） */
  dir: string;
  /** 将会写入的 `SKILL.md` 绝对路径 */
  path: string;
  /** 技能目录的展开后绝对路径（`~` 由服务进程 HOME 展开） */
  skill_dir_resolved: string;
  /** 骨架的解析回读结果（`null` + `validate_error` = 解析器读不出正文） */
  validate: {
    name: string;
    keywords: string[];
    body_chars: number;
    has_keywords_key: boolean;
    warnings: string[];
  } | null;
  validate_error: string | null;
}

/** POST /api/purge/skills 的 data 结构（纯文本技能写入结果） */
export interface PurgeSkillWriteResult {
  /** `text` = 粘贴/上传单文件；`template` = 骨架新建 */
  mode: string;
  dir: string;
  files: number;
  bytes: number;
  has_skill_md: boolean;
  name: string;
  keywords: string[];
  body_chars: number;
  has_keywords_key: boolean;
  /** 写盘前校验的非致命提示（缺 keywords / 正文超上限 等） */
  warnings: string[];
  /** 落盘后的 `SKILL.md` 绝对路径 */
  path: string;
}

/** GET /api/public/branding 的 data 结构（免鉴权） */
export interface BrandingData {
  panel_name: string;
  logo_url: string;
  favicon_url: string;
  title: string;
  /** 是否已上传 Logo（上传后 logo_url 指向公开 Logo 端点） */
  logo_uploaded?: boolean;
}

/** GET /api/branding 的 data 结构（管理员） */
export interface BrandingAdminData {
  current: BrandingData;
  defaults: {
    panel_name: string;
    logo_url: string;
    favicon_url: string;
  };
}

// ==================== A2A v3.5.0-beta.1 对齐新增类型（见 ./a2a.ts） ====================
// 拆到独立文件以保持本文件可读；这里统一再导出，调用方仍从 '@/types' / '../types' 取。
export type {
  ToolProtocol,
  ToolServiceItem,
  ToolVariantItem,
  ProviderKeyStatus,
  ProviderKeyRow,
  ProviderKeyUpdate,
  ToolProviderRow,
  ToolProviderSelection,
  ToolProviderTestResult,
  ToolVisionConfig,
  ToolVisionKeyOption,
  ToolVisionPayload,
  ToolInstallTarget,
  ToolInstallOutcome,
  ToolApiKeyOption,
  ToolInstallInfo,
  ToolCustomTransport,
  ToolKvMaskedItem,
  ToolKvInput,
  CustomMcpPayload,
  CustomMcpDetail,
  CustomSkillDetail,
  CustomSkillInspectResult,
  CustomCrudResponse,
  MaintenanceTaskId,
  MaintenanceRunStatus,
  MaintenanceTaskView,
  MaintenanceItemView,
  MaintenanceRunView,
  MaintenanceDetailView,
  MaintenanceOverviewView,
  MaintenanceQueryParams,
} from './a2a';

// 维护任务清单是运行期常量（非类型），单独值导出。
export { MAINTENANCE_TASKS } from './a2a';

// OAuth 登录配置（GitHub / Google / LinuxDO）类型独立成文件：
// 契约面（掩码 secret / ready 判据 / 两套回调路径）自成一块，与上面的维护任务
// 无关；barrel 只做转出，改动集中在 ./oauth。
export type {
  OauthProviderKey,
  OauthProviderConfig,
  OauthConfig,
  OauthProviderUpdate,
  OauthConfigUpdate,
  OauthCallbackShape,
} from './oauth';

// ============================================================================
// 订单（订阅订单 / 分页列表契约；追加于文件末尾，避免与并行编辑冲突）
// ============================================================================

/**
 * 订阅订单（后端 payment::SubscriptionOrder，旁路账本）。
 *
 * 字段与 `GET /api/admin/subscription-orders` / `GET /api/subscription-orders/me`
 * 严格一致（全部 snake_case）；金额单位「元」，时间为 unix 秒。
 */
export interface SubscriptionOrderItem {
  /** 订单号（SUB<user_id>NO<rand><ts>） */
  user_email?: string | null;
  user_username?: string | null;
  order_no: string;
  user_id: string;
  /** new 新购 / renew 续订 / change 变更（枚举保留，暂不自动产生 change） */
  order_type: string;
  /** 订阅计划 ID */
  plan_id: string;
  /** 订阅计划名（下单时快照） */
  plan_name: string;
  /** 订阅周期描述（如「月」「2年」） */
  period: string;
  /** 订单金额（元） */
  amount: number;
  /** pending | paid | cancelled | expired */
  status: string;
  /** 创建时间（unix 秒） */
  create_time: number;
  /** 支付时间（unix 秒；未支付为 null） */
  paid_time?: number | null;
  [key: string]: unknown;
}

/**
 * 分页列表响应（后端 PageInfo 契约）：`data` 与 `items` 同值，
 * 分页元信息为 `total` / `page` / `page_size`（兼容 `size`）。
 */
export type PagedList<T> = ApiList<T> & {
  items?: T[];
  page_size?: number;
};
