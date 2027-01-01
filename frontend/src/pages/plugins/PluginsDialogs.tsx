/**
 * 插件页弹窗调度容器（对齐 A2A plugins-page 弹窗矩阵）。
 *
 * 将各独立弹窗组件统一挂载：
 * - `detail` -> `PluginPackSettingsDialog`（设置 / 关于 双 tab、权限 diff、子提供商开关、导出 ZIP、版本切换/回滚、卸载影响）
 * - `sources` / `settings` -> `PluginSettingsDialog`（7 项左侧栏全局设置弹窗）
 * - `upload` -> `UnifiedInstallDialog`（本地多文件拖放 + 在线源导入）
 * - `more` / `diagnostics` -> `PluginDiagnosticsDialog`（宿主诊断 + Bun 运行时 + 审计日志）
 * - `startup` -> `PluginStartupDialog`（单插件加载诊断 + 重载）
 * - `notes` -> `PluginNotesDialog`（更新日志 Markdown 渲染）
 * - `missing` -> `PluginMissingDialog`（缺失插件恢复与不可用账号清理）
 * - `batch` -> `PluginBatchDialog`（批量队列、状态筛选、进度与重试）
 */
import type { PluginInstall, PluginSource } from '../../api/pluginCenter';
import type {
  MissingPluginsPayload,
  PluginStartupItem,
  SourceMeta,
} from '../../api/pluginExtras';
import type { Resource } from './resourceTypes';
import type { PluginRow } from './mappers';
import { PluginPackSettingsDialog } from './PluginPackSettingsDialog';
import { PluginSettingsDialog, type PluginSettingsPaneId } from './PluginSettingsDialog';
import { UnifiedInstallDialog } from './UnifiedInstallDialog';
import { PluginDiagnosticsDialog } from './PluginDiagnosticsDialog';
import { PluginStartupDialog } from './PluginStartupDialog';
import { PluginNotesDialog, type PluginNotesValue } from './PluginNotesDialog';
import { PluginMissingDialog } from './PluginMissingDialog';
import {
  PluginBatchDialog,
  type BatchActionKind,
  type BatchQueueItem,
} from './PluginBatchDialog';
import type { DialogsState } from './PluginsPage';

export interface PluginsDialogsProps {
  state: DialogsState;
  onClose: () => void;
  sources: Resource<PluginSource[]>;
  installs: Resource<PluginInstall[]>;
  sourceMeta: Record<string, SourceMeta>;
  onSourceMetaChange: (id: string, meta: SourceMeta) => void;
  startupById: ReadonlyMap<string, PluginStartupItem>;
  providerTogglesByPlugin: Record<string, Record<string, boolean>>;
  onProviderTogglesChange: (pluginId: string, next: Record<string, boolean>) => void;
  missingPlugins: MissingPluginsPayload;
  onInstallMissing: (pluginId: string) => void;
  onOpenNotes: (notes: PluginNotesValue) => void;
  onOpenStartup: (pluginId: string, name: string) => void;
  onOpenSettingsPane: (pane: PluginSettingsPaneId) => void;
  onOpenRemoteInstall: () => void;
  actionBusyId?: string | null;
  onToggleEnable?: (row: PluginRow, nextEnabled: boolean) => void;
  onReload: () => void;
  batchState?: {
    open: boolean;
    action: BatchActionKind;
    items: BatchQueueItem[];
    running: boolean;
    accounts?: Record<string, number>;
    onRemove: (entryId: string) => void;
    onStart: () => void;
    onRetryFailed: () => void;
    onClose: () => void;
  } | null;
}

export function PluginsDialogs({
  state,
  onClose,
  sources,
  installs,
  sourceMeta,
  onSourceMetaChange,
  startupById,
  providerTogglesByPlugin,
  onProviderTogglesChange,
  missingPlugins,
  onInstallMissing,
  onOpenNotes,
  onOpenStartup,
  onOpenSettingsPane,
  onOpenRemoteInstall,
  actionBusyId,
  onToggleEnable,
  onReload,
  batchState,
}: PluginsDialogsProps): JSX.Element | null {
  const detailSource = state?.kind === 'detail' && sources.kind === 'ready'
    ? sources.value.find(source => source.id === state.row.sourceName)
    : undefined;
  return (
    <>
      {state?.kind === 'detail' && (
        <PluginPackSettingsDialog
          key={JSON.stringify([state.row.key, state.row.installRevision, detailSource?.revision,
            detailSource?.snapshot?.revision, detailSource?.snapshot?.catalog_sha256])}
          row={state.row}
          sources={sources}
          installs={installs}
          startupItem={state.row.installed && state.row.activeVersion === startupById.get(state.row.entryId)?.version
            ? startupById.get(state.row.entryId) : undefined}
          providerToggles={providerTogglesByPlugin[state.row.entryId]}
          onProviderTogglesChange={onProviderTogglesChange}
          onOpenNotes={onOpenNotes}
          onOpenStartup={onOpenStartup}
          onClose={onClose}
          actionBusyId={actionBusyId}
          onToggleEnable={onToggleEnable}
          onReload={onReload}
        />
      )}

      {(state?.kind === 'sources' || state?.kind === 'settings') && (
        <PluginSettingsDialog
          open
          initialPane={state.kind === 'sources' ? 'sources' : (state.initialPane ?? 'capacity')}
          sources={sources}
          installs={installs}
          sourceMeta={sourceMeta}
          onSourceMetaChange={onSourceMetaChange}
          onClose={onClose}
          onReload={onReload}
          onOpenRemoteInstall={onOpenRemoteInstall}
        />
      )}

      {state?.kind === 'upload' && (
        <UnifiedInstallDialog
          open
          initialTab={state.initialTab ?? 'local'}
          onClose={onClose}
          onReload={onReload}
        />
      )}

      {(state?.kind === 'more' || state?.kind === 'diagnostics') && (
        <PluginDiagnosticsDialog
          open
          onClose={onClose}
          onConfigureBun={() => onOpenSettingsPane('bun')}
        />
      )}

      {state?.kind === 'startup' && (
        <PluginStartupDialog
          pluginId={state.pluginId}
          name={state.name}
          item={startupById.get(state.pluginId)}
          onClose={onClose}
          onReloaded={onReload}
        />
      )}

      {state?.kind === 'notes' && (
        <PluginNotesDialog
          value={state.value}
          onClose={onClose}
        />
      )}

      {state?.kind === 'missing' && (
        <PluginMissingDialog
          open
          missing={missingPlugins}
          onClose={onClose}
          onInstallPlugin={onInstallMissing}
          onReload={onReload}
        />
      )}

      {batchState && (
        <PluginBatchDialog
          open={batchState.open}
          action={batchState.action}
          items={batchState.items}
          running={batchState.running}
          accounts={batchState.accounts}
          onRemove={batchState.onRemove}
          onStart={batchState.onStart}
          onRetryFailed={batchState.onRetryFailed}
          onClose={batchState.onClose}
        />
      )}
    </>
  );
}
