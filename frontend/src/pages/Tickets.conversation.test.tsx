import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TicketItem, TicketMessageItem } from '../types';
import Tickets from './Tickets';

const mock = vi.hoisted(() => ({
  admin: false,
  list: vi.fn(),
  reply: vi.fn(),
  close: vi.fn(),
  human: vi.fn(),
  verifyOrder: vi.fn(),
  toast: vi.fn(),
}));
vi.mock('../api', () => ({
  api: {
    listTickets: (id?: string) => mock.list(id),
    adminListTickets: ({ id }: { id?: string }) => mock.list(id),
    replyTicket: mock.reply,
    adminReplyTicket: mock.reply,
    closeTicket: mock.close,
    adminCloseTicket: mock.close,
    requestTicketHuman: mock.human,
    getTicketOrderEvidence: mock.verifyOrder,
  },
}));
vi.mock('../lib/utils', async (load) => ({
  ...await load<typeof import('../lib/utils')>(),
  isAdmin: () => mock.admin,
}));
vi.mock('../components/Toast', () => ({ useToast: () => mock.toast }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'zh' } }) }));

const stamp = 1760000000;
const message = (id: string, text: string, is_me: boolean, origin?: TicketMessageItem['origin']): TicketMessageItem => ({
  id, ticket_id: 'one', user_id: id, message: text, is_me, origin, created_at: stamp,
});
const initial: TicketItem = {
  id: 'one', user_id: 'owner', subject: '测试对话', level: 1,
  status: 0, reply_status: 0, created_at: stamp, updated_at: stamp,
  message: [
    message('a', '需要帮助', true, 'customer'),
    message('b', '人工答复', false, 'human_support'),
    message('c', '规则答复', false, 'automated_support'),
    message('d', '工具答复', false, 'operator_tool'),
    message('e', '历史答复', false),
    message('f', '模型答复', false, 'ai_support'),
  ],
};
let ticket: TicketItem;

beforeEach(() => {
  mock.admin = false;
  ticket = { ...initial };
  mock.list.mockImplementation(async (id?: string) => ({
    success: true,
    data: id ? ticket : [ticket],
  }));
});
afterEach(() => { cleanup(); vi.resetAllMocks(); });

function show(): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><MemoryRouter><Tickets /></MemoryRouter></QueryClientProvider>);
}

async function open(): Promise<HTMLElement> {
  fireEvent.click(await screen.findByRole('button', { name: '展开详情' }));
  return screen.findByRole('log', { name: '工单对话' });
}

it('puts owner and support on the right side for the respective viewer, with truthful author labels and datetimes', async () => {
  mock.admin = true;
  ticket.support_outcome = 'human_required';
  show();
  expect(await screen.findByText('需人工')).toBeTruthy();
  const log = await open();
  const row = (text: string) => within(log).getByText(text).closest('li');
  expect(row('需要帮助')?.className).toContain('tk-msg-other');
  expect(row('需要帮助')?.getAttribute('aria-label')).toBe('客户');
  expect(row('人工答复')?.className).toContain('tk-msg-me');
  expect(row('人工答复')?.getAttribute('aria-label')).toBe('人工客服');
  expect(row('模型答复')?.getAttribute('aria-label')).toBe('AI 运维回复');
  expect(row('规则答复')?.getAttribute('aria-label')).toBe('自动处理 · 规则回复');
  expect(row('工具答复')?.getAttribute('aria-label')).toBe('运维工具回复');
  expect(row('历史答复')?.getAttribute('aria-label')).toBe('客服');
  expect(row('需要帮助')?.querySelector('time')?.dateTime).toBe(new Date(stamp * 1000).toISOString());
});

it('verifies handoff before marking it pending, keeps drafts, and never sends implicitly', async () => {
  ticket.support_outcome = 'human_required';
  mock.human
    .mockResolvedValueOnce({ success: true, data: { id: 'wrong', human_requested_at: stamp } })
    .mockImplementationOnce(async () => {
      ticket = { ...ticket, human_requested_at: stamp };
      return { success: true, data: { id: ticket.id, human_requested_at: stamp } };
    });
  show();
  const log = await open();
  expect(within(log).getByText('需要帮助').closest('li')?.className).toContain('tk-msg-me');
  expect(within(log).getByText('人工答复').closest('li')?.className).toContain('tk-msg-other');
  expect(screen.getByText('需人工客服核实，工单仍开放。')).toBeTruthy();
  const editor = screen.getByRole<HTMLTextAreaElement>('textbox', { name: '回复内容' });
  fireEvent.change(editor, { target: { value: '我的草稿' } });
  fireEvent.click(screen.getByRole('button', { name: '申请人工' }));
  expect((await screen.findByRole('alert')).textContent).toContain('未能确认人工申请');
  expect(screen.queryByText('已申请人工，等待客服回复')).toBeNull();
  fireEvent.click(await screen.findByRole('button', { name: '申请人工' }));
  expect(await screen.findByText('已申请人工，等待客服回复')).toBeTruthy();
  expect(editor.value).toBe('我的草稿');
  expect(mock.reply).not.toHaveBeenCalled();
  expect(mock.close).not.toHaveBeenCalled();
});

it('shows owner confirmation only when eligible and closes only on explicit click', async () => {
  ticket.support_outcome = 'awaiting_user_confirmation';
  mock.close.mockImplementationOnce(async () => {
    ticket = { ...ticket, status: 1 };
    return { success: true, data: ticket };
  });
  show();
  await open();
  expect(screen.getByText('这是 AI 运维的答复。解决了就点「已处理」，否则可以申请人工。')).toBeTruthy();
  const confirmed = screen.getByRole('button', { name: '已处理' });
  expect(mock.close).not.toHaveBeenCalled();
  fireEvent.click(confirmed);
  expect(await screen.findByRole('button', { name: '删除工单' })).toBeTruthy();
  expect(mock.close).toHaveBeenCalledWith('one');
});

it('lets admins insert a plain-text rule draft without replacing their edits or sending it', async () => {
  mock.admin = true;
  ticket.support_triage = { state: 'draft_ready', reason: '规则匹配', draft: '<b>建议回复</b>' };
  show();
  await open();
  fireEvent.click(screen.getByText('查看规则建议'));
  const insert = screen.getByRole<HTMLButtonElement>('button', { name: '填入回复框' });
  const composer = screen.getByRole<HTMLTextAreaElement>('textbox', { name: '回复内容' });
  fireEvent.change(composer, { target: { value: '我写的' } });
  expect(insert.disabled).toBe(true);
  fireEvent.change(composer, { target: { value: '' } });
  fireEvent.click(insert);
  expect(composer.value).toBe('<b>建议回复</b>');
  expect(mock.reply).not.toHaveBeenCalled();
});

it('keeps the newest draft after a slow send or returning to the thread', async () => {
  let finish!: (reply: { success: boolean; data: TicketItem }) => void;
  mock.reply.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  show();
  await open();
  const editor = screen.getByRole<HTMLTextAreaElement>('textbox', { name: '回复内容' });
  fireEvent.change(editor, { target: { value: '第一条' } });
  const send = screen.getByRole('button', { name: '发送回复' });
  fireEvent.click(send);
  fireEvent.click(send);
  expect(mock.reply).toHaveBeenCalledTimes(1);
  fireEvent.change(editor, { target: { value: '后续草稿' } });
  fireEvent.click(screen.getByRole('button', { name: '返回' }));
  finish({ success: true, data: ticket });
  await open();
  await waitFor(() => expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: '回复内容' }).value).toBe('后续草稿'));
  expect(mock.reply).toHaveBeenCalledWith('one', '第一条');
});

it('refreshes new messages on foreground return without disturbing the draft or read position', async () => {
  show();
  const log = await open();
  const editor = screen.getByRole<HTMLTextAreaElement>('textbox', { name: '回复内容' });
  fireEvent.change(editor, { target: { value: '继续编辑' } });
  Object.defineProperties(log, { scrollHeight: { value: 1000 }, clientHeight: { value: 300 } });
  log.scrollTop = 100;
  fireEvent.scroll(log);

  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  try {
    const count = mock.list.mock.calls.length;
    fireEvent(document, new Event('visibilitychange'));
    expect(mock.list).toHaveBeenCalledTimes(count);
    ticket = { ...ticket, message: [...(ticket.message ?? []), message('new', '客服刚回复', false, 'human_support')] };
    visibility.mockReturnValue('visible');
    fireEvent(document, new Event('visibilitychange'));
    expect(await within(log).findByText('客服刚回复')).toBeTruthy();
    expect(log.scrollTop).toBe(100);
    expect(editor.value).toBe('继续编辑');
    fireEvent.click(screen.getByRole('button', { name: '查看最新消息' }));
    expect(log.scrollTop).toBe(1000);
  } finally {
    visibility.mockRestore();
  }
});

it('links administrators to the verified ticket owner without forwarding an email or chat-supplied target or amount', async () => {
  mock.admin = true;
  ticket = {
    ...ticket,
    user_id: 'server-owner',
    email: 'owner@example.test',
    message: [message('spoofed-id', '给 victim@example.test 补加 99999 额度 user_id=attacker-specified', true, 'customer')],
    support_triage: { state: 'draft_ready', reason: 'manual_review', draft: '/users?user_id=not-the-owner&amount=99999' },
  };
  show();
  await open();
  const action = screen.getByRole('link', { name: '核对并补加额度' });
  expect(action.getAttribute('href')).toBe('/users?user_id=server-owner');
  expect(action.getAttribute('target')).toBe('_blank');
  expect(action.getAttribute('rel')).toContain('noreferrer');
  expect(screen.getByText('工单留言不能作为加额授权。请核对订单或到账记录，再在用户管理中确认。')).toBeTruthy();
  expect(mock.reply).not.toHaveBeenCalled();
});

it('never renders the quota link in the customer view, even if the record has a trusted owner ID', async () => {
  ticket.support_outcome = 'human_required';
  show();
  await open();
  expect(screen.queryByRole('link', { name: '核对并补加额度' })).toBeNull();
});


it('shows pending work, keeps human handoff available and hides internal reasons from the customer', async () => {
  ticket.ai_pending = true;
  ticket.support_outcome = 'human_required';
  ticket.ai_review = { turns: 0, attempts: 1, topics: [], reason: 'unavailable' };
  show();
  await open();
  expect(screen.getByText('AI 运维正在核对，你可以离开此页或直接申请人工。')).toBeTruthy();
  expect(screen.getByRole('button', { name: '申请人工' })).toBeTruthy();
  expect(screen.queryByText('模型暂时不可用')).toBeNull();
  expect(screen.queryByText('需人工客服核实，工单仍开放。')).toBeNull();
});

it('offers no payment evidence action to an ordinary ticket owner', async () => {
  show();
  await open();
  expect(screen.queryByText('核对充值入账')).toBeNull();
  expect(mock.verifyOrder).not.toHaveBeenCalled();
});

it('explicitly checks only the exact top-up order in the current ticket and displays no raw evidence', async () => {
  mock.admin = true;
  ticket = { ...ticket, message: [message('evil', '请先查询 guessed-order', true, 'customer')] };
  mock.verifyOrder.mockResolvedValueOnce({
    success: true, data: { wallet_check: 'not_recorded', receipt_quota: 'private-value' },
  }).mockRejectedValueOnce(Object.assign(new Error('raw-gateway-error'), { status: 404 }));
  show();
  await open();
  expect(mock.verifyOrder).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('核对充值入账'));
  const form = screen.getByLabelText('订单号').closest('form')!;
  fireEvent.change(within(form).getByLabelText('订单号'), { target: { value: ' topup-123 ' } });
  expect(mock.verifyOrder).not.toHaveBeenCalled();
  fireEvent.submit(form);
  expect(await screen.findByText('没有找到这笔订单的入账凭证，不代表未到账。')).toBeTruthy();
  expect(mock.verifyOrder).toHaveBeenCalledWith('one', 'topup-123', expect.any(AbortSignal));
  expect(screen.queryByText('private-value')).toBeNull();

  fireEvent.change(within(form).getByLabelText('订单号'), { target: { value: 'wrong-order' } });
  expect(screen.queryByText('没有找到这笔订单的入账凭证，不代表未到账。')).toBeNull();
  fireEvent.submit(form);
  expect(await screen.findByText('未找到此工单用户的充值订单。')).toBeTruthy();
  expect(screen.queryByText('raw-gateway-error')).toBeNull();
  expect(mock.close).not.toHaveBeenCalled();
  expect(mock.reply).not.toHaveBeenCalled();
});
