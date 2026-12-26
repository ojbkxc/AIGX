import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const apiMock = vi.hoisted(() => ({
  getSafeguards: vi.fn(),
  saveSafeguards: vi.fn(),
}));
vi.mock('../api', () => ({ api: apiMock }));
vi.mock('./Toast', () => ({ useToast: () => () => {} }));

import SafeguardsSettingsCard from './SafeguardsSettingsCard';

describe('SafeguardsSettingsCard', () => {
  beforeEach(() => {
    apiMock.getSafeguards.mockReset();
    apiMock.saveSafeguards.mockReset();
    apiMock.getSafeguards.mockResolvedValue({
      success: true,
      data: { enabled: false, classifierModel: '', timeoutSecs: 20 },
    });
    apiMock.saveSafeguards.mockImplementation(async (body: Record<string, unknown>) => ({
      success: true,
      data: { enabled: body.enabled, classifierModel: body.classifierModel, timeoutSecs: body.timeoutSecs },
    }));
  });
  afterEach(cleanup);

  it('从 /api/safeguards 读取并保存真实开关、模型与超时', async () => {
    render(<SafeguardsSettingsCard />);
    const toggle = await screen.findByRole('switch', { name: '启用 Auto mode 安全检查' });
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(toggle);

    fireEvent.change(screen.getByLabelText('分类器模型（classifierModel）'), {
      target: { value: '  my-classifier  ' },
    });
    fireEvent.change(screen.getByLabelText('评估超时（秒，5-120）'), {
      target: { value: '35' },
    });
    fireEvent.click(screen.getByRole('button', { name: '保存安全检查设置' }));

    await waitFor(() => expect(apiMock.saveSafeguards).toHaveBeenCalledTimes(1));
    expect(apiMock.saveSafeguards.mock.calls[0][0]).toEqual({
      enabled: true,
      classifierModel: 'my-classifier',
      timeoutSecs: 35,
    });
  });

  it('超时越界时不发请求并提示', async () => {
    render(<SafeguardsSettingsCard />);
    await screen.findByRole('switch', { name: '启用 Auto mode 安全检查' });
    fireEvent.change(screen.getByLabelText('评估超时（秒，5-120）'), {
      target: { value: '3' },
    });
    fireEvent.click(screen.getByRole('button', { name: '保存安全检查设置' }));
    expect(apiMock.saveSafeguards).not.toHaveBeenCalled();
    expect(screen.getByText('安全检查超时必须在 5~120 秒之间')).toBeTruthy();
  });

  it('加载失败时不渲染可保存表单以免覆盖真实配置', async () => {
    apiMock.getSafeguards.mockRejectedValueOnce(new Error('401 Unauthorized'));
    render(<SafeguardsSettingsCard />);
    await screen.findByText('401 Unauthorized');
    expect(screen.queryByRole('button', { name: '保存安全检查设置' })).toBeNull();
    expect(screen.getByRole('button', { name: '重试' })).toBeTruthy();
  });
});
