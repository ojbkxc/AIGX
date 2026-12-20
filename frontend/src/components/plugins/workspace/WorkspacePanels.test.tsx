import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import FileInspectPanel from './FileInspectPanel';
import SettingsPanel from './SettingsPanel';
import NotesPanel from './NotesPanel';
import {
  PLUGIN_WORKSPACE_PANELS,
  PluginWorkspacePanels,
  WORKSPACE_PANEL_IDS,
  WORKSPACE_RAIL_PANEL,
  WORKSPACE_RAIL_KEYS,
  type WorkspacePanelId,
} from './index';
import {
  approvedOnlyInstall,
  envelope,
  errorResponse,
  installFetch,
  updatableInstall,
} from './workspaceTestFixtures';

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

describe('FileInspectPanel', () => {
  it('reuses the real preview panel and states local install is unavailable', () => {
    const onOpenPanel = vi.fn();
    render(<FileInspectPanel rail="installed" onRailChange={vi.fn()} onOpenPanel={onOpenPanel} />);

    expect(screen.getByRole('heading', { name: '文件与离线检查' })).toBeTruthy();
    expect(screen.getByText('本地落盘安装不可用')).toBeTruthy();
    expect(screen.getByRole('heading', { name: '插件文件检查' })).toBeTruthy();
    expect(screen.getByRole('link', { name: '前往安装管理' }).getAttribute('href')).toBe('/plugin-installations');

    fireEvent.click(screen.getByRole('button', { name: '插件源管理' }));
    expect(onOpenPanel).toHaveBeenCalledWith('sources');
  });
});

describe('SettingsPanel', () => {
  it('renders real runtime capacity plus explicit unavailable settings and system links', async () => {
    const fetch = installFetch(url => (url === '/api/plugins/capacity' ? errorResponse(503) : undefined));
    vi.stubGlobal('fetch', fetch);
    const onOpenPanel = vi.fn();
    render(<SettingsPanel rail="installed" onRailChange={vi.fn()} onOpenPanel={onOpenPanel} />);

    expect(await screen.findByRole('heading', { name: '运行与设置' })).toBeTruthy();
    expect(fetch).toHaveBeenCalledWith('/api/plugins/capacity', expect.anything());
    expect(await screen.findByText('运行容量接口尚未就绪')).toBeTruthy();
    expect(screen.getByRole('heading', { name: '当前不可用的插件设置' })).toBeTruthy();
    expect(screen.getByText('Bun 运行时')).toBeTruthy();
    expect(screen.getByText('自动更新插件')).toBeTruthy();
    expect(screen.getByText('第三方 WASM 控制器（prepare/confirm）')).toBeTruthy();
    expect(screen.getAllByText('不可用').length).toBeGreaterThanOrEqual(6);
    expect(screen.getByRole('link', { name: '系统更新设置（更新通道 / 自动检查）' }).getAttribute('href'))
      .toBe('/settings?tab=about&section=settings-sec-update');
    expect(screen.getByRole('link', { name: '出网代理设置' }).getAttribute('href'))
      .toBe('/settings?tab=gateway&section=settings-sec-network');
    expect(screen.getByRole('link', { name: '自动维护（插件目录检查 / 维护快照）' }).getAttribute('href'))
      .toBe('/settings?tab=about&section=settings-sec-maintenance');

    fireEvent.click(screen.getByRole('button', { name: '插件源管理' }));
    expect(onOpenPanel).toHaveBeenCalledWith('sources');
  });
});

describe('NotesPanel', () => {
  it('states release notes are unavailable and lists real installed versions', async () => {
    vi.stubGlobal('fetch', installFetch(url => (url === '/api/plugins/installs'
      ? envelope({ mode: 'plugin_install_state', runner_attached: false, runtime_authorized: false, installs: [updatableInstall, approvedOnlyInstall] })
      : undefined)));
    render(<NotesPanel rail="installed" onRailChange={vi.fn()} onOpenPanel={vi.fn()} />);

    expect(await screen.findByText('更新日志不可用')).toBeTruthy();
    expect(await screen.findByText('provider-one')).toBeTruthy();
    expect(screen.getByText('approved-only')).toBeTruthy();
    expect(screen.getByText('已批准安装 · 未启用')).toBeTruthy();
    expect(screen.getByRole('link', { name: '查看插件兼容矩阵' }).getAttribute('href')).toBe('/plugin-compatibility');
  });

  it('shows 503 as unavailable', async () => {
    vi.stubGlobal('fetch', installFetch(url => (url === '/api/plugins/installs' ? errorResponse(503) : undefined)));
    render(<NotesPanel rail="installed" onRailChange={vi.fn()} onOpenPanel={vi.fn()} />);
    expect(await screen.findByText('当前部署未启用插件安装记录接口（503）。')).toBeTruthy();
  });
});

describe('workspace panel registry', () => {
  it('exports a stable panel map and rail mapping for the shell', () => {
    expect(WORKSPACE_PANEL_IDS).toEqual([
      'home', 'installed', 'providers', 'scheduled', 'collectors', 'sources', 'file-inspect', 'settings', 'notes',
    ]);
    expect(WORKSPACE_RAIL_KEYS).toEqual(['installed', 'updatable', 'error', 'providers', 'scheduled', 'collectors']);
    expect(Object.keys(PLUGIN_WORKSPACE_PANELS).sort()).toEqual([...WORKSPACE_PANEL_IDS].sort());
    expect(WORKSPACE_RAIL_PANEL).toEqual({
      installed: 'installed',
      updatable: 'installed',
      error: 'installed',
      providers: 'providers',
      scheduled: 'scheduled',
      collectors: 'collectors',
    });
    for (const id of WORKSPACE_PANEL_IDS) {
      expect(typeof PLUGIN_WORKSPACE_PANELS[id as WorkspacePanelId]).toBe('function');
    }
  });

  it('renders any panel independently through PluginWorkspacePanels', async () => {
    vi.stubGlobal('fetch', installFetch(url => (url === '/api/plugins/installs'
      ? envelope({ mode: 'plugin_install_state', runner_attached: false, runtime_authorized: false, installs: [updatableInstall] })
      : undefined)));
    render(<PluginWorkspacePanels panel="notes" rail="installed" onRailChange={vi.fn()} onOpenPanel={vi.fn()} />);
    expect(await screen.findByText('更新日志不可用')).toBeTruthy();
  });
});
