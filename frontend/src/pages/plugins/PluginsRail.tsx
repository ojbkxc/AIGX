/**
 * 六类 rail（照 A2A plugins-rail.tsx 的「管理 / 插件类型」两组结构）。
 *
 * - 分组：管理 = 已安装 / 可更新 / 启动异常；插件类型 = 提供商 / 定时任务 / 用量采集。
 * - 计数口径照 A2A：`已安装` 与 `可更新` 计数恒显示（0 也显示）；`error` 仅 >0 出现；
 *   `可更新` 0 时显示灰色 0，>0 用 warning 徽章；`scheduled` / `collectors` 有可更新项时点 warning 灯。
 * - `null` 计数表示「未提供」（例如定时任务 pane 尚未加载），渲染为「—」，不冒充 0。
 * - 桌面走左侧竖列（PluginRail）；移动端保留同样的两个分组（PluginRailMobile）。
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

const MANAGED_RAIL: PluginRailKey[] = ['installed', 'updatable', 'error'];
const TYPED_RAIL: PluginRailKey[] = ['providers', 'scheduled', 'collectors'];

export type RailCountOf = (key: PluginRailKey) => number | null;

/** 定时任务 / 采集的「子可更新数」：用于 rail 上的 warning 点。 */
export type RailUpdatableOf = (key: PluginRailKey) => number | null;

function RailDot({ tone }: { tone: 'warning' | 'danger' | 'info' }) {
  return <span className={`plugins-rail-dot plugins-rail-dot--${tone}`} aria-hidden="true" />;
}

function CountText({ count }: { count: number | null }) {
  const { t } = useTranslation();
  if (count === null) return <span className="plugins-rail-count plugins-rail-count--unknown" aria-label={t('计数未提供')}>—</span>;
  if (count === 0) return <span className="plugins-rail-count plugins-rail-count--zero">0</span>;
  return <span className="plugins-rail-count">{count}</span>;
}

function RailItemContent({
  entry, active, count, updatable,
}: { entry: PluginRailKey; active: boolean; count: number | null; updatable: number | null }) {
  const { t } = useTranslation();
  const Icon = RAIL_ICON[entry];
  return (
    <>
      <Icon size={16} aria-hidden="true" className="plugins-rail-icon" />
      <span className="plugins-rail-label">{t(PLUGIN_RAIL_LABEL[entry])}</span>
      {entry === 'updatable' ? (
        count !== null && count > 0
          ? <Badge tone="warning">{count}</Badge>
          : <CountText count={count} />
      ) : entry === 'error' ? (
        count !== null && count > 0 ? <Badge tone="danger">{count}</Badge> : null
      ) : entry === 'installed' || entry === 'providers' ? (
        <CountText count={count} />
      ) : (
        count !== null && count > 0 && <Badge tone="neutral">{count}</Badge>
      )}
      {(entry === 'updatable' && active && count !== null && count > 0)
        || ((entry === 'scheduled' || entry === 'collectors') && updatable !== null && updatable > 0)
        ? <RailDot tone="warning" />
        : null}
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

function RailGroup({ title, entries, rail, countOf, updatableOf, onChange }: {
  title: string;
  entries: PluginRailKey[];
  rail: PluginRailKey;
  countOf: RailCountOf;
  updatableOf?: RailUpdatableOf;
  onChange: (key: PluginRailKey) => void;
}) {
  const shown = visibleEntries(entries, countOf);
  if (shown.length === 0) return null;
  return (
    <div className="plugins-rail-group">
      <div className="plugins-rail-heading">{title}</div>
      {shown.map((key) => (
        <button
          key={key}
          type="button"
          className="plugins-rail-item"
          aria-current={key === rail ? 'page' : undefined}
          onClick={() => onChange(key)}
        >
          <RailItemContent
            entry={key}
            active={key === rail}
            count={countOf(key)}
            updatable={updatableOf ? updatableOf(key) : null}
          />
        </button>
      ))}
    </div>
  );
}

export function PluginRail({
  entries, rail, countOf, updatableOf, onChange,
}: {
  entries: PluginRailKey[];
  rail: PluginRailKey;
  countOf: RailCountOf;
  updatableOf?: RailUpdatableOf;
  onChange: (key: PluginRailKey) => void;
}) {
  const { t } = useTranslation();
  const managed = entries.filter((key) => MANAGED_RAIL.includes(key));
  const typed = entries.filter((key) => TYPED_RAIL.includes(key));
  return (
    <nav className="plugins-rail" aria-label={t('插件分类')}>
      <RailGroup
        title={t('管理')}
        entries={managed}
        rail={rail}
        countOf={countOf}
        updatableOf={updatableOf}
        onChange={onChange}
      />
      <RailGroup
        title={t('插件类型')}
        entries={typed}
        rail={rail}
        countOf={countOf}
        updatableOf={updatableOf}
        onChange={onChange}
      />
    </nav>
  );
}

export function PluginRailMobile({
  entries, rail, countOf, updatableOf, onChange,
}: {
  entries: PluginRailKey[];
  rail: PluginRailKey;
  countOf: RailCountOf;
  updatableOf?: RailUpdatableOf;
  onChange: (key: PluginRailKey) => void;
}) {
  const { t } = useTranslation();
  const shown = visibleEntries(entries, countOf);
  return (
    <nav className="plugins-rail-mobile" aria-label={t('插件分类')}>
      {[MANAGED_RAIL, TYPED_RAIL].map((group) => (
        <div className="plugins-rail-mobile-group" role="group"
          key={group[0]} aria-label={group === MANAGED_RAIL ? t('管理') : t('插件类型')}>
          {shown.filter((key) => group.includes(key)).map((key) => (
            <button
              key={key}
              type="button"
              className="plugins-rail-mobile-item"
              data-group={group === MANAGED_RAIL ? 'managed' : 'typed'}
              aria-current={key === rail ? 'page' : undefined}
              onClick={() => onChange(key)}
            >
              <RailItemContent
                entry={key}
                active={key === rail}
                count={countOf(key)}
                updatable={updatableOf ? updatableOf(key) : null}
              />
            </button>
          ))}
        </div>
      ))}
    </nav>
  );
}
