import { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import RatioPanel from '../components/RatioPanel';
import { useTranslation } from 'react-i18next';
import { TabPageShell } from '../components/ui';
import PageHeader from '../components/PageHeader';
import { api } from '../api';
import { useToast } from '../components/Toast';
import Plans from './Plans';
import Redemptions from './Redemptions';
import Groups from './Groups';
import './Products.css';

/**
 * 商品 —— 套餐 / 兑换码 / 计费设置 三 Tab（TabPageShell 样板页）。
 *
 * Tab 切换 / URL `?tab=` 深链 / 保活挂载统一由 TabPageShell 原语承接：
 * 首次访问只挂载当前 Tab，切过去才挂载另一个（之后保留在 DOM 里，
 * 切回不重新拉数据、不丢筛选状态）。
 *
 * 「计费设置」Tab 迁自「系统设置 → 计费」：用户分组 + 按次计费（billing_flat_quota）+
 * 价格同步，面板组件直接复用，逻辑不重复。易支付已收敛回「系统设置 ▸ 易支付」Tab，
 * 不再在本页挂载。
 */
type ProductTab = 'plans' | 'redemptions' | 'billing';

interface PriceSyncConfig {
  enabled?: boolean;
  sync_url?: string;
  interval_secs?: number | null;
}

/** P2-13：价格同步未配置时的默认表单值（未配置也要能直接编辑保存） */
const DEFAULT_PRICE_SYNC: PriceSyncConfig = { enabled: false, sync_url: '', interval_secs: null };

/** 「计费设置」Tab：用户分组 + 按次计费 + 价格同步（易支付已收敛回「系统设置 ▸ 易支付」）。 */
function BillingSettings(): JSX.Element {
  const { t } = useTranslation();
  const addToast = useToast();
  const [params] = useSearchParams();
  const ratiosOpen = params.get('section') === 'ratios';
  const revealRatios = params.get('tab') === 'billing' && ratiosOpen;
  const [loadRatiosPanel, setLoadRatiosPanel] = useState(revealRatios);
  const ratiosSection = useRef<HTMLElement>(null);
  const ratiosDetails = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    if (ratiosDetails.current) ratiosDetails.current.open = revealRatios;
    if (!revealRatios) return;
    setLoadRatiosPanel(true);
    ratiosSection.current?.focus({ preventScroll: true });
    ratiosSection.current?.scrollIntoView?.({ block: 'nearest' });
  }, [revealRatios]);

  // 按次计费（billing_flat_quota，走通用 limits 端点；只取/存这一个字段）
  const [flatQuota, setFlatQuota] = useState('');
  const [quotaSaving, setQuotaSaving] = useState(false);

  // 价格同步
  const [priceSync, setPriceSync] = useState<PriceSyncConfig | null>(null);
  const [priceSyncLoading, setPriceSyncLoading] = useState(false);
  /** P2-13：加载失败必须与「未启用」区分（失败给重试，不假装未配置） */
  const [priceSyncError, setPriceSyncError] = useState('');
  const [priceSyncSaving, setPriceSyncSaving] = useState(false);
  const [priceSyncTriggering, setPriceSyncTriggering] = useState(false);

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const res = (await api.getLimits()) as
          | { data?: { billing_flat_quota?: number } }
          | { billing_flat_quota?: number };
        if (!alive) return;
        const data = (res as { data?: { billing_flat_quota?: number } }).data
          ?? (res as { billing_flat_quota?: number });
        setFlatQuota(data?.billing_flat_quota != null ? String(data.billing_flat_quota) : '');
      } catch {
        // 读不到就不填，保持空（保存时仍可写）
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  const loadPriceSync = async (): Promise<void> => {
    setPriceSyncLoading(true);
    setPriceSyncError('');
    try {
      const res = (await api.getPriceSyncConfig()) as
        | { data?: PriceSyncConfig }
        | PriceSyncConfig;
      setPriceSync((res as { data?: PriceSyncConfig }).data ?? (res as PriceSyncConfig));
    } catch (err) {
      // P2-13：失败不再静默当成「未启用」——错误可见且可重试
      setPriceSyncError(err instanceof Error ? err.message : String(err));
    } finally {
      setPriceSyncLoading(false);
    }
  };

  useEffect(() => {
    void loadPriceSync();
  }, []);

  const saveQuota = async (): Promise<void> => {
    const n = Number(flatQuota);
    if (!Number.isFinite(n) || n <= 0) {
      addToast(t('按次计费固定额度必须大于 0'), 'error');
      return;
    }
    setQuotaSaving(true);
    try {
      await api.updateLimits({ billing_flat_quota: n });
      addToast(t('设置更新成功'));
    } catch (err) {
      addToast(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setQuotaSaving(false);
    }
  };

  const savePriceSync = async (): Promise<void> => {
    setPriceSyncSaving(true);
    try {
      await api.updatePriceSyncConfig((priceSync ?? DEFAULT_PRICE_SYNC) as unknown as Record<string, unknown>);
      addToast(t('价格同步配置已更新'));
      await loadPriceSync();
    } catch (err) {
      addToast(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setPriceSyncSaving(false);
    }
  };

  const triggerPriceSync = async (): Promise<void> => {
    setPriceSyncTriggering(true);
    try {
      await api.triggerPriceSync();
      addToast(t('价格同步已触发，请稍后查看同步结果'));
      await loadPriceSync();
    } catch (err) {
      addToast(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setPriceSyncTriggering(false);
    }
  };

  return (
    <div>
      <div className="pd-billing-links">
        <Link className="btn btn-secondary" to="/settings?tab=epay&section=settings-sec-epay">{t('易支付')}</Link>
        <Link className="btn btn-secondary" to="/settings?tab=general&section=settings-sec-fx">{t('汇率与计价')}</Link>
      </div>
      {/* 用户分组（旧 /groups 深链经 App.tsx 重定向落到本 Tab） */}
      <Groups />

      <div className="card" style={{ marginTop: 16 }}>
        <div className="card-header">
          <h2>{t('按次计费')}</h2>
        </div>
        <div className="card-body">
          <div className="settings-form">
            <div className="form-group">
              <label>{t('按次计费固定额度')}</label>
              <input
                className="form-input"
                type="number"
                min="1"
                placeholder="2"
                value={flatQuota}
                onChange={(e) => setFlatQuota(e.target.value)}
              />
              <span className="form-hint">
                {t('按次套餐仅在模型未配置按次价时使用此额度（单位：额度/次，默认 2）。')}
              </span>
            </div>
            <div className="settings-actions">
              <button className="btn btn-primary" onClick={() => void saveQuota()} disabled={quotaSaving}>
                {quotaSaving ? t('保存中...') : t('保存更改')}
              </button>
            </div>
          </div>
        </div>
      </div>

      <div className="card" style={{ marginTop: 16 }}>
        <div className="card-header">
          <h2>{t('价格同步')}</h2>
        </div>
        <div className="card-body">
          {priceSyncLoading && !priceSync ? (
            <p className="form-hint">{t('加载中...')}</p>
          ) : priceSyncError ? (
            <div className="error-message">
              {t('价格同步配置加载失败：')}{priceSyncError}
              <button
                type="button"
                className="btn btn-outline btn-sm"
                style={{ marginLeft: 8 }}
                onClick={() => void loadPriceSync()}
              >
                {t('重试')}
              </button>
            </div>
          ) : (
            <div className="settings-form">
              <div className="form-group">
                <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <input
                    type="checkbox"
                    checked={Boolean((priceSync ?? DEFAULT_PRICE_SYNC).enabled)}
                    onChange={(e) => setPriceSync({ ...(priceSync ?? DEFAULT_PRICE_SYNC), enabled: e.target.checked })}
                  />
                  {t('启用自动同步')}
                </label>
                <span className="form-hint">{t('开启后按间隔自动从同步 URL 拉取最新价格')}</span>
              </div>
              <div className="form-group">
                <label>{t('同步 URL')}</label>
                <input
                  className="form-input"
                  placeholder="https://example.com/prices.json"
                  value={(priceSync ?? DEFAULT_PRICE_SYNC).sync_url || ''}
                  onChange={(e) => setPriceSync({ ...(priceSync ?? DEFAULT_PRICE_SYNC), sync_url: e.target.value })}
                />
                <span className="form-hint">{t('价格数据源的 JSON URL')}</span>
              </div>
              <div className="form-group">
                <label>{t('同步间隔（秒）')}</label>
                <input
                  className="form-input"
                  type="number"
                  min="60"
                  placeholder="3600"
                  value={(priceSync ?? DEFAULT_PRICE_SYNC).interval_secs ?? ''}
                  onChange={(e) =>
                    setPriceSync({ ...(priceSync ?? DEFAULT_PRICE_SYNC), interval_secs: e.target.value === '' ? null : Number(e.target.value) })
                  }
                />
                <span className="form-hint">{t('自动同步间隔，建议 >= 300 秒')}</span>
              </div>
              <div className="settings-actions" style={{ display: 'flex', gap: 12 }}>
                <button className="btn btn-primary" onClick={() => void savePriceSync()} disabled={priceSyncSaving}>
                  {priceSyncSaving ? t('保存中...') : t('保存配置')}
                </button>
                <button className="btn btn-outline" onClick={() => void triggerPriceSync()} disabled={priceSyncTriggering}>
                  {priceSyncTriggering ? t('同步中...') : t('立即同步')}
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
      <section ref={ratiosSection} tabIndex={-1} aria-label={t('高级计费设置')} className="pd-ratios">
        <details ref={ratiosDetails} onToggle={(e) => {
          const open = e.currentTarget.open;
          if (open) setLoadRatiosPanel(true);
        }}>
          <summary>{t('高级计费设置')} · {t('批量调整倍率')}</summary>
          {(loadRatiosPanel || ratiosOpen) && <RatioPanel />}
        </details>
      </section>
    </div>
  );
}

export default function Products(): JSX.Element {
  const { t } = useTranslation();

  return (
    <div>
      <PageHeader
        title={t('套餐与兑换码')}
        subtitle={t(
          '管理套餐和一次性兑换码。核销兑换码后，额度直接进入用户钱包。'
        )}
      />

      <TabPageShell<ProductTab>
        ariaLabel={t('套餐与兑换码')}
        tabsClassName="pd-tabs"
        defaultKey="plans"
        items={[
          { key: 'plans', label: t('套餐管理') },
          { key: 'redemptions', label: t('兑换码') },
          { key: 'billing', label: t('计费设置') },
        ]}
        panels={{
          plans: <Plans embedded />,
          redemptions: <Redemptions embedded />,
          billing: <BillingSettings />,
        }}
      />
    </div>
  );
}
