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
import { render, screen, cleanup, fireEvent, waitFor, act, within } from '@testing-library/react';
import type { ReactElement } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { ChatRequestError, ContentPolicyBlockedError } from '../api/stream';

/** ChatDebugger 是 63KB 的调试器，本测只关心它是否被挂到「调试视图」里，
 *  故整体替换成一个带标记的占位（顺带避免它自己的 api 调用与懒加载）。 */
vi.mock('../components/ChatDebugger', () => ({
  default: () => 'CHAT_DEBUGGER_SLOT',
  __esModule: true,
}));

/** Toast 替身：**必须是稳定引用**。若每次渲染都返回新函数，页面里挂在它上面的
 *  useCallback / useEffect 会每帧重建（真实 Provider 的 addToast 是 useCallback，
 *  稳定）。页面侧也已走 ref 兜底，这里照样钉住稳定，两道都硬。 */
const toastAdd = vi.hoisted(() => vi.fn());
vi.mock('../components/Toast', () => ({
  useToast: () => toastAdd,
  ToastProvider: ({ children }: { children: ReactElement }) => children,
}));

const apiMock = vi.hoisted(() => ({
  listModels: vi.fn(),
  listModelMeta: vi.fn(),
  getAssistantConfig: vi.fn(),
  saveAssistantConfig: vi.fn(),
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
import { dreamlandOwnerKey } from '../lib/storage-keys';

beforeEach(() => {
  // Drop unconsumed once-only responses as well as calls from the previous test.
  vi.resetAllMocks();
  localStorage.clear();
  apiMock.listModelMeta.mockResolvedValue({ data: {} });
  localStorage.setItem('token', 'fixture-token');
  apiMock.getMe.mockResolvedValue({ success: true, data: { id: 'test-owner' } });
  apiMock.upsertDreamlandCharacter.mockResolvedValue({ success: true });
  apiMock.listModels.mockResolvedValue({ data: [{ id: 'gpt-4o-mini' }, { id: 'claude-3-5-sonnet' }] });
  apiMock.getAssistantConfig.mockResolvedValue({ data: { config: {} } });
  apiMock.saveAssistantConfig.mockResolvedValue({ data: { config: {} } });
  apiMock.listChatSessions.mockResolvedValue({ data: [] });
  apiMock.createChatSession.mockResolvedValue({ data: { id: 'sess-1', title: '', model: '' } });
  apiMock.getChatSession.mockImplementation(async (id: string) => ({ data: { session: { id, title: '', model: '' }, messages: [] } }));
  apiMock.replaceChatMessages.mockImplementation(async (_id, messages) => ({ success: true, data: { count: messages.length } }));
  apiMock.testChannelChatStream.mockResolvedValue(undefined);
  apiMock.getAgentConfig.mockResolvedValue({ data: { tools: [] } });
  apiMock.getChatSettings.mockResolvedValue({ data: {} });
  apiMock.listChannels.mockResolvedValue({ data: [] });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('/chat 旧会话迁移', () => {
  const legacyKey = 'aigx_playground_sessions';
  const cached = JSON.stringify([{ id: 'old-local', title: '本机会话', model: 'gpt-4o-mini', messages: [] }]);

  it.each(['unavailable', 'old server'] as const)('不自动导入且保留缓存：%s', async (kind) => {
    localStorage.setItem(legacyKey, cached);
    if (kind === 'unavailable') apiMock.listChatSessions.mockRejectedValueOnce(new Error('fixture offline'));
    else apiMock.listChatSessions.mockResolvedValueOnce({ success: true, data: [] });
    render(<Chat />);
    await screen.findByText('开始一个新对话');
    expect(screen.queryByRole('button', { name: '导入本机会话' })).toBeNull();
    expect(apiMock.createChatSession.mock.calls.some(([body]) => body?.legacy_import)).toBe(false);
    expect(localStorage.getItem(legacyKey)).toBe(cached);
  });

  it('有迁移能力时仍需确认，并将本机记录绑定到核实过的当前账号', async () => {
    localStorage.setItem(legacyKey, cached);
    apiMock.listChatSessions.mockResolvedValue({ success: true, data: [], legacy_import_supported: true });
    apiMock.createChatSession.mockImplementation(async (body) => body.legacy_import
      ? { success: true, legacy_import_applied: true, data: { id: 'remote-migrated', user_id: 'test-owner' } }
      : { success: true, data: { id: 'sess-1' } });
    render(<Chat />);
    fireEvent.click(await screen.findByRole('button', { name: '导入本机会话' }));
    const confirm = await screen.findByRole('dialog', { name: '导入本机会话' });
    expect(apiMock.createChatSession.mock.calls.some(([body]) => body?.legacy_import)).toBe(false);
    fireEvent.click(within(confirm).getByRole('button', { name: /^导入$/ }));
    await waitFor(() => expect(localStorage.getItem(legacyKey)).toBe('[]'));
    expect(apiMock.createChatSession).toHaveBeenCalledWith(expect.objectContaining({
      legacy_import: { owner_id: 'test-owner', source_id: 'old-local', messages: [] },
    }));
  });
});

describe('/chat 对话形态', () => {
  it.each(['chat', 'dreamland'])('提示词从加号进入，经预览后才追加，既不发送也不覆盖原稿 (%s)', async (surface) => {
    localStorage.setItem('aigx_prompts', JSON.stringify([
      { name: '写下步骤', content: '请按步骤说明。', enabled: true },
      { name: '不用的模板', content: '不可选', enabled: false },
    ]));
    render(<MemoryRouter><Chat dreamlandSessionId={surface === 'dreamland' ? 'sess-1' : undefined} /></MemoryRouter>);
    const draft = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: '聊天输入框' });
    fireEvent.change(draft, { target: { value: '原来的问题' } });
    fireEvent.click(screen.getByRole('button', { name: '添加图片或文件' }));
    fireEvent.click(screen.getByRole('button', { name: '提示词' }));
    const picker = await screen.findByRole('dialog', { name: '提示词' });
    fireEvent.click(within(picker).getByRole('button', { name: '写下步骤' }));
    expect(draft.value).toBe('原来的问题');
    expect(within(picker).queryByRole('button', { name: '不用的模板' })).toBeNull();
    fireEvent.click(within(picker).getByRole('button', { name: '追加到草稿' }));
    expect(draft.value).toBe('原来的问题\n\n请按步骤说明。');
    expect(apiMock.testChannelChatStream).not.toHaveBeenCalled();
  });

  it.each(['chat', 'dreamland'])('粘贴混合文字和文件不丢文本，通过选区替换且不会自动发送 (%s)', async (surface) => {
    render(<MemoryRouter><Chat dreamlandSessionId={surface === 'dreamland' ? 'sess-1' : undefined} /></MemoryRouter>);
    const input = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: '聊天输入框' });
    fireEvent.change(input, { target: { value: '前面旧词后面' } });
    input.setSelectionRange(2, 4);
    const file = Object.assign(new File(['sample'], 'mixed.txt', { type: 'text/plain' }), { text: async () => 'sample' });
    fireEvent.paste(input, {
      clipboardData: { getData: () => '新词', items: [{ kind: 'file', getAsFile: () => file }] },
    });
    expect(await screen.findByText('mixed.txt')).toBeTruthy();
    expect(input.value).toBe('前面新词后面');
    expect(input.selectionStart).toBe(4);
    expect(apiMock.testChannelChatStream).not.toHaveBeenCalled();
  });

  it('确认输入法候选和 Shift+Enter 不发送，普通 Enter 仍然发送', async () => {
    apiMock.testChannelChatStream.mockResolvedValueOnce(undefined);
    render(<MemoryRouter><Chat /></MemoryRouter>);
    const input = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: '聊天输入框' });
    fireEvent.change(input, { target: { value: '正在写中文' } });
    const send = screen.getByRole<HTMLButtonElement>('button', { name: '发送' });
    await waitFor(() => expect(send.disabled).toBe(false));
    expect(fireEvent.keyDown(input, { key: 'Enter', shiftKey: true })).toBe(true);
    fireEvent.compositionStart(input);
    expect(fireEvent.keyDown(input, { key: 'Enter' })).toBe(true);
    fireEvent.compositionEnd(input);
    expect(fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 })).toBe(true);
    expect(apiMock.testChannelChatStream).not.toHaveBeenCalled();
    expect(fireEvent.keyDown(input, { key: 'Enter' })).toBe(false);
    await waitFor(() => expect(apiMock.testChannelChatStream).toHaveBeenCalledOnce());
  });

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

    // 非管理账号有对话设置，但没有运维调试入口。
    expect(screen.getByRole('button', { name: '助手设置' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '调试' })).toBeNull();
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
    // 没有模型声明不显示另一个混用通用档位的快捷开关。
    expect(document.querySelector('.effort-pill')).toBeNull();
  });

  it('管理员顶栏「调试」切到调试视图，再返回对话', async () => {
    localStorage.setItem('role', 'admin');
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

  it('管理员设置仍可读取运维工具并打开调试', async () => {
    localStorage.setItem('role', 'admin');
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
    await waitFor(() => expect(apiMock.getAgentConfig).toHaveBeenCalled());
    expect(apiMock.listModelMeta).not.toHaveBeenCalled();
  });

  it.each([
    [undefined, null],
    [['low', 'high', 'xhigh', 'max', 'off'], 'max'],
  ] as const)('普通聊天从用户可见模型读取思考档位：%j', async (declaration, expected) => {
    localStorage.setItem('role', 'user');
    localStorage.setItem('aigx_chat_assistant_cfg', JSON.stringify({ model: 'gpt-6.3-astra', reasoning: 'max' }));
    apiMock.listModels.mockResolvedValue({ data: [{
      id: 'gpt-6.3-astra', reasoning_levels: declaration,
    }] });
    render(<MemoryRouter><Chat /></MemoryRouter>);
    const draft = await screen.findByRole('textbox', { name: '聊天输入框' });
    const menu = document.querySelector<HTMLButtonElement>('[data-asst-trigger="model"]')!;
    await waitFor(() => expect(menu.textContent).toContain(expected ? 'Max' : '跟随模型'));
    fireEvent.click(menu);
    fireEvent.click(screen.getByRole('button', { name: /推理等级/ }));
    expect(Boolean(screen.queryByRole('button', { name: 'max' }))).toBe(Boolean(expected));
    expect(screen.queryByRole('button', { name: 'off' })).toBeNull();
    if (expected) fireEvent.click(screen.getByRole('button', { name: 'max' }));
    else fireEvent.click(menu);
    fireEvent.change(draft, { target: { value: 'fixture only' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(apiMock.testChannelChatStream).toHaveBeenCalled());
    const wire = apiMock.testChannelChatStream.mock.calls[0]?.[0];
    if (expected) expect(wire.reasoning_effort).toBe(expected);
    else expect(wire).not.toHaveProperty('reasoning_effort');
    expect(apiMock.listModelMeta).not.toHaveBeenCalled();
  });

  it('切换到没有思考声明的模型后不继承上一个模型的 max', async () => {
    localStorage.setItem('role', 'user');
    localStorage.setItem('aigx_chat_assistant_cfg', JSON.stringify({ model: 'gpt-6.3-astra', reasoning: 'max' }));
    apiMock.listModels.mockResolvedValue({ data: [
      { id: 'gpt-6.3-astra', reasoning_levels: ['max'] }, { id: 'other-model' },
    ] });
    render(<MemoryRouter><Chat /></MemoryRouter>);
    const draft = await screen.findByRole('textbox', { name: '聊天输入框' });
    const modelTrigger = document.querySelector<HTMLButtonElement>('[data-asst-trigger="model"]')!;
    await waitFor(() => expect(modelTrigger.textContent).toContain('Max'));
    fireEvent.click(modelTrigger);
    fireEvent.click(screen.getByText('模型', { selector: '.asst-pr-k' }));
    const search = screen.getByRole('textbox', { name: '搜索模型…' });
    fireEvent.change(search, { target: { value: 'other' } });
    fireEvent.click(screen.getByRole('button', { name: 'other-model' }));
    expect(modelTrigger.textContent).toContain('跟随模型');
    expect(document.activeElement).toBe(modelTrigger);
    fireEvent.change(draft, { target: { value: 'fixture only' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(apiMock.testChannelChatStream).toHaveBeenCalled());
    const request = apiMock.testChannelChatStream.mock.calls[0]?.[0];
    expect(request.model).toBe('other-model');
    expect(request).not.toHaveProperty('reasoning_effort');
    expect(apiMock.listModelMeta).not.toHaveBeenCalled();
  });

  it.each(['chat', 'dreamland'])('普通用户的 %s 设置不读取或显示运维配置', async (surface) => {
    localStorage.setItem('role', 'user');
    render(<MemoryRouter><Chat dreamlandSessionId={surface === 'dreamland' ? 'sess-1' : undefined} /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: '助手设置' }));
    const drawer = await screen.findByRole('dialog', { name: '助手设置' });
    expect(within(drawer).getByText('会话标题设置')).toBeTruthy();
    expect(within(drawer).getByText('系统提示词')).toBeTruthy();
    expect(within(drawer).queryByText('权限模式')).toBeNull();
    expect(within(drawer).queryByText('工具', { exact: true })).toBeNull();
    expect(within(drawer).queryByText('后端聊天设置')).toBeNull();
    expect(screen.queryByRole('button', { name: '调试' })).toBeNull();
    expect(apiMock.listModelMeta).not.toHaveBeenCalled();
    expect(apiMock.getAgentConfig).not.toHaveBeenCalled();
  });

  it('群聊/梦境会话：顶栏下显示绑定角色名册（群聊接线 2b）', async () => {    localStorage.setItem('aigx_playground_active', 'sess-1');
    localStorage.setItem(
      'aigx_dreamland_session:sess-1',
      JSON.stringify({
        sessionId: 'sess-1',
        ownerId: 'test-owner',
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
      data: { session: { id: 'sess-1', user_id: 'test-owner', title: '群聊', model: '' }, messages: [] },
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
      const list = JSON.parse(localStorage.getItem(dreamlandOwnerKey('aigx_dreamland_characters', 'test-owner')) ?? '[]') as Array<{ name: string }>;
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
    expect(JSON.parse(localStorage.getItem(dreamlandOwnerKey('aigx_dreamland_characters', 'test-owner')) ?? '[]')).toEqual([]);
  });

  it('不读取或删除没有所有者的旧梦境交接', async () => {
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

    expect(localStorage.getItem('aigx_dreamland_prompt')).toContain('扮演温言');
    expect(localStorage.getItem('aigx_dreamland_session:sess-1')).toBeNull();
    expect(screen.queryByText('温言')).toBeNull();
    // 全局助手配置未被污染（R1 的核心断言）
    const cfg = JSON.parse(localStorage.getItem('aigx_chat_assistant_cfg') ?? 'null') as {
      systemPrompt?: string;
    };
    expect(cfg?.systemPrompt).toBe('全局提示词');
  });
});

describe('/chat 输入与会话层修复（P1-1 / P1-2 / S-01）', () => {
  function seedConversation(): void {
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
    apiMock.testChannelChatStream.mockResolvedValue(undefined);
  }

  it.each(['web_chat', 'dreamland'] as const)('请求记录携带 %s 客户端页面标注', async (surface) => {
    if (surface === 'dreamland') localStorage.setItem('aigx_dreamland_session:sess-1', JSON.stringify({
      sessionId: 'sess-1', ownerId: 'test-owner', characters: [], systemPrompt: '以角色身份友好回答。', updatedAt: 1,
    }));
    seedConversation();
    render(
      <MemoryRouter>
        <Chat dreamlandSessionId={surface === 'dreamland' ? 'sess-1' : undefined} />
      </MemoryRouter>,
    );
    await screen.findByText('回复A');
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '后续问题' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(apiMock.testChannelChatStream).toHaveBeenCalledOnce());
    expect(apiMock.testChannelChatStream.mock.calls[0][0]).toMatchObject({
      channel_id: '', protocol: 'openai', chat_surface: surface, message: '后续问题',
    });
  });

  it.each([undefined, 'other-account'])('普通对话不发送无归属或其他账号的角色系统提示 (%s)', async (ownerId) => {
    const key = 'aigx_dreamland_session:sess-1';
    const legacy = JSON.stringify({
      sessionId: 'sess-1', ownerId, characters: [{ id: 'c1', name: '旧角色', avatar: '' }],
      systemPrompt: '不能发送的旧私人角色提示', updatedAt: 1,
    });
    localStorage.setItem(key, legacy);
    localStorage.setItem('aigx_playground_active', 'sess-1');
    seedConversation();
    render(<Chat />);
    await screen.findByText('回复A');
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '普通后续问题' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(apiMock.testChannelChatStream).toHaveBeenCalledOnce());
    expect(JSON.stringify(apiMock.testChannelChatStream.mock.calls[0][0])).not.toContain('不能发送的旧私人角色提示');
    expect(screen.queryByText('旧角色')).toBeNull();
    expect(localStorage.getItem(key)).toBe(legacy);
    expect(apiMock.listModelMeta).not.toHaveBeenCalled();
    expect(apiMock.getAgentConfig).not.toHaveBeenCalled();
  });

  it.each(['web_chat', 'dreamland'] as const)('%s: 输入策略拒绝保留草稿及附件，不写入历史或自动重发', async (surface) => {
    if (surface === 'dreamland') localStorage.setItem('aigx_dreamland_session:sess-1', JSON.stringify({
      sessionId: 'sess-1', ownerId: 'test-owner', characters: [], systemPrompt: '以角色身份友好回答。', updatedAt: 1,
    }));
    seedConversation();
    let reject!: (error: Error) => void;
    apiMock.testChannelChatStream.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }));
    render(
      <MemoryRouter>
        <Chat dreamlandSessionId={surface === 'dreamland' ? 'sess-1' : undefined} />
      </MemoryRouter>,
    );
    await screen.findByText('回复A');
    const textbox = screen.getByRole('textbox') as HTMLTextAreaElement;
    const attachment = Object.assign(new File(['example'], 'review.txt', { type: 'text/plain' }), {
      text: async () => 'example',
    });
    fireEvent.change(textbox, { target: { value: '这一轮未发出的草稿' } });
    fireEvent.paste(textbox, {
      clipboardData: { items: [{ kind: 'file', getAsFile: () => attachment }] },
    });
    await screen.findByText('review.txt');
    await waitFor(() => expect((screen.getByRole('button', { name: '发送' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(apiMock.testChannelChatStream).toHaveBeenCalledOnce());

    // Exceed the real save debounce while the server has not yet admitted the turn.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 650)); });
    const persistedRejectedInput = (): boolean => apiMock.replaceChatMessages.mock.calls.some((call) =>
      /这一轮未发出的草稿|review\.txt/.test(JSON.stringify(call[1])),
    );
    const persistedBeforeRejection = persistedRejectedInput();
    await act(async () => { reject(new ContentPolicyBlockedError()); });
    expect(persistedBeforeRejection).toBe(false);
    expect((await screen.findByRole('alert')).textContent).toContain('未发给模型，也未扣费');
    expect(textbox.value).toBe('这一轮未发出的草稿');
    expect(screen.getByText('review.txt')).toBeTruthy();
    expect(screen.getByText('回复A')).toBeTruthy();
    expect(apiMock.testChannelChatStream).toHaveBeenCalledOnce();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 650)); });
    expect(persistedRejectedInput()).toBe(false);

    fireEvent.change(textbox, { target: { value: '明确编辑后另发' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(apiMock.testChannelChatStream).toHaveBeenCalledTimes(2));
    const second = apiMock.testChannelChatStream.mock.calls[1][0];
    expect(JSON.stringify(second.history)).not.toContain('这一轮未发出的草稿');
    expect(JSON.stringify(second.history)).not.toContain('review.txt');
    expect(JSON.stringify(second.message)).toContain('明确编辑后另发');
  });

  it('重新生成被输入策略拒绝时，不覆盖已经另写的草稿或旧回复', async () => {
    seedConversation();
    apiMock.testChannelChatStream.mockRejectedValueOnce(new ContentPolicyBlockedError());
    render(<Chat />);
    await screen.findByText('回复A');
    const textbox = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(textbox, { target: { value: '另写的草稿' } });
    fireEvent.click(screen.getByRole('button', { name: '重新生成' }));
    await screen.findByRole('alert');
    expect(textbox.value).toBe('另写的草稿');
    expect(screen.getByText('回复A')).toBeTruthy();
    expect(apiMock.testChannelChatStream).toHaveBeenCalledOnce();
  });

  it('通用 Forbidden 仍是普通发送错误，不宣称内容策略拒绝或未扣费', async () => {
    seedConversation();
    apiMock.testChannelChatStream.mockRejectedValueOnce(new Error('Forbidden'));
    render(<Chat />);
    await screen.findByText('回复A');
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '普通权限失败' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect((screen.getByRole('button', { name: '发送' }) as HTMLButtonElement).disabled).toBe(true));
    expect(screen.queryByText(/未发给模型，也未扣费/)).toBeNull();
    expect(apiMock.testChannelChatStream).toHaveBeenCalledOnce();
  });

  it('P1-1 重新生成：请求体 history 不出现连续重复 user，用户气泡不翻倍', async () => {
    seedConversation();
    const view = render(<Chat />);
    await waitFor(() => expect(screen.getByText('回复A')).toBeTruthy());

    // 重新生成按钮只在最后一条有正文的助手消息上出现
    fireEvent.click(screen.getByRole('button', { name: '重新生成' }));
    await waitFor(() => expect(apiMock.testChannelChatStream).toHaveBeenCalled());

    const body = apiMock.testChannelChatStream.mock.calls[0][0] as {
      message: unknown;
      history: Array<{ role: string; content: unknown }>;
    };
    // 本轮 message 是用户问题，history 里不得再出现同一条 user（不重复）
    expect(body.message).toBe('我的问题');
    const historyUsers = body.history.filter((m) => m.role === 'user');
    expect(historyUsers.length).toBe(0);
    // 全局：不存在连续两条相同 user
    const hist = body.history;
    for (let i = 1; i < hist.length; i += 1) {
      if (hist[i].role === 'user' && hist[i - 1].role === 'user') {
        expect(JSON.stringify(hist[i].content)).not.toBe(JSON.stringify(hist[i - 1].content));
      }
    }
    // 用户气泡只有一个（DOM）
    expect(view.container.querySelectorAll('.asst-msg.user').length).toBe(1);
  });

  it('P1-2 编辑并重发：点编辑不截断 messages（助手回复仍在），不落库空表', async () => {
    seedConversation();
    const view = render(<Chat />);
    await waitFor(() => expect(screen.getByText('回复A')).toBeTruthy());

    // 点用户消息的「编辑并重发」
    fireEvent.click(screen.getByRole('button', { name: '编辑并重发' }));

    // 关键断言：助手回复仍在屏幕上（旧实现点击即 slice 掉，变成空态）
    expect(screen.getByText('回复A')).toBeTruthy();
    // 草稿回填原文
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    expect(textarea.value).toBe('我的问题');
    // 用户气泡仍存在
    expect(view.container.querySelectorAll('.asst-msg.user').length).toBe(1);

    // 等待超过 debounce（500ms）：不得出现「用空列表 PUT」的落库
    await new Promise((resolve) => setTimeout(resolve, 650));
    const emptyPuts = apiMock.replaceChatMessages.mock.calls.filter(
      (call) => Array.isArray(call[1]) && (call[1] as unknown[]).length === 0,
    );
    expect(emptyPuts.length).toBe(0);
  });

  it.each(['请求失败', '缺少会话 ID'])('新建对话%s时保留现有草稿，且允许重试', async (failure) => {
    seedConversation();
    localStorage.setItem('aigx_playground_active', 'sess-1');
    if (failure === '请求失败') apiMock.createChatSession.mockRejectedValueOnce(new Error('offline'));
    else apiMock.createChatSession.mockResolvedValueOnce({ data: {} });
    apiMock.createChatSession.mockResolvedValueOnce({ data: { id: 'sess-retry' } });
    render(<Chat />);
    await screen.findByText('回复A');

    const draft = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(draft, { target: { value: '重要的未发送草稿' } });
    const create = screen.getByRole('button', { name: /新对话/ });
    fireEvent.click(create);
    fireEvent.click(create);

    await waitFor(() => expect(toastAdd).toHaveBeenCalledWith('创建会话失败', 'error'));
    expect(apiMock.createChatSession).toHaveBeenCalledTimes(1);
    expect(draft.value).toBe('重要的未发送草稿');
    expect(screen.getByText('回复A')).toBeTruthy();
    expect(localStorage.getItem('aigx_playground_active')).toBe('sess-1');
    expect(apiMock.testChannelChatStream).not.toHaveBeenCalled();

    fireEvent.click(create);
    await waitFor(() => expect(localStorage.getItem('aigx_playground_active')).toBe('sess-retry'));
    expect(apiMock.createChatSession).toHaveBeenCalledTimes(2);
  });

  it('慢速创建成功不抢回用户随后打开的另一段会话', async () => {
    seedConversation();
    apiMock.listChatSessions.mockResolvedValue({ data: [
      { id: 'sess-1', title: '问答', model: '', updated_at: 2 },
      { id: 'sess-other', title: '另一个对话', model: '', updated_at: 1 },
    ] });
    apiMock.getChatSession.mockResolvedValueOnce({ data: {
      session: { id: 'sess-1', title: '问答', model: '' },
      messages: [{ role: 'assistant', content: '原会话消息' }],
    } }).mockResolvedValueOnce({ data: {
      session: { id: 'sess-other', title: '另一个对话', model: '' },
      messages: [{ role: 'assistant', content: '后来打开的消息' }],
    } });
    let complete!: (result: { data: { id: string } }) => void;
    apiMock.createChatSession.mockReturnValueOnce(new Promise((resolve) => { complete = resolve; }));
    render(<Chat />);
    await screen.findByText('原会话消息');
    fireEvent.click(screen.getByRole('button', { name: /新对话/ }));
    await waitFor(() => expect(apiMock.createChatSession).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByText('另一个对话'));
    await screen.findByText('后来打开的消息');
    await act(async () => { complete({ data: { id: 'late' } }); });
    expect(screen.getByText('后来打开的消息')).toBeTruthy();
    expect(localStorage.getItem('aigx_playground_active')).toBe('sess-other');
  });

  it('S-01 新建对话后写 ACTIVE_SESSION_KEY，刷新回落到新会话', async () => {
    seedConversation();
    apiMock.createChatSession.mockResolvedValue({ data: { id: 'sess-new', title: '', model: '' } });
    render(<Chat />);
    await waitFor(() => expect(screen.getByText('回复A')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: /新对话/ }));
    await waitFor(() => expect(apiMock.createChatSession).toHaveBeenCalled());
    await waitFor(() => {
      expect(localStorage.getItem('aigx_playground_active')).toBe('sess-new');
    });
  });

  it('混合模型会话逐条显示并保存发送时的模型，不把展示信息传入上游历史', async () => {
    seedConversation();
    apiMock.getChatSession.mockResolvedValueOnce({ data: {
      session: { id: 'sess-1', title: '问答', model: 'gpt-4o-mini' },
      messages: [
        { role: 'user', content: '第一问' },
        { role: 'assistant', content: '首次回答', extra: { model: 'claude-3-5-sonnet' } },
      ],
    } });
    apiMock.testChannelChatStream.mockImplementationOnce(async (_body, onDelta) => {
      onDelta({ content: '新的回答' });
    });
    const { container } = render(<Chat />);
    await screen.findByText('首次回答');
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '第二问' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await screen.findByText('新的回答');
    const [body] = apiMock.testChannelChatStream.mock.calls[0];
    expect(body.history[1]).toEqual({ role: 'assistant', content: '首次回答' });
    expect(Array.from(container.querySelectorAll('.asst-msg-who b'), (el) => el.textContent))
      .toEqual(['claude-3-5-sonnet', 'gpt-4o-mini']);
    await waitFor(() => {
      const calls = apiMock.replaceChatMessages.mock.calls;
      const saved = calls[calls.length - 1]?.[1];
      expect(saved?.[1]?.extra?.model).toBe('claude-3-5-sonnet');
      expect(saved?.[3]?.extra?.model).toBe(body.model);
    }, { timeout: 2500 });
  });

  it('追问时历史消息同时保留图片与文本附件预览', async () => {
    seedConversation();
    const url = 'data:image/png;base64,AAAA';
    apiMock.getChatSession.mockResolvedValueOnce({ data: {
      session: { id: 'sess-1', title: '问答', model: 'gpt-4o-mini' },
      messages: [
        { role: 'user', content: '对照图片', extra: {
          attachments: [{ kind: 'image', url }],
          files: [{ name: 'color.json', size: 13, text: '{"rgb":"red"}' }],
        } },
        { role: 'assistant', content: '已对照' },
      ],
    } });
    render(<Chat />);
    await screen.findByText('已对照');
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '什么颜色？' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(apiMock.testChannelChatStream).toHaveBeenCalledOnce());
    const [body] = apiMock.testChannelChatStream.mock.calls[0];
    expect(body.message).toBe('什么颜色？');
    expect(body.history).toEqual([
      { role: 'user', content: [
        { type: 'text', text: expect.stringMatching(/对照图片[\s\S]*color\.json[\s\S]*red/) },
        { type: 'image_url', image_url: { url } },
      ] },
      { role: 'assistant', content: '已对照' },
    ]);
  });

  it('P2-1 编辑带图/带文件消息：图片与文本附件回填到草稿区', async () => {
    const img = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    apiMock.listChatSessions.mockResolvedValue({
      data: [{ id: 'sess-1', title: '附件', model: 'gpt-4o-mini', updated_at: 1 }],
    });
    apiMock.getChatSession.mockResolvedValue({
      data: {
        session: { id: 'sess-1', title: '附件', model: 'gpt-4o-mini' },
        messages: [
          {
            role: 'user',
            content: '带图问题',
            extra: {
              attachments: [{ kind: 'image', url: img }],
              files: [{ name: 'cred.json', size: 7, text: '{"a":1}' }],
            },
          },
          { role: 'assistant', content: '回复A' },
        ],
      },
    });
    render(<Chat />);
    await waitFor(() => expect(screen.getByText('回复A')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: '编辑并重发' }));

    // 草稿区（composer）回填了图片缩略图与文本附件 chip（不是仅消息气泡里的）
    const composer = document.querySelector('.asst-composer') as HTMLElement;
    expect(composer).not.toBeNull();
    expect(composer.querySelectorAll('.asst-att-img').length).toBe(1);
    expect(composer.textContent).toContain('cred.json');
  });

  it('R9 复制只取答案正文：剪贴板不含隐藏的 reasoning', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    apiMock.listChatSessions.mockResolvedValue({
      data: [{ id: 'sess-1', title: '思考', model: 'gpt-4o-mini', updated_at: 1 }],
    });
    apiMock.getChatSession.mockResolvedValue({
      data: {
        session: { id: 'sess-1', title: '思考', model: 'gpt-4o-mini' },
        messages: [
          { role: 'user', content: '问题' },
          { role: 'assistant', content: 'THE ANSWER', extra: { reasoning: 'SECRET THINKING' } },
        ],
      },
    });
    render(<Chat />);
    await waitFor(() => expect(screen.getByText('THE ANSWER')).toBeTruthy());

    // 用户气泡与助手气泡各有一个「复制」——取最后一个（助手）
    const copyButtons = screen.getAllByRole('button', { name: '复制' });
    fireEvent.click(copyButtons[copyButtons.length - 1]);
    await waitFor(() => expect(writeText).toHaveBeenCalled());
    expect(writeText).toHaveBeenCalledWith('THE ANSWER');
    expect(String(writeText.mock.calls[0][0])).not.toContain('SECRET THINKING');
  });

  it('S-05 Chat.css 不隐藏全局汉堡（移动端全站导航入口必须可达）', async () => {
    const fs = process.getBuiltinModule('fs');
    const shell = fs.readFileSync('src/pages/Chat.css', 'utf-8');
    expect(shell).toMatch(/^@import ['"]\.\/ChatPlayground\.css['"];/);
    const css = fs.readFileSync('src/pages/ChatPlayground.css', 'utf-8') + shell;
    // 反向守卫：全局 .mobile-menu-btn 是移动端全站导航的唯一入口
    // （smoke.spec「页面可渲染：/chat」要靠它打开导航抽屉）。
    // 聊天页与它重叠时用 .asst-top 的 padding-left 避让，**不得** display:none 隐藏它。
    expect(css).not.toMatch(/\.mobile-menu-btn\s*\{[^}]*display:\s*none/);
  });
});

describe('/chat 会话读取失败不得清空服务端历史（UI-AUDIT-2 P0-1）', () => {
  const EMPTY_PUT_WINDOW_MS = 650; // > 500ms debounce

  it('首启 GET 会话失败：不发出任何消息 PUT，展示错误态与重试', async () => {
    localStorage.setItem('aigx_playground_active', 'sess-1');
    apiMock.listChatSessions.mockResolvedValue({
      data: [{ id: 'sess-1', title: '重要对话', model: 'gpt-4o-mini', updated_at: 1 }],
    });
    apiMock.getChatSession.mockRejectedValue(new Error('Internal marker: backend DSN'));

    render(<Chat />);

    // 错误态 + 重试入口可见（不是静默空对话）
    expect(await screen.findByText('会话读取失败，历史未加载')).toBeTruthy();
    expect(screen.queryByText(/Internal marker: backend DSN/)).toBeNull();
    expect(screen.getByRole('button', { name: '重试' })).toBeTruthy();

    // 等超过 debounce 窗口：持久化路径必须完全静默——
    // 一次瞬时 5xx 不得演变成 PUT {"messages":[]} 整表覆盖历史。
    await new Promise((resolve) => setTimeout(resolve, EMPTY_PUT_WINDOW_MS));
    expect(apiMock.replaceChatMessages).not.toHaveBeenCalled();
  });

  it('读取失败后点「重试」：成功加载并恢复消息', async () => {
    localStorage.setItem('aigx_playground_active', 'sess-1');
    apiMock.listChatSessions.mockResolvedValue({
      data: [{ id: 'sess-1', title: '重要对话', model: 'gpt-4o-mini', updated_at: 1 }],
    });
    apiMock.getChatSession
      .mockRejectedValueOnce(new Error('HTTP 500'))
      .mockResolvedValueOnce({
        data: {
          session: { id: 'sess-1', title: '重要对话', model: 'gpt-4o-mini' },
          messages: [
            { role: 'user', content: '原问题' },
            { role: 'assistant', content: '原回答' },
          ],
        },
      });

    render(<Chat />);
    fireEvent.click(await screen.findByRole('button', { name: '重试' }));

    await waitFor(() => expect(screen.getByText('原回答')).toBeTruthy());
    // 恢复的是服务端已有历史，不做回写；之后的真实编辑仍需持久化。
    await new Promise((resolve) => setTimeout(resolve, EMPTY_PUT_WINDOW_MS));
    expect(apiMock.replaceChatMessages).not.toHaveBeenCalled();
    fireEvent.click(screen.getAllByRole('button', { name: /^删除这条$/ })[0]);
    const confirm = await screen.findByRole('dialog', { name: '删除消息' });
    fireEvent.click(within(confirm).getByRole('button', { name: /^删除$/ }));
    await waitFor(() => expect(apiMock.replaceChatMessages).toHaveBeenCalledWith(
      'sess-1', [expect.objectContaining({ role: 'assistant', content: '原回答' })],
    ));
  });

  it('已有历史的会话也能就地重试模型加载，保留输入与历史', async () => {
    localStorage.setItem('aigx_playground_active', 'sess-1');
    apiMock.listChatSessions.mockResolvedValue({
      data: [{ id: 'sess-1', title: '既有会话', model: '', updated_at: 1 }],
    });
    apiMock.getChatSession.mockResolvedValue({
      data: {
        session: { id: 'sess-1', title: '既有会话', model: '' },
        messages: [{ role: 'assistant', content: '已有的回答' }],
      },
    });
    apiMock.listModels.mockRejectedValueOnce(new Error('offline'));
    render(<Chat />);
    await screen.findByText('已有的回答');
    const input = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: '尚未发送的后续问题' } });
    expect((screen.getByRole('button', { name: '发送' }) as HTMLButtonElement).disabled).toBe(true);

    expect(await screen.findByText('模型列表加载失败，重试不会清除你输入的内容。')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await waitFor(() => expect((screen.getByRole('button', { name: '发送' }) as HTMLButtonElement).disabled).toBe(false));
    expect(screen.queryByText('模型列表加载失败，重试不会清除你输入的内容。')).toBeNull();
    expect(input.value).toBe('尚未发送的后续问题');
    expect(screen.getByText('已有的回答')).toBeTruthy();
    expect(apiMock.listModels).toHaveBeenCalledTimes(2);
    expect(apiMock.testChannelChatStream).not.toHaveBeenCalled();
  });

  it('阅读历史后切换只读取目标会话，不等待整表保存；迟到的旧目标不覆盖新目标', async () => {
    const session = (id: string, title: string, content: string) => ({
      data: { session: { id, title, model: '' }, messages: [{ role: 'assistant', content }] },
    });
    const first = session('sess-1', '会话甲', '甲的正文');
    const slow = session('sess-2', '会话乙', '乙的正文');
    const latest = session('sess-3', '会话丙', '丙的正文');
    apiMock.listChatSessions.mockResolvedValue({
      data: [first, slow, latest].map(({ data }) => ({ ...data.session, updated_at: 1 })),
    });
    let releaseSlow!: (response: typeof slow) => void;
    const slowRead = new Promise<typeof slow>((resolve) => { releaseSlow = resolve; });
    let obsoleteSignal: AbortSignal | undefined;
    apiMock.getChatSession.mockImplementation((id: string, signal?: AbortSignal) => {
      if (id === 'sess-2') { obsoleteSignal = signal; return slowRead; }
      return Promise.resolve(id === 'sess-3' ? latest : first);
    });
    // A save that never returns makes any unexpected network dependency visible.
    apiMock.replaceChatMessages.mockReturnValue(new Promise(() => {}));

    render(<Chat />);
    await screen.findByText('甲的正文');
    const draft = screen.getByRole<HTMLTextAreaElement>('textbox', { name: '聊天输入框' });
    fireEvent.change(draft, { target: { value: '只有甲中的草稿' } });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, EMPTY_PUT_WINDOW_MS)); });
    expect(apiMock.replaceChatMessages).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /会话乙/ }));
    await waitFor(() => expect(obsoleteSignal?.aborted).toBe(false));
    expect(draft.value).toBe('只有甲中的草稿');

    fireEvent.click(screen.getByRole('button', { name: /会话丙/ }));
    expect(await screen.findByText('丙的正文')).toBeTruthy();
    expect(obsoleteSignal?.aborted).toBe(true);
    expect(draft.value).toBe('');
    await act(async () => { releaseSlow(slow); });
    expect(screen.queryByText('乙的正文')).toBeNull();
    expect(localStorage.getItem('aigx_playground_active')).toBe('sess-3');
    expect(apiMock.listChatSessions).toHaveBeenCalledOnce();
    expect(apiMock.replaceChatMessages).not.toHaveBeenCalled();
    expect(apiMock.testChannelChatStream).not.toHaveBeenCalled();
  });

  it('切换会话 GET 失败：不改写任一服务端历史（无空表 PUT），显示错误态', async () => {
    localStorage.setItem('aigx_playground_active', 'sess-1');
    apiMock.listChatSessions.mockResolvedValue({
      data: [
        { id: 'sess-1', title: '会话A', model: 'gpt-4o-mini', updated_at: 1 },
        { id: 'sess-2', title: '会话B', model: 'gpt-4o-mini', updated_at: 2 },
      ],
    });
    apiMock.getChatSession.mockImplementation((id: string) => (
      id === 'sess-2'
        ? Promise.reject(new Error('HTTP 502'))
        : Promise.resolve({
          data: {
            session: { id: 'sess-1', title: '会话A', model: 'gpt-4o-mini' },
            messages: [
              { role: 'user', content: 'A 的问题' },
              { role: 'assistant', content: 'A 的回答' },
            ],
          },
        })
    ));

    render(<Chat />);
    await waitFor(() => expect(screen.getByText('A 的回答')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: /会话B/ }));
    expect(await screen.findByRole('button', { name: '重试' })).toBeTruthy();

    await new Promise((resolve) => setTimeout(resolve, EMPTY_PUT_WINDOW_MS));
    const emptyPuts = apiMock.replaceChatMessages.mock.calls.filter(
      (call) => Array.isArray(call[1]) && (call[1] as unknown[]).length === 0,
    );
    expect(emptyPuts.length).toBe(0);
  });

  it('P1-1 编辑态有可见提示与「取消编辑」入口', async () => {
    apiMock.listChatSessions.mockResolvedValue({
      data: [{ id: 'sess-1', title: '问答', model: 'gpt-4o-mini', updated_at: 1 }],
    });
    apiMock.getChatSession.mockResolvedValue({
      data: {
        session: { id: 'sess-1', title: '问答', model: 'gpt-4o-mini' },
        messages: [
          { role: 'user', content: '我的问题' },
          { role: 'assistant', content: '回复A' },
        ],
      },
    });

    render(<Chat />);
    await waitFor(() => expect(screen.getByText('回复A')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: '编辑并重发' }));
    expect(screen.getByText(/正在编辑消息/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '取消编辑' }));
    expect(screen.queryByText(/正在编辑消息/)).toBeNull();
    // 取消编辑=退出编辑态：原对话仍在，不截断
    expect(screen.getByText('回复A')).toBeTruthy();
  });
});


it('retains the draft after a rejected gateway request and links only its issued support ID', async () => {
  apiMock.testChannelChatStream.mockRejectedValueOnce(new ChatRequestError('Rate limited', 429, 'support-123'));
  render(<MemoryRouter><Chat /></MemoryRouter>);
  const composer = await screen.findByRole('textbox');
  fireEvent.change(composer, { target: { value: '保留这段草稿' } });
  fireEvent.click(screen.getByRole('button', { name: '发送' }));
  const link = await screen.findByRole('link', { name: '查看此请求日志' });
  expect(link.getAttribute('href')).toBe('/logs?request=support-123');
  expect((composer as HTMLTextAreaElement).value).toBe('保留这段草稿');
  expect(apiMock.testChannelChatStream).toHaveBeenCalledTimes(1);
});

describe('/chat A2A v3.7.5 助手配置就绪门控（loaded / waitingForKey 对应）', () => {
  const readStoredModel = (): string | null => {
    const raw = localStorage.getItem('aigx_chat_assistant_cfg');
    if (!raw) return null;
    return (JSON.parse(raw) as { model?: string | null }).model ?? null;
  };

  it('服务端配置未返回前不提前拉模型列表，配置到达后不覆盖服务端所选模型', async () => {
    let resolveConfig: (value: unknown) => void = () => {};
    apiMock.getAssistantConfig.mockImplementation(() => new Promise((resolve) => {
      resolveConfig = resolve;
    }));
    render(<Chat />);
    // 给微任务/定时器机会：若未做 configLoaded 门控，listModels 会在此刻抢跑。
    await new Promise((r) => setTimeout(r, 30));
    expect(apiMock.listModels).not.toHaveBeenCalled();

    resolveConfig({ data: { config: { model: 'claude-3-5-sonnet' } } });
    await waitFor(() => expect(apiMock.listModels).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(readStoredModel()).toBe('claude-3-5-sonnet'));
  });

  it('服务端返回空对象 {}（从未保存）时不清空本机配置，并上行迁移一次', async () => {
    localStorage.setItem('aigx_chat_assistant_cfg', JSON.stringify({
      model: 'local-only-model',
      reasoning: null,
      titleModel: null,
      titlePrompt: '',
      mode: 'confirm',
      systemPromptEnabled: true,
      systemPrompt: 'custom prompt',
      tools: {},
      apiKeyId: null,
    }));
    render(<Chat />);
    await waitFor(() => expect(apiMock.saveAssistantConfig).toHaveBeenCalledTimes(1));
    expect(apiMock.saveAssistantConfig.mock.calls[0]?.[0]).toMatchObject({
      model: 'local-only-model',
      systemPrompt: 'custom prompt',
    });
    expect(readStoredModel()).toBe('local-only-model');
  });

  it('服务端配置读取失败（reject）后仍放行模型列表拉取', async () => {
    apiMock.getAssistantConfig.mockRejectedValueOnce(new Error('network down'));
    render(<Chat />);
    await waitFor(() => expect(apiMock.listModels).toHaveBeenCalledTimes(1));
  });
});
