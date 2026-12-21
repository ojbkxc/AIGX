/**
 * 筛选条（照 A2A plugins-filter-bar.tsx 三套：概览 / 提供商 / 定时采集）。
 *
 * AIGX 能力裁剪：
 * - 概览（installed / updatable rail）：全部 / 提供商 / 定时任务 / 用量采集（后两者仅示意分布，真实列表在各自 pane）。
 * - 提供商（providers rail）：生态（全部/Agent2API/Magpie/自定义源）→ 分级（全部/官方/推荐/社区）→「仅官方与推荐」→ 安装状态。
 * - 定时 / 采集：**不出现远端 scope 切换**（AIGX 无 client-collectors），由各自 pane 处理。
 * 全部计数来自真实行集；生态/分级计数按当前行集聚合，不伪造。
 */
import { useTranslation } from 'react-i18next';
import type { ReactNode } from 'react';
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
const TIER_OPTIONS = ['all', 'official', 'recommended', 'community'] as const;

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
  filter, onChange, ecoCounts, tierCounts, hasMagpie,
}: {
  filter: ProvidersFilter;
  onChange: (next: ProvidersFilter) => void;
  ecoCounts: Record<PluginEcosystem | 'all', number>;
  tierCounts: Record<PluginTier | 'all', number>;
  hasMagpie: boolean;
}) {
  const { t } = useTranslation();
  const tiersVisible = filter.ecosystem !== 'custom';
  return (
    <div className="plugins-filter-bar">
      <div role="group" aria-label={t('按生态来源筛选')} className="plugins-seg-group">
        {ECOSYSTEM_OPTIONS.map((eco) => (
          <SegButton
            key={eco}
            pressed={filter.ecosystem === eco}
            onClick={() => onChange({ ...filter, ecosystem: eco, tier: eco === 'custom' ? 'all' : filter.tier })}
          >
            {t(PLUGIN_ECOSYSTEM_LABEL[eco])}
            <span aria-hidden="true" className="plugins-seg-count">{ecoCounts[eco]}</span>
          </SegButton>
        ))}
      </div>

      {tiersVisible && (
        <div role="group" aria-label={t('按来源分级筛选')} className="plugins-seg-group">
          {TIER_OPTIONS.map((tier) => (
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

      <div className="plugins-filter-aside">
        <SegButton
          pressed={filter.officialOnly}
          onClick={() => onChange({ ...filter, officialOnly: !filter.officialOnly })}
        >
          {t('仅官方与推荐')}
        </SegButton>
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
      {t('AIGX 没有本机/远端采集运行接口，因此这里不提供本地/远端采集范围切换，仅展示 local_collector 目录条目。')}
    </p>
  );
}
