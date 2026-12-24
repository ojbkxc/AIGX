/**
 * AIGX · localStorage / sessionStorage 键的中央注册表（Phase 1 建库，不迁调用方）。
 *
 * 为什么建这份注册表：此前各页各写各的字面量（'token'、'aigx-ch-colcfg'、
 * 'aigx.purge.presetRecent'……），同一语义多处重复、改名靠全文搜索、键名风格
 * 漂移（下划线 / 短横 / 点号混用）。Phase 1 先把全部现存键登记在案，新代码一律
 * 引用本文件常量；旧调用方迁移是 Phase 2 的事。
 *
 * 命名规范（新增键必须遵守）：
 *   `aigx.` 前缀 + 命名空间 + 用途
 *   如 `aigx.<域>.<用途>`（对照 aigx.purge.presetRecent）。
 * 历史键不强制改名（改名即迁移，留 Phase 2 逐族做），本表如实登记现名。
 *
 * 组织：按用途分 namespace；通配族（表格列配置等）以「前缀 + 页面域」给出，
 * 页面域清单为文档性登记（新页面照例追加），实际键经 builder 函数产出。
 */

/** 会话与身份（登录态整组写入；登出时整组清除） */
export const AUTH = {
  TOKEN: 'token',
  EMAIL: 'email',
  USERNAME: 'username',
  ROLE: 'role',
  EXPIRES_AT: 'expires_at',
  MUST_CHANGE_PASSWORD: 'must_change_password',
} as const;

/** 用户主动保留的本机登录提示；不是鉴权会话。 */
export const SIGN_IN_HINT = {
  LAST_ACCOUNT: 'aigx.login.last-account',
} as const;

/** 外观（主题 / 界面缩放） */
export const APPEARANCE = {
  THEME: 'theme',
  UI_ZOOM: 'ui-zoom',
} as const;

/** 语言 */
export const I18N = {
  LANG: 'i18n_lang',
} as const;

/** 侧栏 */
export const SIDEBAR = {
  /** 桌面侧栏 / 移动抽屉共用的布局缓存（lib/sidebar-layout.ts，本体 Phase 2 才入册） */
  LAYOUT_V1: 'aigx-sidebar-layout-v1',
  /** 全局折叠开关（Sidebar.tsx） */
  COLLAPSED_GLOBAL: 'sidebar_collapsed_global',
} as const;

/** 仪表盘时间范围 */
export const DASHBOARD = {
  /** 档位（近 7/30/90 日等），lib/format.ts */
  RANGE: 'aigx-dashboard-range',
  /** 自定义窗口，lib/format.ts */
  CUSTOM_RANGE: 'aigx-dashboard-custom-range',
} as const;

/** Display-only preference; stores a boolean, never an account name or identifier. */
export const PLUGIN_ACCOUNTS = {
  MASK_LIST_NAMES: 'aigx.pluginAccounts.maskListNames',
} as const;

/** 表格列配置（通配族：前缀 + 页面域） */
export const TABLE_COLUMNS = {
  /** 列显隐/对齐/顺序/列宽（公共层 lib/tableColumns.ts 的 v2 键） */
  COLCFG_PREFIX: 'aigx-tbl-cols.',
  /** 每页条数（公共层 usePageSize 的统一键） */
  PAGE_SIZE_PREFIX: 'aigx-tbl-pagesize.',
  /** 已登记的列配置页面域（新表照例追加；读键用 tableColcfgKey） */
  COLCFG_DOMAINS: [
    'channels',
    'groups',
    'ip',
    'keys',
    'logs.requests',
    'logs.audit',
    'models',
    'networklayer',
    'redemptions',
    'security',
    'tickets',
    'users',
    'wallet-orders',
  ] as const,
  /** 已登记的每页条数页面域 */
  PAGE_SIZE_DOMAINS: [
    'models',
    'channels',
    'logs',
    'keys',
    'tickets',
    'security',
    'redemptions',
    'users',
    'checkin',
  ] as const,
  /**
   * 旧键（公共层/页面 init 时的一次性搬迁源，迁完即删）。
   * Phase 2 迁移完成后整组退役；迁移前读方须兼容（readWithLegacy）。
   */
  LEGACY: {
    CH_COLCFG: 'aigx-ch-colcfg',
    CH_COLW: 'aigx-ch-colw',
    CH_COLS: 'aigx-ch-cols',
    CH_PAGE_SIZE: 'aigx-ch-pagesize',
    MM_COLCFG: 'aigx-mm-colcfg',
    MM_COLW: 'aigx-mm-colw',
    MM_PAGE_SIZE: 'aigx-mm-pagesize',
  } as const,
} as const;

/** 筛选记忆（各页筛选条件跨次启动的扁平 JSON） */
export const FILTERS = {
  CHANNELS: 'aigx-ch-filters',
  MODELS: 'aigx-mm-filters',
  LOGS: 'aigx-logs-filters',
} as const;

/** 业务偏好 */
export const BIZ = {
  /** Per verified account; only plan and operation IDs, never payment or session data. */
  SUBSCRIPTION_OPERATION_PREFIX: 'aigx-wallet.subscription-operation.v1.',
  OFFICIAL_PRICES: 'aigx-official-prices',
  REPORT_DONUT_SETTINGS: 'aigx-report-donut-settings',
  PROMPTS: 'aigx_prompts',
  CHAT_ASSISTANT_CFG: 'aigx_chat_assistant_cfg',
  CHAT_TITLE_CFG: 'aigx_chat_title_cfg',
  CHAT_TITLED: 'aigx_chat_titled',
  CHAT_EFFORT: 'aigx_chat_effort',
  PLAYGROUND_ACTIVE: 'aigx_playground_active',
  PLAYGROUND_SESSIONS: 'aigx_playground_sessions',
  /** 旧会话表（迁移进后端后删键，仅作迁移读取口） */
  PLAYGROUND_MESSAGES: 'aigx_playground_messages',
  AGENT_EFFORT: 'aigx_agent_effort',
  OAUTH_SITE_ORIGIN: 'aigx.oauth.siteOrigin',
  PURGE_PRESET_RECENT: 'aigx.purge.presetRecent',
  PURGE_DRAFT_BACKUP: 'aigx.purge.draftBackup',
  PURGE_PREVIEW_HISTORY: 'aigx.purge.previewHistory',
  PURGE_PRESET_FILTER: 'aigx.purge.presetFilter',
  PURGE_GROUPS_COLLAPSED: 'aigx.purge.groups.collapsed',
  /** 心动梦境：角色卡库 / 待生效角色提示 / 会话绑定前缀 */
  DREAMLAND_CHARACTERS: 'aigx_dreamland_characters',
  DREAMLAND_PROMPT: 'aigx_dreamland_prompt',
  DREAMLAND_SESSION_PREFIX: 'aigx_dreamland_session:',
  /** 心动梦境：用户人设列表 / 当前选中人设 */
  DREAMLAND_PERSONAS: 'aigx_dreamland_personas',
  DREAMLAND_ACTIVE_PERSONA: 'aigx_dreamland_active_persona',
  /** 心动梦境：内置示例已进过体系（用户清空后不再自动复活） */
  DREAMLAND_SAMPLES_SEEDED: 'aigx_dreamland_samples_seeded',
} as const;

/** sessionStorage 键（同标签页生命周期，不跨会话留存） */
export const SESSION = {
  /** 破甲 → AI 运维的一次性交接（lib/purge-ai-bridge.ts） */
  PURGE_AI_HANDOFF_V1: 'aigx_purge_ai_handoff_v1',
} as const;

/** 新用户首次使用引导：进度、场景与模型选择（lib/onboarding.ts） */
export const ONBOARDING = {
  STATE: 'aigx.onboarding.v1',
} as const;

/** 通配族键类型：`aigx-tbl-cols.<页面域>` / `aigx-tbl-pagesize.<页面域>` */
export type ColcfgKey = `${typeof TABLE_COLUMNS.COLCFG_PREFIX}${string}`;
export type PageSizeKey = `${typeof TABLE_COLUMNS.PAGE_SIZE_PREFIX}${string}`;
export type SubscriptionOperationKey = `${typeof BIZ.SUBSCRIPTION_OPERATION_PREFIX}${string}`;

/** 固定键的联合类型（各 namespace 的字面量值并集） */
export type FixedStorageKey =
  | (typeof AUTH)[keyof typeof AUTH]
  | (typeof SIGN_IN_HINT)[keyof typeof SIGN_IN_HINT]
  | (typeof APPEARANCE)[keyof typeof APPEARANCE]
  | (typeof I18N)[keyof typeof I18N]
  | (typeof SIDEBAR)[keyof typeof SIDEBAR]
  | (typeof DASHBOARD)[keyof typeof DASHBOARD]
  | (typeof TABLE_COLUMNS.LEGACY)[keyof typeof TABLE_COLUMNS.LEGACY]
  | (typeof FILTERS)[keyof typeof FILTERS]
  | (typeof BIZ)[keyof typeof BIZ]
  | (typeof SESSION)[keyof typeof SESSION]
  | (typeof ONBOARDING)[keyof typeof ONBOARDING];

/** 存储键全集：固定键 + 两个通配族 */
export type ChatModelMemoryKey = `aigx.chat.model-memory.v1.${string}`;
export type StorageKey = FixedStorageKey | ColcfgKey | PageSizeKey | SubscriptionOperationKey | ChatModelMemoryKey;

export function chatModelMemoryKey(owner: string): ChatModelMemoryKey {
  return `aigx.chat.model-memory.v1.${encodeURIComponent(owner)}`;
}

/** 产出列配置键（通配族，页面域来自 COLCFG_DOMAINS 或新页面） */
export function tableColcfgKey(domain: string): ColcfgKey {
  return `${TABLE_COLUMNS.COLCFG_PREFIX}${domain}`;
}

/** 产出每页条数键（通配族） */
export function tablePageSizeKey(domain: string): PageSizeKey {
  return `${TABLE_COLUMNS.PAGE_SIZE_PREFIX}${domain}`;
}

export function subscriptionOperationKey(accountId: string): SubscriptionOperationKey {
  return `${BIZ.SUBSCRIPTION_OPERATION_PREFIX}${encodeURIComponent(accountId)}`;
}

/** Verified account partition for new Dreamland browser caches. Legacy keys are never migrated here. */
export function dreamlandOwnerKey(legacyKey: string, owner: string): string {
  return `aigx.dreamland.owner.v1.${encodeURIComponent(owner)}.${legacyKey}`;
}

/** 全部命名空间的聚合出口（调用方统一从这里取键） */
export const STORAGE_KEYS = {
  AUTH,
  SIGN_IN_HINT,
  APPEARANCE,
  I18N,
  SIDEBAR,
  DASHBOARD,
  TABLE_COLUMNS,
  FILTERS,
  BIZ,
  SESSION,
  ONBOARDING,
} as const;
