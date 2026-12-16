import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import i18n from 'i18next';
import { i18nReady } from '../i18n';
import type { TicketItem } from '../types';

const mocks = vi.hoisted(() => ({
  admin: true,
  list: vi.fn(),
  reply: vi.fn(),
  close: vi.fn(),
  archiveOwner: vi.fn(),
  archiveAdmin: vi.fn(),
  create: vi.fn(),
  toast: vi.fn(),
}));

vi.mock('../api', () => ({
  api: {
    ticketSummary: async () => ({ success: true, data: {
      manual: 2, human_requested: 1, ai_pending: 3, awaiting_user_confirmation: 4,
      ai_replied: 8, closed_by_customer_after_ai: 6, automation: 'configured',
    } }),
    adminListTickets: (params: { id?: string; search?: string; page?: number }) => mocks.list(params.id, params),
    listTickets: (id?: string) => mocks.list(id),
    adminReplyTicket: mocks.reply,
    replyTicket: mocks.reply,
    adminCloseTicket: mocks.close,
    closeTicket: mocks.close,
    archiveTicket: mocks.archiveOwner,
    adminArchiveTicket: mocks.archiveAdmin,
    createTicket: mocks.create,
  },
}));
vi.mock('../lib/utils', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/utils')>(),
  isAdmin: () => mocks.admin,
}));
vi.mock('../components/Toast', () => ({ useToast: () => mocks.toast }));

import Tickets from './Tickets';

const first: TicketItem = {
  id: 'first', subject: 'First ticket', user_id: 'u1', status: 0,
  reply_status: 0, level: 1, created_at: 1, updated_at: 1,
};
const second: TicketItem = { ...first, id: 'second', subject: 'Second ticket' };
const ok = <T,>(data: T) => ({ success: true, data });
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { resolve, promise };
}

function renderTickets(state?: unknown, search?: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <MemoryRouter initialEntries={[{ pathname: '/tickets', state, search }]}>
      <QueryClientProvider client={client}><Tickets /></QueryClientProvider>
    </MemoryRouter>,
  );
}

async function open(subject: string) {
  const row = (await screen.findByText(subject)).closest('tr')!;
  fireEvent.click(within(row).getByRole('button', { name: '展开详情' }));
}

beforeEach(async () => {
  await i18nReady;
  await i18n.changeLanguage('zh');
  localStorage.clear();
  vi.resetAllMocks();
  mocks.admin = true;
  mocks.list.mockImplementation(async (id?: string) =>
    id === first.id ? ok(first) : id === second.id ? ok(second) : { ...ok([first, second]), total: 2 });
});
afterEach(cleanup);

describe('工单：按角色显示与失败恢复', () => {
  it('普通用户看不到提交人或后台搜索；列表错误只提示一次并能重试', async () => {
    mocks.admin = false;
    mocks.list.mockRejectedValueOnce(new Error('internal ticket-store path'));
    renderTickets();
    expect((await screen.findByRole('alert')).textContent).toContain('工单列表加载失败，请重试。');
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(screen.queryByText(/internal ticket-store path|暂无工单/)).toBeNull();
    expect(screen.queryByPlaceholderText('搜索工单主题 / 提交人…')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(await screen.findByText(first.subject)).toBeTruthy();
    expect(screen.queryByRole('columnheader', { name: '提交人' })).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('响应无有效列表时不误报暂无工单', async () => {
    mocks.admin = false;
    mocks.list.mockResolvedValueOnce({ success: true, data: null });
    renderTickets();
    expect((await screen.findByRole('alert')).textContent).toContain('工单列表加载失败');
    expect(screen.queryByText('暂无工单')).toBeNull();
  });

  it('提交结果不明确时保留草稿，刷新列表不会再次提交', async () => {
    mocks.admin = false;
    mocks.create.mockRejectedValueOnce(new Error('internal ticket-store path'));
    renderTickets({ orderSupport: 'MANUAL-1234' });
    const message = screen.getByRole('textbox', { name: '工单内容' }) as HTMLTextAreaElement;
    fireEvent.change(message, { target: { value: '请帮我核对订单。' } });
    fireEvent.click(screen.getByRole('button', { name: '提交工单' }));
    expect((await screen.findByRole('alert')).textContent).toContain('草稿已保留');
    expect(screen.queryByText('internal ticket-store path')).toBeNull();
    expect(message.value).toBe('请帮我核对订单。');
    await screen.findByText(first.subject);
    fireEvent.click(screen.getByRole('button', { name: '刷新列表' }));
    await waitFor(() => expect(mocks.list).toHaveBeenCalledTimes(2));
    expect(mocks.create).toHaveBeenCalledTimes(1);
  });

  it('详情请求失败时不显示服务端错误，仍可再次打开同一笔工单', async () => {
    mocks.admin = false;
    renderTickets();
    await screen.findByText(first.subject);
    mocks.list.mockRejectedValueOnce(new Error('internal ticket-store path'));
    await open(first.subject);
    expect((await screen.findByRole('alert')).textContent).toContain('无法打开工单');
    expect(screen.queryByText('internal ticket-store path')).toBeNull();
    await open(first.subject);
    expect(await screen.findByRole('heading', { name: first.subject })).toBeTruthy();
  });
});

describe('订单求助草稿', () => {
  it('只预填主题，仍须用户填写内容并主动提交', async () => {
    mocks.admin = false;
    mocks.create.mockResolvedValue(ok(first));
    renderTickets({ orderSupport: 'MANUAL-1234' });

    expect((screen.getByRole('textbox', { name: '主题' }) as HTMLInputElement).value)
      .toBe('订单求助：MANUAL-1234');
    const message = screen.getByRole('textbox', { name: '工单内容' });
    expect((message as HTMLTextAreaElement).value).toBe('');
    expect(mocks.create).not.toHaveBeenCalled();

    fireEvent.change(message, { target: { value: '请帮我核对订单。' } });
    fireEvent.click(screen.getByRole('button', { name: '提交工单' }));
    await waitFor(() => expect(mocks.create).toHaveBeenCalledWith({
      subject: '订单求助：MANUAL-1234', level: 1, message: '请帮我核对订单。',
    }));
  });

  it.each(['MANUAL-1234\n', '<invalid>', 'x'.repeat(129), { id: 'MANUAL-1234' }])(
    '拒绝无效订单号且不使用 URL 查询参数 (%s)',
    async (orderSupport) => {
      mocks.admin = false;
      renderTickets({ orderSupport }, '?orderSupport=MANUAL-1234');
      await screen.findByRole('heading', { name: '我的工单' });
      expect(screen.queryByRole('textbox', { name: '主题' })).toBeNull();
      expect(mocks.create).not.toHaveBeenCalled();
    },
  );

  it('管理员访问不预填用户的工单草稿', async () => {
    renderTickets({ orderSupport: 'MANUAL-1234' });
    await screen.findByRole('heading', { name: '全部工单' });
    expect(screen.queryByRole('textbox', { name: '主题' })).toBeNull();
  });
});

describe('工单详情并发操作', () => {
  it('连续打开两笔工单时，迟到的详情不会覆盖最后选择', async () => {
    const late = deferred<ReturnType<typeof ok<TicketItem>>>();
    const list = mocks.list.getMockImplementation()!;
    mocks.list.mockImplementation((id?: string) => id === first.id ? late.promise : list(id));
    renderTickets();
    await open(first.subject);
    await open(second.subject);
    await screen.findByRole('heading', { name: second.subject });
    await act(async () => late.resolve(ok(first)));
    expect(screen.getByRole('heading', { name: second.subject })).toBeTruthy();
  });

  it('关闭请求未完成时不会重复关闭，也不会同时发送回复', async () => {
    const closing = deferred<ReturnType<typeof ok<TicketItem>>>();
    mocks.close.mockReturnValue(closing.promise);
    renderTickets();
    await open(first.subject);
    await screen.findByRole('heading', { name: first.subject });
    fireEvent.change(screen.getByRole('textbox', { name: i18n.t('回复内容') }), { target: { value: 'Draft' } });
    const close = screen.getByRole('button', { name: '关闭工单' });
    fireEvent.click(close);
    fireEvent.click(close);
    fireEvent.click(screen.getByRole('button', { name: '发送回复' }));
    expect(mocks.close).toHaveBeenCalledTimes(1);
    expect(mocks.reply).not.toHaveBeenCalled();
    const closed = { ...first, status: 1 };
    mocks.list.mockImplementation(async (id?: string) =>
      id === first.id ? ok(closed) : { ...ok([closed, second]), total: 2 });
    await act(async () => closing.resolve(ok(closed)));
    await waitFor(() => expect(screen.queryByRole('button', { name: '关闭工单' })).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: '返回' }));
    const row = (await screen.findByText(first.subject)).closest('tr')!;
    expect(await within(row).findByText('已关闭')).toBeTruthy();
  });

  it('用户回复完成时，不夺回已切换的工单或清除另一笔草稿', async () => {
    mocks.admin = false;
    const sending = deferred<ReturnType<typeof ok<TicketItem>>>();
    mocks.reply.mockReturnValue(sending.promise);
    renderTickets();
    await open(first.subject);
    await screen.findByRole('heading', { name: first.subject });
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'First reply' } });
    fireEvent.click(screen.getByRole('button', { name: '发送回复' }));
    fireEvent.click(screen.getByRole('button', { name: '返回' }));
    await open(second.subject);
    await screen.findByRole('heading', { name: second.subject });
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Second draft' } });
    await act(async () => sending.resolve(ok(first)));
    expect(screen.getByRole('heading', { name: second.subject })).toBeTruthy();
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('Second draft');
    expect(mocks.reply).toHaveBeenCalledWith(first.id, 'First reply');
  });
});

it('管理员按关键词搜索完整列表，而不是只筛当前页', async () => {
  const later = { ...first, id: 'later', subject: 'Delayed subscription', email: 'mary@example.com' };
  mocks.list.mockImplementation(async (_id, params) =>
    params?.search ? { ...ok([later]), total: 1 } : { ...ok([first, second]), total: 35 });
  renderTickets();
  await screen.findByText(first.subject);
  const jump = screen.getByRole('textbox', { name: '跳至页码' });
  fireEvent.change(jump, { target: { value: '2' } });
  fireEvent.keyDown(jump, { key: 'Enter' });
  await waitFor(() => expect(mocks.list).toHaveBeenLastCalledWith(undefined, expect.objectContaining({ page: 2 })));
  fireEvent.change(screen.getByPlaceholderText('搜索工单主题 / 提交人…'), {
    target: { value: '  MARY@  ' },
  });
  expect(await screen.findByText(later.subject)).toBeTruthy();
  expect(screen.queryByText(first.subject)).toBeNull();
  expect(screen.getByRole('combobox', { name: '每页条数' })).toBeTruthy();
  expect(mocks.list).toHaveBeenLastCalledWith(undefined, expect.objectContaining({ search: 'MARY@', page: 1 }));
  fireEvent.change(screen.getByPlaceholderText('搜索工单主题 / 提交人…'), { target: { value: '' } });
  expect(await screen.findByText(first.subject)).toBeTruthy();
  expect(screen.queryByText(later.subject)).toBeNull();
});

describe('关闭工单的删除', () => {
  it('打开中的工单没有删除入口', async () => {
    renderTickets();
    await open(first.subject);
    await screen.findByRole('heading', { name: first.subject });
    expect(screen.queryByRole('button', { name: '删除工单' })).toBeNull();
  });

  it.each([false, true])('仅确认后按当前角色删除 (管理员=%s)', async (admin) => {
    mocks.admin = admin;
    const closed = { ...first, status: 1 };
    let archived = false;
    mocks.list.mockImplementation(async (id?: string) =>
      id ? ok(closed) : { ...ok(archived ? [second] : [closed, second]), total: archived ? 1 : 2 });
    const action = admin ? mocks.archiveAdmin : mocks.archiveOwner;
    const other = admin ? mocks.archiveOwner : mocks.archiveAdmin;
    action.mockImplementation(async () => {
      archived = true;
      return ok({ changed: true });
    });
    renderTickets();
    await open(closed.subject);
    await screen.findByRole('heading', { name: closed.subject });
    fireEvent.click(screen.getByRole('button', { name: '删除工单' }));
    const modal = await screen.findByRole('dialog', { name: '删除已关闭工单？' });
    fireEvent.click(within(modal).getByRole('button', { name: '取消' }));
    expect(action).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '删除工单' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: '删除工单' }));
    await screen.findByText(second.subject);
    expect(screen.queryByText(closed.subject)).toBeNull();
    expect(action).toHaveBeenCalledTimes(1);
    expect(action).toHaveBeenCalledWith(closed.id);
    expect(other).not.toHaveBeenCalled();
  });
});


it('filters open tickets by server queue and clears that filter', async () => {
  renderTickets();
  const queue = await screen.findByRole('button', { name: /AI 处理中/ });
  expect(screen.getByText('已配置 AI 自动回复')).toBeTruthy();
  fireEvent.click(queue);
  await waitFor(() => expect(mocks.list).toHaveBeenLastCalledWith(undefined, expect.objectContaining({ queue: 'processing', page: 1 })));
  fireEvent.click(queue);
  await waitFor(() => expect(mocks.list.mock.calls.slice(-1)[0]?.[1].queue).toBeUndefined());
});

it('管理员分页档位不超过后端 100 行上限', async () => {
  renderTickets();
  await screen.findByText(first.subject);
  const sizeSelect = screen.getByRole('combobox', { name: '每页条数' }) as HTMLSelectElement;
  expect(Array.from(sizeSelect.options).map((option) => option.value)).toEqual(['20', '50', '100']);
  fireEvent.change(sizeSelect, { target: { value: '50' } });
  await waitFor(() => expect(mocks.list).toHaveBeenLastCalledWith(
    undefined,
    expect.objectContaining({ page: 1, page_size: 50 }),
  ));
});
