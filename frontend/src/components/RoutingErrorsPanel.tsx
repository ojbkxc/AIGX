// Ported from Agent2API v3.5.0-beta.2 (AGPL-3.0, Copyright (c) 2026 aimod-cc)
//
// 错误处理面板（系统设置 → 重试）—— 对照 A2A ui-shared/routing-errors-panel.tsx +
// routing-errors-types.ts：上游失败后的重试上限、换号上限、冷却与失败保护，
// 以及按错误类型（kind）配置的处理动作（切换账号 / 跳过提供商 / 返回错误…）。
// 参考树通过 window.workbuddyDesktop 桥接；此处改用 AIGX 的 api.* 直连后端：
//   GET /api/routing/errors、PUT /api/routing/errors `{settings, revision}`。
// 端点未就绪（404）时整块降级。

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2, RefreshCw } from 'lucide-react';
import { api } from '../api';
import { useToast } from '../components/Toast';
import { Button, Card, Input } from '../components/ui';
import ConfirmDialog from './ConfirmDialog';
import type { ConfirmState } from './ConfirmDialog';
import { ERROR_POLICY_CHANGED, ErrorPreviewPanel, ErrorRules, errorPolicyValidation, mergeProviderRules } from './RoutingErrorsFeatures';
import type { ErrorKind, ErrorPreviewInput, ErrorRule, ErrorSettings, PluginErrorRule } from './RoutingErrorsFeatures';
import '../components/routing/trace-exec.css';

interface ErrorPolicyView {
  settings: ErrorSettings;
  defaults: ErrorSettings;
  revision: string;
  configured: boolean;
  legacy: boolean;
  providers: Array<{ id: string; label: string }>;
  /** 已启动插件在握手里申报的默认错误规则（可被提供商规则覆盖） */
  providerRules: PluginErrorRule[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function isErrorRule(value: unknown): value is ErrorRule {
  return isRecord(value) &&
    ['id', 'name', 'kind', 'code', 'provider', 'model', 'action', 'cooldown', 'scope']
      .every((key) => typeof value[key] === 'string') &&
    Array.isArray(value.statuses) && value.statuses.every(Number.isInteger) &&
    ['enabled', 'exponential'].every((key) => typeof value[key] === 'boolean') &&
    ['fallbackSeconds', 'fallbackCapSeconds'].every((key) => Number.isFinite(value[key]));
}

function isErrorSettings(value: unknown): value is ErrorSettings {
  return isRecord(value) &&
    Array.isArray(value.rules) && value.rules.length > 0 && value.rules.every(isErrorRule) &&
    Array.isArray(value.overrides) && value.overrides.every(isErrorRule) &&
    ['resends', 'switches', 'intervalSeconds', 'waitBudgetSeconds', 'cooldownFloorSeconds',
      'backoffSeconds', 'backoffCapSeconds', 'sinkSeconds', 'breakerFailures', 'breakerSeconds', 'breakerSuccesses']
      .every((key) => Number.isFinite(value[key])) &&
    ['backoff', 'sink', 'breaker'].every((key) => typeof value[key] === 'boolean');
}

function readErrorPolicyView(value: unknown): ErrorPolicyView | null {
  if (!isRecord(value) || !isErrorSettings(value.settings) || !isErrorSettings(value.defaults) ||
      typeof value.revision !== 'string' || !value.revision ||
      !Array.isArray(value.providers) ||
      !value.providers.every((item) => isRecord(item) && typeof item.id === 'string' && typeof item.label === 'string')) return null;

  // 插件宿主移除后，生产接口用 {} 表示没有插件规则；旧接口仍可能返回数组。
  const raw = value.providerRules;
  if (raw != null && !Array.isArray(raw) && !(isRecord(raw) && Object.keys(raw).length === 0)) return null;
  const providerRules = Array.isArray(raw) ? raw : [];
  if (!providerRules.every((item): item is PluginErrorRule => isRecord(item) &&
      typeof item.pluginRuleId === 'string' && (item.reason === undefined || typeof item.reason === 'string') &&
      isErrorRule(item))) return null;
  return {
    settings: value.settings, defaults: value.defaults, revision: value.revision,
    configured: value.configured === true, legacy: value.legacy === true,
    providers: value.providers, providerRules,
  };
}

function copyErrorSettings(settings: ErrorSettings): ErrorSettings {
  const copy = (rule: ErrorRule): ErrorRule => ({ ...rule, statuses: [...rule.statuses] });
  return { ...settings, rules: settings.rules.map(copy), overrides: settings.overrides.map(copy) };
}

const LIMIT_FIELDS: Array<{ key: keyof ErrorSettings; label: string; min: number; max: number }> = [
  { key: 'resends', label: '原账号重发（次）', min: 0, max: 10 },
  { key: 'switches', label: '最多再换账号（个）', min: 0, max: 100 },
  { key: 'intervalSeconds', label: '重发间隔（秒）', min: 0, max: 300 },
  { key: 'waitBudgetSeconds', label: '累计等待上限（秒）', min: 0, max: 300 },
  { key: 'cooldownFloorSeconds', label: '最短限流冷却（秒）', min: 1, max: 60 },
  { key: 'backoffSeconds', label: '首次休息时间（秒）', min: 1, max: 3600 },
  { key: 'backoffCapSeconds', label: '连续失败最长休息（秒）', min: 1, max: 3600 },
];

export default function RoutingErrorsPanel({
  onDirty,
}: {
  /** 把「有未保存修改」上报给调用方（路由页左栏的路由项要挂黄点，与 A2A errorsDirty 同口径） */
  onDirty?: (dirty: boolean) => void;
} = {}): JSX.Element {
  return (
    <>
      <ErrorsCard onDirty={onDirty} />
      <div style={{ marginTop: 16 }}>
        {/* v1.0.93：原系统设置「重试」「超时」两分类并入（设置菜单对齐 A2A，超时/重试归路由错误处理） */}
        <RetryTimeoutCard />
      </div>
    </>
  );
}

/** 原系统设置「重试」字段（/limits 读写），v1.0.93 迁入本面板。 */
const RETRY_FIELDS: Array<{
  field: 'max_retries' | 'retry_self_count' | 'retry_interval_ms' | 'retry_on_status';
  label: string;
  hint: string;
  type: 'number' | 'text';
  min?: number;
  max?: number;
  placeholder: string;
}> = [
  { field: 'max_retries', label: '最大重试次数（供应商切换）', hint: '供应商级失败切换的最大额外尝试次数（0 = 只尝试首选供应商，最多 10）；保存后立即生效。', type: 'number', min: 0, max: 10, placeholder: '2' },
  { field: 'retry_self_count', label: '同账号重试次数', hint: '账号池内同一账号原地重试的额外次数（0 = 失败即换号，最多 10）；保存后立即生效。换号次数在账号池「账号路由」里配置。', type: 'number', min: 0, max: 10, placeholder: '1' },
  { field: 'retry_interval_ms', label: '重试间隔 (毫秒)', hint: '账号池换号重试之间的等待时间，0 = 立即换号（保存后立即生效）。', type: 'number', min: 0, max: 10000, placeholder: '0' },
  { field: 'retry_on_status', label: '直接换号/换供应商状态码（逗号分隔）', hint: '命中这些上游状态码时不做指数退避冷却（只给基础冷却）并直接换号，同时在供应商级重试中视为可重试；默认 402（余额不足）。', type: 'text', placeholder: '402' },
];

/** 原系统设置「超时」字段（/limits 读写），v1.0.93 迁入本面板。 */
const TIMEOUT_FIELDS: Array<{
  field: 'api_timeout_secs' | 'connect_timeout_secs' | 'headers_timeout_secs' | 'stream_idle_secs' | 'body_timeout_secs';
  label: string;
  hint: string;
  min: number;
  max: number;
  placeholder: string;
}> = [
  { field: 'api_timeout_secs', label: '请求总超时 (秒)', hint: '单次上游请求的总时长上限，默认 300 秒（修改后重启生效）。', min: 5, max: 3600, placeholder: '300' },
  { field: 'connect_timeout_secs', label: '连接超时 (秒)', hint: '与上游建立 TCP/TLS 连接的上限，默认 10 秒（修改后重启生效）。', min: 1, max: 300, placeholder: '10' },
  { field: 'headers_timeout_secs', label: '响应头等待 / 首事件上限 (秒)', hint: '等待上游响应头与流式首个事件的上限，默认 60 秒（保存后立即生效）。', min: 1, max: 600, placeholder: '60' },
  { field: 'stream_idle_secs', label: '流空闲超时 (秒)', hint: '流式响应两次读取之间的最长静默，默认 30 秒（修改后重启生效）。', min: 1, max: 600, placeholder: '30' },
  { field: 'body_timeout_secs', label: '非流式响应体超时 (秒)', hint: '非流式请求读完整响应体的上限，默认 300 秒（保存后立即生效）。流式请求不受此项约束。', min: 1, max: 3600, placeholder: '300' },
];

interface RetryTimeoutForm {
  max_retries: string;
  retry_self_count: string;
  retry_interval_ms: string;
  retry_on_status: string;
  api_timeout_secs: string;
  connect_timeout_secs: string;
  headers_timeout_secs: string;
  stream_idle_secs: string;
  body_timeout_secs: string;
}

const EMPTY_RTFORM: RetryTimeoutForm = {
  max_retries: '',
  retry_self_count: '',
  retry_interval_ms: '',
  retry_on_status: '',
  api_timeout_secs: '',
  connect_timeout_secs: '',
  headers_timeout_secs: '',
  stream_idle_secs: '',
  body_timeout_secs: '',
};

const RETRY_TIMEOUT_NUMBERS = [...RETRY_FIELDS.filter((field) => field.type === 'number'), ...TIMEOUT_FIELDS];

function readRetryTimeoutForm(value: unknown): RetryTimeoutForm | null {
  if (!isRecord(value) || !RETRY_TIMEOUT_NUMBERS.every(({ field }) => Number.isSafeInteger(value[field])) ||
      !Array.isArray(value.retry_on_status) || !value.retry_on_status.every(Number.isSafeInteger)) return null;
  const next = { ...EMPTY_RTFORM };
  for (const { field } of RETRY_TIMEOUT_NUMBERS) next[field] = String(value[field]);
  next.retry_on_status = value.retry_on_status.join(', ');
  return next;
}

/** 重试 / 超时：只有读取成功后才允许提交本卡中实际修改的字段。 */
function RetryTimeoutCard(): JSX.Element {
  const { t } = useTranslation();
  const addToast = useToast();
  const [form, setForm] = useState<RetryTimeoutForm>({ ...EMPTY_RTFORM });
  const [loaded, setLoaded] = useState<RetryTimeoutForm | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const savePending = useRef(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError('');
    void (async () => {
      try {
        const res = await api.getLimits();
        if (!alive) return;
        const next = readRetryTimeoutForm(res?.data ?? res);
        setLoaded(next);
        if (next) setForm(next);
      } catch {
        if (alive) setLoaded(null);
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => { alive = false; };
  }, [loadAttempt]);

  const dirty = loaded !== null && (Object.keys(form) as Array<keyof RetryTimeoutForm>)
    .some((field) => form[field].trim() !== loaded[field].trim());
  const handleChange = (field: keyof RetryTimeoutForm, value: string): void => {
    setForm(current => ({ ...current, [field]: value }));
  };

  const save = async (): Promise<void> => {
    if (!loaded || !dirty || savePending.current) return;
    const payload: Record<string, number | number[]> = {};
    const submitted = { ...loaded };
    setError('');
    for (const { field, label, min, max } of RETRY_TIMEOUT_NUMBERS) {
      const raw = form[field].trim();
      if (raw === loaded[field]) continue;
      const value = Number(raw);
      if (!raw || !Number.isSafeInteger(value) || value < (min ?? 0) || value > (max ?? 0)) {
        setError(t('{{name}}必须是 {{min}}–{{max}} 的整数', { name: t(label), min, max }));
        return;
      }
      payload[field] = value;
      submitted[field] = String(value);
    }
    if (form.retry_on_status.trim() !== loaded.retry_on_status) {
      const tokens = form.retry_on_status.split(/[,，\s]+/).filter(Boolean);
      const statuses = [...new Set(tokens.map(Number))];
      if ((form.retry_on_status.trim() !== '' && !tokens.length) ||
          tokens.some(token => !/^\d{3}$/.test(token) || Number(token) < 100 || Number(token) > 599) ||
          statuses.length > 50) {
        setError(t('状态码应为 100–599 的整数，最多 50 个。'));
        return;
      }
      payload.retry_on_status = statuses;
      submitted.retry_on_status = statuses.join(', ');
    }
    savePending.current = true;
    setSaving(true);
    try {
      await api.updateLimits(payload);
      setLoaded(submitted);
      setForm(submitted);
      addToast(t('重试与超时设置已保存'));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      savePending.current = false;
      setSaving(false);
    }
  };

  return (
    <Card title={t('重试 / 超时')}>
      <div className="settings-form">
        <span className="form-hint">
          {t('上游失败后的重试/换号策略与各阶段等待上限（原系统设置「重试」「超时」两分类，已并入路由错误处理）。')}
        </span>
        {loading ? (
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <Loader2 size={14} className="confirm-dialog-spin" /> {t('读取中')}
          </span>
        ) : !loaded ? (
          <div className="settings-actions">
            <span className="error-message" role="alert">{t('读取重试与超时设置失败，请重试。')}</span>
            <Button variant="outline" onClick={() => setLoadAttempt(attempt => attempt + 1)}>{t('重新读取')}</Button>
          </div>
        ) : (
          <>
            {RETRY_FIELDS.map((f) => (
              <div key={f.field} className="form-group">
                <label>{t(f.label)}</label>
                <input
                  className="form-input"
                  aria-label={t(f.label)}
                  type={f.type}
                  min={f.min}
                  max={f.max}
                  placeholder={f.placeholder}
                  value={form[f.field]}
                  onChange={(e) => handleChange(f.field, e.target.value)}
                  disabled={saving}
                />
                <span className="form-hint">{t(f.hint)}</span>
              </div>
            ))}
            {TIMEOUT_FIELDS.map((f) => (
              <div key={f.field} className="form-group">
                <label>{t(f.label)}</label>
                <input
                  className="form-input"
                  aria-label={t(f.label)}
                  type="number"
                  min={f.min}
                  max={f.max}
                  placeholder={f.placeholder}
                  value={form[f.field]}
                  onChange={(e) => handleChange(f.field, e.target.value)}
                  disabled={saving}
                />
                <span className="form-hint">{t(f.hint)}</span>
              </div>
            ))}
            {error ? <div className="error-message" role="alert">{error}</div> : null}
            <div className="settings-actions">
              <Button variant="primary" onClick={() => void save()} disabled={saving || !dirty}>
                {saving ? t('保存中…') : t('保存更改')}
              </Button>
            </div>
          </>
        )}
      </div>
    </Card>
  );
}

function ErrorsCard({ onDirty }: { onDirty?: (dirty: boolean) => void } = {}): JSX.Element {
  const { t } = useTranslation();
  const addToast = useToast();
  const [view, setView] = useState<ErrorPolicyView | null>(null);
  const [draft, setDraft] = useState<ErrorSettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [notReady, setNotReady] = useState(false);
  const [invalidResponse, setInvalidResponse] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  /** 分类（对齐 A2A v3.7.4 RoutingErrorsPanel：处理规则 / 失败保护；安全边界收进按钮浮层） */
  const [tab, setTab] = useState<'rules' | 'protection'>('rules');
  const [boundariesOpen, setBoundariesOpen] = useState(false);
  const [confirmState, setConfirmState] = useState<ConfirmState | null>(null);
  const [ruleScope, setRuleScope] = useState<'global' | 'provider'>('global');
  const [previewInput, setPreviewInput] = useState<ErrorPreviewInput>({ scenario: 'rate', provider: '', model: '', started: false, uncertain: false, pinned: false, switchesUsed: 0, resendsUsed: 0, strikes: 1, customStatus: '', customCode: '' });
  const dirtyRef = useRef(false);
  const edited = useRef(false);

  /**
   * 草稿与已存设置的差异。本卡有多个提前 return（读取中 / 端点未就绪 / 读失败），
   * hook 不能放在它们之后 —— 所以在这里先算好，再经 effect 上报给调用方，
   * 由路由页左栏给「错误处理」挂黄点（与 A2A 的 errorsDirty 同口径）。
   */
  const dirty = draft && view ? JSON.stringify(draft) !== JSON.stringify(view.settings) : false;
  dirtyRef.current = dirty;
  useEffect(() => {
    onDirty?.(dirty);
  }, [dirty, onDirty]);
  useEffect(() => {
    const protectDraft = (event: BeforeUnloadEvent) => {
      if (dirtyRef.current) {
        event.preventDefault();
        event.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', protectDraft);
    return () => window.removeEventListener('beforeunload', protectDraft);
  }, []);
  // 卸载即丢草稿（草稿是组件内 state），黄点必须跟着消失，不能留下对不存在的草稿的提示
  useEffect(() => () => onDirty?.(false), [onDirty]);

  const adopt = (next: ErrorPolicyView): void => {
    setView(next);
    setDraft(copyErrorSettings(next.settings));
    setPreviewInput(current => ({ ...current, provider: current.provider || next.providers[0]?.id || '*' }));
    setError('');
    setMessage('');
    edited.current = false;
  };

  const load = useCallback(async (force = false): Promise<void> => {
    // 有未保存草稿时自动刷新不覆盖（显式「重新读取」由按钮禁用拦下）。
    if (!force && dirtyRef.current) return;
    try {
      const res = await api.getRoutingErrors();
      const data = readErrorPolicyView(res?.data);
      setNotReady(false);
      setError('');
      setInvalidResponse(!data);
      if (data) adopt(data);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const is404 = /404|not found/i.test(msg);
      setNotReady(is404);
      setInvalidResponse(false);
      setError(is404 ? '' : msg);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    const reload = () => { void load(); };
    window.addEventListener(ERROR_POLICY_CHANGED, reload);
    return () => window.removeEventListener(ERROR_POLICY_CHANGED, reload);
  }, [load]);

  const patch = (next: Partial<ErrorSettings>): void => {
    if (!draft) return;
    setDraft({ ...draft, ...next });
    setMessage('');
    edited.current = true;
  };

  const inspect = (kind: ErrorKind): void => {
    const map: Record<ErrorKind, string> = { rate_limit: 'rate', quota: 'quota', auth: 'auth', balance: 'balance', transient: 'transient', unsupported: 'unsupported', bad_request: 'input', content: 'content', unknown: 'unknown' };
    setPreviewInput(current => ({ ...current, scenario: map[kind], started: false, uncertain: false }));
  };

  const save = async (): Promise<void> => {
    if (!draft || !view || busy) return;
    const invalid = errorPolicyValidation(draft, t);
    if (invalid) {
      setError(invalid);
      return;
    }
    setBusy(true);
    setError('');
    try {
      const res = await api.saveRoutingErrors({ settings: draft, revision: view.revision });
      const data = readErrorPolicyView(res?.data);
      if (!data) {
        setError(t('错误处理设置读取失败'));
        return;
      }
      adopt(data);
      setInvalidResponse(false);
      setMessage(t('错误处理设置已保存，下一个请求生效'));
      addToast(t('错误处理设置已保存，下一个请求生效'));
      window.dispatchEvent(new Event(ERROR_POLICY_CHANGED));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  if (loading) {
    return (
      <Card title={t('错误处理')}>
        <div className="settings-form">
          <Loader2 size={14} className="confirm-dialog-spin" /> {t('读取中')}
        </div>
      </Card>
    );
  }
  if (notReady) {
    return (
      <Card title={t('错误处理')}>
        <div className="empty-state">
          <p>{t('错误处理接口尚未就绪')}</p>
        </div>
      </Card>
    );
  }
  if (!draft || !view) {
    return (
      <Card title={t('错误处理')}>
        <div className="empty-state">
          <p>{t('错误处理设置读取失败')}</p>
          <Button variant="outline" size="sm" onClick={() => void load()}>{t('重新读取')}</Button>
        </div>
      </Card>
    );
  }

  return (
    <>
    <Card
      title={t('错误处理')}
      actions={
        <>
          <Button
            variant="outline"
            size="sm"
            aria-expanded={boundariesOpen}
            onClick={() => setBoundariesOpen((open) => !open)}
            disabled={busy}
          >
            {t('安全边界')}
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={() => setConfirmState({
              title: t('恢复建议值'),
              message: t('将填入建议值，保存后才生效；已有账号、冷却记录和其他路由保持不变。'),
              confirmText: t('恢复'),
              onConfirm: () => {
                setDraft(copyErrorSettings(view.defaults));
                setMessage('');
                addToast(t('已填入建议值（保存后才生效，已有账号与冷却记录保持不变）'));
              },
            })}
            disabled={busy}
          >
            {t('恢复建议值')}
          </Button>
          <Button variant="outline" size="sm" onClick={() => void load(true)} disabled={busy || dirty}>
            <RefreshCw size={13} /> {t('重新读取')}
          </Button>
        </>
      }
    >
      <div className="settings-form">
        {/* 分类分段（A2A 的 SegmentedControl：处理规则 / 失败保护） */}
        <div className="rt-seg" role="tablist" aria-label={t('错误处理分类')} style={{ marginBottom: 12 }}>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'rules'}
            className={`rt-seg-btn${tab === 'rules' ? ' is-on' : ''}`}
            onClick={() => setTab('rules')}
          >
            {t('处理规则')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'protection'}
            className={`rt-seg-btn${tab === 'protection' ? ' is-on' : ''}`}
            onClick={() => setTab('protection')}
          >
            {t('失败保护')}
          </button>
        </div>
        {/* 安全边界浮层（对齐 A2A 的 Popover）：静态说明，没有可编辑字段 —— 这些是
            网关无论如何都不会做的四件事，写出来是为了让人知道「重试/换号」的能力边界。 */}
        {boundariesOpen ? (
          <div className="rt-group-card" style={{ marginBottom: 12 }}>
            <div className="rt-group-head">
              <div className="rt-group-title"><b>{t('始终保留的保护')}</b></div>
            </div>
            <ul className="rt-boundaries">
              <li>
                <strong>{t('已经开始输出')}</strong>
                <span>{t('不从头重发，不拼接另一个账号的回答。')}</span>
              </li>
              <li>
                <strong>{t('任务或计费结果不确定')}</strong>
                <span>{t('没有可靠的安全重放依据时，不重复提交。')}</span>
              </li>
              <li>
                <strong>{t('验证、风控与明确拒绝')}</strong>
                <span>{t('不通过换号绕过；保留原因，返回客户端。')}</span>
              </li>
              <li>
                <strong>{t('既有权限与路由范围')}</strong>
                <span>{t('不扩大网关密钥授权，不擅自改指定账号，不新增付费操作。')}</span>
              </li>
            </ul>
          </div>
        ) : null}
        {/* 每条请求的重试上限（对齐 A2A `re-limit-strip`）：四个最常调的字段常驻在
            分类之上 —— 切到哪个分类都看得到，不必为了改「最多再换账号」先切回某个 tab。 */}
        <div className="re-limit-strip" role="group" aria-label={t('每条请求的重试上限')}>
          <div className="re-compact-fields">
            {LIMIT_FIELDS.slice(0, 4).map((f) => (
              <div key={f.key} className="form-group">
                <label>{t(f.label)}</label>
                <Input
                  type="number"
                  min={f.min}
                  max={f.max}
                  value={draft[f.key] as number}
                  disabled={busy}
                  aria-label={t(f.label)}
                  onChange={(e) => patch({ [f.key]: Number(e.target.value) } as Partial<ErrorSettings>)}
                />
              </div>
            ))}
          </div>
          <details style={{ marginTop: 8 }}>
            <summary className="form-hint" style={{ cursor: 'pointer' }}>{t('重试计数说明')}</summary>
            <p className="form-hint" style={{ margin: '4px 0 0' }}>{t('不含首发；重发次数由整条请求共用。每次换号都计数，包括 429。')}</p>
            <p className="form-hint" style={{ margin: '4px 0 0' }}>{t('某家提供商需要单独加码重发时，可在其规则内单独指定次数与间隔，不影响其他提供商。')}</p>
          </details>
        </div>
        <span className="form-hint">
          {t('上游失败后按规则换账号或跳过提供商；每条请求的重试与换号受下列上限约束。保存后下一个请求生效。')}
        </span>
        {view.legacy ? (
          <span className="form-hint">{t('已保留原重试与失败休息参数，错误处理已统一；429 也计入换号上限，已有冷却记录不清除。')}</span>
        ) : null}

        <div className="re-workspace-grid">
          <div style={{ minWidth: 0 }}>
        {tab === 'protection' ? (
          <>
        {/* 失败保护（对齐 A2A `ErrorProtection` 的四张卡：失败退避 / 限流后降低优先级 /
            连续失败保护 / 限流恢复保护）。前四个「每条请求的重试上限」已提到分类之上，
            这里只剩冷却与保护三格。 */}
        <div className="rt-card-group">
          <div className="rt-group-card">
            <div className="rt-group-head">
              <div className="rt-group-title"><b>{t('冷却与保护')}</b></div>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))', gap: 16, marginTop: 10 }}>
              {LIMIT_FIELDS.slice(4).map((f) => (
                <div key={f.key} className="form-group">
                  <label>{t(f.label)}</label>
                  <Input
                    type="number"
                    min={f.min}
                    max={f.max}
                    value={draft[f.key] as number}
                    disabled={busy}
                    aria-label={t(f.label)}
                    onChange={(e) => patch({ [f.key]: Number(e.target.value) } as Partial<ErrorSettings>)}
                  />
                </div>
              ))}
            </div>
          </div>

          <div className="rt-group-card">
            <div className="rt-group-head">
              <div className="rt-group-title"><b>{t('失败退避')}</b></div>
            </div>
            <label className="rt-special-check" style={{ marginTop: 8 }}>
              <input type="checkbox" checked={draft.backoff} disabled={busy} onChange={(e) => patch({ backoff: e.target.checked })} />
              <span>{t('失败后暂时休息')}</span>
            </label>
            <span className="form-hint">{t('只统计连接和服务异常，不惩罚请求参数、内容拒绝或能力缺失。连续失败逐次延长；成功后清零。')}</span>
          </div>

          <div className="rt-group-card">
            <div className="rt-group-head">
              <div className="rt-group-title"><b>{t('限流后降低优先级')}</b></div>
            </div>
            <label className="rt-special-check" style={{ marginTop: 8 }}>
              <input type="checkbox" checked={draft.sink} disabled={busy} onChange={(e) => patch({ sink: e.target.checked })} />
              <span>{t('限流后暂时排到后面')}</span>
            </label>
            <div className="form-group" style={{ marginTop: 8 }}>
              <label>{t('最长保留时间')}</label>
              <Input
                type="number"
                min={30}
                max={3600}
                value={draft.sinkSeconds}
                disabled={busy || !draft.sink}
                aria-label={t('最长保留时间')}
                onChange={(e) => patch({ sinkSeconds: Number(e.target.value) })}
              />
            </div>
            <span className="form-hint">{t('只影响选路顺序，不延长上游明确的冷却时间；到点自动恢复原顺序，成功一次可提前恢复。')}</span>
          </div>

          <div className="rt-group-card">
            <div className="rt-group-head">
              <div className="rt-group-title"><b>{t('连续失败保护')}</b></div>
            </div>
            <label className="rt-special-check" style={{ marginTop: 8 }}>
              <input type="checkbox" checked={draft.breaker} disabled={busy} onChange={(e) => patch({ breaker: e.target.checked })} />
              <span>{t('启用连续失败保护')}</span>
            </label>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(180px, 1fr))', gap: 12, marginTop: 8 }}>
              <div className="form-group">
                <label>{t('连续失败阈值')}</label>
                <Input
                  type="number"
                  min={1}
                  max={20}
                  value={draft.breakerFailures}
                  disabled={busy || !draft.breaker}
                  aria-label={t('连续失败阈值')}
                  onChange={(e) => patch({ breakerFailures: Number(e.target.value) })}
                />
              </div>
              <div className="form-group">
                <label>{t('保护时长')}</label>
                <Input
                  type="number"
                  min={10}
                  max={600}
                  value={draft.breakerSeconds}
                  disabled={busy || !draft.breaker}
                  aria-label={t('保护时长')}
                  onChange={(e) => patch({ breakerSeconds: Number(e.target.value) })}
                />
              </div>
              <div className="form-group">
                <label>{t('恢复所需成功次数')}</label>
                <Input
                  type="number"
                  min={1}
                  max={10}
                  value={draft.breakerSuccesses}
                  disabled={busy || !draft.breaker}
                  aria-label={t('恢复所需成功次数')}
                  onChange={(e) => patch({ breakerSuccesses: Number(e.target.value) })}
                />
              </div>
            </div>
            <span className="form-hint">{t('只统计连接和服务异常；生效时间取较晚的一项，不叠加等待。')}</span>
          </div>
        </div>

        </>
        ) : (
        <>
          <div className="rt-seg" role="tablist" aria-label={t('处理规则范围')} style={{ marginBottom: 12 }}>
            <button type="button" role="tab" aria-selected={ruleScope === 'global'} className={`rt-seg-btn${ruleScope === 'global' ? ' is-on' : ''}`} onClick={() => setRuleScope('global')}>{t('全局处理规则')}</button>
            <button type="button" role="tab" aria-selected={ruleScope === 'provider'} className={`rt-seg-btn${ruleScope === 'provider' ? ' is-on' : ''}`} onClick={() => setRuleScope('provider')}>{t('提供商处理规则（{{n}}）', { n: mergeProviderRules(draft, view.providerRules).length })}</button>
          </div>
          <ErrorRules
            settings={draft}
            providers={view.providers}
            providerRules={view.providerRules}
            scope={ruleScope}
            onChange={next => { setDraft(next); setMessage(''); edited.current = true; }}
            onPreview={inspect}
            onPreviewProvider={provider => setPreviewInput(current => ({ ...current, provider }))}
          />
        </>)}

          </div>
          <ErrorPreviewPanel settings={draft} providers={view.providers} providerRules={view.providerRules} input={previewInput} onChange={setPreviewInput} />
        </div>

        {error || invalidResponse ? <div className="error-message" role="alert">{error || t('错误处理设置读取失败')}</div> : null}
        {message ? <p role="status" className="form-hint">{message}</p> : null}

        <div className="settings-actions">
          <Button variant="primary" disabled={!dirty || busy || invalidResponse} onClick={() => void save()}>
            {busy ? t('保存中…') : t('保存修改')}
          </Button>
        </div>
      </div>
    </Card>
    <ConfirmDialog state={confirmState} onClose={() => setConfirmState(null)} />
    </>
  );
}
