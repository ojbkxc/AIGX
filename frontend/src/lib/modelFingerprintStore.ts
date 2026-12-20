/**
 * 已固化行为指纹标记的客户端缓存（对应 `/api/models/fingerprint/records`）。
 *
 * 对齐 Agent2API `model-fingerprint-store.ts` 的语义：
 *   1. 页面挂载时从服务端读取全部已固化标记；读取失败不阻塞模型目录，错误显式暴露
 *      给界面（不把「读不到」伪装成「未探测」）；
 *   2. 固化 / 删除成功后以服务端返回为准更新内存缓存并通知订阅者；
 *   3. 读取期间发生的本地写入 / 删除不被旧快照覆盖或复活；
 *   4. 记录生成时的 `bank_built_at`，参考库更新后可提示过期而不丢弃旧标记；
 *   5. 服务端每个 (provider, model) 仅保留最近一次固化记录（无多版本历史接口）。
 */

import { useSyncExternalStore } from 'react';
import { api } from '../api';
import type {
  FingerprintAnalysis,
  FingerprintStatusResponse,
  SavedFingerprintRecord,
} from '../types/model-fingerprint';
import {
  buildFingerprintRecord,
  fingerprintRecordKey,
  isPersistableFingerprintVerdict,
  type BuildFingerprintRecordExtra,
} from './modelFingerprint';

export interface FingerprintStoreState {
  revision: number;
  loaded: boolean;
  loading: boolean;
  error: string;
  bankBuiltAt: string | null;
}

export interface FingerprintMutationResult {
  ok: boolean;
  error?: string;
  record?: SavedFingerprintRecord;
  deleted?: boolean;
}

let records = new Map<string, SavedFingerprintRecord>();
let listeners = new Set<() => void>();
let revision = 0;
let loaded = false;
let loading = false;
let loadError = '';
let bankBuiltAt: string | null = null;
let mutationSeq = 0;
const mutatedAt = new Map<string, number>();
let loadSeq = 0;
let inflight: Promise<void> | null = null;

let snapshot: FingerprintStoreState = {
  revision: 0,
  loaded: false,
  loading: false,
  error: '',
  bankBuiltAt: null,
};

function emit(): void {
  revision += 1;
  snapshot = {
    revision,
    loaded,
    loading,
    error: loadError,
    bankBuiltAt,
  };
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function getFingerprintStoreState(): FingerprintStoreState {
  return snapshot;
}

export function getFingerprintRecord(provider: string, modelId: string): SavedFingerprintRecord | undefined {
  if (!provider || !modelId) return undefined;
  return records.get(fingerprintRecordKey(provider, modelId));
}

/** 订阅整体状态（revision / loading / error / bankBuiltAt），供页面重渲染与行级展示。 */
export function useFingerprintStoreState(): FingerprintStoreState {
  return useSyncExternalStore(subscribe, getFingerprintStoreState, getFingerprintStoreState);
}

export function useFingerprintRecord(provider: string, modelId: string): SavedFingerprintRecord | undefined {
  useFingerprintStoreState();
  return getFingerprintRecord(provider, modelId);
}

export function useFingerprintBankBuiltAt(): string | null {
  return useFingerprintStoreState().bankBuiltAt;
}

/** 从服务端读取全部已固化标记。force=true 时强制重读（失败后可手动重试）。 */
export async function loadFingerprintRecords(force = false): Promise<void> {
  if (loading) return inflight ?? undefined;
  if (loaded && !force) return;
  loading = true;
  loadError = '';
  emit();

  const seq = ++loadSeq;
  const startMutationSeq = mutationSeq;
  const run = (async () => {
    try {
      const res = await api.getFingerprintRecords();
      if (seq !== loadSeq) return;
      const incoming = Array.isArray(res?.records) ? res.records : [];
      const next = new Map<string, SavedFingerprintRecord>();
      const seen = new Set<string>();
      for (const record of incoming) {
        if (!record || typeof record.provider !== 'string' || typeof record.model !== 'string') continue;
        if (!record.provider.trim() || !record.model.trim()) continue;
        if (!isPersistableFingerprintVerdict(record.verdict)) continue;
        const key = fingerprintRecordKey(record.provider, record.model);
        seen.add(key);
        // 请求期间发生过本地写入 / 删除的条目，不被旧快照覆盖
        if ((mutatedAt.get(key) ?? 0) > startMutationSeq) {
          const existing = records.get(key);
          if (existing) next.set(key, existing);
          continue;
        }
        next.set(key, record);
      }
      for (const [key, existing] of records.entries()) {
        if (seen.has(key)) continue;
        if ((mutatedAt.get(key) ?? 0) > startMutationSeq) next.set(key, existing);
      }
      records = next;
      if (typeof res?.bank_built_at === 'string' && res.bank_built_at.trim()) {
        bankBuiltAt = res.bank_built_at.trim();
      }
      loaded = true;
      loadError = '';
    } catch (err) {
      if (seq !== loadSeq) return;
      // 读取失败保留已有内存态（若有），并显式暴露错误，不伪装成「未探测」。
      loadError = errorText(err);
    } finally {
      if (seq === loadSeq) {
        loading = false;
        emit();
      }
    }
  })();
  inflight = run;
  await run;
  if (inflight === run) inflight = null;
}

/** 固化 / 覆盖单条指纹标记（以服务端返回为准；失败不改本地缓存）。 */
export async function persistFingerprintRecord(
  record: SavedFingerprintRecord,
  signal?: AbortSignal,
): Promise<FingerprintMutationResult> {
  if (!isPersistableFingerprintVerdict(record.verdict)) {
    return { ok: false, error: 'unsupported verdict' };
  }
  try {
    const res = await api.saveFingerprintRecord(record, signal);
    const saved = res?.record ?? record;
    const key = fingerprintRecordKey(saved.provider, saved.model);
    mutationSeq += 1;
    mutatedAt.set(key, mutationSeq);
    const next = new Map(records);
    next.set(key, saved);
    records = next;
    loaded = true;
    loadError = '';
    emit();
    return { ok: true, record: saved };
  } catch (err) {
    return { ok: false, error: errorText(err) };
  }
}

/** 把一次分析结论固化到服务端；不可固化结论返回失败（不发送请求）。 */
export async function persistFingerprintAnalysis(
  provider: string,
  model: string,
  analysis: FingerprintAnalysis,
  extra?: BuildFingerprintRecordExtra,
): Promise<FingerprintMutationResult> {
  const record = buildFingerprintRecord(provider, model, analysis, extra);
  if (!record) return { ok: false, error: 'unsupported verdict' };
  return persistFingerprintRecord(record);
}

/** 删除单条已固化标记（成功后同步移出本地缓存）。 */
export async function removeFingerprintRecord(
  provider: string,
  model: string,
): Promise<FingerprintMutationResult> {
  if (!provider.trim() || !model.trim()) return { ok: false, error: 'provider/model required' };
  try {
    const res = await api.deleteFingerprintRecord({ provider, model });
    const key = fingerprintRecordKey(provider, model);
    mutationSeq += 1;
    mutatedAt.set(key, mutationSeq);
    const next = new Map(records);
    const existed = next.delete(key);
    records = next;
    loaded = true;
    loadError = '';
    emit();
    return { ok: true, deleted: Boolean(res?.deleted ?? existed) };
  } catch (err) {
    return { ok: false, error: errorText(err) };
  }
}

/** 同步参考库构建时间（来自 status / refresh / analyze 响应）。 */
export function setFingerprintBankBuiltAt(builtAt?: string | null): void {
  const normalized = typeof builtAt === 'string' && builtAt.trim() ? builtAt.trim() : null;
  if (normalized === bankBuiltAt) return;
  bankBuiltAt = normalized;
  emit();
}

/** 把 status / refresh 响应中的 bankBuiltAt 同步进缓存（供分析结果过期判断）。 */
export function applyFingerprintStatus(status?: FingerprintStatusResponse['status'] | null): void {
  if (!status) return;
  setFingerprintBankBuiltAt(status.built_at ?? null);
}

/** 仅用于单元测试重置模块状态。 */
export function __resetFingerprintStoreForTest(): void {
  records = new Map();
  listeners = new Set();
  revision = 0;
  loaded = false;
  loading = false;
  loadError = '';
  bankBuiltAt = null;
  mutationSeq = 0;
  mutatedAt.clear();
  loadSeq = 0;
  inflight = null;
  snapshot = {
    revision: 0,
    loaded: false,
    loading: false,
    error: '',
    bankBuiltAt: null,
  };
}
