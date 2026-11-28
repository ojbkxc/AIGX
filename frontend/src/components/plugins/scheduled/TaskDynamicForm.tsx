/**
 * 按插件 `fields` / `actions` / `statusFields` 声明动态渲染的表单。
 *
 * 对齐 Agent2API `ui-shared/task-dynamic-form.tsx`：
 * - 8 种控件：text / password / textarea / number / switch / select / segmented /
 *   multiselect；
 * - `when` 条件显隐（依据同表单其它字段的当前值）；
 * - `group: 'advanced'` 归入可折叠的「高级选项」；
 * - secret 字段永不回显明文：有已存密钥时显示「已加密保存」并提供「清空」；
 * - 按钮支持 footer / inline（attachToField）、confirm 二次确认、cooldownSeconds 冷却。
 *
 * 与上游差异：上游用 Radix 组件，这里用 AIGX 既有 ui 组件 + 少量原生实现
 * （AIGX 无 SegmentedControl / Collapsible / InputGroup），保持视觉一致。
 */
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, ChevronRight, Loader2 } from 'lucide-react';
import ConfirmDialog, { type ConfirmState } from '../../ConfirmDialog';
import { Badge, Button, Input, PasswordInput, Select, Switch, Textarea } from '../../ui';
import type {
  SandboxOutcome,
  TaskActionDef,
  TaskFieldDef,
  TaskPlugin,
} from '../../../types/task-plugins';

function isFieldVisible(
  field: TaskFieldDef,
  values: Record<string, unknown>,
  fields: TaskFieldDef[],
): boolean {
  if (!field.when) return true;
  const source = fields.find((item) => item.key === field.when?.key);
  const raw = values[field.when.key] ?? source?.defaultValue ?? '';
  return String(raw) === field.when.equals;
}

function outcomeTone(outcome: SandboxOutcome): 'success' | 'danger' | 'warning' | 'info' {
  if (!outcome.success || outcome.level === 'error') return 'danger';
  if (outcome.level === 'warning') return 'warning';
  if (outcome.level === 'info') return 'info';
  return 'success';
}

/** 多选控件：选项较多时用芯片勾选，避免原生 multiple select 的可用性缺陷 */
function MultiSelectChips({
  options,
  value,
  disabled,
  onChange,
}: {
  options: Array<{ value: string; label: string }>;
  value: string[];
  disabled?: boolean;
  onChange: (next: string[]) => void;
}): JSX.Element {
  const toggle = (val: string): void => {
    if (disabled) return;
    onChange(value.includes(val) ? value.filter((v) => v !== val) : [...value, val]);
  };
  return (
    <div className="tpf-chips" role="group">
      {options.map((opt) => {
        const active = value.includes(opt.value);
        return (
          <button
            key={opt.value}
            type="button"
            className={`tpf-chip${active ? ' is-active' : ''}`}
            aria-pressed={active}
            disabled={disabled}
            onClick={() => toggle(opt.value)}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

/** 分段控件（2–4 个互斥选项） */
function SegmentedButtons({
  options,
  value,
  disabled,
  onChange,
}: {
  options: Array<{ value: string; label: string }>;
  value: string;
  disabled?: boolean;
  onChange: (next: string) => void;
}): JSX.Element {
  return (
    <div className="pl-seg tpf-seg" role="group">
      {options.map((opt) => (
        <button
          key={opt.value}
          type="button"
          className={`pl-seg-btn${value === opt.value ? ' is-active' : ''}`}
          aria-pressed={value === opt.value}
          disabled={disabled}
          onClick={() => onChange(opt.value)}
        >
          {opt.label}
        </button>
      ))}
    </div>
  );
}

export default function TaskDynamicForm({
  plugin,
  values,
  savedSecrets = {},
  statusSummary = {},
  onChange,
  onClearSecret,
  onTriggerAction,
  busyActionId = '',
  outcome,
  disabled = false,
}: {
  plugin: TaskPlugin;
  values: Record<string, unknown>;
  savedSecrets?: Record<string, boolean>;
  statusSummary?: Record<string, string>;
  onChange: (key: string, value: unknown) => void;
  onClearSecret?: (key: string) => void;
  onTriggerAction?: (action: TaskActionDef) => Promise<void> | void;
  busyActionId?: string;
  outcome?: SandboxOutcome | null;
  disabled?: boolean;
}): JSX.Element {
  const { t } = useTranslation();
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [cooldowns, setCooldowns] = useState<Record<string, number>>({});
  const [confirmState, setConfirmState] = useState<ConfirmState | null>(null);
  const cooldownTimer = useRef<number | null>(null);

  // 冷却倒计时：任一项 > 0 时每秒递减
  useEffect(() => {
    const anyActive = Object.values(cooldowns).some((v) => v > 0);
    if (!anyActive) {
      if (cooldownTimer.current) {
        window.clearInterval(cooldownTimer.current);
        cooldownTimer.current = null;
      }
      return undefined;
    }
    cooldownTimer.current = window.setInterval(() => {
      setCooldowns((prev) => {
        const next: Record<string, number> = {};
        for (const [key, val] of Object.entries(prev)) {
          if (val > 1) next[key] = val - 1;
        }
        return next;
      });
    }, 1000);
    return () => {
      if (cooldownTimer.current) {
        window.clearInterval(cooldownTimer.current);
        cooldownTimer.current = null;
      }
    };
  }, [cooldowns]);

  const visibleFields = plugin.fields.filter((f) => isFieldVisible(f, values, plugin.fields));
  const basicFields = visibleFields.filter((f) => f.group !== 'advanced');
  const advancedFields = visibleFields.filter((f) => f.group === 'advanced');
  const footerActions = plugin.actions.filter((a) => (a.placement ?? 'footer') !== 'inline');

  const executeAction = async (action: TaskActionDef): Promise<void> => {
    if (!onTriggerAction) return;
    if (action.cooldownSeconds && action.cooldownSeconds > 0) {
      setCooldowns((prev) => ({ ...prev, [action.id]: action.cooldownSeconds as number }));
    }
    await onTriggerAction(action);
  };

  const handleActionClick = (action: TaskActionDef): void => {
    if (action.confirm) {
      setConfirmState({
        title: action.label,
        message: action.confirm,
        confirmText: t('确认执行'),
        danger: action.variant === 'destructive',
        onConfirm: () => executeAction(action),
      });
      return;
    }
    void executeAction(action);
  };

  const renderField = (field: TaskFieldDef): JSX.Element => {
    const raw =
      values[field.key] ??
      field.defaultValue ??
      (field.type === 'switch' ? false : field.type === 'multiselect' ? [] : '');
    const inlineAction = plugin.actions.find(
      (a) => a.placement === 'inline' && a.attachToField === field.key,
    );
    const inlineCd = inlineAction ? cooldowns[inlineAction.id] ?? 0 : 0;
    const isSecret = field.secret || field.type === 'password';
    const hasSavedSecret = Boolean(isSecret && savedSecrets[field.key] && !String(raw ?? ''));

    if (field.type === 'switch') {
      return (
        <div key={field.key} className="tpf-switch-row">
          <div className="tpf-switch-label">
            <span className="tpf-label">{field.label}</span>
            {field.description ? <p className="tpf-hint">{field.description}</p> : null}
          </div>
          <Switch
            checked={raw === true}
            disabled={disabled}
            ariaLabel={field.label}
            onChange={(next) => onChange(field.key, next)}
          />
        </div>
      );
    }

    return (
      <div key={field.key} className="tpf-field">
        <div className="tpf-field-head">
          <span className="tpf-label">
            {field.label}
            {field.required ? <span className="tpf-required">*</span> : null}
          </span>
          <span className="tpf-field-badges">
            {hasSavedSecret ? (
              <>
                <Badge tone="success">{t('已加密保存')}</Badge>
                {onClearSecret ? (
                  <button
                    type="button"
                    className="tpf-link-btn"
                    disabled={disabled}
                    onClick={() => onClearSecret(field.key)}
                  >
                    {t('清空')}
                  </button>
                ) : null}
              </>
            ) : isSecret ? (
              <Badge tone="neutral">{t('加密存储')}</Badge>
            ) : null}
          </span>
        </div>

        {field.type === 'segmented' && field.options?.length ? (
          <SegmentedButtons
            options={field.options}
            value={String(raw || field.options[0].value)}
            disabled={disabled}
            onChange={(val) => onChange(field.key, val)}
          />
        ) : field.type === 'select' && field.options?.length ? (
          <Select
            value={String(raw || '')}
            disabled={disabled}
            aria-label={field.label}
            onChange={(e) => onChange(field.key, e.currentTarget.value)}
          >
            <option value="">{field.placeholder || t('请选择')}</option>
            {field.options.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </Select>
        ) : field.type === 'multiselect' && field.options?.length ? (
          <MultiSelectChips
            options={field.options}
            value={Array.isArray(raw) ? raw.map(String) : []}
            disabled={disabled}
            onChange={(val) => onChange(field.key, val)}
          />
        ) : field.type === 'textarea' ? (
          <Textarea
            rows={4}
            disabled={disabled}
            value={String(raw ?? '')}
            aria-label={field.label}
            placeholder={
              hasSavedSecret ? t('已加密保存，重新输入可覆盖原内容') : field.placeholder || ''
            }
            onChange={(e) => onChange(field.key, e.currentTarget.value)}
          />
        ) : field.type === 'password' ? (
          <PasswordInput
            disabled={disabled}
            autoComplete="new-password"
            value={String(raw ?? '')}
            aria-label={field.label}
            placeholder={
              hasSavedSecret ? t('已加密保存，留空保持原密码不变') : field.placeholder || ''
            }
            onChange={(e) => onChange(field.key, e.currentTarget.value)}
          />
        ) : field.type === 'number' ? (
          <div className="tpf-number">
            <Input
              type="number"
              disabled={disabled}
              min={field.min ?? undefined}
              max={field.max ?? undefined}
              step="any"
              aria-label={field.label}
              value={raw === '' || raw === null || raw === undefined ? '' : String(raw)}
              placeholder={field.placeholder || ''}
              onChange={(e) => {
                const text = e.currentTarget.value;
                onChange(field.key, text === '' ? '' : Number(text));
              }}
            />
            {field.unit ? <span className="tpf-unit">{field.unit}</span> : null}
          </div>
        ) : (
          <div className="tpf-text-row">
            <Input
              type="text"
              disabled={disabled}
              aria-label={field.label}
              value={String(raw ?? '')}
              placeholder={field.placeholder || ''}
              onChange={(e) => onChange(field.key, e.currentTarget.value)}
            />
            {inlineAction && onTriggerAction ? (
              <Button
                type="button"
                variant={inlineAction.variant === 'default' ? 'primary' : 'outline'}
                disabled={disabled || Boolean(busyActionId) || inlineCd > 0}
                onClick={() => handleActionClick(inlineAction)}
              >
                {busyActionId === inlineAction.id ? <Loader2 size={13} className="tpf-spin" /> : null}
                {inlineCd > 0
                  ? t('{{n}}s 后重发', { n: inlineCd })
                  : inlineAction.label}
              </Button>
            ) : null}
          </div>
        )}

        {field.description ? <p className="tpf-hint">{field.description}</p> : null}
      </div>
    );
  };

  const qrImg = outcome?.qrImageDataUrl || outcome?.imageDataUrl || '';

  return (
    <div className="tpf-root">
      {plugin.statusFields.length > 0 ? (
        <div className="tpf-status-grid">
          {plugin.statusFields.map((item) => {
            const val = statusSummary[item.key] || '—';
            const bad = /过期|失败|未登录|异常/.test(val);
            const good = /已登录|正常|命中|有效/.test(val);
            return (
              <div key={item.key} className="tpf-status-cell">
                <div className="tpf-status-key">{item.label}</div>
                <div
                  className={`tpf-status-val${bad ? ' is-bad' : good ? ' is-good' : ''}`}
                  title={val}
                >
                  {val}
                </div>
              </div>
            );
          })}
        </div>
      ) : null}

      {basicFields.length > 0 ? (
        <div className="tpf-fields">{basicFields.map(renderField)}</div>
      ) : null}

      {advancedFields.length > 0 ? (
        <div className="tpf-advanced">
          <button
            type="button"
            className="tpf-advanced-trigger"
            aria-expanded={advancedOpen}
            onClick={() => setAdvancedOpen((v) => !v)}
          >
            <span>
              {advancedOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              {t('高级选项（{{n}} 项）', { n: advancedFields.length })}
            </span>
            <span className="tpf-advanced-hint">{advancedOpen ? t('收起') : t('展开')}</span>
          </button>
          {advancedOpen ? (
            <div className="tpf-fields tpf-advanced-body">{advancedFields.map(renderField)}</div>
          ) : null}
        </div>
      ) : null}

      {qrImg ? (
        <div className="tpf-qr">
          <img src={qrImg} alt={t('交互二维码或验证图')} />
          {outcome?.qrText ? <p className="tpf-hint tpf-break">{outcome.qrText}</p> : null}
        </div>
      ) : outcome?.qrText ? (
        <div className="tpf-alert is-info tpf-break">{outcome.qrText}</div>
      ) : null}

      {outcome && (outcome.message || outcome.error) ? (
        <div className={`tpf-alert is-${outcomeTone(outcome)} tpf-break`}>
          {outcome.error || outcome.message}
        </div>
      ) : null}

      {footerActions.length > 0 && onTriggerAction ? (
        <div className="tpf-actions">
          {footerActions.map((action) => {
            const cd = cooldowns[action.id] ?? 0;
            const variant =
              action.variant === 'default'
                ? 'primary'
                : action.variant === 'destructive'
                  ? 'danger'
                  : 'outline';
            return (
              <Button
                key={action.id}
                type="button"
                variant={variant}
                disabled={disabled || Boolean(busyActionId) || cd > 0}
                onClick={() => handleActionClick(action)}
              >
                {busyActionId === action.id ? <Loader2 size={13} className="tpf-spin" /> : null}
                {cd > 0 ? `${action.label} (${cd}s)` : action.label}
              </Button>
            );
          })}
        </div>
      ) : null}

      <ConfirmDialog state={confirmState} onClose={() => setConfirmState(null)} />
    </div>
  );
}
