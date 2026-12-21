import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WorkspaceHomePanel from './WorkspaceHomePanel';
import {
  anomalyInstall,
  approvedOnlyInstall,
  envelope,
  errorResponse,
  installFetch,
  sourceFixture,
  taskJobFixture,
  taskPluginFixture,
  updatableInstall,
} from './workspaceTestFixtures';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (value: string, values?: Record<string, unknown> | string) => {
      if (typeof values === 'string') return values;
      if (!values) return value;
      return Object.entries(values).reduce((text, [key, item]) => text.replace(`{{${key}}}`, String(item)), value);
    },
  }),
}));

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('WorkspaceHomePanel', () => {
  it('aggregates rail counts from real APIs and never invents startup errors', async () => {
    const fetch = installFetch(url => {
      switch (url) {
        case '/api/plugins/sources':
          return envelope({ mode: 'plugin_source_configuration', install_approved: false, runtime_authorized: false, sources: [sourceFixture] });
        case '/api/plugins/installs':
          return envelope({ mode: 'plugin_install_state', runner_attached: false, runtime_authorized: false, installs: [updatableInstall, anomalyInstall, approvedOnlyInstall] });
        case '/api/task-plugins':
          return envelope({ plugins: [taskPluginFixture] });
        case '/api/task-jobs':
          return envelope({ jobs: [taskJobFixture] });
        default:
          return undefined;
      }
    });
    vi.stubGlobal('fetch', fetch);
    const onRailChange = vi.fn();
    render(<WorkspaceHomePanel rail="providers" onRailChange={onRailChange} onOpenPanel={vi.fn()} />);

    const installedCard = await screen.findByRole('button', { name: /已安装插件/ });
    await waitFor(() => expect(installedCard.textContent).toContain('2'));
    expect(screen.getByRole('button', { name: /可更新插件/ }).textContent).toContain('1');
    expect(screen.getByRole('button', { name: /启动异常/ }).textContent).toContain('不可用');
    expect(screen.getByRole('button', { name: /提供商插件/ }).textContent).toContain('1');
    expect(screen.getByRole('button', { name: /定时任务/ }).textContent).toContain('1');
    expect(screen.getByRole('button', { name: /用量采集/ }).textContent).toContain('1');
    expect(screen.getByRole('button', { name: /已安装插件/ }).getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByRole('button', { name: /提供商插件/ }).getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(screen.getByRole('button', { name: /提供商插件/ }));
    expect(onRailChange).toHaveBeenCalledWith('providers');
    // 面板入口统一由工作区子导航承担：首页不再重复渲染一排「插件源管理」等按钮。
    expect(screen.queryByRole('button', { name: '插件源管理' })).toBeNull();
    expect(screen.getByRole('link', { name: '前往安装管理' }).getAttribute('href')).toBe('/plugin-installations');
    const catalogEntry = screen.getByRole('link', { name: '安装 A2A 插件（插件目录）' });
    expect(catalogEntry.getAttribute('href')).toBe('/plugin-installations');
    expect(catalogEntry.className).toContain('btn-primary');
  });

  it('reports 503 endpoints as unavailable instead of zero counts', async () => {
    const fetch = installFetch(url => {
      switch (url) {
        case '/api/plugins/sources':
          return envelope({ mode: 'plugin_source_configuration', install_approved: false, runtime_authorized: false, sources: [sourceFixture] });
        case '/api/plugins/installs':
        case '/api/task-plugins':
        case '/api/task-jobs':
          return errorResponse(503, 'disabled');
        default:
          return undefined;
      }
    });
    vi.stubGlobal('fetch', fetch);
    render(<WorkspaceHomePanel rail="installed" onRailChange={vi.fn()} onOpenPanel={vi.fn()} />);

    expect(await screen.findByText('安装记录：当前部署未启用该接口。')).toBeTruthy();
    expect(screen.getByText('任务插件：当前部署未启用该接口。')).toBeTruthy();
    expect(screen.getByText('任务实例：当前部署未启用该接口。')).toBeTruthy();
    expect(screen.getByRole('button', { name: /已安装插件/ }).textContent).toContain('—');
    expect(screen.getByRole('button', { name: /启动异常/ }).textContent).toContain('不可用');
  });
});
