// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { PermissionSet, PluginInstall, PluginPreview, PluginSource, VersionRecord } from '../../api/pluginCenter';
import type { PluginRow } from './mappers';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (value: string, opts?: Record<string, unknown>) => {
      if (!opts) return value;
      return Object.entries(opts).reduce((text, [key, item]) => text.replace(`{{${key}}}`, String(item)), value);
    },
  }),
}));

const verifyMock = vi.fn();
const approveMock = vi.fn();
const actionMock = vi.fn();

vi.mock('../../api/pluginCenter', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/pluginCenter')>();
  return {
    ...actual,
    verifyPluginRelease: (...args: unknown[]) => verifyMock(...args),
    approvePluginInstall: (...args: unknown[]) => approveMock(...args),
    pluginInstallAction: (...args: unknown[]) => actionMock(...args),
  };
});

import {
  PluginUpdatePermissionChangeError,
  PluginUpdateUnconfirmedError,
  updateOnePluginInstall,
} from './batchUpdate';
import { PluginBatchDialog } from './PluginBatchDialog';

function versionRecord(version: string, permissionsDigest: string): VersionRecord {
  return {
    version, package_kind: 'provider_wasm', category: 'agent', source_id: 'community-src',
    source_revision: 7, snapshot_revision: 9, catalog_sha256: 'c', archive_sha256: 'a', archive_bytes: 10,
    module_sha256: 'b', module_bytes: 5, signature_format: 'detached_zip_sha256', signature_state: 'unsigned',
    signature_detail: '', verification_state: 'unsigned', permissions: {} as PermissionSet,
    permissions_digest: permissionsDigest, installed: true,
  } as unknown as VersionRecord;
}

function makeInstall(overrides: Partial<PluginInstall> = {}): PluginInstall {
  return {
    plugin_id: 'demo-plugin',
    revision: 2,
    state: 'enabled',
    active_version: '1.0.0',
    versions: { '1.0.0': versionRecord('1.0.0', 'perm-old') },
    updatable: true,
    update_status: 'updatable',
    update: {
      current_version: '1.0.0',
      candidate_version: '1.1.0',
      source_id: 'community-src',
      archive_sha256: 'a2',
      archive_bytes: 12,
      already_approved: false,
    },
    ...overrides,
  };
}

function makeSource(overrides: Partial<PluginSource> = {}): PluginSource {
  return {
    id: 'community-src',
    url: 'https://example.test/catalog.json',
    revision: 7,
    trusted_keys: [],
    snapshot: { revision: 9 } as unknown as PluginSource['snapshot'],
    ...overrides,
  };
}

function makePreview(overrides: Partial<PluginPreview> = {}): PluginPreview {
  return {
    source_id: 'community-src', plugin_id: 'demo-plugin', version: '1.1.0', preview_revision: 5,
    source_revision: 7, snapshot_revision: 9, catalog_sha256: 'c', package_kind: 'provider_wasm',
    category: 'agent', target: 'wasm32-unknown-unknown', archive_sha256: 'a2', archive_bytes: 12,
    declared_sha256: 'a2', declared_bytes: 12, module_sha256: 'b2', module_bytes: 6,
    digest_state: 'matched', module_digest_state: 'computed_binding', signature_state: 'unsigned',
    signature_detail: 'feed_digest_only', verification_state: 'unsigned',
    permissions: {} as PermissionSet, permissions_digest: 'perm-old',
    layout_findings: [], verified_at_utc_ms: 1,
    ...overrides,
  };
}

const signal = new AbortController().signal;

beforeEach(() => {
  verifyMock.mockReset();
  approveMock.mockReset();
  actionMock.mockReset();
});

afterEach(() => {
  document.body.innerHTML = '';
});

describe('updateOnePluginInstall (A2A v3.7.5 community/custom batch update semantics)', () => {
  it('updates a community/custom unsigned candidate via verify → approve → upgrade with real digests', async () => {
    verifyMock.mockResolvedValueOnce(makePreview({ permissions_digest: 'perm-old' }));
    approveMock.mockResolvedValueOnce(makeInstall({ revision: 3, active_version: '1.0.0' }));
    const upgraded = makeInstall({ revision: 4, active_version: '1.1.0' });
    actionMock.mockResolvedValueOnce(upgraded);

    const result = await updateOnePluginInstall(makeInstall(), [makeSource()], signal);
    expect(result).toBe(upgraded);
    expect(verifyMock).toHaveBeenCalledTimes(1);
    expect(verifyMock.mock.calls[0][0]).toBe('community-src');
    expect(verifyMock.mock.calls[0][1]).toEqual({
      plugin_id: 'demo-plugin', version: '1.1.0',
      expected_source_revision: 7, expected_snapshot_revision: 9,
    });
    expect(approveMock).toHaveBeenCalledTimes(1);
    expect(approveMock.mock.calls[0][1]).toMatchObject({
      source_id: 'community-src', version: '1.1.0',
      expected_install_revision: 2, expected_preview_revision: 5,
      acknowledge_unsigned: true, confirm_permission_change: false,
    });
    expect(actionMock).toHaveBeenCalledWith('demo-plugin', 'upgrade', { expected_revision: 3, version: '1.1.0' }, signal);
  });

  it.each([
    { archive_sha256: 'replacement' }, { archive_bytes: 13 },
  ])('does not approve a verified preview that differs from the candidate %j', async change => {
    verifyMock.mockResolvedValueOnce(makePreview(change));
    await expect(updateOnePluginInstall(makeInstall(), [makeSource()], signal)).rejects.toThrow();
    expect(approveMock).not.toHaveBeenCalled();
    expect(actionMock).not.toHaveBeenCalled();
  });

  it.each(['revision', 'archive', 'approval'] as const)('requires new confirmation after a change to %s', async field => {
    const selected = makeInstall();
    const fresh = makeInstall();
    if (field === 'revision') fresh.revision++;
    if (field === 'archive') fresh.update!.archive_sha256 = 'replacement';
    if (field === 'approval') fresh.update!.already_approved = true;
    verifyMock.mockResolvedValueOnce(makePreview());
    await expect(updateOnePluginInstall(fresh, [makeSource()], signal, selected)).rejects.toThrow();
    expect(verifyMock).not.toHaveBeenCalled();
    expect(approveMock).not.toHaveBeenCalled();
    expect(actionMock).not.toHaveBeenCalled();
  });

  it('does not count a stale upgrade receipt as completed', async () => {
    const install = makeInstall();
    install.update!.already_approved = true;
    actionMock.mockResolvedValueOnce(install);
    await expect(updateOnePluginInstall(install, [makeSource()], signal)).rejects.toBeInstanceOf(
      PluginUpdateUnconfirmedError,
    );
  });

  it('refuses to auto-approve when permissions expanded (permissionsExpanded rule), never calls approve/upgrade', async () => {
    verifyMock.mockResolvedValueOnce(makePreview({ permissions_digest: 'perm-expanded' }));
    await expect(updateOnePluginInstall(makeInstall(), [makeSource()], signal)).rejects.toBeInstanceOf(
      PluginUpdatePermissionChangeError,
    );
    expect(approveMock).not.toHaveBeenCalled();
    expect(actionMock).not.toHaveBeenCalled();
  });

  it('upgrades already-approved candidate directly without re-verifying or re-approving', async () => {
    const base = makeInstall();
    const inst = { ...base, update: { ...base.update!, already_approved: true } };
    actionMock.mockResolvedValueOnce(makeInstall({ revision: 3, active_version: '1.1.0' }));
    await updateOnePluginInstall(inst, [makeSource()], signal);
    expect(verifyMock).not.toHaveBeenCalled();
    expect(approveMock).not.toHaveBeenCalled();
    expect(actionMock).toHaveBeenCalledWith('demo-plugin', 'upgrade', { expected_revision: 2, version: '1.1.0' }, signal);
  });

  it('propagates approve failure and never calls upgrade or reports success', async () => {
    verifyMock.mockResolvedValueOnce(makePreview());
    approveMock.mockRejectedValueOnce(Object.assign(new Error('plugin approval rejected'), { status: 422 }));
    await expect(updateOnePluginInstall(makeInstall(), [makeSource()], signal)).rejects.toThrow('plugin approval rejected');
    expect(actionMock).not.toHaveBeenCalled();
  });

  it('rejects non-updatable or untrusted install rows before any network call', async () => {
    await expect(updateOnePluginInstall(makeInstall({ updatable: false }), [makeSource()], signal)).rejects.toThrow();
    await expect(updateOnePluginInstall(makeInstall(), [], signal)).rejects.toThrow();
    expect(verifyMock).not.toHaveBeenCalled();
    expect(approveMock).not.toHaveBeenCalled();
    expect(actionMock).not.toHaveBeenCalled();
  });
});

describe('PluginBatchDialog update action', () => {
  it('renders update title, permission note and failed item error text', () => {
    const row: PluginRow = {
      kind: 'native-catalog', bucket: 'community', family: 'provider', key: 'k1', entryId: 'demo-plugin',
      installed: true, updatable: true, errored: false, name: 'DemoPlugin', versions: ['1.1.0'],
      stars: null, downloads: null, publishedAt: null, publishedAtMs: 0, searchText: 'demo', aigxInstallSupported: true,
    };
    render(
      <PluginBatchDialog
        open
        action="update"
        items={[{ row, status: 'failed', error: '新版本权限有变化，请单独确认更新' }]}
        running={false}
        onRemove={() => undefined}
        onStart={() => undefined}
        onRetryFailed={() => undefined}
        onClose={() => undefined}
      />,
    );
    expect(screen.getByRole('dialog', { name: '批量更新插件' })).toBeTruthy();
    expect(screen.getByText('按目录快照真实校验并升级（含社区/自定义源）；权限有变化的项不自动批准。')).toBeTruthy();
    expect(screen.getByText('新版本权限有变化，请单独确认更新')).toBeTruthy();
    expect(screen.getByRole('button', { name: '重试失败项' })).toBeTruthy();
  });

  const row = (entryId: string, name: string): PluginRow => ({
    kind: 'native-catalog', bucket: 'community', family: 'provider', key: entryId, entryId,
    installed: true, updatable: true, errored: false, name, versions: ['1.1.0'],
    stars: null, downloads: null, publishedAt: null, publishedAtMs: 0, searchText: name.toLowerCase(), aigxInstallSupported: true,
  });

  it('marks permission changes as done-but-needs-review and keeps them out of retry', () => {
    render(
      <PluginBatchDialog
        open
        action="update"
        items={[
          { row: row('p-one', 'One'), status: 'warning', error: '新版本权限有变化，未自动批准，请单独确认更新' },
          { row: row('p-two', 'Two'), status: 'done' },
        ]}
        running={false}
        onRemove={() => undefined}
        onStart={() => undefined}
        onRetryFailed={() => undefined}
        onClose={() => undefined}
      />,
    );
    expect(screen.getByText('已完成，需检查')).toBeTruthy();
    expect(screen.getByText('完成 1 个 · 失败 0 个 · 需检查 1 个')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '重试失败项' })).toBeNull();
  });

  it('pauses the batch when a result is unconfirmed instead of offering a retry', () => {
    render(
      <PluginBatchDialog
        open
        action="update"
        items={[
          { row: row('p-one', 'One'), status: 'unconfirmed', error: '升级结果未确认，请刷新后核对已启用版本' },
          { row: row('p-two', 'Two'), status: 'pending' },
        ]}
        running={false}
        onRemove={() => undefined}
        onStart={() => undefined}
        onRetryFailed={() => undefined}
        onClose={() => undefined}
      />,
    );
    expect(screen.getByText('结果待确认')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('本批操作已暂停，请先刷新插件状态');
    expect(screen.queryByRole('button', { name: '重试失败项' })).toBeNull();
    expect(screen.queryByRole('button', { name: /开始执行/ })).toBeNull();
  });

  it('shows account impact per item and the retained account count on uninstall', () => {
    render(
      <PluginBatchDialog
        open
        action="uninstall"
        items={[
          { row: row('p-one', 'One'), status: 'pending' },
          { row: row('p-two', 'Two'), status: 'pending' },
        ]}
        running={false}
        accounts={{ 'p-one': 3, 'p-two': 2 }}
        onRemove={() => undefined}
        onStart={() => undefined}
        onRetryFailed={() => undefined}
        onClose={() => undefined}
      />,
    );
    expect(screen.getByText('3 个账号受影响')).toBeTruthy();
    expect(screen.getByText('2 个账号受影响')).toBeTruthy();
    expect(screen.getByText(/保留 5 个账号的数据/)).toBeTruthy();
  });
});
