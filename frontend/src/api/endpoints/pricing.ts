/**
 * 域端点（design 1.4：从 `api/index.ts` 的 `api` 对象按域搬出，纯搬移）。
 * 方法原样保留，由 `index.ts` 展开合并进同一个 `api` 对象 —— 调用方仍写
 * `api.<method>()`，导入路径不变。
 */

import type { ApiResponse } from '@/types';
import { API_BASE, request } from '../client';

/**
 * 公开定价接口（`GET /api/pricing/public`，登录可见）—— 客户视角「模型价格」页。
 *
 * 后端契约（2026-12 重标定：CNY 基准）：
 * - `input_price` / `output_price`：token 型为 **CNY / 百万 token**；count 型
 *   `input_price` 为 **CNY / 次**；free 型免费（不参与计费）。
 * - `cache_price`：缓存价（CNY / 百万 token，可缺）。
 * - `count_price`：按次价（CNY / 次，可缺）。模型可同时有按量价与按次价，
 *   实际用哪套由客户当前套餐的计费类型（`user_billing_mode`）决定。
 * - `effective_count_price`：count 套餐下的真实按次扣费依据（有 count_price→同值；
 *   未配→null，真实扣全局固定额度，界面显示「按固定额度」而非 ¥0）。
 * - `currencies`：USD 基准 1.0，其余为「1 USD = 多少该货币」。
 * - `user_billing_mode`：当前登录用户的计费类型（`token`=按量 / `count`=按次；
 *   缺省按 token）。
 * - `user_group` / `user_group_ratio`：当前用户分组名与分组倍率（取不到 → ""/1.0）；
 *   实付价 = 基准价 × `user_group_ratio`。**整表 `group_ratio` 已下线**（仅 admin 可见于
 *   /api/ratios，公开定价不再下发）。
 *
 * 类型在端点文件内自持（不进共享的 `types/index.ts`，避免与并行编辑互卷）。
 */
export interface PublicPricingModel {
  model_name: string;
  input_price?: number | null;
  output_price?: number | null;
  cache_price?: number | null;
  /**
   * 模型倍率（实付价 = 基准价 × model_ratio × user_group_ratio；缺省 1.0）。
   * 后端按定价名大小写不敏感取 `ratios.model_ratio(name)`；未定价行（管理员视图
   * `priced:false`）为 null —— 前端一律按 1.0 降级。
   */
  model_ratio?: number | null;
  /** 按次价（CNY / 次；null/缺省 = 未配置按次价） */
  count_price?: number | null;
  /**
   * 生效按次价（CNY / 次）：count 套餐视角的真实扣费依据。
   * - 有 `count_price` → 同值；
   * - count 型但未配 `count_price` → null（真实扣「全局固定额度」，界面应显示
   *   「按固定额度」而非 ¥0，**不要回退 `input_price`**）。
   */
  effective_count_price?: number | null;
  /** token（按量，CNY/百万）| count（按次，CNY/次）| free（免费） */
  price_type?: string;
  /** 能力标签（如 tools / vision） */
  capabilities?: string[];
  /** 上下文长度（token 数） */
  context_length?: number | null;
  /**
   * 官方基准价（CNY / 百万 token，可缺）：管理员登记的参考价，仅用于展示折扣，
   * **不参与计费**。缺失 = 未登记官方价。
   */
  official_input_price?: number | null;
  official_output_price?: number | null;
  official_cache_price?: number | null;
  /**
   * 上架状态（管理端视角）：`false` = 已下架。
   * 公开定价对普通用户过滤掉 `listed=false` 的模型；管理员仍能看到并带该字段。
   * 旧后端不下发时按 `true` 处理（兼容）。
   */
  listed?: boolean;
  /**
   * 是否已配价：`false` = 未定价（供应商新增模型自动生成、尚未配价，仅管理员可见）。
   * 缺省时前端按「无计价类型且价格全空」回退判断。
   */
  priced?: boolean;
  /**
   * 以下为模型广场（new-api 对照）本波新增的可选字段；旧后端不下发时前端优雅降级：
   * - `vendor`：模型厂商 id（如 openai / anthropic）；**不是**渠道名；
   * - `tags`：真实标签（能力 + 声明了思考档位时的 reasoning）；旧后端回退 capabilities；
   * - `endpoints`：由能力派生的数据面端点路径列表；
   * - `max_output_tokens`：最大输出 token 数（可缺）；
   * - `square_state`：模型广场可见性（visible=展示 / unlisted=已隐藏 / unpriced=未定价；
   *   管理端行会有，客户只会看到 visible）。
   */
  vendor?: string | null;
  tags?: string[];
  endpoints?: string[];
  max_output_tokens?: number | null;
  square_state?: 'visible' | 'unlisted' | 'unpriced' | string;
}

/** 服务端模型广场排序（`model_order`，名字列表，不含用量数值）。 */
export interface PublicPricingModelOrder {
  recommended?: string[];
  requests?: string[];
  tokens?: string[];
}

export interface PublicPricingData {
  models: PublicPricingModel[];
  currencies: Record<string, number>;
  /**
   * 各币种汇率是否**已持久化**（true=配置过；false=后端兜底值，如 CNY 未配置时的 7.3）。
   * 后端本波新增；旧后端缺失时前端按值启发式判断。
   */
  currencies_configured?: Record<string, boolean>;
  /** 当前登录用户计费类型：token=按量 / count=按次（缺省 token） */
  user_billing_mode?: 'token' | 'count';
  /** 当前用户所在分组名（取不到为 ""）；用于「本组倍率 ×N」文案 */
  user_group?: string;
  /** 当前用户所在分组倍率（取不到为 1.0）；实付价 = 基准价 × 该值 */
  user_group_ratio?: number;
  /** 服务端模型广场排序（本波新增；旧后端缺失时前端只按价格/名称排序）。 */
  model_order?: PublicPricingModelOrder;
}

/**
 * 管理员定价目录条目（`GET /api/pricing`，admin-only）：
 * 定价存储全量，包含**没有渠道承载**的悬空条目（客户清单里不会出现）。
 * 价格页管理视图据此合并「有价无渠道」行，支持就地改价 / 删除。
 */
export interface PricingCatalogEntry {
  model_name: string;
  input_price: number;
  output_price: number;
  cache_price?: number | null;
  count_price?: number | null;
  price_type?: string;
  official_input_price?: number | null;
  official_output_price?: number | null;
  official_cache_price?: number | null;
  listed?: boolean;
  created_at?: number;
  updated_at?: number;
}

export interface SalesPricingRelationship {
  channel_id: string;
  channel_name: string;
  provider: string;
  routing_model: string;
  upstream_model: string;
  state: 'candidate' | 'blocked';
  reason?: string;
  pricing_risk?: 'not_comparable';
  cost?: {
    price_type: string;
    unit_status?: 'unverified' | 'unit_independent_free';
    input_price?: number | null;
    output_price?: number | null;
    cache_price?: number | null;
    count_price?: number | null;
  } | null;
}

export interface SalesPricingModel {
  sales_model: string;
  price_status: 'priced' | 'pending' | 'free' | 'unlisted' | 'conflict';
  provider_count: number;
  channel_count: number;
  upstream_model_count: number;
  eligible_channel_count: number;
  coverage: 'saved_declared_channels_only';
  relationships: SalesPricingRelationship[];
}

export type ListingChange = { model: string; listed: boolean; expected: PricingCatalogEntry };
export type ListingOutcome =
  | 'applied' | 'unchanged' | 'stale' | 'missing' | 'ambiguous'
  | 'invalid_existing_price' | 'storage_unknown' | 'not_attempted';
export interface ListingBatchResult {
  status: 'complete' | 'partial' | 'not_applied' | 'storage_unknown';
  rows: Array<{ model: string; status: ListingOutcome }>;
}

export interface BasePricePatch {
  input_price?: number;
  output_price?: number;
  cache_price?: number | null;
}
export type BasePriceChange = { model: string; expected: PricingCatalogEntry; patch: BasePricePatch };
export type ModelRatioChange = { model: string; expected: number | null; value: number | null };
export type PricingBatchV2Command =
  | { capability_version: 2; base_price_changes: BasePriceChange[] }
  | { capability_version: 2; model_ratio_changes: ModelRatioChange[] };
export type PricingBatchV2Result = Omit<ListingBatchResult, 'rows'> & {
  capability_version: 2;
  rows: Array<{ model: string; status: ListingOutcome | 'unsafe_zero_price' }>;
};
export interface RawModelRatio {
  model_name: string;
  state: 'configured' | 'absent' | 'conflict';
  value?: number;
}

export interface PricingConflictCandidate {
  storage_key: string;
  model_name: string;
  input_price?: number | null;
  output_price?: number | null;
  cache_price?: number | null;
  count_price?: number | null;
  price_type?: string;
  listed?: boolean;
  official_input_price?: number | null;
  official_output_price?: number | null;
  official_cache_price?: number | null;
  created_at?: number;
  updated_at?: number;
  [key: string]: unknown;
}

export interface PricingConflict {
  model_key: string;
  display_name: string;
  classification: 'same' | 'different';
  diff_fields: string[];
  snapshot_sha256: string;
  candidates: PricingConflictCandidate[];
}

export interface PricingConflictListData {
  conflicts: PricingConflict[];
}

export interface PricingConflictResolveRequest {
  model: string;
  keep_model_name: string;
  expected_snapshot_sha256: string;
  reason?: string;
}

export interface PricingConflictResolveResult {
  model_key?: string;
  kept?: unknown;
  before?: unknown;
  after?: unknown;
  removed?: unknown;
  audit_id: string;
  snapshot_sha256_after: string;
  [key: string]: unknown;
}

export interface PricingConflictRollbackRequest {
  audit_id: string;
  expected_snapshot_sha256: string;
  reason?: string;
}

export interface PricingConflictRollbackResult {
  model_key?: string;
  before?: unknown;
  after?: unknown;
  restored?: unknown;
  audit_id: string;
  [key: string]: unknown;
}

type PricingCatalogResponse = ApiResponse<PricingCatalogEntry[]> & {
  /** Present only for authorized opt-in calls on a supporting server. */
  sales_catalog?: SalesPricingModel[];
  listing_cas_version?: number;
  pricing_batch_capability?: { version: number; base_prices: string; model_ratios: string };
  model_ratio_expectations?: RawModelRatio[];
};

export interface AccountQuote {
  amount_cny: number;
  quota: number;
  currency: 'CNY';
  billing_mode: 'token' | 'count';
  basis: 'token' | 'per_call' | 'fixed_quota' | 'free';
}
interface AccountQuoteScenario { model: string; input_tokens: number; output_tokens: number; group?: string }
type AccountQuoteResponse = AccountQuoteScenario & { account_quote?: AccountQuote | null };

/* ── 模型广场：性能指标与广场排序（本波新增，均为可缺的附加能力） ───────────── */

/** 单模型性能汇总（真实请求日志统计；样本不足时后端返回 `summary: null`）。 */
export interface ModelPerfSummary {
  avg_latency_ms?: number | null;
  avg_ttft_ms?: number | null;
  success_rate?: number | null;
  avg_tps?: number | null;
  request_count?: number | null;
}

/** 性能时间序列点（仅非空小时桶）。 */
export interface ModelPerfSeriesPoint {
  ts: number;
  avg_latency_ms?: number | null;
  avg_ttft_ms?: number | null;
  success_rate?: number | null;
  avg_tps?: number | null;
  request_count?: number | null;
}

/** `GET /api/pricing/perf-metrics?model=<name>&hours=24` 的 data。 */
export interface ModelPerfMetricsData {
  model_name: string;
  hours: number;
  window_start?: number | string | null;
  window_end?: number | string | null;
  min_samples: number;
  sample_size: number;
  sufficient: boolean;
  sampled?: boolean;
  summary: ModelPerfSummary | null;
  series: ModelPerfSeriesPoint[];
}

/** `GET /api/pricing/perf-metrics/summary?hours=24` 的 data。 */
export interface ModelPerfSummaryRow extends ModelPerfSummary {
  model_name: string;
  request_count: number;
}
export interface ModelPerfSummaryData {
  hours: number;
  window_start?: number | string | null;
  window_end?: number | string | null;
  min_samples: number;
  sampled?: boolean;
  models: ModelPerfSummaryRow[];
}

/** 模型广场排序设置（admin-only；`PUT` 支持部分字段）。 */
export interface ModelSquareSetting {
  sort_mode: 'manual' | 'usage' | 'mixed';
  sort_metric: 'requests' | 'tokens';
  sort_days: 1 | 7 | 30;
  sort_models: string[];
}
export interface ModelSquareSettingPayload {
  sort_mode?: ModelSquareSetting['sort_mode'];
  sort_metric?: ModelSquareSetting['sort_metric'];
  sort_days?: ModelSquareSetting['sort_days'];
  sort_models?: string[];
}
export interface ModelSquareUsageRow {
  model_name: string;
  requests: number;
  tokens: number;
}
/** `GET/PUT /api/pricing/model-square` 的 data。 */
export interface ModelSquareAdminData {
  setting: ModelSquareSetting;
  order: PublicPricingModelOrder;
  usage: ModelSquareUsageRow[];
  days: number;
  sampled?: boolean;
}

export const endpoints = {
  estimateAccountQuote: (scenario: AccountQuoteScenario, signal?: AbortSignal): Promise<ApiResponse<AccountQuoteResponse>> =>
    request<ApiResponse<AccountQuoteResponse>>('POST', `${API_BASE}/pricing/estimate`, scenario, { signal }),
  /** 公开定价快照：登录可见（request 自动带鉴权头；401 走全局登出单点） */
  getPublicPricing: (): Promise<ApiResponse<PublicPricingData>> =>
    request<ApiResponse<PublicPricingData>>('GET', `${API_BASE}/pricing/public`),
  /**
   * 管理员定价目录（全量，含无渠道承载的悬空条目）。
   * 仅在价格页管理视图（admin + 显示未定价/已下架）启用。
   */
  listPricingCatalog: (includeRelationships = false): Promise<PricingCatalogResponse> =>
    request<PricingCatalogResponse>('GET', `${API_BASE}/pricing${includeRelationships ? '?include_relationships=true' : ''}`),
  applyPriceListingChanges: (listing_changes: ListingChange[]): Promise<ApiResponse<ListingBatchResult>> =>
    request<ApiResponse<ListingBatchResult>>('POST', `${API_BASE}/pricing`, { listing_changes }),
  applyPricingBatchV2: (command: PricingBatchV2Command): Promise<ApiResponse<PricingBatchV2Result>> =>
    request<ApiResponse<PricingBatchV2Result>>('POST', `${API_BASE}/pricing`, command),
  /**
   * 删除定价（admin-only）：删除后模型变为「未定价」，客户调用会被拒绝（403）。
   * 大小写不敏感定位（后端先 normalize 再精确删除）。
   */
  deletePricing: (model: string): Promise<ApiResponse<null>> =>
    request<ApiResponse<null>>('DELETE', `${API_BASE}/pricing/${encodeURIComponent(model)}`),
  /** 管理员：同名大小写冲突售价组（原始字段，不推断单位或生效价） */
  listPricingConflicts: (): Promise<ApiResponse<PricingConflictListData>> =>
    request<ApiResponse<PricingConflictListData>>('GET', `${API_BASE}/pricing/conflicts`),
  /** 管理员：按快照 CAS 保留组内一条精确 model_name，删除同组其他记录 */
  resolvePricingConflict: (payload: PricingConflictResolveRequest): Promise<ApiResponse<PricingConflictResolveResult>> =>
    request<ApiResponse<PricingConflictResolveResult>>('POST', `${API_BASE}/pricing/conflicts/resolve`, payload),
  /** 管理员：按解决审计与当前快照 CAS 回退刚完成的冲突处理 */
  rollbackPricingConflict: (payload: PricingConflictRollbackRequest): Promise<ApiResponse<PricingConflictRollbackResult>> =>
    request<ApiResponse<PricingConflictRollbackResult>>('POST', `${API_BASE}/pricing/conflicts/rollback`, payload),
  /**
   * 模型性能指标（登录可见）：仅真实请求日志统计；样本不足（< min_samples）时
   * `summary` 为 null —— 前端必须显示「暂无数据」，绝不编造。
   */
  getModelPerfMetrics: (model: string, hours = 24): Promise<ApiResponse<ModelPerfMetricsData>> =>
    request<ApiResponse<ModelPerfMetricsData>>(
      'GET',
      `${API_BASE}/pricing/perf-metrics?model=${encodeURIComponent(model)}&hours=${encodeURIComponent(String(hours))}`,
    ),
  /** 模型性能汇总（登录可见；卡片视图批量展示用）。 */
  getModelPerfSummary: (hours = 24): Promise<ApiResponse<ModelPerfSummaryData>> =>
    request<ApiResponse<ModelPerfSummaryData>>(
      'GET',
      `${API_BASE}/pricing/perf-metrics/summary?hours=${encodeURIComponent(String(hours))}`,
    ),
  /** 管理员：模型广场排序设置与用量（GET 失败/404 = 旧后端不支持 → 显式标不可用）。 */
  getModelSquareSetting: (): Promise<ApiResponse<ModelSquareAdminData>> =>
    request<ApiResponse<ModelSquareAdminData>>('GET', `${API_BASE}/pricing/model-square`),
  /** 管理员：更新模型广场排序设置（部分字段）。 */
  updateModelSquareSetting: (payload: ModelSquareSettingPayload): Promise<ApiResponse<ModelSquareAdminData>> =>
    request<ApiResponse<ModelSquareAdminData>>('PUT', `${API_BASE}/pricing/model-square`, payload),
};
