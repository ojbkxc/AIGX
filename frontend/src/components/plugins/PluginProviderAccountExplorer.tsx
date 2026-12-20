import { useMemo, useState, type ReactNode } from 'react';
import FilterDisclosure from '../ui/FilterDisclosure';
import { useTranslation } from 'react-i18next';

const labels = { pending_login: '待登录', active: '已授权', disabled: '已停用', revoked: '已撤销' } as const;
type AccountRow = { provider: string; status: keyof typeof labels };

// Pass only accounts in the current tenant/deep-link scope. Parent retains ownership of row actions.
export function PluginProviderAccountExplorer<T extends AccountRow>({ accounts, children }: {
  accounts: readonly T[]; children: (account: T) => ReactNode;
}) {
  const { t } = useTranslation();
  const [provider, setProvider] = useState('');
  const [status, setStatus] = useState('');
  const providers = useMemo(() => [...new Set(accounts.map(row => row.provider))].sort(), [accounts]);
  const visible = accounts.filter(row => (!provider || row.provider === provider) && (!status || row.status === status));
  const control = 'block w-full min-w-0 rounded-md border bg-background px-2 py-1.5 text-sm';
  const [mobile] = useState(() => !!window.matchMedia?.('(max-width: 767px)').matches);
  const reset = () => { setProvider(''); setStatus(''); };
  const filters = (
    <div className="grid min-w-0 grid-cols-1 items-end gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]">
      <label>{t('供应商筛选')}<select className={control} value={provider} onChange={event => setProvider(event.target.value)}>
        <option value="">{t('全部供应商')}</option>
        {provider && !providers.includes(provider) && <option value={provider}>{provider}</option>}
        {providers.map(value => <option key={value} value={value}>{value}</option>)}
      </select></label>
      <label>{t('状态')}<select className={control} value={status} onChange={event => setStatus(event.target.value)}>
        <option value="">{t('全部状态')}</option>
        {Object.entries(labels).map(([value, label]) => <option key={value} value={value}>{t(label)}</option>)}
      </select></label>
      {!mobile && <button type="button" className={control} disabled={!provider && !status} onClick={reset}>{t('重置')}</button>}
    </div>
  );
  return <>
    {mobile ? (
      <FilterDisclosure defaultOpen={false} activeCount={Number(!!provider) + Number(!!status)} onResetAdvanced={reset}>
        {filters}
      </FilterDisclosure>
    ) : filters}
    <p role="status" className="mt-2 text-sm">{t('上游账号')}：{visible.length} / {accounts.length}</p>
    {visible.length ? <ul data-testid="plugin-provider-account-results" className="my-3 flex min-w-0 list-none flex-col gap-3 p-0">{visible.map(children)}</ul> :
      <p>{accounts.length ? t('没有匹配的上游账号。') : t('暂无插件上游账号。')}</p>}
  </>;
}
