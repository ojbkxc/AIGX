import { expect, loginAsAdmin, test } from './fixtures';
import { emptyPluginState, installPluginMock, type InstallVersionMock, type PluginMockState } from './pluginFixtures';

const digest = (char: string) => char.repeat(64);
const permissions = {
  requires: ['clock.v1'], origins: [], helpers: [], domains: [], notify: false, captcha: false,
  additional_fields: [], roots: {}, uninspected_permission_fields: 0,
};

function versionRecord(version: string, installed: boolean, activated: number | null): InstallVersionMock {
  return {
    version, package_kind: 'provider_wasm', category: 'agent',
    verification_state: 'unsigned', signature_state: 'unsigned',
    archive_sha256: digest('c'), archive_bytes: 10,
    module_sha256: digest('d'), module_bytes: 8,
    source_id: 'custom', source_revision: 1, snapshot_revision: 1, catalog_sha256: digest('b'),
    signature_detail: 'not_declared', permissions, permissions_digest: digest('e'),
    approval: {
      approved_by: 'admin', approved_at_utc_ms: 1000, revision: 1,
      permissions_digest: digest('e'), archive_sha256: digest('c'), module_sha256: digest('d'),
      signature_state: 'unsigned', permission_change_confirmed: false,
    },
    installed, installed_at_utc_ms: installed ? 2000 : null, last_activated_at_utc_ms: activated,
  };
}

function seedSource(state: PluginMockState): void {
  state.sources = [{
    id: 'custom', url: 'https://plugins.example.test/catalog.json', revision: 1,
    trusted_keys: [{ key_id: 'release-key', public_key: 'a'.repeat(64) }],
    snapshot: {
      revision: 1, source_revision: 1, catalog_sha256: digest('b'), fetched_at_utc_ms: 1766000000000,
      schema_version: 2, omitted_entries: 0,
      entries: [{
        id: 'fixture', name: 'Fixture', category: 'agent', enabled: true, omitted_releases: 0,
        releases: ['1.0.0', '1.0.1'].map(version => ({
          version, enabled: true, prerelease: false, target: 'wasm32-unknown-unknown',
          asset_url: `https://plugins.example.test/fixture-${version}.zip`,
          size: 10, sha256: digest('c'), signature: { state: 'absent' },
        })),
      }],
    },
  }];
}

test('gallery detail modal runs installed lifecycle actions and shows real source metadata', async ({ page, pageErrors }) => {
  await loginAsAdmin(page);
  const state = emptyPluginState();
  seedSource(state);
  state.installs = [{
    plugin_id: 'fixture', revision: 2, state: 'enabled', active_version: '1.0.0',
    versions: {
      '1.0.0': versionRecord('1.0.0', true, 100),
      '1.0.1': versionRecord('1.0.1', false, null),
    },
  }];
  await installPluginMock(page, state);
  await page.goto('/plugin-installations');
  await page.getByRole('button', { name: 'Fixture' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('region', { name: '来源信息' })).toContainText('https://plugins.example.test/catalog.json');
  await expect(dialog.getByRole('region', { name: '来源信息' })).toContainText('release-key');
  const installed = dialog.getByRole('region', { name: '已安装状态' });
  await expect(installed).toContainText('当前启用版本：1.0.0');
  await expect(installed.getByRole('button', { name: '升级到此版本' })).toBeVisible();

  await installed.getByRole('button', { name: '升级到此版本' }).click();
  await expect(installed).toContainText('当前启用版本：1.0.1');
  await installed.getByRole('button', { name: '回滚到此版本' }).click();
  await page.getByRole('button', { name: '确认回滚' }).click();
  await expect(installed).toContainText('当前启用版本：1.0.0');
  await installed.getByRole('button', { name: '禁用插件' }).click();
  await expect(page.getByRole('region', { name: '停用与卸载影响' })).toBeVisible();
  await page.getByRole('button', { name: '确认停用' }).click();
  await expect(installed).toContainText('已禁用');
  await installed.getByRole('button', { name: '卸载插件' }).click();
  await expect(page.getByRole('region', { name: '停用与卸载影响' })).toBeVisible();
  await page.getByRole('button', { name: '确认卸载' }).click();
  await expect(installed).toContainText('此插件已卸载。');
  expect(state.installs[0].state).toBe('uninstalled');
  expect(pageErrors).toEqual([]);
});

test('batch selection lists targets in order and executes enable/disable/rollback/uninstall sequentially', async ({ page, pageErrors }) => {
  await loginAsAdmin(page);
  const state = emptyPluginState();
  state.installs = [
    {
      plugin_id: 'alpha', revision: 2, state: 'enabled', active_version: '2.0.0',
      versions: {
        '1.0.0': versionRecord('1.0.0', true, 10),
        '2.0.0': versionRecord('2.0.0', true, 20),
      },
    },
    {
      plugin_id: 'beta', revision: 2, state: 'enabled', active_version: '1.0.0',
      versions: { '1.0.0': versionRecord('1.0.0', true, 5) },
    },
    {
      plugin_id: 'gamma', revision: 1, state: 'approved', active_version: null,
      versions: {
        '1.0.0': versionRecord('1.0.0', false, null),
        '1.0.1': versionRecord('1.0.1', false, null),
      },
    },
  ];
  await installPluginMock(page, state);
  const writes: string[] = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (request.method() === 'POST' && path.startsWith('/api/plugins/installs/')) writes.push(path);
  });
  await page.goto('/plugin-installations');
  const batch = page.getByRole('region', { name: '批量管理' });
  await expect(batch.getByRole('button', { name: '批量停用' })).toBeDisabled();

  await page.getByLabel('选择插件 alpha').check();
  await page.getByLabel('选择插件 beta').check();
  await expect(batch.getByRole('status')).toContainText('已选 2 个插件');
  await batch.getByRole('button', { name: '批量停用' }).click();
  const confirm = page.getByRole('dialog');
  await expect(confirm).toContainText('将按以下顺序逐个执行 2 个插件操作：');
  const confirmItems = confirm.getByRole('listitem');
  await expect(confirmItems.nth(0)).toContainText('alpha');
  await expect(confirmItems.nth(0)).toContainText('停用');
  await expect(confirmItems.nth(1)).toContainText('beta');
  expect(writes).toEqual([]);
  await confirm.getByRole('button', { name: '确认批量停用' }).click();
  await expect(page.getByText('已批量完成 2 个插件操作：成功 2 个，失败 0 个。')).toBeVisible();
  expect(writes).toEqual(['/api/plugins/installs/alpha/disable', '/api/plugins/installs/beta/disable']);
  expect(state.installs[0].state).toBe('disabled');
  expect(state.installs[1].state).toBe('disabled');
  const report = page.getByRole('status', { name: '批量操作结果' });
  await expect(report).toContainText('alpha');
  await expect(report).toContainText('beta');

  await page.getByLabel('选择插件 gamma').check();
  await page.getByLabel('选择插件 alpha').check();
  await batch.getByRole('button', { name: '批量启用' }).click();
  const enableItems = page.getByRole('dialog').getByRole('listitem');
  await expect(enableItems.nth(0)).toContainText('alpha');
  await expect(enableItems.nth(0)).toContainText('2.0.0');
  await expect(enableItems.nth(1)).toContainText('gamma');
  await expect(enableItems.nth(1)).toContainText('1.0.1');
  await page.getByRole('button', { name: '取消' }).click();

  await page.getByLabel('选择插件 alpha').uncheck();
  await page.getByLabel('选择插件 gamma').uncheck();
  await page.getByLabel('选择插件 alpha').check();
  await batch.getByRole('button', { name: '批量回滚' }).click();
  await expect(page.getByRole('dialog').getByRole('listitem')).toContainText('1.0.0');
  await page.getByRole('button', { name: '取消' }).click();

  await batch.getByRole('button', { name: '批量卸载' }).click();
  await expect(page.getByRole('dialog')).toContainText('卸载将清除已批准版本；不影响原生请求和其他插件。');
  await page.getByRole('button', { name: '取消' }).click();
  expect(pageErrors).toEqual([]);
});

test('runtime capacity panel loads on demand and saves manual settings with revision CAS', async ({ page, pageErrors }) => {
  await loginAsAdmin(page);
  const state = emptyPluginState();
  await installPluginMock(page, state);
  const capacityRequests: { method: string; body?: unknown }[] = [];
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/api/plugins/capacity') {
      capacityRequests.push({
        method: request.method(),
        body: request.postData() ? JSON.parse(request.postData()!) : undefined,
      });
    }
  });
  await page.goto('/plugin-installations');
  await expect(page.getByRole('heading', { name: '已安装插件与版本' })).toBeVisible();
  expect(capacityRequests).toEqual([]);

  await page.getByRole('button', { name: '展开运行容量' }).click();
  await expect(page.getByText('3 / 512')).toBeVisible();
  await page.getByRole('combobox', { name: '运行容量' }).selectOption('manual');
  await page.getByLabel('对话并发上限').fill('1200');
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.getByText('运行容量已保存')).toBeVisible();
  const patch = capacityRequests.find(request => request.method === 'PATCH');
  expect(patch?.body).toMatchObject({ revision: 'a'.repeat(64), settings: { mode: 'manual', maxConversations: 1200 } });
  expect(state.capacity.settings.maxConversations).toBe(1200);
  expect(state.capacity.settings.mode).toBe('manual');
  expect(pageErrors).toEqual([]);
});

test('narrow viewport keeps gallery detail, batch controls and capacity usable', async ({ page, pageErrors }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await loginAsAdmin(page);
  const state = emptyPluginState();
  seedSource(state);
  state.installs = [{
    plugin_id: 'fixture', revision: 2, state: 'enabled', active_version: '1.0.0',
    versions: { '1.0.0': versionRecord('1.0.0', true, 100) },
  }];
  await installPluginMock(page, state);
  await page.goto('/plugin-installations');
  const batch = page.getByRole('region', { name: '批量管理' });
  await expect(batch).toBeVisible();
  await page.getByLabel('选择插件 fixture').check();
  await expect(batch.getByRole('button', { name: '批量停用' })).toBeEnabled();

  await page.getByRole('button', { name: 'Fixture' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('region', { name: '已安装状态' })).toContainText('当前启用版本：1.0.0');
  const box = await dialog.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.width).toBeLessThanOrEqual(390);
  await dialog.getByRole('button', { name: '关闭' }).click();
  await page.getByRole('button', { name: '展开运行容量' }).click();
  await expect(page.getByRole('button', { name: '保存', exact: true })).toBeVisible();
  expect(pageErrors).toEqual([]);
});

test('plugin categories isolate records, catalog families and local inspection', async ({ page, pageErrors }) => {
  await loginAsAdmin(page);
  const state = emptyPluginState();
  seedSource(state);
  const entries = state.sources[0].snapshot!.entries;
  entries.push({ ...entries[0], id: 'timer', name: 'Timer', category: 'scheduled_task' },
    { ...entries[0], id: 'meter', name: 'Meter', category: 'local_collector' });
  state.installs = [{
    plugin_id: 'fixture', revision: 2, state: 'enabled', active_version: '1.0.0',
    versions: { '1.0.0': { ...versionRecord('1.0.0', true, 100), source_id: 'other' } },
  }];
  await installPluginMock(page, state);
  await page.goto('/plugin-installations');
  const choose = (name: string) => page.getByRole('navigation', { name: '插件分类' }).getByRole('link', { name }).click();
  await page.getByRole('button', { name: 'Fixture' }).click();
  await expect(page.getByRole('dialog')).not.toContainText('当前启用版本：1.0.0');
  await page.keyboard.press('Escape');
  await choose('已安装插件');
  await expect(page.getByText('当前启用版本：1.0.0').first()).toBeVisible();
  await choose('可更新插件');
  await expect(page.getByText('暂无已核验的更新。')).toBeVisible();
  await choose('启动异常');
  await expect(page.getByText(/无法确认启动异常/)).toBeVisible();
  await choose('定时任务插件');
  await expect(page.getByRole('link', { name: '返回插件页' })).toHaveAttribute('href', '/plugins?rail=scheduled');
  await expect(page.getByRole('button', { name: 'Timer' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Meter' })).toHaveCount(0);
  await choose('用量采集插件');
  await expect(page.getByRole('link', { name: '返回插件页' })).toHaveAttribute('href', '/plugins?rail=collectors');
  await expect(page.getByRole('link', { name: '目录与同步' })).toHaveAttribute('href', '/plugins?rail=collectors&panel=sync');
  await expect(page.getByRole('button', { name: 'Meter' })).toBeVisible();
  await choose('安装与来源');
  await page.getByText('本地文件检查（不会安装）').click();
  await expect(page.getByRole('heading', { name: '插件文件检查' })).toBeVisible();
  expect(pageErrors).toEqual([]);
});
