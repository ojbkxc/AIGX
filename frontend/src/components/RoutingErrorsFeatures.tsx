// Ported from Agent2API v3.7.4 routing-errors-{types,rules,exceptions,preview,simulation,dialog}.
// AIGX 使用原生表单控件与 modal-* 样式承载上游同等交互。
import FilterDisclosure from './ui/FilterDisclosure';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { ChevronDown, Clock3, Plus, Route, Settings2, ShieldCheck, X } from 'lucide-react';
import { Badge, Button, Input, Select, Switch } from './ui';

export type ErrorKind = 'rate_limit' | 'quota' | 'auth' | 'balance' | 'transient' | 'unsupported' | 'bad_request' | 'content' | 'unknown';
export type ErrorAction = 'switch_account' | 'retry_then_switch' | 'refresh_then_switch' | 'switch_provider' | 'return_error';
export type CooldownMode = 'upstream' | 'fixed' | 'protection' | 'deprioritize' | 'none';
export type CooldownScope = 'auto' | 'model' | 'account' | 'provider';
export type ErrorRuleScene =
  | 'rate_429'
  | 'transient_5xx'
  | 'auth_401'
  | 'balance_402'
  | 'unsupported_501'
  | 'bad_request'
  | 'content'
  | 'custom';
export type RateLimitMatchMode = 'all_429' | 'rate_only' | 'quota_only';

export interface ErrorRule {
  id: string; name: string; kind: ErrorKind;
  /** 附加错误类型：同一条规则可同时命中多个大类（如 429 同时涵盖限流与额度耗尽）。 */
  extraKinds?: ErrorKind[];
  statuses: number[]; code: string; provider: string; model: string; enabled: boolean; action: ErrorAction;
  /** 规则级原账号重发次数（null/缺省 = 跟随全局）。 */
  resends?: number | null;
  /** 规则级重发间隔秒数（null/缺省 = 跟随全局）。 */
  intervalSeconds?: number | null;
  cooldown: CooldownMode; fallbackSeconds: number; exponential: boolean;
  fallbackCapSeconds: number; scope: CooldownScope;
}
export interface PluginErrorRule extends ErrorRule { pluginRuleId: string; reason?: string }
export interface ErrorSettings {
  resends: number; switches: number; intervalSeconds: number; waitBudgetSeconds: number;
  cooldownFloorSeconds: number; backoff: boolean; backoffSeconds: number; backoffCapSeconds: number;
  sink: boolean; sinkSeconds: number; breaker: boolean; breakerFailures: number;
  breakerSeconds: number; breakerSuccesses: number; rules: ErrorRule[]; overrides: ErrorRule[];
}
export type Provider = { id: string; label: string };

/** 错误处理设置保存后广播（对齐 A2A `ERROR_POLICY_CHANGED`；路由页其他面板可据此刷新）。 */
export const ERROR_POLICY_CHANGED = 'rt:routing-errors-changed';

export const KIND_LABEL: Record<ErrorKind, string> = {
  rate_limit: '请求限流', quota: '额度耗尽', auth: '登录失效', balance: '余额不足',
  transient: '连接或服务异常', unsupported: '能力不支持', bad_request: '请求有误',
  content: '内容被拒绝', unknown: '其他错误',
};
export const ACTION_LABEL: Record<ErrorAction, string> = {
  switch_account: '直接换账号', retry_then_switch: '先重发，再换账号',
  refresh_then_switch: '续期一次，失败再换号', switch_provider: '跳过提供商', return_error: '直接返回错误',
};
const SCOPE_LABEL: Record<CooldownScope, string> = {
  auto: '跟随上游限制范围', model: '当前账号的当前模型', account: '当前账号的全部模型', provider: '整个提供商',
};

export function sceneOptions(t: TFunction): Array<{
  value: ErrorRuleScene; label: string; short: string; kind: ErrorKind; extraKinds: ErrorKind[]; statuses: number[];
}> {
  return [
    { value: 'rate_429', label: t('429 · 限流或额度不足'), short: '429', kind: 'rate_limit', extraKinds: ['quota'], statuses: [429] },
    { value: 'transient_5xx', label: t('5xx · 连接或服务异常'), short: '5xx', kind: 'transient', extraKinds: [], statuses: [408, 500, 502, 503, 504] },
    { value: 'auth_401', label: t('401 · 登录失效'), short: '401', kind: 'auth', extraKinds: [], statuses: [401] },
    { value: 'balance_402', label: t('402 · 余额不足'), short: '402', kind: 'balance', extraKinds: [], statuses: [402] },
    { value: 'unsupported_501', label: t('501 · 能力不支持'), short: '501', kind: 'unsupported', extraKinds: [], statuses: [501] },
    { value: 'bad_request', label: t('400 · 请求有误'), short: '400', kind: 'bad_request', extraKinds: [], statuses: [400, 413, 422] },
    { value: 'content', label: t('内容被拒绝'), short: t('内容被拒绝'), kind: 'content', extraKinds: [], statuses: [] },
    { value: 'custom', label: t('其他状态码'), short: t('自定义状态码'), kind: 'unknown', extraKinds: [], statuses: [] },
  ];
}

export function ruleSceneOf(rule: Pick<ErrorRule, 'kind'>): ErrorRuleScene {
  if (rule.kind === 'rate_limit' || rule.kind === 'quota') return 'rate_429';
  if (rule.kind === 'transient') return 'transient_5xx';
  if (rule.kind === 'auth') return 'auth_401';
  if (rule.kind === 'balance') return 'balance_402';
  if (rule.kind === 'unsupported') return 'unsupported_501';
  if (rule.kind === 'bad_request') return 'bad_request';
  if (rule.kind === 'content') return 'content';
  return 'custom';
}

export function rateMatchModeOf(rule: Pick<ErrorRule, 'kind' | 'extraKinds'>): RateLimitMatchMode {
  if (rule.kind === 'quota') {
    return rule.extraKinds?.includes('rate_limit') ? 'all_429' : 'quota_only';
  }
  return rule.extraKinds?.includes('quota') ? 'all_429' : 'rate_only';
}

export function ruleMatchesKind(rule: Pick<ErrorRule, 'kind' | 'extraKinds'>, kind: ErrorKind): boolean {
  return rule.kind === kind || Boolean(rule.extraKinds?.includes(kind));
}

export interface RulePreset {
  id: string;
  title: string;
  description: string;
  build(provider: string, providerName: string, id: string): ErrorRule;
}

export function autoRuleName(
  providerName: string,
  rule: Pick<ErrorRule, 'kind' | 'action' | 'cooldown'>,
  t: TFunction,
): string {
  const scene = ruleSceneOf(rule);
  const short = sceneOptions(t).find((item) => item.value === scene)?.short || t(KIND_LABEL[rule.kind]);
  if (scene === 'rate_429' && rule.action === 'retry_then_switch' && rule.cooldown === 'none') {
    return t('{{provider}} · 429 持续重试', { provider: providerName });
  }
  if (rule.cooldown === 'none') return t('{{provider}} · {{scene}} 不冷却', { provider: providerName, scene: short });
  if (rule.cooldown === 'deprioritize') return t('{{provider}} · {{scene}} 暂排后面', { provider: providerName, scene: short });
  if (rule.action === 'switch_provider') return t('{{provider}} · {{scene}} 跳过', { provider: providerName, scene: short });
  return t('{{provider}} · {{scene}} 处理规则', { provider: providerName, scene: short });
}

export function rulePresets(t: TFunction): RulePreset[] {
  return [
    {
      id: 'retry-429-no-cool',
      title: t('429 持续重试'),
      description: t('不冷却账号，原账号连续多试几次'),
      build: (provider, providerName, id) => ({
        id,
        name: t('{{provider}} · 429 持续重试', { provider: providerName }),
        kind: 'rate_limit',
        extraKinds: ['quota'],
        statuses: [429],
        code: '',
        provider,
        model: '',
        enabled: true,
        action: 'retry_then_switch',
        resends: 10,
        intervalSeconds: 1,
        cooldown: 'none',
        fallbackSeconds: 60,
        exponential: false,
        fallbackCapSeconds: 1800,
        scope: 'auto',
      }),
    },
    {
      id: 'switch-429-upstream',
      title: t('429 立即换号'),
      description: t('遇限流直接换下一个账号并按上游冷却'),
      build: (provider, providerName, id) => ({
        id,
        name: t('{{provider}} · 429 立即换号', { provider: providerName }),
        kind: 'rate_limit',
        extraKinds: ['quota'],
        statuses: [429],
        code: '',
        provider,
        model: '',
        enabled: true,
        action: 'switch_account',
        cooldown: 'upstream',
        fallbackSeconds: 60,
        exponential: false,
        fallbackCapSeconds: 1800,
        scope: 'auto',
      }),
    },
    {
      id: 'deprioritize-429',
      title: t('429 暂排后面'),
      description: t('不冻结账号，仅先排到队尾让别的号先跑'),
      build: (provider, providerName, id) => ({
        id,
        name: t('{{provider}} · 429 暂排后面', { provider: providerName }),
        kind: 'rate_limit',
        extraKinds: ['quota'],
        statuses: [429],
        code: '',
        provider,
        model: '',
        enabled: true,
        action: 'switch_account',
        cooldown: 'deprioritize',
        fallbackSeconds: 60,
        exponential: false,
        fallbackCapSeconds: 600,
        scope: 'auto',
      }),
    },
    {
      id: 'retry-5xx',
      title: t('服务异常重试'),
      description: t('500/502/503/504 先原账号重发，失败再换号'),
      build: (provider, providerName, id) => ({
        id,
        name: t('{{provider}} · 5xx 服务异常重试', { provider: providerName }),
        kind: 'transient',
        statuses: [408, 500, 502, 503, 504],
        code: '',
        provider,
        model: '',
        enabled: true,
        action: 'retry_then_switch',
        cooldown: 'protection',
        fallbackSeconds: 60,
        exponential: false,
        fallbackCapSeconds: 1800,
        scope: 'auto',
      }),
    },
  ];
}

export function ruleLabel(rule: ErrorRule, t: TFunction): string {
  return rule.id === rule.kind ? t(KIND_LABEL[rule.kind]) : rule.name;
}

export function toErrorRule(rule: ErrorRule): ErrorRule {
  const extraKinds = (rule.extraKinds || []).filter((item, idx, arr) => item !== rule.kind && arr.indexOf(item) === idx);
  const out: ErrorRule = {
    id: rule.id,
    name: rule.name,
    kind: rule.kind,
    statuses: [...rule.statuses],
    code: rule.code,
    provider: rule.provider,
    model: rule.model,
    enabled: rule.enabled,
    action: rule.action,
    cooldown: rule.cooldown,
    fallbackSeconds: rule.fallbackSeconds,
    exponential: rule.exponential,
    fallbackCapSeconds: rule.fallbackCapSeconds,
    scope: rule.scope,
  };
  if (extraKinds.length > 0) out.extraKinds = extraKinds;
  if (rule.action === 'retry_then_switch') {
    if (typeof rule.resends === 'number' && Number.isInteger(rule.resends)) out.resends = rule.resends;
    if (typeof rule.intervalSeconds === 'number' && Number.isInteger(rule.intervalSeconds)) out.intervalSeconds = rule.intervalSeconds;
  }
  return out;
}

export function matchesPluginRuleOverride(rule: ErrorRule, pluginRule: PluginErrorRule): boolean {
  return rule.id === pluginRule.id || (rule.provider === pluginRule.provider && rule.id === pluginRule.pluginRuleId);
}

/**
 * 新增或更新提供商/自定义覆盖规则：
 * - 编辑已有规则：原地更新，保留原有优先级顺序；
 * - 新增自定义规则：默认插入最前（最高优先级，并在列表中排在最前）；
 * - 首次修改插件默认规则：追加在自定义规则之后，避免盖过用户自定义规则。
 */
export function upsertErrorOverride(
  overrides: ErrorRule[],
  rule: ErrorRule,
  pluginDefault?: PluginErrorRule,
): ErrorRule[] {
  const matches = (item: ErrorRule) => (pluginDefault ? matchesPluginRuleOverride(item, pluginDefault) : item.id === rule.id);
  if (overrides.some(matches)) return overrides.map((item) => (matches(item) ? rule : item));
  return pluginDefault ? [...overrides, rule] : [rule, ...overrides];
}

interface ProviderRuleEntry {
  id: string; rule: ErrorRule; custom: boolean; pluginDefault?: PluginErrorRule;
  overridden: boolean; overrideIndex: number;
}

/** 合并用户自定义覆盖规则与插件默认规则，避免同一插件规则在界面上重复计数。 */
export function mergeProviderRules(settings: ErrorSettings, providerRules: PluginErrorRule[] = []): ProviderRuleEntry[] {
  const consumed = new Set<number>();
  const overriddenPluginEntries: ProviderRuleEntry[] = [];
  const defaultPluginEntries: ProviderRuleEntry[] = [];
  for (const pluginRule of providerRules) {
    const overrideIndex = settings.overrides.findIndex((item, index) => !consumed.has(index)
      && matchesPluginRuleOverride(item, pluginRule));
    if (overrideIndex >= 0) consumed.add(overrideIndex);
    const overrideRule = overrideIndex >= 0 ? settings.overrides[overrideIndex] : undefined;
    const entry: ProviderRuleEntry = {
      id: pluginRule.id,
      rule: toErrorRule(overrideRule ?? pluginRule),
      custom: false,
      pluginDefault: pluginRule,
      overridden: Boolean(overrideRule),
      overrideIndex,
    };
    if (overrideRule) overriddenPluginEntries.push(entry);
    else defaultPluginEntries.push(entry);
  }
  const customEntries: ProviderRuleEntry[] = [];
  settings.overrides.forEach((overrideRule, overrideIndex) => {
    if (!consumed.has(overrideIndex)) {
      customEntries.push({
        id: overrideRule.id,
        rule: toErrorRule(overrideRule),
        custom: true,
        overridden: false,
        overrideIndex,
      });
    }
  });
  return [...customEntries, ...overriddenPluginEntries, ...defaultPluginEntries];
}

/** 排列提供商处理规则分组：含自定义规则的分组排最前，其次是已修改过的插件分组，最后是未修改的默认分组。 */
export function orderProviderGroupIds(
  providers: readonly { id: string }[],
  mergedEntries: readonly ProviderRuleEntry[],
): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];
  const present = new Set(mergedEntries.map((item) => item.rule.provider || '*'));
  const overriddenProviders = new Set(
    mergedEntries.filter((item) => item.overridden).map((item) => item.rule.provider || '*'),
  );
  const push = (id: string) => {
    if (id && present.has(id) && !seen.has(id)) {
      seen.add(id);
      ordered.push(id);
    }
  };
  for (const item of mergedEntries) if (item.custom) push(item.rule.provider || '*');
  for (const item of providers) if (overriddenProviders.has(item.id)) push(item.id);
  for (const id of overriddenProviders) push(id);
  for (const item of providers) push(item.id);
  for (const item of mergedEntries) push(item.rule.provider || '*');
  return ordered;
}

export function duration(seconds: number, t: TFunction): string {
  if (!seconds) return t('不冷却');
  if (seconds >= 3600 && seconds % 3600 === 0) return t('{{n}} 小时', { n: seconds / 3600 });
  if (seconds >= 60 && seconds % 60 === 0) return t('{{n}} 分钟', { n: seconds / 60 });
  return t('{{n}} 秒', { n: seconds });
}

export function cooldownSummary(rule: ErrorRule, settings: ErrorSettings, t: TFunction): string {
  if (rule.cooldown === 'none') return t('不冷却');
  if (rule.cooldown === 'deprioritize') return t('优先级调到最低（{{d}} 后恢复）', { d: duration(rule.fallbackSeconds, t) });
  if (rule.cooldown === 'protection') return settings.backoff ? t('失败后休息 {{d}}', { d: duration(settings.backoffSeconds, t) }) : t('不冷却');
  if (rule.cooldown === 'fixed') return t('固定 {{d}}', { d: duration(rule.fallbackSeconds, t) });
  return t('上游时间，缺失用 {{d}}', { d: duration(rule.fallbackSeconds, t) });
}

export function providerRuleSummary(rule: ErrorRule, settings: ErrorSettings, t: TFunction): string {
  const parts: string[] = [rule.statuses.join(', ') || t(KIND_LABEL[rule.kind])];
  if (rule.code) parts.push(rule.code);
  if (rule.model) parts.push(rule.model);
  if (rule.action === 'retry_then_switch' && (rule.resends != null || rule.intervalSeconds != null)) {
    const times = rule.resends ?? settings.resends;
    const gap = rule.intervalSeconds ?? settings.intervalSeconds;
    parts.push(t('原账号重发 {{n}} 次（{{gap}} 秒）', { n: times, gap }));
  } else {
    parts.push(t(ACTION_LABEL[rule.action]));
  }
  parts.push(cooldownSummary(rule, settings, t));
  return parts.filter(Boolean).join(' · ');
}

export function describeRulePlain(
  rule: ErrorRule,
  settings: ErrorSettings,
  providerName: string,
  t: TFunction,
): string {
  const errText = rule.statuses.length ? rule.statuses.join(' / ') : t(KIND_LABEL[rule.kind]);
  let actionText = '';
  if (rule.action === 'retry_then_switch') {
    const times = rule.resends ?? settings.resends;
    const gap = rule.intervalSeconds ?? settings.intervalSeconds;
    actionText = t('原账号最多重发 {{n}} 次（间隔 {{gap}} 秒），仍失败再换号', { n: times, gap });
  } else if (rule.action === 'switch_account') {
    actionText = t('直接换下一个账号');
  } else if (rule.action === 'refresh_then_switch') {
    actionText = t('先续期一次，失败再换号');
  } else if (rule.action === 'switch_provider') {
    actionText = t('跳过这家提供商');
  } else {
    actionText = t('直接返回错误');
  }

  let coolText = '';
  if (rule.cooldown === 'none') {
    coolText = t('不冷却账号，后续请求随时继续可用');
  } else if (rule.cooldown === 'deprioritize') {
    coolText = t('不冻结账号，仅先排到后面 {{time}}（成功一次恢复）', { time: duration(rule.fallbackSeconds, t) });
  } else if (rule.cooldown === 'fixed') {
    coolText = t('固定冷却 {{time}} 后恢复', { time: duration(rule.fallbackSeconds, t) });
  } else if (rule.cooldown === 'protection') {
    coolText = settings.backoff
      ? t('按失败保护休息 {{time}} 起', { time: duration(settings.backoffSeconds, t) })
      : t('不额外冷却');
  } else {
    coolText = t('按上游提示冷却（未给时间时用 {{time}}）', { time: duration(rule.fallbackSeconds, t) });
  }

  return t('当 {{provider}} 返回 {{error}} 时：{{action}}；{{cooldown}}。', {
    provider: providerName,
    error: errText,
    action: actionText,
    cooldown: coolText,
  });
}

export function errorPolicyValidation(settings: ErrorSettings, t: TFunction): string | null {
  const fields: Array<[number, number, number, string]> = [
    [settings.resends, 0, 10, t('原账号重发')],
    [settings.switches, 0, 100, t('最多再换账号')],
    [settings.intervalSeconds, 0, 300, t('重发间隔')],
    [settings.waitBudgetSeconds, 0, 300, t('累计等待上限')],
    [settings.cooldownFloorSeconds, 1, 60, t('最短限流冷却')],
    [settings.backoffSeconds, 1, 3600, t('首次休息时间')],
    [settings.backoffCapSeconds, settings.backoffSeconds, 3600, t('连续失败最长休息')],
    [settings.sinkSeconds, 30, 3600, t('最长保留时间')],
    [settings.breakerFailures, 1, 20, t('连续失败阈值')],
    [settings.breakerSeconds, 10, 600, t('保护时长')],
    [settings.breakerSuccesses, 1, 10, t('恢复所需成功次数')],
  ];
  for (const [value, min, max, name] of fields) {
    if (!Number.isInteger(value) || value < min || value > max) {
      return t('{{name}}必须是 {{min}}–{{max}} 的整数', { name, min, max });
    }
  }
  for (const rule of [...settings.rules, ...settings.overrides]) {
    if (!rule.name.trim()) return t('请填写规则名称。');
    if (rule.fallbackCapSeconds < rule.fallbackSeconds) return t('冷却上限不能短于首次冷却时间。');
    if (rule.resends != null && (!Number.isInteger(rule.resends) || rule.resends < 0 || rule.resends > 10)) {
      return t('规则单独重发次数必须是 0–10 的整数');
    }
    if (rule.intervalSeconds != null && (!Number.isInteger(rule.intervalSeconds) || rule.intervalSeconds < 0 || rule.intervalSeconds > 300)) {
      return t('规则单独重发间隔必须是 0–300 的整数');
    }
  }
  return null;
}

const fieldStyle = { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: 12 } as const;
function TextField({ label, value, onChange, placeholder = '' }: { label: string; value: string; onChange(value: string): void; placeholder?: string }): JSX.Element {
  return <div className="form-group"><label>{label}</label><Input aria-label={label} value={value} placeholder={placeholder} onChange={e => onChange(e.target.value)} /></div>;
}
function NumberField({ label, value, onChange, min = 0, max = 300, disabled = false }: { label: string; value: number; onChange(value: number): void; min?: number; max?: number; disabled?: boolean }): JSX.Element {
  return <div className="form-group"><label>{label}</label><Input aria-label={label} type="number" value={value} min={min} max={max} step={1} disabled={disabled}
    onChange={e => { const next = Number(e.target.value); if (Number.isFinite(next)) onChange(next); }} /></div>;
}
function MiniNumber({ label, unit, value, min = 0, max = 86400, onChange }: {
  label: string; unit: string; value: number; min?: number; max?: number; onChange(value: number): void;
}): JSX.Element {
  return <div className="form-group"><label>{label}</label>
    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
      <Input aria-label={label} type="number" min={min} max={max} step={1} value={value}
        onChange={e => { const next = Number(e.target.value); if (Number.isFinite(next)) onChange(Math.max(min, Math.min(max, Math.round(next)))); }} />
      <span className="form-hint">{unit}</span>
    </div>
  </div>;
}
function Choice<Value extends string>({ label, value, options, onChange, disabled = false }: { label: string; value: Value; options: ReadonlyArray<{ value: Value; label: string }>; onChange(value: Value): void; disabled?: boolean }): JSX.Element {
  return <div className="form-group"><label>{label}</label><Select aria-label={label} value={value} disabled={disabled} onChange={e => onChange(e.target.value as Value)}>
    {options.map(item => <option key={item.value} value={item.value}>{item.label}</option>)}
  </Select></div>;
}
function Toggle({ label, description, checked, onChange }: { label: string; description?: string; checked: boolean; onChange(value: boolean): void }): JSX.Element {
  return <label className="rt-special-check" style={{ alignItems: 'flex-start' }}><input type="checkbox" checked={checked} onChange={e => onChange(e.target.checked)} />
    <span>{label}{description ? <small className="form-hint" style={{ display: 'block', marginTop: 4 }}>{description}</small> : null}</span></label>;
}

function cooldownExplain(mode: CooldownMode, t: TFunction): { hint: string; inputLabel?: string } {
  if (mode === 'none') return { hint: t('不冻结账号也不降权，后续请求随时继续可用。') };
  if (mode === 'upstream') return { hint: t('优先按上游返回时间冷却；未给时间时用兜底时长。'), inputLabel: t('兜底') };
  if (mode === 'fixed') return { hint: t('出错后休息固定秒数，到点自动恢复参与。'), inputLabel: t('休息') };
  if (mode === 'deprioritize') return { hint: t('不冻结账号，仅暂排到队尾，成功一次立即恢复。'), inputLabel: t('保留') };
  return { hint: t('跟随「失败保护」里的退避与熔断节奏自动休息。') };
}

export function ErrorRuleEditor({ rule, settings, providers, exception, isNew = false, pluginDefault, onClose, onSave }: {
  rule: ErrorRule; settings: ErrorSettings; providers: Provider[]; exception: boolean; isNew?: boolean; pluginDefault?: PluginErrorRule;
  onClose(): void; onSave(rule: ErrorRule): void;
}): JSX.Element {
  const { t } = useTranslation();
  const [draft, setDraft] = useState(() => structuredClone(rule));
  const [customName, setCustomName] = useState(() => !isNew);
  const [statuses, setStatuses] = useState(rule.statuses.join(', '));
  const [activePreset, setActivePreset] = useState<string | null>(
    isNew && rule.kind === 'rate_limit' && rule.cooldown === 'none' ? 'retry-429-no-cool' : null,
  );
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const close = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose(); };
    document.addEventListener('keydown', close);
    return () => document.removeEventListener('keydown', close);
  }, [onClose]);

  const providerNameOf = (id: string) => (id === '*' ? t('全部提供商') : providers.find(item => item.id === id)?.label || id);
  const patch = (next: Partial<ErrorRule>, fromPreset = false) => {
    if (!fromPreset) setActivePreset(null);
    setDraft(current => {
      const updated = { ...current, ...next };
      if (updated.kind !== 'auth' && updated.action === 'refresh_then_switch') updated.action = 'switch_account';
      if (updated.fallbackCapSeconds < updated.fallbackSeconds) updated.fallbackCapSeconds = updated.fallbackSeconds;
      if (exception && !customName && !fromPreset) updated.name = autoRuleName(providerNameOf(updated.provider), updated, t);
      return updated;
    });
  };

  const presets = useMemo(() => rulePresets(t), [t]);
  const scenes = useMemo(() => sceneOptions(t), [t]);
  const currentScene = ruleSceneOf(draft);
  const rateMode = rateMatchModeOf(draft);
  const hasCustomRetry = draft.resends != null || draft.intervalSeconds != null;

  const applyPreset = (presetId: string) => {
    const preset = presets.find(item => item.id === presetId);
    if (!preset) return;
    const built = preset.build(draft.provider, providerNameOf(draft.provider), draft.id);
    setActivePreset(presetId);
    setCustomName(false);
    setStatuses(built.statuses.join(', '));
    setDraft(built);
    setError('');
  };

  const handleSceneChange = (scene: ErrorRuleScene) => {
    const item = scenes.find(entry => entry.value === scene);
    if (!item) return;
    setStatuses(item.statuses.join(', '));
    const nextAction: ErrorAction = item.kind === 'auth'
      ? 'refresh_then_switch'
      : draft.action === 'refresh_then_switch' ? 'switch_account' : draft.action;
    const nextCooldown: CooldownMode = item.kind !== 'transient' && draft.cooldown === 'protection' ? 'upstream' : draft.cooldown;
    patch({
      kind: item.kind,
      extraKinds: [...item.extraKinds],
      statuses: [...item.statuses],
      action: nextAction,
      cooldown: nextCooldown,
    });
  };

  const handleRateModeChange = (mode: RateLimitMatchMode) => {
    if (mode === 'all_429') patch({ kind: 'rate_limit', extraKinds: ['quota'] });
    else if (mode === 'rate_only') patch({ kind: 'rate_limit', extraKinds: [] });
    else patch({ kind: 'quota', extraKinds: [] });
  };

  const actionOptions: Array<{ value: ErrorAction; label: string }> = draft.kind === 'auth'
    ? [
      { value: 'refresh_then_switch', label: t('先自动续期 1 次，失败再换号') },
      { value: 'switch_account', label: t('直接换下一个账号') },
      { value: 'switch_provider', label: t('跳过这家提供商，换其他家') },
      { value: 'return_error', label: t('直接返回错误给客户端') },
    ]
    : [
      { value: 'retry_then_switch', label: t('原账号先重发，仍失败再换号') },
      { value: 'switch_account', label: t('直接换下一个账号') },
      { value: 'switch_provider', label: t('跳过这家提供商，换其他家') },
      { value: 'return_error', label: t('直接返回错误给客户端') },
    ];

  const cooldownSegments: Array<{ value: CooldownMode; label: string }> = draft.kind === 'transient'
    ? [
      { value: 'none', label: t('不冷却') },
      { value: 'protection', label: t('失败保护') },
      { value: 'fixed', label: t('固定时长') },
      { value: 'deprioritize', label: t('降优先级') },
    ]
    : [
      { value: 'none', label: t('不冷却') },
      { value: 'upstream', label: t('按上游提示') },
      { value: 'fixed', label: t('固定时长') },
      { value: 'deprioritize', label: t('降优先级') },
    ];
  const coolInfo = cooldownExplain(draft.cooldown, t);
  const advancedCount = [
    exception && customName && !isNew,
    Boolean(draft.model.trim()),
    Boolean(draft.code.trim()),
    exception && currentScene === 'rate_429' && rateMode !== 'all_429',
    draft.scope !== 'auto',
    draft.exponential,
  ].filter(Boolean).length;

  const save = () => {
    const finalName = draft.name.trim() || autoRuleName(providerNameOf(draft.provider), draft, t);
    const values = statuses.split(/[,，\s]+/).filter(Boolean);
    if (exception && currentScene === 'custom' && values.length === 0 && !draft.code.trim()) {
      setError(t('请至少填写一个状态码（例如 429 或 529）或业务码。'));
      return;
    }
    if (values.some(text => !/^\d{3}$/.test(text) || Number(text) < 400 || Number(text) > 599)) {
      setError(t('状态码请填写 400–599 的整数，多个值用逗号分隔。'));
      return;
    }
    if (![draft.fallbackSeconds, draft.fallbackCapSeconds].every(value => Number.isInteger(value) && value >= 1 && value <= 86400)
      || draft.fallbackCapSeconds < draft.fallbackSeconds) {
      setError(t('冷却时间必须在 1–86400 秒范围，上限不能短于首次时间。'));
      return;
    }
    onSave(toErrorRule({
      ...draft,
      name: finalName,
      provider: draft.provider.trim(),
      code: draft.code.trim(),
      model: draft.model.trim(),
      statuses: [...new Set(values.map(Number))],
    }));
    onClose();
  };

  const title = exception
    ? isNew ? t('添加提供商处理规则') : `${t('编辑规则')} · ${providerNameOf(draft.provider)}`
    : `${t('编辑全局规则')} · ${ruleLabel(rule, t)}`;

  return <div className="modal-overlay" onClick={onClose} role="dialog" aria-modal="true" aria-label={exception ? t('提供商处理规则') : t('编辑处理规则')}>
    <div className="modal" style={{ width: 'min(680px, 94vw)', maxHeight: '90vh', overflow: 'auto' }} onClick={e => e.stopPropagation()}>
      <div className="modal-header"><h3><Settings2 size={16} style={{ verticalAlign: '-3px', marginRight: 6 }} />{title}</h3><button className="modal-close" onClick={onClose} aria-label={t('关闭')}><X size={16} /></button></div>
      <div className="modal-body">
        {pluginDefault?.reason ? <p className="form-hint" style={{ display: 'block', marginBottom: 12 }}>{pluginDefault.reason}</p> : null}

        {exception && isNew ? <div style={{ marginBottom: 12 }}>
          <span className="form-hint" style={{ display: 'block', marginBottom: 6 }}>{t('常用预设')}</span>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            {presets.map(preset => <button key={preset.id} type="button" title={preset.description}
              className={`rt-seg-btn${activePreset === preset.id ? ' is-on' : ''}`} style={{ padding: '4px 10px', borderRadius: 14 }}
              onClick={() => applyPreset(preset.id)}>{preset.title}</button>)}
          </div>
        </div> : null}

        {exception ? <>
          <h4 style={{ margin: '8px 0 6px' }}>{t('触发条件')} <span className="form-hint">{t('满足以下条件时按本规则处理')}</span></h4>
          <div style={fieldStyle}>
            <Choice label={t('规则适用提供商')} value={draft.provider} disabled={Boolean(pluginDefault)} options={[{ value: '*', label: t('全部提供商') }, ...providers.map(item => ({ value: item.id, label: item.label }))]} onChange={provider => patch({ provider })} />
            <Choice label={t('规则错误类型')} value={currentScene} options={scenes.map(item => ({ value: item.value, label: item.label }))} onChange={handleSceneChange} />
          </div>
          {currentScene === 'custom' ? <TextField label={t('上游状态码')} placeholder={t('例如 529，多个用逗号分隔')} value={statuses}
            onChange={text => {
              setStatuses(text);
              const nums = text.split(/[,，\s]+/).filter(Boolean).map(Number).filter(n => Number.isInteger(n) && n >= 400 && n <= 599);
              patch({ statuses: [...new Set(nums)] });
            }} /> : null}
        </> : <div style={{ marginBottom: 12 }}><Badge tone="neutral">{rule.statuses.join(', ') || t('提供商已识别')}</Badge></div>}

        <h4 style={{ margin: '8px 0 6px' }}>{exception ? t('处理策略') : t('默认处理策略')} <span className="form-hint">{exception ? t('先决定是否重发，再决定是否冷却') : t('未配置单独规则的提供商均按此执行')}</span></h4>
        <Choice label={t('错误处置方式')} value={draft.action} options={actionOptions} onChange={action => patch({ action })} />
        {exception && draft.action === 'retry_then_switch' ? <div style={{ marginBottom: 10 }}>
          <Toggle label={t('单独指定重发次数')} checked={hasCustomRetry}
            onChange={checked => patch(checked
              ? { resends: draft.resends ?? Math.max(settings.resends, 5), intervalSeconds: draft.intervalSeconds ?? settings.intervalSeconds }
              : { resends: null, intervalSeconds: null })} />
          {hasCustomRetry ? <div style={fieldStyle}>
            <MiniNumber label={t('最多')} unit={t('次')} min={1} max={10} value={draft.resends ?? settings.resends} onChange={resends => patch({ resends })} />
            <MiniNumber label={t('间隔')} unit={t('秒')} min={0} max={300} value={draft.intervalSeconds ?? settings.intervalSeconds} onChange={intervalSeconds => patch({ intervalSeconds })} />
          </div> : <span className="form-hint" style={{ display: 'block' }}>{t('跟随全局（最多 {{n}} 次，间隔 {{gap}} 秒）', { n: settings.resends, gap: settings.intervalSeconds })}</span>}
        </div> : null}

        <div className="form-group"><label>{t('账号冷却')}</label>
          <div className="rt-seg" role="group" aria-label={t('冷却方式')}>
            {cooldownSegments.map(item => <button key={item.value} type="button" aria-pressed={draft.cooldown === item.value}
              className={`rt-seg-btn${draft.cooldown === item.value ? ' is-on' : ''}`} onClick={() => patch({ cooldown: item.value })}>{item.label}</button>)}
          </div>
        </div>
        <p className="form-hint" style={{ margin: '4px 0 8px' }}>{coolInfo.hint}</p>
        {coolInfo.inputLabel ? <div style={{ maxWidth: 220 }}>
          <MiniNumber label={coolInfo.inputLabel} unit={t('秒')} min={1} max={86400} value={draft.fallbackSeconds} onChange={fallbackSeconds => patch({ fallbackSeconds })} />
        </div> : null}

        {exception ? <div style={{ padding: 10, borderRadius: 8, background: 'var(--hover-bg)', margin: '10px 0', fontSize: 12.5 }} aria-live="polite">
          <strong>{t('生效预览：')}</strong>{describeRulePlain(draft, settings, providerNameOf(draft.provider), t)}
        </div> : null}

        {exception || draft.cooldown !== 'none' ? <div style={{ marginTop: 10 }}>
          <button type="button" className="rt-seg-btn" style={{ width: '100%', display: 'flex', alignItems: 'center', gap: 6 }} aria-expanded={advancedOpen}
            onClick={() => setAdvancedOpen(!advancedOpen)}>
            <span>{exception ? t('高级选项（名称、限定模型、业务码、影响范围）') : t('高级选项（影响范围、连续失败延长）')}</span>
            {advancedCount > 0 ? <Badge tone="info">{t('已改 {{n}} 项', { n: advancedCount })}</Badge> : null}
            <ChevronDown size={13} style={{ marginLeft: 'auto', transform: advancedOpen ? 'rotate(180deg)' : undefined }} />
          </button>
          {advancedOpen ? <div style={{ padding: '10px 2px' }}>
            {exception ? <>
              <TextField label={t('规则名称')} value={draft.name} onChange={name => { setCustomName(true); patch({ name }); }} />
              {currentScene === 'rate_429' ? <Choice label={t('429 匹配范围')} value={rateMode} options={[
                { value: 'all_429', label: t('全部 429（同时涵盖限流与额度耗尽）') },
                { value: 'rate_only', label: t('仅请求限流（不含额度耗尽）') },
                { value: 'quota_only', label: t('仅额度耗尽') },
              ]} onChange={handleRateModeChange} /> : null}
              <div style={fieldStyle}>
                <TextField label={t('限定模型（可选）')} placeholder={t('留空适用全部模型')} value={draft.model} onChange={model => patch({ model })} />
                <TextField label={t('业务码（可选）')} placeholder={t('准确匹配，不按错误文案猜测')} value={draft.code} onChange={code => patch({ code })} />
              </div>
              {currentScene !== 'custom' ? <TextField label={t('上游状态码')} placeholder={t('留空匹配此类全部状态码')} value={statuses}
                onChange={text => {
                  setStatuses(text);
                  const nums = text.split(/[,，\s]+/).filter(Boolean).map(Number).filter(n => Number.isInteger(n) && n >= 400 && n <= 599);
                  patch({ statuses: [...new Set(nums)] });
                }} /> : null}
            </> : null}
            {draft.cooldown !== 'none' ? <>
              <Choice label={t('冷却影响范围')} value={draft.scope} options={(Object.entries(SCOPE_LABEL) as Array<[CooldownScope, string]>).map(([value, label]) => ({ value, label: t(label) }))} onChange={scope => patch({ scope })} />
              {draft.scope !== 'auto' ? <span className="form-hint" style={{ display: 'block', margin: '4px 0 8px' }}>{t('已确认的共享限制范围不能缩小；指定范围只会扩大影响。')}</span> : null}
              {draft.cooldown !== 'protection' ? <>
                <Toggle label={draft.cooldown === 'deprioritize' ? t('连续失败延长降级') : t('连续失败延长冷却')}
                  description={draft.cooldown === 'deprioritize' ? t('连续失败时按比例延长降级时间，成功一次后清除。') : t('只延长自行估算的时间，不修改上游明确的额度重置时间。')}
                  checked={draft.exponential} onChange={exponential => patch({ exponential })} />
                {draft.exponential ? <div style={{ maxWidth: 220, marginTop: 8 }}>
                  <MiniNumber label={t('上限')} unit={t('秒')} min={draft.fallbackSeconds} max={86400} value={draft.fallbackCapSeconds} onChange={fallbackCapSeconds => patch({ fallbackCapSeconds })} />
                </div> : null}
              </> : null}
            </> : null}
          </div> : null}
        </div> : null}

        {!exception ? <p className="form-hint" style={{ marginTop: 12 }}><ShieldCheck size={13} style={{ verticalAlign: '-2px' }} /> {t('已经输出、任务结果不确定、本机校验或风控安全边界仍会停止；提供商专属规则优先于此。')}</p> : null}
        {draft.cooldown === 'fixed' ? <span className="form-hint" style={{ display: 'block', color: '#d97706' }}>{t('固定时间也不能早于上游明确要求的恢复时间。')}</span> : null}
        {error ? <div role="alert" className="error-message">{error}</div> : null}
      </div>
      <div className="modal-footer"><Button variant="outline" onClick={onClose}>{t('取消')}</Button><Button variant="primary" onClick={save}>{exception && isNew ? t('添加规则') : t('应用')}</Button></div>
    </div>
  </div>;
}

function ErrorProviderExceptions({ settings, providers, providerRules, revealGroup, onChange, onAdd, onEdit }: {
  settings: ErrorSettings; providers: Provider[]; providerRules: PluginErrorRule[];
  revealGroup?: { id: string; seq: number } | null;
  onChange(settings: ErrorSettings): void; onAdd(provider: string): void;
  onEdit(rule: ErrorRule, pluginDefault?: PluginErrorRule): void;
}): JSX.Element {
  const { t } = useTranslation();
  const [filter, setFilter] = useState('__all__');
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>({});
  useEffect(() => {
    if (!revealGroup?.id) return;
    setOpenGroups(current => ({ ...current, [revealGroup.id]: true }));
    setFilter(current => (current !== '__all__' && current !== revealGroup.id ? '__all__' : current));
  }, [revealGroup]);
  const merged = useMemo(() => mergeProviderRules(settings, providerRules), [settings, providerRules]);
  const label = (id: string) => id === '*' ? t('通用规则') : providers.find(item => item.id === id)?.label || id;
  const groupIds = useMemo(() => orderProviderGroupIds(providers, merged), [providers, merged]);
  const options = [{ value: '__all__', label: t('全部提供商') }, ...groupIds.map(id => ({ value: id, label: label(id) }))];
  const effectiveFilter = options.some(item => item.value === filter) ? filter : '__all__';
  const groups = groupIds.filter(id => effectiveFilter === '__all__' || id === effectiveFilter).map(id => {
    const entries = merged.filter(item => (item.rule.provider || '*') === id);
    return { id, entries, customized: entries.filter(item => item.custom || item.overridden).length };
  }).filter(group => group.entries.length > 0);
  const toggleEntryEnabled = (entry: ProviderRuleEntry, enabled: boolean) => {
    onChange({
      ...settings,
      overrides: upsertErrorOverride(settings.overrides, toErrorRule({ ...entry.rule, enabled }), entry.pluginDefault),
    });
  };
  return <div className="rt-group-card">
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 }}>
      {groupIds.length ? <FilterDisclosure onResetAdvanced={() => setFilter('__all__')} activeCount={Number(effectiveFilter !== '__all__')}><Select aria-label={t('按提供商筛选')} value={effectiveFilter} onChange={e => setFilter(e.target.value)} style={{ maxWidth: 240 }}>{options.map(item => <option key={item.value} value={item.value}>{item.label}</option>)}</Select></FilterDisclosure> : null}
      <Button variant="outline" size="sm" style={{ marginLeft: 'auto' }} onClick={() => onAdd(effectiveFilter === '__all__' ? (providers[0]?.id || '*') : effectiveFilter)}><Plus size={13} />{t('添加规则')}</Button>
    </div>
    {groups.length ? groups.map(group => {
      const open = effectiveFilter !== '__all__' || Boolean(openGroups[group.id]);
      const customEntries = group.entries.filter(item => item.custom);
      return <div key={group.id} style={{ border: '1px solid var(--border-color)', borderRadius: 8, marginBottom: 8 }}>
        <button type="button" className="rt-seg-btn" style={{ width: '100%', display: 'flex', alignItems: 'center', padding: 10 }} disabled={effectiveFilter !== '__all__'} onClick={() => setOpenGroups(current => ({ ...current, [group.id]: !current[group.id] }))}>
          <strong>{label(group.id)}</strong><span className="form-hint" style={{ marginLeft: 'auto' }}>{t('{{n}} 条规则', { n: group.entries.length })}</span>
          {group.customized ? <Badge tone="info">{t('{{n}} 项已改', { n: group.customized })}</Badge> : null}<ChevronDown size={13} style={{ transform: open ? 'rotate(180deg)' : undefined }} />
        </button>
        {open ? <div style={{ borderTop: '1px solid var(--border-color)' }}>{group.entries.map(entry => {
          const customPos = entry.custom ? customEntries.findIndex(item => item.id === entry.id) : -1;
          const prevCustom = customPos > 0 ? customEntries[customPos - 1] : undefined;
          return <div key={entry.id} style={{ display: 'flex', alignItems: 'center', gap: 6, padding: 10, borderBottom: '1px solid var(--border-color)', opacity: entry.rule.enabled ? undefined : 0.65 }}>
            <div style={{ flex: 1, minWidth: 0 }}><div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}><strong>{entry.rule.name}</strong>
              {entry.custom ? <Badge tone="neutral">{t('自定义')}</Badge> : entry.overridden ? <Badge tone="info">{entry.rule.enabled ? t('已修改') : t('已关闭')}</Badge> : <Badge tone="neutral">{t('插件默认')}</Badge>}
              {entry.rule.cooldown === 'none' ? <Badge tone="neutral">{t('不冷却')}</Badge> : null}
              {entry.custom && !entry.rule.enabled ? <Badge tone="neutral">{t('已关闭')}</Badge> : null}</div><span className="form-hint">{providerRuleSummary(entry.rule, settings, t)}</span></div>
            <Switch checked={entry.rule.enabled} ariaLabel={t('启用规则')} onChange={checked => toggleEntryEnabled(entry, checked)} />
            {entry.custom ? <Button variant="outline" size="sm" disabled={!prevCustom} aria-label={t('提高规则优先级')} onClick={() => {
              if (!prevCustom) return;
              const overrides = [...settings.overrides];
              [overrides[prevCustom.overrideIndex], overrides[entry.overrideIndex]] = [overrides[entry.overrideIndex], overrides[prevCustom.overrideIndex]];
              onChange({ ...settings, overrides });
            }}>↑</Button> : null}
            <Button variant="outline" size="sm" onClick={() => onEdit(entry.rule, entry.pluginDefault)}>{t('编辑')}</Button>
            {entry.overridden ? <Button variant="outline" size="sm" onClick={() => onChange({ ...settings, overrides: settings.overrides.filter(item => entry.pluginDefault ? !matchesPluginRuleOverride(item, entry.pluginDefault) : item.id !== entry.id) })}>{t('恢复默认')}</Button> : null}
            {entry.custom ? <Button variant="outline" size="sm" aria-label={t('移除规则 {{name}}', { name: entry.rule.name })} onClick={() => onChange({ ...settings, overrides: settings.overrides.filter(item => item.id !== entry.id) })}><X size={12} /></Button> : null}
          </div>;
        })}</div> : null}
      </div>;
    }) : <p className="form-hint">{t('暂无提供商处理规则，全部跟随全局规则')}</p>}
  </div>;
}

export function ErrorRules({ settings, providers, providerRules = [], scope, onChange, onPreview, onPreviewProvider }: {
  settings: ErrorSettings; providers: Provider[]; providerRules?: PluginErrorRule[]; scope: 'global' | 'provider';
  onChange(settings: ErrorSettings): void; onPreview(kind: ErrorKind): void; onPreviewProvider?(provider: string): void;
}): JSX.Element {
  const { t } = useTranslation();
  const [editor, setEditor] = useState<{ rule: ErrorRule; exception: boolean; isNew?: boolean; pluginDefault?: PluginErrorRule } | null>(null);
  const [revealGroup, setRevealGroup] = useState<{ id: string; seq: number } | null>(null);
  const apply = (rule: ErrorRule, exception: boolean, pluginDefault?: PluginErrorRule) => {
    if (!exception) {
      const list = settings.rules;
      onChange({ ...settings, rules: list.some(item => item.id === rule.id) ? list.map(item => item.id === rule.id ? rule : item) : [...list, rule] });
      return;
    }
    const isNewCustom = !pluginDefault && !settings.overrides.some(item => item.id === rule.id);
    onChange({ ...settings, overrides: upsertErrorOverride(settings.overrides, rule, pluginDefault) });
    if (isNewCustom) setRevealGroup(prev => ({ id: rule.provider || '*', seq: (prev?.seq ?? 0) + 1 }));
    if (rule.provider && rule.provider !== '*') onPreviewProvider?.(rule.provider);
  };
  const add = (provider: string) => {
    const providerLabel = provider === '*' ? t('全部提供商') : providers.find(item => item.id === provider)?.label || provider;
    const preset = rulePresets(t)[0];
    const id = typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    setEditor({ exception: true, isNew: true, rule: preset.build(provider, providerLabel, `rule-${id}`) });
  };
  return <>
    {scope === 'global' ? <div className="form-group"><div className="rt-table-wrap"><table className="rt-table rt-error-rules"><thead><tr><th>{t('错误类型')}</th><th>{t('处理方式')}</th><th>{t('冷却')}</th><th><span className="sr-only">{t('编辑')}</span></th></tr></thead><tbody>
      {settings.rules.map(rule => <tr key={rule.id}><td><div className="rt-error-rule-name"><strong>{ruleLabel(rule, t)}</strong><span className="form-hint">{rule.kind === 'unknown' ? t('未命中以上分类') : rule.statuses.join(', ') || t('提供商已识别')}</span></div></td>
        <td><Button variant="outline" size="sm" onClick={() => onPreview(rule.kind)}>{t(ACTION_LABEL[rule.action])}</Button></td>
        <td><span className="form-hint">{cooldownSummary(rule, settings, t)}</span></td>
        <td><Button variant="outline" size="sm" aria-label={t('编辑{{name}}', { name: ruleLabel(rule, t) })} onClick={() => setEditor({ rule, exception: false })}><Settings2 size={14} /></Button></td></tr>)}
    </tbody></table></div><span className="form-hint">{t('501 来自网关缺少能力时直接返回；账号模型权限不足只跳过对应账号与模型。')}</span></div>
      : <ErrorProviderExceptions settings={settings} providers={providers} providerRules={providerRules} revealGroup={revealGroup} onChange={onChange} onAdd={add} onEdit={(rule, pluginDefault) => setEditor({ rule, exception: true, isNew: false, pluginDefault })} />}
    {editor ? <ErrorRuleEditor key={editor.rule.id} rule={editor.rule} settings={settings} providers={providers} exception={editor.exception} isNew={Boolean(editor.isNew)} pluginDefault={editor.pluginDefault} onClose={() => setEditor(null)} onSave={rule => apply(rule, editor.exception, editor.pluginDefault)} /> : null}
  </>;
}

export interface ErrorPreviewInput {
  scenario: string; provider: string; model: string; started: boolean; uncertain: boolean; pinned: boolean;
  switchesUsed: number; resendsUsed: number; strikes: number; customStatus?: string; customCode?: string;
}
export interface ErrorScenario { id: string; label: string; status: number; kind: ErrorKind; code: string; seconds: number | null; scope: 'model' | 'account' | 'provider'; local?: boolean }
export function errorScenarios(t: TFunction): ErrorScenario[] {
  return [
    { id: 'rate', label: t('429 · 有等待时间'), status: 429, kind: 'rate_limit', code: 'rate_limit_error', seconds: 90, scope: 'model' },
    { id: 'rate-unknown', label: t('429 · 没有时间'), status: 429, kind: 'rate_limit', code: 'rate_limit_error', seconds: null, scope: 'model' },
    { id: 'quota', label: t('429 · 额度用完'), status: 429, kind: 'quota', code: 'usage_limit_reached', seconds: 21600, scope: 'account' },
    { id: 'quota-unknown', label: t('429 · 额度重置未知'), status: 429, kind: 'quota', code: 'quota_exhausted', seconds: null, scope: 'account' },
    { id: 'unsupported', label: t('501 · 上游不支持'), status: 501, kind: 'unsupported', code: 'unsupported', seconds: null, scope: 'provider' },
    { id: 'gateway', label: t('501 · 网关缺能力'), status: 501, kind: 'unsupported', code: 'gateway_capability_missing', seconds: null, scope: 'model', local: true },
    { id: 'transient', label: t('503 · 服务异常'), status: 503, kind: 'transient', code: 'service_unavailable', seconds: null, scope: 'model' },
    { id: 'shared', label: t('429 · 共享限制'), status: 429, kind: 'rate_limit', code: 'provider_rate_limit', seconds: 90, scope: 'provider' },
    { id: 'auth', label: t('401 · 登录过期'), status: 401, kind: 'auth', code: 'token_expired', seconds: null, scope: 'account' },
    { id: 'input', label: t('413 · 请求太大'), status: 413, kind: 'bad_request', code: 'payload_too_large', seconds: null, scope: 'model' },
    { id: 'content', label: t('内容被拒绝'), status: 400, kind: 'content', code: 'content_policy_violation', seconds: null, scope: 'model' },
    { id: 'unknown', label: t('其他未识别错误'), status: 418, kind: 'unknown', code: 'unknown_upstream_error', seconds: null, scope: 'model' },
    { id: 'balance', label: t('402 · 余额不足'), status: 402, kind: 'balance', code: 'insufficient_balance', seconds: null, scope: 'account' },
  ];
}
export interface ErrorPreview {
  title: string; stopped: boolean; cooldown: number; deprioritize: number; noCooldown: boolean; source: string; rule: ErrorRule;
  steps: Array<{ title: string; detail: string }>; resendsLeft: number; switchesLeft: number;
}
function ruleMatches(rule: ErrorRule, kind: ErrorKind, provider: string, model: string, code: string, status: number): boolean {
  return rule.enabled && ruleMatchesKind(rule, kind)
    && (rule.provider === '*' || rule.provider === provider)
    && (!rule.model || rule.model === model) && (!rule.code || rule.code === code) && (!rule.statuses.length || rule.statuses.includes(status));
}
function specificity(rule: ErrorRule): number { return (rule.model ? 8 : 0) + (rule.provider !== '*' ? 4 : 0) + (rule.code ? 2 : 0) + (rule.statuses.length ? 1 : 0); }
export function simulateError(settings: ErrorSettings, input: ErrorPreviewInput, t: TFunction, providerRules: PluginErrorRule[] = []): ErrorPreview {
  const scenario = errorScenarios(t).find(item => item.id === input.scenario) || errorScenarios(t)[0];
  const parsed = Number(input.customStatus?.trim());
  const status = Number.isInteger(parsed) && parsed >= 400 && parsed <= 599 ? parsed : scenario.status;
  const code = input.customCode?.trim() || scenario.code;
  const tier1 = settings.overrides.find(item => ruleMatches(item, scenario.kind, input.provider, input.model, code, status));
  const tier2 = providerRules
    .filter(item => !settings.overrides.some(over => matchesPluginRuleOverride(over, item)))
    .filter(item => ruleMatches(item, scenario.kind, input.provider, input.model, code, status))
    .sort((a, b) => specificity(b) - specificity(a))[0];
  const tier3 = settings.rules.find(item => item.enabled && item.kind === scenario.kind)
    || settings.rules.find(item => item.kind === 'unknown') || settings.rules[0];
  const rule = tier1 || tier2 || tier3;

  const effectiveResends = rule.resends ?? settings.resends;
  const effectiveInterval = rule.intervalSeconds ?? settings.intervalSeconds;
  const hasRetryOverride = rule.resends != null || rule.intervalSeconds != null;
  const effectiveWaitBudget = hasRetryOverride
    ? Math.max(settings.waitBudgetSeconds, Math.min(300, effectiveResends * effectiveInterval))
    : settings.waitBudgetSeconds;

  const result: ErrorPreview = {
    title: t(ACTION_LABEL[rule.action]), stopped: false, cooldown: 0, deprioritize: 0, noCooldown: rule.cooldown === 'none',
    source: t('不冷却'), rule, steps: [],
    resendsLeft: Math.max(0, effectiveResends - input.resendsUsed),
    switchesLeft: Math.max(0, settings.switches - input.switchesUsed),
  };
  const stop = (detail: string) => { result.title = t('结束本次请求'); result.stopped = true; result.steps.push({ title: result.title, detail }); return result; };
  if (input.started) return stop(t('回答已经交付给客户端，不从头重发或换号拼接另一份回答。'));
  if (input.uncertain) return stop(t('任务可能已执行。没有可靠的安全重放依据，不再次提交或换账号重复执行。'));
  if (scenario.local) return stop(t('错误来自网关自身缺少能力。换其他账号或提供商不能补齐宿主功能。'));
  result.steps.push({ title: t('识别错误'), detail: `HTTP ${status} · ${t(KIND_LABEL[scenario.kind])} · ${code}` });
  const ruleOrigin = tier1 ? t('自定义规则') : tier2 ? t('插件默认') : t('全局规则');
  result.steps.push({ title: t('{{rule}}（{{source}}）', { rule: ruleLabel(rule, t), source: ruleOrigin }), detail: t(ACTION_LABEL[rule.action]) });

  const scopeOrder = { auto: 0, model: 0, account: 1, provider: 2 };
  const scope = rule.scope === 'auto' || scopeOrder[rule.scope] < scopeOrder[scenario.scope] ? scenario.scope : rule.scope;
  if (rule.cooldown === 'none') {
    result.noCooldown = true;
    result.source = t('不冻结账号也不降权，后续请求随时继续可用');
  } else if (rule.cooldown === 'deprioritize') {
    let seconds = rule.fallbackSeconds;
    if (rule.exponential) seconds = Math.min(seconds * 2 ** Math.max(0, input.strikes - 1), rule.fallbackCapSeconds);
    result.deprioritize = seconds; result.source = t('优先级调到最低（成功一次提前恢复）');
  } else {
    let cooling = rule.cooldown === 'protection' ? (settings.backoff ? settings.backoffSeconds : 0) : rule.fallbackSeconds;
    if (cooling && (rule.exponential || rule.cooldown === 'protection')) cooling = Math.min(cooling * 2 ** Math.max(0, input.strikes - 1), rule.cooldown === 'protection' ? settings.backoffCapSeconds : rule.fallbackCapSeconds);
    const floor = scenario.kind === 'rate_limit' || scenario.kind === 'quota' ? settings.cooldownFloorSeconds : 0;
    result.cooldown = cooling ? Math.max(floor, scenario.seconds || 0, rule.cooldown === 'upstream' && scenario.seconds !== null ? 0 : cooling) : 0;
    result.source = result.cooldown ? (scenario.seconds !== null ? t('上游恢复时间') : t('当前规则的兜底时间（不是上游重置时间）')) : t('不冷却');
  }
  const next = () => {
    if (result.noCooldown) result.steps.push({ title: t('不冷却账号'), detail: result.source });
    else if (result.deprioritize) result.steps.push({ title: t('优先级调到最低（{{d}} 后恢复）', { d: duration(result.deprioritize, t) }), detail: `${t(SCOPE_LABEL[scope])} · ${result.source}` });
    else if (result.cooldown) result.steps.push({ title: t('记录 {{d}}冷却', { d: duration(result.cooldown, t) }), detail: `${t(SCOPE_LABEL[scope])} · ${result.source}` });
    if (rule.action === 'return_error') return stop(t('当前规则直接返回错误；必要的状态记录保留，不再发送。'));
    if (input.pinned) return stop(t('这份请求已明确指定账号，不擅自更换指定对象；状态记录仍保留。'));
    if (!result.switchesLeft) return stop(t('换号上限已经用完，429 同样受此上限约束。'));
    result.title = scope === 'provider' || rule.action === 'switch_provider'
      ? t('跳过提供商，继续选路')
      : rule.action === 'retry_then_switch' && result.noCooldown && result.resendsLeft > 0
        ? t('原账号持续重试，失败再换号')
        : t('换账号，继续请求');
    result.steps.push({ title: scope === 'provider' || rule.action === 'switch_provider' ? t('跳过提供商，继续选路') : t('换账号，继续请求'), detail: t('选择当前路由中可用且不共享本次限制的对象，消耗 1 次换号次数，剩余 {{n}} 次。', { n: result.switchesLeft - 1 }) });
    return result;
  };
  if (rule.action === 'retry_then_switch') {
    const delay = rule.cooldown === 'none' ? effectiveInterval : Math.max(effectiveInterval, scenario.seconds || 0);
    const count = Math.min(result.resendsLeft, delay ? Math.floor(effectiveWaitBudget / delay) : result.resendsLeft);
    if (count) {
      result.steps.push({
        title: t('原账号最多再发 {{n}} 次', { n: count }),
        detail: delay === 0
          ? t('立即重试，不额外等待。')
          : t('重发间隔 {{time}}，累计等待不超过 {{n}} 秒；所有账号共用重发次数。', { time: duration(delay, t), n: effectiveWaitBudget }),
      });
    } else result.steps.push({ title: t('跳过原账号重发'), detail: t('重发次数已用完或等待超限，不缩短上游时间提前发送。') });
  }
  if (rule.action === 'refresh_then_switch' && result.resendsLeft && effectiveInterval <= effectiveWaitBudget) result.steps.push({ title: t('先续期一次'), detail: t('仅使用已授权的有效续期材料；续期后的再发送扣 1 次原账号重发次数。') });
  return next();
}

export function ErrorPreviewPanel({ settings, providers, providerRules = [], input, onChange }: {
  settings: ErrorSettings; providers: Provider[]; providerRules?: PluginErrorRule[]; input: ErrorPreviewInput; onChange(input: ErrorPreviewInput): void;
}): JSX.Element {
  const { t } = useTranslation();
  const [more, setMore] = useState(false);
  const patch = (next: Partial<ErrorPreviewInput>) => onChange({ ...input, ...next });
  const result = simulateError(settings, input, t, providerRules);
  return <div className="rt-group-card">
    <div className="rt-group-head"><Route size={15} /><div className="rt-group-title"><b>{t('处理预览')}</b></div><Badge tone="neutral">{t('模拟')}</Badge></div>
    {providers.length > 0 ? <Choice label={t('模拟提供商')} value={input.provider} options={providers.map(item => ({ value: item.id, label: item.label }))} onChange={provider => patch({ provider })} /> : null}
    <Choice label={t('选择模拟错误')} value={input.scenario} options={errorScenarios(t).map(item => ({ value: item.id, label: t(item.label) }))} onChange={scenario => patch({ scenario })} />
    <div style={{ padding: 10, borderRadius: 8, background: 'var(--hover-bg)', color: result.stopped ? 'var(--danger-color)' : 'var(--primary-color)', margin: '8px 0' }}><strong>{result.title}</strong></div>
    {result.noCooldown ? <div style={{ display: 'flex', gap: 8, marginBottom: 10 }}><Clock3 size={15} /><div><strong>{t('不冷却，账号随时可用')}</strong><span className="form-hint" style={{ display: 'block' }}>{result.source}</span></div></div> : null}
    {result.cooldown ? <div style={{ display: 'flex', gap: 8, marginBottom: 10 }}><Clock3 size={15} /><div><strong>{t('{{d}}后恢复参与', { d: duration(result.cooldown, t) })}</strong><span className="form-hint" style={{ display: 'block' }}>{result.source}</span></div></div> : null}
    {result.deprioritize ? <div style={{ display: 'flex', gap: 8, marginBottom: 10 }}><Clock3 size={15} /><div><strong>{t('优先级调到最低（{{d}} 后恢复）', { d: duration(result.deprioritize, t) })}</strong><span className="form-hint" style={{ display: 'block' }}>{result.source}</span></div></div> : null}
    <ol style={{ listStyle: 'none', padding: 0, margin: 0 }}>{result.steps.map((step, index) => <li key={index} style={{ display: 'flex', gap: 8, padding: '7px 0', borderBottom: '1px solid var(--border-color)' }}><Badge tone="neutral">{index + 1}</Badge><div><strong>{step.title}</strong><span className="form-hint" style={{ display: 'block' }}>{step.detail}</span></div></li>)}</ol>
    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, fontSize: 12, color: 'var(--text-muted)', margin: '10px 0' }}><span>{t('原账号可重发 {{n}} 次', { n: result.resendsLeft })}</span><span>{t('还可换 {{n}} 个账号', { n: result.switchesLeft })}</span></div>
    <Toggle label={t('已经开始输出')} checked={input.started} onChange={started => patch({ started })} />
    <Toggle label={t('任务结果不确定')} checked={input.uncertain} onChange={uncertain => patch({ uncertain })} />
    <button type="button" className="rt-seg-btn" style={{ width: '100%', marginTop: 10, display: 'flex', alignItems: 'center', gap: 6 }} aria-expanded={more} onClick={() => setMore(!more)}><Settings2 size={14} />{t('更多模拟条件')}<ChevronDown size={13} style={{ marginLeft: 'auto', transform: more ? 'rotate(180deg)' : undefined }} /></button>
    {more ? <div style={{ marginTop: 10 }}>
      <TextField label={t('模拟模型')} value={input.model} onChange={model => patch({ model })} />
      <div style={fieldStyle}><TextField label={t('指定状态码')} placeholder={t('默认')} value={input.customStatus || ''} onChange={customStatus => patch({ customStatus })} /><TextField label={t('指定业务码')} placeholder={t('默认')} value={input.customCode || ''} onChange={customCode => patch({ customCode })} /></div>
      <Toggle label={t('明确指定账号')} checked={input.pinned} onChange={pinned => patch({ pinned })} />
      <div style={fieldStyle}><NumberField label={t('已经换过的账号数')} value={input.switchesUsed} max={100} onChange={switchesUsed => patch({ switchesUsed })} /><NumberField label={t('已经重发的次数')} value={input.resendsUsed} max={10} onChange={resendsUsed => patch({ resendsUsed })} /><NumberField label={t('连续失败次数')} value={input.strikes} min={1} max={10} onChange={strikes => patch({ strikes })} /></div>
    </div> : null}
    <span className="form-hint" style={{ display: 'block', marginTop: 12 }}>{t('只演示当前规则，不发送请求，也不读取真实账号。')}</span>
  </div>;
}
