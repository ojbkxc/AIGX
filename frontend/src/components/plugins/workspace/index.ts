/**
 * 插件工作区面板注册表（plugin-menu-panels 线独占 `components/plugins/workspace/**`）。
 *
 * 菜单壳（plugin-menu-audit 的 `pages/PluginsWorkspace.tsx` +
 * `components/plugins/workspace-shell/**`）负责路由与 rail，按 `WorkspacePanelId`
 * 直接渲染 `PLUGIN_WORKSPACE_PANELS[id]`。每个面板自包含、可独立渲染，不依赖
 * react-router，也不要求先渲染 Home。
 */
import { createElement, type ComponentType } from 'react';
import WorkspaceHomePanel from './WorkspaceHomePanel';
import InstalledPluginsPanel from './InstalledPluginsPanel';
import ProvidersPanel from './ProvidersPanel';
import ScheduledPanel from './ScheduledPanel';
import CollectorsPanel from './CollectorsPanel';
import SourcesPanel from './SourcesPanel';
import FileInspectPanel from './FileInspectPanel';
import SettingsPanel from './SettingsPanel';
import NotesPanel from './NotesPanel';
import type { WorkspacePanelId, WorkspacePanelProps, WorkspaceRailKey } from './types';

export type { WorkspacePanelId, WorkspacePanelProps, WorkspaceRailKey } from './types';

export const WORKSPACE_PANEL_IDS: readonly WorkspacePanelId[] = [
  'home',
  'installed',
  'providers',
  'scheduled',
  'collectors',
  'sources',
  'file-inspect',
  'settings',
  'notes',
];

export const WORKSPACE_RAIL_KEYS: readonly WorkspaceRailKey[] = [
  'installed',
  'updatable',
  'error',
  'providers',
  'scheduled',
  'collectors',
];

/** rail → 面板映射：installed/updatable/error 共用 InstalledPluginsPanel（按 rail 切视图）。 */
export const WORKSPACE_RAIL_PANEL: Record<WorkspaceRailKey, WorkspacePanelId> = {
  installed: 'installed',
  updatable: 'installed',
  error: 'installed',
  providers: 'providers',
  scheduled: 'scheduled',
  collectors: 'collectors',
};

export const PLUGIN_WORKSPACE_PANELS: Record<WorkspacePanelId, ComponentType<WorkspacePanelProps>> = {
  home: WorkspaceHomePanel,
  installed: InstalledPluginsPanel,
  providers: ProvidersPanel,
  scheduled: ScheduledPanel,
  collectors: CollectorsPanel,
  sources: SourcesPanel,
  'file-inspect': FileInspectPanel,
  settings: SettingsPanel,
  notes: NotesPanel,
};

/** 便捷入口：按 panel id 渲染对应面板并透传壳 props。 */
export function PluginWorkspacePanels({ panel, ...props }: WorkspacePanelProps & { panel: WorkspacePanelId }): JSX.Element {
  const Panel = PLUGIN_WORKSPACE_PANELS[panel];
  return createElement(Panel, props);
}

export {
  WorkspaceHomePanel,
  InstalledPluginsPanel,
  ProvidersPanel,
  ScheduledPanel,
  CollectorsPanel,
  SourcesPanel,
  FileInspectPanel,
  SettingsPanel,
  NotesPanel,
};
