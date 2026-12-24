import { PRESET_PROVIDERS } from '../../lib/channelPresets';
import { NATIVE_CHANNEL_LIST, NATIVE_CHANNEL_TEMPLATE } from '../../lib/channelTemplateEntry';
import { useTranslation } from 'react-i18next';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Search } from 'lucide-react';
import Button from '../../components/ui/Button';
import Modal from '../../components/ui/Modal';
import Select from '../../components/ui/Select';
import Skeleton from '../../components/ui/Skeleton';
import { sameEvidence } from '../../api/pluginPreview';
import { createProviderAccount, listCreateProviders } from './api';
import type { DeclaredMethod } from './addAccountDeclaredFields';
import AddAccountConfigPanes from './AddAccountConfigPanes';
import BuiltinAccountModelsPane from './BuiltinAccountModelsPane';
import DeclaredLoginFields from './AddAccountDeclaredFieldsPane';
import { sourceLabel } from './mappers';
import ProviderIcon from './ProviderIcon';
import SavedApiPicker from './SavedApiPicker';
import type { Account, PreEnrollment, ProviderOption } from './types';
import './accounts.css';
import './AddAccountPicker.css';

type Options = { kind: 'loading' | 'error' } | { kind: 'ready'; value: ProviderOption[] };
type Segment = 'all' | 'agent' | 'web' | 'api' | 'custom';

const subscriptionIds = new Set(['claude-subscription', 'chatgpt-subscription', 'codex-subscription']);
function pickerFamily(item: ProviderOption): 'api' | 'web' | 'agent' {
  return subscriptionIds.has(item.provider.replace(/^agent2api-wasm-/, '')) ? 'api' : item.family === 'web' ? 'web' : 'agent';
}

/**
 * 「添加账号」弹窗 —— 照 A2A add-account 向导的两步形态：
 * 第一步从「插件页已安装的 provider 插件」里选提供商（分段 + 搜索 + 卡片，
 * 卡片显示版本与已有账号数）；第二步按该插件已记录的原包来源与同源模型目录
 * 预登记创建一条「待登录」账号，随后在本向导内读取该账号的真实登录方式，由用户选择后才开始授权。
 * 账号与供应渠道无关：这里不再出现渠道选择或渠道文案。
 */
export default function AddAccountDialog({ open, accounts, onClose, onCreated, onContinueLogin, onLinkCatalog, authorization, declaredLogin }: {
  open: boolean;
  accounts: Account[];
  onClose: () => void;
  onCreated: (notice: string) => void;
  onContinueLogin?: (account: Account) => void;
  onLinkCatalog?: (account: Account) => void;
  authorization?: { accountId: string; panel: React.ReactNode; busy: boolean; notice: string };
  /** 上一次登录时读到的该提供商登录声明（按 provider 匹配），用于第二步只读预览。 */
  declaredLogin?: { provider: string; sourceLock: Account['source_lock']; methods: DeclaredMethod[] } | null;
}) {
  const { t } = useTranslation();
  const titleId = useId();
  const cardNodes = useRef(new Map<string, HTMLButtonElement>());
  const focusProvider = useRef<string | null>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const [options, setOptions] = useState<Options>({ kind: 'loading' });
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
    listCreateProviders(controller.signal).then(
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
    const out: Record<Segment, number> = { all: providers.length + PRESET_PROVIDERS.length, agent: 0, web: 0, api: PRESET_PROVIDERS.length, custom: 0 };
    for (const item of providers) {
      out[pickerFamily(item)] += 1;
    }
    return out;
  }, [providers]);
  const visibleProviders = useMemo(() => {
    const query = providerQuery.trim().toLowerCase();
    return providers.filter(item => {
      if (segment !== 'all' && segment !== pickerFamily(item)) return false;
      if (query === '') return true;
      return [item.label, item.provider].some(value => (value ?? '').toLowerCase().includes(query));
    });
  }, [providers, segment, providerQuery]);

  const query = providerQuery.trim().toLowerCase();
  const presetHits = PRESET_PROVIDERS.filter(p => [p.key, p.name, p.protocol].some(v => v.toLowerCase().includes(query)));
  const showPresets = segment === 'all' || segment === 'api';
  const picked = providerId !== null ? providers.find(item => item.provider === providerId) : undefined;
  const locks = picked?.sourceLocks ?? [];
  const lock = lockIndex !== '' ? locks[Number(lockIndex)] : undefined;
  const declaredState = picked && lock && declaredLogin && declaredLogin.provider === picked.provider &&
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
    setLabel('');
    setGroup('');
    setProviderId(item.provider);
    setLockIndex(item.sourceLocks.length === 1 ? '0' : '');
    setPreEnrollId('');
    setError('');
  };

  useEffect(() => {
    if (open && providerId === null && focusProvider.current !== null) {
      cardNodes.current.get(focusProvider.current)?.focus();
      focusProvider.current = null;
    }
  }, [open, providerId]);

  const backToPick = () => {
    focusProvider.current = providerId;
    setProviderId(null);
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

  const pickedName = picked ? (picked.label?.trim() || picked.provider) : '';
  const title = picked ? (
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

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={title}
      size={picked ? 'lg' : 'xl'}
      disabledClose={pending || configSaving || authorization?.busy}
      footer={
        authorization ? undefined : picked ? (
          <>
            <Button variant="ghost" disabled={pending || configSaving} onClick={backToPick}>{t('更换提供商')}</Button>
            <Button variant="ghost" onClick={onClose} disabled={pending || configSaving}>{t('取消')}</Button>
            <Button onClick={() => void submit()} loading={pending} disabled={!lock || configSaving}>
              {t('创建账号')}
            </Button>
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
      {!authorization && !picked && options.kind !== 'ready' && nativeEntries}
      {!authorization && options.kind === 'loading' && <Skeleton />}
      {options.kind === 'error' && (
        <p role="alert">{t('无法读取已安装的提供商插件。')}</p>
      )}
      {!authorization && options.kind === 'ready' && picked === undefined && (
        <div className="pa-picker-step">
          <section className="pa-pick pa-provider-picker" aria-labelledby={titleId}>
            <h3 id={titleId}>{t('选择提供商')}</h3>
            {(() => {
              // A2A 第 1 步的「跨分类命中」提示：当前分段搜索没有命中、但其它分段有。
              const kw = providerQuery.trim().toLowerCase();
              if (!kw || segment === 'custom' || visibleProviders.length || (showPresets && presetHits.length)) return null;
              const otherHit = providers.filter(item => [item.label, item.provider]
                .some(value => (value ?? '').toLowerCase().includes(kw))).length + presetHits.length;
              return <p className="pa-picker-hint" role="status">
                {otherHit > 0
                  ? t('当前分类里没有「{{keyword}}」，其它分类有 {{n}} 个匹配', { keyword: providerQuery.trim(), n: otherHit })
                  : t('没有匹配「{{keyword}}」的提供商', { keyword: providerQuery.trim() })}
                {otherHit > 0 && (
                  <Button size="xs" variant="ghost" onClick={() => setSegment('all')}>
                    {t('看全部匹配')}
                  </Button>
                )}
              </p>;
            })()}
            <div className="pa-picker-toolbar">
              <div className="pa-segments" role="group" aria-label={t('插件类型')}>
                {(['all', 'agent', 'web', 'api', 'custom'] as const).map(key => (
                  <button key={key} type="button" className="pa-segment"
                    aria-pressed={segment === key}
                    onClick={() => setSegment(key)}>
                    {key === 'all' ? t('全部') : key === 'agent' ? 'Agent' : key === 'web' ? 'Web' : key === 'api' ? t('API 模板：新建供应商') : t('已建 API：管理供应商')}
                    {key !== 'custom' && <span>{segmentCounts[key]}</span>}
                  </button>
                ))}
              </div>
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
            </div>
          {segment !== 'custom' && (providers.length === 0 && segment !== 'api'
            ? (
              <p role="status">
                {t('暂无已安装的提供商插件。')}{' '}
                <Link to="/plugins">{t('前往插件页安装')}</Link>
              </p>
            )
            : visibleProviders.length === 0
              ? (showPresets && presetHits.length ? null : <p role="status">{t('没有匹配的提供商')}</p>)
              : (
                (['agent','web','api'] as const).map(family => {
                  const items = visibleProviders.filter(item => pickerFamily(item) === family);
                  if (!items.length) return null;
                  return <section key={family}>
                    {segment === 'all' && <h4>{family === 'agent' ? 'Agent' : family === 'web' ? 'Web' : 'API'}
                      {' '}<button className="pa-link" type="button" onClick={() => setSegment(family)}>{t('筛选')}</button>
                    </h4>}
                    <ul className="pa-cards" aria-label={t('已安装的提供商插件')}>
                  {items.map(item => {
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
                </ul></section>;
                })
              ))}
          {showPresets && presetHits.length > 0 && <section aria-label={t('API 模板：新建供应商')}>
            <h4>{t('API 模板：新建供应商')}</h4>
            <ul className="pa-cards pa-native-cards">{presetHits.map(preset => <li key={preset.key}>
              <Link className="pa-card" to={NATIVE_CHANNEL_TEMPLATE+'&preset='+encodeURIComponent(preset.key)}>
                <ProviderIcon provider={preset.key} label={preset.name} className="pa-card-logo" />
                <span className="pa-card-info"><strong>{preset.name}</strong><small>{preset.protocol}</small></span>
              </Link></li>)}</ul></section>}
          {segment === 'custom' && <SavedApiPicker query={providerQuery}/>}
          {visibleProviders.some(item => item.sourceLocks.length === 0) && (
            <p className="form-hint" role="status">
              {t('灰色提供商尚未完成安装包核验，请先在安装管理页完成校验后再添加账号。')}{' '}
              <Link to="/plugin-installations">{t('前往安装管理')}</Link>
            </p>
          )}
          </section>
          {nativeEntries}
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
          <DeclaredLoginFields state={declaredState} />
          </AddAccountConfigPanes>
        </div>
      )}
      {error && <p role="alert">{error}</p>}
    </Modal>
  );
}
