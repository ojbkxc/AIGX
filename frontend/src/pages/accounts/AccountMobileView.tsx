import { useState, useSyncExternalStore, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import Button from '../../components/ui/Button';
import Modal from '../../components/ui/Modal';
import ProviderIcon from './ProviderIcon';
import type { Account } from './types';
import type { MobileFacets, MobileExpiry, MobileUsage } from './mobileAccountFacets';
import type { ProviderAccountRow } from './mappers';
import './account-mobile.css';

const query = '(max-width: 767px)';
function subscribe(notify: () => void) {
  const media = typeof window.matchMedia === 'function' ? window.matchMedia(query) : undefined;
  media?.addEventListener?.('change', notify);
  return () => media?.removeEventListener?.('change', notify);
}
export function useAccountMobile(): boolean {
  return useSyncExternalStore(subscribe, () => !!window.matchMedia?.(query).matches, () => false);
}

export function AccountMobileFilters({ search, children, active, reset }: {
  search: ReactNode; children: ReactNode; active: number; reset(): void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  return <div className="pa-mobile-filters">
    {search}
    <Button size="sm" variant="outline" aria-expanded={open} onClick={() => setOpen(true)}>
      {t('筛选')}{active ? ` (${active})` : ''}
    </Button>
    <Modal open={open} onClose={() => setOpen(false)} title={t('筛选账号')}
      footer={<><Button variant="ghost" disabled={!active} onClick={reset}>{t('重置')}</Button>
        <Button onClick={() => setOpen(false)}>{t('完成')}</Button></>}>
      <div className="pa-mobile-filter-options">{children}</div>
    </Modal>
  </div>;
}

export function AccountMobileList({
  groups, collapsed, pending, unsupported, totalFor, toggle, onGroupBatch, groupBalance, renderAccount,
  shownCount = 0, totalCount = 0, onLoadMore,
}: {
  groups: Array<ProviderAccountRow<Account> & { pageMembers?: Account[] }>;
  collapsed: ReadonlySet<string>; pending: boolean;
  unsupported: ReadonlySet<string>; totalFor(provider: string): number;
  groupBalance?: (provider: string) => ReactNode;
  onGroupBatch?: (provider: string) => void;
  toggle(provider: string): void; renderAccount(account: Account): ReactNode;
  shownCount?: number; totalCount?: number; onLoadMore?: () => void;
}) {
  const { t } = useTranslation();
  return <div className="pa-mobile-groups">{groups.map(group => {
    const closed = collapsed.has(group.provider);
    const total = totalFor(group.provider);
    const members = group.pageMembers ?? group.accounts;
    return <section key={group.provider} aria-label={group.provider}>
      <div className="pa-group-band-actions"><button className="pa-band-toggle pa-mobile-band" type="button" disabled={pending}
        aria-label={`${closed ? t('展开') : t('折叠')} ${group.provider}`}
        aria-expanded={!closed} onClick={() => toggle(group.provider)}>
        <span aria-hidden>{closed ? '▸' : '▾'}</span>
        <ProviderIcon provider={group.provider} label={group.provider} className="pa-band-logo" />
        <strong>{group.provider}</strong><span className="pa-band-count">{group.accounts.length}{total > group.accounts.length && ` / ${total}`}</span>
      </button>
        {groupBalance?.(group.provider)}
        {onGroupBatch && <Button size="xs" variant="outline" disabled={pending}
          aria-label={`${t('批量操作')} · ${group.provider}`}
          onClick={() => onGroupBatch(group.provider)}>{t('批量操作')}</Button>}
      </div>
      {!closed && <>{members.map(renderAccount)}
        {members.some(account => unsupported.has(account.id)) && <p role="status">{t('部分账号的登录方式当前页面不支持，其他账号不受影响。')}</p>}
      </>}
    </section>;
  })}
  {onLoadMore && shownCount < totalCount && (
    <div className="pa-mobile-more">
      <Button size="sm" variant="outline" disabled={pending} onClick={onLoadMore}>
        {t('加载更多（已显示 {{shown}} / {{total}}）', { shown: shownCount, total: totalCount })}
      </Button>
    </div>
  )}
  </div>;
}

/** A2A 移动端空态（还没加账号 / 筛选没命中，分别指路「添加第一个账号」与「重置筛选」）。 */
export function AccountMobileEmpty({ empty, onAdd, onReset, hasFilter }: {
  empty: boolean; onAdd(): void; onReset(): void; hasFilter: boolean;
}) {
  const { t } = useTranslation();
  if (empty) return <div className="pa-empty pa-mobile-empty" role="status">
    <p><strong>{t('还没有添加任何账号')}</strong></p>
    <p className="pa-muted">{t('添加上游 Agent 或网页端账号后，即可通过网关统一路由与调用')}</p>
    <Button size="sm" onClick={onAdd}>{t('添加第一个账号')}</Button>
  </div>;
  return <div className="pa-empty pa-mobile-empty" role="status">
    <p><strong>{t('没有匹配的账号')}</strong></p>
    <p className="pa-muted">{t('尝试更换筛选条件或搜索关键词')}</p>
    {hasFilter && <Button size="sm" variant="ghost" onClick={onReset}>{t('重置筛选')}</Button>}
  </div>;
}

/** Uses only visible list/read-only observation data; selecting a facet never
 * queries a provider, renews a token, or changes a configured account. */
export function AccountMobileEvidenceFilters({ facets, onChange }: {
  facets: MobileFacets; onChange: (facets: MobileFacets) => void;
}) {
  const { t } = useTranslation();
  return <>
    <label>{t('凭据有效期')}
      <select className="pa-input" value={facets.expiry} onChange={e => onChange({ ...facets, expiry: e.target.value as MobileExpiry })}>
        <option value="all">{t('全部')}</option>
        <option value="soon">{t('7 天内到期')}</option>
        <option value="expired">{t('已过期')}</option>
        <option value="later">{t('7 天后到期')}</option>
        <option value="no_date">{t('无已知到期日')}</option>
      </select>
    </label>
    <label>{t('余额读数')}
      <select className="pa-input" value={facets.usage} onChange={e => onChange({ ...facets, usage: e.target.value as MobileUsage })}>
        <option value="all">{t('全部')}</option>
        <option value="observed">{t('有余额读数')}</option>
        <option value="no_reading">{t('无余额读数')}</option>
      </select>
    </label>
  </>;
}
