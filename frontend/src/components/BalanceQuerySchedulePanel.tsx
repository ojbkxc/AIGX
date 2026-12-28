import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api';
import { useToast } from '../components/Toast';
import Switch from '../components/ui/Switch';
import type { UsageScheduleSettings, UsageScheduleDisabledMode } from '../api/endpoints/usageSchedule';

/**
 * 余额自动查询全局调度（系统设置 → 网关 → 余额查询调度）
 *
 * 对照 Agent2API `settings-usage-schedule.tsx` 的设置内「余额自动查询全局调度策略」面板。
 * 后端 `GET/PUT /api/usage-schedule`（扁平 camelCase，无 envelope）已就绪，
 * 此前仅账号页（`AccountUsageSchedule`）使用，设置页无入口。
 *
 * 这里展示全局调度的关键字段，按组保存；只提交改动字段，后端合并后返回完整对象。
 * 不做假降级：后端未就绪会抛错，界面如实显示错误，不伪装「需更新服务端」。
 */

const DISABLED_MODES: Array<{ value: UsageScheduleDisabledMode; labelKey: string }> = [
  { value: 'throttle', labelKey: '降频' },
  { value: 'followAccount', labelKey: '跟随账号间隔' },
  { value: 'skip', labelKey: '不查询' },
];

export default function BalanceQuerySchedulePanel(): JSX.Element {
  const { t } = useTranslation();
  const addToast = useToast();
  const [config, setConfig] = useState<UsageScheduleSettings | null>(null);
  const [draft, setDraft] = useState<UsageScheduleSettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const load = async () => {
    setLoading(true);
    setError('');
    try {
      const next = await api.getUsageSchedule();
      setConfig(next);
      setDraft(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const patch = <K extends keyof UsageScheduleSettings>(field: K, value: UsageScheduleSettings[K]) => {
    setDraft((prev) => (prev ? { ...prev, [field]: value } : prev));
  };

  const dirty = (): boolean =>
    !!config && !!draft && JSON.stringify(config) !== JSON.stringify(draft);

  const save = async () => {
    if (!draft || saving) return;
    setSaving(true);
    setError('');
    try {
      // 只提交改动字段（后端 PUT 支持部分更新，返回合并后的完整对象）。
      const delta: Partial<UsageScheduleSettings> = {};
      if (!config || draft.activeRecheckEnabled !== config.activeRecheckEnabled) delta.activeRecheckEnabled = draft.activeRecheckEnabled;
      if (!config || draft.activeWindowMinutes !== config.activeWindowMinutes) delta.activeWindowMinutes = draft.activeWindowMinutes;
      if (!config || draft.activeRecheckSeconds !== config.activeRecheckSeconds) delta.activeRecheckSeconds = draft.activeRecheckSeconds;
      if (!config || draft.activeSettleSeconds !== config.activeSettleSeconds) delta.activeSettleSeconds = draft.activeSettleSeconds;
      if (!config || draft.idleThrottleEnabled !== config.idleThrottleEnabled) delta.idleThrottleEnabled = draft.idleThrottleEnabled;
      if (!config || draft.idleMinIntervalMinutes !== config.idleMinIntervalMinutes) delta.idleMinIntervalMinutes = draft.idleMinIntervalMinutes;
      if (!config || draft.disabledMode !== config.disabledMode) delta.disabledMode = draft.disabledMode;
      if (!config || draft.disabledMinIntervalMinutes !== config.disabledMinIntervalMinutes) delta.disabledMinIntervalMinutes = draft.disabledMinIntervalMinutes;
      if (!config || draft.sharedEgressStaggerEnabled !== config.sharedEgressStaggerEnabled) delta.sharedEgressStaggerEnabled = draft.sharedEgressStaggerEnabled;
      if (!config || draft.sharedEgressStaggerSeconds !== config.sharedEgressStaggerSeconds) delta.sharedEgressStaggerSeconds = draft.sharedEgressStaggerSeconds;
      if (Object.keys(delta).length === 0) {
        setSaving(false);
        return;
      }
      const saved = await api.updateUsageSchedule(delta);
      setConfig(saved);
      setDraft(saved);
      addToast(t('余额查询调度已保存'));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return <div className="loading">{t('加载余额查询调度')}</div>;
  }

  if (error && !config) {
    return (
      <div className="card">
        <div className="card-body">
          <div className="error-message" role="alert">{error}</div>
          <button type="button" className="btn btn-outline btn-sm" onClick={() => void load()}>
            {t('重新读取')}
          </button>
        </div>
      </div>
    );
  }

  if (!draft) return <div className="loading">{t('加载余额查询调度')}</div>;

  return (
    <div className="card">
      <div className="card-header">
        <h2>{t('余额查询调度')}</h2>
        <p className="card-subtitle">
          {t('全局控制各账号余额自动查询的节奏：活跃账号补查、空闲账号降频、禁用账号策略与同出口错峰。保存后对下一个调度轮次生效。')}
        </p>
      </div>
      <div className="card-body">
        {error && <div className="error-message" role="alert">{error}</div>}

        <div className="settings-form">
          <div className="form-group">
            <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Switch checked={draft.activeRecheckEnabled} onChange={(v) => patch('activeRecheckEnabled', v)} />
              {t('活跃账号定向补查')}
            </label>
            <span className="form-hint">{t('近期调用过的账号在调用后补查余额，避免额度用尽才发现。')}</span>
          </div>
          <div className="form-group" style={{ maxWidth: 280 }}>
            <label htmlFor="bqs-active-window">{t('近期判定窗口（分钟）')}</label>
            <input
              id="bqs-active-window"
              className="form-input"
              type="number"
              min={1}
              max={1440}
              value={draft.activeWindowMinutes}
              onChange={(e) => patch('activeWindowMinutes', Number(e.target.value))}
            />
            <span className="form-hint">{t('1–1440，判定账号是否属于「近期调用过」。')}</span>
          </div>
          <div className="form-group" style={{ maxWidth: 280 }}>
            <label htmlFor="bqs-active-recheck">{t('补查最小间隔（秒）')}</label>
            <input
              id="bqs-active-recheck"
              className="form-input"
              type="number"
              min={30}
              max={3600}
              value={draft.activeRecheckSeconds}
              onChange={(e) => patch('activeRecheckSeconds', Number(e.target.value))}
            />
            <span className="form-hint">{t('30–3600，调用后补查的最小间隔。')}</span>
          </div>
          <div className="form-group" style={{ maxWidth: 280 }}>
            <label htmlFor="bqs-active-settle">{t('落账缓冲（秒）')}</label>
            <input
              id="bqs-active-settle"
              className="form-input"
              type="number"
              min={0}
              max={300}
              value={draft.activeSettleSeconds}
              onChange={(e) => patch('activeSettleSeconds', Number(e.target.value))}
            />
            <span className="form-hint">{t('0–300，调用结束后等上游落账的缓冲。')}</span>
          </div>

          <div className="form-group">
            <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Switch checked={draft.idleThrottleEnabled} onChange={(v) => patch('idleThrottleEnabled', v)} />
              {t('空闲账号降频')}
            </label>
            <span className="form-hint">{t('未在活跃窗口内的启用账号降低查询频率，减少无效上游请求。')}</span>
          </div>
          <div className="form-group" style={{ maxWidth: 280 }}>
            <label htmlFor="bqs-idle-min">{t('空闲最小间隔（分钟）')}</label>
            <input
              id="bqs-idle-min"
              className="form-input"
              type="number"
              min={1}
              max={1440}
              value={draft.idleMinIntervalMinutes}
              onChange={(e) => patch('idleMinIntervalMinutes', Number(e.target.value))}
            />
            <span className="form-hint">{t('1–1440，空闲启用账号的最小刷新间隔。')}</span>
          </div>

          <div className="form-group" style={{ maxWidth: 280 }}>
            <label htmlFor="bqs-disabled-mode">{t('禁用账号策略')}</label>
            <select
              id="bqs-disabled-mode"
              className="form-input"
              value={draft.disabledMode}
              onChange={(e) => patch('disabledMode', e.target.value as UsageScheduleDisabledMode)}
            >
              {DISABLED_MODES.map((m) => (
                <option key={m.value} value={m.value}>{t(m.labelKey)}</option>
              ))}
            </select>
            <span className="form-hint">{t('禁用账号的刷新策略：降频 / 跟随账号自身间隔 / 不查询。')}</span>
          </div>
          <div className="form-group" style={{ maxWidth: 280 }}>
            <label htmlFor="bqs-disabled-min">{t('禁用账号最小间隔（分钟）')}</label>
            <input
              id="bqs-disabled-min"
              className="form-input"
              type="number"
              min={1}
              max={1440}
              value={draft.disabledMinIntervalMinutes}
              onChange={(e) => patch('disabledMinIntervalMinutes', Number(e.target.value))}
            />
            <span className="form-hint">{t('1–1440，禁用账号降频策略下的最小刷新间隔。')}</span>
          </div>

          <div className="form-group">
            <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Switch checked={draft.sharedEgressStaggerEnabled} onChange={(v) => patch('sharedEgressStaggerEnabled', v)} />
              {t('同出口错峰')}
            </label>
            <span className="form-hint">{t('多账号共用同一出口时错峰探测，避免集中请求触发上游限制。')}</span>
          </div>
          <div className="form-group" style={{ maxWidth: 280 }}>
            <label htmlFor="bqs-stagger-secs">{t('错峰最小间隔（秒）')}</label>
            <input
              id="bqs-stagger-secs"
              className="form-input"
              type="number"
              min={5}
              max={600}
              value={draft.sharedEgressStaggerSeconds}
              onChange={(e) => patch('sharedEgressStaggerSeconds', Number(e.target.value))}
            />
            <span className="form-hint">{t('5–600，同出口相邻两次探测的最小间隔。')}</span>
          </div>
        </div>

        <div className="settings-actions">
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => void save()}
            disabled={!dirty() || saving}
          >
            {saving ? t('保存中...') : t('保存更改')}
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            style={{ marginLeft: 8 }}
            onClick={() => void load()}
            disabled={saving}
          >
            {t('重新读取')}
          </button>
        </div>
      </div>
    </div>
  );
}
