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
  FingerprintProbeOutput,
  FingerprintRefreshResponse,
  FingerprintStatusResponse,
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
};
