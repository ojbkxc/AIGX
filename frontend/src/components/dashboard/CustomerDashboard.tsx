import QuotaAmount from '../QuotaAmount';
import { useId, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { ArrowUpRight, MessageSquare } from 'lucide-react';
import { api } from '../../api';
import { getToken } from '../../api/auth-session';
import { fmtInt, formatCurrency } from '../../lib/format';
import { useQuotaRate } from '../../lib/quotaRate';
import type { DailyTrendRow, OverviewData } from '../../hooks/useDashboard';
import PageHeader from '../PageHeader';
import { Button } from '../ui';
import RangeSwitcher, { rangeLabel, readCustomRange, windowOf, type RangeKey } from './RangeSwitcher';
import { ConsumptionPanel } from './TrendPanels';
import CustomerKeyCopy from './CustomerKeyCopy';
import DashboardInvitationCard from './DashboardInvitationCard';

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

function ownerId(id: unknown): string {
  return typeof id === 'string' && id.trim() ? id : typeof id === 'number' && Number.isSafeInteger(id) ? String(id) : '';
}

export default function CustomerDashboard(): JSX.Element {
  const { t, i18n } = useTranslation();
  const lang = i18n.language;
  const rate = useQuotaRate().rate;
  const instance = useId();
  const [range, setRange] = useState<RangeKey>('7');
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
        balance: finite(res.data.remaining) ? res.data.remaining : undefined,
        unlimited: res.data.quota === null && res.data.remaining === null,
        used: finite(res.data.used_quota) ? res.data.used_quota : undefined,
      };
    },
    gcTime: 0,
    retry: false,
  });
  const usage = useQuery({
    queryKey: [...dataSource, 'usage', win],
    queryFn: async (): Promise<OverviewData> => {
      const session = getToken();
      const res = await api.getReportOverview(win);
      if (!session || session !== getToken() || res.success !== true || !res.data) throw new Error();
      return res.data as OverviewData;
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

  const balance = account.isSuccess ? account.data.balance : undefined;
  const actual = usage.isSuccess ? usage.data : undefined;
  const tokenCount = finite(actual?.input_tokens) && finite(actual?.output_tokens)
    ? actual.input_tokens + actual.output_tokens : undefined;
  const summary = [
    { label: t('总请求数'), value: actual?.total_requests },
    { label: t('消耗额度'), value: actual?.total_cost, isQuota: true },
    { label: t('总 Token'), value: tokenCount },
  ];
  // Keep loading, failed, unlimited, and true zero balances visibly distinct.
  const balanceDisplay = balance !== undefined ? <QuotaAmount value={balance} showExact />
    : account.isSuccess && account.data.unlimited ? t('未设限额') : '—';

  return (
    <div className="dashboard-page customer-home">
      <PageHeader title={t('仪表盘')} subtitle={t('查看我的额度和用量，或接入 API。')} />
      <div className="customer-home-start">
        <section className="customer-home-card" aria-labelledby="customer-balance-heading">
          <h2 id="customer-balance-heading">{t('可用额度')}</h2>
          <p className="customer-home-balance">{balanceDisplay}</p>
          {balance !== undefined && rate != null && (
            <p>{t('折合约 {{amount}}', { amount: formatCurrency(balance / rate, lang, 'CNY') })}</p>
          )}
          {account.isPending && <p role="status">{t('正在读取配额…')}</p>}
          {account.isError && <p role="alert">{t('配额信息读取失败')}{' '}
            <Button size="sm" variant="outline" onClick={() => void account.refetch()}>{t('重试')}</Button>
          </p>}
          {account.isSuccess && balance === undefined && !account.data.unlimited && <p>{t('暂未返回可用额度')}</p>}
          {account.isSuccess && finite(account.data.used) && (
            <p>{t('累计已用')} <QuotaAmount value={account.data.used} unit /></p>
          )}
          <div className="customer-home-actions">
            <Link className="btn btn-primary btn-sm" to="/wallet">{t('钱包充值')}</Link>
            <Link to="/my-orders">{t('我的订单')}</Link>
          </div>
        </section>
        <section className="customer-home-card" aria-labelledby="customer-connect-heading">
          <h2 id="customer-connect-heading">{t('接入 API')}</h2>
          <p>{t('复制自己的密钥，并按接入文档配置客户端。')}</p>
          {account.isSuccess ? <CustomerKeyCopy key={account.data.owner} owner={account.data.owner} /> : (
            <div className="customer-home-actions"><Link to="/keys">{t('管理 API 密钥')}</Link></div>
          )}
          <div className="customer-home-actions customer-connect-links">
            <Link to="/keys?tab=docs">{t('API 接入文档')}<ArrowUpRight size={13} aria-hidden="true" /></Link>
            <Link to="/chat"><MessageSquare size={14} aria-hidden="true" />{t('打开聊天')}</Link>
          </div>
        </section>
      </div>

      <DashboardInvitationCard />

      <section className="customer-home-card" aria-labelledby="customer-usage-heading">
        <div className="customer-usage-header">
          <h2 id="customer-usage-heading">{t('我的用量')}</h2>
          <RangeSwitcher range={range} custom={custom} onChange={setRange} onCustomChange={setCustom} />
        </div>
        {usage.isPending && <p role="status">{t('正在读取用量…')}</p>}
        {usage.isError && <p role="alert">{t('概览加载失败')}{' '}
          <Button size="sm" variant="outline" onClick={() => void usage.refetch()}>{t('重试')}</Button>
        </p>}
        {actual && <dl className="customer-usage-summary">
          {summary.map((row) => <div key={row.label}><dt>{row.label}</dt><dd>{row.isQuota ? <QuotaAmount value={row.value} /> : finite(row.value) ? fmtInt(row.value, lang) : '—'}</dd></div>)}
        </dl>}
        <div className="customer-home-actions">
          <Link to="/logs">{t('用量日志')}<ArrowUpRight size={13} aria-hidden="true" /></Link>
          <Link to="/pricing">{t('模型价格')}</Link>
        </div>
        <details className="customer-trend" onToggle={(event) => setChartOpen(event.currentTarget.open)}>
          <summary>{t('查看用量趋势')}</summary>
          {chartOpen && <ConsumptionPanel query={trend} daily={trend.data ?? []} lang={lang} rLabel={label} />}
        </details>
      </section>
    </div>
  );
}
