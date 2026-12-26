import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { readCatalogSummary as validateCatalog, CATALOG_STATE_TEXT, type CatalogSummary } from '../../../api/pluginAccountCatalog';
import { registryModelReviewHref } from '../../../lib/registryCheckinNavigation';
import { searchDestination } from '../../../lib/search-destinations';
import Button from '../../../components/ui/Button';
import { readSharedConnection, compareSharedConnection, type ConnectionScope, type SharedConnection } from './sharedConnection';
import { apiExport } from './apiAccess';
import { sourceLabel } from '../mappers';
import type { Account } from '../types';
import { ensureSettingsI18n } from './settingsI18n';
import BuiltinAccountModelsPane from '../BuiltinAccountModelsPane';

export default function ProviderSettingsPane({
  account,
  dirty,
  disabled,
  dirtyHint,
  onLinkCatalog,
}: {
  account: Account;
  dirty: boolean;
  disabled: boolean;
  dirtyHint?: React.ReactNode;
  onLinkCatalog: (account: Account) => void;
}) {
  const { t } = useTranslation();
  ensureSettingsI18n();
  const catalogId = account.pre_enroll_account_id ?? '';
  // The channel id is optional. Never look up shared settings by a provider's display name.
  const channelPath = searchDestination('channel', account.channel_id, true);

  return (
    <div className="pa-settings">
      <dl className="pa-row-detail">
        <div><dt>{t('来源')}</dt><dd>{sourceLabel(account.source_lock)}</dd></div>
        <div><dt>{t('渠道 · 提供商')}</dt><dd>{[account.channel_id, account.provider].filter(Boolean).join(' · ')}</dd></div>
        <div><dt>{t('租户')}</dt><dd>{account.tenant_id}</dd></div>
        <div><dt>{t('修订号与代次')}</dt><dd>{account.revision} / {account.generation}</dd></div>
        <div><dt>{t('原包摘要 SHA-256')}</dt><dd><code>{account.source_lock.archive_sha256}</code></dd></div>
        <div><dt>{t('账号 ID')}</dt><dd><code>{account.id}</code></dd></div>
        <div>
          <dt>{t('模型目录')}</dt>
          <dd>{account.pre_enroll_account_id
            ? <Link className="pa-link" to={registryModelReviewHref(account, account.pre_enroll_account_id)}>{t('查看审核模型')}</Link>
            : <>{t('未关联')} · <Link className="pa-link" to={registryModelReviewHref(account)}>{t('查看模型管理')}</Link></>}</dd>
        </div>
      </dl>

      {catalogId && <BuiltinAccountModelsPane account={account} disabled={disabled} />}

      {catalogId && <CatalogReceipt key={JSON.stringify([account.tenant_id, account.id, account.generation, account.revision, catalogId])}
        catalogId={catalogId} disabled={disabled} />}

      {channelPath && account.channel_id && <SharedChannelReceipt
        key={JSON.stringify([account.id, account.revision, account.generation, account.tenant_id, account.provider, account.channel_id])}
        scope={account} path={channelPath} disabled={dirty || disabled} />}
      <p>{t('模型清单与映射在「模型管理」中维护。')}</p>
      <p>
        <Link className="pa-link" to="/routing?tab=proxy">{t('管理网络代理池')}</Link>
        {' · '}{t('当前插件运行时无法验证此账号是否经过指定代理。此处不绑定账号。')}
      </p>
      <p>{account.pre_enroll_account_id
        ? <Link className="pa-link" to={`/routing?${new URLSearchParams({ tab: 'plugins', account: account.pre_enroll_account_id })}`}>{t('前往插件路由配置本渠道的账号顺序')}</Link>
        : t('此账号未关联模型目录，不能用于渠道派发顺序。')}</p>

      {dirtyHint}
      {!dirtyHint && dirty && <p className="pa-muted">{t('概览页有未保存修改，请先保存或放弃后再执行此操作。')}</p>}
      <div className="pa-login-actions">
        {!account.pre_enroll_account_id && account.status !== 'revoked' && account.login_session?.phase !== 'pending' && (
          <Button type="button" size="sm" variant="outline" disabled={disabled || dirty} onClick={() => onLinkCatalog(account)}>
            {t('创建并关联模型目录')}
          </Button>
        )}
      </div>
    </div>
  );
}

// A channel-backed plugin account must still match both the channel id and
// its current plugin provider. Never render credentials, headers or a URL path
// (even a path segment can be a token). This does not probe the endpoint.
function SharedChannelReceipt({ scope, path, disabled }: {
  scope: ConnectionScope; path: string; disabled: boolean;
}) {
  const { t } = useTranslation();
  const [result, setResult] = useState<SharedConnection | null>(null);
  const [comparison, setComparison] = useState<ReturnType<typeof compareSharedConnection> | null>(null);
  const lastVerified = useRef<SharedConnection | null>(null);
  const [state, setState] = useState<'idle' | 'loading' | 'error'>('idle');
  const request = useRef<AbortController | null>(null);
  useEffect(() => {
    if (disabled) {
      request.current?.abort();
      request.current = null;
      lastVerified.current = null;
      setResult(null); setComparison(null); setState('idle');
    }
    return () => request.current?.abort();
  }, [disabled]);
  async function read() {
    if (disabled || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setResult(null); setComparison(null);
    setState('loading');
    try {
      const readFn = apiExport('getSharedConnection');
      if (!readFn) throw new Error('Unavailable');
      const data = await readFn(controller.signal, scope.id);
      if (controller.signal.aborted) return;
      const current = readSharedConnection(data, scope);
      setComparison(lastVerified.current ? compareSharedConnection(lastVerified.current, current) : null);
      lastVerified.current = current;
      setResult(current);
      setState('idle');
    } catch {
      if (!controller.signal.aborted) { lastVerified.current = null; setState('error'); }
    } finally {
      if (request.current === controller) request.current = null;
    }
  }
  return <section className="pa-field-group" aria-label={t('供应渠道')}>
    <h3>{t('供应渠道')}</h3>
    <p>{t('渠道配置可能影响其他使用同一渠道的账号，此处不会更改共享配置。')}</p>
    <Button type="button" size="sm" variant="outline" disabled={disabled || state === 'loading'} onClick={() => void read()}>{t('读取配置')}</Button>
    {state === 'loading' && <p role="status">{t('读取中…')}</p>}
    {state === 'error' && <p role="status">{t('加载失败')}</p>}
    {result && <dl className="pa-row-detail">
      <div><dt>{t('类型')}</dt><dd>plugin</dd></div>
      <div><dt>{t('渠道 ID')}</dt><dd><code>{scope.channel_id}</code></dd></div>
      {result.checkedAt !== undefined && <div><dt>{t('读取时间')}</dt><dd><time dateTime={new Date(result.checkedAt).toISOString()}>{new Date(result.checkedAt).toLocaleString()}</time></dd></div>}
      <div><dt>{t('渠道记录更新时间')}</dt><dd>{result.channelUpdatedAt == null ? t('未返回') :
        <time dateTime={new Date(result.channelUpdatedAt).toISOString()}>{new Date(result.channelUpdatedAt).toLocaleString()}</time>}</dd></div>
      <div><dt>{t('本租户绑定此渠道的在册账号数')}</dt><dd>{result.count}</dd></div>
      <div><dt>{t('主机')}</dt><dd>{result.origin || t('未配置')}</dd></div>
      <div><dt>{t('配置中声明的协议')}</dt><dd>{result.protocol === 'other' ? t('其他') : result.protocol ?? t('未配置')}</dd></div>
      <div><dt>{t('已配置的附加请求头数')}</dt><dd>{result.headers}</dd></div>
      <div><dt>{t('已配置的附加请求体字段数')}</dt><dd>{result.fields}</dd></div>
      {result.fields > 0 && <div><dt>{t('请求体合并方式')}</dt><dd>{result.mode === 'override'
        ? t('覆盖同名字段') : result.mode === 'default' ? t('仅补充缺失字段') : t('其他')}</dd></div>}
    </dl>}
    {result && <p>{t('上述账号数仅限当前租户和提供商，不是此渠道的全部影响范围。渠道管理可能影响其他请求。')}</p>}
    {result && comparison && <div role="status">
      {comparison.fields.length > 0
        ? <>{t('相较上次读取，此次可见配置或关联范围变化：')}<ul>{comparison.fields.map(field => <li key={field}>{t(field)}</li>)}</ul></>
        : <p>{t('本次可见配置与关联账号数未发现变化。')}</p>}
      {comparison.versionChanged && <p>{t('渠道记录更新时间变化（也可能由运行记录更新引起）。')}</p>}
      <p className="pa-muted">{t('对比仅包括展示字段，不表示密钥、请求头内容或其他隐藏配置未变化，更新时间也不是配置版本。')}</p>
    </div>}
    {disabled || state !== 'idle' || !result ? <span className="pa-muted">{t('管理供应商')}</span> :
      <Link className="pa-link" to={path} target="_blank" rel="noopener noreferrer">{t('管理供应商')}</Link>}
    <p className="pa-muted">{t('只展示已保存的共享配置，不代表插件实际发出的请求。编辑请在新标签页打开渠道，保存后返回重新读取。')}</p>
  </section>;
}

function CatalogReceipt({ catalogId, disabled }: { catalogId: string; disabled: boolean }) {
  const { t } = useTranslation();
  const [receipt, setReceipt] = useState<CatalogSummary | null>(null);
  const [state, setState] = useState<'idle' | 'loading' | 'error'>('idle');
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => { request.current?.abort(); }, []);
  async function read() {
    if (request.current || disabled) return;
    const controller = new AbortController();
    request.current = controller;
    setState('loading');
    setReceipt(null);
    try {
      const readFn = apiExport('readCatalogSummary');
      if (!readFn) throw new Error('Unavailable');
      const value = await readFn(controller.signal, catalogId);
      if (controller.signal.aborted) return;
      setReceipt(validateCatalog(value, catalogId));
      setState('idle');
    } catch {
      if (!controller.signal.aborted) setState('error');
    } finally {
      request.current = null;
    }
  }
  return <section className="pa-field-group" aria-label={t('模型目录摘要')}>
    <h3>{t('模型目录摘要')}</h3>
    <Button type="button" size="sm" variant="outline" disabled={disabled || state === 'loading'} onClick={() => void read()}>{t('读取已保存的目录快照')}</Button>
    {state === 'loading' && <p role="status">{t('正在读取模型目录摘要…')}</p>}
    {state === 'error' && <p role="status">{t('模型目录摘要读取失败（不影响账号设置保存）。')}</p>}
    {receipt && <dl className="pa-row-detail">
      <div><dt>{t('目录修订')}</dt><dd>{receipt.revision}</dd></div>
      <div><dt>{t('状态')}</dt><dd>{t(CATALOG_STATE_TEXT[receipt.state])}</dd></div>
      <div><dt>{t('已审核模型')}</dt><dd>{receipt.approvedModelCount}</dd></div>
      <div><dt>{t('已发布模型')}</dt><dd>{receipt.publishedModelCount}</dd></div>
      <div><dt>{t('路由可用')}</dt><dd>{receipt.routeEligible ? t('是') : t('否')}</dd></div>
    </dl>}
  </section>;
}
