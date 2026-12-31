import { batchAccountName, maskedBatchAccountName, matchesMaskedAccount, readBatchAccountMask } from './batchAccountIdentity';
import { updateAccountConfig } from './api';
import { AUTH } from '../../lib/storage-keys';
import { getString } from '../../lib/storage';
import { accountStatusLabel } from '../../lib/pluginStatus';
import { authHeaders, getToken, handleUnauthorized } from '../../api/auth-session';
import {
   AccountGroupFacet, inAccountGroup } from './AccountGroupFacet';
import { restoreHiddenQueueSlots, useAccountPluginAvailability } from './AccountPluginAvailability';
import { HiddenAccountsNotice } from './HiddenAccountsDrawer';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { legacyReviewReturn, matchesRegistryTarget, registryAccountFromQuery, type RegistryCheckinTarget } from '../../lib/registryCheckinNavigation';
import { useTranslation } from 'react-i18next';
import { Plus, RefreshCw, Search } from 'lucide-react';
import Button from '../../components/ui/Button';
import Skeleton from '../../components/ui/Skeleton';
import ConfirmDialog, { type ConfirmState } from '../../components/ConfirmDialog';
import { useToast } from '../../components/Toast';
import {
  batchAccounts, cancelSession, deleteProviderAccount, failureBlockers, failureStatus, discoverLoginMethods, getProviderAccount,
  importCredential, linkPrivateCatalog, listProviderAccounts, queryProviderUsage, querySingleAccountUsage, reorderAccounts,
  runAccountAction, startLogin, stepSession, updateAccountMeta, type ProviderUsageItem,
  refreshProviderAccount, refreshExpiringAccounts, exportAccountFiles,
  probeRevealCredentials, revealCredentials, getUsageSnapshot, type RevealedCredential,
  listAccountConnections, listAccountGroups, getProviderGroups, refreshLoginPrompts, type ProviderGroups, type AccountGroup, type StepAction, type UsageSnapshot,
} from './api';
import { isLoginMethod, readAccountList, UUID, type Account, type BatchActionKind, type LoginMethodPrompt, type Session } from './types';
import {
  customGroups, displayName, formatDateTime, groupByProvider, hiddenSelectionIds, matchesAccount, moveToAccountAnchor, moveWithinProviderGroup,
  rowsByProvider, selectionSummary, statusCounts,
} from './mappers';
import { AccountMobileEvidenceFilters, AccountMobileEmpty, AccountMobileFilters, useAccountMobile } from './AccountMobileView';
import { useExpiryClock } from './useExpiryClock';
import { hasBalanceReading, mobileExpiry, noMobileFacets } from './mobileAccountFacets';
import AccountTable, { type RowActionHandlers } from './AccountTable';
import { canRenew, confirmedRenewal, renewSelected } from './renewSelected';
import { deleteSelected } from './deleteSelected';
import { AccountProviderFilter } from './AccountListControls';
import { downloadAccountMetadata } from './accountMetadataExport';
import { useRpmEvidence, type RpmFacet } from './useRpmEvidence';
import SelectedUsageQuery from './SelectedUsageQuery';
import AccountSettingsDialog from './AccountSettingsDialog';
import CreditSplitPanel from './CreditSplitPanel';
import AddAccountDialog from './AddAccountDialog';
import BatchActionsDialog from './BatchActionsDialog';
import { BalanceQueryScheduleModal } from '../../components/BalanceQuerySchedulePanel';
import AccountWarmupDialog from './AccountWarmupDialog';
import GroupSettingsDialog from './GroupSettingsDialog';
import { validProviderGroups } from './groups/ProviderGroupsPanel';
import RevealCredentialsDialog from './RevealCredentialsDialog';
import { declaredMethodList, type DeclaredMethod } from './addAccountDeclaredFields';
import LoginPanel, { type LoginFilePayload, type LoginPanelState } from './LoginPanel';
import { matchedUsage, usageReason, usageSummary } from './safeUsageReadings';
import './accounts.css';

/** 自动刷新间隔（A2A 有 SSE；AIGX 后端未提供事件流，按 accounts-api 契约 5–10s 轮询）。 */
const AUTO_REFRESH_MS = 10_000;
const AUTO_REFRESH_KEY = 'aigx-accounts-auto-refresh';

function readAutoRefresh(): boolean {
  try { return localStorage.getItem(AUTO_REFRESH_KEY) !== '0'; } catch { return true; }
}

type LoadState =
  | { kind: 'loading' }
  | { kind: 'disabled' }
  | { kind: 'error' }
  | { kind: 'ready'; accounts: Account[]; unsupported: Set<string>; stale?: boolean };

type UsageState =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'unsupported'; reason: string }
  | { kind: 'supported'; results: ProviderUsageItem[]; identities: Map<string, string> }
  | { kind: 'error' };

/**
 * 账号级活跃连接数读数：`map` 只含接口列出的（active>0）账号——**不在 map 里显示「—」**，
 * 不补 0；`error` 是读取失败的 HTTP 状态（用于 title 说明原因）。
 */
const usageIdentity = (a: Account) => JSON.stringify([a.tenant_id, a.id, a.provider, a.generation, a.revision]);
const registryTarget = ({ id, tenant_id, provider, generation }: Account): RegistryCheckinTarget =>
  ({ id, tenant_id, provider, generation });
const selectionKey = (a: Account) => JSON.stringify([a.tenant_id, a.id, a.provider, a.generation]);
const confirmedFailed = (r: ProviderUsageItem) => !r.supported &&
  ['timeout','runner_unavailable','query_failed','usage_query_failed'].includes(r.reason ?? '');
type ConnectionsState = { map: ReadonlyMap<string, number> | null; error?: number };

/** 「最近一轮用量快照」（与手动「查询余额」并列，不替换它）。 */
type SnapshotState =
  | { kind: 'loading' }
  | { kind: 'error'; status?: number }
  | { kind: 'ready'; snapshot: UsageSnapshot };

type BatchOutcomeSummary = {
  action: BatchActionKind;
  total: number;
  ok: number;
  conflict: number;
  failed: number;
  /** 被当前筛选隐藏、因此未提交给后端的已选账号数。 */
  untouched: number;
  /** 目标里仍待登录/待人工处理的账号数。 */
  manual: number;
  failedNames: string[];
};

function loginMethodIndex(method: { method_index?: number }): number {
  return typeof method.method_index === 'number' ? method.method_index : 0;
}

const STATUS_FILTERS = [
  { value: '', label: '全部' },
  { value: 'active', label: '已授权' },
  { value: 'pending_login', label: '待登录' },
  { value: 'disabled', label: '已停用' },
  { value: 'revoked', label: '已撤销' },
  { value: 'expired', label: '已过期' },
  { value: 'auth_failed', label: '最近认证会话失败' },
] as const;

export default function PluginAccountsPage() {
  const access = useRef({ token: getToken(), role: getString(AUTH.ROLE) });
  const [epoch, setEpoch] = useState(0);
  const checkAccess = useCallback(() => {
    const token = getToken(), role = getString(AUTH.ROLE);
    if (access.current.token === token && access.current.role === role) return false;
    access.current = { token, role };
    setEpoch(value => value + 1);
    return true;
  }, []);
  useEffect(() => {
    window.addEventListener('storage', checkAccess);
    window.addEventListener('focus', checkAccess);
    checkAccess();
    return () => {
      window.removeEventListener('storage', checkAccess);
      window.removeEventListener('focus', checkAccess);
    };
  }, [checkAccess]);
  // A different principal must start with a completely new workbench (including dialogs).
  return <PluginAccountsWorkbench key={epoch} checkAccess={checkAccess} />;
}

function PluginAccountsWorkbench({ checkAccess }: { checkAccess: () => boolean }) {
  const { t, i18n } = useTranslation();
  const toast = useToast();
  const [searchParams, setSearchParams] = useSearchParams();
  const [state, setState] = useState<LoadState>({ kind: 'loading' });
  const mobile = useAccountMobile();
  const [providers, setProviders] = useState<string[]>([]);
  const provider = providers.length > 1 ? '::multi::' : (providers[0] ?? '');
  const setProvider = (next: string) => setProviders(next ? [next] : []);
  const [mobileFacets, setMobileFacets] = useState(noMobileFacets);
  const mobileFacetCount = mobile ? Number(mobileFacets.expiry !== 'all') + Number(mobileFacets.usage !== 'all') : 0;
  const [status, setStatus] = useState('');
  const [failedUsageOnly, setFailedUsageOnly] = useState(false);
  const [rpmFacet, setRpmFacet] = useState<RpmFacet>('all');
  const [groupFilter, setGroupFilter] = useState('');
  const [presentationGroup, setPresentationGroup] = useState('');
  const [providerGroups, setProviderGroups] = useState<ProviderGroups | null>(null);
  const [query, setQuery] = useState('');
  const [pending, setPending] = useState(false);
  const [maskAccountNames, setMaskAccountNames] = useState(readBatchAccountMask);
  const [selectedUsageBusy, setSelectedUsageBusy] = useState(false);
  const [usage, setUsage] = useState<UsageState>({ kind: 'idle' });
  const [connections, setConnections] = useState<ConnectionsState>({ map: null });
  const [snapshot, setSnapshot] = useState<SnapshotState>({ kind: 'loading' });
  const [accountGroups, setAccountGroups] = useState<AccountGroup[]>([]);
  const [lastBatch, setLastBatch] = useState<BatchOutcomeSummary | null>(null);
  const [notice, setNotice] = useState('');
  const [addOpen, setAddOpen] = useState(false);
  const [existingProviders, setExistingProviders] = useState<Array<{ id?: string; name: string; baseUrl?: string }>>([]);
  const [batchScope, setBatchScope] = useState<{ provider?: string; allowed: Set<string>; picked: Set<string> } | null>(null);
  const [declaredLogin, setDeclaredLogin] = useState<{ provider: string; sourceLock: Account['source_lock']; methods: DeclaredMethod[] } | null>(null);
  const [showPacing, setShowPacing] = useState(false);
  const [warmup, setWarmup] = useState<Account[] | null>(null);
  const [groupSettingsOpen, setGroupSettingsOpen] = useState(false);
  const [reveal, setReveal] = useState<RevealedCredential | null>(null);
  const [autoRefresh, setAutoRefresh] = useState(readAutoRefresh);
  const [addLoginId, setAddLoginId] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<ConfirmState | null>(null);
  const [login, setLogin] = useState<LoginPanelState>({ kind: 'idle' });
  const [smsReceipts, setSmsReceipts] = useState<Record<string, number>>({});
  const [settingsFor, setSettingsFor] = useState<RegistryCheckinTarget | null>(null);
  const [pickedScopes, setPickedScopes] = useState<Set<string>>(new Set());
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const controller = useRef<AbortController | null>(null);
  const listReads = useRef<{ controller: AbortController; pending: Set<string> } | null>(null);
  const working = useRef(false);
  const discoveryRequest = useRef<AbortController | null>(null);
  const reloadToken = useRef(0);
  const receivedListToken = useRef(0);

  useEffect(() => {
    if (!addOpen) return;
    const ac = new AbortController();
    void fetch('/api/channels', {
      method: 'GET',
      headers: authHeaders(),
      signal: ac.signal,
      credentials: 'same-origin',
      cache: 'no-store',
    }).then(async res => {
      if (res.status === 401) {
        handleUnauthorized();
        return;
      }
      if (!res.ok || ac.signal.aborted) return;
      const raw: unknown = await res.json();
      const env = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
      let list: unknown = env;
      if (Array.isArray(env.data)) list = env.data;
      else if (env.data && typeof env.data === 'object' && Array.isArray((env.data as Record<string, unknown>).channels)) {
        list = (env.data as Record<string, unknown>).channels;
      } else if (Array.isArray(env.channels)) list = env.channels;
      if (!Array.isArray(list) || ac.signal.aborted) return;
      const items: Array<{ id?: string; name: string; baseUrl?: string }> = [];
      for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const row = item as Record<string, unknown>;
        const id = typeof row.id === 'string' ? row.id : (typeof row.id === 'number' ? String(row.id) : undefined);
        const name = typeof row.name === 'string' ? row.name : '';
        const baseUrl = typeof row.base_url === 'string' ? row.base_url : (typeof row.baseUrl === 'string' ? row.baseUrl : undefined);
        if (name || baseUrl) items.push({ id, name, baseUrl });
      }
      setExistingProviders(items);
    }).catch(() => {
      /* silently ignore when channels endpoint is unavailable in tests or offline */
    });
    return () => ac.abort();
  }, [addOpen]);

  const load = useCallback(async (scope: AbortSignal, automatic = false) => {
    if (scope.aborted || checkAccess()) return;
    // 手动刷新、写入后重读只取消列表相关请求，不中断登录或用户主动发起的余额查询。
    if (!automatic || !listReads.current || listReads.current.controller.signal.aborted) {
      listReads.current?.controller.abort();
      listReads.current = { controller: new AbortController(), pending: new Set() };
    }
    const { controller: { signal }, pending: inFlight } = listReads.current;
    if (inFlight.has('accounts')) return;
    inFlight.add('accounts');
    const token = ++reloadToken.current;
    setState(current => (current.kind === 'ready' ? current : { kind: 'loading' }));
    // 各辅助读数独立去重。某一路跨过轮询周期时仍接收它的结果，不拖住下一轮账号列表。
    const readOnce = (key: string, read: () => Promise<void>) => {
      if (inFlight.has(key)) return;
      inFlight.add(key);
      void read().finally(() => { inFlight.delete(key); });
    };
    readOnce('connections', () => listAccountConnections(signal).then(
      rows => {
        if (signal.aborted || checkAccess()) return;
        setConnections({ map: new Map(rows.map(row => [row.account_id, row.active])) });
      },
      error => {
        if (signal.aborted || checkAccess()) return;
        // 失败不伪造 0：清空读数，由 title 说明失败原因（带 HTTP 状态）。
        setConnections({ map: null, error: failureStatus(error) });
      },
    ));
    readOnce('usage', () => getUsageSnapshot(signal).then(
      value => {
        if (signal.aborted || checkAccess()) return;
        setSnapshot({ kind: 'ready', snapshot: value });
      },
      error => {
        if (signal.aborted || checkAccess()) return;
        setSnapshot({ kind: 'error', status: failureStatus(error) });
      },
    ));
    readOnce('groups', () => listAccountGroups(signal).then(
      rows => { if (!signal.aborted && !checkAccess()) setAccountGroups(rows); },
      () => { /* 分组名建议读不到就不建议；分组管理弹窗会自己拉并如实报错 */ },
    ));
    readOnce('providers', () => getProviderGroups(signal).then(value => {
      if (signal.aborted || checkAccess()) return;
      if (!validProviderGroups(value)) throw new Error('Invalid presentation groups');
      setProviderGroups(value);
      setPresentationGroup(id => value.groups.some(group => group.id === id) ? id : '');
    }).catch(() => {
      if (signal.aborted || checkAccess()) return;
      setProviderGroups(null);
      setPresentationGroup('');
    }));
    try {
      const { accounts } = await listProviderAccounts(signal);
      const parsed = readAccountList(accounts);
      if (!signal.aborted && token === reloadToken.current) {
        if (checkAccess()) return;
        receivedListToken.current = token;
        setState({ kind: 'ready', accounts: parsed.accounts, unsupported: parsed.unsupported });
      }
    } catch (error) {
      if (!signal.aborted && token === reloadToken.current) {
        if (checkAccess()) return;
        const status = failureStatus(error);
        const transient = status === 408 || status === 429 || status === 500 ||
          status === 502 || status === 504 || (status === undefined && error instanceof TypeError);
        const retain = transient && !!getToken();
        setState(current => retain && current.kind === 'ready' ? { ...current, stale: true } :
          { kind: status === 503 ? 'disabled' : 'error' });
        // Do not reopen a confirmation or credential dialog against a stale revision.
        setConfirm(null); setReveal(null); setSettingsFor(null); setAddOpen(false);
        setGroupSettingsOpen(false); setBatchScope(null); setWarmup(null); setShowPacing(false); setDeclaredLogin(null); setAddLoginId(null);
        setLogin({ kind: 'idle' });
        if (!retain) {
          listReads.current?.controller.abort();
          setConnections({ map: null }); setSnapshot({ kind: 'loading' });
          setUsage({ kind: 'idle' }); setLastBatch(null); setNotice(''); setPickedScopes(new Set());
          setAccountGroups([]); setProviderGroups(null); setPresentationGroup(''); setExistingProviders([]); setSmsReceipts({});
        }
      }
    } finally {
      inFlight.delete('accounts');
    }
  }, [checkAccess]);

  useEffect(() => {
    const active = new AbortController();
    controller.current = active;
    void load(active.signal);
    // 余额列：load() 里读到的最近一轮快照已经回填到 usage 列（snapshotRows），
    // 不在这里再发一次同样的请求。
    return () => {
      active.abort(); listReads.current?.controller.abort(); discoveryRequest.current?.abort(); controller.current = null;
    };
  }, [load]);

  // 自动刷新（A2A 有 SSE；AIGX 后端未提供事件流，按契约 10s 轮询列表；页面隐藏时不刷）。
  useEffect(() => {
    if (!autoRefresh) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'visible' || working.current) return;
      const signal = controller.current?.signal;
      if (signal && !signal.aborted) void load(signal, true);
    }, AUTO_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [autoRefresh, load]);

  const toggleAutoRefresh = () => {
    setAutoRefresh(current => {
      const next = !current;
      try { localStorage.setItem(AUTO_REFRESH_KEY, next ? '1' : '0'); } catch { /* 存储不可用只影响下次打开 */ }
      return next;
    });
  };

  const refresh = () => {
    const signal = controller.current?.signal;
    if (signal) void load(signal);
  };

  const mutate = async (action: (signal: AbortSignal) => Promise<string | void>) => {
    const signal = controller.current?.signal;
    if (!signal || signal.aborted || working.current) return t('账号已变化或当前状态不允许此操作，请刷新后重试。');
    working.current = true;
    setPending(true);
    setNotice('');
    try {
      const message = await action(signal);
      if (!signal.aborted && typeof message === 'string') setNotice(message);
    } catch (error) {
      const message = describeFailure(error);
      if (!signal.aborted) {
        setNotice(message);
        toast(message, 'error');
      }
      return message;
    } finally {
      // Keep the revision-bound action locked until its new session/account is visible.
      if (!signal.aborted) await load(signal);
      working.current = false;
      if (!signal.aborted) setPending(false);
    }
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
  // A login replacement can keep its registry UUID. Neither a checkbox nor an
  // open batch preview should transfer the old operator selection to it.
  const selected = useMemo(() => new Set(accounts.filter(a => pickedScopes.has(selectionKey(a))).map(a => a.id)), [accounts, pickedScopes]);
  useEffect(() => {
    if (state.kind !== 'ready' || state.stale) return;
    const live = new Set(state.accounts.map(selectionKey));
    setPickedScopes(prev => {
      const retained = [...prev].filter(key => live.has(key));
      return retained.length === prev.size ? prev : new Set(retained);
    });
  }, [state]);
  const accountsById = useMemo(() => new Map(accounts.map(account => [account.id, account])), [accounts]);
  const maskOrdinals = useMemo(() => new Map(accounts.map((account, index) => [account.id, index + 1])), [accounts]);
  const namedTarget = (account: Account) => batchAccountName(account, maskAccountNames, maskOrdinals.get(account.id));
  const namedReceipt = (id: string, provider?: string) => {
    if (maskAccountNames) return maskedBatchAccountName(maskOrdinals.get(id));
    const account = accountsById.get(id);
    return account && (provider === undefined || account.provider === provider) ? displayName(account) : id;
  };

  const { shown, hidden, refreshStatus } = useAccountPluginAvailability(accounts);
  const usageRows = useMemo(() => usage.kind === 'supported' ? matchedUsage(accounts.filter(a => usage.identities.get(a.id) === usageIdentity(a)), usage.results) : [], [accounts, usage]);
  // 「最近一轮用量快照」的读数：口径与手动查询一致（同一 matchedUsage + usageSummary），
  // 只是数据来自 snapshot 的 fields；与手动查询并列，不替换它。
  const snapshotRows = useMemo(() => snapshot.kind === 'ready' && snapshot.snapshot.at !== null
    ? matchedUsage(accounts, snapshot.snapshot.results.map(row => ({
      account_id: row.account_id, provider: row.provider, supported: row.supported, reason: row.reason, usage: row.fields, dailyUsage: row.dailyUsage,
    }))).filter(row => row.usage?.generation === accountsById.get(row.account_id)?.generation)
    : [], [accounts, accountsById, snapshot]);
  // 表格 usage 列：手动查询优先；没查过就回退到最近一轮快照的读数（都没有就显示「—」）。
  const tableUsageRows = usage.kind === 'supported' ? usageRows : snapshotRows;
  const tableUsageQueried = usage.kind === 'supported' || snapshotRows.length > 0;
  const inGroup = useMemo(() => shown.filter(a => inAccountGroup(a.group, groupFilter)), [shown, groupFilter]);
  const inPresentationGroup = useMemo(() => inGroup.filter(account => !presentationGroup ||
    (providerGroups && Object.prototype.hasOwnProperty.call(providerGroups.assignments, account.provider) &&
      providerGroups.assignments[account.provider] === presentationGroup)), [inGroup, presentationGroup, providerGroups]);
  const groups = useMemo(() => groupByProvider(inPresentationGroup), [inPresentationGroup]);
  const savedGroups = useMemo(() => [...new Set([...customGroups(shown), ...accountGroups.map(g => g.name)])].sort((a, b) => a.localeCompare(b)), [shown, accountGroups]);
  const facetMatches = useMemo(() => inPresentationGroup.filter(account =>
    (!providers.length || providers.includes(account.provider)) &&
    (maskAccountNames ? matchesMaskedAccount(account, query, maskOrdinals.get(account.id)) : matchesAccount(account, { query }))),
    [inPresentationGroup, providers, query, maskAccountNames, maskOrdinals]);
  const now = useExpiryClock(facetMatches);
  const facetCounts = useMemo(() => ({
    ...statusCounts(facetMatches),
    expired: facetMatches.filter(a => mobileExpiry(a.credential, now) === 'expired').length,
    auth_failed: facetMatches.filter(a => a.latest_auth_session_failure).length,
  }), [facetMatches, now]);
  const failedUsageIds = useMemo(() => new Set(usageRows.filter(r => r.provider && confirmedFailed(r)).map(r=>r.account_id)),[usageRows]);
  const otherFacetRows = useMemo(() => {
    const knownBalance = mobile && mobileFacets.usage !== 'all'
      ? new Set(tableUsageRows.filter(hasBalanceReading).map(row => row.account_id)) : null;
    return facetMatches.filter(account => {
      const expiry = mobileExpiry(account.credential, now);
      const matchesStatus = status === 'expired' ? expiry === 'expired'
        : status === 'auth_failed' ? !!account.latest_auth_session_failure : !status || account.status === status;
      return matchesStatus && (!failedUsageOnly || failedUsageIds.has(account.id)) && (!mobile || (
        (mobileFacets.expiry === 'all' || expiry === mobileFacets.expiry) &&
        (!knownBalance || knownBalance.has(account.id) === (mobileFacets.usage === 'observed'))
      ));
    });
  }, [facetMatches, now, status, mobile, mobileFacets, tableUsageRows, failedUsageOnly, failedUsageIds]);
  const rpmEvidence = useRpmEvidence(otherFacetRows, state.kind !== 'ready' || !!state.stale);
  const matchesRpm = rpmEvidence.matches;
  const visible = useMemo(()=>otherFacetRows.filter(a=>matchesRpm(a, rpmFacet)),[otherFacetRows, matchesRpm, rpmFacet]);
  const retryTargets = visible.filter(a => a.status === 'active' && a.credential.present && failedUsageIds.has(a.id));
  const retryScope = JSON.stringify(retryTargets.map(usageIdentity));
  const currentRetryScope = useRef(retryScope);
  currentRetryScope.current = state.kind === 'ready' && !state.stale ? retryScope : '';
  const [retryBusy, setRetryBusy] = useState(false);
  const retryLock = useRef(false);
  const retryFailedUsage = async () => {
    const signal = controller.current?.signal;
    if (!signal || signal.aborted || retryLock.current || selectedUsageBusy || pending || usage.kind !== 'supported' ||
      !retryTargets.length || retryTargets.length > 32 || checkAccess()) return;
    retryLock.current = true; setRetryBusy(true);
    const receipts = new Map<string, ProviderUsageItem>();
    try {
      for (const account of retryTargets) {
        if (signal.aborted || currentRetryScope.current !== retryScope || checkAccess()) break;
        try {
          const row = await querySingleAccountUsage(signal, account.id);
          if (row.account_id !== account.id || row.provider !== account.provider ||
            (row.supported && (!row.usage || typeof row.usage !== 'object' || Array.isArray(row.usage)))) break;
          receipts.set(account.id, row);
        } catch { break; } // No replay or automatic retry after an unconfirmed request.
      }
      if (!signal.aborted && !checkAccess() && currentRetryScope.current === retryScope) {
        setUsage(current=>current === usage ? { ...usage, results:usage.results.map(r=>receipts.get(r.account_id) ?? r) } : current);
        setNotice(t('已收到重查回执：{{done}} / {{total}}', { done:receipts.size, total:retryTargets.length }));
      }
    } finally {
      retryLock.current=false;
      if (!signal.aborted) setRetryBusy(false);
    }
  };
  const orderedRows = useMemo(() => rowsByProvider(shown), [shown]);
  const rows = useMemo(() => rowsByProvider(visible), [visible]);
  const counts = useMemo(() => statusCounts(visible), [visible]);
  const selection = useMemo(() => selectionSummary(visible, selected), [visible, selected]);
  const hiddenSelected = useMemo(() => hiddenSelectionIds(visible, selected), [visible, selected]);
  const settingsAccount = useMemo(
    () => accounts.find(account => settingsFor !== null && matchesRegistryTarget(account, settingsFor)) ?? null,
    [accounts, settingsFor],
  );

  const toastRef = useRef(toast);
  toastRef.current = toast;
  const handledDeepLinkRef = useRef<string | null>(null);

  useEffect(() => {
    const hasCatalogAccount = searchParams.has('catalogAccount');
    const legacyReview = hasCatalogAccount || searchParams.has('providerAccount');
    const targetId = searchParams.get('account') ?? searchParams.get('catalogAccount') ?? searchParams.get('providerAccount');
    if (targetId === null) {
      handledDeepLinkRef.current = null;
      return;
    }
    const link = searchParams.toString();
    if (state.kind !== 'ready' || state.stale || handledDeepLinkRef.current === link) return;
    handledDeepLinkRef.current = link;
    const scoped = ['tenant', 'provider', 'generation', 'registry_account'].some(key => searchParams.has(key));
    const target = scoped ? registryAccountFromQuery(searchParams, 'account') : null;
    const candidates = state.accounts.filter(account => account.id === targetId);
    const unique = candidates.length === 1 && searchParams.getAll('account').length === 1 ? candidates[0] : null;
    const isAccountRoute = !searchParams.has('catalog_account') && !searchParams.has('fromProvider');
    // Ours also emits bare ?providerAccount=<id> links; keep main's stricter verified-enrollment
    // resolution whenever catalogAccount or any scoped account parameter is present.
    const providerOnly = legacyReview && !hasCatalogAccount
      && searchParams.getAll('providerAccount').length === 1
      && UUID.test(searchParams.get('providerAccount') ?? '')
      && !['account', 'registry_account', 'catalog_account', 'tenant', 'provider', 'generation', 'fromProvider'].some(key => searchParams.has(key));
    const providerMatches = providerOnly ? state.accounts.filter(account => account.id === targetId) : [];
    const matched = legacyReview
      ? (providerOnly && providerMatches.length === 1 ? providerMatches[0] : legacyReviewReturn(state.accounts, searchParams))
      : (unique && isAccountRoute && (!scoped || (target && matchesRegistryTarget(unique, target))) ? unique : null);
    if (matched) {
      setProviders(prev => (prev.length === 0 ? prev : []));
      setStatus(''); setRpmFacet('all'); setFailedUsageOnly(false);
      setGroupFilter('');
      setPresentationGroup('');
      setQuery('');
      setMobileFacets(noMobileFacets);
      setSettingsFor(registryTarget(matched));
    } else {
      setSettingsFor(null);
      toastRef.current(t('未找到目标账号：{{id}}', { id: targetId }), 'error');
    }
    const next = new URLSearchParams(searchParams);
    for (const key of ['account', 'registry_account', 'tenant', 'provider', 'generation', 'catalogAccount', 'providerAccount', 'catalog_account', 'fromProvider']) next.delete(key);
    setSearchParams(next, { replace: true });
  }, [state, searchParams, setSearchParams, t]);

  const setAllPicked = (ids: readonly string[], next: boolean) => {
    const keys = ids.flatMap(id => { const a = accountsById.get(id); return a ? [selectionKey(a)] : []; });
    setPickedScopes(previous => {
      const nextSet = new Set(previous);
      for (const key of keys) {
        if (next) nextSet.add(key);
        else nextSet.delete(key);
      }
      return nextSet;
    });
  };
  const togglePick = (accountId: string, next: boolean) => setAllPicked([accountId], next);

  const toggleAllVisible = (next: boolean) => setAllPicked(visible.map(account => account.id), next);
  const clearSelection = () => setPickedScopes(new Set());

  const move = (accountId: string, delta: -1 | 1) => {
    const queue = moveWithinProviderGroup(shown, accountId, delta);
    if (!queue) return;
    void mutate(async signal => {
      await reorderAccounts(signal, restoreHiddenQueueSlots(accounts, queue));
    });
  };

  // Count all known active accounts in each affected tenant, including filtered and collapsed rows.
  const lastActiveWarning = (targets: Account[]) => {
    const picked = new Set(targets.filter(a => a.status === 'active').map(selectionKey));
    const affected = new Set(targets.filter(a => a.status === 'active').map(a => a.tenant_id));
    for (const a of accounts) {
      if (a.status === 'active' && !picked.has(selectionKey(a))) affected.delete(a.tenant_id);
    }
    return affected.size ? <p role="alert" className="pa-batchdlg-danger">
      {t('此操作将影响该租户当前全部已启用的插件账号，依赖这些账号的转发可能中断。')}
    </p> : null;
  };

  const confirmRevoke = (account: Account) => setConfirm({
    title: t('撤销上游账号'),
    message: (
      <>
        {lastActiveWarning([account])}
        <p>{t('撤销后将销毁服务端凭据并立即取消新派发资格，此操作不可恢复。')}</p>
        <strong>{namedTarget(account)}</strong><br />
        <strong>{[account.channel_id, account.provider].filter(Boolean).join(' · ')}</strong><br />
        {!maskAccountNames && namedTarget(account) !== account.id && <code>{account.id}</code>}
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

  /**
   * 删除确认：物理删除账号记录、销毁服务端凭据、取消进行中的登录会话，**不可恢复**——
   * 比撤销更重，所以确认文案要把这三件事都说全，并带上账号标识防误点。
   */
  const confirmDelete = (account: Account) => setConfirm({
    title: t('删除账号'),
    message: (
      <>
        {lastActiveWarning([account])}
        <p>{t('删除后账号记录与凭据一并销毁，不可恢复；进行中的登录会话会被取消。')}</p>
        <p>{t('此操作不能通过再次添加恢复原账号：重新添加会得到一个新的账号。')}</p>
        <strong>{namedTarget(account)}</strong><br />
        <strong>{[account.channel_id, account.provider].filter(Boolean).join(' · ')}</strong><br />
        {!maskAccountNames && namedTarget(account) !== account.id && <code>{account.id}</code>}
      </>
    ),
    confirmText: t('确认删除'),
    danger: true,
    onConfirm: () => {
      setConfirm(null);
      setSettingsFor(null);
      void mutate(async signal => {
        await deleteProviderAccount(signal, account);
        setAllPicked([account.id], false);
        return t('账号已删除。');
      });
    },
  });

  /**
   * 批量操作预览：列出将受影响的具体账号与数量；被当前筛选隐藏的已选账号
   * 绝不静默执行，而是在预览里明确说明并排除。
   */
  const requestBatch = (action: BatchActionKind) => {
    const visibleIds = new Set(visible.map(account => account.id));
    requestBatchFor(action, accounts.filter(account => selected.has(account.id) && visibleIds.has(account.id)));
  };

  /** 批量预览：列出将受影响的具体账号与数量；被当前筛选隐藏的已选账号绝不静默执行。 */
  const requestBatchFor = (action: BatchActionKind, items: Account[]) => {
    const targets = items.filter(account => account.id !== undefined);
    if (!targets.length) return;
    const hidden = hiddenSelectionIds(visible, selected);
    const warning = action === 'enable' ? null : lastActiveWarning(targets);
    const label = action === 'revoke' ? t('批量撤销') : action === 'disable' ? t('批量停用')
      : action === 'remove' ? t('批量删除') : t('批量启用');
    const first = action === 'revoke' ? t('将撤销 {{n}} 个账号：服务端凭据被销毁、取消新派发资格，且不可恢复。', { n: targets.length })
      : action === 'disable' ? t('将停用 {{n}} 个账号：立即取消新派发资格。', { n: targets.length })
        : action === 'remove' ? t('将永久删除 {{n}} 个账号及其登录态与已保存凭据，且不可恢复。', { n: targets.length })
          : t('将启用 {{n}} 个账号：恢复已停用账号的派发资格。', { n: targets.length });
    setConfirm({
      title: label,
      message: (
        <>
          {warning}
          <p>{first}</p>
          <code>{targets.map(namedTarget).join('、')}</code>
          {hidden.length > 0 && (
            <p role="status">{t('当前筛选隐藏了 {{n}} 个已选账号，它们不会参与本次批量操作。', { n: hidden.length })}</p>
          )}
        </>
      ),
      confirmText: label,
      danger: Boolean(warning) || action === 'revoke' || action === 'remove',
      onConfirm: () => {
        setConfirm(null);
        runBatch(action, targets, hidden.length);
      },
    });
  };

  const runBatch = (action: BatchActionKind, items: Account[], hiddenCount = 0) => {
    void mutate(async signal => {
      setLastBatch(null);
      const outcomes = await batchAccounts(
        signal,
        action,
        items.map(item => ({ id: item.id, expectedRevision: item.revision })),
      );
      const succeeded = outcomes.filter(row => row.ok).map(row => row.id);
      setAllPicked(succeeded, false);
      const ok = succeeded.length;
      const conflict = outcomes.filter(row => !row.ok && row.error === 'conflict').length;
      const failed = outcomes.length - ok - conflict;
      const failedNames = outcomes.filter(row => !row.ok).map(row => row.id);
      const outcomeById = new Map(outcomes.map(row => [row.id, row]));
      const manual = items.filter(item => {
        const outcome = outcomeById.get(item.id);
        const current = outcome && outcome.ok && outcome.account ? outcome.account : item;
        return current.login_session?.phase === 'pending' || current.status === 'pending_login';
      }).length;
      setLastBatch({ action, total: items.length, ok, conflict, failed, untouched: hiddenCount, manual, failedNames });
      if (failed === 0 && conflict === 0) {
        return t('批量操作完成：{{n}} 个账号已处理。', { n: ok });
      }
      return t('批量操作完成：{{ok}} 个成功，{{failed}} 个失败（{{names}}）。', { ok, failed: failed + conflict, names: failedNames.map(id => namedReceipt(id)).join('、') });
    });
  };

  // Snapshot the preview: filtering changes or a later server revision must not
  // cause different accounts or newer revisions to be sent on confirmation.
  const requestRenewFor =(renewable: Account[], skippedOutside: number) => {
    const targets = [...renewable];
    if (pending || !targets.length) return;
    const skipped = skippedOutside;
    let completed = 0;
    setConfirm({
      title: t('逐个续期'), confirmText: t('逐个续期'),
      message: <><p>{t('仅处理下列 {{n}} 个账号；其余 {{skip}} 个不处理。遇到无法确认的结果将停止，不自动重试。', { n: targets.length, skip: skipped })}</p>
        <ul>{targets.map(a => <li key={a.id}>{namedTarget(a)}{!maskAccountNames && namedTarget(a) !== a.id && <> · <code>{a.id}</code></>}</li>)}</ul></>,
      onConfirm: () => {
        setConfirm(null);
        void mutate(async signal => {
          setLastBatch(null);
          const result = await renewSelected(signal, targets, a => runAccountAction(signal, a, 'renew'), id => {
            setAllPicked([id], false);
            setNotice(t('已确认续期 {{n}} / {{total}} 个账号。', { n: ++completed, total: targets.length }));
          });
          if (result.stoppedAt) return t('已确认续期 {{n}} 个；账号 {{id}} 未确认，后续 {{left}} 个未执行。请先核对状态。', { n: result.confirmed, id: namedReceipt(result.stoppedAt), left: result.unattempted });
          return t('已确认续期 {{n}} / {{total}} 个账号。', { n: result.confirmed, total: targets.length });
        });
      },
    });
  };

  /**
   * 工具栏批量删除采用逐项提交，保留遇到未确认结果即停的语义。
   * 所以逐个调单账号删除接口，任何一条失败就停。确认前快照名单与 revision，
   * 确认后不再受筛选/列表变化影响。
   */
  const deleteTargets = visible.filter(a => selected.has(a.id));
  const requestDeleteSelected = () => {
    const targets = [...deleteTargets];
    if (pending || !targets.length) return;
    const skipped = hiddenSelected.length;
    setConfirm({
      title: t('批量删除'), confirmText: t('确认删除'),
      message: (
        <>
          {lastActiveWarning(targets)}
          <p>{t('将删除下列 {{n}} 个账号：账号记录与凭据一并销毁，不可恢复；进行中的登录会话会被取消。', { n: targets.length })}</p>
          <p>{t('逐个删除，遇到失败立即停止并如实报告已删数量。')}</p>
          {skipped > 0 && (
            <p role="status">{t('当前筛选隐藏了 {{n}} 个已选账号，它们不会参与本次批量删除。', { n: skipped })}</p>
          )}
          <ul>{targets.map(a => <li key={a.id}>{namedTarget(a)}{!maskAccountNames && namedTarget(a) !== a.id && <> · <code>{a.id}</code></>}</li>)}</ul>
        </>
      ),
      danger: true,
      onConfirm: () => {
        setConfirm(null);
        void mutate(async signal => {
          setLastBatch(null);
          let done = 0;
          const result = await deleteSelected(signal, targets, a => deleteProviderAccount(signal, a), id => {
            done += 1;
            setAllPicked([id], false);
            setNotice(t('已删除 {{n}} / {{total}} 个账号。', { n: done, total: targets.length }));
          });
          if (result.stoppedAt) {
            return t('已删除 {{n}} 个；账号 {{id}} 删除未确认，后续 {{left}} 个未执行。请先核对列表。', {
              n: result.deleted, id: namedReceipt(result.stoppedAt), left: result.unattempted,
            });
          }
          return t('已删除 {{n}} / {{total}} 个账号。', { n: result.deleted, total: targets.length });
        });
      },
    });
  };

  const clearHiddenSelection = () => {
    setPickedScopes(previous => {
      const visibleKeys = new Set(visible.map(selectionKey));
      return new Set([...previous].filter(key => visibleKeys.has(key)));
    });
  };

  const runUsageQuery = () => {
    if (selectedUsageBusy || retryLock.current) return;
    const signal = controller.current?.signal;
    if (!signal || signal.aborted || usage.kind === 'loading') return;
    const identities = new Map(accounts.map(a => [a.id, usageIdentity(a)]));
    setFailedUsageOnly(false);
    setUsage({ kind: 'loading' });
    void queryProviderUsage(signal).then(
      result => { if (!signal.aborted) setUsage(result.kind === 'unsupported' ? result : { kind: 'supported', results: result.results, identities }); },
      () => { if (!signal.aborted) setUsage({ kind: 'error' }); },
    );
  };

  const requeryAccount = (account: Account) => {
    const signal = controller.current?.signal;
    if (!signal || signal.aborted || working.current) return;
    working.current = true;
    setPending(true);
    setNotice('');
    const requestedAt = receivedListToken.current;
    void getProviderAccount(signal, account.id).then(
      async fresh => {
        if (signal.aborted || checkAccess()) return;
        if (requestedAt !== reloadToken.current || !matchesRegistryTarget(fresh, account) || fresh.revision < account.revision) {
          setNotice(t('账号已变化或当前状态不允许此操作，请刷新后重试。'));
          // The full list owns membership. A late detail read cannot roll it back
          // or move this row to a replacement login. Reconcile through a fresh list.
          await load(signal);
          return;
        }
        setState(current => current.kind === 'ready'
          ? { ...current, accounts: current.accounts.map(row => matchesRegistryTarget(row, account) && row.revision <= fresh.revision ? fresh : row) }
          : current);
        setNotice(t('已重新读取该账号的服务端状态。'));
      },
      error => {
        if (signal.aborted) return;
        const message = describeFailure(error);
        setNotice(message);
        toast(message, 'error');
      },
    ).finally(() => {
      working.current = false;
      if (!signal.aborted) setPending(false);
    });
  };

  const saveSettings = async (account: Account, label: string, group: string, enabled: boolean): Promise<
    { ok: true; account: Account } | { ok: false; message: string; account?: Account }
  > => {
    // The two endpoints have separate revision checks. Keep one UI write lock and
    // use the PATCH receipt for a subsequent status change; never replay a write.
    let receipt: Account | undefined;
    let partial: string | undefined;
    const failure = await mutate(async signal => {
      const metadataChanged = label !== (account.label ?? '') || group !== (account.group ?? '');
      const statusChanged = enabled !== (account.status === 'active');
      let fresh = account;
      if (metadataChanged) {
        fresh = await updateAccountMeta(signal, account, { label: label || null, group: group || null });
        if (fresh.id !== account.id || fresh.provider !== account.provider || fresh.tenant_id !== account.tenant_id ||
          fresh.generation !== account.generation || fresh.status !== account.status || fresh.revision <= account.revision ||
          (fresh.label ?? '') !== label || (fresh.group ?? '') !== group) throw new Error('Invalid metadata receipt');
        receipt = fresh;
      }
      if (signal.aborted) throw new Error('Aborted save');
      if (statusChanged) {
        try {
          const changed = await runAccountAction(signal, fresh, enabled ? 'enable' : 'disable');
          if (!matchesRegistryTarget(changed, fresh) ||
            changed.revision <= fresh.revision || changed.status !== (enabled ? 'active' : 'disabled')) throw new Error('Invalid status receipt');
          receipt = changed;
        } catch (error) {
          if (!metadataChanged) throw error;
          partial = t('备注与分组已保存，启停状态未确认。请核对账号状态后再试。');
          toast(partial, 'error');
          return partial;
        }
      }
      return t('账号信息已保存。');
    });
    if (failure || partial || !receipt) return {
      ok: false, message: failure || partial || t('无法确认操作结果，请先核对列表再试。'), account: receipt,
    };
    return { ok: true, account: receipt };
  };

  const saveEnabledOnly = (account: Account, enabled: boolean): Promise<void> => {
    const controller = new AbortController();
    return runAccountAction(controller.signal, account, enabled ? 'enable' : 'disable').then(changed => {
      if (!matchesRegistryTarget(changed, account) || changed.revision <= account.revision || changed.status !== (enabled ? 'active' : 'disabled')) {
        throw new Error('Invalid status receipt');
      }
    });
  };

  const closeLogin = () => {
    discoveryRequest.current?.abort();
    if (!working.current) setPending(false);
    setLogin({ kind: 'idle' });
    if (addLoginId !== null) {
      setAddLoginId(null);
      setAddOpen(false);
    }
  };

  const loginLocale = (() => {
    const raw = (i18n?.language || 'zh-CN').trim().toLowerCase().replace(/_/g, '-');
    if (raw === 'zh-hant' || raw === 'zh-tw' || raw === 'zh-hk') return 'zh-Hant';
    if (raw.startsWith('zh')) return 'zh-CN';
    if (raw.startsWith('en')) return 'en';
    if (raw.startsWith('ja')) return 'ja';
    if (raw.startsWith('ko')) return 'ko';
    if (raw.startsWith('pt')) return 'pt-BR';
    return 'zh-CN';
  })();

  const readErrorField = (error: unknown, key: 'code' | 'detail'): string | undefined => {
    if (!error || typeof error !== 'object') return undefined;
    const value = (error as Record<string, unknown>)[key];
    return typeof value === 'string' && value.trim() ? value : undefined;
  };

  const openLogin = (account: Account) => {
    if (working.current) return;
    if (!controller.current || controller.current.signal.aborted) return;
    discoveryRequest.current?.abort();
    const request = new AbortController();
    discoveryRequest.current = request;
    const signal = request.signal;
    setLogin({ kind: 'discovering', accountId: account.id });
    setPending(true);
    setNotice('');
    void discoverLoginMethods(signal, account.id, loginLocale).then(
      methods => {
        if (signal.aborted) return;
        if (methods.length === 0) {
          setLogin({
            kind: 'legacy',
            accountId: account.id,
            revision: account.revision,
            generation: account.generation,
          });
          return;
        }
        if (methods.length <= 16 && methods.every(isLoginMethod) &&
            new Set(methods.map(method => isLoginMethod(method) ? method.method_index : -1)).size === methods.length) {
          const declared = methods.filter(isLoginMethod);
          // 记住这家插件声明的字段：下一次「添加账号」第二步据此预览要填什么（只读）。
          setDeclaredLogin({ provider: account.provider, sourceLock: account.source_lock, methods: declaredMethodList(declared) });
          setLogin({
            kind: 'picking', accountId: account.id, revision: account.revision,
            generation: account.generation, methods: declared,
          });
          return;
        }
        setLogin({ kind: 'error', accountId: account.id, message: t('无法确认此账号的登录方式，未开始授权。') });
      },
      error => {
        if (signal.aborted) return;
        const errCode = readErrorField(error, 'code');
        const errDetail = readErrorField(error, 'detail');
        if (errCode === 'unsupported') {
          setLogin({
            kind: 'legacy',
            accountId: account.id,
            revision: account.revision,
            generation: account.generation,
          });
          return;
        }
        const status = failureStatus(error);
        setLogin({
          kind: 'error',
          accountId: account.id,
          message: failureBlockers(error).includes('runner_unavailable')
            ? t('运行器尚未就绪，无法开始授权登录。')
            : t('无法确认此账号的登录方式，未开始授权。'),
          diagnostic: {
            stage: 'discover_methods',
            ...(status !== undefined ? { status } : {}),
            ...(errCode ? { code: errCode } : {}),
            ...(errDetail ? { summary: errDetail } : {}),
          },
        });
      },
    ).finally(() => { if (!signal.aborted) setPending(false); });
  };

  const startMethod = (
    accountId: string,
    methodIndex: number,
    inputs: Record<string, string>,
    mode?: string,
    extra?: { captcha?: Record<string, unknown>; autoSendSms?: boolean; label?: string },
  ) => {
    const account = accounts.find(item => item.id === accountId);
    if (!account) return;
    void mutate(async signal => {
      const result = await startLogin(signal, account, { methodIndex, inputs, mode, locale: loginLocale });
      if (result.outcome === 'challenge') {
        if (extra?.autoSendSms && result.session?.challenge.kind === 'sms') {
          const phone = inputs.phone ?? '';
          if (phone && !result.session.challenge.sms?.sent) {
            const smsInputs: Record<string, string> = { phone };
            if (inputs.country_code) smsInputs.country_code = inputs.country_code;
            await stepSession(signal, account, result.session, 'sms_send', smsInputs, undefined, extra.captcha);
            return t('验证码已发送，请查收短信。');
          }
        }
        return t('已开始授权登录，请按页面提示手动操作。');
      }
      closeLogin();
      return t('授权登录已完成，服务端凭据已保存。');
    });
  };

  const startLegacyMethod = (accountId: string, mode?: string) => {
    const account = accounts.find(item => item.id === accountId);
    if (!account) return;
    void mutate(async signal => {
      const result = await startLogin(signal, account, {
        ...(mode ? { mode } : {}),
        locale: loginLocale,
      });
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

  const importFileMethod = (accountId: string, methodIndex: number, file: LoginFilePayload, inputs: Record<string, string>) => {
    const account = accounts.find(item => item.id === accountId);
    if (!account) return;
    void mutate(async signal => {
      await importCredential(signal, account, {
        source: file.base64 ? 'file_base64' : 'file',
        methodIndex,
        inputs,
        authFileContent: file.content,
        authFileB64: file.base64,
        authFileName: file.fileName,
        bundlePassword: file.bundlePassword,
      });
      closeLogin();
      return t('凭据已导入并保存到服务端。');
    });
  };

  const importLegacyFileMethod = (accountId: string, file: LoginFilePayload) => {
    const account = accounts.find(item => item.id === accountId);
    if (!account) return;
    void mutate(async signal => {
      await importCredential(signal, account, {
        source: file.base64 ? 'file_base64' : 'file',
        authFileContent: file.content,
        authFileB64: file.base64,
        authFileName: file.fileName,
        bundlePassword: file.bundlePassword,
      });
      closeLogin();
      return t('凭据已导入并保存到服务端。');
    });
  };

  const runStep = (
    accountId: string,
    action: StepAction,
    values: Record<string, string>,
    callbackUrl?: string,
    captcha?: Record<string, unknown>,
  ) => {
    const account = accounts.find(item => item.id === accountId);
    if (!account?.login_session) return;
    void mutate(async signal => {
      const result = await stepSession(signal, account, account.login_session!, action, values, callbackUrl, captcha);
      if (!signal.aborted && action === 'sms_send' && result.session?.challenge.sms?.sent) {
        // A routine reread of the same public snapshot is not a new SMS.
        const sessionId = result.session.id;
        const live = new Set(accounts.map(row => row.login_session?.id));
        setSmsReceipts(previous => ({
          ...Object.fromEntries(Object.entries(previous).filter(([id]) => live.has(id))),
          [sessionId]: (previous[sessionId] ?? 0) + 1,
        }));
      }
      if (result.outcome === 'authorized') {
        closeLogin();
        return t('授权登录已完成，服务端凭据已保存。');
      }
      return action === 'sms_send' ? t('验证码已发送，请查收短信。')
        : action === 'sms_verify' ? t('已提交验证码，请按页面提示继续操作。')
          : action === 'sms_change_phone' ? t('已重置手机号，请重新输入并发送验证码。')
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
    const legacyLogin = login.kind === 'legacy' && login.accountId === account.id &&
      login.revision === account.revision && login.generation === account.generation;
    const discovering = login.kind === 'discovering' && login.accountId === account.id;
    const errored = login.kind === 'error' && login.accountId === account.id;
    if (!session && !selectedLogin && !legacyLogin && !discovering && !errored) return null;
    return (
      <LoginPanel
        accountId={account.id}
        state={session ? { kind: 'idle' } : login}
        session={session}
        smsReceipt={session ? smsReceipts[session.id] : 0}
        disabled={pending}
        autoPoll={true}
        onStart={(id, method, inputs, options) => startMethod(
          id,
          loginMethodIndex(method),
          inputs,
          options?.mode ?? (method.browser_mode === 'external' ? 'external' : undefined),
          {
            autoSendSms: method.kind === 'sms',
            ...(options?.captcha ? { captcha: options.captcha } : {}),
          },
        )}
        onImport={(id, method, inputs) => importMethod(id, loginMethodIndex(method), inputs, method.kind === 'desktop')}
        onImportFile={(id, method, file, inputs) => importFileMethod(id, loginMethodIndex(method), file, inputs)}
        onStartLegacy={startLegacyMethod}
        onImportLegacyFile={importLegacyFileMethod}
        onRefreshPrompts={async (methodIndex, inputs) => {
          const ac = new AbortController();
          const list = await refreshLoginPrompts(ac.signal, account.provider, methodIndex, inputs, loginLocale);
          return list as LoginMethodPrompt[];
        }}
        onStep={runStep}
        onCancel={cancelLogin}
        onRetryDiscovery={() => openLogin(account)}
        onClose={closeLogin}
      />
    );
  };

  /** 导出账号文件（含凭据；A2A export-files）。下载为 JSON 文件。 */
  const confirmExport = (account: Account) => setConfirm({
    title: t('导出账号'),
    message: (
      <>
        <p>{t('导出文件包含登录凭证，可直接用于登录。请妥善保管，不要外传或上传到公共位置。')}</p>
        <strong>{namedTarget(account)}</strong><br />
        {!maskAccountNames && namedTarget(account) !== account.id && <code>{account.id}</code>}
      </>
    ),
    confirmText: t('导出'),
    onConfirm: () => {
      setConfirm(null);
      void mutate(async signal => {
        const result = await exportAccountFiles(signal, { id: account.id });
        const blob = new Blob([JSON.stringify(result, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = `aigx-account-${account.id}.json`;
        link.click();
        URL.revokeObjectURL(url);
        const missing = result.accounts.filter(item => item.credential === null).length;
        return missing > 0
          ? t('已导出 {{n}} 个账号文件；其中 {{m}} 个没有可导出的凭据（非已授权状态）。', { n: result.accounts.length, m: missing })
          : t('已导出 {{n}} 个账号文件。', { n: result.accounts.length });
      });
    },
  });

  /** 查看凭据（A2A reveal-credentials）：先 probe 再确认，明文只在弹窗里显示。 */
  const confirmReveal = (account: Account) => {
    const signal = controller.current?.signal;
    if (!signal || signal.aborted || working.current) return;
    working.current = true;
    setPending(true);
    setNotice('');
    void probeRevealCredentials(signal, account.id).then(
      probe => {
        if (signal.aborted) return;
        setPending(false);
        working.current = false;
        setConfirm({
          title: t('查看凭据'),
          message: (
            <>
              <p>{t('将向服务端请求该账号的凭据明文，明文只在本次弹窗里显示，不写入浏览器存储或日志。')}</p>
              {probe.requiresPassword && <p role="status">{t('该操作需要再次输入管理员密码。')}</p>}
              <strong>{namedTarget(account)}</strong><br />
              {!maskAccountNames && namedTarget(account) !== account.id && <code>{account.id}</code>}
            </>
          ),
          confirmText: t('查看凭据'),
          onConfirm: () => {
            setConfirm(null);
            const active = controller.current?.signal;
            if (!active || active.aborted || working.current) return;
            working.current = true;
            setPending(true);
            void revealCredentials(active, account.id).then(
              revealed => {
                if (active.aborted) return;
                setPending(false);
                working.current = false;
                setReveal(revealed);
              },
              error => {
                if (active.aborted) return;
                setPending(false);
                working.current = false;
                setNotice(describeFailure(error));
              },
            );
          },
        });
      },
      error => {
        if (signal.aborted) return;
        setPending(false);
        working.current = false;
        setNotice(describeFailure(error));
      },
    );
  };

  /** 批量刷新临期令牌（A2A refresh-expiring，默认 24h 窗口）。 */
  const refreshExpiring = () => {
    void mutate(async signal => {
      const result = await refreshExpiringAccounts(signal);
      return result.failed > 0
        ? t('刷新临期令牌完成：成功 {{ok}} 个，失败 {{fail}} 个。', { ok: result.refreshed, fail: result.failed })
        : t('刷新临期令牌完成：成功 {{ok}} 个（候选 {{candidates}} 个）。', { ok: result.refreshed, candidates: result.candidates });
    });
  };

  const requestRefreshFor = (items: Account[]) => {
    const targets = items.filter(canRenew);
    if (pending || !targets.length) return;
    const skipped = items.length - targets.length;
    setConfirm({
      title: t('刷新 Token'), confirmText: t('刷新 Token'),
      message: <>
        <p>{t('将逐个刷新 {{count}} 个账号的 Token，跳过 {{skipped}} 个不符合条件的账号。', { count: targets.length, skipped })}</p>
        <ul>{targets.map(a => <li key={a.id}>{namedTarget(a)}</li>)}</ul>
      </>,
      onConfirm: () => {
        setConfirm(null);
        void mutate(async signal => {
          setLastBatch(null);
          const confirmed: string[] = [];
          const unknown: string[] = [];
          for (const [i, account] of targets.entries()) {
            if (signal.aborted) return;
            setNotice(t('正在刷新 Token，第 {{n}} / {{total}} 个账号（{{name}}）。', {
              n: i + 1, total: targets.length, name: namedTarget(account),
            }));
            try {
              const receipt = await refreshProviderAccount(signal, account);
              if (confirmedRenewal(account, receipt)) confirmed.push(account.id);
              else unknown.push(namedTarget(account));
            } catch (error) {
              unknown.push(namedTarget(account));
              if ([401, 403, 429].includes(failureStatus(error) ?? 0)) break;
            }
          }
          if (signal.aborted) return;
          setAllPicked(confirmed, false);
          const summary = t('Token 刷新结束。已确认 {{ok}}，失败或未确认 {{unknown}}，跳过 {{skipped}}，未提交 {{unsent}}。', {
            ok: confirmed.length, unknown: unknown.length, skipped, unsent: targets.length - confirmed.length - unknown.length,
          });
          return unknown.length ? summary + ' ' + t('请核对账号 {{names}}。', { names: unknown.join('、') }) : summary;
        });
      },
    });
  };

  const confirmCatalogLink = (account: Account) => setConfirm({
    title: t('创建并关联模型目录'),
    message: (
      <>
        <p>{t('为此账号创建新的私有模型目录。保留现有凭据，不会启用插件或发布模型。')}</p>
        <strong>{namedTarget(account)}</strong><br />
        <strong>{[account.channel_id, account.provider].filter(Boolean).join(' · ')}</strong><br />
        {!maskAccountNames && namedTarget(account) !== account.id && <code>{account.id}</code>}
      </>
    ),
    confirmText: t('创建并关联模型目录'),
    onConfirm: () => {
      setConfirm(null);
      setSettingsFor(null);
      void mutate(async signal => {
        await linkPrivateCatalog(signal, account);
        if (!signal.aborted && addLoginId === account.id) {
          // Binding increments the account revision. Discover methods again only on request.
          discoveryRequest.current?.abort();
          setLogin({ kind: 'error', accountId: account.id, message: t('模型目录已关联，请重新读取登录方式。') });
        }
        return t('已关联新的私有模型目录，未发布模型。');
      });
    },
  });

  const handlers: RowActionHandlers & { onPickPage: typeof setAllPicked } = {
    onLogin: account => openLogin(account),
    onGroupBatch: provider => {
      // Snapshot matching members on open; paging/collapse never widens or narrows the group.
      const group = visible.filter(account => account.provider === provider);
      if (group.length) setBatchScope({ provider, allowed: new Set(group.map(selectionKey)), picked: new Set(group.map(a => a.id)) });
    },
    onCopyId: (_account, ok) => setNotice(ok
      ? t('已复制到剪贴板')
      : t('无法写入剪贴板，请手动复制账号 ID。')),
    onRefreshToken: account => void mutate(async signal => {
      const receipt = await refreshProviderAccount(signal, account);
      if (!confirmedRenewal(account, receipt)) return t('操作结果未确认，请刷新后核对。');
      return t('已刷新该账号的 Token，服务端凭据版本已更新。');
    }),
    onDelete: account => confirmDelete(account),
    onExport: account => confirmExport(account),
    onReveal: account => confirmReveal(account),
    onRenew: account => void mutate(async signal => {
      const receipt = await runAccountAction(signal, account, 'renew');
      if (!confirmedRenewal(account, receipt)) return t('操作结果未确认，请刷新后核对。');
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
    onWarmup: account => setWarmup([account]),
    onSettings: account => setSettingsFor(registryTarget(account)),
    onSaveProxy: async (account, proxy) => {
      await updateAccountConfig(new AbortController().signal, account, { proxy });
      refresh();
    },
    onClearLimits: async (account, remainingRules) => {
      await updateAccountConfig(new AbortController().signal, account, { limiters: remainingRules.length ? remainingRules : null });
      refresh();
    },
    onLinkCatalog: confirmCatalogLink,
    onTogglePick: togglePick,
    onMove: move,
    onPickVisible: toggleAllVisible,
    onPickPage: setAllPicked,
    onDropAt: (sourceId, targetId, after) => {
      const queue = moveToAccountAnchor(shown, sourceId, targetId, after);
      if (queue) void mutate(async signal => { await reorderAccounts(signal, restoreHiddenQueueSlots(accounts, queue)); });
    },
    onRequery: requeryAccount,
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
  const filterActive = failedUsageOnly || rpmFacet !== 'all' || mobileFacetCount > 0 || provider !== '' || status !== '' || groupFilter !== '' || presentationGroup !== '' || query.trim() !== '';

  const accountSearch = (<label className="pa-search">
          <Search size={14} aria-hidden />
          <input
            value={query}
            placeholder={t('账号名 / 租户 / 来源')}
            aria-label={t('搜索账号')}
            onChange={event => setQuery(event.target.value)}
          />
        </label>);
  const accountFilters = <>
    {mobile ? <fieldset><legend>{t('按提供商筛选')}</legend>
      {groups.map(group => <label key={group.provider}><input type="checkbox"
        checked={providers.includes(group.provider)}
        onChange={event => {
          const checked = event.target.checked;
          setProviders(values => checked ? [...values, group.provider] : values.filter(id => id !== group.provider));
        }} />{group.provider}（{group.total}）</label>)}
      </fieldset> : <AccountProviderFilter groups={groups} value={providers} onChange={setProviders} />}
    <div className="pa-segments">
      {(failedUsageIds.size > 0 || failedUsageOnly) && <label>
        <input type="checkbox" checked={failedUsageOnly} onChange={event=>setFailedUsageOnly(event.target.checked)} />
        {t('仅看本轮余额查询失败的账号')} ({failedUsageIds.size})
      </label>}
      <label>{t('原生 RPM 读数')} <select value={rpmFacet} onChange={event => setRpmFacet(event.target.value as RpmFacet)}>
        <option value="all">{t('全部')}</option>
        <option value="reached">{t('读取时已达本地上限')}</option>
        <option value="below">{t('读取时低于本地上限')}</option>
        <option value="unknown">{t('无有效读数')}</option>
      </select></label>
      <Button size="xs" variant="outline" disabled={!rpmEvidence.canRead || rpmEvidence.busy}
        onClick={() => void rpmEvidence.read()}>{t('读取筛选范围的 RPM')}</Button>
      {rpmEvidence.tooMany && <small>{t('请先将范围缩小到 32 个可读取账号以内。')}</small>}
    </div>
    {state.kind === 'ready' && !!providerGroups?.groups.length && <label className="pa-provider-presentation">
      <span>{t('供应商展示分组')}</span>
      <select className="pa-input" value={presentationGroup}
        onChange={event => { setPresentationGroup(event.target.value); setProviders([]); }}>
        <option value="">{t('全部')}</option>
        {providerGroups.groups.map(group => <option key={group.id} value={group.id}>{group.name}</option>)}
      </select>
      {presentationGroup && <span aria-hidden="true" className="pa-provider-presentation-dot"
        data-color={providerGroups.groups.find(group => group.id === presentationGroup)?.color} />}
    </label>}
    <AccountGroupFacet names={savedGroups} rows={shown} value={groupFilter}
      onChange={value => { setGroupFilter(value); setProviders([]); }} />


        <div className="pa-segments" role="group" aria-label={t('按状态筛选')}>
          {STATUS_FILTERS.map(item => (
            <button key={item.value} type="button"
              className="pa-segment" aria-pressed={status === item.value}
              onClick={() => setStatus(item.value)}>
              {t(item.label)}
              {item.value === '' ? <span aria-hidden>{facetCounts.all}</span>
                : <span aria-hidden>{facetCounts[item.value as keyof typeof facetCounts]}</span>}
            </button>
          ))}
        </div>
  </>;
  const accountTable = state.kind === 'ready' && (
    <AccountTable
      onMaskChange={setMaskAccountNames}
      maskOrdinals={maskOrdinals}
      rows={rows}
      orderedRows={orderedRows}
      windowScope={JSON.stringify([failedUsageOnly, rpmFacet, providers, status, groupFilter, presentationGroup, query, mobile && mobileFacets])}
      counts={counts}
      pending={pending || !!state.stale}
      locale={locale}
      handlers={handlers}
      loginPanelFor={account => state.stale || account.id === addLoginId ? null : loginPanelFor(account)}
      unsupported={state.unsupported}
      selected={selected}
      collapsed={collapsed}
      usageRows={tableUsageRows}
      balanceSnapshotRows={snapshotRows}
      balanceSnapshotAt={snapshot.kind === 'ready' ? snapshot.snapshot.at : null}
      usageQueried={tableUsageQueried}
      connections={connections.map}
      connectionsError={connections.error}
    />
  );
  if (state.kind === 'ready' && state.stale) {
    return <section className="pa-page" aria-label={t('账号')}>
      <h2>{t('账号')}</h2>
      <p role="alert">{t('刷新失败，显示上次数据')} · {t('只读')}</p>
      <Button size="sm" variant="outline" onClick={refresh}>{t('重试')}</Button>
      {/* Preserve the actual desktop table/mobile cards visually, but mount no interactive
          dialog or portal against stale data. The equivalent text list remains accessible. */}
      <div aria-hidden="true" ref={element => { if (element) element.inert = true; }}>{accountTable}</div>
      <ul className="sr-only" aria-label={t('账号')}>{visible.map(account => (
        <li key={account.id}>{namedTarget(account)}
          {' · '}{account.provider}{' · '}{accountStatusLabel(account.status, t)}</li>
      ))}</ul>
    </section>;
  }
  return (
    <section className="pa-page" aria-label={t('账号')}>
      <header className="pa-toolbar">
        <div className="pa-toolbar-title">
          <h2>{t('账号')}</h2>
          <p>{t('在此添加已安装插件的账号，检查登录状态，并管理账号顺序和分组。')}</p>
        </div>
        <div className="pa-toolbar-actions">
          <Link className="pa-link pa-toolbar-btn" to="/routing?tab=plugins">{t('按渠道配置派发顺序')}</Link>
          <Link className="pa-link pa-toolbar-btn" to="/channels/checkins">{t('签到中心')}</Link>
          <Link className="pa-link pa-toolbar-btn" to="/scheduled-tasks">{t('定时任务与执行记录')}</Link>
          <Button variant="outline" size="sm" disabled={pending || selectedUsageBusy || retryBusy || state.kind === 'loading' || usage.kind === 'loading'}
            title={t('查询全部账号的余额与用量（后端不支持时明确提示，不显示假 0）')}
            onClick={runUsageQuery}>
            {usage.kind === 'loading' ? t('查询中…') : t('查询余额')}
          </Button>
          <Button variant="outline" size="sm" disabled={pending || state.kind !== 'ready'}
            onClick={() => setShowPacing(true)}>{t('额度查询调度')}</Button>
          <Button variant="outline" size="sm" disabled={pending || state.kind !== 'ready'}
            title={t('批量刷新 24 小时内到期账号的 Token（未到期不处理）')}
            onClick={refreshExpiring}>
            {t('刷新临期令牌')}
          </Button>
          <Button variant={autoRefresh ? 'outline' : 'ghost'} size="sm" aria-pressed={autoRefresh}
            title={t('每 10 秒自动重新读取账号列表（页面隐藏时不刷新）；AIGX 后端暂未提供事件推送，改用轮询')}
            onClick={toggleAutoRefresh}>
            {autoRefresh ? t('自动刷新：开') : t('自动刷新：关')}
          </Button>
          <Button variant="outline" size="sm" title={t('重新读取账号列表和已保存的状态，不刷新令牌或向提供商查询余额。')}
            disabled={pending || state.kind === 'loading'} onClick={refresh}>
            <RefreshCw size={14} aria-hidden /> {t('刷新')}
          </Button>
          <Button variant="outline" size="sm" disabled={pending || state.kind !== 'ready'}
            onClick={() => setGroupSettingsOpen(true)}>{t('分组设置')}</Button>
          <Button size="sm" disabled={pending || state.kind !== 'ready'} onClick={() => setAddOpen(true)}>
            <Plus size={14} aria-hidden /> {t('添加账号')}
          </Button>
        </div>
      </header>

      {hidden.length > 0 && (
        <HiddenAccountsNotice hidden={hidden} masked={maskAccountNames} onRefreshStatus={refreshStatus} />
      )}

      {mobile ? <AccountMobileFilters search={accountSearch} active={Number(providers.length > 0) + Number(!!status) + Number(!!groupFilter) + Number(!!presentationGroup) + Number(rpmFacet !== 'all') + Number(failedUsageOnly) + mobileFacetCount}
        reset={() => { setProviders([]); setGroupFilter(''); setPresentationGroup(''); setStatus(''); setRpmFacet('all'); setFailedUsageOnly(false); setMobileFacets(noMobileFacets); }}>
        {accountFilters}
        <AccountMobileEvidenceFilters facets={mobileFacets} onChange={setMobileFacets} />
      </AccountMobileFilters> : <div className="pa-filters">{accountSearch}{accountFilters}</div>}

      <div role="status" aria-live="polite" className="pa-notice">{notice}</div>
      {usage.kind === 'unsupported' && (
        <p role="status" className="pa-usage-note">
          {t('当前部署不支持查询账号余额 / 用量，因此不显示为 0。')}
          <code>{usageReason(usage.reason)}</code>
        </p>
      )}
      {usage.kind === 'error' && (
        <p role="alert" className="pa-usage-note">
          {t('余额 / 用量查询失败。')}
          <Button size="xs" variant="outline" disabled={selectedUsageBusy} onClick={runUsageQuery}>{t('重查')}</Button>
        </p>
      )}
      {usage.kind === 'supported' && (
        <div role="status" className="pa-usage-panel">
          {retryTargets.length > 0 && <Button variant="outline" size="xs"
            disabled={state.kind !== 'ready' || retryTargets.length > 32 || pending || retryBusy || selectedUsageBusy}
            title={retryTargets.length > 32 ? t('请先将范围缩小到 32 个可读取账号以内。') : undefined}
            onClick={()=>void retryFailedUsage()}>{t('只重查已确认失败的账号')} ({retryTargets.length})</Button>}
          <p className="pa-usage-note">{t('已查询到 {{n}} 个账号的余额 / 用量。', { n: usageRows.length })}</p>
          <ul className="pa-usage-list">
            {usageRows.filter(item=>!failedUsageOnly || failedUsageIds.has(item.account_id)).map((item) => {
              const name = namedReceipt(item.account_id, item.provider ?? '');
              const display = usageSummary(item, t);
              return (
                <li key={item.account_id} className="pa-usage-item">
                  <strong>{name}</strong>
                  {item.supported
                    ? <span>{display}</span>
                    : <span>{confirmedFailed(item) ? t('查询失败') : t('暂不支持')} <code>{usageReason(item.reason)}</code></span>}
                </li>
              );
            })}
          </ul>
        </div>
      )}
      {snapshot.kind === 'error' && (
        <p role="status" className="pa-usage-note">
          {t('最近一轮用量快照读取失败（HTTP {{status}}）。', { status: snapshot.status ?? '—' })}
        </p>
      )}
      {snapshot.kind === 'ready' && (
        <section className="pa-usage-panel pa-snapshot" aria-label={t('最近一轮用量快照')}>
          {snapshot.snapshot.at === null
            ? <p className="pa-usage-note">{t('还没有用量快照')}</p>
            : (
              <>
                <p className="pa-usage-note">{t('最近一轮：{{time}}', { time: formatDateTime(snapshot.snapshot.at, i18n.language || 'zh') })}</p>
                {snapshotRows.length === 0
                  ? <p className="pa-usage-note">{t('最近一轮快照没有账号读数。')}</p>
                  : (
                    <ul className="pa-usage-list">
                      {snapshotRows.map((item) => {
                        const name = namedReceipt(item.account_id, item.provider ?? '');
                        return (
                          <li key={item.account_id} className="pa-usage-item">
                            <strong>{name}</strong>
                            {item.supported
                              ? <span>{usageSummary(item, t)}</span>
                              : <span>{t('暂不支持')} <code>{usageReason(item.reason)}</code></span>}
                          </li>
                        );
                      })}
                    </ul>
                  )}
              </>
            )}
        </section>
      )}
      {lastBatch && (
        <dl className="pa-batch-result" role="status" aria-live="polite">
          <div><dt>{t('批量结果 · 成功')}</dt><dd>{lastBatch.ok} / {lastBatch.total}</dd></div>
          <div><dt>{t('冲突')}</dt><dd>{lastBatch.conflict}</dd></div>
          <div><dt>{t('失败')}</dt><dd>{lastBatch.failed}</dd></div>
          <div><dt>{t('未处理（筛选隐藏）')}</dt><dd>{lastBatch.untouched}</dd></div>
          <div><dt>{t('待人工')}</dt><dd>{lastBatch.manual}</dd></div>
          {lastBatch.failedNames.length > 0 && <div><dt>{t('失败账号')}</dt><dd><code>{lastBatch.failedNames.map(id => namedReceipt(id)).join('、')}</code></dd></div>}
        </dl>
      )}

      {state.kind === 'ready' && (visible.length > 0 || selected.size > 0) && (
        <div className={mobile && selected.size === 0 ? 'pa-batch pa-batch-compact' : 'pa-batch'} role="group" aria-label={t('批量操作')}>
          <label className="pa-batch-all">
            <input
              type="checkbox"
              checked={selection.allPicked}
              ref={node => { if (node) node.indeterminate = selection.somePicked; }}
              disabled={visible.length === 0 || pending}
              aria-label={t('选择全部筛选结果')}
              onChange={event => toggleAllVisible(event.target.checked)}
            />
            <span>{t('已选 {{n}} / 共 {{total}} 个', { n: selected.size - hiddenSelected.length, total: visible.length })}</span>
          </label>
          {(!mobile || selected.size > 0) && (
            <Button size="xs" variant="ghost" disabled={pending || selected.size === 0} onClick={clearSelection}>{t('取消选择')}</Button>
          )}
          {hiddenSelected.length > 0 && (
            <>
              <span className="pa-hidden-warning" role="status">
                {t('另有 {{n}} 个已选账号被当前筛选隐藏，不会参与批量操作。', { n: hiddenSelected.length })}
              </span>
              <Button size="xs" variant="ghost" onClick={clearHiddenSelection}>{t('清空隐藏选择')}</Button>
            </>
          )}
          {filterActive && (
            <Button size="xs" variant="ghost" onClick={() => { setProvider(''); setStatus(''); setRpmFacet('all'); setFailedUsageOnly(false); setGroupFilter(''); setPresentationGroup(''); setQuery(''); setMobileFacets(noMobileFacets); }}>
              {t('清除筛选')}
            </Button>
          )}
          {(!mobile || selected.size > 0) && (
            <>
              <Button size="xs" variant="outline" disabled={pending || visible.every(a => !selected.has(a.id))}
                onClick={() => downloadAccountMetadata(visible, selected)}>{t('导出已选账号信息（不含凭据）')}</Button>
              <SelectedUsageQuery masked={maskAccountNames} ordinals={maskOrdinals} accounts={visible.filter(a => selected.has(a.id))}
                disabled={pending || retryBusy || usage.kind === 'loading'} onBusy={setSelectedUsageBusy} />
            </>
          )}
          <div className="pa-batch-actions">
            <Button size="xs" variant="outline"
              title={allCollapsed ? t('展开全部分组') : t('折叠全部分组（只留组头）')}
              disabled={rows.length === 0}
              onClick={() => setCollapsed(allCollapsed ? new Set() : new Set(rows.map(row => row.provider)))}>
              {allCollapsed ? t('展开') : t('折叠')}
            </Button>
            {(!mobile || selected.size > 0) && (
              <>
                <Button size="xs" variant="outline" disabled={pending || selected.size === 0}
                  title={t('批量操作中枢：选择动作与作用账号（不可用的动作会标原因）')}
                  onClick={() => setBatchScope({ allowed: new Set(visible.map(selectionKey)), picked: new Set(selected) })}>
                  {t('批量操作')}
                </Button>
                <Button size="xs" variant="danger" disabled={pending || visible.every(a => !selected.has(a.id))}
                  onClick={() => requestBatch('revoke')}>
                  {t('批量撤销')}
                </Button>
                <Button size="xs" variant="danger" disabled={pending || deleteTargets.length === 0}
                  title={t('逐个删除已选账号：账号记录与凭据一并销毁，不可恢复')}
                  onClick={requestDeleteSelected}>{t('批量删除')}</Button>
              </>
            )}
          </div>
        </div>
      )}

      {state.kind === 'loading' && (
        <div className="pa-loading"><Skeleton height={90} /><Skeleton height={90} /><Skeleton height={90} /></div>
      )}
      {state.kind === 'disabled' && <p className="pa-empty">{t('当前部署未启用本地账号保管。')}</p>}
      {state.kind === 'error' && (
        <div className="pa-empty">
          <p role="alert">{t('无法读取账号。')}</p>
          <Button size="sm" variant="outline" onClick={refresh}>{t('重试')}</Button>
        </div>
      )}

      {state.kind === 'ready' && (
        accounts.length === 0 ? (
          mobile ? <AccountMobileEmpty empty onAdd={() => setAddOpen(true)} hasFilter={filterActive}
              onReset={() => { setProvider(''); setStatus(''); setRpmFacet('all'); setFailedUsageOnly(false); setGroupFilter(''); setPresentationGroup(''); setQuery(''); setMobileFacets(noMobileFacets); }} />
            : (
          <div className="pa-empty">
            <p>{t('暂无账号，请点击右上角「添加账号」')}</p>
            <Button size="sm" onClick={() => setAddOpen(true)}>{t('创建首个账号')}</Button>
          </div>
            )
        ) : visible.length === 0 ? (
          mobile ? <AccountMobileEmpty empty={false} onAdd={() => setAddOpen(true)} hasFilter={filterActive}
              onReset={() => { setProvider(''); setStatus(''); setRpmFacet('all'); setFailedUsageOnly(false); setGroupFilter(''); setPresentationGroup(''); setQuery(''); setMobileFacets(noMobileFacets); }} />
            : (
          <div className="pa-empty" role="status">
            <p>{hidden.length && !shown.length ? t('当前没有可显示的插件账号，请查看未显示的插件账号。') : t('当前筛选条件下没有账号')}</p>
            {filterActive && (
              <Button size="sm" variant="ghost" onClick={() => { setProvider(''); setStatus(''); setRpmFacet('all'); setFailedUsageOnly(false); setGroupFilter(''); setPresentationGroup(''); setQuery(''); setMobileFacets(noMobileFacets); }}>
                {t('清除筛选')}
              </Button>
            )}
          </div>
            )
        ) : (
          <>
            {state.kind === 'ready' && !state.stale && <CreditSplitPanel />}
            {accountTable}
          </>
        )
      )}

      <AddAccountDialog
        open={addOpen}
        accounts={accounts}
        existingProviders={existingProviders}
        onClose={() => {
          if (addLoginId !== null) {
            const active = accounts.find(item => item.id === addLoginId);
            if (active?.login_session) {
              const closing = active.login_session;
              void cancelSession(new AbortController().signal, active, closing)
                .catch(() => { /* best-effort cancel on close */ })
                .finally(() => { refresh(); });
            }
            closeLogin();
          }
          setAddOpen(false);
          refresh();
        }}
        onCreated={setNotice}
        onLinkCatalog={pending ? undefined : confirmCatalogLink}
        onContinueLogin={(account: Account, initialSession?: Session) => {
          // The create receipt is authoritative. If the wizard already opened a challenge session,
          // jump straight into ChallengeBox without resetting back to MethodPicker.
          const enriched: Account = initialSession ? { ...account, login_session: initialSession } : account;
          listReads.current?.controller.abort();
          reloadToken.current += 1;
          setState(current => ({
            kind: 'ready',
            accounts: [...(current.kind === 'ready' ? current.accounts : []).filter(row => row.id !== enriched.id), enriched],
            unsupported: current.kind === 'ready' ? current.unsupported : new Set<string>(),
          }));
          setAddLoginId(enriched.id);
          if (enriched.login_session) {
            setLogin({ kind: 'idle' });
          } else {
            openLogin(enriched);
          }
        }}
        declaredLogin={declaredLogin}
        authorization={addLoginId === null ? undefined : (() => {
          const account = accounts.find(item => item.id === addLoginId);
          return {
            accountId: addLoginId,
            busy: working.current && pending,
            notice,
            panel: (account && loginPanelFor(account)) || <p role="status">{t('账号已变化或当前状态不允许此操作，请刷新后重试。')}</p>,
          };
        })()}
      />
      <AccountSettingsDialog
        account={settingsAccount}
        missing={Boolean(settingsFor && !settingsAccount)}
        pending={pending}
        groups={savedGroups}
        onClose={() => setSettingsFor(null)}
        onSaveSettings={saveSettings}
        onSaveEnabled={saveEnabledOnly}
        onSaved={() => { refresh(); }}
          onSaveMeta={(account, label, group) => saveSettings(account, label, group, account.status === "active")}
        onExport={account => { setSettingsFor(null); handlers.onExport?.(account); }}
        onReveal={account => { setSettingsFor(null); handlers.onReveal?.(account); }}
        onLogin={account => { setSettingsFor(null); handlers.onLogin(account); }}
        onRenew={account => { setSettingsFor(null); handlers.onRenew(account); }}
        onRevoke={account => confirmRevoke(account)}
        onDelete={account => confirmDelete(account)}
        onLinkCatalog={confirmCatalogLink}
      />
      <ConfirmDialog state={confirm} onClose={() => setConfirm(null)} />
      <RevealCredentialsDialog revealed={reveal} onClose={() => setReveal(null)} />
      <GroupSettingsDialog
        open={groupSettingsOpen}
        onFilterProviders={ids => {
          if (!ids.length) return;
          setProviders(ids); setPresentationGroup(''); setGroupSettingsOpen(false);
        }}
        pending={pending}
        groups={{
          groupOrder: orderedRows.map(row => row.provider),
          members: Object.fromEntries(orderedRows.map(row => [row.provider, row.accounts])),
        }}
        onClose={() => setGroupSettingsOpen(false)}
        onChanged={() => { refresh(); }}
        onSave={queue => {
          // 只在「保存排序」时提交一次整队；关闭弹窗由用户确认提交后再收起。
          setGroupSettingsOpen(false);
          void mutate(async signal => {
            await reorderAccounts(signal, restoreHiddenQueueSlots(accounts, queue));
            return t('分组顺序已保存。');
          });
        }}
      />
      {showPacing && <BalanceQueryScheduleModal onClose={() => setShowPacing(false)} />}
      {warmup && <AccountWarmupDialog selection={warmup} masked={maskAccountNames} ordinals={maskOrdinals}
        onClose={() => setWarmup(null)} onUpdated={() => { setUsage({ kind: 'idle' }); refresh(); }} />}
      {batchScope && (
        <BatchActionsDialog
          onWarmup={targets => { setBatchScope(null); setWarmup(targets); }}
          masked={maskAccountNames}
          ordinals={maskOrdinals}
          provider={batchScope.provider}
          accounts={visible.filter(account => batchScope.allowed.has(selectionKey(account))
            && (!batchScope.provider || account.provider === batchScope.provider))}
          selected={batchScope.picked}
          runConfigBatch={mutate}
          busy={pending}
          onClose={() => setBatchScope(null)}
          onRun={(verb, targets) => {
            setBatchScope(null);
            const ids = new Set(targets.map(account => account.id));
            const hidden = hiddenSelectionIds(visible, ids);
            if (!batchScope.provider) setPickedScopes(new Set(targets.map(selectionKey)));
            if (verb === 'metadata') {
              downloadAccountMetadata(targets, ids);
            } else if (verb === 'renew') {
              const snapshot = targets.filter(account => canRenew(account));
              requestRenewFor(snapshot, targets.length - snapshot.length + hidden.length);
            } else if (verb === 'refresh') {
              requestRefreshFor(targets);
            } else {
              requestBatchFor(verb, targets);
            }
          }}
        />
      )}
    </section>
  );
}
