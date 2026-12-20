import { useEffect, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TaskExecutionOutcome, TaskPluginAction, TaskPluginField } from '../../api/taskPlugins';
import { Badge, Button, PasswordInput, Switch } from '../ui';
import { isFieldVisible, isSecretField, safeImageDataUrl, type TaskFormManifest } from './taskFormValues';

function actionButtonVariant(action: TaskPluginAction): 'primary' | 'outline' | 'danger' {
  if (action.variant === 'default') return 'primary';
  if (action.variant === 'destructive') return 'danger';
  return 'outline';
}

/**
 * Displays a real `/run` or `/action` outcome. QR/image fields are bound only
 * when the backend returned a safe data URL; uncertain results are labelled and
 * never imply an automatic retry.
 */
export function OutcomePanel({ outcome }: { outcome: TaskExecutionOutcome }) {
  const { t } = useTranslation();
  const qr = safeImageDataUrl(outcome.qrImageDataUrl) ?? safeImageDataUrl(outcome.imageDataUrl);
  const failed = !outcome.success || outcome.level === 'error';
  const uncertain = outcome.uncertain;
  const tone = uncertain ? 'warning' : failed ? 'danger' : outcome.level === 'warning' ? 'warning' : 'success';
  const text = outcome.error ?? outcome.message ?? '';
  return (
    <div className="space-y-2 rounded-md border border-hairline p-3" data-outcome="true">
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone={tone}>{uncertain ? t('结果不确定') : failed ? t('失败') : t('成功')}</Badge>
        {Number.isFinite(outcome.durationMs) && outcome.durationMs >= 0
          && <span className="form-hint">{outcome.durationMs} ms</span>}
      </div>
      {uncertain && <p className="form-hint">{t('结果不确定，不会自动重试')}</p>}
      {qr ? (
        <div className="flex flex-col items-center gap-2">
          <img
            src={qr}
            alt={t('交互二维码或验证图')}
            className="max-h-52 max-w-52 rounded-md bg-white p-2 object-contain"
          />
          {outcome.qrText && <p className="form-hint break-all text-center">{outcome.qrText}</p>}
        </div>
      ) : outcome.qrText ? (
        <p className="form-hint break-all">{outcome.qrText}</p>
      ) : null}
      {text && (
        <p role={failed || uncertain ? 'alert' : 'status'} className="whitespace-pre-wrap break-all">
          {text}
        </p>
      )}
    </div>
  );
}

export type TaskDynamicFormProps = {
  manifest: TaskFormManifest;
  values: Record<string, unknown>;
  savedSecrets?: Record<string, boolean>;
  statusSummary?: Record<string, string>;
  onChange: (key: string, value: unknown) => void;
  onClearSecret?: (key: string) => void;
  onTriggerAction?: (action: TaskPluginAction) => Promise<void> | void;
  busyActionId?: string;
  outcome?: TaskExecutionOutcome | null;
  disabled?: boolean;
};

export default function TaskDynamicForm({
  manifest,
  values,
  savedSecrets = {},
  statusSummary = {},
  onChange,
  onClearSecret,
  onTriggerAction,
  busyActionId = '',
  outcome,
  disabled = false,
}: TaskDynamicFormProps) {
  const { t } = useTranslation();
  const baseId = useId().replace(/:/g, '');
  const [cooldowns, setCooldowns] = useState<Record<string, number>>({});
  const [confirmAction, setConfirmAction] = useState<TaskPluginAction | null>(null);

  const hasCooldown = Object.values(cooldowns).some(value => value > 0);
  useEffect(() => {
    if (!hasCooldown) return;
    const timer = window.setInterval(() => {
      setCooldowns(prev => {
        const next: Record<string, number> = {};
        for (const [key, value] of Object.entries(prev)) if (value > 1) next[key] = value - 1;
        return next;
      });
    }, 1000);
    return () => window.clearInterval(timer);
  }, [hasCooldown]);

  const executeAction = async (action: TaskPluginAction): Promise<void> => {
    if (!onTriggerAction || disabled) return;
    const seconds = action.cooldownSeconds;
    if (typeof seconds === 'number' && seconds > 0) {
      setCooldowns(prev => ({ ...prev, [action.id]: seconds }));
    }
    await onTriggerAction(action);
  };

  const handleActionClick = (action: TaskPluginAction): void => {
    if (action.confirm) {
      setConfirmAction(action);
      return;
    }
    void executeAction(action);
  };

  const visibleFields = manifest.fields.filter(field => isFieldVisible(field, values, manifest.fields));
  const basicFields = visibleFields.filter(field => field.group !== 'advanced');
  const advancedFields = visibleFields.filter(field => field.group === 'advanced');
  const footerActions = manifest.actions.filter(action => action.placement !== 'inline');

  const declaredStatus = manifest.statusFields.map(item => ({ key: item.key, label: item.label || item.key }));
  const declaredKeys = new Set(declaredStatus.map(item => item.key));
  const statusRows = [
    ...declaredStatus,
    ...Object.keys(statusSummary).filter(key => !declaredKeys.has(key)).map(key => ({ key, label: key })),
  ];

  const renderField = (field: TaskPluginField) => {
    const raw = values[field.key]
      ?? field.defaultValue
      ?? (field.type === 'switch' ? false : field.type === 'multiselect' ? [] : '');
    const secret = isSecretField(field);
    const saved = Boolean(savedSecrets[field.key]);
    const hasSavedSecret = secret && saved && String(raw ?? '') === '';
    const inlineAction = manifest.actions.find(
      action => action.placement === 'inline' && action.attachToField === field.key,
    );
    const inlineCooldown = inlineAction ? cooldowns[inlineAction.id] ?? 0 : 0;
    const id = `${baseId}-${field.key}`;
    const requiredMark = field.required
      ? <span aria-hidden="true" style={{ color: 'var(--danger-color)' }}> *</span>
      : null;

    if (field.type === 'switch') {
      return (
        <div
          key={field.key}
          data-field-key={field.key}
          className="flex items-center justify-between gap-3 rounded-md border border-hairline px-3 py-2"
        >
          <div className="min-w-0">
            <span className="text-sm font-medium">{field.label}</span>{requiredMark}
            {field.description && <p className="form-hint">{field.description}</p>}
          </div>
          <Switch
            checked={raw === true}
            disabled={disabled}
            ariaLabel={field.label}
            onChange={next => onChange(field.key, next)}
          />
        </div>
      );
    }

    let control: JSX.Element;
    if (field.type === 'segmented' && field.options?.length) {
      control = (
        <div role="radiogroup" aria-label={field.label} className="flex flex-wrap gap-1">
          {field.options.map(option => {
            const active = String(raw ?? '') === option.value;
            return (
              <Button
                key={option.value}
                type="button"
                size="sm"
                variant={active ? 'primary' : 'outline'}
                role="radio"
                aria-checked={active}
                disabled={disabled}
                onClick={() => onChange(field.key, option.value)}
              >
                {option.label}
              </Button>
            );
          })}
        </div>
      );
    } else if (field.type === 'select' && field.options?.length) {
      const current = String(raw ?? '');
      const hasCurrentOption = current === '' || field.options.some(option => option.value === current);
      control = (
        <select
          id={id}
          className="form-input"
          disabled={disabled}
          value={current}
          onChange={event => onChange(field.key, event.target.value)}
        >
          <option value="">{field.placeholder || t('请选择')}</option>
          {!hasCurrentOption && <option value={current}>{current}</option>}
          {field.options.map(option => (
            <option key={option.value} value={option.value}>{option.label}</option>
          ))}
        </select>
      );
    } else if (field.type === 'multiselect') {
      const selected = Array.isArray(raw) ? raw.map(String) : [];
      const options = field.options ?? [];
      const extra = selected
        .filter(value => !options.some(option => option.value === value))
        .map(value => ({ value, label: value }));
      control = (
        <div role="group" aria-label={field.label} className="flex flex-wrap gap-2">
          {[...options, ...extra].map(option => {
            const checked = selected.includes(option.value);
            return (
              <label key={option.value} className="inline-flex items-center gap-1 text-sm">
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={disabled}
                  onChange={() => {
                    const next = checked
                      ? selected.filter(item => item !== option.value)
                      : [...selected, option.value];
                    onChange(field.key, next);
                  }}
                />
                {option.label}
              </label>
            );
          })}
        </div>
      );
    } else if (field.type === 'textarea') {
      const placeholder = hasSavedSecret
        ? t('已加密保存，重新输入可覆盖原内容')
        : field.placeholder || '';
      control = (
        <textarea
          id={id}
          rows={4}
          className="form-input"
          disabled={disabled}
          value={String(raw ?? '')}
          placeholder={placeholder}
          onChange={event => onChange(field.key, event.target.value)}
        />
      );
    } else if (field.type === 'number') {
      control = (
        <div className="flex items-center gap-2">
          <input
            id={id}
            type="number"
            className="form-input"
            disabled={disabled}
            min={field.min ?? undefined}
            max={field.max ?? undefined}
            step="any"
            value={raw === '' || raw === null || raw === undefined ? '' : String(raw)}
            placeholder={field.placeholder || ''}
            onChange={event => {
              const text = event.target.value;
              if (text === '') {
                onChange(field.key, '');
                return;
              }
              const parsed = Number(text);
              onChange(field.key, Number.isFinite(parsed) ? parsed : text);
            }}
          />
          {field.unit && <span className="form-hint">{field.unit}</span>}
        </div>
      );
    } else if (secret) {
      const placeholder = hasSavedSecret
        ? t('已加密保存，留空保持原密码不变')
        : field.placeholder || '';
      control = (
        <PasswordInput
          id={id}
          disabled={disabled}
          autoComplete="new-password"
          value={String(raw ?? '')}
          placeholder={placeholder}
          onChange={event => onChange(field.key, event.target.value)}
        />
      );
    } else {
      control = (
        <input
          id={id}
          type="text"
          className="form-input"
          disabled={disabled}
          value={String(raw ?? '')}
          placeholder={field.placeholder || ''}
          onChange={event => onChange(field.key, event.target.value)}
        />
      );
    }

    return (
      <div key={field.key} data-field-key={field.key} className="flex min-w-0 flex-col gap-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="flex items-center text-sm font-medium">
            <label htmlFor={id}>{field.label}</label>{requiredMark}
          </span>
          {secret ? (hasSavedSecret ? (
            <span className="flex items-center gap-1.5">
              <Badge tone="success">{t('已加密保存')}</Badge>
              {onClearSecret && (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  disabled={disabled}
                  title={t('清除已保存的密钥')}
                  onClick={() => onClearSecret(field.key)}
                >
                  {t('清空')}
                </Button>
              )}
            </span>
          ) : (
            <Badge tone="neutral">{t('加密存储')}</Badge>
          )) : null}
        </div>
        <div className="flex items-start gap-2">
          <div className="min-w-0 flex-1">{control}</div>
          {inlineAction && onTriggerAction && (
            <Button
              type="button"
              size="sm"
              variant={actionButtonVariant(inlineAction)}
              loading={busyActionId === inlineAction.id}
              disabled={disabled || Boolean(busyActionId) || inlineCooldown > 0}
              onClick={() => handleActionClick(inlineAction)}
            >
              {inlineCooldown > 0 ? t('{{n}}s 后重发', { n: inlineCooldown }) : inlineAction.label}
            </Button>
          )}
        </div>
        {field.description && <p className="form-hint">{field.description}</p>}
      </div>
    );
  };

  return (
    <div className="flex min-w-0 flex-col gap-3">
      {statusRows.length > 0 && (
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
          {statusRows.map(item => (
            <div key={item.key} data-status-key={item.key} className="rounded-md border border-hairline px-3 py-2">
              <div className="form-hint">{item.label}</div>
              <div className="mt-0.5 truncate text-sm font-semibold">{statusSummary[item.key] || '—'}</div>
            </div>
          ))}
        </div>
      )}
      {manifest.fields.length === 0 && <p className="form-hint">{t('该任务插件未声明表单字段。')}</p>}
      {basicFields.length > 0 && <div className="flex flex-col gap-3">{basicFields.map(renderField)}</div>}
      {advancedFields.length > 0 && (
        <details className="rounded-md border border-hairline p-3">
          <summary className="cursor-pointer text-sm">{t('高级选项（{{n}} 项）', { n: advancedFields.length })}</summary>
          <div className="mt-3 flex flex-col gap-3">{advancedFields.map(renderField)}</div>
        </details>
      )}
      {outcome && <OutcomePanel outcome={outcome} />}
      {footerActions.length > 0 && onTriggerAction && (
        <div className="flex flex-wrap items-center gap-2 border-t border-hairline pt-3">
          {footerActions.map(action => {
            const cooldown = cooldowns[action.id] ?? 0;
            return (
              <Button
                key={action.id}
                type="button"
                size="sm"
                variant={actionButtonVariant(action)}
                loading={busyActionId === action.id}
                disabled={disabled || Boolean(busyActionId) || cooldown > 0}
                onClick={() => handleActionClick(action)}
              >
                {cooldown > 0 ? t('{{n}}s 后重发', { n: cooldown }) : action.label}
              </Button>
            );
          })}
        </div>
      )}
      {confirmAction && (
        <div
          role="alertdialog"
          aria-label={confirmAction.label}
          className="space-y-2 rounded-md border border-hairline p-3"
        >
          <p className="text-sm">{confirmAction.confirm}</p>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={disabled || Boolean(busyActionId)}
              onClick={() => setConfirmAction(null)}
            >
              {t('取消')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant={actionButtonVariant(confirmAction)}
              disabled={disabled || Boolean(busyActionId)}
              onClick={() => {
                const target = confirmAction;
                setConfirmAction(null);
                void executeAction(target);
              }}
            >
              {t('确认执行')}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
