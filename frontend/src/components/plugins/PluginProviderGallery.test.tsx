import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PluginProviderGallery, type PluginProviderGalleryRow } from './PluginProviderGallery'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallbackOrOptions?: unknown) => (
      typeof fallbackOrOptions === 'string' ? fallbackOrOptions : key
    ),
  }),
}))
afterEach(cleanup)

const rows: PluginProviderGalleryRow[] = [
  { id: 'a2a:official:a', entryId: 'a', name: 'Alpha', version: '1.0.0', ecosystem: 'a2a', tier: 'official', trust: 'verified', installed: true, updatable: true },
  { id: 'a2a:community:b', entryId: 'b', name: 'Beta', ecosystem: 'a2a', tier: 'community', trust: 'verified', installed: false },
  { id: 'magpie:recommended:a', entryId: 'a', name: 'Alpha', version: '2.0.0', ecosystem: 'magpie', tier: 'recommended', trust: 'verified' },
  { id: 'magpie:official:d', entryId: 'd', name: 'Delta', description: 'Ｆｉｘｔｕｒｅ', ecosystem: 'magpie', tier: 'official' },
  { id: 'custom:repo:a', entryId: 'a', name: 'Custom Alpha', ecosystem: 'custom', sourceName: 'Private Feed', tier: 'official', trust: 'verified' },
]

describe('PluginProviderGallery', () => {
  it('uses the exact package id, not display name or source key, in both gallery views', () => {
    const catalogRows: PluginProviderGalleryRow[] = [
      { id: 'source:private:gemini', entryId: 'agent2api-wasm-deepseek-web', name: 'Generic label', ecosystem: 'a2a' },
      { id: 'source:custom:deepseek', entryId: 'not-a-known-plugin', name: 'DeepSeek', ecosystem: 'custom' },
    ]
    render(<PluginProviderGallery rows={catalogRows} />)
    for (const view of ['卡片视图', '列表视图']) {
      fireEvent.click(screen.getByRole('button', { name: view }))
      const [known, unknown] = screen.getAllByRole('listitem')
      expect(known.querySelector('img')?.getAttribute('src')).toBe('/providers/deepseek.png')
      expect(unknown.querySelector('img')).toBeNull()
    }
    localStorage.removeItem('plugin-gallery:view')
  })

  it('shows one unified gallery in upstream ecosystem order and selects by stable identity', () => {
    const onSelect = vi.fn()
    render(<PluginProviderGallery rows={rows} onSelect={onSelect} />)
    const filter = screen.getByRole('group', { name: '按生态来源筛选' })
    expect(within(filter).getAllByRole('button').map(button => button.textContent)).toEqual([
      '全部来源5', 'Agent2API2', 'Magpie2', '自定义源1',
    ])
    expect(screen.getAllByRole('listitem')).toHaveLength(5)
    fireEvent.click(screen.getAllByRole('button', { name: 'Alpha' })[1])
    expect(onSelect).toHaveBeenCalledWith(rows[2])
    fireEvent.click(screen.getByRole('button', { name: '列表视图' }))
    expect(screen.getByRole('button', { name: '列表视图' }).getAttribute('aria-pressed')).toBe('true')
  })

  it('keeps search across scope switches, resets scoped tier and offers contextual management', () => {
    const onManageCustomSources = vi.fn()
    render(<PluginProviderGallery rows={rows} onManageCustomSources={onManageCustomSources} />)
    fireEvent.click(screen.getByRole('button', { name: 'Agent2API' }))
    fireEvent.click(screen.getByRole('button', { name: '官方' }))
    expect(screen.getAllByRole('listitem')).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: 'Magpie' }))
    expect(screen.getAllByRole('listitem')).toHaveLength(2)
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'fixture' } })
    expect(screen.getAllByRole('listitem')).toHaveLength(1)
    expect(screen.getByText('Delta')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '自定义源' }))
    expect(screen.getByRole('status').textContent).toContain('没有符合条件')
    expect(screen.getByRole('searchbox')).toHaveProperty('value', 'fixture')
    fireEvent.click(screen.getByRole('button', { name: '管理自定义源' }))
    expect(onManageCustomSources).toHaveBeenCalledOnce()
  })

  it('includes only explicitly verified official or recommended rows in trusted results', () => {
    render(<PluginProviderGallery rows={rows} />)
    fireEvent.click(screen.getByRole('button', { name: '仅官方与推荐' }))
    expect(screen.getAllByRole('listitem')).toHaveLength(2)
    expect(screen.queryByText('Beta')).toBeNull()
    expect(screen.queryByText('Delta')).toBeNull()
    expect(screen.queryByText('Custom Alpha')).toBeNull()
  })

  it('never infers install state from unknown records', () => {
    render(<PluginProviderGallery rows={rows} />)
    const status = screen.getByRole('combobox', { name: '安装状态' })
    fireEvent.change(status, { target: { value: 'missing' } })
    expect(screen.getAllByRole('listitem')).toHaveLength(1)
    expect(screen.getByText('Beta')).toBeTruthy()
    fireEvent.change(status, { target: { value: 'updatable' } })
    expect(screen.getAllByRole('listitem')).toHaveLength(1)
    expect(screen.getByText('1.0.0')).toBeTruthy()
  })

  it('keeps explicit unavailable bookmarks honest and allows parent-controlled switching', () => {
    const onEcosystemChange = vi.fn()
    const onlyA2a = rows.slice(0, 2)
    const { rerender } = render(<PluginProviderGallery rows={onlyA2a} ecosystem="magpie" onEcosystemChange={onEcosystemChange} />)
    expect(screen.queryByRole('button', { name: 'Magpie' })).toBeNull()
    expect(screen.queryByRole('button', { name: '自定义源' })).toBeNull()
    expect(screen.getByRole('status').textContent).toContain('Magpie 目录当前不可用')
    fireEvent.click(screen.getByRole('button', { name: 'Agent2API' }))
    expect(onEcosystemChange).toHaveBeenCalledWith('a2a')
    rerender(<PluginProviderGallery rows={onlyA2a} ecosystem="a2a" onEcosystemChange={onEcosystemChange} hasMagpieCapability hasCustomSources />)
    expect(screen.getByRole('button', { name: 'Magpie' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '自定义源' })).toBeTruthy()
  })

  it('does not offer the updatable filter when no row has real update evidence', () => {
    const withoutUpdates = rows.map(({ updatable: _updatable, ...row }) => row)
    render(<PluginProviderGallery rows={withoutUpdates} />)
    const status = screen.getByRole('combobox', { name: '安装状态' })
    expect(within(status).queryByRole('option', { name: '可更新' })).toBeNull()
    expect(within(status).getAllByRole('option').map(option => option.textContent)).toEqual(['全部状态', '已安装', '未安装', '安装状态未确认'])
  })

  it('offers the updatable filter and badge only when rows carry real update evidence', () => {
    render(<PluginProviderGallery rows={rows} />)
    const status = screen.getByRole('combobox', { name: '安装状态' })
    expect(within(status).getByRole('option', { name: '可更新' })).toBeTruthy()
    const items = screen.getAllByRole('listitem')
    expect(within(items[0]).getByText('可更新')).toBeTruthy()
    expect(within(items[1]).queryByText('可更新')).toBeNull()
    fireEvent.change(status, { target: { value: 'updatable' } })
    expect(screen.getAllByRole('listitem')).toHaveLength(1)
  })

  it('labels and filters unknown rows separately, and removes missing when the selected scope has no negative evidence', () => {
    render(<PluginProviderGallery rows={rows} />)
    const status = screen.getByRole('combobox', { name: '安装状态' })
    expect(within(screen.getByText('Beta').closest('li')!).getByText('未安装')).toBeTruthy()
    expect(within(screen.getByText('Delta').closest('li')!).getByText('安装状态未确认')).toBeTruthy()
    fireEvent.change(status, { target: { value: 'unknown' } })
    expect(screen.getAllByRole('listitem')).toHaveLength(3)
    expect(screen.queryByText('Beta')).toBeNull()
    fireEvent.change(status, { target: { value: 'missing' } })
    fireEvent.click(screen.getByRole('button', { name: 'Magpie' }))
    expect(within(status).queryByRole('option', { name: '未安装' })).toBeNull()
    expect(status).toHaveProperty('value', 'all')
    expect(screen.getAllByRole('listitem')).toHaveLength(2)
  })

  it('uses authoritative Magpie counts and sorts by real downloads or stars', () => {
    const magpieRows: PluginProviderGalleryRow[] = [
      { id: 'magpie:a', entryId: 'a', name: 'Low Downloads', ecosystem: 'magpie', tier: 'official', installed: false, downloads: 5, stars: 50 },
      { id: 'magpie:b', entryId: 'b', name: 'High Downloads', ecosystem: 'magpie', tier: 'recommended', installed: false, downloads: 90, stars: 1 },
    ]
    render(
      <PluginProviderGallery
        rows={[...rows.slice(0, 2), ...magpieRows]}
        ecosystem="magpie"
        ecosystemCounts={{ magpie: 658 }}
        tierCountsByScope={{ magpie: { official: 66, recommended: 12, community: 592 } }}
      />,
    )
    expect(within(screen.getByRole('group', { name: '按生态来源筛选' })).getByRole('button', { name: /^Magpie/ }).textContent).toContain('658')
    const tierGroup = screen.getByRole('group', { name: 'Magpie 来源分级' })
    expect(within(tierGroup).getAllByRole('button').map(button => button.textContent)).toEqual([
      '全部2', 'Magpie 官方66', 'Magpie 推荐12', 'Magpie 社区592',
    ])
    const sort = screen.getByRole('combobox', { name: '插件排序' })
    fireEvent.change(sort, { target: { value: 'downloads' } })
    expect(screen.getAllByRole('listitem')[0].textContent).toContain('High Downloads')
    fireEvent.change(sort, { target: { value: 'stars' } })
    expect(screen.getAllByRole('listitem')[0].textContent).toContain('Low Downloads')
    fireEvent.click(within(tierGroup).getByRole('button', { name: /Magpie 官方/ }))
    expect(screen.getAllByRole('listitem')).toHaveLength(1)
    expect(screen.getByText('Low Downloads')).toBeTruthy()
  })

})
