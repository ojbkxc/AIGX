import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { readCatalogSummary as validateCatalog, CATALOG_STATE_TEXT, type CatalogSummary } from '../../../api/pluginAccountCatalog';
import { searchDestination } from '../../../lib/search-destinations';
import Button from '../../../components/ui/Button';
import { api } from '../../../api';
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
  linkedAccountCount,
  onLinkCatalog,
}: {
  account: Account;
  dirty: boolean;
  disabled: boolean;
  dirtyHint?: React.ReactNode;
  linkedAccountCount?: number;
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
            ? <Link className="pa-link" to={`/model-manage?tab=review&account=${encodeURIComponent(account.pre_enroll_account_id)}&fromProvider=${encodeURIComponent(account.id)}`}>{t('查看审核模型')}</Link>
            : t('未关联')}</dd>
        </div>
      </dl>

      {catalogId && <BuiltinAccountModelsPane account={account} disabled={disabled} />}

      {catalogId && <CatalogReceipt key={JSON.stringify([account.tenant_id, account.id, account.generation, account.revision, catalogId])}
        catalogId={catalogId} disabled={disabled} />}

      {channelPath && account.channel_id && <SharedChannelReceipt
        key={JSON.stringify([account.id, account.revision, account.generation, account.tenant_id, account.provider, account.channel_id])}
        count={linkedAccountCount} id={account.channel_id} provider={account.provider} path={channelPath} disabled={dirty || disabled} />}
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
function SharedChannelReceipt({ id, provider, path, disabled, count }: {
  id: string; provider: string; path: string; disabled: boolean; count?: number;
}) {
  const { t } = useTranslation();
  const [result, setResult] = useState<{ origin: string } | null>(null);
  const [state, setState] = useState<'idle' | 'loading' | 'error'>('idle');
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  async function read() {
    if (disabled || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setResult(null);
    setState('loading');
    try {
      const res = await api.listChannels({exact_id: id}, controller.signal);
      if (controller.signal.aborted) return;
      const row = res.success && Array.isArray(res.data) && res.data.length === 1 ? res.data[0] : null;
      if (!row || row.id !== id || row.channel_type !== 'plugin' || row.plugin_provider !== provider ||
          typeof row.base_url !== 'string') throw new Error('Unconfirmed channel binding');
      let origin = '';
      if (row.base_url) {
        const url = new URL(row.base_url);
        if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('Unsupported origin');
        origin = url.origin;
      }
      setResult({origin});
      setState('idle');
    } catch {
      if (!controller.signal.aborted) setState('error');
    } finally {
      request.current = null;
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
      {Number.isSafeInteger(count) && (count ?? 0) > 0 && <div><dt>{t('当前列表中绑定此渠道的账号数')}</dt><dd>{count}</dd></div>}
      <div><dt>{t('主机')}</dt><dd>{result.origin || t('未配置')}</dd></div>
    </dl>}
    {disabled || state !== 'idle' || !result ? <span className="pa-muted">{t('管理供应商')}</span> :
      <Link className="pa-link" to={path} target="_blank" rel="noopener noreferrer">{t('管理供应商')}</Link>}
    <p className="pa-muted">{t('读取并核对绑定后，可在新标签页编辑此渠道。保存后返回此处，再次读取配置以核对最新主机。')}</p>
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
