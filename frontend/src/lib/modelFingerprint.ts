/**
 * 模型行为指纹检测纯逻辑（不调 t()：文案 key 由 .tsx 用字面量 t('…') 渲染，
 * 保证 i18n 扫描器能收齐三语）。
 *
 * 对齐 Agent2API v3.7.4 `ui-islands/src/islands/model-fingerprint-store.ts` 与
 * `model-fingerprint-result.tsx` 的判定/展示口径，只做纯函数与类型规整，
 * 不发起任何请求、不伪造结果。
 */

import type {
  FingerprintAnalysis,
  FingerprintCandidate,
  FingerprintVerdict,
  SavedFingerprintRecord,
} from '../types/model-fingerprint';

export type FingerprintTone = 'ok' | 'err' | 'warn' | 'info' | 'muted';

/** 允许固化到服务端的 verdict（与后端 `records.rs::ALLOWED_VERDICTS` 一致）。 */
export const PERSISTABLE_VERDICTS: readonly FingerprintVerdict[] = [
  'match',
  'mismatch',
  'drift',
  'blind',
  'not_model',
  'unscorable',
];

/** 单模型指纹探测允许的最大探测轮数 / 补测总轮数上限（对齐后端 1..=3 与 6 次上限）。 */
export const MAX_FINGERPRINT_ROUNDS = 3;
export const MAX_FINGERPRINT_ATTEMPTS = 6;

/** 与页面 rowKey 同口径：provider|model。 */
export function fingerprintRecordKey(provider: string, model: string): string {
  return `${provider}|${model}`;
}

export function isPersistableFingerprintVerdict(
  verdict: string | null | undefined,
): verdict is FingerprintVerdict {
  return typeof verdict === 'string'
    && (PERSISTABLE_VERDICTS as readonly string[]).includes(verdict);
}

export function fingerprintVerdictTone(verdict: string | null | undefined): FingerprintTone {
  switch (verdict) {
    case 'match':
      return 'ok';
    case 'mismatch':
      return 'err';
    case 'drift':
    case 'not_model':
      return 'warn';
    case 'blind':
      return 'info';
    case 'unscorable':
      return 'muted';
    default:
      return 'err';
  }
}

/** 数值概率（0..1）→ 文本百分比；非有限值返回空串（不伪造 0%）。 */
export function formatProbabilityPct(probability: number | null | undefined): string {
  if (typeof probability !== 'number' || !Number.isFinite(probability)) return '';
  return `${Math.round(probability * 100)}%`;
}

/** 毫秒耗时：非法/非正数返回 `—`。 */
export function formatFingerprintMs(value: number | null | undefined): string {
  const time = Number(value);
  if (!Number.isFinite(time) || time <= 0) return '—';
  return time < 1000 ? `${Math.round(time)} ms` : `${(time / 1000).toFixed(time < 10000 ? 2 : 1)} s`;
}

/** 固化时间：同日 `HH:mm`，跨日 `MM-DD HH:mm`；非法值返回空串。 */
export function formatFingerprintTime(ms: number | null | undefined, now = Date.now()): string {
  const value = Number(ms);
  if (!Number.isFinite(value) || value <= 0) return '';
  const date = new Date(value);
  const ref = new Date(now);
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  const sameDay = date.getFullYear() === ref.getFullYear()
    && date.getMonth() === ref.getMonth()
    && date.getDate() === ref.getDate();
  if (sameDay) return `${hh}:${mm}`;
  const mon = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${mon}-${day} ${hh}:${mm}`;
}

function normalizeModelId(raw: string): string {
  return raw.trim().toLowerCase().replace(/[_\s]+/g, '-');
}

export function isReferenceCandidate(candidateModel: string, referenceModel: string | null | undefined): boolean {
  if (!referenceModel || !referenceModel.trim()) return false;
  return normalizeModelId(candidateModel) === normalizeModelId(referenceModel);
}

/**
 * 仅展示 Top N（默认 3）；若指定了对照模型且不在 Top N 中，把对照模型附在末尾方便对比。
 * 与 A2A `model-fingerprint-result.tsx` 的候选展示口径一致，不改变原始排名顺序。
 */
export function displayFingerprintCandidates(
  analysis: Pick<FingerprintAnalysis, 'results' | 'reference_model'>,
  limit = 3,
): FingerprintCandidate[] {
  const results = Array.isArray(analysis.results) ? analysis.results : [];
  const top = results.slice(0, Math.max(0, limit));
  if (analysis.reference_model) {
    const already = top.some((c) => isReferenceCandidate(c.model, analysis.reference_model));
    if (!already) {
      const extra = results.find((c) => isReferenceCandidate(c.model, analysis.reference_model));
      if (extra) top.push(extra);
    }
  }
  return top;
}

/** 候选进度条 / 分值展示：优先闭集概率（0..1），否则回退相对占比（0..1）。 */
export function candidateBarPct(candidate: FingerprintCandidate): number {
  const raw = typeof candidate.probability === 'number' && Number.isFinite(candidate.probability)
    ? candidate.probability
    : candidate.relative_share;
  const pct = Number(raw) * 100;
  if (!Number.isFinite(pct)) return 0;
  return Math.max(0, Math.min(100, pct));
}

/** 候选分值文本：有概率时显示百分比，否则显示带正负号的排序分。 */
export function candidateScoreText(candidate: FingerprintCandidate): string {
  if (typeof candidate.probability === 'number' && Number.isFinite(candidate.probability)) {
    return `${(candidate.probability * 100).toFixed(1)}%`;
  }
  const score = typeof candidate.score === 'number' && Number.isFinite(candidate.score) ? candidate.score : 0;
  return `${score >= 0 ? '+' : ''}${score.toFixed(2)}`;
}

/** 有效输出计数汇总：无效轮次 = 总轮次 - 有效轮次（不小于 0）。 */
export function invalidOutputCount(analysis: Pick<FingerprintAnalysis, 'total_outputs' | 'used_outputs'>): number {
  const total = Number(analysis.total_outputs) || 0;
  const used = Number(analysis.used_outputs) || 0;
  return Math.max(0, total - used);
}

export interface BuildFingerprintRecordExtra {
  referenceModel?: string | null;
  bankBuiltAt?: string | null;
  updatedAtMs?: number;
}

/**
 * 把一次分析结论转成可固化的记录；失败/不可固化结论返回 null（绝不伪造记录）。
 */
export function buildFingerprintRecord(
  provider: string,
  model: string,
  analysis: FingerprintAnalysis,
  extra: BuildFingerprintRecordExtra = {},
): SavedFingerprintRecord | null {
  if (!provider.trim() || !model.trim()) return null;
  if (!isPersistableFingerprintVerdict(analysis.verdict)) return null;
  const probability = typeof analysis.probability === 'number' && Number.isFinite(analysis.probability)
    ? analysis.probability
    : null;
  const reference = analysis.reference_model
    ?? (typeof extra.referenceModel === 'string' && extra.referenceModel.trim() ? extra.referenceModel.trim() : null);
  const bankBuiltAt = (analysis.bank_built_at || extra.bankBuiltAt || '').trim();
  const updatedAtMs = typeof extra.updatedAtMs === 'number' && Number.isFinite(extra.updatedAtMs) && extra.updatedAtMs > 0
    ? Math.round(extra.updatedAtMs)
    : Date.now();
  return {
    provider,
    model,
    verdict: analysis.verdict,
    top_model: analysis.prediction_name || analysis.prediction || '',
    probability,
    summary: analysis.summary || '',
    reference_model: reference ?? null,
    bank_built_at: bankBuiltAt,
    updated_at_ms: updatedAtMs,
  };
}

/** 已固化记录的参考库版本与当前版本不一致 → 温和提示过期（不丢弃旧记录）。 */
export function isFingerprintStaleRecord(
  record: Pick<SavedFingerprintRecord, 'bank_built_at'> | null | undefined,
  currentBankBuiltAt: string | null | undefined,
): boolean {
  const recorded = (record?.bank_built_at ?? '').trim();
  const latest = (currentBankBuiltAt ?? '').trim();
  if (!recorded || !latest) return false;
  return recorded !== latest;
}

/** 后端 `store::refresh` 在「无需更新」时的固定成功文案（updated:false 但并非失败）。 */
export const FINGERPRINT_BANK_LATEST_MESSAGE = '本地指纹库已是最新版本';

/**
 * 从 `POST /api/models/fingerprint/refresh` 响应中提取真实失败原因（无失败返回空串）。
 *
 * 后端在旧库仍可用但拉取失败时返回 `updated:false` + `status.ready:true` +
 * `status.error`（如「拉取指纹参考库失败：…」）；而「已是最新版本」是成功且会清空
 * `status.error`。界面必须把前者原样展示，不能因徽标仍是「指纹库就绪」就吞掉失败原因。
 */
export function fingerprintRefreshFailure(
  res: {
    updated?: boolean;
    message?: string;
    status?: { ready?: boolean; error?: string | null } | null;
  } | null | undefined,
): string {
  const statusError = typeof res?.status?.error === 'string' ? res.status.error.trim() : '';
  const message = typeof res?.message === 'string' ? res.message.trim() : '';
  // 参考库尚未就绪：优先用后端更完整的 message（如「拉取指纹参考库失败：…」），缺失再回退 status.error
  if (res?.status && res.status.ready === false) {
    return message || statusError;
  }
  if (statusError) return statusError;
  if (res?.updated === false && message && message !== FINGERPRINT_BANK_LATEST_MESSAGE) {
    return message;
  }
  return '';
}
