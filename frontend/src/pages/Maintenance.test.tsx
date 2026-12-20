import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Maintenance from './Maintenance';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (value: string) => value }) }));
vi.mock('../components/MaintenancePanel', () => ({
  default: ({ embedded }: { embedded?: boolean }) => (
    <div data-testid="maintenance-panel-mock" data-embedded={String(Boolean(embedded))}>维护任务面板</div>
  ),
}));
vi.mock('../components/plugins/PluginMaintenanceSnapshots', () => ({
  default: () => <div data-testid="maintenance-snapshots-mock">插件目录维护</div>,
}));
vi.mock('../components/PluginPreviewPanel', () => ({
  default: () => <div data-testid="maintenance-preview-mock">插件文件检查</div>,
}));

afterEach(() => cleanup());

describe('Maintenance 自动维护页', () => {
  it('按信息层级组织三个区块，保留「自动维护」标题与嵌入式维护面板', () => {
    const { container } = render(<Maintenance />);

    expect(screen.getByRole('heading', { level: 2, name: '自动维护' })).toBeTruthy();
    expect(screen.getByText('查看模型目录、软件更新和插件目录的维护设置及执行记录。')).toBeTruthy();

    const region = screen.getByRole('region', { name: '维护任务与执行记录' });
    expect(region).toBeTruthy();
    expect(screen.getByRole('heading', { level: 3, name: '维护任务与执行记录' })).toBeTruthy();
    expect(region.contains(screen.getByTestId('maintenance-panel-mock'))).toBe(true);
    // 维护面板以 embedded 模式挂载：不重复渲染自己的 h2，标题由本页统一提供。
    expect(screen.getByTestId('maintenance-panel-mock').getAttribute('data-embedded')).toBe('true');

    expect(screen.getByTestId('maintenance-snapshots-mock')).toBeTruthy();
    expect(screen.getByTestId('maintenance-preview-mock')).toBeTruthy();

    // 严格层级：只有一个 h2；维护任务区块直接挂在 .maintenance-page 下。
    expect(container.querySelectorAll('h2')).toHaveLength(1);
    expect(container.querySelectorAll('.maintenance-page > .maintenance-section')).toHaveLength(1);
  });
});
