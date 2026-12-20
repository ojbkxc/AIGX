/**
 * 模型行为指纹检测端点（对齐 Agent2API v3.7.4 固定提交 ba2afa31 的
 * server/api/model_fingerprint.rs）。
 *
 * 后端可能包 `{success, data}` 信封，也可能直接返回 JSON；统一经
 * `unwrapEnvelope` 兼容两种形状。未接入（404）/ 服务不可用（503）保持
 * HTTP 错误抛出，由调用方显式展示，绝不回退成假结果。
 */

import type {
  FingerprintAnalyzeResponse,
  FingerprintChallengesResponse,
  FingerprintDeleteRecordResponse,
  FingerprintProbeOutput,
  FingerprintRecordsResponse,
  FingerprintRefreshResponse,
  FingerprintSaveRecordResponse,
  FingerprintStatusResponse,
  SavedFingerprintRecord,
} from '@/types/model-fingerprint';
import { API_BASE, request } from '../client';

function unwrapEnvelope<T>(res: unknown): T {
  if (res && typeof res === 'object') {
    const obj = res as Record<string, unknown>;
    if (obj.success === false) {
      const detail = typeof obj.error === 'string'
        ? obj.error
        : typeof obj.message === 'string'
          ? obj.message
          : '请求失败';
      throw new Error(detail);
    }
    if (obj.success === true && 'data' in obj) return obj.data as T;
  }
  return res as T;
}

export const endpoints = {
  getFingerprintStatus: (signal?: AbortSignal): Promise<FingerprintStatusResponse> =>
    request<unknown>('GET', `${API_BASE}/models/fingerprint/status`, null, { signal })
      .then((res) => unwrapEnvelope<FingerprintStatusResponse>(res)),

  refreshFingerprintBank: (signal?: AbortSignal): Promise<FingerprintRefreshResponse> =>
    request<unknown>('POST', `${API_BASE}/models/fingerprint/refresh`, {}, { signal })
      .then((res) => unwrapEnvelope<FingerprintRefreshResponse>(res)),

  generateFingerprintChallenges: (
    data: { count?: number; used_lengths?: number[] },
    signal?: AbortSignal,
  ): Promise<FingerprintChallengesResponse> =>
    request<unknown>('POST', `${API_BASE}/models/fingerprint/challenges`, data, { signal })
      .then((res) => unwrapEnvelope<FingerprintChallengesResponse>(res)),

  analyzeFingerprint: (
    data: { outputs: FingerprintProbeOutput[]; reference_model?: string | null },
    signal?: AbortSignal,
  ): Promise<FingerprintAnalyzeResponse> =>
    request<unknown>('POST', `${API_BASE}/models/fingerprint/analyze`, data, { signal })
      .then((res) => unwrapEnvelope<FingerprintAnalyzeResponse>(res)),

  /** 读取全部已固化指纹标记（服务端每个 (provider, model) 仅保留最近一次）。 */
  getFingerprintRecords: (signal?: AbortSignal): Promise<FingerprintRecordsResponse> =>
    request<unknown>('GET', `${API_BASE}/models/fingerprint/records`, null, { signal })
      .then((res) => unwrapEnvelope<FingerprintRecordsResponse>(res)),

  /** 固化 / 覆盖单条指纹标记（失败态 verdict 会被后端拒绝）。 */
  saveFingerprintRecord: (
    data: SavedFingerprintRecord,
    signal?: AbortSignal,
  ): Promise<FingerprintSaveRecordResponse> =>
    request<unknown>('POST', `${API_BASE}/models/fingerprint/records`, data, { signal })
      .then((res) => unwrapEnvelope<FingerprintSaveRecordResponse>(res)),

  /** 删除单条已固化的指纹标记。 */
  deleteFingerprintRecord: (
    data: { provider: string; model: string },
    signal?: AbortSignal,
  ): Promise<FingerprintDeleteRecordResponse> =>
    request<unknown>('POST', `${API_BASE}/models/fingerprint/records/delete`, data, { signal })
      .then((res) => unwrapEnvelope<FingerprintDeleteRecordResponse>(res)),
};
