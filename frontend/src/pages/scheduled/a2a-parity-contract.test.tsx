// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * A2A v3.7.4 定时任务页 1:1 守卫（源码标记契约，对照 docs/a2a-scheduled-parity.md）。
 * 降级项必须保持「禁用 + 原因」，不许伪造代理 / 通知 / 商店数据。
 */

const read = (p: string): string => readFileSync(join(__dirname, '..', p), 'utf8');
const files = ['ScheduledJobsTable', 'ScheduledPluginsTab', 'ScheduledJobConfigDialog', 'ScheduledJobHistoryDialog', 'ScheduledJobDeleteDialog']
  .map((f) => read(`scheduled/${f}.tsx`)).join('\n');
const page = read('ScheduledTasksPage.tsx');
const all = page + files;

describe('scheduled tasks page 1:1 with A2A', () => {
  it('keeps the two-tab structure and URL sync', () => {
    expect(all).toContain('定时任务视图切换');
    expect(all).toMatch(/['"]tab['"]/);
    expect(all).toMatch(/['"]plugin['"]/);
  });

  it('keeps toolbar, filters, dialogs and empty states', () => {
    for (const marker of [
      '按状态筛选', '按插件筛选', '还没有定时任务', '没有匹配的任务', '快捷预设', '超时（秒）',
      '定时规则（Cron）', '脚本参数与调试', '保存配置', '没有符合筛选条件的任务插件',
    ]) expect(all, marker).toContain(marker);
  });

  it('keeps degraded items explicit (disabled + reason), never fake', () => {
    for (const marker of [
      'AIGX 没有任务网络代理池', 'AIGX 通知中心未启用或未配置可用渠道', '官方商店暂无可用任务插件',
      '草稿 · 未批准', '结果未知',
    ]) expect(all, marker).toContain(marker);
  });

  it('keeps running-job polling that skips hidden tabs', () => {
    expect(all).toContain('document.hidden');
    expect(all).toContain('2000');
  });
});
