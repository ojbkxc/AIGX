import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { Button, Input } from '../../components/ui';
import { modelRegistryName, modelRegistryTarget, type ModelRegistryRow } from '../../api/modelRegistryDirectory';
import { getProviderAccount, linkPrivateCatalog } from '../accounts/api';
import { registryModelReviewHref, registryWorkbenchHref, matchesRegistryTarget } from '../../lib/registryCheckinNavigation';

function PrivateLink({ row, reload }: { row: ModelRegistryRow; reload: () => void }) {
  const { t } = useTranslation();
  const [confirmed, setConfirmed] = useState(false), [busy, setBusy] = useState(false), [failed, setFailed] = useState(false);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  async function link() {
    if (!confirmed || request.current || failed) return;
    const controller = new AbortController(); request.current = controller; setBusy(true);
    try {
      // The displayed projection is only a directory. Re-read this exact row;
      // the linking API itself validates the saved credential/source CAS receipt.
      const account = await getProviderAccount(controller.signal, row.provider_account_id);
      if (controller.signal.aborted) return;
      if (!matchesRegistryTarget(account, modelRegistryTarget(row)) || account.revision !== row.revision ||
        account.source_lock.id !== row.plugin_id || account.status !== row.status || account.status === 'revoked' ||
        account.pre_enroll_account_id || account.login_session?.phase === 'pending') throw Error('Account changed');
      await linkPrivateCatalog(controller.signal, account);
      if (!controller.signal.aborted) reload();
    } catch {
      if (!controller.signal.aborted) setFailed(true);
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  return <div>
    <label><input type="checkbox" checked={confirmed} disabled={busy || failed} onChange={e => setConfirmed(e.target.checked)} />
      {t('为此账号创建新的私有模型目录。保留现有凭据，不会启用插件或发布模型。')}</label>{' '}
    <Button size="sm" loading={busy} disabled={!confirmed || busy || failed} onClick={() => void link()}>{t('创建并关联模型目录')}</Button>
    {failed && <p role="alert">{t('账号已变化或当前状态不允许此操作，请刷新后重试。')}{' '}
      <Button size="xs" variant="outline" onClick={reload}>{t('重新读取')}</Button></p>}
  </div>;
}

export default function ModelRegistryDirectory({ rows, focused, reload }: {
  rows: ModelRegistryRow[]; focused: boolean; reload: () => void;
}) {
  const { t } = useTranslation();
  const [query, setQuery] = useState(''), [limit, setLimit] = useState(25);
  const q = query.trim().toLowerCase();
  const list = focused ? rows : rows.filter(r => [r.label, r.display_profile?.name, r.display_profile?.nickname,
    r.display_profile?.email, r.provider_account_id, r.provider, r.plugin_id].some(s => s?.toLowerCase().includes(q)));
  return <section className="mr-registry" aria-label={t('插件账号')}>
    <h3>{t('插件账号')}</h3>
    {!focused && <Input type="search" label={t('搜索插件账号')} value={query} onChange={ev => { setQuery(ev.target.value); setLimit(25); }} />}
    <ul>{list.slice(0, limit).map(r => {
      const target = modelRegistryTarget(r);
      return <li key={r.provider_account_id}>
        {!focused ? <Link to={registryModelReviewHref(target, r.catalog_account_id)}>{modelRegistryName(r)}</Link> : <strong>{modelRegistryName(r)}</strong>}
        {' · '}{r.provider}{modelRegistryName(r) !== r.provider_account_id && <> · <code>{r.provider_account_id}</code></>}{' · '}
        {{ active:t('已启用'), pending_login:t('待登录'), disabled:t('已停用'), revoked:t('已撤销') }[r.status]}
        {' · '}{r.binding_state === 'linked' ? t('已关联') : r.binding_state === 'unlinked' ? t('未关联') : t('账号未关联或策略已变化。请刷新账号并重新核对。')}
        {focused && <>{' · '}<Link to={registryWorkbenchHref(target)}>{t('前往账号页')}</Link>
          {r.binding_state === 'unlinked' && r.status !== 'revoked' &&
            <PrivateLink key={r.provider_account_id + ':' + r.revision} row={r} reload={reload} />}</>}
      </li>;
    })}</ul>
    {!list.length && <p>{t('没有匹配的上游账号。')}</p>}
    {list.length > limit && <Button size="xs" variant="outline" onClick={() => setLimit(n => n + 25)}>{t('加载更多')}</Button>}
  </section>;
}
