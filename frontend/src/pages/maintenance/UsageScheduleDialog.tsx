/**
 * 全局余额自动查询调度弹窗（对齐 A2A `settings-usage-schedule.tsx`）。
 *
 * 读写 `GET / PUT /api/usage-schedule`（扁平 camelCase，无 envelope）。
 * 含四组调度参数：调用后快速补查、空闲账号自动降频、已禁用账号策略、同出口防风控错峰。
 */
import { useEffect, useId, useState } from 'react';
import { Loader2 } from 'lucide-react';
import Button from '../../components/ui/Button';
import Modal from '../../components/ui/Modal';
import Switch from '../../components/ui/Switch';
import { api } from '../../api';
import {
  USAGE_SCHEDULE_DEFAULTS,
  type UsageScheduleDisabledMode,
  type UsageScheduleSettings,
} from '../../api/endpoints/usageSchedule';
import type { T } from './format';

type NumericKey = Exclude<
  keyof UsageScheduleSettings,
  'activeRecheckEnabled' | 'idleThrottleEnabled' | 'disabledMode' | 'sharedEgressStaggerEnabled'
>;

interface NumberRule {
  key: NumericKey;
  label: string;
  min: number;
  max: number;
  unit: string;
}

const ACTIVE_RULES: NumberRule[] = [
  { key: 'activeWindowMinutes', label: '活跃时间窗口', min: 1, max: 1440, unit: '分钟' },
  { key: 'activeRecheckSeconds', label: '调用后补查间隔', min: 30, max: 3600, unit: '秒' },
  { key: 'activeSettleSeconds', label: '调用落账缓冲', min: 0, max: 300, unit: '秒' },
];

const IDLE_RULES: NumberRule[] = [
  { key: 'idleMinIntervalMinutes', label: '空闲最短刷新间隔', min: 1, max: 1440, unit: '分钟' },
  { key: 'sharedEgressIdleMinMinutes', label: '同出口空闲最短间隔', min: 1, max: 1440, unit: '分钟' },
];

const DISABLED_RULE: NumberRule = {
  key: 'disabledMinIntervalMinutes',
  label: '已禁用账号最短间隔',
  min: 1,
  max: 1440,
  unit: '分钟',
};

const STAGGER_RULE: NumberRule = {
  key: 'sharedEgressStaggerSeconds',
  label: '同出口错峰间隔',
  min: 5,
  max: 600,
  unit: '秒',
};

const ALL_NUMBER_RULES: NumberRule[] = [...ACTIVE_RULES, ...IDLE_RULES, DISABLED_RULE, STAGGER_RULE];

function toStrings(settings: UsageScheduleSettings): Record<NumericKey, string> {
  return {
    activeWindowMinutes: String(settings.activeWindowMinutes),
    activeRecheckSeconds: String(settings.activeRecheckSeconds),
    activeSettleSeconds: String(settings.activeSettleSeconds),
    idleMinIntervalMinutes: String(settings.idleMinIntervalMinutes),
    sharedEgressIdleMinMinutes: String(settings.sharedEgressIdleMinMinutes),
    disabledMinIntervalMinutes: String(settings.disabledMinIntervalMinutes),
    sharedEgressStaggerSeconds: String(settings.sharedEgressStaggerSeconds),
  };
}

function parseBoundInt(raw: string, min: number, max: number): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const num = Number(trimmed);
  return num >= min && num <= max ? num : null;
}

interface Props {
  t: T;
  onClose(): void;
  notify(message: string, tone?: 'success' | 'error'): void;
}

export default function UsageScheduleDialog({ t, onClose, notify }: Props): JSX.Element {
  const formId = useId();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState<UsageScheduleSettings>(USAGE_SCHEDULE_DEFAULTS);
  const [draft, setDraft] = useState<UsageScheduleSettings>(USAGE_SCHEDULE_DEFAULTS);
  const [rawNumbers, setRawNumbers] = useState<Record<NumericKey, string>>(() => toStrings(USAGE_SCHEDULE_DEFAULTS));

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError('');
    api.getUsageSchedule()
      .then((res) => {
        if (!alive) return;
        const merged: UsageScheduleSettings = { ...USAGE_SCHEDULE_DEFAULTS, ...res };
        setSaved(merged);
        setDraft(merged);
        setRawNumbers(toStrings(merged));
      })
      .catch((cause) => {
        if (!alive) return;
        setError(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => { alive = false; };
  }, []);

  const resetDefaults = (): void => {
    setDraft(USAGE_SCHEDULE_DEFAULTS);
    setRawNumbers(toStrings(USAGE_SCHEDULE_DEFAULTS));
    setError('');
  };

  const renderNumberRow = (rule: NumberRule): JSX.Element => (
    <label key={rule.key} className="mm-setting-row mm-usage-row">
      <span>{t(rule.label)}</span>
      <span className="mm-setting-unit">
        <input
          type="number"
          className="form-input mm-usage-num"
          min={rule.min}
          max={rule.max}
          step={1}
          disabled={saving}
          aria-label={t(rule.label)}
          value={rawNumbers[rule.key]}
          onChange={(event) => {
            const value = event.currentTarget.value;
            setRawNumbers((prev) => ({ ...prev, [rule.key]: value }));
          }}
        />
        <span>{t(rule.unit)}</span>
      </span>
    </label>
  );

  const save = async (): Promise<void> => {
    if (saving || loading) return;
    const activeRules = new Set<NumericKey>();
    if (draft.activeRecheckEnabled) ACTIVE_RULES.forEach((rule) => activeRules.add(rule.key));
    if (draft.idleThrottleEnabled) IDLE_RULES.forEach((rule) => activeRules.add(rule.key));
    if (draft.disabledMode === 'throttle') activeRules.add(DISABLED_RULE.key);
    if (draft.sharedEgressStaggerEnabled) activeRules.add(STAGGER_RULE.key);

    const parsedValues: Partial<Record<NumericKey, number>> = {};
    for (const rule of ALL_NUMBER_RULES) {
      if (!activeRules.has(rule.key)) continue;
      const value = parseBoundInt(rawNumbers[rule.key], rule.min, rule.max);
      if (value === null) {
        setError(t('{{name}}必须是 {{min}}–{{max}} {{unit}}的整数', {
          name: t(rule.label),
          min: rule.min,
          max: rule.max,
          unit: t(rule.unit),
        }));
        return;
      }
      parsedValues[rule.key] = value;
    }

    const patch: Partial<UsageScheduleSettings> = {};
    if (draft.activeRecheckEnabled !== saved.activeRecheckEnabled) patch.activeRecheckEnabled = draft.activeRecheckEnabled;
    if (draft.idleThrottleEnabled !== saved.idleThrottleEnabled) patch.idleThrottleEnabled = draft.idleThrottleEnabled;
    if (draft.disabledMode !== saved.disabledMode) patch.disabledMode = draft.disabledMode;
    if (draft.sharedEgressStaggerEnabled !== saved.sharedEgressStaggerEnabled) patch.sharedEgressStaggerEnabled = draft.sharedEgressStaggerEnabled;
    for (const rule of ALL_NUMBER_RULES) {
      const next = parsedValues[rule.key];
      if (next !== undefined && next !== saved[rule.key]) {
        patch[rule.key] = next;
      }
    }

    if (Object.keys(patch).length === 0) {
      notify(t('额度查询调度已保存'));
      onClose();
      return;
    }

    setSaving(true);
    setError('');
    try {
      const updated = await api.updateUsageSchedule(patch);
      const merged: UsageScheduleSettings = { ...USAGE_SCHEDULE_DEFAULTS, ...updated };
      setSaved(merged);
      setDraft(merged);
      setRawNumbers(toStrings(merged));
      notify(t('额度查询调度已保存'));
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      title={t('额度查询调度')}
      ariaLabel={t('额度查询调度')}
      disabledClose={saving}
      footer={
        <>
          <Button type="button" variant="outline" size="sm" className="mm-push" disabled={loading || saving} onClick={resetDefaults}>
            {t('恢复默认')}
          </Button>
          <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={onClose}>{t('取消')}</Button>
          <Button type="submit" form={formId} size="sm" disabled={loading || saving}>
            {saving ? t('保存中…') : t('保存设置')}
          </Button>
        </>
      }
    >
      <form id={formId} noValidate className="mm-settings-form" onSubmit={(event) => { event.preventDefault(); void save(); }}>
        <p className="mm-muted">{t('控制全局账号额度自动巡检节奏，保存后下一轮巡检（最多 60 秒内）生效。')}</p>
        {error ? <div className="mm-alert" role="alert">{error}</div> : null}
        {loading ? (
          <div className="mm-loading"><Loader2 size={14} className="mm-spin" />{t('正在读取调度配置…')}</div>
        ) : (
          <div className="mm-setting-group mm-usage-groups">
            <div className="mm-setting">
              <div className="mm-setting-heading">
                <div>
                  <h3>{t('调用后快速补查')}</h3>
                  <p>{t('近期有真实调用的账号自动缩短查额度间隔，避免账面余额滞后。')}</p>
                </div>
                <Switch
                  checked={draft.activeRecheckEnabled}
                  disabled={saving}
                  ariaLabel={t('调用后快速补查')}
                  onChange={(activeRecheckEnabled) => setDraft((prev) => ({ ...prev, activeRecheckEnabled }))}
                />
              </div>
              {draft.activeRecheckEnabled ? (
                <div className="mm-setting-extra mm-usage-fields">
                  {ACTIVE_RULES.map(renderNumberRow)}
                </div>
              ) : null}
            </div>

            <div className="mm-setting mm-divided">
              <div className="mm-setting-heading">
                <div>
                  <h3>{t('空闲账号自动降频')}</h3>
                  <p>{t('长时间无调用的启用账号拉长探测周期，降低上游风控与无效请求。')}</p>
                </div>
                <Switch
                  checked={draft.idleThrottleEnabled}
                  disabled={saving}
                  ariaLabel={t('空闲账号自动降频')}
                  onChange={(idleThrottleEnabled) => setDraft((prev) => ({ ...prev, idleThrottleEnabled }))}
                />
              </div>
              {draft.idleThrottleEnabled ? (
                <div className="mm-setting-extra mm-usage-fields">
                  {IDLE_RULES.map(renderNumberRow)}
                </div>
              ) : null}
            </div>

            <div className="mm-setting mm-divided">
              <div className="mm-setting-heading">
                <div>
                  <h3>{t('已禁用账号策略')}</h3>
                  <p>{t('控制已停用账号是否继续自动查询额度及最短间隔。')}</p>
                </div>
                <select
                  className="form-input mm-select"
                  aria-label={t('已禁用账号策略')}
                  disabled={saving}
                  value={draft.disabledMode}
                  onChange={(event) => setDraft((prev) => ({
                    ...prev,
                    disabledMode: event.currentTarget.value as UsageScheduleDisabledMode,
                  }))}
                >
                  <option value="throttle">{t('降频查询')}</option>
                  <option value="followAccount">{t('跟随账号间隔')}</option>
                  <option value="skip">{t('不自动查询')}</option>
                </select>
              </div>
              {draft.disabledMode === 'throttle' ? (
                <div className="mm-setting-extra mm-usage-fields">
                  {renderNumberRow(DISABLED_RULE)}
                </div>
              ) : null}
            </div>

            <div className="mm-setting mm-divided">
              <div className="mm-setting-heading">
                <div>
                  <h3>{t('同出口防风控错峰')}</h3>
                  <p>{t('共用同一代理或出口 IP 的账号在探测额度时自动错开最小间隔。')}</p>
                </div>
                <Switch
                  checked={draft.sharedEgressStaggerEnabled}
                  disabled={saving}
                  ariaLabel={t('同出口防风控错峰')}
                  onChange={(sharedEgressStaggerEnabled) => setDraft((prev) => ({ ...prev, sharedEgressStaggerEnabled }))}
                />
              </div>
              {draft.sharedEgressStaggerEnabled ? (
                <div className="mm-setting-extra mm-usage-fields">
                  {renderNumberRow(STAGGER_RULE)}
                </div>
              ) : null}
            </div>
          </div>
        )}
      </form>
    </Modal>
  );
}
