import { useState } from 'react';
import { providerIconUrl, providerInitial } from '../../lib/providerIcons';

/**
 * provider 图标或首字母 mark —— 照 A2A 的 Logo / ProviderMark / GroupBandRow
 * 的 `.grp-logo`：图片加载失败时退回首字母徽章（不显示破图）。
 * 尺寸由调用方传入的 className 决定（卡片 30px / 头部 26px / 分组带 16px）。
 */
export default function ProviderIcon({ provider, label, className = '' }: {
  provider: string;
  label?: string | null;
  className?: string;
}) {
  const src = providerIconUrl(provider);
  const [failed, setFailed] = useState('');
  const markClass = `pa-provider-mark${className ? ` ${className}` : ''}`;
  if (src && failed !== src) {
    return (
      <span className={`${markClass} has-icon`} aria-hidden="true">
        <img src={src} alt="" loading="lazy" decoding="async" onError={() => setFailed(src)} />
      </span>
    );
  }
  return (
    <span className={`${markClass} is-initial`} aria-hidden="true">
      {providerInitial(label ?? provider)}
    </span>
  );
}
