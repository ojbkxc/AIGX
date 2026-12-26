import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
import {
  A2A_PROTOCOLS,
  defaultProtocolForChannelType,
  detectTrailingEndpoint,
  isProtocolDispatchSupported,
  previewCustomEndpointUrl,
  protocolSpecOf,
  stripTrailingEndpoint,
  type A2AProtocolId,
} from './customProtocol';
import CustomProviderAdvancedFields, {
  defaultCustomAdvancedPayload,
  parseExtraBodyJson,
  type CustomAdvancedPayloadValue,
} from './CustomProviderAdvancedFields';
import './addwizard.css';

export type ExistingProviderRef = { id?: string; name: string; baseUrl?: string };

export type CustomProviderPanelProps = {
  existingProviders?: ExistingProviderRef[];
  /** 外部接管创建（传了则不调默认 POST /api/channels；返回渠道对象或 void）。 */
  onCreateCustom?: (draft: CustomProviderDraft) => void | Record<string, unknown> | Promise<void | Record<string, unknown>>;
  /** 创建/追加成功回调（收到后端返回的 channel 对象）。 */
  onCreated?: (channel: Record<string, unknown>) => void;
  /** 初始模板 key（例如第 1 步点了某张预置模板卡进来时传入；变化时会重新预填模板）。 */
  initialTemplateKey?: string;
  /** 模板切换回调（上层记录当前模板，避免二次提交丢失模板特判）。 */
  onTemplateChange?: (template: CustomApiTemplate | undefined) => void;
  /** 操作模式：create（新建渠道）或 existing（向现有渠道追加 API Key）。 */
  mode?: 'create' | 'existing';
  /** existing 模式的目标渠道 id。 */
  existingChannelId?: string;
  /** existing 模式的目标渠道展示名。 */
  existingChannelName?: string;
  disabled?: boolean;
  proxySlot?: React.ReactNode;
  renderProxyForm?: AddWizardExtrasProps['renderProxyForm'];
};

type ChannelTypeOption = CustomProviderDraft['channelType'];
type ProtocolSelectValue = A2AProtocolId | 'zai';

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

async function appendKeyToChannel(
  signal: AbortSignal,
  channelId: string,
  payload: { key: string; enabled: boolean; note: string },
): Promise<Record<string, unknown>> {
  const response = await fetch(`/api/channels/${encodeURIComponent(channelId)}/patch`, {
    method: 'PATCH',
    body: JSON.stringify({ append_api_key: payload }),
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
  return data;
}

async function fetchUpstreamModels(
  signal: AbortSignal,
  body: Record<string, unknown>,
): Promise<string[]> {
  const response = await fetch('/api/channels/fetch_models', {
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
  const list = Array.isArray(data.models) ? data.models : Array.isArray(env.models) ? env.models : [];
  return list
    .map(item => (typeof item === 'string' ? item.trim() : (item && typeof item === 'object' && typeof (item as Record<string, unknown>).id === 'string' ? String((item as Record<string, unknown>).id).trim() : '')))
    .filter(Boolean);
}

async function fetchExistingChannelBaseUrls(signal: AbortSignal): Promise<ExistingProviderRef[]> {
  try {
    const response = await fetch('/api/channels', {
      method: 'GET', headers: authHeaders(), signal,
      credentials: 'same-origin', cache: 'no-store',
    });
    if (response.status === 401) {
      handleUnauthorized();
      return [];
    }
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
        const id = typeof row.id === 'string' ? row.id : (typeof row.id === 'number' ? String(row.id) : undefined);
        out.push({
          id,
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

function buildAdvancedHeaders(
  templateHeaders: Record<string, string> | undefined,
  advanced: CustomAdvancedPayloadValue,
  userAgent: string,
): Record<string, string> {
  const headers: Record<string, string> = { ...(templateHeaders ?? {}) };
  for (const row of advanced.headers) {
    const k = row.key.trim();
    if (k) headers[k] = row.value;
  }
  if (userAgent.trim()) headers['User-Agent'] = userAgent.trim();
  return headers;
}

/** 自定义 API 提供商表单：预置模板 + 12 协议 + URL 预览/清理 + 高级载荷 + 已建渠道追加 Key + 拉取上游模型。 */
export default function CustomProviderPanel({
  existingProviders, onCreateCustom, onCreated, initialTemplateKey, onTemplateChange,
  mode = 'create', existingChannelId, existingChannelName,
  disabled, proxySlot, renderProxyForm,
}: CustomProviderPanelProps) {
  const { t } = useTranslation();
  const initialTemplate = useMemo(
    () => CUSTOM_API_TEMPLATES.find(item => item.key === initialTemplateKey),
    [initialTemplateKey],
  );
  const [appendMode, setAppendMode] = useState(mode === 'existing' && Boolean(existingChannelId));
  const [keyNote, setKeyNote] = useState('');
  const [name, setName] = useState(initialTemplate?.name ?? '');
  const [channelType, setChannelType] = useState<ChannelTypeOption>(initialTemplate?.channelType ?? 'openai_compatible');
  const [protocol, setProtocol] = useState<ProtocolSelectValue>(() => (
    initialTemplate?.channelType === 'zai'
      ? 'zai'
      : defaultProtocolForChannelType(initialTemplate?.channelType ?? 'openai_compatible')
  ));
  const [baseUrl, setBaseUrl] = useState(initialTemplate?.baseUrl ?? '');
  const [apiKey, setApiKey] = useState('');
  const [showKey, setShowKey] = useState(false);
  const [models, setModels] = useState(initialTemplate?.models ?? '');
  const [noAuth, setNoAuth] = useState(initialTemplate?.noAuth ?? false);
  const [autoFetchModels, setAutoFetchModels] = useState(false);
  const [fetchingModels, setFetchingModels] = useState(false);
  const [advanced, setAdvanced] = useState<CustomAdvancedPayloadValue>(defaultCustomAdvancedPayload);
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

  useEffect(() => {
    setAppendMode(mode === 'existing' && Boolean(existingChannelId));
  }, [mode, existingChannelId]);

  const applyTemplate = useCallback((key: string) => {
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
    setProtocol(tpl.channelType === 'zai' ? 'zai' : defaultProtocolForChannelType(tpl.channelType));
    setBaseUrl(tpl.baseUrl);
    setModels(tpl.models);
    setNoAuth(tpl.noAuth ?? false);
    setExtras(current => ({ ...current, name: tpl.name }));
    setErrors({});
  }, [onTemplateChange]);

  // 父组件切换预置卡时在 effect 中同步预填（避免在渲染期间调用 setState）
  const lastInitialKey = useRef(initialTemplateKey);
  useEffect(() => {
    if (initialTemplateKey !== lastInitialKey.current) {
      lastInitialKey.current = initialTemplateKey;
      applyTemplate(initialTemplateKey ?? '');
    }
  }, [initialTemplateKey, applyTemplate]);

  const handleProtocolChange = (val: string) => {
    if (val === 'zai') {
      setProtocol('zai');
      setChannelType('zai');
      return;
    }
    if (!isProtocolDispatchSupported(val)) return;
    const spec = protocolSpecOf(val);
    setProtocol(spec.id);
    setChannelType(spec.channelType);
  };

  const trailingPath = useMemo(() => detectTrailingEndpoint(baseUrl), [baseUrl]);
  const previewUrl = useMemo(() => {
    if (!baseUrl.trim()) return '';
    return previewCustomEndpointUrl(baseUrl, protocol === 'zai' ? 'chat_completions' : protocol);
  }, [baseUrl, protocol]);

  const buildQuirks = (template: CustomApiTemplate | undefined, userAgent: string): Record<string, unknown> => {
    const quirks: Record<string, unknown> = {};
    const headers = buildAdvancedHeaders(template?.headers, advanced, userAgent);
    if (Object.keys(headers).length > 0) quirks.headers = headers;
    if (protocol && protocol !== 'zai') quirks.protocol = protocol;
    const parsedExtra = parseExtraBodyJson(advanced.extraBody);
    if (parsedExtra.ok && Object.keys(parsedExtra.value).length > 0) {
      quirks.extra_body = parsedExtra.value;
      quirks.extra_body_mode = advanced.extraBodyMode;
    }
    if (protocol === 'images_edits') {
      quirks.images_edit_style = advanced.imagesEditStyle;
    }
    if (template?.urlSuffix) quirks.url_suffix = template.urlSuffix;
    if (template?.anthropicToolType) quirks.anthropic_tool_type = template.anthropicToolType;
    if (template?.clientEmulation) quirks.client_emulation = template.clientEmulation;
    return quirks;
  };

  const handleFetchModels = async () => {
    if (fetchingModels || busy || disabled) return;
    setError('');
    setNotice('');
    if (!baseUrl.trim() || !isValidHttpUrl(baseUrl)) {
      setErrors(prev => ({ ...prev, baseUrl: t('Base URL 格式不正确，需以 http:// 或 https:// 开头') }));
      return;
    }
    const parsedExtra = parseExtraBodyJson(advanced.extraBody);
    if (!parsedExtra.ok) {
      setError(t(parsedExtra.error));
      return;
    }
    setFetchingModels(true);
    try {
      const quirks = buildQuirks(activeTemplate, extras.userAgent);
      const body: Record<string, unknown> = {
        channel_type: channelType,
        base_url: baseUrl.trim().replace(/\/+$/, ''),
        api_key: noAuth ? '' : apiKey.trim(),
        ...(Object.keys(quirks).length > 0 ? { quirks } : {}),
      };
      const fetched = await fetchUpstreamModels(new AbortController().signal, body);
      if (fetched.length === 0) {
        setNotice(t('上游未返回模型列表，请手动填写。'));
      } else {
        const existing = models.split(/[\n,，]+/).map(item => item.trim()).filter(Boolean);
        const merged = Array.from(new Set([...existing, ...fetched]));
        setModels(merged.join(', '));
        setNotice(t('已拉取 {{n}} 个模型。', { n: fetched.length }));
      }
    } catch (err) {
      const detail = err instanceof Error && err.message ? err.message : '';
      setError(t('拉取上游模型失败，请检查地址与 API Key。') + (detail ? `（${detail.slice(0, 120)}）` : ''));
    } finally {
      setFetchingModels(false);
    }
  };

  const doAppendKey = async () => {
    if (!existingChannelId || inFlight.current || disabled) return;
    const trimmedKey = apiKey.trim();
    if (!trimmedKey) {
      setErrors({ apiKey: t('请填写 API Key') });
      return;
    }
    setErrors({});
    setError('');
    setNotice('');
    inFlight.current = true;
    setBusy(true);
    try {
      const updated = await appendKeyToChannel(new AbortController().signal, existingChannelId, {
        key: trimmedKey,
        enabled: true,
        note: keyNote.trim(),
      });
      setNotice(t('已向现有供应商追加新 API Key。'));
      setApiKey('');
      setKeyNote('');
      onCreated?.(updated);
    } catch (err) {
      const detail = err instanceof Error && err.message ? err.message : '';
      setError(t('追加 API Key 失败，请稍后重试。') + (detail ? `（${detail.slice(0, 160)}）` : ''));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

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
      const quirks = buildQuirks(template, draft.userAgent);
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
      if (autoFetchModels) {
        const cid = typeof created.id === 'string' || typeof created.id === 'number' ? String(created.id) : '';
        if (cid) {
          void fetchUpstreamModels(new AbortController().signal, { channel_id: cid }).catch(() => { /* best effort */ });
        }
      }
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
    const parsedExtra = parseExtraBodyJson(advanced.extraBody);
    if (!parsedExtra.ok) nextErrors.extraBody = t(parsedExtra.error);
    const proxyErr = validateProxyDraft(extras.proxy);
    if (proxyErr) nextErrors.proxy = t(proxyErr);
    setErrors(nextErrors);
    setError('');
    if (Object.keys(nextErrors).length > 0) return;

    const headerMap = buildAdvancedHeaders(activeTemplate?.headers, advanced, '');
    const draft: CustomProviderDraft = {
      name: name.trim(),
      label: (extras.name.trim() || name.trim()).slice(0, 100),
      baseUrl: baseUrl.trim(),
      apiKey: noAuth ? '' : apiKey.trim(),
      models: models.trim(),
      channelType,
      protocol: protocol === 'zai' ? 'chat_completions' : protocol,
      noAuth,
      userAgent: extras.userAgent.trim(),
      proxy: extras.proxy,
      ...(templateKey ? { templateKey } : {}),
      ...(Object.keys(headerMap).length > 0 ? { headers: headerMap } : {}),
      ...(parsedExtra.ok && Object.keys(parsedExtra.value).length > 0 ? {
        extraBody: parsedExtra.value,
        extraBodyMode: advanced.extraBodyMode,
      } : {}),
      ...(protocol === 'images_edits' ? { imagesEditStyle: advanced.imagesEditStyle } : {}),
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

  if (appendMode && existingChannelId) {
    return (
      <section className="pa-wiz-custom" aria-label={t('追加 API Key')}>
        <div className="pa-wiz-panel-head">
          <h4>{t('向 {{name}} 追加 API Key', { name: existingChannelName || existingChannelId })}</h4>
          <p className="pa-wiz-note">{t('新 Key 将直接添加到该供应商的密钥池中，沿用现有地址与模型配置。')}</p>
        </div>
        <div className="pa-wiz-field">
          <label className="pa-wiz-label" htmlFor="pa-append-apikey">{t('API Key')}<span className="pa-wiz-required"> *</span></label>
          <span className="pa-wiz-secret-wrap">
            <input
              id="pa-append-apikey"
              className="pa-input"
              type={showKey ? 'text' : 'password'}
              aria-label="API Key"
              autoComplete="new-password"
              value={apiKey}
              disabled={disabled || busy}
              placeholder="sk-…"
              onChange={e => setApiKey(e.target.value)}
            />
            <button
              type="button"
              className="pa-wiz-eye"
              aria-label={showKey ? t('隐藏 API Key') : t('显示 API Key')}
              onClick={() => setShowKey(v => !v)}
            >
              {showKey ? <EyeOff size={15} aria-hidden /> : <Eye size={15} aria-hidden />}
            </button>
          </span>
          {errors.apiKey && <p role="alert" className="pa-wiz-error">{errors.apiKey}</p>}
        </div>
        <div className="pa-wiz-field">
          <label className="pa-wiz-label" htmlFor="pa-append-keynote">{t('Key 备注（可选）')}</label>
          <input
            id="pa-append-keynote"
            className="pa-input"
            type="text"
            value={keyNote}
            maxLength={100}
            disabled={disabled || busy}
            onChange={e => setKeyNote(e.target.value)}
          />
        </div>
        {notice && <p role="status" className="pa-wiz-notice">{notice}</p>}
        {error && <p role="alert" className="pa-wiz-error">{error}</p>}
        <div className="pa-wiz-actions pa-login-actions">
          <Button onClick={() => void doAppendKey()} loading={busy} disabled={disabled}>
            {t('追加 API Key')}
          </Button>
          <Button variant="outline" disabled={disabled || busy} onClick={() => setAppendMode(false)}>
            {t('新建独立渠道')}
          </Button>
        </div>
      </section>
    );
  }

  return (
    <section className="pa-wiz-custom" aria-label={t('自定义 API 提供商')}>
      <div className="pa-wiz-panel-head">
        <h4>{t('新建自定义 API 提供商')}</h4>
        <p className="pa-wiz-note">
          {t('创建一个 OpenAI / Anthropic 等兼容协议的原生 API 渠道（写入渠道列表，可在「已建 API」中管理），无需安装插件。')}
        </p>
        {existingChannelId && (
          <Button size="sm" variant="ghost" disabled={disabled || busy} onClick={() => setAppendMode(true)}>
            {t('改为向现有供应商追加 API Key')}
          </Button>
        )}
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
        <select id="pa-custom-protocol" className="pa-input" value={protocol} disabled={disabled || busy}
          onChange={e => handleProtocolChange(e.target.value)}>
          {A2A_PROTOCOLS.map(item => {
            const supported = isProtocolDispatchSupported(item.id);
            return (
              <option key={item.id} value={item.id} disabled={!supported}>
                {supported ? item.label : `${item.label} — ${t('网关暂不支持分发')}`}
              </option>
            );
          })}
          <option value="zai">{t('智谱 Z.AI（zai）')}</option>
        </select>
        <p className="pa-wiz-hint">
          {t('Speech (TTS)、Gemini Speech、Images Edits 目前只在渠道上记录展示协议、不改变网关转发，已禁用选择以免保存无效配置。语音合成请直接使用网关音频模型接口（/v1/audio/speech）。')}
        </p>
      </div>

      <div className="pa-wiz-field">
        <label className="pa-wiz-label" htmlFor="pa-custom-baseurl">
          {t('API 地址（Base URL）')}<span className="pa-wiz-required"> *</span>
        </label>
        <input id="pa-custom-baseurl" className="pa-input" type="text" value={baseUrl}
          aria-label={t('API 地址（Base URL）')}
          disabled={disabled || busy} placeholder="https://api.openai.com/v1"
          onChange={e => setBaseUrl(e.target.value)} />
        {previewUrl && (
          <small className="pa-wiz-hint">
            {t('实际请求地址预览：')}<code>{previewUrl}</code>
          </small>
        )}
        {trailingPath && (
          <div className="pa-login-actions">
            <small className="pa-wiz-error">
              {t('检测到末尾多余路径 {{path}}，建议清理。', { path: trailingPath })}
            </small>
            <Button size="sm" variant="outline" disabled={disabled || busy} onClick={() => setBaseUrl(stripTrailingEndpoint(baseUrl))}>
              {t('一键清理末尾路径')}
            </Button>
          </div>
        )}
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
        <div className="pa-captcha-header">
          <label className="pa-wiz-label" htmlFor="pa-custom-models">{t('模型名列表')}</label>
          <Button size="sm" variant="outline" loading={fetchingModels} disabled={disabled || busy}
            onClick={() => void handleFetchModels()}>
            {t('拉取上游模型')}
          </Button>
        </div>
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
        <label className="pa-wiz-check">
          <input type="checkbox" checked={autoFetchModels} disabled={disabled || busy}
            onChange={e => setAutoFetchModels(e.target.checked)} />
          {t('创建后自动拉取上游模型')}
        </label>
      </div>

      <CustomProviderAdvancedFields
        value={advanced}
        showImagesEditStyle={protocol === 'images_edits'}
        disabled={disabled || busy}
        onChange={setAdvanced}
      />
      {errors.extraBody && <p role="alert" className="pa-wiz-error">{errors.extraBody}</p>}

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
