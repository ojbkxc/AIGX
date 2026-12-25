/**
 * 域端点（design 1.4：从 `api/index.ts` 的 `api` 对象按域搬出，纯搬移）。
 *
 * 方法原样保留，由 `index.ts` 展开合并进同一个 `api` 对象 —— 调用方仍写
 * `api.<method>()`，导入路径不变。
 */

import type {
  ApiResponse,
  User,
  ApiList,
  MessageResult,
  SettingsItem,
  ModelInfo,
  ModelMetaOverride,
  ManageView,
  ModelTestPayload,
  ModelTestResult,
  UpdateStatusItem,
  UpdateSettingsItem,
  ScheduledTaskList,
  ScheduledTaskItem,
  ScheduledTaskPatch,
  ScheduledTaskRunResult,
  BrandingData,
  BrandingAdminData,
} from '@/types';
import type { ReferralCashback } from '@/types/referral-cashback';
import { API_BASE, buildQuery, request } from '../client';

export interface UserQuotaAdjustment {
  delta: number;
  reason?: string;
  operation_id: string;
}

export interface UserQuotaAdjustmentReceipt extends UserQuotaAdjustment {
  reason: string;
  user_id: string;
  quota: number;
  remaining: number;
  replayed: boolean;
}

export const endpoints = {
  // ==================== 迁移自 api.js 的顶层方法（页面直调契约） ====================

  // Auth
  logout: (): Promise<ApiResponse<MessageResult>> =>
    request<ApiResponse<MessageResult>>('POST', `${API_BASE}/auth/logout`, null, { skipAuthRedirect: true }),

  // Models（网关可用模型列表，用于对话调试模型下拉）
  // 通用网关语义：模型来自渠道声明的 models 聚合。登录用户均可访问
  // /api/models/available（对齐 new-api /api/user/models）；不用 /v1/models
  //（数据面需 sk-xxx，会 401 误踢登录），也不用 mappings keys。
  // P1：后端已附带元信息（owned_by/context_length/capabilities），兼容旧
  // 字符串数组与新对象数组两种形状。
  // 模型元信息覆盖（P1 收尾：owned_by/上下文长度/能力管理员覆盖）
  listModelMeta: (): Promise<ApiResponse<Record<string, ModelMetaOverride>>> =>
    request<ApiResponse<Record<string, ModelMetaOverride>>>('GET', `${API_BASE}/models/meta`),
  setModelMeta: (model: string, meta: ModelMetaOverride): Promise<ApiResponse<ModelMetaOverride>> =>
    request<ApiResponse<ModelMetaOverride>>('PUT', `${API_BASE}/models/meta/${encodeURIComponent(model)}`, meta),
  deleteModelMeta: (model: string): Promise<ApiResponse<null>> =>
    request<ApiResponse<null>>('DELETE', `${API_BASE}/models/meta/${encodeURIComponent(model)}`),

  // ── 统一模型管理（渠道模型，参照 Agent2API 模型管理） ──
  // 写接口统一回读最新完整视图，前端就地重绘、不必再拉一次。
  listManageModels: (signal?: AbortSignal): Promise<ApiResponse<ManageView>> =>
    request<ApiResponse<ManageView>>('GET', `${API_BASE}/models/manage`, null, { signal }),
  setModelEnabled: (provider: string, id: string, enabled: boolean): Promise<ApiResponse<ManageView>> =>
    request<ApiResponse<ManageView>>('POST', `${API_BASE}/models/state`, { provider, id, enabled }),
  upsertModelPrice: (data: {
    model: string;
    input_price: number;
    output_price: number;
    cache_price?: number | null;
    /** 按次价（CNY / 次；2026-12 双计价新增，可空 = 未配置） */
    count_price?: number | null;
    price_type?: string;
    model_ratio?: number;
    /** 上架状态：true=上架 / false=下架（缺省不动；管理端行内切换用） */
    listed?: boolean;
    /**
     * 官方基准价（CNY / 百万 token；仅展示折扣，不参与计费）。
     * 后端 upsert 是整条替换 —— 改价/上下架时必须原样回传，否则会被清空。
     */
    official_input_price?: number | null;
    official_output_price?: number | null;
    official_cache_price?: number | null;
  }): Promise<ApiResponse<ManageView>> =>
    request<ApiResponse<ManageView>>('POST', `${API_BASE}/models/price`, data),
  removeModelPrice: (model: string): Promise<ApiResponse<ManageView>> =>
    request<ApiResponse<ManageView>>('POST', `${API_BASE}/models/price/remove`, { model }),
  setModelAlias: (
    alias: string,
    target: string,
    enabled?: boolean,
    reasoning_effort?: string
  ): Promise<ApiResponse<ManageView>> =>
    request<ApiResponse<ManageView>>('POST', `${API_BASE}/models/alias`, {
      alias,
      target,
      ...(enabled === undefined ? {} : { enabled }),
      ...(reasoning_effort === undefined ? {} : { reasoning_effort })
    }),
  setModelAliasState: (alias: string, enabled: boolean): Promise<ApiResponse<ManageView>> =>
    request<ApiResponse<ManageView>>('POST', `${API_BASE}/models/alias/state`, {
      alias,
      enabled
    }),
  removeModelAlias: (alias: string): Promise<ApiResponse<ManageView>> =>
    request<ApiResponse<ManageView>>('POST', `${API_BASE}/models/alias/remove`, { alias }),
  // 批量映射前缀（对齐 Agent2API 批量加映射：前缀 + 同名合并到多家）
  // 契约锚点：src/api/admin/model_manage.rs::handle_add_alias_prefix（POST /api/models/alias/prefix）
  batchAddAliasPrefix: (
    prefix: string,
    opts: { sep?: string; merge?: boolean; targets?: string[] }
  ): Promise<ManageView | null | undefined> =>
    request<{ data?: ManageView }>('POST', `${API_BASE}/models/alias/prefix`, {
      prefix,
      sep: opts.sep ?? '-',
      merge: opts.merge ?? true,
      targets: opts.targets ?? []
    }).then((res) => res?.data),
  // 批量设置映射级思考等级
  setAliasReasoning: (
    aliases: string[],
    effort: string
  ): Promise<ApiResponse<{ written: number; view: ManageView }>> =>
    request<ApiResponse<{ written: number; view: ManageView }>>('POST', `${API_BASE}/models/alias/reasoning`, {
      aliases,
      effort
    }),
  // 添加自定义模型登记
  addCustomModel: (
    provider: string,
    id: string
  ): Promise<ApiResponse<ManageView>> =>
    request<ApiResponse<ManageView>>('POST', `${API_BASE}/models/custom`, { provider, id }),
  // 删除自定义模型登记
  removeCustomModel: (
    provider: string,
    id: string
  ): Promise<ApiResponse<ManageView>> =>
    request<ApiResponse<ManageView>>('POST', `${API_BASE}/models/custom/remove`, { provider, id }),
  // 模型测试（管理员）：钉 provider+model 走真实链路，恒 200，结论在 data.ok
  testModel: (data: ModelTestPayload, signal?: AbortSignal): Promise<ApiResponse<ModelTestResult>> =>
    request<ApiResponse<ModelTestResult>>('POST', `${API_BASE}/models/test`, data, { signal }),

  // 间隔型定时任务（对齐 Agent2API「定时任务」页）
  getScheduledTasks: (): Promise<ApiResponse<ScheduledTaskList>> =>
    request('GET', `${API_BASE}/scheduled-tasks`),
  patchScheduledTask: (
    id: string,
    patch: ScheduledTaskPatch,
  ): Promise<ApiResponse<ScheduledTaskItem>> =>
    request('PATCH', `${API_BASE}/scheduled-tasks/${id}`, patch),
  runScheduledTask: (id: string): Promise<ApiResponse<ScheduledTaskRunResult>> =>
    request('POST', `${API_BASE}/scheduled-tasks/${id}/run`, {}),

  listModels: async (): Promise<
    ApiResponse<ModelInfo[]> & { user_billing_mode?: 'token' | 'count' }
  > => {
    const res = await request<
      ApiResponse<unknown[]> & { user_billing_mode?: 'token' | 'count' }
    >('GET', `${API_BASE}/models/available`);
    const list: unknown[] = Array.isArray(res?.data) ? res.data : [];
    return {
      success: true,
      data: list.map((item) =>
        typeof item === 'string'
          ? { id: item, object: 'model', owned_by: 'aigx' }
          : item as ModelInfo,
      ),
      // 当前用户计费类型（后端 2026-12 新增，顶层字段）：token=按量 / count=按次。
      // 旧后端缺失 → 不传该键（调用方按 token 降级）。
      ...(res?.user_billing_mode ? { user_billing_mode: res.user_billing_mode } : {}),
    };
  },

  // Settings / Model Mappings
  getSettings: (): Promise<ApiResponse<SettingsItem>> =>
    request<ApiResponse<SettingsItem>>('GET', `${API_BASE}/settings`),
  updateSettings: (mappings: unknown, replace_all = false): Promise<ApiResponse<SettingsItem>> =>
    request<ApiResponse<SettingsItem>>('PUT', `${API_BASE}/settings`, { mappings, replace_all }),

  // 面板品牌（公开 GET 免鉴权；管理员 GET/PUT）
  getPublicBranding: (): Promise<ApiResponse<BrandingData>> =>
    request<ApiResponse<BrandingData>>('GET', `${API_BASE}/public/branding`, null, { skipAuthRedirect: true }),
  getBranding: (): Promise<ApiResponse<BrandingAdminData>> =>
    request<ApiResponse<BrandingAdminData>>('GET', `${API_BASE}/branding`),
  updateBranding: (data: {
    panel_name?: string;
    logo_url?: string;
    favicon_url?: string;
    /** data URL = 上传 PNG/JPG/WebP；null = 移除已上传 Logo（回落 logo_url） */
    logo?: string | null;
  }): Promise<ApiResponse<BrandingData>> =>
    request<ApiResponse<BrandingData>>('PUT', `${API_BASE}/branding`, data),

  // Limits
  updateLimits: (data: Record<string, unknown>): Promise<ApiResponse<Record<string, unknown>>> =>
    request<ApiResponse<Record<string, unknown>>>('PUT', `${API_BASE}/limits`, data),

  // 服务器自动更新（检查 / 应用 / 重启 / 回滚 / 设置）
  getUpdateStatus: (): Promise<ApiResponse<UpdateStatusItem>> =>
    request<ApiResponse<UpdateStatusItem>>('GET', `${API_BASE}/update/status`),
  checkUpdate: (): Promise<ApiResponse<UpdateStatusItem>> =>
    request<ApiResponse<UpdateStatusItem>>('POST', `${API_BASE}/update/check`),
  applyUpdate: (force = false): Promise<ApiResponse<UpdateStatusItem>> =>
    request<ApiResponse<UpdateStatusItem>>('POST', `${API_BASE}/update/apply`, { force }),
  restartService: (): Promise<ApiResponse<{ restarting: boolean; delaySecs: number; restartEpoch: number }>> =>
    request<ApiResponse<{ restarting: boolean; delaySecs: number; restartEpoch: number }>>('POST', `${API_BASE}/update/restart`),
  rollbackUpdate: (): Promise<ApiResponse<{ restored: boolean; needRestart: boolean }>> =>
    request<ApiResponse<{ restored: boolean; needRestart: boolean }>>('POST', `${API_BASE}/update/rollback`),
  getUpdateSettings: (): Promise<ApiResponse<UpdateSettingsItem>> =>
    request<ApiResponse<UpdateSettingsItem>>('GET', `${API_BASE}/update/settings`),
  saveUpdateSettings: (data: Record<string, unknown>): Promise<ApiResponse<UpdateSettingsItem>> =>
    request<ApiResponse<UpdateSettingsItem>>('PUT', `${API_BASE}/update/settings`, data),

  // 内容护栏（输入/输出黑名单 + 200 假答复门控；GET/PUT 配置 + POST 解除降级）
  getGuardrail: (): Promise<ApiResponse<Record<string, unknown>>> =>
    request<ApiResponse<Record<string, unknown>>>('GET', `${API_BASE}/guardrail`),
  saveGuardrail: (settings: Record<string, unknown>): Promise<ApiResponse<Record<string, unknown>>> =>
    request<ApiResponse<Record<string, unknown>>>('PUT', `${API_BASE}/guardrail`, { settings }),
  clearGuardrailDegrade: (): Promise<ApiResponse<Record<string, unknown>>> =>
    request<ApiResponse<Record<string, unknown>>>('POST', `${API_BASE}/guardrail/degrade/clear`),

  // Users
  listUsers: (params: Record<string, string | number> = {}): Promise<ApiList<User>> =>
    request<ApiList<User>>('GET', `${API_BASE}/users?${buildQuery(params)}`),
  createUser: (data: Record<string, unknown>): Promise<ApiResponse<User>> =>
    request<ApiResponse<User>>('POST', `${API_BASE}/users`, data),
  updateUser: (id: string | number, data: Record<string, unknown>): Promise<ApiResponse<User>> =>
    request<ApiResponse<User>>('PUT', `${API_BASE}/users/${id}`, data),
  adjustUserQuota: (id: string | number, adjustment: UserQuotaAdjustment): Promise<ApiResponse<UserQuotaAdjustmentReceipt>> =>
    request<ApiResponse<UserQuotaAdjustmentReceipt>>('POST', `${API_BASE}/users/${encodeURIComponent(String(id))}/quota-adjustments`, adjustment),
  deleteUser: (id: string | number): Promise<ApiResponse<MessageResult>> =>
    request<ApiResponse<MessageResult>>('DELETE', `${API_BASE}/users/${id}`),
  getMe: (signal?: AbortSignal): Promise<ApiResponse<User>> =>
    request<ApiResponse<User>>('GET', `${API_BASE}/users/me`, null, { signal }),
  /** 用户自助更新资料（对齐 new-api PUT /api/user/self）：username/改密（需原密码） */
  updateSelf: (data: { username?: string; original_password?: string; password?: string }): Promise<ApiResponse<User>> =>
    request<ApiResponse<User>>('PUT', `${API_BASE}/users/self`, data),
  /** 管理端用户操作（对齐 new-api POST /api/user/manage）：enable/disable */
  manageUser: (id: string, action: 'enable' | 'disable'): Promise<ApiResponse<User>> =>
    request<ApiResponse<User>>('POST', `${API_BASE}/users/manage`, { id, action }),
  /** 管理员强制禁用用户 2FA（对齐 new-api DELETE /api/user/:id/2fa） */
  adminDisable2FA: (id: string): Promise<ApiResponse<null>> =>
    request<ApiResponse<null>>('DELETE', `${API_BASE}/users/${encodeURIComponent(id)}/2fa`),
  /** 获取当前用户邀请码（对齐 new-api GET /api/user/aff，data 为码字符串） */
  getAffCode: (): Promise<ApiResponse<string>> =>
    request<ApiResponse<string>>('GET', `${API_BASE}/aff`),
  referralCashback: (signal?: AbortSignal): Promise<ApiResponse<ReferralCashback>> =>
    request<ApiResponse<ReferralCashback>>('GET', `${API_BASE}/user/referral-cashback`, null, { signal }),
  /** 邀请奖励划转到可用配额（对齐 new-api POST /api/user/aff_transfer） */
  affTransfer: (): Promise<ApiResponse<{ transferred: number }>> =>
    request<ApiResponse<{ transferred: number }>>('POST', `${API_BASE}/aff_transfer`, {}),
};
