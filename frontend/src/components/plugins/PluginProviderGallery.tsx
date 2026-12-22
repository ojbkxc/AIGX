import { useDeferredValue, useEffect, useMemo, useState } from 'react'
import FilterDisclosure from '../ui/FilterDisclosure'
import { useTranslation } from 'react-i18next'
import PluginIcon from './PluginIcon'
import { LayoutGrid, List, Search } from 'lucide-react'

export type PluginProviderGalleryEcosystem = 'all' | 'a2a' | 'magpie' | 'custom'
type Tier = 'all' | 'official' | 'recommended' | 'community'
type InstallFilter = 'all' | 'installed' | 'missing' | 'unknown' | 'updatable'

export interface PluginProviderGalleryRow {
  /** Stable, source-scoped catalog identity; never substitute a display name. */
  id: string
  /** Actual package identity. The source-scoped row id and display name are not icon keys. */
  entryId: string
  iconPackageId?: string
  providerIds?: readonly string[]
  family?: string
  name: string
  description?: string
  versions?: readonly string[]
  version?: string
  ecosystem: Exclude<PluginProviderGalleryEcosystem, 'all'>
  sourceName?: string
  searchTerms?: readonly string[]
  /** Set only from validated source evidence, never from a display label or tier. */
  trust?: 'verified' | 'unverified'
  tier?: Exclude<Tier, 'all'>
  /** Unknown is not equivalent to missing. */
  installed?: boolean
  updatable?: boolean
  /** Real catalog metrics when provided (Magpie feed). */
  downloads?: number
  stars?: number
}

type TierCounts = Partial<Record<Exclude<Tier, 'all'>, number>>

interface Props {
  categoryLabel?: string
  rows: readonly PluginProviderGalleryRow[]
  ecosystem?: PluginProviderGalleryEcosystem
  initialEcosystem?: PluginProviderGalleryEcosystem
  onEcosystemChange?: (ecosystem: PluginProviderGalleryEcosystem) => void
  hasMagpieCapability?: boolean
  hasCustomSources?: boolean
  onManageCustomSources?: () => void
  onSelect?: (row: PluginProviderGalleryRow) => void
  searchSeed?: string
  /** Authoritative per-ecosystem counts from backend catalogs (e.g. Magpie counts). */
  ecosystemCounts?: Partial<Record<PluginProviderGalleryEcosystem, number>>
  /** Authoritative tier counts per ecosystem scope (e.g. Magpie counts). */
  tierCountsByScope?: Partial<Record<PluginProviderGalleryEcosystem, TierCounts>>
}

const segmentClass = 'plugin-segment rounded-md px-2.5 py-1.5 text-xs hover:bg-control aria-pressed:bg-control aria-pressed:font-semibold'

export function PluginProviderGallery({
  categoryLabel, rows, ecosystem, initialEcosystem = 'all', onEcosystemChange,
  hasMagpieCapability, hasCustomSources, onManageCustomSources, onSelect, searchSeed,
  ecosystemCounts, tierCountsByScope,
}: Props) {
  const { t } = useTranslation()
  const [mobile] = useState(() => !!window.matchMedia?.('(max-width: 767px)').matches)
  const [localEcosystem, setEcosystem] = useState(initialEcosystem)
  const active = ecosystem ?? localEcosystem
  const [tier, setTier] = useState<Tier>('all')
  useEffect(() => setTier('all'), [active])
  const [trusted, setTrusted] = useState(false)
  const [install, setInstall] = useState<InstallFilter>('all')
  // A broken deep link can suggest a search, but never owns the user's input.
  // Removing the link via history removes its suggestion, not manual input.
  const [manualSearch, setSearch] = useState<string | null>(null)
  const search = manualSearch ?? searchSeed ?? ''
  const [view, setView] = useState<'cards' | 'rows'>(() => {
    try { return localStorage.getItem('plugin-gallery:view') === 'rows' ? 'rows' : 'cards' } catch { return 'cards' }
  })
  function changeView(next: 'cards' | 'rows') {
    setView(next)
    try { localStorage.setItem('plugin-gallery:view', next) } catch { /* Keep the session preference. */ }
  }
  const [order, setOrder] = useState('catalog')
  const searchLabel = categoryLabel ? t('搜索插件或版本') : t('pluginGallery.search', '搜索提供商插件')
  const [pageSize, setPageSize] = useState(48)
  useEffect(() => setPageSize(48), [active, tier, trusted, install, search])
  const query = useDeferredValue(search.trim().normalize('NFKC').toLowerCase())

  const magpieVisible = hasMagpieCapability ?? rows.some(row => row.ecosystem === 'magpie')
  const customVisible = hasCustomSources ?? rows.some(row => row.ecosystem === 'custom')
  const ecosystems: Array<[PluginProviderGalleryEcosystem, string]> = [
    ['all', t('pluginGallery.allSources', '全部来源')],
    ['a2a', 'Agent2API'],
  ]
  if (magpieVisible) ecosystems.push(['magpie', 'Magpie'])
  if (customVisible) ecosystems.push(['custom', t('pluginGallery.custom', '自定义源')])

  const sourceLabel = (row: PluginProviderGalleryRow) =>
    row.sourceName || (row.ecosystem === 'a2a' ? 'Agent2API' : row.ecosystem === 'magpie' ? 'Magpie' : t('pluginGallery.custom', '自定义源'))

  // Search text never changes source or tier totals.
  const { scoped, sourceCounts, tierCounts } = useMemo(() => {
    const sourceCounts = { all: rows.length, a2a: 0, magpie: 0, custom: 0 }
    const tierCounts = { all: 0, official: 0, community: 0, recommended: 0 }
    const scoped = rows.filter(row => {
      sourceCounts[row.ecosystem]++
      if (active !== 'all' && row.ecosystem !== active) return false
      tierCounts.all++
      if (row.tier) tierCounts[row.tier]++
      return true
    })
    for (const key of ['a2a', 'magpie', 'custom'] as const) {
      const override = ecosystemCounts?.[key]
      if (typeof override === 'number' && Number.isFinite(override) && override >= 0) sourceCounts[key] = override
    }
    sourceCounts.all = sourceCounts.a2a + sourceCounts.magpie + sourceCounts.custom
    return { scoped, sourceCounts, tierCounts }
  }, [active, rows, ecosystemCounts])
  const displayTierCounts = useMemo(() => {
    const override = tierCountsByScope?.[active]
    if (!override) return tierCounts
    return {
      all: tierCounts.all,
      official: override.official ?? tierCounts.official,
      recommended: override.recommended ?? tierCounts.recommended,
      community: override.community ?? tierCounts.community,
    }
  }, [active, tierCounts, tierCountsByScope])
  const canSortDownloads = useMemo(() => scoped.some(row => typeof row.downloads === 'number'), [scoped])
  const canSortStars = useMemo(() => scoped.some(row => typeof row.stars === 'number'), [scoped])
  const anyMissing = scoped.some(row => row.installed === false)
  const anyUnknown = scoped.some(row => row.installed === undefined)
  // Update state needs backend update-check data. Only offer the filter when at
  // least one row in the current scope carries real `updatable` evidence;
  // otherwise the option would always be empty and mislead.
  const anyUpdatable = scoped.some(row => row.installed === true && row.updatable === true)
  const effectiveInstall = (install === 'missing' && !anyMissing)
    || (install === 'unknown' && !anyUnknown)
    || (install === 'updatable' && !anyUpdatable) ? 'all' : install
  useEffect(() => { if (effectiveInstall !== install) setInstall(effectiveInstall) }, [effectiveInstall, install])
  const eligibleForTrust = (row: PluginProviderGalleryRow) =>
    row.ecosystem !== 'custom' && row.trust === 'verified' &&
    (row.tier === 'official' || (row.ecosystem === 'magpie' && row.tier === 'recommended'))
  const visible = scoped.filter(row => {
    if ((active === 'a2a' || active === 'magpie') && tier !== 'all' && row.tier !== tier) return false
    if (active === 'all' && trusted && !eligibleForTrust(row)) return false
    if (effectiveInstall === 'installed' && row.installed !== true) return false
    if (effectiveInstall === 'missing' && row.installed !== false) return false
    if (effectiveInstall === 'unknown' && row.installed !== undefined) return false
    if (effectiveInstall === 'updatable' && (row.installed !== true || row.updatable !== true)) return false
    return !query || [row.name, row.description, row.version, sourceLabel(row), ...(row.searchTerms ?? [])].some(
      value => value?.normalize('NFKC').toLowerCase().includes(query),
    )
  })

  if (order === 'name') visible.sort((a, b) => a.name.localeCompare(b.name))
  if (order === 'installed') visible.sort((a, b) => Number(b.installed === true) - Number(a.installed === true))
  if (order === 'downloads') visible.sort((a, b) => (b.downloads ?? -1) - (a.downloads ?? -1))
  if (order === 'stars') visible.sort((a, b) => (b.stars ?? -1) - (a.stars ?? -1))

  function changeScope(next: PluginProviderGalleryEcosystem) {
    setEcosystem(next)
    setTier('all')
    onEcosystemChange?.(next)
  }

  const tiers: Array<[Tier, string]> = [['all', t('pluginGallery.all', '全部')]]
  if (active === 'a2a') {
    tiers.push(['official', t('pluginGallery.official', '官方')], ['community', t('pluginGallery.a2aCommunity', 'Agent2API 社区')])
  } else if (active === 'magpie') {
    tiers.push(['official', t('pluginGallery.magpieOfficial', 'Magpie 官方')], ['recommended', t('pluginGallery.magpieRecommended', 'Magpie 推荐')], ['community', t('pluginGallery.magpieCommunity', 'Magpie 社区')])
  }

  const advanced = (
    <>
      {(active === 'a2a' || active === 'magpie') && (active !== 'magpie' || magpieVisible) && (
        <div role="group" aria-label={active === 'a2a' ? t('pluginGallery.a2aTiers', 'Agent2API 来源分级') : t('pluginGallery.magpieTiers', 'Magpie 来源分级')} className="flex flex-wrap rounded-lg border border-hairline p-0.5">
          {tiers.map(([value, label]) => (
            <button type="button" key={value} aria-pressed={tier === value} onClick={() => setTier(value)} className={segmentClass}>
              {label}<span aria-hidden="true" className="ml-1 tabular-nums text-glass-muted">{displayTierCounts[value]}</span>
            </button>
          ))}
        </div>
      )}
      {active === 'all' && (
        <button type="button" aria-pressed={trusted} onClick={() => setTrusted(!trusted)} className={`${segmentClass} border border-hairline`}>
          {t('pluginGallery.trusted', '仅官方与推荐')}
        </button>
      )}
      {active === 'custom' && customVisible && onManageCustomSources && (
        <button type="button" onClick={onManageCustomSources} className={`${segmentClass} border border-hairline`}>
          {t('pluginGallery.manageCustom', '管理自定义源')}
        </button>
      )}
      <select aria-label={t('pluginGallery.installStatus', '安装状态')} value={effectiveInstall} onChange={event => setInstall(event.target.value as InstallFilter)}
        className="ml-auto rounded-lg border border-hairline bg-canvas px-2 py-1.5 text-xs">
        <option value="all">{t('pluginGallery.allStatuses', '全部状态')}</option>
        <option value="installed">{t('pluginGallery.installed', '已安装')}</option>
        {anyMissing && <option value="missing">{t('pluginGallery.missing', '未安装')}</option>}
        {anyUnknown && <option value="unknown">{t('pluginGallery.unknownInstall', '安装状态未确认')}</option>}
        {anyUpdatable && <option value="updatable">{t('pluginGallery.updatable', '可更新')}</option>}
      </select>
    </>
  )

  return (
    <section className="space-y-3" aria-label={categoryLabel ?? t('pluginGallery.title', '提供商插件')}>
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex min-w-0 flex-1 items-center gap-2 rounded-lg border border-hairline px-3 py-1.5">
          <Search size={16} aria-hidden="true" className="shrink-0 text-glass-muted" />
          <input type="search" value={search} onChange={event => setSearch(event.target.value)}
            className="w-full min-w-0 bg-transparent text-sm"
            aria-label={searchLabel}
            placeholder={searchLabel} />
        </label>
        {(search || trusted || tier !== 'all' || effectiveInstall !== 'all' || active !== 'all') &&
          <button type="button" className={segmentClass} onClick={() => {
            setSearch(''); setTrusted(false); setInstall('all'); changeScope('all')
          }}>{t('重置画廊筛选')}</button>}
        <select className="form-input plugin-sort" aria-label={t('插件排序')} value={order}
          onChange={e => setOrder(e.target.value)}>
          <option value="catalog">{t('目录顺序')}</option>
          <option value="name">{t('名称升序')}</option>
          <option value="installed">{t('已安装优先')}</option>
          {canSortDownloads && <option value="downloads">{t('下载量降序')}</option>}
          {canSortStars && <option value="stars">{t('Star 数降序')}</option>}
        </select>
        <div role="group" aria-label={t('pluginGallery.view', '显示方式')} className="flex rounded-lg border border-hairline p-0.5">
          <button type="button" className={segmentClass} aria-label={t('pluginGallery.cards', '卡片视图')} aria-pressed={view === 'cards'} onClick={() => changeView('cards')}><LayoutGrid size={16} aria-hidden="true" /></button>
          <button type="button" className={segmentClass} aria-label={t('pluginGallery.rows', '列表视图')} aria-pressed={view === 'rows'} onClick={() => changeView('rows')}><List size={16} aria-hidden="true" /></button>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2 border-b border-hairline pb-3">
        <div role="group" aria-label={t('pluginCenter.catalog.ecosystemLabel', '按生态来源筛选')} className="flex flex-wrap rounded-lg border border-hairline p-0.5">
          {ecosystems.map(([value, label]) => (
            <button type="button" key={value} aria-pressed={active === value} onClick={() => changeScope(value)} className={segmentClass}>
              {label}<span aria-hidden="true" className="ml-1 tabular-nums text-glass-muted">{sourceCounts[value]}</span>
            </button>
          ))}
        </div>
        {mobile ? (
          <FilterDisclosure
            panelClassName="flex flex-wrap items-center gap-2"
            activeCount={Number(effectiveInstall !== 'all') + Number(active === 'all' ? trusted : tier !== 'all')}
            onResetAdvanced={() => { setTier('all'); setTrusted(false); setInstall('all') }}
          >
            {advanced}
          </FilterDisclosure>
        ) : advanced}
      </div>
      {visible.length === 0 ? (
        <p role="status" className="rounded-lg border border-dashed border-hairline p-5 text-center text-sm text-glass-muted">
          {active === 'magpie' && !magpieVisible ? t('pluginGallery.magpieUnavailable', 'Magpie 目录当前不可用') : categoryLabel ? t('没有符合条件的插件。') : t('pluginGallery.empty', '没有符合条件的提供商插件')}
        </p>
      ) : (
        <ul className={view === 'cards' ? 'plugin-card-grid' : 'plugin-row-grid'}>
          {visible.slice(0, pageSize).map(row => {
            const title = <span className="break-words text-sm font-medium">{row.name}</span>
            return (
              <li key={row.id} className="flex min-w-0 items-start gap-3 rounded-xl border border-hairline bg-card p-3">
                <PluginIcon pluginId={row.iconPackageId ?? row.entryId} providerIds={row.providerIds} label={row.name} family={row.family} size={view === 'cards' ? 32 : 24} />
                <div className="min-w-0 flex-1">
                  {onSelect ? <button type="button" onClick={() => onSelect(row)} className="max-w-full text-left hover:underline">{title}</button> : title}
                  {row.description && <p className="mt-0.5 break-words text-xs text-glass-muted">{row.description}</p>}
                  <p className="mt-1 flex flex-wrap items-center gap-x-2 text-xs text-glass-muted">
                    <span className="break-all">{sourceLabel(row)}</span>
                    {row.version && <span>{row.version}</span>}
                    {!row.version && !!row.versions?.length && <span>{t('可用版本')} · {row.versions.length}</span>}
                    <span>{row.installed === true ? t('pluginGallery.installed', '已安装')
                      : row.installed === false ? t('pluginGallery.missing', '未安装')
                        : t('pluginGallery.unknownInstall', '安装状态未确认')}</span>
                    {row.installed === true && row.updatable === true && <span>{t('pluginGallery.updatable', '可更新')}</span>}
                  </p>
                </div>
              </li>
            )
          })}
        </ul>
      )}
      {visible.length > pageSize && <button type="button" className="rounded-lg border border-hairline px-3 py-2 text-sm"
        onClick={() => setPageSize(size => size + 48)}>{t('加载更多')}</button>}
    </section>
  )
}
