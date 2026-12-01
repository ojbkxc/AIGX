/**
 * ModelPricePage —— 客户视角「模型价格」页（登录可见，非管理端）。
 *
 * ## 数据来源
 *
 * `GET /api/pricing/public`（`api.getPublicPricing()`，登录可见；后端端点由
 * 后端组实现，契约见 `api/endpoints/pricing.ts` 头注）。后端给 **USD 基准**
 * 的每 1K token 价，本页做两层**纯前端**换算：
 *
 * 1. 货币：USD 价 × `currencies[显示币]`（USD 基准 1.0，其余为 1 USD = 多少该货币）；
 * 2. 单位：每 1K（原样）/ 每 1M（× 1000，锚定 `lib/pricingUnits.PER_MILLION_SCALE`）；
 *    按次价（`price_type = count`，USD/次）与 token 单位无关，只乘汇率、不做单位缩放。
 *
 * **换算不触发重新请求**：整份快照一次拉取，显示货币/单位是纯展示维度，
 * 换算结果按 (模型, 汇率, 单位) 在渲染期 `useMemo` 缓存——queryKey 固定
 * `['pricing', 'public']`，切换货币/单位零网络开销（接口也不需要这两个参数）。
 *
 * ## 表格与交互
 *
 * 列：模型 | 计价类型 | 输入价 | 输出价 | 缓存价。
 * - token：输入/输出/缓存（若有）每 1M（或 1K）价，单元格标注单位；**默认单位 1M**；
 * - count：输入价为「每次调用价」（切 1K/1M 恒定不变，见上），输出/缓存不参与计费，显示 —；
 * - free：输入价列显示「免费」（绝不显示成 0），输出/缓存列用更轻的同文案样式。
 * 工具栏：搜索（模型名）+ 货币选择 + 单位切换（1K/1M）+ 计价类型筛选；
 * 货币/单位选择持久化在 localStorage `mpg:display`（币种不在后端下发清单内时收敛回 USD）。
 * 表格上方两行提示：基准价说明（`group_ratio` 非空时）+ 计价类型图例。
 * 排序：默认按输入价升序（最便宜在前），任意列首次点击都是升序，缺失价恒排最后；
 * **混合计价类型视图**（未筛选且可见行跨多种计价类型）下价格列排序禁用
 * （USD/次 与 USD/每 1M 量纲不可比），点击不排序并在表头 title 提示先筛选。
 * 可排序表头是真正的 `<button>`（键盘可达），th 按排序状态设 aria-sort。
 * 移动端（≤767px）表格卡片化靠 td 的 `data-col` 列名（5 列各自标注）。
 * 点击模型名展开详情行，展示上下文长度与能力标签。空态区分「后端无数据」与
 * 「搜索/筛选无命中」，后者给「清除搜索与筛选」引导按钮。
 */
import { Fragment, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import { Search, ChevronDown, ChevronUp, Coins } from 'lucide-react';
import { api } from '../api';
import type { PublicPricingModel } from '../api/endpoints/pricing';
import { ListPage, ListPageEmptyConfig, Badge, Button, Select, SkeletonTable } from '../components/ui';
import { formatPriceNumber, PER_MILLION_SCALE } from '../lib/pricingUnits';
import './ModelPricePage.css';

/** 计价方式三态（后端 `price_type`，未知/缺省按 token，与后端默认一致）。 */
export type PriceType = 'token' | 'count' | 'free';

/** Token 展示单位：1k（后端原口径）/ 1M（每百万 = 每 1K × 1000）。 */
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

/** 单位缩放：1k = 1，1M = × 1000（与 `pricingUnits` 的每百万口径同源，不另写一份）。 */
export function unitScale(unit: TokenUnit): number {
  return unit === '1m' ? PER_MILLION_SCALE : 1;
}

/**
 * USD 基准价 → 展示价：USD × 汇率 × 单位缩放。
 *
 * 缺失 / 非有限值返回 null —— 界面显示「—」，**不把缺价显示成 0**。
 *
 * `skipUnit`（可选，默认 false）：按次价（USD/次）与 token 单位无关，置 true 时
 * 只乘汇率、不做 1K/1M 单位缩放——切换单位时按次价恒定不变（B1）。不传时与
 * 旧签名行为完全一致（可选参数，其余调用方不受影响）。
 */
export function toDisplayPrice(
  usd: number | null | undefined,
  fx: number,
  unit: TokenUnit,
  skipUnit = false,
): number | null {
  if (usd == null || !Number.isFinite(usd) || !Number.isFinite(fx)) return null;
  return usd * fx * (skipUnit ? 1 : unitScale(unit));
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

/**
 * 读持久化的展示偏好：JSON 解析失败 / 形状不对 / 非法值一律回落缺省（USD / 1M）。
 * 币种是否在后端下发的汇率表内由组件在数据到位后收敛，这里只做形状与枚举校验。
 */
function readPersistedDisplay(): { currency: string; unit: TokenUnit } {
  const fallback = { currency: 'USD', unit: '1m' as TokenUnit };
  try {
    const raw = localStorage.getItem(DISPLAY_STORE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as { currency?: unknown; unit?: unknown };
    return {
      currency: typeof parsed.currency === 'string' && parsed.currency !== '' ? parsed.currency : 'USD',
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
    // 按次：只有输入价参与计费（USD/次），与 token 单位无关（skipUnit，B1），
    // 输出/缓存不展示
    if (kind !== 'input') return <span className="mpg-muted">—</span>;
    const v = toDisplayPrice(row.input_price, fx, unit, true);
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
  const v = toDisplayPrice(raw, fx, unit);
  if (v == null) return <span className="mpg-muted">—</span>;
  return (
    <>
      <span className="mpg-price">{symbol}{formatPriceNumber(v)}</span>
      <span className="mpg-unit">{unit === '1m' ? t('每 1M Token') : t('每 1K Token')}</span>
    </>
  );
}

export default function ModelPricePage(): JSX.Element {
  const { t } = useTranslation();

  // 展示偏好持久化（P2-2）：初始从 localStorage 读，缺省 USD / 每 1M（P0-1）。
  const [persistedDisplay] = useState(readPersistedDisplay);
  const [currency, setCurrency] = useState(persistedDisplay.currency);
  const [unit, setUnit] = useState<TokenUnit>(persistedDisplay.unit);
  const [query, setQuery] = useState('');
  const [priceType, setPriceType] = useState<'all' | PriceType>('all');
  // 默认按输入价升序：最便宜在前（P1-3）；混合计价视图下失效（见 priceSortDisabled）
  const [sort, setSort] = useState<{ key: SortKey; dir: SortDir }>({ key: 'input', dir: 'asc' });
  const [expanded, setExpanded] = useState<string | null>(null);

  const { data, isLoading, isError, error } = useQuery({
    queryKey: ['pricing', 'public'],
    queryFn: () => api.getPublicPricing(),
  });

  // 稳定化派生数据：`?? []` 的兜底每次渲染都会造新数组，会让下游 useMemo 失效，
  // 故按 data 引用收敛（data 不变则引用不变）。
  const models = useMemo(() => data?.data?.models ?? [], [data]);
  const currencies = useMemo(() => data?.data?.currencies ?? {}, [data]);
  const groupRatio = useMemo(() => data?.data?.group_ratio ?? {}, [data]);

  /** 币种选项：USD 恒在（后端未下发时按 1.0 兜底），其余用后端下发的汇率表。 */
  const currencyCodes = useMemo(() => {
    const codes = Object.keys(currencies);
    return codes.includes('USD') ? codes : ['USD', ...codes];
  }, [currencies]);

  const fx = currencies[currency] ?? 1;

  // P2-2 兜底：持久化的币种不在后端下发清单内（脏值 / 后端缩表）时收敛回 USD。
  // render 期派生状态收敛（同 ListPage everLoaded 的钳位模式）：data 到位后收敛一次即停。
  if (data && !currencyCodes.includes(currency)) {
    setCurrency('USD');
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
   * ——按次价（USD/次）与 token 价（USD/每 1K/1M）量纲不同，不可直接比。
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

  return (
    <ListPage
      title={t('模型价格')}
      subtitle={
        <>
          {/* P1-2：计费公式 + 当前单位口径（随单位切换） */}
          {t('按量计费：费用 = 输入 Token × 输入价 + 输出 Token × 输出价')}
          {unit === '1m' ? t('；下表为每百万 Token 价') : t('；下表为每千 Token 价')}
        </>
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
      skeleton={<SkeletonTable columns={5} rows={6} />}
    >
      {/* 表格上方提示（P0-3 / P1-5）：基准价结算说明（group_ratio 非空时）+ 计价类型图例 */}
      <div className="mpg-hints">
        {Object.keys(groupRatio).length > 0 && (
          <p className="mpg-hint">{t('表价为基准价；实际账单按您所在用户组倍率结算')}</p>
        )}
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
      </div>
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
                  </tr>
                  {isOpen && (
                    <tr className="mpg-detail-row">
                      <td colSpan={5}>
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
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
    </ListPage>
  );
}
