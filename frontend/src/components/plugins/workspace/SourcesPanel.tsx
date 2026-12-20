import { useEffect, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Badge, Button, SkeletonList } from '../../ui';
import {
  listPluginSources,
  refreshPluginSource,
  removePluginSource,
  savePluginSource,
  type PluginSource,
  type TrustedKey,
} from '../../../api/pluginCenter';
import {
  describeLoadFailure,
  failedResource,
  statusOf,
  type Resource,
  type WorkspacePanelProps,
} from './types';

const SLUG = /^[a-z0-9-]{1,64}$/;
const KEY_ID = /^[A-Za-z0-9._-]{1,64}$/;

type SourceForm = { id: string; url: string; keys: string; expectedRevision: number };
const EMPTY_FORM: SourceForm = { id: '', url: '', keys: '', expectedRevision: 0 };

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

function formatTrustedKeys(keys: readonly TrustedKey[]): string {
  return keys.map(key => `${key.key_id}=${key.public_key}`).join('\n');
}

function snapshotSummary(source: PluginSource, t: (key: string, values?: Record<string, unknown>) => string): string {
  const snapshot = source.snapshot;
  if (!snapshot) return t('尚无目录快照');
  if (snapshot.upstream_discovery !== undefined) {
    const packages = typeof snapshot.upstream_discovery === 'object' && snapshot.upstream_discovery !== null
      ? (snapshot.upstream_discovery as { packages?: unknown }).packages
      : undefined;
    const count = Array.isArray(packages) ? packages.length : 0;
    return t('上游发现目录 · 快照修订 {{revision}} · {{count}} 项', { revision: snapshot.revision, count });
  }
  return t('目录修订 {{revision}} · 条目 {{count}}', { revision: snapshot.revision, count: snapshot.entries.length });
}

function describeSourceFailure(status: number | undefined, t: (key: string, values?: Record<string, unknown>) => string): string {
  switch (status) {
    case 400: return t('插件源 URL 必须是 HTTPS 地址，且标识/公钥格式有效。');
    case 403: return t('权限不足，只有管理员可以管理插件源。');
    case 404: return t('未找到该插件源，可能已被移除。');
    case 409: return t('插件源修订号已变化，或仍有插件引用此源，请刷新后重试。');
    case 422: return t('插件源配置或目录校验未通过。');
    case 429: return t('请求过于频繁，请稍后重试。');
    case 503: return t('当前部署未启用插件源接口（503）。');
    default: return status ? t('操作失败（HTTP {{status}}）。', { status }) : t('操作失败，请稍后重试。');
  }
}

export default function SourcesPanel({ onOpenPanel }: WorkspacePanelProps): JSX.Element {
  const { t } = useTranslation();
  const [state, setState] = useState<Resource<PluginSource[]>>({ kind: 'loading' });
  const [reload, setReload] = useState(0);
  const [form, setForm] = useState<SourceForm>(EMPTY_FORM);
  const [busy, setBusy] = useState('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [confirmRemove, setConfirmRemove] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    setState({ kind: 'loading' });
    listPluginSources(controller.signal).then(
      value => { if (active) setState({ kind: 'ready', value }); },
      failure => { if (active) setState(failedResource(failure) as Resource<PluginSource[]>); },
    );
    return () => { active = false; controller.abort(); };
  }, [reload]);

  const sources = state.kind === 'ready' ? state.value : [];

  function resetForm(): void {
    setForm(EMPTY_FORM);
    setError('');
  }

  function editSource(source: PluginSource): void {
    setForm({
      id: source.id,
      url: source.url,
      keys: formatTrustedKeys(source.trusted_keys),
      expectedRevision: source.revision,
    });
    setError('');
    setNotice('');
  }

  async function save(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) return;
    const id = form.id.trim();
    const url = form.url.trim();
    if (!SLUG.test(id)) { setError(t('请输入有效的插件源标识（小写字母、数字和连字符）。')); return; }
    if (!url.startsWith('https://')) { setError(t('插件源 URL 必须是 HTTPS 地址。')); return; }
    const keys = parseTrustedKeys(form.keys);
    if (keys === null) { setError(t('可信公钥格式无效（每行 key_id=公钥，最多 8 个）。')); return; }
    setBusy('source');
    setError('');
    setNotice('');
    try {
      await savePluginSource(id, { url, trusted_keys: keys, expected_revision: form.expectedRevision }, new AbortController().signal);
      setNotice(t('已保存插件源配置。'));
      setForm(EMPTY_FORM);
      setReload(value => value + 1);
    } catch (failure) {
      setError(describeSourceFailure(statusOf(failure), t));
    } finally {
      setBusy('');
    }
  }

  async function refresh(source: PluginSource): Promise<void> {
    if (busy) return;
    setBusy(`refresh:${source.id}`);
    setError('');
    setNotice('');
    try {
      await refreshPluginSource(source.id, source.revision, new AbortController().signal);
      setNotice(t('目录快照已刷新。'));
      setReload(value => value + 1);
    } catch (failure) {
      setError(describeSourceFailure(statusOf(failure), t));
    } finally {
      setBusy('');
    }
  }

  async function remove(source: PluginSource): Promise<void> {
    if (busy) return;
    setBusy(`remove:${source.id}`);
    setError('');
    setNotice('');
    try {
      await removePluginSource(source.id, source.revision, new AbortController().signal);
      setConfirmRemove('');
      if (form.id === source.id) setForm(EMPTY_FORM);
      setNotice(t('已移除插件源。'));
      setReload(value => value + 1);
    } catch (failure) {
      setConfirmRemove('');
      setError(describeSourceFailure(statusOf(failure), t));
    } finally {
      setBusy('');
    }
  }

  return (
    <div className="space-y-4">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2>{t('插件源管理')}</h2>
          <p className="form-hint">
            {t('管理员配置 HTTPS 插件源、可信公钥和目录快照。来源配置只表示目录声明；不授予安装或运行权限。AIGX 源没有启用/禁用字段，移除即删除该源。')}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" onClick={() => setReload(value => value + 1)}>{t('重新加载')}</Button>
          <Button variant="outline" size="sm" onClick={() => onOpenPanel('providers')}>{t('提供商插件')}</Button>
        </div>
      </header>

      {state.kind === 'loading' && <SkeletonList rows={2} />}
      {state.kind === 'unavailable' && <p role="status">{t('当前部署未启用插件源接口（503）。')}</p>}
      {state.kind === 'error' && <p role="alert">{describeLoadFailure(state.status, t)}</p>}

      <p role="status" aria-live="polite" className="form-hint">{notice}</p>
      {error && <p role="alert">{error}</p>}

      {state.kind === 'ready' && (
        <>
          <section className="card" aria-label={t('保存插件源')}>
            <div className="card-body space-y-3">
              <h2>{form.expectedRevision > 0 ? t('编辑插件源 {{id}}', { id: form.id }) : t('新建插件源')}</h2>
              <form className="space-y-3" onSubmit={event => void save(event)}>
                <div className="form-group">
                  <label htmlFor="workspace-source-id">{t('插件源标识')}</label>
                  <input
                    id="workspace-source-id"
                    type="text"
                    value={form.id}
                    disabled={!!busy || form.expectedRevision > 0}
                    autoComplete="off"
                    spellCheck={false}
                    onChange={event => setForm({ ...form, id: event.currentTarget.value })}
                  />
                </div>
                <div className="form-group">
                  <label htmlFor="workspace-source-url">{t('HTTPS 目录地址')}</label>
                  <input
                    id="workspace-source-url"
                    type="url"
                    value={form.url}
                    disabled={!!busy}
                    autoComplete="off"
                    spellCheck={false}
                    placeholder="https://plugins.example.com/catalog.json"
                    onChange={event => setForm({ ...form, url: event.currentTarget.value })}
                  />
                </div>
                <div className="form-group">
                  <label htmlFor="workspace-source-keys">{t('可信公钥（每行 key_id=公钥）')}</label>
                  <textarea
                    id="workspace-source-keys"
                    value={form.keys}
                    disabled={!!busy}
                    rows={2}
                    autoComplete="off"
                    spellCheck={false}
                    onChange={event => setForm({ ...form, keys: event.currentTarget.value })}
                  />
                </div>
                <div className="flex flex-wrap gap-2">
                  <Button type="submit" size="sm" loading={busy === 'source'} disabled={!!busy}>{t('保存插件源')}</Button>
                  {form.expectedRevision > 0 && (
                    <Button type="button" size="sm" variant="outline" disabled={!!busy} onClick={resetForm}>{t('取消编辑')}</Button>
                  )}
                </div>
              </form>
            </div>
          </section>

          <section className="space-y-2" aria-label={t('已配置插件源')}>
            <h2>{t('已配置插件源')}</h2>
            {sources.length === 0 ? <p>{t('没有已配置的插件源。请先添加 HTTPS 插件源。')}</p> : (
              <ul className="space-y-2">
                {sources.map(source => (
                  <li key={source.id} className="card">
                    <div className="card-body space-y-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <strong>{source.id}</strong>
                        <Badge tone="neutral">{t('修订 {{revision}}', { revision: source.revision })}</Badge>
                        <Badge tone="neutral">{t('可信公钥 {{count}}', { count: source.trusted_keys.length })}</Badge>
                      </div>
                      <p className="form-hint"><code>{source.url}</code></p>
                      <p className="form-hint">{snapshotSummary(source, t)}</p>
                      {source.snapshot && <p className="form-hint"><code>{source.snapshot.catalog_sha256}</code></p>}
                      <div className="flex flex-wrap gap-2">
                        <Button variant="outline" size="sm" disabled={!!busy} onClick={() => editSource(source)}>{t('编辑')}</Button>
                        <Button variant="outline" size="sm" disabled={!!busy} loading={busy === `refresh:${source.id}`}
                          onClick={() => void refresh(source)}>{t('刷新目录')}</Button>
                        {confirmRemove === source.id ? (
                          <>
                            <span role="status">{t('确认移除插件源 {{id}}？将保留审计记录且不会卸载插件。', { id: source.id })}</span>
                            <Button variant="danger" size="sm" disabled={!!busy} loading={busy === `remove:${source.id}`}
                              onClick={() => void remove(source)}>{t('确认移除插件源')}</Button>
                            <Button variant="outline" size="sm" disabled={!!busy} onClick={() => setConfirmRemove('')}>{t('取消')}</Button>
                          </>
                        ) : (
                          <Button variant="outline" size="sm" disabled={!!busy}
                            onClick={() => { setConfirmRemove(source.id); setError(''); setNotice(''); }}>{t('移除插件源')}</Button>
                        )}
                      </div>
                    </div>
                  </li>
                ))}
              </ul>
            )}
            <p className="form-hint">
              {t('校验版本、批准安装与启停仍在安装管理页完成；GitHub/在线地址直装接口当前不存在。')}{' '}
              <a href="/plugin-installations">{t('前往安装管理')}</a>
            </p>
          </section>
        </>
      )}
    </div>
  );
}
