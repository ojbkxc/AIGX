/**
 * 插件页「定时任务 / 用量采集」rail 的 pane 入口（#4 tasks-collectors）。
 *
 * 约定（READY-T1 / 蓝图 §5）：#3 的 PluginsGalleryPane 在 `rail === 'scheduled'` 时渲染
 * `<ScheduledPane query={query} />`，`rail === 'collectors'` 时渲染 `<CollectorsPane query={query} />`；
 * `query` 为可选关键字（来自工具栏搜索框，空/缺省 = 不过滤）。
 */
export { default as ScheduledPane } from './ScheduledPane';
export { default as CollectorsPane } from './CollectorsPane';
export type { ScheduledPaneProps } from './ScheduledPane';
export type { CollectorsPaneProps } from './CollectorsPane';
