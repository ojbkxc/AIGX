import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Plus, RefreshCw, Search } from 'lucide-react';
import Button from '../../components/ui/Button';
import Skeleton from '../../components/ui/Skeleton';
import ConfirmDialog, { type ConfirmState } from '../../components/ConfirmDialog';
import {
  cancelSession, failureBlockers, failureStatus, discoverLoginMethods, importCredential,
  linkPrivateCatalog, listProviderAccounts, runAccountAction, startLogin, stepSession,
} from './api';
import { isLoginMethod, readAccountList, type Account } from './types';
import {
  groupByProvider, matchesAccount, rowsByProvider, statusCounts,
} from './mappers';
import ProviderAccountRail, { type RailValue } from './ProviderAccountRail';
import AccountTable, { type RowActionHandlers } from './AccountTable';
import AddAccountDialog from './AddAccountDialog';
import LoginPanel, { type LoginPanelState } from './LoginPanel';
import './accounts.css';

type LoadState =
  | { kind: 'loading' }
  | { kind: 'disabled' }
  | { kind: 'error' }
  | { kind: 'ready'; accounts: Account[]; unsupported: Set<string> };

/**
 * 「账号」页（`/channels?tab=provider-accounts`）—— 照 A2A v3.7.4 accounts 页的 IA：
 * 左提供商 rail + 账号列表（状态 / 凭据 / 到期 / 动作）+ 添加账号 + 登录面板。
 *
 * 数据全部来自 AIGX 真实接口 `/api/plugins/provider-accounts*`；AIGX 没有的
 * 能力（桌面启动 / 远端服务器 / Codex 切换 / 透支 / Token 用量）不渲染。
 */
function loginMethodIndex(method: { method_index?: number }): number {
  return typeof method.method_index === 'number' ? method.method_index : 0;
}

export default function PluginAccountsPage() {
  const { t, i18n } = useTranslation();
  const [state, setState] = useState<LoadState>({ kind: 'loading' });
  const [provider, setProvider] = useState<RailValue>('all');
  const [status, setStatus] = useState('');
  const [query, setQuery] = useState('');
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState('');
  const [addOpen, setAddOpen] = useState(false);
  const [confirm, setConfirm] = useState<ConfirmState | null>(null);
  const [login, setLogin] = useState<LoginPanelState>({ kind: 'idle' });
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
    matchesAccount(account, { provider: provider === 'all' ? undefined : provider, status, query })), [accounts, provider, status, query]);
  const rows = useMemo(() => rowsByProvider(visible), [visible]);
  const counts = useMemo(() => statusCounts(visible), [visible]);

  const handlers: RowActionHandlers = {
    onLogin: account => openLogin(account),
    onRenew: account => void mutate(async signal => {
      await runAccountAction(signal, account, 'renew');
      return t('账号授权已续期，服务端凭据版本已更新。');
    }),
    onDisable: account => void mutate(async signal => {
      await runAccountAction(signal, account, 'disable');
      return t('账号已停用，新派发资格已取消。');
    }),
    onEnable: account => void mutate(async signal => {
      await runAccountAction(signal, account, 'enable');
      return t('账号已重新启用。');
    }),
    onRevoke: account => setConfirm({
      title: t('撤销上游账号'),
      message: (
        <>
          <p>{t('撤销后将销毁服务端凭据并立即取消新派发资格，此操作不可恢复。')}</p>
          <strong>{account.source_lock.id} · {account.source_lock.version}</strong><br />
          <strong>{account.channel_id} · {account.provider}</strong><br />
          <code>{account.id}</code>
        </>
      ),
      confirmText: t('撤销上游账号'),
      danger: true,
      onConfirm: () => {
        setConfirm(null);
        void mutate(async signal => {
          await runAccountAction(signal, account, 'revoke');
          return t('账号已撤销，服务端凭据已销毁。');
        });
      },
    }),
    onCancelLogin: account => {
      if (account.login_session) void mutate(async signal => {
        await cancelSession(signal, account, account.login_session!);
        return t('登录会话已取消。');
      });
    },
    onLinkCatalog: account => setConfirm({
      title: t('创建并关联模型目录'),
      message: (
        <>
          <p>{t('为此账号创建新的私有模型目录。保留现有凭据，不会启用插件或发布模型。')}</p>
          <strong>{account.source_lock.id} · {account.source_lock.version}</strong><br />
          <strong>{account.channel_id} · {account.provider}</strong>
        </>
      ),
      confirmText: t('创建并关联模型目录'),
      onConfirm: () => {
        setConfirm(null);
        void mutate(async signal => {
          await linkPrivateCatalog(signal, account);
          return t('已关联新的私有模型目录，未发布模型。');
        });
      },
    }),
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
    const selected = login.kind === 'picking' && login.accountId === account.id &&
      login.revision === account.revision && login.generation === account.generation;
    const discovering = login.kind === 'discovering' && login.accountId === account.id;
    const errored = login.kind === 'error' && login.accountId === account.id;
    if (!session && !selected && !discovering && !errored) return null;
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

  const locale = i18n.language || 'zh';
  const emptyReason = provider !== 'all' || status || query;

  return (
    <section className="pa-page" aria-label={t('插件账号')}>
      <header className="pa-toolbar">
        <div className="pa-toolbar-title">
          <h2>{t('插件账号')}</h2>
          <p>{t('上游供应商账号绑定到插件渠道，凭据只以加密引用保存在服务端，不会返回浏览器、日志或路由快照。')}</p>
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

      <div role="status" aria-live="polite" className="pa-notice">{notice}</div>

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
        <div className="pa-layout">
          <aside className="pa-rail-col">
            <ProviderAccountRail
              groups={groups}
              total={accounts.length}
              active={provider}
              onChange={setProvider}
              busy={pending}
            />
          </aside>
          <div className="pa-main">
            <div className="pa-filters">
              <label className="pa-search">
                <Search size={14} aria-hidden />
                <input
                  value={query}
                  placeholder={t('搜索渠道 / 租户 / 来源')}
                  aria-label={t('搜索账号')}
                  onChange={event => setQuery(event.target.value)}
                />
              </label>
              <select className="pa-input pa-status-filter" aria-label={t('按状态筛选')}
                value={status} onChange={event => setStatus(event.target.value)}>
                <option value="">{t('全部状态')}</option>
                <option value="active">{t('已授权')}</option>
                <option value="pending_login">{t('待登录')}</option>
                <option value="disabled">{t('已停用')}</option>
                <option value="revoked">{t('已撤销')}</option>
              </select>
            </div>

            {accounts.length === 0 ? (
              <div className="pa-empty">
                <p>{t('暂无插件上游账号。')}</p>
                <Button size="sm" onClick={() => setAddOpen(true)}>{t('添加账号')}</Button>
              </div>
            ) : visible.length === 0 ? (
              <p className="pa-empty" role="status">
                {emptyReason ? t('没有匹配当前筛选的账号。') : t('暂无插件上游账号。')}
              </p>
            ) : (
              <AccountTable
                rows={rows}
                counts={counts}
                pending={pending}
                locale={locale}
                handlers={handlers}
                loginPanelFor={loginPanelFor}
                unsupported={state.unsupported}
              />
            )}
          </div>
        </div>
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
      <ConfirmDialog state={confirm} onClose={() => setConfirm(null)} />
    </section>
  );
}
