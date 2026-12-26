import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import Button from '../../components/ui/Button';
import { failureStatus, getAccountUsageHistory, type AccountUsageHistoryResult } from './api';
import type { Account } from './types';

type Props = { account: Account; disabled?: boolean };
type State = 'idle' | 'loading' | 'unavailable' | 'error' | AccountUsageHistoryResult;

/** Read persisted evidence only, on demand. Changing account scope drops the old view. */
export default function AccountUsageHistory({ account, disabled }: Props) {
  const { id, provider, tenant_id, generation, revision, status } = account;
  return <HistoryPanel key={JSON.stringify([id, provider, tenant_id, generation, revision, status])}
    account={account} disabled={disabled} />;
}

function HistoryPanel({ account, disabled }: Props) {
  const { t, i18n } = useTranslation();
  const pending = useRef<AbortController | null>(null);
  const [state, setState] = useState<State>('idle');
  useEffect(() => () => pending.current?.abort(), []);

  async function read() {
    if (disabled || pending.current) return;
    const request = new AbortController();
    pending.current = request;
    // Do not show an older receipt while revalidating or after a failed re-read.
    setState('loading');
    try {
      const result = await getAccountUsageHistory(request.signal, account);
      if (!request.signal.aborted) setState(result);
    } catch (error) {
      const status = failureStatus(error);
      if (!request.signal.aborted) setState(status === 404 || status === 405 || status === 501 ? 'unavailable' : 'error');
    } finally {
      if (pending.current === request) pending.current = null;
    }
  }

  const dateTime = (ms: number) => {
    const date = new Date(ms);
    return <time dateTime={date.toISOString()}>{date.toLocaleString(i18n?.language || undefined, { timeZone: 'UTC' })} UTC</time>;
  };

  return <section className="pa-section-block" aria-label={t('用量历史')}>
    <h3>{t('用量历史')}</h3>
    <p>{t('每个 UTC 日期显示一条已保存的供应商读数。不含未保存的全量查询，不是完整日消耗或 AIGX 账单。读取历史不会请求上游。')}</p>
    <Button size="xs" variant="outline" disabled={disabled || state === 'loading'} onClick={() => void read()}>
      {t('读取用量历史')}
    </Button>
    {state === 'loading' && <p role="status">{t('读取中…')}</p>}
    {state === 'unavailable' && <p role="status">{t('此账号的用量历史暂不可用。')}</p>}
    {state === 'error' && <p role="alert">{t('读取失败，请稍后重试。')}</p>}
    {typeof state === 'object' && state.kind === 'ready' && <p className="pa-muted">{state.includesJobReceipts
      ? t('单账号读数最多覆盖最近 {{days}} 个 UTC 日期。你已保存的成功任务读数也会合并显示，但只在任务创建后的 24 小时内可查。缺失日期不补算。', { days: state.retentionDays })
      : t('此服务器仅显示单账号查询保存的读数，最多覆盖最近 {{days}} 个 UTC 日期。缺失日期不补算。', { days: state.retentionDays })}</p>}
    {typeof state === 'object' && (state.kind === 'stale'
      ? <p role="alert">{t('账号已变化，无法确认历史归属。请刷新账号列表。')}</p>
      : state.records.length === 0
        ? <p role="status">{t('暂无已保存的用量历史。')}</p>
        : <>
          <ul className="pa-usage-list">
            {state.records.map(row => <li className="pa-usage-card" key={row.checked_at_ms}>
              <div className="pa-usage-card-head">
                <strong>{row.used.toLocaleString(i18n?.language || undefined, { maximumSignificantDigits: 17 })} {row.unit}</strong>
                {dateTime(row.checked_at_ms)}
              </div>
              <div className="pa-usage-card-sub">{t('重置时间')}：{dateTime(row.resets_at_ms)}</div>
            </li>)}
          </ul>
        </>)}
  </section>;
}
