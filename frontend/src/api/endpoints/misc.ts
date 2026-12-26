/**
 * 域端点（design 1.4：从 `api/index.ts` 的 `api` 对象按域搬出，纯搬移）。
 *
 * 方法原样保留，由 `index.ts` 展开合并进同一个 `api` 对象 —— 调用方仍写
 * `api.<method>()`，导入路径不变。
 */

import type {
  MaintenanceDetailView,
  MaintenanceOverviewView,
  MaintenanceQueryParams,
  MaintenanceTaskId,
  ToolApiKeyOption,
  ToolInstallInfo,
  ToolInstallOutcome,
  ToolInstallTarget,
  ToolProtocol,
  ToolProviderRow,
  ToolProviderSelection,
  ToolProviderTestResult,
  ToolServiceItem,
  ToolVisionConfig,
  ToolVisionPayload,
  CustomMcpPayload,
  CustomMcpDetail,
  CustomSkillDetail,
  CustomSkillInspectResult,
  CustomCrudResponse,
  ApiResponse,
  ManageView,
} from '@/types';
import type { SystemInfo } from '@/types/system_info';
import { API_BASE, request } from '../client';

export const endpoints = {
  /** 工具服务清单（可按协议过滤：skill / mcp / api） */
  /* P2-1：/api/tools/* 后端返回裸数组/裸对象（无 {success,data} 信封），
     类型按真实形状声明；运行时统一经 toolPayload() 归一（两种形态都接受）。 */
  listToolServices: (protocol?: ToolProtocol): Promise<ToolServiceItem[]> =>
    request<ToolServiceItem[]>(
      'GET',
      `${API_BASE}/tools/servers${protocol ? `?protocol=${encodeURIComponent(protocol)}` : ''}`,
    ),
  /** 工具服务启停与超时（PATCH {protocol, enabled?, timeout_seconds?}） */
  patchToolService: (id: string, body: { protocol: ToolProtocol; enabled?: boolean; timeout_seconds?: number }): Promise<ToolServiceItem> =>
    request<ToolServiceItem>('PATCH', `${API_BASE}/tools/servers/${encodeURIComponent(id)}`, body),
  /** 搜索提供商清单（密钥只回 configured / key_hint） */
  listToolProviders: (): Promise<ToolProviderRow[]> =>
    request<ToolProviderRow[]>('GET', `${API_BASE}/tools/providers`),
  /** 搜索/抓取提供商选择 */
  getToolProviderSelection: (): Promise<ToolProviderSelection> =>
    request<ToolProviderSelection>('GET', `${API_BASE}/tools/provider-selection`),
  saveToolProviderSelection: (body: ToolProviderSelection): Promise<ToolProviderSelection> =>
    request<ToolProviderSelection>('PUT', `${API_BASE}/tools/provider-selection`, body),
  /** 写一家搜索提供商的密钥 / 启用态 / 账号绑定（api_key 只写不回）。
   *  beta.2 多密钥：`keys` = `{id?, api_key?}[]`（id 缺省新增，留空保持原值，最多 100）。 */
  saveToolProvider: (
    provider: string,
    body: {
      api_key?: string;
      account_id?: string | null;
      enabled?: boolean;
      keys?: Array<{ id?: string; api_key?: string }>;
    },
  ): Promise<ToolProviderRow> =>
    request<ToolProviderRow>('PUT', `${API_BASE}/tools/providers/${encodeURIComponent(provider)}`, body),
  /** 清除一家搜索提供商的密钥 → 裸 `{success}` */
  clearToolProviderKey: (provider: string): Promise<{ success: boolean }> =>
    request<{ success: boolean }>('DELETE', `${API_BASE}/tools/providers/${encodeURIComponent(provider)}/key`),
  /** 连通性测试一家搜索提供商（beta.2：可按 key_id + operation=search|fetch 单密钥检查）→ 裸结果 */
  testToolProvider: (
    provider: string,
    opts: { keyId?: string; operation?: 'search' | 'fetch' } = {},
  ): Promise<ToolProviderTestResult> => {
    const query = new URLSearchParams();
    if (opts.keyId) query.set('key_id', opts.keyId);
    if (opts.operation) query.set('operation', opts.operation);
    const suffix = query.toString();
    return request<ToolProviderTestResult>(
      'POST',
      `${API_BASE}/tools/providers/${encodeURIComponent(provider)}/test${suffix ? `?${suffix}` : ''}`,
      {},
    );
  },
  /** 视觉分析绑定（provider / upstream_model / 思考等级 / 内部 Key + 可选 Key 清单）→ 裸 `{config, keys}` */
  getToolVisionConfig: (): Promise<ToolVisionPayload> =>
    request<ToolVisionPayload>('GET', `${API_BASE}/tools/vision/config`),
  saveToolVisionConfig: (body: {
    provider: string;
    upstream_model: string;
    reasoning_effort?: string;
    api_key_id: string;
  }): Promise<ToolVisionConfig> =>
    request<ToolVisionConfig>('PUT', `${API_BASE}/tools/vision/config`, body),
  clearToolVisionConfig: (): Promise<{ success: boolean }> =>
    request<{ success: boolean }>('DELETE', `${API_BASE}/tools/vision/config`),
  /** 用当前绑定做一次真实视觉调用（走网关内部 Key）→ 裸结果 */
  testToolVision: (): Promise<{ success: boolean; duration_ms?: number; reply?: string; error?: string }> =>
    request<{ success: boolean; duration_ms?: number; reply?: string; error?: string }>(
      'POST',
      `${API_BASE}/tools/vision/config/test`,
      {},
    ),
  /** 可用网关 Key（「接入」下拉用；只回 id/name/掩码）→ 裸 `{keys}` */
  listToolApiKeys: (): Promise<{ keys: ToolApiKeyOption[] }> =>
    request<{ keys: ToolApiKeyOption[] }>('GET', `${API_BASE}/tools/api-keys`),
  /** 安装目标探测（service=web-search&protocol=skill|mcp）→ 裸 `{targets}` */
  getToolInstallTargets: (
    service: string,
    protocol: 'skill' | 'mcp',
  ): Promise<{ targets: ToolInstallTarget[] }> =>
    request<{ targets: ToolInstallTarget[] }>(
      'GET',
      `${API_BASE}/tools/install-targets?service=${encodeURIComponent(service)}&protocol=${encodeURIComponent(protocol)}`,
    ),
  /** 安装信息（运行时地址 / MCP 端点 / Skill 变体）→ 裸对象 */
  getToolInstallInfo: (service: string): Promise<ToolInstallInfo> =>
    request<ToolInstallInfo>('GET', `${API_BASE}/tools/install-info?service=${encodeURIComponent(service)}`),
  /** 安装 Skill 到本机客户端目录 → 裸 `{results}` */
  installToolSkill: (body: {
    service_id?: string;
    package_name?: string;
    variant?: string;
    api_key_id?: string;
    clients: string[];
  }): Promise<{ results: ToolInstallOutcome[] }> =>
    request<{ results: ToolInstallOutcome[] }>('POST', `${API_BASE}/tools/install-skill`, body),
  /** 安装 MCP 配置到本机客户端目录 → 裸 `{results}` */
  installToolMcp: (body: {
    service_id: string;
    mode?: string;
    api_key_id?: string;
    clients: string[];
    output_directory?: string;
    reference_directories?: string[];
  }): Promise<{ results: ToolInstallOutcome[] }> =>
    request<{ results: ToolInstallOutcome[] }>('POST', `${API_BASE}/tools/install-mcp`, body),
  /** 卸载 Skill → 裸 `{results}` */
  uninstallToolSkill: (body: { service_id: string; package_name?: string; clients: string[] }): Promise<{ results: ToolInstallOutcome[] }> =>
    request<{ results: ToolInstallOutcome[] }>('POST', `${API_BASE}/tools/uninstall-skill`, body),
  /** 卸载 MCP 配置 → 裸 `{results}` */
  uninstallToolMcp: (body: { service_id: string; clients: string[] }): Promise<{ results: ToolInstallOutcome[] }> =>
    request<{ results: ToolInstallOutcome[] }>('POST', `${API_BASE}/tools/uninstall-mcp`, body),

  /* ── 自定义 MCP / 自定义 Skill（/api/tools/custom-*）── */
  createCustomMcp: (body: CustomMcpPayload): Promise<CustomCrudResponse<CustomMcpDetail>> =>
    request<CustomCrudResponse<CustomMcpDetail>>('POST', `${API_BASE}/tools/custom-mcps`, body),
  getCustomMcp: (id: string): Promise<CustomCrudResponse<CustomMcpDetail>> =>
    request<CustomCrudResponse<CustomMcpDetail>>('GET', `${API_BASE}/tools/custom-mcps/${encodeURIComponent(id)}`),
  updateCustomMcp: (id: string, body: CustomMcpPayload): Promise<CustomCrudResponse<CustomMcpDetail>> =>
    request<CustomCrudResponse<CustomMcpDetail>>('PUT', `${API_BASE}/tools/custom-mcps/${encodeURIComponent(id)}`, body),
  deleteCustomMcp: (id: string, uninstallClients: boolean): Promise<{ success: boolean; uninstall_results?: ToolInstallOutcome[] }> =>
    request('DELETE', `${API_BASE}/tools/custom-mcps/${encodeURIComponent(id)}${uninstallClients ? '?uninstall_clients=1' : ''}`),
  inspectCustomSkill: (body: { format: 'zip' | 'markdown'; filename?: string; content_base64?: string; content_text?: string }): Promise<CustomSkillInspectResult> =>
    request<CustomSkillInspectResult>('POST', `${API_BASE}/tools/custom-skills/inspect`, body),
  createCustomSkill: (body: Record<string, unknown>): Promise<CustomCrudResponse<CustomSkillDetail>> =>
    request<CustomCrudResponse<CustomSkillDetail>>('POST', `${API_BASE}/tools/custom-skills`, body),
  getCustomSkill: (id: string): Promise<CustomCrudResponse<CustomSkillDetail>> =>
    request<CustomCrudResponse<CustomSkillDetail>>('GET', `${API_BASE}/tools/custom-skills/${encodeURIComponent(id)}`),
  updateCustomSkill: (id: string, body: Record<string, unknown>): Promise<CustomCrudResponse<CustomSkillDetail>> =>
    request<CustomCrudResponse<CustomSkillDetail>>('PUT', `${API_BASE}/tools/custom-skills/${encodeURIComponent(id)}`, body),
  deleteCustomSkill: (id: string, uninstallClients: boolean): Promise<{ success: boolean; uninstall_results?: ToolInstallOutcome[] }> =>
    request('DELETE', `${API_BASE}/tools/custom-skills/${encodeURIComponent(id)}${uninstallClients ? '?uninstall_clients=1' : ''}`),

  /** 维护任务总览（两类任务 + 最新执行 + 执行记录分页） */
  getMaintenanceOverview: (params: MaintenanceQueryParams = {}, signal?: AbortSignal): Promise<ApiResponse<MaintenanceOverviewView>> => {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined || value === null || value === '') continue;
      query.set(key, String(value));
    }
    const suffix = query.toString();
    return request<ApiResponse<MaintenanceOverviewView>>(
      'GET',
      `${API_BASE}/maintenance${suffix ? `?${suffix}` : ''}`,
      null,
      signal ? { signal } : undefined,
    );
  },
  /** 单次执行明细（带 results 数组） */
  getMaintenanceRecord: (id: string): Promise<ApiResponse<MaintenanceDetailView>> =>
    request<ApiResponse<MaintenanceDetailView>>('GET', `${API_BASE}/maintenance/records/${encodeURIComponent(id)}`),
  /** 立即执行一类维护任务 */
  runMaintenance: (taskId: MaintenanceTaskId): Promise<ApiResponse<MaintenanceDetailView>> =>
    request<ApiResponse<MaintenanceDetailView>>('POST', `${API_BASE}/maintenance/run/${encodeURIComponent(taskId)}`, {}),
  /** 重试一次执行（可只重试某一条：itemId） */
  retryMaintenance: (recordId: string, itemId?: string): Promise<ApiResponse<MaintenanceDetailView>> =>
    request<ApiResponse<MaintenanceDetailView>>(
      'POST',
      `${API_BASE}/maintenance/records/${encodeURIComponent(recordId)}/retry`,
      itemId ? { itemId } : {},
    ),

  /** 能力位三态（provider × model）：POST /api/models/capabilities {provider, id, capabilities} */
  setModelCapabilities: (
    provider: string,
    id: string,
    capabilities: Record<string, boolean | number | null>,
  ): Promise<ApiResponse<ManageView>> =>
    request<ApiResponse<ManageView>>('POST', `${API_BASE}/models/capabilities`, {
      provider,
      id,
      capabilities,
    }),

  /** 手动全量刷新模型清单（POST /api/models/refresh） */
  refreshModels: (): Promise<ApiResponse<{ results: unknown[]; refreshed: number; skipped: number; failed: number; message?: string }>> =>
    request<ApiResponse<{ results: unknown[]; refreshed: number; skipped: number; failed: number; message?: string }>>(
      'POST',
      `${API_BASE}/models/refresh`,
      {},
    ),

  // ── A2A v3.5.0-beta.2 配置面新增（契约锚点见各方法注释）───────────────────
  // 后端由 config-align 同步实施；端点未就绪（404）时组件整块降级「后端未就绪」，
  // 这里不吞错。返回值按各组件本地定义的视图类型断言（data 形状见组件）。

  /** 错误处理策略（GET /api/routing/errors）—— settings/defaults/revision/providers */
  getRoutingErrors: (): Promise<ApiResponse<Record<string, unknown>>> =>
    request<ApiResponse<Record<string, unknown>>>('GET', `${API_BASE}/routing/errors`),
  /** 保存错误处理策略（PUT /api/routing/errors `{settings, revision}`，revision 过期 → 409） */
  saveRoutingErrors: (body: { settings: unknown; revision: string }): Promise<ApiResponse<Record<string, unknown>>> =>
    request<ApiResponse<Record<string, unknown>>>('PUT', `${API_BASE}/routing/errors`, body),

  /** 网页工具调用模拟开关（GET /api/web-tool-emulation）—— {enabled, providers[]} */
  getWebToolEmulation: (): Promise<ApiResponse<Record<string, unknown>>> =>
    request<ApiResponse<Record<string, unknown>>>('GET', `${API_BASE}/web-tool-emulation`),
  /** 保存网页工具调用模拟开关（PUT /api/web-tool-emulation `{enabled}`） */
  saveWebToolEmulation: (enabled: boolean): Promise<ApiResponse<Record<string, unknown>>> =>
    request<ApiResponse<Record<string, unknown>>>('PUT', `${API_BASE}/web-tool-emulation`, { enabled }),

  /** 系统提示词规则引擎（GET /api/prompt/rules）—— config/revision/providers/clients/models/… */
  getPromptRules: (): Promise<ApiResponse<Record<string, unknown>>> =>
    request<ApiResponse<Record<string, unknown>>>('GET', `${API_BASE}/prompt/rules`),
  /** 保存提示词规则（PUT /api/prompt/rules `{config, revision}`，revision 过期 → 409） */
  savePromptRules: (body: { config: unknown; revision: string }): Promise<ApiResponse<Record<string, unknown>>> =>
    request<ApiResponse<Record<string, unknown>>>('PUT', `${API_BASE}/prompt/rules`, body),
  /** 规则命中预览（POST /api/prompt/rules/preview `{config, sample}`） */
  previewPromptRules: (body: { config: unknown; sample: { provider: string; client: string; model: string } }): Promise<ApiResponse<Record<string, unknown>>> =>
    request<ApiResponse<Record<string, unknown>>>('POST', `${API_BASE}/prompt/rules/preview`, body),

  /**
   * 系统信息（GET /api/system-info；对照 Agent2API 同名端点）。
   * `hideUsername` = 后端把主目录前缀替换成 `~`（复制/截图分享用）。
   */
  getSystemInfo: (hideUsername = false): Promise<ApiResponse<SystemInfo>> =>
    request<ApiResponse<SystemInfo>>(
      'GET',
      `${API_BASE}/system-info${hideUsername ? '?hideUsername=1' : ''}`,
    ),
};
