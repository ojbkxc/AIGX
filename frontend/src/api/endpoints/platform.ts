/**
 * 域端点（design 1.4：从 `api/index.ts` 的 `api` 对象按域搬出，纯搬移）。
 *
 * 方法原样保留，由 `index.ts` 展开合并进同一个 `api` 对象 —— 调用方仍写
 * `api.<method>()`，导入路径不变。
 *
 * 本分片承接原 `endpoints/plugins.ts` 里**与插件无关**的端点（系统监控 /
 * Playground / 安全监控 / IP 管理 / 缓存 / 2FA / 价格同步 / 汇率）：
 * 插件管理整块下线后，这些端点曾混在同一个文件里，现独立成片。
 */

import type {
  ApiResponse,
  ApiList,
  MessageResult,
  AlertEvent,
  CacheStatsItem,
  SystemMonitorItem,
  PricingSyncConfigItem,
  ExchangeRatesItem,
  IpFilterConfigItem,
  TotpSetupResult,
  TotpEnableResult,
  TotpDisableResult,
  DashboardItem,
} from '@/types';
import { handleUnauthorized } from '../auth-session';
import { API_BASE, authHeaders, buildQuery, request } from '../client';

export const endpoints = {
  // 系统监控
  getSystemMonitor: (): Promise<ApiResponse<SystemMonitorItem>> =>
    request<ApiResponse<SystemMonitorItem>>('GET', `${API_BASE}/monitor/system`),

  // Playground
  /** Playground TTS：文本转语音，返回 base64 音频 */
  playgroundTts: (data: { model: string; input: string; voice?: string }): Promise<ApiResponse<{ audio_base64: string; content_type: string }>> =>
    request<ApiResponse<{ audio_base64: string; content_type: string }>>('POST', `${API_BASE}/playground/tts`, data),
  /** Playground 语音转文字：multipart 上传音频 blob，返回 { text } */
  playgroundTranscribe: async (blob: Blob, model: string): Promise<{ text?: string }> => {
    const form = new FormData();
    form.append('file', blob, 'audio.webm');
    form.append('model', model);
    const res = await fetch(`${API_BASE}/playground/transcriptions`, {
      method: 'POST',
      headers: authHeaders(),
      body: form,
    });
    if (res.status === 401) {
      // 401 处理单点收敛：清会话 + 跳登录页。原「登录已过期，请重新登录」中文
      // 文案被跳转后的登录页取代（跳转发生时文案不再展示；已在登录页或无令牌
      // 时抛 Unauthorized，与全局口径一致，调用方 ChatDebugger 仅兜底显示）。
      handleUnauthorized();
    }
    const j = (await res.json()) as { success?: boolean; data?: { text?: string }; message?: string; error?: string };
    if (!res.ok || !j.success) {
      throw new Error(j.message || j.error || `转写失败 (HTTP ${res.status})`);
    }
    return j.data ?? {};
  },

  // 安全监控
  getSecurityOverview: (): Promise<ApiResponse<DashboardItem>> =>
    request<ApiResponse<DashboardItem>>('GET', `${API_BASE}/monitor/security`),
  getSecurityEvents: (params: Record<string, string | number> = {}): Promise<ApiList<AlertEvent>> =>
    request<ApiList<AlertEvent>>('GET', `${API_BASE}/monitor/security/events?${buildQuery(params)}`),

  // IP 管理
  getIpFilter: (): Promise<ApiResponse<IpFilterConfigItem>> =>
    request<ApiResponse<IpFilterConfigItem>>('GET', `${API_BASE}/ip/filter`),
  updateIpFilter: (data: Record<string, unknown>): Promise<ApiResponse<IpFilterConfigItem>> =>
    request<ApiResponse<IpFilterConfigItem>>('PUT', `${API_BASE}/ip/filter`, data),
  addWhitelist: (pattern: string, note: string): Promise<ApiResponse<Record<string, unknown>>> =>
    request<ApiResponse<Record<string, unknown>>>('POST', `${API_BASE}/ip/whitelist`, { pattern, note }),
  removeWhitelist: (pattern: string): Promise<ApiResponse<Record<string, unknown>>> =>
    request<ApiResponse<Record<string, unknown>>>('DELETE', `${API_BASE}/ip/whitelist/${encodeURIComponent(pattern)}`),
  addBlacklist: (pattern: string, note: string): Promise<ApiResponse<Record<string, unknown>>> =>
    request<ApiResponse<Record<string, unknown>>>('POST', `${API_BASE}/ip/blacklist`, { pattern, note }),
  removeBlacklist: (pattern: string): Promise<ApiResponse<Record<string, unknown>>> =>
    request<ApiResponse<Record<string, unknown>>>('DELETE', `${API_BASE}/ip/blacklist/${encodeURIComponent(pattern)}`),

  // 缓存管理
  getCacheStats: (): Promise<ApiResponse<CacheStatsItem>> =>
    request<ApiResponse<CacheStatsItem>>('GET', `${API_BASE}/cache/stats`),
  clearCache: (): Promise<ApiResponse<MessageResult>> =>
    request<ApiResponse<MessageResult>>('POST', `${API_BASE}/cache/clear`),

  // 忘记密码/重置密码
  resetPassword: (token: string, password: string): Promise<ApiResponse<MessageResult>> =>
    request<ApiResponse<MessageResult>>('POST', `${API_BASE}/auth/reset-password`, { token, password }, { skipAuthRedirect: true }),

  // 2FA/TOTP（P1）：用户侧自助管理
  totpSetup: (): Promise<ApiResponse<TotpSetupResult>> =>
    request<ApiResponse<TotpSetupResult>>('POST', `${API_BASE}/auth/totp/setup`),
  totpEnable: (code: string): Promise<ApiResponse<TotpEnableResult>> =>
    request<ApiResponse<TotpEnableResult>>('POST', `${API_BASE}/auth/totp/enable`, { code }, { skipAuthRedirect: true }),
  totpDisable: (password: string): Promise<ApiResponse<TotpDisableResult>> =>
    request<ApiResponse<TotpDisableResult>>('POST', `${API_BASE}/auth/totp/disable`, { password }, { skipAuthRedirect: true }),

  // 价格同步
  getPriceSyncConfig: (): Promise<ApiResponse<PricingSyncConfigItem>> =>
    request<ApiResponse<PricingSyncConfigItem>>('GET', `${API_BASE}/pricing/sync-config`),
  updatePriceSyncConfig: (data: Record<string, unknown>): Promise<ApiResponse<PricingSyncConfigItem>> =>
    request<ApiResponse<PricingSyncConfigItem>>('PUT', `${API_BASE}/pricing/sync-config`, data),
  triggerPriceSync: (): Promise<ApiResponse<MessageResult>> =>
    request<ApiResponse<MessageResult>>('POST', `${API_BASE}/pricing/sync`),

  // 汇率配置
  getExchangeRates: (): Promise<ApiResponse<ExchangeRatesItem>> =>
    request<ApiResponse<ExchangeRatesItem>>('GET', `${API_BASE}/pricing/exchange-rates`),
  updateExchangeRates: (data: Record<string, unknown>): Promise<ApiResponse<ExchangeRatesItem>> =>
    request<ApiResponse<ExchangeRatesItem>>('PUT', `${API_BASE}/pricing/exchange-rates`, data),
};
