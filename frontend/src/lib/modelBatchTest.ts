/**
 * 模型批量测试 / 批量指纹检测纯逻辑（对照 Agent2API v3.7.4 固定提交 ba2afa31
 * 的 ui-islands/src/islands/models/models-batch-test-helpers.ts）。
 *
 * 本文件只放无副作用纯函数与类型，不调 t()：文案 key 由 .tsx 组件用字面量
 * t('…') 渲染，保证 i18n 扫描器能收齐三语。
 */

import type { ManagedModel } from '../types';
import type { FingerprintVerdict } from '../types/model-fingerprint';

export type BatchTestMode = 'connectivity' | 'fingerprint';

export type ConnStatus = 'idle' | 'queued' | 'running' | 'ok' | 'fail' | 'skipped' | 'aborted';
export type FpStatus = 'idle' | 'queued' | 'running' | 'done' | 'skipped' | 'fail' | 'aborted';

export interface ConnItemState {
  status: ConnStatus;
  ttftMs?: number | null;
  totalMs?: number | null;
  httpStatus?: number | null;
  /** 后端 `data.error_code` 原值（未返回则留空，不推断）。 */
  errorCode?: string | null;
  detail?: string;
}

export interface FpCandidate {
  model: string;
  share: number;
}

export interface FpItemState {
  status: FpStatus;
  round?: number;
  totalRounds?: number;
  verdict?: FingerprintVerdict;
  topModel?: string;
  probability?: number | null;
  summary?: string;
  candidates?: FpCandidate[];
  skipReason?: string;
}

/** 与 A2A model-test-dialog 同值：默认/范围/默认提示词/默认轮数 */
export const DEFAULT_PROMPT = '你好';
export const DEFAULT_TIMEOUT_SECS = 180;
export const MIN_TIMEOUT_SECS = 10;
export const MAX_TIMEOUT_SECS = 600;
export const DEFAULT_FP_ROUNDS = 3;
export const DEFAULT_CONN_CONCURRENCY = '3';
export const DEFAULT_FP_CONCURRENCY = '2';
export const CONN_CONCURRENCY_OPTIONS = ['1', '2', '3', '5'] as const;
export const FP_CONCURRENCY_OPTIONS = ['1', '2', '3'] as const;
export const FP_ROUND_OPTIONS = ['1', '2', '3'] as const;

export function modelRowKey(m: Pick<ManagedModel, 'provider' | 'id'>): string {
  return `${m.provider}|${m.id}`;
}

export interface ModelAliasInfo {
  alias: string;
  enabled: boolean;
  reasoning_effort?: string | null;
}

/** 客户可见别名（带开关）：优先 alias_entries，老后端缺省回退 aliases 合成。 */
export function modelAliases(m: Pick<ManagedModel, 'aliases' | 'alias_entries'>): ModelAliasInfo[] {
  if (Array.isArray(m.alias_entries) && m.alias_entries.length > 0) {
    return m.alias_entries
      .filter((e) => e && typeof e.alias === 'string' && e.alias.trim() !== '')
      .map((e) => ({
        alias: e.alias,
        enabled: e.enabled !== false,
        reasoning_effort: e.reasoning_effort ?? null,
      }));
  }
  return (m.aliases ?? [])
    .filter((a) => typeof a === 'string' && a.trim() !== '')
    .map((alias) => ({ alias, enabled: true, reasoning_effort: null }));
}

/** 当前仍启用、需要随「禁用失败模型」一起关闭的客户别名。 */
const NON_CHAT_CAPS = ['embedding', 'rerank', 'image', 'audio'] as const;

/**
 * 非对话模型判定：AIGX 的能力标签里没有 chat 且命中 embedding / rerank /
 * image / audio（AIGX 的 `/api/models/test` 仅支持对话协议，不能拿对话探针
 * 去测非对话模型）。
 */
export function isNonChatModel(model: Pick<ManagedModel, 'capabilities'>): boolean {
  const caps = (model.capabilities ?? []).map((c) => String(c).toLowerCase());
  if (caps.includes('chat')) return false;
  return caps.some((c) => NON_CHAT_CAPS.some((needle) => c.includes(needle)));
}

export type BlockReason = '' | 'no_source' | 'unsupported_source' | 'non_chat';

function sourceBlockReason(model: Pick<ManagedModel, 'sources'>): BlockReason {
  const sources = model.sources ?? [];
  if (!sources.length) return 'no_source';
  if (sources.every(source => source.supports_direct_model_test === false)) return 'unsupported_source';
  return '';
}

/** 批量连通性测试前置校验：返回码由组件翻译；非空 = 跳过不发送。 */
export function connectivityBlockReason(
  model: Pick<ManagedModel, 'sources' | 'capabilities'>,
): BlockReason {
  const blocked = sourceBlockReason(model);
  if (blocked) return blocked;
  if (isNonChatModel(model)) return 'non_chat';
  return '';
}

/** 指纹检测前置校验（非对话模型由 skipNonChat 开关单独处理）。 */
export function fingerprintBlockReason(
  model: Pick<ManagedModel, 'sources'>,
): BlockReason {
  return sourceBlockReason(model);
}

const REASONING_RANK: Record<string, number> = {
  off: 0,
  none: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
};

/**
 * 批量连通性测试的默认思考等级（空串 = 不传、跟随映射）：
 * - 非对话模型不传；
 * - 默认绑定关闭或任一启用别名已绑定思考等级 → 跟随映射不传；
 * - 模型明确声明档位时取最高的正向档位（A2A defaultTestReasoning 口径）。
 */
export function batchTestReasoningFor(
  model: Pick<ManagedModel, 'capabilities' | 'default_enabled' | 'aliases' | 'alias_entries' | 'reasoning_levels'>,
): string {
  if (isNonChatModel(model)) return '';
  if (model.default_enabled === false) return '';
  const bound = modelAliases(model).some(
    (a) => a.enabled && typeof a.reasoning_effort === 'string' && a.reasoning_effort.trim() !== '',
  );
  if (bound) return '';
  const levels = (model.reasoning_levels ?? []).map((l) => String(l).trim()).filter(Boolean);
  if (levels.length === 0) return '';
  let best = '';
  let bestRank = -1;
  for (const level of levels) {
    const rank = REASONING_RANK[level.toLowerCase()] ?? -1;
    if (rank > bestRank) {
      bestRank = rank;
      best = level;
    }
  }
  return bestRank > 0 ? best : '';
}

/** 解析超时输入（秒）：空串 = 默认 180；非整数或越界返回 null（由调用方报错）。 */
export function parseTimeoutSecs(input: string): number | null {
  const trimmed = String(input ?? '').trim();
  if (!trimmed) return DEFAULT_TIMEOUT_SECS;
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  if (!Number.isInteger(value) || value < MIN_TIMEOUT_SECS || value > MAX_TIMEOUT_SECS) return null;
  return value;
}

export interface ConnStats {
  ok: number;
  fail: number;
  skipped: number;
  aborted: number;
  active: number;
  queued: number;
  finished: number;
  pct: number;
}

export function computeConnStats(
  models: readonly ManagedModel[],
  connMap: Readonly<Record<string, ConnItemState>>,
): ConnStats {
  let ok = 0;
  let fail = 0;
  let skipped = 0;
  let aborted = 0;
  let active = 0;
  let queued = 0;
  for (const model of models) {
    const status = connMap[modelRowKey(model)]?.status;
    if (status === 'ok') ok += 1;
    else if (status === 'fail') fail += 1;
    else if (status === 'skipped') skipped += 1;
    else if (status === 'aborted') aborted += 1;
    else if (status === 'running') active += 1;
    else if (status === 'queued') queued += 1;
  }
  // 已中止不算完成：进度停在真实出结论的比例，不伪装成 100%。
  const finished = ok + fail + skipped;
  const pct = models.length ? Math.round((finished / models.length) * 100) : 0;
  return { ok, fail, skipped, aborted, active, queued, finished, pct };
}

export interface FpStats {
  match: number;
  mismatch: number;
  drift: number;
  blind: number;
  notModel: number;
  unscorable: number;
  skipped: number;
  fail: number;
  aborted: number;
  finished: number;
  pct: number;
}

export function computeFpStats(
  models: readonly ManagedModel[],
  fpMap: Readonly<Record<string, FpItemState>>,
): FpStats {
  let match = 0;
  let mismatch = 0;
  let drift = 0;
  let blind = 0;
  let notModel = 0;
  let unscorable = 0;
  let skipped = 0;
  let fail = 0;
  let aborted = 0;
  let finished = 0;
  for (const model of models) {
    const state = fpMap[modelRowKey(model)];
    if (!state) continue;
    if (state.status === 'skipped') {
      skipped += 1;
      finished += 1;
    } else if (state.status === 'fail') {
      fail += 1;
      finished += 1;
    } else if (state.status === 'aborted') {
      aborted += 1;
    } else if (state.status === 'done') {
      finished += 1;
      if (state.verdict === 'match') match += 1;
      else if (state.verdict === 'mismatch') mismatch += 1;
      else if (state.verdict === 'drift') drift += 1;
      else if (state.verdict === 'blind') blind += 1;
      else if (state.verdict === 'not_model') notModel += 1;
      else if (state.verdict === 'unscorable') unscorable += 1;
      else fail += 1;
    }
  }
  const pct = models.length ? Math.round((finished / models.length) * 100) : 0;
  return { match, mismatch, drift, blind, notModel, unscorable, skipped, fail, aborted, finished, pct };
}

/**
 * 中止后：在途/排队标记为 `aborted`（界面显示「已中止」），已完成结论原样保留。
 *
 * 与 A2A 的有意分叉：A2A 把在途/排队还原成 `idle`（看起来像从未测过），
 * AIGX 保留「已中止」标记，避免用户把中止误读成「待测试」。
 */
export function resetAbortedConnMap(
  prev: Readonly<Record<string, ConnItemState>>,
): Record<string, ConnItemState> {
  const next: Record<string, ConnItemState> = {};
  for (const [key, item] of Object.entries(prev)) {
    next[key] = item.status === 'running' || item.status === 'queued' ? { status: 'aborted' } : item;
  }
  return next;
}

export function resetAbortedFpMap(
  prev: Readonly<Record<string, FpItemState>>,
): Record<string, FpItemState> {
  const next: Record<string, FpItemState> = {};
  for (const [key, item] of Object.entries(prev)) {
    next[key] = item.status === 'running' || item.status === 'queued' ? { status: 'aborted' } : item;
  }
  return next;
}

function isFailed(model: ManagedModel, mode: BatchTestMode, connMap: Readonly<Record<string, ConnItemState>>, fpMap: Readonly<Record<string, FpItemState>>): boolean {
  const key = modelRowKey(model);
  return mode === 'connectivity' ? connMap[key]?.status === 'fail' : fpMap[key]?.status === 'fail';
}

/** 「仅重试失败」目标：选中模型里测试状态为失败的全部模型（不要求仍启用）。 */
export function failedTestTargets(
  models: readonly ManagedModel[],
  mode: BatchTestMode,
  connMap: Readonly<Record<string, ConnItemState>>,
  fpMap: Readonly<Record<string, FpItemState>>,
): ManagedModel[] {
  return models.filter((model) => isFailed(model, mode, connMap, fpMap));
}
