import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const apiMock = vi.hoisted(() => ({
  getIpBlacklist: vi.fn(),
  saveIpBlacklistSettings: vi.fn(),
  banIpAddress: vi.fn(),
  unbanIpAddress: vi.fn(),
  clearIpBlacklist: vi.fn(),
  getMe: vi.fn(),
  changePanelUsername: vi.fn(),
  getQuotaApi: vi.fn(),
  saveQuotaApi: vi.fn(),
}));

vi.mock('../api', () => ({ api: apiMock }));
vi.mock('./Toast', () => ({ useToast: () => vi.fn() }));

import IpBlacklistPanel from './IpBlacklistPanel';
import QuotaApiPanel from './QuotaApiPanel';
import PanelUsernamePanel from './PanelUsernamePanel';
import i18n, { i18nReady } from '../i18n';
import type { IpBlacklistSnapshot } from '../api/endpoints/panelSecurity';

beforeAll(async () => {
  await i18nReady;
  await i18n.changeLanguage('zh');
});

beforeEach(async () => {
  await i18n.changeLanguage('zh');
});

function snapshot(overrides: Partial<IpBlacklistSnapshot> = {}): IpBlacklistSnapshot {
  return {
    settings: {
      enabled: true,
      maxFailures: 5,
      banMinutes: 5,
      progressive: true,
      scope: 'panel',
      exemptLoopback: true,
    },
    entries: [],
    clientIp: '198.51.100.10',
    progressiveCapMinutes: 1440,
    ...overrides,
  };
}

beforeEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('IpBlacklistPanel（A2A v3.7.5 IP 黑名单与防爆破）', () => {
  it('加载快照并展示封禁列表、手动封禁与解封真实调用后端', async () => {
    apiMock.getIpBlacklist.mockResolvedValueOnce({
      success: true,
      data: snapshot({
        entries: [{
          ip: '203.0.113.9',
          source: 'auto',
          reason: '连续登录失败 5 次',
          bannedAt: 1_797_100_000_000,
          expiresAt: 1_797_100_300_000,
          remainingSeconds: 125,
          strikes: 1,
        }],
      }),
    });
    render(<IpBlacklistPanel />);
    expect(await screen.findByText('203.0.113.9')).toBeTruthy();
    expect(screen.getByText('剩余 2 分 5 秒')).toBeTruthy();

    const bannedNext = snapshot({
      entries: [{
        ip: '203.0.113.20',
        source: 'manual',
        reason: '扫描器',
        bannedAt: 1_797_100_000_000,
        expiresAt: null,
        remainingSeconds: null,
        strikes: 0,
      }],
    });
    apiMock.banIpAddress.mockResolvedValueOnce({ success: true, data: bannedNext });
    fireEvent.change(screen.getByLabelText('手动封禁 IP 地址'), { target: { value: '203.0.113.20' } });
    fireEvent.change(screen.getByLabelText('备注原因（可选）'), { target: { value: '扫描器' } });
    fireEvent.click(screen.getByRole('button', { name: '封禁' }));

    await waitFor(() => expect(apiMock.banIpAddress).toHaveBeenCalledWith({
      ip: '203.0.113.20',
      durationMinutes: 60,
      reason: '扫描器',
    }));
    expect(await screen.findByText('永久')).toBeTruthy();
    expect(screen.getByText('扫描器')).toBeTruthy();

    apiMock.unbanIpAddress.mockResolvedValueOnce({ success: true, data: snapshot() });
    fireEvent.click(screen.getByRole('button', { name: '解封' }));
    await waitFor(() => expect(apiMock.unbanIpAddress).toHaveBeenCalledWith('203.0.113.20'));
  });

  it('保存阈值校验范围并写回后端', async () => {
    apiMock.getIpBlacklist.mockResolvedValueOnce({ success: true, data: snapshot() });
    render(<IpBlacklistPanel />);
    await waitFor(() => expect(apiMock.getIpBlacklist).toHaveBeenCalledTimes(1));

    const input = await screen.findByLabelText('连续失败阈值（次）') as HTMLInputElement;
    await waitFor(() => expect(input.disabled).toBe(false));
    fireEvent.change(input, { target: { value: '0' } });
    await waitFor(() => expect(input.disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: '保存阈值' }));
    expect(await screen.findByText('连续失败阈值需在 1 到 100 次之间')).toBeTruthy();
    expect(apiMock.saveIpBlacklistSettings).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: '8' } });
    apiMock.saveIpBlacklistSettings.mockResolvedValueOnce({
      success: true,
      data: snapshot({ settings: { ...snapshot().settings, maxFailures: 8 } }),
    });
    fireEvent.click(screen.getByRole('button', { name: '保存阈值' }));
    await waitFor(() => expect(apiMock.saveIpBlacklistSettings).toHaveBeenCalledWith({
      maxFailures: 8,
      banMinutes: 5,
    }));
  });
});

describe('QuotaApiPanel（A2A v3.7.5 额度快照只读接口开关）', () => {
  it('默认读取关闭状态，点击开关调用 PUT /api/quota 保存', async () => {
    apiMock.getQuotaApi.mockResolvedValueOnce({ success: true, data: { quotaApiEnabled: false } });
    apiMock.saveQuotaApi.mockResolvedValueOnce({ success: true, data: { quotaApiEnabled: true } });
    render(<QuotaApiPanel />);
    const sw = await screen.findByRole('switch');
    await waitFor(() => expect((sw as HTMLButtonElement).disabled).toBe(false));
    expect(sw.getAttribute('aria-checked')).toBe('false');

    fireEvent.click(sw);
    await waitFor(() => expect(apiMock.saveQuotaApi).toHaveBeenCalledWith(true));
    await waitFor(() => expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('true'));
  });
});

describe('PanelUsernamePanel（A2A v3.7.5 修改管理员账号）', () => {
  it('修改账号弹窗提交当前密码与新账号名，成功后更新展示', async () => {
    apiMock.getMe.mockResolvedValueOnce({ success: true, data: { username: 'admin' } });
    apiMock.changePanelUsername.mockResolvedValueOnce({ success: true, data: { changed: true, username: 'ops-admin' } });
    render(<PanelUsernamePanel />);
    expect(await screen.findByText('admin')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '修改账号' }));
    fireEvent.change(screen.getByLabelText('新管理员账号'), { target: { value: 'ops-admin' } });
    fireEvent.change(screen.getByLabelText('当前密码'), { target: { value: 'pw-123456' } });
    fireEvent.click(screen.getByRole('button', { name: '确认修改' }));

    await waitFor(() => expect(apiMock.changePanelUsername).toHaveBeenCalledWith({
      currentPassword: 'pw-123456',
      newUsername: 'ops-admin',
    }));
    expect(await screen.findByText('ops-admin')).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('当前密码错误时展示后端错误且不关闭弹窗', async () => {
    apiMock.getMe.mockResolvedValueOnce({ success: true, data: { username: 'admin' } });
    apiMock.changePanelUsername.mockRejectedValueOnce(new Error('当前密码不正确'));
    render(<PanelUsernamePanel />);
    await screen.findByText('admin');
    fireEvent.click(screen.getByRole('button', { name: '修改账号' }));
    fireEvent.change(screen.getByLabelText('新管理员账号'), { target: { value: 'ops-admin2' } });
    fireEvent.change(screen.getByLabelText('当前密码'), { target: { value: 'wrong' } });
    fireEvent.click(screen.getByRole('button', { name: '确认修改' }));

    expect((await screen.findByRole('alert')).textContent).toContain('当前密码不正确');
    expect(screen.getByRole('dialog')).toBeTruthy();
  });
});
