import { cleanup, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MagpieCatalogEntry } from '../../api/magpieCatalog';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (value: string, opts?: Record<string, unknown>) => (opts?.count !== undefined && value.includes('{{count}}') ? value.replace('{{count}}', String(opts.count)) : value) }),
}));

const sampleMagpie: MagpieCatalogEntry = {
  id: 'm1', name: 'magpie-one', label: '喜鹊一', version: '2.0.0', providers: ['p'], source: 'magpie',
  selector: 'latest', publisher: 'official', tier: 'official', kind: 'provider', installable: false,
  unavailable_reason: null, repository: null, repository_url: null, stars: 12, downloads: 99,
  summary: { zh: '摘要' }, icon_url: null, blocked_reason: null, aigx_install_supported: false,
};

let magpieResource: { kind: 'ready'; catalog: { entries: MagpieCatalogEntry[]; counts: { total: number }; refreshing: boolean } } | { kind: 'error' };

vi.mock('../../components/plugins/useMagpieCatalog', () => ({
  useMagpieCatalog: () => ({
    resource: magpieResource,
    refreshing: false,
    refreshError: undefined,
    refresh: () => undefined,
    reload: () => undefined,
  }),
}));

vi.mock('../../api/pluginCenter', () => ({
  listPluginSources: () => Promise.resolve([
    {
      id: 'official', url: 'https://x/official.json', revision: 1, trusted_keys: [],
      snapshot: {
        revision: 1, source_revision: 1, catalog_sha256: 'x', fetched_at_utc_ms: 0, schema_version: 1,
        omitted_entries: 0, upstream_discovery: { feed_kind: 'official' },
        entries: [
          { id: 'alpha', name: 'Alpha', category: 'provider', enabled: true, omitted_releases: 0, releases: [{ version: '1.0.0', enabled: true }] },
        ],
      },
    },
  ]),
  listPluginInstalls: () => Promise.resolve([
    { plugin_id: 'alpha', revision: 1, state: 'enabled', active_version: '1.0.0', versions: { '1.0.0': { installed: true } }, updatable: false },
  ]),
}));

import { PluginsPage } from './PluginsPage';

afterEach(() => { cleanup(); vi.clearAllMocks(); });

function renderAt(entry = '/plugins') {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <PluginsPage />
    </MemoryRouter>,
  );
}

// 桌面 + 移动各有一份同名 rail；取第一份（桌面）。
function desktopRail(): HTMLElement {
  return screen.getAllByRole('navigation', { name: '插件分类' })[0];
}

describe('PluginsPage（插件主页面）', () => {
  it('renders six-type rail with real installed/providers counts', async () => {
    magpieResource = { kind: 'ready', catalog: { entries: [sampleMagpie], counts: { total: 1 }, refreshing: false } };
    renderAt();
    await screen.findByText('Alpha');
    const rail = desktopRail();
    const item = (label: string) => within(rail).getByText(label).closest('button');
    // installed(1) / providers(2: alpha + magpie) — real counts, not fabricated.
    expect(within(item('已安装插件') as HTMLElement).getByText('1')).toBeTruthy();
    expect(within(item('提供商插件') as HTMLElement).getByText('2')).toBeTruthy();
    // error rail hidden (count 0)
    expect(within(rail).queryByText('启动异常')).toBeNull();
  });

  it('magpie card disables install with explicit host reason (no fake action)', async () => {
    magpieResource = { kind: 'ready', catalog: { entries: [sampleMagpie], counts: { total: 1 }, refreshing: false } };
    renderAt('/plugins?rail=providers');
    const card = (await screen.findByText('喜鹊一')).closest('li');
    expect(card).toBeTruthy();
    const install = within(card as HTMLElement).getByRole('button', { name: '安装' }) as HTMLButtonElement;
    expect(install.disabled).toBe(true);
    expect(within(card as HTMLElement).getByText(/AIGX 当前无 Magpie 脚本宿主/)).toBeTruthy();
  });

  it('native installed row offers an approval-flow link, not batch install', async () => {
    magpieResource = { kind: 'ready', catalog: { entries: [], counts: { total: 0 }, refreshing: false } };
    renderAt('/plugins?rail=installed');
    await screen.findByText('Alpha');
    expect(screen.getByRole('link', { name: /管理|校验并安装/ })).toBeTruthy();
  });

  it('replaces "update all" with "batch check updates" (no bypass of approval)', async () => {
    magpieResource = { kind: 'ready', catalog: { entries: [], counts: { total: 0 }, refreshing: false } };
    renderAt();
    expect(screen.getByRole('button', { name: /批量检查更新/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /全部更新/ })).toBeNull();
  });

  it('scheduled rail shows no fabricated count and no fake list', async () => {
    magpieResource = { kind: 'ready', catalog: { entries: [], counts: { total: 0 }, refreshing: false } };
    renderAt('/plugins?rail=scheduled');
    const rail = desktopRail();
    // null count → no numeric badge rendered in the 定时任务 rail item
    const item = within(rail).getByText('定时任务').closest('button') as HTMLElement;
    expect(item.textContent).toBe('定时任务');
    // panes not wired in this branch → guidance empty-state, not fake rows
    expect(screen.getByTestId('plugins-page')).toBeTruthy();
    expect(screen.queryByRole('table')).toBeNull();
  });
});
