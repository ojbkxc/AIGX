/**
 * ModelPricePage —— 「模型价格」页（登录可见；管理员可在此行内改价）。
 *
 * ## 数据来源（2026-12：后端 CNY / 百万 token + 双计价）
 *
 * `GET /api/pricing/public`（`api.getPublicPricing()`，登录可见；契约见
 * `api/endpoints/pricing.ts` 头注）。后端 raw 价现为 **CNY 基准**：
 * token 时 `input_price` / `output_price` / `cache_price` 是 **CNY / 百万 token**，
 * count 型 `input_price` 是 **CNY / 次**。2026-12 双计价新增：
 *
 * - 每模型 `count_price`（CNY / 次，可缺）：按次计费用户的「每次价」，
 *   与 token 价正交 —— token 型模型也可能配置；
 * - 顶层 `user_billing_mode`（`token` / `count`，缺省 `token`）：当前登录用户
 *   的计费方式（任一活跃订阅为按次即 count），页面据此在顶部提示「按哪种扣」。
 *
 * 本页做**纯前端**展示换算：
 * 1. 货币：CNY 视图恒原值；USD 视图 = CNY ÷ 汇率（1 USD = ? CNY，
 *    取 `currencies.CNY`，后端为 0/缺失时兜底 7.3）；
 * 2. 单位：token 价**恒为每百万 Token**（后端原口径，原样展示）；
 *    count 价（按次价 / count 型每次价）与单位无关（不缩放）。
 *
 * **换算不触发重新请求**：整份快照一次拉取，显示货币是纯展示维度，
 * queryKey 固定 `['pricing', 'public']`，切换货币零网络开销。
 *
 * ## 布局（对齐「模型管理」范式）
 *
 * 标题用 PageHeader（h1 20px/700、副标题 13px muted、右侧刷新按钮）；
 * 筛选行仿 `.mm-filters`：搜索 + 计价类型分段（全部/按量/按次/免费）+
 * 「有缓存价」分段 + 货币（只 CNY/USD）+ 排序下拉；
 * 控件统一 h30 / font12；表格仿 `.mm-table`（12.5px、fixed 布局、sticky 表头
 * 10.5px/600、td padding 8/10）。
 *
 * ## 缓存价显示（用户核心诉求：别再藏起来）
 *
 * 按量价不再拆成「输入价 / 输出价 / 缓存价」三列，而是同一单元格内三行小布局：
 * 输入 / 输出 / 缓存 —— 缓存价用弱化色但保持可读；未配置显示「—」并
 * hover 提示「未配置缓存价」。免费模型整格显示「免费」（绝不显示 0）。
 *
 * ## 双计价展示
 *
 * - 「按量价」列：输入 / 输出 / 缓存（CNY / 百万 token，随货币与单位换算）；
 * - 「按次价」列：优先 `effective_count_price`（有则显示每次价，null 表示按全局
 *   固定额度计费 → 显示「按固定额度」，绝不回退 `input_price`、不显示 ¥0）；
 * - 实付价：顶层 `user_group_ratio`（单值，取不到按 1.0）；倍率 ≠1 时价格 = 基准 × 倍率，
 *   并给出「实付价 · 组名 ×N」小字与 hover 公式；倍率 =1 只显示基准价。
 *   （整表 `group_ratio` 已从后端删除，不再读取。）
 * - 顶部提示条：来自 `user_billing_mode` 的「你当前按【按量/按次】计费」。
 *
 * ## 客户可见性（2026-12 客户视角需求）
 *
 * 「客户只能看见有价格的（含免费）与上架的模型」是硬判据（`isCustomerVisible` =
 * 非未定价 && 非已下架）：
 * - **非管理员**恒按该判据前端防御过滤 —— 后端已过滤，但旧后端 / 回归时即使误下发
 *   `priced=false` / `listed=false` 行也不会渲染；
 * - **管理员**默认也是客户视图（3 列、无行内操作），筛选行右侧的「显示未定价 / 已下架」
 *   开关打开后才显示全集（含未定价 / 已下架）与行内操作（编辑价格 / 去配价 / 上下架）；
 * - 计数：客户视图「共 N 个模型」；管理端开关打开后「可见 X / 共 Y 个模型」；
 * - 空态区分：数据本身为空 / 全被可见性过滤 →「暂无可展示的模型」（管理端可一键
 *   显示全部）；搜索与筛选无命中 →「无匹配结果」+ 清除引导。
 *
 * ## 表格与交互
 *
 * - **模型名单元格**：箭头 + 名称（ellipsis，title 全名，列宽收窄以免 USD 视图过长）
 *   + 「官方价 1 折」醒目徽标（售价 ≈ 官方价 ×0.1，容差 0.005；免费模型不显示）
 *   + 已下架标记。
 * - **免费置顶**：默认排序下 `price_type==='free'` 恒排第一（任意排序均置顶）。
 * - **管理员**（`isAdmin()`）：默认客户视图（3 列）；打开「显示未定价 / 已下架」后
 *   5 列 —— 模型 | 计价类型 | 按量价 | 按次价 | 操作；每行「编辑价格」行内展开编辑区
 *   （计价方式 / 输入 / 输出 / 缓存 / 按次价 / 倍率 + 设为免费 + 保存），保存调
 *   `api.upsertModelPrice`（CNY 原值直传，含 `count_price` 与行上 `official_*`
 *   ——官方价必须随请求回传，否则后端整条 upsert 会把它清空、1 折徽标消失）成功后
 *   `invalidateQueries(['pricing','public'])`。每行另有「上架/下架」按钮
 *   （调 `upsertModelPrice` 传 `listed` + 现有价格与 `official_*`）；下架行灰显 +
 *   标「已下架」。数据源即公开定价本身：管理员视角下 `listed=false` 的模型仍下发
 *   且带 `listed` 字段（普通用户视角已被后端过滤）。
 * - **非管理员**：极简三列 —— 模型 | 按量价 | 按次价（缓存价直接可见，不再藏进
 *   详情）；点模型名展开详情看上下文 / 能力 / 计价类型。
 *
 * ## 嵌入模式（Keys 页「模型价格」tab 复用）
 *
 * `embedded` 为 true 时隐藏自身 PageHeader（宿主页已有标题），其余行为不变 ——
 * 全站只保留这一套客户价格实现，规则/展示不再分叉。
 *
 * 货币/单位选择持久化在 localStorage `mpg:display`（缺省 CNY / 1M）。
 * 排序：默认按输入价升序；混合计价类型视图下价格排序禁用（量纲不可比），
 * 排序控件退化为模型名升序。移动端（≤767px）表格卡片化靠 td 的 `data-col` 列名。
 */
import { Fragment, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronDown, ChevronUp, Coins, RefreshCw, Search } from 'lucide-react';
import { api } from '../api';
import type { PublicPricingModel } from '../api/endpoints/pricing';
import { Badge, Button, EmptyState, Modal, SkeletonTable, Switch } from '../components/ui';
import PageHeader from '../components/PageHeader';
import { useToast } from '../components/Toast';
import { formatPriceNumber, PER_MILLION_SCALE, discountRatio, formatDiscount } from '../lib/pricingUnits';
import { isAdmin } from '../lib/utils';
import './ModelPricePage.css';

/** 计价方式三态（后端 `price_type`，未知/缺省按 token，与后端默认一致）。 */
export type PriceType = 'token' | 'count' | 'free';

/** Token 展示单位：1m（后端原口径，每百万）/ 1k（每千 = 每百万 ÷ 1000）。 */
export type TokenUnit = '1k' | '1m';

/** 可排序的列。 */
export type SortKey = 'model' | 'input' | 'output';
export type SortDir = 'asc' | 'desc';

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
 * - 优先 `effective_count_price`（t1 新增：有 `count_price` 时即该值；null 表示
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
 * 当前用户组倍率（A 方案：顶层 `user_group_ratio`，取不到按 1.0）。
 * 非有限 / 负数一律按 1.0 降级（只显示基准价，不报错）。
 */
export function normalizeGroupRatio(raw: number | null | undefined): number {
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? raw : 1;
}

/** 分组实付价 = 基准价 × 本组倍率。基准价缺失返回 null（界面显示「—」）。 */
export function applyGroupRatio(base: number | null, ratio: number): number | null {
  if (base == null || !Number.isFinite(base)) return null;
  return base * ratio;
}

/** 「官方价 1 折」判定目标比率与容差：售价 / 官方价 ≈ 0.1（±0.005 → 1 折）。 */
const OFFICIAL_DEAL_RATIO = 0.1;
const OFFICIAL_DEAL_TOLERANCE = 0.005;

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
 * 官方价「1 折」徽标数据：售价 ≈ 官方价 × 0.1 时返回 `{ ratio, label }`，
 * 否则 null。免费模型恒不显示（免费不是折扣）。依次比对输入 / 输出 / 缓存价，
 * 任一命中即返回对应折扣（如「1 折」）。
 */
export function officialDealOf(
  row: PublicPricingModel,
): { ratio: number; label: string } | null {
  if (priceTypeOf(row.price_type) === 'free') return null;
  const pairs: Array<[number | null | undefined, number | null | undefined]> = [
    [row.input_price, row.official_input_price],
    [row.output_price, row.official_output_price],
    [row.cache_price, row.official_cache_price],
  ];
  for (const [our, official] of pairs) {
    const ratio = discountRatio(our, official);
    if (ratio == null) continue;
    if (Math.abs(ratio - OFFICIAL_DEAL_RATIO) <= OFFICIAL_DEAL_TOLERANCE) {
      return { ratio, label: formatDiscount(ratio) };
    }
  }
  return null;
}

/**
 * 行上的官方价三字段（原值回传；缺失 = null）。
 * 后端 `upsertModelPrice` 是整条替换（未传 = 写 null），因此所有价格写入
 * （编辑保存 / 设为免费 / 上下架）都必须带上，否则官方价会被静默清空。
 */
function officialPayloadOf(row: PublicPricingModel): {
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

/**
 * 模型名单元格：展开箭头 + 名称（ellipsis，title 全名）+ 徽标。
 * - 官方价 1 折徽标（醒目，仅 token/count 且命中折扣时）；
 * - 已下架标记（行灰显的辅助文字）。
 */
function renderModelCell(
  row: PublicPricingModel,
  isOpen: boolean,
  onToggle: () => void,
  t: (key: string, opts?: Record<string, unknown>) => string,
): ReactNode {
  const deal = officialDealOf(row);
  const delisted = isDelisted(row);
  const unpriced = isUnpriced(row);
  return (
    <div className="mpg-model-cell">
      <button
        type="button"
        className="mpg-model-toggle"
        onClick={onToggle}
        aria-expanded={isOpen}
      >
        {isOpen ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
        <span className="mpg-model" title={row.model_name}>
          {row.model_name}
        </span>
      </button>
      {deal && (
        <span
          className="mpg-official-badge"
          title={t('售价约为官方价 ×{{ratio}}', {
            ratio: formatPriceNumber(deal.ratio),
          })}
        >
          {t('官方价 {{discount}}', { discount: deal.label })}
        </span>
      )}
      {unpriced && <span className="mpg-unpriced-tag">{t('未定价')}</span>}
      {!unpriced && delisted && <span className="mpg-delisted-tag">{t('已下架')}</span>}
    </div>
  );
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

/** 展示偏好（货币/单位）持久化键；值为 JSON `{ currency, unit }`（P2-2）。 */
const DISPLAY_STORE_KEY = 'mpg:display';

/** 人民币缺省汇率（1 USD = 7.3 CNY）：后端未配置（0/缺失）时展示层兜底。 */
const DEFAULT_FX_RATE_CNY = 7.3;

/** 计价类型筛选档位（分段控件）。 */
const PRICE_TYPE_OPTIONS: Array<['all' | PriceType, string]> = [
  ['all', '全部'],
  ['token', '按量'],
  ['count', '按次'],
  ['free', '免费'],
];

/**
 * 读持久化的展示偏好：JSON 解析失败 / 形状不对 / 非法值一律回落缺省（CNY）。
 *
 * **单位恒为 1M（每百万 Token）**：按量价口径统一为「元 / 百万 Token」，
 * 不再提供 1K 视图（旧版本存过 `unit:"1k"` 也一律忽略，避免用户看到 ÷1000 的价）。
 */
function readPersistedDisplay(): { currency: string; unit: TokenUnit } {
  const fallback = { currency: 'CNY', unit: '1m' as TokenUnit };
  try {
    const raw = localStorage.getItem(DISPLAY_STORE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as { currency?: unknown };
    return {
      currency: typeof parsed.currency === 'string' && parsed.currency !== '' ? parsed.currency : 'CNY',
      unit: '1m',
    };
  } catch {
    return fallback;
  }
}

/**
 * 按量价单元格（token 三行小布局）：输入 / 输出 / 缓存。
 *
 * - 缓存价弱化色但可读；未配置显示「—」并 hover 提示「未配置缓存价」；
 * - count 型模型无按量价（按次计费）→ 「—」+ hover 说明；
 * - free 型整格显示「免费」，绝不显示 0；
 * - 本组倍率 ≠ 1 时显示「实付价」并在 hover 里给出「基准价 × 倍率 = 实付」公式；
 *   倍率 = 1 只显示基准价（不双显）。
 */
function renderVolumePriceCell(
  row: PublicPricingModel,
  fx: number,
  unit: TokenUnit,
  currency: string,
  groupRatio: number,
  groupName: string,
  t: (key: string, opts?: Record<string, unknown>) => string,
): ReactNode {
  const pt = priceTypeOf(row.price_type);
  if (isUnpriced(row)) {
    return (
      <span className="mpg-muted" title={t('该模型尚未配置价格')}>
        —
      </span>
    );
  }
  if (pt === 'free') return <span className="mpg-free">{t('免费')}</span>;
  if (pt === 'count') {
    return (
      <span className="mpg-muted" title={t('该模型按次计费，无按量价')}>
        —
      </span>
    );
  }
  const symbol = currencySymbol(currency);
  const input = toDisplayPrice(row.input_price, fx, unit, false, currency);
  const output = toDisplayPrice(row.output_price, fx, unit, false, currency);
  // 与「有缓存价」筛选同口径：cache_price 为 0/null/缺失都视为「未配置」（显示「—」），
  // 避免筛选判「未配置」而单元格又显示 ¥0 的口径分裂。
  const cache = hasCachePrice(row)
    ? toDisplayPrice(row.cache_price, fx, unit, false, currency)
    : null;
  const amount = (v: number | null, cls = 'mpg-price'): ReactNode => {
    const effective = applyGroupRatio(v, groupRatio);
    if (effective == null) return <span className="mpg-muted">—</span>;
    const title =
      groupRatio !== 1 && v != null
        ? t('基准价 {{base}} × 本组倍率 {{ratio}} = 实付 {{effective}}', {
            base: `${symbol}${formatPriceNumber(v)}`,
            ratio: formatPriceNumber(groupRatio),
            effective: `${symbol}${formatPriceNumber(effective)}`,
          })
        : undefined;
    return (
      <span className={cls} title={title}>
        {symbol}
        {formatPriceNumber(effective)}
      </span>
    );
  };
  return (
    <div className="mpg-price-stack">
      <span className="mpg-price-line">
        <span className="mpg-price-label">{t('输入')}</span>
        {amount(input)}
      </span>
      <span className="mpg-price-line">
        <span className="mpg-price-label">{t('输出')}</span>
        {amount(output)}
      </span>
      <span
        className="mpg-price-line"
        title={
          cache == null
            ? t('未配置缓存价')
            : t('命中上下文缓存时的输入价（通常远低于常规输入价）')
        }
      >
        <span className="mpg-price-label">{t('缓存')}</span>
        {amount(cache, 'mpg-price mpg-price-cache')}
      </span>
      {groupRatio !== 1 && (
        <span className="mpg-price-ratio" title={t('实付价 = 基准价 × 本组倍率')}>
          {groupName
            ? t('实付价 · {{group}} ×{{ratio}}', {
                group: groupName,
                ratio: formatPriceNumber(groupRatio),
              })
            : t('实付价 · 本组 ×{{ratio}}', { ratio: formatPriceNumber(groupRatio) })}
        </span>
      )}
    </div>
  );
}

/**
 * 按次价单元格：`count_price`（CNY/次；与 token 单位无关，不缩放）。
 * - free → 「—」；
 * - count 型但未配 count_price → 「按固定额度」占位（按次套餐真实扣全局固定额度，
 *   **不是** input_price；不再回退展示 input_price 误导客户）；
 * - token 型未配 count_price → 「—」（未配置按次价，该列对按量用户无意义）。
 * 倍率 ≠ 1 时同样换算为实付价。
 */
function renderCountPriceCell(
  row: PublicPricingModel,
  fx: number,
  currency: string,
  groupRatio: number,
  t: (key: string, opts?: Record<string, unknown>) => string,
): ReactNode {
  const pt = priceTypeOf(row.price_type);
  if (isUnpriced(row)) {
    return (
      <span className="mpg-muted" title={t('该模型尚未配置价格')}>
        —
      </span>
    );
  }
  if (pt === 'free') {
    return (
      <span className="mpg-muted" title={t('免费模型不产生费用')}>
        —
      </span>
    );
  }
  const raw = countPriceOf(row);
  const base = toDisplayPrice(raw, fx, '1m', true, currency);
  if (base == null) {
    if (pt === 'count') {
      return (
        <span className="mpg-muted" title={t('未配置按次价：按次套餐按全局固定额度扣费')}>
          {t('按固定额度')}
        </span>
      );
    }
    return (
      <span className="mpg-muted" title={t('未配置按次价')}>
        —
      </span>
    );
  }
  const effective = applyGroupRatio(base, groupRatio);
  const title =
    groupRatio !== 1
      ? t('基准价 {{base}} × 本组倍率 {{ratio}} = 实付 {{effective}}', {
          base: `${currencySymbol(currency)}${formatPriceNumber(base)}`,
          ratio: formatPriceNumber(groupRatio),
          effective: `${currencySymbol(currency)}${formatPriceNumber(effective)}`,
        })
      : undefined;
  return (
    <span className="mpg-price mpg-price-count" title={title}>
      {currencySymbol(currency)}
      {formatPriceNumber(effective)}
    </span>
  );
}

export interface ModelPricePageProps {
  /** 嵌入宿主页（Keys「模型价格」tab）时为 true：隐藏自身 PageHeader，只渲染内容。 */
  embedded?: boolean;
}

export default function ModelPricePage({ embedded = false }: ModelPricePageProps = {}): JSX.Element {
  const { t } = useTranslation();
  const addToast = useToast();
  // 管理员默认也是客户视图（3 列）；打开「显示未定价 / 已下架」后叠加 5 列编辑能力。
  // 非管理员恒为极简三列。
  const admin = isAdmin();
  // 管理端「显示未定价 / 已下架」开关：默认关 = 客户视图（只有有价且上架的行）。
  const [showAll, setShowAll] = useState(false);

  // 展示偏好持久化（P2-2）：初始从 localStorage 读币种；**单位恒为每百万 Token**。
  const [persistedDisplay] = useState(readPersistedDisplay);
  const [currency, setCurrency] = useState(persistedDisplay.currency);
  const unit: TokenUnit = '1m';
  const [query, setQuery] = useState('');
  const [priceType, setPriceType] = useState<'all' | PriceType>('all');
  // 「有缓存价」筛选：只显示 cache_price > 0 的模型（用户核心诉求：缓存价要好找）
  const [cacheFilter, setCacheFilter] = useState<'all' | 'has'>('all');
  // 默认按输入价升序：最便宜在前（P1-3）；混合计价视图下失效（见 priceSortDisabled）
  const [sort, setSort] = useState<{ key: SortKey; dir: SortDir }>({ key: 'input', dir: 'asc' });
  const [expanded, setExpanded] = useState<string | null>(null);

  // ── 管理员行内改价（仅 admin 可见/可用；非 admin 不渲染编辑入口）──
  const queryClient = useQueryClient();
  const [editingModel, setEditingModel] = useState<string | null>(null);
  const [editType, setEditType] = useState<PriceType>('token');
  const [editInput, setEditInput] = useState('');
  const [editOutput, setEditOutput] = useState('');
  const [editCache, setEditCache] = useState('');
  const [editCountPrice, setEditCountPrice] = useState('');
  const [editRatio, setEditRatio] = useState('');
  const [savingModel, setSavingModel] = useState<string | null>(null);
  // 上架/下架请求进行中的模型（按钮禁用 + 文案「处理中…」）
  const [listingModel, setListingModel] = useState<string | null>(null);
  // P0：「设为免费」二次确认弹窗的目标行（非空 = 弹窗打开）。不可撤销操作不裸提交。
  const [confirmFreeRow, setConfirmFreeRow] = useState<PublicPricingModel | null>(null);

  /** 打开某行的行内编辑区：以原始 CNY 值（每百万 / 按次）预填，不做任何换算。 */
  const startEdit = (row: PublicPricingModel): void => {
    // 保存中禁止切行：否则新行编辑器打开、旧行保存完成后 setEditingModel(null) 会把它关掉并丢改动。
    if (savingModel !== null) return;
    const pt = priceTypeOf(row.price_type);
    setEditingModel(row.model_name);
    // 未定价行（无 price_type / 无价）：默认按量编辑，管理员填价即可上架。
    setEditType(isUnpriced(row) ? 'token' : pt);
    setEditInput(row.input_price != null ? String(row.input_price) : '');
    setEditOutput(row.output_price != null ? String(row.output_price) : '');
    setEditCache(row.cache_price != null ? String(row.cache_price) : '');
    setEditCountPrice(row.count_price != null ? String(row.count_price) : '');
    setEditRatio('');
  };

  const cancelEdit = (): void => {
    setEditingModel(null);
  };

  /** 非负数字校验：空串按 0，非法/负数返回 null。 */
  const parseNonNeg = (raw: string): number | null => {
    const text = raw.trim();
    if (text === '') return 0;
    const n = Number(text);
    return Number.isFinite(n) && n >= 0 ? n : null;
  };

  /** 保存编辑：CNY 原值直传（按次只用 input_price；免费全 0；按次价可空）。 */
  const saveEdit = async (row: PublicPricingModel): Promise<void> => {
    // P1：free 分支不渲染输入框，但仍强制 input=0 —— 否则 saveEdit 解析的是上一
    // 计价方式残留的 editInput，会把「免费」模型写回一个非 0 输入价。
    let input = 0;
    let output = 0;
    let cache: number | null = null;
    let countPrice: number | null | undefined;
    if (editType === 'free') {
      input = 0;
      output = 0;
      cache = null;
      // free 不传 count_price（免费模型任何套餐下都扣 0），同时显式清掉残留的按次价。
      countPrice = null;
    } else {
      const parsedInput = parseNonNeg(editInput);
      if (parsedInput == null) {
        addToast(t('价格必须是非负数字'), 'error');
        return;
      }
      input = parsedInput;
      if (editType === 'token') {
        const out = parseNonNeg(editOutput);
        if (out == null) {
          addToast(t('价格必须是非负数字'), 'error');
          return;
        }
        output = out;
        const c = editCache.trim() === '' ? null : parseNonNeg(editCache);
        if (c === null && editCache.trim() !== '') {
          addToast(t('价格必须是非负数字'), 'error');
          return;
        }
        cache = c;
      }
      // 按次价：空串 = 未配置（null）
      const text = editCountPrice.trim();
      if (text === '') {
        countPrice = null;
      } else {
        const c = parseNonNeg(text);
        if (c == null) {
          addToast(t('价格必须是非负数字'), 'error');
          return;
        }
        countPrice = c;
      }
    }
    let ratio: number | undefined;
    if (editRatio.trim() !== '') {
      const r = Number(editRatio);
      if (!Number.isFinite(r) || r < 0) {
        addToast(t('价格必须是非负数字'), 'error');
        return;
      }
      ratio = r;
    }
    await persistPrice(row.model_name, {
      input_price: input,
      output_price: output,
      cache_price: cache,
      price_type: editType,
      ...(countPrice === undefined ? {} : { count_price: countPrice }),
      ...(ratio === undefined ? {} : { model_ratio: ratio }),
      // 官方价必须原样回传：后端 upsert 是整条替换（缺省 = 写 null），
      // 不回传会把管理员登记的 official_* 静默清空、「官方价 1 折」徽标消失。
      ...officialPayloadOf(row),
      // 未定价行（供应商新增、尚未配价）：保存即上架，显式传 listed:true。
      ...(isUnpriced(row) ? { listed: true } : {}),
    });
  };

  /** 一键设为免费：需二次确认（不可撤销）。确认后 input/output 归 0、显式清空缓存/按次价。 */
  const requestSetFree = (row: PublicPricingModel): void => {
    if (savingModel !== null) return;
    setConfirmFreeRow(row);
  };

  const confirmSetFree = async (): Promise<void> => {
    const row = confirmFreeRow;
    if (!row) return;
    setConfirmFreeRow(null);
    // 显式传 cache_price/count_price = null：后端 upsert 是整条替换，Option 默认 None
    // 会把未传字段写空；这里写明意图，避免「残留缓存价/按次价」的歧义（都会归 null）。
    await persistPrice(row.model_name, {
      input_price: 0,
      output_price: 0,
      cache_price: null,
      count_price: null,
      price_type: 'free',
      ...officialPayloadOf(row),
    });
  };

  /** 统一提交出口：调 upsertModelPrice → invalidate 公开定价 → 提示。 */
  const persistPrice = async (
    model: string,
    payload: {
      input_price: number;
      output_price: number;
      cache_price?: number | null;
      count_price?: number | null;
      price_type?: string;
      model_ratio?: number;
      listed?: boolean;
      official_input_price?: number | null;
      official_output_price?: number | null;
      official_cache_price?: number | null;
    },
  ): Promise<void> => {
    setSavingModel(model);
    try {
      // `count_price` 为 2026-12 双计价新增字段（端点签名已声明该可选字段）；
      // 变量形式传参保留，避免未来再加字段时逐个改调用点。
      const body = { model, ...payload };
      await api.upsertModelPrice(body);
      await queryClient.invalidateQueries({ queryKey: ['pricing', 'public'] });
      setEditingModel(null);
      addToast(t('价格已保存'), 'success');
    } catch (err) {
      addToast(err instanceof Error ? err.message : t('保存失败'), 'error');
    } finally {
      setSavingModel(null);
    }
  };

  /**
   * 上架 / 下架：调 `upsertModelPrice` 传 `listed`（后端整条 upsert，故需带齐现有价格
   * 字段，避免把价格写空）。成功后 invalidate 公开定价重新拉取（管理端视角会重新带出该行）。
   */
  const toggleListing = async (row: PublicPricingModel): Promise<void> => {
    if (listingModel !== null || savingModel !== null) return;
    const nextListed = isDelisted(row);
    setListingModel(row.model_name);
    try {
      await api.upsertModelPrice({
        model: row.model_name,
        input_price: row.input_price ?? 0,
        output_price: row.output_price ?? 0,
        cache_price: row.cache_price ?? null,
        count_price: row.count_price ?? null,
        price_type: row.price_type,
        listed: nextListed,
        ...officialPayloadOf(row),
      });
      await queryClient.invalidateQueries({ queryKey: ['pricing', 'public'] });
      addToast(nextListed ? t('已上架') : t('已下架'), 'success');
    } catch (err) {
      addToast(err instanceof Error ? err.message : t('操作失败'), 'error');
    } finally {
      setListingModel(null);
    }
  };

  const { data, isLoading, isError, error, refetch } = useQuery({    queryKey: ['pricing', 'public'],
    queryFn: () => api.getPublicPricing(),
  });

  // 稳定化派生数据：`?? []` 的兜底每次渲染都会造新数组，会让下游 useMemo 失效，
  // 故按 data 引用收敛（data 不变则引用不变）。
  const models = useMemo(() => data?.data?.models ?? [], [data]);
  const currencies = useMemo(() => data?.data?.currencies ?? {}, [data]);
  // 当前用户组倍率（顶层 user_group_ratio，取不到按 1.0）+ 组名（用于文案）。
  // 后端已删除整表 `group_ratio`（admin-only，全表下发会泄露分组信息），实付价只用
  // 单个 `user_group_ratio`。字段由 t1 后端新增，前端类型尚未同步 —— 这里局部断言，
  // 避免跨所有权改共享类型文件。旧后端缺字段时降级 1.0（只显示基准价，不报错）。
  const pricingExtras = data?.data as
    | (Record<string, unknown> & { user_group_ratio?: number; user_group?: string })
    | undefined;
  const groupRatio = useMemo(
    () => normalizeGroupRatio(pricingExtras?.user_group_ratio),
    [pricingExtras],
  );
  const groupName = useMemo(
    () => (typeof pricingExtras?.user_group === 'string' ? pricingExtras.user_group : ''),
    [pricingExtras],
  );
  // 当前登录用户的计费类型（token=按量 / count=按次；缺省按量）
  const billingMode = useMemo<BillingMode>(
    () => normalizeBillingMode(data?.data?.user_billing_mode),
    [data],
  );

  /** 币种选项：只展示 CNY 与 USD（后端可能下发更多币种，本页不展示；见需求）。 */
  const currencyCodes = useMemo<string[]>(() => ['CNY', 'USD'], []);

  // 汇率（1 USD = ? CNY）：与显示币种无关，恒取 CNY 汇率；后端未配置（0/缺失）兜底 7.3。
  // USD 视图按 cny ÷ fx 换算（见 toDisplayPrice），CNY 视图不参与该汇率计算。
  const cnyRate = currencies.CNY;
  const fx =
    typeof cnyRate === 'number' && Number.isFinite(cnyRate) && cnyRate > 0
      ? cnyRate
      : DEFAULT_FX_RATE_CNY;

  // P2-2 兜底：持久化的币种不在可选清单（脏值 / 旧版本存了 JPY 等）时收敛回 CNY。
  // render 期派生状态收敛（同 ListPage everLoaded 的钳位模式）：data 到位后收敛一次即停。
  if (data && !currencyCodes.includes(currency)) {
    setCurrency('CNY');
  }

  // P2-2 写回：币种变化即持久化（单位恒 1m）；写入失败（隐私模式等）静默降级为不持久化。
  useEffect(() => {
    try {
      localStorage.setItem(DISPLAY_STORE_KEY, JSON.stringify({ currency, unit: '1m' }));
    } catch {
      /* 不影响本次会话内的展示 */
    }
  }, [currency]);

  // 客户可见行（前端防御层）：非管理员恒过滤；管理员开关关（默认）也是客户视图。
  // 开关打开后才使用全集（未定价 / 已下架行 + 行内操作）。
  const baseRows = useMemo(
    () => (admin && showAll ? models : models.filter(isCustomerVisible)),
    [models, admin, showAll],
  );

  /** 搜索（模型名）+ 计价类型 + 有缓存价 筛选后的可见行（排序前）。 */
  const visibleRows = useMemo(() => {
    const q = query.trim().toLowerCase();
    return baseRows.filter((m) => {
      if (q && !m.model_name.toLowerCase().includes(q)) return false;
      if (priceType !== 'all' && priceTypeOf(m.price_type) !== priceType) return false;
      if (cacheFilter === 'has' && !hasCachePrice(m)) return false;
      return true;
    });
  }, [baseRows, query, priceType, cacheFilter]);

  /**
   * 混合计价视图（P1-3）：未筛选计价类型且可见行跨多种计价类型时，价格排序禁用
   * ——按次价（CNY/次）与 token 价（CNY/每 1M）量纲不同，不可直接比。
   * 已筛选（单一类型）或搜索后视图只剩一种类型时，价格排序照常生效。
   */
  const priceSortDisabled =
    priceType === 'all' && new Set(visibleRows.map((m) => priceTypeOf(m.price_type))).size > 1;

  /** 实际生效的排序：混合视图下价格排序退化为模型名升序（稳定次序）。 */
  const effectiveSort = useMemo<{ key: SortKey; dir: SortDir }>(
    () => (priceSortDisabled && sort.key !== 'model' ? { key: 'model', dir: 'asc' } : sort),
    [priceSortDisabled, sort],
  );

  /** 排序（免费置顶 → 模型名 / 输入价 / 输出价；缺失价恒排最后）。 */
  const filtered = useMemo(() => {
    const dir = effectiveSort.dir === 'asc' ? 1 : -1;
    const sorted = [...visibleRows].sort((a, b) => {
      // 免费模型恒置顶（默认及任意排序下都优先展示，符合「免费引流」诉求）。
      const aFree = priceTypeOf(a.price_type) === 'free';
      const bFree = priceTypeOf(b.price_type) === 'free';
      if (aFree !== bFree) return aFree ? -1 : 1;
      if (effectiveSort.key === 'model') return a.model_name.localeCompare(b.model_name) * dir;
      // 数值列：缺失价（null / 非有限值）恒排最后，升降序都落尾
      const av = effectiveSort.key === 'input' ? a.input_price : a.output_price;
      const bv = effectiveSort.key === 'input' ? b.input_price : b.output_price;
      const aNull = av == null || !Number.isFinite(av);
      const bNull = bv == null || !Number.isFinite(bv);
      if (aNull && bNull) return 0;
      if (aNull) return 1;
      if (bNull) return -1;
      return (av - bv) * dir;
    });
    return sorted;
  }, [visibleRows, effectiveSort]);

  const isEmpty = !isLoading && !isError && data != null && filtered.length === 0;

  /** 搜索/筛选无命中时的空态引导——一键清除搜索与全部筛选。 */
  const resetFilters = (): void => {
    setQuery('');
    setPriceType('all');
    setCacheFilter('all');
  };

  // 行计数（跟随搜索/筛选）：客户视图「共 N 个模型」；管理端开关打开后
  // 「可见 X / 共 Y 个模型」（X = 当前结果里客户可见的行数）。
  const visibleInFiltered = filtered.filter(isCustomerVisible).length;
  const countText =
    admin && showAll
      ? t('可见 {{visible}} / 共 {{total}} 个模型', {
          visible: visibleInFiltered,
          total: filtered.length,
        })
      : t('共 {{n}} 个模型', { n: filtered.length });

  // 空态归因：筛选前就没有行（数据为空 / 客户可见性过滤后为空）→「暂无可展示的模型」；
  // 有行但搜索/筛选无命中 →「无匹配结果」（可一键清除筛选）。
  const baseRowsEmpty = baseRows.length === 0;
  const emptyMessage = !baseRowsEmpty
    ? t('无匹配结果')
    : admin && !showAll && models.length > 0
      ? t('暂无客户可见的模型')
      : t('暂无可展示的模型');
  const emptyAction = !baseRowsEmpty ? (
    <Button variant="outline" size="sm" onClick={resetFilters}>
      {t('清除搜索与筛选')}
    </Button>
  ) : admin && !showAll && models.length > 0 ? (
    <Button variant="outline" size="sm" onClick={() => setShowAll(true)}>
      {t('显示全部模型')}
    </Button>
  ) : undefined;

  /** 排序下拉 → sort 状态；混合视图下价格档位被禁用（option disabled）。 */
  const changeSort = (value: string): void => {
    if (value === 'model') {
      setSort({ key: 'model', dir: 'asc' });
      return;
    }
    const dash = value.lastIndexOf('-');
    const key = value.slice(0, dash) as SortKey;
    if (key !== 'input' && key !== 'output') return;
    setSort({ key, dir: value.slice(dash + 1) === 'desc' ? 'desc' : 'asc' });
  };

  const toggleDetail = (model: string): void => {
    setExpanded((prev) => (prev === model ? null : model));
  };

  const symbol = currencySymbol(currency);
  const unitLabel = t('百万 Token');
  /** 表头动态单位：按量价（¥/百万 Token）、按次价（¥/次）—— 货币/单位切换即更新。 */
  const volumeHeader = `${t('按量价')}（${symbol}/${unitLabel}）`;
  const countHeader = `${t('按次价')}（${symbol}/${t('次')}）`;
  const sortValue =
    effectiveSort.key === 'model' ? 'model' : `${effectiveSort.key}-${effectiveSort.dir}`;

  return (
    <div className="mpg-page">
      <PageHeader
        title={t('模型价格')}
        hidden={embedded}
        subtitle={t('单价 {{symbol}}/{{unit}}；按次模型显示每次价', {
          symbol,
          unit: unitLabel,
        })}
        actions={
          <div style={{ display: 'flex', gap: 8 }}>
            <Button
              variant="outline"
              size="sm"
              onClick={() => void refetch()}
              disabled={isLoading}
              style={{ gap: 6 }}
            >
              <RefreshCw size={13} />
              {isLoading ? t('加载中...') : t('刷新')}
            </Button>
          </div>
        }
      />

      {isError && (
        <div className="error-message mpg-error">
          <span className="mpg-error-text">
            {error instanceof Error ? error.message : t('价格加载失败，请稍后重试')}
          </span>
          <Button
            variant="outline"
            size="sm"
            onClick={() => void refetch()}
            disabled={isLoading}
            style={{ gap: 6, flexShrink: 0 }}
          >
            <RefreshCw size={13} />
            {t('重试')}
          </Button>
        </div>
      )}

      {/* 顶部醒目提示：当前计费方式（来自 user_billing_mode），让客户知道自己按哪种扣 */}
      {data && (
        <div className={`mpg-billing mpg-billing-${billingMode}`} role="status">
          <span className="mpg-billing-tag">
            {billingMode === 'count' ? t('按次计费') : t('按量计费')}
          </span>
          <span className="mpg-billing-text">
            {billingMode === 'count'
              ? t('你当前按【按次】计费：每次调用按该模型的「按次价」扣费；未配置按次价的模型按固定额度回退。')
              : t('你当前按【按量】计费：按输入/输出 Token 用量扣费；按次价不参与你的扣费。')}
          </span>
        </div>
      )}

      {groupRatio !== 1 && (
        <div className="mpg-hints">
          <p className="mpg-hint">
            {groupName
              ? t('表价为基准价；你所在用户组「{{group}}」倍率 ×{{ratio}}，下表已按本组倍率换算实付价', {
                  group: groupName,
                  ratio: formatPriceNumber(groupRatio),
                })
              : t('表价为基准价；你所在用户组倍率 ×{{ratio}}，下表已按本组倍率换算实付价', {
                  ratio: formatPriceNumber(groupRatio),
                })}
          </p>
        </div>
      )}

      {/* 计数 + 管理端「显示未定价 / 已下架」开关（默认关 = 客户视图） */}
      {data && (
        <div className="mpg-viewbar">
          <span className="mpg-count">{countText}</span>
          {admin && (
            <span className="mpg-view-toggle">
              <Switch
                checked={showAll}
                onChange={setShowAll}
                ariaLabel={t('显示未定价 / 已下架')}
                title={t('显示未定价 / 已下架')}
              />
              <span>{t('显示未定价 / 已下架')}</span>
            </span>
          )}
        </div>
      )}

      <div className="mpg-panel">
        {/* 筛选行（对齐模型管理 .mm-filters）：控件统一 h30 / font12 */}
        <div className="mpg-filters">
          <div className="models-search mpg-search">
            <Search size={13} className="models-search-icon" />
            <input
              className="form-input"
              placeholder={t('搜索模型')}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              aria-label={t('搜索模型')}
            />
          </div>
          <div className="mpg-seg" role="group" aria-label={t('计价类型')}>
            {PRICE_TYPE_OPTIONS.map(([value, label]) => (
              <button
                key={value}
                type="button"
                className={`mpg-seg-btn${priceType === value ? ' active' : ''}`}
                aria-pressed={priceType === value}
                onClick={() => setPriceType(value)}
              >
                {t(label)}
              </button>
            ))}
          </div>
          <div className="mpg-seg" role="group" aria-label={t('缓存价筛选')}>
            <button
              type="button"
              className={`mpg-seg-btn${cacheFilter === 'all' ? ' active' : ''}`}
              aria-pressed={cacheFilter === 'all'}
              onClick={() => setCacheFilter('all')}
            >
              {t('全部')}
            </button>
            <button
              type="button"
              className={`mpg-seg-btn${cacheFilter === 'has' ? ' active' : ''}`}
              aria-pressed={cacheFilter === 'has'}
              title={t('只显示配置了缓存价（大于 0）的模型')}
              onClick={() => setCacheFilter('has')}
            >
              {t('有缓存价')}
            </button>
          </div>
          <select
            className="form-input mpg-mini-select"
            value={currency}
            onChange={(e) => setCurrency(e.target.value)}
            aria-label={t('货币')}
          >
            {currencyCodes.map((code) => (
              <option key={code} value={code}>
                {code}
              </option>
            ))}
          </select>
          <select
            className="form-input mpg-mini-select"
            value={sortValue}
            onChange={(e) => changeSort(e.target.value)}
            aria-label={t('排序')}
            title={
              priceSortDisabled
                ? t('混合计价类型下不按价格排序，请先筛选计价类型')
                : undefined
            }
          >
            <option value="model">{t('模型名')}</option>
            <option value="input-asc" disabled={priceSortDisabled}>
              {t('输入价升序')}
            </option>
            <option value="input-desc" disabled={priceSortDisabled}>
              {t('输入价降序')}
            </option>
            <option value="output-asc" disabled={priceSortDisabled}>
              {t('输出价升序')}
            </option>
            <option value="output-desc" disabled={priceSortDisabled}>
              {t('输出价降序')}
            </option>
          </select>
          {/* 嵌入模式隐藏了 PageHeader（刷新按钮随标题一起消失），这里补回刷新入口 */}
          {embedded && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => void refetch()}
              disabled={isLoading}
              style={{ gap: 6 }}
            >
              <RefreshCw size={13} />
              {t('刷新')}
            </Button>
          )}
        </div>

        {isLoading && !data ? (
          <div className="mpg-skeleton">
            <SkeletonTable columns={admin && showAll ? 5 : 3} rows={6} />
          </div>
        ) : !data ? null : isEmpty ? (
          <EmptyState
            message={emptyMessage}
            icon={<Coins size={32} strokeWidth={1.6} aria-hidden="true" />}
            action={emptyAction}
          />
        ) : admin && showAll ? (
          <div className="mpg-table-wrap table-wrapper">
            <table className="mpg-table">
              <colgroup>
                <col style={{ width: '30%' }} />
                <col style={{ width: 92 }} />
                <col style={{ width: 250 }} />
                <col style={{ width: 132 }} />
                <col style={{ width: 200 }} />
              </colgroup>
              <thead>
                <tr>
                  <th>{t('模型')}</th>
                  <th>{t('计价类型')}</th>
                  <th
                    className="ta-right"
                    title={t('输入 / 输出 / 缓存价；按当前货币与单位换算')}
                  >
                    {volumeHeader}
                  </th>
                  <th
                    className="ta-right"
                    title={t('按次计费用户每次调用的价格；未配置按次价的模型按固定额度回退')}
                  >
                    {countHeader}
                  </th>
                  <th className="ta-right">{t('操作')}</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((row) => {
                  const isOpen = expanded === row.model_name;
                  const unpriced = isUnpriced(row);
                  const pt = priceTypeOf(row.price_type);
                  const typeTone = unpriced
                    ? 'neutral'
                    : pt === 'free'
                      ? 'success'
                      : pt === 'count'
                        ? 'warning'
                        : 'info';
                  const typeLabel = unpriced
                    ? t('未定价')
                    : pt === 'token'
                      ? t('按量')
                      : pt === 'count'
                        ? t('按次')
                        : t('免费');
                  return (
                    <Fragment key={row.model_name}>
                      <tr
                        className={[
                          isOpen ? 'mpg-row-open' : '',
                          isDelisted(row) ? 'mpg-row-delisted' : '',
                        ]
                          .filter(Boolean)
                          .join(' ')}
                      >
                        <td data-col={t('模型')}>
                          {renderModelCell(row, isOpen, () => toggleDetail(row.model_name), t)}
                        </td>
                        <td data-col={t('计价类型')}>
                          <Badge tone={typeTone}>{typeLabel}</Badge>
                        </td>
                        <td className="ta-right" data-col={volumeHeader}>
                          {renderVolumePriceCell(row, fx, unit, currency, groupRatio, groupName, t)}
                        </td>
                        <td className="ta-right" data-col={countHeader}>
                          {renderCountPriceCell(row, fx, currency, groupRatio, t)}
                        </td>
                        <td className="ta-right mpg-actions-cell" data-col={t('操作')}>
                          <div className="mpg-actions">
                            <Button
                              size="sm"
                              variant={unpriced ? 'primary' : 'outline'}
                              onClick={() => startEdit(row)}
                              disabled={savingModel !== null || listingModel !== null}
                            >
                              {unpriced ? t('去配价') : t('编辑价格')}
                            </Button>
                            {!unpriced && (
                              <Button
                                size="sm"
                                variant={isDelisted(row) ? 'primary' : 'outline'}
                                onClick={() => void toggleListing(row)}
                                disabled={savingModel !== null || listingModel !== null}
                                title={
                                  isDelisted(row)
                                    ? t('上架后模型重新出现在客户清单、可被调用')
                                    : t('下架后模型从客户清单移除，客户调用会被拒绝（403）')
                                }
                              >
                                {listingModel === row.model_name
                                  ? t('处理中...')
                                  : isDelisted(row)
                                    ? t('上架')
                                    : t('下架')}
                              </Button>
                            )}
                          </div>
                        </td>
                      </tr>
                      {isOpen && (
                        <tr className="mpg-detail-row">
                          <td colSpan={5}>
                            <div className="mpg-detail">
                              <span className="mpg-detail-item">
                                <span className="mpg-detail-label">{t('上下文长度')}</span>：
                                {row.context_length != null && Number.isFinite(row.context_length) ? (
                                  row.context_length.toLocaleString()
                                ) : (
                                  <span className="mpg-muted">—</span>
                                )}
                              </span>
                              <span className="mpg-detail-item">
                                <span className="mpg-detail-label">{t('模型能力')}</span>：
                                {row.capabilities && row.capabilities.length > 0 ? (
                                  row.capabilities.map((cap) => (
                                    <Badge key={cap} tone="neutral" className="mpg-cap-badge">
                                      {cap}
                                    </Badge>
                                  ))
                                ) : (
                                  <span className="mpg-muted">—</span>
                                )}
                              </span>
                            </div>
                          </td>
                        </tr>
                      )}
                      {editingModel === row.model_name && (
                        <tr className="mpg-edit-row">
                          <td colSpan={5}>
                            <div className="mpg-edit-form">
                              <div className="mpg-edit-field">
                                <label htmlFor={`mpg-type-${row.model_name}`}>{t('计价方式')}</label>
                                <select
                                  id={`mpg-type-${row.model_name}`}
                                  className="form-input"
                                  value={editType}
                                  onChange={(e) => setEditType(e.target.value as PriceType)}
                                >
                                  <option value="token">{t('按量计价')}</option>
                                  <option value="count">{t('按次计价')}</option>
                                  <option value="free">{t('免费')}</option>
                                </select>
                              </div>
                              {editType !== 'free' && (
                                <div className="mpg-edit-field">
                                  <label htmlFor={`mpg-input-${row.model_name}`}>
                                    {editType === 'count'
                                      ? t('每次价格（元）')
                                      : t('输入价格（元 / 百万 Token）')}
                                  </label>
                                  <input
                                    id={`mpg-input-${row.model_name}`}
                                    className="form-input"
                                    type="number"
                                    min="0"
                                    step="any"
                                    value={editInput}
                                    onChange={(e) => setEditInput(e.target.value)}
                                  />
                                </div>
                              )}
                              {editType === 'token' && (
                                <>
                                  <div className="mpg-edit-field">
                                    <label htmlFor={`mpg-output-${row.model_name}`}>
                                      {t('输出价格（元 / 百万 Token）')}
                                    </label>
                                    <input
                                      id={`mpg-output-${row.model_name}`}
                                      className="form-input"
                                      type="number"
                                      min="0"
                                      step="any"
                                      value={editOutput}
                                      onChange={(e) => setEditOutput(e.target.value)}
                                    />
                                  </div>
                                  <div className="mpg-edit-field">
                                    <label htmlFor={`mpg-cache-${row.model_name}`}>
                                      {t('缓存价格（元 / 百万 Token）')}
                                    </label>
                                    <input
                                      id={`mpg-cache-${row.model_name}`}
                                      className="form-input"
                                      type="number"
                                      min="0"
                                      step="any"
                                      value={editCache}
                                      onChange={(e) => setEditCache(e.target.value)}
                                    />
                                  </div>
                                </>
                              )}
                              {editType !== 'free' && (
                                <div className="mpg-edit-field">
                                  <label htmlFor={`mpg-count-${row.model_name}`}>
                                    {t('按次价（元 / 次，可空）')}
                                  </label>
                                  <input
                                    id={`mpg-count-${row.model_name}`}
                                    className="form-input"
                                    type="number"
                                    min="0"
                                    step="any"
                                    value={editCountPrice}
                                    placeholder={t('未配置')}
                                    onChange={(e) => setEditCountPrice(e.target.value)}
                                  />
                                </div>
                              )}
                              {editType === 'token' && (
                                <div className="mpg-edit-field">
                                  <label htmlFor={`mpg-ratio-${row.model_name}`}>
                                    {t('模型倍率（缺省 1.0）')}
                                  </label>
                                  <input
                                    id={`mpg-ratio-${row.model_name}`}
                                    className="form-input"
                                    type="number"
                                    min="0"
                                    step="any"
                                    value={editRatio}
                                    placeholder="1.0"
                                    onChange={(e) => setEditRatio(e.target.value)}
                                  />
                                </div>
                              )}
                              <div className="mpg-edit-actions">
                                <Button
                                  size="sm"
                                  variant="primary"
                                  onClick={() => void saveEdit(row)}
                                  disabled={savingModel === row.model_name}
                                >
                                  {savingModel === row.model_name ? t('保存中...') : t('保存')}
                                </Button>
                                <Button
                                  size="sm"
                                  variant="outline"
                                  onClick={() => requestSetFree(row)}
                                  disabled={savingModel === row.model_name}
                                >
                                  {t('设为免费')}
                                </Button>
                                <Button
                                  size="sm"
                                  variant="outline"
                                  onClick={cancelEdit}
                                  disabled={savingModel === row.model_name}
                                >
                                  {t('取消')}
                                </Button>
                              </div>
                            </div>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          /* 用户端极简三列：模型 | 按量价（输入/输出/缓存）| 按次价 */
          <div className="mpg-table-wrap table-wrapper">
            <table className="mpg-table mpg-table-simple">
              <colgroup>
                <col style={{ width: '38%' }} />
                <col style={{ width: 250 }} />
                <col style={{ width: 132 }} />
              </colgroup>
              <thead>
                <tr>
                  <th>{t('模型')}</th>
                  <th
                    className="ta-right"
                    title={t('输入 / 输出 / 缓存价；按当前货币与单位换算')}
                  >
                    {volumeHeader}
                  </th>
                  <th
                    className="ta-right"
                    title={t('按次计费用户每次调用的价格；未配置按次价的模型按固定额度回退')}
                  >
                    {countHeader}
                  </th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((row) => {
                  const isOpen = expanded === row.model_name;
                  return (
                    <Fragment key={row.model_name}>
                      <tr
                        className={[
                          isOpen ? 'mpg-row-open' : '',
                          isDelisted(row) ? 'mpg-row-delisted' : '',
                        ]
                          .filter(Boolean)
                          .join(' ')}
                      >
                        <td data-col={t('模型')}>
                          {renderModelCell(row, isOpen, () => toggleDetail(row.model_name), t)}
                        </td>
                        <td className="ta-right" data-col={volumeHeader}>
                          {renderVolumePriceCell(row, fx, unit, currency, groupRatio, groupName, t)}
                        </td>
                        <td className="ta-right" data-col={countHeader}>
                          {renderCountPriceCell(row, fx, currency, groupRatio, t)}
                        </td>
                      </tr>
                      {isOpen && (
                        <tr className="mpg-detail-row">
                          <td colSpan={3}>
                            <div className="mpg-detail">
                              <span className="mpg-detail-item">
                                <span className="mpg-detail-label">{t('上下文长度')}</span>：
                                {row.context_length != null && Number.isFinite(row.context_length) ? (
                                  row.context_length.toLocaleString()
                                ) : (
                                  <span className="mpg-muted">—</span>
                                )}
                              </span>
                              <span className="mpg-detail-item">
                                <span className="mpg-detail-label">{t('模型能力')}</span>：
                                {row.capabilities && row.capabilities.length > 0 ? (
                                  row.capabilities.map((cap) => (
                                    <Badge key={cap} tone="neutral" className="mpg-cap-badge">
                                      {cap}
                                    </Badge>
                                  ))
                                ) : (
                                  <span className="mpg-muted">—</span>
                                )}
                              </span>
                              <span className="mpg-detail-item">
                                <span className="mpg-detail-label">{t('计价类型')}</span>：
                                {priceTypeOf(row.price_type) === 'token'
                                  ? t('按量')
                                  : priceTypeOf(row.price_type) === 'count'
                                    ? t('按次')
                                    : t('免费')}
                              </span>
                            </div>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* P0：「设为免费」二次确认（不可撤销，且会清空缓存价与按次价） */}
      <Modal
        open={confirmFreeRow !== null}
        onClose={() => setConfirmFreeRow(null)}
        title={t('确认设为免费？')}
        size="sm"
        footer={
          <>
            <Button variant="outline" size="sm" onClick={() => setConfirmFreeRow(null)}>
              {t('取消')}
            </Button>
            <Button
              variant="primary"
              size="sm"
              onClick={() => void confirmSetFree()}
              disabled={savingModel !== null}
            >
              {t('确认设为免费')}
            </Button>
          </>
        }
      >
        <p className="mpg-confirm-text">
          {t('将把「{{model}}」的输入价、输出价归零，并清空缓存价与按次价（不可撤销）。', {
            model: confirmFreeRow?.model_name ?? '',
          })}
        </p>
      </Modal>
    </div>
  );
}
