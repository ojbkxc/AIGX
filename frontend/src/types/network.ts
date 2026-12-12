// 网络层类型定义（与 api/network、SystemMonitorPanel、NetworkLayer 对齐）
//
// 2026-12 瘦身：账号池功能整体下线，账号池状态/账号 CRUD/池参数类型一并删除；
// 仅保留网络层状态（连接池/会话池）、配置与监控指标。

export interface ConnectionPoolState {
  totalConnections: number;
  activeConnections: number;
  idleConnections: number;
  totalConnectionsCreated: number;
  totalConnectionsClosed: number;
  successfulRequests: number;
  failedRequests: number;
  avgLatencyMs: number;
}

export interface SessionPoolState {
  totalSessions: number;
  activeSessions: number;
  idleSessions: number;
  sessionTtlHours: number;
}

/** 网络层配置请求（账号池参数已随账号池下线删除） */
export interface NetworkConfigRequest {
  enabled: boolean;
  strategy?: string;
  connection_pool_max?: number;
  session_pool_max?: number;
}

/** 网络层持久化配置（status 接口内嵌返回，snake_case） */
export interface NetworkLayerConfig {
  enabled: boolean;
  strategy: string;
  connection_pool_max: number;
  session_pool_max: number;
}

/** 渠道信息（网络层视角） */
export interface NetworkChannelInfo {
  id: string;
  name: string;
  provider: string;
  baseUrls: string[];
  isCircuitOpen: boolean;
  healthStatus: 'healthy' | 'warning' | 'error';
  trafficRatio: number;
  priority: number;
  weight: number;
  connections: number;
  latency: number;
  successRate: number;
  lastError: string | null;
  lastChecked: number;
}

/** 分布式节点信息 */
export interface DistributedNode {
  id: string;
  name: string;
  address: string;
  status: 'online' | 'offline' | 'syncing';
  version: string;
  healthScore: number;
  cpuUsage: number;
  memoryUsage: number;
  replicationStatus: Array<{ channelId: string; status: string; latency: number }>;
  lastHeartbeat: number;
  dataCenter: string;
  isLeader: boolean;
}

/** 自动扩缩容配置 */
export interface ScalingConfig {
  minNodes: number;
  maxNodes: number;
  nodes: Array<{ id: number; status: string; load: number }>;
  autoScalingEnabled: boolean;
  scalingThreshold: number;
  cooldownPeriod: number;
  currentLoad: number;
  idealLoad: number;
  loadBalanceMode: string;
  lastScaledAt: number;
}

/** 网络层仪表盘数据 */
export interface NetworkDashboardData {
  totalRequests: number;
  activeConnections: number;
  requestSuccessRate: number;
  avgLatency: number;
  nodesOnline: number;
  nodesTotal: number;
  scalingStatus: string;
  recentErrors: string[];
}

/** 系统监控面板指标（从网络层状态聚合换算） */
export interface Metrics {
  cpuUsage: number;
  memoryUsage: number;
  diskUsage: number;
  networkTx: number;
  networkRx: number;
  activeConnections: number;
  throughput: number;
  errorRate: number;
  successRate: number;
  avgLatency: number;
  currentLoad: number;
  uptime: number;
}

/** AIGX 管理面统一响应信封（success + data） */
export interface ApiEnvelope<T> {
  success: boolean;
  data?: T;
  error?: string;
  message?: string;
}

/** 后端 /api/network/status 的 snake_case 原始结构（账号池字段已随功能下线删除） */
export interface NetworkStatusRaw {
  enabled: boolean;
  connection_pool: {
    total_connections: number;
    active_connections: number;
    idle_connections: number;
    successful_requests: number;
    failed_requests: number;
    avg_latency_ms: number;
  };
  session_pool: {
    total_sessions: number;
    active_sessions: number;
    idle_sessions: number;
    session_ttl_hours?: number;
  };
  load_balance_strategy: string;
  last_check_at: number;
  config?: NetworkLayerConfig;
}

/** 后端 PUT /api/network/config/:id 的 snake_case 响应 */
export interface NetworkConfigResponseRaw {
  enabled: boolean;
  strategy?: string;
  connection_pool_max?: number;
  session_pool_max?: number;
  [key: string]: unknown;
}
