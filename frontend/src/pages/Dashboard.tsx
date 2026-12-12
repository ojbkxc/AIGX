// 仪表盘（阶段 4 重构）：每面板独立 TanStack Query 取数 + PanelWrap 外壳，
// 单面板失败只坏该面板（旧版 allSettled+pick(i) 位置化会让残缺数字无差别
// 铺满全页）。权限矩阵：管理员 = A2A 全量报表 ∪ AIGX 渠道/租户维（一张不落）；
// 普通用户 = 个人账单口径（report_scope 收敛），admin 专属端点 enabled=false
// 根本不发请求。时间档六档含自定义区间（start/end 参数，热力图固定 365 天）。
import { useEffect, useMemo, useRef, useState } from 'react';
import { useAutoRefresh } from '../hooks/useAutoRefresh';
import PageAutoRefreshControl from '../components/PageAutoRefreshControl';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { useIsFetching, useQueryClient } from '@tanstack/react-query';
import { isAdmin } from '../lib/utils';
import type { ReportWindow } from '../api';
import { SkeletonCards, Tabs } from '../components/ui';
import PageHeader from '../components/PageHeader';
import ReportSettingsPanel from '../components/ReportSettingsPanel';
import { fmtTokens, formatNumber, nameColorMap, toCsv, downloadText } from '../lib/format';
import PanelWrap from '../components/dashboard/PanelWrap';
import RangeSwitcher, { initialRange, rangeLabel as rangeLabelOf, windowOf, readCustomRange, type RangeKey } from '../components/dashboard/RangeSwitcher';
import StatCards from '../components/dashboard/StatCards';
import QuotaCards from '../components/dashboard/QuotaCards';
import TopSources from '../components/dashboard/TopSources';
import TopClients from '../components/dashboard/TopClients';
import UserRanking from '../components/dashboard/UserRanking';
import ChannelHealth from '../components/dashboard/ChannelHealth';
import LiveCards from '../components/dashboard/LiveCards';
import {
  CachePanels, ConsumptionPanel, HeatmapPanel, ModelPanels, TokenTrendPanel,
} from '../components/dashboard/TrendPanels';
import {
  useCacheRates, useCacheSavings, useCacheTrend24h, useChannelHealth as useChannelHealthQ,
  useDailyTrend, useHeatmap, useLimits, useOverview, usePersonalMe, useRealtime,
  useReportModels, useTodayTokens, useTokenTrend, useTopClients, useTopSources, useUsageSummary, useUserRanking,
} from '../hooks/useDashboard';
import { drillRangeOf } from '../components/report/logs-drilldown';
import './Dashboard.css';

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

/**
 * 系统即时脉搏条 —— 页头下的单行实时指标胶囊栏。
 * 管理员：QPS / 平均延迟 / 5min 错误率 / 活跃供应商 / 活跃用户 / 今日请求；
 * 普通用户：区间请求数 / 本月已用额度。数据来自既有面板查询（不新增端点）。
 */
function PulseBar({
  personal,
  rt,
  pending,
  totalRequests,
  todayRequests,
  activeChannels,
  activeUsers,
  monthlyUsed,
  monthlyLimit,
  lang,
}: {
  personal: boolean;
  rt?: { qps?: number; rps?: number; avg_latency_ms?: number; error_rate?: number; active_users?: number; active_channels?: number; total_requests?: number } | null;
  pending: boolean;
  totalRequests?: number;
  todayRequests?: number;
  activeChannels?: number;
  activeUsers?: number;
  monthlyUsed: number;
  monthlyLimit: number | null;
  lang: string;
}): JSX.Element {
  const { t } = useTranslation();
  const qps = rt?.qps ?? rt?.rps;
  const errorRate = rt?.error_rate;
  const latency = rt?.avg_latency_ms;
  const quotaPct = monthlyLimit && monthlyLimit > 0 ? (monthlyUsed / monthlyLimit) * 100 : null;
  const show = (v: React.ReactNode): React.ReactNode => (pending ? '—' : v);

  if (personal) {
    return (
      <div className="pulse-bar" role="status" aria-live="polite">
        <span className="pulse-live"><span className="pulse-dot" />{t('即时脉搏')}</span>
        <span className="pulse-capsule">
          <span className="pulse-key">{t('区间请求')}</span>
          <span className="pulse-value">{formatNumber(totalRequests ?? 0, lang)}</span>
        </span>
        <span className="pulse-capsule">
          <span className="pulse-key">{t('本月已用额度')}</span>
          <span className={`pulse-value${quotaPct != null && quotaPct >= 90 ? ' s-danger' : quotaPct != null && quotaPct >= 70 ? ' s-warn' : ''}`}>
            {formatNumber(monthlyUsed, lang)}{monthlyLimit ? ` / ${formatNumber(monthlyLimit, lang)}` : ''}
          </span>
        </span>
      </div>
    );
  }

  return (
    <div className="pulse-bar" role="status" aria-live="polite">
      <span className="pulse-live"><span className="pulse-dot" />{t('即时脉搏')}</span>
      <span className="pulse-capsule">
        <span className="pulse-key">QPS</span>
        <span className="pulse-value">{show(qps != null ? qps.toFixed(2) : '—')}</span>
      </span>
      <span className="pulse-capsule">
        <span className="pulse-key">{t('平均延迟')}</span>
        <span className={`pulse-value${latency != null && latency > 2000 ? ' s-warn' : ''}`}>
          {show(latency != null ? `${Math.round(latency)}ms` : '—')}
        </span>
      </span>
      <span className="pulse-capsule">
        <span className="pulse-key">{t('错误率（5min）')}</span>
        <span className={`pulse-value${errorRate != null && errorRate >= 5 ? ' s-danger' : errorRate != null && errorRate > 0 ? ' s-warn' : ' s-ok'}`}>
          {show(errorRate != null ? `${errorRate.toFixed(1)}%` : '—')}
        </span>
      </span>
      <span className="pulse-capsule">
        <span className="pulse-key">{t('活跃供应商')}</span>
        <span className="pulse-value">{formatNumber(activeChannels ?? 0, lang)}</span>
      </span>
      <span className="pulse-capsule">
        <span className="pulse-key">{t('活跃用户')}</span>
        <span className="pulse-value">{formatNumber(activeUsers ?? 0, lang)}</span>
      </span>
      <span className="pulse-capsule">
        <span className="pulse-key">{t('今日请求')}</span>
        <span className="pulse-value">{formatNumber(todayRequests ?? 0, lang)}</span>
      </span>
    </div>
  );
}

export default function Dashboard(): JSX.Element {
  const { t, i18n } = useTranslation();
  const lang = i18n.language;
  const admin = isAdmin();
  const queryClient = useQueryClient();
  const fetching = useIsFetching({ queryKey: ['dashboard'] });
  const scope = admin ? 'all' : 'personal';

  // 角色变更清缓存：admin↔user 切换时清除仪表盘缓存，避免数据串号。
  // scope 已在 queryKey 中隔离（'all' vs 'personal'），此处清理旧 scope 残留。
  const prevAdmin = useRef(admin);
  useEffect(() => {
    if (prevAdmin.current !== admin) {
      queryClient.removeQueries({ queryKey: ['dashboard'] });
      prevAdmin.current = admin;
    }
  }, [admin, queryClient]);

  const [range, setRange] = useState<RangeKey>(() => initialRange());
  const [custom, setCustom] = useState(() => readCustomRange());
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

  // 全部 hooks 无条件调用（enabled 控制是否发请求，避免 admin 端点在个人视图 403）。
  // scope 维度随 admin 角色走：admin='all' / user='personal'，queryKey 自动隔离。
  const overviewQ = useOverview(win, { scope });
  // 上期概览（环比 delta 数据源）：窗口紧跟当前段之前，取不到时禁用不发请求
  const prevOverviewQ = useOverview(prevWin ?? win, { enabled: prevWin != null, scope });
  const savingsQ = useCacheSavings(win, { scope });
  const dailyQ = useDailyTrend(win, { scope });
  const tokenTrendQ = useTokenTrend(win, { scope });
  const modelsQ = useReportModels(win, { scope });
  const ratesQ = useCacheRates(win, { scope });
  const trend24Q = useCacheTrend24h({ scope });
  const heatmapQ = useHeatmap({ days: 365 }, { scope });
  const sourcesQ = useTopSources(win, { enabled: admin, scope });
  const clientsQ = useTopClients(win, { scope });
  const userRankQ = useUserRanking(win, { enabled: admin, scope });
  const healthQ = useChannelHealthQ(win, { enabled: admin, scope });
  const realtimeQ = useRealtime({ enabled: admin, scope });
  const todayQ = useTodayTokens({ enabled: admin, scope });
  const usageQ = useUsageSummary({ enabled: admin, scope });
  const limitsQ = useLimits({ enabled: admin, scope });
  const meQ = usePersonalMe({ enabled: !admin, scope });

  // 报表自动刷新：按「定时任务」页配置的 reportAutoRefresh 周期重拉仪表盘。
  // 页面不可见时跳过，配置改动最多滞后一个周期生效。
  useAutoRefresh('reportAutoRefresh', () => {
    queryClient.invalidateQueries({ queryKey: ['dashboard'] });
  });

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
  const me = meQ.data;

  // 趋势面板的逐日行改由 ConsumptionPanel 自己按指标（消费/Token/请求数）派生
  // —— 指标切换要换整列读数，放在页面层会让这页每加一个指标就多一个 memo。
  // 这里只留「下钻窗口」：点客户端榜的行要跳 /logs 并带上同一段时间。
  const drillRange = useMemo(() => drillRangeOf(win), [win]);

  // 环形图按 token 分片（A2A donutView 口径）：扇区角表达相对占比、中心给
  // 共同分母（总 token）、图例每行是绝对量 + 占比 —— 只看角度读不出量级，
  // 而这正是运维要问的「这段是 1.2 亿还是 1200 万」。
  const tokenOf = (m: { input_tokens?: number; output_tokens?: number }): number =>
    (m.input_tokens ?? 0) + (m.output_tokens ?? 0);
  const donutData = models.map((m) => ({
    name: m.model ?? '—',
    value: tokenOf(m),
    labelValue: fmtTokens(tokenOf(m), lang),
  }));
  const donutColors = useMemo(() => nameColorMap(models, (m) => m.model ?? '', tokenOf), [models]);
  const modelTotalTokens = models.reduce((s, m) => s + tokenOf(m), 0);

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
  const providerTotalTokens = providerRows.reduce((s, r) => s + (r.tokens ?? 0), 0);

  const monthlyUsed = me?.used_quota ?? lm?.monthly_used ?? 0;
  const monthlyLimit = me && !admin ? me.quota ?? null : lm?.monthly_limit ?? null;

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
      subtitle={admin ? t('AI 网关使用概览') : t('我的用量概览')}
      actions={(
        <div className="dashboard-toolbar">
          {/* 时间窗口径说明（对齐 A2A report-page 的 `.report-date-caption` + TIP_RANGE 问号）：
              窗口本身（RangeSwitcher）不在本波改动面，但「这段数字到底覆盖哪几天」这层口径
              必须写在页面上 —— A2A 的原话：「近 N 天」含今天在内往前数，不是「不含今天的 N 天」。 */}
          <span
            className="report-date-caption"
            title={t('时间范围。「今天」是本地自然日今天 0 点到现在；「近 7 日 / 近 30 日」含今天在内往前数，不是「不含今天的 7 / 30 天」。')}
          >
            {win.start && win.end ? `${win.start} — ${win.end}` : t(rLabel)}
          </span>
          <RangeSwitcher range={range} custom={custom} onChange={setRange} onCustomChange={setCustom} />
          {/* 页面自动刷新（beta.7）：报表任务，就地读写 scheduled-tasks */}
          <PageAutoRefreshControl taskId="reportAutoRefresh" />
          <button className="btn btn-outline btn-sm" onClick={exportCsv} disabled={daily.length === 0} style={{ gap: 6 }}>
            <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
              <polyline points="7 10 12 15 17 10" />
              <line x1="12" y1="15" x2="12" y2="3" />
            </svg>
            {t('导出 CSV')}
          </button>
          <button className="btn btn-outline btn-sm" onClick={refresh} style={{ gap: 6 }}>
            <RefreshIcon spinning={fetching > 0} />
            {t('刷新')}
          </button>
        </div>
      )}
    />
  );

  // 「报表面板 / 报表设置」切换（报表设置迁自「系统设置 → 报表」，仅管理员）。
  // 报表查询 hooks 在上方照常求值，切到设置视图只是不渲染报表面板。
  const viewTabs = admin ? (
    <Tabs<'report' | 'settings'>
      ariaLabel={t('仪表盘分区')}
      items={[
        { key: 'report', label: t('报表面板') },
        { key: 'settings', label: t('报表设置') },
      ]}
      active={view}
      onChange={setView}
    />
  ) : null;

  if (admin && view === 'settings') {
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

  // 首屏（无任何缓存数据时）整体骨架；有数据后切档/刷新由面板各自 placeholder 承接。
  const firstLoad = admin
    ? (overviewQ.isPending && realtimeQ.isPending && todayQ.isPending)
    : (overviewQ.isPending && meQ.isPending);
  if (firstLoad) {
    return (
      <div className="dashboard-page">
        {header}
        <SkeletonCards count={6} />
      </div>
    );
  }

  const statCardsBlock = (
    <div style={{ marginBottom: 16 }}>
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
          personal={!admin}
        />
      )}
    </div>
  );

  // 快捷操作：紧凑工具栏（不占整卡高度），置于 header 之下、实时卡之上；
  // 管理员与普通用户各一套（规格 §12.1）。
  const quickActions = (
    <div className="quick-toolbar">
      <span className="quick-toolbar-label">{t('快捷操作')}</span>
      {admin ? (
        <>
          <Link to="/channels" className="btn btn-primary btn-sm">{t('管理供应商')}</Link>
          <Link to="/model-manage" className="btn btn-outline btn-sm">{t('模型管理')}</Link>
          <Link to="/keys" className="btn btn-outline btn-sm">{t('管理 API 密钥')}</Link>
          <Link to="/users" className="btn btn-outline btn-sm">{t('用户管理')}</Link>
          <Link to="/logs" className="btn btn-outline btn-sm">{t('查看日志')}</Link>
          <Link to="/products?tab=redemptions" className="btn btn-outline btn-sm">{t('兑换码管理')}</Link>
          <Link to="/settings" className="btn btn-outline btn-sm">{t('调整限额')}</Link>
        </>
      ) : (
        <>
          <Link to="/chat" className="btn btn-primary btn-sm">{t('打开聊天')}</Link>
          <Link to="/keys" className="btn btn-outline btn-sm">{t('管理 API 密钥')}</Link>
          <Link to="/logs" className="btn btn-outline btn-sm">{t('用量日志')}</Link>
          <Link to="/wallet" className="btn btn-outline btn-sm">{t('钱包充值')}</Link>
          <Link to="/profile" className="btn btn-outline btn-sm">{t('个人中心')}</Link>
        </>
      )}
    </div>
  );

  // ── 普通用户个人视图（脉搏条置顶，快捷操作随后）──
  if (!admin) {
    return (
      <div className="dashboard-page">
        {header}
        <PulseBar
          personal
          pending={overviewQ.isPending}
          totalRequests={ov?.total_requests}
          monthlyUsed={monthlyUsed}
          monthlyLimit={monthlyLimit}
          lang={lang}
        />
        {quickActions}
        <QuotaCards
          monthlyUsed={monthlyUsed}
          monthlyLimit={monthlyLimit}
          lang={lang}
          loading={meQ.isPending}
          error={meQ.isError}
          onRetry={() => void meQ.refetch()}
        />
        <div style={{ marginTop: 16 }} />
        {statCardsBlock}

        <ConsumptionPanel query={dailyQ} daily={daily} lang={lang} rLabel={rLabel} />
        <TokenTrendPanel query={tokenTrendQ} lang={lang} rLabel={rLabel} />
        <ModelPanels query={modelsQ} donutData={donutData} colors={donutColors}
          totalTokens={modelTotalTokens} lang={lang} rLabel={rLabel} personal />
        <PanelWrap title={t('Top 客户端（{{range}}）', { range: t(rLabel) })} query={clientsQ} emptyText={t('暂无客户端数据')}>
          {(data) => <TopClients data={data} lang={lang} drill={drillRange} totalRequests={ov?.total_requests} />}
        </PanelWrap>
        <CachePanels ratesQuery={ratesQ} trendQuery={trend24Q} savings={savings} lang={lang} />
        <HeatmapPanel query={heatmapQ} lang={lang} />
      </div>
    );
  }

  // ── 管理员全局视图（顺序见规格 §12.2）──
  return (
    <div className="dashboard-page">
      {header}
      <PulseBar
        personal={false}
        rt={rt}
        pending={realtimeQ.isPending}
        todayRequests={ts?.request_count}
        activeChannels={rt?.active_channels ?? health.length}
        activeUsers={rt?.active_users ?? userRankQ.data?.length}
        monthlyUsed={monthlyUsed}
        monthlyLimit={monthlyLimit}
        lang={lang}
      />
      {viewTabs}

      {/* 2) 快捷操作条 */}
      {quickActions}

      {/* 3) 实时四卡 + 4) 今日用量 / Token 统计 / 本月限额三卡 */}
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

      {/* 6) 供应商健康（只显示启用中的供应商，见 §13） */}
      <PanelWrap title={t('供应商健康状态')} query={healthQ} style={{ marginBottom: 16 }}
        emptyText={t('暂无供应商健康数据')}>
        {(data) => <ChannelHealth data={data} lang={lang} updatedAt={healthQ.dataUpdatedAt} />}
      </PanelWrap>

      {/* 7) 用量趋势（指标 × 形态切换）+ Token 趋势 */}
      <ConsumptionPanel query={dailyQ} daily={daily} lang={lang} rLabel={rLabel} />
      <TokenTrendPanel query={tokenTrendQ} lang={lang} rLabel={rLabel} />
      {/* 8) 缓存效率：四窗口卡 + 近 24h 双轴折线 */}
      <CachePanels ratesQuery={ratesQ} trendQuery={trend24Q} savings={savings} lang={lang} />
      {/* 9) 模型分布 + 供应商分布双环形图 + Top 模型榜 */}
      <ModelPanels query={modelsQ} donutData={donutData} colors={donutColors}
        totalTokens={modelTotalTokens} lang={lang} rLabel={rLabel} personal={false}
        providers={providerDonut} providersTotal={providerTotalTokens}
        providersColors={providerColors} providersQuery={sourcesQ} />

      {/* 10) Top 供应商榜 + Top 客户端榜 + 用户消费榜 */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(400px, 100%), 1fr))', gap: 16, marginTop: 16 }}>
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

      {/* 11) 活跃热力图 */}
      <HeatmapPanel query={heatmapQ} lang={lang} />
    </div>
  );
}
