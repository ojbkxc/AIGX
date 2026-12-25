// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  PLUGIN_RAIL_KEYS,
  PLUGIN_RAIL_LABEL,
  PLUGIN_RAIL_HINT,
  PLUGIN_SORT_KEYS,
  PLUGIN_SORT_LABEL,
  PLUGIN_ECOSYSTEM_LABEL,
  PLUGIN_INSTALL_STATUS_LABEL,
  PLUGIN_TIER_LABEL,
  PLUGIN_VIEW_MODES,
} from './docs';

/**
 * A2A v3.7.4 插件页 1:1 对照守卫（/plugins）。
 * 对照清单：docs/a2a-plugins-parity.md；参照：ui-islands plugins-rail / plugins-toolbar /
 * plugins-filter-bar / plugins-scheduled-pane。
 * 守卫目标：A2A 每个可见区块在 AIGX 都有落点；缺后端数据时显示「—」+原因，不造假 0。
 */
const repo = process.cwd().replace(/\\/g, '/').replace(/\/frontend$/, '');
const read = (p: string) => readFileSync(`${repo}/${p}`, 'utf8');
const dir = 'frontend/src/pages/plugins/';
const page = read(dir + 'PluginsPage.tsx');
const toolbar = read(dir + 'PluginsToolbar.tsx');
const rail = read(dir + 'PluginsRail.tsx');
const filter = read(dir + 'PluginsFilterBar.tsx');
const scheduled = read(dir + 'panes/ScheduledPane.tsx');
const collectors = read(dir + 'panes/CollectorsPane.tsx');
const cards = read(dir + 'PluginsCards.tsx');

describe('plugins page 1:1 with A2A', () => {
  it('keeps the six A2A rails in order', () => {
    expect([...PLUGIN_RAIL_KEYS]).toEqual(['installed', 'updatable', 'error', 'providers', 'scheduled', 'collectors']);
    for (const key of PLUGIN_RAIL_KEYS) {
      expect(PLUGIN_RAIL_LABEL[key], key).toBeTruthy();
      expect(PLUGIN_RAIL_HINT[key], key).toBeTruthy();
    }
    expect(rail).toContain('PluginRailMobile');
    // 启动异常 rail 仅在有真实计数时出现
    expect(rail).toMatch(/key === 'error'\) return \(countOf\(key\) \?\? 0\) > 0/);
  });

  it('keeps every A2A toolbar control', () => {
    for (const marker of ['插件源', '批量检查更新', '刷新', '搜索插件', '插件排序', '显示方式', '卡片视图', '列表视图', '批量管理']) {
      expect(toolbar, marker).toContain(marker);
    }
    expect([...PLUGIN_SORT_KEYS]).toEqual(['updated', 'default', 'installed-first', 'downloads', 'stars', 'name']);
    expect([...PLUGIN_VIEW_MODES]).toEqual(['cards', 'list']);
  });

  it('disables sort keys that the backend has no data for instead of faking order', () => {
    expect(toolbar).toMatch(/key === 'downloads' && !hasDownloads/);
    expect(toolbar).toMatch(/key === 'stars' && !hasStars/);
    expect(toolbar).toMatch(/key === 'updated' && !hasDistinctUpdated/);
  });

  it('keeps A2A filter bars (overview / providers)', () => {
    for (const marker of ['OverviewFilterBar', 'ProvidersFilterBar', '按类型筛选']) {
      expect(filter, marker).toContain(marker);
    }
    expect(Object.keys(PLUGIN_ECOSYSTEM_LABEL)).toEqual(['all', 'a2a', 'magpie', 'custom']);
    expect(Object.keys(PLUGIN_TIER_LABEL)).toEqual(['all', 'official', 'recommended', 'community']);
    expect(Object.keys(PLUGIN_INSTALL_STATUS_LABEL)).toEqual(['all', 'installed', 'missing', 'updatable', 'unknown']);
  });

  it('mounts scheduled and collectors panes', () => {
    expect(page).toContain('ScheduledPane');
    expect(page).toContain('CollectorsPane');
    expect(scheduled.length).toBeGreaterThan(1000);
    expect(collectors.length).toBeGreaterThan(1000);
  });

  it('renders missing data as an explicit dash, never a fake 0', () => {
    expect(cards).toContain("row.version ? `v${row.version}` : '—'");
    expect(scheduled).toContain("ms == null ? '—'");
    expect(collectors).toContain("ms == null ? '—'");
    // rail 计数 null 表示未知，不渲染 0
    expect(rail).toMatch(/count !== null && count > 0/);
  });

  it('has zh / en / zh-Hant translations for every static label', () => {
    const labels = [
      ...Object.values(PLUGIN_RAIL_LABEL),
      ...Object.values(PLUGIN_RAIL_HINT),
      ...Object.values(PLUGIN_SORT_LABEL),
      ...Object.values(PLUGIN_ECOSYSTEM_LABEL),
      ...Object.values(PLUGIN_INSTALL_STATUS_LABEL),
      ...Object.values(PLUGIN_TIER_LABEL),
    ];
    const brandNames = new Set(['Agent2API', 'Magpie']);
    for (const file of ['zh', 'en', 'zh-Hant']) {
      const dict = JSON.parse(read(`frontend/src/i18n/${file}.json`)) as Record<string, string>;
      for (const label of labels) {
        if (brandNames.has(label)) continue;
        expect(typeof dict[label], `${file}: ${label}`).toBe('string');
      }
    }
  });

  it('wires all Wave 1 A2A parity dialogs and helper views', () => {
    const dialogs = read(dir + 'PluginsDialogs.tsx');
    for (const symbol of [
      'PluginPackSettingsDialog',
      'PluginSettingsDialog',
      'UnifiedInstallDialog',
      'PluginDiagnosticsDialog',
      'PluginStartupDialog',
      'PluginNotesDialog',
      'PluginMissingDialog',
      'PluginBatchDialog',
    ]) {
      expect(dialogs, symbol).toContain(symbol);
    }
    expect(toolbar).toContain('PluginPageTools');
    expect(page).toContain('PluginMissingBanner');
    expect(page).toContain('buildTaskPluginRows');
    const packDialog = read(dir + 'PluginPackSettingsDialog.tsx');
    expect(packDialog).toContain('PermissionDiffView');
    expect(packDialog).toContain('PluginPackExtras');
  });
});
