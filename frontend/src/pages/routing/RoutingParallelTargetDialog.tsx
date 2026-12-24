/**
 * RoutingParallelTargetDialog —— 按目标（模型 / 路由组）快速开关并发请求
 * （对齐 Agent2API v3.7.4 `ui-shared/routing-parallel-dialog.tsx` 的
 * `RoutingParallelTargetDialog`）。
 *
 * 与总览面板 `ParallelRequestsPanel` 的分工（A2A 同口径）：
 * - 本弹窗只改**一个目标**：是否勾选进生效范围 + 可选的本目标独立参数；
 * - 保存时通过 `onSave(targetId, enabled, override)` 原子提交（调用方 rerun
 *   `withTargetOverride` 再 PUT，避免两处各写一份「合并已开目标」的逻辑）。
 *
 * 状态机（诚实提示，不假称已生效）：
 * - 总开关关 → 提示「先开总开关，这里才会生效」（仍然允许预先勾选）；
 * - 可用账号 < 2 → 提示「即使开启也会自动退回单路」；
 * - 独立参数据后端并行校验区间（2–10 路 / 0–20 次补位 / 1–30 秒阈值）就地钳位。
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button, Modal, Switch } from '../../components/ui';
import {
  effectiveParallelFor,
  findTargetOverride,
  isTargetEnabled,
  type ParallelOverride,
  type ParallelSettings,
  type ParallelTargetView,
  type ParallelTriggerMode as TriggerMode,
} from './ParallelRequestsPanel';

const TRIGGER_OPTIONS: Array<[TriggerMode, string]> = [
  ['immediate', '立即同时发起'],
  ['hedged', '首字超时后补发'],
];

function clampInt(raw: string, min: number, max: number, fallback: number): number {
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  const n = Number(trimmed);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

export interface RoutingParallelTargetDialogProps {
  target: Pick<ParallelTargetView, 'id' | 'kind' | 'label' | 'providerCount' | 'accountCount'>;
  settings: ParallelSettings;
  busy?: boolean;
  error?: string;
  onSave(enabled: boolean, override: ParallelOverride | null): void | Promise<void>;
  onOpenOverview?(): void;
  onClose(): void;
}

export function RoutingParallelTargetDialog({
  target,
  settings,
  busy = false,
  error = '',
  onSave,
  onOpenOverview,
  onClose,
}: RoutingParallelTargetDialogProps): JSX.Element {
  const { t } = useTranslation();
  const existing = findTargetOverride(settings, target.id);
  const [enabled, setEnabled] = useState(() => isTargetEnabled(settings, target.id));
  const [mode, setMode] = useState<'inherit' | 'custom'>(existing ? 'custom' : 'inherit');
  const [concurrency, setConcurrency] = useState(existing?.concurrency ?? settings.concurrency);
  const [refillAttempts, setRefillAttempts] = useState(existing?.refillAttempts ?? settings.refillAttempts);
  const [triggerMode, setTriggerMode] = useState<TriggerMode>(existing?.triggerMode ?? settings.triggerMode);
  const [hedgeDelaySeconds, setHedgeDelaySeconds] = useState(existing?.hedgeDelaySeconds ?? settings.hedgeDelaySeconds);

  const effective = effectiveParallelFor(settings, target.id);

  const confirm = (): void => {
    if (!enabled) void onSave(false, null);
    else if (mode === 'inherit') void onSave(true, null);
    else void onSave(true, { concurrency, refillAttempts, triggerMode, hedgeDelaySeconds });
  };

  return (
    <Modal
      open
      onClose={() => {
        if (!busy) onClose();
      }}
      size="md"
      disabledClose={busy}
      title={`${t('并发请求')} · ${target.label}`}
      footer={
        <>
          {onOpenOverview ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="rt-parall-dialog-overview"
              disabled={busy}
              onClick={() => {
                onClose();
                onOpenOverview();
              }}
            >
              {t('前往并发请求总览')}
            </Button>
          ) : null}
          <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
            {t('取消')}
          </Button>
          <Button type="button" variant="primary" disabled={busy} onClick={confirm}>
            {busy ? t('保存中…') : t('确定')}
          </Button>
        </>
      }
    >
      <div className="rt-parall-dialog">
        {!settings.enabled ? (
          <p className="rt-notice rt-notice-warn" role="status">
            {t('全局「并发请求」总开关当前处于关闭状态；开启总开关后，此处的设置才会生效。')}
          </p>
        ) : null}

        <div className="rt-parall-row">
          <div>
            <b>{target.kind === 'group' ? t('为当前路由组启用并发请求') : t('为当前模型启用并发请求')}</b>
            <small>{t('{{p}} 家提供商 · {{a}} 个可用账号', { p: target.providerCount, a: target.accountCount })}</small>
          </div>
          <Switch checked={enabled} onChange={setEnabled} disabled={busy} ariaLabel={t('启用并发请求')} />
        </div>

        {target.accountCount < 2 ? (
          <p className="rt-notice rt-notice-warn" role="status">
            {t('当前仅有 {{n}} 个可用账号，开启后也会自动单路请求，待补充账号后生效。', { n: target.accountCount })}
          </p>
        ) : null}

        {enabled ? (
          <>
            <div className="rt-parall-field">
              <span>{t('参数来源')}</span>
              <div role="radiogroup" aria-label={t('参数来源')} className="rt-parall-seg">
                <button
                  type="button"
                  role="radio"
                  aria-checked={mode === 'inherit'}
                  className={mode === 'inherit' ? 'is-on' : ''}
                  disabled={busy}
                  onClick={() => setMode('inherit')}
                >
                  {t('跟随默认（{{c}} 路 · 补位 {{r}} 次）', { c: settings.concurrency, r: settings.refillAttempts })}
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={mode === 'custom'}
                  className={mode === 'custom' ? 'is-on' : ''}
                  disabled={busy}
                  onClick={() => setMode('custom')}
                >
                  {t('单独设置参数')}
                </button>
              </div>
            </div>

            {mode === 'custom' ? (
              <div className="rt-parall-custom">
                <label className="rt-parall-num">
                  <span>{t('同时发起')}</span>
                  <input
                    className="form-input"
                    type="number"
                    min={2}
                    max={10}
                    value={concurrency}
                    disabled={busy}
                    aria-label={t('同时发起')}
                    onChange={(e) => setConcurrency(clampInt(e.target.value, 2, 10, concurrency))}
                  />
                  <em>{t('路')}</em>
                </label>
                <label className="rt-parall-num">
                  <span>{t('失败补位')}</span>
                  <input
                    className="form-input"
                    type="number"
                    min={0}
                    max={20}
                    value={refillAttempts}
                    disabled={busy}
                    aria-label={t('失败补位')}
                    onChange={(e) => setRefillAttempts(clampInt(e.target.value, 0, 20, refillAttempts))}
                  />
                  <em>{t('次')}</em>
                </label>
                <label className="rt-parall-num">
                  <span>{t('发起时机')}</span>
                  <select
                    className="form-input"
                    value={triggerMode}
                    disabled={busy}
                    aria-label={t('发起时机')}
                    onChange={(e) => setTriggerMode(e.target.value as TriggerMode)}
                  >
                    {TRIGGER_OPTIONS.map(([value, label]) => (
                      <option key={value} value={value}>{t(label)}</option>
                    ))}
                  </select>
                </label>
                {triggerMode === 'hedged' ? (
                  <label className="rt-parall-num">
                    <span>{t('首字等待阈值')}</span>
                    <input
                      className="form-input"
                      type="number"
                      min={1}
                      max={30}
                      value={hedgeDelaySeconds}
                      disabled={busy}
                      aria-label={t('首字等待阈值')}
                      onChange={(e) => setHedgeDelaySeconds(clampInt(e.target.value, 1, 30, hedgeDelaySeconds))}
                    />
                    <em>{t('秒')}</em>
                  </label>
                ) : null}
              </div>
            ) : null}
          </>
        ) : null}

        <p className="form-hint">
          {effective.enabled
            ? t('当前生效：{{n}} 路 · 补位 {{m}} 次{{mode}}', {
                n: effective.concurrency,
                m: effective.refillAttempts,
                mode: effective.isOverride ? t(' · 单独配置') : '',
              })
            : t('当前未生效：总开关未开或此目标未勾选。')}
        </p>

        {error ? (
          <p className="rt-notice rt-notice-warn" role="alert">{error}</p>
        ) : null}
      </div>
    </Modal>
  );
}

export default RoutingParallelTargetDialog;
