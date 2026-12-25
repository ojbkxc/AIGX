// 仪表盘数据层（阶段 4）：TanStack Query 按面板独立取数。
//
// 替代旧 Dashboard.tsx 的「一次 allSettled 拉 15 个接口 + 位置化 pick(i)」：
// - 每面板一个 useQuery：单面板失败只有该面板显示重试，不再整页数字残缺；
// - placeholderData=keepPreviousData：切时间档时旧数据留在屏上不闪骨架；
// - 管理员报表刷新由页面任务统一驱动。个人报表保留一分钟刷新，状态栏独立刷新实时指标。
import { keepPreviousData, useQuery, type UseQueryResult } from '@tanstack/react-query';
import type { ReportWindow } from '../api/client';
import { endpoints as storageReportsApi } from '../api/endpoints/storage_reports';
import { endpoints as usersModelsApi } from '../api/endpoints/users_models';
import type { User } from '../types';

/** 后端统一 {success,data} 外壳；unwrap 拿 data（缺失回退整包，兼容个别端点裸返回） */
function unwrap<T>(res: unknown): T | null {
  const v = res && typeof res === 'object' && 'data' in res ? res.data : res;
  if (v === undefined) return null;
  return v as T;
}

/** 窗口 → queryKey 片段（days 档与自定义区间分开缓存） */
function windowKey(win: ReportWindow): string {
  return win.start && win.end ? `${win.start}~${win.end}` : `d${win.days ?? 30}`;
}

type PanelOpts = { staleSec?: number; pollMs?: number; enabled?: boolean; scope?: 'all' | 'personal' };

/** 单面板查询：key=['dashboard', name, window, scope]，统一 unwrap 与缓存策略
 *  scope 维度隔离 admin↔user 数据，避免角色切换时数据串号（admin='all' / user='personal'）。 */
function usePanel<T>(
  name: string,
  win: ReportWindow,
  fetcher: (signal?: AbortSignal) => Promise<unknown>,
  opts: PanelOpts = {},
): UseQueryResult<T | null, Error> {
  return useQuery<T | null>({
    queryKey: ['dashboard', name, windowKey(win), opts.scope ?? 'all'],
    queryFn: async ({ signal }) => unwrap<T>(await fetcher(signal)),
    placeholderData: keepPreviousData,
    staleTime: (opts.staleSec ?? 60) * 1000,
    retry: (count, err) => {
      const status = (err as Error & { status?: number }).status;
      return count < 1 && err.name !== 'AbortError' && err.message !== 'Unauthorized'
        && (status == null || status >= 500 || status === 408);
    },
    refetchInterval: opts.pollMs ?? (opts.scope === 'personal' ? 60_000 : false),
    refetchIntervalInBackground: false,
    // 管理员专属端点在个人视图必须禁用，否则逐面板 403。
    enabled: opts.enabled ?? true,
  });
}

// ── 面板数据形状（与后端 handler 响应逐字段对齐） ──────────────

export interface OverviewData {
  total_requests?: number;
  success_requests?: number;
  success_rate?: number;
  input_tokens?: number;
  output_tokens?: number;
  total_cost?: number;
  active_days?: number;
  streak?: number;
  top_models?: Array<{ model?: string; count?: number }>;
}

export interface HeatmapCell {
  date?: string;
  cost?: number;
  count?: number;
  tokens?: number;
  models?: Array<{ model?: string; tokens?: number }>;
}

export interface TopSource {
  name?: string;
  count?: number;
  cost?: number;
  tokens?: number | null;
  success_rate?: number | null;
  avg_latency_ms?: number | null;
}

/** Top 客户端榜行（/api/dashboard/report/top_clients；个人视图 token 为 null） */
export interface TopClient {
  name?: string;
  count?: number;
  cost?: number;
  tokens?: number | null;
  success_rate?: number | null;
  avg_latency_ms?: number | null;
}

export interface TokenTrendPoint {
  date?: string;
  input_tokens?: number;
  output_tokens?: number;
}

export interface DailyTrendRow {
  date?: string;
  count?: number;
  input_tokens?: number;
  output_tokens?: number;
  cost?: number;
  models?: Array<{ model?: string; count?: number; tokens?: number }>;
}

export interface CacheRateWindowData {
  window?: string;
  requests?: number;
  hit_requests?: number;
  rate?: number;
  input_tokens?: number;
  hit_input_tokens?: number;
  sampled?: boolean;
}

export interface CacheTrendHour {
  hour?: string;
  requests?: number;
  hit_requests?: number;
  rate?: number;
  input_tokens?: number;
  hit_input_tokens?: number;
  total_tokens?: number;
  models?: Array<{ model?: string; tokens?: number }>;
  sampled?: boolean;
}

export interface CacheSavingsData {
  hit_count?: number;
  cache_tokens?: number;
  billed_cost?: number;
  saved_estimate?: number;
  approx?: boolean;
}

export interface ModelDistItem {
  model?: string;
  count?: number;
  tokens?: number;
}

export interface ReportModelRow {
  model?: string;
  count?: number;
  input_tokens?: number;
  output_tokens?: number;
  cost?: number;
}

export interface UserRankRow {
  user_id?: string | number;
  email?: string;
  username?: string;
  request_count?: number;
  requests?: number;
  count?: number;
  total_tokens?: number;
  tokens?: number;
  total_cost?: number;
  cost?: number;
}

export interface ChannelHealthRow {
  id?: string | number;
  name?: string;
  /** 供应商启用状态（后端 handle_channel_health 返回 enabled/disabled；缺省视为启用） */
  status?: string;
  success_rate?: number | null;
  success_count?: number;
  total_requests?: number;
  requests?: number;
  error_rate?: number | null;
  circuit_breaker?: string;
  avg_latency_ms?: number;
  consecutive_empty?: number | null;
  /** 最近一次错误摘要（后端顶层字段；health.last_error 亦有） */
  last_error?: string | null;
  health?: { error_rate?: number | null; last_error?: string } | null;
}

export interface RealtimeData {
  qps?: number;
  rps?: number;
  avg_latency_ms?: number;
  /** 近 5 分钟窗口错误率（%，handle_realtime 真实返回；#22 接线） */
  error_rate?: number;
  /** 近 5 分钟窗口错误请求数 */
  errors?: number;
  /** 近 5 分钟窗口总请求数 */
  total_requests?: number;
  active_users?: number;
  active_channels?: number;
}

export interface UsageSummary {
  total_tokens?: number;
  total_input_tokens?: number;
  total_output_tokens?: number;
}

export interface TodayTokens {
  total_tokens?: number;
  input_tokens?: number;
  output_tokens?: number;
  request_count?: number;
}

// ── 面板 hooks ─────────────────────────────────────────────────
// 各 hook 都接受透传 opts（enabled=false 用于个人视图禁用 admin 专属端点）。

export const useOverview = (win: ReportWindow, opts: PanelOpts = {}) =>
  usePanel<OverviewData>('overview', win, (signal) => storageReportsApi.getReportOverview(win, signal), { staleSec: 100, ...opts });

export const useHeatmap = (win: ReportWindow, opts: PanelOpts = {}) =>
  usePanel<HeatmapCell[]>('heatmap', win, (signal) => storageReportsApi.getReportHeatmap(win, signal), { staleSec: 100, ...opts });

export const useTopSources = (win: ReportWindow, opts: PanelOpts = {}) =>
  usePanel<TopSource[]>('top_sources', win, (signal) => storageReportsApi.getReportTopSources(win, signal), { staleSec: 100, ...opts });

/** Top 客户端榜（管理员全站 / 普通用户个人；识别只读请求头，见 /api/client-id） */
export const useTopClients = (win: ReportWindow, opts: PanelOpts = {}) =>
  usePanel<TopClient[]>('top_clients', win, (signal) => storageReportsApi.getReportTopClients(win, signal), { staleSec: 100, ...opts });

export const useTokenTrend = (win: ReportWindow, opts: PanelOpts = {}) =>
  usePanel<TokenTrendPoint[]>('token_trend', win, (signal) => storageReportsApi.getReportTokenTrend(win, signal), { staleSec: 100, ...opts });

export const useDailyTrend = (win: ReportWindow, opts: PanelOpts = {}) =>
  usePanel<DailyTrendRow[]>('daily_trend', win, (signal) => storageReportsApi.getReportDailyTrend(win, signal), { staleSec: 100, ...opts });

export const useCacheRates = (win: ReportWindow, opts: PanelOpts = {}) =>
  usePanel<CacheRateWindowData[]>('cache_rates', win, (signal) => storageReportsApi.getReportCacheRates(win, signal), { staleSec: 45, ...opts });

export const useCacheTrend24h = (opts: PanelOpts = {}) =>
  usePanel<CacheTrendHour[]>('cache_trend_24h', {}, (signal) => storageReportsApi.getReportCacheTrend24h(signal), { staleSec: 45, ...opts });

export const useCacheSavings = (win: ReportWindow, opts: PanelOpts = {}) =>
  usePanel<CacheSavingsData>('cache_savings', win, (signal) => storageReportsApi.getCacheSavings(win, signal), { staleSec: 45, ...opts });

export const useReportModels = (win: ReportWindow, opts: PanelOpts = {}) =>
  usePanel<ReportModelRow[]>('report_models', win, (signal) => storageReportsApi.getReportModels(win, signal), { staleSec: 100, ...opts });

export const useUserRanking = (win: ReportWindow, opts: PanelOpts = {}) =>
  usePanel<UserRankRow[]>('user_ranking', win, (signal) => storageReportsApi.getUserRanking(win, signal), { staleSec: 100, ...opts });

export const useChannelHealth = (win: ReportWindow, opts: PanelOpts = {}) =>
  usePanel<ChannelHealthRow[]>('channel_health', win, (signal) => storageReportsApi.getChannelHealth(win, signal), { staleSec: 45, ...opts });

/** 状态栏负责实时轮询，仪表盘共享同一份缓存。 */
export const useRealtime = (opts: PanelOpts = {}) =>
  usePanel<RealtimeData>('realtime', {}, (signal) => storageReportsApi.getRealtime(signal), { staleSec: 25, ...opts });

/** 今日 / 总量 / 配额（非窗口驱动，进页刷新即可） */
export const useTodayTokens = (opts: PanelOpts = {}) =>
  usePanel<TodayTokens>('today_tokens', {}, (signal) => storageReportsApi.getTodayTokens(signal), { staleSec: 45, ...opts });

/** /usage/summary 瘦身：轮询传 lightweight=true，后端跳过 CF GraphQL 逐账号
 * 查询（前端只用本地 token 字段）；需要上游额度时手动刷新走 POST /usage/summary。 */
export const useUsageSummary = (opts: PanelOpts = {}) =>
  usePanel<UsageSummary>('usage_summary', {}, (signal) => storageReportsApi.getUsageSummary(true, signal), { staleSec: 60, ...opts });

export const useLimits = (opts: PanelOpts = {}) =>
  usePanel<{ monthly_used?: number; monthly_limit?: number | null }>('limits', {}, (signal) => storageReportsApi.getLimits(signal), { staleSec: 60, ...opts });

/** 个人配额（/users/me 全员可用）：used_quota 已用 / quota 总额（null=不限） */
export const usePersonalMe = (opts: PanelOpts = {}) =>
  usePanel<Pick<User, 'id' | 'used_quota' | 'quota' | 'aff_code' | 'aff_count'>>('me', {}, async (signal) => {
    const response = await usersModelsApi.getMe(signal);
    return response?.success ? response : { data: null };
  }, { staleSec: 60, ...opts });
