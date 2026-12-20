import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import SourcesPanel from './SourcesPanel';
import { envelope, errorResponse, installFetch, sourceFixture } from './workspaceTestFixtures';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (value: string, values?: Record<string, unknown> | string) => {
      if (typeof values === 'string') return values;
      if (!values) return value;
      return Object.entries(values).reduce((text, [key, item]) => text.replace(`{{${key}}}`, String(item)), value);
    },
  }),
}));

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('SourcesPanel', () => {
  it('lists sources and saves a new source with the real PUT contract', async () => {
    let saved = false;
    let putBody: unknown;
    const newSource = {
      id: 'new-source', url: 'https://new.example.test/catalog.json', revision: 1,
      trusted_keys: [{ key_id: 'k1', public_key: 'b'.repeat(64) }], snapshot: null,
    };
    vi.stubGlobal('fetch', installFetch((url, init) => {
      if (url === '/api/plugins/sources' && (init?.method ?? 'GET') === 'GET') {
        return envelope({
          mode: 'plugin_source_configuration', install_approved: false, runtime_authorized: false,
          sources: saved ? [sourceFixture, newSource] : [sourceFixture],
        });
      }
      if (url === '/api/plugins/sources/new-source' && init?.method === 'PUT') {
        saved = true;
        putBody = JSON.parse(String(init.body));
        return envelope({ mode: 'plugin_source_configuration', install_approved: false, runtime_authorized: false, source: newSource });
      }
      return undefined;
    }));
    render(<SourcesPanel rail="providers" onRailChange={vi.fn()} onOpenPanel={vi.fn()} />);

    expect(await screen.findByText('custom')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('插件源标识'), { target: { value: 'new-source' } });
    fireEvent.change(screen.getByLabelText('HTTPS 目录地址'), { target: { value: 'https://new.example.test/catalog.json' } });
    fireEvent.change(screen.getByLabelText('可信公钥（每行 key_id=公钥）'), { target: { value: `k1=${'b'.repeat(64)}` } });
    fireEvent.click(screen.getByRole('button', { name: '保存插件源' }));

    expect(await screen.findByText('已保存插件源配置。')).toBeTruthy();
    expect(putBody).toEqual({
      url: 'https://new.example.test/catalog.json',
      trusted_keys: [{ key_id: 'k1', public_key: 'b'.repeat(64) }],
      expected_revision: 0,
    });
    expect(await screen.findByText('new-source')).toBeTruthy();
  });

  it('refreshes and removes a source using expected_revision', async () => {
    let removed = false;
    let refreshBody: unknown;
    let deleteBody: unknown;
    vi.stubGlobal('fetch', installFetch((url, init) => {
      const method = init?.method ?? 'GET';
      if (url === '/api/plugins/sources' && method === 'GET') {
        return envelope({
          mode: 'plugin_source_configuration', install_approved: false, runtime_authorized: false,
          sources: removed ? [] : [sourceFixture],
        });
      }
      if (url === '/api/plugins/sources/custom/refresh' && method === 'POST') {
        refreshBody = JSON.parse(String(init?.body));
        return envelope({ mode: 'plugin_source_catalog_snapshot', install_approved: false, runtime_authorized: false, source: sourceFixture });
      }
      if (url === '/api/plugins/sources/custom' && method === 'DELETE') {
        deleteBody = JSON.parse(String(init?.body));
        removed = true;
        return envelope({ mode: 'plugin_source_configuration', removed: true, install_approved: false, runtime_authorized: false, source: sourceFixture });
      }
      return undefined;
    }));
    render(<SourcesPanel rail="providers" onRailChange={vi.fn()} onOpenPanel={vi.fn()} />);

    await screen.findByText('custom');
    fireEvent.click(screen.getByRole('button', { name: '刷新目录' }));
    expect(await screen.findByText('目录快照已刷新。')).toBeTruthy();
    expect(refreshBody).toEqual({ expected_revision: 1 });

    fireEvent.click(screen.getByRole('button', { name: '移除插件源' }));
    expect(screen.getByText(/确认移除插件源 custom？/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '确认移除插件源' }));
    expect(await screen.findByText('已移除插件源。')).toBeTruthy();
    expect(deleteBody).toEqual({ expected_revision: 1 });
    await waitFor(() => expect(screen.getByText('没有已配置的插件源。请先添加 HTTPS 插件源。')).toBeTruthy());
  });

  it('rejects invalid source input before calling the backend', async () => {
    const fetch = installFetch(url => (url === '/api/plugins/sources'
      ? envelope({ mode: 'plugin_source_configuration', install_approved: false, runtime_authorized: false, sources: [] })
      : undefined));
    vi.stubGlobal('fetch', fetch);
    render(<SourcesPanel rail="providers" onRailChange={vi.fn()} onOpenPanel={vi.fn()} />);

    await screen.findByText('没有已配置的插件源。请先添加 HTTPS 插件源。');
    fireEvent.change(screen.getByLabelText('插件源标识'), { target: { value: 'Bad Id' } });
    fireEvent.change(screen.getByLabelText('HTTPS 目录地址'), { target: { value: 'https://new.example.test/catalog.json' } });
    fireEvent.click(screen.getByRole('button', { name: '保存插件源' }));
    expect(await screen.findByText('请输入有效的插件源标识（小写字母、数字和连字符）。')).toBeTruthy();

    fireEvent.change(screen.getByLabelText('插件源标识'), { target: { value: 'good-id' } });
    fireEvent.change(screen.getByLabelText('可信公钥（每行 key_id=公钥）'), { target: { value: 'bad-line-without-equals' } });
    fireEvent.click(screen.getByRole('button', { name: '保存插件源' }));
    expect(await screen.findByText('可信公钥格式无效（每行 key_id=公钥，最多 8 个）。')).toBeTruthy();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('surfaces 409 conflicts from the backend', async () => {
    vi.stubGlobal('fetch', installFetch((url, init) => {
      if (url === '/api/plugins/sources' && (init?.method ?? 'GET') === 'GET') {
        return envelope({ mode: 'plugin_source_configuration', install_approved: false, runtime_authorized: false, sources: [sourceFixture] });
      }
      if (url === '/api/plugins/sources/custom/refresh' && init?.method === 'POST') return errorResponse(409);
      return undefined;
    }));
    render(<SourcesPanel rail="providers" onRailChange={vi.fn()} onOpenPanel={vi.fn()} />);
    await screen.findByText('custom');
    fireEvent.click(screen.getByRole('button', { name: '刷新目录' }));
    expect(await screen.findByText('插件源修订号已变化，或仍有插件引用此源，请刷新后重试。')).toBeTruthy();
  });
});
