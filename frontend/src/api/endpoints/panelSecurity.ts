// 面板安全扩展端点（A2A v3.7.5 增量：IP 黑名单防爆破、修改管理员账号、额度快照只读接口）。
// 独立文件，由 api/index.ts barrel 合并进统一 `api` 对象。
import { API_BASE, request } from '../client';
import type { ApiResponse } from '@/types';

export type IpBanScope = 'panel' | 'all';
export type IpBanSource = 'auto' | 'manual';

export interface IpBlacklistSettings {
  enabled: boolean;
  maxFailures: number;
  banMinutes: number;
  progressive: boolean;
  scope: IpBanScope;
  exemptLoopback: boolean;
}

export interface IpBlacklistEntry {
  ip: string;
  source: IpBanSource;
  reason: string;
  bannedAt: number;
  expiresAt: number | null;
  remainingSeconds: number | null;
  strikes: number;
}

export interface IpBlacklistSnapshot {
  settings: IpBlacklistSettings;
  entries: IpBlacklistEntry[];
  clientIp: string;
  progressiveCapMinutes: number;
}

export const endpoints = {
  getIpBlacklist: (): Promise<ApiResponse<IpBlacklistSnapshot>> =>
    request('GET', `${API_BASE}/panel/ip-blacklist`),
  saveIpBlacklistSettings: (
    patch: Partial<IpBlacklistSettings>,
  ): Promise<ApiResponse<IpBlacklistSnapshot>> =>
    request('PUT', `${API_BASE}/panel/ip-blacklist/settings`, patch),
  banIpAddress: (payload: {
    ip: string;
    durationMinutes?: number | null;
    reason?: string;
  }): Promise<ApiResponse<IpBlacklistSnapshot>> =>
    request('POST', `${API_BASE}/panel/ip-blacklist/ban`, payload),
  unbanIpAddress: (ip: string): Promise<ApiResponse<IpBlacklistSnapshot>> =>
    request('POST', `${API_BASE}/panel/ip-blacklist/unban`, { ip }),
  clearIpBlacklist: (): Promise<ApiResponse<IpBlacklistSnapshot>> =>
    request('POST', `${API_BASE}/panel/ip-blacklist/clear`),
  changePanelUsername: (
    payload: { currentPassword: string; newUsername: string },
  ): Promise<ApiResponse<{ changed?: boolean; username?: string }>> =>
    request('POST', `${API_BASE}/panel/change-username`, payload, { skipAuthRedirect: true }),
  getQuotaApi: (): Promise<ApiResponse<{ quotaApiEnabled: boolean }>> =>
    request('GET', `${API_BASE}/quota`),
  saveQuotaApi: (quotaApiEnabled: boolean): Promise<ApiResponse<{ quotaApiEnabled: boolean }>> =>
    request('PUT', `${API_BASE}/quota`, { quotaApiEnabled }),
};
