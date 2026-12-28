import { useEffect, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api';
import { useToast } from '../components/Toast';
import ConfirmDialog, { type ConfirmState } from './ConfirmDialog';
import type { RoutingPolicyWithProfiles } from '../types/routing-profile';
import type { RouteStrategy, RoutingPolicyItem, RoutingPriority, StickyMode } from '../types';

/**
 * 基础路由策略（/routing 页 → 基础策略）
 *
 * 对照 Agent2API「设置 → 路由」：把 AIGX 选路组件（priority+weight 分组、
 * RoundRobin、多因子调度、亲和粘性、断路器）的硬编码旋钮收敛为可配置项。
 *
 * - 路由策略：加权随机（默认）/ 组内轮询 / 多因子调度（健康×成本×RPM）
 * - 会话粘性：自动（5min）/ 长会话（6h）/ 关闭 —— 同会话尽量跟住同一渠道，
 *   保留上游上下文缓存
 * - 断路器：连续失败 N 次熔断该渠道，冷却 X 秒后 HalfOpen 试探
 * - 调度权重：多因子策略下健康/成本/RPM 三维权重
 *
 * 全部热生效：保存后下一请求即按新策略选路，无需重启。
 *
 * ⚠ 本组件只管**基础层**。#40 的分层档案（全局/模型级/路由组三态覆盖）、
 * 候选预演与命中层、回放、粘滞各自在 `/routing` 页的分区里 —— 原先内嵌
 * 在此的队列预演与回放/粘滞卡片已迁到那里，避免同一功能两处可看。
 */

const STRATEGIES: Array<{ value: RouteStrategy; label: string; tip: string }> = [
  {
    value: 'weighted',
    label: '加权随机',
    tip: '供应商按优先级分组，组内按权重随机（默认现状）。同优先级供应商按权重比例分摊流量。',
  },
  {
    value: 'round_robin',
    label: '组内轮询',
    tip: '同优先级组内确定性轮询：请求 1→2→3→1… 均匀分布。想把手里的供应商摊开用、不让某一个一直扛时选它。',
  },
  {
    value: 'ranked',
    label: '多因子调度',
    tip: '同优先级组内按 健康×成本×RPM 几何加权评分排序（权重见下方「调度权重」）。需要省钱或避开工健康差的供应商时选它。',
  },
  { value: 'order', label: '顺序优先', tip: '优先使用最高优先级渠道，同优先级按渠道原有顺序，故障后再尝试后续渠道。' },
  { value: 'provider', label: '家内轮询', tip: '不同渠道协议族按其最高渠道优先级排列，各族内部轮流使用。可在全局档案设置可比较余额优先。' },
];

const STICKY_OPTIONS: Array<{ value: StickyMode; label: string; tip: string }> = [
  {
    value: 'auto',
    label: '自动',
    tip: '同一会话 5 分钟内尽量跟住同一供应商，30 分钟强制过期。多数场景用它——多轮对话少换供应商，也不至于把供应商焊死。',
  },
  {
    value: 'session',
    label: '会话内',
    tip: '同一会话 6 小时内跟住同一供应商。适合一坐几个小时的长会话，上游的上下文缓存能吃到更多。',
  },
  {
    value: 'turn',
    label: '每轮',
    tip: '每条请求都重新按策略选路（不粘），仅保留会话识别记录。与「关闭」行为一致。',
  },
  {
    value: 'off',
    label: '关闭',
    tip: '完全不做会话粘性，每个请求独立选路。供应商池均匀性优先于上游缓存命中时选它。',
  },
];

interface FormState {
  strategy: RouteStrategy;
  sticky: StickyMode;
  priority: RoutingPriority;
  breakerEnabled: boolean;
  breakerThreshold: string;
  breakerCooldown: string;
  breakerSuccessThreshold: string;
  healthWeight: string;
  costWeight: string;
  rpmWeight: string;
  providerPrefixedModels: boolean;
}

const BASIC_FIELDS: Array<[keyof FormState, string]> = [
  ['strategy', '路由策略'], ['sticky', '会话粘性'], ['priority', '生效优先级'],
  ['breakerEnabled', '断路器'], ['breakerThreshold', '熔断阈值（次）'],
  ['breakerCooldown', '冷却秒数'], ['breakerSuccessThreshold', '半开成功阈值'],
  ['healthWeight', '健康'], ['costWeight', '成本'], ['rpmWeight', 'RPM'],
  ['providerPrefixedModels', '供应商后缀模型名'],
];

const formFor = (d?: RoutingPolicyItem): FormState => ({
  strategy: d?.strategy ?? 'weighted',
  sticky: d?.sticky ?? 'auto',
  priority: d?.priority ?? 'sticky',
  breakerEnabled: Boolean(d?.breaker?.enabled),
  breakerThreshold: String(d?.breaker?.threshold ?? 5),
  breakerCooldown: String(d?.breaker?.cooldown_secs ?? 30),
  breakerSuccessThreshold: String(d?.breaker?.success_threshold ?? 2),
  healthWeight: String(d?.scheduler_weights?.health_weight ?? 0.4),
  costWeight: String(d?.scheduler_weights?.cost_weight ?? 0.4),
  rpmWeight: String(d?.scheduler_weights?.rpm_weight ?? 0.2),
  providerPrefixedModels: d?.provider_prefixed_models ?? false,
});

export default function RoutingPanel({ onSaved }: {
  onSaved?: (policy: RoutingPolicyWithProfiles) => void;
} = {}): JSX.Element {
  const { t } = useTranslation();
  const addToast = useToast();
  const prefixHintId = useId();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [error, setError] = useState('');
  const [conflict, setConflict] = useState(false);
  const [confirm, setConfirm] = useState<ConfirmState | null>(null);
  const [runtime, setRuntime] = useState<RoutingPolicyItem['runtime']>();
  const [revision, setRevision] = useState('');
  const [baseline, setBaseline] = useState<FormState>(formFor);
  const [form, setForm] = useState<FormState>(formFor);
  const changed = BASIC_FIELDS.filter(([key]) => form[key] !== baseline[key]);
  const prefixChanged = form.providerPrefixedModels !== baseline.providerPrefixedModels;

  const applySaved = (d: RoutingPolicyWithProfiles): void => {
    const next = formFor(d);
    setForm(next);
    setBaseline(next);
    setRevision(d.revision ?? '');
    setRuntime(d.runtime);
    setConflict(false);
  };

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const res = await api.getRoutingPolicy();
        if (active && res?.data) applySaved(res.data);
      } catch (err) {
        if (active) setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => { active = false; };
  }, []);

  const reload = async (): Promise<void> => {
    setLoading(true);
    try {
      const res = await api.getRoutingPolicy();
      if (res?.data?.revision) {
        applySaved(res.data);
        setError('');
      } else {
        setError(t('服务端未返回配置版本，不能安全保存。'));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const save = async (): Promise<void> => {
    if (saving || resetting || !revision || conflict || !changed.length) return;
    setSaving(true);
    setError('');
    try {
      const threshold = Number(form.breakerThreshold);
      const cooldown = Number(form.breakerCooldown);
      const successThreshold = Number(form.breakerSuccessThreshold);
      const hw = Number(form.healthWeight);
      const cw = Number(form.costWeight);
      const rw = Number(form.rpmWeight);
      if (!Number.isInteger(threshold) || threshold < 1 || threshold > 20) {
        setError(t('断路器阈值须为 1-20 之间的整数'));
        return;
      }
      if (!Number.isInteger(cooldown) || cooldown < 10 || cooldown > 600) {
        setError(t('断路器冷却须为 10-600 秒之间的整数'));
        return;
      }
      if (!Number.isInteger(successThreshold) || successThreshold < 1 || successThreshold > 10) {
        setError(t('半开成功阈值须为 1-10 之间的整数'));
        return;
      }
      if (![hw, cw, rw].every((w) => Number.isFinite(w) && w >= 0)) {
        setError(t('调度权重须为非负数字'));
        return;
      }
      if (hw <= 0 && cw <= 0 && rw <= 0) {
        setError(t('调度权重至少一个为正'));
        return;
      }
      const res = await api.saveRoutingPolicy({
        expected_revision: revision,
        strategy: form.strategy,
        sticky: form.sticky,
        priority: form.priority,
        ...(prefixChanged ? { provider_prefixed_models: form.providerPrefixedModels } : {}),
        breaker: {
          enabled: form.breakerEnabled,
          threshold,
          cooldown_secs: cooldown,
          success_threshold: successThreshold,
        },
        scheduler_weights: {
          health_weight: hw,
          cost_weight: cw,
          rpm_weight: rw,
        },
      });
      if (!res?.data?.revision) {
        setRevision('');
        setError(t('服务端未返回配置版本，不能安全保存。'));
        return;
      }
      applySaved(res.data);
      onSaved?.(res.data);
      addToast(t('路由策略已保存（下一请求即生效，无需重启）'));
    } catch (err) {
      if (typeof err === 'object' && err && 'status' in err && err.status === 409) {
        setConflict(true);
        setError(t('基础策略或路由档案已在别处更新。本页草稿保留，未写入。'));
      } else {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setSaving(false);
    }
  };

  const resetDefaults = async (): Promise<void> => {
    if (saving || resetting) return;
    setResetting(true);
    try {
      const res = await api.getRoutingDefaults();
      if (!res?.data) return;
      setForm(formFor(res.data));
      addToast(t('已回填默认值（尚未保存）'));
    } catch (err) {
      addToast(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setResetting(false);
    }
  };

  if (loading) {
    return <div className="loading">{t('加载中')}</div>;
  }

  const strategyTip = STRATEGIES.find((s) => s.value === form.strategy)?.tip ?? '';
  const stickyTip = STICKY_OPTIONS.find((s) => s.value === form.sticky)?.tip ?? '';

  return (
    <div className="card">
      <div className="card-header">
        <h2>{t('基础策略')}</h2>
        <p className="card-subtitle">
          {t('供应商选路的策略、会话粘性、断路器与调度权重；全部热生效，保存后下一请求即按新策略选路。')}
        </p>
        {runtime && (
          <p className="card-subtitle">
            {t('运行时：亲和会话 {{affinity}} 条 · 断路器开 {{open}} / 半开 {{halfopen}}', {
              affinity: runtime.affinity_entries ?? 0,
              open: runtime.breaker_open ?? 0,
              halfopen: runtime.breaker_halfopen ?? 0,
            })}
          </p>
        )}
      </div>
      <div className="card-body">
        {error && <div className="error-message" role="alert">{error}</div>}
        {!revision && !error ? <p role="status">{t('服务端未返回配置版本，不能安全保存。')}</p> : null}
        <fieldset className="settings-form" disabled={saving || resetting} style={{ border: 0, margin: 0, padding: 0, minWidth: 0 }}>
          <legend className="sr-only">{t('基础策略')}</legend>
          <div className="form-group">
            <label>{t('路由策略')}</label>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {STRATEGIES.map((s) => (
                <button
                  key={s.value}
                  type="button"
                  className={`btn ${form.strategy === s.value ? 'btn-primary' : 'btn-secondary'}`}
                  aria-pressed={form.strategy === s.value}
                  onClick={() => setForm({ ...form, strategy: s.value })}
                >
                  {t(s.label)}
                </button>
              ))}
            </div>
            <div className="form-hint">{t(strategyTip)}</div>
          </div>

          <div className="form-group">
            <label>{t('会话粘性')}</label>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {STICKY_OPTIONS.map((s) => (
                <button
                  key={s.value}
                  type="button"
                  className={`btn ${form.sticky === s.value ? 'btn-primary' : 'btn-secondary'}`}
                  aria-pressed={form.sticky === s.value}
                  onClick={() => setForm({ ...form, sticky: s.value })}
                >
                  {t(s.label)}
                </button>
              ))}
            </div>
            <div className="form-hint">{t(stickyTip)}</div>
          </div>

          <div className="form-group">
            <label>{t('生效优先级')}</label>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {(
                [
                  ['sticky', '会话粘滞 > 消耗顺序'],
                  ['consumption', '消耗顺序 > 会话粘滞'],
                ] as Array<[RoutingPriority, string]>
              ).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  className={`btn ${form.priority === value ? 'btn-primary' : 'btn-secondary'}`}
                  aria-pressed={form.priority === value}
                  onClick={() => setForm({ ...form, priority: value })}
                >
                  {t(label)}
                </button>
              ))}
            </div>
            <div className="form-hint">
              {t('「消耗顺序优先」时，粘性命中的账号不在队首会按消耗顺序让位。')}
            </div>
          </div>

          <div className="form-group">
            <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <input
                type="checkbox"
                role="switch"
                aria-describedby={prefixHintId}
                disabled={!revision || conflict}
                checked={form.providerPrefixedModels}
                onChange={(e) => setForm({ ...form, providerPrefixedModels: e.target.checked })}
              />
              <span>{t('供应商后缀模型名')}</span>
            </label>
            <div className="form-hint" id={prefixHintId}>
              {t('OpenAI 模型列表保留原模型名，并额外列出「模型名/供应商标识」（按模型名排序），兼容旧的「供应商标识/模型名」调用。仅支持 Chat Completions；按渠道协议类型选路，不指定单个供应商或渠道。')}
            </div>
          </div>

          <div className="form-group">
            <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <input
                type="checkbox"
                checked={form.breakerEnabled}
                onChange={(e) => setForm({ ...form, breakerEnabled: e.target.checked })}
              />
              <span>{t('启用断路器（连续失败自动熔断供应商；关闭后仍记录失败但不拦截）')}</span>
            </label>
            {form.breakerEnabled && (
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 12, marginTop: 8 }}>
                <div className="form-group">
                  <label>{t('熔断阈值（次）')}</label>
                  <input
                    className="form-input"
                    type="number"
                    min={1}
                    max={20}
                    value={form.breakerThreshold}
                    onChange={(e) => setForm({ ...form, breakerThreshold: e.target.value })}
                  />
                  <div className="form-hint">{t('连续失败多少次后熔断该供应商（1-20）')}</div>
                </div>
                <div className="form-group">
                  <label>{t('冷却秒数')}</label>
                  <input
                    className="form-input"
                    type="number"
                    min={10}
                    max={600}
                    value={form.breakerCooldown}
                    onChange={(e) => setForm({ ...form, breakerCooldown: e.target.value })}
                  />
                  <div className="form-hint">
                    {t('熔断后冷却多少秒再放试探请求（10-600）')}
                  </div>
                </div>
                <div className="form-group">
                  <label>{t('半开成功阈值')}</label>
                  <input
                    className="form-input"
                    type="number"
                    min={1}
                    max={10}
                    value={form.breakerSuccessThreshold}
                    onChange={(e) => setForm({ ...form, breakerSuccessThreshold: e.target.value })}
                  />
                  <div className="form-hint">
                    {t('试探成功几次才真正恢复（1-10）；1=单次成功即恢复')}
                  </div>
                </div>
              </div>
            )}
          </div>

          <div className="form-group">
            <label>{t('调度权重（多因子策略生效）')}</label>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 12 }}>
              <div className="form-group">
                <label>{t('健康')}</label>
                <input
                  className="form-input"
                  type="number"
                  step="0.1"
                  min={0}
                  value={form.healthWeight}
                  onChange={(e) => setForm({ ...form, healthWeight: e.target.value })}
                />
              </div>
              <div className="form-group">
                <label>{t('成本')}</label>
                <input
                  className="form-input"
                  type="number"
                  step="0.1"
                  min={0}
                  value={form.costWeight}
                  onChange={(e) => setForm({ ...form, costWeight: e.target.value })}
                />
              </div>
              <div className="form-group">
                <label>{t('RPM')}</label>
                <input
                  className="form-input"
                  type="number"
                  step="0.1"
                  min={0}
                  value={form.rpmWeight}
                  onChange={(e) => setForm({ ...form, rpmWeight: e.target.value })}
                />
              </div>
            </div>
            <div className="form-hint">
              {t('健康×成本×RPM 三维权重（默认 0.4/0.4/0.2）。只在「多因子调度」策略下参与排序，改小成本权重=优先健康供应商。')}
            </div>
            {form.strategy !== 'ranked' ? (
              <div className="rt-notice rt-notice-info" style={{ marginTop: 8 }}>
                {t('当前策略不是「多因子调度」：这三维权重不参与排序（保存仍会保留），切换到「多因子调度」后生效。')}
              </div>
            ) : null}
          </div>

          <div className="settings-actions" style={{ display: 'flex', gap: 8 }}>
            <button className="btn btn-primary" disabled={saving || resetting || !revision || conflict || !changed.length} onClick={() => setConfirm({
              title: t('确认修改基础策略'),
              message: <>
                {changed.some(([key]) => key !== 'providerPrefixedModels') ? (
                  <p>{t('影响尚未覆盖这些设置的路由。改动：{{fields}}。', {
                    fields: changed.filter(([key]) => key !== 'providerPrefixedModels').map(([, label]) => t(label)).join(' / '),
                  })}</p>
                ) : null}
                {prefixChanged ? (
                  <p>{t(form.providerPrefixedModels
                    ? '开启供应商后缀模型名，仅用于 Chat Completions，兼容旧前缀调用。'
                    : '关闭供应商后缀模型名。原模型名保持可用。')}</p>
                ) : null}
              </>,
              confirmText: t('保存更改'),
              onConfirm: save,
            })}>
              {saving ? t('保存中...') : t('保存更改')}
            </button>
            <button className="btn btn-secondary" onClick={() => void resetDefaults()}>
              {t('恢复默认')}
            </button>
            {conflict || !revision ? (
              <button className="btn btn-secondary" onClick={() => setConfirm({
                title: t('重新读取基础策略'),
                message: t('重新读取会丢弃本面板的未保存修改。'),
                confirmText: t('重新读取'),
                onConfirm: reload,
              })}>{t('重新读取基础策略')}</button>
            ) : null}
          </div>
        </fieldset>
      </div>
      <ConfirmDialog state={confirm} onClose={() => setConfirm(null)} />
    </div>
  );
}
