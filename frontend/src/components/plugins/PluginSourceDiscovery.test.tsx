import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PluginSource } from '../../api/pluginCenter';
import PluginSourceDiscovery, { feedReleaseInstallable, parsePluginDiscovery } from './PluginSourceDiscovery';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ i18n: { language: 'zh' }, t: (key: string) => key }) }));
afterEach(cleanup);

const h = (value: string) => value.repeat(64);
const artifact = (version: string, patch: Record<string, unknown> = {}) => ({
  version, target: 'wasm32-unknown-unknown', sha256: h('c'), size: 16, ...patch,
});
const pack = (family: string, patch: Record<string, unknown> = {}) => ({
  id: 'feed-plugin', name: 'Feed Plugin', family, enabled: true, status: 'listed_only',
  releases: [{ release_ref: 'v-1.2.3', prerelease: false, artifact: artifact('1.2.3') }],
  ...patch,
});
const feed = (feed_kind: string, packages: unknown[]) => ({ feed_kind, packages });

function renderFeed(value: unknown, props: Record<string, unknown> = {}) {
  return render(<PluginSourceDiscovery value={value} snapshotRevision={2} {...props} />);
}

describe('feed release eligibility', () => {
  const communityUrl = 'https://agent2api.dev/api/plugins/community-wasm/download?repo=o%2Fr&tag=v1.2.3&asset=feed-plugin.zip';
  it('allows official listed agent/web/collector artifacts and community releases with a validated download URL', () => {
    expect(feedReleaseInstallable('official', pack('agent'), pack('agent').releases[0])).toBe(true);
    expect(feedReleaseInstallable('official', pack('provider'), pack('provider').releases[0])).toBe(true);
    expect(feedReleaseInstallable('official', pack('web'), pack('web').releases[0])).toBe(true);
    expect(feedReleaseInstallable('official', pack('local_collector'), pack('local_collector').releases[0])).toBe(true);
    expect(feedReleaseInstallable('community_native_v1', pack('agent'), pack('agent').releases[0])).toBe(false);
    const withUrl = pack('agent', { releases: [{ release_ref: 'v-1.2.3', prerelease: false,
      artifact: artifact('1.2.3', { asset_url: communityUrl }) }] });
    expect(feedReleaseInstallable('community_native_v1', withUrl, withUrl.releases[0])).toBe(true);
    expect(feedReleaseInstallable('community_native_v2', withUrl, withUrl.releases[0])).toBe(false);
    const wrongHost = artifact('1.2.3', { asset_url: 'https://cdn.example.test/api/plugins/community-wasm/download?repo=o%2Fr&tag=v&asset=a.zip' });
    expect(feedReleaseInstallable('community_native_v1', { ...withUrl, releases: [{ ...withUrl.releases[0], artifact: wrongHost }] }, { artifact: wrongHost })).toBe(false);
    const missingQuery = artifact('1.2.3', { asset_url: 'https://agent2api.dev/api/plugins/community-wasm/download?repo=o%2Fr' });
    expect(feedReleaseInstallable('community_native_v1', { ...withUrl, releases: [{ ...withUrl.releases[0], artifact: missingQuery }] }, { artifact: missingQuery })).toBe(false);
    expect(feedReleaseInstallable('official', pack('agent', { releases: [{ release_ref: 'r', prerelease: false,
      artifact: artifact('1.2.3', { target: 'task-script' }) }] }), { artifact: artifact('1.2.3', { target: 'task-script' }) })).toBe(false);
    expect(feedReleaseInstallable('official', pack('agent', { releases: [{ release_ref: 'r', prerelease: false,
      artifact: artifact('1.2.3', { size: 25 * 1024 * 1024 }) }] }), { artifact: artifact('1.2.3', { size: 25 * 1024 * 1024 }) })).toBe(false);
    expect(feedReleaseInstallable('official', pack('scheduled_task'), pack('scheduled_task').releases[0])).toBe(false);
    expect(feedReleaseInstallable('official', pack('agent', { status: 'unsupported_protocol' }), pack('agent').releases[0])).toBe(false);
    expect(feedReleaseInstallable('official', pack('agent', { enabled: false }), pack('agent').releases[0])).toBe(false);
    expect(feedReleaseInstallable('official', pack('agent', { releases: [{ release_ref: 'x', prerelease: false }] }),
      { artifact: undefined })).toBe(false);
  });

  it('rejects ambiguous feed artifacts that repeat the same version', () => {
    const duplicated = pack('agent', { releases: [
      { release_ref: 'a', prerelease: false, artifact: artifact('1.2.3') },
      { release_ref: 'b', prerelease: false, artifact: artifact('1.2.3') },
    ] });
    expect(feedReleaseInstallable('official', duplicated, duplicated.releases[0])).toBe(false);
  });

  it('keeps malformed asset_url inside the parsed release instead of dropping the feed', () => {
    const parsed = parsePluginDiscovery(feed('community_native_v1', [pack('agent', { releases: [
      { release_ref: 'a', prerelease: false, artifact: artifact('1.2.3', { asset_url: 'http://insecure.test/pkg.zip' }) },
    ] })]));
    expect(parsed).not.toBeNull();
    expect(parsed!.packages[0].releases[0].artifact?.asset_url).toBe('http://insecure.test/pkg.zip');
  });
});

describe('PluginSourceDiscovery feed install entry', () => {
  it('offers verification for listed feed packages and calls back with the artifact version', () => {
    const onVerify = vi.fn();
    renderFeed(feed('official', [pack('agent')]), { onVerify });
    fireEvent.click(screen.getByText('Feed Plugin'));
    expect(screen.getByText(/目录声明的原包/)).toBeTruthy();
    const verify = screen.getByRole('button', { name: '校验版本' });
    expect(verify.hasAttribute('disabled')).toBe(false);
    fireEvent.click(verify);
    expect(onVerify).toHaveBeenCalledWith('feed-plugin', '1.2.3');
  });

  it('disables verification while another operation is pending', () => {
    const onVerify = vi.fn();
    renderFeed(feed('official', [pack('agent')]), { onVerify, pending: true, busyLabel: 'refresh:official' });
    fireEvent.click(screen.getByText('Feed Plugin'));
    expect((screen.getByRole('button', { name: '校验版本' }) as HTMLButtonElement).disabled).toBe(true);
    expect(onVerify).not.toHaveBeenCalled();
  });

  it('does not offer verification for unsupported or non-listed feed packages', () => {
    renderFeed(feed('official', [
      pack('agent', { id: 'unsupported', name: 'Unsupported', status: 'unsupported_protocol' }),
      pack('scheduled_task', { id: 'task', name: 'Task Plugin' }),
      pack('agent', { id: 'ambiguous', name: 'Ambiguous', releases: [
        { release_ref: 'a', prerelease: false, artifact: artifact('1.2.3') },
        { release_ref: 'b', prerelease: false, artifact: artifact('1.2.3') },
      ] }),
    ]), { onVerify: vi.fn() });
    for (const name of ['Unsupported', 'Task Plugin', 'Ambiguous']) fireEvent.click(screen.getByText(name));
    expect(screen.queryByRole('button', { name: '校验版本' })).toBeNull();
    expect(screen.getByText(/定时任务插件需通过官方任务原包保管流程处理/)).toBeTruthy();
    expect(screen.getAllByText(/上游声明的包（未下载）/).length).toBeGreaterThan(0);
  });

  it('asks to refresh a community snapshot that lacks package URLs and never offers verification', () => {
    renderFeed(feed('community_native_v1', [pack('agent')]), { onVerify: vi.fn() });
    fireEvent.click(screen.getByText('Feed Plugin'));
    expect(screen.queryByRole('button', { name: '校验版本' })).toBeNull();
    expect(screen.getByText('此社区目录快照缺少包地址，请先刷新目录后重试。')).toBeTruthy();
  });

  it('keeps discovery-only packages without artifacts on the read-only message', () => {
    const noArtifact = pack('agent', { releases: [{ release_ref: 'legacy', prerelease: false }] });
    renderFeed(feed('official', [noArtifact]), { onVerify: vi.fn() });
    fireEvent.click(screen.getByText('Feed Plugin'));
    expect(screen.queryByRole('button', { name: '校验版本' })).toBeNull();
    expect(screen.getByText(/仅供发现，不能从此目录校验、安装或启用/)).toBeTruthy();
  });

  it('shows custody management but no direct verification for official task packages', () => {
    const source: PluginSource = {
      id: 'official', url: 'https://cdn.agent2api.dev/agent2api/feeds/plugins/catalog.json', revision: 2,
      signature_format: 'a2a_task_v1', trusted_keys: [{ key_id: 'publisher', public_key: h('a') }],
      snapshot: {
        revision: 4, source_revision: 2, catalog_sha256: h('b'), fetched_at_utc_ms: 1, omitted_entries: 0,
        entries: [], schema_version: 1, official_task_transport: true,
      },
    };
    const task = pack('scheduled_task', { require_signed: true, releases: [
      { release_ref: 'release-1', prerelease: false, official_task_delivery: true,
        artifact: artifact('1.2.3', { target: 'task-script' }) },
    ] });
    renderFeed(feed('official', [task]), { source, onVerify: vi.fn() });
    fireEvent.click(screen.getByText('Feed Plugin'));
    expect(screen.getByRole('button', { name: '管理原包保管' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '校验版本' })).toBeNull();
  });

  it('renders the installable summary when at least one release can be verified', () => {
    renderFeed(feed('official', [pack('agent')]), { onVerify: vi.fn() });
    expect(screen.getByText(/列出的原包可校验版本/)).toBeTruthy();
  });
});

it('uses the native feed entry ID for decoration without using its display name as a brand', () => {
  const { container } = renderFeed(feed('official', [
    pack('web', { id: 'agent2api-wasm-deepseek-web', name: 'Local alias' }),
    pack('agent', { id: 'other-package', name: 'DeepSeek' }),
  ]));
  const summaries = container.querySelectorAll('summary');
  expect(summaries[0].querySelector('img')?.getAttribute('src')).toBe('/providers/deepseek.png');
  expect(summaries[1].querySelector('img')).toBeNull();
});
