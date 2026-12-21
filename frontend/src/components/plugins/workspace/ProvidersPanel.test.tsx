import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ProvidersPanel from './ProvidersPanel';
import {
  discoverySourceFixture,
  envelope,
  errorResponse,
  installFetch,
  magpieCatalogFixture,
  sourceFixture,
  updatableInstall,
} from './workspaceTestFixtures';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: 'zh' },
    t: (value: string, values?: Record<string, unknown> | string) => {
      if (typeof values === 'string') return values;
      if (!values) return value;
      return Object.entries(values).reduce((text, [key, item]) => text.replace(`{{${key}}}`, String(item)), value);
    },
  }),
}));

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const emptyMagpieCatalog = {
  ...magpieCatalogFixture,
  counts: { total: 0, official: 0, recommended: 0, community: 0, installable: 0 },
  entries: [],
};

function panelFetch(handlers: {
  sources?: () => Response;
  installs?: () => Response;
  magpie?: () => Response;
  refresh?: () => Response;
}) {
  return installFetch((url, init) => {
    if (url === '/api/plugins/sources') return (handlers.sources ?? (() => envelope({
      mode: 'plugin_source_configuration', install_approved: false, runtime_authorized: false, sources: [sourceFixture],
    })))();
    if (url === '/api/plugins/installs') return (handlers.installs ?? (() => envelope({
      mode: 'plugin_install_state', runner_attached: false, runtime_authorized: false, installs: [],
    })))();
    if (url === '/api/plugins/magpie/catalog') return (handlers.magpie ?? (() => envelope(emptyMagpieCatalog)))();
    if (url === '/api/plugins/magpie/catalog/refresh' && init?.method === 'POST') {
      return (handlers.refresh ?? (() => envelope(magpieCatalogFixture)))();
    }
    return undefined;
  });
}

describe('ProvidersPanel', () => {
  it('builds marketplace rows from real source snapshots and installs', async () => {
    vi.stubGlobal('fetch', installFetch(url => {
      if (url === '/api/plugins/sources') {
        return envelope({
          mode: 'plugin_source_configuration', install_approved: false, runtime_authorized: false,
          sources: [sourceFixture, discoverySourceFixture],
        });
      }
      if (url === '/api/plugins/installs') {
        return envelope({
          mode: 'plugin_install_state', runner_attached: false, runtime_authorized: false,
          installs: [updatableInstall],
        });
      }
      if (url === '/api/plugins/magpie/catalog') return envelope(emptyMagpieCatalog);
      return undefined;
    }));
    const onOpenPanel = vi.fn();
    render(<ProvidersPanel rail="providers" onRailChange={vi.fn()} onOpenPanel={onOpenPanel} />);

    expect(await screen.findByText('目录条目 2')).toBeTruthy();
    expect(screen.getByText('已安装 1')).toBeTruthy();
    expect(screen.getByText('可更新 1')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Provider One' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'A2A Provider' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Provider One' }));
    const detail = await screen.findByRole('region', { name: '所选提供商插件' });
    expect(detail.textContent).toContain('provider-one');
    expect(detail.textContent).toContain('已安装');
    expect(detail.textContent).toContain('可更新');
    expect(detail.textContent).toContain('1.0.0, 1.0.1');
    const link = screen.getByRole('link', { name: '在安装管理页打开详情' });
    expect(link.getAttribute('href')).toBe('/plugin-installations?ecosystem=custom&source=custom&entry=provider-one');
    const cta = screen.getByRole('link', { name: '校验并安装' });
    expect(cta.getAttribute('href')).toBe('/plugin-installations?ecosystem=custom&source=custom&entry=provider-one');
    expect(cta.className).toContain('btn-primary');

    fireEvent.click(screen.getByRole('button', { name: /自定义源/ }));
    fireEvent.click(screen.getByRole('button', { name: '管理自定义源' }));
    expect(onOpenPanel).toHaveBeenCalledWith('sources');
  });

  it('shows only genuinely installable feed versions and deep-links to the install page', async () => {
    const sha = 'c'.repeat(64);
    const feedSource = {
      ...sourceFixture,
      id: 'official-feed',
      url: 'https://cdn.agent2api.dev/agent2api/feeds/plugins/catalog.json',
      snapshot: {
        ...sourceFixture.snapshot!,
        entries: [],
        upstream_discovery: {
          feed_kind: 'official',
          packages: [{
            id: 'pkg-a2a', name: 'Feed Provider', family: 'agent', enabled: true, status: 'listed_only',
            releases: [
              { release_ref: 'v1', prerelease: false, artifact: { version: '1.2.3', target: 'wasm32-unknown-unknown', sha256: sha, size: 10 } },
              { release_ref: 'v2', prerelease: false },
            ],
          }],
        },
      },
    };
    vi.stubGlobal('fetch', panelFetch({
      sources: () => envelope({ mode: 'plugin_source_configuration', install_approved: false, runtime_authorized: false, sources: [feedSource] }),
    }));
    render(<ProvidersPanel rail="providers" onRailChange={vi.fn()} onOpenPanel={vi.fn()} />);

    fireEvent.click(await screen.findByRole('button', { name: 'Feed Provider' }));
    const detail = await screen.findByRole('region', { name: '所选提供商插件' });
    expect(detail.textContent).toContain('可安装版本');
    expect(detail.textContent).toContain('1.2.3');
    expect(detail.textContent).not.toContain('v2');
    expect(screen.getByRole('link', { name: '校验并安装' }).getAttribute('href'))
      .toBe('/plugin-installations?ecosystem=a2a&source=official-feed&entry=pkg-a2a');
  });

  it('merges the Magpie catalog into the unified gallery with tier counts, search, sort and an honest blocked install', async () => {
    const fetch = panelFetch({
      sources: () => envelope({
        mode: 'plugin_source_configuration', install_approved: false, runtime_authorized: false,
        sources: [sourceFixture, discoverySourceFixture],
      }),
      installs: () => envelope({
        mode: 'plugin_install_state', runner_attached: false, runtime_authorized: false, installs: [updatableInstall],
      }),
      magpie: () => envelope(magpieCatalogFixture),
    });
    vi.stubGlobal('fetch', fetch);
    render(<ProvidersPanel rail="providers" onRailChange={vi.fn()} onOpenPanel={vi.fn()} />);

    expect(await screen.findByText('目录条目 5')).toBeTruthy();
    const filter = screen.getByRole('group', { name: '按生态来源筛选' });
    expect(within(filter).getByRole('button', { name: 'Magpie' }).textContent).toContain('3');
    fireEvent.click(within(filter).getByRole('button', { name: 'Magpie' }));
    const tiers = screen.getByRole('group', { name: 'Magpie 来源分级' });
    expect(within(tiers).getAllByRole('button').map(button => button.textContent)).toEqual([
      '全部3', 'Magpie 官方1', 'Magpie 推荐1', 'Magpie 社区1',
    ]);

    fireEvent.change(screen.getByRole('searchbox', { name: '搜索提供商插件' }), { target: { value: 'weather-api' } });
    expect(screen.getAllByRole('listitem')).toHaveLength(1);
    expect(screen.getByText('Weather Tools')).toBeTruthy();
    fireEvent.change(screen.getByRole('searchbox', { name: '搜索提供商插件' }), { target: { value: '' } });

    fireEvent.change(screen.getByRole('combobox', { name: '插件排序' }), { target: { value: 'downloads' } });
    expect(screen.getAllByRole('listitem')[0].textContent).toContain('Weather Tools');
    fireEvent.change(screen.getByRole('combobox', { name: '插件排序' }), { target: { value: 'stars' } });
    expect(screen.getAllByRole('listitem')[0].textContent).toContain('Weather Tools');

    fireEvent.click(screen.getByRole('button', { name: 'Weather Tools' }));
    const detail = await screen.findByTestId('magpie-detail-weather');
    expect(detail.textContent).toContain('weather');
    expect(detail.textContent).toContain('1.2.0');
    expect(detail.textContent).toContain('weather-api');
    expect(detail.textContent).toContain('1,200');
    expect(detail.textContent).toContain('42');
    expect(detail.textContent).toContain('天气工具');
    expect(within(detail).getByRole('link', { name: 'owner/weather' }).getAttribute('href'))
      .toBe('https://github.com/owner/weather');
    const install = within(detail).getByRole('button', { name: '安装并运行' });
    expect((install as HTMLButtonElement).disabled).toBe(true);
    expect(detail.textContent).toContain('AIGX 当前未启用 Magpie 脚本宿主，目录可浏览/筛选，安装运行待宿主接入。');

    fireEvent.click(within(detail).getByRole('button', { name: '刷新喜鹊目录' }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/plugins/magpie/catalog/refresh', expect.objectContaining({ method: 'POST' })));

    // Non-HTTPS repository URLs are rendered as text, never as a link.
    fireEvent.click(screen.getByRole('button', { name: 'Third Party' }));
    const third = await screen.findByTestId('magpie-detail-third');
    expect(within(third).queryByRole('link', { name: 'owner/third' })).toBeNull();
    expect(third.textContent).toContain('owner/third');
  });

  it('keeps the old snapshot and reports a refresh failure honestly', async () => {
    vi.stubGlobal('fetch', panelFetch({
      magpie: () => envelope(magpieCatalogFixture),
      refresh: () => errorResponse(500),
    }));
    render(<ProvidersPanel rail="providers" onRailChange={vi.fn()} onOpenPanel={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Weather Tools' }));
    const detail = await screen.findByTestId('magpie-detail-weather');
    fireEvent.click(within(detail).getByRole('button', { name: '刷新喜鹊目录' }));
    expect(await within(detail).findByRole('alert')).toHaveProperty('textContent', '刷新喜鹊目录失败（HTTP 500）。');
    expect(screen.getByTestId('magpie-detail-weather').textContent).toContain('Weather Tools');
  });

  it('reports refreshing, empty and 503 Magpie catalog states without inventing entries', async () => {
    const responses = [
      { ...magpieCatalogFixture, entries: [], refreshing: true },
      { ...magpieCatalogFixture, entries: [], counts: { total: 0, official: 0, recommended: 0, community: 0, installable: 0 } },
    ];
    let index = 0;
    vi.stubGlobal('fetch', panelFetch({
      sources: () => envelope({ mode: 'plugin_source_configuration', install_approved: false, runtime_authorized: false, sources: [sourceFixture] }),
      magpie: () => envelope(responses[index++] ?? responses[1]),
    }));
    const { unmount } = render(<ProvidersPanel rail="providers" onRailChange={vi.fn()} onOpenPanel={vi.fn()} />);
    expect(await screen.findByText('正在拉取喜鹊目录…')).toBeTruthy();
    unmount();
    cleanup();

    vi.stubGlobal('fetch', panelFetch({
      sources: () => envelope({ mode: 'plugin_source_configuration', install_approved: false, runtime_authorized: false, sources: [sourceFixture] }),
      magpie: () => envelope(responses[1]),
    }));
    const second = render(<ProvidersPanel rail="providers" onRailChange={vi.fn()} onOpenPanel={vi.fn()} />);
    expect(await screen.findByText('喜鹊插件目录当前为空。')).toBeTruthy();
    second.unmount();
    cleanup();

    vi.stubGlobal('fetch', panelFetch({
      sources: () => envelope({ mode: 'plugin_source_configuration', install_approved: false, runtime_authorized: false, sources: [sourceFixture] }),
      magpie: () => errorResponse(503),
    }));
    render(<ProvidersPanel rail="providers" onRailChange={vi.fn()} onOpenPanel={vi.fn()} />);
    expect(await screen.findByText('喜鹊插件目录暂不可用（503）。')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Magpie/ })).toBeNull();
  });

  it('keeps installed state unknown when installs are unavailable', async () => {
    vi.stubGlobal('fetch', panelFetch({
      installs: () => errorResponse(503),
    }));
    render(<ProvidersPanel rail="providers" onRailChange={vi.fn()} onOpenPanel={vi.fn()} />);

    expect(await screen.findByText(/安装记录接口未启用（503）/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Provider One' })).toBeTruthy();
    expect(screen.getAllByText('安装状态未确认').length).toBeGreaterThanOrEqual(1);
  });

  it('reports source failures instead of an empty gallery', async () => {
    vi.stubGlobal('fetch', panelFetch({
      sources: () => errorResponse(503),
      installs: () => errorResponse(503),
    }));
    render(<ProvidersPanel rail="providers" onRailChange={vi.fn()} onOpenPanel={vi.fn()} />);
    expect(await screen.findByText('当前部署未启用插件源接口（503）。')).toBeTruthy();
  });
});
