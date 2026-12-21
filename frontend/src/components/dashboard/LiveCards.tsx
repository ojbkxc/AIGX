import { memo } from 'react';
// 管理员视图顶部的实时指标 + 全站累计三卡。
// 实时指标 30s 轮询（页面隐藏自动暂停）；累计三卡是「今日 / 总量 / 本月限额」
// ——限额是 token 口径，与钱包的货币口径不同，卡片里写明避免误读。
// 错误态：每个面板失败时该卡片（实时组失败则整组）显示错误消息 + 重试按钮
// （复用 PanelWrap 的错误重试交互），不再静默显示 0 值——fmtInt/fmtTokens 对
// undefined 会回退 0 /「—」，错误时看起来像「真实零」会误导运维。
import { useTranslation } from 'react-i18next';
import { AlertTriangle, BarChart3, CalendarClock, Coins, Gauge, Server, Users, Zap } from 'lucide-react';
import { fmtInt, fmtPct, fmtTokens } from '../../lib/format';
import type { RealtimeData, TodayTokens, UsageSummary } from '../../hooks/useDashboard';

/** 图标徽标：lucide 统一图标体系 + 语义色 token（暗色主题由 App.css 令牌兜底） */
function IconBadge({ icon, token }: { icon: JSX.Element; token: string }): JSX.Element {
  return (
    <div
      className="stat-icon-badge"
      style={{ '--metric-color': token } as React.CSSProperties}
    >
      {icon}
    </div>
  );
}

interface Props {
  realtime?: RealtimeData | null;
  realtimePending: boolean;
  /** 实时指标查询错误态：整组替换为错误消息 + 重试 */
  realtimeError?: boolean;
  realtimeRefetch?: () => Promise<unknown>;
  activeUsersFallback?: number;
  activeChannelsFallback?: number;
  today?: TodayTokens | null;
  /** 今日用量查询错误态 */
  todayError?: boolean;
  todayRefetch?: () => Promise<unknown>;
  usage?: UsageSummary | null;
  /** Token 统计查询错误态 */
  usageError?: boolean;
  usageRefetch?: () => Promise<unknown>;
  monthlyUsed: number;
  monthlyLimit: number | null;
  /** 限额查询错误态 */
  limitsError?: boolean;
  limitsRefetch?: () => Promise<unknown>;
  lang?: string;
}

function LiveCards({
  realtime: rt, realtimePending, realtimeError, realtimeRefetch,
  activeUsersFallback, activeChannelsFallback,
  today: ts, todayError, todayRefetch,
  usage: us, usageError, usageRefetch,
  monthlyUsed, monthlyLimit, limitsError, limitsRefetch, lang,
}: Props): JSX.Element {
  const { t } = useTranslation();

  const rps = rt?.qps ?? rt?.rps;
  const errorRate = rt?.error_rate;
  const errorColor = errorRate == null ? undefined
    : errorRate >= 5 ? 'var(--danger-text)' : errorRate > 0 ? 'var(--warning-text)' : 'var(--success-text)';

  /** 卡片内错误块：消息 + 重试按钮（与 PanelWrap 错误态同款交互） */
  const errorBlock = (message: string, refetch?: () => Promise<unknown>): JSX.Element => (
    <div className="error-message" style={{ marginBottom: 0 }}>
      {message}
      {refetch && (
        <button className="btn btn-outline btn-sm" style={{ marginLeft: 8 }} onClick={() => void refetch()}>
          {t('重试')}
        </button>
      )}
    </div>
  );

  return (
    <>
      {/* 实时指标（30s 轮询，页面隐藏自动暂停） */}
      {realtimeError ? (
        <div style={{ marginBottom: 16 }}>
          {errorBlock(t('实时数据加载失败'), realtimeRefetch)}
        </div>
      ) : !realtimePending && (
        <div className="stats-grid report-live" role="status" aria-label={t('即时脉搏')}>
          <div className="stat-card">
            <div className="stat-card-top">
              <div className="stat-title">{t('实时 RPS')}</div>
              <IconBadge icon={<Zap size={14} />} token="var(--amber)" />
            </div>
            <div className="stat-value">{rps == null ? '—' : rps.toLocaleString(lang, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</div>
            <div className="stat-desc">{t('每秒请求数')}</div>
          </div>
          <div className="stat-card">
            <div className="stat-card-top">
              <div className="stat-title">{t('活跃用户')}</div>
              <IconBadge icon={<Users size={14} />} token="var(--cyan)" />
            </div>
            <div className="stat-value">{fmtInt(rt?.active_users ?? activeUsersFallback, lang)}</div>
            <div className="stat-desc">{t('近 5 分钟')}</div>
          </div>
          <div className="stat-card">
            <div className="stat-card-top">
              <div className="stat-title">{t('活跃供应商')}</div>
              <IconBadge icon={<Server size={14} />} token="var(--violet)" />
            </div>
            <div className="stat-value">{fmtInt(rt?.active_channels ?? activeChannelsFallback, lang)}</div>
            <div className="stat-desc">{t('近 5 分钟')}</div>
          </div>
          <div className="stat-card">
            <div className="stat-card-top">
              <div className="stat-title">{t('平均延迟')}</div>
              <IconBadge icon={<Gauge size={14} />} token="var(--coral)" />
            </div>
            <div className="stat-value" style={{ color: (rt?.avg_latency_ms ?? 0) > 2000 ? 'var(--warning-text)' : undefined }}>
              {rt?.avg_latency_ms == null ? '—' : <>{fmtInt(rt.avg_latency_ms, lang)}<small> ms</small></>}
            </div>
            <div className="stat-desc">{t('近 5 分钟平均')}</div>
          </div>
          {/* 错误率：/api/dashboard/realtime 真实返回 error_rate/errors（近 5 分钟窗口，handle_realtime 现算） */}
          <div className="stat-card">
            <div className="stat-card-top">
              <div className="stat-title">{t('错误率')}</div>
              <IconBadge icon={<AlertTriangle size={14} />} token="var(--danger-color)" />
            </div>
            <div className="stat-value" style={{ color: errorColor }}>{fmtPct(errorRate)}</div>
            <div className="stat-desc">
              {t('近 5 分钟')} · {fmtInt(rt?.errors ?? 0, lang)} {t('错误')}
            </div>
          </div>
        </div>
      )}

      {/* 全站累计三卡（今日 / 总量 / 限额） */}
      <div className="stats-grid report-totals">
        <div className={todayError ? 'stat-card' : 'stat-card report-today'}>
          <div className="stat-card-top">
            <div className="stat-title">{t('今日用量')}</div>
            <IconBadge icon={<BarChart3 size={14} />} token="var(--cyan)" />
          </div>
          {todayError ? (
            errorBlock(t('今日用量加载失败'), todayRefetch)
          ) : (
            <>
              <div className="stat-value">{fmtTokens(ts?.total_tokens, lang)}</div>
              <div className="stat-desc report-io">
                <span>↑ {t('输入')} {fmtTokens(ts?.input_tokens, lang)}</span>
                <span>↓ {t('输出')} {fmtTokens(ts?.output_tokens, lang)}</span>
              </div>
              <div className="stat-sub">
                <span>{fmtInt(ts?.request_count, lang)} {t('次请求')}</span>
              </div>
            </>
          )}
        </div>
        <div className="stat-card">
          <div className="stat-card-top">
            <div className="stat-title">{t('Token 统计')}</div>
            <IconBadge icon={<Coins size={14} />} token="var(--violet)" />
          </div>
          {usageError ? (
            errorBlock(t('Token 统计加载失败'), usageRefetch)
          ) : (
            <>
              <div className="stat-value">{fmtTokens(us?.total_tokens, lang)}</div>
              <div className="stat-desc">
                <div>{t('输入')}: {fmtTokens(us?.total_input_tokens ?? us?.total_tokens, lang)}</div>
                <div>{t('输出')}: {fmtTokens(us?.total_output_tokens, lang)}</div>
              </div>
            </>
          )}
        </div>
        <div className="stat-card">
          <div className="stat-card-top">
            <div className="stat-title">{t('本月用量限额')}</div>
            <IconBadge icon={<CalendarClock size={14} />} token="var(--mint)" />
          </div>
          {limitsError ? (
            errorBlock(t('本月用量限额加载失败'), limitsRefetch)
          ) : (
            <>
              <div className="stat-value">{monthlyLimit != null ? fmtInt(monthlyLimit, lang) : '∞'}</div>
              <div className="stat-desc" title={t('统计口径：token（本月累计），与「配额/余额」的货币口径不同')}>
                <span>{t('已用')} {fmtInt(monthlyUsed, lang)} tokens</span>
                {monthlyLimit != null && monthlyLimit > 0 && (
                  <>
                    <span style={{ marginLeft: 12 }}>{((monthlyUsed / monthlyLimit) * 100).toFixed(1)}%</span>
                    <div className="report-meter" aria-hidden="true">
                      <span style={{ width: `${Math.min(100, (monthlyUsed / monthlyLimit) * 100)}%` }} />
                    </div>
                  </>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </>
  );
}

/** memo：仪表盘因无关状态重渲染时，数据未变的面板跳过重绘。 */
export default memo(LiveCards);
