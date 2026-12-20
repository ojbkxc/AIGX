/**
 * 单模型行为指纹检测 / 固化记录详情弹窗（对齐 Agent2API model-test-dialog 的
 * 「指纹检测」模式 + model-fingerprint-result.tsx）。
 *
 * 口径：
 *   · 探针真实链路：`POST /api/models/fingerprint/challenges` 生成跨语言随机整数探针 →
 *     逐轮 `POST /api/models/test` 走真实转发链路采样 → `POST /api/models/fingerprint/analyze`
 *     在本地比对参考指纹库；绝不在前端伪造结论或跳过失败轮次；
 *   · 固化记录走 `POST /api/models/fingerprint/records`（失败/不可评分结论不固化），
 *     删除走 `POST /api/models/fingerprint/records/delete`；
 *   · 参考库未就绪 / 接口未接入（404）/ 服务不可用（503）/ 上游错误 / 中止均显式展示，
 *     不把失败读成成功。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertCircle, CheckCircle2, Fingerprint, Loader2, RefreshCw } from 'lucide-react';
import { api } from '../api';
import { useToast } from './Toast';
import Button from './ui/Button';
import Modal from './ui/Modal';
import { blockReasonLabel, verdictLabel } from './ModelsBatchTestRow';
import type { ManagedModel } from '../types';
import type {
  FingerprintAnalysis,
  FingerprintBankStatus,
  FingerprintChallenge,
  FingerprintVerdict,
} from '../types/model-fingerprint';
import {
  DEFAULT_FP_ROUNDS,
  DEFAULT_TIMEOUT_SECS,
  FP_ROUND_OPTIONS,
  MAX_TIMEOUT_SECS,
  MIN_TIMEOUT_SECS,
  fingerprintBlockReason,
  isNonChatModel,
  parseTimeoutSecs,
  type BlockReason,
} from '../lib/modelBatchTest';
import {
  MAX_FINGERPRINT_ATTEMPTS,
  buildFingerprintRecord,
  candidateBarPct,
  candidateScoreText,
  displayFingerprintCandidates,
  fingerprintRefreshFailure,
  fingerprintVerdictTone,
  formatFingerprintMs,
  formatFingerprintTime,
  invalidOutputCount,
  isFingerprintStaleRecord,
  isPersistableFingerprintVerdict,
  isReferenceCandidate,
} from '../lib/modelFingerprint';
import {
  applyFingerprintStatus,
  persistFingerprintRecord,
  removeFingerprintRecord,
  useFingerprintRecord,
  useFingerprintStoreState,
} from '../lib/modelFingerprintStore';

const REF_UNSET = '__unset__';

export interface FingerprintRoundRecord {
  round: number;
  challenge: FingerprintChallenge;
  text: string;
  ok: boolean;
  status: number;
  durationMs: number;
  ttfbMs: number | null;
  tokens: number;
  error?: string;
}

interface Props {
  target: ManagedModel;
  onClose: () => void;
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

export default function ModelFingerprintDialog({ target, onClose }: Props): JSX.Element {
  const { t } = useTranslation();
  const addToast = useToast();
  const tr = useCallback(
    (key: string, options?: Record<string, unknown>): string => String(t(key, options)),
    [t],
  );

  const record = useFingerprintRecord(target.provider, target.id);
  const storeState = useFingerprintStoreState();
  const bankBuiltAt = storeState.bankBuiltAt;

  const nonChat = isNonChatModel(target);
  const blockReason = nonChat ? 'non_chat' : fingerprintBlockReason(target);
  const blockText = nonChat
    ? String(t('非对话模型暂不支持行为指纹检测'))
    : blockReason
      ? blockReasonLabel(blockReason as BlockReason, tr)
      : '';

  const [roundsChoice, setRoundsChoice] = useState(String(DEFAULT_FP_ROUNDS));
  const [refModel, setRefModel] = useState(REF_UNSET);
  const [timeoutInput, setTimeoutInput] = useState(String(DEFAULT_TIMEOUT_SECS));

  const [bank, setBank] = useState<FingerprintBankStatus | null>(null);
  const [bankBusy, setBankBusy] = useState(false);
  const [bankLoading, setBankLoading] = useState(true);
  const [bankError, setBankError] = useState('');
  const [unavailable, setUnavailable] = useState('');

  const [running, setRunning] = useState(false);
  const [phase, setPhase] = useState('');
  const [roundNo, setRoundNo] = useState(0);
  const [totalRounds, setTotalRounds] = useState(0);
  const [rounds, setRounds] = useState<FingerprintRoundRecord[]>([]);
  const [analysis, setAnalysis] = useState<FingerprintAnalysis | null>(null);
  const [runError, setRunError] = useState<{ message: string; status?: number } | null>(null);
  const [aborted, setAborted] = useState(false);
  const [roundsOpen, setRoundsOpen] = useState(true);

  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [recordError, setRecordError] = useState('');

  const abortRef = useRef<AbortController | null>(null);
  const runSeqRef = useRef(0);

  // 参考库状态：未就绪时自动尝试刷新一次（与批量指纹弹窗同口径），接口未接入/不可用显式提示。
  useEffect(() => {
    let alive = true;
    void (async () => {
      setBankLoading(true);
      setBankBusy(true);
      setBankError('');
      setUnavailable('');
      try {
        const res = await api.getFingerprintStatus();
        if (!alive) return;
        if (!res?.status) {
          setBankError(String(t('指纹服务返回为空')));
          return;
        }
        setBank(res.status);
        applyFingerprintStatus(res.status);
        if (!res.status.ready) {
          try {
            const refreshed = await api.refreshFingerprintBank();
            if (!alive) return;
            if (refreshed?.status) {
              setBank(refreshed.status);
              applyFingerprintStatus(refreshed.status);
            }
            const failure = fingerprintRefreshFailure(refreshed);
            if (failure) setBankError(failure);
            else if (!refreshed?.status) setBankError(String(t('指纹服务返回为空')));
          } catch (err) {
            if (alive) setBankError(errorMessage(err));
          }
        }
      } catch (err) {
        if (!alive) return;
        const status = errorStatus(err);
        if (status === 404) {
          setUnavailable(String(t('后端尚未接入指纹检测接口（404）')));
        } else if (status === 503) {
          setUnavailable(String(t('指纹检测服务当前不可用（503）')));
        } else {
          setUnavailable(String(t('无法读取指纹服务状态：{{error}}', { error: errorMessage(err) })));
        }
      } finally {
        if (alive) {
          setBankBusy(false);
          setBankLoading(false);
        }
      }
    })();
    return () => { alive = false; };
  }, [target.provider, target.id, t]);

  // 卸载时中止在途请求，避免向已卸载组件写状态或触发 toast。
  useEffect(() => () => {
    runSeqRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
  }, []);

  const abortRun = (quiet = false): void => {
    runSeqRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    setRunning(false);
    setPhase('');
    if (!quiet) setAborted(true);
  };

  const handleClose = (): void => {
    if (running) abortRun(true);
    onClose();
  };

  const refreshBank = async (): Promise<void> => {
    if (bankBusy || running) return;
    setBankBusy(true);
    setBankError('');
    try {
      const res = await api.refreshFingerprintBank();
      if (res?.status) {
        setBank(res.status);
        applyFingerprintStatus(res.status);
      }
      if (!res?.status) {
        setBankError(String(t('指纹服务返回为空')));
      } else {
        const failure = fingerprintRefreshFailure(res);
        if (failure) setBankError(failure);
      }
    } catch (err) {
      setBankError(errorMessage(err));
    } finally {
      setBankBusy(false);
    }
  };

  const probeOnce = async (
    challenge: FingerprintChallenge,
    round: number,
    timeoutSecs: number,
    signal: AbortSignal,
  ): Promise<FingerprintRoundRecord> => {
    const started = Date.now();
    try {
      const res = await api.testModel(
        {
          provider: target.provider,
          model: target.id,
          prompt: challenge.prompt,
          stream: true,
          protocol: 'chat_completions',
          timeout_secs: timeoutSecs,
        },
        signal,
      );
      const data = res?.data;
      const status = Number(data?.status) || 0;
      const ok = Boolean(data && data.ok === true && !data.error);
      const text = ok ? String(data?.reply || '') : '';
      const tokens = Number(data?.total_tokens)
        || (Number(data?.prompt_tokens) || 0) + (Number(data?.completion_tokens) || 0);
      const durationMs = typeof data?.duration_ms === 'number' && Number.isFinite(data.duration_ms)
        ? Math.round(data.duration_ms)
        : Date.now() - started;
      const ttfbMs = typeof data?.ttfb_ms === 'number' && Number.isFinite(data.ttfb_ms)
        ? Math.round(data.ttfb_ms)
        : null;
      return {
        round,
        challenge,
        text,
        ok,
        status,
        durationMs,
        ttfbMs,
        tokens,
        error: ok
          ? undefined
          : String(data?.error || String(t('上游返回 HTTP {{status}}', { status }))),
      };
    } catch (err) {
      if (isAbortError(err)) throw err;
      return {
        round,
        challenge,
        text: '',
        ok: false,
        status: 0,
        durationMs: Date.now() - started,
        ttfbMs: null,
        tokens: 0,
        error: errorMessage(err),
      };
    }
  };

  const runDisabled = nonChat
    || Boolean(blockReason)
    || Boolean(unavailable)
    || bankLoading
    || bankBusy
    || !bank?.ready;

  async function runFingerprint(): Promise<void> {
    if (running || runDisabled) return;
    const timeoutSecs = parseTimeoutSecs(timeoutInput);
    if (timeoutSecs === null) {
      addToast(
        String(t('超时时间需填写 {{min}}～{{max}} 之间的整数（秒）', {
          min: MIN_TIMEOUT_SECS,
          max: MAX_TIMEOUT_SECS,
        })),
        'error',
      );
      return;
    }
    const roundsNum = Math.max(1, Math.min(3, Number(roundsChoice) || DEFAULT_FP_ROUNDS));
    const referenceModel = refModel === REF_UNSET ? null : refModel;
    const runId = runSeqRef.current + 1;
    runSeqRef.current = runId;
    const ac = new AbortController();
    abortRef.current = ac;
    setRunning(true);
    setAborted(false);
    setRunError(null);
    setAnalysis(null);
    setRounds([]);
    setRecordError('');
    setRoundNo(0);
    setTotalRounds(roundsNum);
    setPhase(String(t('正在准备指纹探针…')));

    const isStale = (): boolean => ac.signal.aborted || runSeqRef.current !== runId;

    try {
      const chRes = await api.generateFingerprintChallenges({ count: roundsNum }, ac.signal);
      if (isStale()) return;
      const challenges = chRes?.challenges ?? [];
      if (!challenges.length) throw new Error(String(t('未能生成指纹探针题目')));

      const collected: FingerprintRoundRecord[] = [];
      let succeeded = 0;
      let firstErr = '';
      let firstStatus: number | undefined;
      let shortCircuit = false;

      for (let i = 0; i < challenges.length; i += 1) {
        if (isStale()) return;
        const challenge = challenges[i];
        setRoundNo(i + 1);
        setPhase(String(t('正在发送探针 {{cur}}/{{total}}（{{lang}} · {{n}} 整数）…', {
          cur: i + 1,
          total: challenges.length,
          lang: challenge.lang || '—',
          n: challenge.expected_count,
        })));
        const recordRound = await probeOnce(challenge, i + 1, timeoutSecs, ac.signal);
        if (isStale()) return;
        collected.push(recordRound);
        setRounds([...collected]);
        if (recordRound.ok && recordRound.text.trim().length > 0) {
          succeeded += 1;
        } else if (!firstErr) {
          firstErr = recordRound.error || String(t('上游返回 HTTP {{status}}', { status: recordRound.status }));
          firstStatus = recordRound.status || undefined;
        }
        if (!recordRound.ok && i === 0
          && (recordRound.status === 429 || recordRound.status === 401 || recordRound.status === 403 || recordRound.status === 404)) {
          shortCircuit = true;
          break;
        }
      }

      if (isStale()) return;
      if (shortCircuit || succeeded === 0) {
        setRunError({
          message: firstErr || String(t('所有探针轮次均未返回有效正文')),
          status: firstStatus,
        });
        setPhase('');
        return;
      }

      setPhase(String(t('探针全部返回，正在本地比对指纹库…')));
      const analyzeRes = await api.analyzeFingerprint(
        {
          outputs: collected.map((r) => ({ text: r.text, expected_count: r.challenge.expected_count })),
          reference_model: referenceModel,
        },
        ac.signal,
      );
      if (isStale()) return;
      if (analyzeRes?.status) {
        setBank(analyzeRes.status);
        applyFingerprintStatus(analyzeRes.status);
      }
      const result = analyzeRes?.analysis;
      if (!result) throw new Error(String(t('本地指纹分析返回为空')));
      setAnalysis(result);
      setPhase('');
    } catch (err) {
      if (isStale() || isAbortError(err)) return;
      setRunError({ message: errorMessage(err), status: errorStatus(err) });
      setPhase('');
    } finally {
      if (runSeqRef.current === runId) {
        setRunning(false);
        abortRef.current = null;
      }
    }
  }

  /** 补测 1 轮：补齐至 3 轮有效样本后解锁闭集校准置信度（上限 6 次）。 */
  async function supplementOneRound(): Promise<void> {
    if (!analysis || !analysis.can_supplement || running || saving) return;
    if (rounds.length >= MAX_FINGERPRINT_ATTEMPTS) return;
    const timeoutSecs = parseTimeoutSecs(timeoutInput) ?? DEFAULT_TIMEOUT_SECS;
    const runId = runSeqRef.current + 1;
    runSeqRef.current = runId;
    const ac = new AbortController();
    abortRef.current = ac;
    setRunning(true);
    setAborted(false);
    setRunError(null);
    setRecordError('');
    const nextRoundNo = rounds.length + 1;
    setTotalRounds(nextRoundNo);
    setPhase(String(t('正在补测第 {{n}} 轮…', { n: nextRoundNo })));
    const isStale = (): boolean => ac.signal.aborted || runSeqRef.current !== runId;
    const referenceModel = analysis.reference_model ?? (refModel === REF_UNSET ? null : refModel);

    try {
      const gen = await api.generateFingerprintChallenges(
        { count: 1, used_lengths: rounds.map((r) => r.challenge.expected_count) },
        ac.signal,
      );
      if (isStale()) return;
      const challenge = gen?.challenges?.[0];
      if (!challenge) throw new Error(String(t('未能生成补充探针')));
      setRoundNo(nextRoundNo);
      const nextRecord = await probeOnce(challenge, nextRoundNo, timeoutSecs, ac.signal);
      if (isStale()) return;
      const merged = [...rounds, nextRecord];
      setRounds(merged);

      setPhase(String(t('探针全部返回，正在本地比对指纹库…')));
      const analyzed = await api.analyzeFingerprint(
        {
          outputs: merged.map((r) => ({ text: r.text, expected_count: r.challenge.expected_count })),
          reference_model: referenceModel,
        },
        ac.signal,
      );
      if (isStale()) return;
      if (analyzed?.status) {
        setBank(analyzed.status);
        applyFingerprintStatus(analyzed.status);
      }
      if (!analyzed?.analysis) throw new Error(String(t('补测评分返回为空')));
      setAnalysis(analyzed.analysis);

      const diag = analyzed.analysis.diagnostics?.[merged.length - 1];
      const accepted = !nextRecord.error && Boolean(diag?.accepted);
      if (nextRecord.error) {
        addToast(
          String(t('第 {{n}} 轮补测失败：{{error}}', { n: nextRoundNo, error: nextRecord.error })),
          'error',
        );
      } else if (!accepted) {
        addToast(
          String(t('第 {{n}} 轮补测有效数字不足，未计入（当前有效 {{used}}/{{total}} 轮）', {
            n: nextRoundNo,
            used: analyzed.analysis.used_outputs ?? 0,
            total: analyzed.analysis.total_outputs ?? merged.length,
          })),
          'error',
        );
      } else {
        addToast(String(t('已完成第 {{n}} 轮补测，指纹结论已更新', { n: nextRoundNo })));
      }
      setPhase('');
    } catch (err) {
      if (isStale() || isAbortError(err)) return;
      setRunError({ message: errorMessage(err), status: errorStatus(err) });
      setPhase('');
    } finally {
      if (runSeqRef.current === runId) {
        setRunning(false);
        abortRef.current = null;
      }
    }
  }

  async function saveRecord(): Promise<void> {
    if (!analysis || saving) return;
    const payload = buildFingerprintRecord(target.provider, target.id, analysis, {
      referenceModel: refModel === REF_UNSET ? null : refModel,
      bankBuiltAt: bank?.built_at ?? bankBuiltAt,
      updatedAtMs: Date.now(),
    });
    if (!payload) {
      setRecordError(String(t('当前结论不支持固化（检测失败或不可评分时不保存）')));
      return;
    }
    setSaving(true);
    setRecordError('');
    const res = await persistFingerprintRecord(payload);
    if (res.ok) {
      addToast(String(t('已固化指纹记录')));
    } else {
      const message = res.error || String(t('固化指纹记录失败，请稍后重试'));
      setRecordError(message);
      addToast(message, 'error');
    }
    setSaving(false);
  }

  async function deleteRecord(): Promise<void> {
    if (deleting) return;
    setDeleting(true);
    setRecordError('');
    const res = await removeFingerprintRecord(target.provider, target.id);
    if (res.ok) {
      // deleted:false = 服务端本就没有这条记录（幂等删除），如实提示，不误报「已删除」
      if (res.deleted === false) addToast(String(t('指纹记录不存在或已被删除（未找到）')));
      else addToast(String(t('已删除固化指纹记录')));
    } else {
      const message = res.error || String(t('删除固化指纹记录失败，请稍后重试'));
      setRecordError(message);
      addToast(message, 'error');
    }
    setDeleting(false);
  }

  function statusHint(status: number | undefined): string {
    if (status === 429) return String(t('该渠道对这个模型正在限额冷却，等一会儿会自动恢复；也可以先测试其他模型。'));
    if (status === 401 || status === 403) return String(t('上游拒绝了认证：请检查渠道凭据或该模型的访问权限。'));
    if (status === 404) return String(t('上游不认识这个模型名：请先刷新模型目录，或核对默认绑定指向的上游模型。'));
    if (status === 504) return String(t('上游没在超时预算内返回完整回答，可减少探测轮数或稍后重试。'));
    if (typeof status === 'number' && status >= 500) return String(t('多为上游服务自身问题，请稍后重试。'));
    return String(t('未能完成指纹采样；可稍后重试，或先确认该模型的连通性测试是否通过。'));
  }

  const usedOutputs = analysis ? (Number(analysis.used_outputs) || 0) : 0;
  const totalOutputs = analysis ? (Number(analysis.total_outputs) || rounds.length) : rounds.length;
  const invalidOutputs = analysis ? invalidOutputCount(analysis) : Math.max(0, totalOutputs - usedOutputs);
  const verdictTone = fingerprintVerdictTone(analysis?.verdict);
  const hasCalibrated = Boolean(analysis && typeof analysis.probability === 'number' && Number.isFinite(analysis.probability));
  const predictionName = analysis ? (analysis.prediction_name || analysis.prediction || '') : '';
  const candidates = analysis ? displayFingerprintCandidates(analysis) : [];
  const canPersist = Boolean(analysis && isPersistableFingerprintVerdict(analysis.verdict));
  const recordStale = isFingerprintStaleRecord(record, bankBuiltAt ?? bank?.built_at ?? null);
  const bankModels = bank?.models ?? [];
  const refLabel = refModel === REF_UNSET
    ? String(t('暂不指定（盲测）'))
    : (bankModels.find((m) => m.id === refModel)?.display_name || refModel);

  const progressPct = totalRounds > 0
    ? Math.min(95, Math.round(((roundNo + 0.3) / (totalRounds + 0.5)) * 100))
    : 0;

  const startLabel = running
    ? String(t('检测中…'))
    : analysis || runError
      ? String(t('重新检测'))
      : String(t('开始指纹检测'));

  const footer = (
    <div className="mm-fp-footer">
      {running ? (
        <Button variant="danger" size="sm" data-testid="fp-abort" onClick={() => abortRun(false)}>
          {t('中止检测')}
        </Button>
      ) : (
        <Button
          variant="primary"
          size="sm"
          data-testid="fp-run"
          disabled={runDisabled}
          title={blockText || unavailable || (bankLoading || bankBusy ? String(t('正在拉取指纹库…')) : !bank?.ready ? String(t('指纹参考库尚未就绪，请先刷新指纹库后再开始检测。')) : undefined)}
          onClick={() => void runFingerprint()}
        >
          {startLabel}
        </Button>
      )}
      <Button variant="ghost" size="sm" data-testid="fp-close" onClick={handleClose}>
        {running ? t('关闭并中止') : t('关闭')}
      </Button>
    </div>
  );

  return (
    <Modal
      open
      onClose={handleClose}
      size="lg"
      title={`${t('行为指纹检测')} · ${target.id}`}
      footer={footer}
    >
      <div className="mm-fp" data-testid="fp-dialog">
        <p className="mm-dialog-note">
          {t('诊断结果不会更改模型或客户别名。探针走真实转发链路，回答仅在本地比对参考指纹库。')}
        </p>

        <div className="mm-fp-target">
          <Fingerprint size={14} aria-hidden="true" />
          <code className="mm-fp-target-id" title={target.id}>{target.id}</code>
          <span className="mm-fp-target-prov">{target.provider_label || target.provider}</span>
        </div>

        {blockText && (
          <div className="mm-fp-alert warn" role="alert" data-testid="fp-blocked">
            {blockText}
          </div>
        )}

        <div className="mm-fp-bank" data-testid="fp-bank">
          {unavailable ? (
            <div className="mm-fp-alert err" role="alert" data-testid="fp-unavailable">
              {unavailable}
            </div>
          ) : (
            <>
              <span
                className={`mm-bt-badge ${bank?.ready ? 'ok' : 'muted'}`}
                data-testid="fp-bank-state"
              >
                {bankLoading || bankBusy
                  ? t('正在拉取指纹库…')
                  : bank?.ready
                    ? t('指纹库就绪')
                    : t('指纹库未就绪')}
              </span>
              {bank?.ready && (
                <span className="mm-fp-muted">
                  {t('已加载 {{n}} 个参考模型指纹', { n: bank.model_count })}
                </span>
              )}
              {bank?.built_at && (
                <span className="mm-fp-muted">{t('构建时间')}：{bank.built_at}</span>
              )}
              {bankError && (
                <span className="mm-fp-err" role="alert" data-testid="fp-bank-error">{bankError}</span>
              )}
              <Button
                variant="outline"
                size="sm"
                className="mm-fp-bank-refresh"
                disabled={bankBusy || running}
                onClick={() => void refreshBank()}
              >
                <RefreshCw size={12} aria-hidden="true" />
                {bankBusy ? t('同步中…') : t('刷新指纹库')}
              </Button>
            </>
          )}
        </div>

        {!unavailable && !bankLoading && !bankBusy && !bank?.ready && (
          <div className="mm-fp-alert warn" role="alert" data-testid="fp-not-ready">
            {t('指纹参考库尚未就绪，请先刷新指纹库后再开始检测。')}
          </div>
        )}

        {storeState.error && (
          <div className="mm-fp-alert warn" role="alert" data-testid="fp-records-error">
            {t('读取已固化指纹记录失败：{{error}}', { error: storeState.error })}
          </div>
        )}

        {/* 保存 / 删除记录错误：独立于本次分析会话，未运行检测时删除失败也能看见 */}
        {recordError && (
          <div className="mm-fp-alert err" role="alert" data-testid="fp-record-error">
            {recordError}
          </div>
        )}

        {record && (
          <section className="mm-fp-record" data-testid="fp-saved-record" aria-label={t('已固化记录')}>
            <div className="mm-fp-record-head">
              <strong>{t('已固化记录')}</strong>
              <span className={`mm-fp-badge ${fingerprintVerdictTone(record.verdict)}`}>
                {verdictLabel(record.verdict, tr)}
              </span>
              {typeof record.probability === 'number' && Number.isFinite(record.probability) && (
                <span className="mm-fp-prob">{Math.round(record.probability * 100)}%</span>
              )}
              {record.top_model && (
                <span className="mm-fp-record-model" title={record.top_model}>{record.top_model}</span>
              )}
              <span className="mm-fp-record-time" data-testid="fp-saved-time">
                {formatFingerprintTime(record.updated_at_ms) || '—'}
              </span>
              <Button
                variant="ghost"
                size="xs"
                data-testid="fp-delete-record"
                disabled={deleting || saving || running}
                title={t('删除该模型已固化的指纹记录')}
                onClick={() => void deleteRecord()}
              >
                {deleting ? t('删除中…') : t('删除记录')}
              </Button>
            </div>
            {record.summary && <p className="mm-fp-record-summary">{record.summary}</p>}
            {recordStale && (
              <p className="mm-fp-stale" data-testid="fp-stale-note">
                {t('指纹参考库已更新，当前仍保留旧标记，可重新检测以刷新。')}
              </p>
            )}
            <p className="mm-fp-muted mm-fp-record-note">
              {t('每个模型仅保留最近一次固化记录。')}
            </p>
          </section>
        )}

        {!blockText && !unavailable && (
          <div className="mm-fp-controls">
            <label className="mm-fp-field">
              <span>{t('探测轮数')}</span>
              <select
                className="form-input"
                value={roundsChoice}
                disabled={running}
                onChange={(e) => setRoundsChoice(e.target.value)}
                aria-label={t('探测轮数')}
                data-testid="fp-rounds"
              >
                {FP_ROUND_OPTIONS.map((v) => (
                  <option key={v} value={v}>
                    {t('{{n}} 轮探针', { n: v })}
                  </option>
                ))}
              </select>
            </label>
            <label className="mm-fp-field">
              <span>{t('对照模型')}</span>
              <select
                className="form-input"
                value={refModel}
                disabled={running || !bank?.ready}
                onChange={(e) => setRefModel(e.target.value)}
                aria-label={t('对照模型')}
                data-testid="fp-ref-model"
                title={refLabel}
              >
                <option value={REF_UNSET}>{t('暂不指定（盲测）')}</option>
                {bankModels.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.display_name || m.id}
                  </option>
                ))}
              </select>
            </label>
            <label className="mm-fp-field">
              <span>{t('单轮超时（秒）')}</span>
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
                aria-label={t('单轮超时（秒）')}
                data-testid="fp-timeout"
              />
            </label>
          </div>
        )}

        {running && (
          <div className="mm-fp-progress" role="status" aria-live="polite" data-testid="fp-progress">
            <div className="mm-fp-progress-head">
              <Loader2 size={14} className="spin" aria-hidden="true" />
              <span className="mm-fp-progress-phase">{phase || t('正在准备指纹探针…')}</span>
              <span className="mm-fp-progress-round">
                {t('第 {{r}}/{{t}} 轮', { r: roundNo || 1, t: totalRounds || Number(roundsChoice) || DEFAULT_FP_ROUNDS })}
              </span>
            </div>
            <div
              className="mm-fp-progress-track"
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={progressPct}
            >
              <div className="mm-fp-progress-fill" style={{ width: `${progressPct}%` }} />
            </div>
          </div>
        )}

        {aborted && (
          <div className="mm-fp-alert warn" role="status" data-testid="fp-aborted">
            {t('已中止本次检测，未完成的探针不计入结论。')}
          </div>
        )}

        {runError && (
          <div className="mm-fp-alert err" role="alert" data-testid="fp-run-error">
            <div className="mm-fp-error-head">
              <AlertCircle size={14} aria-hidden="true" />
              {typeof runError.status === 'number' && runError.status > 0 && (
                <span className="mm-bt-badge err">HTTP {runError.status}</span>
              )}
              <strong>{t('检测未完成')}</strong>
            </div>
            <div className="mm-fp-error-msg">{runError.message || t('上游没有返回有效回复')}</div>
            <p className="mm-fp-error-hint">{statusHint(runError.status)}</p>
          </div>
        )}

        {rounds.length > 0 && (
          <section className="mm-fp-rounds" data-testid="fp-rounds" aria-label={t('探针明细')}>
            <button
              type="button"
              className="mm-fp-rounds-toggle"
              aria-expanded={roundsOpen}
              onClick={() => setRoundsOpen((v) => !v)}
              data-testid="fp-rounds-toggle"
            >
              <span>
                {t('探针明细（有效 {{used}}/{{total}} 轮）', { used: usedOutputs, total: totalOutputs })}
              </span>
              <span aria-hidden="true">{roundsOpen ? '▴' : '▾'}</span>
            </button>
            {roundsOpen && (
              <div className="mm-fp-rounds-list" data-testid="fp-rounds-list">
                {rounds.map((r, idx) => {
                  const diag = analysis?.diagnostics?.[idx];
                  return (
                    <div
                      key={`${r.round}-${r.challenge.id}`}
                      className="mm-fp-round"
                      data-testid={`fp-round-${r.round}`}
                    >
                      <span className="mm-fp-round-tag">
                        {t('探针 {{n}}', { n: r.round })}{r.challenge.lang ? ` · ${r.challenge.lang}` : ''}
                      </span>
                      {r.error ? (
                        <span className="mm-fp-round-err">{r.error}</span>
                      ) : (
                        <>
                          {diag && (
                            <span className={diag.accepted ? 'mm-fp-round-ok' : 'mm-fp-round-warn'}>
                              {t('提取 {{got}}/{{req}} 整数', {
                                got: diag.parsed_numbers ?? 0,
                                req: r.challenge.expected_count,
                              })}
                            </span>
                          )}
                          {diag && !diag.accepted && (
                            <span className="mm-fp-round-warn">
                              · {t('有效数字不足（需至少 {{min}} 个，未计入）', { min: diag.minimum_numbers })}
                            </span>
                          )}
                          {diag?.round_top_name && (
                            <span className="mm-fp-round-top">
                              · {t('单轮 Top1：{{model}}', { model: diag.round_top_name })}
                            </span>
                          )}
                        </>
                      )}
                      <span className="mm-fp-round-time">
                        {formatFingerprintMs(r.durationMs)}
                        {r.ttfbMs && r.ttfbMs > 0 ? ` / ${t('首字 {{ttfb}}', { ttfb: formatFingerprintMs(r.ttfbMs) })}` : ''}
                      </span>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        )}

        {analysis && (
          <section className="mm-fp-result" data-testid="fp-result" aria-label={t('指纹检测结果')}>
            <div className="mm-fp-result-head">
              <span className={`mm-fp-badge ${verdictTone}`} data-testid="fp-verdict">
                {verdictTone === 'ok' ? <CheckCircle2 size={12} aria-hidden="true" /> : <AlertCircle size={12} aria-hidden="true" />}
                {verdictLabel(analysis.verdict as FingerprintVerdict, tr)}
              </span>
              <span className="mm-fp-result-time">
                {t('{{rounds}} 轮', { rounds: rounds.length })}
              </span>
            </div>

            <div className="mm-fp-result-main">
              {predictionName ? (
                <div className="mm-fp-pred">
                  <span className="mm-fp-muted">{t('最接近指纹')}</span>
                  <code className="mm-fp-pred-name" title={predictionName}>{predictionName}</code>
                  {analysis.family_prediction_name && (
                    <span className="mm-fp-badge muted">{analysis.family_prediction_name}</span>
                  )}
                  {hasCalibrated ? (
                    <span className="mm-fp-pred-prob" data-testid="fp-probability">
                      {(Number(analysis.probability) * 100).toFixed(1)}%
                    </span>
                  ) : invalidOutputs > 0 ? (
                    <span className="mm-fp-badge warn" data-testid="fp-ranking-only">
                      {t('仅排序 · {{invalid}} 轮无效（有效 {{used}}/{{total}}）', {
                        invalid: invalidOutputs,
                        used: usedOutputs,
                        total: totalOutputs,
                      })}
                    </span>
                  ) : (
                    <span className="mm-fp-badge muted" data-testid="fp-ranking-only">
                      {t('仅排序 · 补齐 3 轮可计算置信度')}
                    </span>
                  )}
                </div>
              ) : (
                <div className="mm-fp-pred">
                  <span className="mm-fp-pred-name">
                    {analysis.evidence?.label || t('未给出候选')}
                  </span>
                </div>
              )}
              {(analysis.summary || analysis.evidence?.reason) && (
                <p className="mm-fp-summary" data-testid="fp-summary">
                  {analysis.summary || analysis.evidence?.reason}
                </p>
              )}
            </div>

            {candidates.length > 0 && (
              <div className="mm-fp-cands" data-testid="fp-candidates">
                {candidates.map((cand, idx) => {
                  const isTop = idx === 0;
                  const isRef = isReferenceCandidate(cand.model, analysis.reference_model);
                  const rank = (analysis.results ?? []).findIndex((r) => r.model === cand.model) + 1;
                  const pct = candidateBarPct(cand);
                  return (
                    <div
                      key={cand.model}
                      className={`mm-fp-cand${isTop ? ` is-top tone-${verdictTone}` : ''}`}
                      data-testid={`fp-candidate-${idx}`}
                    >
                      <div className="mm-fp-cand-row">
                        <span className="mm-fp-cand-rank">#{rank > 0 ? rank : idx + 1}</span>
                        <span className="mm-fp-cand-name" title={cand.display_name || cand.model}>
                          {cand.display_name || cand.model}
                        </span>
                        {cand.family_name && <span className="mm-fp-cand-family">{cand.family_name}</span>}
                        {isRef && <span className="mm-fp-badge muted">{t('对照模型')}</span>}
                        <span className="mm-fp-cand-score">{candidateScoreText(cand)}</span>
                      </div>
                      <div className="mm-fp-cand-track" aria-hidden="true">
                        <div className="mm-fp-cand-fill" style={{ width: `${pct}%` }} />
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            <div className="mm-fp-result-actions">
              <Button
                variant="primary"
                size="sm"
                data-testid="fp-save-record"
                disabled={!canPersist || saving || running}
                title={canPersist ? t('把本次结论固化到服务端，刷新页面后仍可在表中查看') : t('当前结论不支持固化（检测失败或不可评分时不保存）')}
                onClick={() => void saveRecord()}
              >
                {saving ? t('固化中…') : t('固化记录')}
              </Button>
              {analysis.can_supplement && rounds.length < MAX_FINGERPRINT_ATTEMPTS && (
                <Button
                  variant="outline"
                  size="sm"
                  data-testid="fp-supplement"
                  disabled={running || saving}
                  onClick={() => void supplementOneRound()}
                >
                  {running ? t('补测中…') : t('补测 1 轮')}
                </Button>
              )}
              {!canPersist && (
                <span className="mm-fp-muted">{t('当前结论不支持固化（检测失败或不可评分时不保存）')}</span>
              )}
            </div>

            <p className="mm-fp-muted mm-fp-disclaimer">
              {t('行为指纹基于本地参考库统计学相似度，结果仅供参考；同系列邻近版本、不同思考档位或库外新模型可能出现接近得分。')}
            </p>
          </section>
        )}
      </div>
    </Modal>
  );
}
