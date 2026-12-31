/**
 * 账号级路由塑形配置（对齐 A2A accounts 设置 / 代理表单 / 限流器构建器）。
 *
 * 这些字段通过 `PATCH /api/plugins/provider-accounts/:id` 持久化在账号记录上，
 * 读取时由 `Account` 的可选字段回填。所有组件都从这里取类型，不各自声明一份。
 */

/** 账号代理模式：对齐 A2A `accounts-proxy-form.tsx` 的直连 / 池 / 轮询 / 自定义。 */
export type AccountProxyMode = 'direct' | 'pool' | 'round-robin' | 'custom';

export type AccountProxyConfig = {
  mode: AccountProxyMode;
  /** mode === 'custom' 时的代理 URL（http/https/socks5）。 */
  url?: string | null;
  /** mode === 'pool' 时选中的代理池 id / 条目地址。 */
  pool_id?: string | null;
  /** A2A 的 Clash / 订阅地址（可选）。 */
  subscription_url?: string | null;
  /** 是否跟随系统代理（仅 mode !== 'custom' 时有意义）。 */
  use_system?: boolean;
};

/** 账号级查询（用量查询）设置：对齐 A2A `accounts-dialog-usage.tsx`。 */
export type AccountUsageQueryConfig = {
  /** 自动查询间隔秒数；0 表示关闭自动查询。范围 30 秒 – 24 小时（0 除外）。 */
  interval_seconds?: number;
  schedule_mode?: 'global' | 'fixed';
  /** 整轮超时秒数。 */
  timeout_seconds?: number;
  /** 失败重试次数。 */
  retry_count?: number;
  /** 查询凭证方案（如 'default' | 'custom'，或插件自定义值）。 */
  credential_mode?: string | null;
  /** 自定义查询凭证内容（仅服务端持久化，不在列表展示明文；清除传空串 ''）。 */
  credential_value?: string | null;
  /** 服务端回执：是否已保存自定义查询凭证（不回显明文）。 */
  credential_configured?: boolean;
  /** 低余额告警阈值。 */
  low_balance_threshold?: number | null;
};

/** 限流器规则：对齐 A2A `accounts-limiter-types.ts` 的规则结构。 */
export type AccountLimiterRule = {
  id: string;
  enabled: boolean;
  /** 规则种类：token（Token 窗口）/ request（请求次数）/ low_balance（低余额停用）。 */
  kind: 'token' | 'request' | 'low_balance';
  /** 阈值（token 数 / 请求数 / 余额）。 */
  threshold: number;
  /** 窗口秒数（low_balance 时可为 0）。 */
  window_seconds: number;
  /** 附加条件（模型 / 来源 / 分组等表达式文本）。 */
  condition?: string | null;
};

/** 并发默认：0 = 不限并发（除非 provider 声明 concurrencyDefault）。 */
export const ACCOUNT_CONCURRENCY_MAX = 999;

/** `PATCH /api/plugins/provider-accounts/:id` 支持写入的全部字段。 */
export type AccountConfigPatch = {
  expected_revision: number;
  label?: string | null;
  group?: string | null;
  proxy?: AccountProxyConfig | null;
  maxConcurrent?: number | null;
  maxRpm?: number | null;
  rpmWaitSeconds?: number | null;
  userAgent?: string | null;
  usageQuery?: AccountUsageQueryConfig | null;
  priority?: number | null;
  limiters?: AccountLimiterRule[] | null;
  /** 原生规则可含多条件和模型范围，不能从 limiters 摘要还原。 */
  limiterGroups?: Record<string, unknown>[];
  allowRouteSkip?: boolean;
};

/** 可持久化到账号记录上的配置字段名（用于表单脏检查）。 */
export const ACCOUNT_CONFIG_FIELDS = [
  'label',
  'group',
  'proxy',
  'maxConcurrent',
  'maxRpm',
  'rpmWaitSeconds',
  'userAgent',
  'usageQuery',
  'priority',
  'limiters',
] as const;

export type AccountConfigField = typeof ACCOUNT_CONFIG_FIELDS[number];

/**
 * 设置弹窗整体保存入口：把多个标签页里改动的字段合成一次 PATCH 提交。
 * `AccountSettingsDialog` 内部维护各标签页草稿，点「保存」时汇总脏字段调用它；
 * 若页面传入了 onSaveConfig，则由页面统一执行并刷新列表。
 */
export type SaveAccountConfig = (patch: AccountConfigPatch) => Promise<unknown>;

/** 共享组件 Props（由子组件实现方严格遵守，方便跨块拼装）。 */
export type ProxyFormProps = {
  batch?: boolean;
  value: AccountProxyConfig | undefined;
  onChange: (next: AccountProxyConfig) => void;
  disabled?: boolean;
  /** 是否显示「测试」按钮（测试走真实代理测试接口）。 */
  showTest?: boolean;
};

export type LimiterConditionDialogProps = {
  batch?: boolean;
  open: boolean;
  isNew?: boolean;
  initial: AccountLimiterRule;
  onCancel: () => void;
  onConfirm: (rule: AccountLimiterRule) => void;
};

/** 账号限流规则编辑块（列表 + 增删改 + 条件构建弹窗入口）。 */
export type LimiterSectionProps = {
  batch?: boolean;
  rules: AccountLimiterRule[];
  onChange: (rules: AccountLimiterRule[]) => void;
  disabled?: boolean;
};
