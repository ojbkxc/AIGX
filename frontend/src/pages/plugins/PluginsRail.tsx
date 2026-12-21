/**
 * 六类 rail（照 A2A plugins-rail.tsx）。
 *
 * - 标题 + 计数（null 表示“未知/未提供”，不渲染 0）；`error` 仅计数 >0 时出现；
 *   `updatable` 用 warning 色；`scheduled` / `collectors` 的点表示“有内容/需关注”。
 * - 桌面走左侧竖列（PluginRail）；移动端走横向可滚动条（PluginRailMobile）。
 */
import { useTranslation } from 'react-i18next';
import {
  Activity,
  AlertTriangle,
  Boxes,
  CalendarClock,
  Package,
  RefreshCw,
  type LucideIcon,
} from 'lucide-react';
import { Badge } from '../../components/ui';
import { PLUGIN_RAIL_LABEL, type PluginRailKey } from './docs';

const RAIL_ICON: Record<PluginRailKey, LucideIcon> = {
  installed: Package,
  updatable: RefreshCw,
  error: AlertTriangle,
  providers: Boxes,
  scheduled: CalendarClock,
  collectors: Activity,
};

export type RailCountOf = (key: PluginRailKey) => number | null;

function RailDot({ tone }: { tone: 'warning' | 'danger' | 'info' }) {
  return <span className={`plugins-rail-dot plugins-rail-dot--${tone}`} aria-hidden="true" />;
}

function RailItemContent({ entry, active, count }: { entry: PluginRailKey; active: boolean; count: number | null }) {
  const { t } = useTranslation();
  const Icon = RAIL_ICON[entry];
  return (
    <>
      <Icon size={16} aria-hidden="true" className="plugins-rail-icon" />
      <span className="plugins-rail-label">{t(PLUGIN_RAIL_LABEL[entry])}</span>
      {count !== null && count > 0 && (
        <Badge tone={entry === 'error' ? 'danger' : entry === 'updatable' ? 'warning' : 'neutral'}>{count}</Badge>
      )}
      {entry === 'updatable' && active && count !== null && count > 0 && <RailDot tone="warning" />}
    </>
  );
}

/** 可见的 rail（过滤掉 error 计数为 0 或无计数的项）。 */
function visibleEntries(entries: PluginRailKey[], countOf: RailCountOf): PluginRailKey[] {
  return entries.filter((key) => {
    if (key === 'error') return (countOf(key) ?? 0) > 0;
    return true;
  });
}

export function PluginRail({
  entries, rail, countOf, onChange,
}: { entries: PluginRailKey[]; rail: PluginRailKey; countOf: RailCountOf; onChange: (key: PluginRailKey) => void }) {
  const { t } = useTranslation();
  return (
    <nav className="plugins-rail" aria-label={t('插件分类')}>
      {visibleEntries(entries, countOf).map((key) => (
        <button
          key={key}
          type="button"
          className="plugins-rail-item"
          aria-current={key === rail ? 'page' : undefined}
          onClick={() => onChange(key)}
        >
          <RailItemContent entry={key} active={key === rail} count={countOf(key)} />
        </button>
      ))}
    </nav>
  );
}

export function PluginRailMobile({
  entries, rail, countOf, onChange,
}: { entries: PluginRailKey[]; rail: PluginRailKey; countOf: RailCountOf; onChange: (key: PluginRailKey) => void }) {
  const { t } = useTranslation();
  return (
    <nav className="plugins-rail-mobile" aria-label={t('插件分类')}>
      {visibleEntries(entries, countOf).map((key) => (
        <button
          key={key}
          type="button"
          className="plugins-rail-mobile-item"
          aria-current={key === rail ? 'page' : undefined}
          onClick={() => onChange(key)}
        >
          <RailItemContent entry={key} active={key === rail} count={countOf(key)} />
        </button>
      ))}
    </nav>
  );
}
