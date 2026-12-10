// OAuth 登录配置端点 + 界面所需的纯计算（GitHub / Google / LinuxDO）。
//
// 后端契约（源码为准，勿凭记忆改）：
// - `GET /api/oauth/config`  → `src/api/admin/settings.rs:943` handle_get_oauth_config
// - `PUT /api/oauth/config`  → `src/api/admin/settings.rs:980` handle_update_oauth_config
// - `GET /api/auth/oauth/providers` → 公开只读可用性（2026-12-10 新增，匿名可读）
// - `verify_admin`：非管理员 403（`src/api/admin/common.rs:216-233` 的 update_admin_config
//   与 verify_admin 同口径）——所以配置面板只对管理员可用，登录页只能读公开可用性端点。
//
// 回调路由（`src/main.rs:1878-1939`）**两套都有效，指向同一个 handler**：
// - 长：`{站点}/api/auth/{provider}/callback`
// - 短：`{站点}/oauth/{provider}`（v1.0.123 新增）
// 登录发起入口只有一个：`{站点}/api/auth/{provider}`（`Login.tsx` 即跳这里）。
//
// 2026-12-10 后端契约要点（fixer-oauth-backend 定稿）：
// - 三家 `ready()` 统一要求 client_id + client_secret + redirect_uri（trim 后非空）；
// - authorize 入口未配置 → 302 `/login#oauth_error=not_configured`（不再甩裸 JSON）；
// - authorize URL 全部改为逐参数百分号编码（空格 → %20），Google 空 scope 回落
//   `openid email profile`；`GET /api/oauth/config` 的 google 对象新增运行时 `scope`。
//
// 本文件里的纯函数（`buildOauthUpdate` / `readiness` / `authorizeUrlPreview` /
// `normalizeOauthAvailability` …）与渲染组件分开，便于单测钉住这些「界面写错就会
// 毁掉 secret / 误导回调地址」的判据。
import { API_BASE, request } from '../client';
import type { ApiResponse } from '@/types';
import type {
  OauthAvailabilityMap,
  OauthCallbackShape,
  OauthConfig,
  OauthConfigUpdate,
  OauthProviderConfig,
  OauthProviderKey,
  OauthProviderUpdate,
  OauthProvidersAvailability,
} from '@/types/oauth';

export const endpoints = {
  /** 读三家 OAuth 配置（Admin；secret 为掩码，`...` = 已配置） */
  getOauthConfig: (): Promise<ApiResponse<OauthConfig>> =>
    request<ApiResponse<OauthConfig>>('GET', `${API_BASE}/oauth/config`),
  /** 写三家 OAuth 配置（Admin；省略字段 = 保持原值；`client_secret: ""` = 清空） */
  updateOauthConfig: (body: OauthConfigUpdate): Promise<ApiResponse<OauthConfig>> =>
    request<ApiResponse<OauthConfig>>('PUT', `${API_BASE}/oauth/config`, body),
  /**
   * 公开只读可用性（登录页未登录也要能读；不含任何敏感字段）。
   *
   * 契约（2026-12-10 定稿）：`GET /api/auth/oauth/providers` →
   * `{ success:true, data:{ google:{enabled}, github:{enabled}, linuxdo:{enabled} } }`。
   * 解析统一走 `normalizeOauthAvailability`（容忍 data 缺省、ready 别名、数组形态）；
   * 后端若再改形状，只改 normalize 一处，调用方不动。
   */
  getOAuthProviders: (): Promise<ApiResponse<OauthProvidersAvailability>> =>
    request<ApiResponse<OauthProvidersAvailability>>(
      'GET',
      `${API_BASE}/auth/oauth/providers`,
      null,
      { skipAuthRedirect: true },
    ),
};

/** provider 的展示元数据 */
export interface OauthProviderMeta {
  key: OauthProviderKey;
  label: string;
  /** 到该平台创建 / 管理 OAuth App 的直达链接 */
  consoleUrl: string;
  /** 平台侧「回调地址」字段的官方叫法（各平台文案不同，写错就填错框） */
  callbackFieldName: string;
  /** 控制台里创建应用的大致路径提示 */
  consoleHint: string;
}

export const OAUTH_PROVIDERS: OauthProviderMeta[] = [
  {
    key: 'github',
    label: 'GitHub',
    consoleUrl: 'https://github.com/settings/developers',
    callbackFieldName: 'Authorization callback URL',
    consoleHint: 'OAuth Apps → New OAuth App（或点已有 App 的 Settings）',
  },
  {
    key: 'google',
    label: 'Google',
    consoleUrl: 'https://console.cloud.google.com/apis/credentials',
    callbackFieldName: 'Authorized redirect URIs',
    consoleHint: '凭据 → 创建凭据 → OAuth 客户端 ID（Web 应用）',
  },
  {
    key: 'linuxdo',
    label: 'LinuxDO',
    // 后端 OAuth 端点全部在 connect.linux.do（`src/oauth/linuxdo.rs:59/93`），
    // 应用创建入口同域；本仓没有更细的控制台路径可引用，故只给到域根。
    consoleUrl: 'https://connect.linux.do',
    callbackFieldName: '回调地址 / Redirect URI',
    consoleHint: 'Connect 开放平台 → 应用管理 → 创建应用',
  },
];

export function providerMeta(key: OauthProviderKey): OauthProviderMeta {
  const found = OAUTH_PROVIDERS.find((p) => p.key === key);
  if (!found) throw new Error(`unknown oauth provider: ${key}`);
  return found;
}

// ── 回调地址：两套形态 ────────────────────────────────────────────────

/** 长回调（历史形态，AIGX 文档与既有部署都登记它） */
export function longCallbackPath(provider: OauthProviderKey): string {
  return `/api/auth/${provider}/callback`;
}

/** 短回调（v1.0.123 别名，同一 handler） */
export function shortCallbackPath(provider: OauthProviderKey): string {
  return `/oauth/${provider}`;
}

/** 去掉尾部斜杠，便于与站点根拼接 */
function trimTrailingSlashes(s: string): string {
  return s.replace(/\/+$/, '');
}

/** `{站点}/api/auth/{provider}/callback` */
export function longCallbackUrl(siteOrigin: string, provider: OauthProviderKey): string {
  return `${trimTrailingSlashes(siteOrigin.trim())}${longCallbackPath(provider)}`;
}

/** `{站点}/oauth/{provider}` */
export function shortCallbackUrl(siteOrigin: string, provider: OauthProviderKey): string {
  return `${trimTrailingSlashes(siteOrigin.trim())}${shortCallbackPath(provider)}`;
}

/**
 * 判定某条已配置的 redirect_uri 属于哪套形态。
 *
 * 只按**路径尾段**认，不管协议/域名：配置里写的是 `https://api.lxseek.com/...`
 * 而控制台在 `https://lxseek.com` 时，用户仍需要看到「你现在配的是长/短回调」，
 * 而不是「不认识」。
 */
export function classifyCallback(redirectUri: string, provider: OauthProviderKey): OauthCallbackShape {
  const raw = redirectUri.trim();
  if (!raw) return 'empty';
  // 去掉 query / fragment 后比较，容忍平台侧多加的参数
  const withoutQuery = raw.split(/[?#]/)[0];
  const normalized = trimTrailingSlashes(withoutQuery);
  if (normalized.endsWith(longCallbackPath(provider))) return 'long';
  if (normalized.endsWith(shortCallbackPath(provider))) return 'short';
  return 'other';
}

/** 形态的展示文案（短形态要标出它是 v1.0.123 新增的别名） */
export const CALLBACK_SHAPE_LABEL: Record<OauthCallbackShape, string> = {
  long: '长回调 /api/auth/<provider>/callback',
  short: '短回调 /oauth/<provider>（v1.0.123 别名）',
  other: '既不是长回调也不是短回调',
  empty: '未填写',
};

/**
 * 从已配置的 redirect_uri 反推站点根。
 *
 * 为什么需要：控制台在 `https://lxseek.com`、API 在 `https://api.lxseek.com` 时，
 * 用 `window.location.origin` 拼出来的候选回调地址是**另一个域**，界面就会把
 * 「当前实际会用」标到一条用户根本没用过的地址上——恰好把本任务要防的事
 * （两边不一致）演示成对的。所以默认站点地址优先取配置里那串的根。
 *
 * 返回 `null` 表示这串不像这两套回调之一（或为空），交给下一个来源。
 */
export function deriveSiteOrigin(
  redirectUri: string,
  provider: OauthProviderKey,
): string | null {
  const raw = redirectUri.trim();
  if (!raw) return null;
  const shape = classifyCallback(raw, provider);
  if (shape !== 'long' && shape !== 'short') return null;
  const path = shape === 'long' ? longCallbackPath(provider) : shortCallbackPath(provider);
  const withoutQuery = trimTrailingSlashes(raw.split(/[?#]/)[0]);
  const idx = withoutQuery.lastIndexOf(path);
  if (idx <= 0) return null;
  return withoutQuery.slice(0, idx);
}

// ── 就绪判据 ─────────────────────────────────────────────────────────

/**
 * 后端 `ready()` 是否要求 redirect_uri。
 *
 * **2026-12-10 起三家统一：都要求 client_id + client_secret + redirect_uri
 * （trim 后非空）**（fixer-oauth-backend 定稿；此前 GitHub / LinuxDO 只看
 * id+secret，配置面板显示「已启用」而登录在平台侧必被拒，审计 P1-3）。
 * 保留函数是为了让判据只有一个出口，避免渲染层再各自判断。
 */
export function readyRequiresRedirectUri(_provider: OauthProviderKey): boolean {
  return true;
}

/** 表单里的可编辑字段 */
export interface OauthDraft {
  client_id: string;
  /** 用户新输入的 secret；空串 = 不修改（后端契约） */
  client_secret: string;
  redirect_uri: string;
}

/** 后端就绪判据 + 前端补的缺项清单 */
export interface OauthReadiness {
  /** 后端口径的 ready（据此显示绿/灰） */
  ready: boolean;
  /** 缺哪些字段（i18n key，人话逐条；渲染处需要 t()） */
  missing: string[];
  /** 不阻止 ready、但会让登录失败或难以排查的告警（i18n key） */
  warnings: string[];
  /** 非告警的诊断提示（i18n key）：已填对形态时提醒「平台侧必须逐字符一致」 */
  notes: string[];
}

export function emptyDraft(config?: OauthProviderConfig): OauthDraft {
  return {
    client_id: config?.client_id ?? '',
    client_secret: '',
    redirect_uri: config?.redirect_uri ?? '',
  };
}

/**
 * 计算某 provider 的就绪状态。
 *
 * 入参是**表单草稿**而不是服务端快照：用户改了 client_id 还没保存时，界面必须跟着变，
 * 否则会出现「显示已就绪、点登录必失败」。
 * `secretConfigured` = 服务端已有 secret（掩码为 `...`）**或** 用户刚输入了新 secret。
 *
 * 返回值里的 missing / warnings / notes 都是 **i18n key**（键即中文原文），
 * 渲染层用 t() 包一层即可三语；`.ts` 文件不在 i18n:check 的扫描范围，键需手工入包。
 */
export function readiness(
  provider: OauthProviderKey,
  draft: OauthDraft,
  secretConfigured: boolean,
): OauthReadiness {
  const missing: string[] = [];
  const warnings: string[] = [];
  const notes: string[] = [];
  const hasId = draft.client_id.trim() !== '';
  const hasSecret = secretConfigured || draft.client_secret.trim() !== '';
  const hasRedirect = draft.redirect_uri.trim() !== '';

  if (!hasId) missing.push('client_id 为空');
  if (!hasSecret) missing.push('client_secret 为空');
  if (!hasRedirect) missing.push('redirect_uri 为空');

  if (hasRedirect) {
    const redirect = draft.redirect_uri.trim();
    if (!/^https?:\/\//i.test(redirect)) {
      warnings.push('redirect_uri 必须带 http:// 或 https:// 前缀，否则平台侧无法匹配');
    }
    const shape = classifyCallback(redirect, provider);
    if (shape === 'other') {
      warnings.push(
        '这个 redirect_uri 既不是 /api/auth/<provider>/callback 也不是 /oauth/<provider>：后端虽然会照着发给平台，但回来时打不到 AIGX 的回调路由',
      );
    }
    if (redirect.endsWith('/')) {
      warnings.push(
        'redirect_uri 以 / 结尾：平台控制台的登记值必须带同样的结尾斜杠，否则逐字符比对不一致',
      );
    }
    if ((shape === 'long' || shape === 'short') && /^https?:\/\//i.test(redirect)) {
      // 形态正确时给一条「去控制台逐字符核对」的正向诊断 —— 这是排查
      // redirect_uri is not associated / redirect_uri_mismatch 最直接的一步。
      notes.push(
        '平台控制台登记的 redirect_uri 必须与这里完全一致（协议、域名、路径、结尾斜杠都算）；不一致时平台会在回跳前直接拒绝（GitHub: redirect_uri is not associated with this application，Google: redirect_uri_mismatch）。',
      );
    }
  }

  const ready = missing.length === 0;
  return { ready, missing, warnings, notes };
}

// ── 保存载荷：省略 = 不改，空串 = 清空 ────────────────────────────────

/**
 * 由「表单草稿 + 服务端基线」构造 PUT 载荷。
 *
 * 三条硬规则（都出自后端 `handle_update_oauth_config`，settings.rs:986-1027）：
 * 1. 省略字段 → 后端保持原值（`if let Some(v)`）；
 * 2. `client_secret` 传掩码 `"..."` → 被 `is_masked_secret` 丢弃（等于不修改）；
 * 3. `client_secret` 传 `""` → **真的清空**（空串不命中掩码守卫）。
 *
 * 所以「留空表示不修改」必须靠**不发送该字段**实现，不能靠发送空串。
 * 这也是 `OauthDraft.client_secret` 默认空串的原因：默认状态下 payload 里没有它。
 */
export function buildOauthUpdate(
  draft: OauthDraft,
  baseline: OauthProviderConfig,
  opts: { clearSecret?: boolean } = {},
): OauthProviderUpdate | null {
  const update: OauthProviderUpdate = {};
  const id = draft.client_id.trim();
  const redirect = draft.redirect_uri.trim();
  const secret = draft.client_secret.trim();

  if (id !== baseline.client_id) update.client_id = id;
  if (redirect !== baseline.redirect_uri) update.redirect_uri = redirect;

  if (opts.clearSecret) {
    // 显式清除：允许清空已配置的 secret（后端会写入空串）
    if (baseline.client_secret !== '') update.client_secret = '';
  } else if (secret !== '') {
    // 新输入的 secret 才提交；空串表示「不动」
    update.client_secret = secret;
  }
  return Object.keys(update).length > 0 ? update : null;
}

/** 掩码值判定（与后端 `is_masked_secret` 同语义：`...` 或含 `***`） */
export function isMaskedSecret(v: string): boolean {
  const t = v.trim();
  return t === '...' || v.includes('***');
}

/** 服务端是否已配置 secret（回读只有掩码，非空即已配置） */
export function secretConfigured(serverValue: string): boolean {
  return serverValue.trim() !== '';
}

// ── 只读诊断：后端会发出的 authorize URL ─────────────────────────────

/**
 * 预览里用于占位的 state。
 *
 * 用**形状与真实值相同的 UUID**（真实值是后端 `Uuid::new_v4()`），这样预览可以
 * 与后端一样做逐字节百分号编码（UUID 只含 `0-9a-f-`，编码后不变）。
 */
export const STATE_PLACEHOLDER = '00000000-0000-4000-8000-000000000000';

/** Google 的默认 scope（后端在配置为空串时回落它；GET config 会返回生效值） */
export const GOOGLE_DEFAULT_SCOPE = 'openid email profile';

/**
 * 逐参数百分号编码，**逐字节对齐后端 `src/oauth/mod.rs::encode_query_value`**：
 * 只保留 RFC 3986 unreserved（`A-Z a-z 0-9 - . _ ~`），其余 UTF-8 字节一律
 * `%XX`（大写十六进制），空格 → `%20`（不是 `+`），编码前 `trim()`。
 *
 * 注意：不能用 `encodeURIComponent` —— 它会放过 `!'()*`，与后端不一致。
 */
function encodeParam(raw: string): string {
  const value = raw.trim();
  const bytes = new TextEncoder().encode(value);
  let out = '';
  for (const byte of bytes) {
    const isUnreserved =
      (byte >= 0x41 && byte <= 0x5a) || // A-Z
      (byte >= 0x61 && byte <= 0x7a) || // a-z
      (byte >= 0x30 && byte <= 0x39) || // 0-9
      byte === 0x2d || // -
      byte === 0x2e || // .
      byte === 0x5f || // _
      byte === 0x7e; // ~
    out += isUnreserved
      ? String.fromCharCode(byte)
      : `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return out;
}

function buildQuery(pairs: Array<[string, string]>): string {
  return pairs.map(([k, v]) => `${k}=${encodeParam(v)}`).join('&');
}

/**
 * 拼出「后端实际会发出的 authorize URL」（只读诊断用）。
 *
 * 2026-12-10 后端改为逐参数百分号编码、Google 空 scope 回落默认值后，预览与之对齐。
 * 参数顺序沿用后端模板（google: client_id, redirect_uri, response_type, scope, state；
 * github: client_id, redirect_uri, scope, state；
 * linuxdo: response_type, client_id, redirect_uri, state）。
 *
 * `opts.scope` 传 GET config 里 google 的运行时生效值；缺省/空白时按
 * `openid email profile`（与后端回落一致）。若后端将来重排参数，只改这里。
 */
export function authorizeUrlPreview(
  provider: OauthProviderKey,
  draft: OauthDraft,
  opts: { scope?: string } = {},
): string {
  const clientId = draft.client_id.trim();
  const redirect = draft.redirect_uri.trim();
  const scope = (opts.scope ?? '').trim() || GOOGLE_DEFAULT_SCOPE;
  switch (provider) {
    case 'github':
      return `https://github.com/login/oauth/authorize?${buildQuery([
        ['client_id', clientId],
        ['redirect_uri', redirect],
        ['scope', 'user:email'],
        ['state', STATE_PLACEHOLDER],
      ])}`;
    case 'google':
      return `https://accounts.google.com/o/oauth2/v2/auth?${buildQuery([
        ['client_id', clientId],
        ['redirect_uri', redirect],
        ['response_type', 'code'],
        ['scope', scope],
        ['state', STATE_PLACEHOLDER],
      ])}`;
    case 'linuxdo':
      return `https://connect.linux.do/oauth2/authorize?${buildQuery([
        ['response_type', 'code'],
        ['client_id', clientId],
        ['redirect_uri', redirect],
        ['state', STATE_PLACEHOLDER],
      ])}`;
    default:
      throw new Error(`unknown oauth provider: ${String(provider)}`);
  }
}

/**
 * 预览/配置里那些「会让配置难以核对」的字符告警。
 *
 * 后端 2026-12-10 起会对 redirect_uri 做百分号编码（`&` / `?` / 空格不再拆坏
 * authorize URL），但这类非标准回调地址仍必须与控制台登记值逐字符一致，
 * 且平台侧通常不接受带 query 的回调，故继续点名。
 */
export function authorizeUrlPreviewWarnings(redirectUri: string): string[] {
  const out: string[] = [];
  const raw = redirectUri.trim();
  if (!raw) return out;
  if (/[&\s]/.test(raw)) {
    out.push(
      'redirect_uri 含 & 或空格：后端会百分号编码，但平台控制台的登记值必须与这里完全一致，且这类地址通常不被平台接受，建议改用标准回调路径',
    );
  }
  if (raw.includes('?')) {
    out.push('redirect_uri 含 ?：平台侧通常不接受带 query 的回调地址，且必须与控制台登记值完全一致');
  }
  if (raw.includes('#')) {
    out.push('redirect_uri 含 #：fragment 不会发给服务端，平台侧匹配失败');
  }
  return out;
}

// ── 公开可用性：登录页 / 个人中心的按钮显隐 ──────────────────────────

const PROVIDER_ORDER: OauthProviderKey[] = ['github', 'google', 'linuxdo'];

/** 可用性未知（接口失败/超时）时的回退：全部显示 —— 绝不把已配置的藏掉 */
export function allOauthProvidersEnabled(): OauthAvailabilityMap {
  return { github: true, google: true, linuxdo: true };
}

function readAvailabilityEntry(entry: unknown): boolean | undefined {
  if (typeof entry === 'boolean') return entry;
  if (entry && typeof entry === 'object') {
    const obj = entry as Record<string, unknown>;
    if (typeof obj.enabled === 'boolean') return obj.enabled;
    // 防御：后端早期草案可能叫 ready；定稿字段是 enabled
    if (typeof obj.ready === 'boolean') return obj.ready;
  }
  return undefined;
}

/**
 * 把公开可用性响应规整成 `Record<provider, boolean>`。
 *
 * 契约形状（定稿）：`{success, data:{github:{enabled},google:{enabled},linuxdo:{enabled}}}`
 * 兼容处理（只在这一个函数里，形状变更只改这里）：
 * - 未拆信封时直接取根对象；
 * - 字段名 enabled（定稿）或 ready（早期草案）；
 * - 条目为裸布尔；
 * - 数组形态 `[{provider:'github', enabled:true}, ...]`；
 * - **缺失的 provider 键视为 true**（保守：宁可多显示，也不误藏已配置项）。
 *
 * 返回 `null` = 整份响应无法识别 → 调用方回退「全部显示」。
 */
export function normalizeOauthAvailability(payload: unknown): OauthAvailabilityMap | null {
  if (!payload || typeof payload !== 'object') return null;
  const envelope = payload as Record<string, unknown>;
  const root =
    envelope.data && typeof envelope.data === 'object'
      ? (envelope.data as unknown)
      : envelope;

  const map = allOauthProvidersEnabled();
  let recognized = false;

  if (Array.isArray(root)) {
    for (const item of root) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      const rawKey = obj.provider ?? obj.key ?? obj.name;
      if (typeof rawKey !== 'string') continue;
      const key = rawKey.trim().toLowerCase() as OauthProviderKey;
      if (!PROVIDER_ORDER.includes(key)) continue;
      const value = readAvailabilityEntry(item);
      if (value === undefined) continue;
      map[key] = value;
      recognized = true;
    }
    return recognized ? map : null;
  }

  if (typeof root !== 'object') return null;
  for (const key of PROVIDER_ORDER) {
    const value = readAvailabilityEntry((root as Record<string, unknown>)[key]);
    if (value === undefined) continue;
    map[key] = value;
    recognized = true;
  }
  return recognized ? map : null;
}

/**
 * 单个 provider 是否可登录。
 * `null`（未知/加载失败）→ true：回退全部显示，这是本模块的硬规则。
 */
export function isOauthProviderEnabled(
  availability: OauthAvailabilityMap | null,
  key: OauthProviderKey,
): boolean {
  if (!availability) return true;
  return availability[key] !== false;
}

/** 可用（可点击）的 provider 列表，顺序固定 github → google → linuxdo。 */
export function enabledOauthProviders(
  availability: OauthAvailabilityMap | null,
): OauthProviderKey[] {
  return PROVIDER_ORDER.filter((key) => isOauthProviderEnabled(availability, key));
}

/** 公开可用性端点的超时毫秒数：超时即按「未知」处理（回退全部显示） */
export const OAUTH_AVAILABILITY_TIMEOUT_MS = 4000;

/**
 * 安全拉取公开可用性：失败/超时/无法识别一律返回 `null`（= 全部显示）。
 *
 * 每次调用都打一次接口、**不做客户端缓存**——这样管理端保存配置后，
 * 用户下次打开登录页/个人中心拿到的就是最新状态（无需额外失效逻辑）。
 */
export async function fetchOauthAvailabilitySafe(
  timeoutMs: number = OAUTH_AVAILABILITY_TIMEOUT_MS,
): Promise<OauthAvailabilityMap | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const res = await Promise.race([
      endpoints.getOAuthProviders(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('oauth availability timeout')), timeoutMs);
      }),
    ]);
    return normalizeOauthAvailability(res);
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ── 错误码 → i18n key ───────────────────────────────────────────────

/** 未知 OAuth 错误码的兜底文案 key（Login.tsx 里有同字面量 t() 调用，i18n:check 可扫到） */
export const OAUTH_ERROR_FALLBACK_KEY = '第三方登录失败，请重试';

/**
 * callback 302 到 `/login#oauth_error=<code>` 的稳定码 → i18n key。
 *
 * 码表来自 fixer-oauth-backend 2026-12-10 定稿：not_configured / missing_state /
 * invalid_state / no_code / access_denied / invalid_client / redirect_uri_mismatch /
 * invalid_scope / invalid_grant / invalid_request / token_exchange_failed /
 * userinfo_failed / upstream_failed / disabled / need_bind / create_failed。
 * 未知码（含历史码）走兜底，不把原始码直接展示给用户。
 */
const OAUTH_ERROR_KEYS: Record<string, string> = {
  not_configured: '该第三方登录方式尚未配置，请联系管理员',
  missing_state: 'OAuth 授权已失效（缺少 state），请重试',
  invalid_state: 'OAuth 授权已过期或被截获，请重新发起登录',
  no_code: 'OAuth 授权未完成（缺少 code），请重试',
  access_denied: '你已取消授权或平台拒绝了本次登录，请重试',
  invalid_client: '第三方登录配置无效（client_id / client_secret 未被平台接受），请联系管理员检查 OAuth 配置',
  redirect_uri_mismatch:
    '回调地址与平台控制台登记的不一致，请联系管理员检查 OAuth 配置（redirect_uri_mismatch）',
  // 兼容任务书里的简写码；后端定稿发的是 redirect_uri_mismatch
  redirect_mismatch:
    '回调地址与平台控制台登记的不一致，请联系管理员检查 OAuth 配置（redirect_uri_mismatch）',
  invalid_scope: '第三方登录申请的授权范围无效，请联系管理员检查 OAuth 配置',
  invalid_grant: '授权码无效或已过期，请重新发起登录',
  invalid_request: '第三方登录请求无效，请重试',
  token_exchange_failed: '第三方平台拒绝了本次登录（授权码无效或已过期），请重试',
  userinfo_failed: '无法读取第三方账号信息，请稍后重试',
  upstream_failed: '第三方授权服务暂不可用，请稍后重试',
  disabled: '该账号已被禁用，请联系管理员',
  need_bind: '该邮箱已有密码账号。请先用密码登录，再到「个人中心」绑定此第三方账号',
  create_failed: '创建账号失败，请稍后重试',
};

export function oauthErrorI18nKey(code: string): string {
  return OAUTH_ERROR_KEYS[code.trim()] ?? OAUTH_ERROR_FALLBACK_KEY;
}

/** 绑定失败兜底文案 key（Profile.tsx 里有同字面量 t() 调用） */
export const OAUTH_BIND_ERROR_FALLBACK_KEY = '绑定失败，请重试';

/**
 * 绑定回跳 `/profile#oauth_bind=…&status=error&reason=<reason>` 的 reason → i18n key。
 *
 * 码表（fixer-oauth-backend 2026-12-10 定稿）：taken / conflict / unknown_user /
 * persist_failed / not_configured / access_denied / invalid_client /
 * redirect_uri_mismatch / invalid_scope / invalid_grant / invalid_request /
 * token_exchange_failed / userinfo_failed / upstream_failed。
 */
const OAUTH_BIND_ERROR_KEYS: Record<string, string> = {
  taken: '该第三方账号已绑定到其他用户',
  conflict: '本账号已绑定另一个同类型第三方账号，请先解绑',
  unknown_user: '账号不存在，请重新登录后再试',
  persist_failed: '绑定保存失败，请稍后重试',
  no_code: 'OAuth 授权未完成（缺少 code），请重试',
  not_configured: '该第三方登录方式尚未配置，无法绑定',
  access_denied: '你已取消授权，绑定未完成',
  invalid_client: '第三方登录配置无效（client_id / client_secret 未被平台接受），请联系管理员检查 OAuth 配置',
  redirect_uri_mismatch:
    '回调地址与平台控制台登记的不一致，请联系管理员检查 OAuth 配置（redirect_uri_mismatch）',
  redirect_mismatch:
    '回调地址与平台控制台登记的不一致，请联系管理员检查 OAuth 配置（redirect_uri_mismatch）',
  invalid_scope: '第三方登录申请的授权范围无效，请联系管理员检查 OAuth 配置',
  invalid_grant: '授权码无效或已过期，请重新发起绑定',
  invalid_request: '第三方登录请求无效，请重试',
  token_exchange_failed: '第三方平台拒绝了本次绑定（授权码无效或已过期），请重试',
  userinfo_failed: '无法读取第三方账号信息，请稍后重试',
  upstream_failed: '第三方授权服务暂不可用，请稍后重试',
};

export function oauthBindErrorI18nKey(reason: string): string {
  return OAUTH_BIND_ERROR_KEYS[reason.trim()] ?? OAUTH_BIND_ERROR_FALLBACK_KEY;
}
