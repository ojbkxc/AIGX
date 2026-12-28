/**
 * 域端点（design 1.4：从 `api/index.ts` 的 `api` 对象按域搬出，纯搬移）。
 *
 * 方法原样保留，由 `index.ts` 展开合并进同一个 `api` 对象 —— 调用方仍写
 * `api.<method>()`，导入路径不变。
 */

import type {
  ApiResponse,
  ApiList,
  MessageResult,
  TokenItem,
  TokenKeyResult,
  PriceEntry,
  GroupItem,
  RedemptionItem,
  AlertRule,
  AlertEvent,
  NotifyConfigItem,
  DiagnosticsSummary,
  SubscriptionHoldEvidence,
  DiagnosticsChannelProbes,
  DiagnosticsBreakers,
  RateLimitConfigItem,
  InflightRequestItem,
  PlaygroundChatRequest,
  PlaygroundChatResult,
  GatewayPromptItem,
  SanitizeHeadersItem,
  PurgeData,
  PurgeCoverageData,
  PurgeFallbackSuggestion,
  PurgePreviewResult,
  PurgeSettings,
  PurgeSkillSkeleton,
  PurgeSkillWriteResult,
  PurgeStats,
  PurgePresetApplyResult,
  PurgePresetApplyTarget,
  PurgePresetDetail,
  PurgePresetList,
  PurgeSkillImportResult,
  StorageOverviewItem,
  BackupImportResult,
} from '@/types';
import type {
  CompactRoutesConfig,
  CompactRoutesView,
  RoutingFlowDetails,
  RoutingFlowModels,
  RoutingFlowQuery,
  RoutingFlowSnapshot,
  RoutingReplaysList,
  RoutingReplaysQuery,
  RoutingTraceList,
  RoutingTraceQuery,
  RoutingTraceRow,
  RoutingWorkspaceView,
  TitleRoutesConfig,
  TitleRoutesView,
  VisionCompatView,
  VisionSettingsConfig,
} from '@/types/routing-workspace';
import { handleUnauthorized } from '../auth-session';
import { API_BASE, authHeaders, buildQuery, request } from '../client';
import { testChannelChatStream } from '../stream';

/** Backend caps `?model=` at 256 UTF-8 bytes; bound before sending instead of
 * turning a pasted/overlong value into a 400. */
function boundRoutingModel(raw?: string): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const encoder = new TextEncoder();
  if (encoder.encode(trimmed).length <= 256) return trimmed;
  let out = '';
  let bytes = 0;
  for (const ch of Array.from(trimmed)) {
    const size = encoder.encode(ch).length;
    if (bytes + size > 256) break;
    out += ch;
    bytes += size;
  }
  return out || undefined;
}

const workspaceInflight = new Map<string, Promise<ApiResponse<RoutingWorkspaceView>>>();

export const endpoints = {
  // ── 路由工作台（be-routing）：workspace 覆盖对比 / flow 请求流向 / trace 跟踪 ──
  // 契约形状见 types/routing-workspace.ts；端点未就绪时 404，调用方按空态降级。
  // 在途请求去重（A2A v3.7.5 routing-types.ts bridge() 同口径）：同一 model 的并发拉取共享
  // 同一个在途 Promise，落定后立即清除（不缓存已完成结果，后续刷新仍拿最新快照）。
  getRoutingWorkspace: (model?: string): Promise<ApiResponse<RoutingWorkspaceView>> => {
    const bounded = boundRoutingModel(model);
    const key = bounded ?? '';
    const existing = workspaceInflight.get(key);
    if (existing) return existing;
    const pending = request<ApiResponse<RoutingWorkspaceView>>(
      'GET',
      `${API_BASE}/routing/workspace${bounded ? `?model=${encodeURIComponent(bounded)}` : ''}`,
    ).finally(() => {
      if (workspaceInflight.get(key) === pending) workspaceInflight.delete(key);
    });
    workspaceInflight.set(key, pending);
    return pending;
  },
  getRoutingFlow: <D extends RoutingFlowQuery['detail'] = undefined>(
    query: RoutingFlowQuery & { detail?: D },
  ): Promise<ApiResponse<
    D extends 'requests' ? RoutingFlowDetails
      : D extends 'models' ? RoutingFlowModels
        : D extends 'sessions' ? RoutingFlowDetails
          : RoutingFlowSnapshot
  >> =>
    request(
      'GET',
      `${API_BASE}/routing/flow?${buildQuery({ ...query })}`,
    ) as never,
  getRoutingTrace: (query: RoutingTraceQuery): Promise<ApiResponse<RoutingTraceList>> =>
    request<ApiResponse<RoutingTraceList>>('GET', `${API_BASE}/routing/trace?${buildQuery({ ...query })}`),
  /** 可回放请求列表（route_replay 有捕获的终态日志；「最近命中」右栏复用）。 */
  getRoutingReplays: (query: RoutingReplaysQuery): Promise<ApiResponse<RoutingReplaysList>> =>
    request<ApiResponse<RoutingReplaysList>>('GET', `${API_BASE}/routing/replays?${buildQuery({ ...query })}`),
  getRoutingTraceRequest: (id: string, ts?: number): Promise<ApiResponse<RoutingTraceRow>> =>
    request<ApiResponse<RoutingTraceRow>>(
      'GET',
      `${API_BASE}/routing/trace/request?id=${encodeURIComponent(id)}${ts != null ? `&ts=${encodeURIComponent(String(ts))}` : ''}`,
    ),
  // ── 压缩路由（be-special）。canonical 路径对齐 Agent2API v3.5.0-beta.1：
  //    GET/PUT /api/models/compact-routes。PUT body `{ config, revision }`；
  //    修订号不符 → 409（err.status 可辨）。**不做 404 回退**：端点未注册
  //    直接报错可见，避免每次请求多打一次、也避免掩盖接线问题。
  getCompactRoutes: (): Promise<ApiResponse<CompactRoutesView>> =>
    request<ApiResponse<CompactRoutesView>>('GET', `${API_BASE}/models/compact-routes`),
  saveCompactRoutes: (config: CompactRoutesConfig, revision: string): Promise<ApiResponse<CompactRoutesView>> =>
    request<ApiResponse<CompactRoutesView>>('PUT', `${API_BASE}/models/compact-routes`, {
      config,
      revision,
    }),
  // ── 标题路由（be-special）。canonical：GET/PUT /api/models/title-routes ──
  getTitleRoutes: (): Promise<ApiResponse<TitleRoutesView>> =>
    request<ApiResponse<TitleRoutesView>>('GET', `${API_BASE}/models/title-routes`),
  saveTitleRoutes: (config: TitleRoutesConfig, revision: string): Promise<ApiResponse<TitleRoutesView>> =>
    request<ApiResponse<TitleRoutesView>>('PUT', `${API_BASE}/models/title-routes`, {
      config,
      revision,
    }),
  // ── 视觉兼容（be-vision）：GET/PUT /api/vision-compatibility（整块 + revision）──
  getVisionCompatibility: (): Promise<ApiResponse<VisionCompatView>> =>
    request<ApiResponse<VisionCompatView>>('GET', `${API_BASE}/vision-compatibility`),
  saveVisionCompatibility: (
    config: VisionSettingsConfig,
    revision: string,
  ): Promise<ApiResponse<VisionCompatView>> =>
    request<ApiResponse<VisionCompatView>>('PUT', `${API_BASE}/vision-compatibility`, {
      config,
      revision,
    }),
  // ── 客户端识别（对照 Agent2API core/client）：规则 CRUD + 预览 ──
  getClientId: (): Promise<ApiResponse<Record<string, unknown>>> =>
    request<ApiResponse<Record<string, unknown>>>('GET', `${API_BASE}/client-id`),
  createClientRule: (rule: Record<string, unknown>): Promise<ApiResponse<Record<string, unknown>>> =>
    request<ApiResponse<Record<string, unknown>>>('POST', `${API_BASE}/client-id/rules`, rule),
  updateClientRule: (id: string, rule: Record<string, unknown>): Promise<ApiResponse<Record<string, unknown>>> =>
    request<ApiResponse<Record<string, unknown>>>('PUT', `${API_BASE}/client-id/rules/${encodeURIComponent(id)}`, rule),
  deleteClientRule: (id: string): Promise<ApiResponse<Record<string, unknown>>> =>
    request<ApiResponse<Record<string, unknown>>>('DELETE', `${API_BASE}/client-id/rules/${encodeURIComponent(id)}`),
  previewClientId: (sample: { userAgent?: string; headers?: Record<string, string> }): Promise<ApiResponse<Record<string, unknown>>> =>
    request<ApiResponse<Record<string, unknown>>>('POST', `${API_BASE}/client-id/preview`, sample),
  // 系统提示词注入（对照 Agent2API「设置 → 网关 → 系统提示词」；热生效）
  getGatewayPrompt: (): Promise<ApiResponse<GatewayPromptItem>> =>
    request<ApiResponse<GatewayPromptItem>>('GET', `${API_BASE}/gateway/prompt`),
  saveGatewayPrompt: (data: Record<string, unknown>): Promise<ApiResponse<GatewayPromptItem>> =>
    request<ApiResponse<GatewayPromptItem>>('PUT', `${API_BASE}/gateway/prompt`, data),
  // 额外脱敏请求头名单（对照 Agent2API「设置 → 网关 → 指纹脱敏」；热生效）
  getSanitize: (): Promise<ApiResponse<SanitizeHeadersItem>> =>
    request<ApiResponse<SanitizeHeadersItem>>('GET', `${API_BASE}/sanitize`),
  saveSanitize: (data: Record<string, unknown>): Promise<ApiResponse<SanitizeHeadersItem>> =>
    request<ApiResponse<SanitizeHeadersItem>>('PUT', `${API_BASE}/sanitize`, data),
  // 破甲控制台（请求治理总控：归一化/改写/降档/异源/技能注入；热生效）
  // 破甲控制台读取（`skills: 'fresh'` 跳过技能扫描的 30 秒缓存，
  // `models: 'fresh'` 跳过模型管理视图缓存——改了渠道/定价后重算推荐用）
  getPurge: (params?: { skills?: 'fresh'; models?: 'fresh' }, signal?: AbortSignal): Promise<ApiResponse<PurgeData>> => {
    const search = new URLSearchParams();
    if (params?.skills) search.set('skills', params.skills);
    if (params?.models) search.set('models', params.models);
    const qs = search.toString();
    return request<ApiResponse<PurgeData>>('GET', `${API_BASE}/purge${qs ? `?${qs}` : ''}`, null, { signal });
  },
  savePurge: (data: PurgeSettings): Promise<ApiResponse<PurgeData>> =>
    request<ApiResponse<PurgeData>>('PUT', `${API_BASE}/purge`, data),
  // 模型套甲总览：哪些模型套了甲、怎么套上的（控制台顶部面板用；`models: 'fresh'` 跳过视图缓存）
  getPurgeCoverage: (params?: { models?: 'fresh' }): Promise<ApiResponse<PurgeCoverageData>> => {
    const search = new URLSearchParams();
    if (params?.models) search.set('models', params.models);
    const qs = search.toString();
    return request<ApiResponse<PurgeCoverageData>>(
      'GET',
      `${API_BASE}/purge/models/coverage${qs ? `?${qs}` : ''}`,
    );
  },
  // 破甲改写试跑（dry-run：不写统计、不落库）
  // 两种请求形态（后端按 messages 优先分派）：
  // - messages：文本消息路径（旧行为，逐字节不变）；
  // - prompt：图片单字符串 prompt（按 /v1/images/* 同一治理链预演，可带 provider）。
  previewPurge: (payload: {
    settings?: PurgeSettings;
    messages?: Array<{ role: string; content: string }>;
    /** 图片 prompt（与 messages 二选一；同时给时后端走 messages） */
    prompt?: string;
    /** 可选：给了就一并预演「按模型自动套用」的预设前插（与数据面同链） */
    model?: string;
    /** 可选（仅 prompt 形态有意义）：按提供商预演（pinned 等口径可能用到） */
    provider?: string;
  }): Promise<ApiResponse<PurgePreviewResult>> =>
    request<ApiResponse<PurgePreviewResult>>('POST', `${API_BASE}/purge/preview`, payload),
  // 清零破甲统计（把此刻作为新的观察基线；只清计数，不动配置）
  resetPurgeStats: (): Promise<ApiResponse<{ stats: PurgeStats }>> =>
    request<ApiResponse<{ stats: PurgeStats }>>('POST', `${API_BASE}/purge/stats/reset`),
  // 破甲出厂默认配置（重置动作用；只读，不写库）
  getPurgeDefaults: (): Promise<ApiResponse<{ settings: PurgeSettings }>> =>
    request<ApiResponse<{ settings: PurgeSettings }>>('GET', `${API_BASE}/purge/defaults`),
  // 破甲预设库（内置 prompt 集合：检索 / 详情 / 应用）
  listPurgePresets: (params?: {
    q?: string;
    vendor?: string;
    /** 默认模型：后端据此给每条附 `model_match`，不筛选、不重排。空白不发送。 */
    model?: string;
    /** 跳过前 N 条（「加载更多」用；缺省 0 = 第一页） */
    offset?: number;
    limit?: number;
  }): Promise<ApiResponse<PurgePresetList>> => {
    const search = new URLSearchParams();
    if (params?.q) search.set('q', params.q);
    if (params?.vendor) search.set('vendor', params.vendor);
    if (params?.model) search.set('model', params.model);
    if (params?.offset) search.set('offset', String(params.offset));
    if (params?.limit) search.set('limit', String(params.limit));
    const qs = search.toString();
    return request<ApiResponse<PurgePresetList>>(
      'GET',
      `${API_BASE}/purge/presets${qs ? `?${qs}` : ''}`,
    );
  },
  getPurgePreset: (id: string): Promise<ApiResponse<PurgePresetDetail>> =>
    request<ApiResponse<PurgePresetDetail>>(
      'GET',
      `${API_BASE}/purge/presets/${encodeURIComponent(id)}`,
    ),
  applyPurgePreset: (
    id: string,
    target: PurgePresetApplyTarget,
    activate = false,
  ): Promise<ApiResponse<PurgePresetApplyResult>> =>
    request<ApiResponse<PurgePresetApplyResult>>(
      'POST',
      `${API_BASE}/purge/presets/${encodeURIComponent(id)}/apply`,
      { target, activate },
    ),
  // 破甲技能包导入（multipart 上传 ZIP/TAR/TGZ，后端安全解压到技能目录）
  importPurgeSkills: (
    file: File,
    opts: { name?: string; overwrite?: boolean } = {},
  ): Promise<ApiResponse<PurgeSkillImportResult>> => {
    const form = new FormData();
    form.append('file', file, file.name);
    if (opts.name && opts.name.trim()) form.append('name', opts.name.trim());
    if (opts.overwrite) form.append('overwrite', 'true');
    return request<ApiResponse<PurgeSkillImportResult>>(
      'POST',
      `${API_BASE}/purge/skills/import`,
      form,
    );
  },
  // 破甲技能骨架（**格式即后端解析器契约**：`name` / `description` / `keywords`
  // 三项与 `src/purge/skill_doc.rs` 的模板逐字对齐；只生成文本，不写盘）
  getPurgeSkillSkeleton: (params: {
    name: string;
    description?: string;
    keywords?: string;
    body?: string;
  }): Promise<ApiResponse<PurgeSkillSkeleton>> => {
    const search = new URLSearchParams();
    search.set('name', params.name);
    if (params.description) search.set('description', params.description);
    if (params.keywords) search.set('keywords', params.keywords);
    if (params.body) search.set('body', params.body);
    return request<ApiResponse<PurgeSkillSkeleton>>(
      'GET',
      `${API_BASE}/purge/skills/skeleton?${search.toString()}`,
    );
  },
  // 破甲纯文本技能写入（新建 / 粘贴正文 / 上传单个 .md；后端用解析器回读校验后落盘）
  writePurgeSkill: (data: {
    content: string;
    dir?: string;
    overwrite?: boolean;
  }): Promise<ApiResponse<PurgeSkillWriteResult>> =>
    request<ApiResponse<PurgeSkillWriteResult>>('POST', `${API_BASE}/purge/skills`, data),
  // 异源候选推荐（`models: 'fresh'` 跳过视图缓存；`model` 覆盖主模型）
  suggestPurgeFallback: (params?: {
    limit?: number;
    models?: 'fresh';
    model?: string;
  }): Promise<ApiResponse<PurgeFallbackSuggestion> & { main_model?: string }> => {
    const search = new URLSearchParams();
    if (params?.limit) search.set('limit', String(params.limit));
    if (params?.models) search.set('models', params.models);
    if (params?.model) search.set('model', params.model);
    const qs = search.toString();
    return request<ApiResponse<PurgeFallbackSuggestion> & { main_model?: string }>(
      'GET',
      `${API_BASE}/purge/fallback/suggest${qs ? `?${qs}` : ''}`,
    );
  },
  // 数据管理（对照 Agent2API「设置 → 数据」：存储概览 + 加密备份/恢复）
  getStorageOverview: (): Promise<ApiResponse<StorageOverviewItem>> =>
    request<ApiResponse<StorageOverviewItem>>('GET', `${API_BASE}/storage`),
  /** 生成口令加密备份包（服务端写 backups/ 文件）。口令只经请求体，不落盘不进日志 */
  exportEncryptedBackup: (
    password: string,
    includeLogs: boolean,
  ): Promise<ApiResponse<{ file: string; records: number; bytes: number }>> =>
    request<ApiResponse<{ file: string; records: number; bytes: number }>>(
      'POST',
      `${API_BASE}/backup/export-encrypted`,
      { password, include_logs: includeLogs },
    ),
  /** 下载加密备份包（GET /api/backup/download?file=export-….aigxbak）→ blob */
  downloadBackup: async (file: string): Promise<Blob> => {
    const res = await fetch(
      `${API_BASE}/backup/download?file=${encodeURIComponent(file)}`,
      { headers: authHeaders() },
    );
    if (res.status === 401) {
      handleUnauthorized();
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      let msg = text;
      try {
        const parsed = JSON.parse(text) as { error?: string; message?: string };
        msg = parsed.error || parsed.message || text;
      } catch {
        // 非 JSON 错误体，直接抛原文
      }
      throw new Error(msg || `下载失败 (HTTP ${res.status})`);
    }
    return res.blob();
  },
  /** 导入加密备份（multipart：file + password）；后端解密全量校验先行再写回 */
  importEncryptedBackup: async (
    file: File,
    password: string,
  ): Promise<ApiResponse<BackupImportResult>> => {
    const form = new FormData();
    form.append('file', file);
    form.append('password', password);
    const res = await fetch(`${API_BASE}/backup/import-encrypted`, {
      method: 'POST',
      headers: authHeaders(),
      body: form,
    });
    if (res.status === 401) {
      handleUnauthorized();
    }
    const j = (await res.json().catch(() => null)) as
      | {
          success?: boolean;
          data?: BackupImportResult;
          error?: string;
          message?: string;
        }
      | null;
    if (!res.ok || !j?.success) {
      throw new Error(j?.error || j?.message || `导入失败 (HTTP ${res.status})`);
    }
    return { success: true, data: j.data };
  },
  importBackup: (doc: Record<string, unknown>): Promise<ApiResponse<BackupImportResult>> =>
    request<ApiResponse<BackupImportResult>>('POST', `${API_BASE}/backup/import`, doc),
  // 渠道对话调试：流式（text/event-stream）返回 { stream: [{ content }] }，
  // 非流式返回后端 JSON。与 Playground 页共用 SSE 解析模式。
  testChannelChat: async (data: PlaygroundChatRequest): Promise<PlaygroundChatResult> => {
    // 非流式走原路径；流式转发给 testChannelChatStream（真·增量渲染）
    if (data.stream) {
      let acc = '';
      await testChannelChatStream(data, (d) => {
        if (!d.isEnd && d.kind !== 'reasoning') acc += d.content;
      });
      return acc ? { stream: [{ content: acc }] } : { stream: [] };
    }
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...authHeaders(),
    };
    const res = await fetch(`${API_BASE}/channels/chat_test`, {
      method: 'POST',
      headers,
      body: JSON.stringify(data),
    });
    if (res.status === 401) {
      // 401 处理单点收敛（原内联块缺 role 键，现与 client.ts 完全对齐：
      // 清 5 键 + 跳登录页，见 handleUnauthorized）。
      handleUnauthorized();
    }
    const contentType = res.headers.get('Content-Type') || '';
    if (contentType.includes('text/event-stream')) {
      // 流式：把 SSE 逐条解析为 { content } 增量数组
      const text = await res.text();
      const chunks: { content: string }[] = [];
      let buf = '';
      const pushBuf = () => {
        // 单帧可能含多条 data: 行（ANSI 续行协议），把每条 data: 行独立解析
        const lines = buf
          .split('\n')
          .map((l) => l.trim())
          .filter((l) => l.startsWith('data:') && l.length > 5)
          .map((l) => l.slice(5).trim())
          .filter((l) => l.length > 0);
        for (const data of lines) {
          if (data === '[DONE]') continue;
          try {
            const parsed: Record<string, unknown> = JSON.parse(data) as Record<string, unknown>;
            const choices = parsed.choices as Array<{ delta?: { content?: string; text?: string; reasoning_content?: string; reasoning?: string } }> | undefined;
            const firstDelta = choices && choices[0] && choices[0].delta;
            const delta = parsed.delta as { text?: string } | undefined;
            const contentBlocks = parsed.content as Array<{ text?: string }> | undefined;
            const content =
              (firstDelta &&
                (firstDelta.content || firstDelta.text || firstDelta.reasoning_content || firstDelta.reasoning)) ||
              (delta && delta.text) ||
              (contentBlocks && contentBlocks[0] && contentBlocks[0].text) ||
              '';
            if (content) chunks.push({ content });
          } catch {
            // 忽略非 JSON 帧
          }
        }
        buf = '';
      };
      for (const line of text.split('\n')) {
        if (line.trim() === '') {
          pushBuf();
        } else {
          buf += line + '\n';
        }
      }
      pushBuf();
      return { stream: chunks };
    }
    // 非流式：解析 JSON，错误时抛出后端错误信息
    const text = await res.text();
    let parsed: unknown = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        // ignore
      }
    }
    if (!res.ok) {
      const errMsg: unknown =
        (parsed && typeof parsed === 'object' && (((parsed as Record<string, unknown>).error as string) || ((parsed as Record<string, unknown>).message as string))) ||
        text ||
        `Request failed with status ${res.status}`;
      throw new Error(typeof errMsg === 'string' ? errMsg : String(errMsg));
    }
    return parsed as PlaygroundChatResult;
  },

  // 令牌管理（all=true 仅管理员生效：默认所有人只看自己的，管理员显式请求查看全系统）
  listTokens: (all = false): Promise<ApiList<TokenItem>> =>
    request<ApiList<TokenItem>>('GET', `${API_BASE}/tokens${all ? '?all=1' : ''}`),
  addToken: (data: Record<string, unknown>): Promise<ApiResponse<TokenItem>> =>
    request<ApiResponse<TokenItem>>('POST', `${API_BASE}/tokens`, data),
  updateToken: (id: string | number, data: Record<string, unknown>): Promise<ApiResponse<TokenItem>> =>
    request<ApiResponse<TokenItem>>('PUT', `${API_BASE}/tokens/${id}`, data),
  deleteToken: (id: string | number): Promise<ApiResponse<MessageResult>> =>
    request<ApiResponse<MessageResult>>('DELETE', `${API_BASE}/tokens/${id}`),
  // 按需取回明文密钥：登录用户可随时查看/复制自己的令牌（对齐 new-api）
  getTokenKey: (id: string | number): Promise<ApiResponse<TokenKeyResult>> =>
    request<ApiResponse<TokenKeyResult>>('GET', `${API_BASE}/tokens/${encodeURIComponent(String(id))}/key`, null, { cache: 'no-store' }),
  resetTokenUsed: (id: string | number): Promise<ApiResponse<MessageResult>> =>
    request<ApiResponse<MessageResult>>('POST', `${API_BASE}/tokens/${id}/reset_used`),
  // 重置用量限额独立台账（对齐 Agent2API v3.6.1 POST /api/keys/{id}/reset-usage）：
  // 只清「每日/每周/每月/累计」已用量，不动额度 used_quota。
  resetTokenUsage: (id: string | number): Promise<ApiResponse<TokenItem>> =>
    request<ApiResponse<TokenItem>>('POST', `${API_BASE}/tokens/${id}/reset_usage`),
  rotateToken: (id: string | number): Promise<ApiResponse<TokenKeyResult>> =>
    request<ApiResponse<TokenKeyResult>>('POST', `${API_BASE}/tokens/${id}/rotate`),
  // 克隆令牌（对齐 A2A v3.7.4 POST /api/keys/{id}/clone：继承全部配置、新 id 新密钥）
  cloneToken: (id: string | number): Promise<ApiResponse<TokenItem>> =>
    request<ApiResponse<TokenItem>>('POST', `${API_BASE}/tokens/${id}/clone`),

  // 模型定价目录
  upsertPrice: (data: Record<string, unknown>): Promise<ApiResponse<PriceEntry>> =>
    request<ApiResponse<PriceEntry>>('POST', `${API_BASE}/prices`, data),
  deletePrice: (model: string): Promise<ApiResponse<MessageResult>> =>
    request<ApiResponse<MessageResult>>('DELETE', `${API_BASE}/prices/${encodeURIComponent(model)}`),

  // 倍率配置
  getRatios: (): Promise<ApiResponse<Record<string, unknown>>> =>
    request<ApiResponse<Record<string, unknown>>>('GET', `${API_BASE}/ratios`),
  updateRatios: (data: Record<string, unknown>): Promise<ApiResponse<Record<string, unknown>>> =>
    request<ApiResponse<Record<string, unknown>>>('PUT', `${API_BASE}/ratios`, data),

  patchRatios: (data: {
    model_ratio?: Record<string, { expected: number | null; value: number | null }>;
    group_ratio?: Record<string, { expected: number | null; value: number | null }>;
  }) => request<ApiResponse<{
    model_ratio: Record<string, number>;
    group_ratio: Record<string, number>;
  }>>('PATCH', `${API_BASE}/ratios`, data),

  // 用户分组管理
  createGroup: (data: Record<string, unknown>): Promise<ApiResponse<GroupItem>> =>
    request<ApiResponse<GroupItem>>('POST', `${API_BASE}/groups`, data),
  updateGroup: (name: string, data: Record<string, unknown>): Promise<ApiResponse<GroupItem>> =>
    request<ApiResponse<GroupItem>>('PUT', `${API_BASE}/groups/${encodeURIComponent(name)}`, data),
  deleteGroup: (name: string): Promise<ApiResponse<MessageResult>> =>
    request<ApiResponse<MessageResult>>('DELETE', `${API_BASE}/groups/${encodeURIComponent(name)}`),

  // 日志与审计
  listRequestLogs: (params: Record<string, string | number> = {}, signal?: AbortSignal): Promise<ApiList<Record<string, unknown>>> =>
    request<ApiList<Record<string, unknown>>>('GET', `${API_BASE}/logs/requests?${buildQuery(params)}`, null, { signal }),
  getGatewayVerification: (params: { key_id: string; model: string; request_id?: string }, signal?: AbortSignal) =>
    request<ApiResponse<{ id: string; request_id?: string | null; status_code: number; latency_ms: number; verified: boolean } | null>>(
      'GET', `${API_BASE}/logs/gateway-verification?${buildQuery(params)}`, null, { signal },
    ),
  getExactRequestLog: (id: string, signal?: AbortSignal): Promise<ApiResponse<Record<string, unknown>>> =>
    request<ApiResponse<Record<string, unknown>>>('GET', `${API_BASE}/logs/requests/exact?${buildQuery({ request: id })}`, null, { signal }),
  /** 在途请求（管理员）：正在跑、尚未落日志的请求 */
  listInflightRequests: (signal?: AbortSignal): Promise<ApiList<InflightRequestItem>> =>
    request<ApiList<InflightRequestItem>>('GET', `${API_BASE}/logs/inflight`, null, { signal }),
  /** 终止一条在途请求 */
  terminateInflightRequest: (id: string): Promise<ApiResponse<null>> =>
    request<ApiResponse<null>>('POST', `${API_BASE}/logs/inflight/${encodeURIComponent(id)}/terminate`),
  /** 清空前的预览：会删多少条、时间范围 */
  clearPreview: (days = 0): Promise<ApiResponse<{
    days: number;
    total_all: number;
    would_remove: number;
    oldest?: number | null;
    newest?: number | null;
  }>> =>
    request('GET', `${API_BASE}/logs/requests/clear-preview?days=${days}`),
  listAuditLogs: (params: Record<string, string | number> = {}, signal?: AbortSignal): Promise<ApiList<Record<string, unknown>>> =>
    request<ApiList<Record<string, unknown>>>('GET', `${API_BASE}/logs/audits?${buildQuery(params)}`, null, { signal }),
  deleteRequestLogs: (ids: (string | number)[]): Promise<ApiResponse<{ removed?: number }>> =>
    request<ApiResponse<{ removed?: number }>>('DELETE', `${API_BASE}/logs/requests`, { ids }),
  clearRequestLogs: (): Promise<ApiResponse<{ removed?: number }>> =>
    request<ApiResponse<{ removed?: number }>>('DELETE', `${API_BASE}/logs/requests/clear`),
  deleteAuditLogs: (ids: (string | number)[]): Promise<ApiResponse<{ removed?: number }>> =>
    request<ApiResponse<{ removed?: number }>>('DELETE', `${API_BASE}/logs/audits`, { ids }),
  clearAuditLogs: (): Promise<ApiResponse<{ removed?: number }>> =>
    request<ApiResponse<{ removed?: number }>>('DELETE', `${API_BASE}/logs/audits/clear`),
  getLogRetention: (): Promise<ApiResponse<{ max_age_days?: number; max_capacity?: number; audit_max_age_days?: number; daily_max_age_days?: number }>> =>
    request<ApiResponse<{ max_age_days?: number; max_capacity?: number; audit_max_age_days?: number; daily_max_age_days?: number }>>('GET', `${API_BASE}/logs/retention`),
  updateLogRetention: (data: { max_age_days?: number; max_capacity?: number; audit_max_age_days?: number; daily_max_age_days?: number }): Promise<ApiResponse<{ daily_pruned?: number } | null>> =>
    request<ApiResponse<{ daily_pruned?: number } | null>>('PUT', `${API_BASE}/logs/retention`, data),
  cleanupLogs: (): Promise<ApiResponse<{ removed?: number; requests?: number; audits?: number }>> =>
    request<ApiResponse<{ removed?: number; requests?: number; audits?: number }>>('POST', `${API_BASE}/logs/cleanup`, {}),

  // 运行日志（环形缓冲；A2A 运行日志页对应物）
  /** 运行日志快照（since_id 未读水位 + level/category 过滤 + limit 截断） */
  listRuntimeLogs: (params: { since_id?: number; level?: string; category?: string; limit?: number } = {}, signal?: AbortSignal): Promise<ApiResponse<{
    entries: Array<{
      id: number;
      ts: number;
      level: string;
      category: string;
      message: string;
      data?: Record<string, unknown> | null;
    }>;
    maxEntries: number;
    latestId: number;
  }>> =>
    request('GET', `${API_BASE}/logs/runtime?${buildQuery(params)}`, null, { signal }),
  /** 按当前筛选清空运行日志环形缓冲（无筛选须显式传 all=1，与后端护栏一致） */
  clearRuntimeLogs: (params: { view?: string; level?: string; category?: string; keyword?: string; until_id?: number; all?: string } = {}): Promise<ApiResponse<{ removed?: number }>> => {
    const qs = buildQuery(params);
    return request<ApiResponse<{ removed?: number }>>('POST', `${API_BASE}/logs/runtime/clear${qs ? `?${qs}` : ''}`);
  },

  // 兑换码
  batchRedemptions: (data: Record<string, unknown>): Promise<ApiResponse<{ count?: number; data?: RedemptionItem[] }>> =>
    request<ApiResponse<{ count?: number; data?: RedemptionItem[] }>>('POST', `${API_BASE}/redemptions/batch`, data),
  deleteRedemption: (id: string | number): Promise<ApiResponse<MessageResult>> =>
    request<ApiResponse<MessageResult>>('DELETE', `${API_BASE}/redemptions/${id}`),
  redeem: (code: string): Promise<ApiResponse<Record<string, unknown>>> =>
    request<ApiResponse<Record<string, unknown>>>('POST', `${API_BASE}/redemptions/redeem`, { code }),

  // 限流配置
  getRateLimitConfig: (): Promise<ApiResponse<RateLimitConfigItem>> =>
    request<ApiResponse<RateLimitConfigItem>>('GET', `${API_BASE}/ratelimit/config`),
  updateRateLimitConfig: (data: Record<string, unknown>): Promise<ApiResponse<RateLimitConfigItem>> =>
    request<ApiResponse<RateLimitConfigItem>>('PUT', `${API_BASE}/ratelimit/config`, data),

  // 通知系统（Telegram + SMTP + Slack + Webhook）
  getNotifyConfig: (): Promise<ApiResponse<NotifyConfigItem>> =>
    request<ApiResponse<NotifyConfigItem>>('GET', `${API_BASE}/notify/config`),
  updateNotifyConfig: (data: Record<string, unknown>): Promise<ApiResponse<NotifyConfigItem>> =>
    request<ApiResponse<NotifyConfigItem>>('PUT', `${API_BASE}/notify/config`, data),
  testTelegram: (): Promise<ApiResponse<Record<string, unknown>>> =>
    request<ApiResponse<Record<string, unknown>>>('POST', `${API_BASE}/notify/test-telegram`),
  testEmail: (to: string): Promise<ApiResponse<Record<string, unknown>>> =>
    request<ApiResponse<Record<string, unknown>>>('POST', `${API_BASE}/notify/test-email`, { to }),
  testSlack: (): Promise<ApiResponse<Record<string, unknown>>> =>
    request<ApiResponse<Record<string, unknown>>>('POST', `${API_BASE}/notify/test-slack`),
  testWebhook: (message: string): Promise<ApiResponse<Record<string, unknown>>> =>
    request<ApiResponse<Record<string, unknown>>>('POST', `${API_BASE}/notify/test-webhook`, { message }),

  // 告警规则
  getAlertRules: (): Promise<ApiList<AlertRule>> =>
    request<ApiList<AlertRule>>('GET', `${API_BASE}/alerts/rules`),
  updateAlertRules: (rules: AlertRule[]): Promise<ApiResponse<Record<string, unknown>>> =>
    request<ApiResponse<Record<string, unknown>>>('PUT', `${API_BASE}/alerts/rules`, { rules }),
  getActiveAlerts: (): Promise<ApiList<AlertEvent>> =>
    request<ApiList<AlertEvent>>('GET', `${API_BASE}/alerts/active`),
  /** 标记活跃告警已处理（移入历史） */
  dismissAlert: (id: string | number): Promise<ApiResponse<{ resolved: string; message: string }>> =>
    request<ApiResponse<{ resolved: string; message: string }>>('POST', `${API_BASE}/alerts/resolve`, { id }),
  getAlertHistory: (limit = 100): Promise<ApiList<AlertEvent>> =>
    request<ApiList<AlertEvent>>('GET', `${API_BASE}/alerts/history?limit=${limit}`),
  testAlert: (kind: string, value: unknown): Promise<ApiResponse<Record<string, unknown>>> =>
    request<ApiResponse<Record<string, unknown>>>('POST', `${API_BASE}/alerts/test`, { kind, value }),

  // 诊断（管理员）：系统体检摘要 / 渠道批量测活 / 熔断器快照
  getDiagnosticsSummary: (): Promise<ApiResponse<DiagnosticsSummary>> =>
    request<ApiResponse<DiagnosticsSummary>>('GET', `${API_BASE}/diagnostics/summary`),
  getSubscriptionHoldEvidence: (id: string, signal?: AbortSignal): Promise<ApiResponse<{ evidence: SubscriptionHoldEvidence }>> =>
    request<ApiResponse<{ evidence: SubscriptionHoldEvidence }>>(
      'GET', `${API_BASE}/diagnostics/subscription-hold-evidence/${encodeURIComponent(id)}`, null, { signal, cache: 'no-store' },
    ),
  getDiagnosticsChannels: (): Promise<ApiResponse<DiagnosticsChannelProbes>> =>
    request<ApiResponse<DiagnosticsChannelProbes>>('GET', `${API_BASE}/diagnostics/channels`),
  getDiagnosticsBreakers: (): Promise<ApiResponse<DiagnosticsBreakers>> =>
    request<ApiResponse<DiagnosticsBreakers>>('GET', `${API_BASE}/diagnostics/breakers`),
};
