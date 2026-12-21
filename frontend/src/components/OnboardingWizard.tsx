import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Link, useLocation } from 'react-router-dom';
import { Check, Copy, KeyRound, MessageSquare, Sparkles } from 'lucide-react';
import { api } from '../api';
import { getToken } from '../api/auth-session';
import type { TokenItem } from '../types';
import { Button, Input, Modal } from './ui';
import { isAdmin } from '../lib/utils';
import {
  ONBOARDING_SCENES, ONBOARDING_STEPS, OPEN_ONBOARDING_EVENT,
  deriveCompletion, isUsableToken, readOnboardingState, shouldAutoOpen, writeOnboardingState,
  type OnboardingScene, type OnboardingState,
} from '../lib/onboarding';
import { DEFAULT_FX_RATE_CNY, applyRatios, isCustomerVisible, isFreeModel, isUnpriced, priceTypeOf, rowModelRatio, toDisplayPrice } from '../lib/model-square';
import { formatPriceNumber } from '../lib/pricingUnits';
import type { PublicPricingModel } from '../api/endpoints/pricing';
import './OnboardingWizard.css';

const SCENE_LABEL: Record<OnboardingScene, string> = {
  chat: '对话助手',
  coding: '代码开发',
  content: '内容创作',
  image: '图像生成',
};

interface CreatedKey { id: string; plain: string }

function usableTokens(rows: TokenItem[]): TokenItem[] {
  return rows.filter((row) => isUsableToken(row));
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

  const patch = useCallback((next: Partial<Omit<OnboardingState, 'version'>>): OnboardingState => {
    const saved = writeOnboardingState(next);
    setState(saved);
    return saved;
  }, []);

  const { pathname } = useLocation();
  const step = state.step;
  // 只有「还没走完引导」的普通用户才探测完成度；管理员与被跳过/完成的用户
  // 不在受保护壳层里发这三个请求（手动「重新查看」时才拉取）。
  // 探测只在首页跑：孩子页面（/keys 等）不替引导付 pricing / tokens / usage
  // 这三笔额外请求，Keys 页 e2e 也钉死了首屏不得触碰 /api/pricing/public。
  const probe = state.status === 'active' && !isAdmin() && pathname === '/';

  // Only fetch while the wizard is open or probing completion: the protected
  // shell must not pay for pricing / token / usage reads on every page load.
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
    const rows = pricing.data?.models ?? [];
    return rows
      .filter((m) => isCustomerVisible(m) && !isUnpriced(m))
      .slice(0, 40);
  }, [pricing.data]);

  const fx = pricing.data?.currencies?.CNY && pricing.data.currencies.CNY > 0
    ? pricing.data.currencies.CNY : DEFAULT_FX_RATE_CNY;
  const currency = 'CNY';
  const groupRatio = pricing.data?.user_group_ratio ?? 1;

  const baseUrl = typeof window === 'undefined' ? '' : `${window.location.origin}/v1`;
  const exampleKey = created?.plain ?? 'sk-你的密钥';
  const codeSample = `curl ${baseUrl}/chat/completions \\
  -H "Authorization: Bearer ${exampleKey}" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"${state.model || 'gpt-4o-mini'}","messages":[{"role":"user","content":"你好"}]}'`;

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
      title={<span id={titleId}>{t('新手引导')}</span>}
      footer={footer}
    >
      <div className="onboarding-steps" aria-label={t('引导步骤')}>
        {Array.from({ length: ONBOARDING_STEPS }, (_, index) => (
          <span key={index} className={`onboarding-step-dot${index === step ? ' is-active' : ''}${index < step ? ' is-done' : ''}`} aria-current={index === step ? 'step' : undefined}>
            {index + 1}
          </span>
        ))}
      </div>

      {step === 0 && (
        <section className="onboarding-section" aria-label={t('欢迎使用 AIGX')}>
          <h3><Sparkles size={16} aria-hidden="true" />{t('欢迎使用 AIGX')}</h3>
          <p>{t('统一接入多家模型供应商，用一个 API Key 调用所有可用模型。选择你最常用的场景，我们会为你推荐合适的模型。')}</p>
          <div className="onboarding-scenes" role="radiogroup" aria-label={t('使用场景')}>
            {ONBOARDING_SCENES.map((scene) => (
              <button
                key={scene}
                type="button"
                role="radio"
                aria-checked={state.scene === scene}
                className={`onboarding-scene${state.scene === scene ? ' is-selected' : ''}`}
                onClick={() => patch({ scene })}
              >
                {t(SCENE_LABEL[scene])}
              </button>
            ))}
          </div>
          <p className="onboarding-hint">{t('可以随时跳过，稍后在仪表盘重新查看。')}</p>
        </section>
      )}

      {step === 1 && (
        <section className="onboarding-section" aria-label={t('选择模型')}>
          <h3>{t('选择模型')}</h3>
          {pricing.isPending && <p role="status">{t('正在读取模型价格…')}</p>}
          {pricing.isError && <p role="alert">{t('模型价格读取失败')}{' '}
            <Button size="sm" variant="outline" onClick={() => void pricing.refetch()}>{t('重试')}</Button>
          </p>}
          {pricing.isSuccess && models.length === 0 && <p>{t('当前用户组暂无可用模型，请联系管理员。')}</p>}
          {pricing.isSuccess && models.length > 0 && (
            <ul className="onboarding-model-list">
              {models.map((row) => {
                const name = row.model_name;
                const price = priceText(row, currency, fx, groupRatio);
                const selected = state.model === name;
                return (
                  <li key={name}>
                    <button
                      type="button"
                      aria-pressed={selected}
                      className={`onboarding-model${selected ? ' is-selected' : ''}`}
                      onClick={() => patch({ model: name })}
                    >
                      <span className="onboarding-model-name">{name}</span>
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
          <h3><KeyRound size={16} aria-hidden="true" />{t('创建 API Key')}</h3>
          {tokens.isPending && <p role="status">{t('正在读取我的密钥…')}</p>}
          {tokens.isError && <p role="alert">{t('无法读取我的密钥。')}{' '}
            <Button size="sm" variant="outline" onClick={() => void tokens.refetch()}>{t('重试')}</Button>
          </p>}
          {created && (
            <div className="onboarding-key-result">
              <p role="status">{t('密钥已创建，请立即保存：明文只显示这一次。')}</p>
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
            <p role="status">{t('你已经有可用的 API Key，可以直接进入下一步。')}{' '}
              <Link to="/keys" onClick={close}>{t('管理 API 密钥')}</Link>
            </p>
          )}
          {!created && !hasKeyNow && (
            <div className="onboarding-key-form">
              <Input
                label={t('密钥名称')}
                value={keyName}
                placeholder={t('例如：我的第一个密钥')}
                onChange={(event) => setKeyName(event.target.value)}
                disabled={creating}
              />
              <Button type="button" size="sm" disabled={creating} onClick={() => void createKey()}>
                {creating ? t('创建中…') : t('创建密钥')}
              </Button>
              {createError && <p role="alert">{createError}</p>}
              <p className="onboarding-hint">{t('密钥只在创建时显示一次明文；请勿把它写进公开代码仓库。')}</p>
            </div>
          )}
          {!created && !hasKeyNow && tokens.isSuccess && (
            <p className="onboarding-hint">{t('也可以前往')}{' '}
              <Link to="/keys" onClick={close}>{t('密钥管理')}</Link> {t('创建并设置额度、模型白名单。')}
            </p>
          )}
        </section>
      )}

      {step === 3 && (
        <section className="onboarding-section" aria-label={t('开始使用')}>
          <h3><MessageSquare size={16} aria-hidden="true" />{t('开始使用')}</h3>
          <ul className="onboarding-next">
            <li>
              <Link to="/chat" onClick={close}>{t('打开聊天体验')}</Link>
              <span>{t('不用写代码，直接在网页里试用模型。')}</span>
            </li>
            <li>
              <Link to="/keys?tab=docs" onClick={close}>{t('查看接入文档')}</Link>
              <span>{t('客户端配置、SDK 与常见问题。')}</span>
            </li>
          </ul>
          <div className="onboarding-code-head">
            <span>{t('调用示例')}</span>
            <Button type="button" size="sm" variant="outline" onClick={() => void copy(codeSample, 'code')}>
              {copied === 'code' ? t('已复制') : t('复制代码')}
            </Button>
          </div>
          <pre className="onboarding-code"><code>{codeSample}</code></pre>
          <div className="onboarding-endpoint">
            <code>{baseUrl}</code>
            <Button type="button" size="sm" variant="outline" onClick={() => void copy(baseUrl, 'url')}>
              {copied === 'url' ? t('已复制') : t('复制 API 地址')}
            </Button>
          </div>
          {!created && <p className="onboarding-hint">{t('示例中的密钥请替换为你自己的 API Key。')}</p>}
          {copyFailed && <p role="alert">{t('无法自动复制，请手动复制。')}</p>}
        </section>
      )}
    </Modal>
  );
}
