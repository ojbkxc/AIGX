/**
 * 定时任务插件管理面板（对齐 A2A `ui-shared/task-plugins-section.tsx`）。
 *
 * 职责：
 * - 已安装插件卡片：图标 / 名称 / 版本 / 来源 / 签名 / 下载量 / 域名白名单 /
 *   通知权限 / 关联任务数；操作：启用开关、权限与设置、导出、卸载、建任务；
 * - 官方商店条目：下载量排序、安装；
 * - 导入：单文件 .js/.mjs/.txt 粘贴或文件、ZIP 包（zipBase64）；
 * - 导出：GET /export 返回干净单文件，可复制或下载（绝不携带已填密钥）。
 *
 * 上游用 Radix Dialog/Sheet，这里统一用 AIGX 的 modal-* 类。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Download, FileUp, Loader2, Upload } from 'lucide-react';
import { api } from '../../../api';
import { useToast } from '../../Toast';
import ConfirmDialog, { type ConfirmState } from '../../ConfirmDialog';
import PluginIcon from '../PluginIcon';
import { Badge, Button, Card, EmptyState, Loading, Switch, Textarea } from '../../ui';
import {
  formatTaskDownloads,
  readFileAsBase64,
} from './task-shared';
import type {
  TaskPlugin,
  TaskPluginExport,
  TaskPluginsPayload,
} from '../../../types/task-plugins';

type StatusFilter = 'all' | 'installed' | 'store' | 'updatable';

/** 来源徽标：官方签名 / 本地自建 / 第三方未签名 */
function SourceBadge({ plugin }: { plugin: TaskPlugin }): JSX.Element {
  const { t } = useTranslation();
  if (plugin.signed) return <Badge tone="info">{t('官方签名')}</Badge>;
  if (plugin.source === 'local') return <Badge tone="neutral">{t('本地自建')}</Badge>;
  return <Badge tone="warning">{t('第三方未签名')}</Badge>;
}

export default function TaskPluginPanel({
  payload,
  loading,
  jobCounts,
  onCreateJob,
  onChanged,
  importRequest,
}: {
  payload: TaskPluginsPayload | null;
  loading: boolean;
  jobCounts: Map<string, number>;
  onCreateJob: (pluginId: string) => void;
  /** 数据变更后由父级重新拉取（本面板不维护全局列表） */
  onChanged: () => Promise<void> | void;
  /** 自增计数器：父级触发「导入」弹窗 */
  importRequest: number;
}): JSX.Element {
  const { t } = useTranslation();
  const addToast = useToast();

  const [busyId, setBusyId] = useState('');
  const [status, setStatus] = useState<StatusFilter>('all');
  const [search, setSearch] = useState('');
  const [inspectId, setInspectId] = useState<string | null>(null);
  const [confirmState, setConfirmState] = useState<ConfirmState | null>(null);

  const [importOpen, setImportOpen] = useState(false);
  const [importText, setImportText] = useState('');
  const [importFile, setImportFile] = useState<{ name: string; size: number } | null>(null);
  const [importBusy, setImportBusy] = useState(false);
  const [importError, setImportError] = useState('');
  const importInputRef = useRef<HTMLInputElement>(null);

  const [exportData, setExportData] = useState<TaskPluginExport | null>(null);
  const [copied, setCopied] = useState(false);

  const lastImportRequest = useRef(importRequest);
  useEffect(() => {
    if (importRequest > lastImportRequest.current) {
      lastImportRequest.current = importRequest;
      setImportOpen(true);
      setImportError('');
    }
  }, [importRequest]);

  const installed = useMemo(() => payload?.plugins ?? [], [payload]);
  const storeItems = useMemo(() => payload?.store ?? [], [payload]);
  const updates = useMemo(() => payload?.updates ?? [], [payload]);
  const installedIds = useMemo(() => new Set(installed.map((p) => p.id)), [installed]);
  const downloadsById = useMemo(() => {
    const map = new Map<string, number>();
    for (const item of storeItems) map.set(item.id, item.downloads ?? 0);
    return map;
  }, [storeItems]);

  const keyword = search.trim().toLowerCase();
  const match = (name: string, desc: string, id: string): boolean =>
    !keyword || `${name} ${desc} ${id}`.toLowerCase().includes(keyword);

  const visibleInstalled = installed
    .filter((p) => match(p.name, p.description, p.id))
    .filter((p) => (status === 'store' ? false : status === 'updatable' ? updates.some((u) => u.id === p.id) : true));
  const visibleStore = storeItems
    .filter((item) => !item.installed && match(item.name, item.description, item.id))
    .filter(() => (status === 'installed' || status === 'updatable' ? false : true))
    // 下载量降序（对齐 3.6.1 下载量排序）
    .sort((a, b) => (b.downloads ?? 0) - (a.downloads ?? 0));

  const totalCount = installed.length + storeItems.filter((s) => !s.installed).length;
  const visibleCount = visibleInstalled.length + visibleStore.length;

  const patchPlugin = async (
    id: string,
    patch: { enabled?: boolean; notifyAllowed?: boolean },
  ): Promise<void> => {
    setBusyId(id);
    try {
      await api.patchTaskPlugin(id, patch);
      await onChanged();
      if (patch.notifyAllowed !== undefined) {
        addToast(
          patch.notifyAllowed ? t('已开启系统通知权限') : t('已关闭系统通知权限'),
          'success',
        );
      }
    } catch (err) {
      addToast(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setBusyId('');
    }
  };

  const installFromStore = async (id: string, successMessage: string): Promise<void> => {
    setBusyId(id);
    try {
      await api.installTaskPluginFromStore(id);
      await onChanged();
      addToast(successMessage, 'success');
    } catch (err) {
      addToast(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setBusyId('');
    }
  };

  const uninstall = (plugin: TaskPlugin): void => {
    setConfirmState({
      title: t('卸载定时任务插件'),
      message: t(
        '确认卸载「{{name}}」吗？名下定时任务将暂停，填写的配置与历史记录会保留，重装后恢复。',
        { name: plugin.name },
      ),
      confirmText: t('确认卸载'),
      danger: true,
      onConfirm: async () => {
        setBusyId(plugin.id);
        try {
          await api.deleteTaskPlugin(plugin.id);
          await onChanged();
          addToast(t('已卸载插件，相关任务配置已保留'), 'success');
          setInspectId(null);
        } catch (err) {
          addToast(err instanceof Error ? err.message : String(err), 'error');
        } finally {
          setBusyId('');
        }
      },
    });
  };

  const openExport = async (plugin: TaskPlugin): Promise<void> => {
    setBusyId(plugin.id);
    try {
      const res = await api.exportTaskPlugin(plugin.id);
      const data = res?.data ?? null;
      if (!data) throw new Error(t('导出失败'));
      setCopied(false);
      setExportData(data);
    } catch (err) {
      addToast(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setBusyId('');
    }
  };

  const submitImport = async (): Promise<void> => {
    if (!importText.trim()) return;
    setImportBusy(true);
    setImportError('');
    try {
      await api.importTaskPlugin({ rawScript: importText });
      setImportOpen(false);
      setImportText('');
      setImportFile(null);
      await onChanged();
      addToast(t('定时任务插件已导入'), 'success');
    } catch (err) {
      setImportError(err instanceof Error ? err.message : String(err));
    } finally {
      setImportBusy(false);
    }
  };

  const handleFile = async (file: File | null): Promise<void> => {
    if (!file) return;
    setImportError('');
    if (!/\.(js|mjs|txt|zip)$/i.test(file.name)) {
      setImportError(t('仅支持 .js、.mjs、.txt 脚本文件或 .zip 插件包'));
      return;
    }
    if (file.size === 0) {
      setImportError(t('文件为空'));
      return;
    }
    setImportBusy(true);
    try {
      if (file.name.toLowerCase().endsWith('.zip')) {
        const zipBase64 = await readFileAsBase64(file);
        await api.importTaskPlugin({ zipBase64 });
        setImportOpen(false);
        setImportFile(null);
        setImportText('');
        await onChanged();
        addToast(t('定时任务插件包已导入'), 'success');
      } else {
        const text = await file.text();
        setImportFile({ name: file.name, size: file.size });
        setImportText(text);
      }
    } catch (err) {
      setImportError(err instanceof Error ? err.message : String(err));
    } finally {
      setImportBusy(false);
    }
  };

  const inspecting = inspectId ? installed.find((p) => p.id === inspectId) ?? null : null;

  const statusOptions: Array<{ value: StatusFilter; label: string; count: number }> = [
    { value: 'all', label: t('全部'), count: totalCount },
    { value: 'installed', label: t('已安装'), count: installed.length },
    {
      value: 'store',
      label: t('官方商店'),
      count: storeItems.filter((s) => !s.installed).length,
    },
    { value: 'updatable', label: t('可更新'), count: updates.length },
  ];

  if (loading) return <Loading text={t('读取定时任务插件')} />;

  return (
    <div>
      <div className="tpk-section-head">
        <div className="tpk-section-title">
          <h2>{t('定时任务插件')}</h2>
          <span>{t('沙箱轻脚本插件，按声明自动渲染表单与操作按钮')}</span>
        </div>
        <div className="tpk-actions">
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              setImportError('');
              setImportOpen(true);
            }}
          >
            <FileUp size={13} /> {t('导入脚本/包')}
          </Button>
        </div>
      </div>

      <div className="pl-toolbar2" role="region" aria-label={t('任务插件筛选')}>
        <div className="pl-filter-group">
          <span className="pl-filter-label">{t('状态')}</span>
          <div className="pl-seg" role="group" aria-label={t('状态')}>
            {statusOptions.map((option) => (
              <button
                key={option.value}
                type="button"
                className={`pl-seg-btn${status === option.value ? ' is-active' : ''}`}
                onClick={() => setStatus(option.value)}
              >
                {option.label}
                <em>{option.count}</em>
              </button>
            ))}
          </div>
        </div>
        <label className="pl-search-wrap">
          <input
            type="search"
            className="form-input pl-search"
            value={search}
            placeholder={t('搜索任务插件')}
            aria-label={t('搜索任务插件')}
            onChange={(e) => setSearch(e.currentTarget.value)}
          />
        </label>
      </div>

      {visibleCount === 0 ? (
        <Card>
          <EmptyState
            icon="🗓️"
            message={
              totalCount === 0 ? t('暂无定时任务插件') : t('没有符合筛选条件的任务插件')
            }
            action={
              <p className="tpk-empty-hint">
                {totalCount === 0
                  ? t('可以在官方商店安装，或导入单文件 / ZIP 插件包。')
                  : t('切换筛选条件或调整搜索词后再查看。')}
              </p>
            }
          />
        </Card>
      ) : (
        <div className="pl-grid">
          {visibleInstalled.map((plugin) => {
            const update = updates.find((u) => u.id === plugin.id);
            const busy = busyId === plugin.id;
            const usedJobs = jobCounts.get(plugin.id) ?? 0;
            const downloads = downloadsById.get(plugin.id);
            return (
              <div key={plugin.id} className="pl-card is-installed">
                <div className="pl-card-head">
                  <PluginIcon src={plugin.icon} label={plugin.name} />
                  <div className="pl-card-title">
                    <h3>
                      {plugin.name}
                      <span className="pl-ver">v{plugin.version}</span>
                      {downloads ? (
                        <span className="tpk-downloads">↓ {formatTaskDownloads(downloads)}</span>
                      ) : null}
                    </h3>
                    <div className="pl-card-badges">
                      <SourceBadge plugin={plugin} />
                      {update ? <Badge tone="warning">{t('可更新 v{{v}}', { v: update.latest })}</Badge> : null}
                      {usedJobs > 0 ? <Badge tone="neutral">{t('{{count}} 个任务', { count: usedJobs })}</Badge> : null}
                      {!plugin.enabled ? <Badge tone="neutral">{t('已停用')}</Badge> : null}
                    </div>
                  </div>
                </div>
                <p className="pl-card-desc">
                  {plugin.description?.trim() ? plugin.description : t('定时任务脚本插件')}
                </p>
                <div className="pl-card-state">
                  <Badge tone="neutral">{t('{{n}} 个域名白名单', { n: plugin.domains.length })}</Badge>
                  {plugin.declaresNotify ? (
                    <Badge tone={plugin.notifyAllowed ? 'success' : 'warning'}>
                      {plugin.notifyAllowed ? t('系统通知（开启）') : t('系统通知（已关）')}
                    </Badge>
                  ) : null}
                </div>
                <div className="pl-card-actions">
                  {update ? (
                    <Button
                      size="sm"
                      disabled={busy}
                      onClick={() => void installFromStore(plugin.id, t('插件已更新'))}
                    >
                      {busy ? <Loader2 size={13} className="pl-spin" /> : null}
                      {t('更新')}
                    </Button>
                  ) : null}
                  <Button variant="outline" size="sm" disabled={busy} onClick={() => setInspectId(plugin.id)}>
                    {t('权限与设置')}
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={busy}
                    onClick={() => void openExport(plugin)}
                  >
                    {t('导出')}
                  </Button>
                  {plugin.enabled ? (
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => onCreateJob(plugin.id)}
                    >
                      {t('建任务')}
                    </Button>
                  ) : null}
                  <label className="pl-switch-label" style={{ marginLeft: 'auto' }}>
                    {t('启用')}
                    <Switch
                      checked={plugin.enabled}
                      disabled={busy}
                      ariaLabel={`${t('启用')} ${plugin.name}`}
                      onChange={(next) => void patchPlugin(plugin.id, { enabled: next })}
                    />
                  </label>
                </div>
              </div>
            );
          })}

          {visibleStore.map((item) => {
            const busy = busyId === item.id;
            return (
              <div key={`store:${item.id}`} className="pl-card is-store">
                <div className="pl-card-head">
                  <PluginIcon src={item.icon} label={item.name} />
                  <div className="pl-card-title">
                    <h3>
                      {item.name}
                      {item.version ? <span className="pl-ver">v{item.version}</span> : null}
                      {item.downloads ? (
                        <span className="tpk-downloads">↓ {formatTaskDownloads(item.downloads)}</span>
                      ) : null}
                    </h3>
                    <div className="pl-card-badges">
                      <Badge tone="info">{t('官方商店')}</Badge>
                      {item.requireSigned ? <Badge tone="neutral">{t('需签名')}</Badge> : null}
                      {item.prerelease ? <Badge tone="warning">{t('beta 版')}</Badge> : null}
                      {!item.version ? <Badge tone="neutral">{t('暂未发布')}</Badge> : null}
                    </div>
                  </div>
                </div>
                <p className="pl-card-desc">
                  {item.description?.trim() ? item.description : t('定时任务脚本插件')}
                </p>
                <div className="pl-card-actions">
                  <Button
                    size="sm"
                    disabled={busy || !item.asset}
                    onClick={() => void installFromStore(item.id, t('定时任务插件已安装'))}
                  >
                    {busy ? <Loader2 size={13} className="pl-spin" /> : <Download size={13} />}
                    {item.asset ? t('安装') : t('暂无发布包')}
                  </Button>
                  {!installedIds.has(item.id) && !item.asset ? (
                    <span className="pl-store-hint">{t('当前平台暂无包')}</span>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* 权限与设置弹窗 */}
      {inspecting ? (
        <div
          className="modal-overlay"
          role="dialog"
          aria-modal="true"
          aria-label={`${inspecting.name} · ${t('权限与设置')}`}
          onClick={() => setInspectId(null)}
        >
          <div className="modal" style={{ maxWidth: 560, width: '92%' }} onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h3>
                {inspecting.name} · {t('权限与设置')}
              </h3>
              <button className="modal-close" aria-label={t('关闭')} onClick={() => setInspectId(null)}>
                &times;
              </button>
            </div>
            <div className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              {inspecting.description?.trim() ? (
                <p className="pl-card-desc">{inspecting.description}</p>
              ) : null}
              <div className="tjc-perms">
                <div className="tjc-perm-row">
                  <strong>{t('允许访问的网址白名单')}</strong>
                </div>
                <div className="tjc-perm-domains">
                  {inspecting.domains.length ? (
                    inspecting.domains.map((d) => (
                      <Badge key={d} tone="neutral">{d}</Badge>
                    ))
                  ) : (
                    <span>{t('未声明域名（仅本地纯计算）')}</span>
                  )}
                </div>
              </div>
              {inspecting.declaresNotify ? (
                <div className="tjc-notify-row">
                  <div>
                    <div className="tpf-label">{t('允许调用系统通知')}</div>
                    <p className="tpf-hint">
                      {t('该插件声明了通知权限，默认开启；关闭后不会发送任何系统通知。')}
                    </p>
                  </div>
                  <Switch
                    checked={inspecting.notifyAllowed}
                    disabled={busyId === inspecting.id}
                    ariaLabel={t('允许调用系统通知')}
                    onChange={(next) => void patchPlugin(inspecting.id, { notifyAllowed: next })}
                  />
                </div>
              ) : null}
              <p className="tpf-hint">
                {t('界面声明：{{fields}} 个输入项 · {{actions}} 个按钮 · {{status}} 个状态指标', {
                  fields: inspecting.fields.length,
                  actions: inspecting.actions.length,
                  status: inspecting.statusFields.length,
                })}
              </p>
            </div>
            <div className="modal-footer">
              <Button variant="outline" onClick={() => void openExport(inspecting)}>
                {t('导出分享文件')}
              </Button>
              <Button variant="danger" onClick={() => uninstall(inspecting)}>
                {t('卸载')}
              </Button>
            </div>
          </div>
        </div>
      ) : null}

      {/* 导入弹窗 */}
      {importOpen ? (
        <div
          className="modal-overlay"
          role="dialog"
          aria-modal="true"
          aria-label={t('导入定时任务插件')}
          onClick={() => {
            if (!importBusy) setImportOpen(false);
          }}
        >
          <div className="modal" style={{ maxWidth: 640, width: '94%' }} onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h3>{t('导入定时任务插件')}</h3>
              <button
                className="modal-close"
                aria-label={t('关闭')}
                disabled={importBusy}
                onClick={() => setImportOpen(false)}
              >
                &times;
              </button>
            </div>
            <div className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <p className="tpf-hint">
                {t('支持上传 .js 单文件或官方/社区 .zip 插件包，也可直接粘贴单文件脚本内容。')}
              </p>
              <input
                ref={importInputRef}
                type="file"
                accept=".js,.mjs,.txt,.zip"
                style={{ display: 'none' }}
                onChange={(e) => {
                  const file = e.currentTarget.files?.[0] ?? null;
                  e.currentTarget.value = '';
                  void handleFile(file);
                }}
              />
              <button
                type="button"
                className="tpk-import-drop"
                disabled={importBusy}
                onClick={() => importInputRef.current?.click()}
              >
                <Upload size={18} />
                <span>
                  <span className="tpk-import-title">
                    {importFile ? importFile.name : t('点击选择文件')}
                  </span>
                  <span className="tpk-import-hint">
                    {importFile ? `${importFile.size} B` : '.js / .mjs / .txt / .zip'}
                  </span>
                </span>
              </button>
              <Textarea
                rows={12}
                disabled={importBusy}
                className="tpk-export-area"
                value={importText}
                placeholder="/* @agent2api-task-plugin ... */"
                onChange={(e) => {
                  const val = e.currentTarget.value;
                  setImportText(val);
                  if (!val) setImportFile(null);
                }}
              />
              {importError ? <div className="tpf-alert is-danger">{importError}</div> : null}
            </div>
            <div className="modal-footer">
              <Button variant="outline" disabled={importBusy} onClick={() => setImportOpen(false)}>
                {t('取消')}
              </Button>
              <Button disabled={importBusy || !importText.trim()} onClick={() => void submitImport()}>
                {importBusy ? <Loader2 size={13} className="tpf-spin" /> : null}
                {t('解析并导入')}
              </Button>
            </div>
          </div>
        </div>
      ) : null}

      {/* 导出弹窗 */}
      {exportData ? (
        <div
          className="modal-overlay"
          role="dialog"
          aria-modal="true"
          aria-label={t('导出分享')}
          onClick={() => setExportData(null)}
        >
          <div className="modal" style={{ maxWidth: 640, width: '94%' }} onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h3>
                {t('导出分享')} · {exportData.filename}
              </h3>
              <button className="modal-close" aria-label={t('关闭')} onClick={() => setExportData(null)}>
                &times;
              </button>
            </div>
            <div className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div className="tpk-export-alert">
                {t('导出内容仅包含界面声明与脚本代码，不包含账号密码、表单参数和登录凭证。')}
              </div>
              <Textarea
                readOnly
                rows={14}
                className="tpk-export-area"
                value={exportData.content}
                aria-label={t('导出内容')}
              />
            </div>
            <div className="modal-footer">
              <Button variant="outline" onClick={() => setExportData(null)}>
                {t('关闭')}
              </Button>
              <Button
                variant="outline"
                onClick={() => {
                  const blob = new Blob([exportData.content], {
                    type: 'text/javascript;charset=utf-8',
                  });
                  const url = URL.createObjectURL(blob);
                  const a = document.createElement('a');
                  a.href = url;
                  a.download = exportData.filename;
                  a.click();
                  URL.revokeObjectURL(url);
                }}
              >
                {t('下载文件')}
              </Button>
              <Button
                onClick={() => {
                  void navigator.clipboard?.writeText(exportData.content);
                  setCopied(true);
                }}
              >
                {copied ? t('已复制') : t('复制内容')}
              </Button>
            </div>
          </div>
        </div>
      ) : null}

      <ConfirmDialog state={confirmState} onClose={() => setConfirmState(null)} />
    </div>
  );
}
