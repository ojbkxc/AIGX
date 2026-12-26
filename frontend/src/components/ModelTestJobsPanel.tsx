import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Badge, Button, Modal } from './ui';
import type { ManagedModel } from '../types';
import { connectivityBlockReason } from '../lib/modelBatchTest';
import {
  cancelModelTestJob, listModelTestJobs, MODEL_TEST_JOB_LIMIT, modelTestJobActive, startModelTestJob,
  type ModelTestJob, type ModelTestJobTarget,
} from '../api/modelTestJobs';

const phaseLabels: Record<ModelTestJob['phase'], string> = {
  running: '运行中', stopping: '停止中', completed: '已完成', cancelled: '已取消', interrupted: '结果未知',
};
const itemLabels: Record<ModelTestJob['items'][number]['status'], string> = {
  queued: '排队中', running: '运行中', ok: '成功', fail: '失败', skipped: '已跳过', unknown: '结果未知',
};

function requestId(): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 15) | 64;
  b[8] = (b[8] & 63) | 128;
  const h = Array.from(b, n => n.toString(16).padStart(2, '0')).join('');
  return [h.slice(0,8), h.slice(8,12), h.slice(12,16), h.slice(16,20), h.slice(20)].join('-');
}

function canTest(m: ManagedModel): boolean {
  return !connectivityBlockReason(m) && m.sources.some(s =>
    s.kind === 'channel' && !!s.channel_id && s.supports_direct_model_test !== false
  );
}

export default function ModelTestJobsPanel({ selected, localBusy }: { selected: ManagedModel[]; localBusy: boolean }): JSX.Element {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [jobs, setJobs] = useState<ModelTestJob[]>([]);
  const [available, setAvailable] = useState(false);
  const [loading, setLoading] = useState(false);
  const [readFailed, setReadFailed] = useState(false);
  const [mutationFailed, setMutationFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [review, setReview] = useState<ModelTestJobTarget[] | null>(null);
  const mounted = useRef(false);
  const mutation = useRef(false);
  const controller = useRef<AbortController | null>(null);
  const reading = useRef(false);
  const refresh = useCallback(async () => {
    if (mutation.current) return;
    controller.current?.abort();
    const ac = new AbortController();
    controller.current = ac;
    reading.current = true;
    setLoading(true);
    try {
      const list = await listModelTestJobs(ac.signal);
      if (!mounted.current || ac.signal.aborted) return;
      setJobs(list);
      setReadFailed(false);
      setAvailable(true);
    } catch {
      if (!mounted.current || ac.signal.aborted) return;
      setAvailable(false);
      setReadFailed(true);
    } finally {
      if (controller.current === ac) reading.current = false;
      if (mounted.current && !ac.signal.aborted) setLoading(false);
    }
  }, []);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; controller.current?.abort(); };
  }, []);
  const activeJobs = jobs.filter(modelTestJobActive);
  useEffect(() => {
    if (!available || activeJobs.length === 0 || readFailed) return;
    const timer = window.setInterval(() => {
      if (!document.hidden && !reading.current) void refresh();
    }, 3000);
    return () => window.clearInterval(timer);
  }, [available, activeJobs.length, readFailed, refresh]);

  const canReview = available && !loading && !busy && !localBusy && !mutationFailed && activeJobs.length === 0 &&
    selected.length > 0 && selected.length <= MODEL_TEST_JOB_LIMIT && selected.every(canTest);

  const runMutation = async (call: () => Promise<ModelTestJob>) => {
    if (mutation.current) return;
    mutation.current = true;
    setBusy(true);
    controller.current?.abort();
    try {
      const job = await call();
      if (!mounted.current) return;
      setJobs(prev => [job, ...prev.filter(old => old.id !== job.id)]);
      setMutationFailed(false);
    } catch {
      if (mounted.current) setMutationFailed(true);
    } finally {
      mutation.current = false;
      if (mounted.current) {
        setBusy(false);
        void refresh();
      }
    }
  };
  const start = () => {
    if (!review || !available || !canReview || loading || busy || mutation.current) return;
    const fixed = review.slice();
    setReview(null);
    // One explicit confirmation, one POST. Failure is reconciled by GET only.
    void runMutation(() => startModelTestJob(requestId(), fixed));
  };
  const refreshManually = () => {
    setReview(null);
    setMutationFailed(false);
    void refresh();
  };

  return <section className="mm-server-test-jobs" aria-label={t('服务端批测任务')}>
    <Button size="sm" variant="outline" onClick={() => { setOpen(true); setReview(null); void refresh(); }}>
      {t('服务端批测任务')}{available && activeJobs.length > 0 ? ` · ${activeJobs.length}` : ''}
    </Button>
    <span className="form-hint">{loading ? t('加载中…') : readFailed ? t('服务端批测不可用；可使用原有页内批测。') : null}</span>
    <Modal open={open} title={t('服务端批测任务')} size="lg" onClose={() => { setReview(null); setOpen(false); }}
      footer={<Button size="sm" variant="outline" onClick={() => { setReview(null); setOpen(false); }}>{t('关闭')}</Button>}>
      <div style={{ display: 'grid', gap: 12 }}>
        <p className="form-hint">{t('服务端连通性批测仅支持原生直连渠道模型；每次最多 12 个，单项 30 秒；直连渠道不唯一时跳过。关闭弹窗或刷新网页不会中止服务端任务。')}</p>
        <div style={{ display:'flex', gap:8, flexWrap:'wrap' }}>
          <Button size="sm" variant="outline" disabled={loading || busy} onClick={refreshManually}>{t('刷新')}</Button>
          <Button size="sm" disabled={!canReview || review !== null} onClick={() => setReview(selected.map(m => ({ provider:m.provider, model:m.id })))}>
            {t('确认所选模型批测')}
          </Button>
        </div>
        {selected.length > 0 && (!selected.every(canTest) || selected.length > MODEL_TEST_JOB_LIMIT) &&
          <p role="note">{t('请选择不超过 12 个可用原生直连对话模型；不自动跳过、不启动账号插件或指纹测试。')}</p>}
        {localBusy && <p role="note">{t('请先关闭原有页内批测。')}</p>}
        {review && <div className="mm-server-job-card" data-testid="server-test-review">
          <p>{t('以下固定目标包含筛选隐藏项。确认后才会提交真实上游测试，不自动重试。')}</p>
          <ul>{review.map(i => <li key={JSON.stringify([i.provider,i.model])} style={{ overflowWrap: 'anywhere' }}>{i.provider} / {i.model}</li>)}</ul>
          <Button size="sm" disabled={!canReview} onClick={start}>{t('启动服务端批测')}</Button>{' '}
          <Button size="sm" variant="ghost" onClick={() => setReview(null)}>{t('取消')}</Button>
        </div>}
        {mutationFailed && <p role="alert">{t('提交结果未确认；请先刷新核对已有任务，系统不会自动重新提交。')}</p>}
        {readFailed ? <p role="alert">{t('无法读取服务端批测任务；不代表没有任务。')}</p> : loading && jobs.length === 0 ? <p role="status">{t('加载中…')}</p> : available && jobs.length === 0 ? <p role="status">{t('暂无服务端批测任务')}</p> : null}
        {jobs.length > 0 && <div style={{ display:'grid', gap:12, opacity: readFailed ? 0.7 : 1 }}>
          {jobs.map(job => <article className="mm-server-job-card" key={job.id} data-testid="server-test-job">
            <div style={{display:'flex',gap:8, flexWrap:'wrap', alignItems:'center'}}>
              <Badge>{t(phaseLabels[job.phase])}</Badge>
              <span>{job.items.filter(i => i.status !== 'queued' && i.status !== 'running').length} / {job.items.length}</span>
              <time>{new Date(job.created_at_ms).toLocaleString()}</time>
              {job.phase === 'running' && <Button variant="outline" size="xs" disabled={busy || readFailed || mutationFailed || loading} onClick={() => void runMutation(() => cancelModelTestJob(job.id))}>{t('停止后续测试')}</Button>}
            </div>
            <ul>{job.items.map(item => <li key={JSON.stringify([item.provider, item.model])} style={{ overflowWrap: 'anywhere' }}>
              {item.provider} / {item.model} · {t(itemLabels[item.status])}
              {item.http_status !== undefined && ` · HTTP ${item.http_status}`}
              {item.ttfb_ms !== undefined && ` · TTFT ${item.ttfb_ms}ms`}
              {item.duration_ms !== undefined && ` · ${item.duration_ms}ms`}
              {item.channel_id && <span> · {t('渠道')} {item.channel_id}</span>}
              {item.error_code === 'ambiguous_source' ? ` · ${t('直连渠道不唯一，已跳过')}` :
                item.error_code === 'no_source' ? ` · ${t('无可用直连渠道，已跳过')}` :
                  item.error_code && ` · ${item.error_code}`}
            </li>)}</ul>
            {job.phase === 'stopping' && <p className="form-hint">{t('已请求停止后续测试，在途请求可能仍会完成。')}</p>}
          </article>)}
        </div>}
      </div>
    </Modal>
  </section>;
}
