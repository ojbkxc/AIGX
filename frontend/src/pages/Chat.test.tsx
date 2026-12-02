/**
 * /chat 对话形态回归（对齐 A2A v3.5.1 assistant 页）。
 *
 * 钉住四件事（都对着「用户看得见的结构」，不看内部实现）：
 * 1. **左栏**：新建对话 + 历史列表 + 空态文案（A2A assistant-shell 的分区）；
 * 2. **右栏**：顶栏会话标题、消息列空态「开始一个新对话」；
 * 3. **输入区**：文本域 + 发送键 + 模型·等级胶囊 + 权限胶囊；
 * 4. **AIGX 独有项不许因对齐而消失**：顶栏「调试」能切到调试视图并返回；
 *    设置抽屉里有「AIGX 独有项」一节。
 *
 * 旧的 /chat 把这四样全部外包给 ChatDebugger 的 playground 形态：那时页面上
 * 没有左栏、没有 840px 消息列、也没有「调试」入口（调试器自己就是界面）。
 * 所以下面每一条断言都能区分改造前后 —— 全绿不代表改造前也绿。
 */
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import type { ReactElement } from 'react';

/** ChatDebugger 是 63KB 的调试器，本测只关心它是否被挂到「调试视图」里，
 *  故整体替换成一个带标记的占位（顺带避免它自己的 api 调用与懒加载）。 */
vi.mock('../components/ChatDebugger', () => ({
  default: () => 'CHAT_DEBUGGER_SLOT',
  __esModule: true,
}));

/** Toast 替身：**必须是稳定引用**。若每次渲染都返回新函数，页面里挂在它上面的
 *  useCallback / useEffect 会每帧重建（真实 Provider 的 addToast 是 useCallback，
 *  稳定）。页面侧也已走 ref 兜底，这里照样钉住稳定，两道都硬。 */
const toastAdd = (): void => undefined;
vi.mock('../components/Toast', () => ({
  useToast: () => toastAdd,
  ToastProvider: ({ children }: { children: ReactElement }) => children,
}));

const apiMock = vi.hoisted(() => ({
  listModels: vi.fn(),
  listChatSessions: vi.fn(),
  getChatSession: vi.fn(),
  createChatSession: vi.fn(),
  deleteChatSession: vi.fn(),
  renameChatSession: vi.fn(),
  forkChatSession: vi.fn(),
  replaceChatMessages: vi.fn(),
  testChannelChat: vi.fn(),
  getAgentConfig: vi.fn(),
  getChatSettings: vi.fn(),
  listChannels: vi.fn(),
  saveChatSettings: vi.fn(),
}));

vi.mock('../api', () => ({ api: apiMock }));

import Chat from './Chat';

beforeEach(() => {
  localStorage.clear();
  apiMock.listModels.mockResolvedValue({ data: [{ id: 'gpt-4o-mini' }, { id: 'claude-3-5-sonnet' }] });
  apiMock.listChatSessions.mockResolvedValue({ data: [] });
  apiMock.createChatSession.mockResolvedValue({ data: { id: 'sess-1', title: '', model: '' } });
  apiMock.getChatSession.mockResolvedValue({ data: { session: { id: 'sess-1', title: '', model: '' }, messages: [] } });
  apiMock.replaceChatMessages.mockResolvedValue({ data: { count: 0 } });
  apiMock.getAgentConfig.mockResolvedValue({ data: { tools: [] } });
  apiMock.getChatSettings.mockResolvedValue({ data: {} });
  apiMock.listChannels.mockResolvedValue({ data: [] });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('/chat 对话形态', () => {
  it('左栏 + 顶栏 + 空态齐备（A2A 分区）', async () => {
    render(<Chat />);

    // 左栏：A2A assistant-shell 的「新对话」按钮
    expect(await screen.findByRole('button', { name: /新对话/ })).toBeTruthy();
    // 首启拉列表；列表为空时页面会立刻建一条空白会话（A2A 的 activate 同语义：
    // 进来就能打字，不必先点「新对话」），所以左栏出现的是「未命名对话」项，
    // 而不是列表空态 —— 空态只在「用户删光全部会话」时出现。
    await waitFor(() => expect(apiMock.listChatSessions).toHaveBeenCalled());
    await waitFor(() => expect(apiMock.createChatSession).toHaveBeenCalled());
    expect(await screen.findByText('未命名对话')).toBeTruthy();

    // 右栏空态（A2A 的 asst-empty 文案）
    expect(await screen.findByText('开始一个新对话')).toBeTruthy();

    // 顶栏：标题兜底「新对话」+ 调试入口 + 设置入口
    expect(screen.getByRole('button', { name: '助手设置' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '调试' })).toBeTruthy();
  });

  it('会话列表非空时左栏逐项显示标题与时间', async () => {
    const now = Math.floor(Date.now() / 1000);
    apiMock.listChatSessions.mockResolvedValue({
      data: [
        { id: 'old-1', title: '排查 502', model: 'gpt-4o-mini', updated_at: now, title_source: 'user' },
        { id: 'old-2', title: '总结日志', model: 'gpt-4o-mini', updated_at: now - 86400, title_source: 'auto' },
      ],
    });
    apiMock.getChatSession.mockResolvedValue({
      data: { session: { id: 'old-1', title: '排查 502', model: 'gpt-4o-mini' }, messages: [] },
    });

    const view = render(<Chat />);
    await waitFor(() => expect(apiMock.listChatSessions).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 80));

    // 标题会同时出现在左栏列表项与顶栏（当前会话标题），所以用 getAllByText。
    expect(view.container.textContent).toContain('排查 502');
    expect(view.container.textContent).toContain('总结日志');
    // AIGX 独有：命名来源徽标（手工 / 自动）
    expect(screen.getByText('手工')).toBeTruthy();
    expect(screen.getByText('自动')).toBeTruthy();
    // 时间/模型副行：今天显示 HH:MM，昨天显示 M/D —— 只断言「有 · 模型名」的
    // 副行存在，不钉时间格式（toLocaleTimeString 随运行环境变）。
    expect(screen.getAllByText(/· gpt-4o-mini/).length).toBeGreaterThan(0);
  });

  it('输入区有文本域 / 发送键 / 模型胶囊 / 权限胶囊', async () => {
    render(<Chat />);
    await screen.findByText('开始一个新对话');

    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    expect(textarea).toBeTruthy();
    expect(screen.getByRole('button', { name: '发送' })).toBeTruthy();
    // 模型胶囊：模型列表拉回后默认选中第一个，胶囊里应有模型名
    await waitFor(() => expect(screen.getAllByText('gpt-4o-mini').length).toBeGreaterThan(0));
    // 权限胶囊（A2A 的第二个胶囊；AIGX 侧标注为「暂无执行通道」）
    expect(screen.getByRole('button', { name: /变更前确认|完全访问/ })).toBeTruthy();
    // AIGX 独有：思考强度快捷 pill
    expect(screen.getByRole('button', { name: /思考/ })).toBeTruthy();
  });

  it('顶栏「调试」切到调试视图，再返回对话（AIGX 独有入口）', async () => {
    render(<Chat />);
    await screen.findByText('开始一个新对话');

    fireEvent.click(screen.getByRole('button', { name: '调试' }));
    // 调试视图里挂的是 ChatDebugger（此处被替换成占位文本）
    expect(await screen.findByText('CHAT_DEBUGGER_SLOT')).toBeTruthy();
    // 对话态被换下：空态不再渲染
    expect(screen.queryByText('开始一个新对话')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '返回对话' }));
    expect(await screen.findByText('开始一个新对话')).toBeTruthy();
  });

  it('设置抽屉落在右侧且含「AIGX 独有项」一节', async () => {
    render(<Chat />);
    await screen.findByText('开始一个新对话');

    fireEvent.click(screen.getByRole('button', { name: '助手设置' }));
    const drawer = await screen.findByRole('dialog', { name: '助手设置' });
    expect(drawer.className).toContain('asst-drawer');
    // A2A 的三节
    expect(screen.getByText('默认行为')).toBeTruthy();
    expect(screen.getByText('系统提示词')).toBeTruthy();
    expect(screen.getByText('工具')).toBeTruthy();
    // AIGX 独有项（A2A 没有，必须保留入口）
    expect(screen.getByText('AIGX 独有项')).toBeTruthy();
    expect(screen.getByText(/打开调试视图（SSE 报文/)).toBeTruthy();
  });

  it('群聊/梦境会话：顶栏下显示绑定角色名册（群聊接线 2b）', async () => {    localStorage.setItem('aigx_playground_active', 'sess-1');
    localStorage.setItem(
      'aigx_dreamland_session:sess-1',
      JSON.stringify({
        sessionId: 'sess-1',
        characters: [
          { id: 'a', name: '温言', avatar: '🌙' },
          { id: 'b', name: '沈砚', avatar: '' },
        ],
        systemPrompt: '群聊提示',
        updatedAt: 1,
      }),
    );
    apiMock.listChatSessions.mockResolvedValue({
      data: [{ id: 'sess-1', title: '群聊', model: 'gpt-4o-mini', updated_at: 1 }],
    });
    apiMock.getChatSession.mockResolvedValue({
      data: { session: { id: 'sess-1', title: '群聊', model: '' }, messages: [] },
    });

    render(<Chat />);
    // 名册 chip：两个角色名都渲染（无消息也显示名册——消息为空走空态分支，
    // 名册在 asst-roster，位于对话视图分支内）
    expect(await screen.findAllByText('群聊')).toBeTruthy();
    await waitFor(() => {
      expect(screen.getByText('温言')).toBeTruthy();
      expect(screen.getByText('沈砚')).toBeTruthy();
    });
  });

  it('反推角色卡：非流式提取 → 预览 → 存入梦境（批 6）', async () => {
    apiMock.listChatSessions.mockResolvedValue({
      data: [{ id: 'sess-1', title: '梦境', model: 'gpt-4o-mini', updated_at: 1 }],
    });
    apiMock.getChatSession.mockResolvedValue({
      data: {
        session: { id: 'sess-1', title: '梦境', model: 'gpt-4o-mini' },
        messages: [
          { role: 'user', content: '你是谁' },
          { role: 'assistant', content: '我是夜航，这趟深夜航班的机长。' },
        ],
      },
    });
    apiMock.testChannelChat.mockResolvedValue({
      data: { content: JSON.stringify({ data: { name: '夜航', description: '深夜航班的机长' } }) },
    });

    render(<Chat />);
    await screen.findAllByText('梦境');
    await waitFor(() => expect(screen.getByText('我是夜航，这趟深夜航班的机长。')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: '反推角色卡' }));
    await waitFor(() => expect(apiMock.testChannelChat).toHaveBeenCalledWith(
      expect.objectContaining({ stream: false, max_tokens: 800 }),
    ));
    // 预览抽屉：卡名渲染（抽屉外层是 aria-hidden 遮罩，按钮走 DOM 查询取）
    await waitFor(() => expect(screen.getByText('夜航')).toBeTruthy());
    fireEvent.click(screen.getByText('存入梦境'));
    await waitFor(() => {
      const list = JSON.parse(localStorage.getItem('aigx_dreamland_characters') ?? '[]') as Array<{ name: string }>;
      expect(list.some((c) => c.name === '夜航')).toBe(true);
    });
  });

  it('反推角色卡：模型输出不是卡 JSON → 展示原始输出，不造空卡（批 6）', async () => {
    apiMock.listChatSessions.mockResolvedValue({
      data: [{ id: 'sess-1', title: '闲聊', model: 'gpt-4o-mini', updated_at: 1 }],
    });
    apiMock.getChatSession.mockResolvedValue({
      data: {
        session: { id: 'sess-1', title: '闲聊', model: 'gpt-4o-mini' },
        messages: [
          { role: 'user', content: '今天天气如何' },
          { role: 'assistant', content: '晴，微风。' },
        ],
      },
    });
    apiMock.testChannelChat.mockResolvedValue({ data: { content: '抱歉，我无法完成这个任务。' } });

    render(<Chat />);
    await screen.findAllByText('闲聊');
    await waitFor(() => expect(screen.getByText('晴，微风。')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: '反推角色卡' }));
    // 原始输出展示在预览 <pre> 里（标题总结同走了 mock，正文可能也出现在顶栏——
    // 只断言抽屉里的 pre）；梦境存储没有被写入任何卡
    await waitFor(() => expect(screen.getByText(/未造空卡/)).toBeTruthy());
    expect(document.querySelector('pre')?.textContent).toContain('抱歉，我无法完成这个任务。');
    expect(JSON.parse(localStorage.getItem('aigx_dreamland_characters') ?? '[]')).toEqual([]);
  });

  it('心动梦境交接写会话级 binding，不改全局助手配置（R1）', async () => {
    // 场景：用户带着一条 Dreamland 交接进入 /chat，活动会话 sess-1 匹配交接 sessionId。
    localStorage.setItem('aigx_playground_active', 'sess-1');
    // 预置一份全局助手配置（含另一个 systemPrompt）——交接后必须原样不动
    localStorage.setItem(
      'aigx_chat_assistant_cfg',
      JSON.stringify({ systemPrompt: '全局提示词', systemPromptEnabled: true }),
    );
    localStorage.setItem(
      'aigx_dreamland_prompt',
      JSON.stringify({
        sessionId: 'sess-1',
        prompt: '扮演温言',
        name: '温言',
        characters: [{ id: 'c1', name: '温言', avatar: '🌙' }],
      }),
    );
    apiMock.listChatSessions.mockResolvedValue({
      data: [{ id: 'sess-1', title: '梦境', model: 'gpt-4o-mini', updated_at: 1 }],
    });

    render(<Chat />);
    await screen.findAllByText('梦境');

    // 交接键消费后删除
    await waitFor(() => expect(localStorage.getItem('aigx_dreamland_prompt')).toBeNull());
    // 会话级 binding 落了角色提示与名册
    const binding = JSON.parse(localStorage.getItem('aigx_dreamland_session:sess-1') ?? 'null') as {
      systemPrompt?: string;
      characters?: Array<{ name: string }>;
    };
    expect(binding?.systemPrompt).toBe('扮演温言');
    expect(binding?.characters?.[0]?.name).toBe('温言');
    // 全局助手配置未被污染（R1 的核心断言）
    const cfg = JSON.parse(localStorage.getItem('aigx_chat_assistant_cfg') ?? 'null') as {
      systemPrompt?: string;
    };
    expect(cfg?.systemPrompt).toBe('全局提示词');
  });
});
