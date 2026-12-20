import { describe, expect, it } from 'vitest'
import type { PluginInstall, PluginSource, VersionRecord } from '../../api/pluginCenter'
import { pluginGalleryRows } from './pluginGalleryRows'

const id = 'fixture-plugin'
const sha256 = 'a'.repeat(64)
const size = 100
const release = { version: '1.0.0', sha256, size }
const future = { version: '2.0.0', sha256: 'b'.repeat(64), size: 200 }
const source = (releases = [release]) => ({
  id: 'source-a', snapshot: { entries: [{ id, category: 'agent', releases }] },
}) as PluginSource
const version = (installed: boolean, patch: Partial<VersionRecord> = {}) => ({
  version: release.version, source_id: 'source-a', archive_sha256: sha256, archive_bytes: size, installed, ...patch,
}) as VersionRecord
const install = (record: VersionRecord, state: PluginInstall['state'] = 'approved'): PluginInstall => ({
  plugin_id: id, revision: 1, state, active_version: null, versions: { [record.version]: record },
})
const projected = (sources: PluginSource[], installs: PluginInstall[]) => pluginGalleryRows(sources, installs)[0].installed

describe('gallery install evidence', () => {
  it('projects explicit true and false only for exact source, version and archive matches', () => {
    expect(projected([source()], [install(version(false))])).toBe(false)
    expect(projected([source()], [install(version(true), 'disabled')])).toBe(true)
    for (const patch of [
      { source_id: 'source-b' }, { version: '2.0.0' }, { archive_sha256: 'c'.repeat(64) }, { archive_bytes: 101 },
    ]) {
      expect(projected([source()], [install(version(false, patch))])).toBeUndefined()
    }
  })

  it('keeps missing or tombstoned records unconfirmed and avoids overclaiming across releases', () => {
    expect(projected([source()], [])).toBeUndefined()
    expect(projected([source()], [{ ...install(version(false), 'uninstalled'), versions: {} }])).toBeUndefined()
    expect(projected([source([release, future])], [install(version(false))])).toBeUndefined()
    expect(projected([source([release, future])], [install(version(true), 'disabled')])).toBe(true)
    expect(projected([source([])], [install(version(false))])).toBeUndefined()
  })
})
