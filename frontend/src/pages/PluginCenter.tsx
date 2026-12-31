import { startupFailed, startupForInstalls } from './plugins/startup';
import { getPluginStartup, type PluginStartupItem } from '../api/pluginExtras';
import PluginIcon from '../components/plugins/PluginIcon';
import PluginPreviewPanel from '../components/PluginPreviewPanel';
import { MAINTENANCE_SETTINGS_PATH } from '../lib/settings-navigation';
import PluginRail, { type PluginSection } from '../components/plugins/PluginRail';
import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import ConfirmDialog, { type ConfirmState } from '../components/ConfirmDialog';
import { Badge, Button } from '../components/ui';
import Modal from '../components/ui/Modal';
import {
  approvePluginInstall,
  listPluginAudit,
  listPluginInstalls,
  listPluginSources,
  permissionChangeRequired,
  pluginInstallAction,
  pluginPreviewInstallable,
  pluginRequestCode,
  refreshPluginSource,
  removePluginSource,
  savePluginSource,
  SOURCE_SIGNATURE_FORMATS,
  supportsCatalogCategory,
  verifyPluginRelease,
  type InstallAction,
  type PluginAuditEvent,
  type PluginInstall,
  type PluginPreview,
  type PluginSource,
  type SourceSignatureFormat,
  type TrustedKey,
  type VersionRecord,
} from '../api/pluginCenter';
import { PluginProviderGallery, type PluginProviderGalleryEcosystem } from '../components/plugins/PluginProviderGallery';
import { resolvePluginDetailTarget } from '../lib/pluginDetailNavigation';
import { pluginGalleryRows } from '../components/plugins/pluginGalleryRows';
import MagpieInventory, { type MagpieInventoryContract } from '../components/plugins/MagpieInventory';
import MagpieCatalogDetail from '../components/plugins/MagpieCatalogDetail';
import { useMagpieCatalog } from '../components/plugins/useMagpieCatalog';
import PluginSourceDiscovery, { discoverySummary } from '../components/plugins/PluginSourceDiscovery';
import PluginCatalogControls, { DEFAULT_CATALOG_FILTER, matchesPluginCatalog, PluginCatalogCategory, PluginSearch, type CatalogFilter } from '../components/plugins/PluginCatalogControls';
import RuntimeCapacityPanel from '../components/plugins/RuntimeCapacityPanel';
import InstallImpactNotice from '../components/plugins/InstallImpactNotice';
import { formatDateTime } from '../lib/format';
import './PluginCenter.css';

type LoadState = 'closed' | 'loading' | 'ready' | 'disabled' | 'error';
type Lists = [PluginSource[], PluginInstall[], PluginAuditEvent[]];
type SourceForm = { id: string; url: string; keys: string; format: SourceSignatureFormat; expected_revision: number };
const EMPTY_SOURCE_FORM: SourceForm = { id: '', url: '', keys: '', format: 'detached_zip_sha256', expected_revision: 0 };
type PreviewState = { preview: PluginPreview; key: string } | null;

const SLUG = /^[a-z0-9-]{1,64}$/;
const KEY_ID = /^[A-Za-z0-9._-]{1,64}$/;

type BatchAction = 'enable' | 'disable' | 'uninstall' | 'rollback';
type BatchPlanItem = { pluginId: string; action: BatchAction; version?: string; expectedRevision: number };
type BatchResultItem = { pluginId: string; version?: string; ok: boolean; status?: number };
type BatchReport = { action: BatchAction; results: BatchResultItem[] };

function compareVersionStrings(left: string, right: string): number {
  const parts = (value: string) => value.split(/[.+-]/).map(part => /^\d+$/.test(part) ? Number(part) : part);
  const a = parts(left);
  const b = parts(right);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const l = a[index];
    const r = b[index];
    if (l === undefined) return -1;
    if (r === undefined) return 1;
    if (typeof l === 'number' && typeof r === 'number') {
      if (l !== r) return l - r;
    } else if (typeof l === 'number') {
      return -1;
    } else if (typeof r === 'number') {
      return 1;
    } else if (l !== r) {
      return l < r ? -1 : 1;
    }
  }
  return 0;
}

function enableTargetVersion(install: PluginInstall): string | undefined {
  if (install.state === 'disabled' && install.active_version) return install.active_version;
  if (install.state !== 'approved' || install.active_version !== null) return undefined;
  const records = Object.values(install.versions);
  if (!records.length) return undefined;
  const installed = records.filter(record => record.installed);
  const pool = installed.length ? installed : records;
  return [...pool].sort((a, b) => compareVersionStrings(b.version, a.version))[0]?.version;
}

function rollbackTargetVersion(install: PluginInstall): string | undefined {
  if (install.state !== 'enabled' && install.state !== 'disabled') return undefined;
  if (!install.active_version) return undefined;
  const candidates = Object.values(install.versions)
    .filter(record => record.installed && record.version !== install.active_version);
  if (!candidates.length) return undefined;
  candidates.sort((a, b) => {
    const aTime = a.last_activated_at_utc_ms ?? -1;
    const bTime = b.last_activated_at_utc_ms ?? -1;
    if (aTime !== bTime) return bTime - aTime;
    return compareVersionStrings(b.version, a.version);
  });
  return candidates[0]?.version;
}

function buildBatchPlan(installs: readonly PluginInstall[], selected: readonly string[], action: BatchAction): BatchPlanItem[] {
  if (!selected.length) return [];
  const picked = new Set(selected);
  const plan: BatchPlanItem[] = [];
  for (const install of installs) {
    if (!picked.has(install.plugin_id) || install.state === 'uninstalled') continue;
    if (action === 'enable') {
      const version = enableTargetVersion(install);
      if (version) plan.push({ pluginId: install.plugin_id, action, version, expectedRevision: install.revision });
    } else if (action === 'disable') {
      if (install.state === 'enabled') plan.push({ pluginId: install.plugin_id, action, expectedRevision: install.revision });
    } else if (action === 'uninstall') {
      plan.push({ pluginId: install.plugin_id, action, expectedRevision: install.revision });
    } else {
      const version = rollbackTargetVersion(install);
      if (version) plan.push({ pluginId: install.plugin_id, action, version, expectedRevision: install.revision });
    }
  }
  return plan;
}

function statusOf(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null || !('status' in error)) return undefined;
  const status = (error as { status?: unknown }).status;
  return typeof status === 'number' && Number.isInteger(status) ? status : undefined;
}

function parseTrustedKeys(text: string): TrustedKey[] | null {
  const keys: TrustedKey[] = [];
  for (const line of text.split('\n')) {
    const value = line.trim();
    if (!value) continue;
    const split = value.indexOf('=');
    if (split <= 0) return null;
    const key_id = value.slice(0, split).trim();
    const public_key = value.slice(split + 1).trim();
    if (!KEY_ID.test(key_id) || public_key.length < 32 || public_key.length > 128) return null;
    keys.push({ key_id, public_key });
  }
  return keys.length <= 8 ? keys : null;
}

function formatTrustedKeys(keys: TrustedKey[]): string {
  return keys.map(key => `${key.key_id}=${key.public_key}`).join('\n');
}

async function fetchLists(signal: AbortSignal): Promise<Lists> {
  return Promise.all([listPluginSources(signal), listPluginInstalls(signal), listPluginAudit(signal)]);
}

export type PluginEcosystem = PluginProviderGalleryEcosystem;

function StartupInventory({ installs }: { installs: readonly PluginInstall[] }) {
  const { t } = useTranslation();
  const [items, setItems] = useState<PluginStartupItem[] | null | undefined>();
  useEffect(() => {
    const controller = new AbortController();
    setItems(undefined);
    getPluginStartup(controller.signal).then(
      (value) => { if (!controller.signal.aborted) setItems(value); },
      () => { if (!controller.signal.aborted) setItems(null); },
    );
    return () => controller.abort();
  }, [installs]);

  if (items === undefined) return <p role="status">{t('加载中…')}</p>;
  const current = startupForInstalls(installs, items ?? []);
  const enabled = installs.filter((install) => install.state === 'enabled');
  const failures = enabled.filter((install) => install.runner_attached === false
    || install.runtime_authorized === false || startupFailed(current.get(install.plugin_id)));
  const incomplete = items === null || enabled.some((install) => !current.has(install.plugin_id));
  return (
    <section className="plugin-center-section" aria-label={t('启动异常')}>
      {incomplete && <p role="status">{t('当前后端没有返回逐插件启动诊断，无法确认启动异常。')}</p>}
      {(!incomplete || failures.length > 0) && <h3>{t('启动异常')} {failures.length}</h3>}
      {failures.map(({ plugin_id: id, active_version: version, versions, revision }) => {
        const item = current.get(id);
        const source = version && versions[version]?.source_id;
        const params = new URLSearchParams({ rail: 'error', entry: id });
        if (source) params.set('source', source);
        return (
          <div className="plugins-verify-box" key={id + ':' + revision}>
            <div className="plugins-extra-head">
              <strong>{id}{version ? ' · v' + version : ''}</strong>
              <a href={'/plugins?' + params.toString()}>{t('加载诊断')}</a>
            </div>
            <p className="form-hint">{item?.error ? t('最近错误：{{error}}', { error: item.error })
              : t('运行器未就绪或启动异常，可在详情中查看加载诊断。')}</p>
          </div>
        );
      })}
    </section>
  );
}

export default function PluginCenter({ section, autoOpen = false, initialGroup = 'all', initialEcosystem = 'all', onEcosystemChange, magpieContract, detailSource, detailEntry, detailLock, onResolvedDetail, onDismissLinkedDetail }: {
  section?: PluginSection; autoOpen?: boolean; initialGroup?: CatalogFilter['group']; initialEcosystem?: PluginEcosystem;
  onEcosystemChange?: (next: PluginEcosystem) => void;
  magpieContract?: MagpieInventoryContract; detailSource?: string; detailEntry?: string; detailLock?: unknown;
  onResolvedDetail?: (target: NonNullable<ReturnType<typeof resolvePluginDetailTarget>>) => void;
  onDismissLinkedDetail?: (source: string, entry: string) => void;
}): JSX.Element {
  const { t, i18n } = useTranslation();
  const prefix = useId();
  const [ecosystem, setEcosystem] = useState<PluginEcosystem>(initialEcosystem);
  useEffect(() => setEcosystem(initialEcosystem), [initialEcosystem]);
  const [state, setState] = useState<LoadState>('closed');
  const [sources, setSources] = useState<PluginSource[]>([]);
  const [installs, setInstalls] = useState<PluginInstall[]>([]);
  const [events, setEvents] = useState<PluginAuditEvent[]>([]);
  const [selectedSourceId, setSelectedSourceId] = useState('');
  const [catalogSearch, setCatalogSearch] = useState<{source: string; filter: CatalogFilter} | null>(null);
  const [installSearch, setInstallSearch] = useState('');
  const [form, setForm] = useState<SourceForm>(EMPTY_SOURCE_FORM);
  const [preview, setPreview] = useState<PreviewState>(null);
  const [ackUnsigned, setAckUnsigned] = useState(false);
  const [confirmPermission, setConfirmPermission] = useState(false);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [confirm, setConfirm] = useState<ConfirmState | null>(null);
  const [selectedInstalls, setSelectedInstalls] = useState<string[]>([]);
  const [batchReport, setBatchReport] = useState<BatchReport | null>(null);
  const [capacityOpen, setCapacityOpen] = useState(false);
  const inFlight = useRef<AbortController | null>(null);
  const loader = useRef<AbortController | null>(null);
  const magpieState = useMagpieCatalog(
    state !== 'closed' && section !== 'installed' && section !== 'updatable' && section !== 'sources',
  );
  const magpieCatalog = magpieState.resource.kind === 'ready' ? magpieState.resource.catalog : null;

  const applyLists = useCallback(([nextSources, nextInstalls, nextEvents]: Lists) => {
    setSources(nextSources);
    setInstalls(rows => {
      const previous = new Map(rows.map(row => [row.plugin_id, row]));
      return nextInstalls.map(row => {
        const current = previous.get(row.plugin_id);
        return current && current.revision > row.revision ? current : row;
      });
    });
    setEvents(nextEvents);
  }, []);

  const load = useCallback(async (signal: AbortSignal, showLoading: boolean) => {
    if (showLoading) setState('loading');
    try {
      const lists = await fetchLists(signal);
      if (signal.aborted) return;
      applyLists(lists);
      setState('ready');
    } catch (failure) {
      if (signal.aborted) return;
      setState(statusOf(failure) === 503 ? 'disabled' : 'error');
    }
  }, [applyLists]);

  useEffect(() => () => {
    loader.current?.abort();
    inFlight.current?.abort();
  }, []);

  const openPanel = useCallback((): void => {
    loader.current?.abort();
    const controller = new AbortController();
    loader.current = controller;
    void load(controller.signal, true);
  }, [load]);

  useEffect(() => {
    if (autoOpen) openPanel();
  }, [autoOpen, openPanel]);

  function describeError(failure: unknown): string {
    switch (pluginRequestCode(failure)) {
      case 'unsigned_acknowledgement_required': return t('未签名插件包需要显式勾选确认后才能批准安装。');
      case 'permission_change_requires_approval': return t('插件权限已变化，需要勾选确认权限变更。');
      case 'feed_custody_required': return t('定时任务插件需要走官方任务原包保管流程，不能直接校验安装。');
      case 'feed_refresh_required': return t('此社区目录快照缺少包地址，请先刷新目录后重试。');
    }
    switch (statusOf(failure)) {
      case 400: return t('插件源 URL 必须是 HTTPS 域名地址。');
      case 401: return t('未登录或会话已过期，请重新登录。');
      case 403: return t('权限不足，只有管理员可以管理插件。');
      case 404: return t('未找到插件安装记录，可能已被其他操作修改。');
      case 409: return t('修订号或预览已变化，或需要重新确认权限变更。');
      case 413: return t('插件包超过大小限制。');
      case 422: return t('插件目录、精确版本或包校验未通过。');
      case 429: return t('请求过于频繁，请稍后重试。');
      case 503: return t('插件后端暂不可用。');
      case 507: return t('插件中心容量已满，无法保存更多记录。');
      default: return t('无法完成插件中心操作。');
    }
  }

  async function perform(label: string, task: (signal: AbortSignal) => Promise<void>): Promise<void> {
    if (inFlight.current) return;
    const controller = new AbortController();
    inFlight.current = controller;
    setBusy(label);
    setError('');
    setNotice('');
    try {
      await task(controller.signal);
    } catch (failure) {
      if (!controller.signal.aborted) {
        setError(describeError(failure));
        // A revision conflict means the page holds stale state. Refresh the
        // lists so the next attempt uses the current revision.
        if (statusOf(failure) === 409) {
          try {
            const lists = await fetchLists(controller.signal);
            if (!controller.signal.aborted) applyLists(lists);
          } catch {
            // Keep the conflict message; the explicit reload button still works.
          }
        }
      }
    } finally {
      if (inFlight.current === controller) {
        inFlight.current = null;
        setBusy('');
      }
    }
  }

  const recordReceipt = (receipt: PluginInstall): void => {
    setInstalls(rows => {
      const current = rows.find(row => row.plugin_id === receipt.plugin_id);
      if (current && current.revision > receipt.revision) return rows;
      return current ? rows.map(row => row.plugin_id === receipt.plugin_id ? receipt : row) : [...rows, receipt];
    });
  };

  const reloadAfter = async (signal: AbortSignal, receipts: PluginInstall[] = []): Promise<void> => {
    const lists = await fetchLists(signal);
    if (signal.aborted) return;
    const listed = new Map(lists[1].map(row => [row.plugin_id, row.revision]));
    if (receipts.some(row => (listed.get(row.plugin_id) ?? -1) < row.revision)) {
      throw new Error('Stale install snapshot');
    }
    applyLists(lists);
  };

  const editSource = (source: PluginSource): void => {
    setForm({
      id: source.id,
      url: source.url,
      keys: formatTrustedKeys(source.trusted_keys),
      format: SOURCE_SIGNATURE_FORMATS.includes(source.signature_format as SourceSignatureFormat)
        ? source.signature_format as SourceSignatureFormat : 'detached_zip_sha256',
      expected_revision: source.revision,
    });
    setError('');
    setNotice('');
  };

  const resetSourceForm = (): void => {
    setForm(EMPTY_SOURCE_FORM);
    setError('');
    setNotice('');
  };

  const saveSource = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const id = form.id.trim();
    const url = form.url.trim();
    if (!SLUG.test(id)) {
      setError(t('请输入有效的插件源标识。'));
      return;
    }
    const keys = parseTrustedKeys(form.keys);
    if (!keys) {
      setError(t('可信公钥格式无效。'));
      return;
    }
    if (form.expected_revision === 0 && form.format === 'a2a_task_v1' && keys.length === 0) {
      setError(t('a2a_task_v1 需要至少一个可信公钥，且创建后不可更改。'));
      return;
    }
    void perform('source', async signal => {
      // Signature format is selectable only when creating a source; editing
      // omits it so the server keeps the existing (immutable) format.
      const source = await savePluginSource(id, {
        url,
        trusted_keys: keys,
        expected_revision: form.expected_revision,
        ...(form.expected_revision === 0 ? { signature_format: form.format } : {}),
      }, signal);
      if (signal.aborted) return;
      await reloadAfter(signal);
      if (signal.aborted) return;
      setSelectedSourceId(source.id);
      setForm({
        id: source.id,
        url: source.url,
        keys: formatTrustedKeys(source.trusted_keys),
        format: SOURCE_SIGNATURE_FORMATS.includes(source.signature_format as SourceSignatureFormat)
          ? source.signature_format as SourceSignatureFormat : 'detached_zip_sha256',
        expected_revision: source.revision,
      });
      setPreview(null);
      setNotice(t('已保存插件源配置。'));
    });
  };

  const refreshSource = (source: PluginSource): void => {
    void perform(`refresh:${source.id}`, async signal => {
      const refreshed = await refreshPluginSource(source.id, source.revision, signal);
      if (signal.aborted) return;
      // The refresh response commits a new snapshot. Drop the old preview even
      // if reloading the separate install/audit lists subsequently fails.
      setSources(rows => rows.map(row => row.id === refreshed.id ? refreshed : row));
      setSelectedSourceId(refreshed.id);
      setPreview(null);
      await reloadAfter(signal);
      if (signal.aborted) return;
      setNotice(t('目录快照已刷新。'));
    });
  };

  const reloadSourceList = (): void => {
    void perform('reload-source-list', async signal => {
      const lists = await fetchLists(signal);
      if (signal.aborted) return;
      const [nextSources] = lists;
      applyLists(lists);
      setSelectedSourceId(value => nextSources.some(source => source.id === value) ? value : '');
      setPreview(null);
      setAckUnsigned(false);
      setConfirmPermission(false);
      setForm(value => value.expected_revision > 0
        && !nextSources.some(source => source.id === value.id && source.revision === value.expected_revision)
        ? EMPTY_SOURCE_FORM
        : value);
    });
  };

  const confirmSourceRemoval = (source: PluginSource): void => {
    const { id, revision } = source;
    setConfirm({
      title: t('移除插件源'),
      message: (
        <>
          <p>{t('将移除目录快照和待确认的预览，保留审计记录。不会卸载插件。如果还有插件引用此源，服务器会拒绝移除。')}</p>
          <strong>{id}</strong>
        </>
      ),
      confirmText: t('确认移除插件源'),
      danger: true,
      onConfirm: () => perform(`remove:${id}`, async signal => {
        try {
          await removePluginSource(id, revision, signal);
        } catch (failure) {
          if (signal.aborted) return;
          if (statusOf(failure) !== 409) throw failure;
          setError(t('无法移除此源：源配置已变化，或仍有插件引用。请刷新列表并核对后再试。'));
          return;
        }
        if (signal.aborted) return;
        setSources(rows => rows.filter(row => row.id !== id));
        setSelectedSourceId(value => value === id ? '' : value);
        setCatalogSearch(value => value?.source === id ? null : value);
        setForm(value => value.id.trim() === id ? EMPTY_SOURCE_FORM : value);
        setPreview(value => value?.preview.source_id === id ? null : value);
        setNotice(t('已移除插件源。'));
        try {
          await reloadAfter(signal);
        } catch {
          if (!signal.aborted) setError(t('插件源已移除，但列表刷新失败。请重新加载列表。'));
        }
      }),
    });
  };

  const verifyRelease = (source: PluginSource, pluginId: string, version: string): void => {
    const snapshotRevision = source.snapshot?.revision;
    if (!snapshotRevision) return;
    const label = `verify:${pluginId}:${version}`;
    void perform(label, async signal => {
      const verified = await verifyPluginRelease(source.id, {
        plugin_id: pluginId,
        version,
        expected_source_revision: source.revision,
        expected_snapshot_revision: snapshotRevision,
      }, signal);
      if (signal.aborted) return;
      setPreview({ preview: verified, key: `${source.id}:${pluginId}:${version}` });
      setAckUnsigned(false);
      setConfirmPermission(false);
    });
  };

  const activePreview = preview?.preview ?? null;
  const previewInstall = activePreview
    ? installs.find(install => install.plugin_id === activePreview.plugin_id)
    : undefined;
  const permissionFrom = activePreview?.permissions_digest
    ? permissionChangeRequired(previewInstall, activePreview.permissions_digest)
    : null;
  const previewInstallable = activePreview ? pluginPreviewInstallable(activePreview) : false;
  const needsUnsignedAck = activePreview?.verification_state === 'unsigned';
  const approveDisabled = !!busy || !activePreview || !previewInstallable
    || (needsUnsignedAck && !ackUnsigned)
    || (permissionFrom !== null && !confirmPermission);

  const approve = (): void => {
    if (!activePreview || approveDisabled) return;
    const snapshot = activePreview;
    void perform('approve', async signal => {
      const receipt = await approvePluginInstall(snapshot.plugin_id, {
        source_id: snapshot.source_id,
        version: snapshot.version,
        expected_install_revision: previewInstall?.revision ?? 0,
        expected_preview_revision: snapshot.preview_revision,
        acknowledge_unsigned: ackUnsigned,
        confirm_permission_change: confirmPermission,
      }, signal);
      if (signal.aborted) return;
      recordReceipt(receipt);
      setPreview(null);
      setAckUnsigned(false);
      setConfirmPermission(false);
      setNotice(t('已批准安装（尚未启用）。'));
      try {
        await reloadAfter(signal, [receipt]);
      } catch {
        if (!signal.aborted) setError(t('插件操作已完成，但列表刷新失败，请重新加载。'));
      }
    });
  };

  const runLifecycle = (pluginId: string, action: InstallAction, expectedRevision: number, version?: string): Promise<void> => {
    const label = `${action}:${pluginId}:${version ?? ''}`;
    return perform(label, async signal => {
      const receipt = await pluginInstallAction(pluginId, action, {
        expected_revision: expectedRevision,
        ...(version ? { version } : {}),
      }, signal);
      if (signal.aborted) return;
      recordReceipt(receipt);
      if (action === 'uninstall' && preview?.preview.plugin_id === pluginId) setPreview(null);
      setNotice(t('已更新插件状态。'));
      try {
        await reloadAfter(signal, [receipt]);
      } catch {
        // The lifecycle action already succeeded server-side; report the
        // stale list explicitly instead of a generic "operation failed".
        if (!signal.aborted) setError(t('插件操作已完成，但列表刷新失败，请重新加载。'));
      }
    });
  };

  const confirmDisable = (install: PluginInstall): void => {
    const pluginId = install.plugin_id;
    const expectedRevision = install.revision;
    setConfirm({
      title: t('停用插件'),
      message: (
        <>
          <p>{t('将停用该插件；不影响原生请求和其他插件。请先核对受影响账号与路由：')}</p>
          <strong>{pluginId}</strong>
          <InstallImpactNotice pluginIds={[pluginId]} />
        </>
      ),
      confirmText: t('确认停用'),
      onConfirm: () => runLifecycle(pluginId, 'disable', expectedRevision),
    });
  };

  const confirmUninstall = (install: PluginInstall): void => {
    const pluginId = install.plugin_id;
    const expectedRevision = install.revision;
    setConfirm({
      title: t('卸载插件'),
      message: (
        <>
          <p>{t('将卸载该插件并清除其已批准版本；不影响原生请求和其他插件。')}</p>
          <strong>{pluginId}</strong>
          <InstallImpactNotice pluginIds={[pluginId]} />
        </>
      ),
      confirmText: t('确认卸载'),
      danger: true,
      onConfirm: () => runLifecycle(pluginId, 'uninstall', expectedRevision),
    });
  };

  const confirmRollback = (install: PluginInstall, version: string): void => {
    const pluginId = install.plugin_id;
    const expectedRevision = install.revision;
    setConfirm({
      title: t('回滚到此版本'),
      message: (
        <>
          <p>{t('将把 {{plugin}} 的活动版本回滚到 {{version}}。', { plugin: pluginId, version })}</p>
        </>
      ),
      confirmText: t('确认回滚'),
      onConfirm: () => runLifecycle(pluginId, 'rollback', expectedRevision, version),
    });
  };

  const batchActionLabel = (action: BatchAction): string => {
    switch (action) {
      case 'enable': return t('启用');
      case 'disable': return t('停用');
      case 'uninstall': return t('卸载');
      default: return t('回滚');
    }
  };

  const batchTitle = (action: BatchAction): string => {
    switch (action) {
      case 'enable': return t('批量启用插件');
      case 'disable': return t('批量停用插件');
      case 'uninstall': return t('批量卸载插件');
      default: return t('批量回滚插件');
    }
  };

  const batchButtonLabel = (action: BatchAction): string => {
    switch (action) {
      case 'enable': return t('批量启用');
      case 'disable': return t('批量停用');
      case 'uninstall': return t('批量卸载');
      default: return t('批量回滚');
    }
  };

  const batchConfirmText = (action: BatchAction): string => {
    switch (action) {
      case 'enable': return t('确认批量启用');
      case 'disable': return t('确认批量停用');
      case 'uninstall': return t('确认批量卸载');
      default: return t('确认批量回滚');
    }
  };

  const batchFailureReason = (status?: number): string => {
    switch (status) {
      case 403: return t('权限不足');
      case 409: return t('修订号冲突');
      case 404: return t('未找到插件记录');
      default: return t('操作失败');
    }
  };

  const batchPlans = useMemo(() => ({
    enable: buildBatchPlan(installs, selectedInstalls, 'enable'),
    disable: buildBatchPlan(installs, selectedInstalls, 'disable'),
    uninstall: buildBatchPlan(installs, selectedInstalls, 'uninstall'),
    rollback: buildBatchPlan(installs, selectedInstalls, 'rollback'),
  }), [installs, selectedInstalls]);

  const requestBatch = (action: BatchAction): void => {
    const plan = batchPlans[action];
    if (!plan.length) {
      setError(t('没有可执行的插件操作。'));
      return;
    }
    setConfirm({
      title: batchTitle(action),
      message: (
        <>
          <p>{t('将按以下顺序逐个执行 {{count}} 个插件操作：', { count: plan.length })}</p>
          <ol>
            {plan.map((item, index) => (
              <li key={`${item.pluginId}:${item.version ?? ''}`}>
                {`${index + 1}. `}
                <strong>{item.pluginId}</strong> · {batchActionLabel(item.action)}{item.version ? ` · ${item.version}` : ''}
              </li>
            ))}
          </ol>
          {action === 'uninstall' && <p>{t('卸载将清除已批准版本；不影响原生请求和其他插件。')}</p>}
          {action === 'rollback' && <p>{t('回滚会切换到最近激活的其他已安装版本。')}</p>}
          {(action === 'disable' || action === 'uninstall') && (
            <InstallImpactNotice pluginIds={plan.map(item => item.pluginId)} />
          )}
        </>
      ),
      confirmText: batchConfirmText(action),
      danger: action === 'uninstall',
      onConfirm: () => runBatch(action, plan),
    });
  };

  const runBatch = (action: BatchAction, plan: BatchPlanItem[]): Promise<void> => {
    if (inFlight.current) return Promise.resolve();
    const controller = new AbortController();
    inFlight.current = controller;
    setBusy(`batch:${action}`);
    setError('');
    setNotice('');
    setBatchReport(null);
    return (async () => {
      const results: BatchResultItem[] = [];
      const receipts: PluginInstall[] = [];
      try {
        for (const item of plan) {
          if (controller.signal.aborted) break;
          try {
            const receipt = await pluginInstallAction(item.pluginId, action, {
              expected_revision: item.expectedRevision,
              ...(item.version ? { version: item.version } : {}),
            }, controller.signal);
            if (controller.signal.aborted) break;
            recordReceipt(receipt);
            receipts.push(receipt);
            results.push({ pluginId: item.pluginId, version: item.version, ok: true });
          } catch (failure) {
            if (controller.signal.aborted) break;
            results.push({ pluginId: item.pluginId, version: item.version, ok: false, status: statusOf(failure) });
          }
        }
        if (controller.signal.aborted) return;
        const failed = results.filter(item => !item.ok).length;
        setBatchReport({ action, results });
        setSelectedInstalls([]);
        setNotice(t('已批量完成 {{count}} 个插件操作：成功 {{ok}} 个，失败 {{failed}} 个。', {
          count: results.length, ok: results.length - failed, failed,
        }));
        if (failed > 0) setError(t('部分插件操作失败，请查看批量操作结果。'));
        if (action === 'uninstall' && preview && results.some(item => item.ok && item.pluginId === preview.preview.plugin_id)) {
          setPreview(null);
        }
        try {
          await reloadAfter(controller.signal, receipts);
        } catch {
          if (!controller.signal.aborted) setError(t('插件操作已完成，但列表刷新失败，请重新加载。'));
        }
      } finally {
        if (inFlight.current === controller) {
          inFlight.current = null;
          setBusy('');
        }
      }
    })();
  };

  const inventory = section === 'installed' || section === 'updatable';
  const categoryLabel = initialGroup === 'scheduled_task' ? t('定时任务插件')
    : initialGroup === 'local_collector' ? t('用量采集插件') : undefined;
  const galleries = useMemo(() => ({
    providers: pluginGalleryRows(sources, installs, magpieContract, 'all', magpieCatalog ?? undefined, i18n?.language),
    scheduled: pluginGalleryRows(sources, installs, undefined, 'scheduled_task'),
    collectors: pluginGalleryRows(sources, installs, undefined, 'local_collector'),
  }), [sources, installs, magpieContract, magpieCatalog, i18n?.language]);
  const installed = useMemo(() => installs.filter(item => item.state !== 'uninstalled' &&
    Object.values(item.versions).some(version => version.installed)), [installs]);
  const updates = useMemo(() => [...galleries.providers, ...galleries.scheduled, ...galleries.collectors]
    .filter(row => row.updatable && row.installed), [galleries]);
  const scriptSources = useMemo(() => {
    if (!magpieContract || (section !== 'installed' && section !== 'error' && section !== 'updatable')) return [];
    const available = new Set(section === 'updatable' ? updates.filter(row => row.ecosystem === 'magpie')
      .map(row => JSON.stringify([row.sourceId, row.entryId])) : []);
    return magpieContract.sources.map(source => ({
      ...source, packages: source.packages.filter(pkg => pkg.installation && (
        section === 'installed' || (section === 'error' && pkg.installation.runtime === 'failed') ||
        available.has(JSON.stringify([source.id, pkg.id]))
      )),
    })).filter(source => source.packages.length);
  }, [magpieContract, section, updates]);
  const scriptCount = scriptSources.reduce((sum, source) => sum + source.packages.length, 0);
  const galleryRows = inventory ? updates : initialGroup === 'scheduled_task' ? galleries.scheduled
    : initialGroup === 'local_collector' ? galleries.collectors : galleries.providers;
  const [galleryId, setGalleryId] = useState('');
  const [unresolvedDetail, setUnresolvedDetail] = useState(false);
  const attemptedDetail = useRef('');
  const urlDetailKey = JSON.stringify([initialEcosystem, detailSource, detailEntry]);
  const previousUrlDetail = useRef({ key: urlDetailKey, linked: Boolean(detailSource || detailEntry) });
  useEffect(() => {
    if (detailLock === undefined || state !== 'ready' || initialGroup === 'scheduled_task') return;
    const target = resolvePluginDetailTarget(detailLock, sources);
    if (!target) { setUnresolvedDetail(true); return; }
    if (onResolvedDetail) onResolvedDetail(target);
    else setGalleryId(JSON.stringify([target.ecosystem, target.source, target.entry]));
  }, [detailLock, state, initialGroup, sources, onResolvedDetail]);

  useEffect(() => {
    if (previousUrlDetail.current.key !== urlDetailKey) {
      const previousLinked = previousUrlDetail.current.linked;
      const linked = Boolean(detailSource || detailEntry);
      previousUrlDetail.current = { key: urlDetailKey, linked };
      attemptedDetail.current = '';
      // History changes bypass the gallery's click handler. An old card may
      // stay open only if its source is still in scope and neither URL pinned a detail.
      setGalleryId(oldId => {
        if (linked || previousLinked) return '';
        if (initialEcosystem === 'all') return oldId;
        return galleryRows.some(row => row.id === oldId && row.ecosystem === initialEcosystem) ? oldId : '';
      });
      setUnresolvedDetail(false);
      setPreview(null);
      setAckUnsigned(false);
      setConfirmPermission(false);
    }
    if (!detailSource || !detailEntry || state !== 'ready') return;
    if (attemptedDetail.current === urlDetailKey) return;
    // A link may omit the ecosystem parameter; then the source/entry pair must
    // still identify exactly one row in the combined gallery.
    const matches = galleryRows.filter(row => (initialEcosystem === 'all' || row.ecosystem === initialEcosystem)
      && row.sourceId === detailSource && row.entryId === detailEntry);
    // A real Magpie adapter can attach after the native directory finishes.
    if (initialEcosystem === 'magpie' && !magpieContract && magpieState.resource.kind === 'loading') {
      setUnresolvedDetail(true);
      return;
    }
    attemptedDetail.current = urlDetailKey;
    setUnresolvedDetail(matches.length !== 1);
    setGalleryId(matches.length === 1 ? matches[0].id : '');
  }, [state, detailSource, detailEntry, initialEcosystem, initialGroup, galleryRows, magpieContract, urlDetailKey, magpieState.resource.kind]);
  const galleryTarget = galleryId ? galleryRows.find(row => row.id === galleryId) : undefined;
  const nativeTarget = galleryTarget && galleryTarget.ecosystem !== 'magpie' ? galleryTarget : null;
  const magpieTarget = galleryTarget?.ecosystem === 'magpie' ? galleryTarget : null;
  const nativeSourceId = nativeTarget?.sourceId ?? selectedSourceId;
  const activeSource = sources.find(source => source.id === nativeSourceId) ?? sources[0];
  const magpieDetails = magpieTarget && magpieContract ? {
    ...magpieContract,
    sources: magpieContract.sources.filter(source => source.id === magpieTarget.sourceId),
  } : undefined;
  const dismissGalleryDetail = () => { setGalleryId(''); setPreview(null); setAckUnsigned(false); setConfirmPermission(false); };
  const closeGalleryDetail = () => {
    if (pending) return;
    dismissGalleryDetail();
    if (galleryTarget && detailSource && detailEntry &&
        (initialEcosystem === 'all' || galleryTarget.ecosystem === initialEcosystem) &&
        galleryTarget.sourceId === detailSource && galleryTarget.entryId === detailEntry) {
      onDismissLinkedDetail?.(detailSource, detailEntry);
    }
  };
  const snapshot = activeSource?.snapshot ?? null;
  const catalogFilter = useMemo(() => catalogSearch && catalogSearch.source === activeSource?.id
    ? catalogSearch.filter : { ...DEFAULT_CATALOG_FILTER, group: initialGroup }, [catalogSearch, activeSource?.id, initialGroup]);
  const catalogEntries = useMemo(() => {
    if (!snapshot) return [];
    if (nativeTarget) return snapshot.entries.filter(entry => entry.id === nativeTarget.entryId);
    const searchVersions = !!catalogFilter.text.trim();
    if (!searchVersions && catalogFilter.group === 'all') return snapshot.entries;
    return snapshot.entries.filter(entry => matchesPluginCatalog(catalogFilter, entry.category, searchVersions ? [
      entry.id, entry.name ?? '', entry.category, ...entry.releases.map(release => release.version),
    ] : []));
  }, [snapshot, nativeTarget, catalogFilter]);
  const installQuery = installSearch.trim().toLowerCase();
  const installByPlugin = useMemo(() => new Map(installs.map(item => [item.plugin_id, item])), [installs]);
  const selectedInstall = nativeTarget ? installByPlugin.get(nativeTarget.entryId) : undefined;
  const modalInstall = selectedInstall && Object.values(selectedInstall.versions).every(
    version => version.source_id === nativeTarget?.sourceId) ? selectedInstall : undefined;
  // Keep the first matching catalog row for each exact source and plugin pair.
  const candidates = useMemo(() => {
    const index = new Map<string, typeof galleryRows[number]>();
    for (const row of galleryRows) {
      if (!row.updatable || row.ecosystem === 'magpie') continue;
      const key = JSON.stringify([row.entryId, row.sourceId]);
      if (!index.has(key)) index.set(key, row);
    }
    return index;
  }, [galleryRows]);
  const candidateFor = useCallback((item: PluginInstall) => item.update
    ? candidates.get(JSON.stringify([item.plugin_id, item.update.source_id])) : undefined, [candidates]);
  const records = useMemo(() => section === 'installed' ? installed : section === 'updatable'
    ? installed.filter(candidateFor) : installs, [section, installed, installs, candidateFor]);
  const visibleInstalls = useMemo(() => installQuery ? records.filter(install =>
    install.plugin_id.toLowerCase().includes(installQuery) || Object.values(install.versions).some(record =>
      record.version.toLowerCase().includes(installQuery) || record.source_id.toLowerCase().includes(installQuery)))
    : records, [records, installQuery]);
  const actionableVisible = useMemo(() => visibleInstalls.filter(install => install.state !== 'uninstalled'), [visibleInstalls]);
  const selectedIds = useMemo(() => new Set(selectedInstalls), [selectedInstalls]);
  const selectedVisibleCount = actionableVisible.filter(install => selectedIds.has(install.plugin_id)).length;
  const allVisibleSelected = actionableVisible.length > 0 && selectedVisibleCount === actionableVisible.length;
  const toggleInstallSelection = (pluginId: string): void => {
    setSelectedInstalls(previous => previous.includes(pluginId)
      ? previous.filter(id => id !== pluginId)
      : [...previous, pluginId]);
  };
  const toggleSelectAllVisible = (): void => {
    const visibleIds = actionableVisible.map(install => install.plugin_id);
    setSelectedInstalls(previous => {
      if (allVisibleSelected) {
        const visible = new Set(visibleIds);
        return previous.filter(id => !visible.has(id));
      }
      return [...new Set([...previous, ...visibleIds])];
    });
  };

  const pending = !!busy;

  useEffect(() => {
    setSelectedInstalls(previous => {
      const next = previous.filter(id => installByPlugin.has(id) && installByPlugin.get(id)?.state !== 'uninstalled');
      return next.length === previous.length ? previous : next;
    });
  }, [installByPlugin]);

  const stateLabel = (stateValue: PluginInstall['state']): string => {
    switch (stateValue) {
      case 'enabled': return t('配置已启用');
      case 'approved': return t('已批准');
      case 'disabled': return t('已禁用');
      default: return t('已卸载');
    }
  };

  const versionRow = (install: PluginInstall, record: VersionRecord): JSX.Element => {
    const canEnable = (install.state === 'approved' && install.active_version === null)
      || (install.state === 'disabled' && install.active_version === record.version);
    const canUpgrade = (install.state === 'enabled' || install.state === 'disabled')
      && install.active_version !== record.version && !record.installed;
    const canRollback = (install.state === 'enabled' || install.state === 'disabled')
      && install.active_version !== record.version && record.installed;
    return (
      <div key={record.version} className="plugin-center-row">
        <div className="plugin-center-row-main">
          <code>{record.version}</code>{' '}<Badge tone="neutral">{record.installed ? t('已安装') : t('未安装')}</Badge>
          <br /><span className="form-hint">
            {t('插件源')}: <code>{record.source_id}</code> · {t('签名状态')}: <code>{record.signature_state}</code> · <code>{record.permissions_digest.slice(0, 16)}…</code>
          </span>
          <details className="plugin-version-origin">
            <summary>{t('安装与批准详情')}</summary>
            <dl>
              <dt>{t('批准人')}</dt><dd>{record.approval.approved_by}</dd>
              <dt>{t('批准时间')}</dt><dd>{formatDateTime(record.approval.approved_at_utc_ms, i18n?.language)}</dd>
              <dt>{t('批准修订')}</dt><dd>{record.approval.revision}</dd>
              <dt>{t('权限变更已确认')}</dt><dd>{record.approval.permission_change_confirmed ? t('是') : t('否')}</dd>
              <dt>{t('签名详情')}</dt><dd><code>{record.signature_detail}</code></dd>
              <dt>{t('安装时间')}</dt><dd>{formatDateTime(record.installed_at_utc_ms, i18n?.language)}</dd>
              <dt>{t('最近激活')}</dt><dd>{formatDateTime(record.last_activated_at_utc_ms, i18n?.language)}</dd>
              <dt>{t('目录快照修订')}</dt><dd>{record.snapshot_revision}</dd>
              <dt>{t('目录摘要')}</dt><dd><code className="plugin-center-digest">{record.catalog_sha256}</code></dd>
            </dl>
          </details>
        </div>
        <div className="plugin-center-actions">
          {canEnable && (
            <Button size="sm" disabled={pending}
              loading={busy === `enable:${install.plugin_id}:${record.version}`}
              onClick={() => void runLifecycle(install.plugin_id, 'enable', install.revision, record.version)}>
              {t('启用此版本')}
            </Button>
          )}
          {canUpgrade && (
            <Button size="sm" disabled={pending}
              loading={busy === `upgrade:${install.plugin_id}:${record.version}`}
              onClick={() => void runLifecycle(install.plugin_id, 'upgrade', install.revision, record.version)}>
              {t('升级到此版本')}
            </Button>
          )}
          {canRollback && (
            <Button size="sm" variant="outline" disabled={pending}
              loading={busy === `rollback:${install.plugin_id}:${record.version}`}
              onClick={() => confirmRollback(install, record.version)}>
              {t('回滚到此版本')}
            </Button>
          )}
        </div>
      </div>
    );
  };

  const catalogPanel = <>
            {activeSource && (
              <section className="plugin-center-section" aria-labelledby={`${prefix}-catalog`}>
                <h4 id={`${prefix}-catalog`}>{t('目录条目')} · {activeSource.id}</h4>
                {!snapshot ? <p>{t('尚无目录快照，请先刷新目录。')}</p> : snapshot.upstream_discovery !== undefined
                  ? <PluginSourceDiscovery key={JSON.stringify([activeSource.id,activeSource.revision,snapshot.revision,snapshot.catalog_sha256])} value={snapshot.upstream_discovery} snapshotRevision={snapshot.revision} source={pending?undefined:activeSource} initialGroup={initialGroup} entryId={nativeTarget?.entryId}
                    onVerify={(pluginId, version) => verifyRelease(activeSource, pluginId, version)} pending={pending} busyLabel={busy}/>
                  : (
                  <>
                    <p className="form-hint">
                      {t('目录快照 {{revision}} · {{count}} 项 · 只按明确选择的版本校验，不自动挑选版本。', {
                        revision: snapshot.revision, count: snapshot.entries.length,
                      })}
                    </p>
                    {snapshot.omitted_entries > 0 && <p className="form-hint">{t('部分目录条目未通过校验，已省略。')}</p>}
                    {!nativeTarget && <PluginCatalogControls filter={catalogFilter} searchLabel={t('搜索目录插件或版本')}
                      onChange={filter => setCatalogSearch({ source: activeSource.id, filter })} />}
                    {snapshot.entries.length === 0 ? <p>{t('暂无目录条目。')}</p> : !catalogEntries.length
                      ? <p role="status">{t('没有匹配的目录插件。')}</p> : (
                      <div className="plugin-center-entries">
                        {catalogEntries.map(entry => (
                          <details key={entry.id} className="plugin-center-entry" open={nativeTarget ? true : undefined}>
                            <summary>
                              <span className="plugin-center-entry-id">
                                <PluginIcon pluginId={entry.id} label={entry.name} family={entry.category} size={20} />{' '}
                                <strong>{entry.id}</strong>
                                {entry.name && entry.name !== entry.id && <span className="plugin-center-entry-name"> · {entry.name}</span>}
                              </span>
                              <span className="plugin-center-entry-tags">
                                <PluginCatalogCategory category={entry.category} />
                                {!entry.enabled && <Badge tone="warning">{t('已禁用')}</Badge>}
                                <span className="plugin-center-entry-count">{t('{{n}} 个版本', { n: entry.releases.length })}</span>
                              </span>
                            </summary>
                            {!supportsCatalogCategory(entry.category) && <p className="form-hint">{t('此插件类别仅供查看，当前不能校验或安装。')}</p>}
                            {entry.omitted_releases > 0 && <p className="form-hint">{t('部分版本声明未通过目录校验，已省略。')}</p>}
                            {entry.releases.length === 0 ? <p>{t('没有可校验的版本声明。')}</p> : (
                              <ul className="plugin-center-list">
                                {entry.releases.map(release => {
                                  const install = installByPlugin.get(entry.id);
                                  const record = install?.versions[release.version];
                                  const matches = record?.version === release.version && record.source_id === activeSource.id
                                    && record.archive_sha256 === release.sha256 && record.archive_bytes === release.size;
                                  return (
                                  <li key={release.version} className="plugin-center-row">
                                    <div className="plugin-center-row-main">
                                      <code>{release.version}</code>
                                      {release.prerelease && <> <Badge tone="neutral">{t('预发布')}</Badge></>}
                                      {!release.enabled && <> <Badge tone="warning">{t('已禁用')}</Badge></>}
                                      <details className="plugin-version-origin">
                                        <summary>{t('版本详情')}</summary>
                                        <dl>
                                          <dt>{t('来源')}</dt><dd>{activeSource.id}</dd>
                                          <dt>{t('目标')}</dt><dd>{release.target}</dd>
                                          <dt>SHA-256 · {release.size} B</dt><dd><code style={{ overflowWrap: 'anywhere' }}>{release.sha256}</code></dd>
                                          <dt>{t('版本记录')}</dt><dd>{!matches ? t('没有与此来源和归档匹配的记录')
                                            : install?.state === 'uninstalled' ? t('已卸载')
                                            : !record.installed ? t('已批准，未安装')
                                            : install?.state === 'enabled' && install.active_version === release.version
                                              ? t('已安装，配置已启用') : t('已安装，配置未启用')}</dd>
                                        </dl>
                                        <p className="form-hint">{t('目录和安装记录不能证明插件正在运行。')}</p>
                                      </details>
                                    </div>
                                    <div className="plugin-center-actions">
                                      <Button variant="outline" size="sm"
                                        loading={busy === `verify:${entry.id}:${release.version}`}
                                        disabled={pending || !supportsCatalogCategory(entry.category) || !entry.enabled || !release.enabled}
                                        onClick={() => verifyRelease(activeSource, entry.id, release.version)}>
                                        {t('校验版本')}
                                      </Button>
                                    </div>
                                  </li>
                                  );
                                })}
                              </ul>
                            )}
                          </details>
                        ))}
                      </div>
                    )}
                  </>
                )}
              </section>
            )}

            {activePreview && (
              <section className="plugin-center-preview" aria-label={t('校验结果')}>
                <h4>{t('校验结果')} · <code>{activePreview.plugin_id}</code> <code>{activePreview.version}</code></h4>
                <div className="plugin-center-badges">
                  {activePreview.verification_state === 'verified' && <Badge tone="success">{t('签名已验证')}</Badge>}
                  {activePreview.verification_state === 'unsigned' && <Badge tone="warning">{t('未签名（需显式确认）')}</Badge>}
                  {activePreview.verification_state === 'signature_invalid' && <Badge tone="danger">{t('签名无效')}</Badge>}
                  {activePreview.verification_state === 'digest_mismatch' && <Badge tone="danger">{t('摘要不符')}</Badge>}
                  {activePreview.verification_state === 'layout_rejected' && <Badge tone="danger">{t('包布局未通过')}</Badge>}
                  {activePreview.digest_state === 'matched' && <Badge tone="neutral">{t('摘要匹配')}</Badge>}
                  {activePreview.digest_state === 'mismatch' && <Badge tone="danger">{t('摘要不符')}</Badge>}
                  {activePreview.module_digest_state === 'matched_catalog' && <Badge tone="success">{t('模块摘要匹配目录')}</Badge>}
                  {activePreview.module_digest_state === 'computed_binding' && <Badge tone="neutral">{t('模块摘要从包计算并绑定')}</Badge>}
                  {activePreview.module_digest_state === 'mismatch' && <Badge tone="danger">{t('模块摘要不符')}</Badge>}
                </div>
                <dl className="plugin-center-meta">
                  <dt>{t('包摘要')}</dt>
                  <dd><code>{activePreview.archive_sha256 ?? activePreview.declared_sha256}</code></dd>
                  <dt>{t('模块摘要')}</dt>
                  <dd><code>{activePreview.module_sha256 ?? '—'}</code></dd>
                  <dt>{t('签名状态')}</dt>
                  <dd><code>{activePreview.signature_state}</code> · <code>{activePreview.signature_detail}</code></dd>
                </dl>
                {activePreview.layout_findings.length > 0 && (
                  <>
                    <p className="form-hint">{t('诊断代码')}</p>
                    <ul className="plugin-center-list">
                      {activePreview.layout_findings.map(finding => <li key={finding}><code>{finding}</code></li>)}
                    </ul>
                  </>
                )}
                <h5>{t('权限声明')}</h5>
                {activePreview.permissions ? (
                  <ul className="plugin-center-list">
                    {[
                      ...activePreview.permissions.requires,
                      ...activePreview.permissions.origins,
                      ...activePreview.permissions.helpers,
                      ...activePreview.permissions.domains,
                    ].map((item, index) => <li key={`${index}:${item}`}><code>{item}</code></li>)}
                    {Object.entries(activePreview.permissions.roots).map(([key, count]) => (
                      <li key={key}><code>{key}</code>: {count}</li>
                    ))}
                    <li>{activePreview.permissions.notify ? t('声明通知') : t('未声明通知')}</li>
                    <li>{activePreview.permissions.captcha ? t('声明人机验证') : t('未声明人机验证')}</li>
                  </ul>
                ) : <p>{t('无权限声明')}</p>}
                {activePreview.feed_candidate && (
                  <p className="form-hint">{t('此预览基于 A2A 目录声明的包摘要；未验证发布者签名，批准前请核对权限与来源。')}</p>
                )}
                <p className="form-hint">{t('仅预览：未批准安装，也未启用。')}</p>
                {!previewInstallable && <p role="alert" className="plugin-center-alert">{t('未通过校验：不能批准安装。')}</p>}
                {needsUnsignedAck && previewInstallable && (
                  <label className="plugin-center-check">
                    <input type="checkbox" checked={ackUnsigned} disabled={pending}
                      onChange={event => setAckUnsigned(event.currentTarget.checked)} />
                    {t('我确认安装未签名的插件包')}
                  </label>
                )}
                {permissionFrom !== null && previewInstallable && (
                  <label className="plugin-center-check">
                    <input type="checkbox" checked={confirmPermission} disabled={pending}
                      onChange={event => setConfirmPermission(event.currentTarget.checked)} />
                    {t('权限较此版本发生变化，需要重新批准：{{version}}', { version: permissionFrom })}
                  </label>
                )}
                <Button size="sm" loading={busy === 'approve'} disabled={approveDisabled} onClick={approve}>
                  {t('批准安装此版本')}
                </Button>
              </section>
            )}

  </>;

  return (
    <section className="card plugin-center" aria-labelledby={`${prefix}-title`}>
      <div className="card-header"><h3 id={`${prefix}-title`}>{t('插件安装与源')}</h3></div>
      <div className={section ? 'card-body plugin-rail-layout' : 'card-body'}>
        {section && <PluginRail active={section} busy={pending} counts={state === 'ready' ? {
          installed: installed.length + (section === 'installed' ? scriptCount : galleries.providers.filter(row => row.ecosystem === 'magpie' && row.installed).length), updatable: updates.length, providers: galleries.providers.length,
          scheduled: galleries.scheduled.length, collectors: galleries.collectors.length, sources: sources.length,
        } : undefined} />}
        <div>
        {magpieContract && scriptCount > 0 && <MagpieInventory contract={{ ...magpieContract, sources: scriptSources }} />}
        {section === 'error' ? (state === 'ready' && <StartupInventory installs={installs} />) : <>
        {section === 'collectors' && <p className="form-hint">{t('采集器运行受已批准的 wasm.json 声明目录限制，不会访问未授权路径。')}</p>}
        {section === 'updatable' && <p className="form-hint">{t('仅显示当前目录中身份与摘要匹配的更新。请核对权限后再批准，不会自动安装。')}</p>}
        <p className="form-hint">
          {t('管理员配置 HTTPS 插件源、目录快照、包校验预览与安装生命周期。校验只是预览，批准安装与启用分开；不改变原生请求。')}
        </p>
        {state === 'closed' && <a href="/plugin-compatibility?ecosystem=magpie">{t('查看喜鹊插件证据')}</a>}
        {state !== 'closed' && !inventory && section !== 'sources' && (
          <>
            <PluginProviderGallery categoryLabel={categoryLabel} rows={galleryRows} ecosystem={ecosystem} searchSeed={unresolvedDetail ? detailEntry : undefined}
              hasMagpieCapability={!categoryLabel && (
                !!magpieContract
                || (!!magpieCatalog && (magpieCatalog.entries.length > 0 || magpieCatalog.counts.total > 0))
              )}
              hasCustomSources={sources.some(source => !source.snapshot?.upstream_discovery)}
              onEcosystemChange={next => { if (pending) return; setEcosystem(next); setUnresolvedDetail(false); dismissGalleryDetail(); onEcosystemChange?.(next); }}
              onManageCustomSources={() => { const heading = document.getElementById(`${prefix}-sources`); heading?.focus(); heading?.scrollIntoView({ block: 'start' }); }}
              onSelect={row => { if (pending) return; setUnresolvedDetail(false); setPreview(null); setGalleryId(row.id); }}
              ecosystemCounts={magpieCatalog ? { magpie: magpieCatalog.counts.total } : undefined}
              tierCountsByScope={magpieCatalog ? {
                magpie: {
                  official: magpieCatalog.counts.official,
                  recommended: magpieCatalog.counts.recommended,
                  community: magpieCatalog.counts.community,
                },
              } : undefined} />
            {magpieState.resource.kind === 'unavailable' && (
              <p role="status">{t('喜鹊插件目录暂不可用（503）。')}</p>
            )}
            {magpieState.resource.kind === 'error' && (
              <p role="status">
                {magpieState.resource.status
                  ? t('喜鹊插件目录读取失败（HTTP {{status}}）。', { status: magpieState.resource.status })
                  : t('喜鹊插件目录读取失败。')}
              </p>
            )}
            {magpieCatalog?.refreshing && <p role="status">{t('正在拉取喜鹊目录…')}</p>}
            {magpieCatalog && !magpieCatalog.refreshing && magpieCatalog.entries.length === 0 && (
              <p role="status">{t('喜鹊插件目录当前为空。')}</p>
            )}
            {unresolvedDetail && <p role="status">{t('未找到可唯一确认的插件详情。')}</p>}
            {ecosystem === 'magpie' && !magpieContract && (
              <a href="/plugin-compatibility?ecosystem=magpie">{t('查看喜鹊插件证据')}</a>
            )}
          </>
        )}
        {state === 'closed' && (
          <>
            <p className="form-hint">{t('插件中心默认收起；打开后才会读取插件源、校验预览与安装状态。')}</p>
            <Button variant="outline" size="sm" disabled={pending} onClick={openPanel}>{t('打开插件中心')}</Button>
          </>
        )}
        {ecosystem !== 'magpie' && state === 'loading' && <p role="status">{t('正在加载插件中心…')}</p>}
        {ecosystem !== 'magpie' && state === 'disabled' && (
          <>
            <p>{t('插件后端暂不可用，请稍后重试或联系管理员。')}</p>
            <Button variant="outline" size="sm" disabled={pending} onClick={openPanel}>{t('重新加载')}</Button>
          </>
        )}
        {ecosystem !== 'magpie' && state === 'error' && (
          <>
            <p role="alert">{t('无法读取插件中心。')}</p>
            <Button variant="outline" size="sm" disabled={pending} onClick={openPanel}>{t('重新加载')}</Button>
          </>
        )}
        {ecosystem !== 'magpie' && state === 'ready' && (
          <>
            <div role="status" aria-live="polite" className="form-hint">{notice}</div>
            {error && <p role="alert" className="plugin-center-alert">{error}</p>}
            {section === 'sources' && <details className="plugin-center-section">
              <summary>{t('本地文件检查（不会安装）')}</summary>
              <PluginPreviewPanel />
            </details>}
            {section === 'updatable' && <div className="plugin-center-actions">
              <a href={MAINTENANCE_SETTINGS_PATH}>{t('前往自动维护检查目录')}</a>
              <Button variant="outline" size="sm" disabled={pending} onClick={reloadSourceList}>{t('重新加载')}</Button>
            </div>}
            {!inventory && <>
            <section className="plugin-center-section" aria-labelledby={`${prefix}-sources`}>
              <div className="plugin-center-heading">
                <h4 id={`${prefix}-sources`} tabIndex={-1}>{t('插件源')}</h4>
                <div className="plugin-center-actions">
                  <Button variant="outline" size="sm" disabled={pending} loading={busy === 'reload-source-list'}
                    onClick={reloadSourceList}>{t('重新加载')}</Button>
                  <Button variant="outline" size="sm" disabled={pending} onClick={resetSourceForm}>{t('新建源')}</Button>
                </div>
              </div>
              <form className="plugin-center-form" onSubmit={saveSource}>
                <div className="form-group">
                  <label htmlFor={`${prefix}-source-id`}>{t('插件源标识')}</label>
                  <input id={`${prefix}-source-id`} type="text" value={form.id} disabled={pending || form.expected_revision > 0}
                    autoComplete="off" spellCheck={false}
                    onChange={event => setForm({ ...form, id: event.currentTarget.value })} />
                </div>
                <div className="form-group">
                  <label htmlFor={`${prefix}-source-url`}>{t('HTTPS 目录地址')}</label>
                  <input id={`${prefix}-source-url`} type="url" value={form.url} disabled={pending}
                    autoComplete="off" spellCheck={false} placeholder="https://plugins.example.com/catalog.json"
                    onChange={event => setForm({ ...form, url: event.currentTarget.value })} />
                </div>
                <div className="form-group">
                  <label htmlFor={`${prefix}-source-format`}>{t('签名格式')}</label>
                  <select id={`${prefix}-source-format`} value={form.format} disabled={pending || form.expected_revision > 0}
                    onChange={event => {
                      const value = event.currentTarget.value;
                      setForm({ ...form, format: SOURCE_SIGNATURE_FORMATS.includes(value as SourceSignatureFormat)
                        ? value as SourceSignatureFormat : 'detached_zip_sha256' });
                    }}>
                    <option value="detached_zip_sha256">{t('分离式 ZIP 摘要签名（默认）')}</option>
                    <option value="a2a_task_v1">{t('A2A 任务发布者签名（a2a_task_v1）')}</option>
                  </select>
                  {form.expected_revision > 0
                    ? <span className="form-hint">{t('签名格式创建后不可更改。')}</span>
                    : form.format === 'a2a_task_v1' && <span className="form-hint">{t('a2a_task_v1 需要至少一个可信公钥，且创建后不可更改。')}</span>}
                </div>
                <div className="form-group">
                  <label htmlFor={`${prefix}-source-keys`}>{t('可信公钥（每行 key_id=公钥，十六进制或 Base64）')}</label>
                  <textarea id={`${prefix}-source-keys`} value={form.keys} disabled={pending} rows={2}
                    autoComplete="off" spellCheck={false}
                    onChange={event => setForm({ ...form, keys: event.currentTarget.value })} />
                </div>
                <Button type="submit" size="sm" loading={busy === 'source'} disabled={pending}>
                  {t('保存插件源')}
                </Button>
              </form>
              <p className="form-hint">{t('来源配置仅表示目录声明；不授予安装或运行权限。')}</p>
              {sources.length === 0 ? <p>{t('没有已配置的插件源。请先添加 HTTPS 插件源。')}</p> : (
                <ul className="plugin-center-list">
                  {sources.map(source => (
                    <li key={source.id} className="plugin-center-row">
                      <div className="plugin-center-row-main">
                        <strong>{source.id}</strong> <span className="form-hint">{t('修订 {{revision}}', { revision: source.revision })}</span>
                        <br /><code>{source.url}</code>
                        <br /><span className="form-hint">
                          {source.snapshot?.upstream_discovery !== undefined
                            ? t('目录发现 · {{entries}} 项', { entries: discoverySummary(source.snapshot.upstream_discovery) ?? '—' })
                            : source.snapshot
                              ? t('目录修订 {{revision}} · 条目 {{count}}', { revision: source.snapshot.revision, count: source.snapshot.entries.length })
                              : t('尚无目录快照')}
                        </span>
                        {source.snapshot && <><br /><code className="plugin-center-digest">{source.snapshot.catalog_sha256}</code></>}
                      </div>
                      <div className="plugin-center-actions">
                        <Button variant="outline" size="sm" disabled={pending} onClick={() => editSource(source)}>{t('编辑')}</Button>
                        <Button variant="outline" size="sm" disabled={pending} loading={busy === `refresh:${source.id}`}
                          onClick={() => refreshSource(source)}>{t('刷新目录')}</Button>
                        <Button variant={activeSource?.id === source.id ? 'primary' : 'outline'} size="sm" disabled={pending}
                          onClick={() => { setSelectedSourceId(source.id); setPreview(null); }}>{t('查看目录')}</Button>
                        <Button variant="outline" size="sm" disabled={pending} loading={busy === `remove:${source.id}`}
                          onClick={() => confirmSourceRemoval(source)}>{t('移除插件源')}</Button>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            {!galleryTarget && catalogPanel}
            </>}
            {section === 'updatable' && !updates.length && <p role="status">{t('暂无已核验的更新。')}</p>}

            <section className="plugin-center-section" aria-labelledby={`${prefix}-installs`}>
              <h4 id={`${prefix}-installs`}>{t('已安装插件与版本')}</h4>
              <p className="form-hint">{t('此处显示安装配置，不代表此版本已通过运行验收或可参与路由。')}</p>
              {records.length > 0 && <PluginSearch label={t('搜索安装记录（插件、版本或来源）')}
                value={installSearch} onChange={setInstallSearch} />}
              {records.length === 0 && inventory ? (section === 'installed' && !scriptCount ? <p>{t('没有匹配的安装记录。')}</p> : null) : installs.length === 0 ? <p>{t('尚未批准任何插件版本。')}</p> : !visibleInstalls.length
                ? <p role="status">{t('没有匹配的安装记录。')}</p> : (
                <>
                  {actionableVisible.length > 0 && (
                    <div className="plugin-center-batch" role="region" aria-label={t('批量管理')}>
                      <label className="plugin-center-batch-select">
                        <input type="checkbox" aria-label={t('全选当前结果')}
                          checked={allVisibleSelected}
                          ref={element => { if (element) element.indeterminate = selectedVisibleCount > 0 && !allVisibleSelected }}
                          disabled={pending}
                          onChange={toggleSelectAllVisible} />
                        {t('全选当前结果')}
                      </label>
                      <span role="status">{t('已选 {{count}} 个插件', { count: selectedInstalls.length })}</span>
                      <div className="plugin-center-actions">
                        {(['enable', 'disable', 'uninstall', 'rollback'] as const).map(action => {
                          const targets = batchPlans[action];
                          return (
                            <Button key={action} size="sm"
                              variant={action === 'uninstall' ? 'danger' : 'outline'}
                              disabled={pending || !targets.length}
                              onClick={() => requestBatch(action)}>
                              {batchButtonLabel(action)}
                            </Button>
                          );
                        })}
                      </div>
                    </div>
                  )}
                  {batchReport && (
                    <div className="plugin-center-batch-report" role="status" aria-label={t('批量操作结果')}>
                      <strong>{t('批量操作结果')}</strong>
                      <ul className="plugin-center-list">
                        {batchReport.results.map((item, index) => (
                          <li key={`${item.pluginId}:${item.version ?? ''}:${index}`}>
                            <strong>{item.pluginId}</strong>{item.version ? ` · ${item.version}` : ''}：
                            {item.ok ? t('成功') : `${t('失败')}（${batchFailureReason(item.status)}）`}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                  <div className="plugin-center-installs">
                    {visibleInstalls.map(install => (
                      <article key={install.plugin_id} className="plugin-center-install">
                        <header className="plugin-center-heading">
                          <div>
                            {install.state !== 'uninstalled' && (
                              <label className="plugin-center-batch-select">
                                <input type="checkbox"
                                  aria-label={t('选择插件 {{plugin}}', { plugin: install.plugin_id })}
                                  checked={selectedIds.has(install.plugin_id)}
                                  disabled={pending}
                                  onChange={() => toggleInstallSelection(install.plugin_id)} />
                              </label>
                            )}{' '}
                            <PluginIcon pluginId={install.plugin_id} family={install.active_version ? install.versions[install.active_version]?.category : undefined} size={20} />{' '}
                            <strong>{install.plugin_id}</strong>{' '}
                            <Badge tone={install.state === 'enabled' ? 'info' : install.state === 'disabled' ? 'warning' : 'neutral'}>
                              {stateLabel(install.state)}
                            </Badge>
                            {install.state === 'enabled' && install.runtime_authorized === false && (
                              <> <Badge tone="warning">{t('运行器未就绪（不参与路由）')}</Badge></>
                            )}
                            <span className="form-hint"> · {t('修订 {{revision}}', { revision: install.revision })}</span>
                          </div>
                          <div className="plugin-center-actions">
                            {install.state === 'enabled' && (
                              <Button variant="outline" size="sm" disabled={pending}
                                loading={busy === `disable:${install.plugin_id}:`}
                                onClick={() => confirmDisable(install)}>
                                {t('禁用插件')}
                              </Button>
                            )}
                            {install.state !== 'uninstalled' && (
                              <Button variant="danger" size="sm" disabled={pending} onClick={() => confirmUninstall(install)}>
                                {t('卸载插件')}
                              </Button>
                            )}
                          </div>
                        </header>
                        <p>{install.active_version
                          ? t('当前启用版本：{{version}}', { version: install.active_version })
                          : t('未启用')}</p>
                        {install.update && candidateFor(install) && (
                          <div className="plugin-center-heading">
                            <span>{install.update.current_version} → {install.update.candidate_version} · {install.update.source_id}</span>
                            <Button size="sm" variant="outline" disabled={pending} onClick={() => {
                              const candidate = candidateFor(install);
                              if (candidate) { dismissGalleryDetail(); setGalleryId(candidate.id); }
                            }}>{t('查看候选版本')}</Button>
                          </div>
                        )}
                        {Object.values(install.versions).map(record => versionRow(install, record))}
                      </article>
                    ))}
                  </div>
                </>
              )}
            </section>

            <section className="plugin-center-section" aria-labelledby={`${prefix}-capacity`}>
              <div className="plugin-center-heading">
                <h4 id={`${prefix}-capacity`}>{t('运行容量')}</h4>
                <Button variant="outline" size="sm" aria-expanded={capacityOpen}
                  onClick={() => setCapacityOpen(open => !open)}>
                  {capacityOpen ? t('收起') : t('展开运行容量')}
                </Button>
              </div>
              {capacityOpen && <RuntimeCapacityPanel />}
            </section>

            <details className="plugin-center-section">
              <summary>{t('操作记录')}</summary>
              {events.length === 0 ? <p>{t('暂无操作记录。')}</p> : (
                <ol className="plugin-center-audit">
                  {events.map(event => (
                    <li key={event.seq}>
                      <code>{event.action}</code>
                      {event.plugin_id && <> · <strong>{event.plugin_id}</strong></>}
                      {event.version && <> · <code>{event.version}</code></>}
                      {event.revision !== undefined && <> · {t('修订 {{revision}}', { revision: event.revision })}</>}
                      <span className="form-hint"> · {event.actor_id}</span>
                    </li>
                  ))}
                </ol>
              )}
            </details>
          </>
        )}
        </>}
        </div>
      </div>
      <Modal open={!!galleryTarget} onClose={closeGalleryDetail} title={galleryTarget && <><PluginIcon pluginId={galleryTarget.iconPackageId ?? galleryTarget.entryId} providerIds={galleryTarget.providerIds} label={galleryTarget.name} family={galleryTarget.family} size={24} />{' '}{galleryTarget.name}</>} size="lg" disabledClose={pending}>
        {nativeTarget && <>
          <div role="status">{notice}</div>
          {error && <p role="alert">{error}</p>}
          {error && (
            <div className="plugin-center-actions">
              <Button variant="outline" size="sm" disabled={pending} loading={busy === 'reload-source-list'}
                onClick={reloadSourceList}>{t('重新加载')}</Button>
            </div>
          )}
          {activeSource && (
            <section className="plugin-center-section" aria-label={t('来源信息')}>
              <h4>{t('来源信息')}</h4>
              <dl className="plugin-center-meta">
                <dt>{t('插件源')}</dt><dd><code>{activeSource.id}</code></dd>
                <dt>{t('目录地址')}</dt><dd><code className="plugin-center-digest">{activeSource.url}</code></dd>
                <dt>{t('目录快照修订')}</dt><dd>{snapshot?.revision ?? '—'}</dd>
                <dt>{t('拉取时间')}</dt><dd>{snapshot ? formatDateTime(snapshot.fetched_at_utc_ms, i18n?.language) : '—'}</dd>
                <dt>{t('目录摘要')}</dt><dd><code className="plugin-center-digest">{snapshot?.catalog_sha256 ?? '—'}</code></dd>
                <dt>{t('可信公钥')}</dt>
                <dd>{activeSource.trusted_keys.length
                  ? activeSource.trusted_keys.map(key => key.key_id).join(', ')
                  : '—'}</dd>
                {activeSource.signature_format && <><dt>{t('签名格式')}</dt><dd><code>{activeSource.signature_format}</code></dd></>}
              </dl>
            </section>
          )}
          {catalogPanel}
          <section className="plugin-center-section" aria-label={t('已安装状态')}>
            <h4>{t('已安装状态')}</h4>
            {!modalInstall ? <p role="status">{t('尚未批准安装此插件。')}</p>
              : modalInstall.state === 'uninstalled' ? <p role="status">{t('此插件已卸载。')}</p>
                : <>
                  <div className="plugin-center-heading">
                    <div>
                      <Badge tone={modalInstall.state === 'enabled' ? 'info' : modalInstall.state === 'disabled' ? 'warning' : 'neutral'}>
                        {stateLabel(modalInstall.state)}
                      </Badge>
                      {modalInstall.state === 'enabled' && modalInstall.runtime_authorized === false && (
                        <> <Badge tone="warning">{t('运行器未就绪（不参与路由）')}</Badge></>
                      )}
                      <span className="form-hint"> · {t('修订 {{revision}}', { revision: modalInstall.revision })}</span>
                    </div>
                    <div className="plugin-center-actions">
                      {modalInstall.state === 'enabled' && (
                        <Button variant="outline" size="sm" disabled={pending}
                          loading={busy === `disable:${modalInstall.plugin_id}:`}
                          onClick={() => confirmDisable(modalInstall)}>
                          {t('禁用插件')}
                        </Button>
                      )}
                      <Button variant="danger" size="sm" disabled={pending}
                        onClick={() => confirmUninstall(modalInstall)}>
                        {t('卸载插件')}
                      </Button>
                    </div>
                  </div>
                  <p>{modalInstall.active_version
                    ? t('当前启用版本：{{version}}', { version: modalInstall.active_version })
                    : t('未启用')}</p>
                  {Object.values(modalInstall.versions).length === 0
                    ? <p role="status">{t('没有已批准版本。')}</p>
                    : Object.values(modalInstall.versions).map(record => versionRow(modalInstall, record))}
                </>}
          </section>
        </>}
        {galleryTarget?.magpie && magpieCatalog ? (
          <MagpieCatalogDetail
            entry={galleryTarget.magpie}
            catalog={magpieCatalog}
            refreshing={magpieState.refreshing}
            refreshError={magpieState.refreshError}
            onRefresh={magpieState.refresh}
          />
        ) : magpieTarget && <MagpieInventory contract={magpieDetails} entryId={magpieTarget.entryId} />}
      </Modal>
      <ConfirmDialog state={confirm} onClose={() => setConfirm(null)} />
    </section>
  );
}
