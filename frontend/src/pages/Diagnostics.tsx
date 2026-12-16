import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import { Activity, RefreshCw } from 'lucide-react';
import { api } from '../api';
import { useToast } from '../components/Toast';
import { Badge, Button, Card, EmptyState, Loading } from '../components/ui';
import PageHeader from '../components/PageHeader';
import SubscriptionHoldLookup from '../components/SubscriptionHoldLookup';
import { isAdmin } from '../lib/utils';
import { formatNumber } from '../lib/format';
import { adminApiMessage, adminHttpStatus } from '../lib/admin-api-message';
import type {
  DiagnosticsBreaker,
  DiagnosticsChannelProbes,
} from '../types';
import './Diagnostics.css';

/** 熔断器三态 → 徽章色调 */
const BREAKER_STATE_TONE: Record<string, 'success' | 'info' | 'warning' | 'danger'> = {
  closed: 'success',
  open: 'danger',
  halfopen: 'warning',
};

/** 探测结果 → 徽章色调（alive / timeout / dead） */
const PROBE_RESULT_TONE: Record<string, 'success' | 'info' | 'danger'> = {
  alive: 'success',
  timeout: 'info',
  dead: 'danger',
};

/** 探测结果 → 中文标签 */
function probeResultLabel(t: (s: string) => string, result: string): string {
  if (result === 'alive') return t('存活');
  if (result === 'timeout') return t('超时');
  if (result === 'dead') return t('不可达');
  return t('未确认');
}

/** 熔断器状态 → 中文标签 */
function breakerStateLabel(t: (s: string) => string, state: string): string {
  if (state === 'closed') return t('闭合');
  if (state === 'open') return t('熔断');
  if (state === 'halfopen') return t('半开');
  return t('未确认');
}

/** uptime 秒 → 人类可读 */
function fmtUptime(secs: number): string {
  const d = Math.floor(secs / 86400);
  const h = Math.floor((secs % 86400) / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  const parts: string[] = [];
  if (d > 0) parts.push(`${d}d`);
  if (h > 0 || d > 0) parts.push(`${h}h`);
  if (m > 0 || parts.length > 0) parts.push(`${m}m`);
  parts.push(`${s}s`);
  return parts.join(' ');
}

/**
 * Diagnostics — 渠道健康面板（管理员专属）。
 *
 * 后端 /api/diagnostics/* 三件套的承接：
 * - 系统体检摘要：渠道统计 / 今日用量 / 24h 错误 top5 / 运行信息
 * - 渠道批量测活：一键触发全部启用渠道的轻量探测（只探测不修改）
 * - 熔断器快照：逐渠道断路器三态与冷却剩余
 *
 * 2026-11-07 起并入「渠道与账号池」页第三 Tab「健康」：三项数据全部以渠道为
 * 粒度，放在渠道页旁边能直接「看到 → 去修」（07 报告 E.3）。独立顶级菜单
 * /diagnostics 已下线（路由重定向防书签失效）。`embedded` 时去掉页面级
 * 标题区（宿主页的 Tab 已表达层级），数据逻辑不变。
 */
export default function Diagnostics({ embedded = false }: { embedded?: boolean }): JSX.Element {
  const { t, i18n } = useTranslation();
  const admin = isAdmin();
  const addToast = useToast();

  // 体检摘要（useQuery；管理员专属，enabled 由 admin 门控）
  const summaryQuery = useQuery({
    queryKey: ['diagnostics', 'summary'],
    queryFn: async () => {
      const res = await api.getDiagnosticsSummary();
      const detail = res?.data;
      if (!res?.success || !detail?.channels || !detail.today_usage ||
          !Array.isArray(detail.errors_24h?.top) || !detail.runtime ||
          ![
            detail.channels.total, detail.channels.enabled, detail.channels.circuit_open,
            detail.channels.circuit_halfopen, detail.channels.cooldown, detail.today_usage.requests,
            detail.today_usage.input_tokens, detail.today_usage.output_tokens,
            detail.today_usage.success_rate, detail.errors_24h.total_failures,
          ].every((value) => Number.isFinite(value) && value >= 0)) {
        throw new Error(res?.error?.message || '');
      }
      return detail;
    },
    enabled: admin,
  });

  // 熔断器与体检独立；读取失败不等于没有熔断。
  const breakersQuery = useQuery({
    queryKey: ['diagnostics', 'breakers'],
    queryFn: async () => {
      const res = await api.getDiagnosticsBreakers();
      const snapshot = res?.data;
      if (!res?.success || !snapshot || !Array.isArray(snapshot.breakers)
        || !Number.isInteger(snapshot.tracked) || snapshot.tracked < 0) {
        throw new Error('breaker snapshot unavailable');
      }
      return snapshot;
    },
    enabled: admin,
  });

  const refresh = (): void => {
    void summaryQuery.refetch();
    void breakersQuery.refetch();
  };
  const refreshing = summaryQuery.isFetching || breakersQuery.isFetching;

  const [probes, setProbes] = useState<DiagnosticsChannelProbes | null>(null);
  const [probing, setProbing] = useState(false);
  const [probeError, setProbeError] = useState('');

  const summaryError = summaryQuery.isError
    ? adminApiMessage(summaryQuery.error, t('体检摘要加载失败'), t)
    : '';

  const runProbes = async () => {
    setProbing(true);
    setProbeError('');
    try {
      const res = await api.getDiagnosticsChannels();
      const data = res?.data;
      if (!res?.success || !data || !Array.isArray(data.channels) ||
          data.channels.length !== data.probed || !Number.isInteger(data.alive) ||
          data.alive < 0 || data.alive > data.probed || !Number.isFinite(data.deadline_secs) ||
          data.deadline_secs <= 0) {
        setProbeError(adminApiMessage(res?.error?.message, t('测活失败'), t));
        return;
      }
      setProbes(data);
      addToast(`${t('测活完成')}：${data.alive}/${data.probed} ${t('存活')}`);
    } catch (err) {
      setProbeError(adminHttpStatus(err) === 504
        ? t('本次测活超时，未收到完整结果。')
        : adminApiMessage(err, t('测活失败'), t));
    } finally {
      setProbing(false);
    }
  };

  if (!admin) return <EmptyState message={t('无权限')} />;

  const channels = summaryQuery.data?.channels;
  const usage = summaryQuery.data?.today_usage;
  const errors = summaryQuery.data?.errors_24h;
  const runtime = summaryQuery.data?.runtime;
  const recordedHolds = summaryQuery.data?.subscription_pending_holds;
  // The aggregate is additive. Invalid/old snapshots must not masquerade as zero.
  const nonnegativeInteger = (value: number): boolean => Number.isInteger(value) && value >= 0;
  const pending = recordedHolds
    && typeof recordedHolds.index_complete === 'boolean'
    && nonnegativeInteger(recordedHolds.pending_count)
    && nonnegativeInteger(recordedHolds.pending_quota)
    && nonnegativeInteger(recordedHolds.unknown_age_count)
    && recordedHolds.unknown_age_count <= recordedHolds.pending_count
    && (recordedHolds.oldest_age_seconds === null || nonnegativeInteger(recordedHolds.oldest_age_seconds))
    ? recordedHolds : null;

  return (
    <div>
      {/* 独立路由已下线，仅 embedded=false（直接渲染兜底）时带标题区 */}
      <PageHeader
        hidden={embedded}
        title={t('系统诊断')}
        subtitle={t('查看渠道健康、用量与熔断。')}
        actions={(
          <button
            className="btn btn-outline btn-sm"
            onClick={refresh}
            disabled={refreshing}
            style={{ gap: 6 }}
          >
            <RefreshCw size={13} /> {t('刷新')}
          </button>
        )}
      />
      {embedded && (
        <div className="dx-embedded-actions">
          <button
            className="btn btn-outline btn-sm"
            onClick={refresh}
            disabled={refreshing}
            style={{ gap: 6 }}
          >
            <RefreshCw size={13} /> {t('刷新')}
          </button>
        </div>
      )}

      {summaryQuery.isPending ? (
        <Loading text={t('加载诊断数据')} />
      ) : summaryError ? (
        <EmptyState
          message={summaryError}
          action={<Button size="sm" onClick={() => { void summaryQuery.refetch(); }}>{t('重试')}</Button>}
        />
      ) : (
        <>
          {/* 体检摘要 */}
          <div className="dx-summary-grid">
            <Card title={t('供应商统计')}>
              <div className="dx-stat-grid">
                <div className="dx-stat">
                  <div className="dx-stat-value">{channels?.total ?? 0}</div>
                  <div className="dx-stat-label">{t('总数')}</div>
                </div>
                <div className="dx-stat">
                  <div className="dx-stat-value">{channels?.enabled ?? 0}</div>
                  <div className="dx-stat-label">{t('启用')}</div>
                </div>
                <div className="dx-stat">
                  <div className="dx-stat-value">{channels?.circuit_open ?? 0}</div>
                  <div className="dx-stat-label">{t('熔断中')}</div>
                </div>
                <div className="dx-stat">
                  <div className="dx-stat-value">{channels?.circuit_halfopen ?? 0}</div>
                  <div className="dx-stat-label">{t('半开')}</div>
                </div>
                <div className="dx-stat">
                  <div className="dx-stat-value">{channels?.cooldown ?? 0}</div>
                  <div className="dx-stat-label">{t('冷却中')}</div>
                </div>
              </div>
            </Card>

            <Card title={t('今日用量')}>
              <div className="dx-stat-grid">
                <div className="dx-stat">
                  <div className="dx-stat-value">{formatNumber(usage?.requests ?? 0, i18n.language)}</div>
                  <div className="dx-stat-label">{t('请求数')}</div>
                </div>
                <div className="dx-stat">
                  <div className="dx-stat-value">{usage ? `${usage.success_rate.toFixed(1)}%` : '—'}</div>
                  <div className="dx-stat-label">{t('成功率')}</div>
                </div>
                <div className="dx-stat">
                  <div className="dx-stat-value">
                    {formatNumber((usage?.input_tokens ?? 0) + (usage?.output_tokens ?? 0), i18n.language)}
                  </div>
                  <div className="dx-stat-label">{t('Tokens')}</div>
                </div>
              </div>
            </Card>

            {pending && (
              <Card title={t('订阅待核对预留')}>
                <div className="dx-stat-grid">
                  <div className="dx-stat">
                    <div className="dx-stat-value">{pending.index_complete || pending.pending_count > 0
                      ? formatNumber(pending.pending_count, i18n.language) : '—'}</div>
                    <div className="dx-stat-label">{t('待核对笔数')}</div>
                  </div>
                  <div className="dx-stat">
                    <div className="dx-stat-value">{pending.index_complete || pending.pending_count > 0
                      ? formatNumber(pending.pending_quota, i18n.language) : '—'}</div>
                    <div className="dx-stat-label">{t('已记录待核对额度')}</div>
                  </div>
                  <div className="dx-stat">
                    <div className="dx-stat-value">{pending.oldest_age_seconds == null ? '—' : fmtUptime(pending.oldest_age_seconds)}</div>
                    <div className="dx-stat-label">{t('最久等待时间（已知）')}</div>
                  </div>
                </div>
                {!pending.index_complete && <p role="status">{t('订阅索引加载不完整，仅展示已读取的记录。')}</p>}
                {pending.unknown_age_count > 0 && <p>{t('等待时间未知：{{count}} 笔', { count: pending.unknown_age_count })}</p>}
                <p>{t('仅统计已记录且未结束的预留，可能包含进行中的请求；不代表已扣费或可退款。')}</p>
                <SubscriptionHoldLookup />
              </Card>
            )}

            <Card title={t('运行信息')}>
              <div className="dx-stat-grid">
                <div className="dx-stat">
                  <div className="dx-stat-value">{runtime?.version ?? '—'}</div>
                  <div className="dx-stat-label">{t('版本')}</div>
                </div>
                <div className="dx-stat">
                  <div className="dx-stat-value">{runtime?.pid ?? '—'}</div>
                  <div className="dx-stat-label">{t('PID')}</div>
                </div>
                <div className="dx-stat">
                  <div className="dx-stat-value">
                    {runtime?.uptime_available && runtime.uptime_secs != null
                      ? fmtUptime(runtime.uptime_secs)
                      : '—'}
                  </div>
                  <div className="dx-stat-label">{t('运行时长')}</div>
                </div>
              </div>
            </Card>
          </div>

          {/* 24h 错误 top5 */}
          <Card title={t('近 24 小时错误 TOP5')}>
            {errors && errors.total_failures === 0 ? (
              <EmptyState icon="✅" message={t('近 24 小时无失败请求')} />
            ) : (
              <div className="table-wrapper"><table className="dx-table">
                <thead>
                  <tr>
                    <th style={{ width: 110 }}>{t('HTTP 状态码')}</th>
                    <th style={{ width: 90 }}>{t('次数')}</th>
                    <th>{t('最近错误消息')}</th>
                  </tr>
                </thead>
                <tbody>
                  {errors?.top?.map((e) => (
                    <tr key={e.status_code}>
                      <td>
                        <Badge tone="danger">{e.status_code}</Badge>
                      </td>
                      <td className="dx-num">{e.count}</td>
                      <td className="dx-message">{adminApiMessage(e.last_message ?? e.error_msg, '—', t)}</td>
                    </tr>
                  ))}
                </tbody>
              </table></div>
            )}
          </Card>

          {/* 渠道批量测活 */}
          <Card
            title={t('供应商批量测活')}
            actions={
              <button
                className="btn btn-primary btn-sm"
                onClick={() => void runProbes()}
                disabled={probing}
                style={{ gap: 6 }}
              >
                <Activity size={13} />
                {probing ? t('测活中...') : t('开始测活')}
              </button>
            }
          >
            <p className="dx-note">
              {t('探测已启用渠道，不更改任何状态。')}
            </p>
            {probeError && (
              <p role="alert">
                {probeError}{probes && <> {t('下方保留上次测活结果。')}</>}
              </p>
            )}
            {!probes ? (
              !probeError && <EmptyState icon="🩺" message={t('点击开始测活查看各供应商存活状态')} />
            ) : (
              <>
                <div className="dx-probe-summary">
                  <span>
                    {t('探测 {{n}} 个供应商，存活 {{alive}} 个', {
                      n: probes.probed,
                      alive: probes.alive,
                    })}（
                    {t('截止 {{s}}s', { s: probes.deadline_secs })}）
                  </span>
                </div>
                {probes.channels.length === 0 ? (
                  <EmptyState message={t('没有启用的供应商可探测')} />
                ) : (
                  <div className="table-wrapper"><table className="dx-table">
                    <thead>
                      <tr>
                        <th>{t('供应商')}</th>
                        <th style={{ width: 100 }}>{t('状态')}</th>
                        <th style={{ width: 90 }}>{t('延迟')}</th>
                        <th>{t('消息')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {probes.channels.map((p) => (
                        <tr key={p.channel_id}>
                          <td>{p.name}</td>
                          <td>
                            <Badge tone={PROBE_RESULT_TONE[p.result] ?? 'neutral'}>
                              {probeResultLabel(t, p.result)}
                            </Badge>
                          </td>
                          <td className="dx-num">{p.latency_ms}ms</td>
                          <td className="dx-message">{adminApiMessage(p.message, '—', t)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table></div>
                )}
              </>
            )}
          </Card>
        </>
      )}

      <Card title={t('熔断器快照')}>
        <p className="dx-note">
          {t('可在渠道列表重置熔断。')}
        </p>
        {breakersQuery.isPending ? (
          <p role="status">{t('读取中…')}</p>
        ) : breakersQuery.isError ? (
          <div role="alert">
            <EmptyState
              message={t('熔断状态暂不可用。')}
              action={<Button size="sm" disabled={breakersQuery.isFetching} onClick={() => void breakersQuery.refetch()}>{t('重试')}</Button>}
            />
          </div>
        ) : breakersQuery.data?.tracked === 0 ? (
          <EmptyState message={t('暂无熔断记录。')} />
        ) : (
          breakersQuery.data && (
            <>
              <div className="dx-probe-summary">
                <span>
                  {t('跟踪 {{n}} 个供应商：熔断 {{o}} · 半开 {{h}}', {
                    n: breakersQuery.data.tracked,
                    o: breakersQuery.data.open,
                    h: breakersQuery.data.halfopen,
                  })}
                </span>
              </div>
              <div className="table-wrapper"><table className="dx-table">
                <thead>
                  <tr>
                    <th>{t('供应商')}</th>
                    <th style={{ width: 80 }}>{t('状态')}</th>
                    <th style={{ width: 90 }}>{t('失败次数')}</th>
                    <th>{t('失败类型')}</th>
                    <th style={{ width: 110 }}>{t('冷却剩余')}</th>
                    <th style={{ width: 110 }}>{t('限流剩余')}</th>
                  </tr>
                </thead>
                <tbody>
                  {breakersQuery.data.breakers.map((b: DiagnosticsBreaker) => (
                    <tr key={b.channel_id}>
                      <td>{b.channel_id}</td>
                      <td>
                        <Badge tone={BREAKER_STATE_TONE[b.state] ?? 'neutral'}>
                          {breakerStateLabel(t, b.state)}
                        </Badge>
                      </td>
                      <td className="dx-num">{b.failure_count}</td>
                      <td className="dx-message">{b.failure_type || '—'}</td>
                      <td className="dx-num">
                        {b.cooldown_remaining_secs > 0 ? `${b.cooldown_remaining_secs}s` : '—'}
                      </td>
                      <td className="dx-num">
                        {b.rate_limit_remaining_secs > 0 ? `${b.rate_limit_remaining_secs}s` : '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table></div>
            </>
          )
        )}
      </Card>
    </div>
  );
}
