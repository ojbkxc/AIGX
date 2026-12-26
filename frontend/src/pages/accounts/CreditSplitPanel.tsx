import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import Button from '../../components/ui/Button';
import { request } from '../../api/client';
import {
  creditByDay, creditDayStats, formatCredit, projectCreditAccounts,
  type CreditFilterMode, type CreditReport,
} from './creditSplit';

/**
 * 账号积分消耗「使用 vs 过期」拆分面板（A2A v3.7.6 `CreditPanel` 在账号域的挂载）。
 *
 * 数据来源是后端真实余额差值采样与三层过期归因（`GET /api/plugins/provider-accounts/credit-report`），
 * 只统计已产生采样的账号与自然日，未采样时不显示假 0。
 */
export default function CreditSplitPanel() {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [range, setRange] = useState<'7d' | '14d'>('7d');
  const [mode, setMode] = useState<CreditFilterMode>('all');
  const [report, setReport] = useState<CreditReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const tRef = useRef(t);
  tRef.current = t;

  const load = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    setError('');
    try {
      const res = await request<{ success?: boolean; data?: CreditReport }>(
        'GET',
        `/api/plugins/provider-accounts/credit-report?range=${range}`,
        null,
        { signal },
      );
      const data = res?.data ?? (res as unknown as CreditReport);
      if (data && Array.isArray(data.accounts)) setReport(data);
      else setError(tRef.current('积分拆分数据格式无效'));
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      if (signal?.aborted) return;
      setReport(null);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [range]);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [open, load]);

  const projected = useMemo(
    () => (report ? projectCreditAccounts(report.accounts, mode) : { accounts: [], total: 0 }),
    [report, mode],
  );
  const dayStats = useMemo(
    () => (report ? creditDayStats(creditByDay(report.accounts, mode)) : { measured: 0, average: null, peak: null }),
    [report, mode],
  );
  const currency = report?.currency || 'credits';

  return (
    <section className="pa-credit-split" aria-label={t('积分消耗（使用与过期）')}>
      <div className="pa-login-actions" style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}>
        <Button type="button" variant="outline" size="sm" aria-expanded={open} onClick={() => setOpen(v => !v)}>
          {t('积分消耗（使用 / 过期拆分）')}{open ? ' ▲' : ' ▼'}
        </Button>
        {open && (
          <div className="pa-login-actions" style={{ gap: 6 }}>
            <label>
              {t('统计区间')}
              <select className="pa-input" value={range} disabled={loading} onChange={event => setRange(event.target.value as '7d' | '14d')}>
                <option value="7d">{t('最近 7 天')}</option>
                <option value="14d">{t('最近 14 天')}</option>
              </select>
            </label>
            <Button type="button" variant="outline" size="xs" disabled={loading} onClick={() => void load()}>
              {loading ? t('读取中…') : t('刷新')}
            </Button>
          </div>
        )}
      </div>
      {open && (
        <div className="pa-usage-panel" style={{ marginTop: 8 }}>
          {error && <p role="alert">{t('读取积分拆分失败：{{msg}}', { msg: error })}</p>}
          {report && !error && (
            <>
              <p className="pa-usage-note">
                {t('使用 {{used}} · 过期 {{expired}}（{{unit}}）', {
                  used: formatCredit(report.totalCreditUsed),
                  expired: formatCredit(report.totalCreditExpired ?? 0),
                  unit: currency,
                })}
                {' · '}{t('区间 {{start}} 至 {{end}}', { start: report.startDate, end: report.endDate })}
              </p>
              <div className="pa-login-actions" role="group" aria-label={t('积分口径')} style={{ gap: 6, marginBottom: 8 }}>
                {([['usage', t('仅使用')], ['expired', t('仅过期')], ['all', t('全部')]] as Array<[CreditFilterMode, string]>).map(([m, label]) => (
                  <Button key={m} type="button" size="xs" variant={mode === m ? 'primary' : 'outline'}
                    aria-pressed={mode === m} onClick={() => setMode(m)}>
                    {label}
                  </Button>
                ))}
              </div>
              {projected.accounts.length === 0 ? (
                <p className="pa-usage-note">
                  {t('当前区间暂无该口径的积分采样记录。点击「查询余额」采集余额后，网关会按余额差值结合积分包到期与账号请求活跃度区分使用与过期；不按 0 填充无数据自然日。')}
                </p>
              ) : (
                <>
                  <div className="pa-scroll">
                    <table className="pa-table">
                      <thead>
                        <tr>
                          <th>{t('账号')}</th>
                          <th>{t('使用')}</th>
                          <th>{t('过期')}</th>
                          <th>{t('所选口径合计')}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {projected.accounts.map(row => (
                          <tr key={row.id} data-credit-account={row.id}>
                            <td>{row.label}{row.provider ? ` · ${row.provider}` : ''}{row.partial ? ` (${t('部分采样')})` : ''}</td>
                            <td>{formatCredit(row.creditUsed)}</td>
                            <td>{formatCredit(row.creditExpired ?? 0)}</td>
                            <td><strong>{formatCredit(row.amount)}</strong></td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  {dayStats.average !== null && (
                    <p className="pa-usage-note">
                      {t('可测日均 {{avg}} {{unit}}（{{n}} 天）', {
                        avg: formatCredit(dayStats.average),
                        unit: currency,
                        n: dayStats.measured,
                      })}
                    </p>
                  )}
                </>
              )}
            </>
          )}
        </div>
      )}
    </section>
  );
}
