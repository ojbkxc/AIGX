/**
 * 域端点（design 1.4：从 `api/index.ts` 的 `api` 对象按域搬出，纯搬移）。
 *
 * 方法原样保留，由 `index.ts` 展开合并进同一个 `api` 对象 —— 调用方仍写
 * `api.<method>()`，导入路径不变。
 */

import type {
  ProxyPoolItem,
  ProxyPoolResult,
  ProxySettings,
  ProxyTestResult,
  SystemProxySnapshot,
  ApiResponse,
  ApiList,
  MessageResult,
  ChannelItem,
  OrderItem,
  OrderPageRequest,
  TicketItem,
  AgentSettingsItem,
  ChatSettingsItem,
  GatewaySettingsItem,
  SecurityPolicyItem,
  DebugTrafficView,
  DebugTrafficDetail,
  ModelMetadataStatus,
  ModelMetadataRefreshResult,
  RoutingPolicyItem,
  RoutingQueueItem,
} from '@/types';
import type {
  RouteReplaySnapshot,
  RouteStickyList,
  StickyCandidatesResponse,
  StickyRebindResult,
} from '@/types/routing-replay';
import type {
  RoutingPreviewItem,
  RoutingPreviewRequest,
  RoutingProfiles,
  RoutingProfilesHistory,
  RoutingProfilesSnapshot,
  RoutingPolicyWithProfiles,
  RoutingQueueWithLayers,
} from '@/types/routing-profile';
import type { ReportSettingsItem, TzMigrateResult } from '@/types/report-tz';
import type { ImageCompatSettingsBody, ImageCompatSettingsItem } from '@/types/image-compat';
import type { WalletLedgerPage } from '@/types/wallet-ledger';
import { API_BASE, buildQuery, request } from '../client';

/**
 * 归一 `{success,data}` 外壳。
 *
 * `/api/routing`、`/routing/{profiles,queue,preview,defaults}` 这几个策略端点
 * 后端返回的是**裸 JSON**（例如 `{strategy,sticky,profiles,...}`），而本仓
 * 其余端点（工作台 / 特殊路由 / 视觉兼容 / 图片兼容）返回 `{success,data}`。
 * 两种形状在这里统一收敛成 `{success,data}`，调用方继续按 `res.data` 读取 ——
 * 避免「接口明明有数据、页面却因 `res.data` 为空而静默显示默认值」。
 */
function asEnvelope<T>(raw: unknown): ApiResponse<T> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw) && 'success' in raw) {
    return raw as ApiResponse<T>;
  }
  return { success: true, data: raw as T };
}

/** 兼容两种外壳，取出业务体。 */
function bodyOf(raw: unknown): Record<string, unknown> | null {
  const body =
    raw && typeof raw === 'object' && 'data' in raw
      ? (raw as { data?: unknown }).data
      : raw;
  return body && typeof body === 'object' && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : null;
}

/**
 * POST /api/routing/preview 后端把生效值放在 `resolved` 下
 * （strategy/sticky/priority/scope/needs/defaultGroup/provenance/appliedLayers），
 * 且组号键名是 `requestedGroupId`。这里摊平成前端 `RoutingPreviewItem`
 * 的扁平形状；其余字段（ordered/blocked/skipped/pickedId）原样带过。
 */
function flattenPreview(raw: unknown): RoutingPreviewItem {
  const body = bodyOf(raw);
  if (!body) return {} as RoutingPreviewItem;
  const resolved = (body.resolved ?? {}) as Record<string, unknown>;
  const profile = {
    scope: resolved.scope ?? null,
    strategy: resolved.strategy ?? null,
    sticky: resolved.sticky ?? null,
    priority: resolved.priority ?? null,
    needs: resolved.needs ?? null,
    default_group: resolved.defaultGroup ?? null,
  } as RoutingPreviewItem['profile'];
  return {
    model: String(body.model ?? ''),
    strategy: resolved.strategy as RoutingPreviewItem['strategy'],
    sticky: resolved.sticky as RoutingPreviewItem['sticky'],
    groupId: (body.requestedGroupId as string | null | undefined) ?? null,
    appliedLayers: (resolved.appliedLayers as RoutingPreviewItem['appliedLayers']) ?? [],
    provenance: (resolved.provenance as RoutingPreviewItem['provenance']) ?? undefined,
    profile,
    previewState: body.previewState as RoutingPreviewItem['previewState'],
    pickedId: (body.pickedId as string | null | undefined) ?? null,
    ordered: (body.ordered as RoutingPreviewItem['ordered']) ?? [],
    blocked: (body.blocked as RoutingPreviewItem['blocked']) ?? [],
    skipped: (body.skipped as RoutingPreviewItem['skipped']) ?? undefined,
    simulatedFailFirst: body.simulatedFailFirst === true,
    simulatedFirstId: (body.simulatedFirstId as string | null | undefined) ?? null,
    draftApplied: body.draftApplied === true,
  };
}

export const endpoints = {
  // ==================== 工单（对齐 v2board Ticket） ====================
  listTickets: (id = ''): Promise<ApiResponse<TicketItem[] | TicketItem>> =>
    request<ApiResponse<TicketItem[] | TicketItem>>('GET', `${API_BASE}/tickets${id ? `?id=${encodeURIComponent(id)}` : ''}`),
  createTicket: (data: { subject: string; level: number; message: string }): Promise<ApiResponse<TicketItem>> =>
    request<ApiResponse<TicketItem>>('POST', `${API_BASE}/tickets`, data),
  replyTicket: (id: string, message: string): Promise<ApiResponse<TicketItem>> =>
    request<ApiResponse<TicketItem>>('POST', `${API_BASE}/tickets/reply`, { id, message }),
  requestTicketHuman: (id: string): Promise<ApiResponse<{ id: string; human_requested_at: number }>> =>
    request('POST', `${API_BASE}/tickets/request-human`, { id }),
  closeTicket: (id: string): Promise<ApiResponse<TicketItem>> =>
    request<ApiResponse<TicketItem>>('POST', `${API_BASE}/tickets/close`, { id }),
  ticketSummary: (): Promise<ApiResponse<{
    manual: number; ai_pending: number; human_requested: number; awaiting_user_confirmation: number;
    ai_replied: number; closed_by_customer_after_ai: number; automation: 'configured' | 'disabled' | 'missing_model';
  }>> => request('GET', `${API_BASE}/admin/tickets/triage-summary`, null, { cache: 'no-store' }),
  /** 管理员工单列表/详情 */
  adminListTickets: (params: Record<string, string | number> = {}): Promise<ApiResponse<TicketItem[] | TicketItem>> =>
    request<ApiResponse<TicketItem[] | TicketItem>>('GET', `${API_BASE}/admin/tickets${Object.keys(params).length ? `?${buildQuery(params)}` : ''}`),
  adminReplyTicket: (id: string, message: string): Promise<ApiResponse<TicketItem>> =>
    request<ApiResponse<TicketItem>>('POST', `${API_BASE}/admin/tickets/reply`, { id, message }),
  adminCloseTicket: (id: string): Promise<ApiResponse<TicketItem>> =>
    request<ApiResponse<TicketItem>>('POST', `${API_BASE}/admin/tickets/close`, { id }),
  archiveTicket: (id: string): Promise<ApiResponse<{ changed: boolean }>> =>
    request('POST', `${API_BASE}/tickets/archive`, { id }),
  adminArchiveTicket: (id: string): Promise<ApiResponse<{ changed: boolean }>> =>
    request('POST', `${API_BASE}/admin/tickets/archive`, { id }),
  /** 签到状态与当月记录（对齐 new-api GET /api/user/checkin） */
  checkinStatus: ({ eligibility = false, ...options }: { eligibility?: boolean; signal?: AbortSignal; skipAuthRedirect?: boolean } = {}) =>
    request<ApiResponse<Record<string, unknown>> & { message?: string }>(
      'GET', `${API_BASE}/checkin${eligibility ? '?eligibility=1' : ''}`, null, { ...options, cache: 'no-store' },
    ),
  /** 执行签到；未达门槛时后端返回进度，不修改钱包。 */
  doCheckin: (options?: { skipAuthRedirect?: boolean }) => request<ApiResponse<{
    quota_awarded?: number;
    checkin_date?: string;
    code?: 'insufficient_daily_calls';
    completed_calls?: number;
    required_calls?: number;
  }>>('POST', `${API_BASE}/checkin`, null, options),
  /** 用户侧积分流水（签到获得 + API 消耗合并时间线） */
  userRecords: (params: {
    days?: number;
    offset?: number;
    limit?: number;
    type?: 'all' | 'earned' | 'consumed';
  }): Promise<ApiResponse<Record<string, unknown>>> => {
    const query = new URLSearchParams();
    if (params.days != null) query.set('days', String(params.days));
    if (params.offset != null) query.set('offset', String(params.offset));
    if (params.limit != null) query.set('limit', String(params.limit));
    if (params.type) query.set('type', params.type);
    const suffix = query.toString();
    return request<ApiResponse<Record<string, unknown>>>(
      'GET',
      `${API_BASE}/user/records${suffix ? `?${suffix}` : ''}`,
    );
  },
  checkUsername: (username: string): Promise<ApiResponse<{ available?: boolean }>> =>
    request<ApiResponse<{ available?: boolean }>>('GET', `${API_BASE}/users/check?username=${encodeURIComponent(username)}`),

  // Epay
  getEpayConfig: (): Promise<ApiResponse<Record<string, unknown>>> =>
    request<ApiResponse<Record<string, unknown>>>('GET', `${API_BASE}/epay/config`),
  // 用户侧充值页信息（对齐 new-api /api/user/topup/info）
  getEpayInfo: (): Promise<ApiResponse<Record<string, unknown>>> =>
    request<ApiResponse<Record<string, unknown>>>('GET', `${API_BASE}/epay/info`),
  updateEpayConfig: (data: Record<string, unknown>): Promise<ApiResponse<Record<string, unknown>>> =>
    request<ApiResponse<Record<string, unknown>>>('PUT', `${API_BASE}/epay/config`, data),

  // Orders & Topup
  walletLedger: (opts: { cursor?: string; userId?: string; limit?: number; signal?: AbortSignal } = {}): Promise<ApiResponse<WalletLedgerPage>> => {
    const path = opts.userId ? `/users/${encodeURIComponent(opts.userId)}/quota-ledger` : '/user/wallet/ledger';
    const query = new URLSearchParams({ limit: String(opts.limit ?? 25) });
    if (opts.cursor) query.set('cursor', opts.cursor);
    return request<ApiResponse<WalletLedgerPage>>('GET', `${API_BASE}${path}?${query}`, null, { signal: opts.signal });
  },
  myOrders: (page?: OrderPageRequest, signal?: AbortSignal): Promise<ApiList<OrderItem>> =>
    request<ApiList<OrderItem>>('GET', `${API_BASE}/orders/me${page ? `?${buildQuery({ ...page })}` : ''}`, null, { signal }),
  topup: (amount: number, payment_method: string, expected_quote?: { pay_money_cents: number; quota: number }): Promise<ApiResponse<OrderItem>> =>
    request<ApiResponse<OrderItem>>('POST', `${API_BASE}/topup`, { amount, payment_method, expected_quote }),
  /** 管理端手动补单（对齐 new-api AdminCompleteTopUp）：pending → paid 并入账 */
  completeOrder: (tradeNo: string, evidence: { reference?: string; reason?: string; paid_cents: number }): Promise<ApiResponse<OrderItem> & { already_paid?: boolean }> =>
    request<ApiResponse<OrderItem> & { already_paid?: boolean }>('POST', `${API_BASE}/orders/${encodeURIComponent(tradeNo)}/complete`, evidence),
  /** 充值试算（对齐 new-api RequestAmount）：amount → pay_money/quota */
  topupAmount: (amount: number): Promise<ApiResponse<{ amount: number; pay_money: number; quota: number }>> =>
    request<ApiResponse<{ amount: number; pay_money: number; quota: number }>>('POST', `${API_BASE}/topup/amount`, { amount }),

  // 通用渠道管理（page/page_size 缺省 = 后端全量返回，兼容旧行为）
  listChannels: (params: Record<string, string | number> = {}, signal?: AbortSignal): Promise<ApiList<ChannelItem>> =>
    request<ApiList<ChannelItem>>('GET', `${API_BASE}/channels${Object.keys(params).length ? `?${buildQuery(params)}` : ''}`, null, { signal }),
  addChannel: (data: Record<string, unknown>): Promise<ApiResponse<ChannelItem>> =>
    request<ApiResponse<ChannelItem>>('POST', `${API_BASE}/channels`, data),
  updateChannel: (id: string | number, data: Record<string, unknown>): Promise<ApiResponse<ChannelItem>> =>
    request<ApiResponse<ChannelItem>>('PUT', `${API_BASE}/channels/${id}`, data),
  patchChannel: (id: string | number, data: Record<string, unknown>): Promise<ApiResponse<ChannelItem>> =>
    request<ApiResponse<ChannelItem>>('PATCH', `${API_BASE}/channels/${id}`, data),
  deleteChannel: (id: string | number, password?: string): Promise<ApiResponse<MessageResult>> =>
    request<ApiResponse<MessageResult>>('DELETE', `${API_BASE}/channels/${id}`, password ? { password } : null),
  testChannel: (id: string | number): Promise<ApiResponse<Record<string, unknown>>> =>
    request<ApiResponse<Record<string, unknown>>>('POST', `${API_BASE}/channels/${id}/test`),
  resetChannelCircuit: (id: string | number): Promise<ApiResponse<Record<string, unknown>>> =>
    request<ApiResponse<Record<string, unknown>>>('POST', `${API_BASE}/channels/${id}/reset-circuit`),
  /** 查看某把 Key 的完整明文（管理面鉴权；仅用于编辑弹窗内只读展示，绝不回写表单） */
  revealChannelKey: (id: string | number, keyId: string): Promise<ApiResponse<{ id?: string; key?: string }>> =>
    request<ApiResponse<{ id?: string; key?: string }>>('POST', `${API_BASE}/channels/${id}/keys/${encodeURIComponent(keyId)}/reveal`),
  /** 拉取上游模型清单；removed_mappings = 本次同步顺带清理的失效映射条数（旧后端不带该字段） */
  fetchChannelModels: (data: Record<string, unknown>): Promise<ApiResponse<{ models?: string[]; removed_mappings?: number }>> =>
    request<ApiResponse<{ models?: string[]; removed_mappings?: number }>>('POST', `${API_BASE}/channels/fetch_models`, data),
  getChannelBalance: (id: string | number): Promise<ApiResponse<{ balance?: number; credit?: number; unit?: string; wallets?: Array<{ type?: string; displayName?: string; balance?: number; unit?: string }>; scheme?: string }>> =>
    request<ApiResponse<{ balance?: number; credit?: number; unit?: string; wallets?: Array<{ type?: string; displayName?: string; balance?: number; unit?: string }>; scheme?: string }>>('GET', `${API_BASE}/channels/${id}/balance`),
  // 网络代理池（「网络代理」页：集中管理命名代理，账号 proxy 字段用 pool:/rotate 编码引用）
  // P2-2：后端 /api/proxy-pool* 返回**扁平 `{success, items, total, ...}`**（不是
  // `{success,data}` 信封）；类型按真实形状声明，消费方统一走 proxyPoolItems() 归一。
  listProxyPool: (): Promise<ProxyPoolResult> =>
    request<ProxyPoolResult>('GET', `${API_BASE}/proxy-pool`),
  createProxyEntry: (data: Record<string, unknown>): Promise<ProxyPoolResult> =>
    request<ProxyPoolResult>('POST', `${API_BASE}/proxy-pool`, data),
  updateProxyEntry: (data: Record<string, unknown>): Promise<ProxyPoolResult> =>
    request<ProxyPoolResult>('POST', `${API_BASE}/proxy-pool/update`, data),
  enableProxyEntry: (id: string, enabled: boolean): Promise<ProxyPoolResult> =>
    request<ProxyPoolResult>('POST', `${API_BASE}/proxy-pool/enable`, { id, enabled }),
  removeProxyEntry: (id: string): Promise<ProxyPoolResult> =>
    request<ProxyPoolResult>('POST', `${API_BASE}/proxy-pool/remove`, { id }),
  testProxyEntry: (id: string): Promise<ProxyTestResult & { items?: ProxyPoolItem[] }> =>
    request<ProxyTestResult & { items?: ProxyPoolItem[] }>('POST', `${API_BASE}/proxy-pool/test`, { id }),
  /** 手动同步 Clash Verge 出口到池（POST /api/proxy-pool/sync-clash）。
   *  返回最新池列表 + `changes`（本次变更条数）+ `syncError`（Clash 没装/解析失败的说明，null = 成功）。 */
  syncClashProxyPool: (): Promise<ProxyPoolResult & { changes?: number; syncError?: string | null }> =>
    request<ProxyPoolResult & { changes?: number; syncError?: string | null }>('POST', `${API_BASE}/proxy-pool/sync-clash`),
  /** 批量导入代理（POST /api/proxy-pool/import，对齐 A2A ProxyBatchEditor）。
   *  逐条校验：返回整份池 + `report.added/duplicates/errors`（下标指请求体 items）。 */
  importProxyPool: (items: Array<Record<string, unknown>>): Promise<ProxyPoolResult & { report?: { added: Array<{ index: number; id: string }>; duplicates: number[]; errors: Array<{ index: number; error: string }> } }> =>
    request<ProxyPoolResult & { report?: { added: Array<{ index: number; id: string }>; duplicates: number[]; errors: Array<{ index: number; error: string }> } }>('POST', `${API_BASE}/proxy-pool/import`, { items }),
  /** 表单内测试未保存的代理草稿（POST /api/proxies/test，对齐 A2A testProxy）。 */
  testProxyDraft: (proxy: Record<string, unknown>): Promise<ApiResponse<ProxyTestResult>> =>
    request<ApiResponse<ProxyTestResult>>('POST', `${API_BASE}/proxies/test`, { proxy }),
  testAccountProxy: (data: { account_id?: string; proxy?: string | null }): Promise<ProxyTestResult> =>
    request<ProxyTestResult>('POST', `${API_BASE}/proxy-pool/test-account`, data),
  /** 代理连通性测试设置（A2A `/api/proxies/settings`） */
  proxySettings: (): Promise<ApiResponse<ProxySettings>> =>
    request<ApiResponse<ProxySettings>>('GET', `${API_BASE}/proxies/settings`),
  saveProxySettings: (data: { testUrl: string }): Promise<ApiResponse<ProxySettings>> =>
    request<ApiResponse<ProxySettings>>('POST', `${API_BASE}/proxies/settings`, data),
  /** 系统代理快照（A2A `/api/proxies/system`；账号代理表单「从系统代理导入」用） */
  systemProxy: (): Promise<ApiResponse<SystemProxySnapshot>> =>
    request<ApiResponse<SystemProxySnapshot>>('GET', `${API_BASE}/proxies/system`),
  getAgentSettings: (): Promise<ApiResponse<AgentSettingsItem>> =>
    request<ApiResponse<AgentSettingsItem>>('GET', `${API_BASE}/agent/settings`),
  saveAgentSettings: (data: Record<string, unknown>): Promise<ApiResponse<AgentSettingsItem>> =>
    request<ApiResponse<AgentSettingsItem>>('PUT', `${API_BASE}/agent/settings`, data),
  /** 聊天设置（/api/chat/settings，#10）：GET 响应 camelCase，PUT body snake_case（同 agent 面请求侧）；保存即热生效 */
  getChatSettings: (): Promise<ApiResponse<ChatSettingsItem>> =>
    request<ApiResponse<ChatSettingsItem>>('GET', `${API_BASE}/chat/settings`),
  saveChatSettings: (data: Record<string, unknown>): Promise<ApiResponse<ChatSettingsItem>> =>
    request<ApiResponse<ChatSettingsItem>>('PUT', `${API_BASE}/chat/settings`, data),
  /** 报表时区设置（/api/report/settings，#20 批3）：GET 响应 camelCase（六键），
   *  PUT body snake_case（同 chat/agent 面；也收 camelCase 别名），缺省字段保持原值，
   *  保存即热生效（后端写进程快照，无需重启）。越界 400。 */
  getReportSettings: (): Promise<ApiResponse<ReportSettingsItem>> =>
    request<ApiResponse<ReportSettingsItem>>('GET', `${API_BASE}/report/settings`),
  saveReportSettings: (data: Record<string, unknown>): Promise<ApiResponse<ReportSettingsItem>> =>
    request<ApiResponse<ReportSettingsItem>>('PUT', `${API_BASE}/report/settings`, data),
  /** 存量聚合行重算（逃生门，写操作，幂等）：POST /api/logs/agg/tz-migrate。
   *  offset_to 缺省＝当前生效口径（须与已保存一致，否则报错零写入）；offset_from 缺省 0。 */
  migrateAggTimezone: (data: Record<string, unknown>): Promise<TzMigrateResult> =>
    request<TzMigrateResult>('POST', `${API_BASE}/logs/agg/tz-migrate`, data),
  getGatewaySettings: (): Promise<ApiResponse<GatewaySettingsItem>> =>
    request<ApiResponse<GatewaySettingsItem>>('GET', `${API_BASE}/gateway/settings`),
  saveGatewaySettings: (data: Record<string, unknown>): Promise<ApiResponse<GatewaySettingsItem>> =>
    request<ApiResponse<GatewaySettingsItem>>('PUT', `${API_BASE}/gateway/settings`, data),
  getSafeguards: (): Promise<ApiResponse<{ enabled: boolean; classifierModel: string; timeoutSecs: number }>> =>
    request<ApiResponse<{ enabled: boolean; classifierModel: string; timeoutSecs: number }>>('GET', `${API_BASE}/safeguards`),
  saveSafeguards: (data: { enabled?: boolean; classifierModel?: string; timeoutSecs?: number }): Promise<ApiResponse<{ enabled: boolean; classifierModel: string; timeoutSecs: number }>> =>
    request<ApiResponse<{ enabled: boolean; classifierModel: string; timeoutSecs: number }>>('PUT', `${API_BASE}/safeguards`, data),
  // 会话图片压缩与视觉兼容（/api/image-compat/settings，#7）：GET 响应 camelCase，
  // PUT body camelCase（后端收别名），缺省字段保持原值；保存即热生效。越界 400。
  getImageCompatSettings: (): Promise<ApiResponse<ImageCompatSettingsItem>> =>
    request<ApiResponse<ImageCompatSettingsItem>>('GET', `${API_BASE}/image-compat/settings`),
  saveImageCompatSettings: (data: ImageCompatSettingsBody): Promise<ApiResponse<ImageCompatSettingsItem>> =>
    request<ApiResponse<ImageCompatSettingsItem>>('PUT', `${API_BASE}/image-compat/settings`, data),
  // 安全策略（登录失败锁定 / 限流阈值；对照 Agent2API「设置 → 安全」）
  // 阈值与开关保存即生效，锁定时长改后需重启服务。
  getSecurityPolicy: (): Promise<ApiResponse<SecurityPolicyItem>> =>
    request<ApiResponse<SecurityPolicyItem>>('GET', `${API_BASE}/security/policy`),
  saveSecurityPolicy: (data: Record<string, unknown>): Promise<ApiResponse<SecurityPolicyItem>> =>
    request<ApiResponse<SecurityPolicyItem>>('PUT', `${API_BASE}/security/policy`, data),
  // 调试模式：上游原始报文（对照 Agent2API「设置 → 网关 → 调试模式」）。
  // 开关走 /api/limits 的 debug_traffic 字段；这里只做读取与清空。
  getDebugTraffic: (): Promise<ApiResponse<DebugTrafficView>> =>
    request<ApiResponse<DebugTrafficView>>('GET', `${API_BASE}/debug/traffic`),
  // 单条详情（对照 Agent2API GET /api/debug/traffic?id=）：404 = 该请求没有保存原始报文
  getDebugTrafficDetail: (id: string): Promise<ApiResponse<DebugTrafficDetail>> =>
    request<ApiResponse<DebugTrafficDetail>>('GET', `${API_BASE}/debug/traffic?id=${encodeURIComponent(id)}`),
  clearDebugTraffic: (): Promise<ApiResponse<{ cleared: number }>> =>
    request<ApiResponse<{ cleared: number }>>('DELETE', `${API_BASE}/debug/traffic`),
  // models.dev 模型元数据（对照 Agent2API `/api/models/metadata`）：开关 + 状态 + 手动刷新。
  getModelMetadata: (): Promise<ApiResponse<ModelMetadataStatus>> =>
    request<ApiResponse<ModelMetadataStatus>>('GET', `${API_BASE}/models/metadata`),
  saveModelMetadata: (enabled: boolean): Promise<ApiResponse<ModelMetadataStatus>> =>
    request<ApiResponse<ModelMetadataStatus>>('PUT', `${API_BASE}/models/metadata`, { enabled }),
  refreshModelMetadata: (): Promise<ApiResponse<ModelMetadataRefreshResult>> =>
    request<ApiResponse<ModelMetadataRefreshResult>>('POST', `${API_BASE}/models/metadata/refresh`),
  // 路由策略（对照 Agent2API「设置 → 路由」；保存即热生效，无需重启）。
  // 这些端点后端返回**裸 JSON** —— 经 asEnvelope 归一成 {success,data}。
  getRoutingPolicy: async (): Promise<ApiResponse<RoutingPolicyWithProfiles>> =>
    asEnvelope<RoutingPolicyWithProfiles>(await request('GET', `${API_BASE}/routing`)),
  saveRoutingPolicy: async (data: Record<string, unknown>): Promise<ApiResponse<RoutingPolicyWithProfiles>> =>
    asEnvelope<RoutingPolicyWithProfiles>(await request('PUT', `${API_BASE}/routing`, data)),
  saveRoutingEnabled: async (enabled: boolean, expected_revision: string): Promise<ApiResponse<RoutingPolicyWithProfiles>> =>
    asEnvelope<RoutingPolicyWithProfiles>(await request('PUT', `${API_BASE}/routing`, { enabled, expected_revision })),
  saveRoutingProfiles: async (profiles: RoutingProfiles, expected_revision: string): Promise<ApiResponse<RoutingProfilesSnapshot>> =>
    asEnvelope<RoutingProfilesSnapshot>(await request('PUT', `${API_BASE}/routing/profiles`, { profiles, expected_revision })),
  getRoutingProfilesHistory: async (): Promise<ApiResponse<RoutingProfilesHistory>> =>
    asEnvelope<RoutingProfilesHistory>(await request('GET', `${API_BASE}/routing/profiles/history`)),
  restoreRoutingProfiles: async (expected_revision: string, target_revision: string): Promise<ApiResponse<RoutingProfilesSnapshot>> =>
    asEnvelope<RoutingProfilesSnapshot>(await request('POST', `${API_BASE}/routing/profiles/restore`, { expected_revision, target_revision })),
  getRoutingDefaults: async (): Promise<ApiResponse<RoutingPolicyItem>> =>
    asEnvelope<RoutingPolicyItem>(await request('GET', `${API_BASE}/routing/defaults`)),
  // 路由候选队列预演（对照 Agent2API「设置 → 路由 → 队列」：只读，不推进轮询游标）
  getRoutingQueue: async (model: string): Promise<ApiResponse<RoutingQueueItem & RoutingQueueWithLayers>> =>
    asEnvelope<RoutingQueueItem & RoutingQueueWithLayers>(
      await request('GET', `${API_BASE}/routing/queue?model=${encodeURIComponent(model)}`),
    ),
  // #40 档案预演（契约 §5）：与真实转发走同一个 plan_route，返回命中层与逐字段来源。
  // 后端把生效值放在 `resolved` 下、组号键名 requestedGroupId —— flattenPreview 摊平。
  previewRouting: async (req: RoutingPreviewRequest): Promise<ApiResponse<RoutingPreviewItem>> =>
    asEnvelope<RoutingPreviewItem>(flattenPreview(await request('POST', `${API_BASE}/routing/preview`, req))),
  // 路由回放快照（对照 Agent2API「路由回放」：只读渲染请求当时保存的选路事实，
  // 不以当前配置重算历史）。后端 GET /api/routing/replay/{request_id} 由 be-fix
  // 任务 #12-B 提供；未就绪返回 404（err.status 可辨），调用方按空态降级。
  getRouteReplay: (requestId: string | number): Promise<ApiResponse<RouteReplaySnapshot | null>> =>
    request<ApiResponse<RouteReplaySnapshot | null>>(
      'GET',
      `${API_BASE}/routing/replay/${encodeURIComponent(String(requestId))}`,
    ),
  // 粘滞会话管理（对照 Agent2API api/routing_workspace.rs get_sticky/clear_sticky；
  // 后端 be-fix #38 已入库）。query 按会话标识/模型/渠道 id 模糊过滤；
  // 后端按 500 条快照截断（无分页参数），超出部分看 data.total / data.truncated。
  getRouteSticky: (query = ''): Promise<ApiResponse<RouteStickyList>> =>
    request<ApiResponse<RouteStickyList>>(
      'GET',
      `${API_BASE}/routing/sticky${query ? `?query=${encodeURIComponent(query)}` : ''}`,
    ),
  // 清除口径（对齐 A2A `POST /api/routing/sticky/clear` 的三档 `{id?, model?, all?}`）：
  //   id    = 列表原样回传的内部编码（session\u{1f}model）
  //   model = 只清该模型的全部粘滞（排障「换一个模型试试」）
  //   all   = 全清
  // 三者至少给一个，否则后端 400。
  clearRouteSticky: (body: {
    expectedGeneration?: string;
    expectedVersion?: number;
    id?: string;
    model?: string;
    all?: boolean;
  }): Promise<ApiResponse<{ cleared: number }>> =>
    request<ApiResponse<{ cleared: number }>>('POST', `${API_BASE}/routing/sticky/clear`, body),
  // 强制改绑（对照 A2A v3.7.4 routing-sticky.tsx 的 StickyRebindDialog）：
  //   GET  /api/routing/sticky/candidates?id=… → 同租户/同模型/渠道资格过滤后的候选
  //   POST /api/routing/sticky/rebind          → {id, candidateId, expectedVersion}（版本 CAS，冲突 409）
  // id 是列表原样回传的内部编码 `session\u{1f}model`；expectedVersion 取候选列表回执的 version。
  getRouteStickyCandidates: (id: string): Promise<ApiResponse<StickyCandidatesResponse>> =>
    request<ApiResponse<StickyCandidatesResponse>>(
      'GET',
      `${API_BASE}/routing/sticky/candidates?id=${encodeURIComponent(id)}`,
    ),
  rebindRouteSticky: (body: {
    id: string;
    candidateId: string;
    expectedVersion: number;
    expectedTenant?: string;
  }): Promise<ApiResponse<StickyRebindResult>> =>
    request<ApiResponse<StickyRebindResult>>('POST', `${API_BASE}/routing/sticky/rebind`, body),
};

/**
 * P2-2：代理池列表的单一归一化入口。
 * 后端 /api/proxy-pool 成功体是扁平的 `{success, items, total, ...}`；
 * 未来若改成 `{success, data:{items}}` 信封，这里一并兼容，消费方不要各写一套。
 */
export function proxyPoolItems(res: unknown): ProxyPoolItem[] {
  if (!res || typeof res !== 'object') return [];
  const top = res as { items?: unknown; data?: { items?: unknown } | null };
  if (Array.isArray(top.items)) return top.items as ProxyPoolItem[];
  if (top.data && Array.isArray(top.data.items)) return top.data.items as ProxyPoolItem[];
  return [];
}
