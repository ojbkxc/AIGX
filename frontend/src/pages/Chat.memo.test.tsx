/**
 * /chat 输入时历史消息不重渲染（MessageRow memo + 稳定回调）。
 *
 * 钉住 Chat 传给 AsstMessages 的 onFork 必须是稳定引用：内联箭头会让
 * MessageRow 的浅比较每帧失败，于是每敲一个字都重跑所有历史消息的 markdown
 * 渲染。这里用计数桩模拟 MessageViewer，输入草稿后断言历史消息渲染次数不变。
 */
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { render, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const renderCount = new Map<string, number>();

// 真实 react-i18next 未初始化时 useTranslation 返回的 t 可能每帧换引用，
// 会让所有依赖 t 的 useCallback 重建，掩盖本测要钉住的 onFork 稳定性。
const translate = vi.hoisted(() => (key: string) => key);
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: translate, i18n: { language: 'zh' } }),
}));

vi.mock('../components/ChatDebugger', () => ({
  default: () => 'CHAT_DEBUGGER_SLOT',
  __esModule: true,
}));

const toastAdd = vi.hoisted(() => vi.fn());
vi.mock('../components/Toast', () => ({
  useToast: () => toastAdd,
  ToastProvider: ({ children }: { children: React.ReactElement }) => children,
}));

vi.mock('../components/MessageViewer', () => ({
  default: ({ content }: { content: string }) => {
    renderCount.set(content, (renderCount.get(content) ?? 0) + 1);
    return <div data-testid="mv">{content}</div>;
  },
  __esModule: true,
}));

const apiMock = vi.hoisted(() => ({
  listModels: vi.fn(),
  listModelMeta: vi.fn(),
  getMe: vi.fn(),
  upsertDreamlandCharacter: vi.fn(),
  listChatSessions: vi.fn(),
  getChatSession: vi.fn(),
  createChatSession: vi.fn(),
  deleteChatSession: vi.fn(),
  renameChatSession: vi.fn(),
  forkChatSession: vi.fn(),
  replaceChatMessages: vi.fn(),
  testChannelChat: vi.fn(),
  testChannelChatStream: vi.fn(),
  getAgentConfig: vi.fn(),
  getChatSettings: vi.fn(),
  listChannels: vi.fn(),
  saveChatSettings: vi.fn(),
}));

vi.mock('../api', () => ({ api: apiMock, testChannelChatStream: apiMock.testChannelChatStream }));

import Chat from './Chat';
import { invalidateRegexPresetsCache } from '../lib/regex-presets';

beforeEach(() => {
  vi.resetAllMocks();
  renderCount.clear();
  localStorage.clear();
  invalidateRegexPresetsCache();
  localStorage.setItem('token', 'fixture-token');
  apiMock.listModelMeta.mockResolvedValue({ data: {} });
  apiMock.getMe.mockResolvedValue({ success: true, data: { id: 'test-owner' } });
  apiMock.upsertDreamlandCharacter.mockResolvedValue({ success: true });
  apiMock.listModels.mockResolvedValue({ data: [{ id: 'gpt-4o-mini' }] });
  apiMock.listChatSessions.mockResolvedValue({
    data: [{ id: 'sess-1', title: '问答', model: 'gpt-4o-mini', updated_at: 1 }],
  });
  apiMock.getChatSession.mockResolvedValue({
    data: {
      session: { id: 'sess-1', user_id: 'test-owner', title: '问答', model: 'gpt-4o-mini' },
      messages: [
        { role: 'user', content: '我的问题' },
        { role: 'assistant', content: '回复A' },
      ],
    },
  });
  apiMock.replaceChatMessages.mockResolvedValue({ success: true, data: { count: 2 } });
  apiMock.testChannelChatStream.mockResolvedValue(undefined);
  apiMock.getAgentConfig.mockResolvedValue({ data: { tools: [] } });
  apiMock.getChatSettings.mockResolvedValue({ data: {} });
  apiMock.listChannels.mockResolvedValue({ data: [] });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('/chat 历史消息 memo', () => {
  it('输入草稿不会重渲染历史消息', async () => {
    render(<MemoryRouter><Chat /></MemoryRouter>);
    const input = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: '聊天输入框' });
    await screen.findByText('回复A');
    // 首次挂载可能因加载态切换渲染多次；记录稳定后的基线，比较输入前后是否增长。
    await waitFor(() => expect(renderCount.get('回复A') ?? 0).toBeGreaterThan(0));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const beforeReply = renderCount.get('回复A');
    const beforeQuestion = renderCount.get('我的问题');

    fireEvent.change(input, { target: { value: '正在输入的草稿' } });
    await waitFor(() => expect(input.value).toBe('正在输入的草稿'));
    // 父级已因草稿状态重渲染；历史消息的 MessageViewer 计数必须保持不变。
    expect(renderCount.get('我的问题')).toBe(beforeQuestion);
    expect(renderCount.get('回复A')).toBe(beforeReply);
  });

  it('display 正则改写历史消息时输入草稿也不重渲染', async () => {
    localStorage.setItem('aigx_dreamland_regex_presets', JSON.stringify([
      { id: 'p1', name: 'display', find: '回复', replace: '答复', flags: 'g', scope: 'display', enabled: true },
    ]));
    invalidateRegexPresetsCache();
    render(<MemoryRouter><Chat /></MemoryRouter>);
    const input = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: '聊天输入框' });
    await screen.findByText('答复A');
    await waitFor(() => expect(renderCount.get('答复A') ?? 0).toBeGreaterThan(0));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const beforeReply = renderCount.get('答复A');

    fireEvent.change(input, { target: { value: '正在输入的草稿' } });
    await waitFor(() => expect(input.value).toBe('正在输入的草稿'));
    // 正则改写后的历史消息对象引用必须稳定，否则 MessageViewer 会逐键重跑。
    expect(renderCount.get('答复A')).toBe(beforeReply);
  });
});
