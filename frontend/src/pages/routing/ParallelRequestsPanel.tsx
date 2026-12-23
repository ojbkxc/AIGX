/**
 * 并发请求面板（`/routing` 左栏「并发请求」项）—— 对照 A2A v3.7.4 `RoutingParallelPanel`。
 *
 * 后端：`GET/PUT /api/routing/parallel`（配置保存 + 校验 + revision CAS）。
 * 执行面：数据面已接通（`src/api/openai/parallel_exec.rs`，视图回执 `executionWired: true`）。
 * 旧版视图没有该字段（`undefined`）时，面板如实提示「本版本网关尚未执行并发」，
 * 不假称已生效。
 */
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2, RefreshCw } from 'lucide-react';
import { request } from '../../api/client';
import { Button, Switch } from '../../components/ui';

export type ParallelSpreadMode = 'queue_order' | 'prefer_cross_provider' | 'cross_provider_only';
export type ParallelTriggerMode = 'immediate' | 'hedged';
type SpreadMode = ParallelSpreadMode;
// 组件与导出的类型使用同一份字符串集合；TriggerMode 同样导出

/** 总览保存成功后派发：同页其他并发视图（按目标弹窗 / rail 徽标）据此同步。 */
export const PARALLEL_CHANGED_EVENT = 'rt:parallel-changed';
type TriggerMode = ParallelTriggerMode;

export interface ParallelOverride {
  concurrency: number;
  refillAttempts: number;
  triggerMode: TriggerMode;
  hedgeDelaySeconds: number;
}

export interface ParallelSettings {
  enabled: boolean;
  concurrency: number;
  refillAttempts: number;
  refillIntervalSeconds: number;
  spreadMode: SpreadMode;
  triggerMode: TriggerMode;
  hedgeDelaySeconds: number;
  bypassWhenStickyHit: boolean;
  enabledTargets: string[];
  overrides: Record<string, ParallelOverride>;
}

interface ParallelTarget {
  id: string;
  kind: 'model' | 'group';
  label: string;
  modelId?: string;
  providerCount: number;
  accountCount: number;
  missing?: boolean;
}

interface ParallelView {
  settings: ParallelSettings;
  defaults: ParallelSettings;
  revision: string;
  configured: boolean;
  targets: ParallelTarget[];
  executionWired?: boolean;
}

export const DEFAULT_PARALLEL_SETTINGS: ParallelSettings = {
  enabled: false,
  concurrency: 2,
  refillAttempts: 4,
  refillIntervalSeconds: 0,
  spreadMode: 'queue_order',
  triggerMode: 'immediate',
  hedgeDelaySeconds: 3,
  bypassWhenStickyHit: true,
  enabledTargets: [],
  overrides: {},
};

const SPREAD_OPTIONS: Array<[SpreadMode, string]> = [
  ['queue_order', '按路由顺序取前 N 个'],
  ['prefer_cross_provider', '优先跨提供商'],
  ['cross_provider_only', '仅跨提供商'],
];

const TRIGGER_OPTIONS: Array<[TriggerMode, string]> = [
  ['immediate', '立即同时发起'],
  ['hedged', '首字超时后补发'],
];

/** 目标键规范化（对齐 A2A `parallelTargetLookupKey`：model: 前缀内大小写不敏感）。 */
export function parallelTargetLookupKey(key: string): string {
  const trimmed = key.trim();
  if (trimmed.startsWith('model:')) return `model:${trimmed.slice(6).trim().toLowerCase()}`;
  return trimmed;
}

export function modelTargetId(model: string): string {
  return `model:${model.trim()}`;
}

export function groupTargetId(groupId: string): string {
  return `group:${groupId.trim()}`;
}

export function isTargetEnabled(settings: ParallelSettings, targetId: string): boolean {
  const lookup = parallelTargetLookupKey(targetId);
  return settings.enabledTargets.some((item) => parallelTargetLookupKey(item) === lookup);
}

export function findTargetOverride(settings: ParallelSettings, targetId: string): ParallelOverride | undefined {
  const lookup = parallelTargetLookupKey(targetId);
  for (const [key, value] of Object.entries(settings.overrides || {})) {
    if (parallelTargetLookupKey(key) === lookup) return value;
  }
  return undefined;
}

/** 某目标的**生效**并发参数：只有「总开关开 && 已勾选」才算启用（与后端执行面同口径）。 */
export function effectiveParallelFor(settings: ParallelSettings, targetId: string) {
  const listed = isTargetEnabled(settings, targetId);
  const override = findTargetOverride(settings, targetId);
  return {
    enabled: settings.enabled && listed,
    listed,
    isOverride: Boolean(override),
    concurrency: override ? override.concurrency : settings.concurrency,
    refillAttempts: override ? override.refillAttempts : settings.refillAttempts,
    triggerMode: override ? override.triggerMode : settings.triggerMode,
    hedgeDelaySeconds: override ? override.hedgeDelaySeconds : settings.hedgeDelaySeconds,
  };
}

/** 只改某个目标（A2A `withTargetOverride`）：勾选状态与单目标参数一次性换新，其余不动。 */
export function withTargetOverride(
  settings: ParallelSettings,
  targetId: string,
  enabled: boolean,
  override: ParallelOverride | null,
): ParallelSettings {
  const lookup = parallelTargetLookupKey(targetId);
  const nextTargets = settings.enabledTargets.filter((item) => parallelTargetLookupKey(item) !== lookup);
  if (enabled) nextTargets.push(targetId);
  const nextOverrides: Record<string, ParallelOverride> = {};
  for (const [key, value] of Object.entries(settings.overrides || {})) {
    if (parallelTargetLookupKey(key) !== lookup) nextOverrides[key] = value;
  }
  if (enabled && override) nextOverrides[targetId] = override;
  return { ...settings, enabledTargets: nextTargets, overrides: nextOverrides };
}

export interface ParallelTargetView {
  id: string;
  kind: 'model' | 'group';
  label: string;
  providerCount: number;
  accountCount: number;
  missing?: boolean;
}

/**
 * 全局默认键：A2A 的全局视图用**空 targetId**（`''`）承接「所有路由共用总开关」，
 * 不是某个 `model:` 键 —— 后端执行面按 `model:<name>` / `group:<id>` 匹配。
 * 这里只作为前端区分「全局/模型」视图的哨兵，不落库。
 */
export const GLOBAL_PARALLEL_TARGET = '';

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function statusOf(err: unknown): number | undefined {
  const status = (err as { status?: unknown } | null)?.status;
  return typeof status === 'number' ? status : undefined;
}

function parseClampedInt(raw: string, min: number, max: number, fallback: number): number {
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  const n = Number(trimmed);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

export default function ParallelRequestsPanel({ onDirtyChange }: { onDirtyChange?: (dirty: boolean) => void } = {}): JSX.Element {
  const { t } = useTranslation();
  const [view, setView] = useState<ParallelView | null>(null);
  const [draft, setDraft] = useState<ParallelSettings | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError('');
    request<{ success?: boolean; data?: ParallelView }>('GET', '/api/routing/parallel')
      .then((res) => {
        if (!alive) return;
        if (!res?.success || !res.data) throw new Error('Invalid parallel policy response');
        setView(res.data);
        setDraft(res.data.settings ?? DEFAULT_PARALLEL_SETTINGS);
      })
      .catch((err) => { if (alive) setError(errText(err)); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [reload]);

  const reloadAll = useCallback(() => {
    setNotice('');
    setReload((x) => x + 1);
  }, []);

  const patch = (next: Partial<ParallelSettings>): void => {
    setDraft((cur) => (cur ? { ...cur, ...next } : cur));
    setNotice('');
  };

  const toggleTarget = (id: string, on: boolean): void => {
    setDraft((cur) => {
      if (!cur) return cur;
      const enabledTargets = on
        ? [...cur.enabledTargets.filter((k) => k !== id), id]
        : cur.enabledTargets.filter((k) => k !== id);
      const overrides = { ...cur.overrides };
      if (!on) delete overrides[id];
      return { ...cur, enabledTargets, overrides };
    });
    setNotice('');
  };

  const save = async (): Promise<void> => {
    if (!view || !draft || saving || loading) return;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const res = await request<{ success?: boolean; data?: ParallelView }>('PUT', '/api/routing/parallel', {
        settings: draft,
        revision: view.revision,
      });
      if (!res?.success || !res.data) throw new Error('Invalid parallel policy response');
      setView(res.data);
      setDraft(res.data.settings ?? DEFAULT_PARALLEL_SETTINGS);
      setNotice(t('并发请求配置已保存。'));
      // 同页其他挂载（Rail 徽标 / 按目标弹窗）立即同步（hook useParallelTargetConfig）。
      window.dispatchEvent(new CustomEvent(PARALLEL_CHANGED_EVENT, { detail: res.data }));
    } catch (err) {
      setError(statusOf(err) === 409
        ? t('并发请求设置已在其他窗口修改，请重新读取后保存。')
        : errText(err));
    } finally {
      setSaving(false);
    }
  };

  const dirty = Boolean(view && draft && JSON.stringify(draft) !== JSON.stringify(view.settings));
  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  if (loading && !view) {
    return (
      <section className="rt-parallel-panel" aria-label={t('并发请求')}>
        <p role="status"><Loader2 size={13} className="spin" /> {t('读取并发请求配置…')}</p>
      </section>
    );
  }
  if (error && !view) {
    return (
      <section className="rt-parallel-panel" aria-label={t('并发请求')}>
        <div className="rt-notice rt-notice-warn" role="alert">
          <p>{t('无法读取并发请求配置：{{error}}', { error })}</p>
          <Button variant="outline" size="sm" onClick={reloadAll}>{t('重试')}</Button>
        </div>
      </section>
    );
  }
  if (!view || !draft) return <section className="rt-parallel-panel" aria-label={t('并发请求')} />;

  const targets = view.targets ?? [];
  const enabledCount = draft.enabledTargets.length;

  return (
    <section className="rt-parallel-panel" aria-label={t('并发请求')}>
      <header className="rt-parallel-head">
        <div>
          <h2>{t('并发请求')}</h2>
          <p className="form-hint">
            {t('同一请求同时向多个候选渠道发车，取最先成功的一路。')}
          </p>
        </div>
        <Button variant="outline" size="sm" onClick={reloadAll} disabled={loading || saving || dirty}>
          <RefreshCw size={13} /> {t('重新读取')}
        </Button>
      </header>

      {view.executionWired !== true ? (
        <div className="rt-notice rt-notice-warn" role="status">
          {t('配置可保存并做版本校验；但 AIGX 数据面尚未接入并发多路发车执行，保存不会改变实际请求行为。')}
        </div>
      ) : null}

      <fieldset disabled={loading || saving} style={{ border: 0, margin: 0, minWidth: 0, padding: 0 }}>
      <div className="rt-parallel-grid">
        <label className="rt-parallel-switch">
          <span>{t('启用并发请求')}</span>
          <Switch
            checked={draft.enabled}
            onChange={(next) => patch({ enabled: next })}
            disabled={saving}
            ariaLabel={t('启用并发请求')}
          />
        </label>

        <label className="rt-parallel-field">
          <span>{t('同时发起路数（2–10）')}</span>
          <input
            type="number" min={2} max={10} className="form-input"
            value={draft.concurrency}
            onChange={(e) => patch({ concurrency: parseClampedInt(e.target.value, 2, 10, draft.concurrency) })}
          />
        </label>
        <label className="rt-parallel-field">
          <span>{t('失败补位次数（≤20）')}</span>
          <input
            type="number" min={0} max={20} className="form-input"
            value={draft.refillAttempts}
            onChange={(e) => patch({ refillAttempts: parseClampedInt(e.target.value, 0, 20, draft.refillAttempts) })}
          />
        </label>
        <label className="rt-parallel-field">
          <span>{t('补位间隔（秒，0–30）')}</span>
          <input
            type="number" min={0} max={30} className="form-input"
            value={draft.refillIntervalSeconds}
            onChange={(e) => patch({ refillIntervalSeconds: parseClampedInt(e.target.value, 0, 30, draft.refillIntervalSeconds) })}
          />
        </label>
        <label className="rt-parallel-field">
          <span>{t('候选分布')}</span>
          <select
            className="form-input"
            value={draft.spreadMode}
            onChange={(e) => patch({ spreadMode: e.target.value as SpreadMode })}
          >
            {SPREAD_OPTIONS.map(([v, label]) => <option key={v} value={v}>{t(label)}</option>)}
          </select>
        </label>
        <label className="rt-parallel-field">
          <span>{t('发起时机')}</span>
          <select
            className="form-input"
            value={draft.triggerMode}
            onChange={(e) => patch({ triggerMode: e.target.value as TriggerMode })}
          >
            {TRIGGER_OPTIONS.map(([v, label]) => <option key={v} value={v}>{t(label)}</option>)}
          </select>
        </label>
        <label className="rt-parallel-field">
          <span>{t('首字等待阈值（秒，1–30）')}</span>
          <input
            type="number" min={1} max={30} className="form-input"
            value={draft.hedgeDelaySeconds}
            onChange={(e) => patch({ hedgeDelaySeconds: parseClampedInt(e.target.value, 1, 30, draft.hedgeDelaySeconds) })}
          />
        </label>
        <label className="rt-parallel-switch">
          <span>{t('会话粘滞命中时跳过并发')}</span>
          <Switch
            checked={draft.bypassWhenStickyHit}
            onChange={(next) => patch({ bypassWhenStickyHit: next })}
            disabled={saving}
            ariaLabel={t('会话粘滞命中时跳过并发')}
          />
        </label>
      </div>

      <div className="rt-parallel-targets">
        <h3>{t('启用范围（{{n}} 个）', { n: enabledCount })}</h3>
        {targets.length === 0 ? (
          <p className="form-hint">{t('当前没有可启用的模型或路由组（启用渠道需声明模型，或先建立路由组）。')}</p>
        ) : (
          <ul className="rt-parallel-target-list">
            {targets.map((target) => {
              const checked = draft.enabledTargets.includes(target.id);
              return (
                <li key={target.id}>
                  <label>
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={(e) => toggleTarget(target.id, e.target.checked)}
                    />
                    <span>{target.label || target.id}</span>
                    <small>
                      {target.kind === 'group' ? t('路由组') : t('模型')}
                      {` · ${t('{{p}} 个提供商 · {{a}} 个渠道', { p: target.providerCount, a: target.accountCount })}`}
                      {target.missing ? ` · ${t('当前目录未出现')}` : ''}
                    </small>
                  </label>
                  {checked && <fieldset className="rt-parallel-override">
                    <legend>{target.label || target.id}</legend>
                    <label className="rt-parallel-override-toggle"><input type="checkbox" checked={Object.prototype.hasOwnProperty.call(draft.overrides, target.id)}
                      onChange={(e) => {
                        const overrides = { ...draft.overrides };
                        if (e.target.checked) {
                          Object.defineProperty(overrides, target.id, { enumerable: true, configurable: true, writable: true,
                            value: { concurrency: draft.concurrency, refillAttempts: draft.refillAttempts,
                              triggerMode: draft.triggerMode, hedgeDelaySeconds: draft.hedgeDelaySeconds } });
                        } else delete overrides[target.id];
                        patch({ overrides });
                      }} /> {t('自定义')}</label>
                    {Object.prototype.hasOwnProperty.call(draft.overrides, target.id) && (() => {
                      const item = draft.overrides[target.id];
                      const update = (changes: Partial<ParallelOverride>) => patch({
                        overrides: { ...draft.overrides, [target.id]: { ...item, ...changes } },
                      });
                      return <div className="rt-parallel-override-grid">
                        <label className="rt-parallel-field"><span>{t('同时发起路数（2–10）')}</span><input className="form-input" type="number" min={2} max={10} value={item.concurrency} onChange={(e) => update({ concurrency: parseClampedInt(e.target.value, 2, 10, item.concurrency) })} /></label>
                        <label className="rt-parallel-field"><span>{t('失败补位次数（≤20）')}</span><input className="form-input" type="number" min={0} max={20} value={item.refillAttempts} onChange={(e) => update({ refillAttempts: parseClampedInt(e.target.value, 0, 20, item.refillAttempts) })} /></label>
                        <label className="rt-parallel-field"><span>{t('发起时机')}</span><select className="form-select form-input" value={item.triggerMode} onChange={(e) => update({ triggerMode: e.target.value as TriggerMode })}>
                          {TRIGGER_OPTIONS.map(([v, label]) => <option key={v} value={v}>{t(label)}</option>)}
                        </select></label>
                        <label className="rt-parallel-field"><span>{t('首字等待阈值（秒，1–30）')}</span><input className="form-input" type="number" min={1} max={30} value={item.hedgeDelaySeconds} onChange={(e) => update({ hedgeDelaySeconds: parseClampedInt(e.target.value, 1, 30, item.hedgeDelaySeconds) })} /></label>
                      </div>;
                    })()}
                  </fieldset>}
                </li>
              );
            })}
          </ul>
        )}
      </div>

      </fieldset>

      {error ? <div className="rt-notice rt-notice-warn" role="alert">{error}</div> : null}
      {notice ? <div className="rt-notice" role="status">{notice}</div> : null}

      <footer className="rt-parallel-foot">
        <span className="routing-draft-state" role="status">
          {saving ? t('保存中…') : dirty ? t('有未保存的修改') : t('已保存')}
        </span>
        <div className="right">
          <Button variant="outline" size="sm" disabled={!dirty || saving || loading}
            onClick={() => { setDraft(view.settings); setError(''); setNotice(''); }}>
            {t('撤销修改')}
          </Button>
          <Button variant="primary" size="sm" disabled={!dirty || saving || loading} onClick={() => void save()}>
            {saving ? <Loader2 size={13} className="spin" /> : null}
            {t('保存并发配置')}
          </Button>
        </div>
      </footer>
    </section>
  );
}
