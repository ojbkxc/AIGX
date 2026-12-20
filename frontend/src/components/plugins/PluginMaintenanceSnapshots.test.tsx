import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { listPluginSources, type PluginSource } from '../../api/pluginCenter';
import PluginMaintenanceSnapshots from './PluginMaintenanceSnapshots';

vi.mock('../../api/pluginCenter', () => ({ listPluginSources: vi.fn() }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (value: string) => value }) }));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

const source: PluginSource = {
  id: 'a2a-main', url: 'https://example.invalid/feed', revision: 2, trusted_keys: [],
  snapshot: {
    revision: 4, source_revision: 1, catalog_sha256: 'a'.repeat(64), fetched_at_utc_ms: Date.parse('2026-12-20T00:12:09Z'),
    schema_version: 2, entries: [], omitted_entries: 0, upstream_discovery: { feed_kind: 'official', packages: [] },
  },
};

const mount = () => render(<MemoryRouter><PluginMaintenanceSnapshots /></MemoryRouter>);
const read = () => fireEvent.click(screen.getByRole('button', { name: '读取已保存的目录快照' }));

it('loads only on demand and shows the persisted snapshot without calling it current', async () => {
  vi.mocked(listPluginSources).mockResolvedValue([source, { ...source, id: 'custom', snapshot: null }]);
  mount();
  expect(listPluginSources).not.toHaveBeenCalled();
  read();
  expect((await screen.findByText('2026-12-20 00:12:09 UTC')).getAttribute('datetime')).toBe('2026-12-20T00:12:09.000Z');
  const rows = screen.getAllByRole('listitem');
  expect(within(rows[0]).getByText('此快照来自旧的来源配置，请在安装管理核对后手动刷新。')).toBeTruthy();
  expect(within(rows[1]).getByText('尚无目录快照')).toBeTruthy();
  expect(screen.getByRole('link', { name: '前往安装管理' }).getAttribute('href')).toBe('/plugin-installations');
  expect(listPluginSources).toHaveBeenCalledTimes(1);
});

it('distinguishes unavailable and failed reads from an empty list', async () => {
  vi.mocked(listPluginSources).mockRejectedValueOnce({ status: 503 }).mockRejectedValueOnce(new Error('network'));
  mount(); read();
  expect(await screen.findByText('当前部署未开放插件目录快照查询。')).toBeTruthy();
  read();
  expect((await screen.findByRole('alert')).textContent).toBe('无法读取已保存的插件目录快照。');
  expect(screen.queryByText('没有已配置的插件源。请先添加 HTTPS 插件源。')).toBeNull();
});
