import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import Button from '../../../components/ui/Button';
import FormDialog from '../../../components/ui/FormDialog';
import type { AccountLimiterRule, LimiterConditionDialogProps } from '../configTypes';
import {
  REQUEST_PERIOD_MIN_SECONDS,
  TOKEN_PERIOD_MAX_SECONDS,
  TOKEN_PERIOD_MIN_SECONDS,
  kindLabel,
  rulePreviewText,
} from './limiterFormat';
import { ensureSharedI18n } from './sharedI18n';
import './forms.css';

type Unit = 'seconds' | 'minutes' | 'hours';

type Draft = {
  kind: AccountLimiterRule['kind'];
  enabled: boolean;
  threshold: string;
  amount: string;
  unit: Unit;
  condition: string;
};

function unitSeconds(unit: Unit): number {
  return unit === 'hours' ? 3_600 : unit === 'minutes' ? 60 : 1;
}

function pickUnit(seconds: number): Unit {
  if (seconds > 0 && seconds % 3_600 === 0) return 'hours';
  if (seconds > 0 && seconds % 60 === 0) return 'minutes';
  return 'seconds';
}

function draftFromRule(rule: AccountLimiterRule): Draft {
  const unit = pickUnit(rule.window_seconds);
  return {
    kind: rule.kind,
    enabled: rule.enabled,
    threshold: String(rule.threshold),
    amount: String(rule.window_seconds > 0 ? rule.window_seconds / unitSeconds(unit) : 5),
    unit,
    condition: rule.condition ?? '',
  };
}

function createRuleId(): string {
  return `lim_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export function validateLimiterDraft(
  kind: AccountLimiterRule['kind'],
  thresholdText: string,
  amountText: string,
  unit: Unit,
  condition: string,
  t: (key: string) => string,
): string {
  const threshold = Number(thresholdText);
  if (!thresholdText.trim() || !Number.isFinite(threshold) || threshold <= 0) {
    return t('阈值必须是大于 0 的数字');
  }
  if (kind !== 'low_balance') {
    const amount = Number(amountText);
    if (!amountText.trim() || !Number.isFinite(amount)) return t('窗口时长必须是整数秒');
    const seconds = amount * unitSeconds(unit);
    if (!Number.isInteger(seconds)) return t('窗口时长必须是整数秒');
    if (kind === 'token') {
      if (seconds < TOKEN_PERIOD_MIN_SECONDS || seconds > TOKEN_PERIOD_MAX_SECONDS) {
        return t('Token 窗口时长必须在 30 分钟（1800 秒）至 24 小时之间');
      }
    } else if (seconds < REQUEST_PERIOD_MIN_SECONDS || seconds > TOKEN_PERIOD_MAX_SECONDS) {
      return t('请求窗口时长必须在 30 秒至 24 小时之间');
    }
  }
  if (condition.length > 500 || /[\r\n]/.test(condition)) {
    return t('条件表达式不能超过 500 个字符或包含换行');
  }
  return '';
}

export function LimiterConditionDialog({
  open,
  isNew,
  batch = false,
  initial,
  onCancel,
  onConfirm,
}: LimiterConditionDialogProps) {
  const { t } = useTranslation();
  ensureSharedI18n();

  const [draft, setDraft] = useState<Draft>(() => draftFromRule(initial));

  useEffect(() => {
    if (open) setDraft(draftFromRule(initial));
    // initial 每次引用变化时回填（与弹窗 open 生命周期对齐）
  }, [open, initial]);

  const batchWindow = batch && draft.kind === 'request' && Number(draft.amount) * unitSeconds(draft.unit) < 60;
  const validationError = batchWindow ? t('请求窗口时长必须在 60 秒至 24 小时之间') :
    validateLimiterDraft(draft.kind, draft.threshold, draft.amount, draft.unit, draft.condition, t);

  const handleKindChange = (nextKind: AccountLimiterRule['kind']): void => {
    setDraft(current => {
      const next = { ...current, kind: nextKind };
      if (nextKind === 'token') {
        const seconds = Number(current.amount) * unitSeconds(current.unit);
        if (!Number.isFinite(seconds) || seconds < TOKEN_PERIOD_MIN_SECONDS || seconds > TOKEN_PERIOD_MAX_SECONDS) {
          next.amount = '5';
          next.unit = 'hours';
        }
      } else if (nextKind === 'request') {
        const seconds = Number(current.amount) * unitSeconds(current.unit);
        if (!Number.isFinite(seconds) || seconds < REQUEST_PERIOD_MIN_SECONDS || seconds > TOKEN_PERIOD_MAX_SECONDS) {
          next.amount = '1';
          next.unit = 'minutes';
        }
      }
      return next;
    });
  };

  const appendConditionSnippet = (snippet: string): void => {
    setDraft(current => {
      const trimmed = current.condition.trim();
      return {
        ...current,
        condition: trimmed ? `${trimmed} && ${snippet}` : snippet,
      };
    });
  };

  const confirm = (): void => {
    if (validationError) return;
    const windowSeconds =
      draft.kind === 'low_balance' ? 0 : Math.round(Number(draft.amount) * unitSeconds(draft.unit));
    const trimmedCondition = draft.condition.trim();
    onConfirm({
      id: initial.id && initial.id.trim() ? initial.id : createRuleId(),
      enabled: draft.enabled,
      kind: draft.kind,
      threshold: Number(draft.threshold),
      window_seconds: windowSeconds,
      condition: trimmedCondition || null,
    });
  };

  const previewSeconds = draft.kind === 'low_balance'
    ? 0
    : (Number(draft.amount) > 0 && Number.isFinite(Number(draft.amount)) ? Number(draft.amount) * unitSeconds(draft.unit) : 0);
  const previewThreshold = Number(draft.threshold) > 0 ? Number(draft.threshold) : 0;

  const footer = (
    <>
      <Button type="button" variant="outline" onClick={onCancel}>{t('取消')}</Button>
      <Button type="button" variant="primary" disabled={Boolean(validationError)} onClick={confirm}>
        {t('确定')}
      </Button>
    </>
  );

  return (
    <FormDialog
      open={open}
      onClose={onCancel}
      title={isNew || !initial.id ? t('添加限制条件') : t('编辑限制条件')}
      onSubmit={confirm}
      footer={footer}
      size="md"
    >
      <div className="aigx-dialog-form">
        <label className="aigx-limiter-check">
          <input
            type="checkbox"
            checked={draft.enabled}
            onChange={event => {
              const enabled = event.currentTarget.checked;
              setDraft(current => ({ ...current, enabled }));
            }}
          />
          <span>{t('启用此规则')}</span>
        </label>

        <div className="aigx-proxy-field">
          <label htmlFor="limiter-kind-select">{t('规则类型')}</label>
          <select
            id="limiter-kind-select"
            className="form-input"
            value={draft.kind}
            onChange={event => {
              const nextKind = event.currentTarget.value as AccountLimiterRule['kind'];
              handleKindChange(nextKind);
            }}
          >
            <option value="token">{kindLabel('token', t)}</option>
            <option value="request">{kindLabel('request', t)}</option>
            <option value="low_balance">{kindLabel('low_balance', t)}</option>
          </select>
        </div>

        <div className="aigx-proxy-field">
          <label htmlFor="limiter-threshold-input">{t('阈值')}</label>
          <input
            id="limiter-threshold-input"
            className="form-input"
            type="number"
            min={0}
            step="any"
            value={draft.threshold}
            onChange={event => {
              const threshold = event.currentTarget.value;
              setDraft(current => ({ ...current, threshold }));
            }}
          />
        </div>

        <div className="aigx-proxy-field">
          <span>{t('窗口时长')}</span>
          <div className="aigx-dialog-row">
            <input
              aria-label={t('数值')}
              className="form-input"
              style={{ width: 120 }}
              type="number"
              min={draft.kind === 'token' ? 0.5 : draft.kind === 'request' ? 0.5 : 1}
              step="any"
              value={draft.amount}
              disabled={draft.kind === 'low_balance'}
              onChange={event => {
                const amount = event.currentTarget.value;
                setDraft(current => ({ ...current, amount }));
              }}
            />
            <select
              aria-label={t('单位')}
              className="form-input"
              style={{ width: 110 }}
              value={draft.unit}
              disabled={draft.kind === 'low_balance'}
              onChange={event => {
                const unit = event.currentTarget.value as Unit;
                setDraft(current => ({ ...current, unit }));
              }}
            >
              <option value="seconds">{t('秒')}</option>
              <option value="minutes">{t('分钟')}</option>
              <option value="hours">{t('小时')}</option>
            </select>
          </div>
          <p className="aigx-proxy-muted">
            {draft.kind === 'low_balance'
              ? t('低余额规则不使用时间窗口')
              : draft.kind === 'token'
                ? t('窗口范围：30 分钟（1800 秒）– 24 小时')
                : batch ? t('请求窗口时长必须在 60 秒至 24 小时之间') : t('窗口范围：30 秒 – 24 小时')}
          </p>
        </div>

        {!batch && <div className="aigx-proxy-field">
          <label htmlFor="limiter-condition-input">{t('条件表达式')}</label>
          <input
            id="limiter-condition-input"
            className="form-input"
            type="text"
            placeholder={t('例如 model:gpt-4 && provider:openai（留空表示全部请求）')}
            value={draft.condition}
            onChange={event => {
              const condition = event.currentTarget.value;
              setDraft(current => ({ ...current, condition }));
            }}
          />
          <div className="aigx-dialog-row">
            <span className="aigx-proxy-muted">{t('快捷添加：')}</span>
            <Button type="button" size="xs" variant="outline" onClick={() => appendConditionSnippet('model:gpt-4')}>
              {t('模型')}
            </Button>
            <Button type="button" size="xs" variant="outline" onClick={() => appendConditionSnippet('provider:openai')}>
              {t('来源')}
            </Button>
            <Button type="button" size="xs" variant="outline" onClick={() => appendConditionSnippet('group:default')}>
              {t('分组')}
            </Button>
          </div>
          <p className="aigx-proxy-muted">model:&lt;模型名&gt; / provider:&lt;来源&gt; / group:&lt;分组&gt;</p>
        </div>}

        <div className="aigx-dialog-preview">
          <strong>{t('实时预览')}：</strong>
          {rulePreviewText(draft.kind, previewThreshold, previewSeconds, draft.condition, t)}
        </div>

        {validationError && (
          <p className="aigx-proxy-error" role="alert">{validationError}</p>
        )}
      </div>
    </FormDialog>
  );
}

export default LimiterConditionDialog;
