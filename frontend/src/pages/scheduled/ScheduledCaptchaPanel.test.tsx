// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const pendingMock = vi.fn();
const completeMock = vi.fn();
const toastMock = vi.fn();

vi.mock('../../api/taskPlugins', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/taskPlugins')>();
  return {
    ...actual,
    getPendingTaskCaptchas: (...args: unknown[]) => pendingMock(...args),
    completeTaskCaptcha: (...args: unknown[]) => completeMock(...args),
  };
});
vi.mock('../../components/Toast', () => ({ useToast: () => toastMock }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (value: string, opts?: Record<string, unknown>) => {
      if (!opts) return value;
      return Object.entries(opts).reduce((text, [key, item]) => text.replace(`{{${key}}}`, String(item)), value);
    },
  }),
}));

import ScheduledCaptchaPanel from './ScheduledCaptchaPanel';

afterEach(() => { cleanup(); vi.resetAllMocks(); });

describe('ScheduledCaptchaPanel', () => {
  it('renders nothing when no task is waiting for a captcha answer', async () => {
    pendingMock.mockResolvedValue([]);
    const { container } = render(<ScheduledCaptchaPanel />);
    await waitFor(() => expect(pendingMock).toHaveBeenCalled());
    expect(container.textContent).toBe('');
  });

  it('lists a pending request and submits a JSON answer', async () => {
    pendingMock.mockResolvedValue([{ id: 'cap-1', options: { engine: 'image', prompt: '4+4' }, createdAtMs: 1_700_000_000_000 }]);
    completeMock.mockResolvedValue(true);
    render(<ScheduledCaptchaPanel />);
    expect(await screen.findByText('待处理人机验证（1）')).toBeTruthy();
    expect(screen.getByLabelText('人机验证选项').textContent).toContain('"prompt": "4+4"');
    fireEvent.change(screen.getByRole('textbox', { name: '人机验证答案：cap-1' }), { target: { value: '{"token":"abc"}' } });
    fireEvent.click(screen.getByRole('button', { name: '提交答案' }));
    await waitFor(() => expect(completeMock).toHaveBeenCalledWith('cap-1', { token: 'abc' }));
    expect(toastMock).toHaveBeenCalledWith('已提交人机验证答案', 'success');
    await waitFor(() => expect(screen.queryByText('待处理人机验证（1）')).toBeNull());
  });

  it('sends plain text answers as strings and reports finished requests', async () => {
    pendingMock.mockResolvedValue([{ id: 'cap-2', options: null, createdAtMs: 1_700_000_000_000 }]);
    completeMock.mockResolvedValue(false);
    render(<ScheduledCaptchaPanel />);
    expect(await screen.findByText('待处理人机验证（1）')).toBeTruthy();
    fireEvent.change(screen.getByRole('textbox', { name: '人机验证答案：cap-2' }), { target: { value: '  abcd  ' } });
    fireEvent.click(screen.getByRole('button', { name: '提交答案' }));
    await waitFor(() => expect(completeMock).toHaveBeenCalledWith('cap-2', 'abcd'));
    expect(toastMock).toHaveBeenCalledWith('该验证码请求已结束或已被处理', 'warning');
  });

  it('refuses an empty answer without calling the backend', async () => {
    pendingMock.mockResolvedValue([{ id: 'cap-3', options: { prompt: 'x' }, createdAtMs: 1_700_000_000_000 }]);
    render(<ScheduledCaptchaPanel />);
    expect(await screen.findByText('待处理人机验证（1）')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '提交答案' }));
    await waitFor(() => expect(toastMock).toHaveBeenCalledWith('请填写人机验证答案', 'warning'));
    expect(completeMock).not.toHaveBeenCalled();
  });
});
