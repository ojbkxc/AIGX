import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PLUGIN_WORKSPACE_TABS,
  PluginWorkspaceLayout,
  PluginWorkspaceTabs,
  activePluginWorkspaceTab,
} from './PluginWorkspaceTabs';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (value: string) => value }) }));
afterEach(() => cleanup());

describe('activePluginWorkspaceTab', () => {
  it('maps each of the six routes to its tab', () => {
    expect(activePluginWorkspaceTab('/plugins', '')).toBe('plugins');
    expect(activePluginWorkspaceTab('/channels', '?tab=provider-accounts')).toBe('accounts');
    expect(activePluginWorkspaceTab('/channels/checkins', '')).toBe('checkin');
    expect(activePluginWorkspaceTab('/routing', '')).toBe('routing');
    expect(activePluginWorkspaceTab('/scheduled-tasks', '')).toBe('scheduled');
    expect(activePluginWorkspaceTab('/plugin-tasks', '')).toBe('scheduled');
    expect(activePluginWorkspaceTab('/maintenance', '')).toBe('maintenance');
    expect(activePluginWorkspaceTab('/plugin-installations', '')).toBe('plugins');
    expect(activePluginWorkspaceTab('/plugin-installations', '?ecosystem=a2a')).toBe('plugins');
    expect(activePluginWorkspaceTab('/plugin-center', '')).toBe('plugins');
    expect(activePluginWorkspaceTab('/plugin-compatibility', '')).toBe('plugins');
    expect(activePluginWorkspaceTab('/plugin-system', '')).toBe('plugins');
  });

  it('returns null outside the six pages (e.g. /channels other tabs)', () => {
    expect(activePluginWorkspaceTab('/channels', '')).toBeNull();
    expect(activePluginWorkspaceTab('/channels', '?tab=health')).toBeNull();
    expect(activePluginWorkspaceTab('/channels', '?tab=plugin-accounts')).toBeNull();
    expect(activePluginWorkspaceTab('/settings', '')).toBeNull();
    expect(activePluginWorkspaceTab('/dashboard', '')).toBeNull();
  });
});

describe('PluginWorkspaceTabs', () => {
  it('renders six tabs in the fixed order with correct links', () => {
    render(<MemoryRouter initialEntries={['/plugins']}><PluginWorkspaceTabs /></MemoryRouter>);
    const links = screen.getAllByRole('link');
    expect(links.map((a) => a.textContent)).toEqual(['插件', '账号', '签到中心', '路由', '定时任务', '自动维护']);
    expect(links.map((a) => a.getAttribute('href'))).toEqual([
      '/plugins', '/channels?tab=provider-accounts', '/channels/checkins',
      '/routing', '/scheduled-tasks', '/maintenance',
    ]);
    expect(PLUGIN_WORKSPACE_TABS).toHaveLength(6);
  });

  it('highlights the current tab (plugins) and none other', () => {
    render(<MemoryRouter initialEntries={['/plugins']}><PluginWorkspaceTabs /></MemoryRouter>);
    const active = screen.getAllByRole('link').filter((a) => a.getAttribute('aria-current') === 'page');
    expect(active.map((a) => a.textContent)).toEqual(['插件']);
  });

  it('highlights 账号 only on /channels?tab=provider-accounts', () => {
    render(<MemoryRouter initialEntries={['/channels?tab=provider-accounts']}><PluginWorkspaceTabs /></MemoryRouter>);
    const active = screen.getAllByRole('link').filter((a) => a.getAttribute('aria-current') === 'page');
    expect(active.map((a) => a.textContent)).toEqual(['账号']);
  });

  it('highlights nothing on /channels?tab=health', () => {
    render(<MemoryRouter initialEntries={['/channels?tab=health']}><PluginWorkspaceTabs /></MemoryRouter>);
    expect(screen.getAllByRole('link').some((a) => a.getAttribute('aria-current') === 'page')).toBe(false);
  });

  it('PluginWorkspaceLayout renders the tab bar above page content', () => {
    render(
      <MemoryRouter initialEntries={['/routing']}>
        <PluginWorkspaceLayout><div data-testid="page-body">body</div></PluginWorkspaceLayout>
      </MemoryRouter>,
    );
    expect(screen.getByTestId('plugin-workspace-tabs')).toBeTruthy();
    expect(screen.getByTestId('page-body')).toBeTruthy();
    expect(screen.getAllByRole('link').find((a) => a.textContent === '路由')?.getAttribute('aria-current')).toBe('page');
  });
});
