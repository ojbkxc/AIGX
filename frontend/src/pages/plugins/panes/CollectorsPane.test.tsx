import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  listPluginSources: vi.fn(),
  listPluginInstalls: vi.fn(),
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
  };
});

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
  it('lists local collectors only, disables run with an explicit reason', async () => {
    mocks.listPluginSources.mockResolvedValue([
      source('official', [
        { id: 'collector-one', name: 'Collector One', category: 'local_collector', versions: ['0.1.0'] },
        { id: 'provider-x', name: 'Provider X', category: 'provider', versions: ['1.0.0'] },
      ]),
    ]);
    mocks.listPluginInstalls.mockResolvedValue([install('collector-one', '0.1.0', true)]);
    renderPane();

    expect(await screen.findByText('Collector One')).toBeTruthy();
    expect(screen.queryByText('Provider X')).toBeNull();
    expect(screen.getByText('采集运行不可用')).toBeTruthy();
    expect(screen.getByText('已启用（配置）')).toBeTruthy();
    const row = screen.getByText('Collector One').closest('li')!;
    expect(within(row).getByText('本地')).toBeTruthy();

    const run = screen.getByRole('button', { name: '运行采集' });
    expect((run as HTMLButtonElement).disabled).toBe(true);
    expect(run.getAttribute('title')).toBe('AIGX 没有采集运行接口，无法启动采集');
    expect(screen.getByText('不可用：无采集运行接口')).toBeTruthy();
  });

  it('uses the collector identity for its mark without implying that it can run', async () => {
    mocks.listPluginSources.mockResolvedValue([source('official', [
      { id: 'agent2api-collector-gemini-cli', name: 'CLI usage', category: 'local_collector', versions: [] },
      { id: 'my-collector', name: 'Gemini', category: 'local_collector', versions: [] },
    ])]);
    mocks.listPluginInstalls.mockResolvedValue([]);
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
    renderPane();

    expect(await screen.findByText('Alpha Collector')).toBeTruthy();
    expect(screen.getAllByText('安装状态未确认').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('安装记录：当前部署未启用该接口。')).toBeTruthy();
  });

  it('respects the shared query keyword', async () => {
    mocks.listPluginSources.mockResolvedValue([
      source('official', [
        { id: 'collector-a', name: 'Alpha Collector', category: 'local_collector', versions: ['0.1.0'] },
        { id: 'collector-b', name: 'Beta Collector', category: 'local_collector', versions: ['0.2.0'] },
      ]),
    ]);
    mocks.listPluginInstalls.mockResolvedValue([]);
    renderPane('beta');

    expect(await screen.findByText('Beta Collector')).toBeTruthy();
    expect(screen.queryByText('Alpha Collector')).toBeNull();
  });
});
