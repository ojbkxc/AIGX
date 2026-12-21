/**
 * 插件 GA 管理台统一状态字典。
 *
 * 所有插件相关页面（插件中心 / 插件总览 / 供应渠道账号 / 上游签到 / 模型管理 /
 * 路由网络）共用这一份状态文案与「可行动下一步」链接，避免每个页面从预览或
 * 草稿字段自行推导「已启用」。状态文案本身直接作为 i18n key（中文原文），
 * 调用方传入 react-i18next 的 t；测试可传 identity。
 *
 * 口径约束：
 * - 只有后端明确返回 `enabled` 且运行器已授权时才能显示「已启用」；
 *   待审核 / 已批准安装（approved）一律显示「未启用」，绝不能被读成启用。
 * - 被排除的原因必须能链接到修复它的页面；不支持的原因只说明不适用，不当作失败。
 * - `untested` / `partial` / 合成样本都不是「通过」。
 */
import type { TFunction } from 'i18next';

export const PLUGIN_PAGES = {
  // 统一插件工作区（六类 rail + 子导航）；总览/安装管理/定时任务/兼容矩阵都在其子导航直达。
  workspace: '/plugin-workspace',
  overview: '/plugin-center',
  compatibility: '/plugin-compatibility',
  system: '/plugin-system',
  center: '/plugin-installations',
  magpie: '/plugin-installations?ecosystem=magpie',
  legacyMagpie: '/magpie-plugins',
  scheduledCatalog: '/plugin-installations?kind=scheduled_task',
  scheduledTasks: '/plugin-tasks',
  checkins: '/channels/checkins',
  accounts: '/channels?tab=provider-accounts',
  preEnrollments: '/channels?tab=plugin-accounts',
  models: '/model-manage',
  routing: '/routing?tab=plugins',
} as const;

export type NextStep = { path: string; labelKey: string };

const TO_CENTER: NextStep = { path: PLUGIN_PAGES.center, labelKey: '前往安装管理' };
const TO_ACCOUNTS: NextStep = { path: PLUGIN_PAGES.accounts, labelKey: '前往插件账号' };
const TO_MODELS: NextStep = { path: PLUGIN_PAGES.preEnrollments, labelKey: '前往模型审核' };
const TO_ROUTING: NextStep = { path: PLUGIN_PAGES.routing, labelKey: '查看路由网络' };
const TO_OVERVIEW: NextStep = { path: PLUGIN_PAGES.overview, labelKey: '返回插件总览' };

export const INSTALL_STATE_TEXT = {
  approved: '已批准安装 · 未启用',
  enabled: '已启用',
  disabled: '已停用',
  uninstalled: '已卸载',
} as const;

/** 插件安装记录状态；运行器未接入时不得宣称「已启用」。 */
export function installStateLabel(
  state: string,
  runtimeAuthorized: boolean,
  t: TFunction,
): string {
  if (state === 'enabled') {
    return runtimeAuthorized ? t('已启用') : t('已批准启用 · 运行器未就绪（不参与路由）');
  }
  if (state === 'approved') return t('已批准安装 · 未启用');
  if (state === 'disabled') return t('已停用');
  if (state === 'uninstalled') return t('已卸载');
  return t('未知状态：{{state}}', { state });
}

export const ACCOUNT_STATUS_TEXT: Record<string, string> = {
  pending_login: '待登录',
  active: '已授权',
  disabled: '已停用',
  revoked: '已撤销',
};

export function accountStatusLabel(status: string, t: TFunction): string {
  const key = ACCOUNT_STATUS_TEXT[status];
  return key ? t(key) : t('未知状态：{{state}}', { state: status });
}

export const DISPATCH_REASON_TEXT: Record<string, string> = {
  eligible: '可参与新派发',
  login_pending: '尚未完成登录，不能参与派发',
  account_disabled: '账号已停用，不参与新派发',
  account_revoked: '账号已撤销，不参与派发',
  credential_missing: '缺少服务端凭据，需要重新登录',
  credential_expired: '服务端凭据已过期，需要续期',
  account_not_found: '账号不存在或不属于当前租户',
  generation_stale: '账号代次已变化，请刷新后重试',
  runner_unavailable: '运行器未就绪，暂不能派发',
};

const DISPATCH_NEXT: Record<string, NextStep> = {
  eligible: TO_ROUTING,
  login_pending: TO_ACCOUNTS,
  account_disabled: TO_ACCOUNTS,
  account_revoked: TO_ACCOUNTS,
  credential_missing: TO_ACCOUNTS,
  credential_expired: TO_ACCOUNTS,
  account_not_found: TO_ACCOUNTS,
  generation_stale: TO_ACCOUNTS,
  runner_unavailable: TO_CENTER,
};

export function dispatchReasonLabel(reason: string, t: TFunction): string {
  const key = DISPATCH_REASON_TEXT[reason];
  return key ? t(key) : t('未知原因：{{reason}}', { reason });
}

export const ROUTE_REASON_TEXT: Record<string, string> = {
  eligible: '可参与路由',
  account_revoked: '账号已撤销',
  account_missing: '账号不存在',
  not_staged: '尚未暂存模型',
  model_not_approved: '模型未审核通过',
  review_revoked: '审核已撤回',
  alias_binding_missing: '缺少别名绑定',
  account_binding_mismatch: '账号绑定不一致',
  catalog_stale: '模型同步已过期，请重新同步或手工暂存',
  validation_missing: '缺少原包运行验收',
  shared_authority_unavailable: '尚未配置可用路由渠道',
  channel_account_disabled: '路由渠道中的账号已停用',
  not_published: '尚未发布',
  publication_stale: '发布快照已失效',
  publication_blocked: '发布被阻塞',
  account_disabled: '账号已停用',
  credential_expired: '凭据已过期，需要续期',
  login_pending: '尚未完成登录',
  runner_unavailable: '运行器未就绪',
};

const ROUTE_NEXT: Record<string, NextStep> = {
  eligible: TO_ROUTING,
  account_revoked: TO_ACCOUNTS,
  account_missing: TO_ACCOUNTS,
  account_disabled: TO_ACCOUNTS,
  credential_expired: TO_ACCOUNTS,
  login_pending: TO_ACCOUNTS,
  not_staged: TO_MODELS,
  model_not_approved: TO_MODELS,
  review_revoked: TO_MODELS,
  alias_binding_missing: TO_MODELS,
  account_binding_mismatch: TO_MODELS,
  catalog_stale: TO_MODELS,
  validation_missing: TO_MODELS,
  shared_authority_unavailable: TO_ROUTING,
  channel_account_disabled: TO_ROUTING,
  not_published: TO_MODELS,
  publication_stale: TO_MODELS,
  publication_blocked: TO_MODELS,
  runner_unavailable: TO_CENTER,
};

export function routeReasonLabel(reason: string, t: TFunction): string {
  const key = ROUTE_REASON_TEXT[reason];
  return key ? t(key) : t('未知原因：{{reason}}', { reason });
}

export const PUBLICATION_BLOCKER_TEXT: Record<string, string> = {
  not_staged: '尚未暂存模型',
  model_not_approved: '模型尚未审核通过',
  review_revoked: '审核已撤回',
  alias_binding_missing: '缺少已审核的模型别名绑定',
  account_binding_missing: '缺少账号绑定审核',
  catalog_stale: '模型同步已过期，请重新同步或手工暂存',
  runner_unavailable: '隔离执行器尚未就绪',
  validation_missing: '缺少原包运行验收',
  shared_authority_unavailable: '尚未配置可用路由渠道',
};

const BLOCKER_NEXT: Record<string, NextStep> = {
  not_staged: TO_MODELS,
  model_not_approved: TO_MODELS,
  review_revoked: TO_MODELS,
  alias_binding_missing: TO_MODELS,
  account_binding_missing: TO_MODELS,
  catalog_stale: TO_MODELS,
  runner_unavailable: TO_CENTER,
  validation_missing: TO_MODELS,
  shared_authority_unavailable: TO_ROUTING,
};

export function blockerLabel(reason: string, t: TFunction): string {
  const key = PUBLICATION_BLOCKER_TEXT[reason];
  return key ? t(key) : t('未知原因：{{reason}}', { reason });
}

export const CHECKIN_CAPABILITY_STATE_TEXT: Record<string, string> = {
  supported: '支持签到',
  unsupported: '不支持签到',
  unknown: '尚未确认是否支持签到',
};

export const CHECKIN_CAPABILITY_REASON_TEXT: Record<string, string> = {
  claims_only_not_checkin: '插件仅声明积分/奖励领取，不提供每日签到。',
  tasks_only_not_checkin: '插件仅声明任务能力（tasks.v1），不提供每日签到。',
  provider_declares_no_checkin: '插件声明不提供签到。',
  manifest_declares_checkin: '插件清单声明支持签到（checkin.claim）。',
  not_provider_checkin_contract: '此插件类型不提供上游签到。',
  upstream_rejected: '上游版本已拒绝此插件，不支持签到。',
  checkin_expired: '上游签到状态待核对，不会自动补签。',
};

export function checkinCapabilityStateLabel(state: string, t: TFunction): string {
  const key = CHECKIN_CAPABILITY_STATE_TEXT[state];
  return key ? t(key) : t('未知状态：{{state}}', { state });
}

export function checkinCapabilityReasonLabel(reason: string, t: TFunction): string {
  const key = CHECKIN_CAPABILITY_REASON_TEXT[reason];
  return key ? t(key) : t('尚未确认插件是否支持签到。');
}

export const CHECKIN_OCCURRENCE_TEXT: Record<string, string> = {
  claimed: '已占用，尚未发起',
  started: '已发起，结果待核对',
  indeterminate: '结果待核对（不会自动补签）',
  confirmed: '已确认签到成功',
  rejected: '上游拒绝',
  captcha: '需人工处理（人机验证）',
};

export function checkinOccurrenceLabel(status: string, t: TFunction): string {
  const key = CHECKIN_OCCURRENCE_TEXT[status];
  return key ? t(key) : t('未知状态：{{state}}', { state: status });
}

export const CHECKIN_VERIFICATION_TEXT: Record<string, string> = {
  checked_in: '查证：上游显示今日已签到（仅核对，未重派）',
  not_checked_in: '查证：上游未显示今日已签到（未自动补签）',
  unknown: '查证无明确结果，仍待人工核对（未自动补签）',
};

export function checkinVerificationLabel(outcome: string, t: TFunction): string {
  const key = CHECKIN_VERIFICATION_TEXT[outcome];
  return key ? t(key) : t('查证无明确结果，仍待人工核对（未自动补签）');
}

export const CATALOG_STATE_TEXT: Record<string, string> = {
  not_staged: '尚未暂存',
  draft: '草稿',
  approved: '已审核',
  revoked: '已撤回',
};

export const SYNC_STATE_TEXT: Record<string, string> = {
  manual: '手工暂存',
  fresh: '同步最新',
  stale: '同步已过期',
};

export function catalogStateLabel(state: string, t: TFunction): string {
  const key = CATALOG_STATE_TEXT[state];
  return key ? t(key) : t('未知状态：{{state}}', { state: state });
}

export function syncStateLabel(state: string, t: TFunction): string {
  const key = SYNC_STATE_TEXT[state];
  return key ? t(key) : t('未知状态：{{state}}', { state: state });
}

/** `catalog/sync` fixed non-leaking error codes; unknown codes stay verbatim. */
export const SYNC_ERROR_TEXT: Record<string, string> = {
  account_unavailable: '账号不可用',
  runner_unavailable: '隔离执行器尚未就绪',
  forbidden: '无权访问该插件账号',
  protocol: '插件返回协议错误',
  timeout: '插件模型同步超时',
  worker_failed: '插件执行失败',
  invalid_models: '插件返回的模型目录无效',
  not_refreshed: '上游未刷新模型目录，已保留旧草稿并标记过期',
  incomplete: '上游模型目录读取未完成，已保留旧草稿并标记过期',
};

export function syncErrorLabel(code: string, t: TFunction): string {
  const key = SYNC_ERROR_TEXT[code];
  return key ? t(key) : code;
}

/** 任意后端原因码（派发 / 路由预演 / 发布阻塞）对应的可行动下一步。 */
export function nextStepForReason(reason: string): NextStep | null {
  return ROUTE_NEXT[reason] ?? DISPATCH_NEXT[reason] ?? BLOCKER_NEXT[reason] ?? null;
}

/** 总览页各资源端点的接入状态（真实响应分类，不猜测）。 */
export type ResourceState =
  | 'loading'
  | 'ready'
  | 'disabled'
  | 'not_integrated'
  | 'error';

export const RESOURCE_STATE_TEXT: Record<Exclude<ResourceState, 'loading'>, string> = {
  ready: '已读取',
  disabled: '当前部署未启用',
  not_integrated: '后端尚未接入（404）',
  error: '读取失败',
};

export function resourceStateLabel(state: Exclude<ResourceState, 'loading'>, t: TFunction): string {
  return t(RESOURCE_STATE_TEXT[state]);
}

/** 插件中心来源/安装数据的只读投影（与后端字段对应，不新增推断状态）。 */
export type InstallProjection = {
  state: string;
  runtimeAuthorized: boolean;
};

/** 顶层摘要：把安装记录与运行器授权合成管理台可见状态。 */
export function installSummaryLabel(
  install: InstallProjection,
  t: TFunction,
): string {
  return installStateLabel(install.state, install.runtimeAuthorized, t);
}

/** 插件总览固定入口列表（所有页面「下一步」与总览导航共用）。 */
export const PLUGIN_OVERVIEW_SHORTCUTS: ReadonlyArray<{ path: string; labelKey: string; hintKey: string }> = [
  { path: PLUGIN_PAGES.center, labelKey: '插件安装管理', hintKey: '添加 HTTPS 源、校验版本、批准安装、启停与回滚' },
  { path: PLUGIN_PAGES.accounts, labelKey: '插件账号', hintKey: '授权登录、续期、停用与撤销' },
  { path: PLUGIN_PAGES.preEnrollments, labelKey: '插件账号预登记与模型审核', hintKey: '预登记、模型同步与审核发布' },
  { path: PLUGIN_PAGES.scheduledTasks, labelKey: '插件定时任务', hintKey: '查看定时插件与任务实例入口' },
  { path: PLUGIN_PAGES.checkins, labelKey: '上游签到', hintKey: '查看供应商账号的签到状态、计划与记录' },
  { path: PLUGIN_PAGES.models, labelKey: '模型管理', hintKey: '原生模型目录与价格（不自动改动）' },
  { path: PLUGIN_PAGES.routing, labelKey: '路由网络', hintKey: '查看预演、被排除原因与发布快照' },
  { path: PLUGIN_PAGES.compatibility, labelKey: '兼容矩阵', hintKey: '逐原包版本、验证结果、证据与阻塞' },
  { path: PLUGIN_PAGES.system, labelKey: 'A2A 插件系统', hintKey: '全部插件族、生命周期、账号、模型、签到与路由的实时后端状态' },
];

export { TO_OVERVIEW };
