/**
 * 筛选条（对齐 A2A plugins-filter-bar.tsx）：
 * - 概览（installed / updatable rail）：全部 / 提供商 / 定时任务 / 用量采集（真实合并计数）。
 * - 提供商（providers rail）：生态（全部/Agent2API/Magpie/自定义源）→ 动态分级（a2a 隐藏推荐，custom 显示管理自定义源）→ 仅官方与推荐 → 安装状态。
 */
import { useTranslation } from 'react-i18next';
import type { ReactNode } from 'react';
import { Button } from '../../components/ui';
import {
  PLUGIN_ECOSYSTEM_LABEL,
  PLUGIN_INSTALL_STATUS_LABEL,
  PLUGIN_TIER_LABEL,
} from './docs';
import type { PluginEcosystem, PluginTier } from './mappers';
import type { OverviewType, ProvidersFilter } from './PluginsPage';

const INSTALL_STATUS_OPTIONS = ['all', 'installed', 'missing', 'updatable', 'unknown'] as const;
type InstallStatus = (typeof INSTALL_STATUS_OPTIONS)[number];
const ECOSYSTEM_OPTIONS = ['all', 'a2a', 'magpie', 'custom'] as const;
const TIER_OPTIONS_ALL = ['all', 'official', 'recommended', 'community'] as const;
const TIER_OPTIONS_A2A = ['all', 'official', 'community'] as const;

const seg = 'plugins-seg';

function SegButton({ pressed, onClick, children }: { pressed: boolean; onClick: () => void; children: ReactNode }): JSX.Element {
  return (
    <button type="button" aria-pressed={pressed} onClick={onClick} className={seg}>
      {children}
    </button>
  );
}

/** 概览（installed / updatable rail）的类型分段。 */
export function OverviewFilterBar({
  value, onChange, counts,
}: { value: OverviewType; onChange: (v: OverviewType) => void; counts: { all: number; provider: number; scheduled: number; collector: number } }) {
  const { t } = useTranslation();
  const items: Array<[OverviewType, string, number]> = [
    ['all', t('全部'), counts.all],
    ['provider', t('提供商'), counts.provider],
    ['scheduled', t('定时任务'), counts.scheduled],
    ['collector', t('用量采集'), counts.collector],
  ];
  return (
    <div role="group" aria-label={t('按类型筛选')} className="plugins-seg-group">
      {items.map(([key, label, count]) => (
        <SegButton key={key} pressed={value === key} onClick={() => onChange(key)}>
          {label}
          <span aria-hidden="true" className="plugins-seg-count">{count}</span>
        </SegButton>
      ))}
    </div>
  );
}

/** 提供商（providers rail）的多维筛选。 */
export function ProvidersFilterBar({
  filter, onChange, ecoCounts, tierCounts, hasMagpie, onManageSources,
}: {
  filter: ProvidersFilter;
  onChange: (next: ProvidersFilter) => void;
  ecoCounts: Record<PluginEcosystem | 'all', number>;
  tierCounts: Record<PluginTier | 'all', number>;
  hasMagpie: boolean;
  onManageSources?: () => void;
}) {
  const { t } = useTranslation();
  const tiersVisible = filter.ecosystem === 'a2a' || filter.ecosystem === 'magpie';
  const tierOptions = filter.ecosystem === 'a2a' ? TIER_OPTIONS_A2A : TIER_OPTIONS_ALL;
  return (
    <div className="plugins-filter-bar">
      <div role="group" aria-label={t('按生态来源筛选')} className="plugins-seg-group">
        {ECOSYSTEM_OPTIONS.map((eco) => (
          <SegButton
            key={eco}
            pressed={filter.ecosystem === eco}
            onClick={() => onChange({
              ...filter,
              ecosystem: eco,
              tier: 'all',
              officialOnly: eco === 'custom' ? false : filter.officialOnly,
            })}
          >
            {t(PLUGIN_ECOSYSTEM_LABEL[eco])}
            <span aria-hidden="true" className="plugins-seg-count">{ecoCounts[eco]}</span>
          </SegButton>
        ))}
      </div>

      {tiersVisible && (
        <div role="group" aria-label={t('按来源分级筛选')} className="plugins-seg-group">
          {tierOptions.map((tier) => (
            <SegButton
              key={tier}
              pressed={filter.tier === tier}
              onClick={() => onChange({ ...filter, tier })}
            >
              {t(PLUGIN_TIER_LABEL[tier])}
              <span aria-hidden="true" className="plugins-seg-count">{tierCounts[tier]}</span>
            </SegButton>
          ))}
        </div>
      )}

      {filter.ecosystem === 'custom' && onManageSources && (
        <Button size="xs" variant="outline" onClick={onManageSources}>
          {t('管理自定义源')}
        </Button>
      )}

      <div className="plugins-filter-aside">
        {filter.ecosystem !== 'custom' && (
          <SegButton
            pressed={filter.officialOnly}
            onClick={() => onChange({ ...filter, officialOnly: !filter.officialOnly })}
          >
            {t('仅官方与推荐')}
          </SegButton>
        )}
        <label className="plugins-install-filter">
          <span className="plugins-install-filter-label">{t('安装状态')}</span>
          <select
            aria-label={t('安装状态')}
            value={filter.installed}
            onChange={(event) => onChange({ ...filter, installed: event.target.value as InstallStatus })}
          >
            {INSTALL_STATUS_OPTIONS.map((status) => (
              <option key={status} value={status}>{t(PLUGIN_INSTALL_STATUS_LABEL[status])}</option>
            ))}
          </select>
        </label>
      </div>

      {!hasMagpie && filter.ecosystem === 'magpie' && (
        <p role="status" className="plugins-magpie-unavailable">{t('Magpie 目录当前不可用')}</p>
      )}
    </div>
  );
}

/** 采集 rail 的只读提示：AIGX 不显示远端 scope。 */
export function CollectorsScopeNotice() {
  const { t } = useTranslation();
  return (
    <p className="plugins-collector-notice" role="note">
      {t('仅展示本地 local_collector 采集器与运行状态，不提供远端客户端采集范围切换。')}
    </p>
  );
}
