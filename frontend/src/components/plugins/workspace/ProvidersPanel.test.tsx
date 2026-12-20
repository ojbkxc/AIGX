import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ProvidersPanel from './ProvidersPanel';
import {
  discoverySourceFixture,
  envelope,
  errorResponse,
  installFetch,
  sourceFixture,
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

describe('ProvidersPanel', () => {
  it('builds marketplace rows from real source snapshots and installs', async () => {
    vi.stubGlobal('fetch', installFetch(url => {
      if (url === '/api/plugins/sources') {
        return envelope({
          mode: 'plugin_source_configuration', install_approved: false, runtime_authorized: false,
          sources: [sourceFixture, discoverySourceFixture],
        });
      }
      if (url === '/api/plugins/installs') {
        return envelope({
          mode: 'plugin_install_state', runner_attached: false, runtime_authorized: false,
          installs: [updatableInstall],
        });
      }
      return undefined;
    }));
    const onOpenPanel = vi.fn();
    render(<ProvidersPanel rail="providers" onRailChange={vi.fn()} onOpenPanel={onOpenPanel} />);

    expect(await screen.findByText('目录条目 2')).toBeTruthy();
    expect(screen.getByText('已安装 1')).toBeTruthy();
    expect(screen.getByText('可更新 1')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Provider One' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'A2A Provider' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Provider One' }));
    const detail = await screen.findByRole('region', { name: '所选提供商插件' });
    expect(detail.textContent).toContain('provider-one');
    expect(detail.textContent).toContain('已安装');
    expect(detail.textContent).toContain('可更新');
    const link = screen.getByRole('link', { name: '在安装管理页打开详情' });
    expect(link.getAttribute('href')).toBe('/plugin-installations?ecosystem=custom&source=custom&entry=provider-one');

    fireEvent.click(screen.getByRole('button', { name: /自定义源/ }));
    fireEvent.click(screen.getByRole('button', { name: '管理自定义源' }));
    expect(onOpenPanel).toHaveBeenCalledWith('sources');
  });

  it('keeps installed state unknown when installs are unavailable', async () => {
    vi.stubGlobal('fetch', installFetch(url => {
      if (url === '/api/plugins/sources') {
        return envelope({ mode: 'plugin_source_configuration', install_approved: false, runtime_authorized: false, sources: [sourceFixture] });
      }
      if (url === '/api/plugins/installs') return errorResponse(503);
      return undefined;
    }));
    render(<ProvidersPanel rail="providers" onRailChange={vi.fn()} onOpenPanel={vi.fn()} />);

    expect(await screen.findByText(/安装记录接口未启用（503）/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Provider One' })).toBeTruthy();
    expect(screen.getAllByText('安装状态未确认').length).toBeGreaterThanOrEqual(1);
  });

  it('reports source failures instead of an empty gallery', async () => {
    vi.stubGlobal('fetch', installFetch(url => {
      if (url === '/api/plugins/sources') return errorResponse(503);
      if (url === '/api/plugins/installs') return errorResponse(503);
      return undefined;
    }));
    render(<ProvidersPanel rail="providers" onRailChange={vi.fn()} onOpenPanel={vi.fn()} />);
    expect(await screen.findByText('当前部署未启用插件源接口（503）。')).toBeTruthy();
  });
});
