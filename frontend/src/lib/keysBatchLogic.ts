/**
 * 网关 Key 批量编辑增量逻辑（对齐 A2A v3.7.5 `keys-batch-logic.ts`，适配 AIGX Token 字段）。
 *
 * - 支持四种访问范围维度（提供商 / 账号 / 路由组 / 模型）的不变、覆盖、追加、移除；
 * - 「追加 / 移除」只作用于白名单 Key，自动跳过不限或黑名单 Key；移除若会清空列表也跳过；
 * - 有效期支持顺延（按天 / 小时）：永久 Key 跳过，已过期 Key 从当前时间起算；
 * - 纯函数模块：错误以结构化 code 返回，文案在 .tsx 中用字面量 t('…') 渲染（保证 i18n 扫描收齐）。
 */
import type { TokenUsageLimit } from '../types';
import {
  usageLimitFromForm,
  type UsageLimitForm,
} from '../components/UsageLimitEditor';

export type ListMode = 'allow' | 'deny';
export type ScopeDimension = 'providers' | 'accounts' | 'routingGroups' | 'models';
export type ScopeBatchOp = 'keep' | 'overwrite' | 'add' | 'remove';
export type ExpiryBatchOp = 'keep' | 'overwrite' | 'extend';
export type ExtendUnit = 'days' | 'hours';

export type ScopeDraft = {
  op: ScopeBatchOp;
  listMode: ListMode;
  values: string[];
};

export type ExpiryDraft = {
  op: ExpiryBatchOp;
  /** '' = 永久（overwrite 模式下） */
  overwriteInput: string;
  extendAmount: string;
  extendUnit: ExtendUnit;
};

export type BatchDraft = {
  expiry: ExpiryDraft;
  scopes: Record<ScopeDimension, ScopeDraft>;
  maxConcurrent: { dirty: boolean; input: string };
  usageLimit: { dirty: boolean; form: UsageLimitForm };
};

/** 直接对应 AIGX PUT /api/tokens/:id 请求体字段 */
export type KeyBatchPatch = Record<string, unknown>;

/** 适配 AIGX TokenItem 的最小输入结构（expires_at 为秒级时间戳） */
export interface KeyBatchEntry {
  id: string | number;
  name?: string;
  expires_at?: number | null;
  allowed_providers?: string[] | string | null;
  provider_list_mode?: string | null;
  allowed_accounts?: string[] | string | null;
  account_list_mode?: string | null;
  allowed_routing_groups?: string[] | string | null;
  routing_group_list_mode?: string | null;
  allowed_models?: string[] | string | null;
  model_list_mode?: string | null;
  max_concurrent?: number | null;
  usageLimit?: TokenUsageLimit | null;
}

export const EXTEND_PRESETS: ReadonlyArray<{ amount: number; unit: ExtendUnit }> = [
  { amount: 1, unit: 'days' },
  { amount: 7, unit: 'days' },
  { amount: 30, unit: 'days' },
];

export const MAX_EXTEND_DAYS = 3650;
export const MAX_EXTEND_HOURS = 87600;
export const MAX_CONCURRENT_LIMIT = 10000;

const MS_PER_HOUR = 60 * 60 * 1000;
const MS_PER_DAY = 24 * MS_PER_HOUR;

export type ExtendParseResult =
  | { ok: true; ms: number; amount: number; unit: ExtendUnit }
  | { ok: false; code: ExtendErrorCode };

export type ExtendErrorCode =
  | 'extend_empty'
  | 'extend_not_positive'
  | 'extend_max_days'
  | 'extend_max_hours';

export function parseExtendDurationMs(amountRaw: string, unit: ExtendUnit): ExtendParseResult {
  const trimmed = String(amountRaw ?? '').trim();
  if (!trimmed) return { ok: false, code: 'extend_empty' };
  const num = Number(trimmed);
  if (!Number.isFinite(num) || !Number.isInteger(num) || num <= 0) {
    return { ok: false, code: 'extend_not_positive' };
  }
  const max = unit === 'days' ? MAX_EXTEND_DAYS : MAX_EXTEND_HOURS;
  if (num > max) {
    return { ok: false, code: unit === 'days' ? 'extend_max_days' : 'extend_max_hours' };
  }
  return { ok: true, ms: num * (unit === 'days' ? MS_PER_DAY : MS_PER_HOUR), amount: num, unit };
}

export function normalizeListMode(mode: string | null | undefined): ListMode {
  return typeof mode === 'string' && mode.trim().toLowerCase() === 'deny' ? 'deny' : 'allow';
}

export function normalizeStrList(raw: string[] | string | null | undefined): string[] {
  let items: string[] = [];
  if (Array.isArray(raw)) {
    items = raw.map((v) => String(v).trim()).filter(Boolean);
  } else if (typeof raw === 'string' && raw.trim()) {
    const trimmed = raw.trim();
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (Array.isArray(parsed)) items = parsed.map((v) => String(v).trim()).filter(Boolean);
      } catch {
        items = trimmed.split(',').map((s) => s.trim()).filter(Boolean);
      }
    } else {
      items = trimmed.split(',').map((s) => s.trim()).filter(Boolean);
    }
  }
  const out: string[] = [];
  for (const it of items) {
    if (!out.includes(it)) out.push(it);
  }
  return out;
}

function entryScope(entry: KeyBatchEntry, dim: ScopeDimension): { list: string[]; mode: ListMode } {
  switch (dim) {
    case 'providers':
      return { list: normalizeStrList(entry.allowed_providers), mode: normalizeListMode(entry.provider_list_mode) };
    case 'accounts':
      return { list: normalizeStrList(entry.allowed_accounts), mode: normalizeListMode(entry.account_list_mode) };
    case 'routingGroups':
      return { list: normalizeStrList(entry.allowed_routing_groups), mode: normalizeListMode(entry.routing_group_list_mode) };
    case 'models':
      return { list: normalizeStrList(entry.allowed_models), mode: normalizeListMode(entry.model_list_mode) };
  }
}

function assignScopePatch(patch: KeyBatchPatch, dim: ScopeDimension, list: string[], mode: ListMode): void {
  switch (dim) {
    case 'providers':
      patch.allowed_providers = list;
      patch.provider_list_mode = mode;
      break;
    case 'accounts':
      patch.allowed_accounts = list;
      patch.account_list_mode = mode;
      break;
    case 'routingGroups':
      patch.allowed_routing_groups = list;
      patch.routing_group_list_mode = mode;
      break;
    case 'models':
      patch.allowed_models = list;
      patch.model_list_mode = mode;
      break;
  }
}

export type ScopeSkipReason = 'unlimited' | 'deny' | 'would_empty' | 'no_change';

export type ScopeKeyOutcome =
  | { kind: 'unchanged' }
  | { kind: 'apply'; list: string[]; listMode: ListMode }
  | { kind: 'skip'; reason: ScopeSkipReason };

export function computeScopeUpdateForKey(
  entry: KeyBatchEntry,
  dim: ScopeDimension,
  draft: ScopeDraft,
): ScopeKeyOutcome {
  if (draft.op === 'keep') return { kind: 'unchanged' };
  if (draft.op === 'overwrite') {
    return { kind: 'apply', list: [...draft.values], listMode: draft.listMode };
  }
  if (draft.values.length === 0) return { kind: 'unchanged' };

  const { list: existing, mode: existingMode } = entryScope(entry, dim);
  // AIGX 存储口径：空列表 = 不限制（即使存了 list_mode 也是未设限）
  if (existing.length === 0) return { kind: 'skip', reason: 'unlimited' };
  if (existingMode === 'deny') return { kind: 'skip', reason: 'deny' };

  if (draft.op === 'add') {
    const existingSet = new Set(existing);
    const toAdd: string[] = [];
    for (const item of draft.values) {
      if (!existingSet.has(item)) {
        existingSet.add(item);
        toAdd.push(item);
      }
    }
    if (toAdd.length === 0) return { kind: 'skip', reason: 'no_change' };
    return { kind: 'apply', list: [...existing, ...toAdd], listMode: 'allow' };
  }

  const removeSet = new Set(draft.values);
  const nextList = existing.filter((item) => !removeSet.has(item));
  if (nextList.length === existing.length) return { kind: 'skip', reason: 'no_change' };
  // 安全防护：增量移除绝不清空白名单（清空在 AIGX 等于放开为不限）
  if (nextList.length === 0) return { kind: 'skip', reason: 'would_empty' };
  return { kind: 'apply', list: nextList, listMode: 'allow' };
}

export type ScopePreviewStats = {
  applicable: number;
  skippedUnlimited: number;
  skippedDeny: number;
  skippedWouldEmpty: number;
  skippedNoChange: number;
};

export function previewScopeDimension(
  targets: readonly KeyBatchEntry[],
  dim: ScopeDimension,
  draft: ScopeDraft,
): ScopePreviewStats {
  const stats: ScopePreviewStats = {
    applicable: 0,
    skippedUnlimited: 0,
    skippedDeny: 0,
    skippedWouldEmpty: 0,
    skippedNoChange: 0,
  };
  if (draft.op === 'keep') return stats;
  for (const entry of targets) {
    const res = computeScopeUpdateForKey(entry, dim, draft);
    if (res.kind === 'apply') stats.applicable += 1;
    else if (res.kind === 'skip') {
      if (res.reason === 'unlimited') stats.skippedUnlimited += 1;
      else if (res.reason === 'deny') stats.skippedDeny += 1;
      else if (res.reason === 'would_empty') stats.skippedWouldEmpty += 1;
      else stats.skippedNoChange += 1;
    }
  }
  return stats;
}

export type ExpiryKeyOutcome =
  | { kind: 'unchanged' }
  | { kind: 'apply'; expiresAtSec: number | null; extendedFromNow?: boolean }
  | { kind: 'skip'; reason: 'permanent' };

export function computeExpiryUpdateForKey(
  entry: KeyBatchEntry,
  draft: ExpiryDraft,
  nowMs: number,
  parsedExtendMs?: number,
): ExpiryKeyOutcome {
  if (draft.op === 'keep') return { kind: 'unchanged' };
  if (draft.op === 'overwrite') {
    const raw = draft.overwriteInput.trim();
    if (!raw) return { kind: 'apply', expiresAtSec: null };
    const ms = new Date(raw).getTime();
    if (Number.isNaN(ms) || ms <= 0) return { kind: 'unchanged' };
    return { kind: 'apply', expiresAtSec: Math.floor(ms / 1000) };
  }
  let deltaMs = parsedExtendMs;
  if (deltaMs === undefined) {
    const parsed = parseExtendDurationMs(draft.extendAmount, draft.extendUnit);
    if (!parsed.ok) return { kind: 'unchanged' };
    deltaMs = parsed.ms;
  }
  if (entry.expires_at == null || entry.expires_at <= 0) {
    return { kind: 'skip', reason: 'permanent' };
  }
  const expiresMs = entry.expires_at * 1000;
  const expired = expiresMs <= nowMs;
  const base = expired ? nowMs : expiresMs;
  return { kind: 'apply', expiresAtSec: Math.floor((base + deltaMs) / 1000), extendedFromNow: expired };
}

export type ExpiryPreviewStats = {
  applicable: number;
  skippedPermanent: number;
  expiredFromNow: number;
};

export function previewExpiry(
  targets: readonly KeyBatchEntry[],
  draft: ExpiryDraft,
  nowMs: number,
): ExpiryPreviewStats {
  const stats: ExpiryPreviewStats = { applicable: 0, skippedPermanent: 0, expiredFromNow: 0 };
  if (draft.op === 'keep') return stats;
  let parsedExtendMs: number | undefined;
  if (draft.op === 'extend') {
    const parsed = parseExtendDurationMs(draft.extendAmount, draft.extendUnit);
    if (!parsed.ok) return stats;
    parsedExtendMs = parsed.ms;
  }
  for (const entry of targets) {
    const res = computeExpiryUpdateForKey(entry, draft, nowMs, parsedExtendMs);
    if (res.kind === 'apply') {
      stats.applicable += 1;
      if (res.extendedFromNow) stats.expiredFromNow += 1;
    } else if (res.kind === 'skip') {
      stats.skippedPermanent += 1;
    }
  }
  return stats;
}

export type BatchFieldKey = 'expiry' | ScopeDimension | 'maxConcurrent' | 'usageLimit';

export function getActiveFields(draft: BatchDraft): BatchFieldKey[] {
  const out: BatchFieldKey[] = [];
  if (draft.expiry.op !== 'keep') out.push('expiry');
  for (const dim of SCOPE_DIMS) {
    if (draft.scopes[dim].op !== 'keep') out.push(dim);
  }
  if (draft.maxConcurrent.dirty) out.push('maxConcurrent');
  if (draft.usageLimit.dirty) out.push('usageLimit');
  return out;
}

export const SCOPE_DIMS: readonly ScopeDimension[] = ['providers', 'accounts', 'routingGroups', 'models'];

export type BatchErrorInfo =
  | { code: 'no_active_fields' | 'expiry_invalid' | 'conc_invalid' | 'usage_invalid' }
  | { code: ExtendErrorCode }
  | { code: 'scope_add_values_empty' | 'scope_remove_values_empty'; dim: ScopeDimension };

export type KeyBatchOperation = {
  entry: KeyBatchEntry;
  patch: KeyBatchPatch;
};

export type BatchExecutionPlan =
  | { ok: false; error: BatchErrorInfo }
  | {
      ok: true;
      activeFields: BatchFieldKey[];
      operations: KeyBatchOperation[];
      skippedKeysCount: number;
    };

export function parseMaxConcurrentInput(raw: string): { ok: true; value: number | null } | { ok: false } {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed || trimmed === '0') return { ok: true, value: null };
  const num = Number(trimmed);
  if (!Number.isInteger(num) || num < 1 || num > MAX_CONCURRENT_LIMIT) return { ok: false };
  return { ok: true, value: num };
}

export function buildBatchExecutionPlan(
  targets: readonly KeyBatchEntry[],
  draft: BatchDraft,
  nowMs: number = Date.now(),
): BatchExecutionPlan {
  const activeFields = getActiveFields(draft);
  if (activeFields.length === 0) return { ok: false, error: { code: 'no_active_fields' } };

  let parsedExtendMs: number | undefined;
  let overwriteExpirySec: number | null | undefined;
  if (draft.expiry.op === 'overwrite') {
    const raw = draft.expiry.overwriteInput.trim();
    if (!raw) {
      overwriteExpirySec = null;
    } else {
      const ms = new Date(raw).getTime();
      if (Number.isNaN(ms) || ms <= 0) return { ok: false, error: { code: 'expiry_invalid' } };
      overwriteExpirySec = Math.floor(ms / 1000);
    }
  } else if (draft.expiry.op === 'extend') {
    const parsed = parseExtendDurationMs(draft.expiry.extendAmount, draft.expiry.extendUnit);
    if (!parsed.ok) return { ok: false, error: { code: parsed.code } };
    parsedExtendMs = parsed.ms;
  }

  for (const dim of SCOPE_DIMS) {
    const sd = draft.scopes[dim];
    if ((sd.op === 'add' || sd.op === 'remove') && sd.values.length === 0) {
      return {
        ok: false,
        error: { code: sd.op === 'add' ? 'scope_add_values_empty' : 'scope_remove_values_empty', dim },
      };
    }
  }

  let parsedConcValue: number | null | undefined;
  if (draft.maxConcurrent.dirty) {
    const parsed = parseMaxConcurrentInput(draft.maxConcurrent.input);
    if (!parsed.ok) return { ok: false, error: { code: 'conc_invalid' } };
    parsedConcValue = parsed.value;
  }

  let parsedUsageValue: TokenUsageLimit | null | undefined;
  if (draft.usageLimit.dirty) {
    const parsed = usageLimitFromForm(draft.usageLimit.form);
    if (parsed.error) return { ok: false, error: { code: 'usage_invalid' } };
    parsedUsageValue = parsed.limit;
  }

  const operations: KeyBatchOperation[] = [];
  let skippedKeysCount = 0;

  for (const entry of targets) {
    const patch: KeyBatchPatch = {};
    let hasAny = false;

    if (draft.expiry.op === 'overwrite') {
      patch.expires_at = overwriteExpirySec;
      hasAny = true;
    } else if (draft.expiry.op === 'extend') {
      const outcome = computeExpiryUpdateForKey(entry, draft.expiry, nowMs, parsedExtendMs);
      if (outcome.kind === 'apply') {
        patch.expires_at = outcome.expiresAtSec;
        hasAny = true;
      }
    }

    for (const dim of SCOPE_DIMS) {
      const sd = draft.scopes[dim];
      if (sd.op === 'keep') continue;
      const outcome = computeScopeUpdateForKey(entry, dim, sd);
      if (outcome.kind === 'apply') {
        assignScopePatch(patch, dim, outcome.list, outcome.listMode);
        hasAny = true;
      }
    }

    if (draft.maxConcurrent.dirty) {
      patch.max_concurrent = parsedConcValue;
      hasAny = true;
    }

    if (draft.usageLimit.dirty) {
      patch.usageLimit = parsedUsageValue;
      hasAny = true;
    }

    if (hasAny) operations.push({ entry, patch });
    else skippedKeysCount += 1;
  }

  return { ok: true, activeFields, operations, skippedKeysCount };
}

export function emptyScopeDraft(): ScopeDraft {
  return { op: 'keep', listMode: 'allow', values: [] };
}
