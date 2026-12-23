// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * A2A v3.7.4 自动维护页 1:1 守卫（源码标记契约，对照 docs/a2a-maintenance-parity.md）。
 * 参照：ui-shared/maintenance-panel.tsx。任何一项被删都说明 parity 回退。
 */

const read = (p: string): string => readFileSync(join(__dirname, '..', p), 'utf8');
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
});
