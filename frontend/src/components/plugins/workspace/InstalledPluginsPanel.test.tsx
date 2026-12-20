import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import InstalledPluginsPanel from './InstalledPluginsPanel';
import {
  anomalyInstall,
  approvedOnlyInstall,
  envelope,
  errorResponse,
  installFetch,
  updatableInstall,
  upgradedInstall,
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

describe('InstalledPluginsPanel', () => {
  it('shows real update candidates and upgrades only already-approved candidates', async () => {
    let upgraded = false;
    let upgradeBody: unknown;
    const fetch = installFetch((url, init) => {
      const method = init?.method ?? 'GET';
      if (url === '/api/plugins/installs' && method === 'GET') {
        return envelope({
          mode: 'plugin_install_state', runner_attached: false, runtime_authorized: false,
          installs: upgraded ? [upgradedInstall, anomalyInstall] : [updatableInstall, anomalyInstall],
        });
      }
      if (url === '/api/plugins/installs/provider-one/upgrade' && method === 'POST') {
        upgraded = true;
        upgradeBody = JSON.parse(String(init?.body));
        return envelope({
          mode: 'plugin_install_lifecycle', runner_attached: false, runtime_authorized: false,
          install: upgradedInstall,
        });
      }
      return undefined;
    });
    vi.stubGlobal('fetch', fetch);
    render(<InstalledPluginsPanel rail="updatable" onRailChange={vi.fn()} onOpenPanel={vi.fn()} />);

    expect(await screen.findByRole('heading', { name: '可更新插件' })).toBeTruthy();
    expect(await screen.findByText(/1\.0\.0 → 1\.0\.1（来源 custom，候选版本已批准）/)).toBeTruthy();
    expect(screen.queryByText('stale-plugin')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '升级到 1.0.1' }));
    expect(screen.getByText('确认升级 provider-one 到 1.0.1？')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '确认升级' }));

    expect(await screen.findByText('已升级 provider-one 到 1.0.1。')).toBeTruthy();
    expect(upgradeBody).toEqual({ expected_revision: 3, version: '1.0.1' });
    await waitFor(() => expect(screen.getByText('没有可更新的已启用插件。')).toBeTruthy());
  });

  it('keeps startup errors unavailable and lists update anomalies under an explicit label', async () => {
    vi.stubGlobal('fetch', installFetch(url => (url === '/api/plugins/installs'
      ? envelope({ mode: 'plugin_install_state', runner_attached: false, runtime_authorized: false, installs: [anomalyInstall] })
      : undefined)));
    render(<InstalledPluginsPanel rail="error" onRailChange={vi.fn()} onOpenPanel={vi.fn()} />);

    expect(await screen.findByText('启动异常诊断不可用')).toBeTruthy();
    expect(screen.getByRole('heading', { name: '更新核查异常（不是启动异常）' })).toBeTruthy();
    expect(screen.getByText('stale-plugin')).toBeTruthy();
    expect(screen.getByText(/目录快照已过期/)).toBeTruthy();
  });

  it('filters installed records and separates approved-only records', async () => {
    vi.stubGlobal('fetch', installFetch(url => (url === '/api/plugins/installs'
      ? envelope({ mode: 'plugin_install_state', runner_attached: false, runtime_authorized: false, installs: [updatableInstall, approvedOnlyInstall] })
      : undefined)));
    render(<InstalledPluginsPanel rail="installed" onRailChange={vi.fn()} onOpenPanel={vi.fn()} />);

    expect(await screen.findByRole('heading', { name: '已安装插件' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: '已批准但尚未安装' })).toBeTruthy();
    expect(screen.getAllByText('provider-one').length).toBeGreaterThan(0);
    expect(screen.getAllByText('approved-only').length).toBeGreaterThan(0);

    fireEvent.change(screen.getByLabelText('筛选安装记录（插件、版本或来源）'), { target: { value: 'approved' } });
    expect(screen.queryByText('provider-one')).toBeNull();
    expect(screen.getAllByText('approved-only').length).toBeGreaterThan(0);
  });

  it('shows 503 as unavailable instead of an empty list', async () => {
    vi.stubGlobal('fetch', installFetch(url => (url === '/api/plugins/installs' ? errorResponse(503) : undefined)));
    render(<InstalledPluginsPanel rail="installed" onRailChange={vi.fn()} onOpenPanel={vi.fn()} />);
    expect(await screen.findByText('当前部署未启用插件安装记录接口（503）。')).toBeTruthy();
  });
});
