import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ScheduledPanel from './ScheduledPanel';
import { envelope, errorResponse, installFetch, sourceFixture, taskJobFixture, taskPluginFixture } from './workspaceTestFixtures';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: 'zh' },
    t: (value: string, values?: Record<string, unknown> | string) => {
      if (typeof values === 'string') return values;
      if (!values) return value;
      return Object.entries(values).reduce((text, [key, item]) => text.replace(`{{${key}}}`, String(item)), value);
    },
  }),
}));

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('ScheduledPanel', () => {
  it('summarizes task plugins and instances from the real task APIs', async () => {
    vi.stubGlobal('fetch', installFetch(url => {
      if (url === '/api/task-plugins') return envelope({ plugins: [taskPluginFixture] });
      if (url === '/api/task-jobs') return envelope({ jobs: [taskJobFixture] });
      if (url === '/api/plugins/sources') return envelope({ mode: 'plugin_source_configuration', install_approved: false, runtime_authorized: false, sources: [] });
      return undefined;
    }));
    render(<ScheduledPanel rail="scheduled" onRailChange={vi.fn()} onOpenPanel={vi.fn()} />);

    expect(await screen.findByText('任务插件 1')).toBeTruthy();
    expect(screen.getByText('运行器已就绪 1')).toBeTruthy();
    expect(screen.getByText('任务实例 1')).toBeTruthy();
    expect(screen.getByText('已启用实例 1')).toBeTruthy();
    expect(screen.getByText('Checkin Demo')).toBeTruthy();
    expect(screen.getByText('Morning checkin')).toBeTruthy();
    expect(screen.getByText('最近状态：success')).toBeTruthy();
    expect(screen.getByRole('link', { name: '前往插件定时任务' }).getAttribute('href')).toBe('/plugin-tasks');
    expect(screen.getByText(/AIGX 没有任务插件安装\/更新\/启停接口/)).toBeTruthy();
  });

  it('marks task plugin runtime as not ready and reports unavailable endpoints', async () => {
    vi.stubGlobal('fetch', installFetch(url => {
      if (url === '/api/task-plugins') return envelope({ plugins: [{ ...taskPluginFixture, runtimeReady: false }] });
      if (url === '/api/task-jobs') return errorResponse(503);
      if (url === '/api/plugins/sources') return envelope({ mode: 'plugin_source_configuration', install_approved: false, runtime_authorized: false, sources: [] });
      return undefined;
    }));
    render(<ScheduledPanel rail="scheduled" onRailChange={vi.fn()} onOpenPanel={vi.fn()} />);

    expect(await screen.findByText('运行器未就绪')).toBeTruthy();
    expect(screen.getByText('当前部署未启用任务实例接口（503）。')).toBeTruthy();
  });

  it('reports both endpoints unavailable on 503', async () => {
    vi.stubGlobal('fetch', installFetch(url => {
      if (url === '/api/task-plugins' || url === '/api/task-jobs') return errorResponse(503);
      if (url === '/api/plugins/sources') return envelope({ mode: 'plugin_source_configuration', install_approved: false, runtime_authorized: false, sources: [] });
      return undefined;
    }));
    render(<ScheduledPanel rail="scheduled" onRailChange={vi.fn()} onOpenPanel={vi.fn()} />);
    expect(await screen.findByText('当前部署未启用任务插件接口（503）。')).toBeTruthy();
    expect(screen.getByText('当前部署未启用任务实例接口（503）。')).toBeTruthy();
  });

  it('lists upstream_discovery scheduled_task rows honestly without claiming they are installed or scheduled', async () => {
    const sha = 'c'.repeat(64);
    const feedSource = {
      ...sourceFixture,
      id: 'a2a-official',
      url: 'https://cdn.agent2api.dev/agent2api/feeds/plugins/catalog.json',
      snapshot: {
        ...sourceFixture.snapshot!,
        entries: [],
        upstream_discovery: {
          feed_kind: 'official',
          packages: [
            {
              id: 'task-one', name: 'Task One', family: 'scheduled_task', enabled: true, status: 'listed_only',
              releases: [{ release_ref: 'v1', prerelease: false, artifact: { version: '1.0.0', target: 'wasm32-unknown-unknown', sha256: sha, size: 10 } }],
            },
            { id: 'task-off', name: 'Disabled Task', family: 'scheduled_task', enabled: false, status: 'upstream_disabled', releases: [] },
          ],
        },
      },
    };
    vi.stubGlobal('fetch', installFetch(url => {
      if (url === '/api/task-plugins') return envelope({ plugins: [] });
      if (url === '/api/task-jobs') return envelope({ jobs: [] });
      if (url === '/api/plugins/sources') return envelope({ mode: 'plugin_source_configuration', install_approved: false, runtime_authorized: false, sources: [feedSource] });
      return undefined;
    }));
    render(<ScheduledPanel rail="scheduled" onRailChange={vi.fn()} onOpenPanel={vi.fn()} />);

    expect(await screen.findByRole('heading', { name: '定时任务插件目录（上游发现）' })).toBeTruthy();
    expect(screen.getByText('Task One')).toBeTruthy();
    expect(screen.getByText('Disabled Task')).toBeTruthy();
    expect(screen.getByText('声明版本：1.0.0')).toBeTruthy();
    expect(screen.getByText('上游已禁用')).toBeTruthy();
    expect(screen.getAllByText('仅发现').length).toBe(1);
    expect(screen.getByText('目录发现 2')).toBeTruthy();
    expect(screen.getByText(/仅目录声明，不等于已安装、已排程或可运行/)).toBeTruthy();
  });
});
