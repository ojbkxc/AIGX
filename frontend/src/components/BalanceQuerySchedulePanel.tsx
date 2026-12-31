import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Activity, ShieldCheck, Timer } from 'lucide-react';
import Modal from './ui/Modal';
import './BalanceQuerySchedulePanel.css';
import { api } from '../api';
import { useToast } from '../components/Toast';
import Switch from '../components/ui/Switch';
import type { UsageScheduleSettings } from '../api/endpoints/usageSchedule';

const ranges = {
  activeWindowMinutes: [1, 1440],
  activeRecheckSeconds: [30, 3600],
  activeSettleSeconds: [0, 300],
  idleMinIntervalMinutes: [1, 1440],
  sharedEgressIdleMinMinutes: [1, 1440],
  sharedEgressStaggerSeconds: [5, 600],
} as const;
const switches = ['activeRecheckEnabled', 'idleThrottleEnabled', 'sharedEgressStaggerEnabled'] as const;
const numbers = Object.keys(ranges) as (keyof typeof ranges)[];
const editable = [...numbers, ...switches];

// Agent2API v3.7.4 usage-query-settings presets. Disabled accounts remain
// outside the worker; switching to fixed does not erase the saved thresholds.
const balanced = {
  activeRecheckEnabled: true, activeWindowMinutes: 10, activeRecheckSeconds: 60, activeSettleSeconds: 10,
  idleThrottleEnabled: true, idleMinIntervalMinutes: 10, sharedEgressIdleMinMinutes: 15,
  sharedEgressStaggerEnabled: true, sharedEgressStaggerSeconds: 10,
};
const presets = [
  { name: '智能调度', icon: Activity, values: balanced, description: '补查 60 秒，空闲 10 分钟，共用出口 15 分钟。' },
  { name: '防风控优先', icon: ShieldCheck, values: { ...balanced, activeRecheckSeconds: 120,
    idleMinIntervalMinutes: 20, sharedEgressIdleMinMinutes: 30, sharedEgressStaggerSeconds: 20 },
    description: '补查 120 秒，空闲 20 分钟，共用出口 30 分钟。' },
  { name: '固定间隔', icon: Timer, values: { activeRecheckEnabled: false, idleThrottleEnabled: false,
    sharedEgressStaggerEnabled: false }, description: '关闭补查、降频和错峰，保留已填的间隔。' },
];

export function BalanceQueryScheduleModal({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  const [saving, setSaving] = useState(false);
  return <Modal open title={t('额度查询调度')} ariaLabel={t('额度查询调度')}
    size="lg" disabledClose={saving} onClose={onClose}>
    <BalanceQuerySchedulePanel embedded onSaving={setSaving} />
  </Modal>;
}

function valid(settings: UsageScheduleSettings) {
  return settings?.workerAvailable === true && settings.disabledMode === 'skip'
    && switches.every(key => typeof settings[key] === 'boolean')
    && numbers.every(key => Number.isInteger(settings[key]) && settings[key] >= ranges[key][0] && settings[key] <= ranges[key][1]);
}

/** Settings and maintenance share one capability-checked editor. */
export default function BalanceQuerySchedulePanel({ onSaving, embedded = false }: {
  onSaving?: (busy: boolean) => void;
  embedded?: boolean;
}): JSX.Element {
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

  const changed = config && draft ? editable.filter(key => config[key] !== draft[key]) : [];
  const save = async () => {
    if (!draft || !config || !valid(config) || !valid(draft) || saving || !changed.length) return;
    setSaving(true);
    onSaving?.(true);
    setError('');
    try {
      const delta = Object.fromEntries(changed.map(key => [key, draft[key]]));
      const saved = await api.updateUsageSchedule(delta);
      if (!valid(saved) || changed.some(key => saved[key] !== draft[key])) {
        throw new Error(t('服务端未确认调度变更，请重新读取。'));
      }
      setConfig(saved);
      setDraft(saved);
      addToast(t('余额查询调度已保存'));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
      onSaving?.(false);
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

  if (!draft || !config || !valid(config)) {
    return <div className="card-body bqs-notice">
      <p role="status">{config?.workerAvailable === true
        ? t('调度数据不完整，暂时无法编辑。')
        : t('当前部署未启用全局额度查询调度。需使用本地 SQLite 账号库并启用 AIGX_ENABLE_ACCOUNT_USAGE_SCHEDULES=1。')}</p>
      <button type="button" className="btn btn-outline btn-sm" onClick={() => void load()}>{t('重新读取')}</button>
    </div>;
  }

  const selected = presets.find(({ values }) =>
    Object.entries(values).every(([key, value]) => draft[key as keyof UsageScheduleSettings] === value));
  return (
    <div className={embedded ? 'bqs bqs-embedded' : 'card bqs'}>
      <div className="card-header">
        {!embedded && <h2>{t('余额查询调度')}</h2>}
        <p className="card-subtitle">
          {t('仅影响已开启定时查询且跟随全局策略的账号。固定间隔账号不受影响，禁用账号始终跳过。每分钟检查一次，补查受每日任务上限约束。')}
        </p>
      </div>
      <div className="card-body">
        <div className="bqs-heading">
          <strong>{t('调度预设')}</strong>
          <span className="form-hint" role="status">{t(selected?.name ?? '自定义')}{changed.length > 0 && ' · ' + t('未保存')}</span>
        </div>
        <div className="bqs-presets" role="group" aria-label={t('调度预设')}>
          {presets.map(({ name, description, values, icon: Icon }) => (
            <button type="button" key={name} aria-label={t(name)} aria-pressed={selected?.name === name}
              disabled={saving} onClick={() => { setDraft({ ...draft, ...values }); setError(''); }}>
              <span><Icon size={15} aria-hidden />{t(name)}</span>
              <small>{t(description)}</small>
            </button>
          ))}
        </div>
        <p className="form-hint">{t('选择预设后可继续调整，点击保存更改后生效。')}</p>
        <fieldset className="settings-form" disabled={saving}>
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
              value={Number.isNaN(draft.activeWindowMinutes) ? '' : draft.activeWindowMinutes}
              onChange={(e) => patch('activeWindowMinutes', e.target.valueAsNumber)}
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
              value={Number.isNaN(draft.activeRecheckSeconds) ? '' : draft.activeRecheckSeconds}
              onChange={(e) => patch('activeRecheckSeconds', e.target.valueAsNumber)}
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
              value={Number.isNaN(draft.activeSettleSeconds) ? '' : draft.activeSettleSeconds}
              onChange={(e) => patch('activeSettleSeconds', e.target.valueAsNumber)}
            />
            <span className="form-hint">{t('0–300，从本机最近一次模型调用尝试起算。')}</span>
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
              value={Number.isNaN(draft.idleMinIntervalMinutes) ? '' : draft.idleMinIntervalMinutes}
              onChange={(e) => patch('idleMinIntervalMinutes', e.target.valueAsNumber)}
            />
            <span className="form-hint">{t('1–1440，空闲启用账号的最小刷新间隔。')}</span>
          </div>

          <div className="form-group" style={{ maxWidth: 280 }}>
            <label htmlFor="bqs-shared-idle">{t('同出口空闲最小间隔（分钟）')}</label>
            <input
              id="bqs-shared-idle"
              className="form-input"
              type="number"
              min={1}
              max={1440}
              value={Number.isNaN(draft.sharedEgressIdleMinMinutes) ? '' : draft.sharedEgressIdleMinMinutes}
              onChange={(e) => patch('sharedEgressIdleMinMinutes', e.target.valueAsNumber)}
            />
            <span className="form-hint">{t('1–1440，同一提供商的多个账号共用出口时生效。')}</span>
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
              value={Number.isNaN(draft.sharedEgressStaggerSeconds) ? '' : draft.sharedEgressStaggerSeconds}
              onChange={(e) => patch('sharedEgressStaggerSeconds', e.target.valueAsNumber)}
            />
            <span className="form-hint">{t('5–600，同出口相邻两次探测的最小间隔。')}</span>
          </div>
        </fieldset>

        <div className="settings-actions">
          {error && <div className="error-message" role="alert">{error}</div>}
          {!valid(draft) && <p role="alert" className="error-message">{t('请按提示填写范围内的整数。')}</p>}
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => void save()}
            disabled={!changed.length || !valid(draft) || saving}
          >
            {saving ? t('保存中...') : t('保存更改')}
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            style={{ marginInlineStart: 8 }}
            onClick={() => void load()}
            disabled={saving}
          >
            {t('重新读取')}
          </button>
          {changed.length > 0 && <button type="button" className="btn btn-outline btn-sm"
            disabled={saving} style={{ marginInlineStart: 8 }}
            onClick={() => { setDraft(config); setError(''); }}>{t('撤销修改')}</button>}
        </div>
      </div>
    </div>
  );
}
