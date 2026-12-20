import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WorkspacePanelProps, WorkspacePanelRegistry } from '../components/plugins/workspace-shell/types';
import PluginsWorkspace from './PluginsWorkspace';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (value: string) => value }) }));
afterEach(() => cleanup());

type Recorded = {
  panel: string;
  rail: WorkspacePanelProps['rail'];
  onRailChange: WorkspacePanelProps['onRailChange'];
  onOpenPanel: WorkspacePanelProps['onOpenPanel'];
};

function makePanels(record: Recorded[]): WorkspacePanelRegistry {
  const panel = (id: string) => (props: WorkspacePanelProps) => {
    record.push({ panel: id, rail: props.rail, onRailChange: props.onRailChange, onOpenPanel: props.onOpenPanel });
    return (
      <div data-testid={`fake-panel-${id}`}>
        <span>{`rail:${props.rail}`}</span>
        <button type="button" onClick={() => props.onRailChange('providers')}>go-providers</button>
        <button type="button" onClick={() => props.onOpenPanel('sources')}>go-sources</button>
      </div>
    );
  };
  return {
    home: panel('home'),
    installed: panel('installed'),
    providers: panel('providers'),
    scheduled: panel('scheduled'),
    collectors: panel('collectors'),
    sources: panel('sources'),
    'file-inspect': panel('file-inspect'),
    settings: panel('settings'),
    notes: panel('notes'),
  };
}

function renderAt(entry: string, panels?: WorkspacePanelRegistry) {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route path="/plugin-workspace" element={<PluginsWorkspace panels={panels} />} />
        <Route path="/plugin-workspace/:rail" element={<PluginsWorkspace panels={panels} />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('PluginsWorkspace 菜单壳', () => {
  it('首页渲染六类 rail 与能力边界，且无死链/假操作', () => {
    const record: Recorded[] = [];
    renderAt('/plugin-workspace', makePanels(record));

    expect(screen.getByTestId('fake-panel-home')).toBeTruthy();
    expect(record[0].rail).toBe('installed');

    for (const key of ['installed', 'updatable', 'error', 'providers', 'scheduled', 'collectors']) {
      const link = screen.getByTestId(`workspace-rail-${key}`);
      expect(link.getAttribute('href')).toBe(`/plugin-workspace/${key}`);
    }
    // 不可用 rail 带「当前不可用」标记（启动异常 / 用量采集）
    expect(screen.getByTestId('workspace-rail-error').textContent).toContain('当前不可用');
    expect(screen.getByTestId('workspace-rail-collectors').textContent).toContain('当前不可用');
    expect(screen.getByTestId('workspace-rail-installed').textContent).not.toContain('当前不可用');

    // 能力边界：条目不是链接/按钮，仅说明原因
    const unavailable = screen.getByRole('region', { name: '当前不支持的能力' });
    expect(unavailable.querySelectorAll('a, button')).toHaveLength(0);
    expect(unavailable.textContent).toContain('Bun 运行环境');
    expect(unavailable.textContent).toContain('后端未提供');
  });

  it('子导航覆盖现有真实页面且 href 正确', () => {
    const record: Recorded[] = [];
    renderAt('/plugin-workspace', makePanels(record));

    expect(screen.getByTestId('workspace-panel-link-home').getAttribute('href')).toBe('/plugin-workspace');
    expect(screen.getByTestId('workspace-panel-link-sources').getAttribute('href')).toBe('/plugin-workspace/sources');
    expect(screen.getByTestId('workspace-panel-link-file-inspect').getAttribute('href')).toBe('/plugin-workspace/file-inspect');
    expect(screen.getByTestId('workspace-panel-link-settings').getAttribute('href')).toBe('/plugin-workspace/settings');
    expect(screen.getByTestId('workspace-panel-link-notes').getAttribute('href')).toBe('/plugin-workspace/notes');

    const expectedPages: Array<[string, string]> = [
      ['/plugin-center', '/plugin-center'],
      ['/plugin-installations', '/plugin-installations'],
      ['/plugin-tasks', '/plugin-tasks'],
      ['/plugin-compatibility', '/plugin-compatibility'],
      ['/channels?tab=provider-accounts', '/channels?tab=provider-accounts'],
      ['/channels?tab=plugin-accounts', '/channels?tab=plugin-accounts'],
      ['/channels/checkins', '/channels/checkins'],
      ['/routing?tab=plugins', '/routing?tab=plugins'],
      ['/model-manage', '/model-manage'],
    ];
    for (const [path, href] of expectedPages) {
      expect(screen.getByTestId(`workspace-page-link-${path}`).getAttribute('href')).toBe(href);
    }
  });

  it('子导航按三组组织，页面头不再重复放跳转按钮', () => {
    renderAt('/plugin-workspace', makePanels([]));

    const nav = screen.getByRole('navigation', { name: '插件工作区导航' });
    expect(within(nav).getAllByText('工作区面板')).toHaveLength(1);
    expect(within(nav).getAllByText('插件页面')).toHaveLength(1);
    expect(within(nav).getAllByText('关联配置')).toHaveLength(1);
    // 三个分组标题只出现一次，避免同一入口多处重复。
    expect(nav.querySelectorAll('.plugin-workspace-subnav-group')).toHaveLength(3);

    const header = document.querySelector('.page-header');
    expect(header).toBeTruthy();
    expect(header?.querySelectorAll('a, button')).toHaveLength(0);
  });

  it('rail 路由映射到对应面板并传入正确 rail', () => {
    for (const [entry, panel, rail] of [
      ['/plugin-workspace/installed', 'installed', 'installed'],
      ['/plugin-workspace/updatable', 'installed', 'updatable'],
      ['/plugin-workspace/error', 'installed', 'error'],
      ['/plugin-workspace/providers', 'providers', 'providers'],
      ['/plugin-workspace/scheduled', 'scheduled', 'scheduled'],
      ['/plugin-workspace/collectors', 'collectors', 'collectors'],
    ] as const) {
      const record: Recorded[] = [];
      const view = renderAt(entry, makePanels(record));
      expect(screen.getByTestId(`fake-panel-${panel}`)).toBeTruthy();
      expect(record[0].rail).toBe(rail);
      view.unmount();
    }
  });

  it('独立面板路由直接渲染对应面板', () => {
    for (const [entry, panel] of [
      ['/plugin-workspace/sources', 'sources'],
      ['/plugin-workspace/file-inspect', 'file-inspect'],
      ['/plugin-workspace/settings', 'settings'],
      ['/plugin-workspace/notes', 'notes'],
    ] as const) {
      const record: Recorded[] = [];
      const view = renderAt(entry, makePanels(record));
      expect(screen.getByTestId(`fake-panel-${panel}`)).toBeTruthy();
      view.unmount();
    }
  });

  it('点击 rail / 面板回调会导航到真实路由', () => {
    const record: Recorded[] = [];
    renderAt('/plugin-workspace/installed', makePanels(record));

    fireEvent.click(screen.getByText('go-providers'));
    expect(screen.getByTestId('fake-panel-providers')).toBeTruthy();
    expect(record[record.length - 1].rail).toBe('providers');

    fireEvent.click(screen.getByText('go-sources'));
    expect(screen.getByTestId('fake-panel-sources')).toBeTruthy();
  });

  it('未知 rail 段回落到工作区首页，不渲染 404', () => {
    const record: Recorded[] = [];
    renderAt('/plugin-workspace/not-a-real-rail', makePanels(record));
    expect(screen.getByTestId('fake-panel-home')).toBeTruthy();
  });

  it('面板注册表为空时渲染诚实回退与现有页面入口', () => {
    renderAt('/plugin-workspace/installed', {});
    const fallback = screen.getByTestId('workspace-panel-fallback-installed');
    expect(fallback.textContent).toContain('该面板尚未接入');
    expect(fallback.textContent).toContain('前往插件安装管理');
    expect(within(fallback).getByRole('link', { name: '前往插件安装管理' }).getAttribute('href')).toBe('/plugin-installations');
    expect(within(fallback).getByRole('link', { name: '返回插件总览' }).getAttribute('href')).toBe('/plugin-center');
  });
});
