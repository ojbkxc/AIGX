/**
 * 插件页入口（A2A v3.7.4 插件页 1:1）。
 *
 * 用命名导出而非 default：确保本入口文件在 #2 骨架里就是“真”的（不是空占位），
 * App.tsx 已接好懒加载；施工员（plugins-page #3）只需替换 `./PluginsPage`，
 * 不要改本文件或 App.tsx 的接入方式。
 */
export { PluginsPage, default } from './PluginsPage';
export type { PluginRailKey, PluginSortKey } from './docs';
export type { PluginRow, RowCounts } from './mappers';
