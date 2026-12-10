// 余额查询调度（系统设置 → 网关 → 余额查询调度）。
//
// 对照云端 beta 的全局 usage schedule：账号池的余额自动查询不再只按账号
// 自身间隔轮询，而是按「活跃度分级 + 同出口错峰」做全局节流：
//   · 活跃补查：最近有模型调用的账号，等待落账缓冲后优先补查一次，保证余额
//     限制器读数新鲜；
//   · 空闲降频：长期无调用（以及多账号共用同一出口）的账号降到长间隔队列，
//     避免无意义轮询；
//   · 禁用账号策略：降频 / 跟随自身间隔 / 完全不查；
//   · 同出口错峰：同一出口（直连/同一代理）的多账号，后台探测串行错峰，
//     降低被上游风控的概率。
//
// 契约：GET/PUT /api/usage-schedule（管理员），扁平 camelCase 11 字段、无 envelope；
// PUT 可只带改动字段，返回合并后的完整对象。数值范围与缺省值见
// api/endpoints/usageSchedule.ts（键名照抄云端）。
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api';
import { useToast } from './Toast';
import { Switch } from './ui';
import {
  USAGE_SCHEDULE_DEFAULTS,
  type UsageScheduleDisabledMode,
  type UsageScheduleSettings,
} from '../api/endpoints/usageSchedule';

type BoolKey = 'activeRecheckEnabled' | 'idleThrottleEnabled' | 'sharedEgressStaggerEnabled';
type NumKey =
  | 'activeWindowMinutes'
  | 'activeRecheckSeconds'
  | 'activeSettleSeconds'
  | 'idleMinIntervalMinutes'
  | 'sharedEgressIdleMinMinutes'
  | 'disabledMinIntervalMinutes'
  | 'sharedEgressStaggerSeconds';

interface NumFieldSpec {
  key: NumKey;
  labelKey: string;
  hintKey: string;
  min: number;
  max: number;
  /** 所属开关：开关关闭时该输入禁用置灰 */
  gate: BoolKey | null;
  /** 仅当 disabledMode 为该值时可用；缺省 = 始终可用 */
  disabledModeOnly?: 'throttle';
}

const NUM_FIELDS: NumFieldSpec[] = [
  {
    key: 'activeWindowMinutes',
    labelKey: '活跃窗口（分钟）',
    hintKey: '最近这段时间内有过模型调用的账号视为「活跃」，优先核对余额。范围 1~1440，默认 10。',
    min: 1,
    max: 1440,
    gate: 'activeRecheckEnabled',
  },
  {
    key: 'activeRecheckSeconds',
    labelKey: '活跃补查间隔（秒）',
    hintKey: '活跃账号在模型调用后补查余额的最小间隔。范围 30~3600，默认 60。',
    min: 30,
    max: 3600,
    gate: 'activeRecheckEnabled',
  },
  {
    key: 'activeSettleSeconds',
    labelKey: '落账缓冲（秒）',
    hintKey: '模型调用结束后等待上游账单落账的缓冲，避免查到旧余额。范围 0~300，默认 10。',
    min: 0,
    max: 300,
    gate: 'activeRecheckEnabled',
  },
  {
    key: 'idleMinIntervalMinutes',
    labelKey: '空闲账号最小间隔（分钟）',
    hintKey: '长时间无调用的启用账号至少隔这么久才查一次余额。范围 1~1440，默认 10。',
    min: 1,
    max: 1440,
    gate: 'idleThrottleEnabled',
  },
  {
    key: 'sharedEgressIdleMinMinutes',
    labelKey: '共享出口空闲间隔（分钟）',
    hintKey: '多账号共用同一出口（直连或同一代理）时，空闲账号进一步降到该间隔。范围 1~1440，默认 15。',
    min: 1,
    max: 1440,
    gate: 'idleThrottleEnabled',
  },
  {
    key: 'disabledMinIntervalMinutes',
    labelKey: '禁用账号最小间隔（分钟）',
    hintKey: '禁用账号在「降频」策略下的最小刷新间隔。范围 1~1440，默认 20。',
    min: 1,
    max: 1440,
    gate: null,
    disabledModeOnly: 'throttle',
  },
  {
    key: 'sharedEgressStaggerSeconds',
    labelKey: '同出口错峰间隔（秒）',
    hintKey: '同一出口的多账号，相邻两次后台探测的最小间隔。范围 5~600，默认 10。',
    min: 5,
    max: 600,
    gate: 'sharedEgressStaggerEnabled',
  },
];

const DISABLED_MODES: Array<{ value: UsageScheduleDisabledMode; labelKey: string }> = [
  { value: 'throttle', labelKey: '降频（按最小间隔）' },
  { value: 'followAccount', labelKey: '跟随账号自身间隔' },
  { value: 'skip', labelKey: '不查询' },
];

interface FormState {
  activeRecheckEnabled: boolean;
  idleThrottleEnabled: boolean;
  sharedEgressStaggerEnabled: boolean;
  disabledMode: UsageScheduleDisabledMode;
  activeWindowMinutes: string;
  activeRecheckSeconds: string;
  activeSettleSeconds: string;
  idleMinIntervalMinutes: string;
  sharedEgressIdleMinMinutes: string;
  disabledMinIntervalMinutes: string;
  sharedEgressStaggerSeconds: string;
}

const EMPTY_FORM: FormState = {
  activeRecheckEnabled: USAGE_SCHEDULE_DEFAULTS.activeRecheckEnabled,
  idleThrottleEnabled: USAGE_SCHEDULE_DEFAULTS.idleThrottleEnabled,
  sharedEgressStaggerEnabled: USAGE_SCHEDULE_DEFAULTS.sharedEgressStaggerEnabled,
  disabledMode: USAGE_SCHEDULE_DEFAULTS.disabledMode,
  activeWindowMinutes: String(USAGE_SCHEDULE_DEFAULTS.activeWindowMinutes),
  activeRecheckSeconds: String(USAGE_SCHEDULE_DEFAULTS.activeRecheckSeconds),
  activeSettleSeconds: String(USAGE_SCHEDULE_DEFAULTS.activeSettleSeconds),
  idleMinIntervalMinutes: String(USAGE_SCHEDULE_DEFAULTS.idleMinIntervalMinutes),
  sharedEgressIdleMinMinutes: String(USAGE_SCHEDULE_DEFAULTS.sharedEgressIdleMinMinutes),
  disabledMinIntervalMinutes: String(USAGE_SCHEDULE_DEFAULTS.disabledMinIntervalMinutes),
  sharedEgressStaggerSeconds: String(USAGE_SCHEDULE_DEFAULTS.sharedEgressStaggerSeconds),
};

/** 响应兜底：缺字段按契约缺省补齐（旧后端/半上线时的降级形态） */
function normalize(payload: Partial<UsageScheduleSettings> | null | undefined): UsageScheduleSettings {
  const d = USAGE_SCHEDULE_DEFAULTS;
  const p = payload ?? {};
  const bool = (v: unknown, fallback: boolean): boolean => (typeof v === 'boolean' ? v : fallback);
  const num = (v: unknown, fallback: number): number =>
    (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
  const mode = p.disabledMode === 'followAccount' || p.disabledMode === 'skip' || p.disabledMode === 'throttle'
    ? p.disabledMode
    : d.disabledMode;
  return {
    activeRecheckEnabled: bool(p.activeRecheckEnabled, d.activeRecheckEnabled),
    activeWindowMinutes: num(p.activeWindowMinutes, d.activeWindowMinutes),
    activeRecheckSeconds: num(p.activeRecheckSeconds, d.activeRecheckSeconds),
    activeSettleSeconds: num(p.activeSettleSeconds, d.activeSettleSeconds),
    idleThrottleEnabled: bool(p.idleThrottleEnabled, d.idleThrottleEnabled),
    idleMinIntervalMinutes: num(p.idleMinIntervalMinutes, d.idleMinIntervalMinutes),
    sharedEgressIdleMinMinutes: num(p.sharedEgressIdleMinMinutes, d.sharedEgressIdleMinMinutes),
    disabledMode: mode,
    disabledMinIntervalMinutes: num(p.disabledMinIntervalMinutes, d.disabledMinIntervalMinutes),
    sharedEgressStaggerEnabled: bool(p.sharedEgressStaggerEnabled, d.sharedEgressStaggerEnabled),
    sharedEgressStaggerSeconds: num(p.sharedEgressStaggerSeconds, d.sharedEgressStaggerSeconds),
  };
}

export default function UsageSchedulePanel(): JSX.Element {
  const { t } = useTranslation();
  const addToast = useToast();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const [error, setError] = useState('');
  const [form, setForm] = useState<FormState>(EMPTY_FORM);

  const applyPayload = useCallback((payload: Partial<UsageScheduleSettings> | null | undefined): void => {
    const d = normalize(payload);
    setForm({
      activeRecheckEnabled: d.activeRecheckEnabled,
      idleThrottleEnabled: d.idleThrottleEnabled,
      sharedEgressStaggerEnabled: d.sharedEgressStaggerEnabled,
      disabledMode: d.disabledMode,
      activeWindowMinutes: String(d.activeWindowMinutes),
      activeRecheckSeconds: String(d.activeRecheckSeconds),
      activeSettleSeconds: String(d.activeSettleSeconds),
      idleMinIntervalMinutes: String(d.idleMinIntervalMinutes),
      sharedEgressIdleMinMinutes: String(d.sharedEgressIdleMinMinutes),
      disabledMinIntervalMinutes: String(d.disabledMinIntervalMinutes),
      sharedEgressStaggerSeconds: String(d.sharedEgressStaggerSeconds),
    });
  }, []);

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    setError('');
    try {
      applyPayload(await api.getUsageSchedule());
      setUnavailable(false);
    } catch (err) {
      const status = (err as { status?: number }).status;
      if (status === 404 || status === 501) {
        setUnavailable(true);
      } else {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setLoading(false);
    }
  }, [applyPayload]);

  useEffect(() => {
    void load();
  }, [load]);

  const save = async (): Promise<void> => {
    setError('');
    const payload: UsageScheduleSettings = {
      activeRecheckEnabled: form.activeRecheckEnabled,
      idleThrottleEnabled: form.idleThrottleEnabled,
      sharedEgressStaggerEnabled: form.sharedEgressStaggerEnabled,
      disabledMode: form.disabledMode,
      activeWindowMinutes: 0,
      activeRecheckSeconds: 0,
      activeSettleSeconds: 0,
      idleMinIntervalMinutes: 0,
      sharedEgressIdleMinMinutes: 0,
      disabledMinIntervalMinutes: 0,
      sharedEgressStaggerSeconds: 0,
    };
    for (const field of NUM_FIELDS) {
      const raw = form[field.key].trim();
      const num = Number(raw);
      if (raw === '' || !Number.isInteger(num) || num < field.min || num > field.max) {
        setError(t('{{label}}需在 {{min}}~{{max}} 之间', {
          label: t(field.labelKey),
          min: field.min,
          max: field.max,
        }));
        return;
      }
      payload[field.key] = num;
    }
    setSaving(true);
    try {
      applyPayload(await api.updateUsageSchedule(payload));
      addToast(t('余额查询调度已保存'));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const setBool = (key: BoolKey, value: boolean): void => {
    setForm((prev) => ({ ...prev, [key]: value }));
  };

  const isFieldDisabled = (field: NumFieldSpec): boolean => {
    if (saving) return true;
    if (field.disabledModeOnly && form.disabledMode !== field.disabledModeOnly) return true;
    if (field.gate && !form[field.gate]) return true;
    return false;
  };

  return (
    <div className="card" style={{ marginTop: 16 }}>
      <div className="card-header">
        <h2>{t('余额查询调度')}</h2>
        <p className="card-subtitle">
          {t('账号池余额自动查询的全局节奏：活跃账号优先补查、空闲账号降频、禁用账号按策略刷新、同出口自动错峰，降低无意义轮询与上游风控风险。')}
        </p>
      </div>
      <div className="card-body">
        {error && <div className="error-message">{error}</div>}
        {unavailable ? (
          <div className="settings-state">{t('后端未就绪：/api/usage-schedule 端点尚未接线，此项暂不可用。')}</div>
        ) : loading ? (
          <div className="empty-state"><p>{t('加载中...')}</p></div>
        ) : (
          <div className="settings-form">
            {/* 活跃补查 */}
            <div className="form-group">
              <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <Switch
                  checked={form.activeRecheckEnabled}
                  onChange={(v) => setBool('activeRecheckEnabled', v)}
                  disabled={saving}
                  ariaLabel={t('活跃补查')}
                />
                {t('活跃补查')}
              </label>
              <span className="form-hint">
                {t('最近有模型调用的账号优先补查余额，保证余额限制器读数准确；关闭后所有账号只按自身间隔轮询。')}
              </span>
            </div>
            {NUM_FIELDS.filter((f) => f.gate === 'activeRecheckEnabled').map((field) => (
              <div key={field.key} className="form-group" style={{ maxWidth: 320 }}>
                <label htmlFor={`usage-sched-${field.key}`}>{t(field.labelKey)}</label>
                <input
                  id={`usage-sched-${field.key}`}
                  className="form-input"
                  type="number"
                  min={field.min}
                  max={field.max}
                  value={form[field.key]}
                  disabled={isFieldDisabled(field)}
                  onChange={(e) => setForm((prev) => ({ ...prev, [field.key]: e.target.value }))}
                />
                <span className="form-hint">{t(field.hintKey)}</span>
              </div>
            ))}

            {/* 空闲降频 */}
            <div className="form-group" style={{ marginTop: 8 }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <Switch
                  checked={form.idleThrottleEnabled}
                  onChange={(v) => setBool('idleThrottleEnabled', v)}
                  disabled={saving}
                  ariaLabel={t('空闲降频')}
                />
                {t('空闲降频')}
              </label>
              <span className="form-hint">
                {t('长期无模型调用的账号降到长间隔队列；关闭后空闲账号仍按自身间隔轮询。')}
              </span>
            </div>
            {NUM_FIELDS.filter((f) => f.gate === 'idleThrottleEnabled').map((field) => (
              <div key={field.key} className="form-group" style={{ maxWidth: 320 }}>
                <label htmlFor={`usage-sched-${field.key}`}>{t(field.labelKey)}</label>
                <input
                  id={`usage-sched-${field.key}`}
                  className="form-input"
                  type="number"
                  min={field.min}
                  max={field.max}
                  value={form[field.key]}
                  disabled={isFieldDisabled(field)}
                  onChange={(e) => setForm((prev) => ({ ...prev, [field.key]: e.target.value }))}
                />
                <span className="form-hint">{t(field.hintKey)}</span>
              </div>
            ))}

            {/* 禁用账号策略 */}
            <div className="form-group" style={{ maxWidth: 320, marginTop: 8 }}>
              <label htmlFor="usage-sched-disabled-mode">{t('禁用账号策略')}</label>
              <select
                id="usage-sched-disabled-mode"
                className="form-input"
                value={form.disabledMode}
                disabled={saving}
                onChange={(e) => setForm((prev) => ({
                  ...prev,
                  disabledMode: e.target.value as UsageScheduleDisabledMode,
                }))}
              >
                {DISABLED_MODES.map((m) => (
                  <option key={m.value} value={m.value}>{t(m.labelKey)}</option>
                ))}
              </select>
              <span className="form-hint">
                {t('禁用账号的后台余额刷新方式：降频按下方最小间隔执行；跟随账号自身间隔可保持读数新鲜；不查询最省上游请求。')}
              </span>
            </div>
            {NUM_FIELDS.filter((f) => f.disabledModeOnly).map((field) => (
              <div key={field.key} className="form-group" style={{ maxWidth: 320 }}>
                <label htmlFor={`usage-sched-${field.key}`}>{t(field.labelKey)}</label>
                <input
                  id={`usage-sched-${field.key}`}
                  className="form-input"
                  type="number"
                  min={field.min}
                  max={field.max}
                  value={form[field.key]}
                  disabled={isFieldDisabled(field)}
                  onChange={(e) => setForm((prev) => ({ ...prev, [field.key]: e.target.value }))}
                />
                <span className="form-hint">{t(field.hintKey)}</span>
              </div>
            ))}

            {/* 同出口错峰 */}
            <div className="form-group" style={{ marginTop: 8 }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <Switch
                  checked={form.sharedEgressStaggerEnabled}
                  onChange={(v) => setBool('sharedEgressStaggerEnabled', v)}
                  disabled={saving}
                  ariaLabel={t('同出口错峰')}
                />
                {t('同出口错峰')}
              </label>
              <span className="form-hint">
                {t('多账号共用同一出口（直连或同一代理）时，后台探测按出口串行错峰，避免同一 IP 高频访问触发上游风控。')}
              </span>
            </div>
            {NUM_FIELDS.filter((f) => f.gate === 'sharedEgressStaggerEnabled').map((field) => (
              <div key={field.key} className="form-group" style={{ maxWidth: 320 }}>
                <label htmlFor={`usage-sched-${field.key}`}>{t(field.labelKey)}</label>
                <input
                  id={`usage-sched-${field.key}`}
                  className="form-input"
                  type="number"
                  min={field.min}
                  max={field.max}
                  value={form[field.key]}
                  disabled={isFieldDisabled(field)}
                  onChange={(e) => setForm((prev) => ({ ...prev, [field.key]: e.target.value }))}
                />
                <span className="form-hint">{t(field.hintKey)}</span>
              </div>
            ))}

            <div className="settings-actions">
              <button className="btn btn-primary" onClick={() => void save()} disabled={saving}>
                {saving ? t('保存中...') : t('保存更改')}
              </button>
              <button className="btn btn-secondary" style={{ marginLeft: 8 }} onClick={() => void load()} disabled={saving}>
                {t('刷新')}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
