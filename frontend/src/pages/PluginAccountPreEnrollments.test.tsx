import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import PluginAccountPreEnrollments, { readPublicationBlockers } from './PluginAccountPreEnrollments';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (value: string) => value }) }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('plugin catalog publication blockers', () => {
  it('renders the recognized reasons once without echoing arbitrary data', () => {
    expect(readPublicationBlockers([
      'catalog_stale', 'toString', '<unknown>', 'catalog_stale',
      'alias_binding_missing', 'account_binding_missing', 'model_not_approved',
      'review_revoked', 'not_staged', 'runner_unavailable', 'validation_missing',
      'shared_authority_unavailable', null,
    ])).toEqual([
      'catalog_stale', 'alias_binding_missing', 'account_binding_missing',
      'model_not_approved', 'review_revoked', 'not_staged', 'runner_unavailable',
      'validation_missing', 'shared_authority_unavailable',
    ]);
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

  it('shows the route preflight and requires explicit review before publishing', async () => {
    const source = {
      id: 'agent2api-wasm-atomcode', version: '0.1.0-beta.2', target: 'wasm32-unknown-unknown',
      catalog_sha256: 'a'.repeat(64), archive_sha256: 'b'.repeat(64), archive_bytes: 1234,
    };
    const account = {
      id: '00000000-0000-4000-8000-000000000001', instance_id: '00000000-0000-4000-8000-000000000003',
      revision: 1, status: 'pre_enrolled', runtime_authorized: false, source_lock: source,
    };
    let catalog: Record<string, unknown> = {
      instance_id: account.instance_id, account_id: account.id, account_revision: 1,
      source_lock: source, catalog_revision: 1, model_ids: ['m1'], origin: 'manual_staging',
      state: 'draft', approved_model_ids: [], approved_aliases: [], sync_state: 'manual', sync_error: null,
      route_preflight: [{ model_id: 'm1', route_eligible: false, reason: 'model_not_approved' }],
      publication_blockers: ['model_not_approved'], published: false, customer_visible: false,
      route_eligible: false, route_version: 0, published_models: [],
    };
    const data = (value: unknown) => ({ success: true, data: value });
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/plugins/accounts/pre-enrollments') {
        return { ok: true, status: 200, json: async () => data({ accounts: [account] }) };
      }
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
      if (url === `/api/plugins/accounts/pre-enrollments/${account.id}/catalog` && init?.method === 'POST' && body?.action === 'approve') {
        catalog = {
          ...catalog,
          catalog_revision: 2, state: 'approved', approved_model_ids: body.model_ids,
          approved_aliases: body.aliases, publication_blockers: [],
          route_preflight: [{ model_id: 'm1', route_eligible: false, reason: 'publication_blocked' }],
        };
        return { ok: true, status: 200, json: async () => data({ catalog }) };
      }
      if (url === `/api/plugins/accounts/pre-enrollments/${account.id}/catalog` && init?.method === 'POST' && body?.action === 'publish') {
        catalog = {
          ...catalog,
          catalog_revision: 3, published: true, customer_visible: true, route_eligible: true,
          route_version: 1,
          route_preflight: [{ model_id: 'm1', route_eligible: true, reason: 'eligible' }],
          published_models: [{ public_model: 'm1', model_id: 'm1', account_id: account.id }],
        };
        return { ok: true, status: 200, json: async () => data({ catalog }) };
      }
      if (url === `/api/plugins/accounts/pre-enrollments/${account.id}/catalog`) {
        return { ok: true, status: 200, json: async () => data({ catalog }) };
      }
      throw new Error(`unexpected request: ${url}`);
    });
    vi.stubGlobal('fetch', fetch);
    render(<PluginAccountPreEnrollments />);
    const row = (await screen.findByText(account.id)).closest('li')!;
    fireEvent.click(within(row).getByText('模型草稿'));
    const bind = await within(row).findByRole('checkbox', { name: /我已审核模型/ });
    expect(within(row).getByRole('list', { name: '逐模型路由预演' }).textContent).toContain('模型未审核通过');
    const publishButton = within(row).getByRole('button', { name: '发布模型' });
    expect((publishButton as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(bind);
    fireEvent.click(within(row).getByRole('button', { name: '保存审核' }));
    await vi.waitFor(() => expect(
      within(row).getByRole('list', { name: '逐模型路由预演' }).textContent,
    ).toContain('发布条件未就绪'));
    await vi.waitFor(() => expect((within(row).getByRole('button', { name: '发布模型' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(within(row).getByRole('button', { name: '发布模型' }));
    await vi.waitFor(() => expect(
      within(row).getByRole('list', { name: '逐模型路由预演' }).textContent,
    ).toContain('可参与路由'));
    expect((within(row).getByRole('button', { name: '下架模型' }) as HTMLButtonElement).disabled).toBe(false);
    const approveCall = fetch.mock.calls.find(([url, init]) =>
      url === `/api/plugins/accounts/pre-enrollments/${account.id}/catalog` && init?.method === 'POST' &&
      JSON.parse(String(init.body)).action === 'approve')!;
    const approveBody = JSON.parse(String(approveCall[1]?.body));
    expect(approveBody.account_id).toBe(account.id);
    expect(approveBody.model_ids).toEqual(['m1']);
    expect(approveBody.aliases).toEqual([{ alias: 'm1', model_id: 'm1' }]);
  });
});
