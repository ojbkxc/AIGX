import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ScheduledPanel from './ScheduledPanel';
import { envelope, errorResponse, installFetch, taskJobFixture, taskPluginFixture } from './workspaceTestFixtures';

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
      return undefined;
    }));
    render(<ScheduledPanel rail="scheduled" onRailChange={vi.fn()} onOpenPanel={vi.fn()} />);

    expect(await screen.findByText('运行器未就绪')).toBeTruthy();
    expect(screen.getByText('当前部署未启用任务实例接口（503）。')).toBeTruthy();
  });

  it('reports both endpoints unavailable on 503', async () => {
    vi.stubGlobal('fetch', installFetch(url => (
      url === '/api/task-plugins' || url === '/api/task-jobs' ? errorResponse(503) : undefined
    )));
    render(<ScheduledPanel rail="scheduled" onRailChange={vi.fn()} onOpenPanel={vi.fn()} />);
    expect(await screen.findByText('当前部署未启用任务插件接口（503）。')).toBeTruthy();
    expect(screen.getByText('当前部署未启用任务实例接口（503）。')).toBeTruthy();
  });
});
