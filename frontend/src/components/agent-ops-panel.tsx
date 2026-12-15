/**
 * AI 运维页右侧「运行信息」栏——给「用 AI 运维网关」这条主链路配的**只读观测面**。
 *
 * 为什么放在这里：`/agent` 右侧此前被 A2A 客户端检测面板占着（检测本机装了哪些
 * AI 编码客户端并帮它们接网关），那件事与「用 AI 运维网关」无关，已下架。空出来的
 * 右栏改成运维自己要看的东西——同理，这里**只读**，不承载任何写入口（写操作仍然
 * 只能由 AI 通过工具+审批去做，人在这里点按钮改网关是另一条链路）。
 *
 * 取数全部走**已经存在的管理员接口**，不臆造后端：
 *   · `GET /api/purge`                    → `runtime.{uptime_secs,inflight,upstream}` +
 *                                            `stats_24h.responses`（`src/api/admin/purge.rs`）
 *   · `GET /api/channels`                 → 渠道清单，数 `status === 'enabled'` 得活跃数
 *   · `GET /api/logs/requests?size=N`     → 最近请求（含 `status_code`/`latency_ms`/`error_msg`）
 *   · `GET /api/dashboard/realtime`    → 已有时间窗内请求量、HTTP 错误数及平均时延。
 *   · `GET /api/admin/tickets/triage-summary` → 当前客服工单分流计数（不读取内容）。
 * 五个请求各自 `allSettled`：失败的来源保留上次数据并显式标注，**不牵连**整栏
 * 与页面（运维面板取不到数不该让对话主流程看起来坏了）。
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Activity, AlertTriangle, ChevronRight, RefreshCw } from 'lucide-react';
import { api } from '../api';
import { API_BASE, request } from '../api/client';

/** 最近请求一行（只取本栏展示需要的字段，其余不猜） */
interface RecentRow {
  id: string;
  requestId: string | null;
  created_at: number;
  model: string;
  status_code: number;
  latency_ms: number | null;
  error_msg: string | null;
}

/** 网关运行摘要（缺失字段一律按「未知」渲染，不补 0 冒充真实值） */
interface GateSummary {
  uptimeSecs: number | null;
  inflight: number | null;
  upstream: string;
  requests24h: number | null;
}

interface RuntimeTraffic {
  seconds: number;
  total: number;
  errors: number;
  avgMs: number | null;
}

const TRIAGE_FIELDS = ['total', 'needs_human', 'human_requested', 'awaiting_user_confirmation'] as const;
type TriageSummary = Record<(typeof TRIAGE_FIELDS)[number], number> & { manual?: number; pending?: number; waiting?: number };

function readTriage(result: PromiseSettledResult<unknown>): TriageSummary | null {
  if (result.status !== 'fulfilled' || !result.value || typeof result.value !== 'object') return null;
  const envelope = result.value as { success?: unknown; data?: unknown };
  if (envelope.success !== true || !envelope.data || typeof envelope.data !== 'object') return null;
  const data = envelope.data as Record<string, unknown>;
  const total = data.total;
  if (typeof total !== 'number' || !Number.isSafeInteger(total) || total < 0) return null;
  const summary: TriageSummary = { total, needs_human: 0, human_requested: 0, awaiting_user_confirmation: 0 };
  for (const key of TRIAGE_FIELDS) {
    const count = data[key];
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0 || count > total) return null;
    summary[key] = count;
  }
  if (summary.human_requested > summary.needs_human || summary.awaiting_user_confirmation > total - summary.needs_human) return null;
  if (typeof data.manual === 'number' && typeof data.ai_pending === 'number'
    && [data.manual, data.ai_pending].every(n => Number.isSafeInteger(n) && n >= 0)
    && data.manual + data.ai_pending === summary.needs_human) {
    summary.manual = data.manual;
    summary.pending = data.ai_pending;
    summary.waiting = total - summary.needs_human - summary.awaiting_user_confirmation;
  }
  return summary;
}

type Source<T> = { data: T | null; failed: boolean; readAt: number | null };
interface OpsSnapshot {
  summary: Source<GateSummary>;
  channels: Source<{ enabled: number; total: number }>;
  logs: Source<RecentRow[]>;
  traffic: Source<RuntimeTraffic>;
  triage: Source<TriageSummary>;
  checkedAt: number | null;
}

const EMPTY_SNAPSHOT: OpsSnapshot = {
  summary: { data: null, failed: false, readAt: null },
  channels: { data: null, failed: false, readAt: null },
  logs: { data: null, failed: false, readAt: null },
  traffic: { data: null, failed: false, readAt: null },
  triage: { data: null, failed: false, readAt: null },
  checkedAt: null,
};

function nonnegativeNumber(value: unknown): number | null {
  if (typeof value !== 'number' && !(typeof value === 'string' && value.trim())) return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function readTraffic(value: unknown): RuntimeTraffic | null {
  if (!value || typeof value !== 'object') return null;
  const data = value as Record<string, unknown>;
  const seconds = nonnegativeNumber(data.window_secs);
  const total = nonnegativeNumber(data.total_requests);
  const errors = nonnegativeNumber(data.errors);
  if (
    seconds === null || seconds === 0 || !Number.isSafeInteger(seconds)
    || total === null || !Number.isSafeInteger(total)
    || errors === null || !Number.isSafeInteger(errors) || errors > total
  ) return null;
  return { seconds, total, errors, avgMs: nonnegativeNumber(data.avg_latency_ms) };
}

function updateSource<T>(previous: Source<T>, data: T | null, checkedAt: number): Source<T> {
  return data === null ? { ...previous, failed: true } : { data, failed: false, readAt: checkedAt };
}

function envelopeData(result: PromiseSettledResult<unknown>): unknown {
  if (result.status !== 'fulfilled' || !result.value || typeof result.value !== 'object') return null;
  const envelope = result.value as { success?: boolean; data?: unknown };
  return envelope.success === false ? null : envelope.data;
}

const RECENT_LIMIT = 5;
const REFRESH_MS = 30_000;
const REQUEST_TIMEOUT_MS = 15_000;

/** 秒 → 「2 天 3 小时」/「5 分钟」/「12 秒」；null = 未知 */
export function humanUptime(secs: number | null, t: (k: string) => string): string {
  if (secs == null || !Number.isFinite(secs) || secs < 0) return '—';
  const days = Math.floor(secs / 86_400);
  const hours = Math.floor((secs % 86_400) / 3_600);
  const mins = Math.floor((secs % 3_600) / 60);
  if (days > 0) return `${days} ${t('天')} ${hours} ${t('小时')}`;
  if (hours > 0) return `${hours} ${t('小时')} ${mins} ${t('分钟')}`;
  if (mins > 0) return `${mins} ${t('分钟')}`;
  return `${secs} ${t('秒')}`;
}

/** unix 秒 → 本地 `MM-DD HH:mm:ss`（后端 `created_at` 是秒，不是毫秒） */
export function fmtStamp(sec: number): string {
  const d = new Date(sec * 1000);
  if (Number.isNaN(d.getTime())) return '—';
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** 后端日志行 → 本栏行；缺 `created_at` 的行直接丢弃（排不出先后就不排） */
export function toRecentRows(rows: unknown): RecentRow[] {
  if (!Array.isArray(rows)) return [];
  const out: RecentRow[] = [];
  for (const raw of rows) {
    if (!raw || typeof raw !== 'object') continue;
    const r = raw as Record<string, unknown>;
    const createdAt = Number(r.created_at);
    if (!Number.isFinite(createdAt) || createdAt <= 0) continue;
    out.push({
      id: String(r.id ?? createdAt),
      requestId: typeof r.request_id === 'string' && r.request_id.trim() === r.request_id && r.request_id.length > 0
        && r.request_id !== '.' && r.request_id !== '..' && r.request_id.length <= 256
        && [...r.request_id].every((c) => c.charCodeAt(0) >= 32 && c.charCodeAt(0) !== 127) ? r.request_id : null,
      created_at: createdAt,
      model: typeof r.model === 'string' ? r.model : '',
      status_code: nonnegativeNumber(r.status_code) ?? 0,
      latency_ms: nonnegativeNumber(r.latency_ms),
      error_msg: typeof r.error_msg === 'string' && r.error_msg ? r.error_msg : null,
    });
  }
  return out.slice(0, RECENT_LIMIT);
}

/** 一行算不算「错误」：非 2xx，或带错误文本（与 /logs 的状态口径一致） */
function isFailed(row: RecentRow): boolean {
  return (row.status_code !== 0 && (row.status_code < 200 || row.status_code >= 300)) || !!row.error_msg;
}

/** 右栏运行信息面板。挂载即取数、每 30s 自刷新；卸载即停（窄屏下由抽屉挂载）。 */
export default function AgentOpsPanel({
  id, onClose, footer,
}: { id?: string; onClose?: () => void; footer?: ReactNode } = {}): JSX.Element {
  const { t } = useTranslation();
  const [snapshot, setSnapshot] = useState<OpsSnapshot>(EMPTY_SNAPSHOT);
  const [busy, setBusy] = useState(true);
  const activeLoad = useRef<AbortController | null>(null);

  const load = useCallback(async (): Promise<void> => {
    if (activeLoad.current !== null) return;
    const controller = new AbortController();
    activeLoad.current = controller;
    setBusy(true);
    const timeout = window.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    const [runtimeResult, channelsResult, logsResult, trafficResult, triageResult] = await Promise.allSettled([
      Promise.resolve().then(() => api.getPurge(undefined, controller.signal)),
      Promise.resolve().then(() => api.listChannels({}, controller.signal)),
      Promise.resolve().then(() => api.listRequestLogs({ size: RECENT_LIMIT }, controller.signal)),
      Promise.resolve().then(() => api.getRealtime(controller.signal)),
      Promise.resolve().then(() => request('GET', `${API_BASE}/admin/tickets/triage-summary`, null, { signal: controller.signal })),
    ]);
    window.clearTimeout(timeout);
    if (activeLoad.current !== controller) return;
    activeLoad.current = null;

    const runtime = envelopeData(runtimeResult) as {
      runtime?: { uptime_secs?: unknown; inflight?: unknown; upstream?: unknown };
      stats_24h?: { responses?: unknown };
    } | null;
    const nextSummary = runtime && (runtime.runtime || runtime.stats_24h) ? {
      uptimeSecs: nonnegativeNumber(runtime.runtime?.uptime_secs),
      inflight: nonnegativeNumber(runtime.runtime?.inflight),
      upstream: typeof runtime.runtime?.upstream === 'string' ? runtime.runtime.upstream : '',
      requests24h: nonnegativeNumber(runtime.stats_24h?.responses),
    } : null;
    const channelList = envelopeData(channelsResult);
    const nextChannels = Array.isArray(channelList) ? {
      enabled: channelList.filter((channel) => channel?.status === 'enabled').length,
      total: channelList.length,
    } : null;
    const logList = envelopeData(logsResult);
    const nextLogs = Array.isArray(logList) ? toRecentRows(logList) : null;

    const nextTraffic = readTraffic(envelopeData(trafficResult));
    const checkedAt = Date.now();
    setSnapshot((prev) => ({
      summary: updateSource(prev.summary, nextSummary, checkedAt),
      channels: updateSource(prev.channels, nextChannels, checkedAt),
      logs: updateSource(prev.logs, nextLogs, checkedAt),
      traffic: updateSource(prev.traffic, nextTraffic, checkedAt),
      triage: updateSource(prev.triage, readTriage(triageResult), checkedAt),
      checkedAt,
    }));
    setBusy(false);
  }, []);

  useEffect(() => {
    void load();
    const refreshWhenVisible = () => {
      if (document.visibilityState !== 'hidden') void load();
    };
    const timer = window.setInterval(refreshWhenVisible, REFRESH_MS);
    return () => {
      activeLoad.current?.abort();
      activeLoad.current = null;
      window.clearInterval(timer);
    };
  }, [load]);

  const { summary, channels, logs, traffic, triage, checkedAt } = snapshot;
  const allFailed = summary.failed && channels.failed && logs.failed && traffic.failed;
  const sampledTraffic = traffic.data;
  const recent = logs.data;
  const failed = recent?.filter(isFailed);
  const sectionStatus = (source: Source<unknown>) =>
    source.failed ? (
      <p className="agent-ops-source-status">
        <span>{source.data === null ? t('此区块加载失败') : t('刷新失败，显示上次数据')}</span>
        {source.readAt != null && <small>{t('数据读取时间')} · {fmtStamp(source.readAt / 1000)}</small>}
      </p>
    ) : null;

  const head = (title: string): JSX.Element => (
    <div className="agent-ops-head"><h2 className="agent-ops-title">{title}</h2></div>
  );

  return (
    <aside id={id} tabIndex={-1} className="agent-ops" aria-label={t('运行信息')}>
      <div className="agent-ops-bar">
        <span className="agent-ops-brand">
          <Activity size={13} />
          {t('运行信息')}
        </span>
        <span className="agent-ops-bar-actions">
          <button
            type="button"
            className="agent-ops-icon-btn"
            title={t('刷新')}
            aria-label={t('刷新')}
            disabled={busy}
            onClick={() => { void load(); }}
          >
            <RefreshCw size={13} className={busy ? 'is-spinning' : ''} />
          </button>
          {onClose && (
            <button
              type="button"
              className="agent-ops-icon-btn"
              title={t('收起')}
              aria-label={t('收起')}
              onClick={onClose}
            >
              <ChevronRight size={14} />
            </button>
          )}
        </span>
      </div>

      <p className="agent-ops-note" role="status">
        {busy
          ? t('正在刷新运行信息…')
          : checkedAt !== null && `${t('上次检查')} · ${fmtStamp(checkedAt / 1000)}`}
      </p>

      {allFailed && (
        <div className="agent-ops-note error">
          {t('加载失败')}
          <button type="button" className="agent-ops-link" disabled={busy} onClick={() => { void load(); }}>{t('重试')}</button>
        </div>
      )}

      <div className="agent-ops-body">
        <section className="agent-ops-sec" aria-label={t('运维入口')}>
          {head(t('运维入口'))}
          <p className="agent-ops-window">{t('运行信息仅供查看。以下页面在新标签页打开，由你确认并执行操作。')}</p>
          <div className="agent-ops-action-links">
            <a href="/channels?tab=health" target="_blank" rel="noopener noreferrer">{t('查看渠道健康')}</a>
            <a href="/routing" target="_blank" rel="noopener noreferrer">{t('查看路由配置')}</a>
            <a href="/tools" target="_blank" rel="noopener noreferrer">{t('MCP & Skills')}</a>
          </div>
        </section>

        <section className="agent-ops-sec" aria-label={t('客服分流')}>
          {head(t('客服分流'))}
          <p className="agent-ops-window">{t('启用后，AI 运维会核对可用记录并回答常见问题。用户可随时转人工。')}</p>
          {triage.failed ? (
            <div className="agent-ops-source-status" role="status">
              {triage.data === null ? t('未能读取分流数据') : t('分流刷新失败，显示上次数据')}
              {triage.readAt !== null && <small>{t('数据读取时间')} · {fmtStamp(triage.readAt / 1000)}</small>}
              <button type="button" className="agent-ops-link" disabled={busy} onClick={() => { void load(); }}>
                {t('重试分流概览')}
              </button>
            </div>
          ) : triage.readAt !== null ? (
            <p className="agent-ops-window">{t('数据读取时间')} · {fmtStamp(triage.readAt / 1000)}</p>
          ) : <p className="agent-ops-window">{t('正在读取客服分流…')}</p>}
          {triage.data && (
            <dl className="agent-ops-kv">
              <div><dt>{t('未关闭工单总数')}</dt><dd>{triage.data.total}</dd></div>
              <div><dt>{t('需人工处理')}</dt><dd>{triage.data.manual ?? triage.data.needs_human}</dd></div>
              {triage.data.pending !== undefined && <div><dt>{t('AI 处理中')}</dt><dd>{triage.data.pending}</dd></div>}
              {triage.data.waiting !== undefined && <div><dt>{t('待用户回复')}</dt><dd>{triage.data.waiting}</dd></div>}
              <div><dt>{t('其中：用户要求人工')}</dt><dd>{triage.data.human_requested}</dd></div>
              <div><dt>{t('等待用户确认')}</dt><dd>{triage.data.awaiting_user_confirmation}</dd></div>
            </dl>
          )}
          {triage.data && triage.data.waiting === undefined && triage.data.needs_human + triage.data.awaiting_user_confirmation < triage.data.total && (
            <p className="agent-ops-window">{t('总数包含尚未形成分流结果的工单。')}</p>
          )}
          <div className="agent-ops-action-links">
            <a href="/tickets" target="_blank" rel="noopener noreferrer">{t('前往工单处理')}</a>
          </div>
        </section>

        <section className="agent-ops-sec" aria-label={t('请求诊断')}>
          {head(t('请求诊断'))}
          {sectionStatus(traffic)}
          {sampledTraffic && (
            <>
              <p className="agent-ops-window">
                {t('最近 {{duration}}', { duration: humanUptime(sampledTraffic.seconds, t) })}
              </p>
              <dl className="agent-ops-kv">
                <div><dt>{t('请求数')}</dt><dd>{sampledTraffic.total}</dd></div>
                <div><dt>{t('HTTP 错误数')}</dt><dd>{sampledTraffic.errors}</dd></div>
                <div>
                  <dt>{t('HTTP 错误率')}</dt>
                  <dd>{sampledTraffic.total > 0
                    ? `${((sampledTraffic.errors / sampledTraffic.total) * 100).toFixed(1)}%`
                    : '—'}</dd>
                </div>
                <div>
                  <dt>{t('平均耗时')}</dt>
                  <dd>{sampledTraffic.total > 0 && sampledTraffic.avgMs !== null
                    ? `${sampledTraffic.avgMs} ms`
                    : '—'}</dd>
                </div>
              </dl>
              {sampledTraffic.total === 0 && <p className="agent-ops-empty">{t('这个时间窗内没有请求')}</p>}
            </>
          )}
        </section>

        {/* ── 网关运行状态 ── */}
        <section className="agent-ops-sec">
          {head(t('网关状态'))}
          {sectionStatus(summary)}
          {summary.data && (
            <dl className="agent-ops-kv">
              <div>
                <dt>{t('运行时长')}</dt>
                <dd>{humanUptime(summary.data.uptimeSecs, t)}</dd>
              </div>
              <div>
                <dt>{t('在途请求')}</dt>
                <dd>{summary.data.inflight == null ? '—' : summary.data.inflight}</dd>
              </div>
              <div>
                <dt>{`${t('请求数')} · 24${t('小时')}`}</dt>
                <dd>{summary.data.requests24h == null ? '—' : summary.data.requests24h}</dd>
              </div>
              <div>
                <dt>{t('上游')}</dt>
                <dd title={summary.data.upstream}>{summary.data.upstream || '—'}</dd>
              </div>
            </dl>
          )}
        </section>

        {/* ── 供应商活跃数 ── */}
        <section className="agent-ops-sec">
          {head(t('供应商'))}
          {sectionStatus(channels)}
          {channels.data && (
            <div className="agent-ops-count">
              <span className="agent-ops-count-main">{channels.data.enabled}</span>
              <span className="agent-ops-count-sub">
                {`${t('已启用')} / ${t('共')} ${channels.data.total} ${t('个')}`}
              </span>
            </div>
          )}
        </section>

        {/* ── 最近请求 ── */}
        <section className="agent-ops-sec">
          {head(t('最近请求'))}
          {sectionStatus(logs)}
          {recent && (recent.length > 0 ? (
            <ul className="agent-ops-list">
              {recent.map((row) => (
                <li key={row.id} className={`agent-ops-row${isFailed(row) ? ' is-bad' : ''}`}>
                  <span className="agent-ops-row-top">
                    <code className="agent-ops-model">{row.model || '—'}</code>
                    <span className="agent-ops-code">{row.status_code || '—'}</span>
                  </span>
                  <span className="agent-ops-row-bottom">
                    <span className="agent-ops-time">{fmtStamp(row.created_at)}</span>
                    <span className="agent-ops-lat">{row.latency_ms === null ? '—' : `${row.latency_ms} ms`}</span>
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <div className="agent-ops-empty">{t('暂无请求记录')}</div>
          ))}
        </section>

        {/* ── 最近请求中的错误；这不是对整个网关健康状态的判断。── */}
        <section className="agent-ops-sec">
          {head(t('最近错误'))}
          {failed && failed.length > 0 ? (
            <ul className="agent-ops-list">
              {failed.map((row) => (
                <li key={`err-${row.id}`} className="agent-ops-row is-bad">
                  <span className="agent-ops-row-top">
                    <AlertTriangle size={11} />
                    <code className="agent-ops-model">{row.model || '—'}</code>
                    <span className="agent-ops-code">{row.status_code || '—'}</span>
                  </span>
                  {row.requestId ? (
                    <a className="agent-ops-replay-link" href={`/routing?${new URLSearchParams({ request: row.requestId })}`}
                      target="_blank" rel="noopener noreferrer">{t('查看此请求回放')}</a>
                  ) : <span className="agent-ops-err">{t('请在请求日志查看错误详情')}</span>}
                </li>
              ))}
            </ul>
          ) : (
            recent && recent.length > 0 && !logs.failed &&
              <p className="agent-ops-empty">{t('这批最近请求未发现错误')}</p>
          )}
          {logs.failed && <p className="agent-ops-source-status">{t('最近错误状态未能更新')}</p>}
        </section>
        {footer && <div className="agent-ops-footer">{footer}</div>}
      </div>
    </aside>
  );
}