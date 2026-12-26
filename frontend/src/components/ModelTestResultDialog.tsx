import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Copy, FlaskConical, Loader2, Minimize2, X } from 'lucide-react';
import { useToast } from './Toast';
import type { ModelTestResult } from '../types';
import { minimizeModelTestTask, removeModelTestTask, requestAbortModelTestTask, type SingleModelTestTask } from '../lib/modelTestTasks';
import { retestSingleModelTask } from '../lib/modelTestRunner';
import { isImageProtocol } from '../lib/modelNonChatTest';
import '../pages/ModelManage.css';

function formatMs(ms?: number | null): string {
  if (ms == null) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function statusHint(status: number | undefined, t: (s: string) => string): string {
  switch (status) {
    case 401:
    case 403:
      return t('凭证无效或权限不足：检查账号凭证 / 供应商密钥是否过期。');
    case 404:
      return t('上游不认识这个模型名：刷新模型清单，或检查供应商映射。');
    case 429:
      return t('上游返回了 429，请稍后再试；若持续出现，请查看上游网关日志。');
    case 504:
      return t('上游超时：模型可能正在冷启动，或网络链路不稳定。');
    default:
      if (status && status >= 500) return t('上游服务错误：通常是供应商侧故障，稍后重试。');
      return '';
  }
}

function ModelTestFailure({ result }: { result: ModelTestResult }): JSX.Element {
  const { t } = useTranslation();
  if (result.error_code === 'cancelled') {
    return <div className="mt-slot-err">{t('已中止')}</div>;
  }
  const detail = result.error?.replace(/^upstream returned HTTP 429:\s*/, '');
  const legacyCooldown = detail?.startsWith('当前路由对象处于冷却期，最早 ')
    && detail.endsWith('；未提前重发');
  const cooldown = result.status === 429
    && (result.error_code === 'routing_cooldown' || legacyCooldown);
  const hint = cooldown ? '' : statusHint(result.status, t);
  return (
    <div className="mt-slot-err">
      {cooldown ? t('上游网关暂未转发：') : t('测试未通过：')}
      {cooldown ? detail : result.error}
      {hint && <div className="mt-slot-hint">{hint}</div>}
    </div>
  );
}

/** 单个模型后台测试任务的结果弹窗（由全局宿主渲染聚焦任务）。 */
export default function ModelTestResultDialog({ task }: { task: SingleModelTestTask }): JSX.Element {
  const { t } = useTranslation();
  const addToast = useToast();
  const running = task.status === 'running';
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!running) return undefined;
    const timer = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(timer);
  }, [running]);

  const doneCount = task.slots.filter((s) => !s.running).length;
  const okCount = task.slots.filter((s) => s.result?.ok).length;
  const failCount = task.slots.filter((s) => !s.running && !s.result?.ok).length;
  const elapsedSec = Math.max(0, Math.floor((now - task.startedAt) / 1000));
  const protocol = task.params.protocol;
  const nonChat = protocol !== 'chat_completions' && protocol !== 'responses' && protocol !== 'anthropic';

  const copyText = (text: string) => {
    void navigator.clipboard?.writeText(text).then(
      () => addToast(t('已复制')),
      () => addToast(t('复制失败'), 'error'),
    );
  };

  return (
    <div className="mt-results-overlay" role="dialog" aria-modal="true" aria-label={t('测试结果')} data-testid="model-test-result-dialog">
      <div className="mt-results" onClick={(e) => e.stopPropagation()}>
        <div className="mt-results-head">
          <h4>
            <FlaskConical size={14} style={{ verticalAlign: '-2px', marginRight: 6 }} />
            {t('测试结果')} · <code className="mt-mid">{task.modelId}</code>
          </h4>
          <button className="modal-close" onClick={() => {
            if (running) minimizeModelTestTask(task.id);
            else removeModelTestTask(task.id);
          }} title={t('最小化到顶栏后台运行')} aria-label={t('关闭')}>
            <X size={14} />
          </button>
        </div>
        <div className="mt-results-body">
          {task.slots.map((slot) => (
            <div key={slot.key} className="mt-slot" data-testid={`single-slot-${slot.key}`}>
              <div className="mt-slot-head">
                <span className={`mm-src-tag${slot.kind === 'account' ? '' : ' provider'}`}>
                  {slot.kind === 'account' ? t('账号') : t('供应商')}
                </span>
                <strong>{slot.name}</strong>
                {slot.running ? (
                  <span className="mt-slot-status">
                    <Loader2 size={12} className="spin" /> {t('已发出，等待上游…')} {elapsedSec}s
                  </span>
                ) : slot.transport ? (
                  <span className={slot.transport === '已中止' ? 'mm-bt-badge muted' : 'mm-badge-err'}>
                    {slot.transport === '已中止' ? t('已中止') : t('传输失败')}
                  </span>
                ) : slot.result?.ok ? (
                  <span className="mm-badge-ok">
                    {t('成功')} · {formatMs(slot.result.duration_ms)}
                    {slot.result.ttfb_ms != null && ` · ${t('首字')} ${formatMs(slot.result.ttfb_ms)}`}
                  </span>
                ) : (
                  <span className="mm-badge-err">
                    {slot.result?.status ? `${slot.result.status} · ` : ''}
                    {t('失败')}
                    {slot.result?.duration_ms != null && ` · ${formatMs(slot.result.duration_ms)}`}
                  </span>
                )}
              </div>

              {!slot.running && slot.transport && slot.transport !== '已中止' && (
                <div className="mt-slot-err">{t('本机网关没有返回结论：')}{slot.transport}</div>
              )}
              {!slot.running && slot.result && !slot.result.ok && <ModelTestFailure result={slot.result} />}

              {!slot.running && slot.result?.ok && nonChat && (
                <div className="mt-nonchat-result" style={{ display: 'grid', gap: 6 }}>
                  <div className="mt-slot-meta">
                    {slot.result.upstream_model && <span>{t('上游模型')}：{slot.result.upstream_model}</span>}
                    <span>{t('协议')}：{slot.result.protocol || protocol}</span>
                    {slot.result.dimension != null && <span>{t('向量维度')}：{slot.result.dimension}</span>}
                    {slot.result.count != null && slot.result.mime && (
                      <span>{slot.result.count} × {slot.result.mime}{slot.result.width ? ` · ${slot.result.width}×${slot.result.height ?? ''}` : ''}</span>
                    )}
                    <span>tokens: {slot.result.total_tokens ?? 0}</span>
                  </div>
                  {isImageProtocol(protocol) && slot.result.image && (
                    <img
                      src={slot.result.image}
                      alt={`${task.modelId} generated`}
                      style={{ maxWidth: '100%', maxHeight: 280, objectFit: 'contain', borderRadius: 6 }}
                    />
                  )}
                  {slot.result.revised_prompt && <p className="form-hint">{slot.result.revised_prompt}</p>}
                  {slot.result.embedding_preview && slot.result.embedding_preview.length > 0 && (
                    <pre>{`[${slot.result.embedding_preview.join(', ')}, …]`}</pre>
                  )}
                  {!slot.result.image && slot.result.reply && <pre className="mt-reply">{slot.result.reply}</pre>}
                </div>
              )}

              {!slot.running && slot.result?.ok && !nonChat && (
                <>
                  <div className="mt-slot-meta">
                    {slot.result.upstream_model && (
                      <span>{t('上游模型')}：{slot.result.upstream_model}</span>
                    )}
                    {slot.result.protocol && slot.result.protocol !== 'chat_completions' && (
                      <span>{t('协议')}：{slot.result.protocol}</span>
                    )}
                    <span>
                      tokens: {slot.result.prompt_tokens ?? 0} + {slot.result.completion_tokens ?? 0} ={' '}
                      {slot.result.total_tokens ?? 0}
                    </span>
                  </div>
                  {slot.result.reasoning && (
                    <details className="mt-reasoning">
                      <summary>{t('思考过程')}（{slot.result.reasoning.length} {t('字')}）</summary>
                      <pre>{slot.result.reasoning}</pre>
                    </details>
                  )}
                  <div className="mt-reply">
                    <button
                      type="button"
                      className="mt-copy"
                      title={t('复制回复')}
                      onClick={() => copyText(slot.result?.reply ?? '')}
                    >
                      <Copy size={11} />
                    </button>
                    <pre>{slot.result.reply || t('（空回复）')}</pre>
                  </div>
                </>
              )}
            </div>
          ))}
        </div>
        <div className="mt-results-foot">
          <span className="mt-summary" role="status">
            {running
              ? t('正在测 {{n}} 个来源，已完成 {{d}}。', { n: task.slots.length, d: doneCount })
              : task.aborted
                ? t('已中止')
                : failCount > 0
                  ? t('{{ok}} 成功 · {{fail}} 失败', { ok: okCount, fail: failCount })
                  : t('全部成功')}
          </span>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            {running && (
              <>
                <button
                  type="button"
                  className="btn btn-outline btn-sm"
                  onClick={() => minimizeModelTestTask(task.id)}
                  title={t('转入后台继续运行，可在顶栏恢复')}
                >
                  <Minimize2 size={12} /> {t('最小化')}
                </button>
                <button
                  type="button"
                  className="btn btn-danger btn-sm"
                  onClick={() => requestAbortModelTestTask(task.id)}
                  title={t('取消尚未返回的请求（已完成结论保留）')}
                >
                  {t('中止测试')}
                </button>
              </>
            )}
            {!running && (
              <>
                <button type="button" className="btn btn-outline btn-sm" onClick={() => removeModelTestTask(task.id)}>
                  {t('关闭')}
                </button>
                <button type="button" className="btn btn-primary btn-sm" onClick={() => retestSingleModelTask(task.id)}>
                  {t('再测一次')}
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
