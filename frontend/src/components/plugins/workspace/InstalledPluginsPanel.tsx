import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Badge, Button, Input, SkeletonList } from '../../ui';
import { listPluginInstalls, pluginInstallAction, type PluginInstall } from '../../../api/pluginCenter';
import {
  describeActionFailure,
  describeLoadFailure,
  failedResource,
  installStateLabel,
  isInstalled,
  isUpdatable,
  isUpdateAnomaly,
  statusOf,
  updateCandidateLine,
  updateStatusLabel,
  type Resource,
  type WorkspacePanelProps,
} from './types';

function sourceListOf(install: PluginInstall): string[] {
  return [...new Set(Object.values(install.versions).map(record => record.source_id))];
}

export default function InstalledPluginsPanel({ rail, onOpenPanel }: WorkspacePanelProps): JSX.Element {
  const { t } = useTranslation();
  const [state, setState] = useState<Resource<PluginInstall[]>>({ kind: 'loading' });
  const [reload, setReload] = useState(0);
  const [keyword, setKeyword] = useState('');
  const [confirmId, setConfirmId] = useState('');
  const [busyId, setBusyId] = useState('');
  const [actionNotice, setActionNotice] = useState('');
  const [actionError, setActionError] = useState('');

  async function runUpgrade(install: PluginInstall): Promise<void> {
    const candidate = install.update;
    if (!candidate || busyId) return;
    setBusyId(install.plugin_id);
    setActionError('');
    setActionNotice('');
    try {
      await pluginInstallAction(
        install.plugin_id,
        'upgrade',
        { expected_revision: install.revision, version: candidate.candidate_version },
        new AbortController().signal,
      );
      setConfirmId('');
      setActionNotice(t('已升级 {{plugin}} 到 {{version}}。', {
        plugin: install.plugin_id, version: candidate.candidate_version,
      }));
      setReload(value => value + 1);
    } catch (failure) {
      setConfirmId('');
      setActionError(describeActionFailure(statusOf(failure), t));
    } finally {
      setBusyId('');
    }
  }

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    setState({ kind: 'loading' });
    listPluginInstalls(controller.signal).then(
      value => { if (active) setState({ kind: 'ready', value }); },
      error => { if (active) setState(failedResource(error) as Resource<PluginInstall[]>); },
    );
    return () => { active = false; controller.abort(); };
  }, [reload]);

  const installs = useMemo(() => (state.kind === 'ready' ? state.value : []), [state]);
  const installed = useMemo(() => installs.filter(isInstalled), [installs]);
  const approvedOnly = useMemo(
    () => installs.filter(install => install.state === 'approved' && !isInstalled(install)),
    [installs],
  );
  const updatable = useMemo(() => installs.filter(isUpdatable), [installs]);
  const anomalies = useMemo(() => installs.filter(install => isUpdateAnomaly(install.update_status)), [installs]);

  const query = keyword.trim().toLowerCase();
  const matches = (install: PluginInstall): boolean => {
    if (!query) return true;
    const haystack = [
      install.plugin_id,
      install.active_version ?? '',
      install.update_status ?? '',
      ...sourceListOf(install),
      ...Object.keys(install.versions),
    ].join(' ').toLowerCase();
    return haystack.includes(query);
  };

  const view: 'installed' | 'updatable' | 'error' = rail === 'updatable' ? 'updatable' : rail === 'error' ? 'error' : 'installed';
  const visible = (view === 'updatable' ? updatable : installed).filter(matches);

  const renderInstall = (install: PluginInstall): JSX.Element => {
    const records = Object.values(install.versions);
    const installedRecords = records.filter(record => record.installed);
    return (
      <li key={install.plugin_id} className="card">
        <div className="card-body space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <strong>{install.plugin_id}</strong>
            <Badge tone={install.state === 'enabled' ? 'info' : install.state === 'disabled' ? 'warning' : 'neutral'}>
              {installStateLabel(install, t)}
            </Badge>
            {install.updatable === true && <Badge tone="warning">{t('可更新')}</Badge>}
          </div>
          <p className="form-hint">
            {t('当前版本：{{version}}', { version: install.active_version ?? t('无') })}
            {' · '}
            {t('修订 {{revision}}', { revision: install.revision })}
            {' · '}
            {t('已安装版本 {{count}} / 记录版本 {{total}}', { count: installedRecords.length, total: records.length })}
          </p>
          <p className="form-hint">
            {t('更新评估：')}<code>{install.update_status ?? '—'}</code> · {updateStatusLabel(install.update_status, t)}
          </p>
          {install.update && (
            <p className="form-hint">
              {updateCandidateLine(install.update, t)}
              {' · '}
              <code>{install.update.archive_sha256.slice(0, 16)}…</code> ({install.update.archive_bytes} B)
            </p>
          )}
          <p className="form-hint">{t('来源：')}{sourceListOf(install).map(id => <code key={id} className="mr-2">{id}</code>)}</p>
          {install.update && view === 'updatable' && (
            <div className="flex flex-wrap items-center gap-2">
              {install.update.already_approved ? (
                confirmId === install.plugin_id ? (
                  <>
                    <span role="status">{t('确认升级 {{plugin}} 到 {{version}}？', {
                      plugin: install.plugin_id, version: install.update.candidate_version,
                    })}</span>
                    <Button size="sm" loading={busyId === install.plugin_id} disabled={!!busyId}
                      onClick={() => void runUpgrade(install)}>{t('确认升级')}</Button>
                    <Button size="sm" variant="outline" disabled={!!busyId}
                      onClick={() => setConfirmId('')}>{t('取消')}</Button>
                  </>
                ) : (
                  <Button size="sm" disabled={!!busyId}
                    onClick={() => { setConfirmId(install.plugin_id); setActionError(''); setActionNotice(''); }}>
                    {t('升级到 {{version}}', { version: install.update.candidate_version })}
                  </Button>
                )
              ) : (
                <span className="form-hint">{t('候选版本尚未批准；请先在安装管理页校验并批准。')}</span>
              )}
            </div>
          )}
          <p className="form-hint">
            {t('配置状态不代表运行健康；启用、停用、升级、回滚和卸载请在安装管理页操作。')}{' '}
            <a href="/plugin-installations">{t('前往安装管理')}</a>
          </p>
        </div>
      </li>
    );
  };

  return (
    <div className="space-y-4">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2>{view === 'updatable' ? t('可更新插件') : view === 'error' ? t('启动异常') : t('已安装插件')}</h2>
          <p className="form-hint">
            {view === 'error'
              ? t('启动异常需要后端启动健康/诊断接口；AIGX 当前没有该接口。')
              : t('数据来自 GET /api/plugins/installs（含后端计算的 updatable / update_status）。')}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" onClick={() => setReload(value => value + 1)}>{t('刷新')}</Button>
          <Button variant="outline" size="sm" onClick={() => onOpenPanel('providers')}>{t('提供商插件')}</Button>
        </div>
      </header>

      {state.kind === 'loading' && <SkeletonList rows={3} />}
      {state.kind === 'unavailable' && <p role="status">{t('当前部署未启用插件安装记录接口（503）。')}</p>}
      {state.kind === 'error' && <p role="alert">{describeLoadFailure(state.status, t)}</p>}
      <p role="status" aria-live="polite" className="form-hint">{actionNotice}</p>
      {actionError && <p role="alert">{actionError}</p>}

      {state.kind === 'ready' && (
        <>
          <div className="flex flex-wrap gap-2" aria-label={t('安装汇总')}>
            <Badge tone="info">{t('已安装 {{count}}', { count: installed.length })}</Badge>
            <Badge tone="warning">{t('可更新 {{count}}', { count: updatable.length })}</Badge>
            <Badge tone="neutral">{t('已批准未安装 {{count}}', { count: approvedOnly.length })}</Badge>
          </div>

          {view === 'error' ? (
            <>
              <div role="status" className="card">
                <div className="card-body space-y-1">
                  <strong>{t('启动异常诊断不可用')}</strong>
                  <p className="form-hint">
                    {t('AIGX 后端没有插件启动健康或诊断接口（无 /api/plugins/startup 等等价路由），因此无法列出启动异常、启动阶段或失败原因。安装记录只反映配置状态，不能推断运行健康。')}
                  </p>
                </div>
              </div>
              <section className="space-y-2" aria-label={t('更新核查异常（不是启动异常）')}>
                <h2>{t('更新核查异常（不是启动异常）')}</h2>
                <p className="form-hint">
                  {t('以下安装记录的更新评估未能确认候选版本；这只是更新核查状态，不代表插件启动失败。')}
                </p>
                {anomalies.length === 0 ? <p>{t('没有更新核查异常的安装记录。')}</p> : (
                  <ul className="space-y-2">{anomalies.filter(matches).map(renderInstall)}</ul>
                )}
              </section>
            </>
          ) : (
            <>
              <Input
                type="search"
                label={t('筛选安装记录（插件、版本或来源）')}
                value={keyword}
                onChange={event => setKeyword(event.currentTarget.value)}
              />
              {view === 'updatable' && updatable.length > 0 && (
                <p className="form-hint">
                  {t('发现更新不会批准或安装新版本；请在安装管理页校验候选版本并显式升级。')}{' '}
                  <a href="/plugin-installations">{t('前往安装管理')}</a>
                </p>
              )}
              {view === 'updatable' && updatable.length === 0 ? <p>{t('没有可更新的已启用插件。')}</p>
                : visible.length === 0 ? <p role="status">{t('没有匹配的插件。')}</p>
                  : <ul className="space-y-2">{visible.map(renderInstall)}</ul>}
              {view === 'installed' && approvedOnly.length > 0 && (
                <section className="space-y-2" aria-label={t('已批准但尚未安装')}>
                  <h2>{t('已批准但尚未安装')}</h2>
                  <ul className="space-y-2">
                    {approvedOnly.filter(matches).map(install => (
                      <li key={install.plugin_id} className="card">
                        <div className="card-body flex flex-wrap items-center gap-2">
                          <strong>{install.plugin_id}</strong>
                          <Badge tone="warning">{installStateLabel(install, t)}</Badge>
                          <span className="form-hint">
                            {t('记录版本：')}{Object.keys(install.versions).join(', ') || '—'}
                          </span>
                        </div>
                      </li>
                    ))}
                  </ul>
                </section>
              )}
            </>
          )}
        </>
      )}
    </div>
  );
}
