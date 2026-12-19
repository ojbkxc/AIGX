import { cleanup, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import type { VersionRecord } from '../api/pluginCenter';
import { listPluginInstalls } from '../api/pluginCenter';
import PluginTasks from './PluginTasks';

vi.mock('../api/pluginCenter', () => ({ listPluginInstalls: vi.fn() }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (s: string) => s }) }));
afterEach(() => { cleanup(); vi.clearAllMocks(); });

const record = (category: VersionRecord['category'], installed: boolean) => ({ category, installed,
  version: '1.0', source_id: 'official', archive_bytes: 12 }) as VersionRecord;
const mount = () => render(<MemoryRouter><PluginTasks /></MemoryRouter>);

it('separates scheduled package records from task instances and retains real read-only status', async () => {
  vi.mocked(listPluginInstalls).mockResolvedValue([
    { plugin_id: 'task-signed', revision: 1, active_version: null, state: 'approved', versions: { '1.0': record('scheduled_task', false) } },
    { plugin_id: 'ordinary-provider', revision: 2, active_version: '1.0', state: 'enabled', versions: { '1.0': record('agent', true) } },
  ]);
  mount();
  const plugins = screen.getByRole('region', { name: '定时任务插件' });
  expect(await within(plugins).findByText('task-signed')).toBeTruthy();
  expect(within(plugins).getByText('已批准，未安装')).toBeTruthy();
  expect(within(plugins).queryByText('ordinary-provider')).toBeNull();
  expect(within(plugins).getByRole('link', { name: '浏览定时插件目录' }).getAttribute('href'))
    .toBe('/plugin-installations?kind=scheduled_task');
  const jobs = screen.getByRole('region', { name: '任务实例' });
  expect(within(jobs).getByRole('status').textContent).toContain('任务实例接口尚未接入');
  expect(within(jobs).queryByRole('button')).toBeNull();
  expect(listPluginInstalls).toHaveBeenCalledTimes(1);
});

it('does not report a failed install-list read as an empty result', async () => {
  vi.mocked(listPluginInstalls).mockRejectedValue({ status: 503 });
  mount();
  expect(await screen.findByText('当前部署未开放定时插件安装记录。')).toBeTruthy();
  expect(screen.queryByText('暂无定时插件安装记录。')).toBeNull();
});
