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
import { isLoginMethod, type Account, type LoginMethodInfo, type PreEnrollment, type ProviderOption } from './types';
import type { DeclaredMethod } from './addAccountDeclaredFields';
import BuiltinProviderForm from './addwizard/BuiltinProviderForm';
import CustomProviderPanel from './addwizard/CustomProviderPanel';
import { builtinConfigOf } from './addwizard/builtinFormConfigs';
import { CUSTOM_API_TEMPLATES } from './addwizard/customTemplates';
import { executeBuiltinSubmission } from './addwizard/builtinSubmit';
import type { BuiltinSubmitOutcome, BuiltinSubmitPayload } from './addwizard/builtinSubmit';
import './accounts.css';
import './AddAccountPicker.css';
import './addwizard/addwizard.css';

type Segment = 'all' | 'agent' | 'web' | 'api' | 'custom';

const subscriptionIds = new Set(['claude-subscription', 'chatgpt-subscription', 'codex-subscription']);
function pickerFamily(item: ProviderOption): 'api' | 'web' | 'agent' {
  return subscriptionIds.has(item.provider.replace(/^agent2api-wasm-/, '')) ? 'api' : item.family === 'web' ? 'web' : 'agent';
}

/** 自定义 API（预置模板 / 已建渠道）的选中项。 */
type CustomApiSelection = {
  mode: 'template' | 'new' | 'existing';
  label: string;
  templateKey?: string;
  /** 已建渠道 id（mode === 'existing' 时记录展示用）。 */
  channelId?: string;
};

export type AddAccountDialogProps = {
  open: boolean;
  accounts: Account[];
  onClose: () => void;
  onCreated: (notice: string) => void;
  onContinueLogin?: (account: Account) => void;
  onLinkCatalog?: (account: Account) => void;
  authorization?: { accountId: string; panel: React.ReactNode; busy: boolean; notice: string };
  /** 上一次登录时读到的该提供商登录声明（按 provider 匹配），用于第二步只读预览。 */
  declaredLogin?: { provider: string; sourceLock: Account['source_lock']; methods: DeclaredMethod[] } | null;
  /** 已存在的自定义 API 渠道（用于「已建 API」分段卡片与重复 endpoint 检测）；不传时不展示假计数。 */
  existingProviders?: Array<{ name: string; baseUrl?: string }>;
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

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    submitted.current = false;
    focusProvider.current = null;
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
      all: providers.length + PRESET_PROVIDERS.length, agent: 0, web: 0,
      api: PRESET_PROVIDERS.length, custom: existingProviders?.length ?? CUSTOM_API_TEMPLATES.length,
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
  const showPresets = segment === 'all' || segment === 'api';
  const picked = providerId !== null ? providers.find(item => item.provider === providerId) : undefined;
  const pickedBuiltin = useMemo(() => builtinConfigOf(picked?.provider), [picked]);


  const locks = picked?.sourceLocks ?? [];
  const lock = lockIndex !== '' ? locks[Number(lockIndex)] : undefined;
  const declaredStateRow = picked && lock && declaredLogin && declaredLogin.provider === picked.provider &&
    sameEvidence(declaredLogin.sourceLock, lock)
    ? { kind: 'ready' as const, methods: declaredLogin.methods } : { kind: 'unknown' as const };
  const activeReceipt = authorization && created?.id === authorization.accountId ? created : null;
  const currentAccount = activeReceipt && accounts.find(a => a.id === activeReceipt.id &&
    a.provider === activeReceipt.provider && a.tenant_id === activeReceipt.tenant_id &&
    sameEvidence(a.source_lock, activeReceipt.source_lock) && a.revision >= activeReceipt.revision);
  const configAccount = currentAccount ?? activeReceipt;
  const used = useMemo(() => new Set(accounts.map(account => account.pre_enroll_account_id)), [accounts]);
  const eligible: PreEnrollment[] = picked && lock
    ? picked.preEnrollments.filter(pre =>
      pre.status === 'pre_enrolled' && !used.has(pre.id) && sameEvidence(pre.source_lock, lock))
    : [];
  const preEnrollment = eligible.find(pre => pre.id === preEnrollId);

  const pickProvider = (item: ProviderOption) => {
    if (item.sourceLocks.length === 0) return;
    setProviderId(item.provider);
    setLockIndex(item.sourceLocks.length === 1 ? '0' : '');
    setPreEnrollId('');
    setError('');
    setCustomApi(null);
    setBuiltinMode(false);
  };

  useEffect(() => {
    if (open && providerId === null && customApi === null && focusProvider.current !== null) {
      cardNodes.current.get(focusProvider.current)?.focus();
      focusProvider.current = null;
    }
  }, [open, providerId, customApi]);

  const backToPick = () => {
    focusProvider.current = providerId;
    setProviderId(null);
    setCustomApi(null);
    setBuiltinMode(false);
    setLockIndex('');
    setPreEnrollId('');
    setError('');
  };

  const submit = async () => {
    if (!picked || !lock || submitted.current || configSaving || authorization) return;
    submitted.current = true;
    setPending(true);
    setError('');
    const controller = new AbortController();
    try {
      createRequest.current = controller;
      const receipt = await createProviderAccount(controller.signal, {
        provider: picked.provider, lock, preEnrollment, tenant,
        ...(label.trim() && { label: label.trim() }), ...(group.trim() && { group: group.trim() }),
      });
      if (controller.signal.aborted) return;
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
    if (onBuiltinSubmit) {
      await onBuiltinSubmit(payload);
      return;
    }
    const configMethod = pickedBuiltin?.methods.find(m => m.id === payload.methodId)
      ?? { id: payload.methodId, label: '', loginKind: 'manual-import' as const };
    const outcome: BuiltinSubmitOutcome = await executeBuiltinSubmission({
      createAccount: input => createProviderAccount(new AbortController().signal, input),
      updateLabel: (acct, label) => accountApi.updateAccountLabel(new AbortController().signal, acct, label),
      discoverMethods: (id, locale) => accountApi.discoverLoginMethods(new AbortController().signal, id, locale),
      importCredential: (acct, source) => accountApi.importCredential(new AbortController().signal, acct, source),
      startLogin: (acct, options) => accountApi.startLogin(new AbortController().signal, acct, options),
      isLoginMethod: (value): value is LoginMethodInfo => isLoginMethod(value),
      locale: i18n?.language || 'zh-CN',
    }, { ...payload, provider: picked.provider }, configMethod);

    const extra = outcome.notes.join(' ');
    if (outcome.status === 'imported') {
      onCreated(extra ? `${t('凭据已导入并保存到服务端。')} ${extra}` : t('凭据已导入并保存到服务端。'));
      onClose();
      return;
    }
    if (outcome.status === 'authorized') {
      onCreated(t('授权登录已完成，服务端凭据已保存。'));
      onClose();
      return;
    }
    onCreated(extra || t('账号已创建，尚未完成授权登录。'));
    if (onContinueLogin) onContinueLogin(outcome.account);
  };

  const pickedName = picked ? (picked.label?.trim() || picked.provider) : '';
  const title = customApi ? (
    <span className="pa-head-title">
      <span>{t('添加 {{name}} 账号', { name: customApi.label })}</span>
    </span>
  ) : picked ? (
    <span className="pa-head-title">
      <ProviderIcon provider={picked.provider} label={pickedName} className="pa-head-mark" />
      <span>{t('添加 {{name}} 账号', { name: pickedName })}</span>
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
          onClick={() => { setSegment(key); setCustomApi(null); setProviderQuery(''); }}>
          {key === 'all' ? t('全部')
            : key === 'agent' ? 'Agent'
              : key === 'web' ? 'Web'
                : key === 'api' ? t('API 模板：新建供应商') : t('已建 API：管理供应商')}
          {key !== 'custom' && <span>{segmentCounts[key]}</span>}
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
    return (
      <div className="pa-wiz-api-cards">
        {segment === 'custom' && (
          <div>
            <h4>{t('已建 API')}</h4>
            {existing.length === 0 ? (
              <p role="status" className="pa-wiz-hint">{t('还没有已建 API 渠道记录；可在下方使用模板新建，或到「已建 API：管理供应商」查看。')}</p>
            ) : (
              <ul className="pa-wiz-api-card-list" aria-label={t('已建 API')}>
                {existing.map(item => (
                  <li key={`${item.name}-${item.baseUrl}`}>
                    <button type="button" className="pa-card" onClick={() => setCustomApi({
                      mode: 'existing', label: item.name, templateKey: undefined,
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
          </div>
        )}
        {(segment === 'api' || segment === 'custom' || segment === 'all') && (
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
            <div style={{ marginTop: 10 }}>
              <Button size="sm" variant="outline" onClick={() => setCustomApi({ mode: 'new', label: t('自定义提供商') })}>
                + {t('新建自定义提供商')}
              </Button>
            </div>
          </div>
        )}
      </div>
    );
  })();

  const showPickerStep = !authorization && picked === undefined && customApi === null;

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={title}
      size={picked || customApi ? 'lg' : 'xl'}
      disabledClose={pending || configSaving || authorization?.busy}
      footer={
        authorization ? undefined : picked ? (
          <>
            <Button variant="ghost" disabled={pending || configSaving} onClick={backToPick}>{t('更换提供商')}</Button>
            <Button variant="ghost" onClick={onClose} disabled={pending || configSaving}>{t('取消')}</Button>
            {!builtinMode && (
              <Button onClick={() => void submit()} loading={pending} disabled={!lock || configSaving}>
                {t('创建账号')}
              </Button>
            )}
          </>
        ) : customApi ? (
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
          <AddAccountConfigPanes account={configAccount} disabled={authorization.busy || configSaving} onSaving={setConfigSaving}
            models={currentAccount?.pre_enroll_account_id ? <BuiltinAccountModelsPane account={currentAccount} disabled={authorization.busy || configSaving} onSaving={setConfigSaving}/> : configAccount?.pre_enroll_account_id ? <Link to={'/model-manage?tab=review&'+new URLSearchParams({
              account: configAccount.pre_enroll_account_id, fromProvider: configAccount.id,
            })}>{t('查看审核模型')}</Link> : currentAccount && onLinkCatalog ? <>
              <p>{t('为此账号创建新的私有模型目录。保留现有凭据，不会启用插件或发布模型。')}</p>
              <Button variant="outline" size="sm" disabled={authorization.busy || configSaving ||
                currentAccount.status === 'revoked' || currentAccount.login_session?.phase === 'pending'}
                onClick={() => onLinkCatalog(currentAccount)}>{t('创建并关联模型目录')}</Button>
            </> : <span>{t('未关联')}</span>}>
            <p>{t('账号已创建，尚未完成授权登录。')}</p>
            <p><strong>{t('账号')}</strong>：<code>{authorization.accountId}</code></p>
            {authorization.notice && <p role="status">{authorization.notice}</p>}
            {authorization.panel}
          </AddAccountConfigPanes>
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
            {(() => {
              const kw = providerQuery.trim().toLowerCase();
              const inSegment = providers.filter(item => {
                if (segment !== 'all' && segment !== pickerFamily(item)) return false;
                return kw === '' || [item.label, item.provider].some(value => (value ?? '').toLowerCase().includes(kw));
              });
              if (kw === '' || inSegment.length > 0) return null;
              const presetHitsCount = PRESET_PROVIDERS.filter((p: { key: string; name: string; protocol: string }) => [p.key, p.name, p.protocol].some(v => v.toLowerCase().includes(kw))).length;
              const otherHits = providers.filter(item => [item.label, item.provider].some(value => (value ?? '').toLowerCase().includes(kw))).length + presetHitsCount;
              return <p className="pa-picker-hint" role="status">
                {otherHits > 0
                  ? t('当前分类里没有「{{keyword}}」，其它分类有 {{n}} 个匹配', { keyword: providerQuery.trim(), n: otherHits })
                  : t('没有匹配「{{keyword}}」的提供商', { keyword: providerQuery.trim() })}
                {otherHits > 0 && (
                  <button type="button" className="pa-link" aria-label={t('看全部匹配')} onClick={() => setSegment('all')}>{t('看全部匹配')}</button>
                )}
              </p>;
            })()}
            <div className="pa-picker-toolbar">
              {segmentButtons}
              {searchBox}
            </div>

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
                              title={ready ? undefined : t('该插件还没有记录原包来源，请先在插件页完成安装或校验原包')}
                              onClick={() => pickProvider(item)}>
                              <ProviderIcon provider={item.provider} label={name} className="pa-card-logo" />
                              <span className="pa-card-info">
                                <strong className="pa-card-name">{name}</strong>
                                <small className="pa-card-sub">
                                  {item.provider}
                                  {item.version ? ` · ${item.version}` : ''}
                                </small>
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

      {showPickerStep && options.kind !== 'ready' && (
        <div className="pa-picker-toolbar">{segmentButtons}{searchBox}</div>
      )}

      {!authorization && options.kind === 'ready' && customApi !== null && (
        <div className="pa-add-form">
          <CustomProviderPanel
            existingProviders={existingProviders}
            initialTemplateKey={customApi.templateKey}
            onCreateCustom={onCreateCustom}
            onCreated={() => {
              onCreated(t('自定义供应商已创建，可在「已建 API」列表中查看。'));
              onClose();
            }}
          />
          {customApi.mode === 'existing' && (
            <p className="pa-wiz-hint">{t('同一家提供商可以添加多把 Key；如需为该地址再加一条渠道，请填写后提交。')}</p>
          )}
        </div>
      )}

      {!authorization && options.kind === 'ready' && picked !== undefined && (
        <div className="pa-add-form">
          <AddAccountConfigPanes account={null} disabled={pending} onSaving={setConfigSaving} models={<>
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

          </>}>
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
              <input className="pa-input" maxLength={64} value={label} disabled={pending} onChange={e => setLabel(e.target.value)} /></label>
            <label className="pa-add-tenant"><span>{t('自定义分组（可选，仅用于账号页筛选与展示）')}</span>
              <input className="pa-input" maxLength={64} value={group} disabled={pending} onChange={e => setGroup(e.target.value)} /></label>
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
          </AddAccountConfigPanes>
        </div>
      )}
      {error && <p role="alert">{error}</p>}
    </Modal>
  );
}
