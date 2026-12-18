import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import ConfirmDialog, { type ConfirmState } from '../components/ConfirmDialog';
import { Button, Card, Select, SkeletonList } from '../components/ui';
import { authHeaders, handleUnauthorized } from '../api/auth-session';
import { isSourceEvidence, listPluginSourceLocks, sameEvidence, type PluginSourceMatch } from '../api/pluginPreview';
import './PluginAccountPreEnrollments.css';

const PATH = '/api/plugins/accounts/pre-enrollments';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

type Account = {
  id: string;
  instance_id: string;
  revision: 1 | 2;
  status: 'pre_enrolled' | 'revoked';
  source_lock: PluginSourceMatch;
  runtime_authorized: false;
};

type Accounts = { kind: 'loading' | 'disabled' | 'error' } | { kind: 'ready'; accounts: Account[] };
type Sources = { kind: 'idle' } | { kind: 'loading' } | { kind: 'error' } | { kind: 'ready'; locks: PluginSourceMatch[] };

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function isAccount(value: unknown): value is Account {
  const row = object(value);
  return !!row && typeof row.id === 'string' && UUID.test(row.id) &&
    typeof row.instance_id === 'string' && UUID.test(row.instance_id) &&
    ((row.status === 'pre_enrolled' && row.revision === 1) || (row.status === 'revoked' && row.revision === 2)) &&
    row.runtime_authorized === false && isSourceEvidence(row.source_lock);
}

function status(error: unknown): number | undefined {
  const value = object(error)?.status;
  return typeof value === 'number' ? value : undefined;
}

async function request(signal: AbortSignal, path = PATH, body?: PluginSourceMatch | { expected_revision: number }) {
  const response = await fetch(path, {
    method: body ? 'POST' : 'GET',
    body: body && JSON.stringify(body),
    headers: body ? { ...authHeaders(), 'Content-Type': 'application/json' } : authHeaders(),
    signal, credentials: 'same-origin', redirect: 'error', cache: 'no-store',
  });
  if (response.status === 401) handleUnauthorized();
  if (!response.ok) throw Object.assign(new Error('Registry request failed'), { status: response.status });
  const envelope = object(await response.json());
  const data = object(envelope?.data);
  if (envelope?.success !== true || !data) throw new Error('Invalid registry response');
  return data;
}

export default function PluginAccountPreEnrollments(): JSX.Element {
  const { t } = useTranslation();
  const [state, setState] = useState<Accounts>({ kind: 'loading' });
  const [sources, setSources] = useState<Sources>({ kind: 'idle' });
  const [selected, setSelected] = useState('');
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState('');
  const [confirm, setConfirm] = useState<ConfirmState | null>(null);
  const controller = useRef<AbortController | null>(null);
  const working = useRef(false);
  const refreshed = useRef(0);
  const sourceGeneration = useRef(0);
  const title = useRef<HTMLHeadingElement>(null);

  const reload = useCallback(async (signal: AbortSignal) => {
    const generation = ++refreshed.current;
    setState({ kind: 'loading' });
    try {
      const { accounts } = await request(signal);
      if (!Array.isArray(accounts) || accounts.length > 128 || !accounts.every(isAccount) ||
          new Set(accounts.map(row => row.id)).size !== accounts.length ||
          new Set(accounts.map(row => row.instance_id)).size > 1) throw new Error('Invalid registry accounts');
      if (!signal.aborted && generation === refreshed.current) setState({ kind: 'ready', accounts });
    } catch (error) {
      if (!signal.aborted && generation === refreshed.current) {
        setState({ kind: status(error) === 503 ? 'disabled' : 'error' });
      }
    }
  }, []);

  useEffect(() => {
    const active = new AbortController();
    controller.current = active;
    void reload(active.signal);
    return () => { active.abort(); controller.current = null; };
  }, [reload]);

  const loadSources = async (signal = controller.current?.signal) => {
    if (!signal || signal.aborted) return;
    const generation = ++sourceGeneration.current;
    setSources({ kind: 'loading' });
    setSelected('');
    try {
      const locks = await listPluginSourceLocks(signal);
      if (!signal.aborted && generation === sourceGeneration.current) setSources({ kind: 'ready', locks });
    } catch {
      if (!signal.aborted && generation === sourceGeneration.current) setSources({ kind: 'error' });
    }
  };

  const lock = sources.kind === 'ready' && selected !== '' ? sources.locks[Number(selected)] : undefined;

  const mutate = async (action: (signal: AbortSignal) => Promise<void>) => {
    const signal = controller.current?.signal;
    if (!signal || signal.aborted || working.current) return;
    working.current = true;
    setPending(true);
    setNotice('');
    try { await action(signal); }
    finally {
      working.current = false;
      if (!signal.aborted) setPending(false);
    }
  };

  const create = () => {
    if (!lock) return;
    void mutate(async signal => {
      try {
        const { account } = await request(signal, PATH, lock);
        if (!isAccount(account) || account.status !== 'pre_enrolled' || !sameEvidence(account.source_lock, lock)) {
          throw new Error('Invalid creation receipt');
        }
        if (signal.aborted) return;
        setSelected('');
        setNotice(t('预登记已保存，未获得运行权限。'));
        await reload(signal);
      } catch (error) {
        if (signal.aborted) return;
        if (status(error) === 422) {
          setNotice(t('来源记录已变化，请重新选择。'));
          await loadSources(signal);
        } else {
          setNotice(status(error) === 409
            ? t('无法新增预登记，请核对列表。')
            : t('无法确认操作结果，请先核对列表再试。'));
          await reload(signal);
        }
      }
    });
  };

  const confirmRevoke = (account: Account) => setConfirm({
    title: t('撤销预登记'),
    message: (
      <>
        <p>{t('撤销后，此记录不能恢复。此操作不会联系上游。')}</p>
        <strong>{account.source_lock.id} · {account.source_lock.version}</strong>
        <br />
        <code>{account.id}</code>
      </>
    ),
    confirmText: t('撤销预登记'), danger: true,
    onConfirm: () => mutate(async signal => {
      try {
        const { account: result } = await request(signal, `${PATH}/${encodeURIComponent(account.id)}/revoke`, { expected_revision: account.revision });
        if (!isAccount(result) || result.status !== 'revoked' || result.id !== account.id ||
            result.instance_id !== account.instance_id || !sameEvidence(result.source_lock, account.source_lock)) {
          throw new Error('Invalid revocation receipt');
        }
        if (!signal.aborted) setNotice(t('预登记已撤销。'));
      } catch (error) {
        if (signal.aborted) return;
        setNotice(status(error) === 409 || status(error) === 404
          ? t('记录已变化，请核对更新后的列表。')
          : t('无法确认操作结果，请先核对列表再试。'));
      }
      if (!signal.aborted) {
        await reload(signal);
        if (!signal.aborted) requestAnimationFrame(() => title.current?.focus());
      }
    }),
  });

  return (
    <Card className="plugin-account-pre-enrollments">
      <h2 ref={title} tabIndex={-1}>{t('插件账号预登记')}</h2>
      <p>{t('这里只保存账号预登记，不验证发布者签名，不保存凭据，也不会运行插件或接入路由。')}</p>
      <div role="status" aria-live="polite">{notice}</div>
      {state.kind === 'loading' && <SkeletonList rows={3} />}
      {state.kind === 'disabled' && <p>{t('当前部署未启用本地账号预登记。')}</p>}
      {state.kind === 'error' && <p role="alert">{t('无法读取账号预登记。')}</p>}
      {state.kind !== 'loading' && <Button variant="outline" size="sm" disabled={pending} onClick={() => { const signal = controller.current?.signal; if (signal) void reload(signal); }}>{t('刷新列表')}</Button>}
      {state.kind === 'ready' && <>
        {state.accounts.length === 0 ? <p>{t('暂无账号预登记。')}</p> : (
          <ul className="plugin-account-rows">
            {state.accounts.map(account => <li key={account.id}>
              <div><strong>{account.source_lock.id} · {account.source_lock.version}</strong><br /><code>{account.id}</code></div>
              <span>{account.status === 'revoked' ? t('已撤销') : t('已预登记 · 未启用')}</span>
              {account.status === 'pre_enrolled' && <Button variant="outline" size="sm" disabled={pending} onClick={() => confirmRevoke(account)}>{t('撤销预登记')}</Button>}
            </li>)}
          </ul>
        )}
        {sources.kind === 'idle' || sources.kind === 'error' ? (
          <>
            {sources.kind === 'error' && <p role="alert">{t('无法读取已记录的来源。')}</p>}
            <Button variant="outline" size="sm" disabled={pending} onClick={() => void loadSources()}>{t('读取已记录的来源')}</Button>
          </>
        ) : sources.kind === 'loading' ? <SkeletonList rows={1} /> : sources.locks.length === 0 ? (
          <>
            <p>{t('没有可用的来源记录。请先在插件目录记录离线证据。')}</p>
            <Button variant="outline" size="sm" disabled={pending} onClick={() => void loadSources()}>{t('读取已记录的来源')}</Button>
          </>
        ) : (
          <div className="plugin-account-source">
            <Select label={t('来源记录')} value={selected} disabled={pending} onChange={event => setSelected(event.target.value)}>
              <option value="">{t('选择已记录的来源')}</option>
              {sources.locks.map((entry, index) => <option key={`${entry.id}:${entry.version}:${entry.target}`} value={String(index)}>{entry.id} · {entry.version} · {entry.archive_sha256.slice(0, 12)}</option>)}
            </Select>
            <Button size="sm" loading={pending} disabled={!lock} onClick={create}>{t('保存预登记')}</Button>
          </div>
        )}
      </>}
      <ConfirmDialog state={confirm} onClose={() => setConfirm(null)} />
    </Card>
  );
}
