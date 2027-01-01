// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

/**
 * A2A v3.7.6 自动维护页 parity 守卫（源码标记契约，对照 docs/a2a-maintenance-parity.md）。
 * 参照：ui-shared/maintenance-panel.tsx。可见区块被删说明 parity 回退；
 * 账号预热走独立确认路径，全局额度查询策略尚无消费者。
 */

const read = (p: string): string => readFileSync(join(__dirname, '..', p), 'utf8');
const readRepo = (...p: string[]): string => readFileSync(resolve(__dirname, '../../../..', ...p), 'utf8');
const dir = ['MaintenancePage.tsx', 'MaintenanceSummary.tsx', 'MaintenanceRecords.tsx', 'MaintenanceSettingsDialog.tsx', 'MaintenanceDetailDialog.tsx']
  .map((f) => read(`maintenance/${f}`)).join('\n');
const shell = read('Maintenance.tsx');

describe('maintenance page 1:1 with A2A', () => {
  it('keeps every A2A visible block', () => {
    for (const marker of [
      '刷新记录', '维护设置', '维护项目', '执行记录', '重置筛选', '全部维护项', '全部触发方式', '全部结果',
      '手动触发', '自动触发', '失败重试', '仅重试失败项', '仅重试这一项', '执行明细', '保存设置',
      '执行间隔（分钟）', '跟随「软件检查更新」计划', '冷却至 {{time}}', '暂无维护记录，首次执行后会自动保存',
      '没有符合筛选条件的维护记录',
    ]) expect(dir, marker).toContain(marker);
  });

  it('keeps the A2A data-flow semantics (polling, debounce, stale history)', () => {
    expect(dir).toContain('20_000');
    expect(dir).toContain('2_000');
    expect(dir).toContain('visibilitychange');
    expect(dir).toContain('}, 300);');
    expect(dir).toContain('无法刷新维护记录，显示的是 {{time}} 的历史数据');
  });

  it('never fabricates data: secrets note and no hard-coded metrics', () => {
    expect(dir).toContain('不展示密钥或令牌');
    expect(dir).not.toMatch(/Math\.random\(/);
  });

  it('keeps the advanced tools <details> open by default (e2e-browser relies on it)', () => {
    expect(shell).toMatch(/<details className="maintenance-advanced" open>/);
    expect(shell).toContain('PluginMaintenanceSnapshots');
    expect(shell).toContain('PluginPreviewPanel');
  });

  it('never offers a saveable global usage schedule when no sweep consumer exists', () => {
    const page = read('maintenance/MaintenancePage.tsx');
    // 后端 PUT 非空补丁返回 400（无定时消费者），前端不得再挂载可保存的调度弹窗入口。
    expect(page).not.toContain('UsageScheduleDialog');
    expect(page).not.toContain('usageScheduleOpen');
    expect(page).toContain('额度查询调度当前未执行');
    expect(page).toContain('本版本未接入全局补查');
    const usageRs = readRepo('src', 'api', 'admin', 'usage_schedule.rs');
    expect(usageRs).toContain('ensure_patch_executable(&patch)');
    expect(usageRs).toContain('StatusCode::BAD_REQUEST');
  });

  it('requires separate warmup configuration and dispatch (installedScriptCheck is not a substitute)', () => {
    const maintenanceRs = readRepo('src', 'maintenance', 'mod.rs');
    expect(maintenanceRs).toContain('accountWarmup`（账号预热）在 AIGX 未实现');
    expect(maintenanceRs).toContain('!ALL_TASKS.contains(&"accountWarmup")');
    expect(maintenanceRs).toContain('!is_maintenance_task("accountWarmup")');
    // The generic scheduler cannot submit chargeable chat requests.
    const routes = readRepo('src', 'api', 'admin', 'maintenance.rs');
    expect(routes).toContain('get(provider_accounts::warmup_config).put(provider_accounts::warmup_save)');
    expect(routes).toContain('post(provider_accounts::warmup_manual)');
    expect(read('accounts/api.ts')).toContain('/api/maintenance/warmup/manual');
    expect(dir).toContain('AccountWarmupDialog');
    expect(dir).toContain("detail.taskId !== 'accountWarmup'");
    const constBlock = maintenanceRs.slice(
      maintenanceRs.indexOf('pub const ALL_TASKS'),
      maintenanceRs.indexOf('];', maintenanceRs.indexOf('pub const ALL_TASKS')),
    );
    expect(constBlock).not.toContain('accountWarmup');
    const doc = readRepo('docs', 'a2a-maintenance-parity.md');
    expect(doc).toContain('accountWarmup');
    expect(doc).toContain('未实现（明确非目标 / 架构差异）');
    expect(doc).not.toContain('本轮执行环境未找到 A2A 源码目录');
  });

  it('shares one persisted autoUpdate switch between maintenance settings and the plugin settings dialog', () => {
    const tasksRs = readRepo('src', 'scheduled_tasks', 'mod.rs');
    expect(tasksRs).toContain('if patch.auto_update.is_some() && id != TASK_PLUGIN_CATALOG_CHECK');
    expect(tasksRs).toContain('set_auto_update(state, auto_update)');
    expect(tasksRs).not.toContain('不支持自动升级：当前版本仅检查并报告可更新');
    const handlerRs = readRepo('src', 'api', 'admin', 'scheduled_tasks.rs');
    expect(handlerRs).toContain('patch.auto_update = Some(flag)');
    expect(handlerRs).toContain('Err(message) => Err(error_response(&message, StatusCode::BAD_REQUEST))');
    // UI 的自动更新开关绑定 autoUpdate，并在保存时随 PATCH 发送
    const settingsDialog = read('maintenance/MaintenanceSettingsDialog.tsx');
    expect(settingsDialog).toContain('autoUpdate: task.autoUpdate === true');
    expect(settingsDialog).toContain('if (autoUpdateChanged) body.autoUpdate = draft.autoUpdate');
    expect(settingsDialog).toContain('onChange={(autoUpdate) => patch(task.id, { autoUpdate })}');
    expect(settingsDialog).not.toContain('未启用（当前版本仅检查并报告可更新）');
    // 真实后端 E2E：PATCH {autoUpdate:true} 被接受并读回 true，再关回去
    const e2e = readRepo('tests', 'e2e', 'plugin-lifecycle.mjs');
    expect(e2e).toContain("'/api/scheduled-tasks/pluginCatalogCheck', { autoUpdate: true }");
    expect(e2e).toContain("assert.equal(autoUpdateEnabled.autoUpdate, true");
    expect(e2e).toContain("assert.equal(autoUpdateDisabled.autoUpdate, false");
  });
});
