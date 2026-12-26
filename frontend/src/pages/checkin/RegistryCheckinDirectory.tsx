import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Badge, Button, Card, Input } from '../../components/ui';
import type { RegistryCheckinAccount } from '../../api/checkinRegistry';
import { registryCheckinHref, registryWorkbenchHref } from '../../lib/registryCheckinNavigation';
import { checkinCapabilityStateLabel, checkinOccurrenceLabel, checkinVerificationLabel } from '../../lib/pluginStatus';
import { displayName } from '../accounts/mappers';
import type { CheckinAccount } from './types';
import { formatShort } from './shared';

const registryIdentity = (row: RegistryCheckinAccount) => ({
  id: row.provider_account_id, tenant_id: row.tenant_id, provider: row.provider, generation: row.generation,
});

function RegistryLine({ row, enrollment, focused }: {
  row: RegistryCheckinAccount; enrollment?: CheckinAccount; focused: boolean;
}) {
  const { t } = useTranslation();
  const target = registryIdentity(row);
  const label = displayName({ ...row, id: row.provider_account_id });
  const status = { pending_login: t('待登录'), active: t('已启用'), disabled: t('已停用'), revoked: t('已撤销') }[row.status];
  return <div className="ck-account-line">
    {focused ? <h2>{label}</h2> : <Link to={registryCheckinHref(target)} className="ck-account-name break-all underline">{label}</Link>}
    {label !== row.provider_account_id && <code className="break-all">{row.provider_account_id}</code>}
    <span>{row.provider}</span><Badge>{status}</Badge>
    {!enrollment ? <Badge>{row.binding_state === 'unlinked' ? t('未关联签到记录') : t('无法确认签到关联')}</Badge>
      : <>
        <Badge>{checkinCapabilityStateLabel(enrollment.capability.state, t)}</Badge>
        {!enrollment.account_active && <Badge>{t('预登记已撤销。')}</Badge>}
        <span>{enrollment.latest
          ? <>{t('最近一次签到状态')}：{checkinOccurrenceLabel(enrollment.latest.status, t)} · {formatShort(enrollment.latest.claimed_utc_ms)}
              {enrollment.latest.verification && <> · {checkinVerificationLabel(enrollment.latest.verification.outcome, t)}</>}</>
          : t('暂无签到历史。')}</span>
        {focused && row.status === 'active' && enrollment.account_active &&
          <Link to={'/channels/checkins?' + new URLSearchParams({ plugin: enrollment.plugin_id, account: enrollment.account_id }).toString()}>{t('查看签到详情')}</Link>}
      </>}
    {focused && <Link to={registryWorkbenchHref(target)}>{t('前往账号页')}</Link>}
  </div>;
}

/** Separate directory: registry rows without an enrollment never enter the
 * check-in metrics, batch selections, action endpoints or scheduler. */
export default function RegistryCheckinDirectory({ rows, enrollments, focused = false }: {
  rows: RegistryCheckinAccount[]; enrollments: CheckinAccount[]; focused?: boolean;
}) {
  const { t } = useTranslation();
  const [text, setText] = useState('');
  const [limit, setLimit] = useState(25);
  const query = text.trim().toLowerCase();
  const matches = rows.filter(row => [row.label, row.display_profile?.name, row.display_profile?.nickname, row.display_profile?.email, row.provider_account_id, row.provider, row.plugin_id]
    .some(v => v?.toLowerCase().includes(query)));
  const records = new Map<string, CheckinAccount | null>();
  for (const e of enrollments) records.set(e.account_id, records.has(e.account_id) ? null : e);
  return <Card className="ck-task-panel">
    <section aria-label={t('插件账号')}>
      {!focused && <><h2>{t('插件账号')}</h2>
        <Input type="search" label={t('搜索插件账号')} value={text} onChange={ev => { setText(ev.target.value); setLimit(25); }} /></>}
      {matches.slice(0, limit).map(row => {
        const e = row.checkin_account_id && records.get(row.checkin_account_id);
        return <RegistryLine key={row.provider_account_id} row={row} focused={focused}
          enrollment={row.binding_state === 'linked' && e && e.plugin_id === row.plugin_id ? e : undefined} />;
      })}
      {matches.length === 0 && <p>{t('没有匹配的上游账号。')}</p>}
      {matches.length > limit && <Button variant="outline" size="sm" onClick={() => setLimit(n => n + 25)}>{t('加载更多')}</Button>}
    </section>
  </Card>;
}
