import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { CheckCircle2, HelpCircle } from 'lucide-react';
import type { BillingMode, PriceType } from '../../lib/model-square';
import ModelIcon from './ModelIcon';
import './ModelSquareCard.css';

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
  perf?: ReactNode;
  compare: ReactNode;
  footer: ReactNode;
  selected: boolean;
  className?: string;
  children?: ReactNode;
}

export default function ModelSquareCard({
  modelName, onDetails, vendor, mode, kind, volumeUnit, countUnit,
  volumePrice, countPrice, badges, headerExtra, meta,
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
  const referenceCall = mode === 'token' && kind === 'token';
  const perCall = countPrice && (
    <div className="mpg-card-price-block mpg-card-count" data-reference={referenceCall}>
      <span className="mpg-card-price-title" title={countUnit}>
        {referenceCall ? t('按次套餐参考') : `${t('按次价')} · ${countUnit}`}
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
      <header className="mpg-card-head">
        <ModelIcon model={modelName} vendor={vendor} />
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
      <div className="mpg-card-body">
        <div className="mpg-card-prices">
          {kind === 'free' ? (
            <span className="mpg-card-notice"><CheckCircle2 size={16} aria-hidden="true" />{t('调用此模型不扣费')}</span>
          ) : kind === 'unpriced' ? (
            <span className="mpg-card-notice"><HelpCircle size={16} aria-hidden="true" />{t('该模型尚未配置价格')}</span>
          ) : mode === 'count' ? <>{perCall}{volume}</> : <>{volume}{perCall}</>}
        </div>
        {meta && <div className="mpg-card-meta mpg-market-tags">{meta}</div>}
        {perf && <div className="mpg-card-perf">{perf}</div>}
        <footer className="mpg-card-foot mpg-market-actions">
          {compare}
          {footer}
        </footer>
        {children}
      </div>
    </article>
  );
}
