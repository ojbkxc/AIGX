/**
 * 域端点（design 1.4：从 `api/index.ts` 的 `api` 对象按域搬出，纯搬移）。
 *
 * 方法原样保留，由 `index.ts` 展开合并进同一个 `api` 对象 —— 调用方仍写
 * `api.<method>()`，导入路径不变。
 */

import type {
  ApiResponse,
  ApiList,
  OrderPageRequest,
  PagedList,
  MembershipTier,
  PlanItem,
  SubscriptionOrderItem,
  UserSubscriptionItem,
} from '@/types';
import { API_BASE, buildQuery, request } from '../client';

export type SubscriptionSelfResponse = ApiResponse<UserSubscriptionItem[]> & { membership_tier?: MembershipTier };

export type SubscriptionPurchaseResponse = ApiResponse<UserSubscriptionItem> & { operation_id?: string };

export interface AutoRenewQuote {
  plan_id: string;
  plan_name: string;
  subscription_id: string;
  next_due_at: number;
  amount_quota: number;
  amount_cny: number;
  terms_revision: string;
}
export type AutoRenewConsent = Omit<AutoRenewQuote, 'terms_revision'> & {
  enabled: boolean;
  consent_revision?: string;
  status: string;
};
export type AutoRenewResponse = ApiResponse<AutoRenewConsent | null> & { quotes: AutoRenewQuote[] };
export type AutoRenewChoice = { enabled: false } | (
  { enabled: true; replaces?: { subscription_id: string; consent_revision: string } } & Pick<AutoRenewQuote, 'subscription_id' | 'amount_quota' | 'amount_cny' | 'terms_revision'>
);

export const endpoints = {
  // ==================== 订阅（#85 套餐订阅化，对齐 new-api subscription） ====================
  /** 上架订阅套餐列表（用户侧购买页） */
  subscriptionPlans: (): Promise<ApiResponse<PlanItem[]>> =>
    request<ApiResponse<PlanItem[]>>('GET', `${API_BASE}/subscription/plans`),
  /** 当前用户全部订阅（含过期/取消） */
  subscriptionSelf: (signal?: AbortSignal): Promise<SubscriptionSelfResponse> =>
    request<SubscriptionSelfResponse>('GET', `${API_BASE}/subscription/self`, null, { signal }),
  subscriptionAutoRenew: (signal?: AbortSignal): Promise<AutoRenewResponse> =>
    request<AutoRenewResponse>('GET', `${API_BASE}/subscription/auto-renew`, null, { signal, cache: 'no-store' }),
  setSubscriptionAutoRenew: (choice: AutoRenewChoice, signal?: AbortSignal): Promise<AutoRenewResponse> =>
    request<AutoRenewResponse>('PUT', `${API_BASE}/subscription/auto-renew`, choice, { signal, cache: 'no-store' }),
  /** 余额购买订阅 */
  subscriptionBalancePay: (plan_id: string, operation_id: string, signal?: AbortSignal): Promise<SubscriptionPurchaseResponse> =>
    request<SubscriptionPurchaseResponse>('POST', `${API_BASE}/subscription/balance/pay`, { plan_id, operation_id }, { signal }),
  /** 管理员给用户绑定订阅 */
  adminBindSubscription: (user_id: string, plan_id: string): Promise<ApiResponse<UserSubscriptionItem>> =>
    request<ApiResponse<UserSubscriptionItem>>('POST', `${API_BASE}/subscription/admin/bind`, { user_id, plan_id }),
  /** 管理员查看指定用户订阅 */
  adminListUserSubscriptions: (user_id: string): Promise<ApiResponse<UserSubscriptionItem[]>> =>
    request<ApiResponse<UserSubscriptionItem[]>>('GET', `${API_BASE}/subscription/admin/users/${encodeURIComponent(user_id)}/subscriptions`),
  /** 管理员取消订阅并回退分组 */
  adminCancelSubscription: (id: string): Promise<ApiResponse<UserSubscriptionItem>> =>
    request<ApiResponse<UserSubscriptionItem>>('POST', `${API_BASE}/subscription/admin/subscriptions/${encodeURIComponent(id)}/cancel`),

  // ==================== 订阅订单（旁路账本；追加于末尾，避免与并行编辑冲突） ====================
  /**
   * 管理端订阅订单列表（分页 + 筛选）。
   * 查询参数：page / page_size / keyword / order_type(new|renew|change) / status；
   * keyword 匹配 order_no / user_id / plan_id / plan_name，按 create_time 倒序。
   */
  adminListSubscriptionOrders: (params: Record<string, string | number> = {}): Promise<PagedList<SubscriptionOrderItem>> =>
    request<PagedList<SubscriptionOrderItem>>(
      'GET',
      `${API_BASE}/admin/subscription-orders${Object.keys(params).length ? `?${buildQuery(params)}` : ''}`,
    ),
  /** 管理端订阅订单详情（不存在时 404 {success:false,error}） */
  adminGetSubscriptionOrder: (orderNo: string): Promise<ApiResponse<SubscriptionOrderItem>> =>
    request<ApiResponse<SubscriptionOrderItem>>('GET', `${API_BASE}/admin/subscription-orders/${encodeURIComponent(orderNo)}`),
  /** Current user's subscription orders; without a page, keep the legacy array. */
  mySubscriptionOrders: (page?: OrderPageRequest, signal?: AbortSignal): Promise<ApiList<SubscriptionOrderItem>> =>
    request<ApiList<SubscriptionOrderItem>>('GET', `${API_BASE}/subscription-orders/me${page ? `?${buildQuery({ ...page })}` : ''}`, null, { signal }),
};
