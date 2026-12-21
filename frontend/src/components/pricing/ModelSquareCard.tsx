import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { CheckCircle2, HelpCircle } from 'lucide-react';
import type { BillingMode, PriceType } from '../../lib/model-square';
import './ModelSquareCard.css';

// Only use an explicit vendor ID and images shipped with AIGX. An alias does not identify a vendor.
const vendorIcons = new Set([
  'anthropic', 'chatglm', 'deepseek', 'glm', 'glm-cn', 'huggingface', 'minimax',
  'minimax-cn', 'modelscope', 'nvidia', 'openai', 'openrouter', 'sensenova',
  'siliconflow', 'volcengine-ark',
]);

function VendorMark({ vendor, model }: { vendor?: string | null; model: string }) {
  const id = vendor?.trim().toLowerCase() ?? '';
  const [failed, setFailed] = useState('');
  return (
    <span className="mpg-card-mark" aria-hidden="true">
      {vendorIcons.has(id) && id !== failed
        ? <img src={`/providers/${id}.png`} alt="" width="28" height="28"
            loading="lazy" decoding="async" onError={() => setFailed(id)} />
        : Array.from(vendor?.trim() || model)[0]?.toUpperCase()}
    </span>
  );
}

export interface ModelSquareCardProps {
  modelName: string;
  onDetails: () => void;
  vendor?: string | null;
  mode: BillingMode;
  kind: PriceType | 'unpriced';
  volumeUnit: string;
  countUnit: string;
  // Price cells and permissions are shared with the table in ModelPricePage.
  volumePrice: ReactNode;
  countPrice: ReactNode;
  badges: ReactNode;
  headerExtra: ReactNode;
  meta?: ReactNode;
  endpoints?: ReactNode;
  perf: ReactNode;
  compare: ReactNode;
  footer: ReactNode;
  selected: boolean;
  className?: string;
  children?: ReactNode;
}

export default function ModelSquareCard({
  modelName, onDetails, vendor, mode, kind, volumeUnit, countUnit,
  volumePrice, countPrice, badges, headerExtra, meta, endpoints,
  perf, compare, footer, selected, className = '', children,
}: ModelSquareCardProps): JSX.Element {
  const { t } = useTranslation();
  const volume = volumePrice && (
    <div className="mpg-card-price-block" data-reference={mode === 'count'}>
      <span className="mpg-card-price-title">
        {mode === 'count' ? t('按量套餐参考') : t('按量价')} · {volumeUnit}
      </span>
      {volumePrice}
    </div>
  );
  const perCall = countPrice && (
    <div className="mpg-card-price-block mpg-card-count" data-reference={mode === 'token' && kind === 'token'}>
      <span className="mpg-card-price-title">
        {mode === 'token' && kind === 'token' ? t('按次套餐参考') : t('按次价')} · {countUnit}
      </span>
      {countPrice}
    </div>
  );
  return (
    <article
      className={`mpg-card mpg-market-card${selected ? ' is-selected' : ''}${className ? ` ${className}` : ''}`}
      data-model={modelName}
      data-kind={kind}
      data-picked={selected ? 'true' : undefined}
    >
      <div className="mpg-card-info">
        <header className="mpg-card-head">
          <VendorMark model={modelName} vendor={vendor} />
          <div className="mpg-card-identity">
            <button type="button" className="mpg-card-name" title={modelName}
              onClick={onDetails} aria-haspopup="dialog">{modelName}</button>
            <div className="mpg-card-sub">
              {vendor && <span className="mpg-card-vendor" title={t('模型厂商')}>{vendor}</span>}
              {badges}
            </div>
          </div>
          {headerExtra}
        </header>
        {meta && <div className="mpg-card-meta mpg-market-tags">{meta}</div>}
      </div>
      <div className="mpg-card-prices">
        {kind === 'free' ? (
          <span className="mpg-card-notice"><CheckCircle2 size={16} aria-hidden="true" />{t('调用此模型不扣费')}</span>
        ) : kind === 'unpriced' ? (
          <span className="mpg-card-notice"><HelpCircle size={16} aria-hidden="true" />{t('该模型尚未配置价格')}</span>
        ) : mode === 'count' ? <>{perCall}{volume}</> : <>{volume}{perCall}</>}
      </div>
      <div className="mpg-card-bottom">
        {endpoints && <div className="mpg-card-endpoints">{endpoints}</div>}
        <div className="mpg-card-perf">{perf}</div>
        <footer className="mpg-card-foot mpg-market-actions">
          {compare}
          {footer}
        </footer>
        {children}
      </div>
    </article>
  );
}
