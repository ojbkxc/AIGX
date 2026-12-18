import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import PluginAccountPreEnrollments, { readPublicationBlockers } from './PluginAccountPreEnrollments';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (value: string) => value }) }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('plugin catalog publication blockers', () => {
  it('renders the recognized reasons once without echoing arbitrary data', () => {
    expect(readPublicationBlockers([
      'runner_unavailable', 'toString', '<unknown>', 'runner_unavailable',
      'validation_missing', 'shared_authority_unavailable', null,
    ])).toEqual(['runner_unavailable', 'validation_missing', 'shared_authority_unavailable']);
  });

  it('accepts older responses with no reasons without implying readiness', () => {
    expect(readPublicationBlockers(undefined)).toEqual([]);
    expect(readPublicationBlockers('runner_unavailable')).toEqual([]);
  });
});

describe('plugin account lifecycle', () => {
  it('shows each account’s exact package and login state without exposing credential actions', async () => {
    const source = {
      id: 'agent2api-wasm-atomcode', version: '0.1.0-beta.2', target: 'wasm32-unknown-unknown',
      catalog_sha256: 'a'.repeat(64), archive_sha256: 'b'.repeat(64), archive_bytes: 1234,
    };
    const first = {
      id: '00000000-0000-4000-8000-000000000001', instance_id: '00000000-0000-4000-8000-000000000003',
      revision: 1, status: 'pre_enrolled', runtime_authorized: false, source_lock: source,
    };
    const second = {
      ...first, id: '00000000-0000-4000-8000-000000000002', revision: 2, status: 'revoked',
      source_lock: { ...source, archive_sha256: 'c'.repeat(64) },
    };
    const fetch = vi.fn(async () => ({
      ok: true, status: 200, json: async () => ({ success: true, data: { accounts: [first, second] } }),
    }));
    vi.stubGlobal('fetch', fetch);
    render(<PluginAccountPreEnrollments />);
    const row = (await screen.findByText(first.id)).closest('li')!;
    const revokedRow = screen.getByText(second.id).closest('li')!;
    fireEvent.click(within(row).getByText('账号详情'));
    fireEvent.click(within(revokedRow).getByText('账号详情'));
    expect(within(row).getByText(source.archive_sha256)).toBeTruthy();
    expect(within(row).getByText('仅预登记，未保存凭据，尚不能登录或刷新。')).toBeTruthy();
    expect(within(revokedRow).getByText(second.source_lock.archive_sha256)).toBeTruthy();
    expect(within(revokedRow).getByText('预登记已撤销，无法用于登录或刷新凭据。')).toBeTruthy();
    expect(within(row).getByRole('button', { name: '撤销预登记' })).toBeTruthy();
    expect(within(revokedRow).queryByRole('button')).toBeNull();
    expect(screen.queryByRole('button', { name: /登录|刷新凭据/ })).toBeNull();
    expect(fetch.mock.calls).toHaveLength(1);
    expect(fetch).toHaveBeenCalledWith('/api/plugins/accounts/pre-enrollments', expect.objectContaining({ method: 'GET' }));
  });
});
