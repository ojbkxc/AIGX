// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { PluginPreview as CenterPluginPreview, PluginSource } from '../../api/pluginCenter';
import type { PluginRow } from './mappers';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      let out = key;
      if (opts) {
        for (const [k, v] of Object.entries(opts)) {
          out = out.replace(new RegExp(`\\{\\{${k}\\}\\}`, 'g'), String(v));
        }
      }
      return out;
    },
    i18n: { language: 'zh-CN' },
  }),
}));

const approveMock = vi.fn();
const previewZipMock = vi.fn();
const previewRemoteMock = vi.fn();

vi.mock('../../api/localInstall', () => ({
  approveLocalPackage: (...args: unknown[]) => approveMock(...args),
  previewLocalZip: (...args: unknown[]) => previewZipMock(...args),
  previewRemotePackage: (...args: unknown[]) => previewRemoteMock(...args),
}));

const saveSourceMock = vi.fn();
const refreshSourceMock = vi.fn();

vi.mock('../../api/pluginCenter', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/pluginCenter')>();
  return {
    ...actual,
    savePluginSource: (...args: unknown[]) => saveSourceMock(...args),
    refreshPluginSource: (...args: unknown[]) => refreshSourceMock(...args),
  };
});

import { buildPluginRows } from './mappers';
import { sortPluginRows } from './PluginsPage';
import { normalizePluginRailKey } from './docs';
import { LocalInstallPreviewPanel } from './LocalInstallPreviewPanel';
import { UnifiedInstallDialog } from './UnifiedInstallDialog';

function makePreview(overrides: Partial<CenterPluginPreview> = {}): CenterPluginPreview {
  return {
    source_id: 'local-upload',
    plugin_id: 'demo-plugin',
    version: '1.2.0',
    preview_revision: 3,
    source_revision: 1,
    snapshot_revision: 1,
    catalog_sha256: 'a'.repeat(64),
    package_kind: 'provider_wasm',
    category: 'agent',
    target: 'wasm32-unknown-unknown',
    archive_sha256: 'a'.repeat(64),
    archive_bytes: 1024,
    declared_sha256: 'a'.repeat(64),
    declared_bytes: 1024,
    module_sha256: 'b'.repeat(64),
    module_bytes: 512,
    digest_state: 'matched',
    module_digest_state: 'computed_binding',
    signature_state: 'unsigned',
    signature_detail: 'feed_digest_only',
    verification_state: 'unsigned',
    permissions: {
      requires: ['clock.v1'], origins: ['https://api.example.com'], helpers: [], domains: [],
      notify: false, captcha: false, additional_fields: [], roots: {}, uninspected_permission_fields: 0,
    },
    permissions_digest: 'c'.repeat(64),
    layout_findings: [],
    verified_at_utc_ms: 1,
    ...overrides,
  };
}

function rowOf(id: string, patch: Partial<PluginRow> = {}): PluginRow {
  return {
    kind: 'native-catalog', bucket: 'community', family: 'provider', key: `k-${id}`, entryId: id,
    installed: false, updatable: false, errored: false, name: id, versions: ['1.0.0'],
    stars: null, downloads: null, publishedAt: null, publishedAtMs: 0, searchText: id,
    aigxInstallSupported: true,
    ...patch,
  };
}

describe('plugin sorting, rail aliases and feed metadata mapping', () => {
  it('normalizes A2A collector rail aliases and falls back to providers', () => {
    expect(normalizePluginRailKey('local-collectors')).toBe('collectors');
    expect(normalizePluginRailKey('client-collectors')).toBe('collectors');
    expect(normalizePluginRailKey('installed')).toBe('installed');
    expect(normalizePluginRailKey('bogus')).toBe('providers');
  });

  it('sorts updated/downloads with A2A tiebreakers and keeps Chinese collator order on name', () => {
    const rows = [
      rowOf('b', { downloads: 10, stars: 5 }),
      rowOf('a', { downloads: 10, stars: 20, publishedAtMs: 100 }),
      rowOf('c', { publishedAtMs: 200 }),
    ];
    expect(sortPluginRows(rows, 'downloads').map((r) => r.name)).toEqual(['a', 'b', 'c']);
    expect(sortPluginRows(rows, 'stars').map((r) => r.name)).toEqual(['a', 'b', 'c']);
    expect(sortPluginRows(rows, 'updated').map((r) => r.name)).toEqual(['c', 'a', 'b']);
    expect(sortPluginRows([rowOf('b'), rowOf('a')], 'name').map((r) => r.name)).toEqual(['a', 'b']);
  });

  it('maps real feed published_at/downloads/providers and never substitutes snapshot fetched_at', () => {
    const fetchedAt = 1_800_000_000_000;
    const source: PluginSource = {
      id: 'official-feed', url: 'https://example.test/feed.json', revision: 1, trusted_keys: [],
      display_name: '官方目录',
      snapshot: {
        revision: 2, source_revision: 1, catalog_sha256: 'x', fetched_at_utc_ms: fetchedAt,
        schema_version: 2, entries: [], omitted_entries: 0,
        upstream_discovery: {
          feed_kind: 'official',
          packages: [
            {
              id: 'dated-pkg', name: 'DatedPkg', family: 'agent', enabled: true,
              status: 'listed_only', description: 'Demo description', downloads: 321, stars: 12,
              providers: [{ id: 'sub-prov', label: '子提供商标签' }],
              releases: [{
                release_ref: 'v1.0.0', prerelease: false,
                artifact: { version: '1.0.0', target: 'wasm32-unknown-unknown', sha256: 'a', size: 1 },
                notes: '## 新特性', page: 'https://example.test/release',
                published_at: '2026-12-01T08:00:00Z',
              }],
            },
            {
              id: 'undated-pkg', name: 'UndatedPkg', family: 'agent', enabled: true,
              status: 'listed_only',
              releases: [{
                release_ref: 'v0.1.0', prerelease: false,
                artifact: { version: '0.1.0', target: 'wasm32-unknown-unknown', sha256: 'b', size: 1 },
              }],
            },
          ],
        },
      },
    };
    const rows = buildPluginRows([source], [], []);
    const dated = rows.find((r) => r.entryId === 'dated-pkg')!;
    const undated = rows.find((r) => r.entryId === 'undated-pkg')!;
    expect(dated.publishedAtMs).toBe(Date.parse('2026-12-01T08:00:00Z'));
    expect(dated.publishedAtMs).not.toBe(fetchedAt);
    expect(dated.downloads).toBe(321);
    expect(dated.stars).toBe(12);
    expect(dated.notes).toBe('## 新特性');
    expect(dated.searchText).toContain('子提供商标签');
    expect(dated.searchText).toContain('官方目录');
    // 未提供 published_at 时发布时间保持未知（0 / null），不冒充抓取时间
    expect(undated.publishedAtMs).toBe(0);
    expect(undated.publishedAt).toBeNull();
  });
});

describe('LocalInstallPreviewPanel confirmation and backend receipt', () => {
  beforeEach(() => {
    approveMock.mockReset();
  });

  it('gates approval behind unsigned ack and permission change confirm, then renders real receipt', async () => {
    approveMock.mockResolvedValueOnce({
      install_approved: true, enabled: true, runner_attached: false, runtime_authorized: false,
      install: { plugin_id: 'demo-plugin', active_version: '1.2.0', state: 'enabled', revision: 2 },
    });
    const onInstalled = vi.fn();
    render(
      <LocalInstallPreviewPanel
        result={{
          preview: makePreview(),
          expected_preview_revision: 3,
          expected_install_revision: 0,
          previous_permissions: null,
          permission_change: true,
          permission_change_from: '1.1.0',
        }}
        onClose={() => undefined}
        onInstalled={onInstalled}
      />,
    );
    const confirmBtn = screen.getByRole('button', { name: '确认安装并启用' }) as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(true);
    fireEvent.click(screen.getByLabelText('已知晓该包未签名，仍确认安装此精确摘要版本'));
    // 仍未勾选权限变化确认 → 保持禁用
    expect(confirmBtn.disabled).toBe(true);
    fireEvent.click(screen.getByLabelText('权限较已装 v1.1.0 有变化，确认继续'));
    expect(confirmBtn.disabled).toBe(false);

    fireEvent.click(confirmBtn);
    await waitFor(() => expect(approveMock).toHaveBeenCalledTimes(1));
    expect(approveMock.mock.calls[0][0]).toMatchObject({
      pluginId: 'demo-plugin', version: '1.2.0', expectedPreviewRevision: 3,
      expectedInstallRevision: 0, acknowledgeUnsigned: true, confirmPermissionChange: true, enable: true,
    });
    // runner_attached=false 时必须诚实提示运行器未挂载，不能显示“已挂载”
    expect((await screen.findByRole('status')).textContent).toContain('运行器尚未挂载');
    expect(onInstalled).toHaveBeenCalledTimes(1);
  });

  it('surfaces backend rejection error in role=alert without calling onInstalled', async () => {
    approveMock.mockRejectedValueOnce(Object.assign(new Error('plugin preview is missing or stale'), { status: 409 }));
    const onInstalled = vi.fn();
    render(
      <LocalInstallPreviewPanel
        result={{
          preview: makePreview(),
          expected_preview_revision: 1,
          expected_install_revision: 0,
          previous_permissions: null,
          permission_change: false,
          permission_change_from: null,
        }}
        onClose={() => undefined}
        onInstalled={onInstalled}
      />,
    );
    fireEvent.click(screen.getByLabelText('已知晓该包未签名，仍确认安装此精确摘要版本'));
    fireEvent.click(screen.getByRole('button', { name: '确认安装并启用' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('plugin preview is missing or stale');
    expect(onInstalled).not.toHaveBeenCalled();
  });
});

describe('UnifiedInstallDialog real preview-and-install wiring', () => {
  beforeEach(() => {
    previewZipMock.mockReset();
    previewRemoteMock.mockReset();
    saveSourceMock.mockReset();
    refreshSourceMock.mockReset();
  });

  it('previews a dropped zip package with optional sha256 pin and opens permission confirm panel', async () => {
    const zipFile = new File(['zipbytes'], 'demo.zip', { type: 'application/zip' });
    previewZipMock.mockResolvedValueOnce({
      preview: makePreview(),
      expected_preview_revision: 1,
      expected_install_revision: 0,
      previous_permissions: null,
      permission_change: false,
      permission_change_from: null,
    });
    render(
      <UnifiedInstallDialog open initialTab="local" onClose={() => undefined} onReload={() => undefined} />,
    );
    const pinInput = screen.getByLabelText('预期 SHA-256 摘要');
    fireEvent.change(pinInput, { target: { value: 'f'.repeat(64) } });
    // 文件选择 input 隐藏，通过 label/dropzone 查找
    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(fileInput, { target: { files: [zipFile] } });
    fireEvent.click(screen.getByRole('button', { name: '预览并安装' }));
    await waitFor(() => expect(previewZipMock).toHaveBeenCalledTimes(1));
    expect(previewZipMock.mock.calls[0][0]).toBe(zipFile);
    expect(previewZipMock.mock.calls[0][1]).toBe('f'.repeat(64));
    expect(await screen.findByTestId('local-install-preview')).toBeTruthy();
    expect(screen.getByText('安全提示：第三方代码未经官方逐行审计，请仔细核对联网域名白名单、声明根目录与能力清单后再确认安装。')).toBeTruthy();
  });

  it('routes remote owner/repo or zip URLs to preview-install and .json URLs to source registration', async () => {
    previewRemoteMock.mockResolvedValueOnce({
      preview: makePreview(),
      expected_preview_revision: 1,
      expected_install_revision: 0,
      previous_permissions: null,
      permission_change: false,
      permission_change_from: null,
      archive_url: 'https://github.com/o/r/releases/download/v1/a.zip',
    });
    const config = { url: 'https://example.com/catalog.json', revision: 1, trusted_keys: [], signature_format: 'detached_zip_sha256' };
    saveSourceMock.mockImplementationOnce(async (id: string) => ({ ...config, id, snapshot: null }));
    refreshSourceMock.mockImplementationOnce(async (id: string) => ({ ...config, id, snapshot: { source_revision: 1 } }));

    render(
      <UnifiedInstallDialog open initialTab="remote" onClose={() => undefined} onReload={() => undefined} />,
    );
    fireEvent.change(screen.getByLabelText('在线目录地址'), { target: { value: 'owner/repo' } });
    fireEvent.click(screen.getByRole('button', { name: '预览远程安装包' }));
    await screen.findByTestId('local-install-preview');
    expect(previewRemoteMock).toHaveBeenCalledTimes(1);
    expect(previewRemoteMock.mock.calls[0][0]).toBe('owner/repo');
    expect(saveSourceMock).not.toHaveBeenCalled();

    // .json 地址在 auto 模式仍走目录源注册
    fireEvent.change(screen.getByLabelText('在线目录地址'), { target: { value: 'https://example.com/catalog.json' } });
    fireEvent.click(screen.getByRole('button', { name: '添加并刷新' }));
    await waitFor(() => expect(saveSourceMock).toHaveBeenCalledTimes(1));
    expect(refreshSourceMock).toHaveBeenCalledTimes(1);
    expect(refreshSourceMock).toHaveBeenCalledWith(saveSourceMock.mock.calls[0][0], 1, expect.any(AbortSignal));
  });
});
