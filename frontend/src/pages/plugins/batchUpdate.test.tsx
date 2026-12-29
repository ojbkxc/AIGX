// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { PermissionSet, PluginInstall, PluginPreview, PluginSource, VersionRecord } from '../../api/pluginCenter';
import type { PluginRow } from './mappers';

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

import { PluginUpdatePermissionChangeError, updateOnePluginInstall } from './batchUpdate';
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
    await expect(updateOnePluginInstall(install, [makeSource()], signal)).rejects.toThrow();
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
});
