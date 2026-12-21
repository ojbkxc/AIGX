import QuotaAmount from '../QuotaAmount';
import { lazy, Suspense, useId, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { Activity, ArrowUpRight, Cable, MessageSquare, Wallet } from 'lucide-react';
import { api } from '../../api';
import { getToken } from '../../api/auth-session';
import { fmtInt, fmtTokenExact, fmtTokens, formatCurrency, formatDateTime } from '../../lib/format';
import { useQuotaRate } from '../../lib/quotaRate';
import { readWalletQuota } from '../../lib/wallet-quota';
import './CustomerDashboard.css';
// 客户首页的卡片/网格骨架一直在 pages/Dashboard.css 里；按角色拆包后只有管理端
// 还 import 它，客户首页失去全部布局规则（卡片框、两列网格、用量摘要），
// 线上表现为「文字全挤成一列」。基样式必须跟着客户面板一起加载。
import '../../pages/Dashboard.css';
import type { DailyTrendRow, OverviewData } from '../../hooks/useDashboard';
import PageHeader from '../PageHeader';
import { Button } from '../ui';
import RangeSwitcher, { rangeLabel, readCustomRange, windowOf, type RangeKey } from './RangeSwitcher';
// 趋势面板（含图表）只在用户展开「查看用量趋势」时才需要；单独分包，
// 首页首屏不加载图表库代码。
const ConsumptionPanel = lazy(() => import('./TrendPanels').then((mod) => ({ default: mod.ConsumptionPanel })));
import CustomerKeyCopy, { useCopyableKeys } from './CustomerKeyCopy';
import GettingStartedCard from './GettingStartedCard';
import DashboardInvitationCard from './DashboardInvitationCard';
import { currentCustomerPlans } from './customer-plan-summary';
import { readLogLinkFilters } from '../../lib/log-filter-link';
import { requestLogFiltersQuery } from '../../lib/request-log-query';
import { OPEN_ONBOARDING_EVENT } from '../../lib/onboarding';

type CustomerOverview = OverviewData & { effective_window?: unknown };

function customerUsageLogPath(raw: unknown): string {
  if (typeof raw !== 'object' || raw === null) return '/logs?range=all';
  const { start_date, end_date, start_unix, end_unix } = raw as Record<string, unknown>;
  if (typeof start_date !== 'string' || typeof end_date !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}$/.test(start_date) || !/^\d{4}-\d{2}-\d{2}$/.test(end_date) ||
      !Number.isSafeInteger(start_unix) || !Number.isSafeInteger(end_unix) || start_date > end_date) {
    return '/logs?range=all';
  }
  const params = new URLSearchParams({ start: start_date, end: end_date });
  const { start, end } = readLogLinkFilters(params);
  if (!start || !end) return '/logs?range=all';
  const query = requestLogFiltersQuery({ user: '', channel: '', model: '', status: '', client: '', keyword: '', start, end });
  // The existing Logs contracts interpret civil dates in the viewer's local timezone.
  // Only advertise an exact drill-down when both inclusive instants survive that round trip.
  return query.start === start_unix && query.end === end_unix
    ? `/logs?${params.toString()}` : '/logs?range=all';
}


const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

function ownerId(id: unknown): string {
  return typeof id === 'string' && id.trim() ? id : typeof id === 'number' && Number.isSafeInteger(id) ? String(id) : '';
}

export default function CustomerDashboard(): JSX.Element {
  const { t, i18n } = useTranslation();
  const lang = i18n.language;
  const rate = useQuotaRate().rate;
  const instance = useId();
  const [range, setRange] = useState<RangeKey>('1');
  const [modelsOpen, setModelsOpen] = useState(false);
  const [copyStatus, setCopyStatus] = useState<'copied' | 'unavailable'>();
  const baseUrl = typeof window === 'undefined' ? '' : `${window.location.origin}/v1`;
  const [custom, setCustom] = useState(readCustomRange);
  const [chartOpen, setChartOpen] = useState(false);
  const win = useMemo(() => windowOf(range, custom), [range, custom]);
  const label = rangeLabel(range, custom, t);
  const dataSource = ['dashboard', 'customer', instance] as const;
  const account = useQuery({
    queryKey: [...dataSource, 'account'],
    queryFn: async () => {
      const session = getToken();
      const res = await api.getMe();
      if (!session || session !== getToken() || res.success !== true || !res.data) throw new Error();
      const owner = ownerId(res.data.id);
      if (!owner) throw new Error();
      return {
        owner,
        wallet: readWalletQuota(res.data),
        unlimited: res.data.quota === null && res.data.remaining === null,
        used: finite(res.data.used_quota) ? res.data.used_quota : undefined,
      };
    },
    gcTime: 0,
    retry: false,
  });
  const usage = useQuery({
    queryKey: [...dataSource, 'usage', win],
    queryFn: async (): Promise<CustomerOverview> => {
      const session = getToken();
      const res = await api.getReportOverview(win);
      if (!session || session !== getToken() || res.success !== true || !res.data) throw new Error();
      return res.data as CustomerOverview;
    },
    gcTime: 0,
    retry: false,
  });
  const trend = useQuery({
    queryKey: [...dataSource, 'trend', win],
    queryFn: async (): Promise<DailyTrendRow[]> => {
      const session = getToken();
      const res = await api.getReportDailyTrend(win);
      if (!session || session !== getToken() || res.success !== true || !Array.isArray(res.data)) throw new Error();
      return res.data as DailyTrendRow[];
    },
    enabled: chartOpen,
    gcTime: 0,
    retry: false,
  });

  const owner = account.isSuccess ? account.data.owner : '';
  const copyableKeys = useCopyableKeys(owner);
  const hasRequests = usage.isSuccess
    ? (typeof usage.data.total_requests === 'number' && usage.data.total_requests > 0)
    : undefined;
  const hasUsableKey = owner && copyableKeys.isSuccess ? copyableKeys.data.length > 0 : undefined;
  const subscriptions = useQuery({
    queryKey: [...dataSource, 'subscriptions', owner],
    enabled: Boolean(owner),
    queryFn: async ({ signal }) => {
      const session = getToken();
      const res = await api.subscriptionSelf(signal);
      if (!session || session !== getToken() || res.success !== true || !Array.isArray(res.data)) throw new Error();
      return currentCustomerPlans(res.data, owner, Math.floor(Date.now() / 1000));
    },
    gcTime: 0,
    retry: false,
  });
  const models = useQuery({
    queryKey: [...dataSource, 'recent-models', owner],
    enabled: Boolean(owner) && modelsOpen,
    queryFn: async () => {
      const session = getToken();
      const res = await api.getReportModels({ days: 7 });
      if (!session || session !== getToken() || res.success !== true || !Array.isArray(res.data)) throw new Error();
      return res.data
        .flatMap((row) => typeof row?.model === 'string' && row.model.trim() && finite(row.count) && row.count > 0
          ? [{ name: row.model, count: row.count }] : [])
        .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
        .slice(0, 5);
    },
    gcTime: 0,
    retry: false,
  });

  async function copyBase() {
    if (!baseUrl || !navigator.clipboard?.writeText) return setCopyStatus('unavailable');
    try {
      await navigator.clipboard.writeText(baseUrl);
      setCopyStatus('copied');
    } catch {
      setCopyStatus('unavailable');
    }
  }

  const wallet = account.isSuccess ? account.data.wallet : undefined;
  const balance = wallet?.available;
  const actual = usage.isSuccess ? usage.data : undefined;
  const usageLogPath = customerUsageLogPath(actual?.effective_window);
  const tokenCount = finite(actual?.input_tokens) && finite(actual?.output_tokens)
    ? actual.input_tokens + actual.output_tokens : undefined;
  const summary = [
    { label: t('总请求数'), value: actual?.total_requests },
    { label: t('消耗额度'), value: actual?.total_cost, isQuota: true },
    { label: t('总 Token'), value: tokenCount, isTokens: true },
  ];
  const tokenCompact = fmtTokens(tokenCount, lang);
  const tokenExact = fmtTokenExact(tokenCount, lang);
  // Keep loading, failed, unlimited, and true zero balances visibly distinct.
  const balanceDisplay = balance !== undefined ? <QuotaAmount value={balance} showExact />
    : account.isSuccess && account.data.unlimited ? t('未设限额') : '—';

  return (
    <div className="dashboard-page customer-home">
      <PageHeader
        title={t('仪表盘')}
        subtitle={t('查看我的额度和用量，或接入 API。')}
        actions={<Button size="sm" variant="outline" onClick={() => window.dispatchEvent(new Event(OPEN_ONBOARDING_EVENT))}>{t('新手引导')}</Button>}
      />
      <div className="customer-home-start">
        <GettingStartedCard hasUsableKey={hasUsableKey} hasRequests={hasRequests} />
        <section className="customer-home-card customer-wallet" aria-labelledby="customer-balance-heading">
          <h2 id="customer-balance-heading"><Wallet size={18} aria-hidden="true" />{t('钱包可用额度')}</h2>
          <p className="customer-home-balance">{balanceDisplay}</p>
          {balance !== undefined && <p>{t('不含套餐额度，已扣除在途预留。')}</p>}
          <div className="customer-home-actions">
            <Link className="btn btn-primary btn-sm" to="/wallet?tab=topup">{t('钱包充值')}</Link>
            <Link to="/my-orders">{t('我的订单')}</Link>
          </div>
          {wallet?.reserved && wallet.reserved !== '0' && (
            <p>{t('在途预留额度')} <QuotaAmount value={wallet.reserved} unit /></p>
          )}
          {wallet?.estimateInput !== undefined && rate != null && (
            <p>{t('按当前倍率估算：{{amount}}，非现金余额', {
              amount: formatCurrency(wallet.estimateInput / rate, lang, 'CNY'),
            })}</p>
          )}
          {account.isPending && <p role="status">{t('正在读取配额…')}</p>}
          {account.isError && <p role="alert">{t('配额信息读取失败')}{' '}
            <Button size="sm" variant="outline" onClick={() => void account.refetch()}>{t('重试')}</Button>
          </p>}
          {account.isSuccess && balance === undefined && !account.data.unlimited && <p>{t('暂未返回可用额度')}</p>}
          {account.isSuccess && finite(account.data.used) && (
            <p>{t('累计已用')} <QuotaAmount value={account.data.used} unit /></p>
          )}
        </section>
        <section className="customer-home-card" aria-labelledby="customer-connect-heading">
          <h2 id="customer-connect-heading"><Cable size={18} aria-hidden="true" />{t('接入 API')}</h2>
          <nav className="customer-home-actions customer-connect-path" aria-label={t('接入与用量')}>
            <Link className="btn btn-primary btn-sm" to="/keys">{t('快速接入')}</Link>
            <Link to="/pricing">{t('模型价格')}</Link>
            <Link to="/logs">{t('用量日志')}</Link>
          </nav>
          <p>{t('下面是 OpenAI 兼容客户端的地址。Anthropic SDK / Claude Code 的地址请看接入文档。')}</p>
          <div className="customer-api-address">
            <code>{baseUrl}</code>
            <Button type="button" size="sm" variant="outline" onClick={() => void copyBase()}>{t('复制 API 地址')}</Button>
          </div>
          {copyStatus === 'copied' && <p role="status">{t('API 地址已复制')}</p>}
          {copyStatus === 'unavailable' && <p role="alert">{t('无法自动复制，请手动复制上方地址。')}</p>}

          {account.isSuccess ? <CustomerKeyCopy key={account.data.owner} owner={account.data.owner} /> : (
            <div className="customer-home-actions"><Link to="/keys">{t('管理 API 密钥')}</Link></div>
          )}
          <div className="customer-home-actions customer-connect-links">
            <Link to="/keys?tab=docs">{t('API 接入文档')}<ArrowUpRight size={13} aria-hidden="true" /></Link>
            <Link to="/chat"><MessageSquare size={14} aria-hidden="true" />{t('打开聊天')}</Link>
          </div>
        </section>
      </div>

      <section className="customer-home-card" aria-labelledby="customer-usage-heading">
        <div className="customer-usage-header">
          <h2 id="customer-usage-heading"><Activity size={18} aria-hidden="true" />{t('我的用量')}{range === '1' ? <span className="customer-today-badge" aria-hidden="true">{t('今日')}</span> : null}</h2>
          <RangeSwitcher range={range} custom={custom} onChange={setRange} onCustomChange={setCustom} />
        </div>
        {usage.isPending && <p role="status">{t('正在读取用量…')}</p>}
        {usage.isError && <p role="alert">{t('概览加载失败')}{' '}
          <Button size="sm" variant="outline" onClick={() => void usage.refetch()}>{t('重试')}</Button>
        </p>}
        {actual && <dl className="customer-usage-summary">
          {summary.map((row) => <div key={row.label}><dt>{row.label}</dt><dd>
            {row.isQuota ? <QuotaAmount value={row.value} /> : row.isTokens ? <>
              <span>{tokenCompact}</span>
              {tokenCompact !== tokenExact && <small className="customer-token-exact">{tokenExact}</small>}
            </> : finite(row.value) ? fmtInt(row.value, lang) : '—'}
          </dd></div>)}
        </dl>}
        <div className="customer-home-actions">
          <Link to={usageLogPath}>
            {t(usageLogPath === '/logs?range=all' ? '查看全部用量日志' : '查看该时段的用量日志')}
            <ArrowUpRight size={13} aria-hidden="true" />
          </Link>
        </div>
        <details className="customer-trend" onToggle={(event) => setChartOpen(event.currentTarget.open)}>
          <summary>{t('查看用量趋势')}</summary>
          {chartOpen && <Suspense fallback={<p role="status">{t('加载中…')}</p>}><ConsumptionPanel query={trend} daily={trend.data ?? []} lang={lang} rLabel={label} /></Suspense>}
        </details>
      </section>

      <div className="customer-home-start">
        <section className="customer-home-card" aria-labelledby="customer-plan-heading">
          <h2 id="customer-plan-heading">{t('我的订阅')}</h2>
          {owner && subscriptions.isPending && <p role="status">{t('正在读取订阅…')}</p>}
          {(account.isError || subscriptions.isError) && <p role="alert">{t('订阅信息暂不可用')}{' '}
            <Button size="sm" variant="outline" onClick={() => void (account.isError ? account.refetch() : subscriptions.refetch())}>{t('重试')}</Button>
          </p>}
          {owner && subscriptions.isSuccess && subscriptions.data.length === 0 && <p>{t('暂无生效套餐')}</p>}
          {owner && subscriptions.isSuccess && subscriptions.data.length > 0 && (
            <ul className="customer-mini-list">
              {subscriptions.data.slice(0, 3).map((plan) => <li key={plan.id}>
                <b>{plan.name || t('订阅套餐')}</b>
                <span>{t('剩余额度')}:{' '}
                  {plan.quota.kind === 'quota' ? <QuotaAmount value={plan.quota.remaining} unit />
                    : t(plan.quota.kind === 'unlimited' ? '未设限额' : '待确认')}</span>
                <span>{t('到期时间')}: {formatDateTime(plan.expires, lang)}</span>
              </li>)}
            </ul>
          )}
          <div className="customer-home-actions"><Link to="/wallet?tab=subscriptions">{t('查看全部订阅')}</Link></div>
        </section>
        <section className="customer-home-card" aria-labelledby="customer-models-heading">
          <h2 id="customer-models-heading">{t('近 7 日常用模型')}</h2>
          <details className="customer-trend" onToggle={(event) => setModelsOpen(event.currentTarget.open)}>
            <summary>{t('查看常用模型')}</summary>
            {modelsOpen && owner && models.isPending && <p role="status">{t('正在读取用量…')}</p>}
            {modelsOpen && (account.isError || models.isError) && <p role="alert">{t('概览加载失败')}{' '}
              <Button size="sm" variant="outline" onClick={() => void (account.isError ? account.refetch() : models.refetch())}>{t('重试')}</Button>
            </p>}
            {modelsOpen && owner && models.isSuccess && (models.data.length === 0
              ? <p>{t('近 7 日无模型使用记录')}</p>
              : <ul className="customer-mini-list">
                {models.data.map((model) => <li key={model.name}><b>{model.name}</b><span>{t('总请求数')}: {fmtInt(model.count, lang)}</span></li>)}
              </ul>)}
          </details>
        </section>
      </div>
      <DashboardInvitationCard />
    </div>
  );
}
