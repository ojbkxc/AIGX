import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Maintenance from './Maintenance';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (value: string) => value }) }));
vi.mock('./maintenance/MaintenancePage', () => ({
  default: () => <div data-testid="maintenance-page-mock">维护任务面板</div>,
}));
vi.mock('../components/plugins/PluginMaintenanceSnapshots', () => ({
  default: () => <div data-testid="maintenance-snapshots-mock">插件目录维护</div>,
}));
vi.mock('../components/PluginPreviewPanel', () => ({
  default: () => <div data-testid="maintenance-preview-mock">插件文件检查</div>,
}));

afterEach(() => cleanup());

describe('Maintenance 自动维护页', () => {
  it('按信息层级组织三个区块，保留「自动维护」标题与维护面板', () => {
    const { container } = render(<MemoryRouter><Maintenance /></MemoryRouter>);

    expect(screen.getByRole('heading', { level: 1, name: '自动维护' })).toBeTruthy();
    expect(screen.getByText('查看模型目录、软件更新和插件目录的维护设置及执行记录。')).toBeTruthy();

    const region = screen.getByRole('region', { name: '维护任务与执行记录' });
    expect(region).toBeTruthy();
    expect(screen.getByRole('heading', { level: 3, name: '维护任务与执行记录' })).toBeTruthy();
    // A2A v3.7.4 1:1 面板挂载在「维护任务与执行记录」区块内（左右分栏由面板自己渲染）。
    expect(region.contains(screen.getByTestId('maintenance-page-mock'))).toBe(true);

    expect(screen.getByTestId('maintenance-snapshots-mock')).toBeTruthy();
    expect(screen.getByTestId('maintenance-preview-mock')).toBeTruthy();

    // 严格层级：只有一个 h1；维护任务区块直接挂在 .maintenance-page 下。
    expect(container.querySelectorAll('h1')).toHaveLength(1);
    expect(container.querySelectorAll('.maintenance-page > .maintenance-section')).toHaveLength(1);
  });
});
