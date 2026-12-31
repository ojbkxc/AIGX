/**
 * 自动维护页文案与格式化（对齐 A2A v3.7.4 `ui-shared/maintenance-format.ts`）。
 *
 * 放 .tsx 是为了让 i18n 扫描器（只扫 .tsx）登记这些 `t('中文')` 字面量。
 * 所有函数首参接 `t`，保证调用方与语言切换一致。
 */
import type { BadgeTone } from '../../components/ui/Badge';
import type { MaintenanceItemView, MaintenanceRunStatus, MaintenanceRunView, MaintenanceTaskId } from '../../types/a2a';

export type T = (key: string, opts?: Record<string, string | number>) => string;

export function taskLabel(t: T, id: string): string {
  if (id === 'credentialMaintenance') return t('凭证维护');
  if (id === 'modelRefresh') return t('模型目录更新');
  if (id === 'updateCheck') return t('软件检查更新');
  // 三类插件检查各自独立命名（不与任务插件 / 任务实例 / 签到计划混叫）
  if (id === 'pluginCatalogCheck') return t('原生目录检查');
  if (id === 'magpiePluginCheck') return t('喜鹊清单刷新');
  if (id === 'installedScriptCheck') return t('已安装脚本更新检查');
  if (id === 'accountWarmup') return t('账号预热');
  return id;
}

export function taskDescription(t: T, id: string): string {
  if (id === 'credentialMaintenance') return t('仅维护过期或即将过期的凭证');
  if (id === 'modelRefresh') return t('逐个提供商更新模型目录，模型基础信息单独列出结果');
  if (id === 'updateCheck') return t('定期向官网检查软件新版本；与「更新设置」同步');
  if (id === 'pluginCatalogCheck') return t('刷新原生插件目录源快照并检查已安装原生插件更新；只报告可更新，不自动升级');
  if (id === 'magpiePluginCheck') return t('刷新喜鹊（Magpie）官方聚合清单并报告条目数量；只同步清单，不安装或运行脚本插件');
  if (id === 'installedScriptCheck') return t('对照喜鹊清单检查已安装脚本插件是否有新版本；只报告可更新，不自动升级。安装清单由插件中心运行时提供');
  if (id === 'accountWarmup') return t('按周期或满额状态发送极简对话，提前启动每周或 5 小时重置倒计时');
  return '';
}

/** 概览条主按钮文案（A2A `maintenanceActionLabel`：只有模型目录叫「立即更新」，喜鹊叫「立即刷新」）。 */
export function actionLabel(t: T, id: string): string {
  if (id === 'modelRefresh') return t('立即更新');
  if (id === 'magpiePluginCheck') return t('立即刷新');
  if (id === 'accountWarmup') return t('立即预热');
  return t('立即检查');
}

export function sourceLabel(t: T, source: string): string {
  if (source === 'manual') return t('手动触发');
  if (source === 'passive') return t('客户端触发');
  return t('自动触发');
}

export function statusLabel(t: T, status: MaintenanceRunStatus): string {
  switch (status) {
    case 'running': return t('执行中…');
    case 'completed': return t('已完成');
    case 'partial': return t('部分失败');
    case 'failed': return t('失败');
    case 'skipped': return t('全部跳过');
    case 'interrupted': return t('执行中断');
    default: return status;
  }
}

export function runTone(status: string): BadgeTone {
  if (status === 'completed') return 'success';
  if (status === 'failed') return 'danger';
  if (status === 'partial' || status === 'interrupted') return 'warning';
  if (status === 'running') return 'info';
  return 'neutral';
}

export function resultLabel(t: T, status: string): string {
  if (status === 'refreshed') return t('成功');
  if (status === 'skipped') return t('跳过');
  return t('失败');
}

export function itemTone(status: string): BadgeTone {
  if (status === 'refreshed') return 'success';
  if (status === 'skipped') return 'neutral';
  return 'danger';
}

export function stamp(value: number | null | undefined): string {
  if (!value || !Number.isFinite(value)) return '—';
  try {
    return new Date(value).toLocaleString();
  } catch {
    return '—';
  }
}

export function shortStamp(value: number | null | undefined): string {
  if (!value || !Number.isFinite(value)) return '—';
  const date = new Date(value);
  const now = new Date();
  const pad = (n: number): string => String(n).padStart(2, '0');
  const hhmm = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  if (
    date.getFullYear() === now.getFullYear()
    && date.getMonth() === now.getMonth()
    && date.getDate() === now.getDate()
  ) {
    return hhmm;
  }
  return `${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${hhmm}`;
}

export function duration(t: T, ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return '—';
  return t('{{n}} 秒', { n: Number((ms / 1000).toFixed(1)) });
}

export function hasFailures(run: MaintenanceRunView): boolean {
  return run.status === 'failed' || run.status === 'partial' || run.failed > 0 || run.metadata?.status === 'failed';
}

/**
 * 一次执行结束后的提示文案（对齐「运行中 / 全部跳过 / 中断不能显示成功」）。
 * 即使 `failed` 计数为 0，`skipped` / `interrupted` / `running` 也不能说「已完成」。
 */
export function runOutcomeMessage(t: T, status: string, failures: boolean): string {
  if (status === 'running') return t('维护已开始，结果会自动更新，可离开此页');
  if (status === 'interrupted') return t('维护已中断，结果可能已部分生效，请查看明细');
  if (status === 'skipped') return t('维护已结束，本次全部跳过');
  if (failures) return t('维护已结束，有失败项，请查看明细');
  return t('维护已完成，结果已保存');
}

/** 提示色调：运行中=neutral(success toast 视作 started) / 跳过与中断=warning / 有失败=error。 */
export function runOutcomeTone(status: string, failures: boolean): 'success' | 'warning' | 'error' {
  if (status === 'running') return 'success';
  if (status === 'interrupted' || status === 'skipped') return 'warning';
  return failures ? 'error' : 'success';
}

/**
 * 后端/记录里的整句文案 → 本地化（对齐 A2A `maintenanceMessage` 的已知集合子集）。
 * 键必须是后端会原样返回的完整消息（本地化后拼进汇总/明细也不突兀）。
 * 三类插件检查的固定说明文案也在此登记，避免英文界面出现整句中文。
 */
export function maintenanceMessage(t: T, message: string): string {
  const known: Record<string, string> = {
    '已收到预热响应，已回查额度': t('已收到预热响应，已回查额度'),
    '已收到预热响应，额度回查未确认': t('已收到预热响应，额度回查未确认'),
    '指定窗口未满额或缺少明确的分组读数，未发送': t('指定窗口未满额或缺少明确的分组读数，未发送'),
    '排期已变更、处于冷却期或无法确认执行状态，未发送': t('排期已变更、处于冷却期或无法确认执行状态，未发送'),
    '无法核实当前配额，未发送': t('无法核实当前配额，未发送'),
    '请求后账号或路由发生变化，结果未确认': t('请求后账号或路由发生变化，结果未确认'),
    '账号或路由不可用，请重新确认排期': t('账号或路由不可用，请重新确认排期'),
    '账号或路由已变化，未发送': t('账号或路由已变化，未发送'),
    '运行器未就绪或账号准入失败，未发送': t('运行器未就绪或账号准入失败，未发送'),
    '预热响应未确认，请先核对额度，未自动重试': t('预热响应未确认，请先核对额度，未自动重试'),
    '凭证未过期或临期': t('凭证未过期或临期'),
    '已续期并确认凭证更新': t('已续期并确认凭证更新'),
    '账号已注销，跳过凭证维护': t('账号已注销，跳过凭证维护'),
    '账号未处于活动状态，跳过凭证刷新': t('账号未处于活动状态，跳过凭证刷新'),
    '账号无已保存凭证，跳过': t('账号无已保存凭证，跳过'),
    '账号正在登录或续期会话中，本次跳过': t('账号正在登录或续期会话中，本次跳过'),
    '未上报凭证有效期，跳过自动刷新': t('未上报凭证有效期，跳过自动刷新'),
    '账号已不存在，未执行维护': t('账号已不存在，未执行维护'),
    '账号状态已变更或正在续期中，本次跳过': t('账号状态已变更或正在续期中，本次跳过'),
    '凭证续期前置条件不满足，请检查账号状态': t('凭证续期前置条件不满足，请检查账号状态'),
    '插件登录运行器未就绪，无法续期凭证': t('插件登录运行器未就绪，无法续期凭证'),
    '凭证续期已取消': t('凭证续期已取消'),
    '凭证续期超时，请稍后重试': t('凭证续期超时，请稍后重试'),
    '账号凭证存储不可用': t('账号凭证存储不可用'),
    '该提供商不支持主动刷新凭证（没有续期手段）': t('该提供商不支持主动刷新凭证（没有续期手段）'),
    '任务正在执行中，请稍候': t('任务正在执行中，请稍候'),
    '刚刚已执行，请稍后重试': t('刚刚已执行，请稍后重试'),
    '该次维护尚未结束': t('该次维护尚未结束'),
    '没有可重试的失败项': t('没有可重试的失败项'),
    '已经是最新版本': t('已经是最新版本'),
    '维护记录不存在或已清理': t('维护记录不存在或已清理'),
    '未知的维护任务': t('未知的维护任务'),
    '已是最新版本': t('已是最新版本'),
    '使用固定模型清单': t('使用固定模型清单'),
    '插件未启用，跳过更新检查': t('插件未启用，跳过更新检查'),
    '目录中未找到该插件或条目未启用，无法检查更新': t('目录中未找到该插件或条目未启用，无法检查更新'),
    '该来源尚无目录快照，无法检查更新': t('该来源尚无目录快照，无法检查更新'),
    '来源配置已变更但目录快照未刷新，无法检查更新': t('来源配置已变更但目录快照未刷新，无法检查更新'),
    '目录条目类别与已安装版本不一致，无法检查更新': t('目录条目类别与已安装版本不一致，无法检查更新'),
    '版本无法解析，无法判定是否有更新': t('版本无法解析，无法判定是否有更新'),
    '更新判定缺少候选信息，无法报告更新': t('更新判定缺少候选信息，无法报告更新'),
    '没有已安装的原生插件，无需检查更新': t('没有已安装的原生插件，无需检查更新'),
    '未配置插件源，未执行目录刷新与更新检查': t('未配置插件源，未执行目录刷新与更新检查'),
    '当前没有已安装的脚本插件': t('当前没有已安装的脚本插件'),
    '尚未接入脚本安装清单（等待插件中心运行时提供真实安装数据）': t('尚未接入脚本安装清单（等待插件中心运行时提供真实安装数据）'),
    '已经是最新版本。': t('已经是最新版本。'),
    '发现新版本（可前往插件页更新）': t('发现新版本（可前往插件页更新）'),
  };
  if (Object.prototype.hasOwnProperty.call(known, message)) return known[message];
  const unconfirmedPrefix = '上次续期结果未确认，不会重放一次性刷新令牌；请到账号页重新登录';
  if (message.startsWith(unconfirmedPrefix)) {
    return t(unconfirmedPrefix) + message.slice(unconfirmedPrefix.length);
  }
  if (message.startsWith('请求处于冷却期')) return message;
  return message;
}

export function itemMessage(t: T, item: MaintenanceItemView, taskId?: string): string {
  if (item.fixed) return t('该提供商使用固定模型清单');
  if (item.message) return maintenanceMessage(t, item.message);
  if (item.status === 'refreshed') {
    if (taskId === 'credentialMaintenance') return t('已续期并确认凭证更新');
    if (taskId === 'modelRefresh') return t('已获取最新模型目录');
    if (taskId === 'updateCheck') return t('已完成版本检查');
    if (taskId === 'pluginCatalogCheck') return t('已完成原生目录检查');
    if (taskId === 'magpiePluginCheck') return t('已完成喜鹊清单刷新');
    if (taskId === 'installedScriptCheck') return t('已完成已安装脚本更新检查');
    return t('已刷新');
  }
  if (item.status === 'skipped') return t('本次无需更新，沿用现有状态');
  return t('未返回失败原因');
}

/** 思考/版本检查的结论短标签 → 本地化文案（识别失败时回退原文）。 */
export function changeLabelText(t: T, label: string): string {
  switch (label) {
    case '已是最新': return t('已是最新');
    case '检查失败': return t('检查失败');
    case '拉取失败': return t('拉取失败');
    case '自动更新失败': return t('自动更新失败');
    case '已停止支持': return t('已停止支持');
    case '信息异常': return t('信息异常');
    case '未在目录中': return t('未在目录中');
    case '已切换通道': return t('已切换通道');
    case '已关闭': return t('已关闭');
    case '已跳过': return t('已跳过');
    case '未接入': return t('未接入');
    case '无已安装脚本': return t('无已安装脚本');
    case '仓库不可访问': return t('仓库不可访问');
    case '目录已刷新': return t('目录已刷新');
    case '目录无变化': return t('目录无变化');
    case '目录刷新失败': return t('目录刷新失败');
    case '检查完成': return t('检查完成');
    case '未配置插件源': return t('未配置插件源');
    case '无已安装插件': return t('无已安装插件');
    case '未启用': return t('未启用');
    case '待核验': return t('待核验');
    case '来源不可信': return t('来源不可信');
    case '缺少快照': return t('缺少快照');
    case '快照过期': return t('快照过期');
    case '身份不匹配': return t('身份不匹配');
    case '需复核': return t('需复核');
    case '无法判定': return t('无法判定');
  }
  const found = /^发现 (.+)$/.exec(label);
  if (found) return t('发现 {{version}}', { version: found[1] });
  const upgraded = /^已升至 (.+)$/.exec(label);
  if (upgraded) return t('已升至 {{version}}', { version: upgraded[1] });
  const updatable = /^可更新 (.+)$/.exec(label);
  if (updatable) return t('可更新 {{version}}', { version: updatable[1] });
  const total = /^共 (\d+) 个$/.exec(label);
  if (total) return t('共 {{n}} 个', { n: total[1] });
  return label;
}

/**
 * 版本检查结论短标签（`current · → latest`）：只挑纯版本号，绝不把整句消息塞进表格列。
 * 对插件检查同时识别 `可更新 x.y.z`，原生目录检查的候选版本也走这条。
 */
export function versionSummary(item: MaintenanceItemView, taskId: string | undefined): string {
  const current = item.currentVersion?.trim();
  const latest = item.latestVersion?.trim();
  const label = item.changeLabel ?? '';
  const hasLatest = Boolean(latest) || /^可更新 .+/.test(label);
  if (current && hasLatest) {
    if (latest && latest !== current) return `${current} → ${latest}`;
    return current;
  }
  if (current) return current;
  if (latest) return latest;
  const match = /^可更新 (.+)$/.exec(label);
  return match && taskId !== 'modelRefresh' ? match[1] : '';
}

export function itemChange(t: T, item: MaintenanceItemView, taskId: string | undefined): string {
  if (taskId === 'credentialMaintenance') {
    if (item.status !== 'refreshed') return t('未变更');
    return item.expiresBefore && item.expiresAfter && item.expiresAfter > item.expiresBefore
      ? t('有效期已延长')
      : t('凭证已更新');
  }
  if (taskId === 'modelRefresh') {
    if (item.status !== 'refreshed') return t('未变更');
    return item.count == null ? '—' : t('{{n}} 个模型', { n: item.count });
  }
  if (taskId === 'accountWarmup' && !item.changeLabel) {
    return item.status === 'refreshed' ? t('已收到回复') : item.status === 'skipped' ? t('跳过') : t('未确认');
  }
  const label = item.changeLabel;
  if (!label) return item.status === 'refreshed' ? t('已完成') : t('未变更');
  if (label === '发现新版本') {
    return item.latestVersion
      ? t('发现新版本 {{version}}', { version: item.latestVersion })
      : t('发现新版本');
  }
  return changeLabelText(t, label);
}

export function targetColumnTitle(t: T, id: MaintenanceTaskId | string | undefined): string {
  if (id === 'updateCheck') return t('检查对象');
  if (id === 'pluginCatalogCheck' || id === 'installedScriptCheck') return t('插件');
  if (id === 'magpiePluginCheck') return t('插件 / 清单');
  return t('提供商');
}

export function scopeColumnTitle(t: T, id: MaintenanceTaskId | string | undefined): string {
  if (id === 'updateCheck') return t('更新通道');
  if (id === 'pluginCatalogCheck') return t('当前版本');
  if (id === 'magpiePluginCheck') return t('版本 / 来源');
  if (id === 'installedScriptCheck') return t('版本 / 来源');
  return t('账号');
}

export function changeColumnTitle(t: T, id: MaintenanceTaskId | string | undefined): string {
  if (id === 'credentialMaintenance') return t('凭证变化');
  if (id === 'modelRefresh') return t('模型目录');
  if (id === 'accountWarmup') return t('预热结果');
  return t('检查结果');
}
