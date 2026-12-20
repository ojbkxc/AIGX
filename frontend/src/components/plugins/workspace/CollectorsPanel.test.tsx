import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PluginInstall } from '../../../api/pluginCenter';
import CollectorsPanel from './CollectorsPanel';
import { envelope, installFetch, sourceFixture, versionRecord } from './workspaceTestFixtures';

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

const collectorInstall: PluginInstall = {
  plugin_id: 'collector-one',
  revision: 2,
  state: 'enabled',
  active_version: '0.1.0',
  versions: {
    '0.1.0': versionRecord({ version: '0.1.0', category: 'local_collector' }),
  },
};

describe('CollectorsPanel', () => {
  it('states that collector runtime is unavailable and lists only real catalog metadata', async () => {
    vi.stubGlobal('fetch', installFetch(url => {
      if (url === '/api/plugins/sources') {
        return envelope({ mode: 'plugin_source_configuration', install_approved: false, runtime_authorized: false, sources: [sourceFixture] });
      }
      if (url === '/api/plugins/installs') {
        return envelope({ mode: 'plugin_install_state', runner_attached: false, runtime_authorized: false, installs: [collectorInstall] });
      }
      return undefined;
    }));
    const onOpenPanel = vi.fn();
    render(<CollectorsPanel rail="collectors" onRailChange={vi.fn()} onOpenPanel={onOpenPanel} />);

    expect(await screen.findByText('采集运行不可用')).toBeTruthy();
    expect(screen.getByText(/没有 \/api\/local-collectors/)).toBeTruthy();
    expect(screen.getByText('Collector One')).toBeTruthy();
    expect(screen.getByText(/声明版本：0\.1\.0/)).toBeTruthy();
    expect(screen.getAllByText('collector-one').length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText('已启用（配置）')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '检查采集器包' }));
    expect(onOpenPanel).toHaveBeenCalledWith('file-inspect');
  });

  it('shows an empty installation section without inventing collection runs', async () => {
    vi.stubGlobal('fetch', installFetch(url => {
      if (url === '/api/plugins/sources') {
        return envelope({ mode: 'plugin_source_configuration', install_approved: false, runtime_authorized: false, sources: [] });
      }
      if (url === '/api/plugins/installs') {
        return envelope({ mode: 'plugin_install_state', runner_attached: false, runtime_authorized: false, installs: [] });
      }
      return undefined;
    }));
    render(<CollectorsPanel rail="collectors" onRailChange={vi.fn()} onOpenPanel={vi.fn()} />);
    expect(await screen.findByText('当前插件源目录中没有 local_collector 条目。')).toBeTruthy();
    expect(screen.getByText('没有 local_collector 安装记录。')).toBeTruthy();
  });
});
