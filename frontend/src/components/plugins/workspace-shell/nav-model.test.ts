import { describe, expect, it } from 'vitest';
import {
  PANEL_ROUTE_SEGMENTS,
  RAIL_TO_PANEL,
  WORKSPACE_BASE_PATH,
  WORKSPACE_EXTERNAL_GROUP_LABELS,
  WORKSPACE_EXTERNAL_PAGES,
  WORKSPACE_PANEL_LINKS,
  WORKSPACE_RAILS,
  WORKSPACE_RAIL_KEYS,
  WORKSPACE_UNAVAILABLE_FEATURES,
  activePanelOf,
  activeRailOf,
  isWorkspaceRailKey,
  railAvailable,
  resolveWorkspaceRoute,
  workspacePanelPath,
  workspaceRailPath,
} from './nav-model';

describe('插件工作区导航模型', () => {
  it('覆盖 A2A 的六类 rail，且每类都有独立路径与面板映射', () => {
    expect(WORKSPACE_RAILS.map(item => item.key)).toEqual([
      'installed',
      'updatable',
      'error',
      'providers',
      'scheduled',
      'collectors',
    ]);
    for (const key of WORKSPACE_RAIL_KEYS) {
      expect(RAIL_TO_PANEL[key]).toBeTruthy();
      expect(workspaceRailPath(key)).toBe(`${WORKSPACE_BASE_PATH}/${key}`);
      expect(isWorkspaceRailKey(key)).toBe(true);
    }
    expect(isWorkspaceRailKey('sources')).toBe(false);
    expect(isWorkspaceRailKey(undefined)).toBe(false);
  });

  it('后端无数据源的 rail 明确标为不可用（启动异常 / 用量采集）', () => {
    expect(railAvailable('installed')).toBe(true);
    expect(railAvailable('updatable')).toBe(true);
    expect(railAvailable('providers')).toBe(true);
    expect(railAvailable('scheduled')).toBe(true);
    expect(railAvailable('error')).toBe(false);
    expect(railAvailable('collectors')).toBe(false);
  });

  it('解析工作区路由：首页 / rail / 面板 / 未知', () => {
    expect(resolveWorkspaceRoute(undefined)).toEqual({ kind: 'home' });
    expect(resolveWorkspaceRoute('')).toEqual({ kind: 'home' });
    expect(resolveWorkspaceRoute('updatable')).toEqual({
      kind: 'rail',
      rail: 'updatable',
      panel: 'installed',
    });
    expect(resolveWorkspaceRoute('error')).toEqual({
      kind: 'rail',
      rail: 'error',
      panel: 'installed',
    });
    expect(resolveWorkspaceRoute('collectors')).toEqual({
      kind: 'rail',
      rail: 'collectors',
      panel: 'collectors',
    });
    expect(resolveWorkspaceRoute('sources')).toEqual({ kind: 'panel', panel: 'sources' });
    expect(resolveWorkspaceRoute('file-inspect')).toEqual({ kind: 'panel', panel: 'file-inspect' });
    expect(resolveWorkspaceRoute('settings')).toEqual({ kind: 'panel', panel: 'settings' });
    expect(resolveWorkspaceRoute('notes')).toEqual({ kind: 'panel', panel: 'notes' });
    expect(resolveWorkspaceRoute('not-a-route')).toEqual({ kind: 'unknown' });
  });

  it('activePanelOf / activeRailOf 对 rail 与面板路由都给出稳定上下文', () => {
    expect(activePanelOf(resolveWorkspaceRoute(undefined))).toBe('home');
    expect(activePanelOf(resolveWorkspaceRoute('installed'))).toBe('installed');
    expect(activePanelOf(resolveWorkspaceRoute('providers'))).toBe('providers');
    expect(activePanelOf(resolveWorkspaceRoute('sources'))).toBe('sources');
    expect(activeRailOf(resolveWorkspaceRoute('updatable'))).toBe('updatable');
    expect(activeRailOf(resolveWorkspaceRoute('sources'))).toBe('installed');
  });

  it('workspacePanelPath 与面板路由段一致，不产生死链', () => {
    expect(workspacePanelPath('home')).toBe(WORKSPACE_BASE_PATH);
    for (const link of WORKSPACE_PANEL_LINKS) {
      expect(workspacePanelPath(link.id)).toBe(link.path);
      expect(link.path.startsWith(WORKSPACE_BASE_PATH)).toBe(true);
    }
    expect(Object.keys(PANEL_ROUTE_SEGMENTS).sort()).toEqual([
      'file-inspect',
      'notes',
      'settings',
      'sources',
    ]);
  });

  it('现有插件页面入口覆盖 AIGX 全部真实页面（无重复、无空路径）', () => {
    const paths = WORKSPACE_EXTERNAL_PAGES.map(item => item.path);
    expect(new Set(paths).size).toBe(paths.length);
    expect(paths).toContain('/plugin-center');
    expect(paths).toContain('/plugin-installations');
    expect(paths).toContain('/plugin-tasks');
    expect(paths).toContain('/plugin-compatibility');
    expect(paths).toContain('/channels?tab=provider-accounts');
    expect(paths).toContain('/channels?tab=plugin-accounts');
    expect(paths).toContain('/channels/checkins');
    expect(paths).toContain('/routing?tab=plugins');
    expect(paths).toContain('/model-manage');
    expect(paths.some(path => path.includes('settings'))).toBe(true);
  });

  it('子导航按「插件页面 / 关联配置」分组：核心四页与关联入口不混排', () => {
    expect(WORKSPACE_EXTERNAL_GROUP_LABELS).toEqual({ pages: '插件页面', related: '关联配置' });
    const pages = WORKSPACE_EXTERNAL_PAGES.filter(item => item.group === 'pages').map(item => item.path);
    const related = WORKSPACE_EXTERNAL_PAGES.filter(item => item.group === 'related').map(item => item.path);
    expect(pages).toEqual([
      '/plugin-center',
      '/plugin-installations',
      '/plugin-tasks',
      '/plugin-compatibility',
    ]);
    expect(related).toHaveLength(6);
    expect(pages.length + related.length).toBe(WORKSPACE_EXTERNAL_PAGES.length);
    for (const item of WORKSPACE_EXTERNAL_PAGES) {
      expect(['pages', 'related']).toContain(item.group);
    }
  });

  it('能力边界列出后端缺失能力且每条都有原因', () => {
    expect(WORKSPACE_UNAVAILABLE_FEATURES.length).toBeGreaterThan(5);
    for (const item of WORKSPACE_UNAVAILABLE_FEATURES) {
      expect(item.labelKey.length).toBeGreaterThan(0);
      expect(item.reasonKey.length).toBeGreaterThan(0);
    }
    const labels = WORKSPACE_UNAVAILABLE_FEATURES.map(item => item.labelKey).join('|');
    expect(labels).toContain('Bun 运行环境');
    expect(labels).toContain('本机/客户端用量采集');
    expect(labels).toContain('启动诊断');
    expect(labels).toContain('第三方 WASM 控制器');
  });
});
