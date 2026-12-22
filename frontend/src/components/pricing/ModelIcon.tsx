import { useState } from 'react';
import { pricingIcon, vendorMark } from '../../lib/vendor-mark';

/** 卡片、列表与详情共用同一模型图标。未知模型和加载失败时保留首字母。 */
export default function ModelIcon({ model, vendor, compact = false }: {
  model: string;
  vendor?: string | null;
  compact?: boolean;
}) {
  const src = pricingIcon(model, vendor);
  const [failed, setFailed] = useState<string>();
  const showIcon = src && src !== failed;
  const mark = showIcon ? null : vendorMark(vendor, model);
  const size = compact ? 18 : 28;
  return (
    <span
      className={compact ? 'mpg-model-mark' : 'mpg-card-mark'}
      aria-hidden="true"
      title={vendor ? `${vendor} · ${model}` : model}
      style={mark ? { background: mark.bg, color: mark.fg } : undefined}
    >
      {showIcon
        ? <img src={src} alt="" width={size} height={size} loading="lazy" decoding="async"
            onError={() => setFailed(src)} />
        : mark?.letter}
    </span>
  );
}
