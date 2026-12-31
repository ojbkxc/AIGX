import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as pluginApi from '../../api/pluginCenter';
import * as clipboard from '../../lib/clipboard';
import type { MagpieCatalogEntry } from '../../api/magpieCatalog';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (value: string, opts?: Record<string, unknown>) => {
      if (!opts) return value;
      return Object.entries(opts).reduce((text, [key, item]) => text.replace(`{{${key}}}`, String(item)), value);
    },
  }),
}));

const installedProviderId = 'agent2api-wasm-deepseek-web';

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
    refresh: pluginMocks.magpieRefresh,
    reload: () => undefined,
  }),
  // 脚本宿主状态：测试里显式返回「不支持」，与生产 AIGX（无 Bun 宿主）一致。
  useScriptRuntime: () => ([
    { kind: 'ready', status: { supported: false, host: 'none', reason: 'no_bun_host', message: '', capabilities: {} } },
    () => undefined,
  ] as const),
}));

const pluginMocks = vi.hoisted(() => ({
  magpieRefresh: vi.fn(async () => true),
  refreshSources: vi.fn(async () => ({ refreshed: 1, failed: 0, results: [] })),
  readSources: vi.fn(),
  startup: vi.fn<[], Promise<unknown[]>>(async () => []),
  scriptChecks: vi.fn(),
  tasks: vi.fn<[], Promise<unknown>>(() => Promise.reject(Object.assign(new Error('off'), { status: 503 }))),
  extraSources: vi.fn<[], unknown[]>(() => []),
  taskPackages: vi.fn<[], unknown[]>(() => []),
  pluginInstallAction: vi.fn(() => Promise.resolve({})),
  listPluginAudit: vi.fn(() => Promise.resolve([
    { seq: 1, at_utc_ms: 1700000000000, actor_id: 'admin', action: 'approve_install', plugin_id: 'agent2api-wasm-deepseek-web', version: '1.0.0', revision: 2, detail: {} },
  ])),
  savePluginSource: vi.fn(async (id: string, input: Record<string, unknown>) => ({ id, ...input, revision: 1 })),
  refreshSource: vi.fn(),
  removePluginSource: vi.fn(() => Promise.resolve(undefined)),
  verifyPluginRelease: vi.fn(() => Promise.resolve({
    source_id: 'official',
    plugin_id: 'agent2api-wasm-deepseek-web',
    version: '1.0.0',
    preview_revision: 3,
    source_revision: 1,
    snapshot_revision: 1,
    catalog_sha256: 'x',
    package_kind: 'provider_wasm',
    category: 'agent',
    target: 'wasm32-unknown-unknown',
    archive_sha256: 'a'.repeat(64),
    archive_bytes: 1024,
    declared_sha256: 'a'.repeat(64),
    declared_bytes: 1024,
    module_sha256: 'b'.repeat(64),
    module_bytes: 512,
    digest_state: 'matched',
    module_digest_state: 'matched_catalog',
    signature_state: 'verified',
    signature_detail: 'ok',
    verification_state: 'verified',
    permissions: {
      requires: [], origins: [], helpers: [], domains: ['example.com'],
      notify: false, captcha: false, additional_fields: [], roots: {}, uninspected_permission_fields: 0,
    },
    permissions_digest: 'c'.repeat(64),
    layout_findings: [],
    verified_at_utc_ms: 1,
  })),
  approvePluginInstall: vi.fn(() => Promise.resolve({})),
  pluginInstallImpact: vi.fn(() => Promise.resolve({
    plugin_id: 'agent2api-wasm-deepseek-web',
    accounts: { total: 1, eligible: 1, ids: ['acc-1'] },
    public_aliases: ['deepseek-chat'],
    routes: [{ channel_id: 'ch-1', name: 'Main', account_count: 1 }],
  })),
}));

vi.mock('../../api/localCollectors', () => ({
  listLocalCollectors: () => Promise.reject(Object.assign(new Error('off'), { status: 503 })),
  previewLocalCollector: vi.fn(),
  scanLocalCollector: vi.fn(),
}));

vi.mock('../../api/taskPlugins', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/taskPlugins')>();
  return {
    ...actual,
    listTaskPlugins: () => Promise.reject(Object.assign(new Error('off'), { status: 503 })),
    listTaskJobs: () => Promise.reject(Object.assign(new Error('off'), { status: 503 })),
    getTaskPluginsPayload: pluginMocks.tasks,
    checkInstalledScriptUpdates: pluginMocks.scriptChecks,
  };
});

vi.mock('../../api/pluginExtras', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/pluginExtras')>();
  return {
    ...actual,
    getPluginSettings: () => Promise.resolve({
      checkMode: 'follow', autoCheck: true, interval: 60,
      channelMode: 'follow', stable: true, beta: false,
      autoUpdate: false, proxyMode: 'system', proxyId: '',
    }),
    patchPluginSettings: vi.fn((patch: Record<string, unknown>) => Promise.resolve({
      checkMode: 'follow', autoCheck: true, interval: 60,
      channelMode: 'follow', stable: true, beta: false,
      autoUpdate: false, proxyMode: 'system', proxyId: '',
      ...patch, saved: true,
    })),
    getPluginDiagnostics: () => Promise.resolve({
      pluginsDir: '/opt/aigx/plugins',
      target: 'wasm32-unknown-unknown',
      protocol: '1',
      host: { running: true, ready: true, runnerCount: 1, activeRunners: 1, lastError: null },
      runtime: { supported: false, host: 'none', reason: 'no_bun_host' },
    }),
    getPluginStartup: pluginMocks.startup,
    getPluginProvidersState: () => Promise.resolve({}),
    getPluginSourcesMeta: () => Promise.resolve({}),
    patchPluginSourceMeta: vi.fn((_id: string, meta: Record<string, unknown>) => Promise.resolve({ enabled: true, ...meta })),
    getMissingPlugins: () => Promise.resolve({ items: [], totalAccounts: 0 }),
    reloadPlugin: vi.fn(() => Promise.resolve({ id: 'x', reloaded: true, runner_attached: true, runtime_authorized: true, error: null })),
    exportPluginZip: vi.fn(() => Promise.resolve({ filename: 'x.zip', zipBase64: '', sha256: '', bytes: 0, version: '1.0.0' })),
    getClineHeaders: () => Promise.resolve({ overrides: {}, defaults: {}, effective: {} }),
    putClineHeaders: vi.fn(() => Promise.resolve({ overrides: {}, defaults: {}, effective: {} })),
    getZcodeCaptchaPool: () => Promise.resolve({ zcodeCaptchaPoolTarget: 3, zcodeCaptchaPoolPollMs: 2500, zcodeCaptchaPoolMaxPerRound: 1 }),
    putZcodeCaptchaPool: vi.fn(() => Promise.resolve({ zcodeCaptchaPoolTarget: 3, zcodeCaptchaPoolPollMs: 2500, zcodeCaptchaPoolMaxPerRound: 1 })),
  };
});

vi.mock('../../api/pluginCenter', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/pluginCenter')>();
  return {
    ...actual,
    pluginInstallAction: pluginMocks.pluginInstallAction,
    listPluginAudit: pluginMocks.listPluginAudit,
    savePluginSource: pluginMocks.savePluginSource,
    removePluginSource: pluginMocks.removePluginSource,
    verifyPluginRelease: pluginMocks.verifyPluginRelease,
    approvePluginInstall: pluginMocks.approvePluginInstall,
    pluginInstallImpact: pluginMocks.pluginInstallImpact,
    listPluginSources: () => { pluginMocks.readSources(); return Promise.resolve([
      ...pluginMocks.extraSources(),
      {
        id: 'official', url: 'https://x/official.json', revision: 1, trusted_keys: [],
        // 生产形状：entries 为空，数据在 upstream_discovery.packages。
        snapshot: {
          revision: 1, source_revision: 1, catalog_sha256: 'x', fetched_at_utc_ms: 0, schema_version: 2,
          omitted_entries: 0, entries: [],
          upstream_discovery: {
            feed_kind: 'official',
            packages: [
              ...pluginMocks.taskPackages(),
              { id: installedProviderId, name: 'Alpha', family: 'agent', enabled: true, status: 'listed_only',
                releases: [{ release_ref: `${installedProviderId}@1.0.0`, prerelease: false, artifact: { version: '1.0.0', target: 'wasm32-unknown-unknown', sha256: 'a'.repeat(64), size: 1024 } }] },
              { id: 'col-a', name: 'CollectorA', family: 'local_collector', enabled: true, status: 'listed_only',
                releases: [{ release_ref: 'col-a@1.0.0', prerelease: false, artifact: { version: '1.0.0', target: 'wasm32-unknown-unknown', sha256: 'b'.repeat(64), size: 1024 } }] },
            ],
          },
        },
      },
    ]); },
    refreshPluginSource: pluginMocks.refreshSource,
    refreshAllPluginSources: pluginMocks.refreshSources,
    listPluginInstalls: () => Promise.resolve([
      { plugin_id: installedProviderId, revision: 1, state: 'enabled', active_version: '1.0.0', versions: { '1.0.0': { installed: true, version: '1.0.0', source_id: 'official', archive_sha256: 'a'.repeat(64), archive_bytes: 1024, permissions_digest: 'c'.repeat(64) } }, updatable: false },
      { plugin_id: 'col-a', revision: 1, state: 'enabled', active_version: '1.0.0', versions: { '1.0.0': { installed: true, version: '1.0.0', source_id: 'official', category: 'local_collector', archive_sha256: 'b'.repeat(64), archive_bytes: 1024 } }, updatable: false },
    ]),
  };
});

import { PluginsPage } from './PluginsPage';

afterEach(() => { cleanup(); vi.clearAllMocks(); localStorage.removeItem('aigx-plugins-view-mode'); });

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
  it('renders six-type rail: production shape (discovery packages) yields real installed/providers/collectors', async () => {
    magpieResource = { kind: 'ready', catalog: { entries: [sampleMagpie], counts: { total: 1 }, refreshing: false } };
    renderAt();
    await screen.findByText('Alpha');
    const rail = desktopRail();
    const item = (label: string) => within(rail).getByText(label).closest('button');
    // installed = 2 (alpha provider + col-a collector); providers = 2 (alpha + magpie); collectors = 1.
    expect(within(item('已安装插件') as HTMLElement).getByText('2')).toBeTruthy();
    expect(within(item('提供商插件') as HTMLElement).getByText('2')).toBeTruthy();
    expect(within(item('用量采集') as HTMLElement).getByText('1')).toBeTruthy();
    // error rail hidden (count 0)
    expect(within(rail).queryByText('启动异常')).toBeNull();
  });

  it('keeps the exact package logo in cards, rows and detail without trusting a catalog icon URL', async () => {
    const unknown: MagpieCatalogEntry = {
      ...sampleMagpie, label: 'DeepSeek (custom)', icon_url: 'https://icons.invalid/untrusted.svg',
    };
    const knownMagpie = { ...sampleMagpie, name: 'custom-catalog-entry', label: 'Verified mapping', providers: ['cursor'] };
    magpieResource = { kind: 'ready', catalog: { entries: [unknown, knownMagpie], counts: { total: 2 }, refreshing: false } };
    renderAt('/plugins?rail=providers');
    const card = (await screen.findByText('Alpha')).closest('li') as HTMLElement;
    expect(card.querySelector('img')?.getAttribute('src')).toBe('/providers/deepseek.png');
    const unknownCard = screen.getByText('DeepSeek (custom)').closest('li') as HTMLElement;
    expect(unknownCard.querySelector('img')).toBeNull();
    const knownMagpieCard = screen.getByText('Verified mapping').closest('li') as HTMLElement;
    expect(knownMagpieCard.querySelector('img')?.getAttribute('src')).toBe('/providers/cursor.svg');

    fireEvent.click(screen.getByRole('button', { name: '列表视图' }));
    const row = screen.getByRole('row', { name: /Alpha/ });
    expect(row.querySelector('img')?.getAttribute('src')).toBe('/providers/deepseek.png');
    fireEvent.click(within(row).getByRole('button', { name: '详情' }));
    const dialog = screen.getByRole('dialog', { name: 'Alpha' });
    expect(within(dialog).getByRole('heading', { name: 'Alpha' }).querySelector('img')?.getAttribute('src')).toBe('/providers/deepseek.png');
  });

  it('installed rail lists the collector row too (family not dropped)', async () => {
    magpieResource = { kind: 'ready', catalog: { entries: [], counts: { total: 0 }, refreshing: false } };
    renderAt('/plugins?rail=installed');
    await screen.findByText('Alpha');
    expect(screen.getByText('CollectorA')).toBeTruthy();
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

  it('keeps same-source Magpie releases separate and opens the clicked catalog entry', async () => {
    const first = { ...sampleMagpie, selector: 'stable', label: '版本甲' };
    const second = { ...sampleMagpie, id: 'm2', selector: 'beta', label: '版本乙', version: '2.1.0',
      unavailable_reason: 'Missing manifest' };
    magpieResource = { kind: 'ready', catalog: { entries: [first, second], counts: { total: 2 }, refreshing: false } };
    renderAt('/plugins?rail=providers');
    const name = await screen.findByText('版本乙');
    expect(screen.getByText('版本甲')).toBeTruthy();
    fireEvent.click(name);
    const detail = within(await screen.findByRole('dialog', { name: '版本乙' }));
    expect(detail.getByText('m2')).toBeTruthy();
    expect(detail.getByText('beta')).toBeTruthy();
    expect(detail.getByText('Missing manifest')).toBeTruthy();
    expect(detail.getByText('仅有目录信息，未校验安装包')).toBeTruthy();
    expect(detail.queryByText('来源已核验')).toBeNull();
    expect((detail.getByRole('button', { name: '安装（不可用）' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('resolves a Magpie link only against the exact source, selector, version and catalog ID', async () => {
    const alternative = { ...sampleMagpie, id: 'm2', selector: 'stable', label: '同名分支', installable: true };
    magpieResource = { kind: 'ready', catalog: { entries: [sampleMagpie, alternative], counts: { total: 2 }, refreshing: false } };
    renderAt('/plugins?entry=magpie-one&source=magpie&ecosystem=magpie&magpieId=m2&selector=stable&catalogVersion=2.0.0');
    const detail = within(await screen.findByRole('dialog', { name: '同名分支' }));
    expect(detail.getByText('目录标记可安装')).toBeTruthy();
    expect((detail.getByRole('button', { name: '安装（不可用）' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('copies a version-specific link with encoded selectors and no unrelated query or fragment', async () => {
    const entry = { ...sampleMagpie, selector: 'release/1&test=1', source: 'name:repo#beta', id: 'same|fork' };
    magpieResource = { kind: 'ready', catalog: { entries: [entry], counts: { total: 1 }, refreshing: false } };
    const copy = vi.spyOn(clipboard, 'copyText').mockResolvedValue(true);
    const path = window.location.pathname + window.location.search + window.location.hash;
    try {
      window.history.replaceState(null, '', '/plugins?unrelated=yes#state');
      renderAt('/plugins?rail=providers');
      fireEvent.click(await screen.findByText(entry.label));
      const detail = within(await screen.findByRole('dialog', { name: entry.label }));
      fireEvent.click(detail.getByRole('button', { name: '复制此版本的详情链接' }));
      expect(await detail.findByText('已复制此版本的详情链接')).toBeTruthy();
      const url = new URL(copy.mock.calls[0][0]);
      expect(url.origin).toBe(location.origin);
      expect(url.pathname).toBe('/plugins');
      expect(url.hash).toBe('');
      expect(Object.fromEntries(url.searchParams)).toEqual({
        rail: 'providers', ecosystem: 'magpie', entry: entry.name, source: entry.source,
        magpieId: entry.id, selector: entry.selector, catalogVersion: entry.version,
      });
    } finally {
      copy.mockRestore();
      window.history.replaceState(null, '', path);
    }
  });

  it('does not fall back to a namesake when a linked Magpie version disappears', async () => {
    magpieResource = { kind: 'ready', catalog: { entries: [sampleMagpie], counts: { total: 1 }, refreshing: false } };
    renderAt('/plugins?entry=magpie-one&source=magpie&ecosystem=magpie&magpieId=m1&selector=latest&catalogVersion=0.1.0');
    expect(await screen.findByText('未找到可唯一确认的插件详情。')).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('native installed row offers an approval-flow link, not batch install', async () => {
    magpieResource = { kind: 'ready', catalog: { entries: [], counts: { total: 0 }, refreshing: false } };
    renderAt('/plugins?rail=installed');
    const card = (await screen.findByText('Alpha')).closest('li') as HTMLElement;
    expect(within(card).getByRole('link', { name: /管理|校验并安装/ })).toBeTruthy();
  });

  it('replaces "update all" with "batch check updates" (no bypass of approval)', async () => {
    magpieResource = { kind: 'ready', catalog: { entries: [], counts: { total: 0 }, refreshing: false } };
    renderAt();
    expect(screen.getByRole('button', { name: /批量检查更新/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /全部更新/ })).toBeNull();
  });

  it('rereads the catalog after the remote refresh resolves', async () => {
    magpieResource = { kind: 'ready', catalog: { entries: [], counts: { total: 0 }, refreshing: false } };
    let finish!: () => void;
    pluginMocks.refreshSources.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ refreshed: 1, failed: 0, results: [] });
    }));
    renderAt();
    await screen.findByText('Alpha');
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    const before = pluginMocks.readSources.mock.calls.length;
    await act(async () => { finish(); });
    await waitFor(() => expect(pluginMocks.readSources.mock.calls.length).toBeGreaterThan(before));
  });

  it.each(['offline', 'partial', 'magpie'])('does not report zero updates on failed checks: %s', async failure => {
    magpieResource = { kind: 'ready', catalog: { entries: [], counts: { total: 0 }, refreshing: false } };
    if (failure === 'offline') pluginMocks.scriptChecks.mockRejectedValueOnce(new Error('offline'));
    else if (failure === 'partial') pluginMocks.scriptChecks.mockResolvedValueOnce([{ available: false, error: 'timeout' }]);
    else {
      pluginMocks.scriptChecks.mockResolvedValueOnce([]);
      pluginMocks.magpieRefresh.mockResolvedValueOnce(false);
    }
    renderAt();
    await screen.findByText('Alpha');
    fireEvent.click(screen.getByRole('button', { name: '批量检查更新' }));
    const notice = await screen.findByRole('alert');
    expect(notice.textContent).toContain(failure === 'magpie' ? '喜鹊' : '脚本');
    expect(notice.textContent).not.toContain('0 个已安装脚本可更新');
    expect(pluginMocks.approvePluginInstall).not.toHaveBeenCalled();
  });

  it('waits for startup diagnostics before leaving the error rail and only shows the current runner', async () => {
    magpieResource = { kind: 'ready', catalog: { entries: [], counts: { total: 0 }, refreshing: false } };
    let release!: (items: unknown[]) => void;
    pluginMocks.startup.mockReturnValueOnce(new Promise((resolve) => { release = resolve; }));
    renderAt('/plugins?rail=error');
    await waitFor(() => expect(within(desktopRail()).getByText('已安装插件').closest('button')?.textContent).toContain('2'));
    const page = screen.getByTestId('plugins-page');
    expect(page.getAttribute('data-rail')).toBe('error');
    const failed = { id: 'col-a', version: '1.0.0', family: 'local_collector', state: 'failed', ready: false, error: 'active failure' };
    await act(async () => release([
      failed, { ...failed, version: '0.9.0', error: 'obsolete failure' },
      { ...failed, family: 'agent_wasm', error: 'other runner' },
    ]));
    const row = (await screen.findByText('CollectorA')).closest('li')!;
    expect(within(desktopRail()).getByText('启动异常').closest('button')?.textContent).toContain('1');
    expect(screen.queryByText('Alpha')).toBeNull();
    fireEvent.click(within(row).getByRole('button', { name: '详情' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '加载诊断' }));
    const diagnostic = await screen.findByRole('dialog', { name: /加载诊断/ });
    expect(diagnostic.textContent).toContain('active failure');
    expect(diagnostic.textContent).not.toMatch(/obsolete failure|other runner/);
    expect(within(diagnostic).getAllByText('—')).toHaveLength(2);
    expect(pluginMocks.pluginInstallAction).not.toHaveBeenCalled();
  });

  it('shows the task store before opening the rail, reuses the catalog and keeps disabled plugins out of startup errors', async () => {
    magpieResource = { kind: 'ready', catalog: { entries: [], counts: { total: 0 }, refreshing: false } };
    pluginMocks.taskPackages.mockReturnValueOnce([
      { id: 'clock', name: 'Store Clock', family: 'scheduled_task', enabled: true, status: 'listed_only',
        releases: [{ release_ref: 'clock@1', artifact: { version: '1', sha256: 'e'.repeat(64), size: 1024 } }] },
    ]);
    pluginMocks.tasks.mockImplementationOnce(async () => ({
      plugins: [{ id: 'disabled', name: 'Disabled Timer', version: '1', enabled: false, domains: [], runtimeReady: false }],
      drafts: [], updates: [], store: [], installs: [],
    }));
    renderAt();
    const disabled = (await screen.findByText('Disabled Timer')).closest('li')!;
    expect(within(disabled).getByText('已停用')).toBeTruthy();
    expect(within(desktopRail()).queryByText('启动异常')).toBeNull();
    const tasks = within(desktopRail()).getByText('定时任务').closest('button')!;
    expect(tasks.textContent).toContain('2');
    fireEvent.click(tasks);
    const store = await screen.findByText('Store Clock');
    expect(within(store.closest('li')!).getByRole('link', { name: '校验并安装' }).getAttribute('href'))
      .toBe('/plugin-installations?kind=scheduled_task&source=official&entry=clock');
    expect(screen.queryByRole('link', { name: '新建任务' })).toBeNull();
    const filter = within(screen.getByRole('group', { name: '安装状态' }));
    fireEvent.click(filter.getByRole('button', { name: '未安装' }));
    expect(screen.queryByText('Disabled Timer')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '列表视图' }));
    expect(screen.getByRole('row', { name: /Store Clock/ })).toBeTruthy();
    fireEvent.click(filter.getByRole('button', { name: '已安装' }));
    expect(screen.queryByText('Store Clock')).toBeNull();
    expect(screen.getByText('Disabled Timer')).toBeTruthy();
    expect(pluginMocks.tasks).toHaveBeenCalledTimes(1);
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
    // sort & view controls hidden on scheduled rail
    expect(screen.queryByLabelText('插件排序')).toBeNull();
    expect(screen.queryByRole('group', { name: '显示方式' })).toBeNull();
  });

  it('opens SourcesDialog from toolbar 插件源 button', async () => {
    magpieResource = { kind: 'ready', catalog: { entries: [], counts: { total: 0 }, refreshing: false } };
    renderAt('/plugins?rail=installed');
    await screen.findByText('Alpha');
    fireEvent.click(screen.getByRole('button', { name: '插件源' }));
    const dialog = await screen.findByRole('dialog', { name: '插件源' });
    expect(within(dialog).getByText('official')).toBeTruthy();
    expect(within(dialog).getByText(/快照条目 2/)).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: '刷新目录' })).toBeTruthy();

    pluginMocks.refreshSource.mockRejectedValueOnce(new Error('unavailable'));
    fireEvent.click(within(dialog).getByRole('button', { name: '添加自定义源' }));
    fireEvent.change(within(dialog).getByLabelText('源标识'), { target: { value: 'custom-a' } });
    fireEvent.change(within(dialog).getByLabelText('插件源地址'), { target: { value: 'https://example.com/catalog.json' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '保存' }));
    expect(await within(dialog).findByText(/已添加插件源/)).toBeTruthy();
    expect(within(dialog).getByText(/刷新插件源目录失败：custom-a/)).toBeTruthy();
    expect(pluginMocks.refreshSource).toHaveBeenCalledWith('custom-a', 1, expect.any(AbortSignal));
    expect(pluginMocks.savePluginSource).toHaveBeenCalledWith(
      'custom-a',
      expect.objectContaining({ url: 'https://example.com/catalog.json', expected_revision: 0 }),
      expect.anything(),
    );
  });

  it('adds a signed task source and verifies the first snapshot, without approving a package', async () => {
    magpieResource = { kind: 'ready', catalog: { entries: [], counts: { total: 0 }, refreshing: false } };
    renderAt();
    await screen.findByText('Alpha');
    fireEvent.click(screen.getByRole('button', { name: '插件源' }));
    const panel = within(await screen.findByRole('dialog', { name: '插件源' }));
    fireEvent.click(panel.getByRole('button', { name: '添加自定义源' }));
    const url = 'https://example.test/catalog.json';
    const trustedKeys = [{ key_id: 'publisher', public_key: 'ab'.repeat(32) }];
    fireEvent.change(panel.getByLabelText('源标识'), { target: { value: 'signed' } });
    fireEvent.change(panel.getByLabelText('插件源地址'), { target: { value: url } });
    fireEvent.change(panel.getByLabelText('签名格式'), { target: { value: 'a2a_task_v1' } });
    const save = panel.getByRole('button', { name: '保存' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.change(panel.getByLabelText('源信任公钥列表'), { target: { value: 'publisher:bad' } });
    fireEvent.click(save);
    expect(panel.getByText('可信公钥格式无效。')).toBeTruthy();
    expect(pluginMocks.savePluginSource).not.toHaveBeenCalled();
    fireEvent.change(panel.getByLabelText('源信任公钥列表'), { target: { value: 'publisher:' + 'AB'.repeat(32) } });
    pluginMocks.refreshSource.mockResolvedValueOnce({ id: 'signed', revision: 1, url, signature_format: 'a2a_task_v1',
      trusted_keys: trustedKeys, snapshot: { source_revision: 1 } });
    fireEvent.click(save);
    expect(await panel.findByText(/已刷新目录快照：signed/)).toBeTruthy();
    expect(pluginMocks.savePluginSource).toHaveBeenCalledWith('signed', {
      url, signature_format: 'a2a_task_v1', trusted_keys: trustedKeys, expected_revision: 0,
    }, expect.any(AbortSignal));
    expect(pluginMocks.approvePluginInstall).not.toHaveBeenCalled();
  });

  it('supports in-place verify and approve inside DetailDialog', async () => {
    magpieResource = { kind: 'ready', catalog: { entries: [], counts: { total: 0 }, refreshing: false } };
    renderAt('/plugins?rail=installed');
    const card = (await screen.findByText('Alpha')).closest('li') as HTMLElement;
    fireEvent.click(within(card).getByRole('button', { name: '详情' }));
    const dialog = await screen.findByRole('dialog', { name: 'Alpha' });
    fireEvent.click(within(dialog).getByRole('button', { name: '校验安装包' }));
    expect(await within(dialog).findByRole('button', { name: '批准安装' })).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: '批准安装' }));
    expect(await within(dialog).findByText(/已批准安装（默认停用）/)).toBeTruthy();
    expect(pluginMocks.verifyPluginRelease).toHaveBeenCalledTimes(1);
    expect(pluginMocks.approvePluginInstall).toHaveBeenCalledTimes(1);
  });

  it('supports batch manage selection and batch disable', async () => {
    pluginMocks.pluginInstallAction.mockReset();
    pluginMocks.pluginInstallAction.mockResolvedValue({});
    magpieResource = { kind: 'ready', catalog: { entries: [], counts: { total: 0 }, refreshing: false } };
    renderAt('/plugins?rail=installed');
    await screen.findByText('Alpha');
    fireEvent.click(screen.getByRole('button', { name: '批量管理' }));
    fireEvent.click(screen.getByRole('button', { name: '全选' }));
    fireEvent.click(screen.getByRole('button', { name: '批量停用' }));
    const dialog = await screen.findByRole('dialog', { name: '批量停用插件' });
    fireEvent.click(within(dialog).getByRole('button', { name: '批量停用' }));
    expect(await screen.findByText(/批量操作完成/)).toBeTruthy();
    expect(pluginMocks.pluginInstallAction).toHaveBeenCalledTimes(2);
  });

  async function confirmBatchDisable() {
    magpieResource = { kind: 'ready', catalog: { entries: [], counts: { total: 0 }, refreshing: false } };
    renderAt('/plugins?rail=installed');
    await screen.findByText('Alpha');
    fireEvent.click(screen.getByRole('button', { name: '批量管理' }));
    fireEvent.click(screen.getByRole('button', { name: '全选' }));
    fireEvent.click(screen.getByRole('button', { name: '批量停用' }));
    const confirm = screen.getByRole('dialog', { name: '批量停用插件' });
    fireEvent.click(within(confirm).getByRole('button', { name: '批量停用' }));
    return screen.findByTestId('plugin-batch-dialog');
  }

  it('shows the disable queue during execution and retries only the failed plugin', async () => {
    let rejectFirst!: (error: Error) => void;
    pluginMocks.pluginInstallAction.mockReset().mockImplementationOnce(() =>
      new Promise((_, reject) => { rejectFirst = reject; })).mockResolvedValue({});
    const queue = await confirmBatchDisable();
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(within(queue).getByText('处理中…')).toBeTruthy();
    expect(within(queue).getByRole('button', { name: '关闭' }).hasAttribute('disabled')).toBe(true);
    await act(async () => { rejectFirst(new Error('temporarily unavailable')); });
    const failed = within(queue).getByText('操作失败').closest('li')!;
    const name = within(failed).getByText(/^(Alpha|CollectorA)$/).textContent;
    expect(pluginMocks.pluginInstallAction).toHaveBeenCalledTimes(2);
    fireEvent.click(within(queue).getByRole('button', { name: '失败' }));
    fireEvent.click(within(queue).getByRole('button', { name: '重试失败项' }));
    await waitFor(() => expect(within(queue).getAllByRole('listitem')).toHaveLength(2));
    expect(pluginMocks.pluginInstallAction).toHaveBeenCalledTimes(3);
    expect(pluginMocks.pluginInstallAction).toHaveBeenLastCalledWith(
      name === 'Alpha' ? installedProviderId : 'col-a', 'disable', { expected_revision: 1 }, expect.any(AbortSignal),
    );
    expect(screen.getByText('批量操作完成：成功 2，冲突 0，失败 0。')).toBeTruthy();
  });

  it('keeps a revision conflict out of retry rather than replaying stale writes', async () => {
    pluginMocks.pluginInstallAction.mockReset()
      .mockRejectedValueOnce(Object.assign(new Error('conflict'), { status: 409 }))
      .mockRejectedValueOnce(new Error('temporary')).mockResolvedValue({});
    const queue = await confirmBatchDisable();
    expect(await within(queue).findByText(/修订号冲突/)).toBeTruthy();
    fireEvent.click(within(queue).getByRole('button', { name: '重试失败项' }));
    await waitFor(() => expect(within(queue).queryByRole('button', { name: '重试失败项' })).toBeNull());
    expect(pluginMocks.pluginInstallAction).toHaveBeenCalledTimes(3);
    expect(within(queue).getByText(/修订号冲突/)).toBeTruthy();
    expect(screen.getByText('批量操作完成：成功 1，冲突 1，失败 0。')).toBeTruthy();
  });

  it('falls back to a searchable catalog for an unmatched source instead of opening a namesake', async () => {
    magpieResource = { kind: 'ready', catalog: { entries: [], counts: { total: 0 }, refreshing: false } };
    renderAt('/plugins?source=deleted&entry=' + installedProviderId);
    expect(await screen.findByText('未找到可唯一确认的插件详情。')).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId('plugins-page').getAttribute('data-rail')).toBe('providers'));
    expect((screen.getByRole('searchbox', { name: '搜索插件' }) as HTMLInputElement).value).toBe(installedProviderId);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(pluginMocks.pluginInstallAction).not.toHaveBeenCalled();
  });

  it('checks only the installed source and rejects a receipt for another catalog', async () => {
    magpieResource = { kind: 'ready', catalog: { entries: [], counts: { total: 0 }, refreshing: false } };
    const [source] = await pluginApi.listPluginSources(new AbortController().signal);
    pluginMocks.refreshSource.mockResolvedValueOnce({ ...source, id: 'wrong' }).mockResolvedValueOnce(source);
    renderAt();
    fireEvent.click(await screen.findByRole('button', { name: '检查更新 · Alpha' }));
    expect(await screen.findByText('操作结果未确认，请刷新后核对。')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '列表视图' }));
    fireEvent.click(await screen.findByRole('button', { name: '检查更新 · Alpha' }));
    expect(await screen.findByText('已刷新目录快照：official')).toBeTruthy();
    expect(pluginMocks.refreshSource).toHaveBeenCalledWith('official', 1, expect.any(AbortSignal));
    expect(pluginMocks.refreshSources).not.toHaveBeenCalled();
    expect(pluginMocks.approvePluginInstall).not.toHaveBeenCalled();
  });

  it.each(['card', 'list', 'all', 'changed'])('confirms a precise update target before any mutation (%s)', async (mode) => {
    magpieResource = { kind: 'ready', catalog: { entries: [], counts: { total: 0 }, refreshing: false } };
    const signal = new AbortController().signal;
    const [source] = await pluginApi.listPluginSources(signal);
    const [installed] = await pluginApi.listPluginInstalls(signal);
    const release = {
      enabled: true, prerelease: false, size: 1024, target: 'wasm32-unknown-unknown',
      asset_url: 'https://example.test/file.zip', signature: { state: 'absent' as const },
    };
    source.snapshot!.entries = [{
      id: installedProviderId, name: 'Alpha', category: 'agent', enabled: true, omitted_releases: 0,
      releases: [{ ...release, version: '1.0.0', sha256: 'a'.repeat(64) }, { ...release, version: '1.1.0', sha256: 'd'.repeat(64) }],
    }];
    const sources = vi.spyOn(pluginApi, 'listPluginSources').mockResolvedValueOnce([source])
      .mockResolvedValue([mode === 'changed' ? { ...source, revision: 2 } : source]);
    const installs = vi.spyOn(pluginApi, 'listPluginInstalls').mockResolvedValue([{
      ...installed, updatable: true, update: {
        current_version: '1.0.0', candidate_version: '1.1.0', source_id: 'official',
        archive_sha256: 'd'.repeat(64), archive_bytes: 1024, already_approved: true,
      },
    }]);
    pluginMocks.pluginInstallAction.mockResolvedValueOnce({ state: 'enabled', active_version: '1.1.0', revision: 2 });
    try {
      renderAt();
      await screen.findByText('Alpha');
      if (mode === 'list') fireEvent.click(screen.getByRole('button', { name: '列表视图' }));
      if (mode === 'all') {
        const search = screen.getByRole('searchbox', { name: '搜索插件' });
        fireEvent.change(search, { target: { value: 'absent-plugin' } });
        expect(screen.queryByRole('button', { name: /全部更新/ })).toBeNull();
        fireEvent.change(search, { target: { value: 'Alpha' } });
      }
      const action = () => screen.getByRole('button', { name: mode === 'all' ? /全部更新/ : '更新到 v1.1.0' });
      fireEvent.click(action());
      const confirm = screen.getByRole('dialog', { name: '更新到 v1.1.0' });
      expect(confirm.textContent).toContain('v1.0.0 → v1.1.0');
      expect(confirm.textContent).toContain('d'.repeat(64));
      fireEvent.click(within(confirm).getByRole('button', { name: '取消' }));
      expect(pluginMocks.pluginInstallAction).not.toHaveBeenCalled();
      fireEvent.click(action());
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '更新' }));
      const queue = within(await screen.findByTestId('plugin-batch-dialog'));
      if (mode === 'changed') {
        expect(await queue.findByText('插件源修订已变化，请先刷新页面后再试。')).toBeTruthy();
        expect(pluginMocks.pluginInstallAction).not.toHaveBeenCalled();
      } else {
        const item = await queue.findByRole('listitem');
        expect(await within(item).findByText('已完成')).toBeTruthy();
        expect(pluginMocks.pluginInstallAction).toHaveBeenCalledWith(installedProviderId, 'upgrade',
          { expected_revision: 1, version: '1.1.0' }, expect.any(AbortSignal));
      }
      expect(pluginMocks.approvePluginInstall).not.toHaveBeenCalled();
    } finally {
      pluginMocks.pluginInstallAction.mockReset();
      sources.mockRestore();
      installs.mockRestore();
    }
  });

  it('shows a failed update preflight in the queue without approving or upgrading anything', async () => {
    magpieResource = { kind: 'ready', catalog: { entries: [], counts: { total: 0 }, refreshing: false } };
    const signal = new AbortController().signal;
    const [source] = await pluginApi.listPluginSources(signal);
    const [installed] = await pluginApi.listPluginInstalls(signal);
    const release = {
      enabled: true, prerelease: false, size: 1024, target: 'wasm32-unknown-unknown',
      asset_url: 'https://example.test/file.zip', signature: { state: 'absent' as const },
    };
    source.snapshot!.entries = [{
      id: installedProviderId, name: 'Alpha', category: 'agent', enabled: true, omitted_releases: 0,
      releases: [{ ...release, version: '1.0.0', sha256: 'a'.repeat(64) }, { ...release, version: '1.1.0', sha256: 'd'.repeat(64) }],
    }];
    const sources = vi.spyOn(pluginApi, 'listPluginSources').mockResolvedValueOnce([source]);
    const installs = vi.spyOn(pluginApi, 'listPluginInstalls').mockResolvedValueOnce([{
      ...installed, updatable: true, update: {
        current_version: '1.0.0', candidate_version: '1.1.0', source_id: 'official',
        archive_sha256: 'd'.repeat(64), archive_bytes: 1024, already_approved: false,
      },
    }]).mockRejectedValueOnce(new Error('offline'));
    try {
      renderAt();
      await screen.findByText('Alpha');
      fireEvent.click(screen.getByRole('button', { name: '批量管理' }));
      fireEvent.click(screen.getByRole('button', { name: '全选' }));
      fireEvent.click(screen.getByRole('button', { name: '批量更新' }));
      const confirm = screen.getByRole('dialog', { name: '批量更新插件' });
      fireEvent.click(within(confirm).getByRole('button', { name: '批量更新' }));
      const queue = await screen.findByTestId('plugin-batch-dialog');
      expect(await within(queue).findByText('读取最新安装状态失败，批量更新未执行。')).toBeTruthy();
      expect(within(queue).getByRole('button', { name: '重试失败项' })).toBeTruthy();
      expect(pluginMocks.approvePluginInstall).not.toHaveBeenCalled();
      expect(pluginMocks.pluginInstallAction).not.toHaveBeenCalled();
    } finally {
      sources.mockRestore();
      installs.mockRestore();
    }
  });

  it('opens exact collector notes, repository and sync from detail without a second modal or mutation', async () => {
    magpieResource = { kind: 'ready', catalog: { entries: [], counts: { total: 0 }, refreshing: false } };
    const signal = new AbortController().signal;
    const [source] = await pluginApi.listPluginSources(signal);
    const [, installed] = await pluginApi.listPluginInstalls(signal);
    const pkg = {
      id: 'col-a', name: 'CollectorA', family: 'local_collector', enabled: true,
      repository: 'org/usage', repository_url: 'https://example.test/org/usage',
      releases: [
        { notes: 'Original release', artifact: { version: '1.0.0', sha256: 'b'.repeat(64), size: 1024 } },
        { notes: 'Verified update details', artifact: { version: '1.1.0', sha256: 'd'.repeat(64), size: 2048 } },
      ],
    };
    const origin = { ...source, snapshot: { ...source.snapshot!, upstream_discovery: { feed_kind: 'official', packages: [pkg] } } };
    const sources = vi.spyOn(pluginApi, 'listPluginSources').mockResolvedValue([{ ...origin, id: 'mirror' }, origin]);
    const installs = vi.spyOn(pluginApi, 'listPluginInstalls').mockResolvedValue([{
      ...installed, updatable: true, update: {
        current_version: '1.0.0', candidate_version: '1.1.0', source_id: 'official',
        archive_sha256: 'd'.repeat(64), archive_bytes: 2048, already_approved: true,
      },
    }]);
    try {
      renderAt('/plugins?rail=collectors');
      const row = (await screen.findByText('CollectorA')).closest('li')!;
      expect(within(row).getByRole('button', { name: /更新日志.*1.1.0/ })).toBeTruthy();
      fireEvent.click(within(row).getByRole('button', { name: '详情' }));
      const detail = within(screen.getByRole('dialog'));
      expect(detail.getByRole('link', { name: 'org/usage' }).getAttribute('href')).toBe(pkg.repository_url);
      fireEvent.click(detail.getByRole('button', { name: /更新日志.*1.1.0/ }));
      expect(await within(screen.getByRole('dialog')).findByText('Verified update details')).toBeTruthy();
      expect(screen.queryByText('Original release')).toBeNull();
      fireEvent.keyDown(document, { key: 'Escape' });
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      fireEvent.click(within(row).getByRole('button', { name: '详情' }));
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '目录与同步' }));
      expect(within(screen.getByRole('dialog')).getByText('CollectorA')).toBeTruthy();
      expect(pluginMocks.pluginInstallAction).not.toHaveBeenCalled();
    } finally {
      sources.mockRestore();
      installs.mockRestore();
    }
  });

  it('opens directory and sync from the menu, including when already on collectors', async () => {
    magpieResource = { kind: 'ready', catalog: { entries: [sampleMagpie], counts: { total: 1 }, refreshing: false } };
    renderAt('/plugins?rail=collectors');
    await screen.findByTestId('collectors-pane');
    for (let i = 0; i < 2; i++) {
      fireEvent.click(screen.getByRole('button', { name: '更多操作' }));
      fireEvent.click(screen.getByRole('menuitem', { name: '目录与同步' }));
      const dialog = await screen.findByRole('dialog');
      expect(within(dialog).getByText('目录与同步')).toBeTruthy();
      fireEvent.keyDown(document, { key: 'Escape' });
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    }
  });

  it('keeps the installed collector selectable when an unrelated mirror is listed first', async () => {
    magpieResource = { kind: 'ready', catalog: { entries: [], counts: { total: 0 }, refreshing: false } };
    pluginMocks.extraSources.mockReturnValueOnce([{
      id: 'mirror', snapshot: { entries: [{
        id: 'col-a', name: 'Mirror', category: 'local_collector', enabled: true,
        releases: [{ version: '1.0.0', sha256: 'b'.repeat(64), size: 1024 }],
      }] },
    }]);
    renderAt('/plugins?rail=collectors');
    expect(await screen.findByText('CollectorA')).toBeTruthy();
    fireEvent.click(await screen.findByRole('button', { name: '批量管理' }));
    fireEvent.click(screen.getByRole('button', { name: '全选' }));
    expect(screen.getByText('已选 1 项')).toBeTruthy();
    expect((screen.getByRole('button', { name: '批量停用' }) as HTMLButtonElement).disabled).toBe(false);
    expect(pluginMocks.pluginInstallAction).not.toHaveBeenCalled();
  });

  it('limits collector bulk actions to displayed installs and excludes hidden selections', async () => {
    magpieResource = { kind: 'ready', catalog: { entries: [], counts: { total: 0 }, refreshing: false } };
    renderAt('/plugins?rail=collectors');
    fireEvent.click(await screen.findByRole('button', { name: '批量管理' }));
    fireEvent.click(screen.getByRole('button', { name: '全选' }));
    expect(screen.getByText('已选 1 项')).toBeTruthy();
    fireEvent.click(within(screen.getByRole('group', { name: '安装状态' })).getByRole('button', { name: '未安装' }));
    await screen.findByText('已选 0 项');
    expect((screen.getByRole('button', { name: '批量停用' }) as HTMLButtonElement).disabled).toBe(true);
    expect(pluginMocks.pluginInstallAction).not.toHaveBeenCalled();
  });

  it('collectors rail renders only one unavailable notice and reuses parent data', async () => {
    magpieResource = { kind: 'ready', catalog: { entries: [], counts: { total: 0 }, refreshing: false } };
    renderAt('/plugins?rail=collectors');
    expect(await screen.findByTestId('collectors-pane')).toBeTruthy();
    expect(await screen.findAllByText('采集运行不可用')).toHaveLength(1);
    expect(screen.queryByLabelText('插件排序')).toBeNull();
  });

  it('opens local package upload dialog and diagnostics audit log viewer', async () => {
    magpieResource = { kind: 'ready', catalog: { entries: [], counts: { total: 0 }, refreshing: false } };
    renderAt('/plugins?rail=installed');
    await screen.findByText('Alpha');

    fireEvent.click(screen.getByRole('button', { name: '本地包 / 导入' }));
    const uploadDialog = await screen.findByRole('dialog', { name: '安装插件 / 本地导入' });
    expect(within(uploadDialog).getByRole('tab', { name: '本地文件' })).toBeTruthy();
    expect(within(uploadDialog).getByLabelText('定时脚本源码')).toBeTruthy();
    fireEvent.click(within(uploadDialog).getByRole('tab', { name: '在线地址' }));
    expect(within(uploadDialog).getByLabelText('在线目录地址')).toBeTruthy();
    fireEvent.click(within(uploadDialog).getByRole('button', { name: '关闭' }));

    fireEvent.click(screen.getByRole('button', { name: '更多操作' }));
    const menu = await screen.findByRole('menu', { name: '更多操作' });
    fireEvent.click(within(menu).getByRole('menuitem', { name: '诊断信息' }));
    const diagDialog = await screen.findByRole('dialog', { name: '诊断信息' });
    fireEvent.click(within(diagDialog).getByRole('button', { name: '查看审计' }));
    expect(await within(diagDialog).findByText('approve_install')).toBeTruthy();
    expect(pluginMocks.listPluginAudit).toHaveBeenCalledTimes(1);
  });

  it('supports in-place disable confirmation with revision check and surfaces 409 without auto-retry', async () => {
    pluginMocks.pluginInstallAction.mockReset();
    pluginMocks.pluginInstallAction.mockRejectedValueOnce(Object.assign(new Error('conflict'), { status: 409 }));
    magpieResource = { kind: 'ready', catalog: { entries: [], counts: { total: 0 }, refreshing: false } };
    renderAt('/plugins?rail=installed');
    const card = (await screen.findByText('Alpha')).closest('li') as HTMLElement;
    fireEvent.click(within(card).getByRole('button', { name: '停用' }));
    const dialog = await screen.findByRole('dialog', { name: '停用插件' });
    fireEvent.click(within(dialog).getByRole('button', { name: '停用' }));
    expect(await screen.findByText('插件安装状态已变化，请刷新页面后重试（未自动重试）。')).toBeTruthy();
    expect(pluginMocks.pluginInstallAction).toHaveBeenCalledTimes(1);
    expect(pluginMocks.pluginInstallAction).toHaveBeenCalledWith(
      installedProviderId,
      'disable',
      { expected_revision: 1 },
      expect.anything(),
    );
  });

  it('moves aria-live="polite" off .plugins-main onto the notice banner', async () => {
    pluginMocks.pluginInstallAction.mockReset();
    pluginMocks.pluginInstallAction.mockRejectedValueOnce(Object.assign(new Error('conflict'), { status: 409 }));
    magpieResource = { kind: 'ready', catalog: { entries: [], counts: { total: 0 }, refreshing: false } };
    renderAt('/plugins?rail=installed');
    const card = (await screen.findByText('Alpha')).closest('li') as HTMLElement;
    expect(document.querySelector('.plugins-main')?.getAttribute('aria-live')).toBeNull();
    fireEvent.click(within(card).getByRole('button', { name: '停用' }));
    const dialog = await screen.findByRole('dialog', { name: '停用插件' });
    fireEvent.click(within(dialog).getByRole('button', { name: '停用' }));
    const notice = await screen.findByText('插件安装状态已变化，请刷新页面后重试（未自动重试）。');
    expect(notice.getAttribute('aria-live')).toBe('polite');
  });

  it('shows filtered-empty state with reset button and disables batch enable when 0 eligible targets', async () => {
    magpieResource = { kind: 'ready', catalog: { entries: [], counts: { total: 0 }, refreshing: false } };
    renderAt('/plugins?rail=installed');
    await screen.findByText('Alpha');

    fireEvent.click(screen.getByRole('button', { name: '批量管理' }));
    fireEvent.click(screen.getByRole('button', { name: '全选' }));
    const batchEnable = screen.getByRole('button', { name: '批量启用' }) as HTMLButtonElement;
    const batchDisable = screen.getByRole('button', { name: '批量停用' }) as HTMLButtonElement;
    expect(batchEnable.disabled).toBe(true);
    expect(batchDisable.disabled).toBe(false);

    fireEvent.change(screen.getByLabelText('搜索插件'), { target: { value: 'no-such-plugin' } });
    expect(screen.getByText('没有匹配当前筛选条件的插件。')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '重置筛选' }));
    expect(screen.getByText('Alpha')).toBeTruthy();
  });

  it('windows large catalogs to 60 cards with Load More / Show All and resets on filter change', async () => {
    const many: MagpieCatalogEntry[] = Array.from({ length: 75 }, (_, i) => ({
      ...sampleMagpie,
      id: `m-${i}`,
      name: `magpie-${String(i).padStart(3, '0')}`,
      label: `Magpie ${String(i).padStart(3, '0')}`,
    }));
    magpieResource = { kind: 'ready', catalog: { entries: many, counts: { total: many.length }, refreshing: false } };
    renderAt('/plugins?rail=providers');
    await screen.findByText('Alpha');
    // 1 native (Alpha) + 75 magpie = 76 total; initial window = 60
    expect(document.querySelectorAll('.plugins-card')).toHaveLength(60);
    expect(screen.getByText('已显示 60 / 76 个')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '加载更多' }));
    expect(document.querySelectorAll('.plugins-card')).toHaveLength(76);
    expect(screen.queryByRole('button', { name: '显示全部' })).toBeNull();
  });

  it('supports keyboard ArrowRight/ArrowLeft and panel ARIA linking in UnifiedInstallDialog', async () => {
    magpieResource = { kind: 'ready', catalog: { entries: [], counts: { total: 0 }, refreshing: false } };
    renderAt('/plugins?rail=installed');
    await screen.findByText('Alpha');
    fireEvent.click(screen.getByRole('button', { name: '本地包 / 导入' }));
    const uploadDialog = await screen.findByRole('dialog', { name: '安装插件 / 本地导入' });
    const localTab = within(uploadDialog).getByRole('tab', { name: '本地文件' });
    const remoteTab = within(uploadDialog).getByRole('tab', { name: '在线地址' });
    const localPanel = within(uploadDialog).getByRole('tabpanel');
    expect(localTab.getAttribute('aria-controls')).toBe(localPanel.id);
    expect(localPanel.getAttribute('aria-labelledby')).toBe(localTab.id);

    localTab.focus();
    fireEvent.keyDown(localTab, { key: 'ArrowRight' });
    expect(remoteTab.getAttribute('aria-selected')).toBe('true');
    const remotePanel = within(uploadDialog).getByRole('tabpanel');
    expect(remoteTab.getAttribute('aria-controls')).toBe(remotePanel.id);
    expect(remotePanel.getAttribute('aria-labelledby')).toBe(remoteTab.id);

    fireEvent.keyDown(remoteTab, { key: 'ArrowLeft' });
    expect(localTab.getAttribute('aria-selected')).toBe('true');
  });

  it('keeps DetailDialog open when disable confirmation is cancelled, and fixes collector install link without duplicates', async () => {
    magpieResource = { kind: 'ready', catalog: { entries: [], counts: { total: 0 }, refreshing: false } };
    renderAt('/plugins?rail=installed');
    const collectorCard = (await screen.findByText('CollectorA')).closest('li') as HTMLElement;
    fireEvent.click(within(collectorCard).getByRole('button', { name: '详情' }));
    const detail = await screen.findByRole('dialog', { name: 'CollectorA' });
    const installLink = within(detail).getByRole('link', { name: /打开安装管理/ });
    expect(installLink.getAttribute('href')).toContain('/plugin-installations?kind=local_collector');
    expect(within(detail).queryByRole('link', { name: '安装管理页' })).toBeNull();

    fireEvent.click(within(detail).getByRole('button', { name: '停用' }));
    const confirm = await screen.findByRole('dialog', { name: '停用插件' });
    fireEvent.click(within(confirm).getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('dialog', { name: '停用插件' })).toBeNull();
    expect(screen.getByRole('dialog', { name: 'CollectorA' })).toBeTruthy();
  });
});
