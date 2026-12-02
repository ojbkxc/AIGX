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
 * 2. 单位：token 价 1M 原样 / 1K ÷1000（`unitScaleFromMillion`）；
 *    count 价（按次价 / count 型每次价）与单位无关（不缩放）。
 *
 * **换算不触发重新请求**：整份快照一次拉取，显示货币/单位是纯展示维度，
 * queryKey 固定 `['pricing', 'public']`，切换货币/单位零网络开销。
 *
 * ## 布局（对齐「模型管理」范式）
 *
 * 标题用 PageHeader（h1 20px/700、副标题 13px muted、右侧刷新按钮）；
 * 筛选行仿 `.mm-filters`：搜索 + 计价类型分段（全部/按量/按次/免费）+
 * 「有缓存价」分段 + 货币（只 CNY/USD）+ 单位（1K/1M）+ 排序下拉；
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
 * - 「按次价」列：`count_price`（CNY / 次）；旧 count 型数据回退 `input_price`；
 *   未配置显示「—」并 hover 提示「未配置按次价」；
 * - 顶部提示条：来自 `user_billing_mode` 的「你当前按【按量/按次】计费」。
 *
 * ## 表格与交互
 *
 * - **管理员**（`isAdmin()`）：5 列 —— 模型 | 计价类型 | 按量价 | 按次价 | 操作；
 *   每行「编辑价格」行内展开编辑区（计价方式 / 输入 / 输出 / 缓存 / 按次价 /
 *   倍率 + 设为免费 + 保存），保存调 `api.upsertModelPrice`（CNY 原值直传，
 *   含 `count_price`）成功后 `invalidateQueries(['pricing','public'])`。
 * - **非管理员**：极简三列 —— 模型 | 按量价 | 按次价（缓存价直接可见，不再藏进
 *   详情）；点模型名展开详情看上下文 / 能力 / 计价类型。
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
import { Badge, Button, EmptyState, SkeletonTable } from '../components/ui';
import PageHeader from '../components/PageHeader';
import { useToast } from '../components/Toast';
import { formatPriceNumber, PER_MILLION_SCALE } from '../lib/pricingUnits';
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
 * - `count_price` 有值 → 用它（双计价新字段）；
 * - 旧 count 型数据（`price_type=count` 且无 count_price）→ 回退 `input_price`
 *   （历史上 count 型的 input_price 即每次价）；
 * - 其余（token 型未配按次价 / free）→ null（界面显示「—」）。
 */
export function countPriceOf(row: PublicPricingModel): number | null {
  if (row.count_price != null && Number.isFinite(row.count_price)) return row.count_price;
  if (priceTypeOf(row.price_type) === 'count') {
    return row.input_price != null && Number.isFinite(row.input_price) ? row.input_price : null;
  }
  return null;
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
 * 读持久化的展示偏好：JSON 解析失败 / 形状不对 / 非法值一律回落缺省（CNY / 1M）。
 * 币种是否在后端下发的汇率表内由组件在数据到位后收敛，这里只做形状与枚举校验。
 */
function readPersistedDisplay(): { currency: string; unit: TokenUnit } {
  const fallback = { currency: 'CNY', unit: '1m' as TokenUnit };
  try {
    const raw = localStorage.getItem(DISPLAY_STORE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as { currency?: unknown; unit?: unknown };
    return {
      currency: typeof parsed.currency === 'string' && parsed.currency !== '' ? parsed.currency : 'CNY',
      unit: parsed.unit === '1k' || parsed.unit === '1m' ? parsed.unit : '1m',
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
 * - free 型整格显示「免费」，绝不显示 0。
 */
function renderVolumePriceCell(
  row: PublicPricingModel,
  fx: number,
  unit: TokenUnit,
  currency: string,
  t: (key: string) => string,
): ReactNode {
  const pt = priceTypeOf(row.price_type);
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
  const cache = toDisplayPrice(row.cache_price, fx, unit, false, currency);
  const amount = (v: number | null, cls = 'mpg-price'): ReactNode =>
    v == null ? (
      <span className="mpg-muted">—</span>
    ) : (
      <span className={cls}>
        {symbol}
        {formatPriceNumber(v)}
      </span>
    );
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
    </div>
  );
}

/**
 * 按次价单元格：`count_price`（CNY/次；与 token 单位无关，不缩放）。
 * 旧 count 型数据回退 input_price；free / 未配置 → 「—」（hover 提示，不显示 0）。
 */
function renderCountPriceCell(
  row: PublicPricingModel,
  fx: number,
  currency: string,
  t: (key: string) => string,
): ReactNode {
  if (priceTypeOf(row.price_type) === 'free') {
    return (
      <span className="mpg-muted" title={t('免费模型不产生费用')}>
        —
      </span>
    );
  }
  const raw = countPriceOf(row);
  const v = toDisplayPrice(raw, fx, '1m', true, currency);
  if (v == null) {
    return (
      <span className="mpg-muted" title={t('未配置按次价')}>
        —
      </span>
    );
  }
  return (
    <span className="mpg-price mpg-price-count">
      {currencySymbol(currency)}
      {formatPriceNumber(v)}
    </span>
  );
}

export default function ModelPricePage(): JSX.Element {
  const { t } = useTranslation();
  const addToast = useToast();
  // 管理员保留完整 5 列表格（编辑能力在管理端叠加）；非管理员走极简三列。
  const admin = isAdmin();

  // 展示偏好持久化（P2-2）：初始从 localStorage 读，缺省 CNY / 每 1M。
  const [persistedDisplay] = useState(readPersistedDisplay);
  const [currency, setCurrency] = useState(persistedDisplay.currency);
  const [unit, setUnit] = useState<TokenUnit>(persistedDisplay.unit);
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

  /** 打开某行的行内编辑区：以原始 CNY 值（每百万 / 按次）预填，不做任何换算。 */
  const startEdit = (row: PublicPricingModel): void => {
    const pt = priceTypeOf(row.price_type);
    setEditingModel(row.model_name);
    setEditType(pt);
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
    const input = parseNonNeg(editInput);
    if (input == null) {
      addToast(t('价格必须是非负数字'), 'error');
      return;
    }
    let output = 0;
    let cache: number | null = null;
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
    // 按次价：空串 = 未配置（null）；free 不传（免费模型任何套餐下都扣 0）
    let countPrice: number | null | undefined;
    if (editType !== 'free') {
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
    });
  };

  /** 一键设为免费：input/output 归 0，price_type='free'。 */
  const setFree = async (row: PublicPricingModel): Promise<void> => {
    await persistPrice(row.model_name, { input_price: 0, output_price: 0, price_type: 'free' });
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

  const { data, isLoading, isError, error, refetch } = useQuery({
    queryKey: ['pricing', 'public'],
    queryFn: () => api.getPublicPricing(),
  });

  // 稳定化派生数据：`?? []` 的兜底每次渲染都会造新数组，会让下游 useMemo 失效，
  // 故按 data 引用收敛（data 不变则引用不变）。
  const models = useMemo(() => data?.data?.models ?? [], [data]);
  const currencies = useMemo(() => data?.data?.currencies ?? {}, [data]);
  const groupRatio = useMemo(() => data?.data?.group_ratio ?? {}, [data]);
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

  // P2-2 写回：货币/单位变化即持久化；写入失败（隐私模式等）静默降级为不持久化。
  useEffect(() => {
    try {
      localStorage.setItem(DISPLAY_STORE_KEY, JSON.stringify({ currency, unit }));
    } catch {
      /* 不影响本次会话内的展示 */
    }
  }, [currency, unit]);

  /** 搜索（模型名）+ 计价类型 + 有缓存价 筛选后的可见行（排序前）。 */
  const visibleRows = useMemo(() => {
    const q = query.trim().toLowerCase();
    return models.filter((m) => {
      if (q && !m.model_name.toLowerCase().includes(q)) return false;
      if (priceType !== 'all' && priceTypeOf(m.price_type) !== priceType) return false;
      if (cacheFilter === 'has' && !hasCachePrice(m)) return false;
      return true;
    });
  }, [models, query, priceType, cacheFilter]);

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

  /** 排序（模型名 / 输入价 / 输出价；缺失价恒排最后）。 */
  const filtered = useMemo(() => {
    const dir = effectiveSort.dir === 'asc' ? 1 : -1;
    const sorted = [...visibleRows].sort((a, b) => {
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
  const unitLabel = unit === '1m' ? t('百万 Token') : t('千 Token');
  /** 表头动态单位：按量价（¥/百万 Token）、按次价（¥/次）—— 货币/单位切换即更新。 */
  const volumeHeader = `${t('按量价')}（${symbol}/${unitLabel}）`;
  const countHeader = `${t('按次价')}（${symbol}/${t('次')}）`;
  const sortValue =
    effectiveSort.key === 'model' ? 'model' : `${effectiveSort.key}-${effectiveSort.dir}`;

  return (
    <div className="mpg-page">
      <PageHeader
        title={t('模型价格')}
        subtitle={t('单价 CNY/百万 token；按次模型显示每次价')}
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
        <div className="error-message">
          {error instanceof Error ? error.message : t('价格加载失败，请稍后重试')}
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

      {Object.keys(groupRatio).length > 0 && (
        <div className="mpg-hints">
          <p className="mpg-hint">{t('表价为基准价；实际账单按您所在用户组倍率结算')}</p>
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
          <div className="mpg-seg" role="tablist" aria-label={t('计价类型')}>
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
          <div className="mpg-seg" role="tablist" aria-label={t('缓存价筛选')}>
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
          <div className="mpg-seg" role="tablist" aria-label={t('单位')}>
            <button
              type="button"
              className={`mpg-seg-btn${unit === '1k' ? ' active' : ''}`}
              aria-pressed={unit === '1k'}
              onClick={() => setUnit('1k')}
            >
              {t('每 1K')}
            </button>
            <button
              type="button"
              className={`mpg-seg-btn${unit === '1m' ? ' active' : ''}`}
              aria-pressed={unit === '1m'}
              onClick={() => setUnit('1m')}
            >
              {t('每 1M')}
            </button>
          </div>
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
        </div>

        {isLoading && !data ? (
          <div className="mpg-skeleton">
            <SkeletonTable columns={admin ? 5 : 3} rows={6} />
          </div>
        ) : !data ? null : isEmpty ? (
          <EmptyState
            message={models.length === 0 ? t('暂无可展示的模型') : t('无匹配结果')}
            icon={<Coins size={32} strokeWidth={1.6} aria-hidden="true" />}
            action={
              models.length > 0 ? (
                <Button variant="outline" size="sm" onClick={resetFilters}>
                  {t('清除搜索与筛选')}
                </Button>
              ) : undefined
            }
          />
        ) : admin ? (
          <div className="mpg-table-wrap table-wrapper">
            <table className="mpg-table">
              <colgroup>
                <col />
                <col style={{ width: 92 }} />
                <col style={{ width: 250 }} />
                <col style={{ width: 132 }} />
                <col style={{ width: 112 }} />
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
                  const pt = priceTypeOf(row.price_type);
                  const typeTone = pt === 'free' ? 'success' : pt === 'count' ? 'warning' : 'info';
                  const typeLabel = pt === 'token' ? t('按量') : pt === 'count' ? t('按次') : t('免费');
                  return (
                    <Fragment key={row.model_name}>
                      <tr className={isOpen ? 'mpg-row-open' : undefined}>
                        <td data-col={t('模型')}>
                          <button
                            type="button"
                            className="mpg-model-toggle"
                            onClick={() => toggleDetail(row.model_name)}
                            aria-expanded={isOpen}
                          >
                            {isOpen ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                            <span className="mpg-model" title={row.model_name}>
                              {row.model_name}
                            </span>
                          </button>
                        </td>
                        <td data-col={t('计价类型')}>
                          <Badge tone={typeTone}>{typeLabel}</Badge>
                        </td>
                        <td className="ta-right" data-col={t('按量价')}>
                          {renderVolumePriceCell(row, fx, unit, currency, t)}
                        </td>
                        <td className="ta-right" data-col={t('按次价')}>
                          {renderCountPriceCell(row, fx, currency, t)}
                        </td>
                        <td className="ta-right mpg-actions-cell" data-col={t('操作')}>
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => startEdit(row)}
                            disabled={savingModel === row.model_name}
                          >
                            {t('编辑价格')}
                          </Button>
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
                                  onClick={() => void setFree(row)}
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
                <col />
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
                      <tr className={isOpen ? 'mpg-row-open' : undefined}>
                        <td data-col={t('模型')}>
                          <button
                            type="button"
                            className="mpg-model-toggle"
                            onClick={() => toggleDetail(row.model_name)}
                            aria-expanded={isOpen}
                          >
                            {isOpen ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                            <span className="mpg-model" title={row.model_name}>
                              {row.model_name}
                            </span>
                          </button>
                        </td>
                        <td className="ta-right" data-col={t('按量价')}>
                          {renderVolumePriceCell(row, fx, unit, currency, t)}
                        </td>
                        <td className="ta-right" data-col={t('按次价')}>
                          {renderCountPriceCell(row, fx, currency, t)}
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
    </div>
  );
}
