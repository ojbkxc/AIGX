/**
 * ModelSquareDrawer —— 模型价格「模型详情」右侧抽屉（new-api 详情抽屉对照）。
 *
 * 只展示**真实数据**：
 * - 价格明细：来自公开定价行（CNY 基准 → 按当前币种/倍率展示，与表格同口径）；
 * - 能力与上下文：capabilities / context_length / max_output_tokens / tags / endpoints /
 *   vendor（旧后端缺失的字段明示「暂无数据」或省略）；
 * - 性能与可用性：`GET /api/pricing/perf-metrics?model=..&hours=24` 的真实请求日志
 *   统计；样本不足（summary=null）、接口不可用或加载失败一律明示「暂无数据」，
 *   绝不编造延迟 / 成功率；模型价格可见性来自 `listed` / `priced` / `square_state`。
 *
 * 快捷键：Esc 关闭、Tab 焦点圈定（与 ui Modal 同口径）；打开时锁定 body 滚动。
 * 挂到 body 的 portal，不受价格页容器 overflow 裁剪。
 */
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import { RefreshCw, X } from 'lucide-react';
import { api } from '../../api';
import type { ModelPerfMetricsData, PublicPricingModel } from '../../api/endpoints/pricing';
import {
  applyRatios,
  capabilityLabel,
  countPriceOf,
  currencySymbol,
  formatMetricValue,
  hasCachePrice,
  isDelisted,
  isFreeForBillingMode,
  isUnpriced,
  normalizeGroupRatio,
  officialDealOf,
  priceFormulaTitle,
  priceTypeOf,
  rowModelRatio,
  toDisplayPrice,
  type BillingMode,
  type TokenUnit,
} from '../../lib/model-square';
import { formatPriceNumber } from '../../lib/pricingUnits';
import { formatNumber } from '../../lib/format';
import { useFocusTrap, useDialogBehavior } from '../../lib/useDialogBehavior';
import ModelIcon from './ModelIcon';
import './ModelSquareDrawer.css';

type DrawerTab = 'overview' | 'capabilities' | 'performance';

const DRAWER_TABS: Array<[DrawerTab, string]> = [
  ['overview', '概览'],
  ['capabilities', '能力与上下文'],
  ['performance', '性能与可用性'],
];

export interface ModelSquareDrawerProps {
  open: boolean;
  row: PublicPricingModel | null;
  onClose: () => void;
  /** 当前展示币种（USD / CNY）与 1 USD = ? CNY 汇率。 */
  currency: string;
  fx: number;
  unit: TokenUnit;
  groupRatio: number;
  groupName: string;
  billingMode: BillingMode;
  admin: boolean;
  /** 是否为管理全集视图（未定价 / 已下架行可见）。 */
  managementView: boolean;
  /** 仅定价目录（悬空定价）行的展示提示。 */
  catalogOnly?: boolean;
  /** 行数据是否有同名冲突（待核对）：有则不出价格与快捷操作。 */
  conflict?: boolean;
  /** 模型名旁的徽标（免费 / 官方价折扣 / 未定价 / 已下架等），由页面复用同一渲染。 */
  badges?: ReactNode;
  /** 快捷操作（复制模型 ID / 调用示例 / 试用 / 用量 / 定价链接），由页面复用同一渲染。 */
  accessActions?: ReactNode;
  /** 非管理员在详情里也可直接打开费用试算。 */
  onQuote?: (model: string) => void;
}

/** 统计点时间戳归一：秒级 epoch → 毫秒。 */
function perfTimestamp(ts: number): number {
  return ts > 1e12 ? ts : ts * 1000;
}

function formatClock(ts: number, language: string): string {
  try {
    return new Date(perfTimestamp(ts)).toLocaleString(language, {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return String(ts);
  }
}

export default function ModelSquareDrawer({
  open,
  row,
  onClose,
  currency,
  fx,
  unit,
  groupRatio,
  groupName,
  billingMode,
  admin,
  managementView,
  catalogOnly = false,
  conflict = false,
  badges,
  accessActions,
  onQuote,
}: ModelSquareDrawerProps): JSX.Element | null {
  const { t, i18n } = useTranslation();
  const titleId = useId();
  const tablistRef = useId();
  const containerRef = useRef<HTMLDivElement>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);
  const [tab, setTab] = useState<DrawerTab>('overview');

  useDialogBehavior({ open, onClose });
  useFocusTrap(open, containerRef);

  // 保留最后一次打开的行数据：关闭动画/卸载前不清空内容（row 为 null 时不渲染）。
  const modelName = row?.model_name ?? '';
  useEffect(() => {
    if (open && row) {
      setTab('overview');
      restoreFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    }
  }, [open, row]);
  useEffect(() => {
    if (!open) return undefined;
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = previous;
    };
  }, [open]);
  const handleClose = useCallback(() => {
    const target = restoreFocusRef.current;
    onClose();
    if (target && document.contains(target)) target.focus();
  }, [onClose]);

  const perfQuery = useQuery({
    queryKey: ['pricing', 'perf', modelName, 24],
    queryFn: async () => {
      const response = await api.getModelPerfMetrics(modelName, 24);
      if (!response.success || !response.data) throw new Error('Invalid perf metrics');
      return response.data;
    },
    enabled: open && Boolean(modelName),
    retry: false,
    staleTime: 60_000,
  });

  if (!open || !row) return null;

  const symbol = currencySymbol(currency);
  const pt = priceTypeOf(row.price_type);
  const unpriced = isUnpriced(row);
  const delisted = isDelisted(row);
  const free = !unpriced && isFreeForBillingMode(row, billingMode);
  const modelRatio = rowModelRatio(row);
  const ratio = normalizeGroupRatio(groupRatio);
  const totalRatio = modelRatio * ratio;
  const deal = free || unpriced ? null : officialDealOf(row, groupRatio, i18n.language);

  const effective = (raw: number | null | undefined, perUnit: string, skipUnit = false): string | null => {
    const shown = toDisplayPrice(raw, fx, unit, skipUnit, currency);
    const paid = applyRatios(shown, modelRatio, ratio);
    if (paid == null) return null;
    const amount = `${symbol}${formatPriceNumber(paid)}`;
    return perUnit ? `${amount} / ${perUnit}` : amount;
  };

  /** 价格明细卡片（输入 / 输出 / 缓存 / 按次）。 */
  const priceCards = (): ReactNode => {
    if (unpriced) return <p className="mpg-drawer-muted">{t('该模型尚未配置价格')}</p>;
    const tokenLabel = t('百万 Token');
    const perCall = t('次');
    const cards: Array<{ key: string; label: string; value: string | null; hint?: string; dim?: boolean }> = [];
    if (free) {
      cards.push({
        key: 'free',
        label: t('费用'),
        value: t('免费'),
        hint: billingMode === 'count' && pt !== 'free' ? t('按量免费，按次套餐仍按固定额度扣费') : t('不产生费用'),
      });
    } else if (pt === 'count') {
      cards.push({ key: 'per-call', label: t('每次价格'), value: effective(row.input_price, perCall, true) });
      if (row.count_price != null) {
        cards.push({ key: 'count-plan', label: t('按次价'), value: effective(countPriceOf(row), perCall, true) });
      }
    } else {
      cards.push({ key: 'input', label: t('输入'), value: effective(row.input_price, tokenLabel) });
      cards.push({ key: 'output', label: t('输出'), value: effective(row.output_price, tokenLabel) });
      const cache = hasCachePrice(row) ? effective(row.cache_price, tokenLabel) : null;
      cards.push({ key: 'cache', label: t('缓存'), value: cache, dim: true, hint: cache == null ? t('未配置缓存价') : undefined });
      const countPrice = countPriceOf(row);
      if (countPrice != null) {
        cards.push({ key: 'count', label: t('按次价'), value: effective(countPrice, perCall, true) });
      } else if (billingMode === 'count') {
        cards.push({ key: 'count', label: t('按次价'), value: t('按固定额度'), hint: t('未配置按次价：按次套餐按全局固定额度扣费') });
      }
    }
    return (
      <div className="mpg-drawer-price-grid">
        {cards.map((card) => (
          <div key={card.key} className={`mpg-drawer-price-card${card.dim ? ' is-dim' : ''}`}>
            <span className="mpg-drawer-price-label">{card.label}</span>
            {card.value == null ? (
              <span className="mpg-drawer-price-value mpg-drawer-muted" title={card.hint}>{t('未配置')}</span>
            ) : (
              <span className="mpg-drawer-price-value">{card.value}</span>
            )}
            {card.hint && card.value != null && <span className="mpg-drawer-price-hint">{card.hint}</span>}
          </div>
        ))}
      </div>
    );
  };

  /** 概览：价格明细 + 倍率公式 + 官方价对照 + 快捷操作。 */
  const overview = (): ReactNode => {
    const officialParts: string[] = [];
    const pushOfficial = (label: string, value: number | null | undefined): void => {
      const shown = toDisplayPrice(value, fx, '1m', false, currency);
      if (shown != null) officialParts.push(`${label} ${symbol}${formatPriceNumber(shown)}`);
    };
    pushOfficial(t('输入'), row.official_input_price);
    pushOfficial(t('输出'), row.official_output_price);
    pushOfficial(t('缓存'), row.official_cache_price);
    return (
      <>
        <section className="mpg-drawer-section" aria-label={t('价格明细')}>
          <h3>{t('价格明细')}</h3>
          {priceCards()}
          {!unpriced && !free && totalRatio !== 1 && (
            <p className="mpg-drawer-formula">
              {priceFormulaTitle(
                toDisplayPrice(row.input_price, fx, unit, false, currency) ?? 0,
                symbol,
                modelRatio,
                ratio,
                applyRatios(toDisplayPrice(row.input_price, fx, unit, false, currency), modelRatio, ratio) ?? 0,
                t,
              )}
            </p>
          )}
        </section>
        {!unpriced && (
          <section className="mpg-drawer-section" aria-label={t('倍率与官方价')}>
            <h3>{t('倍率与官方价')}</h3>
            <dl className="mpg-drawer-dl">
              <div>
                <dt>{t('计价类型')}</dt>
                <dd>{free ? t('免费') : pt === 'count' ? t('按次') : t('按量')}</dd>
              </div>
              <div>
                <dt>{t('模型倍率')}</dt>
                <dd>×{formatPriceNumber(modelRatio)}</dd>
              </div>
              <div>
                <dt>{t('本组倍率')}</dt>
                <dd>
                  {groupName ? `${groupName} ` : ''}×{formatPriceNumber(ratio)}
                </dd>
              </div>
              {pt === 'token' && (
                <div>
                  <dt>{t('官方价')}</dt>
                  <dd>
                    {officialParts.length === 0 ? (
                      <span className="mpg-drawer-muted">{t('未登记')}</span>
                    ) : (
                      <>
                        {officialParts.join(' / ')}
                        {deal && (
                          <span className="mpg-drawer-deal">
                            {' '}
                            · {t('本站实付约为官方价 {{discount}}', { discount: deal.label })}
                          </span>
                        )}
                      </>
                    )}
                  </dd>
                </div>
              )}
            </dl>
          </section>
        )}
        {accessActions && (
          <section className="mpg-drawer-section" aria-label={t('快捷操作')}>
            <h3>{t('快捷操作')}</h3>
            <div className="mpg-drawer-actions">{accessActions}</div>
            {onQuote && !admin && !managementView && !conflict && !catalogOnly && !unpriced && !delisted && (
              <button type="button" className="btn btn-outline btn-sm" onClick={() => onQuote(row.model_name)}>
                {t('费用试算')}
              </button>
            )}
          </section>
        )}
      </>
    );
  };

  const capabilityValue = row.capabilities && row.capabilities.length > 0 ? (
    <span className="mpg-drawer-chips">
      {row.capabilities.map((cap) => (
        <span key={cap} className="mpg-drawer-chip">{capabilityLabel(cap, t)}</span>
      ))}
    </span>
  ) : (
    <span className="mpg-drawer-muted">{t('暂无数据')}</span>
  );

  const tags = Array.isArray(row.tags) && row.tags.length > 0 ? row.tags : null;
  const endpoints = Array.isArray(row.endpoints) ? row.endpoints.filter((item) => typeof item === 'string' && item) : [];
  const capabilitiesTab = (): ReactNode => (
    <section className="mpg-drawer-section" aria-label={t('能力与上下文')}>
      <h3>{t('模型规格')}</h3>
      <dl className="mpg-drawer-dl">
        <div>
          <dt>{t('模型厂商')}</dt>
          <dd>{row.vendor ? row.vendor : <span className="mpg-drawer-muted">{t('暂无数据')}</span>}</dd>
        </div>
        <div>
          <dt>{t('上下文长度')}</dt>
          <dd>
            {row.context_length != null && Number.isFinite(row.context_length) && row.context_length > 0
              ? formatNumber(row.context_length, i18n.language)
              : <span className="mpg-drawer-muted">{t('暂无数据')}</span>}
          </dd>
        </div>
        <div>
          <dt>{t('最大输出')}</dt>
          <dd>
            {row.max_output_tokens != null && Number.isFinite(row.max_output_tokens) && row.max_output_tokens > 0
              ? formatNumber(row.max_output_tokens, i18n.language)
              : <span className="mpg-drawer-muted">{t('暂无数据')}</span>}
          </dd>
        </div>
        <div>
          <dt>{t('模型能力')}</dt>
          <dd>{capabilityValue}</dd>
        </div>
        <div>
          <dt>{t('标签')}</dt>
          <dd>
            {tags ? (
              <span className="mpg-drawer-chips">
                {tags.map((tag) => <span key={tag} className="mpg-drawer-chip">{tag}</span>)}
              </span>
            ) : (
              <span className="mpg-drawer-muted">{t('暂无数据')}</span>
            )}
          </dd>
        </div>
        <div>
          <dt>{t('接入端点')}</dt>
          <dd>
            {endpoints.length > 0 ? (
              <ul className="mpg-drawer-endpoints">
                {endpoints.map((path) => <li key={path}><code>{path}</code></li>)}
              </ul>
            ) : (
              <span className="mpg-drawer-muted">{t('暂无数据')}</span>
            )}
          </dd>
        </div>
      </dl>
    </section>
  );

  /** 模型价格可见性（真实字段；旧后端无 square_state 时由 listed/priced 推导）。 */
  const squareState = (): { label: string; hint: string } => {
    const state = typeof row.square_state === 'string' ? row.square_state : '';
    if (state === 'unlisted' || state === 'hidden' || (!state && delisted)) {
      return { label: t('已从模型价格隐藏'), hint: t('模型已下架：客户清单不展示，客户调用会被拒绝（403）。') };
    }
    if (state === 'unpriced' || (!state && unpriced)) {
      return { label: t('未定价（不展示）'), hint: t('尚未配价的模型不会出现在客户模型价格。') };
    }
    if (catalogOnly) {
      return { label: t('仅定价目录'), hint: t('当前公开快照没有此名称，无法从这里确认渠道绑定或客户可用性。') };
    }
    return { label: t('在模型价格展示'), hint: t('已定价且已上架，客户在模型价格可见并可调用。') };
  };

  const perfTab = (): ReactNode => {
    const square = squareState();
    const data: ModelPerfMetricsData | undefined = perfQuery.data;
    const summary = data?.summary ?? null;
    const series = Array.isArray(data?.series) ? data.series : [];
    return (
      <>
        <section className="mpg-drawer-section" aria-label={t('模型价格可见性')}>
          <h3>{t('模型价格可见性')}</h3>
          <dl className="mpg-drawer-dl">
            <div>
              <dt>{t('展示状态')}</dt>
              <dd>
                <strong>{square.label}</strong>
                <span className="mpg-drawer-hint">{square.hint}</span>
                {managementView && row.square_state && (
                  <span className="mpg-drawer-hint">{t('原始标记：{{state}}', { state: String(row.square_state) })}</span>
                )}
              </dd>
            </div>
            {conflict && (
              <div>
                <dt>{t('价格冲突')}</dt>
                <dd>{t('同名价格记录不一致，已暂停显示价格与编辑。')}</dd>
              </div>
            )}
          </dl>
        </section>
        <section className="mpg-drawer-section" aria-label={t('性能统计')}>
          <h3>
            {t('性能统计')}
            <small className="mpg-drawer-h3-note">{t('最近 24 小时真实请求')}</small>
            <button
              type="button"
              className="mpg-drawer-refresh"
              aria-label={t('刷新性能统计')}
              disabled={perfQuery.isFetching}
              onClick={() => void perfQuery.refetch()}
            >
              <RefreshCw size={13} aria-hidden="true" />
            </button>
          </h3>
          {perfQuery.isLoading ? (
            <p className="mpg-drawer-muted">{t('加载中...')}</p>
          ) : perfQuery.isError || !data ? (
            <div className="mpg-drawer-empty" role="status">
              <strong>{t('暂无数据')}</strong>
              <span>{t('性能统计暂不可用（后端未提供或加载失败）。')}</span>
            </div>
          ) : summary == null ? (
            <div className="mpg-drawer-empty" role="status">
              <strong>{t('暂无数据')}</strong>
              <span>
                {data.sample_size < data.min_samples
                  ? t('最近 24 小时请求样本不足（{{size}} / {{min}} 条），暂不展示性能指标。', {
                      size: formatMetricValue(data.sample_size, 0),
                      min: formatMetricValue(data.min_samples, 0),
                    })
                  : t('最近 24 小时暂无真实请求统计。')}
              </span>
            </div>
          ) : (
            <>
              <div className="mpg-drawer-stats">
                <div className="mpg-drawer-stat">
                  <span>{t('成功率')}</span>
                  <strong>{summary.success_rate != null ? `${formatMetricValue(summary.success_rate, 1)}%` : '—'}</strong>
                </div>
                <div className="mpg-drawer-stat">
                  <span>{t('平均延迟')}</span>
                  <strong>{summary.avg_latency_ms != null ? `${formatMetricValue(summary.avg_latency_ms, 0)} ms` : '—'}</strong>
                </div>
                <div className="mpg-drawer-stat">
                  <span>{t('首字延迟')}</span>
                  <strong>{summary.avg_ttft_ms != null ? `${formatMetricValue(summary.avg_ttft_ms, 0)} ms` : '—'}</strong>
                </div>
                <div className="mpg-drawer-stat">
                  <span>{t('吞吐')}</span>
                  <strong>{summary.avg_tps != null ? `${formatMetricValue(summary.avg_tps, 1)} tok/s` : '—'}</strong>
                </div>
                <div className="mpg-drawer-stat">
                  <span>{t('请求数')}</span>
                  <strong>{formatMetricValue(summary.request_count, 0)}</strong>
                </div>
              </div>
              <p className="mpg-drawer-hint">
                {t('仅统计真实请求日志；成功率为 2xx/3xx 占比。')}
                {data.sampled ? ` ${t('日志扫描达到上限，统计为采样结果。')}` : ''}
              </p>
              {series.length > 0 && (
                <div className="mpg-drawer-series-wrap">
                  <table className="mpg-drawer-series">
                    <thead>
                      <tr>
                        <th>{t('时间')}</th>
                        <th className="ta-right">{t('请求数')}</th>
                        <th className="ta-right">{t('成功率')}</th>
                        <th className="ta-right">{t('平均延迟')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {series.map((point) => (
                        <tr key={point.ts}>
                          <td>{formatClock(point.ts, i18n.language)}</td>
                          <td className="ta-right">{formatMetricValue(point.request_count, 0)}</td>
                          <td className="ta-right">
                            {point.success_rate != null ? `${formatMetricValue(point.success_rate, 1)}%` : '—'}
                          </td>
                          <td className="ta-right">
                            {point.avg_latency_ms != null ? `${formatMetricValue(point.avg_latency_ms, 0)} ms` : '—'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </>
          )}
        </section>
      </>
    );
  };

  return createPortal(
    <div
      className="mpg-drawer-overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) handleClose();
      }}
    >
      <div
        ref={containerRef}
        className="mpg-drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
      >
        <header className="mpg-drawer-head">
          <ModelIcon model={row.model_name} vendor={row.vendor} />
          <div className="mpg-drawer-head-main">
            <h2 id={titleId} className="mpg-drawer-title">{row.model_name}</h2>
            {badges && <div className="mpg-drawer-badges">{badges}</div>}
          </div>
          <button
            type="button"
            className="mpg-drawer-close"
            aria-label={t('关闭')}
            onClick={handleClose}
          >
            <X size={18} aria-hidden="true" />
          </button>
        </header>
        <div className="mpg-drawer-tabs" role="tablist" aria-label={t('模型详情分栏')}>
          {DRAWER_TABS.map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              id={`${tablistRef}-${key}`}
              aria-selected={tab === key}
              aria-controls={`${tablistRef}-panel`}
              className={`mpg-drawer-tab${tab === key ? ' active' : ''}`}
              onClick={() => setTab(key)}
            >
              {t(label)}
            </button>
          ))}
        </div>
        <div
          className="mpg-drawer-body"
          role="tabpanel"
          id={`${tablistRef}-panel`}
          aria-labelledby={`${tablistRef}-${tab}`}
        >
          {tab === 'overview' && overview()}
          {tab === 'capabilities' && capabilitiesTab()}
          {tab === 'performance' && perfTab()}
        </div>
      </div>
    </div>,
    document.body,
  );
}
