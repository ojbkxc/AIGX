import { useTranslation } from 'react-i18next';
import { useChannelHealth, useRealtime, useTodayTokens, type ChannelHealthRow } from '../hooks/useDashboard';
import { isAdmin } from '../lib/utils';
import { formatNumber } from '../lib/format';
import './StatusLine.css';

/**
 * 单渠道错误率（0~1 比例，供加权聚合用）。
 *
 * 优先 `health.error_rate`（健康追踪快照，本身就是 0~1）；没有快照时按
 * `100 - success_rate` 反推（`success_rate` 是 0~100 百分数）。
 * 两者都缺 → 0（无数据不等于全错）。
 */
function errorRateOf(c: ChannelHealthRow): number {
  const tracked = c.health?.error_rate;
  if (typeof tracked === 'number' && Number.isFinite(tracked)) {
    return Math.max(0, Math.min(1, tracked));
  }
  if (typeof c.success_rate === 'number' && Number.isFinite(c.success_rate)) {
    return Math.max(0, Math.min(1, (100 - c.success_rate) / 100));
  }
  return 0;
}
export default function StatusLine(): JSX.Element | null {
  const { t, i18n } = useTranslation();
  const admin = isAdmin();
  const options = { enabled: admin, pollMs: 30_000 };
  const realtime = useRealtime(options);
  const health = useChannelHealth({}, options);
  const today = useTodayTokens(options);
  if (!admin) return null;

  const channels = Array.isArray(health.data) ? health.data : [];
  const failed = health.isError || realtime.isError || today.isError;
  const pending = health.isPending || realtime.isPending || today.isPending;
  const todayRequests = today.data?.request_count;
  const rps = realtime.data?.rps ?? realtime.data?.qps;
  const latency = realtime.data?.avg_latency_ms ?? 0;

  // 聚合：总请求数 / 加权错误率 / 熔断渠道数
  const totalReq = channels.reduce((s, c) => s + (c.total_requests ?? c.requests ?? 0), 0);
  const weightedError = channels.reduce(
    (s, c) => s + errorRateOf(c) * (c.total_requests ?? c.requests ?? 0),
    0,
  );
  const errorRate = totalReq > 0 ? weightedError / totalReq : 0;
  const openBreakers = channels.filter(
    (c) => String(c.circuit_breaker || '').toLowerCase() === 'open',
  ).length;

  const errorBad = errorRate > 0.05;
  const latencyBad = latency > 3000;
  const cls = (bad: boolean): string => (bad ? 'statusline-seg statusline-seg-bad' : 'statusline-seg');

  return (
    <div className="statusline" role="status" aria-label={t('网关状态')}>
      <span className="statusline-dot" data-state={failed ? 'error' : pending ? 'pending' : 'ready'} aria-hidden="true" />
      {failed && <span className="statusline-seg statusline-seg-bad">{t('状态获取失败')}</span>}
      <span className={cls(false)}>{t('今日请求')} {todayRequests == null ? '—' : formatNumber(todayRequests, i18n.language)}</span>
      <span className={cls(errorBad)}>
        {t('错误率')} {Array.isArray(health.data) ? `${(errorRate * 100).toFixed(1)}%` : '—'}
      </span>
      <span className={cls(openBreakers > 0)}>
        {t('熔断供应商')} {Array.isArray(health.data) ? openBreakers : '—'}
      </span>
      <span className={cls(false)}>RPS {typeof rps === 'number' ? rps.toFixed(1) : '—'}</span>
      <span className={cls(latencyBad)}>
        {t('平均延迟')} {latency ? `${Math.round(latency)}ms` : '—'}
      </span>
    </div>
  );
}
