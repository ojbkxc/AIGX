import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api';
import { useToast } from './Toast';
import Button from './ui/Button';
import Switch from './ui/Switch';
import Modal from './ui/Modal';
import ConfirmDialog, { type ConfirmState } from './ConfirmDialog';
import {
  ConnectivityBatchRow,
  FingerprintBatchRow,
  blockReasonLabel,
  verdictLabel,
} from './ModelsBatchTestRow';
import type { ManagedModel } from '../types';
import type {
  FingerprintBankStatus,
  FingerprintProbeOutput,
  FingerprintVerdict,
} from '../types/model-fingerprint';
import {
  CONN_CONCURRENCY_OPTIONS,
  DEFAULT_CONN_CONCURRENCY,
  DEFAULT_FP_CONCURRENCY,
  DEFAULT_FP_ROUNDS,
  DEFAULT_PROMPT,
  DEFAULT_TIMEOUT_SECS,
  FP_CONCURRENCY_OPTIONS,
  FP_ROUND_OPTIONS,
  MAX_TIMEOUT_SECS,
  MIN_TIMEOUT_SECS,
  batchTestReasoningFor,
  computeConnStats,
  computeFpStats,
  connectivityBlockReason,
  enabledAliases,
  failedDisableTargets,
  failedTestTargets,
  fingerprintBlockReason,
  isNonChatModel,
  modelAliases,
  modelRowKey,
  parseTimeoutSecs,
  resetAbortedConnMap,
  resetAbortedFpMap,
  type BatchTestMode,
  type ConnItemState,
  type FpItemState,
} from '../lib/modelBatchTest';

interface Props {
  mode: BatchTestMode;
  /** 全部已选模型（含当前筛选隐藏的） */
  models: ManagedModel[];
  /** 当前筛选隐藏、但仍在已选集合里的模型（明确警告并列出） */
  hiddenModels: ManagedModel[];
  onClose: () => void;
  /** 禁用失败模型后回读最新视图 */
  onRefresh?: () => void | Promise<void>;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function errorStatus(err: unknown): number | undefined {
  const status = (err as { status?: unknown })?.status;
  return typeof status === 'number' ? status : undefined;
}

function isAbortError(err: unknown): boolean {
  return (err instanceof DOMException && err.name === 'AbortError')
    || (err instanceof Error && err.name === 'AbortError');
}

export default function ModelsBatchTestDialog({
  mode,
  models,
  hiddenModels,
  onClose,
  onRefresh,
}: Props): JSX.Element {
  const { t } = useTranslation();
  const addToast = useToast();
  const isConn = mode === 'connectivity';
  const hiddenKeys = useMemo(() => new Set(hiddenModels.map(modelRowKey)), [hiddenModels]);

  const [concurrency, setConcurrency] = useState(isConn ? DEFAULT_CONN_CONCURRENCY : DEFAULT_FP_CONCURRENCY);
  const [timeoutInput, setTimeoutInput] = useState(String(DEFAULT_TIMEOUT_SECS));
  const [stream, setStream] = useState(true);
  const [fpRounds, setFpRounds] = useState(String(DEFAULT_FP_ROUNDS));
  const [skipNonChat, setSkipNonChat] = useState(true);

  const [running, setRunning] = useState(false);
  const [disabling, setDisabling] = useState(false);
  const [connMap, setConnMap] = useState<Record<string, ConnItemState>>({});
  const [fpMap, setFpMap] = useState<Record<string, FpItemState>>({});
  const [bankStatus, setBankStatus] = useState<FingerprintBankStatus | null>(null);
  const [bankBusy, setBankBusy] = useState(false);
  const [bankError, setBankError] = useState('');
  const [fpUnavailable, setFpUnavailable] = useState('');
  const [disableReport, setDisableReport] = useState('');
  const [confirmState, setConfirmState] = useState<ConfirmState | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const runSeqRef = useRef(0);
  const activeCountRef = useRef(0);

  const tr = useCallback(
    (key: string, options?: Record<string, unknown>): string => String(t(key, options)),
    [t],
  );

  // 指纹模式打开时查询参考库状态；未就绪自动尝试刷新一次，接口未接入/不可用明确提示。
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

  // 卸载时中止在途请求（不触发 toast / setState）
  useEffect(() => () => {
    runSeqRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    activeCountRef.current = 0;
  }, []);

  const abortAll = useCallback((quiet = false) => {
    runSeqRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    const inFlight = activeCountRef.current;
    activeCountRef.current = 0;
    setConnMap((prev) => resetAbortedConnMap(prev));
    setFpMap((prev) => resetAbortedFpMap(prev));
    setRunning(false);
    if (!quiet && inFlight > 0) addToast(tr('已中止在途测试（{{n}} 个请求）', { n: inFlight }));
  }, [addToast, tr]);

  const handleClose = (): void => {
    if (disabling) return;
    abortAll(true);
    onClose();
  };

  const refreshBank = async (): Promise<void> => {
    if (bankBusy || running) return;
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
  };

  const validateTimeout = (): number | null => {
    const secs = parseTimeoutSecs(timeoutInput);
    if (secs === null) {
      addToast(
        tr('超时时间需填写 {{min}}～{{max}} 之间的整数（秒）', { min: MIN_TIMEOUT_SECS, max: MAX_TIMEOUT_SECS }),
        'error',
      );
    }
    return secs;
  };

  async function runConnectivity(targets: ManagedModel[]): Promise<void> {
    if (!targets.length || running) return;
    const timeoutSecs = validateTimeout();
    if (timeoutSecs === null) return;

    const conc = Math.max(1, Math.min(5, Number(concurrency) || Number(DEFAULT_CONN_CONCURRENCY)));
    const runId = runSeqRef.current + 1;
    runSeqRef.current = runId;
    const ac = new AbortController();
    abortRef.current = ac;
    setRunning(true);
    setDisableReport('');

    const runnable: ManagedModel[] = [];
    let preSkipped = 0;
    const initialStates: Record<string, ConnItemState> = {};
    for (const model of targets) {
      const key = modelRowKey(model);
      const reason = connectivityBlockReason(model);
      if (reason) {
        initialStates[key] = { status: 'skipped', detail: blockReasonLabel(reason, tr) };
        preSkipped += 1;
      } else {
        initialStates[key] = { status: 'queued' };
        runnable.push(model);
      }
    }
    setConnMap((prev) => ({ ...prev, ...initialStates }));

    if (!runnable.length) {
      abortRef.current = null;
      setRunning(false);
      addToast(tr('所选模型均已跳过（{{n}} 个不可测，请查看每行说明）', { n: preSkipped }), 'error');
      return;
    }

    const queue = [...runnable];
    let okCount = 0;
    let failCount = 0;
    const isStale = (): boolean => ac.signal.aborted || runSeqRef.current !== runId;

    const worker = async (): Promise<void> => {
      while (queue.length && !isStale()) {
        const model = queue.shift();
        if (!model) break;
        const key = modelRowKey(model);
        setConnMap((prev) => ({ ...prev, [key]: { status: 'running' } }));
        activeCountRef.current += 1;
        try {
          const nonChat = isNonChatModel(model);
          const res = await api.testModel(
            {
              provider: model.provider,
              model: model.id,
              prompt: nonChat ? undefined : DEFAULT_PROMPT,
              reasoning_effort: nonChat ? undefined : (batchTestReasoningFor(model) || undefined),
              stream: nonChat ? false : stream,
              protocol: 'chat_completions',
              timeout_secs: timeoutSecs,
            },
            ac.signal,
          );
          if (isStale()) break;
          const data = res?.data;
          const ok = Boolean(data && data.ok === true && !data.error);
          if (ok) {
            okCount += 1;
            const ttftMs = typeof data?.ttfb_ms === 'number' ? Math.round(data.ttfb_ms) : null;
            const totalMs = typeof data?.duration_ms === 'number' ? Math.round(data.duration_ms) : null;
            const detail = `HTTP 200${ttftMs ? ` · TTFT ${ttftMs}ms` : ''}${totalMs ? ` · ${totalMs}ms` : ''}`;
            setConnMap((prev) => ({
              ...prev,
              [key]: { status: 'ok', ttftMs, totalMs, httpStatus: 200, detail },
            }));
          } else {
            failCount += 1;
            const status = Number(data?.status) || 0;
            const detail = String(data?.error || (status ? `HTTP ${status}` : tr('本机网关未返回有效响应')));
            setConnMap((prev) => ({
              ...prev,
              [key]: { status: 'fail', httpStatus: status || null, detail },
            }));
          }
        } catch (err) {
          if (isStale() || isAbortError(err)) break;
          failCount += 1;
          setConnMap((prev) => ({
            ...prev,
            [key]: { status: 'fail', detail: errorMessage(err) },
          }));
        } finally {
          activeCountRef.current = Math.max(0, activeCountRef.current - 1);
        }
      }
    };

    await Promise.all(Array.from({ length: Math.min(conc, runnable.length) }, () => worker()));
    if (runSeqRef.current !== runId) return;
    abortRef.current = null;
    setRunning(false);
    if (!ac.signal.aborted) {
      addToast(
        tr('批量测试完成：通过 {{ok}} 个，失败 {{fail}} 个', { ok: okCount, fail: failCount }),
        failCount ? 'error' : 'success',
      );
    }
  }

  async function runFingerprint(targets: ManagedModel[]): Promise<void> {
    if (!targets.length || running) return;
    if (fpUnavailable) {
      addToast(fpUnavailable, 'error');
      return;
    }
    if (bankBusy || !bankStatus?.ready) {
      addToast(bankError || tr('指纹参考库尚未就绪'), 'error');
      return;
    }
    const timeoutSecs = validateTimeout();
    if (timeoutSecs === null) return;

    const rounds = Math.max(1, Math.min(3, Number(fpRounds) || Number(DEFAULT_FP_ROUNDS)));
    const conc = Math.max(1, Math.min(3, Number(concurrency) || Number(DEFAULT_FP_CONCURRENCY)));
    const runId = runSeqRef.current + 1;
    runSeqRef.current = runId;
    const ac = new AbortController();
    abortRef.current = ac;
    setRunning(true);
    setDisableReport('');

    const runnable: ManagedModel[] = [];
    const initialStates: Record<string, FpItemState> = {};
    for (const model of targets) {
      const key = modelRowKey(model);
      if (skipNonChat && isNonChatModel(model)) {
        initialStates[key] = { status: 'skipped', skipReason: tr('非对话模型不支持指纹检测，已自动跳过') };
        continue;
      }
      const reason = fingerprintBlockReason(model);
      if (reason) {
        initialStates[key] = { status: 'skipped', skipReason: blockReasonLabel(reason, tr) };
        continue;
      }
      initialStates[key] = { status: 'queued', round: 0, totalRounds: rounds };
      runnable.push(model);
    }
    setFpMap((prev) => ({ ...prev, ...initialStates }));

    if (!runnable.length) {
      abortRef.current = null;
      setRunning(false);
      return;
    }

    const queue = [...runnable];
    const isStale = (): boolean => ac.signal.aborted || runSeqRef.current !== runId;

    const worker = async (): Promise<void> => {
      while (queue.length && !isStale()) {
        const model = queue.shift();
        if (!model) break;
        const key = modelRowKey(model);
        try {
          const chRes = await api.generateFingerprintChallenges({ count: rounds }, ac.signal);
          if (isStale()) break;
          const challenges = chRes?.challenges ?? [];
          if (!challenges.length) throw new Error(tr('未能生成指纹探针题目'));

          const outputs: FingerprintProbeOutput[] = [];
          let succeededCount = 0;
          let firstErr = '';
          let shortCircuit = false;

          for (let i = 0; i < challenges.length; i += 1) {
            if (isStale()) break;
            const challenge = challenges[i];
            setFpMap((prev) => ({
              ...prev,
              [key]: { status: 'running', round: i + 1, totalRounds: challenges.length },
            }));
            activeCountRef.current += 1;
            try {
              const res = await api.testModel(
                {
                  provider: model.provider,
                  model: model.id,
                  prompt: challenge.prompt,
                  stream,
                  protocol: 'chat_completions',
                  timeout_secs: timeoutSecs,
                },
                ac.signal,
              );
              const data = res?.data;
              const status = Number(data?.status) || 0;
              const ok = Boolean(data && data.ok === true && !data.error);
              const text = ok ? String(data?.reply || '') : '';
              if (ok && text.trim().length > 0) {
                succeededCount += 1;
              } else if (!firstErr) {
                firstErr = String(data?.error || tr('上游返回 HTTP {{status}}', { status }));
              }
              outputs.push({ text, expected_count: challenge.expected_count });
              if (!ok && i === 0 && (status === 429 || status === 401 || status === 403 || status === 404)) {
                shortCircuit = true;
                break;
              }
            } catch (err) {
              if (isStale() || isAbortError(err)) break;
              if (!firstErr) firstErr = errorMessage(err);
              outputs.push({ text: '', expected_count: challenge.expected_count });
            } finally {
              activeCountRef.current = Math.max(0, activeCountRef.current - 1);
            }
          }

          if (isStale()) break;
          if (shortCircuit || succeededCount === 0) {
            throw new Error(firstErr || tr('所有探针轮次均未返回有效正文'));
          }

          const analyzeRes = await api.analyzeFingerprint(
            { outputs, reference_model: null },
            ac.signal,
          );
          if (isStale()) break;
          if (analyzeRes?.status) setBankStatus(analyzeRes.status);
          const analysis = analyzeRes?.analysis;
          if (!analysis) throw new Error(tr('本地指纹分析返回为空'));

          const candidates = (analysis.results ?? []).slice(0, 3).map((c) => ({
            model: c.display_name || c.model,
            share: Math.round((c.relative_share ?? 0) * 100),
          }));
          const topModel = analysis.prediction_name || analysis.prediction || '';
          setFpMap((prev) => ({
            ...prev,
            [key]: {
              status: 'done',
              round: outputs.length,
              totalRounds: challenges.length,
              verdict: analysis.verdict as FingerprintVerdict,
              topModel,
              probability: analysis.probability ?? null,
              summary: analysis.summary || '',
              candidates,
            },
          }));
        } catch (err) {
          if (isStale() || isAbortError(err)) break;
          setFpMap((prev) => ({
            ...prev,
            [key]: { status: 'fail', verdict: 'error', summary: errorMessage(err) },
          }));
        }
      }
    };

    await Promise.all(Array.from({ length: Math.min(conc, runnable.length) }, () => worker()));
    if (runSeqRef.current !== runId) return;
    abortRef.current = null;
    setRunning(false);
    if (!ac.signal.aborted) addToast(tr('批量指纹检测完成'));
  }

  const connStats = useMemo(() => computeConnStats(models, connMap), [models, connMap]);
  const fpStats = useMemo(() => computeFpStats(models, fpMap), [models, fpMap]);
  const progressPct = isConn ? connStats.pct : fpStats.pct;
  const finishedCount = isConn ? connStats.finished : fpStats.finished;
  const failCount = isConn ? connStats.fail : fpStats.fail;
  const disableableFailed = useMemo(
    () => failedDisableTargets(models, mode, connMap, fpMap),
    [models, mode, connMap, fpMap],
  );
  const retryTargets = useMemo(
    () => failedTestTargets(models, mode, connMap, fpMap),
    [models, mode, connMap, fpMap],
  );

  async function performDisableFailed(): Promise<void> {
    if (disabling || !disableableFailed.length) return;
    setDisabling(true);
    setDisableReport('');
    let ok = 0;
    let failed = 0;
    let firstError = '';
    try {
      for (const model of disableableFailed) {
        try {
          await api.setModelEnabled(model.provider, model.id, false);
          for (const alias of enabledAliases(model)) {
            await api.setModelAliasState(alias, false);
          }
          ok += 1;
        } catch (err) {
          failed += 1;
          if (!firstError) firstError = errorMessage(err);
        }
      }
      try {
        await onRefresh?.();
      } catch (err) {
        if (!firstError) firstError = errorMessage(err);
      }
      if (failed === 0) {
        const msg = tr('已禁用 {{n}} 个失败模型', { n: ok });
        setDisableReport(msg);
        addToast(msg);
      } else {
        const msg = tr('禁用失败模型完成：成功 {{ok}} 个，失败 {{failed}} 个（{{error}}）', {
          ok,
          failed,
          error: firstError,
        });
        setDisableReport(msg);
        addToast(msg, 'error');
      }
    } finally {
      setDisabling(false);
    }
  }

  function requestDisableFailed(): void {
    if (running || disabling || !disableableFailed.length) return;
    setConfirmState({
      title: tr('禁用失败模型'),
      confirmText: tr('确认禁用'),
      danger: true,
      message: (
        <div className="mm-bt-confirm" data-testid="batch-disable-confirm">
          <p>
            {tr('将关闭以下 {{n}} 个失败模型的默认绑定与已启用客户别名，客户将不能再调用：', {
              n: disableableFailed.length,
            })}
          </p>
          <ul>
            {disableableFailed.map((m) => {
              const key = modelRowKey(m);
              const toClose = modelAliases(m).filter((a) => a.enabled).map((a) => a.alias);
              return (
                <li key={key} data-testid={`batch-disable-target-${key}`}>
                  <div className="mm-bt-confirm-line">
                    <span className="mm-bt-label">{t('上游模型')}</span>
                    <code>{m.id}</code>
                    <span className="mm-bt-prov">{m.provider_label || m.provider}</span>
                  </div>
                  <div className="mm-bt-confirm-line">
                    <span className="mm-bt-label">{t('客户别名')}</span>
                    {toClose.length > 0 ? (
                      toClose.map((alias) => <code key={alias} className="mm-bt-alias">{alias}</code>)
                    ) : (
                      <span className="mm-bt-muted">{t('无（仅默认绑定）')}</span>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      ),
      onConfirm: async () => {
        await performDisableFailed();
      },
    });
  }

  const fpStartBlocked = mode === 'fingerprint' && (Boolean(fpUnavailable) || bankBusy || !bankStatus?.ready);
  const title = isConn ? t('批量模型测试（连通性）') : t('批量模型指纹检测');
  const startLabel = finishedCount > 0
    ? (isConn ? t('重新全部测试') : t('重新全部检测'))
    : (isConn ? t('开始批量测试') : t('开始批量指纹检测'));

  const footer = (
    <div className="mm-bt-footer">
      {running ? (
        <Button variant="danger" size="sm" data-testid="batch-abort" onClick={() => abortAll(false)}>
          {isConn ? t('中止测试') : t('中止检测')}
        </Button>
      ) : (
        <>
          {disableableFailed.length > 0 && (
            <Button
              variant="danger"
              size="sm"
              data-testid="batch-disable-failed"
              disabled={disabling}
              onClick={requestDisableFailed}
            >
              {disabling ? t('禁用中…') : t('禁用失败模型（{{n}}）', { n: disableableFailed.length })}
            </Button>
          )}
          {failCount > 0 && (
            <Button
              variant="outline"
              size="sm"
              data-testid="batch-retry-failed"
              disabled={disabling}
              onClick={() => {
                if (isConn) void runConnectivity(retryTargets);
                else void runFingerprint(retryTargets);
              }}
            >
              {t('仅重试失败（{{n}}）', { n: failCount })}
            </Button>
          )}
          <Button
            variant="primary"
            size="sm"
            data-testid="batch-run"
            disabled={disabling || !models.length || fpStartBlocked}
            onClick={() => {
              if (isConn) void runConnectivity(models);
              else void runFingerprint(models);
            }}
          >
            {startLabel}
          </Button>
        </>
      )}
      <Button variant="ghost" size="sm" data-testid="batch-close" disabled={disabling} onClick={handleClose}>
        {running ? t('关闭并中止') : t('关闭')}
      </Button>
    </div>
  );

  return (
    <>
      <Modal
        open
        onClose={handleClose}
        closeOnOverlayClick={!disabling}
        disabledClose={disabling}
        size="xl"
        title={title}
        footer={footer}
      >
        <div className="mm-bt" data-testid="batch-test-dialog">
          <p className="mm-dialog-note">
            {isConn
              ? t('对已选 {{n}} 个模型按并发队列发起真实转发链路探测，结果实时显示在下方。', { n: models.length })
              : t('对已选 {{n}} 个模型发起跨语言随机探针并在本地比对参考指纹库，识别模型漂移与实际底层模型。', { n: models.length })}
          </p>

          {hiddenModels.length > 0 && (
            <div className="mm-bt-warning" role="status" data-testid="batch-hidden-warning">
              <span>{t('当前筛选隐藏了 {{n}} 个已选模型，仍会纳入本次操作：', { n: hiddenModels.length })}</span>
              {hiddenModels.map((m) => (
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
                    onClick={() => void refreshBank()}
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
                  {fpStats.fail > 0 && (
                    <span className="mm-bt-badge err">{t('失败 {{n}}', { n: fpStats.fail })}</span>
                  )}
                  {finishedCount === 0 && (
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

          {disableReport && (
            <div className="mm-bt-report" role="status" data-testid="batch-disable-report">
              {disableReport}
            </div>
          )}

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
      <ConfirmDialog state={confirmState} onClose={() => setConfirmState(null)} />
    </>
  );
}

export { verdictLabel };
