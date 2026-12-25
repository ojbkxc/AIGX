import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Button } from './ui';
import type { BatchMonitor, BatchReceipt } from '../api/checkinBatch';

export type { BatchMonitor, BatchReceipt } from '../api/checkinBatch';

const phases = { running: '运行中', stopping: '正在停止', completed: '已结束', cancelled: '已停止', deadline: '时间预算已用完', unknown: '状态未知' } as const;
const count = (n: number) => Number.isSafeInteger(n) && n >= 0;
function valid(r: BatchReceipt) {
  return typeof r.id === 'string' && !!r.id && count(r.revision) && Object.prototype.hasOwnProperty.call(phases,r.phase)
    && count(r.total) && count(r.done) && count(r.failed) && r.done <= r.total && r.failed <= r.done
    && (r.remainingSeconds === null || count(r.remainingSeconds)) && Array.isArray(r.manualAccountIds)
    && r.manualAccountIds.every(a => typeof a === 'string' && a.length > 0);
}
export default function AsyncCheckinProgress({ monitor, batchId, onSettled }: { monitor?: BatchMonitor; batchId?: string; onSettled?: () => void }) {
  const { t } = useTranslation();
  // Replacing an adapter must discard the old job and any pending confirmation.
  return <section id="batch-progress" aria-label={t('异步批量签到')} className="space-y-2"><h2>{t('异步批量签到')}</h2>
    {monitor ? <Job key={batchId ?? ''} monitor={monitor} batchId={batchId} onSettled={onSettled}/> : <p>{t('当前未接入异步进度，不影响下方手动批量签到。')}</p>}
  </section>;
}
function Job({ monitor, batchId, onSettled }: { monitor: BatchMonitor; batchId?: string; onSettled?: () => void }) {
  const { t } = useTranslation();
  const [state,setState] = useState<{ owner: BatchMonitor; receipt: BatchReceipt | null }>();
  const [confirmed,setConfirmed] = useState<string | null>(null);
  const [sent,setSent] = useState<string | null>(null);
  const [failed,setFailed] = useState(false);
  const lock = useRef<string | null>(null);
  const notifiedRef = useRef<string | null>(null);
  const current = state?.owner === monitor ? state.receipt : null;
  const terminalId = current && current.phase !== 'running' && current.phase !== 'stopping' && current.phase !== 'unknown' ? `${current.id}:${current.revision}` : null;
  useEffect(() => {
    if (!terminalId || notifiedRef.current === terminalId) return;
    notifiedRef.current = terminalId;
    onSettled?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [terminalId]);
  useEffect(() => {
    let live = true;
    lock.current = null; setSent(null); setConfirmed(null); setFailed(false); setState(undefined);
    const off = monitor.subscribe(receipt => {
      if (live) setState(prior => {
        if (receipt && valid(receipt) && prior?.receipt?.id === receipt.id && prior.receipt.revision > receipt.revision) return prior;
        return { owner: monitor, receipt: receipt && valid(receipt) && (batchId === undefined || receipt.id === batchId) ? receipt : null };
      });
    }, batchId);
    return () => {live = false; off();};
  },[monitor,batchId]);
  const r = state?.owner === monitor ? state.receipt : null;
  if (!r) return <p role="status">{t('暂无可确认的批次进度。')}</p>;
  const key = JSON.stringify([r.id,r.revision]);
  const stop = async () => {
    if (lock.current === r.id || confirmed !== key || !monitor.stop || r.phase !== 'running') return;
    lock.current = r.id; setSent(r.id); setFailed(false); setConfirmed(null);
    try { await monitor.stop(r.id,r.revision); } catch { if (lock.current === r.id) setFailed(true); }
  };
  return <div>
    <p role="status">{t(phases[r.phase])} · {r.id}</p>
    <dl><dt>{t('已处理 / 总数')}</dt><dd>{r.done} / {r.total}</dd>
      <dt>{t('失败')}</dt><dd>{r.failed}</dd><dt>{t('尚未处理')}</dt><dd>{r.total-r.done}</dd>
      <dt>{t('剩余时间预算（秒）')}</dt><dd>{r.remainingSeconds ?? '—'}</dd></dl>
    {r.total > 0 && <progress aria-label={t('批次进度')} value={r.done} max={r.total}/>}
    {r.phase === 'running' && monitor.stop && (sent === r.id
      ? <p role="status">{t(failed ? '停止结果未知，请核对批次状态。' : '已请求停止，等待批次确认。')}</p>
      : confirmed === key ? <div className="flex flex-wrap items-center gap-2"><p>{t('停止后不再处理新账号，正在处理的账号可能继续完成。')}</p>
        <Button size="sm" variant="ghost" onClick={() => setConfirmed(null)}>{t('取消')}</Button>
        <Button size="sm" variant="danger" onClick={() => void stop()}>{t('确认停止')}</Button></div>
        : <Button size="sm" variant="outline" onClick={() => setConfirmed(key)}>{t('停止此批次')}</Button>)}
    {r.manualAccountIds.length > 0 && <><h3>{t('等待人工处理')}</h3><p>{t('结果待核对，需人工核对，不自动补签')}</p><ul>{[...new Set(r.manualAccountIds)].map(id =>
      <li key={id}><Link to={'/channels/checkins?account='+encodeURIComponent(id)+'&batch='+encodeURIComponent(r.id)}>{id}</Link></li>)}</ul></>}
  </div>;
}
