import { useState, useEffect, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api';
import { useToast } from '../components/Toast';
import { SkeletonTable } from '../components/ui';
import { setQuotaPerYuan } from '../lib/quotaRate';

interface DiscountTier {
  amount: string;
  discount: string;
}

interface EpayConfigForm {
  pay_address: string;
  epay_id: string;
  epay_key: string;
  pay_methods: string[];
  price: string | number;
  min_topup: string | number;
  amount_discount: Array<DiscountTier>;
  custom_callback_address: string;
  server_address: string;
}

interface EpayConfigResponse {
  pay_address?: string;
  epay_id?: string | number;
  epay_key?: string;
  pay_methods?: string[];
  price?: number;
  min_topup?: number;
  amount_discount?: Record<string, number>;
  custom_callback_address?: string;
  server_address?: string;
  data?: Partial<Omit<EpayConfigResponse, 'data'>>;
}

export default function Epay() {
  const [cfg, setCfg] = useState<EpayConfigForm>({
    pay_address: '', epay_id: '', epay_key: '',
    pay_methods: ['alipay', 'wxpay'], price: 1, min_topup: 1,
    amount_discount: [],
    custom_callback_address: '', server_address: '',
  });
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [showKey, setShowKey] = useState(false);
  // 后端返回掩码（含 ***）表示已配置过商户密钥
  const [keyConfigured, setKeyConfigured] = useState(false);
  /**
   * 首屏读取是否成功过。
   * 读取失败时 cfg 仍是初始默认值（pay_address 空、price 1、pay_methods 默认两项…），
   * 此时若照常渲染表单，管理员一按保存就会把这些空值/默认值写回后端，
   * 把已配好的商户参数整份覆盖掉。载入成功前不给表单（与 LogRetention 同口径）。
   */
  const [loadedOnce, setLoadedOnce] = useState(false);
  const [loadError, setLoadError] = useState('');
  const addToast = useToast();
  const { t } = useTranslation();

  useEffect(() => {
    load();
    // load 是组件内定义、每次渲染都会重建，但这里只在挂载时拉一次配置；
    // exhaustive-deps 对本文件未报警（CI 实测 unused-directive），故不加 disable。
  }, []);

  const load = async () => {
    setLoading(true);
    setError('');
    setLoadError('');
    try {
      const res = (await api.getEpayConfig()) as EpayConfigResponse;
      const d = res.data || {};
      setCfg({
        pay_address: d.pay_address || '',
        epay_id: String(d.epay_id || ''),
        // 脱敏值（含 ***）不回填表单：显示为空，避免保存时用脱敏值覆盖真实商户密钥
        epay_key: d.epay_key && !d.epay_key.includes('***') ? d.epay_key : '',
        pay_methods: d.pay_methods || ['alipay', 'wxpay'],
        price: d.price ?? 1,
        min_topup: d.min_topup ?? 1,
        amount_discount: Object.entries(d.amount_discount || {}).map(([amount, discount]) => ({
          amount: String(amount),
          discount: String(discount),
        })),
        custom_callback_address: d.custom_callback_address || '',
        server_address: d.server_address || '',
      });
      setKeyConfigured(!!d.epay_key && d.epay_key.includes('***'));
      setLoadedOnce(true);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg);
      setLoadError(msg);
    } finally {
      setLoading(false);
    }
  };

  const handleSave = async (e?: FormEvent) => {
    e?.preventDefault();
    setSaving(true);
    setError('');
    try {
      const payload: Record<string, unknown> = {
        pay_address: cfg.pay_address,
        epay_id: cfg.epay_id,
        pay_methods: cfg.pay_methods,
        price: Number(cfg.price),
        min_topup: Number(cfg.min_topup),
        amount_discount: Object.fromEntries(
          cfg.amount_discount
            .map((tier) => [tier.amount.trim(), tier.discount.trim()])
            .filter(([amount, discount]) => amount !== '' && discount !== '' && Number.isFinite(Number(amount)) && Number.isFinite(Number(discount)))
            .map(([amount, discount]) => [Number(amount), Number(discount)]),
        ),
        custom_callback_address: cfg.custom_callback_address,
        server_address: cfg.server_address,
      };
      // 仅当用户输入了新密钥才提交该字段；空值不带字段，防止覆盖真实商户密钥
      if (cfg.epay_key && cfg.epay_key.trim()) payload.epay_key = cfg.epay_key.trim();
      await api.updateEpayConfig(payload);
      // 兑换倍率是全局展示口径：保存后立刻生效，无需刷新页面
      setQuotaPerYuan(Number(cfg.price));
      addToast(t('易支付配置已保存'));
      load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const toggleMethod = (m: string) => {
    setCfg((c) => {
      const has = c.pay_methods.includes(m);
      return { ...c, pay_methods: has ? c.pay_methods.filter((x) => x !== m) : [...c.pay_methods, m] };
    });
  };

  const updateTier = (index: number, field: 'amount' | 'discount', value: string) => {
    setCfg((c) => ({
      ...c,
      amount_discount: c.amount_discount.map((tier, i) =>
        i === index ? { ...tier, [field]: value } : tier
      ),
    }));
  };

  const removeTier = (index: number) => {
    setCfg((c) => ({
      ...c,
      amount_discount: c.amount_discount.filter((_, i) => i !== index),
    }));
  };

  const addTier = () => {
    setCfg((c) => ({ ...c, amount_discount: [...c.amount_discount, { amount: '', discount: '' }] }));
  };

  if (loading) {
    return (
      <div className="card">
        <div className="card-header"><h2>{t('商户参数')}</h2></div>
        <div className="card-body">
          <SkeletonTable columns={2} rows={6} />
        </div>
      </div>
    );
  }

  // 首屏读取失败：表单里全是初始默认值，此时提交等于把商户参数覆盖成空/默认值。
  // 只给错误 + 重试入口（与 LogRetention 同口径）。
  if (!loadedOnce) {
    return (
      <div className="card">
        <div className="card-header"><h2>{t('商户参数')}</h2></div>
        <div className="card-body">
          <div className="error-message">
            {t('易支付配置加载失败：{{msg}}', { msg: loadError || error })}
          </div>
          <button
            type="button"
            className="btn btn-outline btn-sm"
            style={{ marginTop: 12 }}
            onClick={() => void load()}
          >
            {t('重试')}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div>
      {/* 嵌入 Settings billing 子标签使用，无独立路由；标题由外层 Tabs 提供 */}
      {error && <div className="error-message">{error}</div>}

      <div className="card">
        <div className="card-header"><h2>{t('商户参数')}</h2></div>
        <div className="card-body">
          <div className="notify-note" style={{ marginBottom: 16, fontSize: 12.5, lineHeight: 1.7 }}>
            {t('易支付由第三方支付平台提供接口（如彩虹易支付）。')}
            <b>{t('下单参数为必填，回调地址为可选：')}</b>
            {t('易支付平台通常有固定的异步通知地址，留空时 AIGX 自动拼接「站点地址 /api/user/epay/notify」，')}
            {t('如果您的易支付后台不允许自定义回调地址，请将「站点对外访问地址」填为易支付平台要求的域名。')}
          </div>
          <form
            onSubmit={(e) => void handleSave(e)}
            style={{ display: 'grid', gap: 16, maxWidth: 640 }}
          >
            <div className="form-group">
              <label>{t('易支付网关地址')} <code style={{ fontSize: 11 }}>pay_address</code></label>
              <input className="form-input" placeholder="https://pay.example.com"
                value={cfg.pay_address}
                onChange={(e) => setCfg({ ...cfg, pay_address: e.target.value })} />
              <span className="form-hint">{t('易支付接口地址，例如 https://pay.example.com，不要带 /submit.php 等后缀')}</span>
            </div>
            <div className="form-group">
              <label>{t('商户 ID')} <code style={{ fontSize: 11 }}>epay_id</code></label>
              <input className="form-input" placeholder={t('易支付商户 PID，在易支付后台获取')} value={cfg.epay_id}
                onChange={(e) => setCfg({ ...cfg, epay_id: e.target.value })} />
              <span className="form-hint">{t('对应 new-api 的 EpayPid')}</span>
            </div>
            <div className="form-group">
              <label>
                {t('商户密钥')} <code style={{ fontSize: 11 }}>epay_key</code>
                {keyConfigured && (
                  <span className="badge badge-success" style={{ marginLeft: 8, fontSize: 11 }}>{t('已配置')}</span>
                )}
              </label>
              <div style={{ display: 'flex', gap: 8 }}>
                <input className="form-input" type={showKey ? 'text' : 'password'}
                  placeholder={t('留空则不修改')}
                  autoComplete="new-password"
                  value={cfg.epay_key}
                  onChange={(e) => setCfg({ ...cfg, epay_key: e.target.value })} />
                <button className="btn btn-outline" onClick={() => setShowKey(!showKey)}
                  aria-label={showKey ? t('隐藏商户密钥') : t('显示商户密钥')}
                  aria-pressed={showKey}
                  title={showKey ? t('隐藏商户密钥') : t('显示商户密钥')}>
                  {showKey ? t('隐藏') : t('显示')}
                </button>
              </div>
            </div>

            <div className="form-group">
              <label>{t('启用的支付方式')}</label>
              <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                {['alipay', 'wxpay', 'qqpay', 'bank'].map((m) => (
                  <label key={m} style={{
                    display: 'flex', alignItems: 'center', gap: 6,
                    padding: '8px 14px', borderRadius: 10, cursor: 'pointer',
                    border: `1px solid ${cfg.pay_methods.includes(m) ? 'var(--accent-color)' : 'var(--border-color)'}`,
                    background: cfg.pay_methods.includes(m) ? 'rgba(99,102,241,0.12)' : 'transparent',
                  }}>
                    <input type="checkbox" checked={cfg.pay_methods.includes(m)} onChange={() => toggleMethod(m)} />
                    {m === 'alipay' ? t('支付宝') : m === 'wxpay' ? t('微信') : m === 'qqpay' ? t('QQ') : m === 'bank' ? t('网银') : m}
                  </label>
                ))}
              </div>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16 }}>
              <div className="form-group">
                <label>{t('兑换倍率')} <code style={{ fontSize: 11 }}>price</code></label>
                <input className="form-input" type="number" step="1" min="1" value={cfg.price}
                  onChange={(e) => setCfg({ ...cfg, price: e.target.value })} />
                <span className="form-hint">
                  {t('1 元 = 多少额度（默认 200）。同时决定充值到账、模型美元定价折算与所有「额度↔元」显示；保存后热生效。')}
                </span>
              </div>
              <div className="form-group">
                <label>{t('最低充值金额')} <code style={{ fontSize: 11 }}>min_topup</code></label>
                <input className="form-input" type="number" value={cfg.min_topup}
                  onChange={(e) => setCfg({ ...cfg, min_topup: e.target.value })} />
              </div>
            </div>

            {/* 充值档位折扣（对齐 new-api EpayAmountDiscount：金额 → 折扣比例） */}
            <div className="form-group">
              <label>{t('充值档位折扣')} <code style={{ fontSize: 11 }}>amount_discount</code></label>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {cfg.amount_discount.map((tier, i) => (
                  <div key={i} style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                    <input
                      className="form-input"
                      type="number"
                      min="0"
                      placeholder={t('充值金额（元）')}
                      value={tier.amount}
                      onChange={(e) => updateTier(i, 'amount', e.target.value)}
                      style={{ flex: 1 }}
                    />
                    <span style={{ color: 'var(--text-muted)', fontSize: 12 }}>→</span>
                    <input
                      className="form-input"
                      type="number"
                      step="0.01"
                      min="0"
                      placeholder={t('折扣比例')}
                      value={tier.discount}
                      onChange={(e) => updateTier(i, 'discount', e.target.value)}
                      style={{ flex: 1 }}
                    />
                    <button
                      className="btn btn-outline btn-sm"
                      type="button"
                      title={t('删除此档位')}
                      onClick={() => removeTier(i)}
                      style={{ flexShrink: 0 }}
                    >
                      ×
                    </button>
                  </div>
                ))}
                <div>
                  <button className="btn btn-outline btn-sm" type="button" onClick={addTier}>
                    {t('+ 添加档位')}
                  </button>
                </div>
              </div>
              <span className="form-hint">{t('例如 100 元 → 0.9 表示充值 100 元按 9 折入账。对应 new-api 的 EpayAmountDiscount。')}</span>
            </div>

            <div className="form-group">
              <label>{t('站点对外访问地址')} <code style={{ fontSize: 11 }}>server_address</code></label>
              <input className="form-input" placeholder="https://your-aigx.example.com"
                value={cfg.server_address}
                onChange={(e) => setCfg({ ...cfg, server_address: e.target.value })} />
              <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 4 }}>
                {t('AIGX 用它拼接异步通知地址：')}<br />
                <code style={{ fontSize: 11 }}>{cfg.server_address ? cfg.server_address.replace(/\/$/, '') + '/api/user/epay/notify' : '{server_address}/api/user/epay/notify'}</code>
              </div>
            </div>

            <div className="form-group">
              <label>{t('自定义回调地址')} <code style={{ fontSize: 11 }}>custom_callback_address</code></label>
              <input className="form-input" placeholder={t('留空则使用站点地址（对应 new-api 的 EpayReturnUrl）')}
                value={cfg.custom_callback_address}
                onChange={(e) => setCfg({ ...cfg, custom_callback_address: e.target.value })} />
              <span className="form-hint">{t('易支付平台强制要求自定义域名时填写，留空自动使用站点地址')}</span>
            </div>

            <div>
              <button type="submit" className="btn btn-primary" disabled={saving}>
                {saving ? t('保存中...') : t('保存配置')}
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
}
