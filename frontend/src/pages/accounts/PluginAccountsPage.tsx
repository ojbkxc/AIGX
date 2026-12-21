import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Plus, RefreshCw, Search } from 'lucide-react';
import Button from '../../components/ui/Button';
import Skeleton from '../../components/ui/Skeleton';
import ConfirmDialog, { type ConfirmState } from '../../components/ConfirmDialog';
import {
  batchAccounts, cancelSession, failureBlockers, failureStatus, discoverLoginMethods, importCredential,
  linkPrivateCatalog, listProviderAccounts, reorderAccounts, runAccountAction, startLogin,
  stepSession, updateAccountLabel,
} from './api';
import { isLoginMethod, readAccountList, type Account, type BatchActionKind } from './types';
import {
  displayName, groupByProvider, matchesAccount, moveWithinProviderGroup,
  rowsByProvider, selectionSummary, statusCounts,
} from './mappers';
import AccountTable, { type RowActionHandlers } from './AccountTable';
import AccountSettingsDialog from './AccountSettingsDialog';
import AddAccountDialog from './AddAccountDialog';
import LoginPanel, { type LoginPanelState } from './LoginPanel';
import './accounts.css';

type LoadState =
  | { kind: 'loading' }
  | { kind: 'disabled' }
  | { kind: 'error' }
  | { kind: 'ready'; accounts: Account[]; unsupported: Set<string> };

function loginMethodIndex(method: { method_index?: number }): number {
  return typeof method.method_index === 'number' ? method.method_index : 0;
}

const STATUS_FILTERS = [
  { value: '', label: '全部' },
  { value: 'active', label: '已授权' },
  { value: 'pending_login', label: '待登录' },
  { value: 'disabled', label: '已停用' },
  { value: 'revoked', label: '已撤销' },
] as const;

/**
 * 「账号」页（`/channels?tab=provider-accounts`）—— 照 A2A v3.7.4 accounts 页 1:1：
 * 工具条（提供商 / 搜索 / 状态分段）+ 批量条（全选 / 批量启用·停用·撤销 / 折叠分组）+
 * 按 provider 分带的账号表（选择 / 顺序 / 账号 / 状态 / 有效期 / 模型目录 / 操作）+
 * 添加账号向导与账号设置弹窗。数据全部来自 AIGX 真实接口 `/api/plugins/provider-accounts*`；
 * AIGX 没有的能力（代理 / 连接数 / 限流 / 余额 / 今日消耗 / 自定义分组 / 隐藏账号 /
 * 列设置 / 导入导出 / 签到）不渲染、不伪造。
 */
export default function PluginAccountsPage() {
  const { t, i18n } = useTranslation();
  const [state, setState] = useState<LoadState>({ kind: 'loading' });
  const [provider, setProvider] = useState('');
  const [status, setStatus] = useState('');
  const [query, setQuery] = useState('');
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState('');
  const [addOpen, setAddOpen] = useState(false);
  const [confirm, setConfirm] = useState<ConfirmState | null>(null);
  const [login, setLogin] = useState<LoginPanelState>({ kind: 'idle' });
  const [settingsFor, setSettingsFor] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const controller = useRef<AbortController | null>(null);
  const working = useRef(false);
  const reloadToken = useRef(0);

  const load = useCallback(async (signal: AbortSignal) => {
    const token = ++reloadToken.current;
    setState(current => (current.kind === 'ready' ? current : { kind: 'loading' }));
    try {
      const { accounts } = await listProviderAccounts(signal);
      const parsed = readAccountList(accounts);
      if (!signal.aborted && token === reloadToken.current) {
        setState({ kind: 'ready', accounts: parsed.accounts, unsupported: parsed.unsupported });
      }
    } catch (error) {
      if (!signal.aborted && token === reloadToken.current) {
        setState({ kind: failureStatus(error) === 503 ? 'disabled' : 'error' });
      }
    }
  }, []);

  useEffect(() => {
    const active = new AbortController();
    controller.current = active;
    void load(active.signal);
    return () => { active.abort(); controller.current = null; };
  }, [load]);

  const refresh = () => {
    const signal = controller.current?.signal;
    if (signal) void load(signal);
  };

  const mutate = async (action: (signal: AbortSignal) => Promise<string | void>) => {
    const signal = controller.current?.signal;
    if (!signal || signal.aborted || working.current) return;
    working.current = true;
    setPending(true);
    setNotice('');
    try {
      const message = await action(signal);
      if (!signal.aborted && typeof message === 'string') setNotice(message);
    } catch (error) {
      if (!signal.aborted) setNotice(describeFailure(error));
    } finally {
      working.current = false;
      if (!signal.aborted) setPending(false);
    }
    if (!signal.aborted) await load(signal);
  };

  const describeFailure = (error: unknown): string => {
    const blockers = failureBlockers(error);
    if (blockers.includes('runner_unavailable')) return t('运行器尚未就绪，无法完成该操作。');
    if (blockers.includes('login_cancelled')) return t('登录已取消，未保存凭据。');
    if (blockers.includes('login_timed_out')) return t('插件登录超时，未保存凭据。');
    if (blockers.includes('plugin_login_failed')) return t('插件授权失败，未保存凭据。');
    if (blockers.includes('login_busy')) return t('该账号已有进行中的插件操作，请稍候。');
    if (failureStatus(error) === 409) return t('账号已变化或当前状态不允许此操作，请刷新后重试。');
    if (failureStatus(error) === 404) return t('账号不存在或已不属于当前范围。');
    return t('无法确认操作结果，请先核对列表再试。');
  };

  const accounts = useMemo(() => (state.kind === 'ready' ? state.accounts : []), [state]);
  const groups = useMemo(() => groupByProvider(accounts), [accounts]);
  const visible = useMemo(() => accounts.filter(account =>
    matchesAccount(account, { provider: provider || undefined, status, query })), [accounts, provider, status, query]);
  const rows = useMemo(() => rowsByProvider(visible), [visible]);
  const orderedRows = useMemo(() => rowsByProvider(accounts), [accounts]);
  const counts = useMemo(() => statusCounts(visible), [visible]);
  const selection = useMemo(() => selectionSummary(visible, selected), [visible, selected]);
  const settingsAccount = useMemo(
    () => accounts.find(account => account.id === settingsFor) ?? null,
    [accounts, settingsFor],
  );

  const togglePick = (accountId: string, next: boolean) => {
    setSelected(previous => {
      const nextSet = new Set(previous);
      if (next) nextSet.add(accountId);
      else nextSet.delete(accountId);
      return nextSet;
    });
  };

  const setAllPicked = (ids: readonly string[], next: boolean) => {
    setSelected(previous => {
      const nextSet = new Set(previous);
      for (const id of ids) {
        if (next) nextSet.add(id);
        else nextSet.delete(id);
      }
      return nextSet;
    });
  };

  const toggleAllVisible = (next: boolean) => setAllPicked(visible.map(account => account.id), next);
  const clearSelection = () => setSelected(new Set());

  const move = (accountId: string, delta: -1 | 1) => {
    const queue = moveWithinProviderGroup(accounts, accountId, delta);
    if (!queue) return;
    void mutate(async signal => {
      await reorderAccounts(signal, queue);
    });
  };

  const confirmRevoke = (account: Account) => setConfirm({
    title: t('撤销上游账号'),
    message: (
      <>
        <p>{t('撤销后将销毁服务端凭据并立即取消新派发资格，此操作不可恢复。')}</p>
        <strong>{displayName(account)}</strong><br />
        <strong>{[account.channel_id, account.provider].filter(Boolean).join(' · ')}</strong><br />
        <code>{account.id}</code>
      </>
    ),
    confirmText: t('撤销上游账号'),
    danger: true,
    onConfirm: () => {
      setConfirm(null);
      setSettingsFor(null);
      void mutate(async signal => {
        await runAccountAction(signal, account, 'revoke');
        return t('账号已撤销，服务端凭据已销毁。');
      });
    },
  });

  const confirmBatch = () => {
    const items = accounts.filter(account => selected.has(account.id));
    if (!items.length) return;
    setConfirm({
      title: t('批量撤销'),
      message: (
        <>
          <p>{t('将撤销 {{n}} 个账号：服务端凭据被销毁、取消新派发资格，且不可恢复。', { n: items.length })}</p>
          <code>{items.map(account => displayName(account)).join('、')}</code>
        </>
      ),
      confirmText: t('批量撤销'),
      danger: true,
      onConfirm: () => {
        setConfirm(null);
        runBatch('revoke', items);
      },
    });
  };

  const runBatch = (action: BatchActionKind, items: Account[]) => {
    void mutate(async signal => {
      const outcomes = await batchAccounts(
        signal,
        action,
        items.map(item => ({ id: item.id, expectedRevision: item.revision })),
      );
      const ok = outcomes.filter(row => row.ok).length;
      const failed = outcomes.length - ok;
      const failedNames = outcomes.filter(row => !row.ok).map(row => row.id);
      if (failed === 0) {
        clearSelection();
        return t('批量操作完成：{{n}} 个账号已处理。', { n: ok });
      }
      return t('批量操作完成：{{ok}} 个成功，{{failed}} 个失败（{{names}}）。', { ok, failed, names: failedNames.join('、') });
    });
  };

  const saveLabel = (account: Account, label: string) => {
    void mutate(async signal => {
      await updateAccountLabel(signal, account, label.trim() === '' ? null : label.trim());
      setSettingsFor(null);
      return t('备注名已保存。');
    });
  };

  const closeLogin = () => setLogin({ kind: 'idle' });

  const openLogin = (account: Account) => {
    if (working.current) return;
    setLogin({ kind: 'discovering', accountId: account.id });
    const signal = controller.current?.signal;
    if (!signal || signal.aborted) return;
    setPending(true);
    setNotice('');
    void discoverLoginMethods(signal, account.id).then(
      methods => {
        if (signal.aborted) return;
        if (methods.length > 0 && methods.length <= 16 && methods.every(isLoginMethod) &&
            new Set(methods.map(method => isLoginMethod(method) ? method.method_index : -1)).size === methods.length) {
          setLogin({
            kind: 'picking', accountId: account.id, revision: account.revision,
            generation: account.generation, methods: methods.filter(isLoginMethod),
          });
          return;
        }
        setLogin({ kind: 'error', accountId: account.id, message: t('无法确认此账号的登录方式，未开始授权。') });
      },
      error => {
        if (signal.aborted) return;
        setLogin({
          kind: 'error', accountId: account.id,
          message: failureBlockers(error).includes('runner_unavailable')
            ? t('运行器尚未就绪，无法开始授权登录。')
            : t('无法确认此账号的登录方式，未开始授权。'),
        });
      },
    ).finally(() => { if (!signal.aborted) setPending(false); });
  };

  const startMethod = (accountId: string, methodIndex: number, inputs: Record<string, string>, mode?: string) => {
    const account = accounts.find(item => item.id === accountId);
    if (!account) return;
    void mutate(async signal => {
      const result = await startLogin(signal, account, { methodIndex, inputs, mode });
      if (result.outcome === 'challenge') return t('已开始授权登录，请按页面提示手动操作。');
      closeLogin();
      return t('授权登录已完成，服务端凭据已保存。');
    });
  };

  const importMethod = (accountId: string, methodIndex: number, inputs: Record<string, string>, desktop: boolean) => {
    const account = accounts.find(item => item.id === accountId);
    if (!account) return;
    void mutate(async signal => {
      await importCredential(signal, account, desktop
        ? { source: 'desktop' }
        : { source: 'manual', methodIndex, inputs });
      closeLogin();
      return t('凭据已导入并保存到服务端。');
    });
  };

  const runStep = (accountId: string, action: 'submit' | 'poll' | 'callback' | 'sms_send' | 'sms_verify', values: Record<string, string>, callbackUrl?: string) => {
    const account = accounts.find(item => item.id === accountId);
    if (!account?.login_session) return;
    void mutate(async signal => {
      const result = await stepSession(signal, account, account.login_session!, action, values, callbackUrl);
      if (result.outcome === 'authorized') {
        closeLogin();
        return t('授权登录已完成，服务端凭据已保存。');
      }
      return action === 'sms_send' ? t('验证码已发送，请查收短信。')
        : action === 'sms_verify' ? t('已提交验证码，请按页面提示继续操作。')
          : t('已提交，请按新的纯文本提示继续操作。');
    });
  };

  const cancelLogin = (accountId: string) => {
    const account = accounts.find(item => item.id === accountId);
    if (!account?.login_session) return;
    void mutate(async signal => {
      await cancelSession(signal, account, account.login_session!);
      closeLogin();
      return t('登录会话已取消。');
    });
  };

  const loginPanelFor = (account: Account): JSX.Element | null => {
    if (state.kind !== 'ready') return null;
    const session = account.login_session;
    const selectedLogin = login.kind === 'picking' && login.accountId === account.id &&
      login.revision === account.revision && login.generation === account.generation;
    const discovering = login.kind === 'discovering' && login.accountId === account.id;
    const errored = login.kind === 'error' && login.accountId === account.id;
    if (!session && !selectedLogin && !discovering && !errored) return null;
    return (
      <LoginPanel
        accountId={account.id}
        state={session ? { kind: 'idle' } : login}
        session={session}
        disabled={pending}
        onStart={(id, method, inputs) => startMethod(id, loginMethodIndex(method), inputs, method.browser_mode === 'external' ? 'external' : undefined)}
        onImport={(id, method, inputs) => importMethod(id, loginMethodIndex(method), inputs, method.kind === 'desktop')}
        onStep={runStep}
        onCancel={cancelLogin}
        onClose={closeLogin}
      />
    );
  };

  const handlers: RowActionHandlers = {
    onLogin: account => openLogin(account),
    onRenew: account => void mutate(async signal => {
      await runAccountAction(signal, account, 'renew');
      return t('账号授权已续期，服务端凭据版本已更新。');
    }),
    onRevoke: account => confirmRevoke(account),
    onCancelLogin: account => {
      if (account.login_session) void mutate(async signal => {
        await cancelSession(signal, account, account.login_session!);
        return t('登录会话已取消。');
      });
    },
    onToggleStatus: (account, nextEnabled) => void mutate(async signal => {
      await runAccountAction(signal, account, nextEnabled ? 'enable' : 'disable');
      return nextEnabled ? t('账号已重新启用。') : t('账号已停用，新派发资格已取消。');
    }),
    onSettings: account => setSettingsFor(account.id),
    onTogglePick: togglePick,
    onMove: move,
    onToggleGroup: target => {
      setCollapsed(previous => {
        const nextSet = new Set(previous);
        if (nextSet.has(target)) nextSet.delete(target);
        else nextSet.add(target);
        return nextSet;
      });
    },
  };

  const allCollapsed = rows.length > 0 && rows.every(row => collapsed.has(row.provider));
  const locale = i18n.language || 'zh';
  const filterActive = provider !== '' || status !== '' || query.trim() !== '';

  return (
    <section className="pa-page" aria-label={t('插件账号')}>
      <header className="pa-toolbar">
        <div className="pa-toolbar-title">
          <h2>{t('插件账号')}</h2>
          <p>{t('上游供应商账号绑定到已安装插件，凭据只以加密引用保存在服务端，不会返回浏览器、日志或路由快照。')}</p>
        </div>
        <div className="pa-toolbar-actions">
          <Button variant="outline" size="sm" disabled={pending || state.kind === 'loading'} onClick={refresh}>
            <RefreshCw size={14} aria-hidden /> {t('刷新')}
          </Button>
          <Button size="sm" disabled={pending || state.kind !== 'ready'} onClick={() => setAddOpen(true)}>
            <Plus size={14} aria-hidden /> {t('添加账号')}
          </Button>
        </div>
      </header>

      <div className="pa-filters">
        <select className="pa-input pa-status-filter" aria-label={t('按提供商筛选')}
          value={provider} onChange={event => setProvider(event.target.value)}>
          <option value="">{t('全部（{{n}}）', { n: accounts.length })}</option>
          {groups.map(group => (
            <option key={group.provider} value={group.provider}>
              {group.provider}（{group.total}）
            </option>
          ))}
        </select>
        <label className="pa-search">
          <Search size={14} aria-hidden />
          <input
            value={query}
            placeholder={t('账号名 / 租户 / 来源')}
            aria-label={t('搜索账号')}
            onChange={event => setQuery(event.target.value)}
          />
        </label>
        <div className="pa-segments" role="group" aria-label={t('按状态筛选')}>
          {STATUS_FILTERS.map(item => (
            <button key={item.value} type="button"
              className="pa-segment" aria-pressed={status === item.value}
              onClick={() => setStatus(item.value)}>
              {t(item.label)}
              {item.value === '' ? <span aria-hidden>{counts.all}</span>
                : <span aria-hidden>{counts[item.value as keyof typeof counts]}</span>}
            </button>
          ))}
        </div>
      </div>

      <div role="status" aria-live="polite" className="pa-notice">{notice}</div>

      {state.kind === 'ready' && (selection.somePicked || selected.size > 0) && (
        <div className="pa-batch" role="group" aria-label={t('批量操作')}>
          <label className="pa-batch-all">
            <input
              type="checkbox"
              checked={selection.allPicked}
              ref={node => { if (node) node.indeterminate = selection.somePicked; }}
              disabled={visible.length === 0 || pending}
              aria-label={t('选择当前显示的账号')}
              onChange={event => toggleAllVisible(event.target.checked)}
            />
            <span>{t('已选 {{n}} / 共 {{total}} 个', { n: selected.size, total: accounts.length })}</span>
          </label>
          <Button size="xs" variant="ghost" disabled={pending} onClick={clearSelection}>{t('取消选择')}</Button>
          {filterActive && (
            <Button size="xs" variant="ghost" onClick={() => { setProvider(''); setStatus(''); setQuery(''); }}>
              {t('清除筛选')}
            </Button>
          )}
          <div className="pa-batch-actions">
            <Button size="xs" variant="outline"
              title={allCollapsed ? t('展开全部分组') : t('折叠全部分组（只留组头）')}
              disabled={rows.length === 0}
              onClick={() => setCollapsed(allCollapsed ? new Set() : new Set(rows.map(row => row.provider)))}>
              {allCollapsed ? t('展开') : t('折叠')}
            </Button>
            <Button size="xs" variant="outline" disabled={pending || selected.size === 0}
              onClick={() => runBatch('enable', accounts.filter(account => selected.has(account.id)))}>
              {t('批量启用')}
            </Button>
            <Button size="xs" variant="outline" disabled={pending || selected.size === 0}
              onClick={() => runBatch('disable', accounts.filter(account => selected.has(account.id)))}>
              {t('批量停用')}
            </Button>
            <Button size="xs" variant="danger" disabled={pending || selected.size === 0}
              onClick={() => confirmBatch()}>
              {t('批量撤销')}
            </Button>
          </div>
        </div>
      )}

      {state.kind === 'loading' && (
        <div className="pa-loading"><Skeleton height={90} /><Skeleton height={90} /><Skeleton height={90} /></div>
      )}
      {state.kind === 'disabled' && <p className="pa-empty">{t('当前部署未启用本地插件账号保管。')}</p>}
      {state.kind === 'error' && (
        <div className="pa-empty">
          <p role="alert">{t('无法读取插件账号。')}</p>
          <Button size="sm" variant="outline" onClick={refresh}>{t('重试')}</Button>
        </div>
      )}

      {state.kind === 'ready' && (
        accounts.length === 0 ? (
          <div className="pa-empty">
            <p>{t('暂无账号，请点击右上角「添加账号」')}</p>
            <Button size="sm" onClick={() => setAddOpen(true)}>{t('添加账号')}</Button>
          </div>
        ) : visible.length === 0 ? (
          <div className="pa-empty" role="status">
            <p>{t('当前筛选条件下没有账号')}</p>
            {filterActive && (
              <Button size="sm" variant="ghost" onClick={() => { setProvider(''); setStatus(''); setQuery(''); }}>
                {t('清除筛选')}
              </Button>
            )}
          </div>
        ) : (
          <AccountTable
            rows={rows}
            orderedRows={orderedRows}
            counts={counts}
            pending={pending}
            locale={locale}
            handlers={handlers}
            loginPanelFor={loginPanelFor}
            unsupported={state.unsupported}
            selected={selected}
            collapsed={collapsed}
          />
        )
      )}

      <AddAccountDialog
        open={addOpen}
        accounts={accounts}
        onClose={() => setAddOpen(false)}
        onCreated={message => {
          setNotice(message);
          refresh();
        }}
      />
      <AccountSettingsDialog
        account={settingsAccount}
        pending={pending}
        onClose={() => setSettingsFor(null)}
        onSaveLabel={saveLabel}
        onRevoke={account => confirmRevoke(account)}
        onLinkCatalog={account => setConfirm({
          title: t('创建并关联模型目录'),
          message: (
            <>
              <p>{t('为此账号创建新的私有模型目录。保留现有凭据，不会启用插件或发布模型。')}</p>
              <strong>{displayName(account)}</strong><br />
              <strong>{[account.channel_id, account.provider].filter(Boolean).join(' · ')}</strong>
            </>
          ),
          confirmText: t('创建并关联模型目录'),
          onConfirm: () => {
            setConfirm(null);
            setSettingsFor(null);
            void mutate(async signal => {
              await linkPrivateCatalog(signal, account);
              return t('已关联新的私有模型目录，未发布模型。');
            });
          },
        })}
      />
      <ConfirmDialog state={confirm} onClose={() => setConfirm(null)} />
    </section>
  );
}
