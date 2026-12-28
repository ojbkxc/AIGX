import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api';
import { useToast } from './Toast';
import Button from './ui/Button';
import Switch from './ui/Switch';
import Modal from './ui/Modal';
import {
  ConnectivityBatchRow,
  FingerprintBatchRow,
  blockReasonLabel,
  verdictLabel,
} from './ModelsBatchTestRow';
import {
  CONN_CONCURRENCY_OPTIONS,
  DEFAULT_TIMEOUT_SECS,
  FP_CONCURRENCY_OPTIONS,
  FP_ROUND_OPTIONS,
  MAX_TIMEOUT_SECS,
  MIN_TIMEOUT_SECS,
  computeConnStats,
  computeFpStats,
  connectivityBlockReason,
  failedTestTargets,
  fingerprintBlockReason,
  isNonChatModel,
  modelRowKey,
  parseTimeoutSecs,
  type BatchTestMode,
} from '../lib/modelBatchTest';
import type { FingerprintBankStatus } from '../types/model-fingerprint';
import {
  focusModelTestTask,
  minimizeModelTestTask,
  requestAbortModelTestTask,
  useModelTestTasks,
} from '../lib/modelTestTasks';
import { closeModelTestTask, startBatchModelTest } from '../lib/modelTestRunner';

interface Props {
  taskId: string;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function errorStatus(err: unknown): number | undefined {
  const status = (err as { status?: unknown })?.status;
  return typeof status === 'number' ? status : undefined;
}

/**
 * 批量模型测试 / 批量指纹弹窗（v3.7.6 后台任务版）：视图层订阅全局任务 store。
 * - `batch-run` 把参数交给后台 runner，进度/结果写回 store；
 * - 收起 / 运行中关闭 = 最小化（任务后台继续运行，可在顶栏胶囊恢复）；
 * - 显式「中止测试」才会中止在途请求。
 */
export default function ModelsBatchTestDialog({ taskId }: Props): JSX.Element | null {
  const { t } = useTranslation();
  const addToast = useToast();
  const { tasks } = useModelTestTasks();
  const task = useMemo(
    () => tasks.find((item) => item.id === taskId && item.kind === 'batch'),
    [tasks, taskId],
  );

  const mode: BatchTestMode = task?.kind === 'batch' ? task.mode : 'connectivity';
  const isConn = mode === 'connectivity';

  const [concurrency, setConcurrency] = useState(() => task?.kind === 'batch' ? task.concurrency : (isConn ? '3' : '2'));
  const [timeoutInput, setTimeoutInput] = useState(() => task?.kind === 'batch' ? task.timeoutInput : String(DEFAULT_TIMEOUT_SECS));
  const [stream, setStream] = useState(() => task?.kind === 'batch' ? task.stream : true);
  const [fpRounds, setFpRounds] = useState(() => task?.kind === 'batch' ? task.fpRounds : '3');
  const [skipNonChat, setSkipNonChat] = useState(() => task?.kind === 'batch' ? task.skipNonChat : true);

  const minimized = Boolean(task?.minimized);
  const restoreButton = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (minimized) restoreButton.current?.focus(); }, [minimized]);

  const [bankStatus, setBankStatus] = useState<FingerprintBankStatus | null>(null);
  const [bankBusy, setBankBusy] = useState(false);
  const [bankError, setBankError] = useState('');
  const [fpUnavailable, setFpUnavailable] = useState('');

  const tr = useCallback(
    (key: string, options?: Record<string, unknown>): string => String(t(key, options)),
    [t],
  );

  useEffect(() => {
    if (mode !== 'fingerprint') return undefined;
    let alive = true;
    void (async () => {
      setBankBusy(true);
      setBankError('');
      setFpUnavailable('');
      try {
        const res = await api.getFingerprintStatus();
        if (!alive) return;
        if (!res?.status) {
          setBankError(tr('指纹服务返回为空'));
          return;
        }
        setBankStatus(res.status);
        if (!res.status.ready) {
          try {
            const refreshed = await api.refreshFingerprintBank();
            if (!alive) return;
            if (refreshed?.status) setBankStatus(refreshed.status);
            if (refreshed?.message) setBankError(refreshed.message);
          } catch (err) {
            if (alive) setBankError(errorMessage(err));
          }
        }
      } catch (err) {
        if (!alive) return;
        const status = errorStatus(err);
        if (status === 404) setFpUnavailable(tr('后端尚未接入指纹检测接口（404）'));
        else if (status === 503) setFpUnavailable(tr('指纹检测服务当前不可用（503）'));
        else setFpUnavailable(tr('无法读取指纹服务状态：{{error}}', { error: errorMessage(err) }));
      } finally {
        if (alive) setBankBusy(false);
      }
    })();
    return () => { alive = false; };
  }, [mode, tr]);

  if (!task || task.kind !== 'batch') return null;

  const models = task.models;
  const hiddenKeys = new Set(task.hiddenModels.map(modelRowKey));
  const connMap = task.connMap;
  const fpMap = task.fpMap;
  const running = task.running;
  const connStats = computeConnStats(models, connMap);
  const fpStats = computeFpStats(models, fpMap);
  const progressPct = isConn ? connStats.pct : fpStats.pct;
  const finishedCount = isConn ? connStats.finished : fpStats.finished;
  const failCount = isConn ? connStats.fail : fpStats.fail;
  const retryTargets = failedTestTargets(models, mode, connMap, fpMap);

  const fpStartBlocked = mode === 'fingerprint' && (Boolean(fpUnavailable) || bankBusy || !bankStatus?.ready);
  const title = isConn ? t('批量模型测试（连通性）') : t('批量模型指纹检测');
  const startLabel = task.started
    ? (isConn ? t('重新全部测试') : t('重新全部检测'))
    : (isConn ? t('开始批量测试') : t('开始批量指纹检测'));

  const labels = {
    blockReason: (reason: Parameters<typeof blockReasonLabel>[0]) => blockReasonLabel(reason, tr),
    skipNonChat: tr('非对话模型不支持指纹检测，已自动跳过'),
    noChallenges: tr('未能生成指纹探针题目'),
    emptyOutputs: tr('所有探针轮次均未返回有效正文'),
    analysisEmpty: tr('本地指纹分析返回为空'),
    noResponse: tr('本机网关未返回有效响应'),
  };

  const launch = (targets?: Parameters<typeof startBatchModelTest>[0]['targets']): void => {
    if (running) return;
    const secs = parseTimeoutSecs(timeoutInput);
    if (secs === null) {
      addToast(
        tr('超时时间需填写 {{min}}～{{max}} 之间的整数（秒）', { min: MIN_TIMEOUT_SECS, max: MAX_TIMEOUT_SECS }),
        'error',
      );
      return;
    }
    if (mode === 'fingerprint' && fpUnavailable) {
      addToast(fpUnavailable, 'error');
      return;
    }
    if (mode === 'fingerprint' && (bankBusy || !bankStatus?.ready)) {
      addToast(bankError || tr('指纹参考库尚未就绪'), 'error');
      return;
    }
    const result = startBatchModelTest({
      taskId: task.id,
      mode,
      models,
      hiddenModels: task.hiddenModels,
      concurrency,
      timeoutInput,
      stream,
      fpRounds,
      skipNonChat,
      labels,
      targets,
    });
    if (!result.ok) {
      addToast(result.reason || tr('启动批量测试失败'), 'error');
      return;
    }
    if (result.allSkipped) {
      addToast(tr('所选模型均已跳过（请查看每行说明）'), 'error');
    }
  };

  const handleClose = (): void => {
    const outcome = closeModelTestTask(task.id);
    if (outcome === 'minimized') {
      addToast(t('批量测试已转入顶栏后台运行，如需停止请点「中止测试」'));
    }
  };

  const footer = (
    <div className="mm-bt-footer">
      {running ? (
        <Button
          variant="danger"
          size="sm"
          data-testid="batch-abort"
          onClick={() => requestAbortModelTestTask(task.id)}
        >
          {isConn ? t('中止测试') : t('中止检测')}
        </Button>
      ) : (
        <>
          {failCount > 0 && (
            <Button
              variant="outline"
              size="sm"
              data-testid="batch-retry-failed"
              onClick={() => launch(retryTargets)}
            >
              {t('仅重试失败（{{n}}）', { n: failCount })}
            </Button>
          )}
          <Button
            variant="primary"
            size="sm"
            data-testid="batch-run"
            disabled={!models.length || fpStartBlocked}
            onClick={() => launch()}
          >
            {startLabel}
          </Button>
        </>
      )}
      <Button variant="outline" size="sm" data-testid="batch-minimize" onClick={() => minimizeModelTestTask(task.id)}>
        {t('收起')}
      </Button>
      <Button variant="ghost" size="sm" data-testid="batch-close" onClick={handleClose}>
        {running ? t('最小化到后台') : t('关闭')}
      </Button>
    </div>
  );

  return (
    <>
      {minimized && (
        <section className="mm-bt-session" aria-label={title} data-testid="batch-session" style={{ position: 'fixed', right: 16, bottom: 48, zIndex: 950, margin: 0 }}>
          <strong>{title}</strong>
          <span role="status">
            {running ? t('进行中') : (connStats.aborted + fpStats.aborted > 0 ? t('已中止') : finishedCount > 0 ? t('已完成') : t('待测试'))}
            {' · '}{finishedCount}/{models.length}{failCount > 0 && ` · ${t('失败 {{n}}', { n: failCount })}`}
          </span>
          <button type="button" className="btn btn-sm" ref={restoreButton} onClick={() => focusModelTestTask(task.id)}>
            {t('恢复批测窗口')}
          </button>
        </section>
      )}
      <Modal
        open={!minimized}
        onClose={handleClose}
        size="xl"
        title={title}
        footer={footer}
      >
        <div className="mm-bt" data-testid="batch-test-dialog">
          <p className="mm-dialog-note">
            {t('最小化或关闭窗口后任务继续在后台运行；可在顶栏胶囊恢复查看或中止，刷新网页才会断开连接。')}
          </p>
          <p className="mm-dialog-note" data-testid="batch-diagnostic-scope">
            {t('诊断结果不会更改模型或客户别名。如需调整，请回到模型管理，核实后再操作。')}
          </p>
          <p className="mm-dialog-note">
            {isConn
              ? t('对已选 {{n}} 个模型按并发队列发起真实转发链路探测，结果实时显示在下方。', { n: models.length })
              : t('对已选 {{n}} 个模型发起跨语言随机探针并在本地比对参考指纹库，识别模型漂移与实际底层模型。', { n: models.length })}
          </p>

          {task.hiddenModels.length > 0 && (
            <div className="mm-bt-warning" role="status" data-testid="batch-hidden-warning">
              <span>{t('当前筛选隐藏了 {{n}} 个已选模型，仍会纳入本次操作：', { n: task.hiddenModels.length })}</span>
              {task.hiddenModels.map((m) => (
                <code key={modelRowKey(m)}>{m.id}</code>
              ))}
            </div>
          )}

          {!isConn && (
            <div className="mm-bt-bank" data-testid="batch-fp-bank">
              {fpUnavailable ? (
                <div className="mm-bt-unavailable" role="alert" data-testid="batch-fp-unavailable">
                  {fpUnavailable}
                </div>
              ) : (
                <>
                  <span className={`mm-bt-badge ${bankStatus?.ready ? 'ok' : 'muted'}`} data-testid="batch-fp-bank-state">
                    {bankBusy ? t('正在拉取指纹库…') : bankStatus?.ready ? t('指纹库就绪') : t('指纹库未就绪')}
                  </span>
                  {bankStatus?.ready && (
                    <span className="mm-bt-muted">{t('已加载 {{n}} 个参考模型指纹', { n: bankStatus.model_count })}</span>
                  )}
                  {bankStatus?.built_at && (
                    <span className="mm-bt-muted">{t('构建时间')}：{bankStatus.built_at}</span>
                  )}
                  {bankError && <span className="mm-bt-detail is-fail">{bankError}</span>}
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={bankBusy || running}
                    onClick={() => {
                      void (async () => {
                        setBankBusy(true);
                        setBankError('');
                        try {
                          const res = await api.refreshFingerprintBank();
                          if (res?.status) setBankStatus(res.status);
                          if (res?.message) setBankError(res.message);
                          if (!res?.status) setBankError(tr('指纹服务返回为空'));
                        } catch (err) {
                          setBankError(errorMessage(err));
                        } finally {
                          setBankBusy(false);
                        }
                      })();
                    }}
                  >
                    {t('刷新指纹库')}
                  </Button>
                </>
              )}
            </div>
          )}

          <div className="mm-bt-controls">
            {!isConn && (
              <label className="mm-bt-field">
                <span>{t('探测轮数')}</span>
                <select
                  className="form-input"
                  value={fpRounds}
                  disabled={running}
                  onChange={(e) => setFpRounds(e.target.value)}
                  aria-label={t('探测轮数')}
                >
                  {FP_ROUND_OPTIONS.map((v) => (
                    <option key={v} value={v}>
                      {t('{{n}} 轮探针', { n: v })}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label className="mm-bt-field">
              <span>{t('并发数')}</span>
              <select
                className="form-input"
                value={concurrency}
                disabled={running}
                onChange={(e) => setConcurrency(e.target.value)}
                aria-label={t('并发数')}
              >
                {(isConn ? CONN_CONCURRENCY_OPTIONS : FP_CONCURRENCY_OPTIONS).map((v) => (
                  <option key={v} value={v}>
                    {t('{{n}} 并发', { n: v })}
                  </option>
                ))}
              </select>
            </label>
            <label className="mm-bt-field">
              <span>{isConn ? t('单模型超时（秒）') : t('单轮超时（秒）')}</span>
              <input
                className="form-input"
                type="number"
                min={MIN_TIMEOUT_SECS}
                max={MAX_TIMEOUT_SECS}
                step={1}
                value={timeoutInput}
                disabled={running}
                placeholder={String(DEFAULT_TIMEOUT_SECS)}
                onChange={(e) => setTimeoutInput(e.target.value)}
                aria-label={isConn ? t('单模型超时（秒）') : t('单轮超时（秒）')}
              />
            </label>
            <div className="mm-bt-field">
              <span>{t('流式响应')}</span>
              <div className="mm-bt-switch-row">
                <Switch checked={stream} onChange={setStream} disabled={running} ariaLabel={t('流式响应')} />
                <span className="mm-bt-muted">
                  {stream ? (isConn ? t('开启（测 TTFT）') : t('开启（推荐）')) : t('关闭')}
                </span>
              </div>
            </div>
            {!isConn && (
              <div className="mm-bt-field">
                <span>{t('非对话模型')}</span>
                <div className="mm-bt-switch-row">
                  <Switch
                    checked={skipNonChat}
                    onChange={setSkipNonChat}
                    disabled={running}
                    ariaLabel={t('非对话模型自动跳过')}
                  />
                  <span className="mm-bt-muted">{t('自动跳过')}</span>
                </div>
              </div>
            )}
          </div>

          <div className="mm-bt-progress-wrap">
            <div className="mm-bt-stats" data-testid="batch-stats">
              {isConn ? (
                <>
                  <span className="mm-bt-badge muted">{t('总计 {{n}}', { n: models.length })}</span>
                  <span className="mm-bt-badge ok">{t('通过 {{n}}', { n: connStats.ok })}</span>
                  <span className="mm-bt-badge err">{t('失败 {{n}}', { n: connStats.fail })}</span>
                  {connStats.skipped > 0 && (
                    <span className="mm-bt-badge muted">{t('已跳过 {{n}}', { n: connStats.skipped })}</span>
                  )}
                  {connStats.aborted > 0 && (
                    <span className="mm-bt-badge muted">{t('已中止 {{n}}', { n: connStats.aborted })}</span>
                  )}
                  {connStats.active > 0 && (
                    <span className="mm-bt-badge info">{t('测试中 {{n}}', { n: connStats.active })}</span>
                  )}
                  {connStats.queued > 0 && (
                    <span className="mm-bt-badge muted">{t('排队 {{n}}', { n: connStats.queued })}</span>
                  )}
                </>
              ) : (
                <>
                  {fpStats.match > 0 && (
                    <span className="mm-bt-badge ok">{t('一致 {{n}}', { n: fpStats.match })}</span>
                  )}
                  {fpStats.mismatch > 0 && (
                    <span className="mm-bt-badge err">{t('疑似替换 {{n}}', { n: fpStats.mismatch })}</span>
                  )}
                  {fpStats.drift > 0 && (
                    <span className="mm-bt-badge warn">{t('漂移 {{n}}', { n: fpStats.drift })}</span>
                  )}
                  {fpStats.blind > 0 && (
                    <span className="mm-bt-badge info">{t('盲测完成 {{n}}', { n: fpStats.blind })}</span>
                  )}
                  {fpStats.notModel > 0 && (
                    <span className="mm-bt-badge warn">{t('疑似非模型 {{n}}', { n: fpStats.notModel })}</span>
                  )}
                  {fpStats.unscorable > 0 && (
                    <span className="mm-bt-badge muted">{t('暂不可评分 {{n}}', { n: fpStats.unscorable })}</span>
                  )}
                  {fpStats.skipped > 0 && (
                    <span className="mm-bt-badge muted">{t('已跳过 {{n}}', { n: fpStats.skipped })}</span>
                  )}
                  {fpStats.aborted > 0 && (
                    <span className="mm-bt-badge muted">{t('已中止 {{n}}', { n: fpStats.aborted })}</span>
                  )}
                  {fpStats.fail > 0 && (
                    <span className="mm-bt-badge err">{t('失败 {{n}}', { n: fpStats.fail })}</span>
                  )}
                  {finishedCount === 0 && fpStats.aborted === 0 && (
                    <span className="mm-bt-badge muted">{t('待检测 {{n}}', { n: models.length })}</span>
                  )}
                </>
              )}
            </div>
            <span className="mm-bt-progress-text" data-testid="batch-progress">
              {finishedCount}/{models.length} ({progressPct}%)
            </span>
            <div className="mm-bt-progress">
              <div className="mm-bt-progress-bar" style={{ width: `${progressPct}%` }} />
            </div>
          </div>

          <div className="mm-bt-list" data-testid="batch-list">
            {models.length === 0 ? (
              <div className="mm-bt-empty">{t('没有已选模型')}</div>
            ) : models.map((model) => {
              const key = modelRowKey(model);
              const hidden = hiddenKeys.has(key);
              if (isConn) {
                const reason = connectivityBlockReason(model);
                return (
                  <ConnectivityBatchRow
                    key={key}
                    model={model}
                    state={connMap[key]}
                    preflightHint={blockReasonLabel(reason, tr)}
                    hidden={hidden}
                  />
                );
              }
              const fpReason = skipNonChat && isNonChatModel(model) ? '' : blockReasonLabel(fingerprintBlockReason(model), tr);
              return (
                <FingerprintBatchRow
                  key={key}
                  model={model}
                  state={fpMap[key]}
                  preflightHint={fpReason}
                  hidden={hidden}
                />
              );
            })}
          </div>

          {!isConn && !fpUnavailable && fpStartBlocked && !bankBusy && (
            <div className="mm-bt-unavailable" data-testid="batch-fp-not-ready">
              {bankError || t('指纹参考库尚未就绪，请先刷新指纹库后再开始检测。')}
            </div>
          )}
        </div>
      </Modal>
    </>
  );
}

export { verdictLabel };
