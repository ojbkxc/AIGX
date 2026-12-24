import { useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Eye, EyeOff } from 'lucide-react';
import Button from '../../../components/ui/Button';
import Modal from '../../../components/ui/Modal';
import { authHeaders, handleUnauthorized } from '../../../api/auth-session';
import { CUSTOM_API_TEMPLATES, QUICK_MODEL_TEMPLATES, type CustomApiTemplate } from './customTemplates';
import AddWizardExtras, { defaultExtrasValue } from './AddWizardExtras';
import type { AddWizardExtrasProps } from './AddWizardExtras';
import {
  isValidHttpUrl, normalizeBaseUrl, validateProxyDraft, type CustomProviderDraft, type WizardExtrasValue,
} from './builtinSubmit';
import './addwizard.css';

export type ExistingProviderRef = { name: string; baseUrl?: string };

export type CustomProviderPanelProps = {
  existingProviders?: ExistingProviderRef[];
  /** 外部接管创建（传了则不调默认 POST /api/channels；返回渠道对象或 void）。 */
  onCreateCustom?: (draft: CustomProviderDraft) => void | Record<string, unknown> | Promise<void | Record<string, unknown>>;
  /** 创建成功回调（收到后端返回的 channel 对象）。 */
  onCreated?: (channel: Record<string, unknown>) => void;
  /** 初始模板 key（例如第 1 步点了某张预置模板卡进来时传入；变化时会重新预填模板）。 */
  initialTemplateKey?: string;
  /** 模板切换回调（上层记录当前模板，避免二次提交丢失模板特判）。 */
  onTemplateChange?: (template: CustomApiTemplate | undefined) => void;
  disabled?: boolean;
  proxySlot?: React.ReactNode;
  renderProxyForm?: AddWizardExtrasProps['renderProxyForm'];
};

type ChannelTypeOption = CustomProviderDraft['channelType'];

async function createNativeChannel(signal: AbortSignal, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const response = await fetch('/api/channels', {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { ...authHeaders(), 'Content-Type': 'application/json' },
    signal, credentials: 'same-origin', redirect: 'error', cache: 'no-store',
  });
  if (response.status === 401) handleUnauthorized();
  if (!response.ok) {
    let reason = `${response.status}`;
    try {
      const text = await response.text();
      if (text) reason = text.slice(0, 300);
    } catch { /* ignore */ }
    throw new Error(reason);
  }
  const raw: unknown = await response.json();
  const env = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  const data = env.data && typeof env.data === 'object' ? env.data as Record<string, unknown> : env;
  const channel = data.channel && typeof data.channel === 'object' ? data.channel as Record<string, unknown> : data;
  return channel;
}

async function fetchExistingChannelBaseUrls(signal: AbortSignal): Promise<ExistingProviderRef[]> {
  try {
    const response = await fetch('/api/channels', {
      method: 'GET', headers: authHeaders(), signal,
      credentials: 'same-origin', cache: 'no-store',
    });
    if (!response.ok) return [];
    const raw: unknown = await response.json();
    const env = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
    let list: unknown = env;
    if (Array.isArray(env.data)) list = env.data;
    else if (env.data && typeof env.data === 'object' && Array.isArray((env.data as Record<string, unknown>).channels)) {
      list = (env.data as Record<string, unknown>).channels;
    } else if (Array.isArray(env.channels)) list = env.channels;
    if (!Array.isArray(list)) return [];
    const out: ExistingProviderRef[] = [];
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const row = item as Record<string, unknown>;
      if (typeof row.base_url === 'string' || typeof row.baseUrl === 'string') {
        out.push({
          name: typeof row.name === 'string' ? row.name : '',
          baseUrl: String(row.base_url ?? row.baseUrl ?? ''),
        });
      }
    }
    return out;
  } catch {
    return [];
  }
}

/** 自定义 API 提供商表单：预置模板填入 + 模型快速填入 + 重复 endpoint 检测 + 真实 POST /api/channels 创建。 */
export default function CustomProviderPanel({
  existingProviders, onCreateCustom, onCreated, initialTemplateKey, onTemplateChange, disabled, proxySlot, renderProxyForm,
}: CustomProviderPanelProps) {
  const { t } = useTranslation();
  const initialTemplate = useMemo(
    () => CUSTOM_API_TEMPLATES.find(item => item.key === initialTemplateKey),
    [initialTemplateKey],
  );
  const [name, setName] = useState(initialTemplate?.name ?? '');
  const [channelType, setChannelType] = useState<ChannelTypeOption>(initialTemplate?.channelType ?? 'openai_compatible');
  const [baseUrl, setBaseUrl] = useState(initialTemplate?.baseUrl ?? '');
  const [apiKey, setApiKey] = useState('');
  const [showKey, setShowKey] = useState(false);
  const [models, setModels] = useState(initialTemplate?.models ?? '');
  const [noAuth, setNoAuth] = useState(initialTemplate?.noAuth ?? false);
  const [extras, setExtras] = useState<WizardExtrasValue>(() => ({
    ...defaultExtrasValue(), name: initialTemplate?.name ?? '',
  }));
  const [templateKey, setTemplateKey] = useState(initialTemplate?.key ?? '');
  const [activeTemplate, setActiveTemplate] = useState<CustomApiTemplate | undefined>(initialTemplate);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirmDup, setConfirmDup] = useState<{ name: string; baseUrl: string } | null>(null);
  const pendingDraft = useRef<CustomProviderDraft | null>(null);
  const inFlight = useRef(false);

  const applyTemplate = (key: string) => {
    setTemplateKey(key);
    if (!key) {
      setActiveTemplate(undefined);
      onTemplateChange?.(undefined);
      return;
    }
    const tpl = CUSTOM_API_TEMPLATES.find(item => item.key === key);
    if (!tpl) return;
    setActiveTemplate(tpl);
    onTemplateChange?.(tpl);
    setName(tpl.name);
    setChannelType(tpl.channelType);
    setBaseUrl(tpl.baseUrl);
    setModels(tpl.models);
    setNoAuth(tpl.noAuth ?? false);
    setExtras(current => ({ ...current, name: tpl.name }));
    setErrors({});
  };

  // 父组件切换预置卡时同步预填
  const lastInitialKey = useRef(initialTemplateKey);
  if (initialTemplateKey !== lastInitialKey.current) {
    lastInitialKey.current = initialTemplateKey;
    applyTemplate(initialTemplateKey ?? '');
  }

  const doCreate = async (draft: CustomProviderDraft, template: CustomApiTemplate | undefined) => {
    inFlight.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      if (onCreateCustom) {
        const result = await onCreateCustom(draft);
        setNotice(t('已提交创建请求'));
        onCreated?.(result ?? {});
        return;
      }
      const headers: Record<string, string> = { ...(template?.headers ?? {}) };
      if (draft.userAgent.trim()) headers['User-Agent'] = draft.userAgent.trim();
      const quirks: Record<string, unknown> = {};
      if (Object.keys(headers).length > 0) quirks.headers = headers;
      if (template?.urlSuffix) quirks.url_suffix = template.urlSuffix;
      if (template?.anthropicToolType) quirks.anthropic_tool_type = template.anthropicToolType;
      if (template?.clientEmulation) quirks.client_emulation = template.clientEmulation;

      const body: Record<string, unknown> = {
        name: (draft.label?.trim() || draft.name.trim()),
        channel_type: draft.channelType,
        base_url: draft.baseUrl.trim().replace(/\/+$/, ''),
        status: 'enabled',
        models: draft.models.split(/[\n,，]+/).map(item => item.trim()).filter(Boolean),
      };
      if (!draft.noAuth && draft.apiKey.trim()) body.api_key = draft.apiKey.trim();
      if (Object.keys(quirks).length > 0) body.quirks = quirks;

      const created = await createNativeChannel(new AbortController().signal, body);
      const warnings: string[] = [];
      if (draft.proxy.mode === 'custom') warnings.push(t('自定义渠道不保存代理设置，本次代理未生效。'));
      setNotice(t('供应商已创建到原生 API 渠道列表。{{extra}}', { extra: warnings.join(' ') }));
      onCreated?.(created);
    } catch (err) {
      const detail = err instanceof Error && err.message ? err.message : '';
      setError(t('创建自定义供应商失败，请检查地址、名称或网络后重试。') + (detail ? `（${detail.slice(0, 160)}）` : ''));
    } finally {
      inFlight.current = false;
      setBusy(false);
      setConfirmDup(null);
    }
  };

  const submit = async (allowDuplicate = false) => {
    if (inFlight.current || disabled) return;
    const nextErrors: Record<string, string> = {};
    if (!name.trim()) nextErrors.name = t('请填写名称');
    if (!baseUrl.trim()) nextErrors.baseUrl = t('请填写 Base URL');
    else if (!isValidHttpUrl(baseUrl)) nextErrors.baseUrl = t('Base URL 格式不正确，需以 http:// 或 https:// 开头');
    const keyValid = apiKey.trim().length > 0 || noAuth;
    if (!keyValid) nextErrors.apiKey = t('请填写 API Key，或勾选「该上游无需鉴权」');
    const proxyErr = validateProxyDraft(extras.proxy);
    if (proxyErr) nextErrors.proxy = t(proxyErr);
    setErrors(nextErrors);
    setError('');
    if (Object.keys(nextErrors).length > 0) return;

    const draft: CustomProviderDraft = {
      name: name.trim(),
      label: (extras.name.trim() || name.trim()).slice(0, 100),
      baseUrl: baseUrl.trim(),
      apiKey: noAuth ? '' : apiKey.trim(),
      models: models.trim(),
      channelType,
      noAuth,
      userAgent: extras.userAgent.trim(),
      proxy: extras.proxy,
      ...(templateKey ? { templateKey } : {}),
    };

    if (!allowDuplicate) {
      let pool: ExistingProviderRef[] = existingProviders ?? [];
      if (!existingProviders) pool = await fetchExistingChannelBaseUrls(new AbortController().signal);
      const targetUrl = normalizeBaseUrl(draft.baseUrl);
      const dup = pool.find(item => item.baseUrl && normalizeBaseUrl(item.baseUrl) === targetUrl);
      if (dup) {
        pendingDraft.current = draft;
        setConfirmDup({ name: dup.name || t('未命名'), baseUrl: dup.baseUrl ?? draft.baseUrl });
        return;
      }
    }
    await doCreate(draft, activeTemplate);
  };

  return (
    <section className="pa-wiz-custom" aria-label={t('自定义 API 提供商')}>
      <div className="pa-wiz-panel-head">
        <h4>{t('新建自定义 API 提供商')}</h4>
        <p className="pa-wiz-note">
          {t('创建一个 OpenAI / Anthropic 等兼容协议的原生 API 渠道（写入渠道列表，可在「已建 API」中管理），无需安装插件。')}
        </p>
      </div>

      <label className="pa-wiz-field">
        <span className="pa-wiz-label">{t('从模板填入')}</span>
        <select className="pa-input" aria-label={t('从模板填入')} value={templateKey} disabled={disabled || busy}
          onChange={e => applyTemplate(e.target.value)}>
          <option value="">{t('不使用模板（自定义）')}</option>
          {CUSTOM_API_TEMPLATES.map(tpl => (
            <option key={tpl.key} value={tpl.key}>{tpl.name}</option>
          ))}
        </select>
        {activeTemplate?.hint && <small className="pa-wiz-hint">{t(activeTemplate.hint)}</small>}
      </label>

      <div className="pa-wiz-field">
        <label className="pa-wiz-label" htmlFor="pa-custom-name">
          {t('名称')}<span className="pa-wiz-required"> *</span>
        </label>
        <input id="pa-custom-name" className="pa-input" type="text" value={name} maxLength={100}
          aria-label={t('名称')}
          disabled={disabled || busy} placeholder={t('如：公司中转站、智谱 GLM')}
          onChange={e => setName(e.target.value)} />
        {errors.name && <p role="alert" className="pa-wiz-error">{errors.name}</p>}
      </div>

      <div className="pa-wiz-field">
        <label className="pa-wiz-label" htmlFor="pa-custom-protocol">{t('协议')}</label>
        <select id="pa-custom-protocol" className="pa-input" value={channelType} disabled={disabled || busy}
          onChange={e => setChannelType(e.target.value as ChannelTypeOption)}>
          <option value="openai_compatible">OpenAI 兼容（openai_compatible）</option>
          <option value="anthropic">Anthropic 兼容（anthropic）</option>
          <option value="gemini">Google Gemini（gemini）</option>
          <option value="zai">智谱 Z.AI（zai）</option>
        </select>
      </div>

      <div className="pa-wiz-field">
        <label className="pa-wiz-label" htmlFor="pa-custom-baseurl">
          {t('API 地址（Base URL）')}<span className="pa-wiz-required"> *</span>
        </label>
        <input id="pa-custom-baseurl" className="pa-input" type="text" value={baseUrl}
          aria-label={t('API 地址（Base URL）')}
          disabled={disabled || busy} placeholder="https://api.openai.com/v1"
          onChange={e => setBaseUrl(e.target.value)} />
        {errors.baseUrl && <p role="alert" className="pa-wiz-error">{errors.baseUrl}</p>}
      </div>

      <div className="pa-wiz-field">
        <label className="pa-wiz-label" htmlFor="pa-custom-apikey">{t('API Key')}</label>
        <span className="pa-wiz-secret-wrap">
          <input id="pa-custom-apikey" className="pa-input" type={showKey ? 'text' : 'password'}
            aria-label="API Key"
            autoComplete="new-password" value={apiKey} disabled={disabled || busy || noAuth}
            placeholder="sk-…" onChange={e => setApiKey(e.target.value)} />
          <button type="button" className="pa-wiz-eye" aria-label={showKey ? t('隐藏 API Key') : t('显示 API Key')}
            onClick={() => setShowKey(v => !v)}>
            {showKey ? <EyeOff size={15} aria-hidden /> : <Eye size={15} aria-hidden />}
          </button>
        </span>
        {errors.apiKey && <p role="alert" className="pa-wiz-error">{errors.apiKey}</p>}
        <label className="pa-wiz-check">
          <input type="checkbox" checked={noAuth} disabled={disabled || busy}
            onChange={e => setNoAuth(e.target.checked)} />
          {t('该上游无需鉴权（不发送 API Key）')}
        </label>
      </div>

      <div className="pa-wiz-field">
        <label className="pa-wiz-label" htmlFor="pa-custom-models">{t('模型名列表')}</label>
        <textarea id="pa-custom-models" className="pa-input" rows={2} value={models}
          disabled={disabled || busy} placeholder={t('多个模型用逗号或换行分隔，如：gpt-4o, gpt-4o-mini')}
          onChange={e => setModels(e.target.value)} />
        <div className="pa-wiz-quick-models" role="group" aria-label={t('常用模型模板')}>
          <span className="pa-wiz-hint">{t('快速填入：')}</span>
          {QUICK_MODEL_TEMPLATES.map(item => (
            <button key={item.label} type="button" className="pa-wiz-chip-btn" disabled={disabled || busy}
              onClick={() => setModels(item.models)}>
              {item.label}
            </button>
          ))}
        </div>
      </div>

      <AddWizardExtras
        value={extras} onChange={setExtras} disabled={disabled || busy} showBrowserMode={false}
        proxySlot={proxySlot} renderProxyForm={renderProxyForm}
        summary={t('高级选项（备注 / User-Agent / 代理）')}
        note="User-Agent 会作为自定义请求头写入渠道的 headers 中持久化；自定义 API 渠道不保存代理设置。"
      />
      {errors.proxy && <p role="alert" className="pa-wiz-error">{errors.proxy}</p>}

      {notice && <p role="status" className="pa-wiz-notice">{notice}</p>}
      {error && <p role="alert" className="pa-wiz-error">{error}</p>}

      <div className="pa-wiz-actions">
        <Button onClick={() => void submit(false)} loading={busy} disabled={disabled}>
          {t('开始添加 / 创建供应商')}
        </Button>
      </div>

      <Modal
        open={confirmDup !== null}
        onClose={() => { if (!busy) setConfirmDup(null); }}
        title={t('该地址已存在')}
        size="sm"
        footer={(
          <>
            <Button variant="ghost" disabled={busy} onClick={() => setConfirmDup(null)}>{t('取消')}</Button>
            <Button disabled={busy} onClick={() => {
              if (pendingDraft.current) void doCreate(pendingDraft.current, activeTemplate);
            }}>{t('仍要添加')}</Button>
          </>
        )}
      >
        {confirmDup && (
          <p>
            {t('该地址已存在（{{name}}），仍要添加？', { name: confirmDup.name })}
          </p>
        )}
      </Modal>
    </section>
  );
}
