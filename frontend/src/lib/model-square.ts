/**
 * 模型广场（/pricing）纯函数与共享口径。
 *
 * 从 `ModelPricePage.tsx` 抽出的展示/换算/判据，供页面、卡片、详情抽屉与管理弹窗
 * 共用（`ModelPricePage` 仍原样 re-export，既有测试导入路径不变）。
 *
 * 口径（2026-12，CNY 基准 + 双计价）：
 * - token 型 `input_price` / `output_price` / `cache_price` = CNY / 百万 token；
 * - count 型 `input_price` = CNY / 次；`count_price` = 按次价（CNY / 次，可缺）；
 * - 实付价 = 基准价 × `model_ratio` × `user_group_ratio`；
 * - 客户可见 = 已定价且已上架（`isCustomerVisible`）。
 */
import type { PublicPricingModel } from '../api/endpoints/pricing';
import { formatPriceNumber, PER_MILLION_SCALE, discountRatio, formatDiscount } from './pricingUnits';

/** 计价方式三态（后端 `price_type`，未知/缺省按 token，与后端默认一致）。 */
export type PriceType = 'token' | 'count' | 'free';

/** Token 展示单位：1m（后端原口径，每百万）/ 1k（每千 = 每百万 ÷ 1000）。 */
export type TokenUnit = '1k' | '1m';

/** 用户当前订阅的计费方式（公开定价顶层 `user_billing_mode`；缺省按量）。 */
export type BillingMode = 'token' | 'count';

/** 归一计价类型：未知/缺省按 token。 */
export function priceTypeOf(raw: string | undefined | null): PriceType {
  if (raw === 'count') return 'count';
  if (raw === 'free') return 'free';
  return 'token';
}

/** 归一 `user_billing_mode`：只认 'count'，其余（缺失 / 未知 / 旧后端）按 token。 */
export function normalizeBillingMode(raw: string | null | undefined): BillingMode {
  return raw === 'count' ? 'count' : 'token';
}

/**
 * 「有缓存价」判据：`cache_price` 非空、有限且 > 0。
 * 0 / null / 缺失都视为「未配置缓存价」（筛选与 hover 提示口径一致）。
 */
export function hasCachePrice(row: PublicPricingModel): boolean {
  const v = row.cache_price;
  return v != null && Number.isFinite(v) && v > 0;
}

/**
 * 按次价（CNY / 次）解析：
 * - 优先 `effective_count_price`（有 `count_price` 时即该值；null 表示
 *   「按全局固定额度计费」）；
 * - 回退 `count_price`（旧后端未下发 effective 字段时的兼容口径）；
 * - **绝不回退 `input_price`**：count 型无 count_price 时后端真实扣的是全局固定额度
 *   （`billing_flat_quota`），把 input_price 当价格展示会让客户看到 ¥0 却按固定额度扣费；
 * - 其余（token 型未配按次价 / free / 无值）→ null（界面显示占位）。
 */
export function countPriceOf(row: PublicPricingModel): number | null {
  const effective = (row as { effective_count_price?: number | null }).effective_count_price;
  if (effective != null && Number.isFinite(effective)) return effective;
  if (row.count_price != null && Number.isFinite(row.count_price)) return row.count_price;
  return null;
}

/**
 * 当前用户组倍率（顶层 `user_group_ratio`，取不到按 1.0）。
 * 非有限 / 负数一律按 1.0 降级（只显示基准价，不报错）。
 */
export function normalizeGroupRatio(raw: number | null | undefined): number {
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? raw : 1;
}

/**
 * 模型倍率（每行 `model_ratio`）：非有限 / 负数 / 缺失按 1.0。
 * 未定价行的后端值为 null —— 与「倍率 1」同义（管理员视图没有价格可换算）。
 */
export function normalizeModelRatio(raw: number | null | undefined): number {
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? raw : 1;
}

/** 行模型倍率（缺省 1.0）。 */
export function rowModelRatio(row: PublicPricingModel): number {
  return normalizeModelRatio(row.model_ratio);
}

/**
 * 实付价 = 基准价 × 模型倍率 × 本组倍率（与数据面计费同构：
 * `src/pricing/mod.rs` 的 `base * model_ratio * group_ratio`）。
 * 基准价缺失返回 null（界面显示「—」）。
 */
export function applyRatios(
  base: number | null,
  modelRatio: number,
  groupRatio: number,
): number | null {
  if (base == null || !Number.isFinite(base)) return null;
  return base * modelRatio * groupRatio;
}

/** 分组实付价 = 基准价 × 本组倍率（保留旧签名；等价于模型倍率 = 1）。 */
export function applyGroupRatio(base: number | null, ratio: number): number | null {
  return applyRatios(base, 1, ratio);
}

/** 「官方价 1 折」判定目标比率与容差：售价 / 官方价 ≈ 0.1（±0.005 → 1 折，保留醒目样式）。 */
const OFFICIAL_DEAL_RATIO = 0.1;
const OFFICIAL_DEAL_TOLERANCE = 0.005;

/**
 * 折扣比率 → 当前语言表述（zh「1 折」/ en「10%」）。
 * 折扣徽标渲染走这里；`pricingUnits.formatDiscount` 仍是中文口径（管理端复用）。
 */
export function formatDiscountLabel(ratio: number, language = 'zh'): string {
  if (language.toLowerCase().startsWith('zh')) return formatDiscount(ratio);
  const percent = Math.round(ratio * 1000) / 10;
  return `${formatPriceNumber(percent)}%`;
}

/** 是否为「1 折」醒目档（0.095–0.105）；其余折扣用普通样式徽标。 */
export function isOneZheDeal(ratio: number): boolean {
  return Math.abs(ratio - OFFICIAL_DEAL_RATIO) <= OFFICIAL_DEAL_TOLERANCE;
}

/**
 * 官方价折扣徽标数据：**任意有效折扣**（0 < 实付价 / 官方价 < 1）都返回
 * `{ ratio, label }`，否则 null。
 *
 * - 实付价 = 基准价 × 模型倍率 × 本组倍率（与 PP-01 同口径；官方价是参考价，只比实付）；
 * - 只对 token 型生效：官方价单位是「元 / 百万 token」，count 型（元/次）与 free
 *   量纲不同 / 免费不是折扣，均不显示；
 * - 免费、无官方价、不低于官方价（ratio ≥ 1）、0 价（ratio = 0）都不显示；
 * - 依次比对输入 / 输出 / 缓存价，任一命中即返回；1 折（0.095–0.105）保留醒目样式。
 */
export function officialDealOf(
  row: PublicPricingModel,
  groupRatio = 1,
  language = 'zh',
): { ratio: number; label: string } | null {
  if (priceTypeOf(row.price_type) !== 'token') return null;
  const factor = rowModelRatio(row) * normalizeGroupRatio(groupRatio);
  const pairs: Array<[number | null | undefined, number | null | undefined]> = [
    [row.input_price, row.official_input_price],
    [row.output_price, row.official_output_price],
    [row.cache_price, row.official_cache_price],
  ];
  for (const [our, official] of pairs) {
    const ourEffective = our == null || !Number.isFinite(our) ? null : our * factor;
    const ratio = discountRatio(ourEffective, official);
    if (ratio == null) continue;
    if (ratio > 0 && ratio < 1) {
      return { ratio, label: formatDiscountLabel(ratio, language) };
    }
  }
  return null;
}

/**
 * token 型「实际按 0 计费」判据（PP-13，与 ModelPriceTable / ModelManage 对齐）：
 * 输入/输出全 0、无缓存价、且未配正的按次价 → 显示「免费」而不是 ¥0。
 * **双计价例外**：配了正按次价的模型对按次套餐仍收费，不能标免费。
 */
export function isZeroTokenPrice(row: PublicPricingModel): boolean {
  if (priceTypeOf(row.price_type) !== 'token') return false;
  const input = row.input_price;
  const output = row.output_price;
  const count = countPriceOf(row);
  return (
    input === 0 &&
    output === 0 &&
    !hasCachePrice(row) &&
    !(count != null && count > 0)
  );
}

/**
 * 免费判据（价格单元格与模型名徽标**同口径**）：free 型，或 token 零计费
 * （`isZeroTokenPrice`）。价格单元格与模型名旁的「免费」徽标都走这里，避免两处
 * 判定分裂。未定价行由调用方先用 `isUnpriced` 排除（无价 ≠ 免费）。
 */
export function isFreeModel(row: PublicPricingModel): boolean {
  return priceTypeOf(row.price_type) === 'free' || isZeroTokenPrice(row);
}

/** 行是否已下架（`listed===false`；旧后端不下发该字段按上架处理）。 */
export function isDelisted(row: PublicPricingModel): boolean {
  return row.listed === false;
}

/**
 * 行是否「未定价」：供应商新增模型自动生成的同名默认映射、尚未配价（仅管理员可见）。
 * 优先认后端 `priced===false`；旧后端无该字段时回退判据 —— 无计价类型且三项价全空。
 */
export function isUnpriced(row: PublicPricingModel): boolean {
  if (row.priced === false) return true;
  if (row.priced === true) return false;
  return (
    row.price_type == null &&
    row.input_price == null &&
    row.output_price == null &&
    row.count_price == null
  );
}

/**
 * 客户可见判据（前端防御层）：**已定价且已上架**。
 *
 * 后端公开定价对普通用户已按同一判据过滤；这里再兜一层，防止旧后端 / 后端回归
 * 把 `priced=false`（未定价）或 `listed=false`（已下架）的行下发给客户。旧后端
 * 不下发这两字段时 `isUnpriced` / `isDelisted` 的兼容判据按「可见」处理，不会误伤。
 */
export function isCustomerVisible(row: PublicPricingModel): boolean {
  return !isUnpriced(row) && !isDelisted(row);
}

/**
 * 行上的官方价三字段（原值回传；缺失 = null）。
 * 后端 `upsertModelPrice` 是整条替换（未传 = 写 null），因此所有价格写入
 * （编辑保存 / 设为免费 / 上下架）都必须带上，否则官方价会被静默清空。
 */
export function officialPayloadOf(row: PublicPricingModel): {
  official_input_price: number | null;
  official_output_price: number | null;
  official_cache_price: number | null;
} {
  return {
    official_input_price: row.official_input_price ?? null,
    official_output_price: row.official_output_price ?? null,
    official_cache_price: row.official_cache_price ?? null,
  };
}

/** 按当前套餐口径是否免费（按次套餐只认显式 free 型，不把按量免费当作免费调用）。 */
export function isFreeForBillingMode(row: PublicPricingModel, billingMode: BillingMode): boolean {
  if (isUnpriced(row)) return false;
  return billingMode === 'count' ? priceTypeOf(row.price_type) === 'free' : isFreeModel(row);
}

/**
 * 每百万 → 目标单位缩放：1M = ×1，1K = ÷1000。
 *
 * **方向注意**：后端 raw 价已是「每 1M token」（2026-12 重标定），故 1M 原样、
 * 1K 缩小 1000 倍 —— 与旧的 `unitScale`（1k=1 / 1m=×1000）方向相反，别沿用。
 */
export function unitScaleFromMillion(unit: TokenUnit): number {
  return unit === '1m' ? 1 : 1 / PER_MILLION_SCALE;
}

/**
 * 后端 CNY 基准价 → 展示价。
 *
 * - `cny`：后端 raw 值 —— token 时 **CNY / 百万 token**，count 时 **CNY / 次**；
 * - `fxRate`：1 USD = ? CNY（用于 USD 视图换算；CNY 视图不参与计算）；
 * - `currency`：'CNY'（缺省）恒原值；'USD' = cny ÷ fxRate；
 * - `skipUnit`：按次价与 token 单位无关，置 true 时不按 1K/1M 缩放；
 * - token 视图再按 `unitScaleFromMillion`（1M=×1、1K=÷1000）缩放。
 *
 * 缺失 / 非有限值返回 null —— 界面显示「—」，**不把缺价显示成 0**。
 * USD 视图下 fxRate 非法（≤0 / 非有限）也返回 null，避免除零。
 */
export function toDisplayPrice(
  cny: number | null | undefined,
  fxRate: number,
  unit: TokenUnit,
  skipUnit = false,
  currency = 'CNY',
): number | null {
  if (cny == null || !Number.isFinite(cny)) return null;
  let base = cny;
  if (currency === 'USD') {
    if (!Number.isFinite(fxRate) || fxRate <= 0) return null;
    base = cny / fxRate;
  }
  return skipUnit ? base : base * unitScaleFromMillion(unit);
}

/** 常见币种符号；未收录的币种回落为「代码 + 空格」。JPY 用「JP¥」与人民币区分（P2-3）。 */
const CURRENCY_SYMBOLS: Record<string, string> = {
  USD: '$',
  CNY: '¥',
  EUR: '€',
  JPY: 'JP¥',
  GBP: '£',
  HKD: 'HK$',
};

export function currencySymbol(code: string): string {
  return CURRENCY_SYMBOLS[code] ?? `${code} `;
}

/** 人民币缺省汇率（1 USD = 7.3 CNY）：后端未配置（0/缺失）时展示层兜底。 */
export const DEFAULT_FX_RATE_CNY = 7.3;

/** 实付价 hover 公式：只对非 1 的因子出文案（模型倍率 / 本组倍率）。 */
export function priceFormulaTitle(
  base: number,
  symbol: string,
  modelRatio: number,
  groupRatio: number,
  effective: number,
  t: (key: string, opts?: Record<string, unknown>) => string,
): string {
  const baseText = `${symbol}${formatPriceNumber(base)}`;
  const effectiveText = `${symbol}${formatPriceNumber(effective)}`;
  if (modelRatio !== 1 && groupRatio !== 1) {
    return t(
      '基准价 {{base}} × 模型倍率 {{modelRatio}} × 本组倍率 {{groupRatio}} = 实付 {{effective}}',
      {
        base: baseText,
        modelRatio: formatPriceNumber(modelRatio),
        groupRatio: formatPriceNumber(groupRatio),
        effective: effectiveText,
      },
    );
  }
  if (modelRatio !== 1) {
    return t('基准价 {{base}} × 模型倍率 {{ratio}} = 实付 {{effective}}', {
      base: baseText,
      ratio: formatPriceNumber(modelRatio),
      effective: effectiveText,
    });
  }
  return t('基准价 {{base}} × 本组倍率 {{ratio}} = 实付 {{effective}}', {
    base: baseText,
    ratio: formatPriceNumber(groupRatio),
    effective: effectiveText,
  });
}

/** 实付价说明小字：模型倍率 / 本组倍率哪个 ≠1 就标哪个。 */
export function ratioNoteText(
  modelRatio: number,
  groupRatio: number,
  groupName: string,
  t: (key: string, opts?: Record<string, unknown>) => string,
): string {
  if (modelRatio !== 1 && groupRatio !== 1) {
    return groupName
      ? t('实付价 · 模型倍率 ×{{modelRatio}} · {{group}} ×{{groupRatio}}', {
          modelRatio: formatPriceNumber(modelRatio),
          group: groupName,
          groupRatio: formatPriceNumber(groupRatio),
        })
      : t('实付价 · 模型倍率 ×{{modelRatio}} · 本组 ×{{groupRatio}}', {
          modelRatio: formatPriceNumber(modelRatio),
          groupRatio: formatPriceNumber(groupRatio),
        });
  }
  if (modelRatio !== 1) {
    return t('实付价 · 模型倍率 ×{{ratio}}', { ratio: formatPriceNumber(modelRatio) });
  }
  return groupName
    ? t('实付价 · {{group}} ×{{ratio}}', {
        group: groupName,
        ratio: formatPriceNumber(groupRatio),
      })
    : t('实付价 · 本组 ×{{ratio}}', { ratio: formatPriceNumber(groupRatio) });
}

/** 后端能力键 → 本地化标签（PP-36：中文界面不再直出 tools/vision 等英文键）。 */
export const CAPABILITY_LABELS: Record<string, string> = {
  chat: '对话',
  vision: '图片识别',
  video: '视频识别',
  tool: '工具调用',
  tools: '工具调用',
  audio: '音频',
  reasoning: '支持思考',
  embedding: '向量嵌入',
  rerank: '重排序',
  image: '图像生成',
};

/** 能力标签渲染文案：已知键走 i18n，未知键原样（不吞信息）。 */
export function capabilityLabel(cap: string, t: (key: string) => string): string {
  const key = CAPABILITY_LABELS[cap];
  return key ? t(key) : cap;
}

/* ── 模型广场：视图 / 上下文 / 排序（new-api 对照） ───────────────────── */

/** 视图模式：卡片网格 ↔ 表格。首次访问默认卡片。 */
export type ModelSquareView = 'table' | 'card';

/** 视图偏好持久化键（独立于 `mpg:display`：币种/单位 JSON 形状保持不变）。 */
export const VIEW_STORE_KEY = 'mpg:view';

export function isModelSquareView(value: unknown): value is ModelSquareView {
  return value === 'table' || value === 'card';
}

/** 首次打开默认卡片。读持久化视图：'card'（以及上游旧键值 'cards'）→ 卡片；其余（非法/存储不可用）回落表格。 */
export function readPersistedView(): ModelSquareView {
  try {
    const raw = localStorage.getItem(VIEW_STORE_KEY);
    return raw === null || raw === 'card' || raw === 'cards' ? 'card' : 'table';
  } catch {
    return 'table';
  }
}

/** 写回视图偏好；写入失败（隐私模式等）静默降级为不持久化。 */
export function persistView(view: ModelSquareView): void {
  try {
    localStorage.setItem(VIEW_STORE_KEY, view);
  } catch {
    /* 不影响本次会话内的展示 */
  }
}

/** 上下文长度筛选档位（字段缺失时整组筛选不渲染，优雅降级）。 */
export type ContextBucket = 'all' | '128k' | '32k' | 'small';
export const CONTEXT_BUCKETS: Exclude<ContextBucket, 'all'>[] = ['128k', '32k', 'small'];

/** 上下文长度归档：≥128K / 32K–128K / <32K；缺失/非正数返回 null（不匹配任何档位）。 */
export function contextBucketOf(length: number | null | undefined): Exclude<ContextBucket, 'all'> | null {
  if (length == null || !Number.isFinite(length) || length <= 0) return null;
  if (length >= 128_000) return '128k';
  if (length >= 32_000) return '32k';
  return 'small';
}

export function matchesContextFilter(
  length: number | null | undefined,
  filter: ContextBucket,
): boolean {
  if (filter === 'all') return true;
  return contextBucketOf(length) === filter;
}

/** 服务端排序键（`model_order`：recommended / requests / tokens）。 */
export type RankSortKey = 'recommended' | 'requests' | 'tokens';
export const RANK_SORT_KEYS: RankSortKey[] = ['recommended', 'requests', 'tokens'];

export function isRankSortKey(key: string): key is RankSortKey {
  return key === 'recommended' || key === 'requests' || key === 'tokens';
}

/** 构建「模型名（小写去空白）→ 名次」索引；名字大小写差异容错。 */
export function buildRankIndex(order: string[] | null | undefined): Map<string, number> {
  const index = new Map<string, number>();
  if (!Array.isArray(order)) return index;
  order.forEach((name, position) => {
    if (typeof name !== 'string') return;
    const key = name.trim().toLowerCase();
    if (key && !index.has(key)) index.set(key, position);
  });
  return index;
}

export function rankOf(index: Map<string, number>, modelName: string): number {
  const hit = index.get(modelName.trim().toLowerCase());
  return hit == null ? Number.POSITIVE_INFINITY : hit;
}

/** 读取 `model_order` 里的某个排序数组；缺失/非数组 → 空数组。 */
export function modelOrderList(
  order: { recommended?: string[]; requests?: string[]; tokens?: string[] } | null | undefined,
  key: RankSortKey,
): string[] {
  const list = order?.[key];
  return Array.isArray(list) ? list.filter((name): name is string => typeof name === 'string') : [];
}

/** 性能指标里的数值格式化：非有限 → "—"（绝不显示 NaN/0 冒充真实值）。 */
export function formatMetricValue(value: number | null | undefined, digits = 0): string {
  if (value == null || !Number.isFinite(value)) return '—';
  return value.toFixed(digits);
}
