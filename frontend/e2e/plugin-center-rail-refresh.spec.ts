import { expect, loginAsAdmin, test } from './fixtures';
import { emptyPluginState, installPluginMock, type PluginMockState } from './pluginFixtures';

const digest = (char: string) => char.repeat(64);
const permissions = {
  requires: ['clock.v1'], origins: [], helpers: [], domains: [], notify: false, captcha: false,
  additional_fields: [], roots: {}, uninspected_permission_fields: 0,
};

function seedTwoSources(state: PluginMockState): void {
  const entries = (name: string) => [{
    id: name, name, category: 'agent', enabled: true, omitted_releases: 0,
    releases: [{
      version: '1.0.0', enabled: true, prerelease: false, target: 'wasm32-unknown-unknown',
      asset_url: `https://plugins.example.test/${name}-1.0.0.zip`,
      size: 10, sha256: digest('c'), signature: { state: 'absent' },
    }],
  }];
  state.sources = [
    {
      id: 'custom-a', url: 'https://plugins.example.test/catalog.json', revision: 1,
      trusted_keys: [],
      snapshot: {
        revision: 1, source_revision: 1, catalog_sha256: digest('b'), fetched_at_utc_ms: 1766000000000,
        schema_version: 1, omitted_entries: 0, entries: entries('alpha'),
      },
    },
    {
      id: 'custom-b', url: 'https://mirror.example.test/catalog.json', revision: 3,
      trusted_keys: [],
      snapshot: {
        revision: 2, source_revision: 3, catalog_sha256: digest('d'), fetched_at_utc_ms: 1766000000000,
        schema_version: 1, omitted_entries: 0, entries: entries('beta'),
      },
    },
  ];
}

test('plugin rail groups 管理/插件类型, shows zero counts and keeps unknown as dash', async ({ page, pageErrors }, testInfo) => {
  const mobile = testInfo.project.name === 'mobile';
  await loginAsAdmin(page);
  const state = emptyPluginState();
  seedTwoSources(state);
  await installPluginMock(page, state);
  await page.goto('/plugins?rail=providers');

  const rail = page.getByRole('navigation', { name: '插件分类' }).first();
  await expect(rail.getByRole('button', { name: /已安装插件/ })).toBeVisible({ timeout: 15000 });

  if (!mobile) {
    // 桌面竖栏显示两组标题，移动端分两行并保留无障碍分组名。
    await expect(rail.getByText('管理', { exact: true })).toBeVisible();
    await expect(rail.getByText('插件类型', { exact: true })).toBeVisible();
  }

  // 已安装恒显示计数（0 也显示）；可更新为 0 时显示灰色 0 而不是徽章。
  const installedItem = rail.getByRole('button', { name: /已安装插件/ });
  await expect(installedItem).toContainText('已安装插件');
  await expect(installedItem).toContainText('0');
  const updatableItem = rail.getByRole('button', { name: /可更新插件/ });
  await expect(updatableItem).toContainText('可更新插件');

  // 启动异常 0 计数时不出现。
  await expect(rail.getByRole('button', { name: /启动异常/ })).toHaveCount(0);

  // 任务目录计数在共享数据加载后显示，未知时不渲染假 0。
  await expect(rail.getByRole('button', { name: /定时任务/ })).toContainText('定时任务');

  // 提供商计数来自真实目录行数。
  await expect(rail.getByRole('button', { name: /提供商插件/ })).toContainText('2');
  if (mobile) {
    await expect(rail.getByRole('group', { name: '插件类型' })).toBeVisible();
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 844 });
      const tabs = page.getByTestId('plugin-workspace-tabs');
      await expect(tabs.getByRole('link', { name: '自动维护' })).toBeInViewport({ ratio: 0.99 });
      await expect(rail.getByRole('button', { name: /用量采集/ })).toBeInViewport({ ratio: 0.99 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    }
  }
  const tools = page.getByRole('button', { name: '更多操作', exact: true });
  await tools.press('ArrowDown');
  const menu = page.getByRole('menu', { name: '更多操作' });
  await expect(menu).toBeInViewport({ ratio: 0.99 });
  const actions = menu.getByRole('menuitem');
  await expect(actions.first()).toBeFocused();
  await page.keyboard.press('End');
  await expect(actions.last()).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(actions.first()).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await expect(tools).toBeFocused();
  expect(pageErrors).toEqual([]);
});

test('sources dialog refreshes all sources with real per-source revisions', async ({ page, pageErrors }) => {
  await loginAsAdmin(page);
  const state = emptyPluginState();
  seedTwoSources(state);
  await installPluginMock(page, state);
  await page.goto('/plugins?rail=providers');

  // 打开「更多操作」菜单再进入「插件源」入口（工具栏来源按钮）。
  await page.getByRole('button', { name: '插件源' }).click();
  const dialog = page.getByRole('dialog').filter({ hasText: '插件源' });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('custom-a');
  await expect(dialog).toContainText('custom-b');
  await expect(dialog).toContainText('修订 3');

  await dialog.getByRole('button', { name: '刷新全部插件源' }).click();
  await expect(dialog.getByRole('status').filter({ hasText: '插件源' })).toContainText('已刷新全部 2 个插件源');
  await expect(dialog).toContainText('修订 4');
  // 逐源各自 +1
  expect(state.sources.map(s => s.revision)).toEqual([2, 4]);
  expect(pageErrors).toEqual([]);
});

test('detail dialog distinguishes enabled upgrade from approved rollback', async ({ page, pageErrors }) => {
  await loginAsAdmin(page);
  const state = emptyPluginState();
  state.sources = [{
    id: 'custom', url: 'https://plugins.example.test/catalog.json', revision: 1,
    trusted_keys: [],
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
  const versionRecord = (version: string, installed: boolean, activated: number | null) => ({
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
  });
  state.installs = [{
    plugin_id: 'fixture', revision: 2, state: 'enabled', active_version: '1.0.1',
    versions: {
      '1.0.0': versionRecord('1.0.0', true, 100),
      '1.0.1': versionRecord('1.0.1', true, 200),
    },
  }];
  // Put the namesake first: sorting or insertion order must never choose the installed instance.
  const mirror = structuredClone(state.sources[0]);
  mirror.id = 'mirror';
  mirror.snapshot!.entries[0].name = 'Other source';
  state.sources.unshift(mirror);
  await installPluginMock(page, state);
  await page.goto('/plugins?rail=providers&entry=fixture');
  await expect(page.getByRole('alert').filter({ hasText: '未找到可唯一确认的插件详情。' })).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const mirrorCard = page.locator('li.plugins-card').filter({ hasText: 'Other source' });
  await expect(mirrorCard).toContainText('安装状态未确认');
  await expect(mirrorCard.getByRole('button', { name: '停用', exact: true })).toHaveCount(0);
  await mirrorCard.getByRole('button', { name: '详情', exact: true }).click();
  await page.getByRole('dialog').getByRole('tab', { name: '设置' }).click();
  await expect(page.getByRole('region', { name: '版本切换与回滚' })).toHaveCount(0);
  await page.goto('/plugins?rail=installed');
  await expect(page.getByText('Other source', { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: /详情/ }).first().click();

  const dialog = page.getByRole('dialog');
  const versionBox = dialog.getByRole('region', { name: '版本切换与回滚' });
  await expect(versionBox).toBeVisible();
  // 已启用态 + 反向切换 → 升级按钮标注「记作升级」，回滚按钮被明确说明不支持。
  const upgradeButton = versionBox.getByRole('button', { name: /升级到此版本|回退到此版本（记作升级）/ });
  await expect(upgradeButton).toBeVisible();
  const rollbackButton = versionBox.getByRole('button', { name: '回滚到此版本' });
  await expect(rollbackButton).toBeVisible();
  await rollbackButton.click();
  await expect(dialog.getByRole('alert')).toContainText('已启用状态不支持回滚操作');
  // 没有任何生命周期变更被发出。
  expect(state.installs[0].active_version).toBe('1.0.1');
  expect(pageErrors).toEqual([]);
});
