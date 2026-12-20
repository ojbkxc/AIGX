import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertCircle, CheckCircle2, Fingerprint, Loader2 } from 'lucide-react';
import type { ManagedModel } from '../types';
import type { FingerprintVerdict } from '../types/model-fingerprint';
import {
  modelAliases,
  modelRowKey,
  type BlockReason,
  type ConnItemState,
  type FpItemState,
} from '../lib/modelBatchTest';

type Tr = (key: string, options?: Record<string, unknown>) => string;

export function blockReasonLabel(reason: BlockReason, tr: Tr): string {
  switch (reason) {
    case 'no_source':
      return tr('该模型没有可用承载来源，无法发起测试');
    case 'unsupported_source':
      return tr('这些来源不支持当前直连测试，已跳过。');
    case 'non_chat':
      return tr('非对话模型不支持批量连通性测试（/api/models/test 仅支持对话协议）');
    default:
      return '';
  }
}

export function verdictLabel(verdict: FingerprintVerdict | undefined, tr: Tr): string {
  switch (verdict) {
    case 'match':
      return tr('指纹一致');
    case 'mismatch':
      return tr('疑似替换');
    case 'drift':
      return tr('存在漂移');
    case 'blind':
      return tr('盲测完成');
    case 'not_model':
      return tr('疑似非模型');
    case 'unscorable':
      return tr('暂不可评分');
    default:
      return tr('检测失败');
  }
}

function verdictTone(verdict: FingerprintVerdict | undefined): string {
  switch (verdict) {
    case 'match':
      return 'ok';
    case 'mismatch':
      return 'err';
    case 'drift':
    case 'not_model':
      return 'warn';
    case 'blind':
      return 'info';
    case 'unscorable':
      return 'muted';
    default:
      return 'err';
  }
}

function AliasLine({ model, hidden }: { model: ManagedModel; hidden?: boolean }): JSX.Element {
  const { t } = useTranslation();
  const key = modelRowKey(model);
  const aliases = modelAliases(model);
  return (
    <div className="mm-bt-row-sub">
      <span className="mm-bt-aliases" data-testid={`batch-aliases-${key}`}>
        <span className="mm-bt-label">{t('客户别名')}</span>
        {aliases.length > 0 ? (
          aliases.map((a) => (
            <code
              key={a.alias}
              className={a.enabled ? 'mm-bt-alias' : 'mm-bt-alias is-off'}
              title={a.enabled ? t('启用') : t('已关闭')}
            >
              {a.alias}
            </code>
          ))
        ) : (
          <span className="mm-bt-muted">{t('无')}</span>
        )}
      </span>
      {hidden && <span className="mm-bt-hidden-tag">{t('当前筛选隐藏')}</span>}
    </div>
  );
}

export function ConnectivityBatchRow({
  model,
  state,
  preflightHint,
  hidden,
}: {
  model: ManagedModel;
  state?: ConnItemState;
  preflightHint?: string;
  hidden?: boolean;
}): JSX.Element {
  const { t } = useTranslation();
  const key = modelRowKey(model);
  const status = state?.status ?? 'idle';
  const detailText = state?.detail || (status === 'idle' ? preflightHint : '');

  return (
    <div className="mm-bt-row" data-testid={`batch-row-${key}`}>
      <div className="mm-bt-row-head">
        <div className="mm-bt-row-main">
          {status === 'running' ? (
            <Loader2 size={13} className="spin mm-bt-ico info" />
          ) : status === 'ok' ? (
            <CheckCircle2 size={13} className="mm-bt-ico ok" />
          ) : status === 'fail' ? (
            <AlertCircle size={13} className="mm-bt-ico err" />
          ) : (
            <span className="mm-bt-dot" aria-hidden="true" />
          )}
          <span className="mm-bt-upstream" data-testid={`batch-upstream-${key}`}>
            <span className="mm-bt-label">{t('上游模型')}</span>
            <code>{model.id}</code>
          </span>
          <span className="mm-bt-prov">{model.provider_label || model.provider}</span>
          {hidden && <span className="mm-bt-hidden-tag">{t('当前筛选隐藏')}</span>}
        </div>
        <div className="mm-bt-badges">
          {status === 'fail' && typeof state?.httpStatus === 'number' && state.httpStatus > 0 && (
            <span className="mm-bt-badge muted" data-testid={`batch-http-${key}`}>
              HTTP {state.httpStatus}
            </span>
          )}
          {status === 'ok' ? (
            <span className="mm-badge-ok" data-testid={`batch-status-${key}`}>{t('通过')}</span>
          ) : status === 'fail' ? (
            <span className="mm-badge-err" data-testid={`batch-status-${key}`}>{t('失败')}</span>
          ) : status === 'skipped' ? (
            <span className="mm-bt-badge muted" data-testid={`batch-status-${key}`}>{t('已跳过')}</span>
          ) : status === 'running' ? (
            <span className="mm-bt-badge info" data-testid={`batch-status-${key}`}>{t('测试中…')}</span>
          ) : status === 'queued' ? (
            <span className="mm-bt-badge muted" data-testid={`batch-status-${key}`}>{t('排队中')}</span>
          ) : status === 'aborted' ? (
            <span className="mm-bt-badge muted" data-testid={`batch-status-${key}`}>{t('已中止')}</span>
          ) : preflightHint ? (
            <span className="mm-bt-badge warn" data-testid={`batch-status-${key}`}>{t('不可测')}</span>
          ) : (
            <span className="mm-bt-badge muted" data-testid={`batch-status-${key}`}>{t('待测试')}</span>
          )}
        </div>
      </div>
      <AliasLine model={model} hidden={hidden} />
      {detailText && (
        <div className={`mm-bt-detail${status === 'fail' ? ' is-fail' : ''}`} data-testid={`batch-detail-${key}`}>
          {detailText}
        </div>
      )}
    </div>
  );
}

export function FingerprintBatchRow({
  model,
  state,
  preflightHint,
  hidden,
}: {
  model: ManagedModel;
  state?: FpItemState;
  preflightHint?: string;
  hidden?: boolean;
}): JSX.Element {
  const { t } = useTranslation();
  const tr: Tr = (key, options) => String(t(key, options));
  const key = modelRowKey(model);
  const status = state?.status ?? 'idle';
  const [expanded, setExpanded] = useState(false);
  const hasCandidates = Boolean(state?.candidates && state.candidates.length > 0);
  const subText = state?.skipReason || state?.summary || (status === 'idle' ? preflightHint : '');
  const verdict = state?.verdict;
  const verdictText = (verdict === 'mismatch' || verdict === 'blind') && state?.topModel
    ? `${verdictLabel(verdict, tr)} · ${state.topModel}`
    : verdictLabel(verdict, tr);

  return (
    <div
      className={`mm-bt-row${hasCandidates ? ' is-expandable' : ''}`}
      data-testid={`batch-row-${key}`}
      onClick={() => { if (hasCandidates) setExpanded((prev) => !prev); }}
    >
      <div className="mm-bt-row-head">
        <div className="mm-bt-row-main">
          {status === 'running' ? (
            <Loader2 size={13} className="spin mm-bt-ico info" />
          ) : (
            <Fingerprint size={13} className="mm-bt-ico" />
          )}
          <span className="mm-bt-upstream" data-testid={`batch-upstream-${key}`}>
            <span className="mm-bt-label">{t('上游模型')}</span>
            <code>{model.id}</code>
          </span>
          <span className="mm-bt-prov">{model.provider_label || model.provider}</span>
          {hidden && <span className="mm-bt-hidden-tag">{t('当前筛选隐藏')}</span>}
        </div>
        <div className="mm-bt-badges">
          {status === 'running' ? (
            <span className="mm-bt-badge info" data-testid={`batch-status-${key}`}>
              {tr('第 {{r}}/{{t}} 轮…', { r: state?.round || 1, t: state?.totalRounds || 3 })}
            </span>
          ) : status === 'skipped' ? (
            <span className="mm-bt-badge muted" data-testid={`batch-status-${key}`}>{t('已跳过')}</span>
          ) : status === 'done' || status === 'fail' ? (
            <>
              {typeof state?.probability === 'number' && (
                <span className="mm-bt-prob">{Math.round(state.probability * 100)}%</span>
              )}
              <span className={`mm-bt-badge ${verdictTone(verdict)}`} data-testid={`batch-status-${key}`}>
                {verdictText}
              </span>
            </>
          ) : status === 'queued' ? (
            <span className="mm-bt-badge muted" data-testid={`batch-status-${key}`}>{t('排队中')}</span>
          ) : status === 'aborted' ? (
            <span className="mm-bt-badge muted" data-testid={`batch-status-${key}`}>{t('已中止')}</span>
          ) : preflightHint ? (
            <span className="mm-bt-badge warn" data-testid={`batch-status-${key}`}>{t('不可测')}</span>
          ) : (
            <span className="mm-bt-badge muted" data-testid={`batch-status-${key}`}>{t('待检测')}</span>
          )}
        </div>
      </div>
      <AliasLine model={model} hidden={hidden} />
      {subText && (
        <div className={`mm-bt-detail${status === 'fail' ? ' is-fail' : ''}`} data-testid={`batch-detail-${key}`}>
          {subText}
          {hasCandidates && (
            <span className="mm-bt-expand-hint">
              {expanded ? t('收起分布 ▴') : t('查看候选分布 ▾')}
            </span>
          )}
        </div>
      )}
      {expanded && hasCandidates && (
        <div className="mm-bt-candidates" data-testid={`batch-candidates-${key}`}>
          {(state?.candidates ?? []).map((c) => (
            <div key={c.model} className="mm-bt-candidate">
              <span className="mm-bt-candidate-name">{c.model}</span>
              <div className="mm-bt-candidate-track">
                <div
                  className="mm-bt-candidate-fill"
                  style={{ width: `${Math.min(100, Math.max(0, c.share))}%` }}
                />
              </div>
              <span className="mm-bt-candidate-share">{c.share}%</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
