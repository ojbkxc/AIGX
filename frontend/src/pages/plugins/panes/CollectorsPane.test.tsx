import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  listPluginSources: vi.fn(),
  listPluginInstalls: vi.fn(),
  pluginInstallAction: vi.fn(),
  listLocalCollectors: vi.fn(),
  previewLocalCollector: vi.fn(),
  scanLocalCollector: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (value: string, values?: Record<string, unknown>) => {
      if (!values) return value;
      return Object.entries(values).reduce((text, [key, item]) => text.replace(`{{${key}}}`, String(item)), value);
    },
  }),
}));
vi.mock('../../../api/pluginCenter', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../api/pluginCenter')>();
  return {
    ...actual,
    listPluginSources: mocks.listPluginSources,
    listPluginInstalls: mocks.listPluginInstalls,
    pluginInstallAction: mocks.pluginInstallAction,
  };
});

vi.mock('../../../api/localCollectors', () => ({
  listLocalCollectors: mocks.listLocalCollectors,
  previewLocalCollector: mocks.previewLocalCollector,
  scanLocalCollector: mocks.scanLocalCollector,
}));

import CollectorsPane from './CollectorsPane';

afterEach(() => { cleanup(); vi.clearAllMocks(); });

const source = (id: string, entries: Array<{ id: string; name: string; category: string; versions: string[] }>) => ({
  id,
  mode: 'plugin_source_configuration',
  snapshot: {
    entries: entries.map((entry) => ({
      id: entry.id,
      name: entry.name,
      category: entry.category,
      enabled: true,
      releases: entry.versions.map((version) => ({ version })),
    })),
  },
});

const install = (pluginId: string, version: string, active: boolean) => ({
  plugin_id: pluginId,
  revision: 1,
  state: active ? 'enabled' : 'installed',
  active_version: active ? version : null,
  versions: {
    [version]: { version, source_id: 'official', category: 'local_collector', installed: true, sha256: 'x' },
  },
});

const renderPane = (query?: string) => render(
  <MemoryRouter>
    <CollectorsPane query={query} />
  </MemoryRouter>,
);

describe('CollectorsPane', () => {
  it('lists local collectors only, disables run when runtime API is unavailable', async () => {
    mocks.listPluginSources.mockResolvedValue([
      source('official', [
        { id: 'collector-one', name: 'Collector One', category: 'local_collector', versions: ['0.1.0'] },
        { id: 'provider-x', name: 'Provider X', category: 'provider', versions: ['1.0.0'] },
      ]),
    ]);
    mocks.listPluginInstalls.mockResolvedValue([install('collector-one', '0.1.0', true)]);
    mocks.listLocalCollectors.mockRejectedValue(Object.assign(new Error('off'), { status: 503 }));
    renderPane();

    expect(await screen.findByText('Collector One')).toBeTruthy();
    expect(screen.queryByText('Provider X')).toBeNull();
    expect(await screen.findByText('采集运行不可用')).toBeTruthy();
    expect(screen.getByText('已启用（配置）')).toBeTruthy();
    const row = screen.getByText('Collector One').closest('li')!;
    expect(within(row).getByText('本地')).toBeTruthy();

    const run = screen.getByRole('button', { name: '运行采集' });
    expect((run as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText('不可用：无采集运行接口')).toBeTruthy();
    fireEvent.click(within(row).getByRole('button', { name: '详情' }));
    const stats = await screen.findByTestId('collector-detail-dialog');
    expect(within(stats).getAllByText('—')).toHaveLength(3);
    expect(mocks.previewLocalCollector).not.toHaveBeenCalled();
  });

  it('enables scan and preview when a collector runner is ready', async () => {
    mocks.listPluginSources.mockResolvedValue([
      source('official', [
        { id: 'collector-one', name: 'Collector One', category: 'local_collector', versions: ['0.1.0'] },
      ]),
    ]);
    mocks.listPluginInstalls.mockResolvedValue([install('collector-one', '0.1.0', true)]);
    mocks.listLocalCollectors.mockResolvedValue({
      storage_available: true,
      collectors: [{
        plugin_id: 'collector-one',
        state: 'enabled',
        active_version: '0.1.0',
        revision: 1,
        runner_attached: true,
        runtime_authorized: true,
        runner_version: '0.1.0',
        last_scan_at_ms: null,
        last_item_count: 0,
        total_scans: 0,
        total_items: 0,
        last_has_more: false,
        last_error: null,
        last_info: null,
      }],
    });
    mocks.scanLocalCollector.mockResolvedValue({
      plugin_id: 'collector-one',
      version: '0.1.0',
      generation: 1,
      scanned_items: 7,
      has_more: false,
      file_updates_count: 1,
      result: { items: [] },
      summary: {
        last_scan_at_ms: 1_700_000_000_000,
        last_item_count: 7,
        total_scans: 1,
        total_items: 7,
        last_has_more: false,
        last_error: null,
      },
    });
    mocks.previewLocalCollector.mockResolvedValue({
      plugin_id: 'collector-one',
      version: '0.1.0',
      generation: 1,
      preview: { sample: [{ model: 'demo' }] },
    });
    renderPane();

    expect(await screen.findByText('运行器已就绪')).toBeTruthy();
    const run = screen.getByRole('button', { name: '运行采集' }) as HTMLButtonElement;
    expect(run.disabled).toBe(false);
    fireEvent.click(run);
    expect(await screen.findByText(/扫描完成：本次采集 7 条记录/)).toBeTruthy();
    expect(mocks.scanLocalCollector).toHaveBeenCalledWith('collector-one', {}, expect.anything());

    fireEvent.click(screen.getByRole('button', { name: '详情' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/扫描完成：本次采集 7 条记录/)).toBeTruthy();
    expect(mocks.previewLocalCollector).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: '预览' }));
    expect(await within(dialog).findByText(/预览成功（v0.1.0）/)).toBeTruthy();
    expect(within(dialog).getByText(/"model": "demo"/)).toBeTruthy();
    expect(mocks.previewLocalCollector).toHaveBeenCalledWith('collector-one', 20, expect.anything());
  });

  it('lists only matching authorized directories and requires explicit reset before a rescan', async () => {
    mocks.listPluginSources.mockResolvedValue([source('official', [
      { id: 'one', name: 'One', category: 'local_collector', versions: ['1'] },
      { id: 'two', name: 'Two', category: 'local_collector', versions: ['1'] },
    ])]);
    mocks.listPluginInstalls.mockResolvedValue([install('one', '1', true), install('two', '1', true)]);
    const common = { state: 'enabled', active_version: '1', runner_attached: true, runner_version: '1', runtime_authorized: true };
    mocks.listLocalCollectors.mockResolvedValue({ storage_available: true, collectors: [
      { ...common, revision: 1, plugin_id: 'one', allowed_roots: ['/authorized'] },
      { ...common, revision: 2, plugin_id: 'two', allowed_roots: ['/stale'] },
    ] });
    mocks.scanLocalCollector.mockResolvedValue({ plugin_id: 'one', version: '1', scanned_items: 4, summary: {} });
    render(<MemoryRouter><CollectorsPane directoryOpen onDirectoryChange={vi.fn()} /></MemoryRouter>);
    const panel = within(await screen.findByRole('dialog'));
    expect(await panel.findByText('/authorized')).toBeTruthy();
    expect(panel.queryByText('/stale')).toBeNull();
    const buttons = panel.getAllByRole('button', { name: '重新扫描' }) as HTMLButtonElement[];
    expect(buttons[1].disabled).toBe(true);
    fireEvent.click(buttons[0]);
    fireEvent.click(panel.getByText('取消'));
    expect(mocks.scanLocalCollector).not.toHaveBeenCalled();
    fireEvent.click(panel.getAllByText('重新扫描')[0]);
    fireEvent.click(panel.getByText('确认重新扫描'));
    expect(mocks.scanLocalCollector).toHaveBeenCalledWith('one', { reset_cursor: true }, expect.anything());
    expect(await panel.findByText(/扫描完成：本次采集 4/)).toBeTruthy();
  });

  it('offers distinct installation targets for namesakes without choosing a source implicitly', async () => {
    const pkg = { id: 'shared', name: 'Shared', category: 'local_collector', versions: ['1'] };
    mocks.listPluginSources.mockResolvedValue([source('official', [pkg]), source('mirror', [pkg])]);
    mocks.listPluginInstalls.mockResolvedValue([]);
    mocks.listLocalCollectors.mockResolvedValue({ storage_available: true, collectors: [] });
    renderPane();
    const links = await screen.findAllByRole('link', { name: /校验并安装/ });
    expect(links.map((link) => link.getAttribute('href'))).toEqual([
      '/plugin-installations?kind=local_collector&entry=shared&source=mirror',
      '/plugin-installations?kind=local_collector&entry=shared&source=official',
    ]);
    fireEvent.click(screen.getByRole('button', { name: /^官方/ }));
    expect(screen.getByRole('link', { name: /校验并安装/ }).getAttribute('href')).toBe(links[1].getAttribute('href'));
    fireEvent.click(screen.getByRole('button', { name: '详情' }));
    expect(screen.getByRole('link', { name: '打开安装管理' }).getAttribute('href')).toBe(links[1].getAttribute('href'));
    expect(mocks.pluginInstallAction).not.toHaveBeenCalled();
  });

  it.each(['provider', 'mixed', 'duplicate', 'missing version'])('isolates %s records sharing a collector ID', async (kind) => {
    const pkg = { id: 'shared', name: 'Shared', category: 'local_collector', versions: ['1'] };
    const record = install('shared', '1', true);
    if (kind === 'provider') record.versions['1'].category = 'agent';
    if (kind === 'mixed') record.versions['2'] = { ...record.versions['1'], version: '2', category: 'agent' };
    if (kind === 'missing version') record.active_version = '2';
    mocks.listPluginSources.mockResolvedValue([source('official', [pkg])]);
    mocks.listPluginInstalls.mockResolvedValue(kind === 'duplicate' ? [record, { ...record, revision: 2 }] : [record]);
    mocks.listLocalCollectors.mockResolvedValue({ storage_available: true, collectors: [] });
    renderPane();
    const row = (await screen.findByText('Shared')).closest('li')!;
    expect(within(row).getByText('安装状态未确认')).toBeTruthy();
    expect(within(row).queryByRole('button', { name: /^(停用|启用)$/ })).toBeNull();
    expect(within(row).queryByRole('link', { name: /校验并安装/ })).toBeNull();
    fireEvent.click(within(row).getByRole('button', { name: '详情' }));
    expect(screen.queryByRole('button', { name: /^(卸载|导出 ZIP)$/ })).toBeNull();
    expect(mocks.pluginInstallAction).not.toHaveBeenCalled();
  });

  it('uses the collector identity for its mark without implying that it can run', async () => {
    mocks.listPluginSources.mockResolvedValue([source('official', [
      { id: 'agent2api-collector-gemini-cli', name: 'CLI usage', category: 'local_collector', versions: [] },
      { id: 'my-collector', name: 'Gemini', category: 'local_collector', versions: [] },
    ])]);
    mocks.listPluginInstalls.mockResolvedValue([]);
    mocks.listLocalCollectors.mockRejectedValue(Object.assign(new Error('off'), { status: 503 }));
    renderPane();
    const known = (await screen.findByText('CLI usage')).closest('li')!;
    expect(known.querySelector('img')?.getAttribute('src')).toBe('/providers/gemini-cli.svg');
    const other = screen.getByText('Gemini').closest('li')!;
    expect(other.querySelector('img')).toBeNull();
    expect(other.querySelector('.aigx-plugin-icon svg')).not.toBeNull();
    expect((within(known).getByRole('button', { name: '运行采集' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('filters by install state and keyword', async () => {
    mocks.listPluginSources.mockResolvedValue([
      source('official', [
        { id: 'collector-a', name: 'Alpha Collector', category: 'local_collector', versions: ['0.1.0'] },
        { id: 'collector-b', name: 'Beta Collector', category: 'local_collector', versions: ['0.2.0'] },
      ]),
    ]);
    mocks.listPluginInstalls.mockResolvedValue([install('collector-a', '0.1.0', false)]);
    mocks.listLocalCollectors.mockResolvedValue({ storage_available: true, collectors: [] });
    renderPane();

    expect(await screen.findByText('Alpha Collector')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '未安装' }));
    await waitFor(() => expect(screen.queryByText('Alpha Collector')).toBeNull());
    expect(screen.getByText('Beta Collector')).toBeTruthy();
  });

  it('marks install state unknown when the installs endpoint is unavailable', async () => {
    mocks.listPluginSources.mockResolvedValue([
      source('official', [{ id: 'collector-a', name: 'Alpha Collector', category: 'local_collector', versions: ['0.1.0'] }]),
    ]);
    mocks.listPluginInstalls.mockRejectedValue(Object.assign(new Error('off'), { status: 503 }));
    mocks.listLocalCollectors.mockResolvedValue({ storage_available: true, collectors: [] });
    renderPane();

    expect(await screen.findByText('Alpha Collector')).toBeTruthy();
    expect(screen.getAllByText('安装状态未确认').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('安装记录：当前部署未启用该接口。')).toBeTruthy();
    expect(screen.getByText('已安装 —')).toBeTruthy();
    expect(screen.getByText('运行器已就绪 — / —')).toBeTruthy();
    expect(screen.queryByText('已安装 0')).toBeNull();
  });

  it('does not attach an older installation revision to the current collector', async () => {
    mocks.listPluginSources.mockResolvedValue([
      source('official', [{ id: 'collector-a', name: 'Alpha Collector', category: 'local_collector', versions: ['0.1.0'] }]),
    ]);
    mocks.listPluginInstalls.mockResolvedValue([{ ...install('collector-a', '0.1.0', true), revision: 2 }]);
    mocks.listLocalCollectors.mockResolvedValue({ storage_available: true, collectors: [{
      plugin_id: 'collector-a', state: 'enabled', revision: 1, active_version: '0.1.0',
      runner_attached: true, runtime_authorized: true, runner_version: '0.1.0',
      last_scan_at_ms: 1_700_000_000_000, total_scans: 12, total_items: 99,
      last_item_count: 6, last_error: 'old revision',
    }] });
    renderPane();
    expect(await screen.findByText('运行器已就绪 — / 1')).toBeTruthy();
    const row = (await screen.findByText('Alpha Collector')).closest('li')!;
    expect(within(row).getByText('未确认')).toBeTruthy();
    expect(within(row).queryByText(/old revision/)).toBeNull();
    expect((within(row).getByRole('button', { name: '运行采集' }) as HTMLButtonElement).disabled).toBe(true);
    expect((within(row).getByRole('button', { name: '预览' }) as HTMLButtonElement).disabled).toBe(true);
    expect(mocks.scanLocalCollector).not.toHaveBeenCalled();
  });

  it.each([1, 2])('handles %i approved versions before first install without guessing an enable target', async (count) => {
    const pkg = { id: 'shared', name: 'Shared', category: 'local_collector', versions: ['1', '2'] };
    const record = { ...install('shared', '1', false), state: 'approved' };
    record.versions['1'].installed = false;
    if (count === 2) record.versions['2'] = { ...record.versions['1'], version: '2' };
    mocks.listPluginSources.mockResolvedValue([source('official', [pkg]), source('mirror', [pkg])]);
    mocks.listPluginInstalls.mockResolvedValue([record]);
    mocks.listLocalCollectors.mockResolvedValue({ storage_available: true, collectors: [] });
    mocks.pluginInstallAction.mockResolvedValue({});
    renderPane();
    expect(await screen.findByText('已批准 · 未启用')).toBeTruthy();
    expect(screen.queryByRole('link', { name: /校验并安装/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '详情' }));
    expect(screen.queryByRole('button', { name: '导出 ZIP' })).toBeNull();
    const dialog = screen.getByRole('dialog');
    const target = within(dialog).getByRole('link', { name: '打开安装管理' }).getAttribute('href');
    expect(target).toContain('source=official');
    fireEvent.click(within(dialog).getByText('关闭'));
    if (count === 1) {
      fireEvent.click(screen.getByRole('button', { name: '启用' }));
      expect(mocks.pluginInstallAction).toHaveBeenCalledWith('shared', 'enable',
        { expected_revision: 1, version: '1' }, expect.anything());
    } else {
      expect(screen.queryByRole('button', { name: '启用' })).toBeNull();
      expect(mocks.pluginInstallAction).not.toHaveBeenCalled();
    }
  });

  it('enables the unique approved installed version, not a newer catalog-only version', async () => {
    mocks.listPluginSources.mockResolvedValue([
      source('official', [{ id: 'collector-a', name: 'Alpha Collector', category: 'local_collector', versions: ['0.1.0', '0.2.0'] }]),
    ]);
    mocks.listPluginInstalls.mockResolvedValue([{ ...install('collector-a', '0.1.0', false), state: 'approved' }]);
    mocks.listLocalCollectors.mockResolvedValue({ storage_available: true, collectors: [] });
    mocks.pluginInstallAction.mockResolvedValue({});
    renderPane();
    fireEvent.click(await screen.findByRole('button', { name: '启用' }));
    await screen.findByText('已启用插件：Alpha Collector');
    expect(mocks.pluginInstallAction).toHaveBeenCalledWith('collector-a', 'enable',
      { expected_revision: 1, version: '0.1.0' }, expect.anything());
  });

  it('respects the shared query keyword', async () => {
    mocks.listPluginSources.mockResolvedValue([
      source('official', [
        { id: 'collector-a', name: 'Alpha Collector', category: 'local_collector', versions: ['0.1.0'] },
        { id: 'collector-b', name: 'Beta Collector', category: 'local_collector', versions: ['0.2.0'] },
      ]),
    ]);
    mocks.listPluginInstalls.mockResolvedValue([]);
    mocks.listLocalCollectors.mockResolvedValue({ storage_available: true, collectors: [] });
    renderPane('beta');

    expect(await screen.findByText('Beta Collector')).toBeTruthy();
    expect(screen.queryByText('Alpha Collector')).toBeNull();
  });

  it('shows filtered-empty state with reset button when filters hide all collectors', async () => {
    mocks.listPluginSources.mockResolvedValue([
      source('official', [
        { id: 'collector-a', name: 'Alpha Collector', category: 'local_collector', versions: ['0.1.0'] },
      ]),
    ]);
    mocks.listPluginInstalls.mockResolvedValue([]);
    mocks.listLocalCollectors.mockResolvedValue({ storage_available: true, collectors: [] });
    renderPane();

    await screen.findByText('Alpha Collector');
    fireEvent.click(screen.getByRole('button', { name: '已安装' }));
    expect(screen.getByText('当前筛选下没有本地采集器目录条目。')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '重置筛选' }));
    expect(screen.getByText('Alpha Collector')).toBeTruthy();
  });
});
