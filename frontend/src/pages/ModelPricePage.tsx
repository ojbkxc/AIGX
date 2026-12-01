/**
 * ModelPricePage —— 「模型价格」页（登录可见；管理员可在此行内改价）。
 *
 * ## 数据来源（2026-12 重标定：后端 CNY / 百万 token）
 *
 * `GET /api/pricing/public`（`api.getPublicPricing()`，登录可见；契约见
 * `api/endpoints/pricing.ts` 头注）。后端 raw 价现为 **CNY 基准**：
 * token 时 `input_price` 是 **CNY / 百万 token**，count 时是 **CNY / 次**。
 * 本页做**纯前端**展示换算：
 *
 * 1. 货币：CNY 视图恒原值；USD 视图 = CNY ÷ 汇率（1 USD = ? CNY，
 *    取 `currencies.CNY`，后端为 0/缺失时兜底 7.3）；
 * 2. 单位：token 价 1M 原样 / 1K ÷1000（`unitScaleFromMillion`）；
 *    count 价与单位无关（不缩放）。
 *
 * **换算不触发重新请求**：整份快照一次拉取，显示货币/单位是纯展示维度，
 * queryKey 固定 `['pricing', 'public']`，切换货币/单位零网络开销。
 *
 * ## 表格与交互
 *
 * - **管理员**（`isAdmin()`）：6 列表格 —— 模型 | 计价类型 | 输入价 | 输出价 |
 *   缓存价 | 操作；每行「编辑价格」行内展开编辑区（计价方式 / 输入 / 输出 /
 *   缓存 / 倍率 + 设为免费 + 保存），保存调 `api.upsertModelPrice`（CNY 原值直传）
 *   成功后 `invalidateQueries(['pricing','public'])`。
 * - **非管理员**：极简三列（模型 | 输入价 | 输出价），缓存价移入点开的详情。
 * 工具栏：搜索 + 货币选择（只 CNY/USD）+ 单位切换（1K/1M）+ 计价类型筛选；
 * 货币/单位选择持久化在 localStorage `mpg:display`（缺省 CNY / 1M）。
 * 排序：默认按输入价升序；混合计价类型视图下价格列排序禁用。
 * 移动端（≤767px）表格卡片化靠 td 的 `data-col` 列名。
 */
import { Fragment, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Search, ChevronDown, ChevronUp, Coins } from 'lucide-react';
import { api } from '../api';
import type { PublicPricingModel } from '../api/endpoints/pricing';
import { ListPage, ListPageEmptyConfig, Badge, Button, Select, SkeletonTable } from '../components/ui';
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

/** 归一计价类型：未知/缺省按 token。 */
export function priceTypeOf(raw: string | undefined | null): PriceType {
  if (raw === 'count') return 'count';
  if (raw === 'free') return 'free';
  return 'token';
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

/** 价格单元格：按计价类型渲染（token / count / free 三态口径见文件头注）。 */
function renderPriceCell(
  row: PublicPricingModel,
  kind: 'input' | 'output' | 'cache',
  fx: number,
  unit: TokenUnit,
  currency: string,
  t: (key: string) => string,
): ReactNode {
  const pt = priceTypeOf(row.price_type);
  const symbol = currencySymbol(currency);
  if (pt === 'free') {
    // 免费绝不显示成 0；输入价列用醒目样式，输出/缓存列用更轻的同文案样式（P2-5）
    return <span className={kind === 'input' ? 'mpg-free' : 'mpg-free-soft'}>{t('免费')}</span>;
  }
  if (pt === 'count') {
    // 按次：只有输入价参与计费（CNY/次），与 token 单位无关（skipUnit），
    // 输出/缓存不展示
    if (kind !== 'input') return <span className="mpg-muted">—</span>;
    const v = toDisplayPrice(row.input_price, fx, unit, true, currency);
    if (v == null) return <span className="mpg-muted">—</span>;
    return (
      <>
        <span className="mpg-price">{symbol}{formatPriceNumber(v)}</span>
        <span className="mpg-unit">{t('每次')}</span>
      </>
    );
  }
  // token：输入 / 输出 / 缓存（缓存缺价显示 —）
  if (kind === 'cache' && row.cache_price == null) return <span className="mpg-muted">—</span>;
  const raw = kind === 'input' ? row.input_price : kind === 'output' ? row.output_price : row.cache_price;
  const v = toDisplayPrice(raw, fx, unit, false, currency);
  if (v == null) return <span className="mpg-muted">—</span>;
  return (
    <>
      <span className="mpg-price">{symbol}{formatPriceNumber(v)}</span>
      <span className="mpg-unit">{unit === '1m' ? t('每 1M Token') : t('每 1K Token')}</span>
    </>
  );
}

/**
 * 用户端极简三列的价格单元格（isAdmin()===false 专用）。
 *
 * 与管理端 `renderPriceCell` 的区别：价格数字更大更醒目（`.mpg-price-lg`），
 * 免费模型输入/输出两列都显示「免费」；按次模型输入列「每次 ¥X」、输出列「—」。
 * 不复用 `renderPriceCell`，避免动到管理端表格的现有口径。
 */
function renderUserPriceCell(
  row: PublicPricingModel,
  kind: 'input' | 'output',
  fx: number,
  unit: TokenUnit,
  currency: string,
  t: (key: string) => string,
): ReactNode {
  const pt = priceTypeOf(row.price_type);
  const symbol = currencySymbol(currency);
  if (pt === 'free') {
    // 免费：输入/输出两列都醒目显示「免费」，绝不显示 0
    return <span className="mpg-free mpg-price-lg">{t('免费')}</span>;
  }
  if (pt === 'count') {
    // 按次：仅输入列展示每次价（CNY/次，与 token 单位无关）；输出列不参与计费
    if (kind !== 'input') return <span className="mpg-muted">—</span>;
    const v = toDisplayPrice(row.input_price, fx, unit, true, currency);
    if (v == null) return <span className="mpg-muted">—</span>;
    return (
      <>
        <span className="mpg-price mpg-price-lg">{symbol}{formatPriceNumber(v)}</span>
        <span className="mpg-unit">{t('每次')}</span>
      </>
    );
  }
  // token：输入 / 输出单价
  const raw = kind === 'input' ? row.input_price : row.output_price;
  const v = toDisplayPrice(raw, fx, unit, false, currency);
  if (v == null) return <span className="mpg-muted">—</span>;
  return (
    <>
      <span className="mpg-price mpg-price-lg">{symbol}{formatPriceNumber(v)}</span>
      <span className="mpg-unit">{unit === '1m' ? t('每 1M Token') : t('每 1K Token')}</span>
    </>
  );
}

export default function ModelPricePage(): JSX.Element {
  const { t } = useTranslation();
  const addToast = useToast();
  // 管理员保留完整 5 列表格（编辑能力在管理端叠加）；非管理员走极简三列。
  const admin = isAdmin();

  // 展示偏好持久化（P2-2）：初始从 localStorage 读，缺省 USD / 每 1M（P0-1）。
  const [persistedDisplay] = useState(readPersistedDisplay);
  const [currency, setCurrency] = useState(persistedDisplay.currency);
  const [unit, setUnit] = useState<TokenUnit>(persistedDisplay.unit);
  const [query, setQuery] = useState('');
  const [priceType, setPriceType] = useState<'all' | PriceType>('all');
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

  /** 保存编辑：CNY 原值直传（按次只用 input_price；免费全 0）。 */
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
      price_type?: string;
      model_ratio?: number;
    },
  ): Promise<void> => {
    setSavingModel(model);
    try {
      await api.upsertModelPrice({ model, ...payload });
      await queryClient.invalidateQueries({ queryKey: ['pricing', 'public'] });
      setEditingModel(null);
      addToast(t('价格已保存'), 'success');
    } catch (err) {
      addToast(err instanceof Error ? err.message : t('保存失败'), 'error');
    } finally {
      setSavingModel(null);
    }
  };

  const { data, isLoading, isError, error } = useQuery({
    queryKey: ['pricing', 'public'],
    queryFn: () => api.getPublicPricing(),
  });

  // 稳定化派生数据：`?? []` 的兜底每次渲染都会造新数组，会让下游 useMemo 失效，
  // 故按 data 引用收敛（data 不变则引用不变）。
  const models = useMemo(() => data?.data?.models ?? [], [data]);
  const currencies = useMemo(() => data?.data?.currencies ?? {}, [data]);
  const groupRatio = useMemo(() => data?.data?.group_ratio ?? {}, [data]);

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

  /** 搜索（模型名）+ 计价类型筛选后的可见行（排序前）。 */
  const visibleRows = useMemo(() => {
    const q = query.trim().toLowerCase();
    return models.filter((m) => {
      if (q && !m.model_name.toLowerCase().includes(q)) return false;
      if (priceType !== 'all' && priceTypeOf(m.price_type) !== priceType) return false;
      return true;
    });
  }, [models, query, priceType]);

  /**
   * 混合计价视图（P1-3）：未筛选计价类型且可见行跨多种计价类型时，价格列排序禁用
   * ——按次价（CNY/次）与 token 价（CNY/每 1M）量纲不同，不可直接比。
   * 已筛选（单一类型）或搜索后视图只剩一种类型时，价格排序照常生效。
   */
  const priceSortDisabled =
    priceType === 'all' && new Set(visibleRows.map((m) => priceTypeOf(m.price_type))).size > 1;

  /** 排序（模型名 / 输入价 / 输出价；缺失价恒排最后）。混合视图下价格排序退化为
   * 模型名升序（稳定次序），价格列的点击与 aria-sort 均被禁用。 */
  const filtered = useMemo(() => {
    const effective: { key: SortKey; dir: SortDir } =
      priceSortDisabled && sort.key !== 'model' ? { key: 'model', dir: 'asc' } : sort;
    const dir = effective.dir === 'asc' ? 1 : -1;
    const sorted = [...visibleRows].sort((a, b) => {
      if (effective.key === 'model') return a.model_name.localeCompare(b.model_name) * dir;
      // 数值列：缺失价（null / 非有限值）恒排最后，升降序都落尾
      const av = effective.key === 'input' ? a.input_price : a.output_price;
      const bv = effective.key === 'input' ? b.input_price : b.output_price;
      const aNull = av == null || !Number.isFinite(av);
      const bNull = bv == null || !Number.isFinite(bv);
      if (aNull && bNull) return 0;
      if (aNull) return 1;
      if (bNull) return -1;
      return (av - bv) * dir;
    });
    return sorted;
  }, [visibleRows, sort, priceSortDisabled]);

  const isEmpty = !isLoading && !isError && filtered.length === 0;

  /** P2-4：搜索/筛选无命中时的空态引导——一键清除搜索与计价类型筛选。 */
  const resetFilters = (): void => {
    setQuery('');
    setPriceType('all');
  };

  const emptyConfig: ListPageEmptyConfig = {
    message: models.length === 0 ? t('暂无可展示的模型') : t('无匹配结果'),
    icon: <Coins size={32} strokeWidth={1.6} aria-hidden="true" />,
    action:
      models.length > 0 ? (
        <Button variant="outline" size="sm" onClick={resetFilters}>
          {t('清除搜索与筛选')}
        </Button>
      ) : undefined,
  };

  const toggleSort = (key: SortKey): void => {
    // 混合计价视图：价格量纲不可比，点击不排序（表头 title 已给提示）
    if (priceSortDisabled && key !== 'model') return;
    setSort((prev) =>
      prev.key === key
        ? { key, dir: prev.dir === 'asc' ? 'desc' : 'asc' }
        : { key, dir: 'asc' }, // P1-3：任意列首击都升序（价格列从最便宜开始看）
    );
  };

  /** th 的 aria-sort（P2-1）：未激活或混合视图下被禁用的价格列返回 'none'。 */
  const ariaSortOf = (key: SortKey): 'ascending' | 'descending' | 'none' => {
    if (sort.key !== key) return 'none';
    if (key !== 'model' && priceSortDisabled) return 'none';
    return sort.dir === 'asc' ? 'ascending' : 'descending';
  };

  const renderSortIndicator = (key: SortKey): ReactNode =>
    ariaSortOf(key) === 'none' ? null : sort.dir === 'asc' ? ' ▲' : ' ▼';

  const toggleDetail = (model: string): void => {
    setExpanded((prev) => (prev === model ? null : model));
  };

  /** 用户端精简副标题：价格为每百万/千 Token，单位随币种（CNY/USD）。 */
  const userSubtitle = `${unit === '1m' ? t('价格为每百万 Token') : t('价格为每千 Token')}，${t('单位')}：${
    currency === 'CNY' ? t('人民币（CNY）') : t('美元（USD）')
  }`;

  return (
    <ListPage
      title={t('模型价格')}
      subtitle={
        admin ? (
          <>
            {/* P1-2：计费公式 + 当前单位口径（随单位切换） */}
            {t('按量计费：费用 = 输入 Token × 输入价 + 输出 Token × 输出价')}
            {unit === '1m' ? t('；下表为每百万 Token 价') : t('；下表为每千 Token 价')}
          </>
        ) : (
          userSubtitle
        )
      }
      loading={isLoading}
      error={isError ? (error instanceof Error ? error.message : t('价格加载失败，请稍后重试')) : undefined}
      listTitle={`${t('模型价格')} (${filtered.length})`}
      toolbar={
        <div className="mpg-toolbar">
          <div className="mpg-search">
            <Search size={14} />
            <input
              placeholder={t('搜索模型')}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              aria-label={t('搜索模型')}
            />
          </div>
          <Select
            value={currency}
            onChange={(e) => setCurrency(e.target.value)}
            aria-label={t('货币')}
            style={{ width: 120 }}
          >
            {currencyCodes.map((code) => (
              <option key={code} value={code}>
                {code}
              </option>
            ))}
          </Select>
          <div className="mpg-unit-toggle" role="group" aria-label={t('单位')}>
            <Button
              size="sm"
              variant={unit === '1k' ? 'primary' : 'outline'}
              aria-pressed={unit === '1k'}
              onClick={() => setUnit('1k')}
            >
              {t('每 1K')}
            </Button>
            <Button
              size="sm"
              variant={unit === '1m' ? 'primary' : 'outline'}
              aria-pressed={unit === '1m'}
              onClick={() => setUnit('1m')}
            >
              {t('每 1M')}
            </Button>
          </div>
          <Select
            value={priceType}
            onChange={(e) => setPriceType(e.target.value as 'all' | PriceType)}
            aria-label={t('计价类型')}
            style={{ width: 130 }}
          >
            <option value="all">{t('全部')}</option>
            <option value="token">{t('按 Token 计价')}</option>
            <option value="count">{t('按次')}</option>
            <option value="free">{t('免费')}</option>
          </Select>
        </div>
      }
      isEmpty={isEmpty}
      empty={emptyConfig}
      skeleton={<SkeletonTable columns={admin ? 6 : 3} rows={6} />}
    >
      {/* 表格上方提示：管理员保留基准价说明 + 计价类型图例；用户端只留一句实付提示 */}
      <div className="mpg-hints">
        {Object.keys(groupRatio).length > 0 && (
          <p className="mpg-hint">{t('表价为基准价；实际账单按您所在用户组倍率结算')}</p>
        )}
        {admin && (
          <p className="mpg-legend" aria-label={t('计价类型图例')}>
            <Badge tone="info">{t('按 Token 计价')}</Badge>
            <span className="mpg-legend-sep" aria-hidden="true">=</span>
            <span className="mpg-legend-desc">{t('按 Token 用量计费')}</span>
            <Badge tone="warning">{t('按次')}</Badge>
            <span className="mpg-legend-sep" aria-hidden="true">=</span>
            <span className="mpg-legend-desc">{t('每次调用固定价')}</span>
            <Badge tone="success">{t('免费')}</Badge>
            <span className="mpg-legend-sep" aria-hidden="true">=</span>
            <span className="mpg-legend-desc">{t('不产生费用')}</span>
          </p>
        )}
      </div>
      {admin ? (
      <div className="table-wrapper">
        <table className="mpg-table">
          <thead>
            <tr>
              <th>{t('模型')}</th>
              <th>{t('计价类型')}</th>
              <th className="ta-right" aria-sort={ariaSortOf('input')}>
                <button
                  type="button"
                  className="mpg-sort-btn"
                  aria-disabled={priceSortDisabled || undefined}
                  onClick={() => toggleSort('input')}
                  title={
                    priceSortDisabled
                      ? t('混合计价类型下不按价格排序，请先筛选计价类型')
                      : t('您发送内容（提问）消耗的 Token 单价')
                  }
                >
                  {t('输入价')}
                  {renderSortIndicator('input')}
                </button>
              </th>
              <th className="ta-right" aria-sort={ariaSortOf('output')}>
                <button
                  type="button"
                  className="mpg-sort-btn"
                  aria-disabled={priceSortDisabled || undefined}
                  onClick={() => toggleSort('output')}
                  title={
                    priceSortDisabled
                      ? t('混合计价类型下不按价格排序，请先筛选计价类型')
                      : t('模型回复（回答）消耗的 Token 单价')
                  }
                >
                  {t('输出价')}
                  {renderSortIndicator('output')}
                </button>
              </th>
              <th
                className="ta-right"
                title={t('命中上下文缓存时的输入价（通常远低于常规输入价）')}
              >
                {t('缓存价')}
              </th>
              <th className="ta-right">{t('操作')}</th>
            </tr>
          </thead>
          <tbody>
            {filtered.map((row) => {
              const isOpen = expanded === row.model_name;
              const pt = priceTypeOf(row.price_type);
              const typeTone = pt === 'free' ? 'success' : pt === 'count' ? 'warning' : 'info';
              const typeLabel = pt === 'token' ? t('按 Token 计价') : pt === 'count' ? t('按次') : t('免费');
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
                        <span className="mpg-model">{row.model_name}</span>
                      </button>
                    </td>
                    <td data-col={t('计价类型')}>
                      <Badge tone={typeTone}>{typeLabel}</Badge>
                    </td>
                    <td className="ta-right" data-col={t('输入价')}>
                      {renderPriceCell(row, 'input', fx, unit, currency, t)}
                    </td>
                    <td className="ta-right" data-col={t('输出价')}>
                      {renderPriceCell(row, 'output', fx, unit, currency, t)}
                    </td>
                    <td className="ta-right" data-col={t('缓存价')}>
                      {renderPriceCell(row, 'cache', fx, unit, currency, t)}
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
                      <td colSpan={6}>
                        <div className="mpg-detail">
                          <span className="mpg-detail-item">
                            <span className="mpg-detail-label">{t('上下文长度')}</span>：
                            {row.context_length != null && Number.isFinite(row.context_length)
                              ? row.context_length.toLocaleString()
                              : <span className="mpg-muted">—</span>}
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
                      <td colSpan={6}>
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
                                {editType === 'count' ? t('每次价格（元）') : t('输入价格（元 / 百万 Token）')}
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
                            </>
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
        /* 用户端极简三列：模型 | 输入价 | 输出价（缓存价移入点开的详情） */
        <div className="table-wrapper">
          <table className="mpg-table mpg-table-simple">
            <thead>
              <tr>
                <th>{t('模型')}</th>
                <th className="ta-right" aria-sort={ariaSortOf('input')}>
                  <button
                    type="button"
                    className="mpg-sort-btn"
                    aria-disabled={priceSortDisabled || undefined}
                    onClick={() => toggleSort('input')}
                    title={
                      priceSortDisabled
                        ? t('混合计价类型下不按价格排序，请先筛选计价类型')
                        : t('您发送内容（提问）消耗的 Token 单价')
                    }
                  >
                    {t('输入价')}
                    {renderSortIndicator('input')}
                  </button>
                </th>
                <th className="ta-right" aria-sort={ariaSortOf('output')}>
                  <button
                    type="button"
                    className="mpg-sort-btn"
                    aria-disabled={priceSortDisabled || undefined}
                    onClick={() => toggleSort('output')}
                    title={
                      priceSortDisabled
                        ? t('混合计价类型下不按价格排序，请先筛选计价类型')
                        : t('模型回复（回答）消耗的 Token 单价')
                    }
                  >
                    {t('输出价')}
                    {renderSortIndicator('output')}
                  </button>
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
                          <span className="mpg-model">{row.model_name}</span>
                        </button>
                      </td>
                      <td className="ta-right" data-col={t('输入价')}>
                        {renderUserPriceCell(row, 'input', fx, unit, currency, t)}
                      </td>
                      <td className="ta-right" data-col={t('输出价')}>
                        {renderUserPriceCell(row, 'output', fx, unit, currency, t)}
                      </td>
                    </tr>
                    {isOpen && (
                      <tr className="mpg-detail-row">
                        <td colSpan={3}>
                          <div className="mpg-detail">
                            <span className="mpg-detail-item">
                              <span className="mpg-detail-label">{t('上下文长度')}</span>：
                              {row.context_length != null && Number.isFinite(row.context_length)
                                ? row.context_length.toLocaleString()
                                : <span className="mpg-muted">—</span>}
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
                                ? t('按 Token 计价')
                                : priceTypeOf(row.price_type) === 'count'
                                  ? t('按次')
                                  : t('免费')}
                            </span>
                            <span className="mpg-detail-item">
                              <span className="mpg-detail-label">{t('缓存价')}</span>：
                              {priceTypeOf(row.price_type) === 'token' && row.cache_price != null ? (
                                (() => {
                                  const v = toDisplayPrice(row.cache_price, fx, unit, false, currency);
                                  return v == null ? (
                                    <span className="mpg-muted">—</span>
                                  ) : (
                                    <>
                                      {currencySymbol(currency)}
                                      {formatPriceNumber(v)}
                                    </>
                                  );
                                })()
                              ) : (
                                <span className="mpg-muted">—</span>
                              )}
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
    </ListPage>
  );
}
