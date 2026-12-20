/**
 * 插件工作区（菜单壳）的共享类型。
 *
 * 与 `components/plugins/workspace/types.ts`（plugin-menu-panels 独占）保持结构一致：
 * 面板组件只依赖 `WorkspacePanelProps`，不依赖 react-router；路由与 rail 由本壳负责。
 *
 * 诚实边界：壳只负责导航与入口；任何后端缺失的能力必须由面板/本壳显式标注「当前不可用」，
 * 不伪造数据、操作或死链。
 */
import type { ComponentType } from 'react';

/** A2A 插件页的六类 rail。 */
export type WorkspaceRailKey =
  | 'installed'
  | 'updatable'
  | 'error'
  | 'providers'
  | 'scheduled'
  | 'collectors';

/** 工作区可渲染的面板 id（与 plugin-menu-panels 的导出对齐）。 */
export type WorkspacePanelId =
  | 'home'
  | 'installed'
  | 'providers'
  | 'scheduled'
  | 'collectors'
  | 'sources'
  | 'file-inspect'
  | 'settings'
  | 'notes';

export interface WorkspacePanelProps {
  rail: WorkspaceRailKey;
  onRailChange: (next: WorkspaceRailKey) => void;
  onOpenPanel: (id: WorkspacePanelId) => void;
}

export type WorkspacePanelComponent = ComponentType<WorkspacePanelProps>;

export type WorkspacePanelRegistry = Partial<Record<WorkspacePanelId, WorkspacePanelComponent>>;
