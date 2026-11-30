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
 * 2. 单位：每 1K（原样）/ 每 1M（× 1000，锚定 `lib/pricingUnits.PER_MILLION_SCALE`）。
 *
 * **换算不触发重新请求**：整份快照一次拉取，显示货币/单位是纯展示维度，
 * 换算结果按 (模型, 汇率, 单位) 在渲染期 `useMemo` 缓存——queryKey 固定
 * `['pricing', 'public']`，切换货币/单位零网络开销（接口也不需要这两个参数）。
 *
 * ## 表格与交互
 *
 * 列：模型 | 计价类型 | 输入价 | 输出价 | 缓存价 | 供应商。
 * - token：输入/输出/缓存（若有）每 1K（或 1M）价，单元格标注单位；
 * - count：输入价为「每次调用价」，输出/缓存不参与计费，显示 —；
 * - free：三个价格列统一显示「免费」（绝不显示成 0，避免用户误以为填错）。
 * 工具栏：搜索（模型名）+ 货币选择 + 单位切换（1K/1M）+ 计价类型筛选；
 * 表头点击排序：模型名 / 输入价 / 输出价（缺失价恒排最后）。
 * 点击模型名展开详情行，展示上下文长度与能力标签。
 */
import { Fragment, useMemo, useState, type ReactNode } from 'react';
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
 */
export function toDisplayPrice(
  usd: number | null | undefined,
  fx: number,
  unit: TokenUnit,
): number | null {
  if (usd == null || !Number.isFinite(usd) || !Number.isFinite(fx)) return null;
  return usd * fx * unitScale(unit);
}

/** 常见币种符号；未收录的币种回落为「代码 + 空格」。 */
const CURRENCY_SYMBOLS: Record<string, string> = {
  USD: '$',
  CNY: '¥',
  EUR: '€',
  JPY: '¥',
  GBP: '£',
  HKD: 'HK$',
};

export function currencySymbol(code: string): string {
  return CURRENCY_SYMBOLS[code] ?? `${code} `;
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
  if (pt === 'free') return <span className="mpg-free">{t('免费')}</span>;
  if (pt === 'count') {
    // 按次：只有输入价参与计费（USD/次），输出/缓存不展示
    if (kind !== 'input') return <span className="mpg-muted">—</span>;
    const v = toDisplayPrice(row.input_price, fx, unit);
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

  const [currency, setCurrency] = useState('USD');
  const [unit, setUnit] = useState<TokenUnit>('1k');
  const [query, setQuery] = useState('');
  const [priceType, setPriceType] = useState<'all' | PriceType>('all');
  const [sort, setSort] = useState<{ key: SortKey; dir: SortDir }>({ key: 'model', dir: 'asc' });
  const [expanded, setExpanded] = useState<string | null>(null);

  const { data, isLoading, isError, error } = useQuery({
    queryKey: ['pricing', 'public'],
    queryFn: () => api.getPublicPricing(),
  });

  // 稳定化派生数据：`?? []` 的兜底每次渲染都会造新数组，会让下游 useMemo 失效，
  // 故按 data 引用收敛（data 不变则引用不变）。
  const models = useMemo(() => data?.data?.models ?? [], [data]);
  const currencies = useMemo(() => data?.data?.currencies ?? {}, [data]);

  /** 币种选项：USD 恒在（后端未下发时按 1.0 兜底），其余用后端下发的汇率表。 */
  const currencyCodes = useMemo(() => {
    const codes = Object.keys(currencies);
    return codes.includes('USD') ? codes : ['USD', ...codes];
  }, [currencies]);

  const fx = currencies[currency] ?? 1;

  /** 搜索（模型名）+ 计价类型筛选 + 排序（模型名 / 输入价 / 输出价）。 */
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const rows = models.filter((m) => {
      if (q && !m.model_name.toLowerCase().includes(q)) return false;
      if (priceType !== 'all' && priceTypeOf(m.price_type) !== priceType) return false;
      return true;
    });
    const dir = sort.dir === 'asc' ? 1 : -1;
    const sorted = [...rows].sort((a, b) => {
      if (sort.key === 'model') return a.model_name.localeCompare(b.model_name) * dir;
      // 数值列：缺失价（null / 非有限值）恒排最后，升降序都落尾
      const av = sort.key === 'input' ? a.input_price : a.output_price;
      const bv = sort.key === 'input' ? b.input_price : b.output_price;
      const aNull = av == null || !Number.isFinite(av);
      const bNull = bv == null || !Number.isFinite(bv);
      if (aNull && bNull) return 0;
      if (aNull) return 1;
      if (bNull) return -1;
      return (av - bv) * dir;
    });
    return sorted;
  }, [models, query, priceType, sort]);

  const isEmpty = !isLoading && !isError && filtered.length === 0;
  const emptyConfig: ListPageEmptyConfig = {
    message: models.length === 0 ? t('暂无可展示的模型') : t('无匹配结果'),
    icon: <Coins size={32} strokeWidth={1.6} aria-hidden="true" />,
  };

  const toggleSort = (key: SortKey): void => {
    setSort((prev) =>
      prev.key === key
        ? { key, dir: prev.dir === 'asc' ? 'desc' : 'asc' }
        : { key, dir: key === 'model' ? 'asc' : 'desc' },
    );
  };

  const renderSortIndicator = (key: SortKey): ReactNode =>
    sort.key === key ? (sort.dir === 'asc' ? ' ▲' : ' ▼') : null;

  const toggleDetail = (model: string): void => {
    setExpanded((prev) => (prev === model ? null : model));
  };

  return (
    <ListPage
      title={t('模型价格')}
      subtitle={t('查看各模型的计价方式与价格，支持货币与 Token 单位换算展示')}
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
      skeleton={<SkeletonTable columns={6} rows={6} />}
    >
      <div className="table-wrapper">
        <table className="mpg-table">
          <thead>
            <tr>
              <th>{t('模型')}</th>
              <th>{t('计价类型')}</th>
              <th
                className="ta-right mpg-sortable"
                onClick={() => toggleSort('input')}
                title={t('输入价')}
              >
                {t('输入价')}
                {renderSortIndicator('input')}
              </th>
              <th
                className="ta-right mpg-sortable"
                onClick={() => toggleSort('output')}
                title={t('输出价')}
              >
                {t('输出价')}
                {renderSortIndicator('output')}
              </th>
              <th className="ta-right">{t('缓存价')}</th>
              <th>{t('供应商')}</th>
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
                    <td>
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
                    <td>
                      <Badge tone={typeTone}>{typeLabel}</Badge>
                    </td>
                    <td className="ta-right">
                      {renderPriceCell(row, 'input', fx, unit, currency, t)}
                    </td>
                    <td className="ta-right">
                      {renderPriceCell(row, 'output', fx, unit, currency, t)}
                    </td>
                    <td className="ta-right">
                      {renderPriceCell(row, 'cache', fx, unit, currency, t)}
                    </td>
                    <td>{row.owned_by || <span className="mpg-muted">—</span>}</td>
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
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
    </ListPage>
  );
}
