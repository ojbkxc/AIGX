import { expect, loginAsAdmin, test } from './fixtures';

/**
 * 自动维护页（/maintenance）落地 A2A v3.7.4 对齐点：
 *   · 明细「账号/版本/来源」列对插件检查显示 current → latest 版本摘要；
 *   · 明细状态分段筛选（全部/失败/成功/跳过）带计数；
 *   · 任务卡优先显示后端 scheduleSummary 调度摘要。
 * 全部走前端静态服务 + 路由 mock，不依赖真实后端。
 */
const startedAt = Date.parse('2026-12-20T06:30:00Z');

const tasks = [
  {
    id: 'installedScriptCheck', label: '已安装脚本更新检查', description: '对照喜鹊清单检查已安装脚本插件是否有新版本',
    unit: 'minutes', runner: 'backend', enabled: true, interval: 360, min: 1, max: 1440,
    defaultInterval: 360, running: false, lastRunAt: startedAt + 1000, lastAttemptAt: startedAt,
    lastSuccessAt: startedAt + 1000, lastResult: '成功 0 项，跳过 2，失败 1', lastError: null,
    retryAt: null, nextRunAt: null, canRun: true, scheduleSummary: '每日 09:00',
  },
];

const items = [
  {
    id: '0', provider: 'alpha', providerLabel: 'Alpha 插件', status: 'refreshed',
    accountName: null, accountId: null, changeLabel: '目录已刷新', currentVersion: '1.0.0', latestVersion: '1.0.2',
    message: '发现新版本 1.0.2（当前 1.0.0，来源 custom）；仅检查，未自动升级，请前往安装管理确认更新',
  },
  {
    id: '1', provider: 'beta', providerLabel: 'Beta 插件', status: 'failed',
    accountName: 'Beta 脚本', accountId: 'beta', changeLabel: '快照过期', message: '目录快照已过期，未评估更新',
  },
  {
    id: '2', provider: 'gamma', providerLabel: 'Gamma 插件', status: 'skipped',
    accountName: null, accountId: null, changeLabel: '已是最新', currentVersion: '2.3.4', message: '已经是最新版本',
  },
];

test('maintenance detail shows plugin versions, status filter counts and schedule summary', async ({ page }) => {
  await loginAsAdmin(page);
  await page.route('**/api/maintenance**', async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() === 'GET' && path === '/api/maintenance') {
      await route.fulfill({ json: { success: true, data: {
        tasks,
        latest: { installedScriptCheck: {
          id: 'run-1', taskId: 'installedScriptCheck', source: 'manual', retryOf: null,
          startedAt, finishedAt: startedAt + 1000, durationMs: 1000, status: 'partial',
          refreshed: 1, skipped: 1, failed: 1, total: 3, error: null, metadata: null,
        } },
        records: { items: [{
          id: 'run-1', taskId: 'installedScriptCheck', source: 'manual', retryOf: null,
          startedAt, finishedAt: startedAt + 1000, durationMs: 1000, status: 'partial',
          refreshed: 1, skipped: 1, failed: 1, total: 3, error: null, metadata: null,
        }], total: 1, offset: 0, limit: 10 },
        retentionDays: 30, maxRecords: 2000,
      } } });
      return;
    }
    if (request.method() === 'GET' && path === '/api/maintenance/records/run-1') {
      await route.fulfill({ json: { success: true, data: {
        id: 'run-1', taskId: 'installedScriptCheck', source: 'manual', retryOf: null,
        startedAt, finishedAt: startedAt + 1000, durationMs: 1000, status: 'partial',
        refreshed: 1, skipped: 1, failed: 1, total: 3, error: null, metadata: null,
        results: items,
      } } });
      return;
    }
    await route.fulfill({ status: 404, json: { success: false, error: 'unmocked maintenance endpoint' } });
  });
  await page.goto('/maintenance');
  // 任务卡显示后端调度摘要，而不是只显示「每 360 分钟」
  await expect(page.getByText('每日 09:00')).toBeVisible();
  const taskCard = page.locator('.mm-task-item');
  await expect(taskCard).toHaveCount(1);
  await expect(taskCard).not.toContainText('每 360 分钟');

  // 打开最近一次记录明细（有失败项时默认筛到「失败」）
  await page.getByRole('button', { name: '查看明细' }).first().click();
  const dialog = page.getByRole('dialog');
  // 状态分段计数：全部=3 失败=1
  await expect(dialog.getByRole('tab', { name: /全部\s*3/ })).toBeVisible();
  await expect(dialog.getByRole('tab', { name: /失败\s*1/ })).toBeVisible();
  // 默认筛到失败项，只显示 Beta 的原因
  await expect(dialog.getByText('目录快照已过期，未评估更新')).toBeVisible();
  // 版本列显示 current → latest（切回全部）
  await dialog.getByRole('tab', { name: /全部/ }).click();
  await expect(dialog.getByText('1.0.0 → 1.0.2')).toBeVisible();
  await expect(dialog.getByText('2.3.4')).toBeVisible();
});
