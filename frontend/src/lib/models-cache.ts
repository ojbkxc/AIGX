/**
 * 可用模型列表的共享请求（`GET /api/models/available`）。
 *
 * 同一个页面里可能有多个组件各自读模型清单（密钥页的模型白名单 + 接入文档、
 * 仪表盘的价格表 + 模型选择器）。这里做两件事：
 *   - 并发挂载共享同一个 in-flight 请求；
 *   - 短时缓存成功结果（30 秒），避免切 tab / 重挂载重复拉取。
 *
 * 缓存按当前登录 token 隔离：换账号后不会复用上一个账号的模型列表。
 * 失败不缓存，下次调用可重试。
 */
import { api } from '../api';
import { getToken } from '../api/auth-session';
import type { ApiResponse, ModelInfo } from '../types';

export type ModelsResponse = ApiResponse<ModelInfo[]> & { user_billing_mode?: 'token' | 'count' };

const TTL_MS = 30_000;

let cached: { token: string; at: number; data: ModelsResponse } | null = null;
let inflight: { token: string; promise: Promise<ModelsResponse> } | null = null;

export function loadAvailableModels(): Promise<ModelsResponse> {
  const token = getToken() ?? '';
  if (cached && cached.token === token && Date.now() - cached.at < TTL_MS) {
    return Promise.resolve(cached.data);
  }
  if (inflight && inflight.token === token) return inflight.promise;
  const promise = api.listModels()
    .then((res) => {
      if (res?.success === true) cached = { token, at: Date.now(), data: res };
      return res;
    })
    .finally(() => {
      if (inflight?.promise === promise) inflight = null;
    });
  inflight = { token, promise };
  return promise;
}

/** 测试用：清掉缓存（生产代码不需要调用）。 */
export function resetAvailableModelsCache(): void {
  cached = null;
  inflight = null;
}
