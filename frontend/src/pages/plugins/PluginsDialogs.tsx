/**
 * 弹窗（照 A2A PluginsPageDialogs，裁剪到 AIGX 能力）。
 *
 * - `detail`：行详情。原生行 → 给出「校验并安装 / 打开管理页」的审批流入口；
 *   Magpie 行 → 只读浏览，安装/启用禁用 + 「AIGX 当前无 Magpie 脚本宿主」原因（fail-closed）。
 * - `sources`：插件源现状（只读汇总 + 跳转管理页；编辑本身在 `/plugin-installations`）。
 * - `more`：工具栏「批量检查更新 / 更多操作」。检查更新只触发 Magpie 目录刷新；
 *   批量直装被明确驳回（需逐版本审批）。
 */
import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { ExternalLink, ShieldAlert, ShieldCheck } from 'lucide-react';
import PluginIcon from '../../components/plugins/PluginIcon';
import { Badge, Button, Modal } from '../../components/ui';
import {
  approvePluginInstall,
  listPluginAudit,
  permissionChangeRequired,
  pluginInstallAction,
  pluginInstallImpact,
  pluginPreviewInstallable,
  pluginRequestCode,
  refreshAllPluginSources,
  refreshPluginSource,
  removePluginSource,
  savePluginSource,
  SOURCE_SIGNATURE_FORMATS,
  verifyPluginRelease,
  type PluginAuditEvent,
  type PluginInstall,
  type PluginInstallImpact,
  type PluginPreview,
  type PluginSource,
  type SourceSignatureFormat,
} from '../../api/pluginCenter';
import {
  previewPluginFile,
  savePluginReceipt,
  type PackagePreview,
  type ZipPreviewKind,
} from '../../api/pluginPreview';
import {
  importTaskPluginDraft,
  parseTaskPluginScript,
  type TaskScriptParseResult,
} from '../../api/taskPlugins';
import RuntimeCapacityPanel from '../../components/plugins/RuntimeCapacityPanel';
import type { Resource } from './resourceTypes';
import { useMagpieCatalog, useScriptRuntime } from '../../components/plugins/useMagpieCatalog';
import { ecosystemOf, snapshotEntries, tierOf, type PluginRow } from './mappers';
import type { DialogsState } from './PluginsPage';

const SLUG_RE = /^[a-z0-9-]{1,64}$/;

function errorStatusOf(error: unknown): number {
  return typeof error === 'object' && error !== null && 'status' in error
    ? Number((error as { status?: unknown }).status)
    : NaN;
}

export interface PluginsDialogsProps {
  state: DialogsState;
  onClose: () => void;
  sources: Resource<PluginSource[]>;
  installs: Resource<PluginInstall[]>;
  magpie: ReturnType<typeof useMagpieCatalog>;
  actionBusyId?: string | null;
  onToggleEnable?: (row: PluginRow, nextEnabled: boolean) => void;
  onReload: () => void;
}

function useAbortScope() {
  const activeRef = useRef<Set<AbortController>>(new Set());
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    const active = activeRef.current;
    return () => {
      mountedRef.current = false;
      for (const ctrl of active) ctrl.abort();
      active.clear();
    };
  }, []);
  const start = () => {
    const ctrl = new AbortController();
    activeRef.current.add(ctrl);
    return {
      signal: ctrl.signal,
      done: () => { activeRef.current.delete(ctrl); },
      isActive: () => mountedRef.current && !ctrl.signal.aborted,
    };
  };
  return { start, mountedRef };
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

function DetailDialog({
  row, sources, installs, onClose, actionBusyId, onToggleEnable, onReload,
}: {
  row: PluginRow;
  sources: Resource<PluginSource[]>;
  installs: Resource<PluginInstall[]>;
  onClose: () => void;
  actionBusyId?: string | null;
  onToggleEnable?: (row: PluginRow, nextEnabled: boolean) => void;
  onReload: () => void;
}): JSX.Element {
  const { t } = useTranslation();
  const tier = tierOf(row);
  const eco = ecosystemOf(row);
  const isMagpie = row.kind === 'magpie-catalog';
  const matchedSource = sources.kind === 'ready'
    ? sources.value.find((s) => s.id === row.sourceName)
    : undefined;
  const matchedInstall = installs.kind === 'ready'
    ? installs.value.find((i) => i.plugin_id === row.entryId)
    : undefined;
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
  const { start: startRequest, mountedRef } = useAbortScope();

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
  }, [row.key, defaultVersion]);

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
    ? Object.values(matchedInstall.versions).filter((v) => v.installed).map((v) => v.version)
    : [];
  const otherInstalledVersions = installedVersions.filter((v) => v !== matchedInstall?.active_version);
  const activeSwitchVersion = otherInstalledVersions.includes(switchVersion)
    ? switchVersion
    : (otherInstalledVersions[0] ?? '');
  // 版本语义（与后端 activate_version 一致）：
  //  - upgrade：启用/停用态下切到「另一个已安装版本」，保留原版本供回滚；
  //  - rollback：仅已批准(未启用)/已停用态下切回已被批准为当前活动版本的版本；
  //  - 已启用态下回退到旧版本 = 再执行一次 upgrade 到旧版本，审计为 install_upgraded，按钮文案据此提示。
  const isEnabledState = matchedInstall?.state === 'enabled';
  const canRollbackButton = !isEnabledState
    && (matchedInstall?.state === 'approved' || matchedInstall?.state === 'disabled');
  const custodyHref = `/plugin-installations?kind=scheduled_task${matchedSource ? `&source=${encodeURIComponent(matchedSource.id)}` : ''}&entry=${encodeURIComponent(row.entryId)}`;
  const hasPrimaryInstallLink = !isMagpie && (row.family === 'scheduled_task' || row.family === 'local_collector' || row.aigxInstallSupported);
  const permChangeFrom = preview?.permissions_digest
    ? permissionChangeRequired(matchedInstall, preview.permissions_digest)
    : null;
  const canApprove = Boolean(preview && pluginPreviewInstallable(preview) && matchedSource)
    && (preview?.verification_state !== 'unsigned' || ackUnsigned)
    && (!permChangeFrom || confirmPermChange);
  const showMetrics = row.stars !== null || row.downloads !== null;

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
    const req = startRequest();
    verifyPluginRelease(matchedSource.id, {
      plugin_id: row.entryId,
      version: selectedVersion,
      expected_source_revision: matchedSource.revision,
      expected_snapshot_revision: matchedSource.snapshot.revision,
    }, req.signal).then(
      (result) => {
        if (!req.isActive()) return;
        setPreview(result);
        setOpFeedback({ tone: 'status', text: t('校验完成，请核对结果后再决定是否批准安装。') });
      },
      (error: unknown) => {
        if (!req.isActive()) return;
        setOpFeedback({ tone: 'alert', text: describeRefusal(error, t('校验安装包失败。')) });
      },
    ).finally(() => {
      req.done();
      if (mountedRef.current) setVerifying(false);
    });
  };

  const handleApprove = () => {
    if (!preview || !matchedSource || !canApprove || approving) return;
    setApproving(true);
    setOpFeedback(null);
    const req = startRequest();
    approvePluginInstall(row.entryId, {
      source_id: matchedSource.id,
      version: preview.version,
      expected_install_revision: matchedInstall?.revision ?? 0,
      expected_preview_revision: preview.preview_revision,
      acknowledge_unsigned: ackUnsigned,
      confirm_permission_change: Boolean(permChangeFrom && confirmPermChange),
    }, req.signal).then(
      () => {
        if (!req.isActive()) return;
        setPreview(null);
        setOpFeedback({ tone: 'status', text: t('已批准安装（默认停用），可在列表或详情中手动启用。') });
        onReload();
      },
      (error: unknown) => {
        if (!req.isActive()) return;
        setOpFeedback({ tone: 'alert', text: describeRefusal(error, t('批准安装失败。')) });
      },
    ).finally(() => {
      req.done();
      if (mountedRef.current) setApproving(false);
    });
  };

  const openUninstallConfirm = () => {
    setConfirmingUninstall(true);
    setImpact(null);
    setImpactUnavailable(false);
    setOpFeedback(null);
    const req = startRequest();
    pluginInstallImpact(row.entryId, req.signal).then(
      (res) => { if (req.isActive()) setImpact(res); },
      () => { if (req.isActive()) setImpactUnavailable(true); },
    ).finally(() => req.done());
  };

  const handleVersionAction = (action: 'upgrade' | 'rollback') => {
    if (!matchedInstall || !activeSwitchVersion || switchingVersion) return;
    if (action === 'rollback' && !canRollbackButton) {
      setOpFeedback({ tone: 'alert', text: t('已启用状态不支持回滚操作；如需回退版本，请选择旧版本的「切换到此版本」，审计会记为一次升级。') });
      return;
    }
    setSwitchingVersion(action);
    setOpFeedback(null);
    const req = startRequest();
    pluginInstallAction(
      row.entryId,
      action,
      { expected_revision: matchedInstall.revision, version: activeSwitchVersion },
      req.signal,
    ).then(
      () => {
        if (!req.isActive()) return;
        setOpFeedback({
          tone: 'status',
          text: action === 'rollback'
            ? t('已回滚到版本 v{{version}}。', { version: activeSwitchVersion })
            : t('已切换到版本 v{{version}}。', { version: activeSwitchVersion }),
        });
        onReload();
      },
      (error: unknown) => {
        if (!req.isActive()) return;
        setOpFeedback({
          tone: 'alert',
          text: describeRefusal(
            error,
            action === 'rollback' ? t('回滚版本失败。') : t('切换版本失败。'),
          ),
        });
      },
    ).finally(() => {
      req.done();
      if (mountedRef.current) setSwitchingVersion(null);
    });
  };

  const handleUninstall = () => {
    if (row.installRevision == null || uninstalling) return;
    setUninstalling(true);
    setOpFeedback(null);
    const req = startRequest();
    pluginInstallAction(row.entryId, 'uninstall', { expected_revision: row.installRevision }, req.signal).then(
      () => {
        if (!req.isActive()) return;
        onReload();
        onClose();
      },
      (error: unknown) => {
        if (!req.isActive()) return;
        setConfirmingUninstall(false);
        setOpFeedback({ tone: 'alert', text: describeRefusal(error, t('卸载插件失败。')) });
      },
    ).finally(() => {
      req.done();
      if (mountedRef.current) setUninstalling(false);
    });
  };

  return (
    <Modal open onClose={onClose} title={
      <span className="plugins-inline-identity">
        <PluginIcon pluginId={row.entryId} providerIds={row.providerIds} label={row.name} family={row.family} size={28} />
        <span>{row.name}</span>
      </span>
    } size="md">
      <dl className="plugins-detail-grid">
        <div><dt>{t('来源')}</dt><dd>{eco === 'magpie' ? 'Magpie' : eco === 'a2a' ? 'Agent2API' : (row.sourceName || t('自定义源'))}</dd></div>
        <div><dt>{t('分级')}</dt><dd>{tier === 'official' ? t('官方') : tier === 'recommended' ? t('推荐') : t('社区')}</dd></div>
        <div><dt>{t('版本')}</dt><dd>{row.version ? `v${row.version}` : '—'}</dd></div>
        <div>
          <dt>{t('安装状态')}</dt>
          <dd>{t(installStateText(row))}</dd>
        </div>
        {installedVersions.length > 0 && (
          <div>
            <dt>{t('已装版本')}</dt>
            <dd>{installedVersions.map((v) => `v${v}`).join('、')}</dd>
          </div>
        )}
        <div>
          <dt>{t('来源核验')}</dt>
          <dd>
            {row.trust === 'verified'
              ? <span className="plugins-trust"><ShieldCheck size={14} aria-hidden="true" /> {t('来源已核验')}</span>
              : <span className="plugins-trust plugins-trust--warn"><ShieldAlert size={14} aria-hidden="true" /> {t('来源未核验')}</span>}
          </dd>
        </div>
        {showMetrics && (
          <>
            <div><dt>{t('Star 数')}</dt><dd>{row.stars === null ? t('未知') : row.stars.toLocaleString()}</dd></div>
            <div><dt>{t('下载量')}</dt><dd>{row.downloads === null ? t('未知') : row.downloads.toLocaleString()}</dd></div>
          </>
        )}
      </dl>

      {isMagpie && (
        <p className="plugins-detail-note" role="note">
          {row.unavailableReason ? t(row.unavailableReason) : t('AIGX 当前无 Magpie 脚本宿主，仅支持目录浏览与筛选')}
          {row.blockedReasonCode && <code className="plugins-blocked-code">{row.blockedReasonCode}</code>}
        </p>
      )}

      {opFeedback && (
        <p role={opFeedback.tone} className={opFeedback.tone === 'alert' ? 'plugins-detail-note' : 'form-hint'}>
          {opFeedback.text}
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
                <p className="form-hint">
                  {t('声明域名 {{domains}} 个 · 需要权限 {{requires}} 项', {
                    domains: preview.permissions.domains.length,
                    requires: preview.permissions.requires.length,
                  })}
                </p>
              )}
              {preview.layout_findings.length > 0 && (
                <p className="plugins-card-reason">{preview.layout_findings.join('；')}</p>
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
                title={isEnabledState ? t('切到此版本并保持启用；原版本保留，可在升级入口切回') : t('切到此版本')}
                onClick={() => handleVersionAction('upgrade')}
              >
                {isEnabledState && activeSwitchVersion && activeSwitchVersion < (matchedInstall?.active_version ?? '')
                  ? t('回退到此版本（记作升级）')
                  : t('升级到此版本')}
              </Button>
              <Button
                size="xs"
                variant="outline"
                loading={switchingVersion === 'rollback'}
                disabled={!activeSwitchVersion || switchingVersion !== null}
                title={canRollbackButton
                  ? t('在已批准/已停用状态切回此前活动版本')
                  : t('已启用状态不支持回滚；请使用「回退到此版本（记作升级）」')}
                onClick={() => handleVersionAction('rollback')}
              >
                {t('回滚到此版本')}
              </Button>
              <Button
                size="xs"
                variant="danger"
                title={t('卸载整个插件（所有版本与审批），账号数据保留；此处先做影响预览')}
                onClick={openUninstallConfirm}
              >
                {t('卸载插件')}
              </Button>
            </div>
          </div>
        </div>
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

      <div className="plugins-detail-actions">
        {isMagpie ? (
          <Button variant="outline" disabled title={row.unavailableReason ? t(row.unavailableReason) : t('AIGX 当前无 Magpie 脚本宿主')}>
            {t('安装（不可用）')}
          </Button>
        ) : row.family === 'scheduled_task' ? (
          <Link className="btn btn-primary btn-sm" to={custodyHref}>
            {t('前往官方托管安装与复核')}
            <ExternalLink size={13} aria-hidden="true" />
          </Link>
        ) : row.family === 'local_collector' ? (
          <Link className="btn btn-outline btn-sm" to={installHref(row)}>
            {t('打开安装管理')}
            <ExternalLink size={13} aria-hidden="true" />
          </Link>
        ) : row.aigxInstallSupported ? (
          <Link className="btn btn-primary btn-sm" to={installHref(row)}>
            {row.installed === true ? t('打开安装管理') : t('校验并安装')}
            <ExternalLink size={13} aria-hidden="true" />
          </Link>
        ) : (
          <>
            <Button variant="outline" disabled>{t('不可安装')}</Button>
            <span className="form-hint">{row.unavailableReason ? t(row.unavailableReason) : t('该条目当前没有可安装版本')}</span>
          </>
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
        {!hasPrimaryInstallLink && (
          <Link className="btn btn-outline btn-sm" to={row.detailPath ?? '/plugin-installations'}>
            {t('安装管理页')}
          </Link>
        )}
      </div>

      <p className="form-hint">
        {t('目录里的插件需要先校验并批准，批准后默认停用，确认启用后才会生效。')}
      </p>
    </Modal>
  );
}

function SourcesDialog({ sources, installs, onClose, onReload }: {
  sources: Resource<PluginSource[]>; installs: Resource<PluginInstall[]>; onClose: () => void; onReload: () => void;
}): JSX.Element {
  const { t } = useTranslation();
  const [refreshingId, setRefreshingId] = useState<string | null>(null);
  const [refreshingAll, setRefreshingAll] = useState(false);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [newId, setNewId] = useState('');
  const [newUrl, setNewUrl] = useState('');
  const [newFormat, setNewFormat] = useState<SourceSignatureFormat>('detached_zip_sha256');
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: 'status' | 'alert'; text: string } | null>(null);
  const { start: startRequest, mountedRef } = useAbortScope();
  const sourceList = sources.kind === 'ready' ? sources.value : [];
  const installCount = installs.kind === 'ready'
    ? installs.value.filter((i) => i.state !== 'uninstalled').length : null;

  const handleRefreshAll = () => {
    if (refreshingId || removingId || refreshingAll) return;
    setRefreshingAll(true);
    setFeedback(null);
    const req = startRequest();
    refreshAllPluginSources(req.signal).then(
      (summary) => {
        if (!req.isActive()) return;
        setFeedback({
          tone: summary.failed > 0 ? 'alert' : 'status',
          text: summary.failed > 0
            ? t('已刷新 {{refreshed}} 个插件源，{{failed}} 个失败（详见逐源结果，可单独重试）。', {
              refreshed: summary.refreshed,
              failed: summary.failed,
            })
            : t('已刷新全部 {{count}} 个插件源。', { count: summary.refreshed }),
        });
        onReload();
      },
      () => {
        if (!req.isActive()) return;
        setFeedback({ tone: 'alert', text: t('批量刷新插件源失败，请稍后重试。') });
      },
    ).finally(() => {
      req.done();
      if (mountedRef.current) setRefreshingAll(false);
    });
  };

  const handleRefreshSource = (source: PluginSource) => {
    if (refreshingId || removingId) return;
    setRefreshingId(source.id);
    setFeedback(null);
    const req = startRequest();
    refreshPluginSource(source.id, source.revision, req.signal).then(
      () => {
        if (!req.isActive()) return;
        setFeedback({ tone: 'status', text: t('已刷新目录快照：{{id}}', { id: source.id }) });
        onReload();
      },
      (error: unknown) => {
        if (!req.isActive()) return;
        const status = errorStatusOf(error);
        setFeedback({
          tone: 'alert',
          text: status === 409
            ? t('插件源修订已变化，请先刷新页面后再试。')
            : t('刷新插件源目录失败：{{id}}', { id: source.id }),
        });
      },
    ).finally(() => {
      req.done();
      if (mountedRef.current) setRefreshingId(null);
    });
  };

  const handleRemoveSource = (source: PluginSource) => {
    if (removingId || refreshingId) return;
    setRemovingId(source.id);
    setFeedback(null);
    const req = startRequest();
    removePluginSource(source.id, source.revision, req.signal).then(
      () => {
        if (!req.isActive()) return;
        setConfirmRemoveId(null);
        setFeedback({ tone: 'status', text: t('已删除插件源：{{id}}', { id: source.id }) });
        onReload();
      },
      (error: unknown) => {
        if (!req.isActive()) return;
        setConfirmRemoveId(null);
        setFeedback({
          tone: 'alert',
          text: errorStatusOf(error) === 409
            ? t('插件源修订已变化，请先刷新页面后再试。')
            : t('删除插件源失败：{{id}}', { id: source.id }),
        });
      },
    ).finally(() => {
      req.done();
      if (mountedRef.current) setRemovingId(null);
    });
  };

  const handleAddSource = (event: FormEvent) => {
    event.preventDefault();
    const id = newId.trim();
    const url = newUrl.trim();
    if (!SLUG_RE.test(id)) {
      setFeedback({ tone: 'alert', text: t('源标识仅支持小写字母、数字和短横线。') });
      return;
    }
    if (!url.startsWith('https://')) {
      setFeedback({ tone: 'alert', text: t('插件源地址必须以 https:// 开头。') });
      return;
    }
    setSaving(true);
    setFeedback(null);
    const req = startRequest();
    savePluginSource(id, {
      url,
      trusted_keys: [],
      expected_revision: 0,
      signature_format: newFormat,
    }, req.signal).then(
      () => {
        if (!req.isActive()) return;
        setNewId('');
        setNewUrl('');
        setAdding(false);
        setFeedback({ tone: 'status', text: t('已添加插件源：{{id}}', { id }) });
        onReload();
      },
      (error: unknown) => {
        if (!req.isActive()) return;
        setFeedback({
          tone: 'alert',
          text: errorStatusOf(error) === 409
            ? t('该插件源标识已存在，请更换标识或前往安装管理页编辑。')
            : t('添加插件源失败，请检查地址与格式后重试。'),
        });
      },
    ).finally(() => {
      req.done();
      if (mountedRef.current) setSaving(false);
    });
  };

  return (
    <Modal open onClose={onClose} title={t('插件源')} size="md">
      {feedback && (
        <p role={feedback.tone} className={feedback.tone === 'alert' ? 'plugins-detail-note' : 'form-hint'}>
          {feedback.text}
        </p>
      )}
      {sources.kind === 'loading' && <p role="status">{t('加载中…')}</p>}
      {sources.kind === 'unavailable' && <p role="status">{t('当前部署未启用插件源接口（503）。')}</p>}
      {sources.kind === 'error' && <p role="alert">{t('插件源读取失败。')}</p>}
      {sources.kind === 'ready' && (sourceList.length === 0 ? (
        <p role="status">{t('还没有配置插件源。')}</p>
      ) : (
        <>
        <div className="plugins-badges" style={{ marginBottom: 8 }}>
          <Button
            variant="outline"
            size="xs"
            loading={refreshingAll}
            disabled={refreshingAll || refreshingId !== null || removingId !== null}
            title={t('逐个刷新全部插件源目录快照，不批准或安装任何插件')}
            onClick={handleRefreshAll}
          >
            {t('刷新全部插件源')}
          </Button>
          {installCount !== null && (
            <span className="form-hint">{t('已安装 {{count}} 个插件', { count: installCount })}</span>
          )}
        </div>
        <ul className="plugins-source-list">
          {sourceList.map((s) => (
            <li key={s.id} className="plugins-source-item">
              <div className="plugins-source-head">
                <strong>{s.id}</strong>
                <div className="plugins-badges">
                  <Badge tone="neutral">{s.snapshot?.upstream_discovery !== undefined ? 'Agent2API' : t('自定义源')}</Badge>
                  <Button
                    variant="outline"
                    size="xs"
                    loading={refreshingId === s.id}
                    disabled={(refreshingId !== null && refreshingId !== s.id) || removingId !== null}
                    onClick={() => handleRefreshSource(s)}
                  >
                    {t('刷新目录')}
                  </Button>
                  {confirmRemoveId === s.id ? (
                    <>
                      <Button variant="danger" size="xs" loading={removingId === s.id} onClick={() => handleRemoveSource(s)}>
                        {t('确认删除')}
                      </Button>
                      <Button variant="ghost" size="xs" disabled={removingId !== null} onClick={() => setConfirmRemoveId(null)}>
                        {t('取消')}
                      </Button>
                    </>
                  ) : (
                    <Button
                      variant="ghost"
                      size="xs"
                      disabled={refreshingId !== null || removingId !== null}
                      onClick={() => setConfirmRemoveId(s.id)}
                    >
                      {t('删除')}
                    </Button>
                  )}
                </div>
              </div>
              <p className="plugins-source-url">{s.url}</p>
              <p className="form-hint">
                {t('快照条目 {{count}}', { count: s.snapshot ? snapshotEntries(s.snapshot).length : 0 })}
                {' · '}{t('修订 {{revision}}', { revision: s.revision })}
              </p>
            </li>
          ))}
        </ul>
        </>
      ))}

      {adding ? (
        <form className="plugins-source-form" onSubmit={handleAddSource}>
          <input
            type="text"
            className="plugins-search"
            aria-label={t('源标识')}
            placeholder={t('源标识（小写字母/数字/短横线）')}
            value={newId}
            disabled={saving}
            onChange={(e) => setNewId(e.target.value)}
          />
          <input
            type="url"
            className="plugins-search"
            aria-label={t('插件源地址')}
            placeholder="https://example.com/catalog.json"
            value={newUrl}
            disabled={saving}
            onChange={(e) => setNewUrl(e.target.value)}
          />
          <div className="plugins-verify-row">
            <select
              aria-label={t('签名格式')}
              value={newFormat}
              disabled={saving}
              onChange={(e) => setNewFormat(e.target.value as SourceSignatureFormat)}
            >
              {SOURCE_SIGNATURE_FORMATS.map((fmt) => (
                <option key={fmt} value={fmt}>{fmt}</option>
              ))}
            </select>
            <div className="plugins-badges">
              <Button type="submit" size="xs" variant="primary" loading={saving}>{t('保存')}</Button>
              <Button type="button" size="xs" variant="ghost" disabled={saving} onClick={() => setAdding(false)}>{t('取消')}</Button>
            </div>
          </div>
        </form>
      ) : (
        <div className="plugins-detail-actions">
          <Button variant="outline" size="sm" onClick={() => setAdding(true)}>
            {t('添加自定义源')}
          </Button>
          <Link className="btn btn-primary btn-sm" to="/plugin-installations">
            {t('前往安装管理')}<ExternalLink size={13} aria-hidden="true" />
          </Link>
        </div>
      )}

      {installCount !== null && (
        <p className="form-hint">{t('已安装/待启用记录 {{count}}', { count: installCount })}</p>
      )}
    </Modal>
  );
}

function UploadPackageDialog({ onClose, onReload }: {
  onClose: () => void; onReload: () => void;
}): JSX.Element {
  const { t } = useTranslation();
  const [tab, setTab] = useState<'zip' | 'script'>('zip');
  const [zipKind, setZipKind] = useState<ZipPreviewKind>('package');
  const [zipFile, setZipFile] = useState<File | null>(null);
  const [zipInspecting, setZipInspecting] = useState(false);
  const [savingReceipt, setSavingReceipt] = useState(false);
  const [inspection, setInspection] = useState<PackagePreview | null>(null);
  const [zipFeedback, setZipFeedback] = useState<{ tone: 'status' | 'alert'; text: string } | null>(null);

  const [rawScript, setRawScript] = useState('');
  const [parsing, setParsing] = useState(false);
  const [importing, setImporting] = useState(false);
  const [parsed, setParsed] = useState<TaskScriptParseResult | null>(null);
  const [scriptFeedback, setScriptFeedback] = useState<{ tone: 'status' | 'alert'; text: string } | null>(null);
  const { start: startRequest, mountedRef } = useAbortScope();
  const tabIdPrefix = useId();
  const zipTabRef = useRef<HTMLButtonElement>(null);
  const scriptTabRef = useRef<HTMLButtonElement>(null);
  const zipTabId = `${tabIdPrefix}-tab-zip`;
  const scriptTabId = `${tabIdPrefix}-tab-script`;
  const zipPanelId = `${tabIdPrefix}-panel-zip`;
  const scriptPanelId = `${tabIdPrefix}-panel-script`;

  const selectTab = (next: 'zip' | 'script', moveFocus = false) => {
    setTab(next);
    if (moveFocus) {
      (next === 'zip' ? zipTabRef : scriptTabRef).current?.focus();
    }
  };

  const handleTabKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
      event.preventDefault();
      selectTab(tab === 'zip' ? 'script' : 'zip', true);
    } else if (event.key === 'Home') {
      event.preventDefault();
      selectTab('zip', true);
    } else if (event.key === 'End') {
      event.preventDefault();
      selectTab('script', true);
    }
  };

  const handleInspectZip = () => {
    if (!zipFile || zipInspecting) return;
    setZipInspecting(true);
    setInspection(null);
    setZipFeedback(null);
    const req = startRequest();
    previewPluginFile(zipKind, zipFile, '', req.signal).then(
      (result) => {
        if (!req.isActive()) return;
        if (result.kind === 'package' || result.kind === 'scheduled_task_script') {
          setInspection(result.inspection);
          setZipFeedback({ tone: 'status', text: t('离线包检查完成，未安装、未执行。') });
        } else {
          setZipFeedback({ tone: 'alert', text: t('返回的检查结果格式不匹配。') });
        }
      },
      (error: unknown) => {
        if (!req.isActive()) return;
        const status = errorStatusOf(error);
        setZipFeedback({
          tone: 'alert',
          text: status === 413 ? t('插件包超出大小限制。') : t('离线包检查失败，请确认文件为有效插件归档。'),
        });
      },
    ).finally(() => {
      req.done();
      if (mountedRef.current) setZipInspecting(false);
    });
  };

  const handleSaveReceipt = () => {
    if (!zipFile || !inspection || savingReceipt) return;
    setSavingReceipt(true);
    setZipFeedback(null);
    const req = startRequest();
    savePluginReceipt(zipKind, zipFile, inspection.sha256, req.signal).then(
      (receipt) => {
        if (!req.isActive()) return;
        setZipFeedback({
          tone: 'status',
          text: t('已保存检查回执：{{id}} v{{version}}', { id: receipt.id, version: receipt.version }),
        });
      },
      () => {
        if (!req.isActive()) return;
        setZipFeedback({ tone: 'alert', text: t('保存检查回执失败。') });
      },
    ).finally(() => {
      req.done();
      if (mountedRef.current) setSavingReceipt(false);
    });
  };

  const handleScriptFile = (file: File | undefined) => {
    if (!file) return;
    void file.text().then((text) => {
      if (!mountedRef.current) return;
      setRawScript(text);
      setParsed(null);
      setScriptFeedback(null);
    });
  };

  const handleParseScript = () => {
    if (!rawScript.trim() || parsing) return;
    setParsing(true);
    setParsed(null);
    setScriptFeedback(null);
    const req = startRequest();
    parseTaskPluginScript(rawScript, req.signal).then(
      (result) => {
        if (!req.isActive()) return;
        setParsed(result);
        setScriptFeedback({ tone: 'status', text: t('脚本头部解析成功，请核对权限后导入。') });
      },
      () => {
        if (!req.isActive()) return;
        setScriptFeedback({ tone: 'alert', text: t('脚本解析失败，请检查声明头部格式。') });
      },
    ).finally(() => {
      req.done();
      if (mountedRef.current) setParsing(false);
    });
  };

  const handleImportDraft = () => {
    if (!parsed || importing) return;
    setImporting(true);
    setScriptFeedback(null);
    importTaskPluginDraft(parsed.rawScript).then(
      (draft) => {
        if (!mountedRef.current) return;
        setScriptFeedback({
          tone: 'status',
          text: t('已导入为停用草稿：{{id}}', { id: draft.id }),
        });
        onReload();
      },
      (error: unknown) => {
        if (!mountedRef.current) return;
        const status = errorStatusOf(error);
        setScriptFeedback({
          tone: 'alert',
          text: status === 409 ? t('插件草稿已存在或修订冲突（未自动覆盖）。') : t('导入定时脚本草稿失败。'),
        });
      },
    ).finally(() => { if (mountedRef.current) setImporting(false); });
  };

  return (
    <Modal open onClose={onClose} title={t('本地包检查与脚本导入')} size="md">
      <div className="plugins-dialog-tabs" role="tablist" aria-label={t('导入模式')}>
        <button
          ref={zipTabRef}
          id={zipTabId}
          type="button"
          role="tab"
          aria-selected={tab === 'zip'}
          aria-controls={zipPanelId}
          tabIndex={tab === 'zip' ? 0 : -1}
          className="plugins-dialog-tab"
          onClick={() => selectTab('zip')}
          onKeyDown={handleTabKeyDown}
        >
          {t('离线包检查 (.zip)')}
        </button>
        <button
          ref={scriptTabRef}
          id={scriptTabId}
          type="button"
          role="tab"
          aria-selected={tab === 'script'}
          aria-controls={scriptPanelId}
          tabIndex={tab === 'script' ? 0 : -1}
          className="plugins-dialog-tab"
          onClick={() => selectTab('script')}
          onKeyDown={handleTabKeyDown}
        >
          {t('导入定时脚本 (.js)')}
        </button>
      </div>

      {tab === 'zip' ? (
        <div
          className="plugins-verify-box"
          role="tabpanel"
          id={zipPanelId}
          aria-labelledby={zipTabId}
        >
          <div className="plugins-verify-row">
            <label className="plugins-install-filter">
              <span className="plugins-install-filter-label">{t('包类型')}</span>
              <select
                aria-label={t('包类型')}
                value={zipKind}
                disabled={zipInspecting || savingReceipt}
                onChange={(e) => { setZipKind(e.target.value as ZipPreviewKind); setInspection(null); }}
              >
                <option value="package">provider_wasm</option>
                <option value="scheduled_task">scheduled_task</option>
                <option value="local_collector">local_collector</option>
              </select>
            </label>
            <input
              type="file"
              accept=".zip,application/zip"
              aria-label={t('选择插件归档')}
              disabled={zipInspecting || savingReceipt}
              onChange={(e) => {
                setZipFile(e.target.files?.[0] ?? null);
                setInspection(null);
                setZipFeedback(null);
              }}
            />
          </div>
          <div className="plugins-badges">
            <Button size="sm" variant="primary" loading={zipInspecting} disabled={!zipFile || savingReceipt} onClick={handleInspectZip}>
              {t('离线检查')}
            </Button>
            {inspection && inspection.layout === 'recognized' && (
              <Button size="sm" variant="outline" loading={savingReceipt} disabled={zipInspecting} onClick={handleSaveReceipt}>
                {t('保存检查回执')}
              </Button>
            )}
          </div>
          {zipFeedback && (
            <p role={zipFeedback.tone} className={zipFeedback.tone === 'alert' ? 'plugins-detail-note' : 'form-hint'}>
              {zipFeedback.text}
            </p>
          )}
          {inspection && (
            <div className="plugins-verify-result">
              <div className="plugins-badges">
                <Badge tone={inspection.layout === 'recognized' ? 'success' : 'warning'}>{inspection.layout}</Badge>
                {inspection.pack && <Badge tone="neutral">{inspection.pack.id} v{inspection.pack.version}</Badge>}
                {inspection.scheduledTask && <Badge tone="neutral">{inspection.scheduledTask.id} v{inspection.scheduledTask.version}</Badge>}
                {inspection.localCollector && <Badge tone="neutral">{inspection.localCollector.id} v{inspection.localCollector.version}</Badge>}
              </div>
              <p className="plugins-source-url">SHA-256: <code>{inspection.sha256}</code></p>
              {inspection.permissions && (
                <p className="form-hint">
                  {t('需要权限 {{requires}} 项 · 域名 {{origins}} 个', {
                    requires: inspection.permissions.requires.length,
                    origins: inspection.permissions.origins.length,
                  })}
                </p>
              )}
              {inspection.scheduledTask && (
                <p className="form-hint">
                  {t('声明域名 {{domains}} 个 · 默认 Cron：{{cron}}', {
                    domains: inspection.scheduledTask.permissions.domains.length,
                    cron: inspection.scheduledTask.defaultCron ?? '—',
                  })}
                </p>
              )}
              {inspection.localCollector && (
                <p className="form-hint">
                  {t('采集能力 {{caps}} 项', { caps: inspection.localCollector.declaredCapabilities.length })}
                </p>
              )}
              {inspection.findings.length > 0 && (
                <p className="plugins-card-reason">{inspection.findings.join('；')}</p>
              )}
            </div>
          )}
        </div>
      ) : (
        <div
          className="plugins-verify-box"
          role="tabpanel"
          id={scriptPanelId}
          aria-labelledby={scriptTabId}
        >
          <div className="plugins-verify-row">
            <input
              type="file"
              accept=".js,text/javascript,application/javascript"
              aria-label={t('选择脚本文件')}
              disabled={parsing || importing}
              onChange={(e) => handleScriptFile(e.target.files?.[0])}
            />
          </div>
          <textarea
            className="plugins-script-textarea"
            aria-label={t('定时脚本源码')}
            placeholder={t('粘贴 QuickJS 定时任务脚本源码…')}
            rows={7}
            value={rawScript}
            disabled={parsing || importing}
            onChange={(e) => { setRawScript(e.target.value); setParsed(null); }}
          />
          <div className="plugins-badges">
            <Button size="sm" variant="outline" loading={parsing} disabled={!rawScript.trim() || importing} onClick={handleParseScript}>
              {t('解析脚本')}
            </Button>
            <Button size="sm" variant="primary" loading={importing} disabled={!parsed || parsing} onClick={handleImportDraft}>
              {t('导入为停用草稿')}
            </Button>
          </div>
          {scriptFeedback && (
            <p role={scriptFeedback.tone} className={scriptFeedback.tone === 'alert' ? 'plugins-detail-note' : 'form-hint'}>
              {scriptFeedback.text}
            </p>
          )}
          {parsed && (
            <div className="plugins-verify-result">
              <div className="plugins-badges">
                <Badge tone="neutral">{parsed.plugin.id}</Badge>
                <Badge tone="info">v{parsed.plugin.version}</Badge>
                <Badge tone="neutral">{parsed.plugin.defaultCron}</Badge>
              </div>
              <p className="form-hint">
                {parsed.plugin.name} · {t('适用域 {{count}} 个', { count: parsed.plugin.domains.length })} · {t('表单字段 {{fields}} 项', { fields: parsed.plugin.fields.length })}
              </p>
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}

function MoreDialog({ onClose, magpie, onReload }: {
  onClose: () => void; magpie: ReturnType<typeof useMagpieCatalog>; onReload: () => void;
}): JSX.Element {
  const { t, i18n } = useTranslation();
  const [scriptRuntime] = useScriptRuntime(true);
  const [auditOpen, setAuditOpen] = useState(false);
  const [auditLoading, setAuditLoading] = useState(false);
  const [auditEvents, setAuditEvents] = useState<PluginAuditEvent[] | null>(null);
  const [auditError, setAuditError] = useState(false);
  const [capacityOpen, setCapacityOpen] = useState(false);
  const { start: startRequest, mountedRef } = useAbortScope();

  const toggleAudit = () => {
    const next = !auditOpen;
    setAuditOpen(next);
    if (!next || auditEvents !== null || auditLoading) return;
    setAuditLoading(true);
    setAuditError(false);
    const req = startRequest();
    listPluginAudit(req.signal).then(
      (events) => { if (req.isActive()) setAuditEvents(events); },
      () => { if (req.isActive()) setAuditError(true); },
    ).finally(() => {
      req.done();
      if (mountedRef.current) setAuditLoading(false);
    });
  };

  return (
    <Modal open onClose={onClose} title={t('更多操作')} size={auditOpen || capacityOpen ? 'md' : 'sm'}>
      <div className="plugins-more">
        <div className="plugins-more-item">
          <div>
            <strong>{t('脚本宿主运行环境')}</strong>
            <p className="form-hint">
              {scriptRuntime.kind === 'loading' && t('正在读取脚本宿主状态…')}
              {scriptRuntime.kind === 'unavailable' && t('当前部署未启用脚本宿主状态接口（503），无法确认脚本运行时。')}
              {scriptRuntime.kind === 'error' && t('脚本宿主状态读取失败。')}
              {scriptRuntime.kind === 'ready' && (scriptRuntime.status.supported
                ? t('脚本宿主可用，运行时为 {{host}}。', { host: scriptRuntime.status.host })
                : t('AIGX 不内置 Bun 脚本宿主（原因：{{reason}}）。Magpie / OpenCode / Pi 等脚本 provider 只能浏览目录，无法安装、启用或运行；Bun 路径、系统检测与软件托管设置均不可用。', {
                  reason: scriptRuntime.status.reason || t('未提供'),
                }))}
            </p>
          </div>
          <Button
            variant="outline"
            size="sm"
            disabled
            title={scriptRuntime.kind === 'ready' && !scriptRuntime.status.supported
              ? t('不支持：AIGX 无 Bun 脚本宿主，无法配置运行时')
              : t('配置 Bun')}
          >
            {t('配置 Bun')}
          </Button>
        </div>
        <div className="plugins-more-item">
          <div>
            <strong>{t('批量检查更新')}</strong>
            <p className="form-hint">{t('刷新 Magpie 目录并重读安装记录，检查是否存在新版本候选。不会安装任何新版本。')}</p>
          </div>
          <Button variant="outline" size="sm" loading={magpie.refreshing} onClick={() => { magpie.refresh(); onReload(); }}>
            {t('检查更新')}
          </Button>
        </div>
        <div className="plugins-more-item">
          <div>
            <strong>{t('安装审计日志')}</strong>
            <p className="form-hint">{t('查看近期插件源变更、包校验、批准与启停记录。')}</p>
          </div>
          <Button variant="outline" size="sm" onClick={toggleAudit}>
            {auditOpen ? t('收起') : t('查看审计')}
          </Button>
        </div>
        {auditOpen && (
          <div className="plugins-verify-box" role="region" aria-label={t('安装审计日志')}>
            {auditLoading && <p role="status" className="form-hint">{t('加载中…')}</p>}
            {auditError && <p role="alert" className="plugins-detail-note">{t('审计日志读取失败。')}</p>}
            {auditEvents && (auditEvents.length === 0 ? (
              <p className="form-hint">{t('暂无审计记录。')}</p>
            ) : (
              <ul className="plugins-audit-list">
                {auditEvents.slice(0, 20).map((evt) => (
                  <li key={evt.seq} className="plugins-audit-item">
                    <div className="plugins-badges">
                      <Badge tone="neutral">{evt.action}</Badge>
                      {evt.plugin_id && <code>{evt.plugin_id}{evt.version ? `@${evt.version}` : ''}</code>}
                      {evt.revision != null && <span className="form-hint">r{evt.revision}</span>}
                    </div>
                    <span className="form-hint">
                      {evt.actor_id} · {new Date(evt.at_utc_ms).toLocaleString(i18n?.language)}
                    </span>
                  </li>
                ))}
              </ul>
            ))}
          </div>
        )}
        <div className="plugins-more-item">
          <div>
            <strong>{t('运行容量设置')}</strong>
            <p className="form-hint">{t('调整插件运行器并发与内存上限。')}</p>
          </div>
          <Button variant="outline" size="sm" onClick={() => setCapacityOpen((prev) => !prev)}>
            {capacityOpen ? t('收起') : t('配置')}
          </Button>
        </div>
        {capacityOpen && (
          <div className="plugins-verify-box" role="region" aria-label={t('运行容量设置')}>
            <RuntimeCapacityPanel />
          </div>
        )}
        <div className="plugins-more-item">
          <div>
            <strong>{t('批量安装 / 全部更新')}</strong>
            <p className="form-hint">{t('AIGX 更新需逐版本审批，不支持一键批量安装新版本。请在安装管理页逐个校验并批准。')}</p>
          </div>
          <Button variant="outline" size="sm" disabled title={t('更新需逐版本审批')}>
            {t('需逐版本审批')}
          </Button>
        </div>
        <div className="plugins-more-item">
          <div>
            <strong>{t('插件源与安装管理')}</strong>
            <p className="form-hint">{t('管理自定义插件源、校验安装包、批准并启用在安装管理页。')}</p>
          </div>
          <Link className="btn btn-outline btn-sm" to="/plugin-installations">{t('前往')}</Link>
        </div>
        <div className="plugins-more-item">
          <div>
            <strong>{t('插件总览')}</strong>
            <p className="form-hint">{t('查看所有插件模块与后端端点接入状态。')}</p>
          </div>
          <Link className="btn btn-outline btn-sm" to="/plugin-center">{t('前往')}</Link>
        </div>
        <div className="plugins-more-item">
          <div>
            <strong>{t('兼容矩阵')}</strong>
            <p className="form-hint">{t('查看原包版本、验证结果与当前阻塞原因。')}</p>
          </div>
          <Link className="btn btn-outline btn-sm" to="/plugin-compatibility">{t('前往')}</Link>
        </div>
        <div className="plugins-more-item">
          <div>
            <strong>{t('A2A 插件系统')}</strong>
            <p className="form-hint">{t('查看生命周期、账号、模型、签到与路由实时状态。')}</p>
          </div>
          <Link className="btn btn-outline btn-sm" to="/plugin-system">{t('前往')}</Link>
        </div>
      </div>
    </Modal>
  );
}

export function PluginsDialogs(props: PluginsDialogsProps): JSX.Element | null {
  const { state, onClose, sources, installs, magpie, actionBusyId, onToggleEnable, onReload } = props;
  if (!state) return null;
  if (state.kind === 'detail') {
    return (
      <DetailDialog
        row={state.row}
        sources={sources}
        installs={installs}
        onClose={onClose}
        actionBusyId={actionBusyId}
        onToggleEnable={onToggleEnable}
        onReload={onReload}
      />
    );
  }
  if (state.kind === 'sources') return <SourcesDialog sources={sources} installs={installs} onClose={onClose} onReload={onReload} />;
  if (state.kind === 'upload') return <UploadPackageDialog onClose={onClose} onReload={onReload} />;
  return <MoreDialog onClose={onClose} magpie={magpie} onReload={onReload} />;
}
