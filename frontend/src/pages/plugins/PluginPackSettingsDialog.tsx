/**
 * 插件详情与设置弹窗（对齐 A2A plugins-pack-settings.tsx + plugins-details.tsx）：
 * - 双标签页：「设置」与「关于」
 * - 支持启停、重载运行器、加载诊断、导出 ZIP、校验并批准（含 PermissionDiffView 权限差异）、
 *   版本切换/回滚、多提供商单家启停、Cline/ZCode 专属面板、更新日志、卸载影响预览。
 */
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { copyText } from '../../lib/clipboard';
import { Link } from 'react-router-dom';
import { Download, ExternalLink, RefreshCw, ShieldAlert, ShieldCheck } from 'lucide-react';
import { comparePluginVersions } from '../../components/plugins/pluginGalleryRows';
import PluginIcon from '../../components/plugins/PluginIcon';
import { Badge, Button, Modal } from '../../components/ui';
import {
  approvePluginInstall,
  permissionChangeRequired,
  pluginInstallAction,
  pluginInstallImpact,
  pluginPreviewInstallable,
  pluginRequestCode,
  verifyPluginRelease,
  type PluginInstall,
  type PluginInstallImpact,
  type PluginPreview,
  type PluginSource,
} from '../../api/pluginCenter';
import {
  downloadInstalledPluginZip,
  exportPluginZip,
  reloadPlugin,
  setPluginProviderEnabled,
  type PluginStartupItem,
} from '../../api/pluginExtras';
import type { Resource } from './resourceTypes';
import { ecosystemOf, tierOf, type PluginRow } from './mappers';
import { PermissionDiffView, capabilityLabel } from './PermissionDiffView';
import { PluginPackExtras } from './PluginPackExtras';
import PluginPackTasksSection from './PluginPackTasksSection';
import type { PluginNotesValue } from './PluginNotesDialog';

function errorStatusOf(error: unknown): number {
  return typeof error === 'object' && error !== null && 'status' in error
    ? Number((error as { status?: unknown }).status)
    : NaN;
}

function installHref(row: PluginRow): string {
  if (row.family === 'local_collector' || row.family === 'scheduled_task') {
    const kind = row.family === 'local_collector' ? 'local_collector' : 'scheduled_task';
    return `/plugin-installations?kind=${kind}&source=${encodeURIComponent(row.sourceName ?? '')}&entry=${encodeURIComponent(row.entryId)}`;
  }
  const eco = ecosystemOf(row);
  return `/plugin-installations?ecosystem=${encodeURIComponent(eco)}`
    + `&source=${encodeURIComponent(row.sourceName ?? '')}&entry=${encodeURIComponent(row.entryId)}`;
}

function installStateText(row: PluginRow): string {
  if (row.installed === true) {
    if (row.installState === 'approved') return '已批准 · 未启用';
    if (row.installState === 'disabled') return '已停用';
    if (row.installState === 'enabled' && (row.runtimeAuthorized === false || row.runnerAttached === false)) {
      return '运行器未就绪';
    }
    return '已安装';
  }
  if (row.installed === false) return '未安装';
  return '安装状态未确认';
}

export function PluginPackSettingsDialog({
  row,
  sources,
  installs,
  startupItem,
  providerToggles,
  onProviderTogglesChange,
  onOpenNotes,
  onOpenStartup,
  onClose,
  actionBusyId,
  onToggleEnable,
  onReload,
}: {
  row: PluginRow;
  sources: Resource<PluginSource[]>;
  installs: Resource<PluginInstall[]>;
  startupItem?: PluginStartupItem;
  providerToggles?: Record<string, boolean>;
  onProviderTogglesChange?: (pluginId: string, next: Record<string, boolean>) => void;
  onOpenNotes?: (notes: PluginNotesValue) => void;
  onOpenStartup?: (pluginId: string, name: string) => void;
  onClose: () => void;
  actionBusyId?: string | null;
  onToggleEnable?: (row: PluginRow, nextEnabled: boolean) => void;
  onReload: () => void;
}): JSX.Element {
  const { t, i18n } = useTranslation();
  const [pane, setPane] = useState<'settings' | 'about'>('settings');
  const [providerSearch, setProviderSearch] = useState('');
  const [providerBusyId, setProviderBusyId] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [reloadingRunner, setReloadingRunner] = useState(false);

  const tier = tierOf(row);
  const eco = ecosystemOf(row);
  const isMagpie = row.kind === 'magpie-catalog';
  const copyMagpieLink = async () => {
    if (!row.magpie) return;
    const url = new URL(window.location.origin);
    url.pathname = window.location.pathname;
    url.search = new URLSearchParams({
      rail: 'providers', ecosystem: 'magpie', entry: row.entryId, source: row.sourceName ?? '',
      magpieId: row.magpie.id, selector: row.magpie.selector ?? '', catalogVersion: row.version ?? '',
    }).toString();
    const copied = await copyText(url.href);
    setOpFeedback(copied ? { tone: 'status', text: t('已复制此版本的详情链接') }
      : { tone: 'alert', text: t('复制失败') });
  };
  const matchedSource = row.key.startsWith('native:') && sources.kind === 'ready'
    ? sources.value.find((s) => s.id === row.sourceName)
    : undefined;
  const registryInstall = !isMagpie && installs.kind === 'ready'
    ? installs.value.find((i) => i.plugin_id === row.entryId)
    : undefined;
  const matchedInstall = row.installed === true && row.installRevision != null
    && row.installRevision === registryInstall?.revision ? registryInstall : undefined;
  const activeVersionRecord = matchedInstall?.active_version
    ? matchedInstall.versions[matchedInstall.active_version]
    : (matchedInstall ? Object.values(matchedInstall.versions).find((v) => v.installed) : undefined);

  const defaultVersion = row.version ?? row.versions[row.versions.length - 1] ?? '';
  const [selectedVersion, setSelectedVersion] = useState(defaultVersion);
  const [verifying, setVerifying] = useState(false);
  const [approving, setApproving] = useState(false);
  const [preview, setPreview] = useState<PluginPreview | null>(null);
  const [ackUnsigned, setAckUnsigned] = useState(false);
  const [confirmPermChange, setConfirmPermChange] = useState(false);
  const [opFeedback, setOpFeedback] = useState<{ tone: 'status' | 'alert'; text: string } | null>(null);
  const [confirmingUninstall, setConfirmingUninstall] = useState(false);
  const [uninstalling, setUninstalling] = useState(false);
  const [impact, setImpact] = useState<PluginInstallImpact | null>(null);
  const [impactUnavailable, setImpactUnavailable] = useState(false);
  const [switchVersion, setSwitchVersion] = useState('');
  const [switchingVersion, setSwitchingVersion] = useState<'upgrade' | 'rollback' | null>(null);
  const mountedRef = useRef(true);
  const tabPrefix = useId();

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => {
    setSelectedVersion(defaultVersion);
    setPreview(null);
    setAckUnsigned(false);
    setConfirmPermChange(false);
    setOpFeedback(null);
    setConfirmingUninstall(false);
    setImpact(null);
    setImpactUnavailable(false);
    setSwitchVersion('');
    setPane(row.installed === true ? 'settings' : 'about');
  }, [row.key, defaultVersion, row.installed]);

  const canToggle = !isMagpie && row.installed === true && row.installRevision != null && Boolean(onToggleEnable)
    && (row.installState === 'enabled' || row.installState === 'disabled' || row.installState === 'approved');
  const nextEnabled = row.installState !== 'enabled';
  const isBusy = actionBusyId === row.entryId;
  const canVerifyInline = !isMagpie
    && row.family !== 'scheduled_task'
    && row.aigxInstallSupported
    && Boolean(matchedSource?.snapshot)
    && row.versions.length > 0;
  const canUninstall = !isMagpie && row.installed === true && row.installRevision != null;
  const installedVersions = matchedInstall
    ? Object.values(matchedInstall.versions).filter((v) => v.installed && v.source_id === row.sourceName).map((v) => v.version)
    : [];
  const otherInstalledVersions = installedVersions.filter((v) => v !== matchedInstall?.active_version);
  const activeSwitchVersion = otherInstalledVersions.includes(switchVersion)
    ? switchVersion
    : (otherInstalledVersions[0] ?? '');
  const isEnabledState = matchedInstall?.state === 'enabled';
  const canRollbackButton = !isEnabledState
    && (matchedInstall?.state === 'approved' || matchedInstall?.state === 'disabled');
  const custodyHref = `/plugin-installations?kind=scheduled_task${matchedSource ? `&source=${encodeURIComponent(matchedSource.id)}` : ''}&entry=${encodeURIComponent(row.entryId)}`;
  const permChangeFrom = preview?.permissions_digest
    ? permissionChangeRequired(matchedInstall, preview.permissions_digest)
    : null;
  const conflictingInstall = registryInstall && registryInstall.state !== 'uninstalled' && !matchedInstall;
  const runtimeReady = row.runtimeAuthorized === true && row.runnerAttached === true;
  const runtimeUnavailable = row.runtimeAuthorized === false || row.runnerAttached === false;
  const canApprove = Boolean(preview && pluginPreviewInstallable(preview)
    && preview.plugin_id === row.entryId && preview.version === selectedVersion
    && preview.source_id === matchedSource?.id && preview.source_revision === matchedSource?.revision
    && preview.snapshot_revision === matchedSource?.snapshot?.revision
    && preview.catalog_sha256 === matchedSource?.snapshot?.catalog_sha256
    && installs.kind === 'ready' && !conflictingInstall)
    && (preview?.verification_state !== 'unsigned' || ackUnsigned)
    && (!permChangeFrom || confirmPermChange);

  const packProviders = useMemo(() => {
    if (row.providers && row.providers.length > 0) return row.providers;
    if (row.providerIds && row.providerIds.length > 0) {
      return row.providerIds.map((id) => ({ id, label: id }));
    }
    return [];
  }, [row.providers, row.providerIds]);

  const filteredProviders = useMemo(() => {
    const kw = providerSearch.trim().toLocaleLowerCase();
    if (!kw) return packProviders;
    return packProviders.filter((p) => `${p.label} ${p.id}`.toLocaleLowerCase().includes(kw));
  }, [packProviders, providerSearch]);

  const describeRefusal = (error: unknown, fallback: string): string => {
    switch (pluginRequestCode(error)) {
      case 'unsigned_acknowledgement_required': return t('未签名插件包需要勾选确认后才能批准安装。');
      case 'permission_change_requires_approval': return t('插件权限已变化，请勾选确认权限变更。');
      case 'feed_custody_required': return t('该定时任务插件需通过官方托管流程安装。');
      case 'feed_refresh_required': return t('目录快照缺少包地址，请先刷新插件源目录。');
    }
    const status = errorStatusOf(error);
    if (status === 409) return t('修订号或预览已变化，请重新校验后再试（未自动重试）。');
    if (status === 422) return t('包校验未通过，无法继续安装。');
    return fallback;
  };

  const handleVerify = () => {
    if (!matchedSource?.snapshot || !selectedVersion || verifying) return;
    setVerifying(true);
    setOpFeedback(null);
    setPreview(null);
    setAckUnsigned(false);
    setConfirmPermChange(false);
    verifyPluginRelease(matchedSource.id, {
      plugin_id: row.entryId,
      version: selectedVersion,
      expected_source_revision: matchedSource.revision,
      expected_snapshot_revision: matchedSource.snapshot.revision,
    }, new AbortController().signal).then(
      (result) => {
        if (!mountedRef.current) return;
        setPreview(result);
        setOpFeedback({ tone: 'status', text: t('校验完成，请核对结果后再决定是否批准安装。') });
      },
      (error: unknown) => {
        if (!mountedRef.current) return;
        setOpFeedback({ tone: 'alert', text: describeRefusal(error, t('校验安装包失败。')) });
      },
    ).finally(() => { if (mountedRef.current) setVerifying(false); });
  };

  const handleApprove = () => {
    if (!preview || !matchedSource || !canApprove || approving) return;
    setApproving(true);
    setOpFeedback(null);
    approvePluginInstall(row.entryId, {
      source_id: matchedSource.id,
      version: preview.version,
      expected_install_revision: registryInstall?.revision ?? 0,
      expected_preview_revision: preview.preview_revision,
      acknowledge_unsigned: ackUnsigned,
      confirm_permission_change: Boolean(permChangeFrom && confirmPermChange),
    }, new AbortController().signal).then(
      () => {
        if (!mountedRef.current) return;
        setPreview(null);
        setOpFeedback({ tone: 'status', text: t('已批准安装（默认停用），可在列表或详情中手动启用。') });
        onReload();
      },
      (error: unknown) => {
        if (!mountedRef.current) return;
        setOpFeedback({ tone: 'alert', text: describeRefusal(error, t('批准安装失败。')) });
      },
    ).finally(() => { if (mountedRef.current) setApproving(false); });
  };

  const handleReloadRunner = () => {
    if (reloadingRunner) return;
    setReloadingRunner(true);
    setOpFeedback(null);
    reloadPlugin(row.entryId).then(
      (res) => {
        if (!mountedRef.current) return;
        setOpFeedback({
          tone: res.reloaded ? 'status' : 'alert',
          text: res.reloaded
            ? (res.runner_attached && res.runtime_authorized
              ? t('插件已重载且运行器已就绪。') : t('插件已重载，但运行器尚未就绪。'))
            : (res.error ? t('重载失败：{{error}}', { error: res.error }) : t('重载失败。')),
        });
        onReload();
      },
      () => {
        if (mountedRef.current) setOpFeedback({ tone: 'alert', text: t('重载插件运行器请求失败。') });
      },
    ).finally(() => { if (mountedRef.current) setReloadingRunner(false); });
  };

  const handleExportZip = () => {
    if (exporting || !activeVersionRecord?.installed) return;
    setExporting(true);
    setOpFeedback(null);
    exportPluginZip(row.entryId).then((res) => {
      if (!mountedRef.current) return;
      downloadInstalledPluginZip(res, activeVersionRecord);
      setOpFeedback({ tone: 'status', text: t('已导出插件包：{{name}}', { name: res.filename }) });
    }).catch(() => {
      if (mountedRef.current) setOpFeedback({ tone: 'alert', text: t('导出插件包失败。') });
    }).finally(() => { if (mountedRef.current) setExporting(false); });
  };

  const handleProviderToggle = (providerId: string, enabled: boolean) => {
    if (providerBusyId) return;
    setProviderBusyId(providerId);
    setPluginProviderEnabled(row.entryId, providerId, enabled).then(
      (map) => {
        if (!mountedRef.current) return;
        onProviderTogglesChange?.(row.entryId, map[row.entryId] ?? {});
        setOpFeedback({
          tone: 'status',
          text: enabled
            ? t('已启用提供商：{{provider}}', { provider: providerId })
            : t('已停用提供商：{{provider}}', { provider: providerId }),
        });
      },
      () => {
        if (mountedRef.current) setOpFeedback({ tone: 'alert', text: t('切换提供商启停失败。') });
      },
    ).finally(() => { if (mountedRef.current) setProviderBusyId(null); });
  };

  const openUninstallConfirm = () => {
    setConfirmingUninstall(true);
    setImpact(null);
    setImpactUnavailable(false);
    setOpFeedback(null);
    pluginInstallImpact(row.entryId, new AbortController().signal).then(
      (res) => { if (mountedRef.current) setImpact(res); },
      () => { if (mountedRef.current) setImpactUnavailable(true); },
    );
  };

  const handleVersionAction = (action: 'upgrade' | 'rollback') => {
    if (!matchedInstall || !activeSwitchVersion || switchingVersion) return;
    if (action === 'rollback' && !canRollbackButton) {
      setOpFeedback({ tone: 'alert', text: t('已启用状态不支持回滚操作；如需回退版本，请选择旧版本的「切换到此版本」，审计会记为一次升级。') });
      return;
    }
    setSwitchingVersion(action);
    setOpFeedback(null);
    pluginInstallAction(
      row.entryId,
      action,
      { expected_revision: matchedInstall.revision, version: activeSwitchVersion },
      new AbortController().signal,
    ).then(
      () => {
        if (!mountedRef.current) return;
        setOpFeedback({
          tone: 'status',
          text: action === 'rollback'
            ? t('已回滚到版本 v{{version}}。', { version: activeSwitchVersion })
            : t('已切换到版本 v{{version}}。', { version: activeSwitchVersion }),
        });
        onReload();
      },
      (error: unknown) => {
        if (!mountedRef.current) return;
        setOpFeedback({
          tone: 'alert',
          text: describeRefusal(
            error,
            action === 'rollback' ? t('回滚版本失败。') : t('切换版本失败。'),
          ),
        });
      },
    ).finally(() => { if (mountedRef.current) setSwitchingVersion(null); });
  };

  const handleUninstall = () => {
    if (row.installRevision == null || uninstalling) return;
    setUninstalling(true);
    setOpFeedback(null);
    pluginInstallAction(row.entryId, 'uninstall', { expected_revision: row.installRevision }, new AbortController().signal).then(
      () => {
        if (!mountedRef.current) return;
        onReload();
        onClose();
      },
      (error: unknown) => {
        if (!mountedRef.current) return;
        setConfirmingUninstall(false);
        setOpFeedback({ tone: 'alert', text: describeRefusal(error, t('卸载插件失败。')) });
      },
    ).finally(() => { if (mountedRef.current) setUninstalling(false); });
  };

  const origins = row.origins ?? activeVersionRecord?.permissions?.origins ?? [];
  const requires = row.requires ?? activeVersionRecord?.permissions?.requires ?? [];
  const funding = row.funding ?? [];
  const catalogFacts = isMagpie && row.magpie ? <>
    <div><dt>{t('目录条目 ID')}</dt><dd><code>{row.magpie.id}</code></dd></div>
    <div><dt>{t('包名')}</dt><dd><code>{row.entryId}</code></dd></div>
    <div><dt>{t('插件来源')}</dt><dd><code>{row.sourceName || '—'}</code></dd></div>
    <div><dt>{t('版本选择器')}</dt><dd><code>{row.magpie.selector || '—'}</code></dd></div>
    <div><dt>{t('提供商')}</dt><dd>{row.providerIds?.join(' · ') || '—'}</dd></div>
    <div><dt>{t('插件类型')}</dt><dd>{row.magpie.kind || '—'}</dd></div>
    <div><dt>{t('上游目录状态')}</dt><dd>{row.magpie.installable ? t('目录标记可安装') : t('目录未标记可安装')}</dd></div>
    {row.magpie.unavailable_reason && <div><dt>{t('上游说明')}</dt><dd>{row.magpie.unavailable_reason}</dd></div>}
    <div><dt>{t('来源核验')}</dt><dd>{t('仅有目录信息，未校验安装包')}</dd></div>
  </> : null;
  const safeRepoUrl = row.homepage && /^https?:\/\//i.test(row.homepage) ? row.homepage : null;
  const installedAtMs = row.installedAtMs ?? activeVersionRecord?.installed_at_utc_ms ?? null;
  const enabledProviderCount = packProviders.filter((p) => providerToggles?.[p.id] !== false).length;

  return (
    <Modal
      open
      onClose={onClose}
      title={
        <span className="plugins-inline-identity">
          <PluginIcon pluginId={row.entryId} providerIds={row.providerIds} label={row.name} family={row.family} size={28} />
          <span>{row.name}</span>
          {row.prerelease && <Badge tone="warning">{t('beta 版')}</Badge>}
        </span>
      }
      size="md"
    >
      <div className="plugins-dialog-tabs" role="tablist" aria-label={t('插件详情分区')}>
        <button
          id={`${tabPrefix}-settings`}
          type="button"
          role="tab"
          aria-selected={pane === 'settings'}
          className="plugins-dialog-tab"
          onClick={() => setPane('settings')}
        >
          {t('设置')}
        </button>
        <button
          id={`${tabPrefix}-about`}
          type="button"
          role="tab"
          aria-selected={pane === 'about'}
          className="plugins-dialog-tab"
          onClick={() => setPane('about')}
        >
          {t('关于')}
        </button>
      </div>

      {opFeedback && (
        <p role={opFeedback.tone} className={opFeedback.tone === 'alert' ? 'plugins-detail-note' : 'form-hint'}>
          {opFeedback.text}
        </p>
      )}

      {pane === 'settings' ? (
        <div className="plugins-extra-stack" role="tabpanel" aria-labelledby={`${tabPrefix}-settings`}>
          <dl className="plugins-detail-grid">
            <div><dt>{t('来源')}</dt><dd>{eco === 'magpie' ? 'Magpie' : eco === 'a2a' ? 'Agent2API' : (row.sourceName || t('自定义源'))}</dd></div>
            <div><dt>{t('分级')}</dt><dd>{tier === 'official' ? t('官方') : tier === 'recommended' ? t('推荐') : t('社区')}</dd></div>
            <div><dt>{t('版本')}</dt><dd>{row.version ? `v${row.version}` : '—'}</dd></div>
            {catalogFacts ?? <div><dt>{t('安装状态')}</dt><dd>{t(installStateText(row))}</dd></div>}
            {installedAtMs != null && (
              <div><dt>{t('安装时间')}</dt><dd>{new Date(installedAtMs).toLocaleString(i18n?.language)}</dd></div>
            )}
            {!isMagpie && <div>
              <dt>{t('来源核验')}</dt>
              <dd>
                {row.trust === 'verified'
                  ? <span className="plugins-trust"><ShieldCheck size={14} aria-hidden="true" /> {t('来源已核验')}</span>
                  : <span className="plugins-trust plugins-trust--warn"><ShieldAlert size={14} aria-hidden="true" /> {t('来源未核验')}</span>}
              </dd>
            </div>}
          </dl>

          {!isMagpie && matchedInstall && (
            <div className="plugins-verify-box">
              <div className="plugins-extra-head">
                <div className="plugins-badges">
                  <strong>{t('运行器状态')}</strong>
                  <Badge tone={startupItem?.ready ? 'success' : startupItem?.error ? 'danger' : 'warning'}>
                    {startupItem?.state ?? (runtimeReady ? 'ready' : runtimeUnavailable ? 'not_ready' : t('未知'))}
                  </Badge>
                </div>
                <div className="plugins-badges">
                  <Button size="xs" variant="outline" loading={reloadingRunner} onClick={handleReloadRunner}>
                    <RefreshCw size={12} aria-hidden="true" /> {t('重载')}
                  </Button>
                  {onOpenStartup && (
                    <Button size="xs" variant="ghost" onClick={() => onOpenStartup(row.entryId, row.name)}>
                      {t('加载诊断')}
                    </Button>
                  )}
                  {activeVersionRecord?.installed && (
                    <Button size="xs" variant="ghost" loading={exporting} onClick={handleExportZip}>
                      <Download size={12} aria-hidden="true" /> {t('导出 ZIP')}
                    </Button>
                  )}
                </div>
              </div>
              {startupItem?.error && <p className="plugins-card-reason" style={{ margin: 0 }}>{startupItem.error}</p>}
            </div>
          )}

          {isMagpie && (
            <p className="plugins-detail-note" role="note">
              {row.unavailableReason ? t(row.unavailableReason) : t('AIGX 当前无 Magpie 脚本宿主，仅支持目录浏览与筛选')}
              {row.blockedReasonCode && <code className="plugins-blocked-code">{row.blockedReasonCode}</code>}
            </p>
          )}

          {canVerifyInline && (
            <div className="plugins-verify-box">
              <div className="plugins-verify-row">
                <label className="plugins-install-filter">
                  <span className="plugins-install-filter-label">{t('选择版本')}</span>
                  <select
                    aria-label={t('选择版本')}
                    value={selectedVersion}
                    disabled={verifying || approving}
                    onChange={(event) => {
                      setSelectedVersion(event.target.value);
                      setPreview(null);
                      setAckUnsigned(false);
                      setConfirmPermChange(false);
                    }}
                  >
                    {Array.from(new Set(row.versions)).map((ver) => (
                      <option key={ver} value={ver}>v{ver}</option>
                    ))}
                  </select>
                </label>
                <Button size="sm" variant="outline" loading={verifying} disabled={!selectedVersion || approving} onClick={handleVerify}>
                  {t('校验安装包')}
                </Button>
              </div>
              {preview && (
                <div className="plugins-verify-result">
                  <div className="plugins-badges">
                    <Badge tone={preview.verification_state === 'verified' ? 'success' : preview.verification_state === 'unsigned' ? 'warning' : 'danger'}>
                      {preview.verification_state}
                    </Badge>
                    <Badge tone={preview.digest_state === 'matched' ? 'success' : 'danger'}>
                      {t('摘要')}：{preview.digest_state}
                    </Badge>
                    <Badge tone={preview.signature_state === 'verified' ? 'success' : 'neutral'}>
                      {t('签名')}：{preview.signature_state}
                    </Badge>
                  </div>
                  {preview.permissions && (
                    <PermissionDiffView
                      permissions={preview.permissions}
                      previous={activeVersionRecord?.permissions ?? null}
                    />
                  )}
                  {preview.layout_findings.length > 0 && (
                    <p className="plugins-card-reason">{preview.layout_findings.join('；')}</p>
                  )}
                  <p className="form-hint" role="note" style={{ margin: 0 }}>
                    {t('安全提示：第三方代码未经官方逐行审计，请核对联网域名、根目录与能力范围后再批准。')}
                  </p>
                  {row.publishedAt && (
                    <p className="form-hint" style={{ margin: 0 }}>{t('发布日期：{{date}}', { date: row.publishedAt.slice(0, 10) })}</p>
                  )}
                  {pluginPreviewInstallable(preview) && (
                    <>
                      {preview.verification_state === 'unsigned' && (
                        <label className="plugins-check-line">
                          <input type="checkbox" checked={ackUnsigned} onChange={(e) => setAckUnsigned(e.target.checked)} />
                          <span>{t('已知晓该包未签名，仍继续批准安装')}</span>
                        </label>
                      )}
                      {permChangeFrom && (
                        <label className="plugins-check-line">
                          <input type="checkbox" checked={confirmPermChange} onChange={(e) => setConfirmPermChange(e.target.checked)} />
                          <span>{t('权限较 v{{version}} 有变化，确认继续批准', { version: permChangeFrom })}</span>
                        </label>
                      )}
                      {conflictingInstall && <p className="form-hint">{t('没有与此来源和归档匹配的记录')}</p>}
                      <Button size="sm" variant="primary" loading={approving} disabled={!canApprove} onClick={handleApprove}>
                        {t('批准安装')}
                      </Button>
                    </>
                  )}
                </div>
              )}
            </div>
          )}

          {!isMagpie && matchedInstall && otherInstalledVersions.length > 0 && (
            <div className="plugins-verify-box" role="region" aria-label={t('版本切换与回滚')}>
              <div className="plugins-verify-row">
                <label className="plugins-install-filter">
                  <span className="plugins-install-filter-label">{t('目标已装版本')}</span>
                  <select
                    aria-label={t('目标已装版本')}
                    value={activeSwitchVersion}
                    disabled={switchingVersion !== null}
                    onChange={(event) => setSwitchVersion(event.target.value)}
                  >
                    {otherInstalledVersions.map((ver) => (
                      <option key={ver} value={ver}>v{ver}</option>
                    ))}
                  </select>
                </label>
                <div className="plugins-badges">
                  <Button
                    size="xs"
                    variant="outline"
                    loading={switchingVersion === 'upgrade'}
                    disabled={!activeSwitchVersion || switchingVersion !== null}
                    onClick={() => handleVersionAction('upgrade')}
                  >
                    {isEnabledState && activeSwitchVersion && comparePluginVersions(activeSwitchVersion, matchedInstall?.active_version ?? '') === -1
                      ? t('回退到此版本（记作升级）')
                      : t('升级到此版本')}
                  </Button>
                  <Button
                    size="xs"
                    variant="outline"
                    loading={switchingVersion === 'rollback'}
                    disabled={!activeSwitchVersion || switchingVersion !== null}
                    onClick={() => handleVersionAction('rollback')}
                  >
                    {t('回滚到此版本')}
                  </Button>
                </div>
              </div>
            </div>
          )}

          {!isMagpie && matchedInstall && packProviders.length > 1 && (
            <section className="plugins-verify-box" aria-label={t('提供商启停')}>
              <div className="plugins-extra-head">
                <strong>{t('提供商启停')}</strong>
                <span className="form-hint">{enabledProviderCount}/{packProviders.length} {t('已启用')}</span>
              </div>
              <p className="form-hint" style={{ margin: 0 }}>
                {t('开关状态已持久化保存。当前 AIGX 插件运行时默认未接入客户流量路由，子提供商开关不会立即切断线上请求；接入运行时的账号与路由后续按此表过滤。')}
              </p>
              {packProviders.length > 6 && (
                <input
                  type="search"
                  className="plugins-search"
                  placeholder={t('搜索提供商')}
                  aria-label={t('搜索提供商')}
                  value={providerSearch}
                  onChange={(e) => setProviderSearch(e.target.value)}
                />
              )}
              <ul className="plugins-perm-list">
                {filteredProviders.map((prov) => {
                  const enabled = providerToggles?.[prov.id] !== false;
                  return (
                    <li key={prov.id} className="plugins-setting-row">
                      <span className="plugins-perm-label">{prov.label} <code className="plugins-perm-code">{prov.id}</code></span>
                      <input
                        type="checkbox"
                        checked={enabled}
                        disabled={providerBusyId === prov.id}
                        aria-label={`${prov.label} ${t('启用')}`}
                        onChange={(e) => handleProviderToggle(prov.id, e.target.checked)}
                      />
                    </li>
                  );
                })}
              </ul>
            </section>
          )}

          {!isMagpie && matchedInstall && (
            <>
              <PluginPackExtras pluginId={row.entryId} providerIds={row.providerIds} disabled={isBusy} />
              <PluginPackTasksSection
                providerIds={row.providerIds && row.providerIds.length > 0 ? row.providerIds : [row.entryId]}
                disabled={isBusy}
              />
            </>
          )}

          {confirmingUninstall && (
            <div className="plugins-verify-box" role="region" aria-label={t('确认卸载')}>
              <p className="form-hint">
                {t('确定卸载「{{name}}」吗？卸载后账号数据不会删除，但将无法继续使用该插件。', { name: row.name })}
              </p>
              {impact && (
                <p className="form-hint">
                  {t('影响范围：{{accounts}} 个关联账号 · {{aliases}} 个模型别名 · {{routes}} 条路由', {
                    accounts: impact.accounts.total,
                    aliases: impact.public_aliases.length,
                    routes: impact.routes.length,
                  })}
                </p>
              )}
              {impactUnavailable && (
                <p className="form-hint">{t('暂无法读取影响范围预览，请确认后再卸载。')}</p>
              )}
              <div className="plugins-badges">
                <Button size="xs" variant="danger" loading={uninstalling} onClick={handleUninstall}>
                  {t('确认卸载')}
                </Button>
                <Button size="xs" variant="ghost" disabled={uninstalling} onClick={() => setConfirmingUninstall(false)}>
                  {t('取消')}
                </Button>
              </div>
            </div>
          )}
        </div>
      ) : (
        <div className="plugins-extra-stack" role="tabpanel" aria-labelledby={`${tabPrefix}-about`}>
          {row.description && <p className="plugins-about-desc">{row.description}</p>}
          {isMagpie && <p className="plugins-detail-note" role="note">
            {t('AIGX 当前无 Magpie 脚本宿主，仅支持目录浏览与筛选')}
          </p>}
          <dl className="plugins-detail-grid">
            <div><dt>{t('来源')}</dt><dd>{eco === 'magpie' ? 'Magpie' : eco === 'a2a' ? 'Agent2API' : (row.sourceName || t('自定义源'))}</dd></div>
            <div><dt>{t('分级')}</dt><dd>{tier === 'official' ? t('官方') : tier === 'recommended' ? t('推荐') : t('社区')}</dd></div>
            <div><dt>{t('版本')}</dt><dd>{row.version ? `v${row.version}` : '—'}</dd></div>
            {catalogFacts}
            <div><dt>{t('Star 数')}</dt><dd>{row.stars === null ? t('未知') : row.stars.toLocaleString()}</dd></div>
            <div><dt>{t('下载量')}</dt><dd>{row.downloads === null ? t('未知') : row.downloads.toLocaleString()}</dd></div>
            {row.repository && (
              <div>
                <dt>{t('开源仓库')}</dt>
                <dd>
                  {safeRepoUrl ? (
                    <a href={safeRepoUrl} target="_blank" rel="noopener noreferrer">{row.repository}</a>
                  ) : <code>{row.repository}</code>}
                </dd>
              </div>
            )}
          </dl>

          {funding.length > 0 && (
            <div className="plugins-verify-box" aria-label={t('支持作者')}>
              <div className="plugins-perm-heading">{t('支持作者')}</div>
              <p className="form-hint" style={{ margin: 0 }}>
                {t('这些链接由插件作者或目录提供，指向作者公开的赞助页面。')}
              </p>
              <div className="plugins-badges">
                {funding.map((link) => (
                  <a
                    key={link.url}
                    className="btn btn-outline btn-sm"
                    href={link.url}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    {link.label || link.url}
                  </a>
                ))}
              </div>
            </div>
          )}

          {origins.length > 0 && (
            <div className="plugins-verify-box">
              <div className="plugins-perm-heading">{t('联网域名白名单（{{count}}）', { count: origins.length })}</div>
              <div className="plugins-badges">
                {origins.map((origin) => <Badge key={origin} tone="neutral">{origin}</Badge>)}
              </div>
            </div>
          )}

          {requires.length > 0 && (
            <div className="plugins-verify-box">
              <div className="plugins-perm-heading">{t('声明能力（{{count}}）', { count: requires.length })}</div>
              <ul className="plugins-perm-list">
                {requires.map((cap) => (
                  <li key={cap}>
                    <span className="plugins-perm-label">{capabilityLabel(cap, t)}</span>
                    <code className="plugins-perm-code">{cap}</code>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {(row.notes || row.releasePage) && onOpenNotes && (
            <div className="plugins-verify-box">
              <div className="plugins-extra-head">
                <strong>{t('更新日志')}</strong>
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => onOpenNotes({
                    name: row.name,
                    version: row.version ?? '',
                    notes: row.notes,
                    page: row.releasePage,
                    prerelease: row.prerelease,
                  })}
                >
                  {t('查看完整日志')}
                </Button>
              </div>
              {row.notes && <p className="form-hint" style={{ margin: 0 }}>{row.notes.slice(0, 260)}</p>}
            </div>
          )}
        </div>
      )}

      <div className="plugins-detail-actions">
        {isMagpie && row.magpie && <Button variant="outline" size="sm" onClick={() => void copyMagpieLink()}>
          {t('复制此版本的详情链接')}
        </Button>}
        {isMagpie ? (
          <Button variant="outline" size="sm" disabled title={row.unavailableReason ? t(row.unavailableReason) : t('AIGX 当前无 Magpie 脚本宿主')}>
            {t('安装（不可用）')}
          </Button>
        ) : row.family === 'scheduled_task' ? (
          <Link className="btn btn-primary btn-sm" to={custodyHref}>
            {t('前往官方托管安装与复核')}
            <ExternalLink size={13} aria-hidden="true" />
          </Link>
        ) : (
          <Link className="btn btn-outline btn-sm" to={installHref(row)}>
            {row.installed === true ? t('打开安装管理') : t('校验并安装')}
            <ExternalLink size={13} aria-hidden="true" />
          </Link>
        )}
        {canToggle && onToggleEnable && (
          <Button
            size="sm"
            variant="outline"
            loading={isBusy}
            disabled={actionBusyId !== null && actionBusyId !== undefined && !isBusy}
            onClick={() => onToggleEnable(row, nextEnabled)}
          >
            {nextEnabled ? t('启用') : t('停用')}
          </Button>
        )}
        {canUninstall && !confirmingUninstall && (
          <Button size="sm" variant="danger" disabled={uninstalling} onClick={openUninstallConfirm}>
            {t('卸载')}
          </Button>
        )}
        <Button size="sm" variant="ghost" onClick={onClose}>{t('关闭')}</Button>
      </div>
    </Modal>
  );
}
