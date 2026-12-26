/**
 * 7 栏插件设置弹窗（对齐 A2A plugins-settings.tsx）：
 * 运行容量 / Bun 运行环境 / 检查计划 / 更新通道 / 自动更新插件 / 插件源 / 出网代理。
 */
import { useEffect, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { ExternalLink } from 'lucide-react';
import { Badge, Button, Modal } from '../../components/ui';
import RuntimeCapacityPanel from '../../components/plugins/RuntimeCapacityPanel';
import { useScriptRuntime } from '../../components/plugins/useMagpieCatalog';
import { api } from '../../api';
import { proxyPoolItems } from '../../api/endpoints/tickets';
import type { ProxyPoolItem } from '../../types';
import {
  refreshAllPluginSources,
  refreshPluginSource,
  removePluginSource,
  savePluginSource,
  SOURCE_SIGNATURE_FORMATS,
  type PluginInstall,
  type PluginSource,
  type SourceSignatureFormat,
} from '../../api/pluginCenter';
import {
  getPluginSettings,
  patchPluginSettings,
  patchPluginSourceMeta,
  type PluginSettings,
  type SourceMeta,
} from '../../api/pluginExtras';
import type { Resource } from './resourceTypes';
import { PLUGIN_PAGES } from '../../lib/plugin-routes';
import { snapshotEntries } from './mappers';

export type PluginSettingsPaneId = 'capacity' | 'bun' | 'check' | 'channel' | 'automatic' | 'sources' | 'network';

const PANE_LIST: ReadonlyArray<{ id: PluginSettingsPaneId; labelKey: string }> = [
  { id: 'capacity', labelKey: '运行容量' },
  { id: 'bun', labelKey: 'Bun 运行环境' },
  { id: 'check', labelKey: '检查计划' },
  { id: 'channel', labelKey: '更新通道' },
  { id: 'automatic', labelKey: '自动更新插件' },
  { id: 'sources', labelKey: '插件源' },
  { id: 'network', labelKey: '出网代理' },
];

const SLUG_RE = /^[a-z0-9-]{1,64}$/;

function errorStatusOf(error: unknown): number {
  return typeof error === 'object' && error !== null && 'status' in error
    ? Number((error as { status?: unknown }).status)
    : NaN;
}

export interface PluginSettingsDialogProps {
  open: boolean;
  initialPane?: PluginSettingsPaneId;
  sources: Resource<PluginSource[]>;
  installs: Resource<PluginInstall[]>;
  sourceMeta: Record<string, SourceMeta>;
  onSourceMetaChange: (id: string, meta: SourceMeta) => void;
  onClose: () => void;
  onReload: () => void;
  onOpenRemoteInstall?: () => void;
}

export function PluginSettingsDialog({
  open,
  initialPane = 'check',
  sources,
  installs,
  sourceMeta,
  onSourceMetaChange,
  onClose,
  onReload,
  onOpenRemoteInstall,
}: PluginSettingsDialogProps): JSX.Element | null {
  const { t } = useTranslation();
  const [pane, setPane] = useState<PluginSettingsPaneId>(initialPane);
  const [settings, setSettings] = useState<PluginSettings | null>(null);
  const [intervalDraft, setIntervalDraft] = useState('60');
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: 'status' | 'alert'; text: string } | null>(null);
  const [scriptRuntime] = useScriptRuntime(open && pane === 'bun');
  const [proxies, setProxies] = useState<ProxyPoolItem[]>([]);

  // Sources pane state
  const [refreshingId, setRefreshingId] = useState<string | null>(null);
  const [refreshingAll, setRefreshingAll] = useState(false);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);
  const [addingSource, setAddingSource] = useState(false);
  const [newName, setNewName] = useState('');
  const [newId, setNewId] = useState('');
  const [newUrl, setNewUrl] = useState('');
  const [newFormat, setNewFormat] = useState<SourceSignatureFormat>('detached_zip_sha256');
  const [savingSource, setSavingSource] = useState(false);

  useEffect(() => {
    if (!open) return;
    setPane(initialPane);
    setFeedback(null);
    const controller = new AbortController();
    let active = true;
    getPluginSettings(controller.signal).then(
      (res) => {
        if (!active) return;
        setSettings(res);
        setIntervalDraft(String(res.interval));
      },
      () => {
        if (active) setFeedback({ tone: 'alert', text: '读取插件设置失败。' });
      },
    );
    return () => { active = false; controller.abort(); };
  }, [open, initialPane]);

  useEffect(() => {
    if (!open || pane !== 'network') return;
    let active = true;
    api.listProxyPool().then(
      (res) => { if (active) setProxies(proxyPoolItems(res)); },
      () => { if (active) setProxies([]); },
    );
    return () => { active = false; };
  }, [open, pane]);

  if (!open) return null;

  const savePatch = (patch: Partial<Omit<PluginSettings, 'saved'>>) => {
    if (saving || !settings) return;
    const next = { ...settings, ...patch };
    if (next.channelMode === 'custom' && !next.stable && !next.beta) {
      setFeedback({ tone: 'alert', text: t('至少需要关注正式版或 beta 版中的一个通道。') });
      return;
    }
    setSaving(true);
    setFeedback(null);
    patchPluginSettings(patch).then(
      (res) => {
        setSettings(res);
        setIntervalDraft(String(res.interval));
        setFeedback({
          tone: res.saved === false ? 'alert' : 'status',
          text: res.saved === false
            ? t('设置已生效，但写入磁盘失败（重启后会恢复原设置）。')
            : t('插件设置已保存。'),
        });
      },
      () => {
        setFeedback({ tone: 'alert', text: t('保存插件设置失败。') });
      },
    ).finally(() => setSaving(false));
  };

  const handleSaveInterval = () => {
    const val = Number(intervalDraft);
    if (!Number.isInteger(val) || val < 1 || val > 1440) {
      setFeedback({ tone: 'alert', text: t('检查间隔必须是 1 ~ 1440 分钟。') });
      return;
    }
    savePatch({ interval: val });
  };

  const sourceList = sources.kind === 'ready' ? sources.value : [];
  const installCount = installs.kind === 'ready'
    ? installs.value.filter((i) => i.state !== 'uninstalled').length
    : null;

  const handleRefreshAll = () => {
    if (refreshingId || removingId || refreshingAll) return;
    setRefreshingAll(true);
    setFeedback(null);
    refreshAllPluginSources(new AbortController().signal).then(
      (summary) => {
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
      () => setFeedback({ tone: 'alert', text: t('批量刷新插件源失败，请稍后重试。') }),
    ).finally(() => setRefreshingAll(false));
  };

  const handleRefreshSource = (source: PluginSource) => {
    if (refreshingId || removingId) return;
    setRefreshingId(source.id);
    setFeedback(null);
    refreshPluginSource(source.id, source.revision, new AbortController().signal).then(
      () => {
        setFeedback({ tone: 'status', text: t('已刷新目录快照：{{id}}', { id: source.id }) });
        onReload();
      },
      (error: unknown) => {
        setFeedback({
          tone: 'alert',
          text: errorStatusOf(error) === 409
            ? t('插件源修订已变化，请先刷新页面后再试。')
            : t('刷新插件源目录失败：{{id}}', { id: source.id }),
        });
      },
    ).finally(() => setRefreshingId(null));
  };

  const handleToggleSourceMeta = (source: PluginSource, enabled: boolean) => {
    patchPluginSourceMeta(source.id, { enabled }).then(
      (meta) => {
        onSourceMetaChange(source.id, meta);
        setFeedback({
          tone: 'status',
          text: enabled
            ? t('已启用插件源：{{id}}', { id: source.id })
            : t('已停用插件源：{{id}}', { id: source.id }),
        });
      },
      () => setFeedback({ tone: 'alert', text: t('更新插件源状态失败。') }),
    );
  };

  const handleRemoveSource = (source: PluginSource) => {
    if (removingId || refreshingId) return;
    setRemovingId(source.id);
    setFeedback(null);
    removePluginSource(source.id, source.revision, new AbortController().signal).then(
      () => {
        setConfirmRemoveId(null);
        setFeedback({ tone: 'status', text: t('已删除插件源：{{id}}', { id: source.id }) });
        onReload();
      },
      (error: unknown) => {
        setConfirmRemoveId(null);
        setFeedback({
          tone: 'alert',
          text: errorStatusOf(error) === 409
            ? t('插件源修订已变化，请先刷新页面后再试。')
            : t('删除插件源失败：{{id}}', { id: source.id }),
        });
      },
    ).finally(() => setRemovingId(null));
  };

  const handleAddSource = (event: FormEvent) => {
    event.preventDefault();
    const id = newId.trim();
    const url = newUrl.trim();
    const displayName = newName.trim();
    if (!SLUG_RE.test(id)) {
      setFeedback({ tone: 'alert', text: t('源标识仅支持小写字母、数字和短横线。') });
      return;
    }
    if (!url.startsWith('https://')) {
      setFeedback({ tone: 'alert', text: t('插件源地址必须以 https:// 开头。') });
      return;
    }
    if (newFormat === 'a2a_task_v1') {
      setFeedback({ tone: 'alert', text: t('a2a_task_v1 需要至少一个可信公钥，且创建后不可更改。') });
      return;
    }
    setSavingSource(true);
    setFeedback(null);
    savePluginSource(id, {
      url,
      trusted_keys: [],
      expected_revision: 0,
      signature_format: newFormat,
    }, new AbortController().signal).then(
      async () => {
        let named = !displayName;
        if (displayName) {
          const meta = await patchPluginSourceMeta(id, { displayName }).catch(() => null);
          if (meta) { onSourceMetaChange(id, meta); named = meta.displayName === displayName; }
        }
        setNewName('');
        setNewId('');
        setNewUrl('');
        setAddingSource(false);
        setFeedback({ tone: named ? 'status' : 'alert', text: named ? t('已添加插件源：{{id}}', { id })
          : t('已添加插件源：{{id}}', { id }) + ' · ' + t('来源名称') + '：' + t('未确认') });
        onReload();
      },
      (error: unknown) => {
        setFeedback({
          tone: 'alert',
          text: errorStatusOf(error) === 409
            ? t('该插件源标识已存在，请更换标识或前往安装管理页编辑。')
            : t('添加插件源失败，请检查地址与格式后重试。'),
        });
      },
    ).finally(() => setSavingSource(false));
  };

  const channelSummary = settings?.stable && settings.beta
    ? t('正式版与 beta 版')
    : settings?.beta
      ? t('仅 beta 版')
      : t('仅正式版');

  return (
    <Modal open onClose={onClose} title={pane === 'sources' ? t('插件源') : t('插件设置')} size="lg">
      <div className="plugins-settings-layout" data-testid="plugin-settings-dialog">
        <nav className="plugins-settings-rail" aria-label={t('插件设置分类')}>
          {PANE_LIST.map((item) => (
            <button
              key={item.id}
              type="button"
              className="plugins-rail-item"
              aria-current={pane === item.id ? 'page' : undefined}
              onClick={() => { setPane(item.id); setFeedback(null); }}
            >
              {t(item.labelKey)}
            </button>
          ))}
        </nav>

        <div className="plugins-settings-main">
          {feedback && (
            <p role={feedback.tone} className={feedback.tone === 'alert' ? 'plugins-detail-note' : 'form-hint'} style={{ margin: '0 0 10px' }}>
              {feedback.text}
            </p>
          )}

          {pane === 'capacity' && (
            <div className="plugins-settings-pane">
              <h3>{t('运行容量')}</h3>
              <RuntimeCapacityPanel />
            </div>
          )}

          {pane === 'bun' && (
            <div className="plugins-settings-pane">
              <h3>{t('Bun 运行环境')}</h3>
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
          )}

          {pane === 'check' && (
            <div className="plugins-settings-pane">
              <h3>{t('检查计划')}</h3>
              <p className="form-hint">
                {t('默认跟随软件的自动检查和间隔。关闭自动检查后暂停插件自动更新；手动检查、安装和更新不受影响。')}
              </p>
              <div className="plugins-setting-row">
                <label htmlFor="ps-check-mode">{t('检查模式')}</label>
                <select
                  id="ps-check-mode"
                  disabled={saving || !settings}
                  value={settings?.checkMode ?? 'follow'}
                  onChange={(e) => savePatch({ checkMode: e.target.value as 'follow' | 'custom' })}
                >
                  <option value="follow">{t('跟随软件')}</option>
                  <option value="custom">{t('单独设置')}</option>
                </select>
              </div>
              {settings?.checkMode === 'custom' ? (
                <>
                  <label className="plugins-check-line">
                    <input
                      type="checkbox"
                      checked={settings.autoCheck}
                      disabled={saving}
                      onChange={(e) => savePatch({ autoCheck: e.target.checked })}
                    />
                    <span>{t('自动检查插件更新')}</span>
                  </label>
                  <div className="plugins-setting-row">
                    <label htmlFor="ps-interval">{t('检查间隔（分钟）')}</label>
                    <div className="plugins-badges">
                      <input
                        id="ps-interval"
                        type="number"
                        min={1}
                        max={1440}
                        className="plugins-num-input"
                        disabled={saving || !settings.autoCheck}
                        value={intervalDraft}
                        onChange={(e) => setIntervalDraft(e.target.value)}
                      />
                      <Button size="xs" variant="outline" disabled={saving || !settings.autoCheck} onClick={handleSaveInterval}>
                        {t('保存')}
                      </Button>
                    </div>
                  </div>
                </>
              ) : (
                <p className="form-hint">
                  {settings
                    ? (settings.autoCheck
                      ? t('当前：自动检查开启，每 {{n}} 分钟', { n: settings.interval })
                      : t('当前：自动检查关闭'))
                    : t('加载中…')}
                </p>
              )}
            </div>
          )}

          {pane === 'channel' && (
            <div className="plugins-settings-pane">
              <h3>{t('更新通道')}</h3>
              <p className="form-hint">
                {t('默认跟随软件的正式版和 beta 关注选择；单独设置只影响插件。始终按版本号选择更新，不会降级。')}
              </p>
              <div className="plugins-setting-row">
                <label htmlFor="ps-channel-mode">{t('通道模式')}</label>
                <select
                  id="ps-channel-mode"
                  disabled={saving || !settings}
                  value={settings?.channelMode ?? 'follow'}
                  onChange={(e) => savePatch({ channelMode: e.target.value as 'follow' | 'custom' })}
                >
                  <option value="follow">{t('跟随软件')}</option>
                  <option value="custom">{t('单独设置')}</option>
                </select>
              </div>
              {settings?.channelMode === 'custom' ? (
                <>
                  <label className="plugins-check-line">
                    <input
                      type="checkbox"
                      checked={settings.stable}
                      disabled={saving}
                      onChange={(e) => savePatch({ stable: e.target.checked })}
                    />
                    <span>{t('关注正式版更新')}</span>
                  </label>
                  <label className="plugins-check-line">
                    <input
                      type="checkbox"
                      checked={settings.beta}
                      disabled={saving}
                      onChange={(e) => savePatch({ beta: e.target.checked })}
                    />
                    <span>{t('关注 beta 版更新')}</span>
                  </label>
                </>
              ) : (
                <p className="form-hint">{settings ? t('当前关注：{{channels}}', { channels: channelSummary }) : t('加载中…')}</p>
              )}
            </div>
          )}

          {pane === 'automatic' && (
            <div className="plugins-settings-pane">
              <h3>{t('自动更新插件')}</h3>
              <label className="plugins-check-line">
                <input
                  type="checkbox"
                  checked={settings?.autoUpdate === true}
                  disabled={saving || !settings}
                  onChange={(e) => savePatch({ autoUpdate: e.target.checked })}
                />
                <span>{t('允许自动更新插件')}</span>
              </label>
              <p className="form-hint">
                {t('仅记录策略偏好；AIGX 默认要求逐版本校验并批准，不会在后台静默替换已启用插件或自动安装未签名版本。')}
              </p>
            </div>
          )}

          {pane === 'sources' && (
            <div className="plugins-settings-pane">
              <h3>{t('插件源')}</h3>
              <p className="form-hint">
                {t('添加第三方 HTTPS 插件目录网址，或直接打开在线安装指定仓库和包。自定义源直连拉取，默认不自动静默更新。')}
              </p>
              {sources.kind === 'loading' && <p role="status">{t('加载中…')}</p>}
              {sources.kind === 'unavailable' && <p role="status">{t('当前部署未启用插件源接口（503）。')}</p>}
              {sources.kind === 'error' && <p role="alert">{t('插件源读取失败。')}</p>}
              {sources.kind === 'ready' && (
                <>
                  <div className="plugins-badges" style={{ marginBottom: 8 }}>
                    <Button
                      variant="outline"
                      size="xs"
                      loading={refreshingAll}
                      disabled={refreshingAll || refreshingId !== null || removingId !== null}
                      onClick={handleRefreshAll}
                    >
                      {t('刷新全部插件源')}
                    </Button>
                    {onOpenRemoteInstall && (
                      <Button variant="outline" size="xs" onClick={() => { onClose(); onOpenRemoteInstall(); }}>
                        {t('直接安装插件')}
                      </Button>
                    )}
                    {installCount !== null && (
                      <span className="form-hint">{t('已安装 {{count}} 个插件', { count: installCount })}</span>
                    )}
                  </div>
                  {sourceList.length === 0 ? (
                    <p role="status" className="form-hint">{t('还没有配置插件源。')}</p>
                  ) : (
                    <ul className="plugins-source-list">
                      {sourceList.map((s) => {
                        const meta = sourceMeta[s.id];
                        const srcEnabled = meta?.enabled !== false;
                        return (
                          <li key={s.id} className="plugins-source-item">
                            <div className="plugins-source-head">
                              <div className="plugins-badges">
                                <strong>{meta?.displayName || s.id}</strong>
                                {meta?.displayName && <code>{s.id}</code>}
                                <Badge tone="neutral">{s.snapshot?.upstream_discovery !== undefined ? 'Agent2API' : t('自定义源')}</Badge>
                              </div>
                              <div className="plugins-badges">
                                <label className="plugins-check-line" style={{ fontSize: '0.78rem' }}>
                                  <input
                                    type="checkbox"
                                    checked={srcEnabled}
                                    aria-label={`${t('启用')} ${s.id}`}
                                    onChange={(e) => handleToggleSourceMeta(s, e.target.checked)}
                                  />
                                  <span>{srcEnabled ? t('已启用') : t('已停用')}</span>
                                </label>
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
                            <p className="form-hint" style={{ margin: 0 }}>
                              {t('快照条目 {{count}}', { count: s.snapshot ? snapshotEntries(s.snapshot).length : 0 })}
                              {' · '}{t('修订 {{revision}}', { revision: s.revision })}
                            </p>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </>
              )}

              {addingSource ? (
                <form className="plugins-source-form" onSubmit={handleAddSource}>
                  <input
                    type="text"
                    className="plugins-search"
                    aria-label={t('来源名称')}
                    placeholder={t('来源名称（可选）')}
                    value={newName}
                    disabled={savingSource}
                    onChange={(e) => setNewName(e.target.value)}
                  />
                  <input
                    type="text"
                    className="plugins-search"
                    aria-label={t('源标识')}
                    placeholder={t('源标识（小写字母/数字/短横线）')}
                    value={newId}
                    disabled={savingSource}
                    onChange={(e) => setNewId(e.target.value)}
                  />
                  <input
                    type="url"
                    className="plugins-search"
                    aria-label={t('插件源地址')}
                    placeholder="https://example.com/catalog.json"
                    value={newUrl}
                    disabled={savingSource}
                    onChange={(e) => setNewUrl(e.target.value)}
                  />
                  <div className="plugins-verify-row">
                    <select
                      aria-label={t('签名格式')}
                      value={newFormat}
                      disabled={savingSource}
                      onChange={(e) => setNewFormat(e.target.value as SourceSignatureFormat)}
                    >
                      {SOURCE_SIGNATURE_FORMATS.map((fmt) => (
                        <option key={fmt} value={fmt}>{fmt}</option>
                      ))}
                    </select>
                    {newFormat === 'a2a_task_v1' && <p className="form-hint">{t('a2a_task_v1 需要至少一个可信公钥，且创建后不可更改。')} <Link to={PLUGIN_PAGES.center}>{t('前往安装管理')}</Link></p>}
                    <div className="plugins-badges">
                      <Button type="submit" size="xs" variant="primary" loading={savingSource} disabled={newFormat === 'a2a_task_v1'}>{t('保存')}</Button>
                      <Button type="button" size="xs" variant="ghost" disabled={savingSource} onClick={() => setAddingSource(false)}>{t('取消')}</Button>
                    </div>
                  </div>
                </form>
              ) : (
                <div className="plugins-detail-actions">
                  <Button variant="outline" size="sm" onClick={() => setAddingSource(true)}>
                    {t('添加自定义源')}
                  </Button>
                  <Link className="btn btn-outline btn-sm" to="/plugin-installations">
                    {t('前往安装管理')}<ExternalLink size={13} aria-hidden="true" />
                  </Link>
                </div>
              )}
            </div>
          )}

          {pane === 'network' && (
            <div className="plugins-settings-pane">
              <h3>{t('出网代理')}</h3>
              <p className="form-hint">
                {t('配置插件目录检查与包下载所使用的网络出口偏好。')}
              </p>
              <div className="plugins-setting-row">
                <label htmlFor="ps-proxy-mode">{t('代理模式')}</label>
                <select
                  id="ps-proxy-mode"
                  disabled={saving || !settings}
                  value={settings?.proxyMode ?? 'system'}
                  onChange={(e) => savePatch({ proxyMode: e.target.value as 'system' | 'direct' | 'pool' })}
                >
                  <option value="system">{t('跟随系统代理')}</option>
                  <option value="direct">{t('直连')}</option>
                  <option value="pool">{t('使用代理池节点')}</option>
                </select>
              </div>
              {settings?.proxyMode === 'pool' && (
                <div className="plugins-setting-row">
                  <label htmlFor="ps-proxy-id">{t('选择代理节点')}</label>
                  <select
                    id="ps-proxy-id"
                    disabled={saving}
                    value={settings.proxyId}
                    onChange={(e) => savePatch({ proxyId: e.target.value })}
                  >
                    <option value="">{t('请选择节点')}</option>
                    {proxies.map((node) => (
                      <option key={node.id} value={node.id}>
                        {node.name || node.id} ({node.protocol} {node.host}:{node.port})
                      </option>
                    ))}
                  </select>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
      <div className="plugins-detail-actions">
        <span className="form-hint" style={{ marginRight: 'auto' }}>
          {t('开关和选项即时保存；输入项请点击对应的「保存」按钮。')}
        </span>
        <Button variant="outline" size="sm" onClick={onClose}>{t('关闭')}</Button>
      </div>
    </Modal>
  );
}
