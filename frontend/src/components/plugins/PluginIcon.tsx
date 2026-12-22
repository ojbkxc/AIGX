import { useState } from 'react';
import { Clock, Database } from 'lucide-react';
import { pluginIconUrl } from '../../lib/pluginIcons';
import './PluginIcon.css';

interface PluginIconProps {
  pluginId: string;
  label?: string | null;
  providerIds?: readonly string[] | null;
  family?: string | null;
  size?: number;
  className?: string;
}

/** Decorative only: the adjacent label remains the accessible and searchable identity. */
export default function PluginIcon({ pluginId, label, family, providerIds, size = 28, className = '' }: PluginIconProps) {
  const src = pluginIconUrl(pluginId, providerIds);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const visibleSrc = src !== failedSrc ? src : null;
  const px = Number.isFinite(size) && size > 0 ? size : 28;
  const Glyph = family === 'scheduled_task' ? Clock : family === 'local_collector' ? Database : null;
  const initial = Array.from(label?.trim() || pluginId.trim())[0]?.toUpperCase() || '?';

  return (
    <span className={`aigx-plugin-icon ${className}`.trim()} aria-hidden="true"
      style={{ width: px, height: px, fontSize: Math.max(10, px * 0.5) }}>
      {visibleSrc ? (
        <img src={visibleSrc} alt="" width={px} height={px} loading="lazy" decoding="async"
          onError={() => setFailedSrc(visibleSrc)} />
      ) : Glyph ? <Glyph size="65%" /> : initial}
    </span>
  );
}
