/**
 * 域端点（design 1.4：从 `api/index.ts` 的 `api` 对象按域搬出，纯搬移）。
 * 方法原样保留，由 `index.ts` 展开合并进同一个 `api` 对象 —— 调用方仍写
 * `api.<method>()`，导入路径不变。
 */

import type { ApiResponse } from '@/types';
import { API_BASE, request } from '../client';

/**
 * 公开定价接口（`GET /api/pricing/public`，登录可见）—— 客户视角「模型价格」页。
 *
 * 后端契约（对齐 new-api 定价展示口径）：
 * - `input_price` / `output_price`：**每 1K token** 的 USD 价格（USD 为基准）。
 *   `price_type = count` 时 `input_price` 为**每次调用**的 USD 价；
 *   `price_type = free` 免费（不参与计费）。
 * - `cache_price`：缓存价（每 1K，可缺）。
 * - `currencies`：USD 基准 1.0，其余为「1 USD = 多少该货币」。
 * - `group_ratio`：用户分组倍率（分组价 = 表价 × 倍率；本页只读展示，不做分组详情表）。
 *
 * 类型在端点文件内自持（不进共享的 `types/index.ts`，避免与并行编辑互卷）。
 */
export interface PublicPricingModel {
  model_name: string;
  input_price?: number | null;
  output_price?: number | null;
  cache_price?: number | null;
  /** token（按量，每 1K）| count（按次，USD/次）| free（免费） */
  price_type?: string;
  /** 供应商 / 归属 */
  owned_by?: string;
  /** 能力标签（如 tools / vision） */
  capabilities?: string[];
  /** 上下文长度（token 数） */
  context_length?: number | null;
}

export interface PublicPricingData {
  models: PublicPricingModel[];
  currencies: Record<string, number>;
  group_ratio: Record<string, number>;
}

export const endpoints = {
  /** 公开定价快照：登录可见（request 自动带鉴权头；401 走全局登出单点） */
  getPublicPricing: (): Promise<ApiResponse<PublicPricingData>> =>
    request<ApiResponse<PublicPricingData>>('GET', `${API_BASE}/pricing/public`),
};
