import { recordedLogQuota } from '../lib/log-charge-display';
import { REQUEST_FLAG_NOTE, chatSurfaceLabel, hasPurgeObservation, purgeObservationLabel } from '../lib/request-log-status';
import { parseRequestId } from '../lib/request-id';
import { loggedChannelAttribution, type LoggedChannelEvidence } from '../lib/request-log-channel';
import { useQuotaRate } from '../lib/quotaRate';
import FilterDisclosure from '../components/ui/FilterDisclosure';
import { memo, useState, useEffect, useRef, useCallback, useMemo, type MouseEvent, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router-dom';
import { Trash2, Eraser, EyeOff, Eye, Search, RefreshCw, KeyRound, MoreHorizontal } from 'lucide-react';
import { api } from '../api';
import { authHeaders, getToken, handleUnauthorized } from '../api/auth-session';
import { asArray, isAdmin } from '../lib/utils';
import { fmtTokens, fmtCost, formatDateTime } from '../lib/format';
import { getFilter, setFilter } from '../lib/filterMemory';
import { readLogLinkFilters, writeLogLink } from '../lib/log-filter-link';
import { requestLogFiltersQuery } from '../lib/request-log-query';
import { FILTERS, tableColcfgKey, tablePageSizeKey } from '../lib/storage-keys';
import {
  applyTableColumns,
  readTableColumns,
  resetTableColumns,
  writeTableColumns,
  type TableColumnDef,
  type TableColumnItem,
  type TableColumnState,
} from '../lib/tableColumns';
import TableColumnSettings from '../components/ui/TableColumnSettings';
import { useColumnResize } from '../components/ui/useColumnResize';
import { TablePaginationFooter, usePageSize, SERVER_PAGE_SIZES } from '../components/ui/TableShell';
import { Columns3 } from 'lucide-react';
import { useListKeyboard } from '../hooks/useListKeyboard';
import { useAutoRefresh } from '../hooks/useAutoRefresh';
import PageAutoRefreshControl from '../components/PageAutoRefreshControl';
import { useToast } from '../components/Toast';
import ConfirmDialog, { type ConfirmState } from '../components/ConfirmDialog';
import { RequestLogDetail, AuditLogDetail } from '../components/LogDetailDialogs';
import { RuntimeLogsPanel } from '../components/RuntimeLogsPanel';
import { Badge, Button, Card, Loading, EmptyState, Tooltip, Modal } from '../components/ui';
import PageHeader from '../components/PageHeader';
import './Logs.css';

export type LogTab = 'requests' | 'audits' | 'runtime';
type LogView = 'table' | 'timeline';

export interface RequestLogItem extends LoggedChannelEvidence {
  id: string | number;
  /** AIGX correlation ID, distinct from the internal row ID. */
  request_id?: string;
  cache_hit?: boolean;
  outcome?: 'ok' | 'error' | 'unknown';
  created_at?: number;
  user_id?: string;
  /** 后端解析的邮箱展示（user_id → email，解析失败缺省回退 user_id） */
  user_email?: string;
  key_id?: string;
  channel_id?: string;
  channel_name?: string;
  /**
   * 供应商（后端 `RequestLog.provider`）：渠道型 = 上游协议族
   *（openai_compatible / anthropic / gemini / zai / cloudflare / plugin）；
   * 账号池型 = 账号的「家」（trae / xiaohuanxiong / workbuddy …）。
   *
   * 与 `channel_name`（渠道/账号池的名字，运维可改可删）是**两个维度**。
   * 老日志没有这个键（历史数据没记过这一维）→ `undefined`，展示层回退
   * 到 `channel_name`，与改造前的显示逐字一致。
   */
  provider?: string;
  model?: string;
  origin_model?: string;
  input_tokens?: number;
  output_tokens?: number;
  cost?: number;
  /** This recorded cost is a placeholder, not proof of a zero charge. */
  station_charge_unconfirmed?: boolean;
  channel_cost?: number;
  channel_cost_known?: boolean;
  latency_ms?: number;
  /** 首字节延迟（TTFB，毫秒，后端 `RequestLog.first_response_ms`）：
   *  生成速度列算「流式段用时 = 总用时 − 首响」的原料；未捕获为 undefined。 */
  first_response_ms?: number;
  /** 本次请求的上游尝试次数（含重试；后端 `RequestLog.attempts`，缺省 1）。
   *  与详情使用同一口径，首次尝试也计入。 */
  attempts?: number;
  status_code?: number;
  error_msg?: string;
  ip?: string;
  /** 请求/响应快照（log_body 开关开启时后端记录；仅 admin 详情展示） */
  debug?: {
    request_body?: string;
    response_body?: string;
    upstream_url?: string;
  };
  /** 对话快照（**默认记录**，不依赖 log_body）：管理员可在详情里直接看对话 */
  conversation?: {
    messages: Array<{ role: string; text: string; truncated?: boolean }>;
    system_prompt_chars?: number;
    truncated_history?: boolean;
  };
  /** 调度决策回放：候选渠道列表（仅 admin 下发，普通用户已被后端剥离） */
  candidate_channels?: string[];
  /** 被过滤的渠道及原因（仅 admin；#26 起有界 64 条，溢出计入 route_truncated） */
  filtered_channels?: Array<{ channel_id: string; reason: string }>;
  /** 逐账号跳过明细（仅 admin；#26 形状：按渠道分组 + 每渠道 64 条上限 + 截断计数，
   *  与 GET /api/routing/replay 投影同构；旧日志无该字段） */
  account_skips?: Array<{
    channel_id: string;
    skipped: Array<{ account_id: string; account_name?: string; reason?: string }>;
    truncated?: number;
  }>;
  /** resolve 层候选截断计数（filtered 上限溢出；仅 admin） */
  route_truncated?: number;
  /** 最终选中渠道（仅 admin） */
  selected_channel?: string;
  /** 识别出的客户端名（规范化；空/缺省 = 老日志未记录） */
  client_name?: string;
  /** 客户端版本（能提取则有值） */
  client_version?: string;
  /** 是否使用破甲控制台（仅 admin 下发，普通用户已被后端剥离） */
  purge_applied?: boolean;
  purge_evaluated?: boolean;
  /** 命中的预设 id / 匹配档位 / 是否追加结构化后缀（仅 admin） */
  purge_preset_id?: string | null;
  purge_match_kind?: string | null;
  purge_structured_appended?: boolean | null;
  /** 技能注入命中明细（技能名 + 触发关键词，仅 admin，旧日志缺省） */
  purge_skill_hits?: Array<{ name: string; keyword: string }> | null;
  chat_surface?: string;
}

export interface AuditLogItem {
  id: string | number;
  created_at?: number;
  admin_id?: string;
  /** 后端解析的邮箱展示（admin_id → email） */
  admin_email?: string;
  action?: string;
  target?: string;
  before?: string;
  after?: string;
}

/** key_id 特殊来源 → 可读标签（非真实 API Key）。
 *  `t` 可选：传入时对已知中文标签走 i18n（英文界面不再显示中文）；不传保持旧行为，
 *  供非 i18n 上下文兼容。playground: 前缀的未知子类型是动态串，原样返回。 */
const SOURCE_LABELS: Record<string, string> = {
  chat_test: '供应商调试',
  agent: 'AI 运维',
  'playground:chat': 'Playground 对话',
  'playground:images': 'Playground 图片',
  'playground:tts': 'Playground TTS',
  'playground:transcriptions': 'Playground 转写',
};
export const sourceLabel = (
  keyId: string | undefined,
  t?: (key: string) => string,
): string | null => {
  const known = keyId ? SOURCE_LABELS[keyId] : undefined;
  if (known) return t ? t(known) : known;
  return keyId?.startsWith('playground:') ? keyId.slice('playground:'.length) : null;
};

/** The page hint is separate from API identity and is visible only to administrators. */
export function requestSourceLabel(
  log: Pick<RequestLogItem, 'key_id' | 'chat_surface'>,
  admin: boolean,
  t: (key: string, options?: { surface: string }) => string,
): string | null {
  const surface = admin && log.key_id === 'chat_test' ? chatSurfaceLabel(log.chat_surface) : null;
  return surface ? t('{{surface}}（客户端标注）', { surface: t(surface) }) : sourceLabel(log.key_id, t);
}

/** An older API may not report the execution outcome; HTTP status alone is not enough. */
const statusKind = (log: Pick<RequestLogItem, 'outcome'>): 'ok' | 'error' | 'unknown' =>
  log.outcome ?? 'unknown';

/** 生成速度口径的流式段下限（毫秒，与上游 A2A requests 页 `nft` 一致）。
 *  流式段用时（总用时 − 首响）低于此值时算出的速率虚高，退回总用时计。 */
const GEN_SPEED_FLOOR_MS = 500;

/** 生成速度（tok/s）——与上游 A2A requests 页「速度」列同口径，纯前端现算。
 *
 * 算法：输出 token ÷ 流式段用时；流式段用时 = 总用时 − 首响，仅当
 * 「首响有效（>0 且 < 总用时）、流式段 ≥ 下限、且流式段 ≥ 总用时一半」时
 * 才按流式段计，否则退回总用时（避免短流式段算出虚高速率）。
 *
 * **不做任何后端落库 / 聚合**：`latency_ms`、`first_response_ms`、
 * `output_tokens` 都是日志行已有的字段，这里零 IO、零新增请求，热路径无感。 */
export function genSpeed(
  latencyMs: number | undefined,
  firstResponseMs: number | undefined,
  outputTokens: number | undefined,
): number | null {
  const out = Number(outputTokens) || 0;
  const dur = Number(latencyMs) || 0;
  if (out <= 0 || dur <= 0) return null;
  const s = Number(firstResponseMs);
  const genMs = Number.isFinite(s) && s > 0 && s < dur ? dur - s : 0;
  const useGen = genMs >= GEN_SPEED_FLOOR_MS && genMs * 2 >= dur;
  return out / ((useGen ? genMs : dur) / 1000);
}

/** 速度读数格式：无值 → 空串；≥100 取整；其余一位小数（与上游 `sft` 一致）。 */
export function fmtSpeed(v: number | null): string {
  if (v === null) return '';
  return v >= 100 ? String(Math.round(v)) : v.toFixed(1);
}

/** 速度语义色档：无值 → 空（不配色）；≥60 good / ≥30 info / ≥15 warn / 其余 bad
 *  （与上游 `aft` 一致，坏于阈值时标红便于一眼看出上游吐字慢）。 */
export function speedTone(v: number | null): '' | 'good' | 'info' | 'warn' | 'bad' {
  if (v === null) return '';
  if (v >= 60) return 'good';
  if (v >= 30) return 'info';
  if (v >= 15) return 'warn';
  return 'bad';
}

type LogItem = RequestLogItem | AuditLogItem;

/** 触发浏览器下载（Safari/Firefox 同帧 revoke 会取消下载，延迟释放） */
function triggerDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

interface Filters {
  user: string;
  model: string;
  channel: string;
  /** 命中 Key 尾号（仅管理员，按网关 Key ID 后缀匹配） */
  key: string;
  ownedKey: string;
  /** 状态：'' 全部 / 'ok' / 'error' */
  status: string;
  /** 关键词：模糊匹配模型/渠道/错误/用户 */
  keyword: string;
  /** 客户端过滤：模糊匹配 client_name / client_version（全局，admin/普通均可用） */
  client: string;
  start: string;
  end: string;
  /**
   * 时间档位（对齐 Agent2API requests-page 的 RANGE_OPTIONS：today / yesterday / 7 / 30 /
   * month / all / custom）。它是 start/end 的**来源**而不是另一份查询条件 —— 点档位就把它
   * 换算成起止时间，请求仍然只带 start/end；手改起止时间则自动落回 custom。
   * 默认 all（= 起止都空 = 不限），与加这个档位之前的行为逐字节一致。
   */
  range: string;
}

/** 请求日志筛选的落盘键（filterMemory：跨次启动记忆，四页各自一键） */
const LS_LOGS_FILTERS = FILTERS.LOGS;
/** 公共列设置键（按 Tab 分键：请求日志 / 审计日志列集不同） */
const LS_TCOLS_REQ = tableColcfgKey('logs.requests');
const LS_TCOLS_AUDIT = tableColcfgKey('logs.audit');
/** 公共每页条数键（服务端真分页；Logs 原为固定 20 无记忆键，无搬迁） */
const LS_PSZ = tablePageSizeKey('logs');
/** 请求/审计日志后端存储层的单页硬上限是 100（`RequestLogStore::PAGE_SIZE_MAX`）。
 * 档位不得超过它——否则响应只回 100 行而分页仍按更大档位切页，会跳过中间行。 */
export const LOG_PAGE_SIZES = SERVER_PAGE_SIZES.filter((n) => n <= 100);

/** 请求日志列声明（check/user 渠道为管理员专属，非管理员 defs 不含即不可见不可拖） */
function logsReqColDefs(admin: boolean, showPurge = admin): TableColumnDef[] {
  return [
    ...(admin ? [{ key: 'check', label: '选择', align: 'center' as const, width: 36, locked: true }] : []),
    ...(admin ? [{ key: 'user', label: '用户', width: 190 }] : []),
    { key: 'time', label: '时间', width: 170, locked: true },
    { key: 'model', label: '模型', width: 150 },
    { key: 'client', label: '客户端', width: 140 },
    ...(admin ? [{ key: 'channel', label: '供应商', width: 120 }] : []),
    { key: 'tokens', label: 'Tokens', align: 'right' as const, width: 110 },
    { key: 'cost', label: admin ? '费用' : '费用（日志记录）', align: 'right' as const, width: admin ? 100 : 140 },
    { key: 'latency', label: '延迟', align: 'right' as const, width: 90 },
    // 生成速度（A2A requests 页「速度」列，同口径）：输出 token ÷ 流式段用时
    // （总用时 − 首响），流式段不足总用时一半时按总用时计。纯前端现算，
    // 后端不落库、不聚合（见 `genSpeed`）。
    { key: 'speed', label: '速度', align: 'right' as const, width: 90 },
    // 保留旧列键，兼容用户保存的列顺序和可见性。
    { key: 'retry', label: '尝试次数', align: 'center' as const, width: 100 },
    { key: 'status', label: '状态', align: 'center' as const, width: 90 },
    ...(admin && showPurge ? [{ key: 'purge', label: '破甲', align: 'center' as const, width: 70 }] : []),
  ];
}

/** 审计日志列声明 */
function logsAuditColDefs(admin: boolean): TableColumnDef[] {
  return [
    ...(admin ? [{ key: 'check', label: '选择', align: 'center' as const, width: 36, locked: true }] : []),
    { key: 'admin', label: '管理员', width: 190 },
    { key: 'time', label: '时间', width: 170, locked: true },
    { key: 'action', label: '操作', width: 140 },
    { key: 'target', label: '目标', width: 200 },
    { key: 'change', label: '变更', width: 300 },
  ];
}
/** 筛选默认值（空串 = 全部 / 不限；记忆按此收窄，存坏回落默认） */
const DEFAULT_LOGS_FILTERS: Filters = { user: '', model: '', channel: '', key: '', ownedKey: '', status: '', keyword: '', client: '', start: '', end: '', range: 'all' };

/**
 * 时间档位（对齐 Agent2API requests-page 的 RANGE_OPTIONS，含自定义区间）。
 *
 * 与 A2A 的**唯一有意偏离**：默认档是 `all`（不限），不是 `today`。本页原先就没有默认
 * 时间窗（起止为空 = 全量），改成今天会把历史日志静默藏起来 —— 那是产品决定，不是对齐。
 */
const RANGE_OPTIONS: ReadonlyArray<[string, string]> = [
  ['today', '今天'],
  ['yesterday', '昨天'],
  ['7', '近 7 天'],
  ['30', '近 30 天'],
  ['month', '本月'],
  ['all', '全部'],
  ['custom', '自定义'],
];

/** 本地日期 → `YYYY-MM-DD`（datetime-local 的日期段） */
function dayKeyOf(d: Date): string {
  const p = (n: number): string => (n < 10 ? `0${n}` : String(n));
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/**
 * 档位 → 起止时间（datetime-local 字符串 `YYYY-MM-DDTHH:mm`）。
 *
 * 口径与报表页一致：`7` / `30` 是**含今天在内**往前数（A2A 同一口径），今天从 00:00 起、
 * 到「现在」为止；`all` 清空起止（后端按不加时间条件处理）；`custom` 原样返回空串 ——
 * 自定义区间由用户自己在两个输入框里给，这里替它猜日期只会覆盖用户刚填的值。
 */
function rangeBounds(range: string, now = new Date()): { start: string; end: string } {
  const at = (d: Date, h = 0, m = 0): string =>
    `${dayKeyOf(d)}T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const back = (n: number): Date => new Date(today.getFullYear(), today.getMonth(), today.getDate() - n);
  switch (range) {
    case 'today':
      return { start: at(today, 0, 0), end: at(today, 23, 59) };
    case 'yesterday':
      return { start: at(back(1), 0, 0), end: at(back(1), 23, 59) };
    case '7':
      return { start: at(back(6), 0, 0), end: at(today, 23, 59) };
    case '30':
      return { start: at(back(29), 0, 0), end: at(today, 23, 59) };
    case 'month':
      return { start: at(new Date(today.getFullYear(), today.getMonth(), 1), 0, 0), end: at(today, 23, 59) };
    case 'all':
      return { start: '', end: '' };
    default:
      return { start: '', end: '' };
  }
}

export function resolveLogFilters(params: URLSearchParams, admin: boolean, saved: Filters): Filters {
  const link = readLogLinkFilters(params);
  // A share or drill-down must not silently inherit stale text filters from local memory.
  const hasLinkFilters = link.range || link.status || params.has('client') ||
    params.has('model') || params.has('channel');
  const base = hasLinkFilters ? DEFAULT_LOGS_FILTERS : saved;
  // Preserve existing report drill-down entry points. These text fields are consumed
  // on entry only and removed when the URL is rewritten; no email/key/keyword in links.
  const next: Filters = {
    ...base,
    model: params.get('model') ?? base.model,
    client: params.get('client') ?? base.client,
    channel: admin ? (params.get('channel') ?? base.channel) : '',
    user: admin ? base.user : '',
    key: admin ? base.key : '',
    status: link.status ?? base.status,
    range: link.range ?? base.range,
  };
  if (link.range) {
    const bounds = link.range === 'custom' ? link : rangeBounds(link.range);
    next.start = bounds.start;
    next.end = bounds.end;
  } else if (next.range === 'all') {
    // "All time" must not inherit stale saved bounds (corrupt/legacy memory).
    next.start = '';
    next.end = '';
  } else if (next.range !== 'custom') {
    // Restored preset ranges (local memory / old URL without start/end) are relative
    // to the current day; reusing saved start/end would query a stale calendar window.
    const bounds = rangeBounds(next.range);
    next.start = bounds.start;
    next.end = bounds.end;
  }
  return next;
}

/**
 * 请求日志「模型」单元格：模型名单行截断（td 带全名 title）；
 * 上游实际模型名（origin_model）作弱化副行，仅 admin 可见——后端已对普通用户
 * 把 model 重写为请求侧原名并剥离 origin_model，这里再兜一层，
 * 避免普通用户看穿实际被哪个上游模型服务。
 * 副行同样单行截断（Logs.css），title 给全名，长上游 ID 不撑行也不丢信息。
 */
export function ModelCell({ model, originModel, admin }: {
  model?: string;
  originModel?: string;
  admin: boolean;
}): JSX.Element {
  return (
    <td className="lg-cell-model" data-log-col="model" title={model || ''}>
      {model || '—'}
      {admin && originModel && originModel !== model && (
        <div className="lg-subtext" title={originModel}>← {originModel}</div>
      )}
    </td>
  );
}

export function LinkedRequestLog({ id, admin, onClose }: { id: string; admin: boolean; onClose: () => void }): JSX.Element {
  const { t } = useTranslation();
  const [state, setState] = useState<{ state: 'loading' | 'missing' | 'error' } | { state: 'found'; row: RequestLogItem }>({ state: 'loading' });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    setState({ state: 'loading' });
    void api.getExactRequestLog(id, controller.signal).then((res) => {
      if (!active) return;
      const row = res.data as unknown as RequestLogItem | undefined;
      if (res.success && row && (typeof row.id === 'string' || typeof row.id === 'number')) setState({ state: 'found', row });
      else setState({ state: 'error' });
    }).catch((error: unknown) => {
      if (!active) return;
      const status = error && typeof error === 'object' && 'status' in error ? error.status : undefined;
      setState({ state: status === 404 ? 'missing' : 'error' });
    });
    return () => { active = false; controller.abort(); };
  }, [id, attempt]);

  if (state.state === 'found') return <RequestLogDetail log={state.row} admin={admin} onClose={onClose} />;
  return (
    <Modal open title={t('查找请求记录')} onClose={onClose} size="sm">
      {state.state === 'loading' && <p role="status">{t('正在打开请求记录…')}</p>}
      {state.state === 'missing' && <p>{t('未找到可查看的请求记录。请核对请求 ID，或返回日志列表。')}</p>}
      {state.state === 'error' && <p role="alert">{t('暂时无法读取请求记录。')}</p>}
      {state.state !== 'loading' && <Button variant="outline" onClick={() => setAttempt((value) => value + 1)}>{t('重试')}</Button>}
    </Modal>
  );
}

// The row shell handles focus and selection. Keep expensive formatting and
// attribution independent from hover, draft filters and live request updates.
const LogCells = memo(function LogCells({ l, tab, admin, masked, visibleKeySet, t, lang }: {
  t: import('i18next').TFunction;
  lang: string;
  // fmtCost reads the shared snapshot. Invalidate memoized cells on rate changes.
  quotaRate: ReturnType<typeof useQuotaRate>;
  l: LogItem;
  tab: LogTab;
  admin: boolean;
  masked: boolean;
  visibleKeySet: ReadonlySet<string>;
}): JSX.Element {
  const isRequest = (_item: LogItem): _item is RequestLogItem => tab === 'requests';
  /** 脱敏显示：邮箱/渠道/IP 等敏感值打码 */
  const mask = (v: string | undefined): string => (v ? '••••' : '—');
  const userDisplay = (email: string | undefined, id: string | undefined): string => {
    if (masked) return mask(email ?? id);
    return email || id || '—';
  };
  /** 状态徽标：成功 / 失败 / 未记录（status_code=0 或缺失 → 中性） */
  const renderStatusBadge = (log: RequestLogItem, small = false): JSX.Element => {
    const k = statusKind(log);
    const cls = k === 'ok' ? 'badge badge-success' : k === 'error' ? 'badge badge-danger' : 'badge badge-neutral';
    return (
      <span className={small ? `${cls} lg-badge-sm` : cls}>
        {k === 'ok' ? t('成功') : k === 'error' ? t('失败') : '—'}
      </span>
    );
  };

  return isRequest(l) ? (
    <>
      {admin && visibleKeySet.has('user') && (
        <td className="lg-cell-user" data-log-col="user">
          <span className="log-user-cell">
            <span className="log-user-avatar">{(userDisplay(l.user_email, l.user_id) || '?').charAt(0).toUpperCase()}</span>
            <span className="lg-ellipsis">{userDisplay(l.user_email, l.user_id)}</span>
          </span>
        </td>
      )}
      {visibleKeySet.has('time') && (
        <td className="lg-nowrap" data-log-col="time">
          {formatDateTime(l.created_at, lang)}
          <div>
            {renderStatusBadge(l, true)}
            {requestSourceLabel(l, admin, t) && (
              <span className="badge badge-info lg-badge-inline" title={l.key_id}>
                {requestSourceLabel(l, admin, t)}
              </span>
            )}
          </div>
        </td>
      )}
      {visibleKeySet.has('model') && (
        <ModelCell model={l.model} originModel={l.origin_model} admin={admin} />
      )}
      {visibleKeySet.has('client') && (
        <td className="lg-cell-client" data-log-col="client"
          title={[l.client_name, l.client_version].filter(Boolean).join(' ')}>
          {l.client_name ? (
            <>
              {l.client_name}
              {l.client_version && (
                <span className="lg-subtext"> {l.client_version}</span>
              )}
            </>
          ) : (
            <span className="lg-muted">{t('未记录')}</span>
          )}
        </td>
      )}
      {admin && visibleKeySet.has('channel') && (() => {
        const { kind, channel } = loggedChannelAttribution(l);
        const label = kind === 'cache' ? t('缓存响应，未记录本次最终渠道')
          : kind === 'failed_attempt' ? t('最后记录的失败尝试')
            : kind === 'attempted' ? t('已记录尝试，最终渠道未确认')
              : kind === 'unconfirmed' ? t('最终渠道未确认') : null;
        const primary = channel && (channel.provider || channel.name || (channel.id ? `#${channel.id}` : ''));
        const hint = channel?.provider && channel.name ? channel.name : null;
        const title = !masked && channel
          ? [label, channel.provider, channel.name, channel.id ? `#${channel.id}` : ''].filter(Boolean).join(' · ')
          : label ?? undefined;
        return (
          <td className="lg-cell-channel" data-log-col="channel" title={title}>
            {label && <div className="lg-subtext">{label}</div>}
            {primary ? (masked ? mask(primary) : primary) : !label && '—'}
            {!masked && hint && <div className="lg-subtext">{hint}</div>}
          </td>
        );
      })()}
      {visibleKeySet.has('tokens') && (
        <td className="lg-cell-tokens" data-log-col="tokens">
          <span>{fmtTokens(l.input_tokens, lang)}</span>
          <span className="lg-muted"> / </span>
          <span>{fmtTokens(l.output_tokens, lang)}</span>
        </td>
      )}
      {visibleKeySet.has('cost') && (
        <td className="lg-nowrap" data-log-col="cost">{admin && l.station_charge_unconfirmed !== true
          ? fmtCost(l.cost, lang) : recordedLogQuota(l.cost, l.station_charge_unconfirmed, lang, t)}</td>
      )}
      {visibleKeySet.has('latency') && (
        <td className="lg-nowrap" data-log-col="latency">{l.latency_ms != null ? `${l.latency_ms}ms` : '—'}</td>
      )}
      {visibleKeySet.has('speed') && (
        <td className="lg-nowrap" data-log-col="speed"
          title={t('生成速度：输出 token ÷ 流式段用时（总用时 − 首响）；流式段不足总用时一半时按总用时计')}>
          {(() => {
            const v = genSpeed(l.latency_ms, l.first_response_ms, l.output_tokens);
            const txt = fmtSpeed(v);
            if (!txt) return <span className="lg-muted">—</span>;
            const tone = speedTone(v);
            return <span className={tone ? `lg-speed-${tone}` : undefined}>{txt} tok/s</span>;
          })()}
        </td>
      )}
      {visibleKeySet.has('retry') && (
        <td className="lg-nowrap" data-log-col="retry">
          {l.attempts != null && l.attempts > 1 ? (
            <span className="badge badge-warning" title={t('共尝试 {{n}} 次（含重试）', { n: l.attempts })}>
              {l.attempts}
            </span>
          ) : (
            <span className="lg-muted">{l.attempts ?? 1}</span>
          )}
        </td>
      )}
      {visibleKeySet.has('status') && (
      <td data-log-col="status">
        {l.status_code ? (
          <span className="badge badge-neutral">
            {l.status_code}
          </span>
        ) : (
          <span className="badge badge-neutral">—</span>
        )}
      </td>
      )}
      {visibleKeySet.has('purge') && (
      <td data-log-col="purge">
        {hasPurgeObservation(l) ? (
          <>
            <span
              className={l.purge_applied === true ? 'badge badge-warning' : 'badge badge-neutral'}
              title={[
                t(REQUEST_FLAG_NOTE),
                l.purge_preset_id ? `${t('预设')}: ${l.purge_preset_id}${l.purge_match_kind ? ` (${l.purge_match_kind})` : ''}` : '',
              ].filter(Boolean).join(' · ')}
            >
              {t(purgeObservationLabel(l.purge_applied, l.purge_evaluated))}
            </span>
            {l.purge_preset_id ? (
              <span className="lg-muted" data-testid="log-purge-preset" style={{ marginLeft: 4 }}>
                {l.purge_preset_id}
              </span>
            ) : null}
          </>
        ) : '—'}
      </td>
      )}
    </>
  ) : (
    <>
      {visibleKeySet.has('admin') && (
      <td className="lg-cell-admin" data-log-col="admin">
        <span className="log-user-cell">
          <span className="log-user-avatar">{(userDisplay(l.admin_email, l.admin_id) || '?').charAt(0).toUpperCase()}</span>
          <span className="lg-ellipsis">{userDisplay(l.admin_email, l.admin_id)}</span>
        </span>
      </td>
      )}
      {visibleKeySet.has('time') && (
      <td className="lg-nowrap" data-log-col="time">{formatDateTime(l.created_at, lang)}</td>
      )}
      {visibleKeySet.has('action') && (
      <td data-log-col="action"><code className="lg-code-chip">{l.action}</code></td>
      )}
      {visibleKeySet.has('target') && (
      <td className="lg-cell-target" data-log-col="target" title={l.target || ''}>{l.target}</td>
      )}
      {visibleKeySet.has('change') && (
      <td className="lg-cell-change" data-log-col="change" title={l.after || '—'}>
        {l.after || '—'}
      </td>
      )}
    </>
  );
});

export default function Logs(): JSX.Element {
  const quotaRate = useQuotaRate();
  const admin = isAdmin();
  const { t, i18n } = useTranslation();
  // A-21：tab/view/range/status/page 同步进 URL，刷新/分享后保持视图与筛选。
  const [params, setParams] = useSearchParams();
  const linkedRequest = parseRequestId(params.get('request'));
  const closeLinkedRequest = (): void => {
    const next = new URLSearchParams(params);
    next.delete('request');
    setParams(next, { replace: true });
  };
  const [tab, setTab] = useState<LogTab>(() => (admin && params.get('tab') === 'audits' ? 'audits' : admin && params.get('tab') === 'runtime' ? 'runtime' : 'requests'));
  const [view, setView] = useState<LogView>(() => (tab === 'requests' && params.get('view') === 'timeline' ? 'timeline' : 'table'));
  const [filtersOpen, setFiltersOpen] = useState(() => !window.matchMedia?.('(max-width: 767px)').matches);
  const [logs, setLogs] = useState<LogItem[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(() => {
    const p = Number(params.get('page'));
    return Number.isSafeInteger(p) && p > 1 ? p : 1;
  });
  // 每页条数走公共 usePageSize（SERVER 档位：服务端真分页无「全部」档，绝不退化全量取数）
  const [pageSize, setPageSize] = usePageSize(LS_PSZ, LOG_PAGE_SIZES, 20);
  const size = typeof pageSize === 'number' ? pageSize : 20;
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [loadError, setLoadError] = useState('');
  const [exporting, setExporting] = useState<'json' | 'csv' | null>(null);
  const addToast = useToast();
  const [confirmState, setConfirmState] = useState<ConfirmState | null>(null);
  const [selected, setSelected] = useState<Set<string | number>>(new Set());
  const [batchDeleting, setBatchDeleting] = useState(false);
  /** 行点击打开的详情条目（null 关闭） */
  const [detail, setDetail] = useState<LogItem | null>(null);
  /** 「更多操作」菜单（危险操作收纳在其中，避免常驻工具栏误触） */
  const [moreOpen, setMoreOpen] = useState(false);
  const moreRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!moreOpen) return;
    const onPointer = (event: globalThis.MouseEvent): void => {
      if (moreRef.current && !moreRef.current.contains(event.target as Node)) setMoreOpen(false);
    };
    const onKey = (event: globalThis.KeyboardEvent): void => {
      if (event.key === 'Escape') setMoreOpen(false);
    };
    document.addEventListener('mousedown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [moreOpen]);
  /** 在途请求面板（管理员：正在跑、尚未落日志的请求） */
  const [showInflight, setShowInflight] = useState(false);
  const [inflight, setInflight] = useState<import('../types').InflightRequestItem[]>([]);
  const [inflightLoading, setInflightLoading] = useState(false);
  /** 敏感信息脱敏开关（管理员：隐藏用户邮箱/渠道名/IP） */
  const [masked, setMasked] = useState(false);

  // 筛选条件的记忆：启动时从 localStorage 恢复（首查参数随之生效），变更即落盘
  const [filters, setFilters] = useState<Filters>(() => {
    const saved = getFilter(LS_LOGS_FILTERS, DEFAULT_LOGS_FILTERS);
    // 档位记忆：没有这个键的老存盘按「有没有起止」判 —— 有起止就是自定义区间，
    // 否则是不限。档位值非法（改坏 / 老版本）同样落回这两档，不猜成「今天」。
    const range = RANGE_OPTIONS.some(([v]) => v === saved.range)
      ? saved.range
      : (saved.start || saved.end ? 'custom' : 'all');
    const kept: Filters = { ...saved, range, ownedKey: '' };
    return resolveLogFilters(params, admin, kept);
  });
  const [appliedFilters, setAppliedFilters] = useState(filters);
  const session = getToken();
  const [keyOptions, setOwnedKeys] = useState<Array<{ id: string; name: string }>>([]);
  const loadedKeySession = useRef<string | null>(null);
  const ownedKeys = loadedKeySession.current === session ? keyOptions : [];
  const [ownedKeysFailed, setOwnedKeysFailed] = useState(false);
  useEffect(() => {
    setOwnedKeys([]);
    setOwnedKeysFailed(false);
    if (admin || !session) return;
    let cancelled = false;
    const stillCurrent = () => !cancelled && getToken() === session;
    void api.listTokens().then((result) => {
      if (!stillCurrent()) return;
      if (!result.success || !Array.isArray(result.data)) {
        setOwnedKeysFailed(true);
        return;
      }
      loadedKeySession.current = session;
      setOwnedKeys(result.data
        .filter((key) => typeof key.id === 'string' && key.id.length > 0)
        .map(({ id, name }) => ({ id, name: typeof name === 'string' ? name : '' })));
    }).catch(() => { if (stillCurrent()) setOwnedKeysFailed(true); });
    return () => { cancelled = true; };
  }, [admin, session]);

  useEffect(() => {
    setFilter(LS_LOGS_FILTERS, { ...appliedFilters, ownedKey: '' });
  }, [appliedFilters]);

  /** Last URL written or consumed: distinguish our replace from external navigation. */
  const lastUrlRef = useRef(params.toString());
  useEffect(() => {
    const current = params.toString();
    if (current !== lastUrlRef.current) {
      lastUrlRef.current = current;
      const nextTab: LogTab = admin && params.get('tab') === 'audits'
        ? 'audits'
        : admin && params.get('tab') === 'runtime' ? 'runtime' : 'requests';
      const nextView: LogView = nextTab === 'requests' && params.get('view') === 'timeline' ? 'timeline' : 'table';
      const p = Number(params.get('page'));
      const nextPage = Number.isSafeInteger(p) && p > 1 ? p : 1;
      const next = resolveLogFilters(params, admin, DEFAULT_LOGS_FILTERS);
      setTab(nextTab);
      setView(nextView);
      setPage(nextPage);
      setFilters(next);
      setAppliedFilters(next);
      setSelected(new Set());
      if (nextTab !== 'runtime' && nextTab === tab && nextPage === page) void load(false, next);
      return;
    }
    // Construct from an allowlist, not the current URL or any draft/free-text fields.
    const next = writeLogLink(appliedFilters, { tab, view, page });
    if (linkedRequest) next.set('request', linkedRequest);
    const nextStr = next.toString();
    if (nextStr !== current) {
      lastUrlRef.current = nextStr;
      setParams(next, { replace: true });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [admin, tab, view, appliedFilters, page, params, setParams, linkedRequest]);

  // 列设置已迁公共层（tableColumns v2）。两个 Tab 列集不同 → 各自一份键；
  // defs 含管理员专属列（check/user/channel），登录态变化时读回走演进/插回，
  // 非 admin 的 defs 不含这些列（多余的存盘键被公共层丢弃，安全）。
  const [reqCols, setReqCols] = useState<TableColumnState>(() => readTableColumns(LS_TCOLS_REQ, logsReqColDefs(admin)));
  const [auditCols, setAuditCols] = useState<TableColumnState>(() => readTableColumns(LS_TCOLS_AUDIT, logsAuditColDefs(admin)));
  useEffect(() => {
    // 登录态变化（登录/登出）后 defs 形状变了：以新 defs 重读走演进
    setReqCols(readTableColumns(LS_TCOLS_REQ, logsReqColDefs(admin)));
    setAuditCols(readTableColumns(LS_TCOLS_AUDIT, logsAuditColDefs(admin)));
  }, [admin]);
  const [colPanelOpen, setColPanelOpen] = useState(false);
  const colPanelRef = useRef<HTMLDivElement | null>(null);
  const activeColState = tab === 'requests' ? reqCols : auditCols;
  const activeSetColState = tab === 'requests' ? setReqCols : setAuditCols;
  const activeLSKey = tab === 'requests' ? LS_TCOLS_REQ : LS_TCOLS_AUDIT;
  // A local role can be stale after server-side demotion. Even a column
  // preference must not expose the internal field if the server removed it.
  const showPurge = useMemo(
    () => admin && tab === 'requests' && logs.some((log) => hasPurgeObservation(log as RequestLogItem)),
    [admin, tab, logs],
  );
  const activeDefs = useMemo(
    () => tab === 'requests' ? logsReqColDefs(admin, showPurge) : logsAuditColDefs(admin),
    [tab, admin, showPurge],
  );
  /** 列设置变更（面板回调；persist=true 才落盘） */
  const commitCols = useCallback((next: TableColumnItem[], persist: boolean) => {
    activeSetColState((prev) => {
      const items = tab === 'requests' && admin && !showPurge && !next.some((item) => item.key === 'purge')
        ? [...next, ...prev.items.filter((item) => item.key === 'purge')]
        : next;
      const nextState: TableColumnState = { ...prev, items };
      if (persist) writeTableColumns(activeLSKey, nextState);
      return nextState;
    });
  }, [activeSetColState, activeLSKey, tab, admin, showPurge]);
  const resetCols = useCallback(() => {
    activeSetColState(resetTableColumns(activeLSKey, tab === 'requests' ? logsReqColDefs(admin) : logsAuditColDefs(admin)));
  }, [activeSetColState, activeLSKey, tab, admin]);
  /** 当前 Tab 的可见列（顺序 + 显隐；列宽/对齐由公共层管理） */
  const appliedCols = useMemo(() => applyTableColumns(activeColState, activeDefs), [activeColState, activeDefs]);
  const visibleKeySet = useMemo(() => new Set(appliedCols.map((c) => c.key)), [appliedCols]);
  const colAlignMap = useMemo(() => {
    const map = {} as Record<string, string>;
    for (const item of activeColState.items) map[item.key] = item.align;
    return map;
  }, [activeColState]);
  /** 列宽拖动（公共 hook；widths 由 activeColState.items 派生，落盘走 commitCols） */
  const colResize = useColumnResize({
    widths: Object.fromEntries(
      activeColState.items.filter((i) => i.width != null).map((i) => [i.key, i.width as number]),
    ),
    setWidths: (next) => {
      commitCols(
        activeColState.items.map((i) => {
          const w = next[i.key];
          const defW = activeDefs.find((d) => d.key === i.key)?.width;
          if (w == null || (defW != null && w === defW)) {
            const { width: _drop, ...rest } = i;
            return rest;
          }
          return { ...i, width: w };
        }),
        true,
      );
    },
    defaultWidths: Object.fromEntries(activeDefs.map((d) => [d.key, d.width])),
    lockedKeys: new Set(activeDefs.filter((d) => d.locked).map((d) => d.key)),
    onCommit: () => { /* 落盘已在 setWidths 内做 */ },
  });

  // 仅 tab / 分页变化时自动加载；筛选条件由「查询」按钮显式触发，避免每键一请求
  // （运行日志 Tab 由 RuntimeLogsPanel 自取数，这里跳过请求日志加载）。
  useEffect(() => {
    if (tab === 'runtime') return;
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, page, size]);

  // 切 tab / 翻页时清空选择，避免跨页选中混淆
  useEffect(() => {
    setSelected(new Set());
  }, [tab, page]);

  // 请求序号：快速翻页/切筛选时旧响应晚到不覆盖新数据
  const loadSeq = useRef(0);
  const activeForegroundLoad = useRef<number | null>(null);
  const activeRead = useRef<AbortController | null>(null);
  useEffect(() => () => {
    activeRead.current?.abort();
    activeRead.current = null;
  }, []);

  // 键盘快捷键与表格行使用同一份列表；时间线没有可打开的表格行。
  const keyboardLogs = tab === 'requests' && view === 'timeline' ? [] : logs;
  const { searchRef, rowRefs, activeIndex, setActiveIndex } = useListKeyboard(
    keyboardLogs.length,
    (i) => { if (keyboardLogs[i]) setDetail(keyboardLogs[i]); },
    !loading && !detail && !confirmState,
  );

  // FE-05：第 1 页内改筛选/分段后，选择收敛到当前可见行 ——
  // 隐藏行不再被批量删除（原实现选择只在 tab/page 变化时清空）。
  useEffect(() => {
    setSelected((prev) => {
      if (prev.size === 0) return prev;
      const visible = new Set(logs.map((l) => l.id));
      let changed = false;
      const next = new Set<string | number>();
      for (const id of prev) {
        if (visible.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [logs]);

  // override：状态分段控件这类「离散选择」点击即查询时，需用尚未提交的新筛选值
  // 发请求（setFilters 的 state 更新是异步的，闭包里的 filters 还是旧值）。
  const load = async (silent = false, override?: Filters) => {
    // 自动轮询不能取代正在加载的手动查询、筛选或翻页。
    if (silent && activeRead.current !== null) return;
    const f = override ?? appliedFilters;
    const seq = ++loadSeq.current;
    activeRead.current?.abort();
    const controller = new AbortController();
    activeRead.current = controller;
    if (!silent) {
      activeForegroundLoad.current = seq;
      setLoading(true);
      setError('');
      setLoadError('');
    }
    try {
      let resTotal = 0;
      if (tab === 'requests') {
        const params = { ...requestLogFiltersQuery(f, admin), page, size };
        const res = await api.listRequestLogs(params, controller.signal);
        if (controller.signal.aborted || seq !== loadSeq.current) return; // 已被更新的请求取代
        setLogs(asArray<LogItem>(res?.data, '请求日志'));
        resTotal = res?.total || 0;
        setTotal(resTotal);
      } else {
        const res = await api.listAuditLogs({ page, size }, controller.signal);
        if (controller.signal.aborted || seq !== loadSeq.current) return;
        setLogs(asArray<LogItem>(res?.data, '审计日志'));
        resTotal = res?.total || 0;
        setTotal(resTotal);
      }
      // 成功的后台刷新可恢复查询错误，但不能抹掉导出或删除错误。
      setLoadError('');
      // 删空末页唯一条目后钳回有效页（total 变小页码越界显示空页）
      const totalPages = Math.max(1, Math.ceil(resTotal / size));
      if (page > totalPages) {
        setPage(totalPages);
        return; // setPage 会触发 useEffect 重新 load
      }
    } catch (err) {
      if (controller.signal.aborted || seq !== loadSeq.current) return;
      if (silent) return; // 轮询失败不覆盖页面错误状态，等下一次或手动刷新
      setLoadError(err instanceof Error ? err.message : String(err));
    } finally {
      if (activeRead.current === controller) activeRead.current = null;
      if (!controller.signal.aborted && activeForegroundLoad.current === seq) {
        activeForegroundLoad.current = null;
        setLoading(false);
      }
    }
  };

  // 前端自动刷新：按「定时任务」页配置的 logsAutoRefresh/requestsAutoRefresh
  // 轮询本页（requests tab → 请求日志刷新，audits tab → 系统事件刷新）。
  // 页面不可见时跳过，配置改动最多滞后一个周期生效。
  const autoRefreshTaskId = tab === 'requests' ? 'requestsAutoRefresh' : 'logsAutoRefresh';
  const refreshControl = useAutoRefresh(autoRefreshTaskId, () => load(true), admin && tab !== 'runtime');

  const handleBatchDelete = () => {
    // 仅处理当前可见的勾选行，不依赖收敛选择状态的 effect 已先运行。
    const ids = logs.filter((log) => selected.has(log.id)).map((log) => String(log.id));
    if (ids.length === 0) return;
    const targetLabel = tab === 'requests' ? t('请求日志') : t('审计日志');
    setConfirmState({
      title: t('删除日志'),
      message: (
        <>
          {t('确定删除选中的')} <strong>{ids.length}</strong> {t('条')}{targetLabel}？{t('该操作不可撤销。')}
        </>
      ),
      confirmText: t('删除'),
      danger: true,
      onConfirm: async () => {
        setBatchDeleting(true);
        setError('');
        try {
          const res = tab === 'requests'
            ? await api.deleteRequestLogs(ids)
            : await api.deleteAuditLogs(ids);
          addToast(`${t('已删除')} ${res?.data?.removed ?? ids.length} ${t('条')}`);
          setSelected(new Set());
          await load();
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        } finally {
          setBatchDeleting(false);
        }
      },
    });
  };

  const handleClearAll = async () => {
    const targetLabel = tab === 'requests' ? t('请求日志') : t('审计日志');
    // 先取预览：告诉管理员「会删多少条、覆盖哪段时间」，
    // 避免一键清空后才发现删错了区间。预览失败不阻断（退回通用文案）。
    let preview: { would_remove: number; oldest?: number | null; newest?: number | null } | null = null;
    if (tab === 'requests') {
      try {
        const res = await api.clearPreview(0);
        preview = res?.data ?? null;
      } catch {
        preview = null;
      }
    }
    const rangeText = preview?.oldest && preview?.newest
      ? `${fmtTime(preview.oldest)} ~ ${fmtTime(preview.newest)}`
      : null;
    setConfirmState({
      title: t('清空日志'),
      message: (
        <>
          {t('确定清空全部')}{targetLabel}？
          {preview ? (
            <div className="lg-confirm-preview">
              {t('将删除 {{n}} 条', { n: preview.would_remove })}
              {rangeText ? `（${rangeText}）` : ''}
            </div>
          ) : null}
          {t('该操作不可撤销。')}
        </>
      ),
      confirmText: t('清空'),
      danger: true,
      onConfirm: async () => {
        setBatchDeleting(true);
        setError('');
        try {
          const res = tab === 'requests'
            ? await api.clearRequestLogs()
            : await api.clearAuditLogs();
          addToast(`${t('已清空')} ${res?.data?.removed ?? 0} ${t('条')}`);
          setSelected(new Set());
          if (page !== 1) {
            setPage(1); // useEffect 会重新 load，避免闭包旧 page 双请求
          } else {
            await load();
          }
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        } finally {
          setBatchDeleting(false);
        }
      },
    });
  };

  const toggleSelect = (id: string | number): void => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleSelectAll = (): void => {
    setSelected((prev) => {
      if (prev.size === logs.length) return new Set();
      return new Set(logs.map((l) => l.id));
    });
  };

  const handleExport = async (format: 'json' | 'csv') => {
    try {
      setExporting(format);
      const query = requestLogFiltersQuery(appliedFilters, admin);
      const qs = new URLSearchParams({ format });
      for (const [field, value] of Object.entries(query)) qs.set(field, String(value));
      const res = await fetch(`/api/logs/requests/export?${qs.toString()}`, {
        headers: authHeaders(),
      });
      if (res.status === 401) {
        handleUnauthorized();
      }
      if (!res.ok) {
        const errData = await res.json().catch(() => null);
        throw new Error(errData?.error || errData?.message || `${t('导出失败')} (${res.status})`);
      }
      const body = await res.blob();
      // Excel needs the UTF-8 marker; keep the API's CSV schema unchanged.
      const blob = format === 'csv' ? new Blob(['\uFEFF', body], { type: body.type }) : body;
      triggerDownload(blob, `request_logs.${format}`);
      addToast(t('导出成功'));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setExporting(null);
    }
  };

  const applyFilters = (next: Filters, draft: Filters = next): void => {
    setFilters(draft);
    setAppliedFilters(next);
    setSelected(new Set());
    if (page === 1) void load(false, next);
    else setPage(1);
  };

  const handleSearch = (e: MouseEvent<HTMLButtonElement>) => {
    e.preventDefault();
    applyFilters(filters);
  };

  const handleFilterEnter = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key !== 'Enter' || event.nativeEvent.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    applyFilters(filters);
  };

  const applyQuickFilter = (patch: Partial<Filters>): void => {
    applyFilters({ ...appliedFilters, ...patch }, { ...filters, ...patch });
  };

  const applyStatus = (status: string): void => applyQuickFilter({ status });

  const applyRange = (range: string): void => {
    const bounds = rangeBounds(range);
    if (range === 'custom') {
      setFilters({ ...filters, range });
    } else {
      applyQuickFilter({ range, start: bounds.start, end: bounds.end });
    }
  };

  const fmtTime = (ts: number | undefined): string => formatDateTime(ts, i18n.language);
  // Empty results describe only the visible scope and retention window.
  // They do not prove that the gateway has never forwarded a request.
  const hasActiveFilter = Object.keys(appliedFilters).some((key) =>
    appliedFilters[key as keyof Filters] !== DEFAULT_LOGS_FILTERS[key as keyof Filters]);
  const hasDraftFilter = Object.keys(DEFAULT_LOGS_FILTERS).some((key) =>
    filters[key as keyof Filters] !== DEFAULT_LOGS_FILTERS[key as keyof Filters]);
  const hasFilterEdits = (Object.keys(DEFAULT_LOGS_FILTERS) as Array<keyof Filters>)
    .some((key) => filters[key] !== appliedFilters[key]);
  // Compare the same normalized query the export sends (e.g. whitespace-only keywords are ignored).
  const exportNeedsSearch = !admin && hasFilterEdits &&
    JSON.stringify(requestLogFiltersQuery(filters)) !== JSON.stringify(requestLogFiltersQuery(appliedFilters));
  const appliedLabels = [
    appliedFilters.range !== 'all' && RANGE_OPTIONS.find(([value]) => value === appliedFilters.range)?.[1],
    appliedFilters.status === 'ok' && '成功',
    appliedFilters.status === 'error' && '失败',
    appliedFilters.model && '模型',
    appliedFilters.channel && '供应商',
    appliedFilters.user && '用户',
    appliedFilters.client && '客户端',
    appliedFilters.key && '命中 Key 尾号',
    appliedFilters.ownedKey && '按我的 API 密钥筛选',
    appliedFilters.keyword && '关键词',
  ].filter((value): value is string => Boolean(value));
  const emptyText = tab === 'requests' && hasActiveFilter
    ? t('没有符合筛选条件的请求')
    : t('暂无日志');
  // 分页组件在 totalPages<=1 时不渲染；这里仍至少为 1，避免「0 页」出现
  const totalPages = Math.max(1, Math.ceil(total / size));
  const inflightRead = useRef(0);
  const loadInflight = async (): Promise<void> => {
    const request = ++inflightRead.current;
    setInflightLoading(true);
    try {
      const res = await api.listInflightRequests();
      if (request !== inflightRead.current) return;
      setInflight((res?.data ?? []) as import('../types').InflightRequestItem[]);
    } catch (err) {
      if (request !== inflightRead.current) return;
      addToast(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      if (request === inflightRead.current) setInflightLoading(false);
    }
  };

  const handleTerminateInflight = (id: string): void => {
    setConfirmState({
      title: t('终止在途请求'),
      message: t('将中断这条请求的上游流并记为失败。确定继续？'),
      confirmText: t('终止'),
      danger: true,
      onConfirm: async () => {
        try {
          await api.terminateInflightRequest(id);
          addToast(t('已终止'));
          await loadInflight();
        } catch (err) {
          addToast(err instanceof Error ? err.message : String(err), 'error');
        }
      },
    });
  };

  const isRequest = (_l: LogItem): _l is RequestLogItem => tab === 'requests';

  // ── 时间线聚合：当前页日志按小时分桶（成功/失败计数） ──
  const timelineBuckets = useMemo<[number, { ok: number; fail: number; models: Set<string> }][]>(() => {
    if (tab !== 'requests' || view !== 'timeline') return [];
    const map = new Map<number, { ok: number; fail: number; models: Set<string> }>();
    for (const l of logs) {
      const requestLog = l as RequestLogItem;
      if (!requestLog.created_at) continue;
      const hour = Math.floor(requestLog.created_at / 3600) * 3600;
      const b = map.get(hour) || { ok: 0, fail: 0, models: new Set<string>() };
      // 无状态码（0/缺省）不计入成功也不计入失败，避免把「未记录」误报成成功
      const kind = statusKind(requestLog);
      if (kind === 'ok') b.ok += 1;
      else if (kind === 'error') b.fail += 1;
      if (requestLog.model) b.models.add(requestLog.model);
      map.set(hour, b);
    }
    return Array.from(map.entries()).sort((a, b) => a[0] - b[0]);
  }, [logs, tab, view]);

  const renderTimeline = (): JSX.Element => {
    const buckets = timelineBuckets;
    if (buckets.length === 0) return <EmptyState message={t('暂无时间线数据')} />;
    const W = 720;
    const H = 160;
    const PAD_L = 46;
    const PAD_B = 26;
    const PAD_T = 12;
    const PAD_R = 12;
    const plotW = W - PAD_L - PAD_R;
    const plotH = H - PAD_T - PAD_B;
    const maxCount = Math.max(1, ...buckets.map(([, b]) => b.ok + b.fail));
    const barGap = 3;
    const barW = Math.max(2, Math.floor((plotW - barGap * (buckets.length - 1)) / buckets.length));
    const yFor = (n: number): number => PAD_T + plotH - (n / maxCount) * plotH;
    const ticks = [0, Math.round(maxCount / 2), maxCount];
    return (
      <div className="log-timeline">
        <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="lg-timeline-svg" role="img" aria-label={t('请求时间线')}>
          {ticks.map((tk) => (
            <g key={tk}>
              <line x1={PAD_L} y1={yFor(tk)} x2={W - PAD_R} y2={yFor(tk)} stroke="var(--border-color)" strokeWidth={1} />
              <text x={PAD_L - 6} y={yFor(tk) + 3} fontSize={9} fill="var(--text-2)" textAnchor="end">{tk}</text>
            </g>
          ))}
          {buckets.map(([hour, b], i) => {
            const x = PAD_L + i * (barW + barGap);
            const okH = (b.ok / maxCount) * plotH;
            const failH = (b.fail / maxCount) * plotH;
            const totalH = okH + failH;
            const label = formatDateTime(hour, i18n.language, { month: '2-digit', day: '2-digit', hour: '2-digit' });
            return (
              <g key={hour} data-hour={hour}>
                <title>{`${label} — ${t('成功')} ${b.ok} / ${t('失败')} ${b.fail}`}</title>
                <rect x={x} y={PAD_T + plotH - totalH} width={barW} height={totalH} rx={2} fill="rgba(47,111,237,0.25)" />
                <rect x={x} y={PAD_T + plotH - okH} width={barW} height={okH} rx={2} fill="var(--success-color)" />
                {b.fail > 0 && <rect x={x} y={PAD_T + plotH - totalH} width={barW} height={failH} rx={2} fill="var(--danger-color)" fillOpacity={0.8} />}
                {buckets.length <= 14 && (
                  <text x={x + barW / 2} y={H - PAD_B + 12} fontSize={8} fill="var(--text-2)" textAnchor="middle">{label}</text>
                )}
              </g>
            );
          })}
        </svg>
        <div className="log-timeline-legend">
          <span><i className="lg-legend-ok" />{t('成功')}</span>
          <span><i className="lg-legend-fail" />{t('失败')}</span>
          <span className="log-timeline-note">{t('当前页日志按小时聚合')}</span>
        </div>
      </div>
    );
  };

  // 运行日志视图：独立面板（自取数/自轮询）。早退放在所有 hook（含
  // timelineBuckets useMemo）之后，不打乱 hook 调用顺序。
  if (tab === 'runtime' && admin) {
    return (
      <div>
        <PageHeader title={t('日志与审计')} subtitle={t('运行日志、请求日志与管理员操作审计')} />
        <Card bodyClassName="">
          <div className="lg-toolbar">
            <div className="lg-toolbar-primary">
              <Button variant="outline" onClick={() => { setTab('requests'); setPage(1); setView('table'); }}>{t('请求日志')}</Button>
              <Button variant="outline" onClick={() => { setTab('audits'); setPage(1); setView('table'); }}>{t('审计日志')}</Button>
              <Button variant="primary">{t('运行日志')}</Button>
            </div>
          </div>
        </Card>
        <RuntimeLogsPanel />
      </div>
    );
  }

  return (
    <div>
      <PageHeader
        title={t(admin ? '日志与审计' : '请求日志')}
        subtitle={t(admin ? '请求日志检索与管理员操作审计' : '查看你的请求、用量和费用。')}
      />

      {(error || loadError) && <div className="error-message">{error || loadError}</div>}

      <Card bodyClassName="">
        <div className="lg-toolbar">
          <div className="lg-toolbar-primary">
            <Button variant={tab === 'requests' ? 'primary' : 'outline'} onClick={() => { setTab('requests'); setPage(1); setView('table'); }}>
              {t('请求日志')}
            </Button>
            {admin && (
              <Button variant={tab === 'audits' ? 'primary' : 'outline'} onClick={() => { setTab('audits'); setPage(1); setView('table'); }}>
                {t('审计日志')}
              </Button>
            )}
            {admin && (
              <Button variant={tab === 'runtime' ? 'primary' : 'outline'} onClick={() => { setTab('runtime'); setPage(1); setView('table'); }}>
                {t('运行日志')}
              </Button>
            )}
            {tab === 'requests' && (
              <div className="ui-tabs" role="tablist" aria-label={t('视图切换')}>
                <button type="button" role="tab" aria-selected={view === 'table'} className={`ui-tab ${view === 'table' ? 'active' : ''}`} onClick={() => setView('table')}>
                  {t('表格')}
                </button>
                <button type="button" role="tab" aria-selected={view === 'timeline'} className={`ui-tab ${view === 'timeline' ? 'active' : ''}`} onClick={() => setView('timeline')}>
                  {t('时间线')}
                </button>
              </div>
            )}
          </div>
          <div className="lg-toolbar-secondary">
            {admin && (
              <Button
                variant={showInflight ? 'primary' : 'outline'}
                size="sm"
                onClick={() => {
                  const next = !showInflight;
                  setShowInflight(next);
                  if (next) void loadInflight();
                }}
              >
                {t('在途请求')}
              </Button>
            )}
            {tab === 'requests' && (
              <>
                <Button variant="outline" size="sm" onClick={() => void handleExport('json')}
                  disabled={exporting !== null || exportNeedsSearch} aria-describedby={exportNeedsSearch ? 'log-export-hint' : undefined}>
                  {exporting === 'json' ? t('导出中…') : t('导出 JSON')}
                </Button>
                <Button variant="outline" size="sm" onClick={() => void handleExport('csv')}
                  disabled={exporting !== null || exportNeedsSearch} aria-describedby={exportNeedsSearch ? 'log-export-hint' : undefined}>
                  {exporting === 'csv' ? t('导出中…') : t('导出 CSV')}
                </Button>
                {exportNeedsSearch && (
                  <small className="lg-hint" id="log-export-hint">{t('先点击「查询」应用筛选，再导出日志。')}</small>
                )}
              </>
            )}
            {admin && (
              <button
                type="button"
                className="btn btn-outline btn-sm lg-mask-btn"
                onClick={() => setMasked((v) => !v)}
                aria-label={masked ? t('显示敏感信息') : t('脱敏开关')}
                title={masked ? t('显示敏感信息') : t('隐藏敏感信息（用户邮箱/供应商名等打码）')}
              >
                {masked ? <EyeOff size={14} /> : <Eye size={14} />}
                <span className="lg-mask-label">{masked ? t('已脱敏') : t('脱敏开关')}</span>
              </button>
            )}
            {/* 页面自动刷新（beta.7）：日志页管 logsAutoRefresh，请求日志 Tab 管 requestsAutoRefresh */}
            {admin && <PageAutoRefreshControl key={autoRefreshTaskId} {...refreshControl} />}
            {view === 'table' && (
              /* 列设置（公共面板；仅表格视图，时间线视图无列概念） */
              <div className="as-colset lg-colset" ref={colPanelRef}>
                <Tooltip label={t('列设置（显隐 / 顺序 / 对齐 / 列宽拖动）')}>
                  <button
                    type="button"
                    className={`btn btn-outline btn-sm${colPanelOpen ? ' as-colset-open' : ''}`}
                    onClick={() => setColPanelOpen((v) => !v)}
                    aria-label={t('列设置')}
                  >
                    <Columns3 size={14} />
                  </button>
                </Tooltip>
                {colPanelOpen && (
                  <TableColumnSettings
                    open
                    onClose={() => setColPanelOpen(false)}
                    defs={activeDefs}
                    items={activeColState.items.filter((item) => activeDefs.some((def) => def.key === item.key))}
                    onChange={commitCols}
                    onReset={resetCols}
                    anchorRef={colPanelRef}
                  />
                )}
              </div>
            )}
          </div>
        </div>
      </Card>

      {/* 在途请求面板：正在跑、尚未落库的请求，可逐条终止 */}
      {admin && showInflight && (
        <Card
          title={t('在途请求（{{n}}）', { n: inflight.length })}
          actions={
            <Button variant="outline" size="sm" onClick={() => void loadInflight()} disabled={inflightLoading}>
              {inflightLoading ? t('刷新中…') : t('刷新')}
            </Button>
          }
        >
          {inflight.length === 0 ? (
            <EmptyState icon="🕊️" message={t('当前没有在途请求')} />
          ) : (
            <div className="table-wrapper table-wrapper-scroll">
              <table className="dense-table">
                <thead>
                  <tr>
                    <th>{t('请求 ID')}</th>
                    <th>{t('模型')}</th>
                    <th>{t('供应商')}</th>
                    <th>{t('已运行')}</th>
                    <th>{t('类型')}</th>
                    <th>{t('操作')}</th>
                  </tr>
                </thead>
                <tbody>
                  {inflight.map((r) => (
                    <tr key={r.id}>
                      <td className="log-detail-mono">{r.id}</td>
                      <td>{r.model}</td>
                      <td>{r.channel_name || r.channel_id || '—'}</td>
                      <td>{(r.elapsed_ms / 1000).toFixed(1)}s</td>
                      <td>{r.stream ? t('流式') : t('非流式')}</td>
                      <td>
                        <Button variant="outline" size="sm" onClick={() => handleTerminateInflight(r.id)}>
                          {t('终止')}
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      )}

      {/* 筛选/操作条：请求筛选控件仅 requests Tab 显示；删除/清空/计数两个 Tab
          都要有（审计日志同样支持批量删除与清空，此前这些按钮被整体包在
          requests 分支里，导致审计 Tab 勾选后无处可删）。 */}
      <div className="lg-filter-tools">
        {tab === 'requests' && (
          <FilterDisclosure
            panelClassName="lg-filters"
            defaultOpen={filtersOpen}
            onOpenChange={setFiltersOpen}
            activeCount={appliedLabels.length}
            primary={<>
              {admin ? (
                <div className="lg-search">
                  <Search size={13} className="lg-search-icon" />
                  <input
                    ref={searchRef}
                    className="form-input"
                    value={filters.user}
                    onChange={(e) => setFilters({ ...filters, user: e.target.value })}
                    onKeyDown={handleFilterEnter}
                    placeholder={t('按用户 ID 或邮箱过滤')}
                    title={t('用户')}
                    aria-label={t('用户')}
                  />
                </div>
              ) : (
                <div className="lg-search">
                  <Search size={13} className="lg-search-icon" />
                  <input
                    ref={searchRef}
                    className="form-input"
                    value={filters.model}
                    onChange={(e) => setFilters({ ...filters, model: e.target.value })}
                    onKeyDown={handleFilterEnter}
                    placeholder={t('按模型过滤')}
                    title={t('模型')}
                    aria-label={t('模型')}
                  />
                </div>
              )}
              {/* 关键词：Enter 即查询（与「查询」按钮同口径） */}
              <div className="lg-search">
                <input
                  className="form-input"
                  value={filters.keyword}
                  onChange={(e) => setFilters({ ...filters, keyword: e.target.value })}
                  onKeyDown={handleFilterEnter}
                  placeholder={t('模型 / 供应商 / 错误信息')}
                  title={t('关键词')}
                  aria-label={t('关键词')}
                />
              </div>
              <Button size="sm" onClick={handleSearch}>{t('查询')}</Button>
              <Button size="sm" variant="ghost" className="lg-clear-btn" disabled={!hasActiveFilter && !hasDraftFilter}
                onClick={() => applyFilters({ ...DEFAULT_LOGS_FILTERS })}>{t('清除筛选')}</Button>
            </>}
          >
            {/* 时间档位：分段控件（对齐 Agent2API requests-page 的 RANGE_OPTIONS；
                默认 all「全部」= 起止都空，与加这个档位之前的行为一致） */}
            <div className="lg-seg" role="group" aria-label={t('时间范围')}>
              {RANGE_OPTIONS.map(([v, label]) => (
                <button
                  key={v}
                  type="button"
                  aria-pressed={filters.range === v}
                  className={`lg-seg-btn${filters.range === v ? ' active' : ''}`}
                  title={
                    v === 'all'
                      ? t('不限时间（默认）')
                      : v === 'custom'
                        ? t('用下面两个时间输入框自己给区间')
                        : t('点档位即按该区间查询；「近 7 天 / 近 30 天」含今天在内往前数')
                  }
                  onClick={() => applyRange(v)}
                >
                  {t(label)}
                </button>
              ))}
            </div>
            {/* 状态：分段控件（对齐模型管理 / 供应商页） */}
            <div className="lg-seg" role="group" aria-label={t('状态筛选')}>
              {(
                [
                  ['', t('全部状态')],
                  ['ok', t('成功')],
                  ['error', t('失败')],
                ] as Array<[string, string]>
              ).map(([v, label]) => (
                <button
                  key={v || 'all'}
                  type="button"
                  aria-pressed={filters.status === v}
                  className={`lg-seg-btn${filters.status === v ? ' active' : ''}`}
                  onClick={() => applyStatus(v)}
                >
                  {label}
                </button>
              ))}
            </div>
            {admin ? (
              <>
                <div className="lg-search">
                  <Search size={13} className="lg-search-icon" />
                  <input
                    className="form-input"
                    value={filters.model}
                    onChange={(e) => setFilters({ ...filters, model: e.target.value })}
                    onKeyDown={handleFilterEnter}
                    placeholder={t('按模型过滤')}
                    title={t('模型')}
                    aria-label={t('模型')}
                  />
                </div>
                <div className="lg-search">
                  <input
                    className="form-input"
                    value={filters.channel}
                    onChange={(e) => setFilters({ ...filters, channel: e.target.value })}
                    onKeyDown={handleFilterEnter}
                    placeholder={t('按供应商过滤')}
                    title={t('供应商 ID')}
                    aria-label={t('供应商 ID')}
                  />
                </div>
                <div className="lg-search">
                  <KeyRound size={13} className="lg-search-icon" />
                  <input
                    className="form-input"
                    value={filters.key}
                    onChange={(e) => setFilters({ ...filters, key: e.target.value })}
                    onKeyDown={handleFilterEnter}
                    placeholder={t('按 Key ID 尾号过滤')}
                    title={t('按 Key ID 尾号过滤')}
                    aria-label={t('命中 Key 尾号')}
                  />
                </div>
              </>
            ) : null}
            {!admin && (ownedKeys.length > 0 || filters.ownedKey || ownedKeysFailed) && (
              <div className="lg-search">
                <select className="form-input" aria-label={t('按我的 API 密钥筛选')} value={filters.ownedKey}
                  onChange={(event) => applyQuickFilter({ ownedKey: event.target.value })}>
                  <option value="">{t('全部 API 密钥')}</option>
                  {filters.ownedKey && !ownedKeys.some((key) => key.id === filters.ownedKey) &&
                    <option value={filters.ownedKey}>{t('暂无记录')}</option>}
                  {ownedKeys.map((key) => (
                    <option key={key.id} value={key.id}>
                      {key.name ? `${key.name} · ${key.id.slice(-8)}` : key.id.slice(-8)}
                    </option>
                  ))}
                </select>
                {ownedKeysFailed && <small role="status">{t('无法加载密钥，仍可查看全部用量')}</small>}
              </div>
            )}
            {/* 客户端过滤：匹配 client_name / client_version（管理员与普通用户均可用） */}
            <div className="lg-search">
              <Search size={13} className="lg-search-icon" />
              <input
                className="form-input"
                value={filters.client}
                onChange={(e) => setFilters({ ...filters, client: e.target.value })}
                onKeyDown={handleFilterEnter}
                placeholder={t('按客户端过滤')}
                title={t('客户端')}
                aria-label={t('客户端')}
              />
            </div>
            <input
              type="datetime-local"
              className="form-input lg-time"
              value={filters.start}
              // 手改起止 = 自定义区间：档位跟着回到 custom，否则界面上会同时出现
              // 「近 7 天」这颗高亮的档位和一个与它不符的起止时间
              onChange={(e) => setFilters({ ...filters, start: e.target.value, range: 'custom' })}
              onKeyDown={handleFilterEnter}
              aria-label={t('开始时间')}
            />
            <span className="lg-range-sep">~</span>
            <input
              type="datetime-local"
              className="form-input lg-time"
              value={filters.end}
              onChange={(e) => setFilters({ ...filters, end: e.target.value, range: 'custom' })}
              onKeyDown={handleFilterEnter}
              aria-label={t('结束时间')}
            />
            {!admin && <span className="lg-hint">{t('仅显示你自己的请求记录')}</span>}
          </FilterDisclosure>
        )}
        {tab === 'requests' && (appliedLabels.length > 0 || hasFilterEdits) && (
          <div className="lg-applied-filters" aria-label={t('筛选')}>
            {appliedLabels.map((label) => <Badge key={label}>{t(label)}</Badge>)}
            {hasFilterEdits && <span className="lg-hint" role="status">{t('点击「查询」应用修改')}</span>}
          </div>
        )}
        <div className="lg-filter-actions">
          <span className="lg-filters-count">{t('共 {{count}} 条', { count: total })}</span>
          {admin && (
            <div className="lg-danger-actions">
              <Button
                variant="outline"
                size="sm"
                className="lg-delete-selected"
                onClick={handleBatchDelete}
                disabled={selected.size === 0 || batchDeleting}
              >
                <Trash2 size={14} className="lg-icon-gap" />
                {t('删除选中')} {selected.size > 0 ? `(${selected.size})` : ''}
              </Button>
              {/* 危险操作收进「更多操作」菜单，避免常驻工具栏误触 */}
              <div className="lg-more" ref={moreRef}>
                <Button
                  variant="outline"
                  size="sm"
                  className="lg-more-btn"
                  aria-haspopup="menu"
                  aria-expanded={moreOpen}
                  aria-controls="log-more-menu"
                  onClick={() => setMoreOpen((v) => !v)}
                >
                  <MoreHorizontal size={14} aria-hidden="true" />
                  {t('更多操作')}
                </Button>
                {moreOpen && (
                  <div id="log-more-menu" className="lg-more-menu" role="menu" aria-label={t('更多操作')}>
                    <button
                      type="button"
                      role="menuitem"
                      className="lg-more-danger"
                      disabled={batchDeleting}
                      onClick={() => { setMoreOpen(false); void handleClearAll(); }}
                    >
                      <Eraser size={14} aria-hidden="true" />
                      {t('清空全部')}
                    </button>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </div>

      <Card title={`${tab === 'requests' ? t('请求日志') : t('审计日志')} (${total})`}>
        {loading ? (
          <Loading text={t('加载中')} />
        ) : loadError && logs.length === 0 ? (
          /* 接口失败与「没数据」不可区分的修复：加载失败且无数据时，卡片区
             明确进入错误态并给重试入口（页级 error-message 已展示完整报错，
             此处不重复文案）。有陈旧数据时保留表格 + 页级横幅。 */
          <div className="lg-error-state">
            <div className="error-message">{t('日志加载失败，请重试')}</div>
            <Button size="sm" variant="outline" onClick={() => void load()}>
              <RefreshCw size={13} className="lg-icon-gap" />
              {t('重试')}
            </Button>
          </div>
        ) : view === 'timeline' && tab === 'requests' ? (
          renderTimeline()
        ) : logs.length === 0 ? (
          <EmptyState message={emptyText} />
        ) : (
          <div className="table-wrapper table-wrapper-scroll">
            <table className="dense-table lg-logs-table">
              <colgroup>
                {appliedCols.map((c) => (
                  <col key={c.key} data-col-key={c.key} style={c.width != null ? { width: `${c.width}px` } : undefined} />
                ))}
              </colgroup>
              <thead>
                {tab === 'requests' ? (
                  <tr>
                    {appliedCols.map((c, idx) => {
                      // 末列也给把手（对齐 A2A table-columns.js 的 `.col-grip-end`）：
                      // 默认 right:-4px 会在表格右缘顶出 4px 横滚，所以末列改 right:0 往内让。
                      // 锁定列同理只锁显隐，不锁列宽。
                      const isLast = idx === appliedCols.length - 1;
                      const grip = colResize.gripProps(c.key, {
                        isLast: false,
                        locked: false,
                        defaultWidth: c.width,
                      });
                      const label = activeDefs.find((d) => d.key === c.key)?.label ?? c.key;
                      return (
                        <th
                          key={c.key}
                          style={c.width != null ? { width: `${c.width}px` } : undefined}
                          className={colAlignMap[c.key] === 'right' ? 'ta-right' : colAlignMap[c.key] === 'center' ? 'ta-center' : undefined}
                        >
                          {c.key === 'check' ? (
                            <input
                              type="checkbox"
                              checked={logs.length > 0 && selected.size === logs.length}
                              onChange={toggleSelectAll}
                              aria-label={t('全选')}
                            />
                          ) : (
                            t(label)
                          )}
                          {c.key !== 'check' && (
                            <span
                              className="as-col-grip"
                              title={t('拖动调整列宽 · 双击还原')}
                              style={isLast ? { right: 0 } : undefined}
                              {...grip}
                            />
                          )}
                        </th>
                      );
                    })}
                  </tr>
                ) : (
                  <tr>
                    {appliedCols.map((c, idx) => {
                      // 审计表的表头同样按「末列也有把手」处理（见请求表那段注释）
                      const isLast = idx === appliedCols.length - 1;
                      const grip = colResize.gripProps(c.key, {
                        isLast: false,
                        locked: false,
                        defaultWidth: c.width,
                      });
                      const label = activeDefs.find((d) => d.key === c.key)?.label ?? c.key;
                      return (
                        <th
                          key={c.key}
                          style={c.width != null ? { width: `${c.width}px` } : undefined}
                          className={colAlignMap[c.key] === 'right' ? 'ta-right' : colAlignMap[c.key] === 'center' ? 'ta-center' : undefined}
                        >
                          {c.key === 'check' ? (
                            <input
                              type="checkbox"
                              checked={logs.length > 0 && selected.size === logs.length}
                              onChange={toggleSelectAll}
                              aria-label={t('全选')}
                            />
                          ) : (
                            t(label)
                          )}
                          {c.key !== 'check' && (
                            <span
                              className="as-col-grip"
                              title={t('拖动调整列宽 · 双击还原')}
                              style={isLast ? { right: 0 } : undefined}
                              {...grip}
                            />
                          )}
                        </th>
                      );
                    })}
                  </tr>
                )}
              </thead>
              <tbody>
                {logs.map((l, i) =>
                  <tr
                    key={l.id}
                    ref={(el) => { rowRefs.current[i] = el; }}
                    className={`log-row-clickable ${activeIndex === i ? 'kbd-active' : ''}`}
                    onClick={() => setDetail(l)}
                    onMouseEnter={() => setActiveIndex(i)}
                    title={t('点击查看详情')}
                  >
                    {admin && visibleKeySet.has('check') && (
                      <td className="lg-col-check" data-log-col="check" onClick={(e) => e.stopPropagation()}>
                        <input
                          type="checkbox"
                          checked={selected.has(l.id)}
                          onChange={() => toggleSelect(l.id)}
                          aria-label={t('选择该行')}
                        />
                      </td>
                    )}
                    <LogCells
                      l={l} tab={tab} admin={admin} masked={masked} visibleKeySet={visibleKeySet}
                      t={t} lang={i18n.language} quotaRate={quotaRate}
                    />
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        )}

        {/* 分页页脚两个视图都保留：时间线聚合的是「当前页」，页脚是翻页的唯一入口
            （此前只在表格视图渲染，时间线视图无法翻页，只能看到第 1 页）。 */}
        <TablePaginationFooter
          total={total}
          page={page}
          totalPages={totalPages}
          size={pageSize}
          sizes={LOG_PAGE_SIZES}
          onSizeChange={(n) => { setPageSize(n); setPage(1); }}
          onPageChange={setPage}
        />
      </Card>

      {/* 行点击详情弹窗 */}
      {linkedRequest && <LinkedRequestLog key={linkedRequest} id={linkedRequest} admin={admin} onClose={closeLinkedRequest} />}
      {!linkedRequest && detail && isRequest(detail) && (
        <RequestLogDetail log={detail} admin={admin} onClose={() => setDetail(null)} />
      )}
      {!linkedRequest && detail && !isRequest(detail) && (
        <AuditLogDetail log={detail} onClose={() => setDetail(null)} />
      )}

      <ConfirmDialog state={confirmState} onClose={() => setConfirmState(null)} />
    </div>
  );
}
