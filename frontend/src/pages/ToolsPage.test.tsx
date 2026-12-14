import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ToolInstallTarget, ToolServiceItem } from '../types';
import ToolsPage from './ToolsPage';

const { list, inspect, listKeys, install, uninstall, t } = vi.hoisted(() => ({
  list: vi.fn(),
  inspect: vi.fn(),
  listKeys: vi.fn(),
  install: vi.fn(),
  uninstall: vi.fn(),
  t: (key: string) => key,
}));

vi.mock('../api', () => ({
  api: {
    listToolServices: list,
    getToolInstallTargets: inspect,
    listToolApiKeys: listKeys,
    installToolMcp: install,
    uninstallToolMcp: uninstall,
  },
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t }) }));

const makeService = (id: string, protocol: 'mcp' | 'skill'): ToolServiceItem => ({
  id, protocol, enabled: true, key: `${id}:${protocol}`,
  capability_count: 1, endpoint: '/example', package_name: 'test', version: '1', timeout_seconds: 10,
});
const web = makeService('web-search', 'mcp');
const skill = makeService('vision', 'skill');

const codex: ToolInstallTarget = {
  key: 'codex', label: 'Codex', path: 'fixture/client.toml', supported: true, installed: false, detected: true,
};
const fixture = { targets: [codex] };
const check = /查看安装状态/;

async function row(name: string) {
  const label = await screen.findByText(name);
  return within(label.closest('tr')!);
}

beforeEach(() => {
  list.mockReset().mockResolvedValue([web, skill]);
  inspect.mockReset().mockResolvedValue(fixture);
  listKeys.mockReset().mockResolvedValue({ keys: [] });
  install.mockReset();
  uninstall.mockReset();
});
afterEach(cleanup);

describe('网关主机安装按需读取', () => {
  it('shows a genuine 404 with a retry but does not infer 404 from a catalog error message', async () => {
    list.mockRejectedValueOnce(Object.assign(new Error('missing endpoint'), { status: 404 }));
    list.mockRejectedValueOnce(Object.assign(new Error('Subcomponent 404 in listed tool'), { status: 502 }));
    render(<ToolsPage />);
    expect(await screen.findByText('MCP & Skills 后端尚未就绪')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Subcomponent 404 in listed tool');
    expect(screen.queryByText('MCP & Skills 后端尚未就绪')).toBeNull();
    expect(screen.queryByText('没有匹配的工具服务')).toBeNull();
  });

  it('treats a malformed successful response as a read error, not an empty catalog', async () => {
    list.mockResolvedValueOnce({ success: true, data: { wrong_shape: [] } });
    render(<ToolsPage />);
    expect((await screen.findByRole('alert')).textContent).toContain('无法读取工具服务列表。');
    expect(screen.queryByText('没有匹配的工具服务')).toBeNull();
  });

  it('loads the catalog only, then probes exactly the chosen service and protocol', async () => {
    render(<ToolsPage />);
    const webRow = await row('网络搜索');
    const skillRow = await row('视觉分析');
    expect(inspect).not.toHaveBeenCalled();
    expect(webRow.queryByText('未安装')).toBeNull();
    expect(webRow.queryByRole('button', { name: '安装' })).toBeNull();

    fireEvent.click(skillRow.getByRole('button', { name: check }));
    expect(await skillRow.findByText('未安装')).toBeTruthy();
    expect(inspect.mock.calls).toEqual([['vision', 'skill']]);
    expect(webRow.queryByText('未安装')).toBeNull();
    expect(webRow.queryByRole('button', { name: '安装' })).toBeNull();
    expect(install).not.toHaveBeenCalled();
    expect(listKeys).not.toHaveBeenCalled();
  });

  it('does not restore old install actions when a pending probe resolves after catalog refresh', async () => {
    let resolve!: (value: typeof fixture) => void;
    inspect.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    render(<ToolsPage />);
    fireEvent.click((await row('网络搜索')).getByRole('button', { name: check }));
    expect(inspect).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    await act(async () => resolve(fixture));

    const webRow = await row('网络搜索');
    expect(webRow.getByRole('button', { name: check })).toBeTruthy();
    expect(webRow.queryByRole('button', { name: '安装' })).toBeNull();
    expect(webRow.queryByText('未安装')).toBeNull();
    expect(inspect).toHaveBeenCalledTimes(1);
  });

  it.each([
    { success: false, data: fixture },
    { targets: [{ ...codex, probe_failed: true }] },
    {},
  ])('never turns a denied, incomplete, or unreadable probe into an install action', async (result) => {
    inspect.mockResolvedValueOnce(result);
    render(<ToolsPage />);
    const webRow = await row('网络搜索');
    fireEvent.click(webRow.getByRole('button', { name: check }));
    expect(await webRow.findByText('探测失败')).toBeTruthy();
    expect(webRow.queryByText('未安装')).toBeNull();
    expect(webRow.queryByRole('button', { name: '安装' })).toBeNull();
    expect(webRow.queryByRole('button', { name: '卸载' })).toBeNull();
    fireEvent.click(webRow.getByRole('button', { name: '重试' }));
    expect(await webRow.findByText('未安装')).toBeTruthy();
    expect(inspect).toHaveBeenCalledTimes(2);
  });

  it('keeps the confirmation dialog, rechecks its scope and never enables unreadable targets', async () => {
    inspect.mockResolvedValueOnce(fixture).mockResolvedValueOnce({ targets: [{ ...codex, probe_failed: true }] });
    render(<ToolsPage />);
    const webRow = await row('网络搜索');
    fireEvent.click(webRow.getByRole('button', { name: check }));
    fireEvent.click(await webRow.findByRole('button', { name: '安装' }));

    const dialog = within(await screen.findByRole('dialog'));
    expect((await dialog.findByRole<HTMLInputElement>('checkbox')).disabled).toBe(true);
    expect(dialog.getByRole<HTMLButtonElement>('button', { name: '写入配置' }).disabled).toBe(true);
    expect(inspect.mock.calls).toEqual([['web-search', 'mcp'], ['web-search', 'mcp']]);
    expect(install).not.toHaveBeenCalled();
    expect(uninstall).not.toHaveBeenCalled();
  });
});
