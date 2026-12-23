import { memo, useState, useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import * as networkApi from '../api/network';
import { friendlyErrorMessage } from '../lib/utils';
import type { Metrics, NetworkStatusRaw } from '../types/network';
import './SystemMonitorPanel.css';
import { Signal, Activity, Server, Database, Zap } from 'lucide-react';

/** 将后端网络层状态（snake_case）映射为面板指标（账号池字段已随功能下线删除） */
function toMetrics(raw: NetworkStatusRaw): Metrics {
  const cp = raw.connection_pool;
  const sp = raw.session_pool;
  const totalRequests = cp.successful_requests + cp.failed_requests;
  const errorRate = totalRequests > 0 ? cp.failed_requests / totalRequests : 0;
  const pct = (part: number, whole: number): number =>
    whole > 0 ? Math.min(100, Math.round((part / whole) * 100)) : 0;

  return {
    // 连接使用率（活跃渠道 / 全部渠道）
    cpuUsage: pct(cp.active_connections, cp.total_connections),
    // 会话使用率（活跃用户 / 会话容量）
    memoryUsage: pct(sp.active_sessions, sp.total_sessions),
    // 请求成功率（保留整数百分比，卡片按「高=好」着色）
    diskUsage: pct(cp.successful_requests, totalRequests),
    networkTx: cp.successful_requests,
    networkRx: cp.failed_requests,
    activeConnections: cp.active_connections,
    throughput: totalRequests,
    errorRate: Number(errorRate.toFixed(4)),
    successRate: Number((1 - errorRate).toFixed(4)),
    avgLatency: cp.avg_latency_ms,
    // 当前负载 = 连接使用率（账号池负载口径已移除）
    currentLoad: pct(cp.active_connections, cp.total_connections),
    uptime: raw.last_check_at,
  };
}

interface MetricCardProps {
  title: string;
  value: string | number;
  extra?: string;
  unit?: string;
  color?: string;
}

function MetricCard({ title, value, extra, color }: MetricCardProps) {
  return (
    <div className="metric-card" style={{ borderColor: color }}>
      <div className="metric-icon" style={{ color }}>
        <Signal size={20} />
      </div>
      <div className="metric-content">
        <div className="metric-title">{title}</div>
        <div className="metric-value">{value}</div>
        {extra && <div className="metric-extra">{extra}</div>}
      </div>
    </div>
  );
}

interface TrendChartProps {
  value: number | null | undefined;
  max?: number;
  label?: string;
}

function TrendChart({ value, max, label }: TrendChartProps) {
  if (value === null || value === undefined || isNaN(value)) {
    return <span className="text-gray-500">—</span>;
  }

  const percentage = Math.min((value / (max || value * 1.5)) * 100, 100);
  const barClass = percentage < 50 ? 'bg-green' : percentage < 80 ? 'bg-yellow' : 'bg-red';

  return (
    <div className="metric-bar-wrapper">
      <span className="metric-label">{label}</span>
      <div className="metric-bar-container">
        <div className={`metric-bar ${barClass}`} style={{ width: `${percentage}%` }}></div>
      </div>
      <span className="metric-value">{value}</span>
    </div>
  );
}

interface StatusIndicatorProps {
  status: string;
}

function StatusIndicator({ status }: StatusIndicatorProps) {
  const { t } = useTranslation();
  const styles: Record<string, { bg: string; text: string; pulse: string; label: string }> = {
    online: { bg: 'bg-green-500', text: 'text-green-500', pulse: 'pulse-green', label: t('在线') },
    offline: { bg: 'bg-gray-500', text: 'text-gray-500', pulse: '', label: t('离线') },
    syncing: { bg: 'bg-yellow-500', text: 'text-yellow-500', pulse: 'pulse-yellow', label: t('同步中') },
  };
  const style = styles[status] || styles.offline;

  return (
    <div className={`flex items-center gap-2 ${style.pulse}`}>
      <div className={`w-2 h-2 rounded-full ${style.bg} ${style.pulse === 'pulse-green' ? 'animate-pulse' : ''}`} />
      <span className={`text-xs font-medium ${style.text}`}>{style.label}</span>
    </div>
  );
}

const LiveClock = memo(function LiveClock(): JSX.Element {
  const [currentTime, setCurrentTime] = useState(() => new Date());
  useEffect(() => {
    const tick = (): void => {
      if (!document.hidden) setCurrentTime(new Date());
    };
    const timer = window.setInterval(tick, 1000);
    const onVisibility = (): void => {
      if (!document.hidden) setCurrentTime(new Date());
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);
  return <span className="current-time">{currentTime.toLocaleTimeString()}</span>;
});

export default function SystemMonitorPanel() {
  const { t } = useTranslation();
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [metrics, setMetrics] = useState<Metrics | null>(null);
  /** P2-12：读取失败不再「整块消失」——保留上次数据 + 错误横幅 + 重试 */
  const [error, setError] = useState('');
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    void fetchMetrics();
    return () => {
      mountedRef.current = false;
    };
    // 挂载即拉一次，时钟由独立的 LiveClock 组件更新并随标签页可见性暂停
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const fetchMetrics = async () => {
    try {
      setLoading(true);
      const res = await networkApi.getNetworkMetrics();
      if (!mountedRef.current) return;
      const data = res.data;
      // A-11：旧代理/桩可能缺 connection_pool 等字段，直接 toMetrics 会抛
      // TypeError 并把原始异常渲染给用户。先判形状，缺字段按「读取失败」处理。
      if (
        !data ||
        typeof data !== 'object' ||
        !data.connection_pool ||
        !data.session_pool
      ) {
        throw new Error(t('系统指标读取失败，请稍后重试'));
      }
      setMetrics(toMetrics(data));
      setError('');
    } catch (err) {
      if (!mountedRef.current) return;
      // P2-12：失败保留上次数据；首次失败进入错误态（不再 return null 永久空白）。
      // A-11：原始 JS 异常不直接展示，统一回落友好文案。
      setError(friendlyErrorMessage(err, t('系统指标读取失败，请稍后重试')));
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  };

  const handleRefresh = async () => {
    try {
      setRefreshing(true);
      await fetchMetrics();
    } finally {
      setRefreshing(false);
    }
  };

  if (loading) {
    return (
      <div className="system-monitor-panel">
        <div className="skeleton-loader">
          <div className="skeleton-spinner" />
          <div className="skeleton-bar" style={{ width: '60%' }} />
          <div className="skeleton-bar" style={{ width: '40%' }} />
          <div className="skeleton-bar" style={{ width: '80%' }} />
        </div>
      </div>
    );
  }

  if (!metrics) {
    if (!error) return null;
    return (
      <div className="system-monitor-panel">
        <div className="panel-header">
          <div className="header-left">
            <Activity className="panel-icon" />
            <h2>{t('系统监控')}</h2>
          </div>
        </div>
        <div className="error-message" style={{ margin: 16 }}>
          {error}
          <button
            type="button"
            className="btn btn-outline btn-sm"
            style={{ marginLeft: 8 }}
            onClick={() => void fetchMetrics()}
          >
            {t('重试')}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="system-monitor-panel">
      <div className="panel-header">
        <div className="header-left">
          <Activity className="panel-icon" />
          <h2>{t('系统监控')}</h2>
        </div>
        <div className="header-right">
          <LiveClock />
          <button
            type="button"
            aria-label={t('刷新')}
            onClick={handleRefresh}
            className={`refresh-button ${refreshing ? 'refreshing' : ''}`}
            disabled={refreshing}
          >
            <Signal size={16} className={refreshing ? 'animate-spin' : ''} />
          </button>
        </div>
      </div>

      {error && (
        <div className="error-message" style={{ margin: '0 16px 12px' }}>
          {error}
          <button
            type="button"
            className="btn btn-outline btn-sm"
            style={{ marginLeft: 8 }}
            onClick={() => void fetchMetrics()}
          >
            {t('重试')}
          </button>
        </div>
      )}

      <div className="panel-content">
        {/* 连接 / 会话 / 请求成功率 */}
        <div className="metric-row">
          <div className="metric-row-half">
            <MetricCard
              title={t('连接使用率')}
              value={`${metrics.cpuUsage}%`}
              color={metrics.cpuUsage > 80 ? '#ef4444' : metrics.cpuUsage > 50 ? '#f59e0b' : '#22c55e'}
              extra={`${t('上次检查')}: ${formatCheckTime(metrics.uptime)}`}
            />
          </div>
          <div className="metric-row-middle">
            <MetricCard
              title={t('会话使用率')}
              value={`${metrics.memoryUsage}%`}
              color={metrics.memoryUsage > 80 ? '#ef4444' : metrics.memoryUsage > 50 ? '#f59e0b' : '#22c55e'}
            />
          </div>
          <div className="metric-row-half">
            <MetricCard
              title={t('请求成功率')}
              value={`${metrics.diskUsage}%`}
              color={metrics.diskUsage < 80 ? '#ef4444' : metrics.diskUsage < 95 ? '#f59e0b' : '#22c55e'}
            />
          </div>
        </div>

        {/* Network & I/O */}
        <div className="metric-row">
          <div className="metric-row-other">
            <div className="metric-item">
              <div className="metric-with-trend">
                <Database className="metric-icon-bg" size={24} />
                <div className="metric-details">
                  <div className="metric-title">{t('网络吞吐量')}</div>
                  <div className="metric-value-large">{formatCount(metrics.networkTx + metrics.networkRx)}</div>
                  <div className="metric-trend">
                    <TrendChart value={metrics.networkTx + metrics.networkRx} max={1000} label="Tx" />
                    <TrendChart value={metrics.networkRx} max={1000} label="Rx" />
                  </div>
                </div>
              </div>
            </div>
          </div>
          <div className="metric-row-other">
            <MetricCard title={t('活动连接')} value={metrics.activeConnections} extra={t('连接池活跃连接数')} color="#3b82f6" />
          </div>
          <div className="metric-row-other">
            <MetricCard title={t('吞吐量')} value={metrics.throughput} extra={t('累计请求数')} color="#2f6fed" />
          </div>
        </div>

        {/* Performance Metrics */}
        <div className="metric-section">
          <div className="section-title">
            <Zap className="section-icon" />
            <h3>{t('性能指标')}</h3>
          </div>
          <div className="performance-grid">
            {[
              {
                title: t('平均延迟'),
                display: formatLatency(metrics.avgLatency),
                pct: Math.max(8, Math.min(100, Math.round(((metrics.avgLatency ?? 0) / 2000) * 100))),
                color: '#22c55e',
              },
              {
                title: t('请求成功率'),
                display: formatPercent(metrics.successRate),
                pct: Math.max(8, Math.min(100, Math.round((metrics.successRate ?? 0) * 100))),
                color: '#3b82f6',
              },
              {
                title: t('错误率'),
                display: formatPercent(metrics.errorRate),
                pct: Math.max(8, Math.min(100, Math.round((metrics.errorRate ?? 0) * 100))),
                color: '#ef4444',
              },
              {
                title: t('吞吐量'),
                display: formatCount(metrics.throughput),
                pct: metrics.throughput > 0 ? 100 : 8,
                color: '#2f6fed',
              },
            ].map((metric, index) => (
              <div key={index} className="performance-item">
                <div className="metric-bars">
                  <div className="bar-vertical" style={{ height: `${metric.pct}%`, borderColor: metric.color }}>
                    <span className="bar-value">{metric.display}</span>
                  </div>
                </div>
                <div className="metric-info">
                  <div className="metric-title-small">{metric.title}</div>
                  <div className="metric-value-mini">{metric.display}</div>
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* Nodes Status：单机部署无真实分布式节点，仅展示本机状态 */}
        <div className="metric-section">
          <div className="section-title">
            <Activity className="section-icon" />
            <h3>{t('节点状态')}</h3>
          </div>
          <div className="nodes-grid">
            <div className="node-card">
              <div className="node-header">
                <Server className="node-icon" size={20} />
                <span className="node-name">{t('本机节点')}</span>
                <StatusIndicator status="online" />
              </div>
              <div className="node-metrics">
                <div className="node-metric">
                  <span className="metric-label">{t('连接使用率')}</span>
                  <span className="metric-value">{metrics.cpuUsage}%</span>
                </div>
                <div className="node-metric">
                  <span className="metric-label">{t('会话活跃率')}</span>
                  <span className="metric-value">{metrics.memoryUsage}%</span>
                </div>
                <div className="node-metric">
                  <span className="metric-label">{t('请求成功率')}</span>
                  <span className="metric-value">{metrics.diskUsage}%</span>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

/** P2-7：last_check_at 是 unix 秒（巡检时间戳），不是 uptime —— 按时间点展示。 */
function formatCheckTime(ts: number | null | undefined): string {
  if (ts === null || ts === undefined || isNaN(ts) || ts <= 0) return '—';
  const ms = ts > 1e12 ? ts : ts * 1000;
  return new Date(ms).toLocaleString();
}

function formatLatency(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || isNaN(ms)) return '—';

  if (ms < 1000) {
    return `${ms}ms`;
  }
  return `${(ms / 1000).toFixed(2)}s`;
}

function formatPercent(value: number | null | undefined): string {
  if (value === null || value === undefined || isNaN(value)) return '0%';

  const percent = value * 100;
  if (percent >= 100) return '100%';
  if (percent <= 0) return '0%';

  return `${percent.toFixed(2)}%`;
}

function formatCount(count: number | null | undefined): string {
  if (count === null || count === undefined || isNaN(count)) return '—';
  return count.toLocaleString();
}
