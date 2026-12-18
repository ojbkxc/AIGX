import { afterEach, expect, it, vi } from 'vitest';
import { checkCodeArtsPreviewEvidence, listPluginSourceLocks, matchPluginSource, previewPluginFile, savePluginSourceLock } from './pluginPreview';

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.removeItem('token');
});

it('matches only explicit local artifacts against one pinned catalog and exact release', async () => {
  localStorage.setItem('token', 'fixture-token');
  const catalog = new File(['catalog'], 'private-catalog.json');
  const archive = new File(['archive'], 'private-package.zip');
  const pin = 'a'.repeat(64);
  const matched = {
    id: 'fixture', version: '1.2.3-RC', target: 'wasm32-unknown-unknown', catalog_sha256: pin,
    archive_sha256: 'b'.repeat(64), archive_bytes: archive.size,
  };
  const reply = (value: unknown) => Response.json({ success: true, data: {
    mode: 'offline_catalog_consistency', publisher_signature: 'not_checked',
    runtime_compatibility: 'not_checked', authorization: 'not_granted', matched: value,
  } });
  const fetch = vi.fn().mockResolvedValueOnce(reply(matched))
    .mockResolvedValueOnce(reply({ ...matched, archive_bytes: 1 }))
    .mockResolvedValueOnce(new Response('untrusted server detail', { status: 422 }));
  vi.stubGlobal('fetch', fetch);
  const signal = new AbortController().signal;
  const input = { catalog, archive, id: ' fixture ', version: ' 1.2.3-RC ', pin: pin.toUpperCase() };
  await expect(matchPluginSource({ ...input, pin: '' }, signal)).rejects.toThrow('Invalid source match input');
  expect(fetch).not.toHaveBeenCalled();
  await expect(matchPluginSource(input, signal)).resolves.toEqual(matched);
  const [path, init] = fetch.mock.calls[0] as [string, RequestInit];
  expect(path).toBe('/api/plugins/package/source-match');
  expect(init).toMatchObject({ method: 'POST', signal, credentials: 'same-origin', redirect: 'error', cache: 'no-store',
    headers: { Authorization: 'Bearer fixture-token', 'X-Plugin-Id': 'fixture',
      'X-Plugin-Version': '1.2.3-RC', 'X-Plugin-Catalog-Sha256': pin } });
  expect(new Headers(init.headers).has('content-type')).toBe(false);
  expect(Array.from((init.body as FormData).entries()).map(([key, value]) =>
    [key, typeof value === 'string' ? value : value.name])).toEqual([['catalog', 'catalog.json'], ['package', 'package.zip']]);
  await expect(matchPluginSource(input, signal)).rejects.toThrow('Invalid plugin source match response');
  await expect(matchPluginSource(input, signal)).rejects.toMatchObject({ status: 422, message: 'Plugin source match request failed' });
});

it('keeps saving and listing source evidence explicit and validates server authority fields', async () => {
  const signal = new AbortController().signal;
  const input = { catalog: new File(['{}'], 'catalog.json'), archive: new File(['zip'], 'package.zip'),
    id: 'fixture', version: '1.0.0', pin: 'a'.repeat(64) };
  const lock = { id: input.id, version: input.version, target: 'wasm32-unknown-unknown',
    catalog_sha256: input.pin, archive_sha256: 'c'.repeat(64), archive_bytes: 3 };
  const evidence = (data: Record<string, unknown>) =>
    Response.json({ success: true, data: { mode: 'offline_source_evidence', ...data } });
  const authorities = { publisher_signature: 'not_checked', runtime_compatibility: 'not_checked', authorization: 'not_granted' };
  const fetch = vi.fn().mockResolvedValueOnce(evidence({ ...authorities, lock }))
    .mockResolvedValueOnce(evidence({ locks: [lock] }))
    .mockResolvedValueOnce(evidence({ ...authorities, authorization: 'granted', lock }));
  vi.stubGlobal('fetch', fetch);
  await expect(savePluginSourceLock({ ...input, id: 'other' }, lock, signal)).rejects.toThrow('checked before saving');
  expect(fetch).toHaveBeenCalledTimes(0);
  await expect(savePluginSourceLock(input, lock, signal)).resolves.toEqual(lock);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenNthCalledWith(1, '/api/plugins/package/source-locks', expect.objectContaining({ method: 'POST' }));
  await expect(listPluginSourceLocks(signal)).resolves.toEqual([lock]);
  expect(fetch).toHaveBeenNthCalledWith(2, '/api/plugins/package/source-locks', expect.objectContaining({ method: 'GET' }));
  await expect(savePluginSourceLock(input, lock, signal)).rejects.toThrow('Invalid plugin source match response');
});

it('sends raw ZIP bytes and optional checksum only to the fixed first-party endpoint', async () => {
  localStorage.setItem('token', 'fixture-token');
  const inspection = { sha256: 'b'.repeat(64), expectedDigest: 'mismatch', layout: 'not_checked',
    pack: null, permissions: null, findings: [] };
  const fetch = vi.fn().mockResolvedValue(Response.json({
    success: true, data: { mode: 'offline_archive_inspection', inspection },
  }));
  vi.stubGlobal('fetch', fetch);
  const file = new File(['fixture-bytes'], 'fixture.zip');
  const signal = new AbortController().signal;
  await expect(previewPluginFile('package', file, 'a'.repeat(64), signal))
    .resolves.toEqual({ kind: 'package', inspection });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledWith('/api/plugins/package/inspect', {
    method: 'POST', body: file, headers: {
      Authorization: 'Bearer fixture-token',
      'Content-Type': 'application/zip', 'X-Plugin-Sha256': 'a'.repeat(64),
    }, signal, credentials: 'same-origin', redirect: 'error', cache: 'no-store',
  });
});

it('uses raw JSON upload without checksum and rejects unexpected success envelopes', async () => {
  const fetch = vi.fn().mockResolvedValue(Response.json({
    success: true, data: { mode: 'offline_archive_inspection' },
  }));
  vi.stubGlobal('fetch', fetch);
  const file = new File(['{}'], 'fixture.json');
  const signal = new AbortController().signal;
  await expect(previewPluginFile('catalog', file, 'a'.repeat(64), signal)).rejects.toThrow('Invalid plugin preview response');
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledWith('/api/plugins/catalog/preview', {
    method: 'POST', body: file, headers: { 'Content-Type': 'application/json' },
    signal, credentials: 'same-origin', redirect: 'error', cache: 'no-store',
  });
});

it('preserves a server cap status without displaying a raw proxy response', async () => {
  const fetch = vi.fn().mockResolvedValue(new Response('<html>private body</html>', { status: 413 }));
  vi.stubGlobal('fetch', fetch);
  const file = new File(['{}'], 'fixture.json');
  await expect(previewPluginFile('catalog', file, '', new AbortController().signal))
    .rejects.toMatchObject({ status: 413, message: 'Plugin preview request failed' });
});

it('sends explicit scheduled task and collector kinds and preserves checksum semantics', async () => {
  const fetch = vi.fn().mockImplementation(() => Response.json({
    success: true, data: { mode: 'offline_archive_inspection', inspection: {
      sha256: 'b'.repeat(64), expectedDigest: 'not_supplied', layout: 'rejected',
      pack: null, permissions: null, findings: ['invalid_archive'],
    } },
  }));
  vi.stubGlobal('fetch', fetch);
  for (const kind of ['scheduled_task', 'local_collector'] as const) {
    const digest = 'c'.repeat(64);
    await expect(previewPluginFile(kind, new File(['inert'], 'fixture.zip'), digest, new AbortController().signal))
      .resolves.toMatchObject({ kind: 'package' });
    expect(fetch).toHaveBeenLastCalledWith('/api/plugins/package/inspect', expect.objectContaining({
      headers: { 'Content-Type': 'application/zip', 'X-Plugin-Package-Kind': kind, 'X-Plugin-Sha256': digest },
    }));
  }
});

it('uses raw first-party JSON and no digest for a script manifest', async () => {
  const preview = { name: '@fixture/package', version: '1.0.0', candidates: [{ source: 'main', path: 'dist/main.js' }] };
  const fetch = vi.fn().mockResolvedValue(Response.json({ success: true, data: {
    mode: 'script_manifest_metadata_only', entry_existence: 'not_checked', runtime_compatibility: 'not_checked', preview,
  } }));
  vi.stubGlobal('fetch', fetch);
  const file = new File(['{}'], 'package.json');
  const signal = new AbortController().signal;
  await expect(previewPluginFile('script_manifest', file, 'a'.repeat(64), signal)).resolves.toEqual({ kind: 'script_manifest', preview });
  expect(fetch).toHaveBeenCalledWith('/api/plugins/script/manifest/preview', {
    method: 'POST', body: file, headers: { 'Content-Type': 'application/json' },
    signal, credentials: 'same-origin', redirect: 'error', cache: 'no-store',
  });
});

it('accepts only fixed read-only CodeArts evidence, never a runnable claim', async () => {
  localStorage.setItem('token', 'fixture-token');
  const data = {
    id: 'agent2api-wasm-codearts', version: '0.1.0-beta.1',
    status: 'evidence_verified_runner_unavailable',
  };
  const reply = (value: typeof data) => Response.json({ success: true, data: value });
  const fetch = vi.fn().mockResolvedValueOnce(reply(data))
    .mockResolvedValueOnce(reply({ ...data, status: 'runnable' }))
    .mockResolvedValueOnce(reply({ ...data, version: '1.0.0' }))
    .mockResolvedValueOnce(new Response('hidden server details', { status: 501 }));
  vi.stubGlobal('fetch', fetch);
  const signal = new AbortController().signal;
  await expect(checkCodeArtsPreviewEvidence(signal)).resolves.toBe(data.status);
  expect(fetch).toHaveBeenNthCalledWith(1, '/api/plugins/previews/codearts/evidence', {
    method: 'GET', signal, credentials: 'same-origin', redirect: 'error', cache: 'no-store',
    headers: { Authorization: 'Bearer fixture-token' },
  });
  await expect(checkCodeArtsPreviewEvidence(signal)).rejects.toThrow('Invalid CodeArts preview evidence');
  await expect(checkCodeArtsPreviewEvidence(signal)).rejects.toThrow('Invalid CodeArts preview evidence');
  await expect(checkCodeArtsPreviewEvidence(signal)).rejects.toMatchObject({ status: 501 });
});
