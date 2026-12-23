import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Link, useLocation } from 'react-router-dom';
import {
  ArrowRight, BookOpen, Check, Code2, Copy, Image as ImageIcon, KeyRound,
  MessageSquare, PenTool, Search, ShieldCheck, Sparkles, Terminal,
} from 'lucide-react';
import { api } from '../api';
import { getToken } from '../api/auth-session';
import type { TokenItem } from '../types';
import { Button, Input, Modal } from './ui';
import ModelIcon from './pricing/ModelIcon';
import { isAdmin } from '../lib/utils';
import {
  ONBOARDING_SCENES, ONBOARDING_STEPS, OPEN_ONBOARDING_EVENT,
  deriveCompletion, isUsableToken, readOnboardingState, shouldAutoOpen, writeOnboardingState,
  type OnboardingScene, type OnboardingState,
} from '../lib/onboarding';
import {
  DEFAULT_FX_RATE_CNY, applyRatios, isCustomerVisible, isFreeModel,
  isUnpriced, priceTypeOf, rowModelRatio, toDisplayPrice,
} from '../lib/model-square';
import { formatPriceNumber } from '../lib/pricingUnits';
import type { PublicPricingModel } from '../api/endpoints/pricing';
import './OnboardingWizard.css';

type SdkLang = 'curl' | 'python' | 'node';

const SCENE_META: Record<OnboardingScene, { label: string; desc: string; icon: typeof MessageSquare }> = {
  chat: { label: '对话助手', desc: '日常问答、知识检索与多轮对话', icon: MessageSquare },
  coding: { label: '代码开发', desc: '代码补全、重构调试与 IDE 接入', icon: Code2 },
  content: { label: '内容创作', desc: '长文写作、润色翻译与营销文案', icon: PenTool },
  image: { label: '图像生成', desc: '文生图、图生图与视觉创意', icon: ImageIcon },
};

const STEP_NAV = [
  { title: '使用场景', desc: '定制你的专属模型入口' },
  { title: '挑选模型', desc: '按场景与预算选定主力模型' },
  { title: '生成密钥', desc: '颁发你的专属访问凭证' },
  { title: '发起首调', desc: '用 SDK 或网页完成首次调用' },
] as const;

const KEY_PRESETS = ['本地开发', 'Cursor / IDE', '生产服务'] as const;

const SDK_TABS: ReadonlyArray<{ id: SdkLang; label: string }> = [
  { id: 'curl', label: 'cURL' },
  { id: 'python', label: 'Python' },
  { id: 'node', label: 'Node.js' },
];

interface CreatedKey { id: string; plain: string }

function usableTokens(rows: TokenItem[]): TokenItem[] {
  return rows.filter((row) => isUsableToken(row));
}

function matchesScene(row: PublicPricingModel, scene: OnboardingScene | ''): boolean {
  if (!scene) return false;
  const name = row.model_name.toLowerCase();
  const caps = new Set((row.capabilities ?? []).map((c) => c.toLowerCase()));
  if (scene === 'image') {
    return caps.has('image') || caps.has('image_generation')
      || /(dall-e|flux|imagen|midjourney|mj|sdxl|stable-diffusion|gpt-image|image)/i.test(name);
  }
  if (scene === 'coding') {
    return caps.has('tools') || caps.has('reasoning')
      || /(coder|codex|claude|sonnet|opus|deepseek|o1|o3|o4|gpt-4|gpt-5|qwen.*coder)/i.test(name);
  }
  if (scene === 'content') {
    return caps.has('chat') || /(claude|gpt-4|gemini|qwen|glm|kimi|moonshot)/i.test(name);
  }
  return caps.has('chat') || /(gpt|claude|gemini|deepseek|qwen|llama)/i.test(name);
}

function priceText(row: PublicPricingModel, currency: string, fx: number, groupRatio: number): string {
  if (isFreeModel(row)) return '';
  const unit = currency === 'USD' ? '$' : '¥';
  const ptype = priceTypeOf(row.price_type);
  if (ptype === 'count') {
    const raw = row.effective_count_price ?? row.count_price;
    if (raw == null || !Number.isFinite(raw)) return '';
    const shown = applyRatios(toDisplayPrice(raw, fx, '1m', true, currency), rowModelRatio(row), groupRatio);
    return shown == null ? '' : `${unit}${formatPriceNumber(shown)} / 次`;
  }
  const input = applyRatios(toDisplayPrice(row.input_price, fx, '1m', false, currency), rowModelRatio(row), groupRatio);
  const output = applyRatios(toDisplayPrice(row.output_price, fx, '1m', false, currency), rowModelRatio(row), groupRatio);
  if (input == null && output == null) return '';
  const left = input == null ? '—' : `${unit}${formatPriceNumber(input)}`;
  const right = output == null ? '—' : `${unit}${formatPriceNumber(output)}`;
  return `${left} / ${right} · 每百万 token`;
}

function buildCodeSample(lang: SdkLang, baseUrl: string, apiKey: string, model: string): string {
  if (lang === 'python') {
    return `from openai import OpenAI

client = OpenAI(
    base_url="${baseUrl}",
    api_key="${apiKey}",
)

resp = client.chat.completions.create(
    model="${model}",
    messages=[{"role": "user", "content": "你好"}],
)
print(resp.choices[0].message.content)`;
  }
  if (lang === 'node') {
    return `import OpenAI from "openai";

const client = new OpenAI({
  baseURL: "${baseUrl}",
  apiKey: "${apiKey}",
});

const resp = await client.chat.completions.create({
  model: "${model}",
  messages: [{ role: "user", content: "你好" }],
});
console.log(resp.choices[0].message.content);`;
  }
  return `curl ${baseUrl}/chat/completions \\
  -H "Authorization: Bearer ${apiKey}" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"${model}","messages":[{"role":"user","content":"你好"}]}'`;
}

export default function OnboardingWizard(): JSX.Element | null {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const titleId = useId();
  const [state, setState] = useState<OnboardingState>(() => readOnboardingState());
  const [open, setOpen] = useState(false);
  const [created, setCreated] = useState<CreatedKey | null>(null);
  const [keyName, setKeyName] = useState('');
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState('');
  const [copied, setCopied] = useState<'key' | 'code' | 'url' | null>(null);
  const [copyFailed, setCopyFailed] = useState(false);
  const [modelSearch, setModelSearch] = useState('');
  const [sdkLang, setSdkLang] = useState<SdkLang>('curl');

  const patch = useCallback((next: Partial<Omit<OnboardingState, 'version'>>): OnboardingState => {
    const saved = writeOnboardingState(next);
    setState(saved);
    return saved;
  }, []);

  const { pathname } = useLocation();
  const step = state.step;
  // 只有「还没走完引导」的普通用户才探测完成度；管理员与被跳过/完成的用户
  // 不在受保护壳层里发这三个请求（手动「重新查看」时才拉取）。
  // 探测只在首页跑：子页面（/keys 等）不替引导付 pricing / tokens / usage
  // 这三笔额外请求，Keys 页 e2e 也钉死了首屏不得触碰 /api/pricing/public。
  const probe = state.status === 'active' && !isAdmin() && pathname === '/';

  const pricing = useQuery({
    queryKey: ['onboarding', 'pricing'],
    enabled: open || probe,
    retry: false,
    queryFn: async () => {
      const res = await api.getPublicPricing();
      if (res.success !== true || !res.data) throw new Error('pricing');
      return res.data;
    },
  });
  const tokens = useQuery({
    queryKey: ['onboarding', 'tokens'],
    enabled: open || probe,
    retry: false,
    queryFn: async () => {
      const session = getToken();
      const res = await api.listTokens(false);
      if (!session || session !== getToken() || res.success !== true || !Array.isArray(res.data)) throw new Error('tokens');
      return res.data;
    },
  });
  const usage = useQuery({
    queryKey: ['onboarding', 'usage'],
    enabled: open || probe,
    retry: false,
    queryFn: async () => {
      const session = getToken();
      const res = await api.getReportOverview({ days: 30 });
      if (!session || session !== getToken() || res.success !== true || !res.data) throw new Error('usage');
      const total = res.data.total_requests;
      return typeof total === 'number' && Number.isFinite(total) ? total : 0;
    },
  });

  const facts = useMemo(() => ({
    modelCount: pricing.isSuccess ? pricing.data.models.filter((m) => isCustomerVisible(m) && !isUnpriced(m)).length : 0,
    hasUsableKey: tokens.isSuccess && usableTokens(tokens.data).length > 0,
    hasRequests: usage.isSuccess && usage.data > 0,
  }), [pricing.isSuccess, pricing.data, tokens.isSuccess, tokens.data, usage.isSuccess, usage.data]);

  // 老用户（有模型、有可用密钥、已有真实调用）直接记为完成，不再自动弹出。
  useEffect(() => {
    if (!open && shouldAutoOpen(state) && pricing.isSuccess && tokens.isSuccess && usage.isSuccess) {
      const completion = deriveCompletion(facts);
      if (completion.complete) {
        const saved = writeOnboardingState({ status: 'done' });
        setState(saved);
      } else if (probe) {
        setOpen(true);
      }
    }
  }, [open, state, probe, pricing.isSuccess, tokens.isSuccess, usage.isSuccess, facts]);

  useEffect(() => {
    const openNow = () => setOpen(true);
    window.addEventListener(OPEN_ONBOARDING_EVENT, openNow);
    return () => window.removeEventListener(OPEN_ONBOARDING_EVENT, openNow);
  }, []);

  const close = (): void => setOpen(false);
  const skip = (): void => { patch({ status: 'skipped' }); setOpen(false); };
  const finish = (): void => { patch({ status: 'done' }); setOpen(false); };

  const goTo = (next: number): void => {
    patch({ step: Math.max(0, Math.min(ONBOARDING_STEPS - 1, next)) });
  };

  const models = useMemo(() => {
    const rows = (pricing.data?.models ?? []).filter((m) => isCustomerVisible(m) && !isUnpriced(m));
    const q = modelSearch.trim().toLowerCase();
    const filtered = q
      ? rows.filter((m) => m.model_name.toLowerCase().includes(q) || (m.vendor ?? '').toLowerCase().includes(q))
      : rows;
    if (!state.scene) return filtered.slice(0, 40);
    const recommended: PublicPricingModel[] = [];
    const rest: PublicPricingModel[] = [];
    for (const row of filtered) {
      if (matchesScene(row, state.scene)) recommended.push(row);
      else rest.push(row);
    }
    return [...recommended, ...rest].slice(0, 40);
  }, [pricing.data, modelSearch, state.scene]);

  const fx = pricing.data?.currencies?.CNY && pricing.data.currencies.CNY > 0
    ? pricing.data.currencies.CNY : DEFAULT_FX_RATE_CNY;
  const currency = 'CNY';
  const groupRatio = pricing.data?.user_group_ratio ?? 1;

  const baseUrl = typeof window === 'undefined' ? '' : `${window.location.origin}/v1`;
  const chosenModel = state.model || 'gpt-4o-mini';
  const exampleKey = created?.plain ?? 'sk-你的密钥';
  const codeSample = buildCodeSample(sdkLang, baseUrl, exampleKey, chosenModel);

  async function copy(text: string, which: 'key' | 'code' | 'url'): Promise<void> {
    setCopyFailed(false);
    if (!navigator.clipboard?.writeText) { setCopyFailed(true); return; }
    try {
      await navigator.clipboard.writeText(text);
      setCopied(which);
      window.setTimeout(() => setCopied((cur) => (cur === which ? null : cur)), 2000);
    } catch {
      setCopyFailed(true);
    }
  }

  async function createKey(): Promise<void> {
    const name = keyName.trim();
    if (!name) { setCreateError(t('请填写密钥名称')); return; }
    setCreating(true);
    setCreateError('');
    try {
      const res = await api.addToken({ name, status: 'active' });
      const data = (res?.data ?? {}) as Record<string, unknown>;
      const plain = typeof data.plain_key === 'string' ? data.plain_key
        : typeof data.key === 'string' ? data.key
          : typeof data.api_key === 'string' ? data.api_key : '';
      if (res.success !== true || !plain) throw new Error('create');
      setCreated({ id: String(data.id ?? ''), plain });
      setKeyName('');
      void queryClient.invalidateQueries({ queryKey: ['onboarding', 'tokens'] });
      void queryClient.invalidateQueries({ queryKey: ['dashboard'] });
    } catch {
      setCreateError(t('创建密钥失败，请稍后重试'));
    } finally {
      setCreating(false);
    }
  }

  if (!open) return null;

  const hasKeyNow = facts.hasUsableKey || created !== null;
  const readinessItems = [
    { done: Boolean(state.model) || facts.modelCount > 0, label: state.model || t('模型已就绪') },
    { done: hasKeyNow, label: t('API 密钥已就绪') },
    { done: facts.hasRequests, label: t('完成首次调用') },
  ];
  const readinessDone = readinessItems.filter((item) => item.done).length;
  const readinessPct = Math.round((readinessDone / readinessItems.length) * 100);
  const chatHref = state.model ? `/chat?try_model=${encodeURIComponent(state.model)}` : '/chat';

  const footer = (
    <div className="onboarding-footer">
      <Button type="button" variant="ghost" size="sm" onClick={skip}>{t('跳过引导')}</Button>
      <div className="onboarding-footer-right">
        {step > 0 && <Button type="button" variant="outline" size="sm" onClick={() => goTo(step - 1)}>{t('上一步')}</Button>}
        {step < ONBOARDING_STEPS - 1 && (
          <Button type="button" size="sm" onClick={() => goTo(step + 1)}>{t('下一步')}</Button>
        )}
        {step === ONBOARDING_STEPS - 1 && (
          <Button type="button" size="sm" onClick={finish}>{t('完成')}</Button>
        )}
      </div>
    </div>
  );

  return (
    <Modal
      open={open}
      onClose={close}
      size="lg"
      title={(
        <span id={titleId} className="onboarding-modal-title">
          <span className="onboarding-brand-mark" aria-hidden="true"><Sparkles size={14} /></span>
          <span>{t('新手引导')}</span>
          <span className="onboarding-brand-pill">{t('快速上手')}</span>
        </span>
      )}
      footer={footer}
    >
      <div className="onboarding-shell">
        <aside className="onboarding-rail" aria-label={t('引导步骤')}>
          <ol className="onboarding-stepper">
            {STEP_NAV.map((item, index) => {
              const active = index === step;
              const done = index < step;
              return (
                <li key={item.title}>
                  <button
                    type="button"
                    className={`onboarding-step-btn${active ? ' is-active' : ''}${done ? ' is-done' : ''}`}
                    aria-current={active ? 'step' : undefined}
                    onClick={() => goTo(index)}
                  >
                    <span className={`onboarding-step-dot${active ? ' is-active' : ''}${done ? ' is-done' : ''}`}>
                      {done ? <Check size={12} aria-hidden="true" /> : index + 1}
                    </span>
                    <span className="onboarding-step-copy">
                      <strong>{t(item.title)}</strong>
                      <small>{t(item.desc)}</small>
                    </span>
                  </button>
                </li>
              );
            })}
          </ol>

          <div className="onboarding-checklist">
            <div className="onboarding-checklist-head">
              <span>{t('接入进度')}</span>
              <strong>{readinessDone} / {readinessItems.length}</strong>
            </div>
            <div className="onboarding-progress-track" aria-hidden="true">
              <div className="onboarding-progress-fill" style={{ width: `${readinessPct}%` }} />
            </div>
            <ul>
              {readinessItems.map((item) => (
                <li key={item.label} className={item.done ? 'is-done' : undefined}>
                  <span className="onboarding-check-icon" aria-hidden="true">
                    {item.done ? <Check size={11} /> : null}
                  </span>
                  <span>{item.label}</span>
                </li>
              ))}
            </ul>
          </div>
        </aside>

        <div className="onboarding-stage">
          <div className="onboarding-eyebrow">
            {t('步骤 {{current}} / {{total}}', { current: step + 1, total: ONBOARDING_STEPS })}
          </div>

          {step === 0 && (
            <section className="onboarding-section" aria-label={t('欢迎使用 AIGX')}>
              <h3>{t('欢迎使用 AIGX')}</h3>
              <p>{t('统一接入多家模型供应商，用一个 API Key 调用所有可用模型。选择你最常用的场景，我们会为你推荐合适的模型。')}</p>
              <div className="onboarding-scenes" role="radiogroup" aria-label={t('使用场景')}>
                {ONBOARDING_SCENES.map((scene) => {
                  const meta = SCENE_META[scene];
                  const Icon = meta.icon;
                  const selected = state.scene === scene;
                  return (
                    <button
                      key={scene}
                      type="button"
                      role="radio"
                      aria-label={t(meta.label)}
                      aria-checked={selected}
                      className={`onboarding-scene${selected ? ' is-selected' : ''}`}
                      onClick={() => patch({ scene })}
                    >
                      <span className="onboarding-scene-icon" aria-hidden="true"><Icon size={18} /></span>
                      <span className="onboarding-scene-text">
                        <strong>{t(meta.label)}</strong>
                        <small>{t(meta.desc)}</small>
                      </span>
                      <span className="onboarding-scene-check" aria-hidden="true">
                        {selected && <Check size={13} />}
                      </span>
                    </button>
                  );
                })}
              </div>
              <p className="onboarding-hint">{t('可以随时跳过，稍后在仪表盘重新查看。')}</p>
            </section>
          )}

          {step === 1 && (
            <section className="onboarding-section" aria-label={t('选择模型')}>
              <h3>{t('选择模型')}</h3>
              {pricing.isPending && <p role="status">{t('正在读取模型价格…')}</p>}
              {pricing.isError && (
                <p role="alert">
                  {t('模型价格读取失败')}{' '}
                  <Button size="sm" variant="outline" onClick={() => void pricing.refetch()}>{t('重试')}</Button>
                </p>
              )}
              {pricing.isSuccess && (
                <div className="onboarding-model-search">
                  <Search size={14} className="onboarding-search-icon" aria-hidden="true" />
                  <input
                    type="search"
                    className="form-input"
                    value={modelSearch}
                    onChange={(event) => setModelSearch(event.target.value)}
                    placeholder={t('搜索模型名称…')}
                    aria-label={t('搜索模型名称…')}
                  />
                </div>
              )}
              {pricing.isSuccess && models.length === 0 && (
                <p>{modelSearch.trim() ? t('没有匹配的模型，换个关键词试试。') : t('当前用户组暂无可用模型，请联系管理员。')}</p>
              )}
              {pricing.isSuccess && models.length > 0 && (
                <ul className="onboarding-model-list">
                  {models.map((row) => {
                    const name = row.model_name;
                    const price = priceText(row, currency, fx, groupRatio);
                    const selected = state.model === name;
                    const rec = matchesScene(row, state.scene);
                    return (
                      <li key={name}>
                        <button
                          type="button"
                          aria-pressed={selected}
                          className={`onboarding-model${selected ? ' is-selected' : ''}`}
                          onClick={() => patch({ model: name })}
                        >
                          <ModelIcon model={name} vendor={row.vendor} compact />
                          <span className="onboarding-model-main">
                            <span className="onboarding-model-name">{name}</span>
                            {rec && <span className="onboarding-rec-badge">{t('推荐')}</span>}
                          </span>
                          <span className="onboarding-model-price">{isFreeModel(row) ? t('免费') : (price || '—')}</span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
              <p className="onboarding-hint">
                {t('价格按当前用户组倍率计算；完整列表见')}{' '}
                <Link to="/pricing" onClick={close}>{t('模型价格')}</Link>
              </p>
            </section>
          )}

          {step === 2 && (
            <section className="onboarding-section" aria-label={t('创建 API Key')}>
              <h3><KeyRound size={17} aria-hidden="true" />{t('创建 API Key')}</h3>
              {tokens.isPending && <p role="status">{t('正在读取我的密钥…')}</p>}
              {tokens.isError && (
                <p role="alert">
                  {t('无法读取我的密钥。')}{' '}
                  <Button size="sm" variant="outline" onClick={() => void tokens.refetch()}>{t('重试')}</Button>
                </p>
              )}
              {created && (
                <div className="onboarding-key-result">
                  <div className="onboarding-key-banner">
                    <ShieldCheck size={16} aria-hidden="true" />
                    <p role="status">{t('密钥已创建，请立即保存：明文只显示这一次。')}</p>
                  </div>
                  <div className="onboarding-key-row">
                    <code>{created.plain}</code>
                    <Button type="button" size="sm" variant="outline" onClick={() => void copy(created.plain, 'key')}>
                      {copied === 'key' ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
                      {copied === 'key' ? t('已复制') : t('复制密钥')}
                    </Button>
                  </div>
                  {copyFailed && <p role="alert">{t('无法自动复制，请手动复制上方密钥。')}</p>}
                </div>
              )}
              {!created && hasKeyNow && (
                <div className="onboarding-ready-card">
                  <ShieldCheck size={18} aria-hidden="true" />
                  <div>
                    <p role="status">{t('你已经有可用的 API Key，可以直接进入下一步。')}</p>
                    <Link to="/keys" onClick={close}>{t('管理 API 密钥')}</Link>
                  </div>
                </div>
              )}
              {!created && !hasKeyNow && (
                <form
                  className="onboarding-key-form"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void createKey();
                  }}
                >
                  <Input
                    label={t('密钥名称')}
                    value={keyName}
                    placeholder={t('例如：我的第一个密钥')}
                    onChange={(event) => setKeyName(event.target.value)}
                    disabled={creating}
                  />
                  <div className="onboarding-presets">
                    <span>{t('常用名称：')}</span>
                    {KEY_PRESETS.map((preset) => (
                      <button
                        key={preset}
                        type="button"
                        className="onboarding-preset-chip"
                        disabled={creating}
                        onClick={() => { setKeyName(t(preset)); setCreateError(''); }}
                      >
                        {t(preset)}
                      </button>
                    ))}
                  </div>
                  <Button type="submit" size="sm" disabled={creating}>
                    {creating ? t('创建中…') : t('创建密钥')}
                  </Button>
                  {createError && <p role="alert">{createError}</p>}
                  <p className="onboarding-hint">{t('密钥只在创建时显示一次明文；请勿把它写进公开代码仓库。')}</p>
                </form>
              )}
              {!created && !hasKeyNow && tokens.isSuccess && (
                <p className="onboarding-hint">
                  {t('也可以前往')}{' '}
                  <Link to="/keys" onClick={close}>{t('密钥管理')}</Link> {t('创建并设置额度、模型白名单。')}
                </p>
              )}
            </section>
          )}

          {step === 3 && (
            <section className="onboarding-section" aria-label={t('开始使用')}>
              <h3><Terminal size={17} aria-hidden="true" />{t('开始使用')}</h3>
              <p>{t('无需写代码，点击下方卡片或复制任意语言 SDK 即可验证。')}</p>
              <ul className="onboarding-next">
                <li>
                  <Link to={chatHref} onClick={close} className="onboarding-next-card">
                    <span className="onboarding-next-icon" aria-hidden="true"><MessageSquare size={16} /></span>
                    <span className="onboarding-next-copy">
                      <strong>{t('打开聊天体验')}</strong>
                      <span>{t('不用写代码，直接在网页里试用模型。')}</span>
                    </span>
                    <ArrowRight size={15} className="onboarding-next-arrow" aria-hidden="true" />
                  </Link>
                </li>
                <li>
                  <Link to="/keys?tab=docs" onClick={close} className="onboarding-next-card">
                    <span className="onboarding-next-icon" aria-hidden="true"><BookOpen size={16} /></span>
                    <span className="onboarding-next-copy">
                      <strong>{t('查看接入文档')}</strong>
                      <span>{t('客户端配置、SDK 与常见问题。')}</span>
                    </span>
                    <ArrowRight size={15} className="onboarding-next-arrow" aria-hidden="true" />
                  </Link>
                </li>
              </ul>

              <div className="onboarding-code-box">
                <div className="onboarding-code-head">
                  <div className="onboarding-sdk-tabs" role="tablist" aria-label={t('选择语言')}>
                    {SDK_TABS.map((tab) => (
                      <button
                        key={tab.id}
                        type="button"
                        role="tab"
                        aria-selected={sdkLang === tab.id}
                        className={`onboarding-sdk-tab${sdkLang === tab.id ? ' is-active' : ''}`}
                        onClick={() => setSdkLang(tab.id)}
                      >
                        {tab.label}
                      </button>
                    ))}
                  </div>
                  <Button type="button" size="sm" variant="outline" onClick={() => void copy(codeSample, 'code')}>
                    {copied === 'code' ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
                    {copied === 'code' ? t('已复制') : t('复制代码')}
                  </Button>
                </div>
                <pre className="onboarding-code"><code>{codeSample}</code></pre>
              </div>

              <div className="onboarding-endpoint">
                <span className="onboarding-endpoint-label">Base URL</span>
                <code>{baseUrl}</code>
                <Button type="button" size="sm" variant="outline" onClick={() => void copy(baseUrl, 'url')}>
                  {copied === 'url' ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
                  {copied === 'url' ? t('已复制') : t('复制 API 地址')}
                </Button>
              </div>
              {!created && <p className="onboarding-hint">{t('示例中的密钥请替换为你自己的 API Key。')}</p>}
              {copyFailed && <p role="alert">{t('无法自动复制，请手动复制。')}</p>}
            </section>
          )}
        </div>
      </div>
    </Modal>
  );
}
