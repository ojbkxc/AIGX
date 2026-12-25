/**
 * ModelPricePage —— 「模型价格」页（路由 /pricing；登录可见；管理员可在此行内改价）。
 * 菜单与页面标题按 new-api「模型价格」对齐；Keys 页内嵌 tab 仍叫「模型价格」。
 *
 * ## 数据来源（2026-12：后端 CNY / 百万 token + 双计价；模型价格附加字段可缺）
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
 * ## 布局（模型价格 new-api 对照）
 *
 * - 工具栏：搜索（名称 + 厂商 + 能力 + 标签 + 端点）+ 币种 + 排序 + 表格/卡片视图
 *   切换 + 「筛选」开合（默认收起，aria-expanded 同步）+ 「重置高级筛选」；
 *   管理员另有「模型价格排序」设置入口（弹窗内请求 `GET/PUT /api/pricing/model-square`，
 *   旧后端 404 时显式标「暂不可用」，不伪造设置）。
 * - 左侧筛选栏（`hidden` 切换；窄屏堆叠）：缓存价 / 能力 / 上下文长度 / 厂商 / 标签 /
 *   端点 —— 新字段旧后端缺失时整组不渲染（优雅降级）。
 * - 计价类型分段（全部/按量/按次/免费）常驻结果上方。
 * - **视图**：默认卡片（列表可横向比较）；卡片网格复用同一套徽标、
 *   双计价单元格、能力/上下文/厂商/标签/端点、真实性能徽标（无数据明示
 *   「性能统计：暂无数据」）与管理员操作。视图保存在当前标签页的 `mpg:view`（独立于
 *   `mpg:display`，不改其币种/单位 JSON 形状）。
 * - **详情抽屉**（表格「详情」按钮 / 卡片「详情」按钮）：概览（价格明细 / 倍率与
 *   官方价）、能力与上下文（vendor / context / max_output_tokens / capabilities /
 *   tags / endpoints）、性能与可用性（`GET /api/pricing/perf-metrics?model=..&hours=24`
 *   真实统计；样本不足 / 不可用 / 失败一律明示「暂无数据」；模型价格可见性来自
 *   `square_state` / `listed` / `priced`）。
 * - 表格内联展开行与行内编辑、移动端 td 卡片化保持原行为。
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
 * - **按套餐分支**（PP-02）：按量套餐用户对 count 型模型实际按 `input_price/次` 扣
 *   （只在按次价列显示「按量套餐」每次价）；按次套餐用户对**任意**未配 `count_price` 的非免费
 *   模型都按全局固定额度扣（按次价列显示「按固定额度」）。
 * - 实付价 = 基准价 × **模型倍率** × **本组倍率**（`model_ratio` × `user_group_ratio`，
 *   与数据面计费同构）；任一倍率 ≠1 时价格已换算、行下给「实付价 · …」小字、
 *   hover 给完整公式；倍率全 1 只显示基准价。（整表 `group_ratio` 已下线。）
 * - 顶部提示条：来自 `user_billing_mode` 的「你当前按【按量/按次】计费」。
 *
 * ## 客户可见性（2026-12 客户视角需求）
 *
 * 「客户只能看见有价格的（含免费）与上架的模型」是硬判据（`isCustomerVisible` =
 * 非未定价 && 非已下架）：
 * - **非管理员**恒按该判据前端防御过滤 —— 后端已过滤，但旧后端 / 回归时即使误下发
 *   `priced=false` / `listed=false` 行也不会渲染；
 * - **管理员**默认也是客户视图（但保留行内「编辑价格」，PP-07：改在售模型价格
 *   不必先开管理开关），筛选行右侧的「显示未定价 / 已下架」开关打开后才显示全集
 *   （含未定价 / 已下架 / 悬空定价）与全套行内操作（编辑价格 / 去配价 / 上下架 / 删除）；
 * - **悬空定价**（PP-11）：管理视图合并 `GET /api/pricing` 中不在聚合清单里的条目
 *   （无渠道承载 / 已隐藏 / 分组受限），标「无渠道承载」，可改价或删除；
 * - 计数：客户视图「共 N 个模型」；管理端开关打开后「可见 X / 共 Y 个模型」；
 * - 空态区分：数据本身为空 / 全被可见性过滤 →「暂无可展示的模型」（管理端可一键
 *   显示全部）；搜索与筛选无命中 →「无匹配结果」+ 清除引导。
 *
 * ## 表格与交互
 *
 * - **模型名单元格**：箭头 + 名称（ellipsis，title 全名，展开详情也保留完整名；
 *   列宽有稳定上限：客户 28% / 管理 27% / 管理全集 24%，价格/按次/操作列定宽，
 *   窄容器由表级 min-width 转容器内横滚，不再挤压后续列）
 *   + 官方价折扣徽标（**任意**有效折扣都显示「官方价 N 折」，≈1 折保留醒目实心
 *   样式、其余用描边样式；免费 / count 型 / 不打折不显示）
 *   + 无渠道承载 / 未定价 / 已下架标记。
 * - **详情行**：上下文 / 能力（本地化标签）/ 计价类型 / 官方价对照
 *   （输入 / 输出 / 缓存 + 「本站实付约为官方价 N 折」；未登记显示「未登记」）。
 * - **免费置顶**：默认排序下 `price_type==='free'` 恒排第一（任意排序均置顶）。
 * - **管理员**（`isAdmin()`）：默认客户视图 4 列（模型 | 按量价 | 按次价 | 操作）；
 *   打开「显示未定价 / 已下架」后 5 列 —— 模型 | 计价类型 | 按量价 | 按次价 | 操作；
 *   每行「编辑价格」行内展开编辑区（计价方式 / 输入 / 输出 / 缓存 / **官方价三字段** /
 *   按次价 / 倍率 + 设为免费 + 保存），保存调 `api.upsertModelPrice`（CNY 原值直传，
 *   含 `count_price` 与 `official_*` —— 官方价必须随请求回传，否则后端整条 upsert
 *   会把它清空、折扣徽标消失）成功后 `invalidateQueries(['pricing','public'])`。
 *   每行另有「上架/下架」按钮（调 `upsertModelPrice` 传 `listed` + 现有价格与
 *   `official_*`；语义即在模型价格「显示/隐藏」）；悬空定价行改为「删除定价」
 *   （`DELETE /api/pricing/:model`，二次确认）。
 *   下架行灰显 + 标「已下架」。数据源即公开定价本身：管理员视角下 `listed=false`
 *   的模型仍下发且带 `listed` 字段（普通用户视角已被后端过滤）。
 * - **非管理员**：极简三列 —— 模型 | 按量价 | 按次价（缓存价直接可见，不再藏进
 *   详情）；点模型名展开详情看上下文 / 能力 / 计价类型 / 官方价对照。
 * - **USD 视图汇率风险**（PP-10）：`currencies.CNY ≈ 1` 时显示警示条；后端
 *   `currencies_configured.CNY === false` 时明确提示「汇率尚未配置」。
 *
 * ## 嵌入模式（Keys 页「模型价格」tab 复用）
 *
 * `embedded` 为 true 时隐藏自身 PageHeader（宿主页已有标题），其余行为不变 ——
 * 全站只保留这一套客户价格实现，规则/展示不再分叉。
 *
 * 排序：后端下发 `model_order.recommended` 时默认「推荐排序」，否则默认输入价升序；
 * 服务端名次（recommended / requests / tokens）未列出的模型排最后并按名称；
 * 混合计价类型视图下价格排序禁用（量纲不可比），退化为模型名升序；免费恒置顶。
 * 移动端（≤767px）表格卡片化靠 td 的 `data-col` 列名。
 */
import { Fragment, lazy, Suspense, memo, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowUpDown, ChevronDown, ChevronRight, ChevronUp, Coins, Copy, Info, LayoutGrid, List,
  RefreshCw, RotateCcw, Search, SlidersHorizontal, X,
} from 'lucide-react';
import { api } from '../api';
import type {
  PricingCatalogEntry,
  PricingConflict,
  PricingConflictCandidate,
  PricingConflictResolveResult,
  PricingConflictRollbackResult,
  PublicPricingModel,
  SalesPricingModel,
  ModelPerfSummaryRow,
} from '../api/endpoints/pricing';
import { Badge, Button, EmptyState, Modal, SkeletonTable, Switch } from '../components/ui';
import PageHeader from '../components/PageHeader';
import { supportsChatTrial } from './chat-model-trial';
const AccountQuoteDialog = lazy(() => import('../components/AccountQuoteDialog'));
import { TablePaginationFooter, type PageSize } from '../components/ui/TableShell';
import PricingValueBatch, { indexRawModelRatios } from '../components/PricingValueBatch';
import PricingListingBatch, { isCompleteListingRecord } from '../components/PricingListingBatch';
const SalesPricingRelationships = lazy(() => import('../components/SalesPricingRelationships'));
import ModelSquareCard from '../components/pricing/ModelSquareCard';
// 模型详情抽屉只在用户点开某一行时才需要，按需加载。
const ModelSquareDrawer = lazy(() => import('../components/pricing/ModelSquareDrawer'));
const ModelSquareOrderDialog = lazy(() => import('../components/pricing/ModelSquareOrderDialog'));
import { useToast } from '../components/Toast';
import { formatPriceNumber } from '../lib/pricingUnits';
import { isAdmin } from '../lib/utils';
import { formatNumber } from '../lib/format';
import { copyText } from '../lib/clipboard';
import {
  applyRatios,
  buildRankIndex,
  capabilityLabel,
  CONTEXT_BUCKETS,
  contextBucketOf,
  countPriceOf,
  currencySymbol,
  DEFAULT_FX_RATE_CNY,
  formatMetricValue,
  hasCachePrice,
  isCustomerVisible,
  isDelisted,
  isFreeForBillingMode,
  isFreeModel,
  isOneZheDeal,
  isRankSortKey,
  isUnpriced,
  matchesContextFilter,
  modelOrderList,
  normalizeBillingMode,
  normalizeGroupRatio,
  officialDealOf,
  officialPayloadOf,
  persistView,
  priceFormulaTitle,
  priceTypeOf,
  rankOf,
  ratioNoteText,
  readPersistedView,
  rowModelRatio,
  toDisplayPrice,
  type BillingMode,
  type ContextBucket,
  type ModelSquareView,
  type PriceType,
  type RankSortKey,
  type TokenUnit,
} from '../lib/model-square';
import ModelIcon from '../components/pricing/ModelIcon';
import { useLongListWindow } from '../lib/long-list-window';
import './ModelPricePage.css';

// 纯函数 / 口径从 lib/model-square 搬出后仍从本模块 re-export（既有测试与调用方路径不变）。
export {
  applyGroupRatio,
  applyRatios,
  CAPABILITY_LABELS,
  capabilityLabel,
  contextBucketOf,
  countPriceOf,
  currencySymbol,
  formatDiscountLabel,
  hasCachePrice,
  isCustomerVisible,
  isDelisted,
  isFreeModel,
  isOneZheDeal,
  isUnpriced,
  isZeroTokenPrice,
  matchesContextFilter,
  normalizeBillingMode,
  normalizeGroupRatio,
  normalizeModelRatio,
  officialDealOf,
  priceTypeOf,
  rowModelRatio,
  toDisplayPrice,
  unitScaleFromMillion,
} from '../lib/model-square';

/** 可排序的列：模型名 / 服务端排序（推荐 / 请求最多 / Token 最多）/ 输入价 / 输出价。 */
export type SortKey = 'model' | 'input' | 'output' | RankSortKey;
export type SortDir = 'asc' | 'desc';

/**
 * 价格页行数据 = 公开定价模型 + 前端合成字段：
 * `catalog_only` 表示价格目录有记录、当前公开快照无对应行；不是渠道状态。
 */
export type PriceRow = PublicPricingModel & { catalog_only?: boolean; price_conflict?: boolean };

/** 管理员行内编辑表单的当前草稿（构造预览行用；全部为输入框原始字符串）。 */
export interface PriceEditDraft {
  editType: PriceType;
  editInput: string;
  editOutput: string;
  editCache: string;
  editCountPrice: string;
  editRatio: string;
  editOfficialInput: string;
  editOfficialOutput: string;
  editOfficialCache: string;
}

/** 非负数字校验：空串按 0，非法/负数返回 null。 */
const parseNonNeg = (raw: string): number | null => {
  const text = raw.trim();
  if (text === '') return 0;
  const n = Number(text);
  return Number.isFinite(n) && n >= 0 ? n : null;
};

/** 可空非负数字：空串 = null（显式清除）；非法/负数返回 undefined（调用方报错）。 */
const parseOptionalNonNeg = (raw: string): number | null | undefined => {
  const text = raw.trim();
  if (text === '') return null;
  const n = Number(text);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
};

/** Serialize original CNY values; blank official prices must explicitly clear registration. */
export function serializePriceEdit(draft: PriceEditDraft, unpriced: boolean) {
  const { editType, editInput, editOutput, editCache, editCountPrice, editRatio, editOfficialInput, editOfficialOutput, editOfficialCache } = draft;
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
    // free 显式清掉残留的按次价。
    countPrice = null;
  } else {
    const parsedInput = parseNonNeg(editInput);
    if (parsedInput == null) {
      return { error: '价格必须是非负数字' } as const;
    }
    input = parsedInput;
    if (editType === 'token') {
      const out = parseNonNeg(editOutput);
      if (out == null) {
        return { error: '价格必须是非负数字' } as const;
      }
      output = out;
      const c = editCache.trim() === '' ? null : parseNonNeg(editCache);
      if (c === null && editCache.trim() !== '') {
        return { error: '价格必须是非负数字' } as const;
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
        return { error: '价格必须是非负数字' } as const;
      }
      countPrice = c;
    }
  }
  let ratio: number | undefined;
  if (editRatio.trim() !== '') {
    const r = Number(editRatio);
    if (!Number.isFinite(r) || r < 0) {
      return { error: '价格必须是非负数字' } as const;
    }
    ratio = r;
  }
  // 官方价三态：有值 = 覆盖，空 = 显式 null（清除登记）。输入框仅 token 型渲染，
  // 但状态始终预填自当前行 —— 切到 count/free 保存时原样回传，不会静默清空。
  const officialInput = parseOptionalNonNeg(editOfficialInput);
  const officialOutput = parseOptionalNonNeg(editOfficialOutput);
  const officialCache = parseOptionalNonNeg(editOfficialCache);
  if (officialInput === undefined || officialOutput === undefined || officialCache === undefined) {
    return { error: '官方价必须是非负数字（留空表示未登记）' } as const;
  }
  return { payload: {
    input_price: input,
    output_price: output,
    cache_price: cache,
    price_type: editType,
    ...(countPrice === undefined ? {} : { count_price: countPrice }),
    ...(ratio === undefined ? {} : { model_ratio: ratio }),
    // 官方价必须原样回传：后端 upsert 是整条替换（缺省 = 写 null），
    // 不回传会把管理员登记的 official_* 静默清空、折扣徽标消失。
    official_input_price: officialInput,
    official_output_price: officialOutput,
    official_cache_price: officialCache,
    // 未定价行（供应商新增、尚未配价）：保存即上架，显式传 listed:true。
    ...(unpriced ? { listed: true } : {}),
  } } as const;
}

/** 预览价格：空串按 0（与保存语义一致）；非法 / 负数按 0 容错（仅影响预览）。 */
function previewPrice(raw: string): number {
  const text = raw.trim();
  if (text === '') return 0;
  const n = Number(text);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

/** 预览可空价格：空串 = null（未登记 / 未配置）；非法 / 负数按 null 容错。 */
function previewOptionalPrice(raw: string): number | null {
  const text = raw.trim();
  if (text === '') return null;
  const n = Number(text);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * 由**当前编辑表单值**构造「预览行」，让模型名旁的折扣 / 免费徽标在**未保存**时
 * 随每次 keystroke 实时更新。规则与 `saveEdit` 保持一致：
 *
 * - `price_type` 取 `editType`（`officialDealOf` 只对 token 出折扣 → count/free 不出）；
 * - 输入 / 输出：空串 = 0；`free` 时输入输出归 0；
 * - 缓存：空串 = null（未配置）；非 token 恒 null；
 * - 按次价：空串 = null；`free` 恒 null；清掉 `effective_count_price` 以免旧值覆盖预览；
 * - 官方价三字段：空串 = null（未登记）；`≤0` 由 `discountRatio` 过滤，不出徽标；
 * - 模型倍率：空 / 非法回落 `row.model_ratio`（与保存「空 = 不改」同义）。
 *
 * 预览行保留原行的 `listed` / `priced` / `catalog_only` 等展示标记（仅覆盖价格字段），
 * 官方价与售价同为 CNY / 百万 token 原值直接比较，不做货币 / 单位换算。
 */
export function buildEditPreviewRow(
  row: PublicPricingModel,
  draft: PriceEditDraft,
): PublicPricingModel {
  const isToken = draft.editType === 'token';
  const ratioText = draft.editRatio.trim();
  let ratio = row.model_ratio ?? null;
  if (ratioText !== '') {
    const n = Number(ratioText);
    if (Number.isFinite(n) && n >= 0) ratio = n;
  }
  return {
    ...row,
    price_type: draft.editType,
    input_price: draft.editType === 'free' ? 0 : previewPrice(draft.editInput),
    output_price: isToken ? previewPrice(draft.editOutput) : 0,
    cache_price: isToken ? previewOptionalPrice(draft.editCache) : null,
    count_price: draft.editType === 'free' ? null : previewOptionalPrice(draft.editCountPrice),
    // 预览用编辑后的按次价判定免费，不能被旧的 effective_count_price 覆盖。
    effective_count_price: undefined,
    model_ratio: ratio,
    official_input_price: previewOptionalPrice(draft.editOfficialInput),
    official_output_price: previewOptionalPrice(draft.editOfficialOutput),
    official_cache_price: previewOptionalPrice(draft.editOfficialCache),
  };
}

/**
 * 模型名单元格：展开箭头 + 名称（ellipsis，title 全名）+ 徽标。
 * - 免费徽标只针对当前套餐；按次套餐不会把按量免费当作免费调用；
 *   免费不是折扣 → 同时不渲染折扣徽标（编辑态随表单实时反映）；
 * - 官方价折扣徽标：任意有效折扣（实付价 < 官方价）都显示；≈1 折醒目、其余普通样式；
 * - 已下架标记（行灰显的辅助文字）；
 * - 无渠道承载标记（管理端由 `/api/pricing` 差集合成的悬空定价行）。
 *
 * `displayRow` 为「用于计算徽标」的行数据：编辑中的行传入预览行（表单实时值），
 * 其余行与 `row` 相同；展示标记（未定价 / 已下架 / 无渠道）恒取原 `row`。
 */
/**
 * 模型徽标（表格 / 卡片 / 详情抽屉共用同一套判据）：
 * 免费、官方价折扣（任意有效折扣；≈1 折醒目）、仅定价目录、未定价、已下架。
 */
function renderModelBadges(
  row: PublicPricingModel,
  displayRow: PublicPricingModel,
  t: (key: string, opts?: Record<string, unknown>) => string,
  billingMode: BillingMode,
  groupRatio = 1,
  language = 'zh',
): ReactNode {
  const unpriced = isUnpriced(row);
  const free = !unpriced && isFreeForBillingMode(displayRow, billingMode);
  // 免费不是折扣：免费时不渲染折扣徽标（即便预览行价格碰巧命中）。
  const deal = free ? null : officialDealOf(displayRow, groupRatio, language);
  const delisted = isDelisted(row);
  const catalogOnly = (row as PriceRow).catalog_only === true;
  return (
    <>
      {free && <span className="mpg-free-badge">{t('免费')}</span>}
      {deal && (
        <span
          className={`mpg-official-badge${isOneZheDeal(deal.ratio) ? '' : ' mpg-official-badge-normal'}`}
          title={t('售价约为官方价 ×{{ratio}}', {
            ratio: formatPriceNumber(deal.ratio),
          })}
        >
          {t('官方价 {{discount}}', { discount: deal.label })}
        </span>
      )}
      {catalogOnly && <span className="mpg-nochannel-tag">{t('仅定价目录')}</span>}
      {unpriced && <span className="mpg-unpriced-tag">{t('未定价')}</span>}
      {!unpriced && delisted && <span className="mpg-delisted-tag">{t('已下架')}</span>}
    </>
  );
}

function renderModelCell(
  row: PublicPricingModel,
  isOpen: boolean,
  onToggle: () => void,
  compare: ReactNode,
  t: (key: string, opts?: Record<string, unknown>) => string,
  billingMode: BillingMode,
  groupRatio = 1,
  language = 'zh',
  displayRow: PublicPricingModel = row,
): ReactNode {
  return (
    <div className="mpg-model-cell">
      {compare}
      <ModelIcon model={row.model_name} vendor={row.vendor} compact />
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
      {renderModelBadges(row, displayRow, t, billingMode, groupRatio, language)}
    </div>
  );
}

/** 展示偏好（货币/单位）持久化键；值为 JSON `{ currency, unit }`（P2-2）。 */
const DISPLAY_STORE_KEY = 'mpg:display';

/** 计价类型筛选档位（分段控件）。 */
const PRICE_TYPE_OPTIONS: Array<['all' | PriceType, string]> = [
  ['all', '全部'],
  ['token', '按量'],
  ['count', '按次'],
  ['free', '免费'],
];

const PRICE_STATES = [
  ['all', '全部状态'], ['listed', '已上架'], ['unpriced', '未定价'],
  ['delisted', '已下架'], ['catalog', '仅定价目录'], ['conflict', '待核对'],
] as const;
type PriceState = typeof PRICE_STATES[number][0];

/** 上下文长度档位标签（i18n key 即字面量）。 */
const CONTEXT_BUCKET_LABELS: Record<Exclude<ContextBucket, 'all'>, string> = {
  '128k': '≥ 128K',
  '32k': '32K–128K',
  small: '< 32K',
};

const SAVED_SOURCE_FILTERS = [
  ['all', '全部渠道状态'],
  ['no-candidate', '已保存候选为零'],
  ['unknown-cost', '采购成本未知或未核实'],
] as const;
type SavedSourceFilter = typeof SAVED_SOURCE_FILTERS[number][0];

function savedSourceStatus(model?: SalesPricingModel): { noCandidate: boolean; unknownCost: boolean } {
  const count = model?.eligible_channel_count;
  const candidates = model?.relationships.filter(link => link.state === 'candidate') ?? [];
  const candidateCount = new Set(candidates.map(link => link.channel_id)).size;
  return {
    noCandidate: count === 0 && candidates.length === 0,
    unknownCost: !Number.isSafeInteger(count) || candidateCount !== count || candidates.length === 0
      || candidates.some(link => link.cost?.unit_status !== 'unit_independent_free'),
  };
}

function pricingNameKey(name: string): string {
  return name.trim().replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

const PRICE_FIELD_LABELS = {
  input_price: '输入价', output_price: '输出价', cache_price: '缓存价', count_price: '按次价',
  official_input_price: '官方输入价', official_output_price: '官方输出价', official_cache_price: '官方缓存价',
  price_type: '计价类型', listed: '上架状态',
} as const;
type PriceField = keyof typeof PRICE_FIELD_LABELS;
const CANDIDATE_FIELDS = ['input_price', 'output_price', 'cache_price', 'count_price', 'price_type', 'listed'] as const;
type CandidateField = typeof CANDIDATE_FIELDS[number];

type CandidateRecord = PricingCatalogEntry | PricingConflictCandidate;
function candidateValue(record: CandidateRecord, field: CandidateField): string | null {
  const value = (record as Record<string, unknown>)[field];
  if (value === undefined) return '未返回';
  if (value === null) return 'null';
  if (field === 'listed' ? typeof value === 'boolean' : field === 'price_type'
    ? typeof value === 'string' : typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  return null;
}
type ConflictReason = '公开价格快照中有重复的对外名。' | '定价目录中有多条同名记录。'
  | '销售关联目录中有重复的对外名。' | '价格来源对是否已定价的记录不一致。';
type ConflictEvidence = { reasons: Set<ConflictReason>; fields: PriceField[] };

function candidateDiffFields(candidates?: CandidateRecord[]): CandidateField[] {
  if (!candidates || candidates.length <= 1) return [];
  return CANDIDATE_FIELDS.filter(field =>
    new Set(candidates.map(record => candidateValue(record, field)).filter(value => value !== null)).size > 1);
}

function conflictKind(
  evidence: ConflictEvidence | undefined,
  candidates: CandidateRecord[] | undefined,
): 'same' | 'different' | null {
  if (!evidence) return null;
  if (evidence.fields.length > 0 || candidateDiffFields(candidates).length > 0) return 'different';
  return candidates && candidates.length > 1 ? 'same' : null;
}

type ConflictT = (key: string, opts?: Record<string, unknown>) => string;

function pricingFieldLabel(field: string, t: ConflictT): string {
  const label = PRICE_FIELD_LABELS[field as PriceField];
  return label ? t(label) : field;
}

/** 原始记录/审计值原样展示（不假设子形状，不做换算）。 */
function ConflictOutcomeValue({ label, value }: { label: string; value: unknown }): ReactNode {
  if (value === undefined) return null;
  const text = (item: unknown): string => {
    if (item === null) return 'null';
    if (typeof item === 'string') return item;
    return JSON.stringify(item, null, 2) ?? String(item);
  };
  return (
    <div className="mpg-conflict-outcome-value">
      <dt>{label}</dt>
      <dd>
        {Array.isArray(value) && value.length > 0
          ? <ol>{value.map((item, index) => <li key={index}><pre>{text(item)}</pre></li>)}</ol>
          : <pre>{text(value)}</pre>}
      </dd>
    </div>
  );
}

type ConflictOutcome =
  | { kind: 'resolve'; model: string; result: PricingConflictResolveResult }
  | { kind: 'rollback'; model: string; result: PricingConflictRollbackResult };

function evidenceFor(conflicts: Map<string, ConflictEvidence>, name: string): ConflictEvidence {
  const found = conflicts.get(name);
  if (found) return found;
  const evidence: ConflictEvidence = { reasons: new Set(), fields: [] };
  conflicts.set(name, evidence);
  return evidence;
}

function pricingSnapshotConflicts(models: PublicPricingModel[], catalog: PricingCatalogEntry[]): Map<string, ConflictEvidence> {
  // Only compare protocol fields known on both snapshots. Missing older-client
  // fields may be unknown; they are not the same as a configured zero.
  const fields = Object.keys(PRICE_FIELD_LABELS) as PriceField[];
  const conflicts = new Map<string, ConflictEvidence>();
  const index = <T extends { model_name: string }>(rows: T[], duplicate: ConflictReason) => {
    const byName = new Map<string, T>();
    for (const row of rows) {
      const name = pricingNameKey(row.model_name);
      if (byName.has(name)) evidenceFor(conflicts, name).reasons.add(duplicate);
      else byName.set(name, row);
    }
    return byName;
  };
  const byCatalog = index(catalog, '定价目录中有多条同名记录。');
  for (const [name, model] of index(models, '公开价格快照中有重复的对外名。')) {
    const current = byCatalog.get(name);
    // With duplicates there is no unique pair to compare. Never choose one as evidence.
    if (!current || conflicts.has(name)) continue;
    const differing = fields.filter(field => model[field] !== undefined && current[field] !== undefined
      && model[field] !== current[field]);
    if (differing.length) evidenceFor(conflicts, name).fields = differing;
    if (model.priced === false) evidenceFor(conflicts, name).reasons.add('价格来源对是否已定价的记录不一致。');
  }
  return conflicts;
}

function priceStateOf(row: PriceRow): Exclude<PriceState, 'all'> {
  if (row.price_conflict) return 'conflict';
  if (row.catalog_only) return 'catalog';
  if (isUnpriced(row)) return 'unpriced';
  return isDelisted(row) ? 'delisted' : 'listed';
}

const DISPLAY_CURRENCIES = ['USD', 'CNY'] as const;
type DisplayCurrency = (typeof DISPLAY_CURRENCIES)[number];

function isDisplayCurrency(value: unknown): value is DisplayCurrency {
  return value === 'USD' || value === 'CNY';
}

/**
 * 读持久化的展示偏好：只保留支持的币种；缺省以 USD 展示。
 *
 * **单位恒为 1M（每百万 Token）**：按量价口径统一为「元 / 百万 Token」，
 * 不再提供 1K 视图（旧版本存过 `unit:"1k"` 也一律忽略，避免用户看到 ÷1000 的价）。
 */
function readPersistedDisplay(): { currency: DisplayCurrency; unit: TokenUnit } {
  const fallback = { currency: 'USD', unit: '1m' } as const;
  try {
    const raw = localStorage.getItem(DISPLAY_STORE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as { currency?: unknown };
    return {
      currency: isDisplayCurrency(parsed.currency) ? parsed.currency : fallback.currency,
      unit: '1m',
    };
  } catch {
    return fallback;
  }
}

// Keep price formatting independent of search, expanded details and edit drafts.
interface PriceCellProps {
  row: PublicPricingModel;
  fx: number;
  currency: string;
  groupRatio: number;
  billingMode: BillingMode;
  t: (key: string, opts?: Record<string, unknown>) => string;
}

/**
 * 按量价单元格（token 三行小布局）：输入 / 输出 / 缓存。
 *
 * - 缓存价弱化色但可读；未配置显示「—」并 hover 提示「未配置缓存价」；
 * - count 型不在该列显示金额（每次与每百万 Token 量纲不同）；
 * - token 型全零对按次套餐只表示按量免费，不代表按次免扣；
 * - 显式 free 型整格显示「免费」；按量套餐看到 token 全 0 时也显示「免费」；
 * - 实付 = 基准 × 模型倍率 × 本组倍率；任一倍率 ≠1 时 hover 给公式、行下给说明，
 *   倍率全 1 只显示基准价（不双显）。
 */
const VolumePriceCell = memo(function VolumePriceCell({
  row, fx, currency, groupRatio, billingMode, t, unit, groupName,
}: PriceCellProps & { unit: TokenUnit; groupName: string }) {
  const pt = priceTypeOf(row.price_type);
  const symbol = currencySymbol(currency);
  const modelRatio = rowModelRatio(row);
  const totalRatio = modelRatio * groupRatio;
  if (isUnpriced(row)) {
    return (
      <span className="mpg-muted" title={t('该模型尚未配置价格')}>
        —
      </span>
    );
  }
  if (isFreeModel(row)) {
    return (
      <span className="mpg-free">
        {pt !== 'free' && billingMode === 'count' ? t('按量免费') : t('免费')}
      </span>
    );
  }
  if (pt === 'count') {
    return (
      <span className="mpg-muted" title={t('该模型按次计费，无按量价')}>
        {t('不适用')}
      </span>
    );
  }
  const input = toDisplayPrice(row.input_price, fx, unit, false, currency);
  const output = toDisplayPrice(row.output_price, fx, unit, false, currency);
  // 与「有缓存价」筛选同口径：cache_price 为 0/null/缺失都视为「未配置」（显示「—」），
  // 避免筛选判「未配置」而单元格又显示 ¥0 的口径分裂。
  const cache = hasCachePrice(row)
    ? toDisplayPrice(row.cache_price, fx, unit, false, currency)
    : null;
  const amount = (v: number | null, cls = 'mpg-price', missing = t('未配置')): ReactNode => {
    const effective = applyRatios(v, modelRatio, groupRatio);
    if (effective == null) return <span className="mpg-muted">{missing}</span>;
    const title =
      totalRatio !== 1 && v != null
        ? priceFormulaTitle(v, symbol, modelRatio, groupRatio, effective, t)
        : undefined;
    const formatted = symbol + formatPriceNumber(effective);
    return (
      <span className={cls} title={title} data-digits={formatted.length > 15 ? 'long' : formatted.length > 8 ? 'wide' : undefined}>
        {formatted}
      </span>
    );
  };
  return (
    <div className="mpg-price-stack mpg-token-prices">
      <span className="mpg-price-line">
        <span className="mpg-price-label">{t('输入')}</span>
        {amount(input)}
      </span>
      <span className="mpg-price-line">
        <span className="mpg-price-label">{t('输出')}</span>
        {amount(output)}
      </span>
      <span
        className="mpg-price-line mpg-cache-line"
        data-empty={cache == null || undefined}
        title={
          cache == null
            ? t('未配置缓存价')
            : t('命中上下文缓存时的输入价（通常远低于常规输入价）')
        }
      >
        <span className="mpg-price-label">{t('缓存')}</span>
        {amount(cache, 'mpg-price mpg-price-cache', '—')}
      </span>
      {totalRatio !== 1 && (
        <span className="mpg-price-ratio" title={t('实付价 = 基准价 × 模型倍率 × 本组倍率')}>
          {ratioNoteText(modelRatio, groupRatio, groupName, t)}
        </span>
      )}
    </div>
  );
});

/**
 * 按次价单元格：`count_price`（CNY/次；与 token 单位无关，不缩放）。
 * - free → 「—」；
 * - 未配 count_price：**按次套餐对任意非免费模型都按全局固定额度扣**
 *   （token 型也一样，`resolve_count_billing_quota` 的回退）→「按固定额度」；
 * - count 型 + 按量套餐：当前每次价走 input_price，按次套餐的报价单独标为参考；
 *   两种价格都在每次价列，与每百万 Token 价绝不混列。
 * - 其余（按量套餐 + token 型未配）→「—」（该列不适用）。
 * 实付 = 基准 × 模型倍率 × 本组倍率。
 */
const CountPriceCell = memo(function CountPriceCell({
  row, fx, currency, groupRatio, billingMode, t,
}: PriceCellProps) {
  const pt = priceTypeOf(row.price_type);
  const modelRatio = rowModelRatio(row);
  const totalRatio = modelRatio * groupRatio;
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
  const symbol = currencySymbol(currency);
  const price = (raw: number | null | undefined, note?: string): ReactNode => {
    const base = toDisplayPrice(raw, fx, '1m', true, currency);
    const effective = applyRatios(base, modelRatio, groupRatio);
    if (base == null || effective == null) return null;
    const title = totalRatio !== 1
      ? priceFormulaTitle(base, symbol, modelRatio, groupRatio, effective, t)
      : note;
    return (
      <span className="mpg-price mpg-price-count" title={title}>
        {symbol}
        {formatPriceNumber(effective)}
      </span>
    );
  };
  const countPlan = price(countPriceOf(row), billingMode === 'token'
    ? t('适用于按次套餐；你当前未使用按次套餐') : undefined)
    ?? (billingMode === 'count' || pt === 'count' ? (
      <span className="mpg-muted" title={t('未配置按次价：按次套餐按全局固定额度扣费')}>
        {t('按固定额度')}
      </span>
    ) : (
      <span className="mpg-muted" title={t('未配置按次价')}>—</span>
    ));
  if (pt === 'count' && billingMode === 'token') {
    return (
      <div className="mpg-price-stack mpg-per-call-plans">
        {price(row.input_price) ?? <span className="mpg-muted">{t('未配置')}</span>}
        <span className="mpg-price-label">{t('按量套餐每次价')}</span>
        <div className="mpg-other-plan">
          <span className="mpg-price-label">{t('按次套餐参考')}</span>
          {countPlan}
        </div>
      </div>
    );
  }
  return countPlan;
});

export interface ModelPricePageProps {
  /** 嵌入宿主页（Keys「模型价格」tab）时为 true：隐藏自身 PageHeader，只渲染内容。 */
  embedded?: boolean;
  /** 从全局搜索进入时，仅定位此公开模型；不改变客户可见性规则。 */
  modelPreset?: string;
}

/**
 * 展开详情的「官方价」对照行（PP-06）：
 * - 官方价是 CNY / 百万 token 的参考价，按当前货币换算、**不乘任何倍率**；
 * - 依次展示已登记的输入 / 输出 / 缓存价；一个都没登记 → 「未登记」；
 * - 有折扣时附「本站实付约为官方价 N 折」（实付 = 基准 × 模型倍率 × 本组倍率）；
 * - 仅 token 型展示（count 型量纲是「元/次」，free 无意义）。
 */
function renderOfficialDetail(
  row: PublicPricingModel,
  fx: number,
  currency: string,
  groupRatio: number,
  language: string,
  t: (key: string, opts?: Record<string, unknown>) => string,
): ReactNode {
  if (priceTypeOf(row.price_type) !== 'token') return null;
  const symbol = currencySymbol(currency);
  const parts: string[] = [];
  const push = (label: string, value: number | null | undefined): void => {
    const shown = toDisplayPrice(value, fx, '1m', false, currency);
    if (shown != null) parts.push(`${label} ${symbol}${formatPriceNumber(shown)}`);
  };
  push(t('输入'), row.official_input_price);
  push(t('输出'), row.official_output_price);
  push(t('缓存'), row.official_cache_price);
  const deal = officialDealOf(row, groupRatio, language);
  return (
    <span className="mpg-detail-item mpg-detail-official">
      <span className="mpg-detail-label">{t('官方价')}</span>：
      {parts.length === 0 ? (
        <span className="mpg-muted">{t('未登记')}</span>
      ) : (
        <>
          {parts.join(' / ')}
          {deal && (
            <span className="mpg-detail-deal">
              {' '}
              · {t('本站实付约为官方价 {{discount}}', { discount: deal.label })}
            </span>
          )}
        </>
      )}
    </span>
  );
}

export default function ModelPricePage({ embedded = false, modelPreset = '' }: ModelPricePageProps = {}): JSX.Element {
  const { t, i18n } = useTranslation();
  const addToast = useToast();
  // 管理员默认也是客户视图（3 列）；打开「显示未定价 / 已下架」后叠加 5 列编辑能力。
  // 非管理员恒为极简三列。
  const admin = isAdmin();
  // 管理端「显示未定价 / 已下架」开关：默认关 = 客户视图（只有有价且上架的行）。
  const [showAll, setShowAll] = useState(false);
  const [quoteModel, setQuoteModel] = useState<string | null>(null);
  const [quoteComparison, setQuoteComparison] = useState<string | null>(null);
  const [minContext, setMinContext] = useState(0);
  const [capability, setCapability] = useState('');
  // 模型价格（new-api 对照）新增筛选维度；对应字段旧后端缺失时选项为空、筛选控件不渲染。
  const [contextFilter, setContextFilter] = useState<ContextBucket>('all');
  const [vendorFilter, setVendorFilter] = useState('');
  const [tagFilter, setTagFilter] = useState('');
  const [endpointFilter, setEndpointFilter] = useState('');

  // 展示偏好持久化（P2-2）：初始从 localStorage 读币种；**单位恒为每百万 Token**。
  const [persistedDisplay] = useState(readPersistedDisplay);
  const [currency, setCurrency] = useState(persistedDisplay.currency);
  const unit: TokenUnit = '1m';
  // 视图模式（卡片/表格）：标签页会话键 mpg:view（不改 mpg:display 的 JSON 形状），默认卡片。
  const [viewMode, setViewMode] = useState<ModelSquareView>(readPersistedView);
  // 左侧筛选栏开合：默认收起（与旧 FilterDisclosure 一致）；按钮在工具栏，aria-expanded 同步。
  const [filtersOpen, setFiltersOpen] = useState(false);
  const filterToggleRef = useRef<HTMLButtonElement>(null);
  // 模型详情抽屉（右侧 Sheet）当前模型名；null = 关闭。
  const [drawerModel, setDrawerModel] = useState<string | null>(null);
  // 管理员「模型价格排序」设置弹窗（仅打开时请求接口，旧后端不支持则显式标不可用）。
  const [squareModalOpen, setSquareModalOpen] = useState(false);
  // 用户是否主动改过排序：未改过且后端下发 model_order.recommended 时默认「推荐排序」。
  const sortUserSet = useRef(false);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [compareOnly, setCompareOnly] = useState(false);
  const [query, setQuery] = useState(modelPreset);
  const searchRef = useRef<HTMLInputElement>(null);
  const [exactModel, setExactModel] = useState(modelPreset);
  const [priceType, setPriceType] = useState<'all' | PriceType>('all');
  // 「有缓存价」筛选：只显示 cache_price > 0 的模型（用户核心诉求：缓存价要好找）
  const [cacheFilter, setCacheFilter] = useState<'all' | 'has' | 'missing'>('all');
  const [priceState, setPriceState] = useState<PriceState>('all');
  const [savedSourceFilter, setSavedSourceFilter] = useState<SavedSourceFilter>('all');
  // 默认按输入价升序：最便宜在前（P1-3）；混合计价视图下失效（见 priceSortDisabled）；
  // 后端提供 model_order.recommended 时默认切到「推荐排序」。
  const [sort, setSort] = useState<{ key: SortKey; dir: SortDir }>({ key: 'input', dir: 'asc' });
  const [expanded, setExpanded] = useState<string | null>(null);
  useEffect(() => {
    setCompareOnly(false);
    setCapability(''); setMinContext(0);
    setQuoteModel(null);
    setQuoteComparison(null);
    setQuery(modelPreset);
    setExactModel(modelPreset);
    setPriceType('all');
    setCacheFilter('all');
    setPriceState('all');
    setSavedSourceFilter('all');
    setContextFilter('all');
    setVendorFilter('');
    setTagFilter('');
    setEndpointFilter('');
    setDrawerModel(null);
    setExpanded(null);
  }, [modelPreset]);

  // ── 管理员行内改价（仅 admin 可见/可用；非 admin 不渲染编辑入口）──
  const queryClient = useQueryClient();
  const [editingModel, setEditingModel] = useState<string | null>(null);
  const editingRatioBaseline = useRef<number>();
  const [editDraft, setEditDraft] = useState<PriceEditDraft>({
    editType: 'token',
    editInput: '',
    editOutput: '',
    editCache: '',
    editCountPrice: '',
    editRatio: '',
    editOfficialInput: '',
    editOfficialOutput: '',
    editOfficialCache: '',
  });
  const { editType, editInput, editOutput, editCache, editCountPrice, editRatio, editOfficialInput, editOfficialOutput, editOfficialCache } = editDraft;
  const updateDraft = <K extends keyof PriceEditDraft,>(key: K, value: PriceEditDraft[K]) =>
    setEditDraft((previous) => ({ ...previous, [key]: value }));
  const [savingModel, setSavingModel] = useState<string | null>(null);
  // 上架/下架请求进行中的模型（按钮禁用 + 文案「处理中…」）
  const [listingModel, setListingModel] = useState<string | null>(null);
  // P0：「设为免费」二次确认弹窗的目标行（非空 = 弹窗打开）。不可撤销操作不裸提交。
  const [confirmFreeRow, setConfirmFreeRow] = useState<PublicPricingModel | null>(null);
  // 悬空定价（无渠道承载）删除二次确认的目标行。
  const [confirmDeleteRow, setConfirmDeleteRow] = useState<PublicPricingModel | null>(null);
  // 冲突售价处理：选择保留的原始记录（按冲突键）与二次确认目标。
  const [conflictPicks, setConflictPicks] = useState<Record<string, string>>({});
  const [confirmConflict, setConfirmConflict] = useState<{ conflict: PricingConflict; candidate: PricingConflictCandidate } | null>(null);
  const [resolvingConflict, setResolvingConflict] = useState(false);
  const [rollingBackConflict, setRollingBackConflict] = useState(false);
  const [conflictOutcome, setConflictOutcome] = useState<ConflictOutcome | null>(null);

  /** 行展示用数据：编辑中的行用表单预览行（折扣 / 免费徽标实时反映），否则原行。 */
  const displayRowOf = (row: PublicPricingModel): PublicPricingModel =>
    editingModel === row.model_name
      ? buildEditPreviewRow(row, editDraft)
      : row;

  /** 打开某行的行内编辑区：以原始 CNY 值（每百万 / 按次）预填，不做任何换算。 */
  const startEdit = (row: PublicPricingModel): void => {
    // 保存中禁止切行：否则新行编辑器打开、旧行保存完成后 setEditingModel(null) 会把它关掉并丢改动。
    if (savingModel !== null || priceWriteBlocked(row.model_name)) return;
    const pt = priceTypeOf(row.price_type);
    setEditingModel(row.model_name);
    editingRatioBaseline.current = row.model_ratio ?? undefined;
    // 未定价行（无 price_type / 无价）：默认按量编辑，管理员填价即可上架。
    setEditDraft({
      editType: isUnpriced(row) ? 'token' : pt,
      editInput: row.input_price != null ? String(row.input_price) : '',
      editOutput: row.output_price != null ? String(row.output_price) : '',
      editCache: row.cache_price != null ? String(row.cache_price) : '',
      editCountPrice: row.count_price != null ? String(row.count_price) : '',
      // 旧后端缺失倍率时留空 = 不修改。
      editRatio: row.model_ratio != null ? String(row.model_ratio) : '',
      editOfficialInput: row.official_input_price != null ? String(row.official_input_price) : '',
      editOfficialOutput: row.official_output_price != null ? String(row.official_output_price) : '',
      editOfficialCache: row.official_cache_price != null ? String(row.official_cache_price) : '',
    });
  };

  const cancelEdit = (): void => {
    setEditingModel(null);
  };

  const saveEdit = async (row: PublicPricingModel): Promise<void> => {
    const result = serializePriceEdit(editDraft, isUnpriced(row));
    if ('error' in result && result.error) {
      addToast(t(result.error), 'error');
      return;
    }
    if (result.payload) {
      const { model_ratio: ratio, ...price } = result.payload;
      await persistPrice(row.model_name, ratio !== editingRatioBaseline.current && editType !== 'free'
        ? { ...price, model_ratio: ratio }
        : price);
    }
  };

  /** 一键设为免费：需二次确认（不可撤销）。确认后 input/output 归 0、显式清空缓存/按次价。 */
  const requestSetFree = (row: PublicPricingModel): void => {
    if (savingModel !== null || priceWriteBlocked(row.model_name)) return;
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
    if (priceWriteBlocked(model)) return;
    setSavingModel(model);
    try {
      // `count_price` 为 2026-12 双计价新增字段（端点签名已声明该可选字段）；
      // 变量形式传参保留，避免未来再加字段时逐个改调用点。
      const body = { model, ...payload };
      await api.upsertModelPrice(body);
      await queryClient.invalidateQueries({ queryKey: ['pricing', 'public'] });
      // 管理视图合并的 `/api/pricing` 目录（悬空定价）同步失效；未启用时无副作用。
      await queryClient.invalidateQueries({ queryKey: ['pricing', 'catalog'] });
      // 文档价格表（Keys / 文档页复用 ModelPriceTable）同步失效，避免改价后
      // 最多 60s 的旧值窗口（PP-19）。
      await queryClient.invalidateQueries({ queryKey: ['models', 'available', 'price-table'] });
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
    if (listingModel !== null || savingModel !== null || priceWriteBlocked(row.model_name)
      || !hasListingPrices(row)) return;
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
      await queryClient.invalidateQueries({ queryKey: ['models', 'available', 'price-table'] });
      await queryClient.invalidateQueries({ queryKey: ['pricing', 'catalog'] });
      addToast(nextListed ? t('已上架') : t('已下架'), 'success');
    } catch (err) {
      addToast(err instanceof Error ? err.message : t('操作失败'), 'error');
    } finally {
      setListingModel(null);
    }
  };

  /**
   * 删除悬空定价（无渠道承载）：调 `DELETE /api/pricing/{model}`。
   * 删除后模型变为「未定价」，客户调用会被拒绝（403）——不可撤销，先二次确认。
   */
  const confirmDeletePricing = async (): Promise<void> => {
    const row = confirmDeleteRow;
    if (!row || priceWriteBlocked(row.model_name)) return;
    setConfirmDeleteRow(null);
    setSavingModel(row.model_name);
    try {
      await api.deletePricing(row.model_name);
      await queryClient.invalidateQueries({ queryKey: ['pricing', 'public'] });
      await queryClient.invalidateQueries({ queryKey: ['pricing', 'catalog'] });
      await queryClient.invalidateQueries({ queryKey: ['models', 'available', 'price-table'] });
      addToast(t('定价已删除'), 'success');
    } catch (err) {
      addToast(err instanceof Error ? err.message : t('操作失败'), 'error');
    } finally {
      setSavingModel(null);
    }
  };

  const { data, isLoading, isFetching, isError, refetch } = useQuery({
    queryKey: ['pricing', 'public'],
    queryFn: () => api.getPublicPricing(),
  });

  // 管理员定价目录全量（含无渠道承载的悬空条目）：只在「显示未定价 / 已下架」
  // 管理视图启用（客户视图不需要，非管理员 403）。单独提示目录加载失败，
  // 不应影响价格页主数据。
  const catalogQuery = useQuery({
    queryKey: ['pricing', 'catalog'],
    queryFn: async () => {
      const response = await api.listPricingCatalog(true);
      if (!response.success || !Array.isArray(response.data)) throw new Error('Invalid pricing catalog');
      return response;
    },
    enabled: admin && showAll,
    retry: false,
  });

  // 冲突售价核对（admin-only）。旧后端（404）或失败时保持只读展开，不提供处理/回退。
  const conflictsQuery = useQuery({
    queryKey: ['pricing', 'conflicts'],
    queryFn: async () => {
      const response = await api.listPricingConflicts();
      if (!response.success || !response.data || !Array.isArray(response.data.conflicts)) {
        throw new Error('Invalid pricing conflicts');
      }
      return response;
    },
    enabled: admin && showAll,
    retry: false,
  });

  // 稳定化派生数据：`?? []` 的兜底每次渲染都会造新数组，会让下游 useMemo 失效，
  // 故按 data 引用收敛（data 不变则引用不变）。
  const models = useMemo(() => data?.data?.models ?? [], [data]);
  const currencies = useMemo(() => data?.data?.currencies ?? {}, [data]);
  // 各币种汇率是否已持久化（后端本波新增；旧后端缺失 → undefined，按值启发式判断）。
  const currenciesConfigured = data?.data?.currencies_configured;
  const catalogRecords = useMemo(
    () => Array.isArray(catalogQuery.data?.data) ? catalogQuery.data.data : [],
    [catalogQuery.data],
  );
  const conflictByKey = useMemo(() => {
    const map = new Map<string, PricingConflict>();
    if (!admin || !showAll || conflictsQuery.isError) return map;
    const entries = conflictsQuery.data?.data?.conflicts;
    if (!Array.isArray(entries)) return map;
    for (const conflict of entries) {
      if (!conflict || typeof conflict.model_key !== 'string' || !Array.isArray(conflict.candidates)) continue;
      const key = pricingNameKey(conflict.model_key || conflict.display_name || '');
      if (key) map.set(key, conflict);
    }
    return map;
  }, [admin, showAll, conflictsQuery.isError, conflictsQuery.data]);
  const { salesByName, repeatedSales, adminIdentities } = useMemo(() => {
    const known = new Map<string, SalesPricingModel>();
    const repeated = new Set<string>();
    const identities = new Map<string, string>();
    const entries = catalogQuery.data?.sales_catalog;
    if (admin && showAll && !catalogQuery.isError && Array.isArray(entries)) {
      for (const entry of entries) {
        if (!entry || entry.coverage !== 'saved_declared_channels_only'
          || typeof entry.sales_model !== 'string' || !Array.isArray(entry.relationships)) continue;
        const name = pricingNameKey(entry.sales_model);
        if (!name) continue;
        if (entry.price_status === 'pending' || entry.price_status === 'conflict') {
          if (!identities.has(name)) identities.set(name, entry.sales_model.trim());
        }
        if (known.has(name)) repeated.add(name);
        else known.set(name, entry);
      }
    }
    for (const name of repeated) known.delete(name);
    return { salesByName: known, repeatedSales: repeated, adminIdentities: identities };
  }, [admin, showAll, catalogQuery.data, catalogQuery.isError]);
  const conflictingNames = useMemo(() => {
    const conflicts = admin ? pricingSnapshotConflicts(models, catalogRecords) : new Map<string, ConflictEvidence>();
    for (const name of repeatedSales) evidenceFor(conflicts, name).reasons.add('销售关联目录中有重复的对外名。');
    for (const [name, row] of salesByName) {
      if (row.price_status === 'conflict') evidenceFor(conflicts, name).reasons.add('定价目录中有多条同名记录。');
    }
    for (const row of [...models.filter(row => !isUnpriced(row)), ...catalogRecords]) {
      const name = pricingNameKey(row.model_name);
      if (salesByName.get(name)?.price_status === 'pending') evidenceFor(conflicts, name).reasons.add('价格来源对是否已定价的记录不一致。');
    }
    return conflicts;
  }, [admin, models, catalogRecords, salesByName, repeatedSales]);
  const priceWriteBlocked = (name: string): boolean =>
    !admin || isError || conflictingNames.has(pricingNameKey(name))
      || (showAll && catalogQuery.isError);
  const hasListingPrices = (row: PublicPricingModel): boolean => {
    const type = priceTypeOf(row.price_type);
    const known = (n: number | null | undefined) => typeof n === 'number' && Number.isFinite(n) && n >= 0;
    return type === 'free' || (known(row.input_price) && (type === 'count' || known(row.output_price)));
  };
  // Not seeing a name in the public snapshot is not a routing assertion.
  const catalogOnlyRows = useMemo<PriceRow[]>(() => {
    if (!admin || !showAll || !Array.isArray(data?.data?.models)) return [];
    const known = new Set(models.map((m) => pricingNameKey(m.model_name)));
    return catalogRecords.flatMap((price) => {
      const name = pricingNameKey(price.model_name);
      if (known.has(name)) return [];
      known.add(name);
      return [{ ...price, priced: true, catalog_only: true }];
    });
  }, [admin, showAll, data, catalogRecords, models]);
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

  // 服务端模型价格排序（model_order，本波新增；旧后端缺失 → 空数组 → 选项不渲染）。
  const modelOrder = data?.data?.model_order;
  const recommendedOrder = useMemo(() => modelOrderList(modelOrder, 'recommended'), [modelOrder]);
  const requestsOrder = useMemo(() => modelOrderList(modelOrder, 'requests'), [modelOrder]);
  const tokensOrder = useMemo(() => modelOrderList(modelOrder, 'tokens'), [modelOrder]);
  const hasRecommended = recommendedOrder.length > 0;
  const hasRequestsRank = requestsOrder.length > 0;
  const hasTokensRank = tokensOrder.length > 0;
  const rankIndexes = useMemo(() => ({
    recommended: buildRankIndex(recommendedOrder),
    requests: buildRankIndex(requestsOrder),
    tokens: buildRankIndex(tokensOrder),
  }), [recommendedOrder, requestsOrder, tokensOrder]);
  // 未主动改过排序且后端下发推荐顺序 → 默认「推荐排序」（new-api 口径）；测试夹具无 model_order 时仍为输入价升序。
  useEffect(() => {
    if (hasRecommended && !sortUserSet.current) setSort({ key: 'recommended', dir: 'asc' });
  }, [hasRecommended]);

  // 汇率（1 USD = ? CNY）：与显示币种无关，恒取 CNY 汇率；后端未配置（0/缺失）兜底 7.3。
  // USD 视图按 cny ÷ fx 换算（见 toDisplayPrice），CNY 视图不参与该汇率计算。
  const cnyRate = currencies.CNY;
  const fx =
    typeof cnyRate === 'number' && Number.isFinite(cnyRate) && cnyRate > 0
      ? cnyRate
      : DEFAULT_FX_RATE_CNY;
  // USD 视图误导风险（PP-10）：汇率为 1:1 时 USD 数值与 CNY 相同，只换符号。
  // 后端新增 `currencies_configured` 区分「已配置 1:1」与「未配置」；旧后端缺失时
  // 仅按数值启发式提示（不阻塞展示）。
  const fxIsOne = Math.abs(fx - 1) < 0.01;
  const cnyConfigured = currenciesConfigured?.CNY;

  // P2-2 写回：币种变化即持久化（单位恒 1m）；写入失败（隐私模式等）静默降级为不持久化。
  useEffect(() => {
    try {
      localStorage.setItem(DISPLAY_STORE_KEY, JSON.stringify({ currency, unit: '1m' }));
    } catch {
      /* 不影响本次会话内的展示 */
    }
  }, [currency]);

  // 客户可见行（前端防御层）：非管理员恒过滤；管理员开关关（默认）也是客户视图。
  // 开关打开后才使用全集（未定价 / 已下架行 + 悬空定价 + 行内操作）。
  const baseRows = useMemo<PriceRow[]>(() => {
    const rows: PriceRow[] = admin && showAll ? [...models, ...catalogOnlyRows] : models.filter(isCustomerVisible);
    if (admin && showAll) {
      const existing = new Set(rows.map(row => pricingNameKey(row.model_name)));
      for (const [name, label] of adminIdentities) {
        if (!existing.has(name)) rows.push({ model_name: label, priced: false });
      }
    }
    if (!admin) return rows;
    const seen = new Set<string>();
    return rows.flatMap<PriceRow>((row) => {
      const key = pricingNameKey(row.model_name);
      if (seen.has(key)) return [];
      seen.add(key);
      if (!conflictingNames.has(key)) return [row];
      return [{ model_name: row.model_name.trim(), priced: false, price_conflict: true }];
    });
  }, [models, admin, showAll, catalogOnlyRows, conflictingNames, adminIdentities]);

  // 对比在当前可见目录内跨搜索保留选择，不能借此显示下架或无权查看的模型。
  const picked = useMemo(() => baseRows.filter(row => selected.has(row.model_name)), [baseRows, selected]);
  const comparing = compareOnly && picked.length > 0;
  const comparisonNames = picked.map(row => row.model_name);
  const comparisonKey = JSON.stringify(comparisonNames);
  const canSelectQuoteComparison = !admin && comparing && picked.length >= 2 && picked.length <= 3;
  const canQuoteComparison = canSelectQuoteComparison &&
    picked.every(row => isCustomerVisible(row) && !row.price_conflict && !row.catalog_only);
  useEffect(() => { setQuoteComparison(null); }, [comparisonKey, comparing]);
  const compareBox = (name: string) => (
    <label className="mpg-compare-target">
      <input
        type="checkbox"
        className="mpg-compare-box"
        aria-label={t('对比 {{model}}', { model: name })}
        title={t('对比 {{model}}', { model: name })}
        checked={selected.has(name)}
        onChange={() => {
          const next = new Set(selected);
          if (next.has(name)) next.delete(name);
          else next.add(name);
          if (picked.length <= 1) setCompareOnly(false);
          setSelected(next);
        }}
      />
      {/* 移动端可见的对比引导文案（桌面 CSS 隐藏；复选框可访问名仍由 aria-label 决定）。 */}
      <span className="mpg-compare-label" aria-hidden="true">{t('加入对比')}</span>
    </label>
  );

  /** 移动端能力标签（≤767px 可见，桌面 CSS 隐藏）：点击按能力筛选，再点取消。 */
  const renderMobileCapabilities = (row: PublicPricingModel): ReactNode => {
    const caps = row.capabilities ?? [];
    if (caps.length === 0) return null;
    return (
      <div className="mpg-mobile-caps" role="group" aria-label={t('能力标签')}>
        {caps.map((cap) => (
          <button
            key={cap}
            type="button"
            className="mpg-mobile-cap"
            aria-pressed={capability === cap}
            onClick={() => setCapability(capability === cap ? '' : cap)}
          >
            {capabilityLabel(cap, t)}
          </button>
        ))}
      </div>
    );
  };

  const capabilityOptions = useMemo(() => Array.from(new Set(baseRows.flatMap(row => row.capabilities ?? []))).sort(), [baseRows]);
  // 新增维度（vendor / tags / endpoints / context）：只基于当前可见行派生；空则界面不渲染对应筛选项。
  const vendorOptions = useMemo(
    () => Array.from(new Set(baseRows.map(row => (typeof row.vendor === 'string' ? row.vendor.trim() : '')).filter(Boolean))).sort(),
    [baseRows],
  );
  const tagOptions = useMemo(
    () => Array.from(new Set(baseRows.flatMap(row => (Array.isArray(row.tags) ? row.tags : []).filter(tag => typeof tag === 'string' && tag)))).sort(),
    [baseRows],
  );
  const endpointOptions = useMemo(
    () => Array.from(new Set(baseRows.flatMap(row => (Array.isArray(row.endpoints) ? row.endpoints : []).filter(path => typeof path === 'string' && path)))).sort(),
    [baseRows],
  );
  const contextOptions = useMemo(() => {
    const present = new Set(baseRows.map(row => contextBucketOf(row.context_length)).filter(Boolean));
    return CONTEXT_BUCKETS.filter(bucket => present.has(bucket));
  }, [baseRows]);

  /** 搜索（模型名 / 厂商 / 能力 / 标签 / 端点）+ 各筛选后的可见行（排序前）。 */
  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    const terms = q.split(/\s+/);
    return baseRows.filter((m) => {
      if (minContext && (!Number.isFinite(m.context_length) || (m.context_length ?? 0) < minContext)) return false;
      if (capability && !m.capabilities?.includes(capability)) return false;
      if (contextFilter !== 'all' && !matchesContextFilter(m.context_length, contextFilter)) return false;
      if (vendorFilter && (typeof m.vendor !== 'string' || m.vendor.trim() !== vendorFilter)) return false;
      if (tagFilter && !(Array.isArray(m.tags) && m.tags.includes(tagFilter))) return false;
      if (endpointFilter && !(Array.isArray(m.endpoints) && m.endpoints.includes(endpointFilter))) return false;
      const name = m.model_name.toLowerCase();
      if (q) {
        if (exactModel) {
          if (pricingNameKey(m.model_name) !== pricingNameKey(query)) return false;
        } else {
          const haystack = [
            name,
            typeof m.vendor === 'string' ? m.vendor : '',
            ...(m.capabilities ?? []),
            ...(Array.isArray(m.tags) ? m.tags : []),
            ...(Array.isArray(m.endpoints) ? m.endpoints : []),
          ].join(' ').toLowerCase();
          if (!terms.every(term => haystack.includes(term))) return false;
        }
      }
      if (admin && showAll && savedSourceFilter !== 'all') {
        const saved = savedSourceStatus(salesByName.get(pricingNameKey(m.model_name)));
        if (savedSourceFilter === 'no-candidate' ? !saved.noCandidate : !saved.unknownCost) return false;
      }
      if (isUnpriced(m)) return priceType === 'all' && cacheFilter === 'all';
      if (priceType === 'free') {
        if (!isFreeForBillingMode(m, billingMode)) return false;
      } else if (priceType !== 'all' && priceTypeOf(m.price_type) !== priceType) {
        return false;
      }
      if (cacheFilter === 'has' && !hasCachePrice(m)) return false;
      if (cacheFilter === 'missing' && (hasCachePrice(m) || priceTypeOf(m.price_type) !== 'token')) return false;
      return true;
    });
  }, [baseRows, query, exactModel, priceType, cacheFilter, billingMode, admin, showAll, savedSourceFilter, salesByName, capability, minContext, contextFilter, vendorFilter, tagFilter, endpointFilter]);

  const stateCounts = useMemo(() => {
    const counts = { all: matches.length, listed: 0, unpriced: 0, delisted: 0, catalog: 0, conflict: 0 };
    if (admin && showAll) for (const row of matches) counts[priceStateOf(row)]++;
    return counts;
  }, [admin, showAll, matches]);
  const visibleRows = useMemo(() => {
    if (comparing) return picked;
    if (!admin || !showAll || priceState === 'all') return matches;
    return matches.filter(row => priceStateOf(row) === priceState);
  }, [admin, showAll, priceState, matches, comparing, picked]);

  const batchCatalogReady = admin && showAll && !comparing && !isError && !isFetching
    && catalogQuery.isSuccess && !catalogQuery.isFetching && catalogQuery.data?.truncated !== true;
  const storedCandidates = useMemo(() => {
    const groups = new Map<string, PricingCatalogEntry[]>();
    if (batchCatalogReady) {
      for (const record of catalogRecords) {
        const key = pricingNameKey(record.model_name);
        if (!conflictingNames.has(key)) continue;
        const group = groups.get(key);
        if (group) group.push(record);
        else groups.set(key, [record]);
      }
    }
    return groups;
  }, [batchCatalogReady, catalogRecords, conflictingNames]);
  const conflictBreakdown = useMemo(() => {
    if (!batchCatalogReady || priceState !== 'conflict') return null;
    let same = 0;
    let different = 0;
    let unknown = 0;
    for (const [key, evidence] of conflictingNames) {
      const apiKind = conflictByKey.get(key)?.classification;
      const kind = apiKind === 'same' || apiKind === 'different'
        ? apiKind
        : conflictKind(evidence, storedCandidates.get(key));
      if (kind === 'same') same += 1;
      else if (kind === 'different') different += 1;
      else unknown += 1;
    }
    return same + different + unknown > 0 ? { same, different, unknown } : null;
  }, [batchCatalogReady, priceState, conflictingNames, storedCandidates, conflictByKey]);
  const batchListingReady = batchCatalogReady && catalogQuery.data?.listing_cas_version === 1;
  const batchV2 = catalogQuery.data?.pricing_batch_capability;
  const baseBatchVisible = showAll && !comparing && batchV2?.version === 2 && batchV2.base_prices === 'ready';
  const ratioBatchVisible = showAll && !comparing && batchV2?.version === 2 && batchV2.model_ratios === 'ready';
  const rawRatioEntries = catalogQuery.data?.model_ratio_expectations;
  const rawRatios = useMemo(() => indexRawModelRatios(rawRatioEntries), [rawRatioEntries]);
  const batchRecords = useMemo(() => {
    if (!batchCatalogReady) return [];
    const visible = new Set(visibleRows.map(row => pricingNameKey(row.model_name)));
    return catalogRecords.filter(row => {
      const key = pricingNameKey(row.model_name);
      const status = salesByName.get(key)?.price_status;
      return visible.has(key) && !conflictingNames.has(key)
        && (row.listed === false ? status === 'unlisted' : status === 'priced' || status === 'free')
        && isCompleteListingRecord(row);
    });
  }, [batchCatalogReady, visibleRows, catalogRecords, salesByName, conflictingNames]);
  const refreshBatchPrices = () => Promise.all([
    queryClient.invalidateQueries({ queryKey: ['pricing', 'catalog'] }),
    queryClient.invalidateQueries({ queryKey: ['pricing', 'conflicts'] }),
    queryClient.invalidateQueries({ queryKey: ['pricing', 'public'] }),
    queryClient.invalidateQueries({ queryKey: ['models', 'available', 'price-table'] }),
  ]);

  const conflictRefreshFailureToast = (err: unknown, fallback: string): void => {
    const status = err && typeof err === 'object' && 'status' in err ? (err as { status?: number }).status : undefined;
    addToast(status === 409
      ? t('冲突状态或快照已变化，已刷新列表，请重新核对。')
      : t(fallback), 'error');
  };

  /** 确认保留所选原始记录：按快照 CAS 解析冲突，审计失败时后端不会删除。 */
  const confirmResolveConflict = async (): Promise<void> => {
    const pending = confirmConflict;
    if (!pending || resolvingConflict) return;
    setResolvingConflict(true);
    try {
      const response = await api.resolvePricingConflict({
        model: pending.conflict.model_key,
        keep_model_name: pending.candidate.model_name,
        expected_snapshot_sha256: pending.conflict.snapshot_sha256,
      });
      if (!response.success || !response.data || typeof response.data.audit_id !== 'string') {
        throw new Error('Invalid conflict resolution response');
      }
      setConflictOutcome({ kind: 'resolve', model: pending.conflict.model_key, result: response.data });
      setConfirmConflict(null);
      const key = pricingNameKey(pending.conflict.model_key);
      setConflictPicks(prev => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
      addToast(t('已处理冲突并刷新列表'), 'success');
      await refreshBatchPrices();
    } catch (err) {
      setConfirmConflict(null);
      conflictRefreshFailureToast(err, '保存失败，请刷新后核对。');
      await refreshBatchPrices();
    } finally {
      setResolvingConflict(false);
    }
  };

  /** 按解析审计回退上一次冲突处理（需当前快照仍等于解析后快照）。 */
  const rollbackLastConflict = async (): Promise<void> => {
    if (!conflictOutcome || conflictOutcome.kind !== 'resolve' || rollingBackConflict) return;
    const { result, model } = conflictOutcome;
    if (typeof result.audit_id !== 'string' || typeof result.snapshot_sha256_after !== 'string') return;
    setRollingBackConflict(true);
    try {
      const response = await api.rollbackPricingConflict({
        audit_id: result.audit_id,
        expected_snapshot_sha256: result.snapshot_sha256_after,
      });
      if (!response.success || !response.data || typeof response.data.audit_id !== 'string') {
        throw new Error('Invalid conflict rollback response');
      }
      setConflictOutcome({ kind: 'rollback', model, result: response.data });
      addToast(t('已回退冲突并刷新列表'), 'success');
      await refreshBatchPrices();
    } catch (err) {
      conflictRefreshFailureToast(err, '回退失败，请刷新后核对。');
      await refreshBatchPrices();
    } finally {
      setRollingBackConflict(false);
    }
  };
  const batchBlockedByEdit = savingModel !== null || listingModel !== null || editingModel !== null;

  /**
   * 价格排序只适用于同口径的按量视图；服务端排序（推荐/请求最多/Token 最多）与模型名不受限。
   * 混合计价与纯按次视图下价格排序退化为模型名升序，不用 input_price 的存储字段代替按次套餐费。
   */
  const visiblePriceTypes = useMemo(() => new Set(visibleRows.map(row => priceTypeOf(row.price_type))), [visibleRows]);
  const priceSortDisabled = visiblePriceTypes.size > 0 &&
    (visiblePriceTypes.size > 1 || !visiblePriceTypes.has('token'));
  const isPriceSortKey = (key: SortKey): key is 'input' | 'output' => key === 'input' || key === 'output';
  /** 实际生效的排序：不可用档位退化为模型名升序（稳定次序）。 */
  const effectiveSort = useMemo<{ key: SortKey; dir: SortDir }>(() => {
    const key = sort.key;
    const available = key === 'recommended' ? hasRecommended
      : key === 'requests' ? hasRequestsRank
        : key === 'tokens' ? hasTokensRank
          : key === 'input' || key === 'output' ? !priceSortDisabled
            : true;
    return available ? sort : { key: 'model', dir: 'asc' };
  }, [priceSortDisabled, sort, hasRecommended, hasRequestsRank, hasTokensRank]);

  /** 排序（免费置顶 → 服务端名次 / 模型名 / 输入价 / 输出价；缺失值恒排最后）。 */
  const filtered = useMemo(() => {
    const dir = effectiveSort.dir === 'asc' ? 1 : -1;
    const key = effectiveSort.key;
    const rankSort = isRankSortKey(key);
    const rankIndex = rankSort ? rankIndexes[key] : null;
    // 每行只算一次。全表共用同一币种和单位，换算不影响实付价的相对顺序。
    const ranked = visibleRows.map(row => {
      const unpriced = isUnpriced(row);
      const free = isFreeForBillingMode(row, billingMode);
      const base = key === 'input' ? row.input_price : row.output_price;
      const price = key === 'model' || rankSort || unpriced
        ? null : applyRatios(base ?? null, rowModelRatio(row), groupRatio);
      const rank = rankIndex ? rankOf(rankIndex, row.model_name) : Number.POSITIVE_INFINITY;
      return { row, free, price, rank };
    });
    ranked.sort((a, b) => {
      if (a.free !== b.free) return a.free ? -1 : 1;
      if (rankSort) {
        // 名次恒升序；不在服务端名单里的模型排最后，同档按名称。
        if (a.rank !== b.rank) return a.rank < b.rank ? -1 : 1;
        return a.row.model_name.localeCompare(b.row.model_name);
      }
      if (key === 'model') return a.row.model_name.localeCompare(b.row.model_name) * dir;
      if (a.price == null) return b.price == null ? 0 : 1;
      if (b.price == null) return -1;
      return (a.price - b.price) * dir;
    });
    return ranked.map(item => item.row);
  }, [visibleRows, effectiveSort, groupRatio, billingMode, rankIndexes]);

  // Page only the rendered rows. Search, counts, batch scope and comparisons use the full result.
  const [pageSize, setPageSize] = useState<PageSize>(50);
  const resultStart = useRef<HTMLDivElement>(null);
  const resultKey = JSON.stringify([query, exactModel, priceType, cacheFilter, priceState,
    showAll, savedSourceFilter, capability, minContext, contextFilter, vendorFilter,
    tagFilter, endpointFilter, effectiveSort.key, effectiveSort.dir]);
  const [position, setPosition] = useState({ key: resultKey, page: 1 });
  const totalPages = pageSize === 'all' ? 1 : Math.max(1, Math.ceil(filtered.length / pageSize));
  const page = position.key === resultKey ? Math.min(position.page, totalPages) : 1;
  if (!comparing && (position.key !== resultKey || position.page !== page)) {
    setPosition({ key: resultKey, page });
  }
  const pageRows = comparing || pageSize === 'all' ? filtered
    : filtered.slice((page - 1) * pageSize, page * pageSize);
  // 「全部」档下单个页面可能有上千行：只渲染视口附近的行，两端用等高占位行
  // 保持滚动条长度（表格布局不受影响，仍是合法 tbody）。
  const rowWindow = useLongListWindow({ count: pageRows.length, rowHeight: 0 });
  const renderedRows = pageRows.slice(rowWindow.start, rowWindow.end);
  const placeholderRow = (where: 'top' | 'bottom', height: number) => {
    if (!rowWindow.active || height <= 0) return null;
    return (
      <tr aria-hidden="true" className="mpg-spacer-row" data-window-spacer={where}>
        <td colSpan={999} style={{ height }} />
      </tr>
    );
  };
  const rowMeasureRef = (index: number) => (rowWindow.active && index === 0 ? rowWindow.measureRef : undefined);
  const paginated = !comparing && filtered.length > 20;
  const changePage = (next: number) => {
    setPosition({ key: resultKey, page: next });
    resultStart.current?.scrollIntoView?.({ block: 'start' });
  };

  const isEmpty = !isLoading && !isError && data != null && filtered.length === 0;

  /** 当前结果里是否有模型倍率 ≠1 的行（用于顶部公式说明；组倍率提示已覆盖公式）。 */
  const hasModelRatio = useMemo(
    () => filtered.some((m) => rowModelRatio(m) !== 1),
    [filtered],
  );

  /** 默认排序：有服务端推荐顺序用推荐，否则输入价升序（最便宜在前）。 */
  const defaultSort = (): { key: SortKey; dir: SortDir } =>
    hasRecommended ? { key: 'recommended', dir: 'asc' } : { key: 'input', dir: 'asc' };

  /** 搜索/筛选无命中时的空态引导——一键清除搜索与全部筛选。 */
  const resetFilters = (): void => {
    sortUserSet.current = true;
    setSort(defaultSort());
    setCapability('');
    setMinContext(0);
    setContextFilter('all');
    setVendorFilter('');
    setTagFilter('');
    setEndpointFilter('');
    setQuery('');
    setExactModel('');
    setPriceType('all');
    setCacheFilter('all');
    setPriceState('all');
    setSavedSourceFilter('all');
    searchRef.current?.focus();
  };
  /** 重置高级筛选（缓存价/能力/上下文/厂商/标签/端点/排序），保留搜索、计价类型与币种。 */
  const resetAdvancedFilters = (): void => {
    sortUserSet.current = true;
    setCacheFilter('all');
    setCapability('');
    setMinContext(0);
    setContextFilter('all');
    setVendorFilter('');
    setTagFilter('');
    setEndpointFilter('');
    setSort(defaultSort());
  };

  // 行计数（跟随搜索/筛选）：客户视图「共 N 个模型」；管理端开关打开后
  // 「可见 X / 共 Y 个模型」（X = 当前结果里客户可见的行数；悬空定价不计入）。
  const partialCatalog = admin && showAll && (catalogQuery.isError || !catalogQuery.data);
  const visibleInFiltered = useMemo(() => admin && showAll
    ? filtered.reduce((count, row) => count + Number(!row.catalog_only && isCustomerVisible(row)), 0)
    : filtered.length, [admin, showAll, filtered]);
  const countText =
    partialCatalog && !comparing ? t('目录未核全 · 已显示 {{n}} 个模型', { n: filtered.length })
      : admin && showAll
      ? t('可见 {{visible}} / 共 {{total}} 个模型', {
          visible: visibleInFiltered,
          total: filtered.length,
        })
      : t('共 {{n}} 个模型', { n: filtered.length });

  // 空态归因：筛选前就没有行（数据为空 / 客户可见性过滤后为空）→「暂无可展示的模型」；
  // 有行但搜索/筛选无命中 →「无匹配结果」（可一键清除筛选）。
  const baseRowsEmpty = baseRows.length === 0;
  const exactNeedsCatalog = admin && !showAll && Boolean(exactModel) && filtered.length === 0;
  const emptyMessage = partialCatalog
    ? t('定价目录未核全，暂不能确认没有匹配记录。')
    : exactNeedsCatalog
    ? t('当前视图找不到该模型名，可打开定价目录继续核对。')
    : !baseRowsEmpty
    ? t('无匹配结果')
    : admin && !showAll && models.length > 0
      ? t('暂无客户可见的模型')
      : t('暂无可展示的模型');
  const emptyAction = partialCatalog ? undefined : exactNeedsCatalog ? (
    <Button variant="outline" size="sm" onClick={() => setShowAll(true)}>{t('按原名称查定价目录')}</Button>
  ) : !baseRowsEmpty ? (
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
    sortUserSet.current = true;
    if (value === 'model' || value === 'model-desc') {
      setSort({ key: 'model', dir: value === 'model' ? 'asc' : 'desc' });
      return;
    }
    if (isRankSortKey(value)) {
      setSort({ key: value, dir: 'asc' });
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

  const renderSavedSourceStatus = (row: PriceRow) => {
    const status = savedSourceStatus(salesByName.get(pricingNameKey(row.model_name)));
    if (!status.noCandidate && !status.unknownCost) return null;
    return <small className="mpg-saved-source-status">{status.noCandidate
      ? t('已保存候选为零') : t('采购成本未知或未核实')}</small>;
  };

  const renderConflictContent = (row: PriceRow): ReactNode => {
    const conflictKey = pricingNameKey(row.model_name);
    const evidence = admin && showAll ? conflictingNames.get(conflictKey) : undefined;
    const apiConflict = admin && showAll ? conflictByKey.get(conflictKey) : undefined;
    const stored = evidence ? storedCandidates.get(conflictKey) : undefined;
    const candidates: CandidateRecord[] | undefined = apiConflict?.candidates ?? stored;
    const apiKind = apiConflict?.classification === 'same' || apiConflict?.classification === 'different'
      ? apiConflict.classification : null;
    const apiDiff = apiConflict && Array.isArray(apiConflict.diff_fields) ? apiConflict.diff_fields : [];
    const differs = candidateDiffFields(candidates);
    const kind = apiKind ?? conflictKind(evidence, candidates);
    const canResolve = Boolean(apiConflict && typeof apiConflict.model_key === 'string' && apiConflict.model_key
      && typeof apiConflict.snapshot_sha256 === 'string' && apiConflict.snapshot_sha256
      && apiConflict.candidates.length > 1
      && apiConflict.candidates.every(c => typeof c.storage_key === 'string' && typeof c.model_name === 'string'));
    const pickedStorageKey = canResolve && apiConflict ? conflictPicks[conflictKey] ?? '' : '';
    const pickedCandidate = canResolve && apiConflict
      ? apiConflict.candidates.find(candidate => candidate.storage_key === pickedStorageKey)
      : undefined;
    return (
      <div className="mpg-conflict">
        <strong className="mpg-model">{row.model_name}</strong>
        {showAll && renderSavedSourceStatus(row)}
        <span>{t('同名价格记录不一致。已暂停显示价格和编辑，请刷新后核对。')}</span>
        {kind === 'same' && <p className="mpg-conflict-kind">{t('已保存候选的可见计价字段一致（仅名称大小写或空白可能不同）；未选择生效记录，未写入任何价格。')}</p>}
        {kind === 'different' && <p className="mpg-conflict-kind">{t('已保存候选的可见计价字段存在差异；未选择生效记录，不展示未确认的生效价。')}</p>}
        {apiConflict && (
          <p className="mpg-conflict-kind">
            {apiKind === 'same' ? t('字段一致') : apiKind === 'different' ? t('确有差异') : null}
            {apiDiff.length > 0 && ` ${t('差异字段：{{fields}}', {
              fields: apiDiff.map(field => pricingFieldLabel(field, t)).join(', '),
            })}`}
          </p>
        )}
        {evidence && <div>
          {[...evidence.reasons].map(reason => <div key={reason}>{t(reason)}</div>)}
          {evidence.fields.length > 0 && t('公开快照与定价目录的不同字段：{{fields}}', {
            fields: evidence.fields.map(field => t(PRICE_FIELD_LABELS[field])).join(', '),
          })}
        </div>}
        {candidates && candidates.length > 1 && <details className="mpg-stored-candidates">
          <summary>{t('查看已保存的候选记录（{{count}} 条）', { count: candidates.length })}</summary>
          <p>{t('以下是管理目录返回的原始销售字段，不代表生效价格；不推断单位或历史。')}</p>
          <p>{t('原始值按以下口径阅读，不做换算：token 型的输入/输出/缓存价为人民币/百万 Token；count 型的输入价和按次价为人民币/次。')}</p>
          {differs && differs.length > 0 && <p>{t('候选记录的不同字段：{{fields}}', {
            fields: differs.map(field => t(PRICE_FIELD_LABELS[field])).join(', '),
          })}</p>}
          <ol>{candidates.map((record, index) => <li key={index}>
            <div>{t('原始模型名')}：<code>{JSON.stringify(record.model_name)}</code></div>
            <dl>{CANDIDATE_FIELDS.map(field => {
              const value = candidateValue(record, field);
              return <div key={field}><dt>{t(PRICE_FIELD_LABELS[field])}</dt>
                <dd><code>{value === null ? t('格式异常') : value === '未返回' ? t('未返回') : value}</code></dd></div>;
            })}</dl>
          </li>)}</ol>
          <p className="mpg-conflict-audit">{t('冲突记录已暂停写入，不会自动选择候选价或展示生效价。定价写入的保存前后值可在审计日志中核对，作为回退依据。')}{' '}
            <a href="/logs?tab=audits">{t('查看审计日志')}</a>
          </p>
        </details>}
        {canResolve && apiConflict && (
          <div className="mpg-conflict-resolve">
            <label>
              <span>{t('选择要保留的原始记录')}</span>
              <select
                className="form-input"
                aria-label={t('选择要保留的原始记录')}
                value={pickedStorageKey}
                disabled={resolvingConflict || rollingBackConflict}
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  setConflictPicks(prev => ({ ...prev, [conflictKey]: value }));
                }}
              >
                <option value="">{t('请选择要保留的原始记录')}</option>
                {apiConflict.candidates.map(candidate => (
                  <option key={candidate.storage_key} value={candidate.storage_key}>
                    {JSON.stringify(candidate.model_name)}
                  </option>
                ))}
              </select>
            </label>
            <Button
              size="sm"
              variant="outline"
              disabled={!pickedCandidate || resolvingConflict || rollingBackConflict}
              onClick={() => {
                if (pickedCandidate) setConfirmConflict({ conflict: apiConflict, candidate: pickedCandidate });
              }}
            >
              {t('处理冲突')}
            </Button>
          </div>
        )}
      </div>
    );
  };
  const renderConflictRow = (row: PriceRow, colSpan: number) => (
    <tr key={row.model_name}>
      <td colSpan={colSpan} data-col={t('待核对')}>
        {renderConflictContent(row)}
      </td>
    </tr>
  );

  /** 快捷操作（详情行与详情抽屉共用；仅客户可见且非管理全集视图）。 */
  const renderAccessActions = (row: PublicPricingModel, inCard = false): ReactNode => (
    <div className="mpg-model-access">
      {!inCard && <Button variant="outline" size="sm" onClick={() => {
        void copyText(row.model_name).then((ok) => {
          addToast(ok ? t('已复制') : t('复制失败，请手动选择复制'), ok ? 'success' : 'error');
        });
      }}>{t('复制模型 ID')}</Button>}
      {!admin && <a className="btn btn-outline btn-sm" href={`/pricing?model=${encodeURIComponent(row.model_name)}`}>
        {t('模型定价链接')}
      </a>}
      {!admin && <a className="btn btn-outline btn-sm" href={`/logs?model=${encodeURIComponent(row.model_name)}`}>
        {t('查看我的用量')}
      </a>}
      {supportsChatTrial(row.model_name, row.capabilities) ? (
        <>
          <a className="btn btn-outline btn-sm" href={`/chat?try_model=${encodeURIComponent(row.model_name)}`}>
            {t('试用此模型')}
          </a>
          <a className="btn btn-outline btn-sm" href={`/keys?model=${encodeURIComponent(row.model_name)}`}>
            {t('查看调用示例')}
          </a>
        </>
      ) : (
        <a className="btn btn-outline btn-sm" href="/keys?tab=api">{t('查看适用的 API 接口')}</a>
      )}
    </div>
  );

  /** 展开详情内容（行内详情与卡片视图共用）：上下文 / 能力（本地化）/ 计价类型 / 官方价对照 / 悬空定价说明。 */
  const renderDetailContent = (row: PublicPricingModel): ReactNode => (
    <div className="mpg-detail">
      {/* 长名兜底：模型列 ellipsis 截断后，展开详情仍能看到完整模型名（title 之外的第二出口） */}
      <span className="mpg-detail-item mpg-detail-model">
        <span className="mpg-detail-label">{t('模型')}</span>：{row.model_name}
      </span>
      <span className="mpg-detail-item">
        <span className="mpg-detail-label">{t('上下文长度')}</span>：
        {row.context_length != null && Number.isFinite(row.context_length) ? (
          formatNumber(row.context_length, i18n.language)
        ) : (
          <span className="mpg-muted">—</span>
        )}
      </span>
      <span className="mpg-detail-item">
        <span className="mpg-detail-label">{t('模型能力')}</span>：
        {row.capabilities && row.capabilities.length > 0 ? (
          row.capabilities.map((cap) => (
            <Badge key={cap} tone="neutral" className="mpg-cap-badge">
              {capabilityLabel(cap, t)}
            </Badge>
          ))
        ) : (
          <span className="mpg-muted">—</span>
        )}
      </span>
      {!isUnpriced(row) && <span className="mpg-detail-item">
        <span className="mpg-detail-label">{t('计价类型')}</span>：
        {priceTypeOf(row.price_type) === 'token'
          ? t('按量')
          : priceTypeOf(row.price_type) === 'count'
            ? t('按次')
            : t('免费')}
      </span>}
      {renderOfficialDetail(row, fx, currency, groupRatio, i18n.language, t)}
      {!showAll && isCustomerVisible(row) && renderAccessActions(row)}
      {(row as PriceRow).catalog_only && (
        <span className="mpg-detail-item">
          <span className="mpg-detail-label">{t('仅定价目录')}</span>：
          {t('当前公开快照没有此名称，无法从这里确认渠道绑定或客户可用性。')}
        </span>
      )}
      {admin && showAll && (
        <Suspense fallback={null}>
          <SalesPricingRelationships model={salesByName.get(pricingNameKey(row.model_name))} />
        </Suspense>
      )}
    </div>
  );

  /** 展开详情行（表格内联）。 */
  const renderDetailRow = (row: PublicPricingModel, colSpan: number): ReactNode => (
    <tr className="mpg-detail-row">
      <td colSpan={colSpan}>
        {renderDetailContent(row)}
      </td>
    </tr>
  );

  const renderEditImpact = (row: PublicPricingModel) => {
    const draft = serializePriceEdit(editDraft, isUnpriced(row)).payload;
    const source = !catalogQuery.isFetching && catalogQuery.data?.truncated !== true
      ? salesByName.get(pricingNameKey(row.model_name)) : undefined;
    const priceType = (type: PriceType) =>
      type === 'free' ? t('免费') : type === 'count' ? t('按次计价') : t('按量计价');
    const amount = (value: number | null | undefined, perCall = false) => value == null
      ? '—'
      : `CNY ${formatPriceNumber(value)} / ${t(perCall ? '次' : '百万 Token')}`;
    function terms(price: Pick<PublicPricingModel, 'price_type' | 'input_price' | 'output_price' | 'cache_price' | 'count_price'>, unpriced: boolean) {
      if (unpriced) return [t('未定价')];
      const kind = priceTypeOf(price.price_type);
      const values = [priceType(kind)];
      if (kind === 'token') values.push(
        `${t('输入')} ${amount(price.input_price)}`,
        `${t('输出')} ${amount(price.output_price)}`,
        `${t('缓存')} ${amount(price.cache_price)}`,
      );
      if (kind === 'count') values.push(`${t('每次价格（元）')} ${amount(price.input_price, true)}`);
      if (kind !== 'free' && price.count_price != null) values.push(`${t('按次价')} ${amount(price.count_price, true)}`);
      return values;
    }
    const current = terms(row, isUnpriced(row));
    const next = draft && terms(draft, false);
    const ratio = draft?.price_type !== 'free' ? draft?.model_ratio : undefined;
    const validCounts = source?.coverage === 'saved_declared_channels_only' &&
      [source.channel_count, source.upstream_model_count].every(n => Number.isSafeInteger(n) && n >= 0);
    return (
      <section className="mpg-edit-impact" aria-label={t('保存前核对售价')}>
        <h3>{t('保存前核对售价')}</h3>
        <p>{`${t('对外模型 ID')}：${row.model_name}`}</p>
        <p>{t('同一对外模型名共用该售价，不会修改上游采购价。')}</p>
        {validCounts ? <><p>{t('已保存关联：{{channels}} 个渠道、{{models}} 个上游模型（不是实时路由）。', {
          channels: source.channel_count, models: source.upstream_model_count,
        })}</p><p>{t('未核实受影响的用户组。')}</p></> : (
          <p>{t('未核实渠道与用户组范围。')} {!showAll && t('打开「显示未定价 / 已下架」可核对已保存的渠道关联。')}</p>
        )}
        <p>{t('这里只比较基础售价，不包含用户组倍率或官方参考价。')}</p>
        {!next ? <p>{t('填写有效价格后可预览。')}</p> : (
          <>
            <dl>
              <div><dt>{t('旧值')}</dt><dd>{current.join(' · ')}</dd></div>
              <div><dt>{t('新值')}</dt><dd>{next.join(' · ')}</dd></div>
            </dl>
            {JSON.stringify(current) === JSON.stringify(next) && <p>{t('暂无基础售价变更。')}</p>}
            {ratio !== undefined && ratio !== editingRatioBaseline.current && (
              <p>{t('模型倍率（缺省 1.0）')}：{editingRatioBaseline.current === undefined ? t('未覆盖') : `×${formatPriceNumber(editingRatioBaseline.current)}`} → ×{formatPriceNumber(ratio)}</p>
            )}
            {draft?.listed && <p>{t('保存后将同时上架此模型。')}</p>}
          </>
        )}
        <p>{t('保存成功后立即生效，不改写历史扣费。')}</p>
      </section>
    );
  };

  /** 行内编辑表单内容（表格行与卡片视图共用）：计价方式 / 价格 / 按次价 / 倍率 / 官方价 + 操作按钮。 */
  const renderEditForm = (row: PublicPricingModel): ReactNode => (
        <div className="mpg-edit-form">
          <div className="mpg-edit-field">
            <label htmlFor={`mpg-type-${row.model_name}`}>{t('计价方式')}</label>
            <select
              id={`mpg-type-${row.model_name}`}
              className="form-input"
              value={editType}
              onChange={(e) => updateDraft('editType', e.target.value as PriceType)}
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
                onChange={(e) => updateDraft('editInput', e.target.value)}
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
                  onChange={(e) => updateDraft('editOutput', e.target.value)}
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
                  onChange={(e) => updateDraft('editCache', e.target.value)}
                />
              </div>
              {/* 官方基准价（PP-04）：参考价，仅展示折扣；留空 = 显式 null（未登记）。 */}
              <div className="mpg-edit-field">
                <label htmlFor={`mpg-official-input-${row.model_name}`}>
                  {t('官方输入价（元 / 百万 Token，可空）')}
                </label>
                <input
                  id={`mpg-official-input-${row.model_name}`}
                  className="form-input"
                  type="number"
                  min="0"
                  step="any"
                  value={editOfficialInput}
                  placeholder={t('未登记')}
                  onChange={(e) => updateDraft('editOfficialInput', e.target.value)}
                />
              </div>
              <div className="mpg-edit-field">
                <label htmlFor={`mpg-official-output-${row.model_name}`}>
                  {t('官方输出价（元 / 百万 Token，可空）')}
                </label>
                <input
                  id={`mpg-official-output-${row.model_name}`}
                  className="form-input"
                  type="number"
                  min="0"
                  step="any"
                  value={editOfficialOutput}
                  placeholder={t('未登记')}
                  onChange={(e) => updateDraft('editOfficialOutput', e.target.value)}
                />
              </div>
              <div className="mpg-edit-field">
                <label htmlFor={`mpg-official-cache-${row.model_name}`}>
                  {t('官方缓存价（元 / 百万 Token，可空）')}
                </label>
                <input
                  id={`mpg-official-cache-${row.model_name}`}
                  className="form-input"
                  type="number"
                  min="0"
                  step="any"
                  value={editOfficialCache}
                  placeholder={t('未登记')}
                  onChange={(e) => updateDraft('editOfficialCache', e.target.value)}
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
                onChange={(e) => updateDraft('editCountPrice', e.target.value)}
              />
            </div>
          )}
          {editType !== 'free' && (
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
                onChange={(e) => updateDraft('editRatio', e.target.value)}
              />
              <small className="form-hint">{t('×1 不变，留空不修改。')}</small>
            </div>
          )}
          {renderEditImpact(row)}
          <div className="mpg-edit-actions">
            <Button
              size="sm"
              variant="primary"
              onClick={() => void saveEdit(row)}
              disabled={savingModel === row.model_name || priceWriteBlocked(row.model_name)}
            >
              {savingModel === row.model_name ? t('保存中...') : t('保存')}
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={() => requestSetFree(row)}
              disabled={savingModel === row.model_name || priceWriteBlocked(row.model_name)}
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
  );

  /** 行内编辑行（表格内联）。 */
  const renderEditRow = (row: PublicPricingModel, colSpan: number): ReactNode => (
    <tr className="mpg-edit-row">
      <td colSpan={colSpan}>
        {renderEditForm(row)}
      </td>
    </tr>
  );

  const symbol = currencySymbol(currency);
  const unitLabel = t('百万 Token');
  /** 表头动态单位：按量价（¥/百万 Token）、按次价（¥/次）—— 货币/单位切换即更新。 */
  const volumeUnit = `${symbol} / ${unitLabel}`;
  const countUnit = `${symbol} / ${t('次')}`;
  const volumeHeader = `${t('按量价')}（${symbol}/${unitLabel}）`;
  const countHeader = `${t('按次价')}（${symbol}/${t('次')}）`;
  const priceHeader = (name: string, units: string, accessible: string, title: string) => (
    <th className="ta-right mpg-price-heading" title={title} aria-label={accessible}>
      <span>{name}</span>
      <small className="mpg-price-unit">{units}</small>
    </th>
  );
  const sortValue =
    effectiveSort.key === 'model'
      ? (effectiveSort.dir === 'desc' ? 'model-desc' : 'model')
      : isPriceSortKey(effectiveSort.key)
        ? `${effectiveSort.key}-${effectiveSort.dir}`
        : effectiveSort.key;

  const defaultSortValue = hasRecommended ? 'recommended' : priceSortDisabled ? 'model' : 'input-asc';
  const hasCustomSort = sortValue !== defaultSortValue;
  const advancedCount =
    Number(cacheFilter !== 'all') + Number(hasCustomSort) + Number(Boolean(capability))
    + Number(minContext > 0) + Number(contextFilter !== 'all') + Number(Boolean(vendorFilter))
    + Number(Boolean(tagFilter)) + Number(Boolean(endpointFilter));
  const canReset = Boolean(query.trim() || priceType !== 'all' || priceState !== 'all' || savedSourceFilter !== 'all' || advancedCount > 0);
  const updateSearch = (value: string) => {
    setExactModel('');
    setQuery(value);
  };
  /** 视图切换：写标签页会话键 mpg:view（不改 mpg:display 的币种/单位 JSON 形状）。 */
  const switchView = (next: ModelSquareView): void => {
    setViewMode(next);
    persistView(next);
  };
  const currencyPicker = (
    <label className="mpg-picker">
      <span>{t('币种')}</span>
      <select
        className="form-input mpg-mini-select mpg-currency"
        value={currency}
        onChange={(e) => { if (isDisplayCurrency(e.target.value)) setCurrency(e.target.value); }}
        aria-label={t('货币')}
      >
        {DISPLAY_CURRENCIES.map((code) => <option key={code} value={code}>{code}</option>)}
      </select>
    </label>
  );
  const refreshing = isFetching || (admin && showAll && catalogQuery.isFetching);
  const refreshButton = (
    <Button className="mpg-refresh" variant="outline" size="sm"
      aria-label={refreshing ? t('加载中...') : t('刷新')}
      onClick={() => {
        void refetch();
        if (admin && showAll) {
          void catalogQuery.refetch();
          void conflictsQuery.refetch();
        }
      }} disabled={refreshing}>
      <RefreshCw size={14} aria-hidden="true" />
      <span>{refreshing ? t('加载中...') : t('刷新')}</span>
    </Button>
  );

  /** 卡片视图性能汇总（仅在卡片视图启用；旧后端 404/失败 → 无数据，不报错、不伪造）。 */
  const perfSummaryQuery = useQuery({
    queryKey: ['pricing', 'perf-summary', 24],
    queryFn: async () => {
      const response = await api.getModelPerfSummary(24);
      if (!response.success || !response.data || !Array.isArray(response.data.models)) {
        throw new Error('Invalid perf summary');
      }
      return response.data;
    },
    enabled: viewMode === 'card' && !comparing && models.length > 0,
    retry: false,
    staleTime: 60_000,
  });
  const perfByName = useMemo(() => {
    const map = new Map<string, ModelPerfSummaryRow>();
    if (viewMode === 'card' && !perfSummaryQuery.isError) {
      for (const item of perfSummaryQuery.data?.models ?? []) {
        if (item && typeof item.model_name === 'string') map.set(item.model_name, item);
      }
    }
    return map;
  }, [viewMode, perfSummaryQuery.isError, perfSummaryQuery.data]);

  /** 卡片性能徽标：只用真实统计；无数据时明示「暂无数据」。 */
  const renderPerfBadge = (name: string): ReactNode => {
    if (perfSummaryQuery.isLoading) {
      return <span className="mpg-perf-pill">{t('加载中...')}</span>;
    }
    const perf = perfByName.get(name);
    if (!perf) {
      return <span className="mpg-perf-pill" title={t('性能统计')}>{t('性能统计：暂无数据')}</span>;
    }
    const success = perf.success_rate;
    const tone = success == null ? '' : success >= 99 ? ' is-ok' : success >= 95 ? '' : ' is-warn';
    return (
      <>
        <span className={`mpg-perf-pill${tone}`}>
          {t('成功率 {{rate}}', { rate: success != null ? `${formatMetricValue(success, 1)}%` : '—' })}
        </span>
        <span className="mpg-perf-pill">
          {t('延迟 {{latency}}', {
            latency: perf.avg_latency_ms != null ? `${formatMetricValue(perf.avg_latency_ms, 0)} ms` : '—',
          })}
        </span>
        {perf.avg_tps != null && (
          <span className="mpg-perf-pill">{`${formatMetricValue(perf.avg_tps, 1)} tok/s`}</span>
        )}
        <span className="mpg-perf-pill">{t('请求 {{requests}}', { requests: formatMetricValue(perf.request_count, 0) })}</span>
      </>
    );
  };

  /** 详情抽屉当前行（优先当前结果；筛选变化后仍可从可见全集找到）。 */
  const drawerRow: PriceRow | null = drawerModel
    ? (filtered.find(row => row.model_name === drawerModel) as PriceRow | undefined)
      ?? (baseRows.find(row => row.model_name === drawerModel) as PriceRow | undefined)
      ?? null
    : null;

  /** 管理员排序设置可选的模型名集合（公开快照 + 悬空定价目录）。 */
  const squareOrderModels = useMemo(
    () => Array.from(new Set([...models.map(m => m.model_name), ...catalogOnlyRows.map(r => r.model_name)])).sort(),
    [models, catalogOnlyRows],
  );

  /** 卡片视图：单张卡片（复用表格同一套徽标 / 价格单元格 / 管理员操作）。 */
  const renderSquareCard = (row: PriceRow): ReactNode => {
    if (row.price_conflict) {
      return (
        <article key={row.model_name} className="mpg-card mpg-card-conflict">
          {renderConflictContent(row)}
        </article>
      );
    }
    const unpriced = isUnpriced(row);
    const pt = priceTypeOf(row.price_type);
    const kind = unpriced ? 'unpriced' : isFreeForBillingMode(row, billingMode) ? 'free' : pt;
    const isOpen = expanded === row.model_name;
    const canAccess = !showAll && isCustomerVisible(row);
    const capabilities = row.capabilities ?? [];
    const tags = Array.isArray(row.tags) ? row.tags.filter(tag => typeof tag === 'string' && tag) : [];
    const endpoints = Array.isArray(row.endpoints) ? row.endpoints.filter(path => typeof path === 'string' && path) : [];
    const metaChips: ReactNode[] = [];
    capabilities.forEach((cap) => metaChips.push(
      <button
        key={`cap-${cap}`}
        type="button"
        className="mpg-card-chip mpg-card-chip-btn"
        aria-pressed={capability === cap}
        onClick={() => setCapability(capability === cap ? '' : cap)}
      >
        <span>{capabilityLabel(cap, t)}</span>
      </button>,
    ));
    const limits: ReactNode[] = [];
    if (row.context_length != null && Number.isFinite(row.context_length) && row.context_length > 0) {
      limits.push(
        <span key="ctx" className="mpg-card-chip" title={t('上下文长度')}>
          {t('上下文 {{size}}', { size: formatNumber(row.context_length, i18n.language) })}
        </span>,
      );
    }
    if (row.max_output_tokens != null && Number.isFinite(row.max_output_tokens) && row.max_output_tokens > 0) {
      limits.push(
        <span key="maxout" className="mpg-card-chip" title={t('最大输出')}>
          {t('最大输出 {{size}}', { size: formatNumber(row.max_output_tokens, i18n.language) })}
        </span>,
      );
    }
    tags.filter(tag => !capabilities.includes(tag)).forEach((tag) => metaChips.push(
      <span key={`tag-${tag}`} className="mpg-card-chip">{tag}</span>,
    ));
    if (limits.length) metaChips.push(<span key="limits" className="mpg-card-limits">{limits}</span>);
    return (
      <ModelSquareCard
        key={row.model_name}
        modelName={row.model_name}
        onDetails={() => setDrawerModel(row.model_name)}
        volumeUnit={volumeUnit}
        countUnit={countUnit}
        selected={selected.has(row.model_name)}
        className={isDelisted(row) ? 'is-delisted' : ''}
        compare={compareBox(row.model_name)}
        headerExtra={(
          <button
            type="button"
            className="mpg-card-copy"
            aria-label={t('复制模型 ID')}
            title={t('复制模型 ID')}
            onClick={() => {
              void copyText(row.model_name).then((ok) => {
                addToast(ok ? t('已复制') : t('复制失败，请手动选择复制'), ok ? 'success' : 'error');
              });
            }}
          >
            <Copy size={14} aria-hidden="true" />
          </button>
        )}
        kind={kind}
        mode={billingMode}
        badges={(
          <>
            {kind === 'token' && <Badge tone="info">{t('按量')}</Badge>}
            {kind === 'count' && <Badge tone="warning">{t('按次')}</Badge>}
            {renderModelBadges(row, displayRowOf(row), t, billingMode, groupRatio, i18n.language)}
          </>
        )}
        vendor={typeof row.vendor === 'string' ? row.vendor : null}
        volumePrice={kind === 'token' && (
          <VolumePriceCell row={row} fx={fx} unit={unit} currency={currency}
            groupRatio={groupRatio} groupName={groupName} billingMode={billingMode} t={t} />
        )}
        countPrice={(kind === 'count' || (kind === 'token' && (billingMode === 'count' || countPriceOf(row) != null))) && (
          <CountPriceCell row={row} fx={fx} currency={currency}
            groupRatio={groupRatio} billingMode={billingMode} t={t} />
        )}
        meta={metaChips.length > 0 ? metaChips : undefined}
        perf={(isOpen || perfByName.has(row.model_name)) && renderPerfBadge(row.model_name)}
        footer={(
          <>
            <div className="mpg-card-links">
              <button type="button" aria-expanded={isOpen}
                aria-label={isOpen ? t('收起模型详情') : t('显示模型详情')}
                title={isOpen ? t('收起模型详情') : t('展开查看接口、性能与接入信息')}
                onClick={() => toggleDetail(row.model_name)}>
                {isOpen ? t('收起') : t('展开')}
                {isOpen ? <ChevronUp size={14} aria-hidden="true" /> : <ChevronDown size={14} aria-hidden="true" />}
              </button>
              {canAccess && (
                <button type="button" className="mpg-quote-action"
                  aria-label={t('试算 {{model}}', { model: row.model_name })}
                  onClick={() => setQuoteModel(row.model_name)}>{t('试算')}</button>
              )}
              <button type="button" className="mpg-card-details" aria-haspopup="dialog"
                onClick={() => setDrawerModel(row.model_name)}>
                {t('详情')}<ChevronRight size={14} aria-hidden="true" />
              </button>
            </div>
            {admin && (
              <div className="mpg-actions">
                <Button
                  size="sm"
                  variant={unpriced ? 'primary' : 'outline'}
                  onClick={() => startEdit(row)}
                  disabled={savingModel !== null || listingModel !== null || priceWriteBlocked(row.model_name)}
                >
                  {unpriced ? t('去配价') : t('编辑价格')}
                </Button>
                {row.catalog_only ? (
                  <Button
                    size="sm"
                    variant="danger"
                    onClick={() => setConfirmDeleteRow(row)}
                    disabled={savingModel !== null || listingModel !== null || priceWriteBlocked(row.model_name)}
                    title={t('删除后模型变为未定价，客户调用会被拒绝（403）')}
                  >
                    {t('删除定价')}
                  </Button>
                ) : (!unpriced && (
                  <Button
                    size="sm"
                    variant={isDelisted(row) ? 'primary' : 'outline'}
                    onClick={() => void toggleListing(row)}
                    disabled={savingModel !== null || listingModel !== null || priceWriteBlocked(row.model_name) || !hasListingPrices(row)}
                    title={isDelisted(row)
                      ? t('上架后模型重新出现在模型价格与客户清单、可被调用')
                      : t('下架后模型从模型价格与客户清单移除，客户调用会被拒绝（403）')}
                  >
                    {listingModel === row.model_name ? t('处理中...') : isDelisted(row) ? t('上架') : t('下架')}
                  </Button>
                ))}
              </div>
            )}
          </>
        )}
      >
        {isOpen && (
          <div className="mpg-card-detail">
            {endpoints.length > 0 && (
              <div className="mpg-card-endpoints">
                {endpoints.map(path => <code key={path}>{path}</code>)}
              </div>
            )}
            {canAccess ? (
              <>
                {renderOfficialDetail(row, fx, currency, groupRatio, i18n.language, t)}
                {renderAccessActions(row, true)}
              </>
            ) : renderDetailContent(row)}
          </div>
        )}
        {admin && editingModel === row.model_name && (
          <div className="mpg-card-edit">{renderEditForm(row)}</div>
        )}
      </ModelSquareCard>
    );
  };

  return (
    <div className="mpg-page">
      <div className="mpg-heading">
        <PageHeader title={t('模型价格')} hidden={embedded} subtitle={t('搜索和对比模型价格')} />
        {data && (
          <div className="mpg-billing" role="status">
            <details>
              <summary>
                {!showAll && <strong className="mpg-account-price">{t('你的账户价')}</strong>}
                <span className="mpg-billing-tag">{billingMode === 'count' ? t('按次计费') : t('按量计费')}</span>
                {groupRatio !== 1 && <span>{t('本组倍率')} ×{formatPriceNumber(groupRatio)}</span>}
                <span className="mpg-billing-more">{t('计费说明')}<ChevronDown size={14} aria-hidden="true" /></span>
              </summary>
              <div className="mpg-billing-info">
                <span>{t('展示币种：{{currency}}', { currency })}</span>
                <span>{billingMode === 'count'
                  ? t('按每次价扣费。未定每次价时，按固定额度扣费。')
                  : t('按量模型按 Token 扣费，按次模型按每次价扣费。')}</span>
                {groupRatio !== 1 && (
                  <div className="mpg-hints">
                    <p className="mpg-hint">
                      {groupName
                        ? t('下表已显示实付价。用户组「{{group}}」倍率 ×{{ratio}}。实付价 = 基准价 × 模型倍率 × 本组倍率。', {
                            group: groupName,
                            ratio: formatPriceNumber(groupRatio),
                          })
                        : t('下表已显示实付价。用户组倍率 ×{{ratio}}。实付价 = 基准价 × 模型倍率 × 本组倍率。', {
                            ratio: formatPriceNumber(groupRatio),
                          })}
                    </p>
                  </div>
                )}
                {groupRatio === 1 && hasModelRatio && (
                  <div className="mpg-hints">
                    <p className="mpg-hint">
                      {t('部分模型设有模型倍率。下表已显示实付价：基准价 × 模型倍率 × 本组倍率。')}
                    </p>
                  </div>
                )}
              </div>
            </details>
          </div>
        )}
        {refreshButton}
      </div>

      {isError && (
        <div className="error-message mpg-error" role="alert">
          <span className="mpg-error-text">
            {t(data ? '价格刷新失败，当前显示上次加载的价格。请重试。' : '价格加载失败，请稍后重试')}
          </span>
          <Button
            variant="outline"
            size="sm"
            onClick={() => void refetch()}
            disabled={isFetching}
            style={{ gap: 6, flexShrink: 0 }}
          >
            <RefreshCw size={13} />
            {t('重试')}
          </Button>
        </div>
      )}

      {/* USD 视图汇率风险提示（PP-10）：fx=1 时 USD 数值与 CNY 相同，只换符号。 */}
      {currency === 'USD' && fxIsOne && (
        <div className="mpg-hints mpg-hints-warn" role="status">
          <p className="mpg-hint">
            {cnyConfigured === false
              ? t('汇率尚未配置（USD 与 CNY 为 1:1）。美元数值仅作参考。')
              : t('当前汇率为 1:1（1 USD = 1 CNY）。')}
          </p>
        </div>
      )}
      {currency === 'USD' && !fxIsOne && cnyConfigured === false && (
        <div className="mpg-hints">
          <p className="mpg-hint">
            {t('美元按默认汇率 ¥{{rate}} / $ 换算，仅作参考。', {
              rate: formatPriceNumber(fx),
            })}
          </p>
        </div>
      )}

      <div className="mpg-panel" data-comparing={comparing} data-gallery={viewMode === 'card' && !comparing}>
        {picked.length > 0 && (
          <div className="mpg-comparison">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              aria-pressed={comparing}
              onClick={() => setCompareOnly(!comparing)}
            >
              {comparing ? t('返回列表') : t('对比已选')} · {picked.length}
            </button>
            <button type="button" className="btn btn-outline btn-sm" onClick={() => {
              setCompareOnly(false);
              setSelected(new Set());
            }}>{t('清空选择')}</button>
            {canQuoteComparison && (
              <Button size="sm" variant="outline" onClick={() => setQuoteComparison(comparisonKey)}>
                {t('对比试算')}
              </Button>
            )}
            {canSelectQuoteComparison && !canQuoteComparison && (
              <span className="mpg-compare-hint">{t('无法确认此场景的账户报价，不显示金额。')}</span>
            )}
            {!admin && comparing && picked.length > 3 && (
              <span className="mpg-compare-hint">{t('对比试算最多支持 3 个模型。')}</span>
            )}
            {comparing && visiblePriceTypes.size > 1 && (
              <span className="mpg-compare-hint">{t('按量价和按次价单位不同，请在同一列内对比。')}</span>
            )}
          </div>
        )}
        {comparing && <div className="mpg-compare-display">{currencyPicker}</div>}
        <div hidden={comparing}>
          <div className="mpg-toolbar">
            <div className="mpg-search">
              <Search size={17} className="models-search-icon" aria-hidden="true" />
              <input
                className="form-input"
                ref={searchRef}
                placeholder={t('搜索模型')}
                value={query}
                onChange={(e) => updateSearch(e.target.value)}
                aria-label={t('搜索模型')}
              />
              {query && (
                <button
                  type="button"
                  className="mpg-clear-search"
                  aria-label={t('清除搜索')}
                  onClick={() => { updateSearch(''); searchRef.current?.focus(); }}
                >
                  <X size={15} aria-hidden="true" />
                </button>
              )}
            </div>
            <div className="mpg-pickers">
              {currencyPicker}
              <label className="mpg-picker">
                <span>{t('排序')}</span>
                <select
                  className="form-input mpg-mini-select mpg-sort"
                  value={sortValue}
                  onChange={(e) => changeSort(e.target.value)}
                  aria-label={t('排序')}
                  title={
                    priceSortDisabled
                      ? t('输入价和输出价排序仅用于同一计价类型的按量模型')
                      : undefined
                  }
                >
                  {hasRecommended && <option value="recommended">{t('推荐排序')}</option>}
                  {hasRequestsRank && <option value="requests">{t('请求最多')}</option>}
                  {hasTokensRank && <option value="tokens">{t('Token 最多')}</option>}
                  <option value="model">{t('模型名升序')}</option>
                  <option value="model-desc">{t('模型名降序')}</option>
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
              </label>
            </div>
            <div className="mpg-view-switch" role="group" aria-label={t('视图')}>
              <button
                type="button"
                className={`mpg-seg-btn${viewMode === 'card' ? ' active' : ''}`}
                aria-pressed={viewMode === 'card'}
                aria-label={t('模型价格')} title={t('卡片视图')}
                onClick={() => switchView('card')}
              >
                <LayoutGrid size={18} aria-hidden="true" />
              </button>
              <button
                type="button"
                className={`mpg-seg-btn${viewMode === 'table' ? ' active' : ''}`}
                aria-pressed={viewMode === 'table'}
                aria-label={t('模型列表')} title={t('列表视图')}
                onClick={() => switchView('table')}
              >
                <List size={18} aria-hidden="true" />
              </button>
            </div>
            <button
              type="button"
              ref={filterToggleRef}
              className="filter-disclosure-toggle btn btn-outline btn-sm mpg-filter-toggle"
              aria-label={t('筛选')}
              aria-expanded={filtersOpen}
              aria-describedby={advancedCount > 0 ? 'mpg-filter-count' : undefined}
              aria-controls="mpg-filter-panel"
              onClick={() => setFiltersOpen((open) => !open)}
            >
              <SlidersHorizontal size={15} aria-hidden="true" />
              {t('筛选')}
              {advancedCount > 0 && (
                <span id="mpg-filter-count" className="filter-disclosure-count" aria-live="polite">{advancedCount}</span>
              )}
              <ChevronDown size={14} className="filter-disclosure-chevron" aria-hidden="true" />
            </button>
            {advancedCount > 0 && (
              <button
                type="button"
                className="filter-disclosure-reset btn btn-sm"
                onClick={() => { resetAdvancedFilters(); filterToggleRef.current?.focus(); }}
              >
                <RotateCcw size={14} aria-hidden="true" />
                {t('重置高级筛选')}
              </button>
            )}
            {admin && (
              <button
                type="button"
                className="btn btn-outline btn-sm mpg-square-order-btn"
                onClick={() => setSquareModalOpen(true)}
              >
                <ArrowUpDown size={14} aria-hidden="true" />
                {t('模型价格排序')}
              </button>
            )}
          </div>
        </div>
        <div className="mpg-layout">
          <aside
            id="mpg-filter-panel"
            className="mpg-sidebar"
            aria-label={t('筛选条件')}
            hidden={!filtersOpen}
          >
            <div className="mpg-sidebar-head">
              <strong>{t('筛选条件')}</strong>
              {advancedCount > 0 && (
                <span className="mpg-sidebar-count">{t('已启用 {{n}} 项', { n: advancedCount })}</span>
              )}
            </div>
            <div className="mpg-facet">
              <span className="mpg-facet-title">{t('缓存价')}</span>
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
                <button type="button" aria-pressed={cacheFilter === 'missing'}
                  className={`mpg-seg-btn${cacheFilter === 'missing' ? ' active' : ''}`}
                  onClick={() => setCacheFilter('missing')}>
                  {t('未配置缓存价')}
                </button>
              </div>
            </div>
            {(minContext > 0 || baseRows.some(row => (row.context_length ?? 0) >= 8192)) && (
              <label className="mpg-facet">
                <span className="mpg-facet-title">{t('最小上下文长度')}</span>
                <select className="form-input mpg-mini-select" aria-label={t('最小上下文长度')}
                  value={minContext} onChange={e => setMinContext(Number(e.target.value))}>
                  <option value={0}>{t('不限上下文')}</option>
                  {[8192, 32768, 65536, 131072, 1000000].map(n =>
                    <option key={n} value={n}>≥ {formatNumber(n, i18n.language)} tokens</option>)}
                </select>
              </label>
            )}
            {(capabilityOptions.length > 0 || capability) && (
              <label className="mpg-facet">
                <span className="mpg-facet-title">{t('能力筛选')}</span>
                <select className="form-input mpg-mini-select"
                  aria-label={t('模型能力')} value={capability} onChange={(e) => setCapability(e.target.value)}>
                  <option value="">{t('全部能力')}</option>
                  {capabilityOptions.map((key) => <option key={key} value={key}>{capabilityLabel(key, t)}</option>)}
                </select>
              </label>
            )}
            {contextOptions.length > 0 && (
              <label className="mpg-facet">
                <span className="mpg-facet-title">{t('上下文')}</span>
                <select className="form-input mpg-mini-select"
                  aria-label={t('上下文长度筛选')} value={contextFilter}
                  onChange={(e) => setContextFilter(e.target.value as ContextBucket)}>
                  <option value="all">{t('全部')}</option>
                  {contextOptions.map((bucket) => (
                    <option key={bucket} value={bucket}>{t(CONTEXT_BUCKET_LABELS[bucket])}</option>
                  ))}
                </select>
              </label>
            )}
            {vendorOptions.length > 0 && (
              <label className="mpg-facet">
                <span className="mpg-facet-title">{t('模型厂商')}</span>
                <select className="form-input mpg-mini-select"
                  aria-label={t('厂商筛选')} value={vendorFilter}
                  onChange={(e) => setVendorFilter(e.target.value)}>
                  <option value="">{t('全部厂商')}</option>
                  {vendorOptions.map((vendor) => <option key={vendor} value={vendor}>{vendor}</option>)}
                </select>
              </label>
            )}
            {tagOptions.length > 0 && (
              <label className="mpg-facet">
                <span className="mpg-facet-title">{t('标签')}</span>
                <select className="form-input mpg-mini-select"
                  aria-label={t('标签筛选')} value={tagFilter}
                  onChange={(e) => setTagFilter(e.target.value)}>
                  <option value="">{t('全部标签')}</option>
                  {tagOptions.map((tag) => <option key={tag} value={tag}>{tag}</option>)}
                </select>
              </label>
            )}
            {endpointOptions.length > 0 && (
              <label className="mpg-facet">
                <span className="mpg-facet-title">{t('接入端点')}</span>
                <select className="form-input mpg-mini-select"
                  aria-label={t('端点筛选')} value={endpointFilter}
                  onChange={(e) => setEndpointFilter(e.target.value)}>
                  <option value="">{t('全部端点')}</option>
                  {endpointOptions.map((path) => <option key={path} value={path}>{path}</option>)}
                </select>
              </label>
            )}
          </aside>
          <div className="mpg-content">
        {data && (
          <div className="mpg-viewbar">
            {!comparing && (
              <div className="mpg-quick" role="group" aria-label={t('计价类型')}>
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
            )}
            <span className="mpg-count" aria-live="polite">{countText}</span>
            {!comparing && !isEmpty && canReset && (
              <button type="button" className="mpg-reset" onClick={resetFilters}>
                {t('清除搜索与筛选')}
              </button>
            )}
            {admin && (
              <span className="mpg-view-toggle">
                <Switch
                  checked={showAll}
                  onChange={(next) => { setPriceState('all'); setSavedSourceFilter('all'); setShowAll(next); }}
                  ariaLabel={t('显示未定价 / 已下架')}
                  title={t('显示未定价 / 已下架')}
                />
                <span>{t('显示未定价 / 已下架')}</span>
              </span>
            )}
          </div>
        )}

        {admin && showAll && !comparing && (
          <div className="mpg-status-area">
            <div className="mpg-status" role="group" aria-label={t('价格状态')}>
              {PRICE_STATES.map(([value, label]) => (
                <button type="button" key={value} aria-pressed={priceState === value}
                  onClick={() => setPriceState(value)}>
                  {t(label)}
                  <span>{(value === 'catalog' || value === 'all' || value === 'conflict') && partialCatalog
                    ? '—' : stateCounts[value]}</span>
                </button>
              ))}
            </div>
            {catalogQuery.isError && (
              <div role="alert" className="mpg-error">
                {t('定价目录加载失败，部分模型可能未显示。')}
                <Button size="sm" variant="outline" disabled={catalogQuery.isFetching}
                  onClick={() => void catalogQuery.refetch()}>{t('重试')}</Button>
              </div>
            )}
            {conflictBreakdown && (
              <div className="mpg-conflict-summary" role="status">
                <strong>{t('冲突核对')}</strong>
                <span>{t('可见字段一致 {{count}} 条', { count: conflictBreakdown.same })}</span>
                <span>{t('存在差异 {{count}} 条', { count: conflictBreakdown.different })}</span>
                {conflictBreakdown.unknown > 0 && <span>{t('待核对 {{count}} 条', { count: conflictBreakdown.unknown })}</span>}
              </div>
            )}
            <label className="mpg-source-select">
              <span>{t('已保存渠道')}</span>
              <select className="form-input mpg-mini-select" value={savedSourceFilter}
                onChange={(event) => {
                  const next = SAVED_SOURCE_FILTERS.find(([key]) => key === event.currentTarget.value);
                  if (next) setSavedSourceFilter(next[0]);
                }}>
                {SAVED_SOURCE_FILTERS.map(([value, label]) => <option value={value} key={value}>{t(label)}</option>)}
              </select>
            </label>
            <p className="mpg-listing-hint">{t('「上架」即在模型价格展示；「下架」即从模型价格隐藏，客户调用会被拒绝（403）。')}</p>
          </div>
        )}

        {admin && <div className="mpg-listing-toolbar">
          {paginated && totalPages > 1 && batchRecords.length > 0 && (
            <p className="form-hint">{t('批量操作包含所有分页中符合筛选条件的可操作模型')}</p>
          )}
          <PricingListingBatch records={batchRecords}
            visible={showAll && !comparing && catalogQuery.data?.listing_cas_version === 1}
            disabled={!batchListingReady || batchBlockedByEdit}
            onCompleted={refreshBatchPrices} />
          <PricingValueBatch records={batchRecords} ratios={rawRatios}
            baseVisible={baseBatchVisible} ratioVisible={ratioBatchVisible}
            disabled={!batchCatalogReady || batchBlockedByEdit}
            onCompleted={refreshBatchPrices} />
        </div>}

        {admin && showAll && conflictOutcome && (
          <section className="mpg-conflict-outcome" role="region" aria-label={t('冲突处理结果')}>
            {conflictOutcome.kind === 'resolve' ? (
              <>
                <div className="mpg-conflict-outcome-head">
                  <strong>{t('冲突已处理')}</strong>
                  <Button size="sm" variant="outline" disabled={rollingBackConflict || resolvingConflict}
                    onClick={() => void rollbackLastConflict()}>
                    {rollingBackConflict ? t('处理中...') : t('回退此变更')}
                  </Button>
                  <Button size="sm" variant="outline" disabled={rollingBackConflict || resolvingConflict}
                    onClick={() => setConflictOutcome(null)}>
                    {t('关闭')}
                  </Button>
                </div>
                <p>{t('模型')}：{conflictOutcome.model}</p>
                <dl>
                  <ConflictOutcomeValue label={t('保留记录')} value={conflictOutcome.result.kept} />
                  <ConflictOutcomeValue label={t('保存前')} value={conflictOutcome.result.before} />
                  <ConflictOutcomeValue label={t('保存后')} value={conflictOutcome.result.after} />
                  <ConflictOutcomeValue label={t('移除记录')} value={conflictOutcome.result.removed} />
                </dl>
                <p>{t('审计编号')}：<code>{conflictOutcome.result.audit_id}</code></p>
              </>
            ) : (
              <>
                <div className="mpg-conflict-outcome-head">
                  <strong>{t('回退完成')}</strong>
                  <Button size="sm" variant="outline"
                    onClick={() => setConflictOutcome(null)}>
                    {t('关闭')}
                  </Button>
                </div>
                <p>{t('模型')}：{conflictOutcome.model}</p>
                <dl>
                  <ConflictOutcomeValue label={t('保存前')} value={conflictOutcome.result.before} />
                  <ConflictOutcomeValue label={t('保存后')} value={conflictOutcome.result.after} />
                  <ConflictOutcomeValue label={t('恢复记录')} value={conflictOutcome.result.restored} />
                </dl>
                <p>{t('审计编号')}：<code>{conflictOutcome.result.audit_id}</code></p>
              </>
            )}
          </section>
        )}

        <div ref={resultStart} />
        {isLoading && !data || (admin && showAll && (priceState === 'catalog' || savedSourceFilter !== 'all' || Boolean(exactModel) || baseRowsEmpty) && !comparing && catalogQuery.isPending) ? (
          <div className="mpg-skeleton">
            <SkeletonTable columns={admin ? (showAll ? 5 : 4) : 3} rows={6} />
          </div>
        ) : !data ? null : isEmpty ? (
          <EmptyState
            message={emptyMessage}
            icon={<Coins size={32} strokeWidth={1.6} aria-hidden="true" />}
            action={emptyAction}
          />
        ) : viewMode === 'card' && !comparing ? (
          <div className="mpg-card-grid">{pageRows.map(renderSquareCard)}</div>
        ) : admin && showAll ? (
          <div className="mpg-table-wrap table-wrapper" ref={rowWindow.scrollRef}>
            <table className="mpg-table mpg-table-wide">
              <colgroup>
                {/* 模型列百分比只作为宽屏占比；表级 min-width（.mpg-table-wide）
                    保证窄容器下模型列不被定宽价格列吃到 0 —— 窄屏改为容器内横滚。 */}
                <col style={{ width: '24%' }} />
                <col style={{ width: 92 }} />
                <col style={{ width: 250 }} />
                <col style={{ width: 132 }} />
                <col style={{ width: 200 }} />
              </colgroup>
              <thead>
                <tr>
                  <th>{t('模型')}</th>
                  <th>{t('计价类型')}</th>
                  {priceHeader(t('按量价'), volumeUnit, volumeHeader, t('输入 / 输出 / 缓存价；按当前货币与单位换算'))}
                  {priceHeader(t('按次价'), countUnit, countHeader, t('每次调用的价格；按不同套餐分别标注'))}
                  <th className="ta-right">{t('操作')}</th>
                </tr>
              </thead>
              <tbody>
                {placeholderRow('top', rowWindow.padTop)}
                {renderedRows.map((row, offset) => {
                  if (row.price_conflict) return renderConflictRow(row, 5);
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
                        ref={rowMeasureRef(offset)}
                        className={[
                          isOpen ? 'mpg-row-open' : '',
                          isDelisted(row) ? 'mpg-row-delisted' : '',
                        ]
                          .filter(Boolean)
                          .join(' ')}
                      >
                        <td data-col={t('模型')}>
                          {renderModelCell(
                            row,
                            isOpen,
                            () => toggleDetail(row.model_name),
                            compareBox(row.model_name),
                            t,
                            billingMode,
                            groupRatio,
                            i18n.language,
                            displayRowOf(row),
                          )}
                          {renderMobileCapabilities(row)}
                          <button
                            type="button"
                            className="mpg-detail-trigger"
                            aria-label={t('查看 {{model}} 详情', { model: row.model_name })}
                            title={t('查看详情')}
                            onClick={() => setDrawerModel(row.model_name)}
                          >
                            <Info size={14} aria-hidden="true" />
                            {t('详情')}
                          </button>
                          {renderSavedSourceStatus(row)}
                        </td>
                        <td data-col={t('计价类型')}>
                          <Badge tone={typeTone}>{typeLabel}</Badge>
                        </td>
                        <td className="ta-right" data-col={volumeHeader}>
                          <VolumePriceCell row={row} fx={fx} unit={unit} currency={currency}
                            groupRatio={groupRatio} groupName={groupName} billingMode={billingMode} t={t} />
                        </td>
                        <td className="ta-right" data-col={countHeader}>
                          <CountPriceCell row={row} fx={fx} currency={currency}
                            groupRatio={groupRatio} billingMode={billingMode} t={t} />
                        </td>
                        <td className="ta-right mpg-actions-cell" data-col={t('操作')}>
                          <div className="mpg-actions">
                            <Button
                              size="sm"
                              variant={unpriced ? 'primary' : 'outline'}
                              onClick={() => startEdit(row)}
                              disabled={savingModel !== null || listingModel !== null || priceWriteBlocked(row.model_name)}
                            >
                              {unpriced ? t('去配价') : t('编辑价格')}
                            </Button>
                            {(row as PriceRow).catalog_only ? (
                              <Button
                                size="sm"
                                variant="danger"
                                onClick={() => setConfirmDeleteRow(row)}
                                disabled={savingModel !== null || listingModel !== null || priceWriteBlocked(row.model_name)}
                                title={t('删除后模型变为未定价，客户调用会被拒绝（403）')}
                              >
                                {t('删除定价')}
                              </Button>
                            ) : (
                              !unpriced && (
                                <Button
                                  size="sm"
                                  variant={isDelisted(row) ? 'primary' : 'outline'}
                                  onClick={() => void toggleListing(row)}
                                  disabled={savingModel !== null || listingModel !== null || priceWriteBlocked(row.model_name) || !hasListingPrices(row)}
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
                              )
                            )}
                          </div>
                        </td>
                      </tr>
                      {isOpen && renderDetailRow(row, 5)}
                      {editingModel === row.model_name && renderEditRow(row, 5)}
                    </Fragment>
                  );
                })}
                {placeholderRow('bottom', rowWindow.padBottom)}
              </tbody>
            </table>
          </div>
        ) : (
          /* 客户视图：模型 | 按量价（输入/输出/缓存）| 按次价。
             管理员在客户视图也保留行内「编辑价格」（PP-07：改在售模型价格不必先开
             「显示未定价 / 已下架」开关），因此多一列「操作」。 */
          <div className="mpg-table-wrap table-wrapper" ref={rowWindow.scrollRef}>
            <table className={`mpg-table mpg-table-simple${admin ? ' mpg-table-4col' : ''}`}>
              <colgroup>
                {/* 模型列留出稳定上限（1440 桌面约 340/328px）；min-width 见 CSS，
                    窄容器横滚而不是把模型列压到放不下名称/徽标。 */}
                <col style={{ width: admin ? '27%' : '28%' }} />
                <col style={{ width: 250 }} />
                <col style={{ width: 132 }} />
                {admin && <col style={{ width: 120 }} />}
              </colgroup>
              <thead>
                <tr>
                  <th>{t('模型')}</th>
                  {priceHeader(t('按量价'), volumeUnit, volumeHeader, t('输入 / 输出 / 缓存价；按当前货币与单位换算'))}
                  {priceHeader(t('按次价'), countUnit, countHeader, t('每次调用的价格；按不同套餐分别标注'))}
                  {admin && <th className="ta-right">{t('操作')}</th>}
                </tr>
              </thead>
              <tbody>
                {placeholderRow('top', rowWindow.padTop)}
                {renderedRows.map((row, offset) => {
                  const isOpen = expanded === row.model_name;
                  const cols = admin ? 4 : 3;
                  if (row.price_conflict) return renderConflictRow(row, cols);
                  // In narrow customer cards, omit empty tariff blocks, never an
                  // applicable price or the per-call plan's fixed-quota fallback.
                  const kind = priceTypeOf(row.price_type);
                  const compact = !admin && !isUnpriced(row);
                  const volumePlaceholder = compact && kind === 'count' && !isFreeModel(row);
                  const countPlaceholder = compact && (kind === 'free' ||
                    (billingMode === 'token' && kind === 'token' && countPriceOf(row) == null));
                  return (
                    <Fragment key={row.model_name}>
                      <tr
                        ref={rowMeasureRef(offset)}
                        className={[
                          isOpen ? 'mpg-row-open' : '',
                          isDelisted(row) ? 'mpg-row-delisted' : '',
                        ]
                          .filter(Boolean)
                          .join(' ')}
                      >
                        <td data-col={t('模型')}>
                          {renderModelCell(
                            row,
                            isOpen,
                            () => toggleDetail(row.model_name),
                            compareBox(row.model_name),
                            t,
                            billingMode,
                            groupRatio,
                            i18n.language,
                            displayRowOf(row),
                          )}
                          {renderMobileCapabilities(row)}
                          <button
                            type="button"
                            className="mpg-detail-trigger"
                            aria-label={t('查看 {{model}} 详情', { model: row.model_name })}
                            title={t('查看详情')}
                            onClick={() => setDrawerModel(row.model_name)}
                          >
                            <Info size={14} aria-hidden="true" />
                            {t('详情')}
                          </button>
                          <Button className="mpg-quote-action" size="sm" variant="outline"
                            aria-label={t('试算 {{model}}', { model: row.model_name })}
                            onClick={() => setQuoteModel(row.model_name)}>{t('试算')}</Button>
                        </td>
                        <td className={volumePlaceholder ? 'ta-right mpg-price-placeholder' : 'ta-right'} data-col={volumeHeader}>
                          <VolumePriceCell row={row} fx={fx} unit={unit} currency={currency}
                            groupRatio={groupRatio} groupName={groupName} billingMode={billingMode} t={t} />
                        </td>
                        <td className={countPlaceholder ? 'ta-right mpg-price-placeholder' : 'ta-right'} data-col={countHeader}>
                          <CountPriceCell row={row} fx={fx} currency={currency}
                            groupRatio={groupRatio} billingMode={billingMode} t={t} />
                        </td>
                        {admin && (
                          <td className="ta-right mpg-actions-cell" data-col={t('操作')}>
                            <div className="mpg-actions">
                              <Button
                                size="sm"
                                variant="outline"
                                onClick={() => startEdit(row)}
                                disabled={savingModel !== null || listingModel !== null || priceWriteBlocked(row.model_name)}
                              >
                                {t('编辑价格')}
                              </Button>
                            </div>
                          </td>
                        )}
                      </tr>
                      {isOpen && renderDetailRow(row, cols)}
                      {admin && editingModel === row.model_name && renderEditRow(row, cols)}
                    </Fragment>
                  );
                })}
                {placeholderRow('bottom', rowWindow.padBottom)}
              </tbody>
            </table>
          </div>
        )}
        {paginated && data && (
          <TablePaginationFooter total={filtered.length} page={page} totalPages={totalPages}
            size={pageSize} onSizeChange={setPageSize} onPageChange={changePage} />
        )}
          </div>
        </div>
      </div>

      {canQuoteComparison && quoteComparison === comparisonKey && (
        <Suspense fallback={null}>
          <AccountQuoteDialog key={JSON.stringify([comparisonKey, groupName, billingMode])} models={comparisonNames}
            group={groupName || undefined} onClose={() => setQuoteComparison(null)} />
        </Suspense>
      )}

      {quoteModel != null && !showAll && baseRows.some((row) => row.model_name === quoteModel && isCustomerVisible(row) && !row.price_conflict) && (
        <Suspense fallback={null}>
          <AccountQuoteDialog key={JSON.stringify([quoteModel, groupName, billingMode])} model={quoteModel}
            group={groupName || undefined} onClose={() => setQuoteModel(null)} />
        </Suspense>
      )}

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
              disabled={savingModel !== null || (confirmFreeRow != null && priceWriteBlocked(confirmFreeRow.model_name))}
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

      {/* 悬空定价删除二次确认（删除后模型变为未定价，客户调用 403） */}
      <Modal
        open={confirmDeleteRow !== null}
        onClose={() => setConfirmDeleteRow(null)}
        title={t('确认删除定价？')}
        size="sm"
        footer={
          <>
            <Button variant="outline" size="sm" onClick={() => setConfirmDeleteRow(null)}>
              {t('取消')}
            </Button>
            <Button
              variant="danger"
              size="sm"
              onClick={() => void confirmDeletePricing()}
              disabled={savingModel !== null || (confirmDeleteRow != null && priceWriteBlocked(confirmDeleteRow.model_name))}
            >
              {t('确认删除')}
            </Button>
          </>
        }
      >
        <p className="mpg-confirm-text">
          {t('删除「{{model}}」的定价后，该模型变为未定价，客户调用会被拒绝（403）。如需免费请改用「设为免费」。', {
            model: confirmDeleteRow?.model_name ?? '',
          })}
        </p>
      </Modal>

      {/* 冲突售价处理二次确认：只保留所选原始记录，删除其余同名记录（CAS 保护） */}
      <Modal
        open={confirmConflict !== null}
        onClose={() => { if (!resolvingConflict) setConfirmConflict(null); }}
        title={t('确认保留记录？')}
        size="md"
        footer={
          <>
            <Button variant="outline" size="sm" disabled={resolvingConflict}
              onClick={() => setConfirmConflict(null)}>
              {t('取消')}
            </Button>
            <Button variant="danger" size="sm" disabled={resolvingConflict}
              onClick={() => void confirmResolveConflict()}>
              {resolvingConflict ? t('处理中...') : t('确认保留记录')}
            </Button>
          </>
        }
      >
        {confirmConflict && (
          <div className="mpg-confirm-text">
            <p>{t('将只保留所选记录并删除其余同名记录；以下为原始字段，不换算。')}</p>
            <p>{t('所选记录')}：<code>{JSON.stringify(confirmConflict.candidate.model_name)}</code></p>
            <dl className="mpg-conflict-confirm-fields">
              {CANDIDATE_FIELDS.map(field => {
                const value = candidateValue(confirmConflict.candidate, field);
                return (
                  <div key={field}>
                    <dt>{t(PRICE_FIELD_LABELS[field])}</dt>
                    <dd><code>{value === null ? t('格式异常') : value === '未返回' ? t('未返回') : value}</code></dd>
                  </div>
                );
              })}
            </dl>
            {Array.isArray(confirmConflict.conflict.diff_fields) && confirmConflict.conflict.diff_fields.length > 0 && (
              <p>{t('差异字段：{{fields}}', {
                fields: confirmConflict.conflict.diff_fields.map(field => pricingFieldLabel(field, t)).join(', '),
              })}</p>
            )}
            <p>{t('将删除的其他记录')}：</p>
            <ul>
              {confirmConflict.conflict.candidates
                .filter(candidate => candidate.storage_key !== confirmConflict.candidate.storage_key)
                .map(candidate => (
                  <li key={candidate.storage_key}><code>{JSON.stringify(candidate.model_name)}</code></li>
                ))}
            </ul>
            <p>{t('原始值按以下口径阅读，不做换算：token 型的输入/输出/缓存价为人民币/百万 Token；count 型的输入价和按次价为人民币/次。')}</p>
          </div>
        )}
      </Modal>

      {/* 模型详情抽屉（真实数据；性能统计无数据时明示暂无数据）。
          只在这一行真的被打开时才挂载：关闭后卸载，代码按需加载。 */}
      {drawerModel && drawerRow && (
        <Suspense fallback={null}>
          <ModelSquareDrawer
            open
            row={drawerRow}
            onClose={() => setDrawerModel(null)}
            currency={currency}
            fx={fx}
            unit={unit}
            groupRatio={groupRatio}
            groupName={groupName}
            billingMode={billingMode}
            admin={admin}
            managementView={admin && showAll}
            catalogOnly={Boolean(drawerRow?.catalog_only)}
            conflict={Boolean(drawerRow?.price_conflict)}
            badges={!drawerRow.price_conflict ? (
              <span className="mpg-model-cell">
                {renderModelBadges(drawerRow, displayRowOf(drawerRow), t, billingMode, groupRatio, i18n.language)}
              </span>
            ) : undefined}
            accessActions={!drawerRow.price_conflict && !showAll && isCustomerVisible(drawerRow) ? (
              renderAccessActions(drawerRow)
            ) : undefined}
            onQuote={!showAll ? (model) => { setDrawerModel(null); setQuoteModel(model); } : undefined}
          />
        </Suspense>
      )}

      {/* 管理员：模型价格排序设置（旧后端不支持时弹窗内显式标不可用） */}
      {admin && (
        <Suspense fallback={null}>
          <ModelSquareOrderDialog
            open={squareModalOpen}
            onClose={() => setSquareModalOpen(false)}
            availableModels={squareOrderModels}
            onSaved={async () => {
              await queryClient.invalidateQueries({ queryKey: ['pricing', 'public'] });
            }}
          />
        </Suspense>
      )}
    </div>
  );
}
