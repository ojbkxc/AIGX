/**
 * 并发请求面板（`/routing` 左栏「并发请求」项）—— 对照 A2A v3.7.4 `RoutingParallelPanel`。
 *
 * 后端：`GET/PUT /api/routing/parallel`（配置保存 + 校验 + revision CAS）。
 * 执行面：数据面已接通（`src/api/openai/parallel_exec.rs`，视图回执 `executionWired: true`）。
 * 旧版视图没有该字段（`undefined`）时，面板如实提示「本版本网关尚未执行并发」，
 * 不假称已生效。
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2, RefreshCw, Search } from 'lucide-react';
import { request } from '../../api/client';
import ConfirmDialog, { type ConfirmState } from '../../components/ConfirmDialog';
import { Badge, Button, Switch } from '../../components/ui';
import {
  simulateParallel,
  summarizeTargetParallel,
  type ParallelCandidate,
  type ParallelSimScenario,
} from './parallelSim';

export type ParallelSpreadMode = 'queue_order' | 'prefer_cross_provider' | 'cross_provider_only';
export type ParallelTriggerMode = 'immediate' | 'hedged';
type SpreadMode = ParallelSpreadMode;
type TriggerMode = ParallelTriggerMode;

/** 总览保存成功后派发：同页其他并发视图（按目标弹窗 / rail 徽标）据此同步。 */
export const PARALLEL_CHANGED_EVENT = 'rt:parallel-changed';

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
  candidates?: ParallelCandidate[];
  missing?: boolean;
}

interface ParallelView {
  settings: ParallelSettings;
  defaults?: ParallelSettings;
  revision: string;
  configured: boolean;
  targets: ParallelTarget[];
  modelLastUsed?: Record<string, number>;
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
  const [search, setSearch] = useState('');
  const [onlyEnabled, setOnlyEnabled] = useState(false);
  const [previewTargetId, setPreviewTargetId] = useState('');
  const [scenario, setScenario] = useState<ParallelSimScenario>('slow-first');
  const [confirmState, setConfirmState] = useState<ConfirmState | null>(null);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError('');
    request<{ success?: boolean; data?: ParallelView }>('GET', '/api/routing/parallel')
      .then((res) => {
        if (!alive) return;
        if (!res?.success || !res.data) throw new Error('Invalid parallel policy response');
        const nextView = res.data;
        const nextSettings = nextView.settings ?? DEFAULT_PARALLEL_SETTINGS;
        setView(nextView);
        setDraft(nextSettings);
        setPreviewTargetId((cur) => {
          if (cur && (nextView.targets ?? []).some((item) => item.id === cur)) return cur;
          const preferred = (nextView.targets ?? []).find((item) => isTargetEnabled(nextSettings, item.id) && item.accountCount >= 2)
            || (nextView.targets ?? []).find((item) => item.accountCount >= 2)
            || (nextView.targets ?? [])[0];
          return preferred?.id || '';
        });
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

  const requestResetDefaults = (): void => {
    setConfirmState({
      title: t('恢复建议值'),
      message: t('将恢复并发请求建议值（总开关关闭、默认严格按路由顺序），保存后才生效。'),
      confirmText: t('恢复'),
      onConfirm: () => {
        setDraft(structuredClone(view?.defaults ?? DEFAULT_PARALLEL_SETTINGS));
        setNotice('');
      },
    });
  };

  const dirty = Boolean(view && draft && JSON.stringify(draft) !== JSON.stringify(view.settings));
  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  const sortedTargets = useMemo(() => {
    if (!view) return [];
    const lastUsed = view.modelLastUsed || {};
    return [...(view.targets ?? [])].sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'group' ? -1 : 1;
      const aUsed = (a.modelId ? lastUsed[a.modelId] : 0) || 0;
      const bUsed = (b.modelId ? lastUsed[b.modelId] : 0) || 0;
      if (aUsed !== bUsed) return bUsed - aUsed;
      return a.label.localeCompare(b.label);
    });
  }, [view]);

  const query = search.trim().toLowerCase();
  const visibleTargets = useMemo(() => {
    if (!draft) return [];
    return sortedTargets.filter((target) => {
      if (onlyEnabled && !isTargetEnabled(draft, target.id)) return false;
      if (!query) return true;
      return target.label.toLowerCase().includes(query)
        || (target.modelId || '').toLowerCase().includes(query)
        || target.id.toLowerCase().includes(query);
    });
  }, [sortedTargets, draft, onlyEnabled, query]);

  const previewTarget = useMemo(
    () => sortedTargets.find((item) => item.id === previewTargetId) || sortedTargets[0],
    [sortedTargets, previewTargetId],
  );

  const sim = useMemo(
    () => (draft ? simulateParallel(draft, previewTarget, scenario, t) : null),
    [draft, previewTarget, scenario, t],
  );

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

  const enabledCount = draft.enabledTargets.length;
  const totalAttempts = draft.concurrency + draft.refillAttempts;

  return (
    <section className="rt-parallel-panel" aria-label={t('并发请求')}>
      <header className="rt-parallel-head">
        <div>
          <h2>{t('并发请求')}</h2>
          <p className="form-hint">
            {t('同一请求同时向多个候选渠道发车，取最先成功的一路。')}
          </p>
        </div>
        <div className="rt-parallel-head-actions">
          <Button variant="outline" size="sm" onClick={requestResetDefaults} disabled={loading || saving}>
            {t('恢复建议值')}
          </Button>
          <Button variant="outline" size="sm" onClick={reloadAll} disabled={loading || saving || dirty}>
            <RefreshCw size={13} /> {t('重新读取')}
          </Button>
        </div>
      </header>

      {view.executionWired !== true ? (
        <div className="rt-notice rt-notice-warn" role="status">
          {t('配置可保存并做版本校验；但 AIGX 数据面尚未接入并发多路发车执行，保存不会改变实际请求行为。')}
        </div>
      ) : null}

      {draft.enabled && enabledCount === 0 ? (
        <div className="rt-notice rt-notice-warn" role="status">
          {t('尚未开启任何模型或路由组，当前所有请求仍走常规串行流程。请在下方按需开启。')}
        </div>
      ) : null}

      <div className="rt-parallel-split">
        <div className="rt-parallel-main">
          <fieldset disabled={loading || saving} style={{ border: 0, margin: 0, minWidth: 0, padding: 0 }}>
            <div className="rt-parallel-strip">
              <span>{t('单次最多尝试 {{n}} 路', { n: totalAttempts })}{draft.refillAttempts === 0 ? t('（不补位）') : ''}</span>
            </div>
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
              <div className="rt-parallel-targets-head">
                <h3>{t('启用范围（{{n}} 个）', { n: enabledCount })}</h3>
                <div className="rt-parallel-target-tools">
                  <div className="rt-parallel-search">
                    <Search size={13} aria-hidden="true" />
                    <input
                      type="search"
                      className="form-input"
                      value={search}
                      placeholder={t('搜索模型或路由组')}
                      aria-label={t('搜索模型或路由组')}
                      onChange={(e) => setSearch(e.target.value)}
                    />
                  </div>
                  <Button
                    variant={onlyEnabled ? 'secondary' : 'outline'}
                    size="sm"
                    onClick={() => setOnlyEnabled((v) => !v)}
                  >
                    {t('仅看已开')}
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={saving || enabledCount === 0}
                    onClick={() => patch({ enabledTargets: [], overrides: {} })}
                  >
                    {t('全部关闭')}
                  </Button>
                </div>
              </div>

              {sortedTargets.length === 0 ? (
                <p className="form-hint">{t('当前没有可启用的模型或路由组（启用渠道需声明模型，或先建立路由组）。')}</p>
              ) : visibleTargets.length === 0 ? (
                <p className="form-hint">{t('没有匹配的模型或路由组')}</p>
              ) : (
                <ul className="rt-parallel-target-list">
                  {visibleTargets.map((target) => {
                    const checked = draft.enabledTargets.includes(target.id);
                    const insufficient = target.accountCount < 2
                      || (draft.spreadMode === 'cross_provider_only' && target.providerCount < 2);
                    return (
                      <li key={target.id}>
                        <label>
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={(e) => toggleTarget(target.id, e.target.checked)}
                          />
                          <span>{target.label || target.id}</span>
                          {target.kind === 'group' ? <Badge tone="info">{t('路由组')}</Badge> : null}
                          <small className={checked && insufficient ? 'rt-parallel-warn-text' : undefined}>
                            {insufficient
                              ? t('仅 {{a}} 个可用渠道（{{p}} 家提供商）· 候选不足时自动单路', { a: target.accountCount, p: target.providerCount })
                              : t('{{p}} 个提供商 · {{a}} 个渠道', { p: target.providerCount, a: target.accountCount })}
                            {checked ? ` · ${summarizeTargetParallel(draft, target.id, t)}` : ''}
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

          <section className="rt-parallel-card" aria-label={t('消耗提醒与安全边界')}>
            <h3>{t('消耗提醒与安全边界')}</h3>
            <div className="rt-parallel-boundaries">
              <div className="rt-parallel-boundary is-warn">
                <b>{t('可能产生多倍请求与额度消耗')}</b>
                <p>{t('被取消的在途请求仍可能已被上游计次或计费；建议只对核心或波动模型开启，或改用「首字超时后补发」。')}</p>
              </div>
              <div className="rt-parallel-boundary">
                <b>{t('不适用任务自动单路执行')}</b>
                <p>{t('图片生成、视频生成、图片兼容接管与模型连通性测试始终单路发送，不会触发多路并发。')}</p>
              </div>
              <div className="rt-parallel-boundary">
                <b>{t('先响应先采纳，绝不混拼')}</b>
                <p>{t('任一路开始输出有效内容即锁定该路并中止其余请求，客户端只会收到完整的一份回答。')}</p>
              </div>
              <div className="rt-parallel-boundary">
                <b>{t('主动取消不计入失败保护')}</b>
                <p>{t('被取消的在途路线不会触发限流冷却或连续失败熔断，只有真实上游报错才计入错误处理。')}</p>
              </div>
            </div>
          </section>
        </div>

        <aside className="rt-parallel-sim" aria-label={t('过程推演')}>
          <div className="rt-parallel-card">
            <div className="rt-parallel-sim-head">
              <h3>{t('过程推演')}</h3>
              {sortedTargets.length > 0 ? (
                <select
                  className="form-input rt-parallel-sim-select"
                  aria-label={t('选择推演模型')}
                  value={previewTarget?.id || ''}
                  onChange={(e) => setPreviewTargetId(e.target.value)}
                >
                  {sortedTargets.map((item) => (
                    <option key={item.id} value={item.id}>{item.label || item.id}</option>
                  ))}
                </select>
              ) : null}
            </div>

            <div className="rt-parallel-scenarios" role="group" aria-label={t('推演场景')}>
              {([
                ['slow-first', '首路偏慢'],
                ['rate-limit-refill', '遇 429 补位'],
                ['all-failed', '全员失败'],
              ] as const).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  className={`rt-parallel-scenario-btn${scenario === key ? ' is-on' : ''}`}
                  aria-pressed={scenario === key}
                  onClick={() => setScenario(key)}
                >
                  {t(label)}
                </button>
              ))}
            </div>

            {sim ? (
              <div className="rt-parallel-sim-body">
                <div className={`rt-parallel-sim-summary${sim.tone === 'warn' ? ' is-warn' : ''}`}>
                  <strong>{sim.headline}</strong>
                  <p>{sim.summary}</p>
                </div>
                <div className="rt-parallel-stats">
                  <div className="rt-parallel-stat">
                    <span>{t('同时发起')}</span>
                    <b>{t('{{n}} 路', { n: sim.initialCount })}</b>
                  </div>
                  <div className="rt-parallel-stat">
                    <span>{t('尝试上限')}</span>
                    <b>{t('{{n}} 路', { n: sim.maxAttempts })}</b>
                  </div>
                  <div className="rt-parallel-stat">
                    <span>{t('预计额度开销')}</span>
                    <b>{sim.costLabel}</b>
                  </div>
                </div>
                <div className="rt-parallel-lanes">
                  {sim.lanes.map((lane) => {
                    const leftPct = Math.min(92, (lane.startSec / sim.maxTimelineSec) * 100);
                    const widthPct = Math.max(8, Math.min(100 - leftPct, ((lane.endSec - lane.startSec) / sim.maxTimelineSec) * 100));
                    const tone = lane.status === 'winner' ? 'success' : lane.status === 'rate-limit' ? 'warning' : lane.status === 'error' ? 'danger' : 'neutral';
                    return (
                      <div key={lane.id} className={`rt-parallel-lane${lane.status === 'winner' ? ' is-winner' : ''}`}>
                        <div className="rt-parallel-lane-head">
                          <span className="rt-parallel-lane-batch">{lane.batchLabel}</span>
                          <span className="rt-parallel-lane-name" title={lane.accountName}>{lane.accountName}</span>
                          <Badge tone={tone}>{lane.statusText}</Badge>
                        </div>
                        <div className="rt-parallel-track" aria-hidden="true">
                          <div className={`rt-parallel-bar is-${lane.status}`} style={{ left: `${leftPct}%`, width: `${widthPct}%` }} />
                        </div>
                        <p className="rt-parallel-lane-detail">{lane.detail}</p>
                      </div>
                    );
                  })}
                </div>
              </div>
            ) : null}
            <p className="form-hint rt-parallel-sim-foot">
              {t('左侧调整参数后，此处按当前真实路由候选实时推演并发过程。')}
            </p>
          </div>
        </aside>
      </div>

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
      <ConfirmDialog state={confirmState} onClose={() => setConfirmState(null)} />
    </section>
  );
}
