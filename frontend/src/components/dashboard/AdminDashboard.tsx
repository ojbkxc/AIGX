// Administrator operations dashboard. Customers get a separate, self-scoped
// home that does not mount or request any of these operations panels.
import { useQuotaRate } from '../../lib/quotaRate';
import { useMemo, useState } from 'react';
import { useAutoRefresh } from '../../hooks/useAutoRefresh';
import PageAutoRefreshControl from '../PageAutoRefreshControl';
import { useTranslation } from 'react-i18next';
import { CalendarDays, FileText, KeyRound, Layers, Server, Settings2, Ticket, Users } from 'lucide-react';
import { Link } from 'react-router-dom';
import { useIsFetching, useQueryClient } from '@tanstack/react-query';
import type { ReportWindow } from '../../api';
import { SkeletonCards, Tabs } from '../ui';
import PageHeader from '../PageHeader';
import ReportSettingsPanel from '../ReportSettingsPanel';
import { fmtTokens, nameColorMap, toCsv, downloadText } from '../../lib/format';
import PanelWrap from './PanelWrap';
import RangeSwitcher, { initialRange, rangeLabel as rangeLabelOf, windowOf, readCustomRange, type RangeKey } from './RangeSwitcher';
import StatCards from './StatCards';
import TopSources from './TopSources';
import TopClients from './TopClients';
import UserRanking from './UserRanking';
import ChannelHealth from './ChannelHealth';
import LiveCards from './LiveCards';
import AnomalyAlerts from './AnomalyAlerts';
import GatewaySetup from './GatewaySetup';
import DashboardSection from './DashboardSection';
import {
  CachePanels, ConsumptionPanel, HeatmapPanel, ModelPanels, TokenTrendPanel,
} from './TrendPanels';
import {
  useCacheRates, useCacheSavings, useCacheTrend24h, useChannelHealth as useChannelHealthQ,
  useDailyTrend, useHeatmap, useLimits, useOverview, useRealtime,
  useReportModels, useTodayTokens, useTokenTrend, useTopClients, useTopSources, useUsageSummary, useUserRanking,
} from '../../hooks/useDashboard';
import { drillRangeOf } from '../report/logs-drilldown';
import { OPEN_ONBOARDING_EVENT } from '../../lib/onboarding';
import '../../pages/Dashboard.css';
import '../../pages/AdminActions.css';

function RefreshIcon({ spinning }: { spinning: boolean }): JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"
      style={spinning ? { animation: 'spin 0.9s linear infinite' } : undefined}>
      <polyline points="23 4 23 10 17 10" />
      <polyline points="1 20 1 14 7 14" />
      <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" />
    </svg>
  );
}

export default function AdminDashboard(): JSX.Element {
  useQuotaRate();
  const { t, i18n } = useTranslation();
  const lang = i18n.language;
  const queryClient = useQueryClient();
  const fetching = useIsFetching({ queryKey: ['dashboard'] });
  const scope = 'all' as const;

  const [range, setRange] = useState<RangeKey>(() => initialRange());
  const [custom, setCustom] = useState(() => readCustomRange());
  // 窄屏默认折叠低频分组（健康/缓存/分布/排行），桌面保持全部展开。
  // 只是初始值，用户点「展开」后不受影响；不持久化（旋转/刷新不丢手动操作）。
  const [compactViewport] = useState(() => !!window.matchMedia?.('(max-width: 767px)').matches);
  // 「报表面板 / 报表设置」两视图（报表设置迁自「系统设置 → 报表」，仅管理员）。
  const [view, setView] = useState<'report' | 'settings'>('report');
  const win = useMemo(() => windowOf(range, custom), [range, custom]);
  const rLabel = rangeLabelOf(range, custom, t);

  // 环比上期窗口：与当前窗口等长、紧贴其前一段（StatCards prev 用，#11 趋势接线）。
  // {days:N} 视为「含今天的 N 天」，上期 = [today-2N+1, today-N]；custom 档整段
  // 前移一个窗长。算不出（窗口非法）返回 null → prev 查询禁用，delta 自动缺省。
  const prevWin = useMemo<ReportWindow | null>(() => {
    const pad2 = (n: number): string => (n < 10 ? `0${n}` : String(n));
    if (typeof win.days === 'number' && win.days > 0) {
      const n = win.days;
      const keyOf = (d: Date): string =>
        `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
      const end = new Date();
      end.setDate(end.getDate() - n);
      const start = new Date();
      start.setDate(start.getDate() - (2 * n - 1));
      return { start: keyOf(start), end: keyOf(end) };
    }
    if (win.start && win.end) {
      const utcMs = (s: string): number => {
        const [y, m, d] = s.split('-').map(Number);
        return Date.UTC(y, m - 1, d);
      };
      const len = Math.round((utcMs(win.end) - utcMs(win.start)) / 86400000) + 1;
      if (len <= 0) return null;
      const shift = (s: string): string => {
        const d = new Date(utcMs(s) - len * 86400000);
        return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
      };
      return { start: shift(win.start), end: shift(win.end) };
    }
    return null;
  }, [win]);

  // The administrator's report is disabled while editing report settings.
  const report = { scope, enabled: view === 'report' };
  const overviewQ = useOverview(win, report);
  // 上期概览（环比 delta 数据源）：窗口紧跟当前段之前，取不到时禁用不发请求
  const prevOverviewQ = useOverview(prevWin ?? win, { enabled: report.enabled && prevWin != null, scope });
  const savingsQ = useCacheSavings(win, report);
  const dailyQ = useDailyTrend(win, report);
  const tokenTrendQ = useTokenTrend(win, report);
  const modelsQ = useReportModels(win, report);
  const ratesQ = useCacheRates(win, report);
  const trend24Q = useCacheTrend24h(report);
  const heatmapQ = useHeatmap({ days: 365 }, report);
  const sourcesQ = useTopSources(win, report);
  const clientsQ = useTopClients(win, report);
  const userRankQ = useUserRanking(win, report);
  const healthQ = useChannelHealthQ(win, report);
  const realtimeQ = useRealtime(report);
  const todayQ = useTodayTokens(report);
  const usageQ = useUsageSummary(report);
  const limitsQ = useLimits(report);

  // 同一轮尚未结束时让请求继续，避免慢面板被频繁刷新反复取消。
  const refreshControl = useAutoRefresh('reportAutoRefresh', () =>
    queryClient.refetchQueries({ queryKey: ['dashboard'], type: 'active' }, { cancelRefetch: false }),
  report.enabled);

  const ov = overviewQ.data;
  const savings = savingsQ.data;
  const daily = useMemo(() => dailyQ.data ?? [], [dailyQ.data]);
  // 总请求 sparkline 序列（StatCards series）：直接用每日请求数
  const reqSeries = useMemo(() => daily.map((d) => d.count ?? 0), [daily]);
  const models = useMemo(() => modelsQ.data ?? [], [modelsQ.data]);
  const health = healthQ.data ?? [];
  const rt = realtimeQ.data;
  const ts = todayQ.data;
  const us = usageQ.data;
  const lm = limitsQ.data;

  // 趋势面板的逐日行改由 ConsumptionPanel 自己按指标（消费/Token/请求数）派生
  // —— 指标切换要换整列读数，放在页面层会让这页每加一个指标就多一个 memo。
  // 这里只留「下钻窗口」：点客户端榜的行要跳 /logs 并带上同一段时间。
  const drillRange = useMemo(() => drillRangeOf(win), [win]);

  // 环形图按 token 分片（A2A donutView 口径）：扇区角表达相对占比、中心给
  // 共同分母（总 token）、图例每行是绝对量 + 占比 —— 只看角度读不出量级，
  // 而这正是运维要问的「这段是 1.2 亿还是 1200 万」。
  const tokenOf = (m: { input_tokens?: number; output_tokens?: number }): number =>
    (m.input_tokens ?? 0) + (m.output_tokens ?? 0);
  const donutData = useMemo(() => models.map((m) => {
    const value = tokenOf(m);
    return {
      name: m.model ?? '—',
      value,
      labelValue: fmtTokens(value, lang),
    };
  }), [models, lang]);
  const donutColors = useMemo(() => nameColorMap(models, (m) => m.model ?? '', tokenOf), [models]);
  const modelTotalTokens = useMemo(() => models.reduce((s, m) => s + tokenOf(m), 0), [models]);

  // 供应商饼图（A2A 双饼图的第二张）：数据源就是 Top 供应商榜的 tokens。
  // 个人口径 tokens 恒为 null（后端不给个人 token 读数），此时这张图不该出现。
  const providerRows = useMemo(() => sourcesQ.data ?? [], [sourcesQ.data]);
  const providerDonut = useMemo(() => providerRows.map((s) => ({
    name: s.name?.trim() || '—',
    value: s.tokens ?? 0,
    labelValue: fmtTokens(s.tokens ?? 0, lang),
  })), [providerRows, lang]);
  const providerColors = useMemo(
    () => nameColorMap(providerRows, (s) => s.name ?? '', (s) => s.tokens ?? 0),
    [providerRows],
  );
  const providerTotalTokens = useMemo(
    () => providerRows.reduce((s, r) => s + (r.tokens ?? 0), 0),
    [providerRows],
  );

  const monthlyUsed = lm?.monthly_used ?? 0;
  const monthlyLimit = lm?.monthly_limit ?? null;

  const refresh = (): void => {
    void queryClient.invalidateQueries({ queryKey: ['dashboard'] });
  };
  const exportCsv = (): void => {
    downloadText(
      `aigx-report-${range === 'custom' ? `${custom.start}_${custom.end}` : `${range}d`}.csv`,
      toCsv(daily.map((d) => ({
        date: d.date ?? '',
        requests: d.count ?? 0,
        input_tokens: d.input_tokens ?? 0,
        output_tokens: d.output_tokens ?? 0,
        cost: d.cost ?? 0,
      }))),
    );
  };

  const header = (
    <PageHeader
      title={t('仪表盘')}
      subtitle={t('AI 网关使用概览')}
      actions={(
        <div className="dashboard-toolbar">
          <RangeSwitcher range={range} custom={custom} onChange={setRange} onCustomChange={setCustom} />
          <button className="btn btn-outline btn-sm" onClick={() => window.dispatchEvent(new Event(OPEN_ONBOARDING_EVENT))}>
            {t('新手引导')}
          </button>
          {/* 页面自动刷新（beta.7）：报表任务，就地读写 scheduled-tasks */}
          <PageAutoRefreshControl {...refreshControl} />
          <button className="btn btn-outline btn-sm" onClick={exportCsv} disabled={daily.length === 0 || dailyQ.isPlaceholderData || dailyQ.isError} style={{ gap: 6 }}>
            <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
              <polyline points="7 10 12 15 17 10" />
              <line x1="12" y1="15" x2="12" y2="3" />
            </svg>
            {t('导出 CSV')}
          </button>
          <button className="btn btn-outline btn-sm" onClick={refresh} disabled={fetching > 0} style={{ gap: 6 }}>
            <RefreshIcon spinning={fetching > 0} />
            {t('刷新')}
          </button>
        </div>
      )}
    />
  );

  // 「报表面板 / 报表设置」切换（报表设置迁自「系统设置 → 报表」，仅管理员）。
  // 设置视图暂停报表取数，底部状态栏仍独立更新。
  const viewTabs = (
    <Tabs<'report' | 'settings'>
      ariaLabel={t('仪表盘分区')}
      items={[
        { key: 'report', label: t('报表面板') },
        { key: 'settings', label: t('报表设置') },
      ]}
      active={view}
      onChange={setView}
    />
  );

  if (view === 'settings') {
    return (
      <div className="dashboard-page">
        <PageHeader
          forceLeftWrapper
          title={t('仪表盘')}
          subtitle={t('报表设置')}
        />
        {viewTabs}
        <div style={{ marginTop: 16 }}>
          <ReportSettingsPanel />
        </div>
      </div>
    );
  }

  const statCardsBlock = (
    <div className="dash-core-overview">
      <h2 className="report-heading">
        <CalendarDays size={16} aria-hidden="true" />
        {t('所选时间范围')}
        <span
          className="report-date-caption"
          title={t('时间范围。「今天」是本地自然日今天 0 点到现在；「近 7 日 / 近 30 日」含今天在内往前数，不是「不含今天的 7 / 30 天」。')}
        >
          {win.start && win.end ? `${win.start} — ${win.end}` : t(rLabel)}
        </span>
      </h2>
      {overviewQ.isError ? (
        <div className="error-message">
          {t('概览加载失败')}
          <button className="btn btn-outline btn-sm" style={{ marginLeft: 8 }} onClick={() => void overviewQ.refetch()}>{t('重试')}</button>
        </div>
      ) : overviewQ.isPending ? (
        <SkeletonCards count={6} />
      ) : (
        <StatCards
          overview={ov ?? null}
          lang={lang}
          rangeLabel={rLabel}
          prev={prevOverviewQ.data ?? null}
          series={reqSeries}
        />
      )}
    </div>
  );

  const quickActions = (
    <nav className="admin-actions quick-toolbar" aria-label={t('快捷操作')}>
      <Link className="quick-primary" to="/channels"><Server size={14} aria-hidden="true" />{t('管理供应商')}</Link>
      <Link className="admin-log-link" to="/logs?status=error"><FileText size={14} aria-hidden="true" />{t('查看失败日志')}</Link>
      <details>
        <summary>{t('快捷操作')}</summary>
        <div className="admin-action-list">
          <Link to="/model-manage"><Layers size={14} aria-hidden="true" />{t('模型管理')}</Link>
          <Link to="/keys"><KeyRound size={14} aria-hidden="true" />{t('管理 API 密钥')}</Link>
          <Link to="/users"><Users size={14} aria-hidden="true" />{t('用户管理')}</Link>
          <Link to="/products?tab=redemptions"><Ticket size={14} aria-hidden="true" />{t('兑换码管理')}</Link>
          <Link to="/settings?tab=limit"><Settings2 size={14} aria-hidden="true" />{t('调整限额')}</Link>
        </div>
        <p>{t('接入供应商后启用模型；如果请求失败，先看失败日志。')}</p>
      </details>
    </nav>
  );

  // ── 管理员全局视图（顺序见规格 §12.2）──
  // 信息架构：核心指标置顶（实时脉搏 + 今日/累计 + 所选范围概览），
  // 其次是首条请求引导，再按主题分组呈现图表与低频面板；窄屏低频组默认折叠。
  return (
    <div className="dashboard-page">
      {header}
      <div className="report-actions">
        {viewTabs}
        {quickActions}
      </div>

      <section className="dash-core" aria-label={t('核心指标')}>
        {/* 实时指标集中展示，避免重复刷新两组相同的数据。 */}
        <LiveCards
          realtime={rt} realtimePending={realtimeQ.isPending}
          realtimeError={realtimeQ.isError} realtimeRefetch={realtimeQ.refetch}
          activeUsersFallback={userRankQ.data?.length}
          activeChannelsFallback={health.length}
          today={ts} todayError={todayQ.isError} todayRefetch={todayQ.refetch}
          usage={us} usageError={usageQ.isError} usageRefetch={usageQ.refetch}
          monthlyUsed={monthlyUsed} monthlyLimit={monthlyLimit}
          limitsError={limitsQ.isError} limitsRefetch={limitsQ.refetch}
          lang={lang}
        />

        {/* 5) 区间概览六卡 */}
        {statCardsBlock}
      </section>

      <GatewaySetup />

      {/* 异常提醒：只列当前窗口内真实命中的渠道异常（复用已加载的健康数据） */}
      <AnomalyAlerts
        rows={healthQ.data}
        pending={healthQ.isPending}
        error={healthQ.isError}
        onRetry={() => void healthQ.refetch()}
      />

      {/* 7) 用量趋势（指标 × 形态切换）+ Token 趋势 */}
      <DashboardSection title={t('用量与趋势')}>
        <ConsumptionPanel query={dailyQ} daily={daily} lang={lang} rLabel={rLabel} />
        <TokenTrendPanel query={tokenTrendQ} lang={lang} rLabel={rLabel} />
      </DashboardSection>

      {/* 6) 供应商健康（只显示启用中的供应商，见 §13） */}
      <DashboardSection title={t('供应商健康')} defaultOpen={!compactViewport}>
        <PanelWrap title={t('供应商健康状态')} query={healthQ}
          emptyText={t('暂无供应商健康数据')}>
          {(data) => <ChannelHealth data={data} lang={lang} updatedAt={healthQ.dataUpdatedAt} />}
        </PanelWrap>
      </DashboardSection>

      {/* 8) 缓存效率：四窗口卡 + 近 24h 双轴折线 */}
      <DashboardSection title={t('缓存效率')} defaultOpen={!compactViewport}>
        <CachePanels ratesQuery={ratesQ} trendQuery={trend24Q} savings={savings} lang={lang} />
      </DashboardSection>

      {/* 9) 模型分布 + 供应商分布双环形图 + Top 模型榜 */}
      <DashboardSection title={t('模型与供应商分布')} defaultOpen={!compactViewport}>
        <ModelPanels query={modelsQ} donutData={donutData} colors={donutColors}
          totalTokens={modelTotalTokens} lang={lang} rLabel={rLabel} personal={false}
          providers={providerDonut} providersTotal={providerTotalTokens}
          providersColors={providerColors} providersQuery={sourcesQ} />
      </DashboardSection>

      {/* 10) Top 供应商榜 + Top 客户端榜 + 用户消费榜 + 11) 活跃热力图 */}
      <DashboardSection title={t('排行与热力图')} defaultOpen={!compactViewport}>
        <div className="dash-rank-grid">
          <PanelWrap title={t('Top 供应商（{{range}}）', { range: t(rLabel) })} query={sourcesQ} emptyText={t('暂无供应商数据')}>
            {(data) => <TopSources data={data} lang={lang} totalRequests={ov?.total_requests} />}
          </PanelWrap>
          <PanelWrap title={t('Top 客户端（{{range}}）', { range: t(rLabel) })} query={clientsQ} emptyText={t('暂无客户端数据')}>
            {(data) => <TopClients data={data} lang={lang} drill={drillRange} totalRequests={ov?.total_requests} />}
          </PanelWrap>
          <PanelWrap title={t('用户消费排行（Top 20）')} query={userRankQ} emptyText={t('暂无用户排行数据')}>
            {(data) => <UserRanking data={data} lang={lang} />}
          </PanelWrap>
        </div>
        <HeatmapPanel query={heatmapQ} lang={lang} />
      </DashboardSection>
    </div>
  );
}
