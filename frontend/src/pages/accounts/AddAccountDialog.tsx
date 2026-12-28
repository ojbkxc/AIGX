/**
 * 「添加账号」弹窗。
 *
 * 两步形态：第一步分段选择（全部 / Agent / Web / API 模板 / 已建 API）+ 搜索 +
 * 卡片（图标 / 版本 / 账号数 / 原包来源是否就绪）。其中「API 模板 / 已建 API」段
 * 提供原生供应渠道的预置模板与自定义供应商（CustomProviderPanel）入口。
 * 第二步：保留原包来源 / 预登记 / 租户选择与插件声明字段的只读预览，并为命中内置
 * 配置表的提供商提供「按内置表单填写」（BuiltinProviderForm）。
 */
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { registryCheckinHref, registryModelReviewHref } from '../../lib/registryCheckinNavigation';
import { useTranslation } from 'react-i18next';
import { Search } from 'lucide-react';
import Modal from '../../components/ui/Modal';
import Button from '../../components/ui/Button';
import Select from '../../components/ui/Select';
import Skeleton from '../../components/ui/Skeleton';
import AddAccountConfigPanes from './AddAccountConfigPanes';
import BuiltinAccountModelsPane from './BuiltinAccountModelsPane';
import DeclaredLoginFields from './AddAccountDeclaredFieldsPane';
import { sourceLabel } from './mappers';
import { sameEvidence } from '../../api/pluginPreview';
import ProviderIcon from './ProviderIcon';
import { NATIVE_CHANNEL_TEMPLATE, NATIVE_CHANNEL_LIST, PRESET_PROVIDERS } from '../../lib/channelTemplateEntry';
import * as accountApi from './api';
import { createProviderAccount } from './api';
import { isLoginMethod, type Account, type LoginMethodInfo, type PreEnrollment, type ProviderOption, type Session } from './types';
import { declaredMethodList, type DeclaredMethod } from './addAccountDeclaredFields';
import BuiltinProviderForm from './addwizard/BuiltinProviderForm';
import CustomProviderPanel from './addwizard/CustomProviderPanel';
import CcSwitchImportPanel from './addwizard/CcSwitchImportPanel';
import WorkBuddyA2aAddForm, { isWorkbuddyProvider, type WorkBuddySubmitInput } from './addwizard/WorkBuddyA2aAddForm';
import { builtinConfigOf } from './addwizard/builtinFormConfigs';
import { CUSTOM_API_TEMPLATES } from './addwizard/customTemplates';
import { executeBuiltinSubmission } from './addwizard/builtinSubmit';
import type { BuiltinSubmitOutcome, BuiltinSubmitPayload } from './addwizard/builtinSubmit';
import {
  defaultPreCreateDraft, draftToConfigPatch, hasPendingConfigPatch, validatePreCreateDraft,
  type PreCreateSettingsDraft,
} from './addwizard/preCreateSettings';
import './accounts.css';
import './AddAccountPicker.css';
import './AddAccountA2aDialog.css';
import './addwizard/addwizard.css';

type Segment = 'all' | 'agent' | 'web' | 'api' | 'custom';

function optionalApi<K extends keyof typeof accountApi>(key: K): (typeof accountApi)[K] | undefined {
  try {
    const fn = accountApi[key];
    return typeof fn === 'function' ? fn : undefined;
  } catch {
    return undefined;
  }
}

const subscriptionIds = new Set(['claude-subscription', 'chatgpt-subscription', 'codex-subscription']);
function pickerFamily(item: ProviderOption): 'api' | 'web' | 'agent' {
  return subscriptionIds.has(item.provider.replace(/^agent2api-wasm-/, '')) ? 'api' : item.family === 'web' ? 'web' : 'agent';
}

/** 自定义 API（预置模板 / 已建渠道）的选中项。 */
type CustomApiSelection = {
  mode: 'template' | 'new' | 'existing';
  label: string;
  templateKey?: string;
  /** 已建渠道 id（mode === 'existing' 时用于追加 Key）。 */
  channelId?: string;
};

export type AddAccountDialogProps = {
  open: boolean;
  accounts: Account[];
  onClose: () => void;
  onCreated: (notice: string) => void;
  onContinueLogin?: (account: Account, initialSession?: Session) => void;
  onLinkCatalog?: (account: Account) => void;
  authorization?: { accountId: string; panel: React.ReactNode; busy: boolean; notice: string };
  /** 上一次登录时读到的该提供商登录声明（按 provider 匹配），用于第二步只读预览。 */
  declaredLogin?: { provider: string; sourceLock: Account['source_lock']; methods: DeclaredMethod[] } | null;
  /** 已存在的自定义 API 渠道（用于「已建 API」分段卡片与重复 endpoint 检测）；不传时不展示假计数。 */
  existingProviders?: Array<{ id?: string; name: string; baseUrl?: string }>;
  /** 外部接管内置表单提交（不传则内置调 createProviderAccount + importCredential/startLogin）。 */
  onBuiltinSubmit?: (payload: BuiltinSubmitPayload) => void | Promise<void>;
  /** 外部接管自定义 API 创建（不传则 CustomProviderPanel 默认 POST /api/channels）。 */
  onCreateCustom?: (draft: Parameters<NonNullable<React.ComponentProps<typeof CustomProviderPanel>['onCreateCustom']>>[0]) => void | Promise<void>;
};

export default function AddAccountDialog({
  open, accounts, onClose, onCreated, onContinueLogin, authorization, declaredLogin,
  existingProviders, onBuiltinSubmit, onCreateCustom, onLinkCatalog,
}: AddAccountDialogProps) {
  const { t, i18n } = useTranslation();
  const titleId = useId();
  const cardNodes = useRef(new Map<string, HTMLButtonElement>());
  const focusProvider = useRef<string | null>(null);
  const draftProvider = useRef<string | null>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const [options, setOptions] = useState<{ kind: 'loading' | 'error' } | { kind: 'ready'; value: ProviderOption[] }>({ kind: 'loading' });
  const [providerId, setProviderId] = useState<string | null>(null);
  const [segment, setSegment] = useState<Segment>('all');
  const [providerQuery, setProviderQuery] = useState('');
  const [lockIndex, setLockIndex] = useState('');
  const [preEnrollId, setPreEnrollId] = useState('');
  const [tenant, setTenant] = useState('');
  const [pending, setPending] = useState(false);
  const createRequest = useRef<AbortController | null>(null);
  const submitted = useRef(false);
  const [error, setError] = useState('');
  const [label, setLabel] = useState('');
  const [group, setGroup] = useState('');
  const [configSaving, setConfigSaving] = useState(false);
  const [created, setCreated] = useState<Account | null>(null);

  const [builtinMode, setBuiltinMode] = useState(false);
  const [customApi, setCustomApi] = useState<CustomApiSelection | null>(null);
  const [showCcSwitch, setShowCcSwitch] = useState(false);
  const [preCreateDraft, setPreCreateDraft] = useState<PreCreateSettingsDraft>(defaultPreCreateDraft);
  const [liveMethods, setLiveMethods] = useState<LoginMethodInfo[] | null>(null);
  const [liveMethodsLegacy, setLiveMethodsLegacy] = useState(false);
  const [liveMethodsLoading, setLiveMethodsLoading] = useState(false);
  const [discoveryRetry, setDiscoveryRetry] = useState(0);
  const [wbFooterHost, setWbFooterHost] = useState<HTMLDivElement | null>(null);
  const [wbAuthUrl, setWbAuthUrl] = useState('');
  const [wbBrowserOpened, setWbBrowserOpened] = useState<boolean | undefined>(undefined);
  const [activePaneOverride, setActivePaneOverride] = useState<number | null>(null);

  const normalizedLocale = (() => {
    const raw = (i18n?.language || 'zh-CN').trim().toLowerCase().replace(/_/g, '-');
    if (raw === 'zh-hant' || raw === 'zh-tw' || raw === 'zh-hk') return 'zh-Hant';
    if (raw.startsWith('zh')) return 'zh-CN';
    if (raw.startsWith('en')) return 'en';
    if (raw.startsWith('ja')) return 'ja';
    if (raw.startsWith('ko')) return 'ko';
    if (raw.startsWith('pt')) return 'pt-BR';
    return 'zh-CN';
  })();

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    submitted.current = false;
    focusProvider.current = null;
    draftProvider.current = null;
    setPending(false);
    setOptions({ kind: 'loading' });
    setProviderId(null);
    setSegment('all');
    setProviderQuery('');
    setLockIndex('');
    setPreEnrollId('');
    setTenant('');
    setLabel('');
    setGroup('');
    setConfigSaving(false);
    setCreated(null);
    setError('');
    setBuiltinMode(false);
    setCustomApi(null);
    setShowCcSwitch(false);
    setPreCreateDraft(defaultPreCreateDraft());
    setLiveMethods(null);
    setLiveMethodsLegacy(false);
    setLiveMethodsLoading(false);
    setWbAuthUrl('');
    setWbBrowserOpened(undefined);
    setActivePaneOverride(null);
    accountApi.listCreateProviders(controller.signal).then(
      value => { if (!controller.signal.aborted) setOptions({ kind: 'ready', value }); },
      () => { if (!controller.signal.aborted) setOptions({ kind: 'error' }); },
    );
    return () => {
      controller.abort();
      createRequest.current?.abort();
    };
  }, [open]);

  const providers = useMemo(() => (options.kind === 'ready' ? options.value : []), [options]);
  const counts = useMemo(() => {
    const map = new Map<string, number>();
    for (const account of accounts) map.set(account.provider, (map.get(account.provider) ?? 0) + 1);
    return map;
  }, [accounts]);
  const segmentCounts = useMemo(() => {
    const out: Record<Segment, number> = {
      all: providers.length + PRESET_PROVIDERS.length,
      agent: 0,
      web: 0,
      api: CUSTOM_API_TEMPLATES.length,
      custom: existingProviders?.length ?? 0,
    };
    for (const item of providers) out[pickerFamily(item)] += 1;
    return out;
  }, [providers, existingProviders]);

  const visibleProviders = useMemo(() => {
    const query = providerQuery.trim().toLowerCase();
    return providers.filter(item => {
      if (segment !== 'all' && segment !== pickerFamily(item)) return false;
      if (query === '') return true;
      return [item.label, item.provider].some(value => (value ?? '').toLowerCase().includes(query));
    });
  }, [providers, segment, providerQuery]);

  const query = providerQuery.trim().toLowerCase();
  const presetHits = PRESET_PROVIDERS.filter((p: { key: string; name: string; protocol: string }) => [p.key, p.name, p.protocol].some(v => v.toLowerCase().includes(query)));
  const showPresets = segment === 'all';
  const picked = providerId !== null ? providers.find(item => item.provider === providerId) : undefined;
  const pickedBuiltin = useMemo(() => builtinConfigOf(picked?.provider), [picked]);

  // 进入第 2 步后直接向后端预查该插件声明的登录方式（无需先建空账号）
  useEffect(() => {
    if (!open || !picked || authorization) {
      setLiveMethods(null);
      setLiveMethodsLegacy(false);
      setLiveMethodsLoading(false);
      return;
    }
    const discoverFn = optionalApi('discoverProviderLoginMethods');
    if (!discoverFn) {
      setLiveMethods(null);
      setLiveMethodsLegacy(false);
      setLiveMethodsLoading(false);
      return;
    }
    const controller = new AbortController();
    setLiveMethods(null);
    setLiveMethodsLegacy(false);
    setLiveMethodsLoading(true);
    void discoverFn(controller.signal, picked.provider, normalizedLocale)
      .then(res => {
        if (controller.signal.aborted) return;
        const rawList = Array.isArray(res) ? res : Array.isArray(res?.methods) ? res.methods : [];
        const valid = Array.isArray(res) || (res?.provider === picked.provider && res.hasInstalledPlugin === true)
          ? rawList.filter(isLoginMethod) : [];
        setLiveMethods(valid);
        setLiveMethodsLegacy(
          !Array.isArray(res) && res?.hasInstalledPlugin === true && valid.length === 0
            && res.provider === picked.provider && res.unavailableReason === 'legacy_login_fallback',
        );
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setLiveMethods(null);
          setLiveMethodsLegacy(false);
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLiveMethodsLoading(false);
      });
    return () => controller.abort();
  }, [open, picked, authorization, normalizedLocale, discoveryRetry]);

  const locks = picked?.sourceLocks ?? [];
  const lock = lockIndex !== '' ? locks[Number(lockIndex)] : undefined;
  const declaredStateRow = picked && lock && declaredLogin && declaredLogin.provider === picked.provider &&
    sameEvidence(declaredLogin.sourceLock, lock)
    ? { kind: 'ready' as const, methods: declaredLogin.methods }
    : liveMethods && liveMethods.length > 0
      ? { kind: 'ready' as const, methods: declaredMethodList(liveMethods) }
      : { kind: 'unknown' as const };
  const activeReceipt = authorization && created?.id === authorization.accountId ? created : null;
  const currentAccount = activeReceipt && accounts.find(a => a.id === activeReceipt.id &&
    a.provider === activeReceipt.provider && a.tenant_id === activeReceipt.tenant_id &&
    sameEvidence(a.source_lock, activeReceipt.source_lock) && a.revision >= activeReceipt.revision);
  const scopedAccount = currentAccount && currentAccount.generation === activeReceipt?.generation ? currentAccount : null;
  const configAccount = currentAccount ?? activeReceipt;
  const used = useMemo(() => new Set(accounts.map(account => account.pre_enroll_account_id)), [accounts]);
  const eligible: PreEnrollment[] = picked && lock
    ? picked.preEnrollments.filter(pre =>
      pre.status === 'pre_enrolled' && !used.has(pre.id) && sameEvidence(pre.source_lock, lock))
    : [];
  const preEnrollment = eligible.find(pre => pre.id === preEnrollId);

  const pickProvider = (item: ProviderOption) => {
    if (item.sourceLocks.length === 0) return;
    // Back → same plugin may resume its unsaved settings; switching must never
    // route another plugin's new account into that tenant or reuse its settings.
    if (draftProvider.current !== null && draftProvider.current !== item.provider) {
      setTenant('');
      setLabel('');
      setGroup('');
      setPreCreateDraft(defaultPreCreateDraft());
      setWbAuthUrl('');
      setWbBrowserOpened(undefined);
    }
    draftProvider.current = item.provider;
    setProviderId(item.provider);
    setLockIndex(item.sourceLocks.length === 1 ? '0' : '');
    setPreEnrollId('');
    setError('');
    setCustomApi(null);
    setShowCcSwitch(false);
    setBuiltinMode(false);
    setActivePaneOverride(null);
  };

  useEffect(() => {
    if (open && providerId === null && customApi === null && !showCcSwitch && focusProvider.current !== null) {
      cardNodes.current.get(focusProvider.current)?.focus();
      focusProvider.current = null;
    }
  }, [open, providerId, customApi, showCcSwitch]);

  const backToPick = () => {
    focusProvider.current = providerId;
    setProviderId(null);
    setCustomApi(null);
    setShowCcSwitch(false);
    setBuiltinMode(false);
    setLockIndex('');
    setPreEnrollId('');
    setError('');
    setActivePaneOverride(null);
  };

  const validatePreCreate = (): boolean => {
    const issue = validatePreCreateDraft(preCreateDraft);
    if (issue) {
      setActivePaneOverride(issue.pane);
      setError(t(issue.message));
      return false;
    }
    return true;
  };

  const applyPreCreateConfig = async (signal: AbortSignal, receipt: Account): Promise<Account> => {
    const mergedDraft: PreCreateSettingsDraft = {
      ...preCreateDraft,
      label: preCreateDraft.label.trim() || label.trim(),
      group: preCreateDraft.group.trim() || group.trim(),
    };
    const patch = draftToConfigPatch({ ...mergedDraft, label: '', group: '' });
    let next = receipt;
    if (Object.keys(patch).length > 0 || hasPendingConfigPatch({ ...mergedDraft, label: '', group: '' })) {
      const updateConfigFn = optionalApi('updateAccountConfig');
      if (updateConfigFn) {
        try {
          next = await updateConfigFn(signal, next, patch);
        } catch (err) {
          const detail = typeof accountApi.failureDetail === 'function' ? accountApi.failureDetail(err) : undefined;
          setError(
            detail
              ? t('账号已创建，但部分初始设置保存失败：{{detail}}', { detail })
              : t('账号已创建，但部分初始设置保存失败，请在账号设置中重新核对。'),
          );
        }
      }
    }
    if (!preCreateDraft.enabled) {
      const actionFn = optionalApi('runAccountAction');
      if (actionFn) {
        try {
          next = await actionFn(signal, next, 'disable');
        } catch {
          // 保持已建号状态，交由用户后续操作
        }
      }
    }
    return next;
  };

  const submit = async (directMethod?: LoginMethodInfo, startLegacyWeb = false) => {
    if (!picked || !lock || submitted.current || configSaving || authorization) return;
    if (!validatePreCreate()) return;
    submitted.current = true;
    setPending(true);
    setError('');
    const controller = new AbortController();
    try {
      createRequest.current = controller;
      const effectiveLabel = (label.trim() || preCreateDraft.label.trim());
      const effectiveGroup = (group.trim() || preCreateDraft.group.trim());
      const receiptRaw = await createProviderAccount(controller.signal, {
        provider: picked.provider, lock, preEnrollment, tenant,
        ...(effectiveLabel && { label: effectiveLabel }),
        ...(effectiveGroup && { group: effectiveGroup }),
      });
      if (controller.signal.aborted) return;
      const receipt = await applyPreCreateConfig(controller.signal, receiptRaw);
      if (controller.signal.aborted) return;
      if (directMethod?.kind === 'desktop') {
        const importFn = optionalApi('importCredential');
        if (importFn) {
          try {
            await importFn(controller.signal, receipt, { source: 'desktop' });
            onCreated(t('已从本机导入桌面端登录态。'));
            onClose();
            return;
          } catch (err) {
            const detail = typeof accountApi.failureDetail === 'function' ? accountApi.failureDetail(err) : undefined;
            setError(detail || t('导入桌面端登录态失败，请确认本机已登录官方客户端后重试。'));
            if (onContinueLogin) {
              setCreated(receipt);
              onContinueLogin(receipt);
              return;
            }
          }
        }
      }
      const startLoginFn = optionalApi('startLogin');
      if (startLoginFn && ((directMethod && directMethod.kind !== 'api' && directMethod.kind !== 'desktop') || startLegacyWeb)) {
        try {
          const started = await startLoginFn(controller.signal, receipt, {
            ...(directMethod && directMethod.kind !== 'api' ? { methodIndex: directMethod.method_index } : {}),
            locale: normalizedLocale,
          });
          if (controller.signal.aborted) return;
          if (started.outcome === 'authorized') {
            onCreated(t('授权登录已完成，服务端凭据已保存。'));
            onClose();
            return;
          }
          onCreated(t('账号已创建，请在下方继续完成授权登录。'));
          if (onContinueLogin) {
            setCreated(receipt);
            onContinueLogin(receipt, started.session);
            return;
          }
        } catch {
          // 落回到通用授权步骤，让用户重试
        }
      }
      onCreated(t('账号已创建，尚未完成授权登录。'));
      if (onContinueLogin && receipt.provider === picked.provider && receipt.tenant_id === (tenant.trim() || 'default') && sameEvidence(receipt.source_lock, lock)) {
        setCreated(receipt);
        onContinueLogin(receipt);
        return;
      }
      onClose();
    } catch {
      if (controller.signal.aborted) return;
      submitted.current = false;
      setError(t('无法创建账号，请核对插件、原包来源与预登记后重试。'));
    } finally {
      if (!controller.signal.aborted) setPending(false);
    }
  };

  const handleBuiltinPayload = async (payload: BuiltinSubmitPayload): Promise<void> => {
    if (!picked || !lock) throw new Error('missing lock');
    if (!validatePreCreate()) throw new Error('invalid pre-create config');
    if (onBuiltinSubmit) {
      await onBuiltinSubmit(payload);
      return;
    }
    const configMethod = pickedBuiltin?.methods.find(m => m.id === payload.methodId)
      ?? { id: payload.methodId, label: '', loginKind: 'manual-import' as const };
    const effectiveName = payload.name.trim() || label.trim() || preCreateDraft.label.trim();
    const effectiveGroup = group.trim() || preCreateDraft.group.trim();
    const updateConfigFn = optionalApi('updateAccountConfig');
    const outcome: BuiltinSubmitOutcome = await executeBuiltinSubmission({
      createAccount: input => createProviderAccount(new AbortController().signal, {
        ...input,
        ...(effectiveName ? { label: effectiveName } : {}),
        ...(effectiveGroup ? { group: effectiveGroup } : {}),
      }),
      updateLabel: (acct, nextLabel) => accountApi.updateAccountLabel(new AbortController().signal, acct, nextLabel),
      updateConfig: updateConfigFn
        ? (acct, patch) => updateConfigFn(new AbortController().signal, acct, patch)
        : undefined,
      discoverMethods: (id, locale) => accountApi.discoverLoginMethods(new AbortController().signal, id, locale),
      importCredential: (acct, source) => accountApi.importCredential(new AbortController().signal, acct, source),
      startLogin: (acct, options) => accountApi.startLogin(new AbortController().signal, acct, options),
      isLoginMethod: (value): value is LoginMethodInfo => isLoginMethod(value),
      locale: normalizedLocale,
    }, { ...payload, name: effectiveName, provider: picked.provider }, configMethod);

    const extra = outcome.notes.join(' ');
    if (outcome.status === 'imported') {
      await applyPreCreateConfig(new AbortController().signal, outcome.account);
      onCreated(extra ? `${t('凭据已导入并保存到服务端。')} ${extra}` : t('凭据已导入并保存到服务端。'));
      onClose();
      return;
    }
    if (outcome.status === 'authorized') {
      await applyPreCreateConfig(new AbortController().signal, outcome.account);
      onCreated(t('授权登录已完成，服务端凭据已保存。'));
      onClose();
      return;
    }
    const updated = await applyPreCreateConfig(new AbortController().signal, outcome.account);
    setCreated(updated);
    onCreated(extra || t('账号已创建，尚未完成授权登录。'));
    if (onContinueLogin) onContinueLogin(updated, outcome.session); else onClose();
  };

  const isWorkbuddy = isWorkbuddyProvider(picked?.provider);
  const authIsWorkbuddy = isWorkbuddyProvider(configAccount?.provider);

  const handleWorkBuddySubmit = async (input: WorkBuddySubmitInput): Promise<void> => {
    if (!picked || !lock || submitted.current || configSaving || authorization) return;
    if (!validatePreCreate()) return;
    if (!input.method && !liveMethodsLegacy) {
      setError(input.kind === 'web' ? t('无法发起网页登录，请核对插件与原包来源后重试。') : t('导入失败，请核对凭证内容与插件状态后重试。'));
      setDiscoveryRetry(value => value + 1);
      return;
    }
    submitted.current = true;
    setPending(true);
    setError('');
    const controller = new AbortController();
    createRequest.current = controller;
    let pendingAccount: Account | undefined;
    try {
      const effectiveLabel = (label.trim() || preCreateDraft.label.trim());
      const effectiveGroup = (group.trim() || preCreateDraft.group.trim());

      // 多文件 / 多账号 JSON 批量导入直接走 batch-import 接口
      if (input.kind === 'file') {
        const isMulti = input.uploads.length > 1
          || input.uploads.some(u => u.accountCount > 1)
          || (() => {
            if (input.uploads.length > 0 || !input.rawText) return false;
            try {
              const p = JSON.parse(input.rawText) as unknown;
              return Array.isArray(p) || (Boolean(p) && typeof p === 'object' && Array.isArray((p as Record<string, unknown>).accounts));
            } catch {
              return false;
            }
          })();
        if (isMulti) {
          const batchFn = optionalApi('batchImportCredentialBundle');
          if (!batchFn) {
            setError(t('当前部署未启用批量导入接口。'));
            submitted.current = false;
            return;
          }
          const toUtf8Text = (content?: string, base64?: string): string => {
            if (typeof content === 'string') return content;
            if (!base64) return '';
            const bin = window.atob(base64);
            const bytes = Uint8Array.from(bin, ch => ch.charCodeAt(0));
            return new TextDecoder('utf-8').decode(bytes);
          };
          let totalAdded = 0;
          let totalUpdated = 0;
          let totalFailed = 0;
          const errorLines: string[] = [];
          const importedAccounts: Account[] = [];
          const items = input.uploads.length > 0
            ? input.uploads.map(u => ({ content: toUtf8Text(u.content, u.base64), pw: input.bundlePassword }))
            : [{ content: input.rawText, pw: input.bundlePassword }];
          for (const item of items) {
            const res = await batchFn(controller.signal, {
              provider: picked.provider,
              content: item.content,
              ...(item.pw ? { bundlePassword: item.pw } : {}),
              ...(effectiveLabel ? { labelPrefix: effectiveLabel } : {}),
              ...(effectiveGroup ? { group: effectiveGroup } : {}),
            });
            totalAdded += res.added;
            totalUpdated += res.updated;
            totalFailed += res.failed;
            for (const e of res.errors) errorLines.push(`${e.name || t('未命名账号')}：${e.error}`);
            for (const acc of res.accounts) {
              if (!importedAccounts.some(row => row.id === acc.id)) importedAccounts.push(acc);
            }
          }
          if (controller.signal.aborted) return;
          // Apply the configured initial 5-pane settings to every imported account.
          const settingsPatch = draftToConfigPatch(preCreateDraft);
          delete settingsPatch.label;
          delete settingsPatch.group;
          let settingsWarnings = 0;
          const updateCfgFn = optionalApi('updateAccountConfig');
          if (Object.keys(settingsPatch).length > 0 && updateCfgFn) {
            for (const acc of importedAccounts) {
              try {
                await updateCfgFn(controller.signal, acc, settingsPatch);
              } catch {
                settingsWarnings += 1;
              }
            }
          }
          if (controller.signal.aborted) return;
          if (totalFailed > 0) {
            const preview = errorLines.slice(0, 6).join('；');
            const more = errorLines.length > 6 ? t('；其余 {{n}} 项失败未展开', { n: errorLines.length - 6 }) : '';
            setError(t('部分导入失败：新增 {{added}} 个、更新 {{updated}} 个、失败 {{failed}} 个。{{details}}', {
              added: totalAdded, updated: totalUpdated, failed: totalFailed, details: preview + more,
            }) + (settingsWarnings > 0 ? t('（另有 {{n}} 个账号的初始设置未保存）', { n: settingsWarnings }) : ''));
            onCreated(t('批量导入部分完成：成功 {{n}} 个，失败 {{m}} 个。', { n: totalAdded + totalUpdated, m: totalFailed }));
            return;
          }
          if (settingsWarnings > 0) {
            onCreated(t('账号已导入，但有 {{n}} 个账号的初始设置未保存，请在账号设置中核对。', { n: settingsWarnings }));
            return;
          }
          onCreated(t('批量导入完成：新增 {{a}} 个、更新 {{u}} 个账号。', { a: totalAdded, u: totalUpdated }));
          onClose();
          return;
        }
      }

      const receiptRaw = await createProviderAccount(controller.signal, {
        provider: picked.provider,
        lock,
        preEnrollment,
        tenant,
        ...(effectiveLabel && { label: effectiveLabel }),
        ...(effectiveGroup && { group: effectiveGroup }),
      });
      if (controller.signal.aborted) return;
      const receipt = await applyPreCreateConfig(controller.signal, receiptRaw);
      if (controller.signal.aborted) return;

      pendingAccount = receipt;
      if (input.kind === 'web') {
        const startLoginFn = optionalApi('startLogin');
        if (startLoginFn) {
          const startOptions: { methodIndex?: number; inputs?: Record<string, string>; mode?: string; locale?: string } = {
            locale: normalizedLocale,
          };
          if (input.method) startOptions.methodIndex = input.method.method_index;
          if (Object.keys(input.inputs).length > 0) startOptions.inputs = input.inputs;
          if (input.noAutoOpen) startOptions.mode = 'external';
          const started = await startLoginFn(controller.signal, receipt, startOptions);
          if (controller.signal.aborted) return;
          if (started.outcome === 'authorized') {
            onCreated(t('授权登录已完成，服务端凭据已保存。'));
            onClose();
            return;
          }
          const url = started.session?.challenge.auth_url ?? '';
          if (url && /^https?:\/\//i.test(url)) {
            setWbAuthUrl(url);
            if (!input.noAutoOpen) {
              const win = window.open(url, '_blank', 'noopener,noreferrer');
              setWbBrowserOpened(Boolean(win));
            } else {
              setWbBrowserOpened(false);
            }
          }
          onCreated(t('账号已创建，请在下方继续完成授权登录。'));
          if (onContinueLogin) {
            setCreated(receipt);
            onContinueLogin(receipt, started.session);
            return;
          }
        }
        onCreated(t('账号已创建，尚未完成授权登录。'));
        if (onContinueLogin) {
          setCreated(receipt);
          onContinueLogin(receipt);
          return;
        }
        onClose();
        return;
      }

      const importFn = optionalApi('importCredential');
      if (!importFn) {
        setError(t('当前部署未启用凭据导入接口。'));
        setCreated(receipt);
        onCreated(t('账号已创建，尚未完成授权登录。'));
        if (onContinueLogin) onContinueLogin(receipt); else onClose();
        return;
      }
      if (input.kind === 'file') {
        const single = input.uploads[0];
        if (single?.isZsb && single.base64) {
          await importFn(controller.signal, receipt, {
            source: 'file_base64',
            ...(input.method ? { methodIndex: input.method.method_index } : {}),
            authFileB64: single.base64,
            authFileName: single.fileName,
            ...(input.bundlePassword ? { bundlePassword: input.bundlePassword } : {}),
            ...(Object.keys(input.inputs).length ? { inputs: input.inputs } : {}),
          });
        } else {
          await importFn(controller.signal, receipt, {
            source: 'file',
            ...(input.method ? { methodIndex: input.method.method_index } : {}),
            authFileContent: single?.content ?? input.rawText,
            authFileName: single?.fileName ?? 'workbuddy-desktop.info',
            ...(Object.keys(input.inputs).length ? { inputs: input.inputs } : {}),
          });
        }
        if (controller.signal.aborted) return;
        onCreated(t('凭据已导入并保存到服务端。'));
        onClose();
        return;
      }

      await importFn(controller.signal, receipt, {
        source: 'desktop',
        ...(input.method ? { methodIndex: input.method.method_index } : {}),
        ...(Object.keys(input.inputs).length ? { inputs: input.inputs } : {}),
      });
      if (controller.signal.aborted) return;
      onCreated(t('凭据已导入并保存到服务端。'));
      onClose();
    } catch {
      if (controller.signal.aborted) return;
      if (pendingAccount) {
        // Creation already committed. Continue on that receipt; replaying create on retry duplicates it.
        setCreated(pendingAccount);
        onCreated(t('账号已创建，尚未完成授权登录。'));
        if (onContinueLogin) onContinueLogin(pendingAccount); else onClose();
        return;
      }
      submitted.current = false;
      setError(
        input.kind === 'web'
          ? t('无法发起网页登录，请核对插件与原包来源后重试。')
          : t('导入失败，请核对凭证内容与插件状态后重试。'),
      );
    } finally {
      if (!controller.signal.aborted) setPending(false);
    }
  };

  const pickedName = picked ? (picked.label?.trim() || picked.provider) : '';
  const activeHeaderProvider = authorization && configAccount ? configAccount.provider : picked?.provider;
  const activeHeaderName = pickedName || activeHeaderProvider || '';
  const title = showCcSwitch ? (
    <span className="pa-head-title"><span>{t('从 cc-switch 导入')}</span></span>
  ) : customApi ? (
    <span className="pa-head-title">
      <span>{t('添加 {{name}} 账号', { name: customApi.label })}</span>
    </span>
  ) : activeHeaderProvider ? (
    <span className="pa-a2a-head">
      <ProviderIcon provider={activeHeaderProvider} label={activeHeaderName} className="pa-head-mark" />
      <span className="pa-a2a-head-copy">
        <span className="pa-a2a-head-title">{t('添加 {{name}} 账号', { name: activeHeaderName })}</span>
        <span className="pa-a2a-head-sub">{activeHeaderName} · {t('新建账号配置')}</span>
      </span>
    </span>
  ) : t('添加账号');

  const nativeEntries = <aside className="pa-picker-native" aria-label={t('原生 API 渠道')}>
    <Link to={NATIVE_CHANNEL_TEMPLATE}>{t('API 模板：新建供应商')}</Link>
    <Link to={NATIVE_CHANNEL_LIST}>{t('已建 API：管理供应商')}</Link>
    <small>{t('这两个入口使用供应渠道，不创建插件账号。')}</small>
  </aside>;

  const segmentButtons = (
    <div className="pa-segments" role="group" aria-label={t('插件类型')}>
      {(['all', 'agent', 'web', 'api', 'custom'] as const).map(key => (
        <button key={key} type="button" className="pa-segment"
          aria-pressed={segment === key}
          onClick={() => { setSegment(key); setCustomApi(null); setShowCcSwitch(false); }}>
          {key === 'all' ? t('全部')
            : key === 'agent' ? 'Agent'
              : key === 'web' ? 'Web'
                : key === 'api' ? t('API 模板：新建供应商') : t('已建 API：管理供应商')}
          <span>{segmentCounts[key]}</span>
        </button>
      ))}
    </div>
  );

  const searchBox = (
    <div className="pa-picker-search">
      <label className="pa-search">
        <Search size={14} aria-hidden />
        <input type="search" ref={searchInput}
          value={providerQuery}
          placeholder={t('搜索提供商…')}
          aria-label={t('搜索提供商')}
          onChange={event => setProviderQuery(event.target.value)}
        />
      </label>
      {providerQuery && <button type="button" className="pa-picker-clear"
        aria-label={t('清除搜索')} onClick={() => { setProviderQuery(''); searchInput.current?.focus(); }}>×</button>}
    </div>
  );

  const customApiCards = (() => {
    const kw = providerQuery.trim().toLowerCase();
    const templates = CUSTOM_API_TEMPLATES.filter(tpl =>
      !kw || [tpl.name, tpl.key, tpl.baseUrl].some(v => v.toLowerCase().includes(kw)));
    const existing = (existingProviders ?? []).filter(item =>
      !kw || item.name.toLowerCase().includes(kw) || (item.baseUrl ?? '').toLowerCase().includes(kw));
    const subscriptionPlugins = segment === 'api' ? visibleProviders : [];
    return (
      <div className="pa-wiz-api-cards">
        {subscriptionPlugins.length > 0 && (
          <div>
            <h4>{t('订阅插件账号')}</h4>
            <ul className="pa-cards" aria-label={t('订阅插件账号')}>
              {subscriptionPlugins.map(item => {
                const ready = item.sourceLocks.length > 0;
                const name = item.label?.trim() || item.provider;
                return (
                  <li key={item.provider}>
                    <button type="button" className="pa-card" disabled={!ready} onClick={() => pickProvider(item)}>
                      <ProviderIcon provider={item.provider} label={name} className="pa-card-logo" />
                      <span className="pa-card-info">
                        <strong className="pa-card-name">{name}</strong>
                        <small className="pa-card-sub">{item.provider}</small>
                      </span>
                      <span className="pa-card-go" aria-hidden="true">›</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
        )}
        {segment === 'custom' && (
          <div>
            <h4>{t('已建 API')}</h4>
            {existing.length === 0 ? (
              <p role="status" className="pa-wiz-hint">{t('还没有已建 API 渠道记录；可在「API 模板」新建，或到「已建 API：管理供应商」查看。')}</p>
            ) : (
              <ul className="pa-wiz-api-card-list" aria-label={t('已建 API')}>
                {existing.map(item => (
                  <li key={`${item.id ?? item.name}-${item.baseUrl}`}>
                    <button type="button" className="pa-card" onClick={() => setCustomApi({
                      mode: 'existing', label: item.name, templateKey: undefined, channelId: item.id,
                    })}>
                      <span className="pa-card-info">
                        <strong className="pa-card-name">{item.name}</strong>
                        <small className="pa-card-sub">{item.baseUrl}</small>
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <div className="pa-login-actions" style={{ marginTop: 10 }}>
              <Button size="sm" variant="outline" onClick={() => setCustomApi({ mode: 'new', label: t('自定义提供商') })}>
                + {t('新建自定义提供商')}
              </Button>
            </div>
          </div>
        )}
        {segment === 'api' && (
          <div>
            <h4>{t('API 模板')}</h4>
            {templates.length === 0
              ? <p role="status">{t('没有匹配的提供商')}</p>
              : (
                <ul className="pa-wiz-api-card-list" aria-label={t('预置 API 模板')}>
                  {templates.map(tpl => (
                    <li key={tpl.key}>
                      <button type="button" className="pa-wiz-entry-card"
                        onClick={() => setCustomApi({ mode: 'template', label: tpl.name, templateKey: tpl.key })}>
                        <strong>{tpl.name}</strong>
                        <small className="pa-wiz-hint">{t('使用模板新建提供商')} · {tpl.channelType}</small>
                        <small className="pa-wiz-hint">{tpl.baseUrl || t('填写自己的 API 地址')}</small>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            <div className="pa-login-actions" style={{ marginTop: 10 }}>
              <Button size="sm" variant="outline" onClick={() => setCustomApi({ mode: 'new', label: t('自定义提供商') })}>
                + {t('新建自定义提供商')}
              </Button>
            </div>
          </div>
        )}
      </div>
    );
  })();

  const showPickerStep = !authorization && picked === undefined && customApi === null && !showCcSwitch;

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={title}
      size={picked || customApi || showCcSwitch ? 'lg' : 'xl'}
      className={picked || authorization ? 'pa-a2a-settings-dialog' : undefined}
      disabledClose={pending || configSaving || authorization?.busy}
      footer={
        authorization ? (
          authIsWorkbuddy ? (
            <div className="acct-add-foot-wrap">
              <div className="acct-add-foot-left" />
              <div className="acct-add-foot-right">
                <Button variant="ghost" size="sm" onClick={onClose} disabled={authorization.busy || configSaving}>{t('关闭')}</Button>
              </div>
            </div>
          ) : undefined
        ) : picked ? (
          isWorkbuddy ? (
            <div ref={setWbFooterHost} className="acct-add-foot-wrap" />
          ) : (
            <>
              <Button variant="ghost" disabled={pending || configSaving} onClick={backToPick}>{t('更换提供商')}</Button>
              <Button variant="ghost" onClick={onClose} disabled={pending || configSaving}>{t('取消')}</Button>
              {!builtinMode && (
                <Button onClick={() => void submit()} loading={pending} disabled={!lock || configSaving}>
                  {t('创建账号')}
                </Button>
              )}
            </>
          )
        ) : customApi || showCcSwitch ? (
          <>
            <Button variant="ghost" onClick={backToPick} disabled={pending}>{t('更换提供商')}</Button>
            <Button variant="ghost" onClick={onClose} disabled={pending}>{t('取消')}</Button>
          </>
        ) : (
          <Button variant="ghost" onClick={onClose} disabled={pending || configSaving}>{t('取消')}</Button>
        )
      }
    >
      {authorization && (
        <div className="pa-add-form" key={authorization.accountId}>
          <AddAccountConfigPanes
            account={configAccount}
            disabled={authorization.busy || configSaving}
            onSaving={setConfigSaving}
            providerLabel={activeHeaderName || undefined}
            useA2aPaneLabels={authIsWorkbuddy}
            models={scopedAccount?.pre_enroll_account_id ? <BuiltinAccountModelsPane account={scopedAccount} disabled={authorization.busy || configSaving} onSaving={setConfigSaving}/> : scopedAccount && onLinkCatalog ? <>
              <p>{t('为此账号创建新的私有模型目录。保留现有凭据，不会启用插件或发布模型。')}</p>
              <Button variant="outline" size="sm" disabled={authorization.busy || configSaving ||
                scopedAccount.status === 'revoked' || scopedAccount.login_session?.phase === 'pending'}
                onClick={() => onLinkCatalog(scopedAccount)}>{t('创建并关联模型目录')}</Button>
            </> : <span>{t('未关联')}</span>}>
            <p>{t('账号已创建，尚未完成授权登录。')}</p>
            <p><strong>{t('账号')}</strong>：<code>{authorization.accountId}</code></p>
            {authorization.notice && <p role="status">{authorization.notice}</p>}
            {authorization.panel}
          </AddAccountConfigPanes>
          {scopedAccount && (
            <div className="pa-login-actions">
              <Link className="pa-link" to={registryCheckinHref(scopedAccount)} target="_blank" rel="noopener noreferrer">{t('查看签到详情')}</Link>
              <Link className="pa-link" to={registryModelReviewHref(scopedAccount, scopedAccount.pre_enroll_account_id)} target="_blank" rel="noopener noreferrer">{t('打开模型管理（新窗口）')}</Link>
            </div>
          )}
        </div>
      )}
      {showPickerStep && options.kind !== 'ready' && nativeEntries}
      {!authorization && options.kind === 'loading' && <Skeleton />}
      {options.kind === 'error' && !authorization && (
        <p role="alert">{t('无法读取已安装的提供商插件。')}</p>
      )}

      {showPickerStep && options.kind === 'ready' && (
        <div className="pa-picker-step">
          <section className="pa-pick pa-provider-picker" aria-labelledby={titleId}>
            <h3 id={titleId}>{t('选择提供商')}</h3>
            <div className="pa-picker-toolbar">
              {segmentButtons}
              {searchBox}
              <Button size="sm" variant="outline" onClick={() => setShowCcSwitch(true)}>
                {t('从 cc-switch 导入')}
              </Button>
            </div>
            {(() => {
              const kw = providerQuery.trim().toLowerCase();
              if (kw === '') return null;
              const templateHitsCount = CUSTOM_API_TEMPLATES.filter(tpl =>
                [tpl.name, tpl.key, tpl.baseUrl].some(v => v.toLowerCase().includes(kw))).length;
              const existingHitsCount = (existingProviders ?? []).filter(item =>
                item.name.toLowerCase().includes(kw) || (item.baseUrl ?? '').toLowerCase().includes(kw)).length;
              const allPluginHitsCount = providers.filter(item =>
                [item.label, item.provider].some(value => (value ?? '').toLowerCase().includes(kw))).length;
              const allPluginAndPresetHits = allPluginHitsCount + presetHits.length;
              const inSegmentCount = segment === 'all'
                ? visibleProviders.length + presetHits.length
                : segment === 'api'
                  ? visibleProviders.length + templateHitsCount
                  : segment === 'custom'
                    ? existingHitsCount
                    : visibleProviders.length;
              if (inSegmentCount > 0) return null;
              const otherHits = Math.max(0, allPluginAndPresetHits + templateHitsCount + existingHitsCount - inSegmentCount);
              return (
                <p className="pa-picker-hint" role="status">
                  {otherHits > 0
                    ? t('当前分类里没有「{{keyword}}」，其它分类有 {{n}} 个匹配', { keyword: providerQuery.trim(), n: otherHits })
                    : t('没有匹配「{{keyword}}」的提供商', { keyword: providerQuery.trim() })}
                  {otherHits > 0 && (
                    <button
                      type="button"
                      className="pa-link"
                      aria-label={t('看全部匹配')}
                      onClick={() => {
                        if (allPluginAndPresetHits > 0) setSegment('all');
                        else if (templateHitsCount > 0) setSegment('api');
                        else if (existingHitsCount > 0) setSegment('custom');
                      }}
                    >
                      {t('看全部匹配')}
                    </button>
                  )}
                </p>
              );
            })()}

            {(segment === 'api' || segment === 'custom')
              ? customApiCards
              : providers.length === 0
                ? (
                  <p role="status">
                    {t('暂无已安装的提供商插件。')}{' '}
                    <Link to="/plugins">{t('前往插件页安装')}</Link>
                  </p>
                )
                : visibleProviders.length === 0
                  ? (showPresets && presetHits.length ? null : <p role="status">{t('没有匹配的提供商')}</p>)
                  : (
                    <ul className="pa-cards" aria-label={t('已安装的提供商插件')}>
                      {visibleProviders.map(item => {
                        const accountCount = counts.get(item.provider) ?? 0;
                        const ready = item.sourceLocks.length > 0;
                        const name = item.label?.trim() || item.provider;
                        return (
                          <li key={item.provider}>
                            <button type="button" className="pa-card"
                              ref={node => { if (node) cardNodes.current.set(item.provider, node); else cardNodes.current.delete(item.provider); }}
                              disabled={!ready}
                              title={ready
                                ? `${item.provider}${item.version ? ` · ${item.version}` : ''}`
                                : t('该插件还没有记录原包来源，请先在插件页完成安装或校验原包')}
                              onClick={() => pickProvider(item)}>
                              <ProviderIcon provider={item.provider} label={name} className="pa-card-logo" />
                              <span className="pa-card-info">
                                <strong className="pa-card-name">{name}</strong>
                                <small className="pa-card-meta">
                                  {accountCount > 0 ? t('{{n}} 个账号', { n: accountCount }) : t('还没有账号')}
                                  {ready ? '' : ` · ${t('无已记录的原包来源')}`}
                                </small>
                              </span>
                              <span className="pa-card-go" aria-hidden="true">›</span>
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  )}
            {providers.some(item => item.sourceLocks.length === 0) && segment !== 'api' && segment !== 'custom' && (
              <p className="form-hint" role="status">
                {t('灰色提供商尚未完成安装包核验，请先在安装管理页完成校验后再添加账号。')}{' '}
                <Link to="/plugin-installations">{t('前往安装管理')}</Link>
              </p>
            )}
            {showPresets && presetHits.length > 0 && <section aria-label={t('API 模板：新建供应商')}>
              <h4>{t('API 模板：新建供应商')}</h4>
              <ul className="pa-cards pa-native-cards">{presetHits.map((preset: { key: string; name: string; protocol: string }) => <li key={preset.key}>
                <Link className="pa-card" to={NATIVE_CHANNEL_TEMPLATE+'&preset='+encodeURIComponent(preset.key)}>
                  <ProviderIcon provider={preset.key} label={preset.name} className="pa-card-logo" />
                  <span className="pa-card-info"><strong>{preset.name}</strong><small>{preset.protocol}</small></span>
                </Link></li>)}</ul></section>}
          </section>
          {nativeEntries}
        </div>
      )}

      {!authorization && showCcSwitch && (
        <div className="pa-add-form">
          <CcSwitchImportPanel
            onImported={count => {
              if (count > 0) onCreated(t('已从 cc-switch 导入 {{n}} 个供应商。', { n: count }));
            }}
            onClose={backToPick}
          />
        </div>
      )}

      {!authorization && options.kind === 'ready' && customApi !== null && (
        <div className="pa-add-form">
          <CustomProviderPanel
            existingProviders={existingProviders}
            initialTemplateKey={customApi.templateKey}
            mode={customApi.mode === 'existing' ? 'existing' : 'create'}
            existingChannelId={customApi.channelId}
            existingChannelName={customApi.mode === 'existing' ? customApi.label : undefined}
            onCreateCustom={onCreateCustom}
            onCreated={() => {
              onCreated(customApi.mode === 'existing'
                ? t('已向现有供应商追加新 API Key。')
                : t('自定义供应商已创建，可在「已建 API」列表中查看。'));
              onClose();
            }}
          />
        </div>
      )}

      {!authorization && options.kind === 'ready' && picked !== undefined && (
        <div className="pa-add-form">
          <AddAccountConfigPanes
            account={null}
            disabled={pending}
            onSaving={setConfigSaving}
            providerLabel={pickedName}
            useA2aPaneLabels={isWorkbuddy}
            activePaneOverride={activePaneOverride}
            onActivePaneChange={() => setActivePaneOverride(null)}
            preCreateDraft={preCreateDraft}
            onChangePreCreateDraft={next => {
              setPreCreateDraft(next);
              if (next.label !== label) setLabel(next.label);
              if (next.group !== group) setGroup(next.group);
            }}
            models={<>
              {lock && eligible.length > 0 && (
                <Select
                  label={t('模型目录预登记（可选）')}
                  value={preEnrollId}
                  disabled={pending || configSaving}
                  onChange={event => setPreEnrollId(event.target.value)}
                >
                  <option value="">{t('暂不关联模型目录')}</option>
                  {eligible.map(pre => (
                    <option key={pre.id} value={pre.id}>{pre.id} · {sourceLabel(pre.source_lock)}</option>
                  ))}
                </Select>
              )}
              {lock && eligible.length === 0 && (
                <p role="status">
                  {t('该插件没有未关联且与选定原包完全匹配的预登记，可先创建账号再关联。')}{' '}
                  <Link to="/model-manage?tab=review">{t('前往模型审核')}</Link>
                </p>
              )}
            </>}
          >
            {isWorkbuddy ? (
              <WorkBuddyA2aAddForm
                provider={picked.provider}
                providerLabel={pickedName}
                locks={locks}
                lockIndex={lockIndex}
                onChangeLockIndex={next => { setLockIndex(next); setPreEnrollId(''); }}
                tenant={tenant}
                onChangeTenant={setTenant}
                label={label}
                onChangeLabel={next => {
                  setLabel(next);
                  setPreCreateDraft(cur => ({ ...cur, label: next }));
                }}
                group={group}
                onChangeGroup={next => {
                  setGroup(next);
                  setPreCreateDraft(cur => ({ ...cur, group: next }));
                }}
                liveMethods={liveMethods}
                liveMethodsLoading={liveMethodsLoading}
                pending={pending || configSaving}
                error={error}
                authUrl={wbAuthUrl}
                browserOpened={wbBrowserOpened}
                footerHost={wbFooterHost}
                onBack={backToPick}
                onSubmit={handleWorkBuddySubmit}
              />
            ) : (
            <>
            <p>{t('账号绑定到已安装插件，凭据只保存在服务端。创建后仍需在本页完成授权登录。')}</p>
            {locks.length > 1 && (
              <Select
                label={t('已记录的原包来源')}
                value={lockIndex}
                disabled={pending || configSaving}
                onChange={event => { setLockIndex(event.target.value); setPreEnrollId(''); }}
              >
                <option value="">{t('选择已记录的来源')}</option>
                {locks.map((item, index) => (
                  <option key={`${item.id}:${item.version}:${item.archive_sha256}`} value={String(index)}>
                    {sourceLabel(item)} · {item.archive_sha256.slice(0, 12)}
                  </option>
                ))}
              </Select>
            )}
            {locks.length === 1 && (
              <p>{t('原包来源')}：{sourceLabel(locks[0])} · <code>{locks[0].archive_sha256.slice(0, 12)}</code></p>
            )}
            {locks.length === 0 && <p role="alert">{t('该插件还没有记录原包来源，请先在插件页完成安装或校验原包。')}</p>}

            <label className="pa-add-tenant">
              <span>{t('租户标识（可选）')}</span>
              <input
                className="pa-input"
                value={tenant}
                maxLength={64}
                disabled={pending || configSaving}
                placeholder="default"
                onChange={event => setTenant(event.target.value)}
              />
            </label>
            <label className="pa-add-tenant"><span>{t('备注名（可选，仅用于展示，不参与路由或凭据）')}</span>
              <input
                className="pa-input"
                maxLength={64}
                value={label}
                disabled={pending}
                onChange={e => {
                  setLabel(e.target.value);
                  setPreCreateDraft(cur => ({ ...cur, label: e.target.value }));
                }}
              />
            </label>
            <label className="pa-add-tenant"><span>{t('自定义分组（可选，仅用于账号页筛选与展示）')}</span>
              <input
                className="pa-input"
                maxLength={64}
                value={group}
                disabled={pending}
                onChange={e => {
                  setGroup(e.target.value);
                  setPreCreateDraft(cur => ({ ...cur, group: e.target.value }));
                }}
              />
            </label>

            {liveMethodsLoading && <p role="status" className="pa-wiz-hint">{t('正在读取该插件支持的登录方式…')}</p>}
            {!builtinMode && liveMethods && liveMethods.length > 0 && lock && (
              <div className="pa-wiz-method-bar" role="group" aria-label={t('一键发起登录')}>
                {liveMethods.filter(m => !m.unavailable_reason && m.kind !== 'api').map(m => (
                  <Button
                    key={m.method_index}
                    size="sm"
                    variant="outline"
                    disabled={pending || configSaving}
                    onClick={() => void submit(m)}
                  >
                    {t(m.label)}
                  </Button>
                ))}
              </div>
            )}
            {!builtinMode && lock && liveMethods !== null && liveMethods.length === 0 && liveMethodsLegacy && (
              <div className="pa-wiz-method-bar" role="group" aria-label={t('一键发起登录')}>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={pending || configSaving}
                  onClick={() => void submit(undefined, true)}
                >
                  {t('直接发起网页登录')}
                </Button>
              </div>
            )}

            {pickedBuiltin ? (
              <>
                <div>
                  <Button size="sm" variant={builtinMode ? 'outline' : 'secondary'} disabled={pending || !lock}
                    onClick={() => setBuiltinMode(current => !current)}>
                    {builtinMode ? t('按插件声明填写') : t('按内置表单填写')}
                  </Button>
                  {!lock && <p className="pa-wiz-hint">{t('使用内置表单前请先选择已记录的原包来源。')}</p>}
                </div>
                {builtinMode ? (
                  <BuiltinProviderForm
                    providerId={pickedBuiltin.provider}
                    pluginProviderId={picked.provider}
                    lock={lock}
                    preEnrollment={preEnrollment}
                    tenant={tenant}
                    externalLabel={label}
                    externalGroup={group}
                    disabled={liveMethodsLoading}
                    declaredMethods={liveMethodsLegacy || !optionalApi('discoverProviderLoginMethods') ? undefined : liveMethods ?? []}
                    onRetryDiscovery={() => setDiscoveryRetry(value => value + 1)}
                    onSubmit={handleBuiltinPayload}
                    onContinueLogin={account => {
                      onCreated(t('账号已创建，尚未完成授权登录。'));
                      if (onContinueLogin) onContinueLogin(account);
                    }}
                  />
                ) : (
                  <DeclaredLoginFields state={declaredStateRow} />
                )}
              </>
            ) : (
              <DeclaredLoginFields state={declaredStateRow} />
            )}
            </>
            )}
          </AddAccountConfigPanes>
        </div>
      )}
      {error && <p role="alert">{error}</p>}
    </Modal>
  );
}
