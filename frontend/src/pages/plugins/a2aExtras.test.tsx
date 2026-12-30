import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { downloadBase64Zip, downloadInstalledPluginZip } from '../../api/pluginExtras';
import type { PermissionSet } from '../../api/pluginCenter';
import { PermissionDiffView, capabilityLabel } from './PermissionDiffView';
import { PluginBatchDialog, type BatchQueueItem } from './PluginBatchDialog';
import { PluginMissingBanner, PluginMissingDialog } from './PluginMissingDialog';
import { PluginNotesDialog } from './PluginNotesDialog';
import type { PluginRow } from './mappers';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (value: string, opts?: Record<string, unknown>) => {
      if (!opts) return value;
      return Object.entries(opts).reduce((text, [key, item]) => text.replace(`{{${key}}}`, String(item)), value);
    },
  }),
}));

vi.mock('../../api/pluginExtras', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/pluginExtras')>();
  return {
    ...actual,
    removeMissingPluginAccounts: vi.fn(() => Promise.resolve({ removed: 2 })),
  };
});

afterEach(() => { cleanup(); vi.clearAllMocks(); });

const basePerms = (requires: string[], origins: string[]): PermissionSet => ({
  requires,
  origins,
  helpers: [],
  domains: ['example.com'],
  notify: false,
  captcha: false,
  additional_fields: [],
  roots: {},
  uninspected_permission_fields: 0,
});

const makeRow = (id: string, name: string): PluginRow => ({
  kind: 'native-installed',
  bucket: 'community',
  family: 'agent',
  key: `native:official:${id}`,
  entryId: id,
  installed: true,
  installState: 'enabled',
  updatable: false,
  errored: false,
  name,
  version: '1.0.0',
  versions: ['1.0.0'],
  stars: null,
  downloads: null,
  publishedAt: null,
  publishedAtMs: 0,
  searchText: name.toLowerCase(),
  sourceName: 'official',
  trust: 'verified',
  aigxInstallSupported: true,
  detailPath: '/plugin-installations',
});

describe('Wave 1 A2A extras components', () => {
  it('PermissionDiffView labels capabilities and highlights newly added permissions', () => {
    const t = (k: string) => k;
    expect(capabilityLabel('http.fetch', t)).toBeTruthy();
    render(
      <PermissionDiffView
        permissions={basePerms(['http.fetch', 'fs.read'], ['https://api.example.com', 'https://new.example.com'])}
        previous={basePerms(['http.fetch'], ['https://api.example.com'])}
      />,
    );
    expect(screen.getByText(/较已装版本新增权限/)).toBeTruthy();
    expect(screen.getByText(/https:\/\/new\.example\.com/)).toBeTruthy();
    expect(screen.getAllByText('新增').length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText('fs.read').length).toBeGreaterThanOrEqual(1);
  });

  it('PluginBatchDialog filters queue items, shows progress, and supports retry failed', () => {
    const items: BatchQueueItem[] = [
      { row: makeRow('p1', 'PluginOne'), status: 'done' },
      { row: makeRow('p2', 'PluginTwo'), status: 'failed', error: 'conflict' },
    ];
    const onRetryFailed = vi.fn();
    const onRemove = vi.fn();
    render(
      <PluginBatchDialog
        open
        action="uninstall"
        items={items}
        running={false}
        onRemove={onRemove}
        onStart={vi.fn()}
        onRetryFailed={onRetryFailed}
        onClose={vi.fn()}
      />,
    );
    expect(screen.getByText('PluginOne')).toBeTruthy();
    expect(screen.getByText('PluginTwo')).toBeTruthy();
    const dialog = screen.getByRole('dialog');
    const filterGroup = within(dialog).getByRole('group', { name: '队列状态筛选' });
    fireEvent.click(within(filterGroup).getByRole('button', { name: '失败' }));
    expect(within(dialog).queryByText('PluginOne')).toBeNull();
    expect(within(dialog).getByText('PluginTwo')).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: '重试失败项' }));
    expect(onRetryFailed).toHaveBeenCalledTimes(1);
  });

  it('PluginMissingBanner and PluginMissingDialog surface missing plugins and trigger actions', () => {
    const onOpen = vi.fn();
    const onInstall = vi.fn();
    const missing = {
      items: [{
        pluginId: 'plug-x',
        providerIds: ['prov-x'],
        accountCount: 2,
        accountIds: ['a1', 'a2'],
        reason: 'uninstalled' as const,
      }],
      totalAccounts: 2,
    };
    const { rerender } = render(<PluginMissingBanner missing={missing} onOpen={onOpen} />);
    fireEvent.click(screen.getByRole('button', { name: '补全缺失插件' }));
    expect(onOpen).toHaveBeenCalledTimes(1);

    rerender(
      <PluginMissingDialog
        open
        missing={missing}
        onClose={vi.fn()}
        onInstallPlugin={onInstall}
        onReload={vi.fn()}
      />,
    );
    expect(screen.getByText('plug-x')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '去安装' }));
    expect(onInstall).toHaveBeenCalledWith('plug-x');
  });

  it('PluginNotesDialog renders markdown release notes and external link', () => {
    render(
      <PluginNotesDialog
        value={{
          name: 'Alpha',
          version: '2.0.0',
          prerelease: true,
          notes: '### 更新内容\n- 修复问题',
          page: 'https://github.com/example/repo/releases/tag/v2.0.0',
        }}
        onClose={vi.fn()}
      />,
    );
    expect(screen.getByText('beta 版')).toBeTruthy();
    expect(screen.getByText('更新内容')).toBeTruthy();
    expect(screen.getByRole('link', { name: /查看发布页面/ }).getAttribute('href'))
      .toBe('https://github.com/example/repo/releases/tag/v2.0.0');
  });
});

describe('installed plugin downloads', () => {
  it('does not download a changed archive or a package with missing ZIP data', () => {
    const approved = { version: '1', archive_sha256: 'a'.repeat(64), archive_bytes: 5, installed: true };
    const receipt = { version: '1', sha256: approved.archive_sha256, bytes: 5, filename: 'p.zip', zipBase64: 'UEsDBBQ=' };
    for (const changed of [{ version: '2' }, { sha256: 'b'.repeat(64) }, { bytes: 4 }]) {
      expect(() => downloadInstalledPluginZip({ ...receipt, ...changed }, approved)).toThrow(/does not match/);
    }
    expect(() => downloadInstalledPluginZip(receipt, { ...approved, installed: false })).toThrow(/does not match/);
    expect(() => downloadBase64Zip('p.zip', '', 0)).toThrow('Invalid ZIP payload');
    expect(() => downloadBase64Zip('p.zip', btoa('error'), 5)).toThrow('Invalid ZIP payload');
    expect(() => downloadBase64Zip('p.zip', receipt.zipBase64, 7)).toThrow('Invalid ZIP payload');
  });
});
