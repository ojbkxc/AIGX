import { afterEach, expect, it, vi } from 'vitest';
import { getPluginStartup, reloadPlugin } from './pluginExtras';
import {
  approvePluginInstall, listPluginAudit, listPluginInstalls, listPluginSources,
  permissionChangeRequired, pluginInstallAction, pluginInstallImpact, pluginPreviewInstallable, pluginRequestCode,
  refreshPluginSource, savePluginSource, verifyPluginRelease,
  type PluginInstall, type PluginPreview,
} from './pluginCenter';

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.removeItem('token');
});

const digest = (value: string) => value.repeat(64);
const permissions = {
  requires: ['clock.v1'], origins: [], helpers: [], domains: [], notify: false, captcha: false,
  additional_fields: [], roots: {}, uninspected_permission_fields: 0,
};
const source = {
  id: 'custom', url: 'https://plugins.example.test/catalog.json', revision: 1,
  trusted_keys: [{ key_id: 'release-key', public_key: 'a'.repeat(64) }],
  snapshot: {
    revision: 1, source_revision: 1, catalog_sha256: digest('b'), fetched_at_utc_ms: 1,
    schema_version: 2, omitted_entries: 0,
    entries: [{
      id: 'fixture', name: 'Fixture', category: 'agent', enabled: true, omitted_releases: 0,
      releases: [{
        version: '1.0.0', enabled: true, prerelease: false, target: 'wasm32-unknown-unknown',
        asset_url: 'https://plugins.example.test/package.zip', size: 10, sha256: digest('c'),
        signature: { state: 'absent' },
      }],
    }],
  },
};
const preview: PluginPreview = {
  source_id: 'custom', plugin_id: 'fixture', version: '1.0.0', preview_revision: 1,
  source_revision: 1, snapshot_revision: 1, catalog_sha256: digest('b'),
  package_kind: 'provider_wasm', category: 'agent', target: 'wasm32-unknown-unknown',
  archive_sha256: digest('c'), archive_bytes: 10, declared_sha256: digest('c'), declared_bytes: 10,
  module_sha256: digest('d'), module_bytes: 8, digest_state: 'matched',
  module_digest_state: 'matched_catalog', signature_state: 'unsigned',
  signature_detail: 'not_declared', verification_state: 'unsigned',
  permissions, permissions_digest: digest('e'), layout_findings: [], verified_at_utc_ms: 1,
};
const version = {
  version: '1.0.0', package_kind: 'provider_wasm', category: 'agent', source_id: 'custom',
  source_revision: 1, snapshot_revision: 1, catalog_sha256: digest('b'),
  archive_sha256: digest('c'), archive_bytes: 10, module_sha256: digest('d'), module_bytes: 8,
  signature_state: 'unsigned', signature_detail: 'not_declared', verification_state: 'unsigned',
  permissions, permissions_digest: digest('e'),
  approval: {
    approved_by: 'admin', approved_at_utc_ms: 1, revision: 1, permissions_digest: digest('e'),
    archive_sha256: digest('c'), module_sha256: digest('d'), signature_state: 'unsigned',
    permission_change_confirmed: false,
  },
  installed: false, installed_at_utc_ms: null, last_activated_at_utc_ms: null,
};
const install = {
  plugin_id: 'fixture', revision: 1, state: 'approved', active_version: null,
  versions: { '1.0.0': version },
};
const event = {
  seq: 1, at_utc_ms: 1, actor_id: 'admin', action: 'install_approved',
  plugin_id: 'fixture', version: '1.0.0', revision: 1, detail: { reason: 'fixture' },
};

function envelope(data: Record<string, unknown>) {
  return Response.json({ success: true, data });
}

it('reads sources, installs and audit only from exact administrative envelopes', async () => {
  localStorage.setItem('token', 'fixture-token');
  const fetch = vi.fn()
    .mockResolvedValueOnce(envelope({
      mode: 'plugin_source_configuration', install_approved: false,
      runtime_authorized: false, sources: [source],
    }))
    .mockResolvedValueOnce(envelope({
      mode: 'plugin_install_state', runner_attached: false,
      runtime_authorized: false, installs: [install],
    }))
    .mockResolvedValueOnce(envelope({ mode: 'plugin_center_audit', events: [event] }));
  vi.stubGlobal('fetch', fetch);
  const signal = new AbortController().signal;
  await expect(listPluginSources(signal)).resolves.toEqual([source]);
  await expect(listPluginInstalls(signal)).resolves.toEqual([install]);
  await expect(listPluginAudit(signal)).resolves.toEqual([event]);
  expect(fetch).toHaveBeenNthCalledWith(1, '/api/plugins/sources', expect.objectContaining({
    method: 'GET', headers: { Authorization: 'Bearer fixture-token' }, signal,
    credentials: 'same-origin', redirect: 'error', cache: 'no-store',
  }));
  expect(fetch).toHaveBeenNthCalledWith(2, '/api/plugins/installs', expect.objectContaining({ method: 'GET' }));
  expect(fetch).toHaveBeenNthCalledWith(3, '/api/plugins/installs/audit', expect.objectContaining({ method: 'GET' }));

  fetch.mockResolvedValueOnce(envelope({
    mode: 'plugin_source_configuration', install_approved: true,
    runtime_authorized: false, sources: [source],
  })).mockResolvedValueOnce(envelope({
    mode: 'plugin_install_state', runner_attached: 'yes',
    runtime_authorized: false, installs: [install],
  })).mockResolvedValueOnce(envelope({ mode: 'plugin_center_audit', events: [{ ...event, detail: { bad: 1 } }] }));
  await expect(listPluginSources(signal)).rejects.toThrow('Invalid plugin source list');
  await expect(listPluginInstalls(signal)).rejects.toThrow('Invalid plugin install list');
  await expect(listPluginAudit(signal)).rejects.toThrow('Invalid plugin center audit response');

  // Attached/authorized booleans are reported truthfully by the real runner.
  fetch.mockResolvedValueOnce(envelope({
    mode: 'plugin_install_state', runner_attached: true,
    runtime_authorized: true, installs: [install],
  }));
  await expect(listPluginInstalls(signal)).resolves.toEqual([install]);
});

it('saves a source and refreshes its exact snapshot revision', async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(envelope({
      mode: 'plugin_source_configuration', install_approved: false,
      runtime_authorized: false, source,
    }))
    .mockResolvedValueOnce(envelope({
      mode: 'plugin_source_catalog_snapshot', install_approved: false,
      runtime_authorized: false, source,
    }));
  vi.stubGlobal('fetch', fetch);
  const signal = new AbortController().signal;
  const keys = [{ key_id: 'release-key', public_key: 'a'.repeat(64) }];
  await expect(savePluginSource('custom', {
    url: source.url, trusted_keys: keys, expected_revision: 0,
  }, signal)).resolves.toEqual(source);
  const [, init] = fetch.mock.calls[0] as [string, RequestInit];
  expect(fetch.mock.calls[0][0]).toBe('/api/plugins/sources/custom');
  expect(init).toMatchObject({ method: 'PUT', body: JSON.stringify({
    url: source.url, trusted_keys: keys, expected_revision: 0,
  }), headers: { 'Content-Type': 'application/json' } });
  await expect(refreshPluginSource('custom', 1, signal)).resolves.toEqual(source);
  expect(fetch.mock.calls[1][0]).toBe('/api/plugins/sources/custom/refresh');
  expect(JSON.parse(fetch.mock.calls[1][1].body as string)).toEqual({ expected_revision: 1 });
  await expect(savePluginSource('Bad Id', {
    url: source.url, trusted_keys: [], expected_revision: 0,
  }, signal)).rejects.toThrow('Invalid plugin source input');
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('keeps package verification as preview and rejects identity or authority drift', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(envelope({
    mode: 'package_verification_preview', install_approved: false,
    runtime_authorized: false, preview,
  }));
  vi.stubGlobal('fetch', fetch);
  const signal = new AbortController().signal;
  const input = {
    plugin_id: 'fixture', version: '1.0.0',
    expected_source_revision: 1, expected_snapshot_revision: 1,
  };
  await expect(verifyPluginRelease('custom', input, signal)).resolves.toEqual(preview);
  expect(fetch).toHaveBeenCalledWith('/api/plugins/sources/custom/verify', expect.objectContaining({
    method: 'POST', body: JSON.stringify(input),
  }));
  expect(pluginPreviewInstallable(preview)).toBe(true);
  expect(pluginPreviewInstallable({ ...preview, verification_state: 'signature_invalid' })).toBe(false);

  fetch.mockResolvedValueOnce(envelope({
    mode: 'package_verification_preview', install_approved: true,
    runtime_authorized: false, preview,
  })).mockResolvedValueOnce(envelope({
    mode: 'package_verification_preview', install_approved: false,
    runtime_authorized: false, preview: { ...preview, snapshot_revision: 2 },
  }));
  await expect(verifyPluginRelease('custom', input, signal)).rejects.toThrow('Invalid plugin verification preview response');
  await expect(verifyPluginRelease('custom', input, signal)).rejects.toThrow('Invalid plugin verification preview response');
});

const enabledReceipt = {
  ...install, revision: 2, state: 'enabled', active_version: '1.0.0',
  versions: { '1.0.0': { ...version, installed: true, installed_at_utc_ms: 2 } },
};
const disabledReceipt = { ...enabledReceipt, state: 'disabled', revision: 3 };
const removedReceipt = { ...install, state: 'uninstalled', revision: 4, versions: {} };

function lifecycle(receipt: unknown) {
  return envelope({
    mode: 'plugin_install_lifecycle', runner_attached: false, runtime_authorized: false, install: receipt,
  });
}

it.each([
  ['disable', { expected_revision: 2 }, enabledReceipt],
  ['enable', { expected_revision: 2, version: '1.0.0' }, disabledReceipt],
  ['enable', { expected_revision: 1, version: '1.1.0' }, enabledReceipt],
  ['uninstall', { expected_revision: 2 }, disabledReceipt],
  ['uninstall', { expected_revision: 5 }, removedReceipt],
  ['upgrade', { expected_revision: 2, version: '1.0.0' }, enabledReceipt],
  ['rollback', { expected_revision: 1, version: '1.1.0' }, disabledReceipt],
] as const)('rejects an inconsistent %s receipt for %j even on HTTP success', async (action, input, receipt) => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(lifecycle(receipt)));
  await expect(pluginInstallAction('fixture', action, input, new AbortController().signal))
    .rejects.toThrow('Invalid plugin install lifecycle response');
});

it.each([
  ['enable', { expected_revision: 2, version: '1.0.0' }, enabledReceipt],
  ['disable', { expected_revision: 3 }, disabledReceipt],
  ['uninstall', { expected_revision: 4 }, removedReceipt],
  ['upgrade', { expected_revision: 2, version: '1.0.0' }, disabledReceipt],
  ['rollback', { expected_revision: 2, version: '1.0.0' }, disabledReceipt],
] as const)('accepts an idempotent action or a disabled version switch for %s', async (action, input, receipt) => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(lifecycle(receipt)));
  await expect(pluginInstallAction('fixture', action, input, new AbortController().signal)).resolves.toEqual(receipt);
});

it('approves installation and runs revision-protected lifecycle actions', async () => {
  const approved = enabledReceipt;
  const rolledBack = { ...disabledReceipt, revision: 4 };
  const fetch = vi.fn().mockResolvedValue(envelope({
    mode: 'plugin_install_approval', install_approved: true, enabled: true,
    runner_attached: false, runtime_authorized: false, install: approved,
  }));
  vi.stubGlobal('fetch', fetch);
  const signal = new AbortController().signal;
  await expect(approvePluginInstall('fixture', {
    source_id: 'custom', version: '1.0.0', expected_install_revision: 0,
    expected_preview_revision: 1, acknowledge_unsigned: true, confirm_permission_change: false,
  }, signal)).resolves.toEqual(approved);
  expect(fetch.mock.calls[0][0]).toBe('/api/plugins/installs/fixture/approve');
  expect(JSON.parse(fetch.mock.calls[0][1].body as string)).toEqual({
    source_id: 'custom', version: '1.0.0', expected_install_revision: 0,
    expected_preview_revision: 1, acknowledge_unsigned: true, confirm_permission_change: false,
  });

  fetch.mockReset()
    .mockResolvedValueOnce(lifecycle(approved))
    .mockResolvedValueOnce(lifecycle(disabledReceipt))
    .mockResolvedValueOnce(lifecycle(rolledBack));
  await expect(pluginInstallAction('fixture', 'enable', { expected_revision: 1, version: '1.0.0' }, signal))
    .resolves.toEqual(approved);
  await expect(pluginInstallAction('fixture', 'disable', { expected_revision: 2 }, signal))
    .resolves.toEqual(disabledReceipt);
  await expect(pluginInstallAction('fixture', 'rollback', { expected_revision: 3, version: '1.0.0' }, signal))
    .resolves.toEqual(rolledBack);
  expect(fetch.mock.calls.map(call => [call[0], JSON.parse(call[1].body as string)])).toEqual([
    ['/api/plugins/installs/fixture/enable', { expected_revision: 1, version: '1.0.0' }],
    ['/api/plugins/installs/fixture/disable', { expected_revision: 2 }],
    ['/api/plugins/installs/fixture/rollback', { expected_revision: 3, version: '1.0.0' }],
  ]);

  // A real runner reports attached+authorized on enable/disable/uninstall.
  fetch.mockReset().mockResolvedValueOnce(envelope({
    mode: 'plugin_install_lifecycle', runner_attached: true,
    runtime_authorized: true, install: approved,
  })).mockResolvedValueOnce(envelope({
    mode: 'plugin_install_lifecycle', runner_attached: true,
    runtime_authorized: false, install: disabledReceipt,
  }));
  await expect(pluginInstallAction('fixture', 'enable', { expected_revision: 1, version: '1.0.0' }, signal))
    .resolves.toEqual(approved);
  await expect(pluginInstallAction('fixture', 'disable', { expected_revision: 2 }, signal))
    .resolves.toEqual(disabledReceipt);
  fetch.mockResolvedValueOnce(envelope({
    mode: 'plugin_install_lifecycle', runner_attached: true,
    runtime_authorized: 'yes', install: approved,
  }));
  await expect(pluginInstallAction('fixture', 'enable', { expected_revision: 1, version: '1.0.0' }, signal))
    .rejects.toThrow('Invalid plugin install lifecycle response');

  fetch.mockResolvedValueOnce(envelope({
    mode: 'plugin_install_approval', install_approved: true, enabled: true,
    runner_attached: false, runtime_authorized: false, install: { ...approved, plugin_id: 'other' },
  }));
  await expect(approvePluginInstall('fixture', {
    source_id: 'custom', version: '1.0.0', expected_install_revision: 0,
    expected_preview_revision: 1, acknowledge_unsigned: false, confirm_permission_change: false,
  }, signal)).rejects.toThrow('Invalid plugin approval response');
  await expect(pluginInstallAction('fixture', 'disable', { expected_revision: 2, version: '1.0.0' }, signal))
    .rejects.toThrow('Invalid plugin install action input');
});

it('detects permission changes against the active or previously approved version', () => {
  expect(permissionChangeRequired(undefined, digest('e'))).toBeNull();
  expect(permissionChangeRequired(install as unknown as PluginInstall, digest('e'))).toBeNull();
  expect(permissionChangeRequired(install as unknown as PluginInstall, digest('f'))).toBe('1.0.0');
  const multi = {
    ...install,
    state: 'enabled',
    active_version: '1.0.0',
    versions: {
      '1.0.0': { ...version, installed: true },
      '1.0.1': { ...version, version: '1.0.1', permissions_digest: digest('f'), installed: false },
    },
  };
  expect(permissionChangeRequired(multi as unknown as PluginInstall, digest('e'))).toBe('1.0.1');
});

it('validates optional updatable evidence and rejects incomplete or contradictory updates', async () => {
  localStorage.setItem('token', 'fixture-token');
  const enabled = {
    plugin_id: 'fixture', revision: 2, state: 'enabled', active_version: '1.0.0',
    versions: { '1.0.0': { ...version, installed: true, installed_at_utc_ms: 2 } },
    updatable: true, update_status: 'updatable',
    update: {
      current_version: '1.0.0', candidate_version: '1.1.0', source_id: 'custom',
      archive_sha256: digest('d'), archive_bytes: 11, already_approved: false,
    },
  };
  const fetch = vi.fn()
    .mockResolvedValueOnce(envelope({
      mode: 'plugin_install_state', runner_attached: false, runtime_authorized: false, installs: [enabled],
    }))
    .mockResolvedValueOnce(envelope({
      mode: 'plugin_install_state', runner_attached: false, runtime_authorized: false,
      installs: [{ ...enabled, update: undefined }],
    }))
    .mockResolvedValueOnce(envelope({
      mode: 'plugin_install_state', runner_attached: false, runtime_authorized: false,
      installs: [{ ...enabled, update_status: 'unknown-status' }],
    }))
    .mockResolvedValueOnce(envelope({
      mode: 'plugin_install_state', runner_attached: false, runtime_authorized: false,
      installs: [{ ...enabled, update: { ...enabled.update, archive_bytes: 0 } }],
    }))
    .mockResolvedValueOnce(envelope({
      mode: 'plugin_install_state', runner_attached: false, runtime_authorized: false,
      installs: [{ ...enabled, update: { ...enabled.update, current_version: '0.9.0' } }],
    }))
    .mockResolvedValueOnce(envelope({
      mode: 'plugin_install_state', runner_attached: false, runtime_authorized: false,
      installs: [{ ...enabled, updatable: false, update: enabled.update }],
    }));
  vi.stubGlobal('fetch', fetch);
  const signal = new AbortController().signal;
  await expect(listPluginInstalls(signal)).resolves.toEqual([enabled]);
  for (let index = 0; index < 5; index += 1) {
    await expect(listPluginInstalls(signal)).rejects.toThrow('Invalid plugin install list');
  }
});

it('accepts documented source signature formats and forwards create-only signature_format', async () => {
  const a2a = { ...source, signature_format: 'a2a_task_v1' };
  const fetch = vi.fn()
    .mockResolvedValueOnce(envelope({
      mode: 'plugin_source_configuration', install_approved: false,
      runtime_authorized: false, sources: [source, a2a],
    }))
    .mockResolvedValueOnce(envelope({
      mode: 'plugin_source_configuration', install_approved: false,
      runtime_authorized: false, source: a2a,
    }))
    .mockResolvedValueOnce(envelope({
      mode: 'plugin_source_configuration', install_approved: false,
      runtime_authorized: false, sources: [{ ...source, signature_format: 'future_format' }],
    }));
  vi.stubGlobal('fetch', fetch);
  const signal = new AbortController().signal;
  await expect(listPluginSources(signal)).resolves.toEqual([source, a2a]);
  const keys = [{ key_id: 'release-key', public_key: 'a'.repeat(64) }];
  await expect(savePluginSource('custom', {
    url: source.url, trusted_keys: keys, expected_revision: 0, signature_format: 'a2a_task_v1',
  }, signal)).resolves.toEqual(a2a);
  expect(JSON.parse(fetch.mock.calls[1][1].body as string)).toEqual({
    url: source.url, trusted_keys: keys, expected_revision: 0, signature_format: 'a2a_task_v1',
  });
  await expect(listPluginSources(signal)).rejects.toThrow('Invalid plugin source list');
  await expect(savePluginSource('custom', {
    url: source.url, trusted_keys: [], expected_revision: 0, signature_format: 'detached' as never,
  }, signal)).rejects.toThrow('Invalid plugin source input');
  expect(fetch).toHaveBeenCalledTimes(3);
});

it('accepts feed previews and exposes machine-readable refusal codes', async () => {
  const feedPreview = {
    ...preview, source_id: 'official', feed_candidate: true,
    signature_state: 'unsigned', signature_detail: 'feed_digest_only',
    module_digest_state: 'computed_binding', verification_state: 'unsigned',
  };
  const fetch = vi.fn()
    .mockResolvedValueOnce(envelope({
      mode: 'package_verification_preview', install_approved: false,
      runtime_authorized: false, preview: feedPreview,
    }))
    .mockResolvedValueOnce(Response.json({
      success: false, error: 'Community feed snapshot must be refreshed', code: 'feed_refresh_required',
    }, { status: 409 }))
    .mockResolvedValueOnce(envelope({
      mode: 'package_verification_preview', install_approved: false,
      runtime_authorized: false, preview: { ...feedPreview, feed_candidate: 'yes' },
    }))
    .mockResolvedValueOnce(new Response('not json', { status: 502 }));
  vi.stubGlobal('fetch', fetch);
  const signal = new AbortController().signal;
  const input = {
    plugin_id: 'fixture', version: '1.0.0',
    expected_source_revision: 1, expected_snapshot_revision: 1,
  };
  await expect(verifyPluginRelease('official', input, signal)).resolves.toEqual(feedPreview);
  const failure = await verifyPluginRelease('official', input, signal).catch(error => error);
  expect(failure).toMatchObject({ status: 409, code: 'feed_refresh_required' });
  expect(pluginRequestCode(failure)).toBe('feed_refresh_required');
  expect(pluginRequestCode(new Error('plain'))).toBeUndefined();
  await expect(verifyPluginRelease('official', input, signal)).rejects.toThrow('Invalid plugin verification preview response');
  await expect(verifyPluginRelease('official', input, signal)).rejects.toMatchObject({ status: 502 });
});

it('accepts optional per-install runner flags and rejects non-boolean values', async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(envelope({
      mode: 'plugin_install_state', runner_attached: true, runtime_authorized: false,
      installs: [{ ...install, runner_attached: true, runtime_authorized: false }],
    }))
    .mockResolvedValueOnce(envelope({
      mode: 'plugin_install_state', runner_attached: true, runtime_authorized: false,
      installs: [{ ...install, runner_attached: 'yes' }],
    }))
    .mockResolvedValueOnce(envelope({
      mode: 'plugin_install_state', runner_attached: true, runtime_authorized: false,
      installs: [{ ...install, runtime_authorized: 1 }],
    }));
  vi.stubGlobal('fetch', fetch);
  const signal = new AbortController().signal;
  await expect(listPluginInstalls(signal)).resolves.toEqual([{ ...install, runner_attached: true, runtime_authorized: false }]);
  await expect(listPluginInstalls(signal)).rejects.toThrow('Invalid plugin install list');
  await expect(listPluginInstalls(signal)).rejects.toThrow('Invalid plugin install list');
});

it('accepts up to 128 install records and rejects 129', async () => {
  localStorage.setItem('token', 'fixture-token');
  const rows = (count: number) => Array.from({ length: count }, (_, index) => ({
    plugin_id: `plugin-${index}`, revision: 1, state: 'approved', active_version: null, versions: {},
  }));
  const fetch = vi.fn()
    .mockResolvedValueOnce(envelope({
      mode: 'plugin_install_state', runner_attached: false, runtime_authorized: false, installs: rows(128),
    }))
    .mockResolvedValueOnce(envelope({
      mode: 'plugin_install_state', runner_attached: false, runtime_authorized: false, installs: rows(129),
    }));
  vi.stubGlobal('fetch', fetch);
  const signal = new AbortController().signal;
  await expect(listPluginInstalls(signal)).resolves.toHaveLength(128);
  await expect(listPluginInstalls(signal)).rejects.toThrow('Invalid plugin install list');
});

it('reads a read-only plugin install impact and rejects malformed or drifted envelopes', async () => {
  localStorage.setItem('token', 'fixture-token');
  const impact = {
    plugin_id: 'fixture',
    accounts: { total: 2, eligible: 1, ids: ['acc-1', 'acc-2'] },
    public_aliases: ['gpt-public'],
    routes: [{ channel_id: 'ch-1', name: 'Main', account_count: 2 }],
  };
  const fetch = vi.fn()
    .mockResolvedValueOnce(envelope(impact))
    .mockResolvedValueOnce(envelope({ ...impact, plugin_id: 'other' }))
    .mockResolvedValueOnce(envelope({ ...impact, accounts: { total: 2, eligible: 3, ids: ['acc-1', 'acc-2'] } }))
    .mockResolvedValueOnce(envelope({ ...impact, accounts: { total: 2, eligible: 1, ids: ['acc-1'] } }))
    .mockResolvedValueOnce(envelope({ ...impact, routes: [{ channel_id: 'ch-1', name: 'Main', account_count: -1 }] }));
  vi.stubGlobal('fetch', fetch);
  const signal = new AbortController().signal;
  await expect(pluginInstallImpact('fixture', signal)).resolves.toEqual(impact);
  expect(fetch.mock.calls[0][0]).toBe('/api/plugins/installs/fixture/impact');
  expect(fetch.mock.calls[0][1]?.method).toBe('GET');
  await expect(pluginInstallImpact('fixture', signal)).rejects.toThrow('Invalid plugin install impact response');
  await expect(pluginInstallImpact('fixture', signal)).rejects.toThrow('Invalid plugin install impact response');
  await expect(pluginInstallImpact('fixture', signal)).rejects.toThrow('Invalid plugin install impact response');
  await expect(pluginInstallImpact('fixture', signal)).rejects.toThrow('Invalid plugin install impact response');
  await expect(pluginInstallImpact('Bad Id', signal)).rejects.toThrow('Invalid plugin install impact input');
  expect(fetch).toHaveBeenCalledTimes(5);
});

it('does not claim a successful reload on ambiguous receipts', async () => {
  const receipt = { id: 'fixture', reloaded: true, runner_attached: true, runtime_authorized: true, error: null };
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  for (const changes of [
    { id: 'other' }, { id: undefined }, { runner_attached: false }, { runtime_authorized: undefined }, { error: 'failed' },
  ]) {
    fetch.mockResolvedValueOnce(envelope({ ...receipt, ...changes }));
    await expect(reloadPlugin('fixture')).rejects.toThrow('Invalid plugin reload response');
  }
  fetch.mockResolvedValueOnce(envelope(receipt));
  expect(await reloadPlugin('fixture')).toEqual(receipt);
});

it('keeps missing startup counters unknown and rejects inconsistent states', async () => {
  const ready = { id: 'fixture', version: '1', state: 'ready', ready: true, family: 'agent_wasm' };
  const fetch = vi.fn().mockResolvedValueOnce(envelope({ items: [
    { ...ready, consecutiveFailures: 0 }, { ...ready, state: 'failed' }, { ...ready, version: '' },
  ] })).mockResolvedValueOnce(envelope({}));
  vi.stubGlobal('fetch', fetch);
  expect(await getPluginStartup()).toEqual([{ ...ready, error: null, activeLeases: null, consecutiveFailures: 0 }]);
  await expect(getPluginStartup()).rejects.toThrow('Invalid plugin startup response');
});
