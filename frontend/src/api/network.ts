// 网络层 API 调用模块
// 仅保留后端已实现的路由（/api/network/status|config|restart）。
// 账号池端点（/api/network/accounts*）随账号池功能整体下线，2026-12 已删除；
// 后端对应路由同样已移除（调用会 404）。
//
// request / 鉴权头 / 401 处理已收敛到 ./client 统一封装（Phase 2），
// 本模块只保留端点声明；端点签名、URL 与收敛前完全一致。
import type {
  NetworkConfigRequest,
  NetworkConfigResponseRaw,
  ApiEnvelope,
  NetworkStatusRaw,
} from '../types/network';
import { request } from './client';

// 获取网络层健康状态（后端返回 snake_case 原始结构）
export async function getNetworkStatus(): Promise<ApiEnvelope<NetworkStatusRaw>> {
  return request<ApiEnvelope<NetworkStatusRaw>>('GET', '/api/network/status');
}

// 更新网络层配置
export async function updateNetworkConfig(configId: string | number, config: NetworkConfigRequest): Promise<NetworkConfigResponseRaw> {
  return request<NetworkConfigResponseRaw>('PUT', `/api/network/config/${configId}`, config);
}

// 重启网络层
export async function restartNetwork(): Promise<Record<string, unknown>> {
  return request<Record<string, unknown>>('POST', '/api/network/restart');
}

// 获取网络层原始状态（供监控面板聚合换算为指标）
export async function getNetworkMetrics(): Promise<ApiEnvelope<NetworkStatusRaw>> {
  return request<ApiEnvelope<NetworkStatusRaw>>('GET', '/api/network/status');
}

// 保持与旧 import { api as networkApi } 用法兼容的聚合对象
export const api = {
  getNetworkStatus,
  updateNetworkConfig,
  restartNetwork,
  getNetworkMetrics,
};
