import { useState, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import * as networkApi from '../api/network';
import { friendlyErrorMessage } from '../lib/utils';
import type { Metrics, NetworkStatusRaw } from '../types/network';
import './SystemMonitorPanel.css';
import { Signal, Activity, Server, Database, Zap } from 'lucide-react';

/** 将后端网络层状态（snake_case）映射为面板指标 */
function toMetrics(raw: NetworkStatusRaw): Metrics {
  const cp = raw.connection_pool;
  const ap = raw.account_pool;
  const totalRequests = cp.successful_requests + cp.failed_requests;
  const errorRate = totalRequests > 0 ? cp.failed_requests / totalRequests : 0;
  const pct = (part: number, whole: number): number =>
    whole > 0 ? Math.min(100, Math.round((part / whole) * 100)) : 0;

  return {
    cpuUsage: pct(cp.active_connections, cp.total_connections),
    memoryUsage: pct(ap.busy_accounts + ap.error_accounts, ap.total_accounts),
    diskUsage: pct(raw.session_pool.active_sessions, raw.session_pool.total_sessions),
    networkTx: cp.successful_requests,
    networkRx: cp.failed_requests,
    activeConnections: cp.active_connections,
    throughput: totalRequests,
    errorRate: Number(errorRate.toFixed(4)),
    successRate: Number((1 - errorRate).toFixed(4)),
    avgLatency: cp.avg_latency_ms,
    currentLoad: pct(ap.busy_accounts, ap.total_accounts),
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
  const styles: Record<string, { bg: string; text: string; pulse: string }> = {
    online: { bg: 'bg-green-500', text: 'text-green-500', pulse: 'pulse-green' },
    offline: { bg: 'bg-gray-500', text: 'text-gray-500', pulse: '' },
    syncing: { bg: 'bg-yellow-500', text: 'text-yellow-500', pulse: 'pulse-yellow' },
  };
  const style = styles[status] || styles.offline;

  return (
    <div className={`flex items-center gap-2 ${style.pulse}`}>
      <div className={`w-2 h-2 rounded-full ${style.bg} ${style.pulse === 'pulse-green' ? 'animate-pulse' : ''}`} />
      <span className={`text-xs font-medium ${style.text}`}>{status}</span>
    </div>
  );
}

export default function SystemMonitorPanel() {
  const { t } = useTranslation();
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [metrics, setMetrics] = useState<Metrics | null>(null);
  /** P2-12：读取失败不再「整块消失」——保留上次数据 + 错误横幅 + 重试 */
  const [error, setError] = useState('');
  const [currentTime, setCurrentTime] = useState(new Date());

  useEffect(() => {
    const timer = setInterval(() => setCurrentTime(new Date()), 1000);
    fetchMetrics();
    return () => clearInterval(timer);
    // 挂载即拉一次，之后由 1s 定时只更新 currentTime（不重取指标）。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const fetchMetrics = async () => {
    try {
      setLoading(true);
      const res = await networkApi.getNetworkMetrics();
      const data = res.data;
      // A-11：旧代理/桩可能缺 connection_pool 等字段，直接 toMetrics 会抛
      // TypeError 并把原始异常渲染给用户。先判形状，缺字段按「读取失败」处理。
      if (
        !data ||
        typeof data !== 'object' ||
        !data.connection_pool ||
        !data.account_pool ||
        !data.session_pool
      ) {
        throw new Error(t('系统指标读取失败，请稍后重试'));
      }
      setMetrics(toMetrics(data));
      setError('');
    } catch (err) {
      // P2-12：失败保留上次数据；首次失败进入错误态（不再 return null 永久空白）。
      // A-11：原始 JS 异常不直接展示，统一回落友好文案。
      setError(friendlyErrorMessage(err, t('系统指标读取失败，请稍后重试')));
    } finally {
      setLoading(false);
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
          <span className="current-time">{currentTime.toLocaleTimeString()}</span>
          <button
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
        {/* CPU & Memory */}
        <div className="metric-row">
          <div className="metric-row-half">
            <MetricCard
              title={t('CPU 使用率')}
              value={`${metrics.cpuUsage}%`}
              color={metrics.cpuUsage > 80 ? '#ef4444' : metrics.cpuUsage > 50 ? '#f59e0b' : '#22c55e'}
              extra={`${t('上次检查')}: ${formatCheckTime(metrics.uptime)}`}
            />
          </div>
          <div className="metric-row-middle">
            <MetricCard
              title={t('内存使用率')}
              value={`${metrics.memoryUsage}%`}
              color={metrics.memoryUsage > 80 ? '#ef4444' : metrics.memoryUsage > 50 ? '#f59e0b' : '#22c55e'}
            />
          </div>
          <div className="metric-row-half">
            <MetricCard
              title={t('磁盘使用率')}
              value={`${metrics.diskUsage}%`}
              color={metrics.diskUsage > 80 ? '#ef4444' : metrics.diskUsage > 60 ? '#f59e0b' : '#22c55e'}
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
                  <div className="metric-value-large">{formatThroughput(metrics.networkTx + metrics.networkRx)}</div>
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
              { title: t('平均延迟'), value: formatLatency(metrics.avgLatency), unit: "ms", color: "#22c55e" },
              { title: t('请求成功率'), value: formatPercent(metrics.successRate), unit: "%", color: "#3b82f6" },
              { title: t('错误率'), value: formatPercent(metrics.errorRate), unit: "%", color: "#ef4444" },
              { title: t('吞吐量'), value: metrics.throughput, unit: t('累计请求数'), color: "#2f6fed" },
            ].map((metric, index) => (
              <div key={index} className="performance-item">
                <div className="metric-bars">
                  <div className="bar-vertical" style={{ height: `${metric.value}%`, borderColor: metric.color }}>
                    <span className="bar-value">{metric.value}</span>
                  </div>
                </div>
                <div className="metric-info">
                  <div className="metric-title-small">{metric.title}</div>
                  <div className="metric-value-mini">{metric.value} {metric.unit}</div>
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
                  <span className="metric-label">{t('账号繁忙率')}</span>
                  <span className="metric-value">{metrics.memoryUsage}%</span>
                </div>
                <div className="node-metric">
                  <span className="metric-label">{t('会话活跃率')}</span>
                  <span className="metric-value">{metrics.diskUsage}%</span>
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* Pool Load：账号池负载（真实数据，替换原"自动扩缩容"伪数据区块） */}
        <div className="metric-section">
          <div className="section-title">
            <Activity className="section-icon" />
            <h3>{t('账号池负载')}</h3>
          </div>
          <div className="scaling-status">
            <div className="scaling-avatar" style={{ background: '#22c55e' }}>
              <Activity size={24} />
            </div>
            <div className="scaling-content">
              <div className="scaling-title">
                <span className="scaling-mode">{t('账号池')}</span>
                <span className={`scaling-status-badge primary`}>{t('正常运转')}</span>
              </div>
              <div className="scaling-details">
                <div className="scaling-stat">
                  <span className="stat-label">{t('当前负载')}</span>
                  <span className="stat-value primary">{metrics.currentLoad}%</span>
                </div>
                <div className="scaling-stat">
                  <span className="stat-label">{t('平均延迟')}</span>
                  <span className="stat-value">{formatLatency(metrics.avgLatency)}</span>
                </div>
                <div className="scaling-stat">
                  <span className="stat-label">{t('请求成功率')}</span>
                  <span className="stat-value">{formatPercent(metrics.successRate)}</span>
                </div>
              </div>
            </div>
            <div className="scaling-bar-background" style={{ width: `${metrics.currentLoad ?? 0}%` }}>
              <div className="scaling-bar-indicator" style={{ left: `${metrics.currentLoad ?? 0}%`, borderColor: (metrics.currentLoad ?? 0) > 90 ? '#ef4444' : '#22c55e' }} />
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

function formatThroughput(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || isNaN(bytes)) return '—';

  if (bytes > 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} TB`;
  }
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }
  if (bytes >= 1024) {
    return `${(bytes / 1024).toFixed(2)} KB`;
  }
  return `${bytes} B/s`;
}
