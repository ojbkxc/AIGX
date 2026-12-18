import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import ChatModelTrial from './ChatModelTrial';

const service = vi.hoisted(() => ({ list: vi.fn(), stream: vi.fn(), token: 'test-account' }));
vi.mock('../api', () => ({ api: { listModels: service.list } }));
vi.mock('../api/auth-session', () => ({ getToken: () => service.token }));
vi.mock('./chat-state', () => ({ streamChat: service.stream }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const model = "vendor/model x?&'";
const match = { id: model, capabilities: ['chat'] };
const open = () => render(<MemoryRouter><ChatModelTrial model={model} /></MemoryRouter>);
const blocked = '无法确认该模型可用于聊天试用。不会自动选择其他对外模型 ID。';

describe('catalog chat trial', () => {
  beforeEach(() => {
    service.token = 'test-account';
    service.list.mockReset().mockResolvedValue({ success: true, data: [match] });
    service.stream.mockReset();
  });
  afterEach(cleanup);

  it('uses the exact public ID only after manual send and reports an empty reply', async () => {
    service.stream.mockImplementation(async (_body, delta) => delta({ content: '', isEnd: true }));
    open();
    const input = await screen.findByLabelText('输入试用消息');
    expect((input as HTMLTextAreaElement).value).toBe('');
    expect(service.stream).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: 'Hello' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await screen.findByText('试用未完成。没有切换到其他模型。');
    expect(service.list).toHaveBeenCalledTimes(2);
    expect(service.stream).toHaveBeenCalledWith(expect.objectContaining({ model, message: 'Hello', history: [] }), expect.any(Function), expect.any(AbortSignal));
  });

  it.each([
    [{ ...match, id: model.toUpperCase() }],
    [{ ...match, capabilities: ['embedding'] }],
    [match, match],
    [],
  ].map(rows => [rows]))('rejects missing, non-chat, and ambiguous matches: %j', async (rows) => {
    service.list.mockResolvedValue({ success: true, data: rows });
    open();
    expect((await screen.findByRole('alert')).textContent).toBe(blocked);
    expect(screen.queryByRole('button', { name: '发送' })).toBeNull();
    expect(service.stream).not.toHaveBeenCalled();
  });

  it('rechecks permission on submit and never falls back after revocation', async () => {
    service.list.mockResolvedValueOnce({ success: true, data: [match] }).mockRejectedValueOnce(new Error('network'));
    open();
    fireEvent.change(await screen.findByLabelText('输入试用消息'), { target: { value: 'Hello' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    expect((await screen.findByRole('alert')).textContent).toBe(blocked);
    expect(service.stream).not.toHaveBeenCalled();
  });

  it('aborts an in-progress trial when the account changes', async () => {
    let signal: AbortSignal | undefined;
    service.stream.mockImplementation((_body, _delta, incoming: AbortSignal) => {
      signal = incoming;
      return new Promise<void>(resolve => incoming.addEventListener('abort', () => resolve(), { once: true }));
    });
    open();
    fireEvent.change(await screen.findByLabelText('输入试用消息'), { target: { value: 'Hello' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(signal?.aborted).toBe(false));
    service.token = 'another-account';
    fireEvent(window, new Event('storage'));
    expect(signal?.aborted).toBe(true);
    expect((await screen.findByRole('alert')).textContent).toBe(blocked);
  });
});
