/**
 * OAuth 登录配置（GitHub / Google / LinuxDO）类型。
 *
 * 契约来源（后端，逐字段对齐，勿凭记忆改）：
 * - `GET  /api/oauth/config`  → `src/api/admin/settings.rs:943-971`
 * - `PUT  /api/oauth/config`  → `src/api/admin/settings.rs:980-1052`
 *
 * 响应形如 `{ success, data: { github: {...}, google: {...}, linuxdo: {...} } }`，
 * 三家**同构**，键名固定为 `github` / `google` / `linuxdo`。
 *
 * `client_secret` 回读值是**掩码**：已配置为 `"..."`，未配置为 `""`
 * （`mask_secret`，settings.rs:932-940）。所以读写**不对称**：
 * - 读：只能知道「有没有配过」，拿不到原值；
 * - 写：提交 `"..."` 会被 `is_masked_secret` 守卫丢弃（settings.rs:975-977, 991-995），
 *   即「原样回传 = 不修改」；提交空串 `""` 不命中守卫，会**真的把 secret 清空**。
 *
 * `ready` 是后端算好的就绪判据。**2026-12-10 后端契约定稿：三家统一要求
 * client_id + client_secret + redirect_uri 三者 trim 后均非空**（此前 github/linuxdo
 * 只看 id+secret，属于 P1-3 缺陷）。前端面板的本地预判与服务端 `ready()` 同口径。
 */

/** 三家 provider 的固定键名（后端 match 分支即这三个值） */
export type OauthProviderKey = 'github' | 'google' | 'linuxdo';

/** 单个 provider 的配置快照（GET 响应里的一项） */
export interface OauthProviderConfig {
  client_id: string;
  /** 掩码值：`"..."` = 已配置，`""` = 未配置；**永远不是明文** */
  client_secret: string;
  redirect_uri: string;
  /**
   * 仅 google 返回（2026-12-10 后端契约）：**运行时生效的 scope**。
   * config 里为空串时后端回落 `openid email profile`，GET 回读的恒为生效值；
   * PUT 可传，空串/全空白 = 恢复默认。面板只读展示，不提供编辑入口。
   */
  scope?: string;
  /** 后端 `ready()` 的结果（三家统一判据，见文件头注释） */
  ready: boolean;
}

/** `GET /api/oauth/config` 的 data */
export interface OauthConfig {
  github: OauthProviderConfig;
  google: OauthProviderConfig;
  linuxdo: OauthProviderConfig;
}

/** 单个 provider 的写入载荷：**省略某字段 = 保持原值** */
export interface OauthProviderUpdate {
  client_id?: string;
  /** 传 `""` = 清空；传 `"..."` 会被后端守卫丢弃（等于不修改） */
  client_secret?: string;
  redirect_uri?: string;
}

/** `PUT /api/oauth/config` 的请求体 */
export interface OauthConfigUpdate {
  github?: OauthProviderUpdate;
  google?: OauthProviderUpdate;
  linuxdo?: OauthProviderUpdate;
}

/** 回调路径形态：后端长/短两条路由都指向同一个 handler */
export type OauthCallbackShape = 'long' | 'short' | 'other' | 'empty';

// ── 公开可用性端点（登录页 / 个人中心用） ─────────────────────────────

/**
 * `GET /api/auth/oauth/providers` 的单项（2026-12-10 后端契约定稿）。
 * 匿名可读，只暴露布尔位，**不含** client_id / secret / redirect_uri / 展示名。
 * `enabled` 的判据与 GET /api/oauth/config 的 `ready` 完全一致（三家统一三元组）。
 */
export interface OauthProviderAvailability {
  enabled: boolean;
}

/** `GET /api/auth/oauth/providers` 的 data（三家同构） */
export interface OauthProvidersAvailability {
  github: OauthProviderAvailability;
  google: OauthProviderAvailability;
  linuxdo: OauthProviderAvailability;
}

/**
 * 规整后的可用性表。
 *
 * 语义：`true` = 已配置可登录；`false` = 后端明确说未配置（隐藏/禁用按钮）；
 * **未知用 `null` 表示（调用方必须回退为全部显示）**——接口失败时把已配置的
 * provider 藏掉，比多显示一个按钮更糟。
 */
export type OauthAvailabilityMap = Record<OauthProviderKey, boolean>;
