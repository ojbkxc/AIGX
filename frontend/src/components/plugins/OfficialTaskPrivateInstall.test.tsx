import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { Review, Target } from '../../api/officialTaskCustody';
import OfficialTaskPrivateInstall, { PrivateInstallEligibility } from './OfficialTaskPrivateInstall';

vi.mock('react-i18next', async () => {
  const { default: english } = await import('../../i18n/en.json');
  return { useTranslation: () => ({ t: (key: string) => (english as Record<string, string>)[key] ?? key }) };
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const h = (n: string) => n.repeat(64);
const target: Target = { source: 'official', bytes: 16, candidate: { plugin_id: 'fixture', version: '1.2.3',
  release_ref: 'v1.2.3', archive_sha256: h('a'), expected_source_revision: 1, expected_snapshot_revision: 2,
  expected_catalog_sha256: h('b') } };
const permissions = { domains: [], requires: [], origins: [], helpers: [], additional_fields: [],
  roots: {}, notify: false, captcha: false, uninspected_permission_fields: 0 };
const approved: Review = { stageHash: h('c'), module: h('d'), permissionsHash: h('e'),
  keyId: 'fixture-key', keyHash: h('f'), revision: 1, permissions };
const binding = { format: 'a2a_task_publisher_bound_v1', source_id: 'official', source_revision: 1,
  snapshot_revision: 2, catalog_sha256: h('b'), plugin_id: 'fixture', version: '1.2.3', release_ref: 'v1.2.3',
  archive_sha256: h('a'), archive_bytes: 16, module_sha256: h('d'), module_bytes: 8,
  permissions_sha256: h('e'), publisher_key_id: 'fixture-key', publisher_key_sha256: h('f') };
const response = { mode: 'official_a2a_task_private_install_review_read_only', install_enabled: false,
  runtime_authorized: false, review: { stage_sha256: h('c'), receipt_sha256: h('1'),
    approval_revision: 1, install_revision: 0, binding, permissions } };
const props = () => ({ enabled: true, target, approved, adapter: { review: vi.fn(async () => response),
  install: vi.fn(async (_body: unknown, _signal: AbortSignal) => { throw Object.assign(new Error('stale'), { status: 409 }); }) } });
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
it('requires opt-in and never opens a request during render', () => {
  const p = props();
  const { rerender } = render(<OfficialTaskPrivateInstall {...p} enabled={false}/>);
  expect(screen.queryByRole('region')).toBeNull();
  rerender(<OfficialTaskPrivateInstall {...p}/>);
  expect(screen.getByRole('region')).toBeTruthy();
  expect(p.adapter.review).not.toHaveBeenCalled();
});
it('confirms the exact receipt once and clears approval on stale CAS', async () => {
  const p = props();
  render(<OfficialTaskPrivateInstall {...p}/>);
  click('Review disabled installation');
  const button = await screen.findByRole<HTMLButtonElement>('button', { name: 'Record disabled installation' });
  expect(button.disabled).toBe(true);
  fireEvent.click(screen.getByRole('checkbox'));
  click('Record disabled installation');
  expect((await screen.findByRole('alert')).textContent).toContain('nothing was retried');
  expect(screen.queryByRole('checkbox')).toBeNull();
  expect(p.adapter.install).toHaveBeenCalledTimes(1);
  expect(p.adapter.install.mock.calls[0]?.[0]).toEqual({ candidate: target.candidate,
    expected_receipt_sha256: h('1'), expected_stage_sha256: h('c'), expected_permissions_sha256: h('e'),
    expected_approval_revision: 1, expected_install_revision: 0, confirm_install: true });
});
it('does not surface confirmation for another exact release', async () => {
  const p = props();
  const { rerender } = render(<OfficialTaskPrivateInstall {...p}/>);
  click('Review disabled installation');
  await screen.findByRole('checkbox');
  rerender(<OfficialTaskPrivateInstall {...p} target={{ ...target, candidate: { ...target.candidate, version: '1.2.4' } }}/>);
  expect(screen.queryByRole('checkbox')).toBeNull();
  click('Review disabled installation');
  await screen.findByRole('alert');
  expect(screen.queryByRole('checkbox')).toBeNull();
});

it('mounts only after an explicit exact ready response and never retries a refusal', async () => {
  const fetcher = vi.fn()
    .mockResolvedValueOnce(Response.json({ success: false }, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ success: true, data: { ...response, runtime_authorized: true } }))
    .mockResolvedValueOnce(Response.json({ success: true, data: response }));
  vi.stubGlobal('fetch', fetcher);
  render(<PrivateInstallEligibility target={target} approved={approved}/>);
  expect(fetcher).not.toHaveBeenCalled();
  const check = 'Check private disabled install eligibility';
  for (const count of [1, 2]) {
    click(check);
    await screen.findByRole('alert');
    expect(fetcher).toHaveBeenCalledTimes(count);
    expect(screen.queryByRole('region', { name: 'Private disabled installation' })).toBeNull();
  }
  click(check);
  await screen.findByRole('region', { name: 'Private disabled installation' });
  expect(fetcher).toHaveBeenCalledTimes(3);
  expect(fetcher.mock.calls[2][0]).toContain('/api/plugins/sources/official/upstream-task/install-review');
  expect(JSON.parse(fetcher.mock.calls[2][1].body)).toEqual(target.candidate);
});
