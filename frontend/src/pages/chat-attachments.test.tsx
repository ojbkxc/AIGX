/**
 * /chat 的附件接线（判据在 `components/chat/asst-attach.ts`）。
 *
 * 这里只钉**页面接线**这一层 —— 上限/类型/二进制那些判据本身在
 * `asst-attach.test.ts` 里逐条测过。三条断言都能区分接线前后：
 * 1. 文本附件上限是 **3**（接线前页面自己写的是 `.slice(0, 6)`，多收一倍）；
 * 2. 粘贴/拖入 `.json` 会被分流到文本附件（接线前 `addImages` 按 `image/`
 *    过滤，`.json` 被静默丢掉，用户以为「贴进去了」）；
 * 3. 不支持的类型不落进附件行（接线前任何文件都当文本收下）。
 *
 * 刻意不测图片：`prepareImage` 要走 canvas 解码，jsdom 不解码图片，
 * `Image.onload` 永不触发 —— 那会测出一个永远「读取中」的假绿。
 */
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactElement } from 'react';

/**
 * jsdom 的 `File` 没有 `.text()`（实测 `typeof file.text === 'undefined'`），
 * 而浏览器的 `Blob.text()` 是标准 API、仓里多处已经在用（`DataManagement`、
 * `PurgeConsole`）。所以**补在测试侧**，不改生产实现：
 * 把读文件降级成 FileReader 等于为了测试让真实浏览器也走旧路径。
 */
if (typeof File !== 'undefined' && typeof File.prototype.text !== 'function') {
  File.prototype.text = function readText(this: File): Promise<string> {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result ?? ''));
      reader.onerror = () => reject(reader.error ?? new Error('read failed'));
      reader.readAsText(this);
    });
  };
}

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
  testChannelChatStream: vi.fn(),
  getAgentConfig: vi.fn(),
  getChatSettings: vi.fn(),
  listChannels: vi.fn(),
  saveChatSettings: vi.fn(),
}));

vi.mock('../api', () => ({ api: apiMock, testChannelChatStream: apiMock.testChannelChatStream }));

import Chat from './Chat';
import { ChatRequestError } from '../api/stream';

const jsonFile = (name: string): File => new File(['{"a":1}'], name, { type: '' });
const zipFile = (name: string): File => new File(['PK'], name, { type: 'application/zip' });

function paste(files: File[]): void {
  const textarea = screen.getByRole('textbox');
  fireEvent.paste(textarea, {
    clipboardData: {
      items: files.map((file) => ({ kind: 'file', getAsFile: () => file })),
    },
  });
}

beforeEach(() => {
  // Drop unconsumed once-only responses as well as calls from the previous test.
  vi.resetAllMocks();
  localStorage.clear();
  apiMock.listModels.mockResolvedValue({ data: [{ id: 'gpt-4o-mini' }] });
  apiMock.listChatSessions.mockResolvedValue({ data: [] });
  apiMock.createChatSession.mockResolvedValue({ data: { id: 'sess-1', title: '', model: '' } });
  apiMock.getChatSession.mockResolvedValue({ data: { session: { id: 'sess-1', title: '', model: '' }, messages: [] } });
  apiMock.replaceChatMessages.mockImplementation(async (_id, messages) => ({ success: true, data: { count: messages.length } }));
  apiMock.testChannelChatStream.mockResolvedValue(undefined);
  apiMock.getAgentConfig.mockResolvedValue({ data: { tools: [] } });
  apiMock.getChatSettings.mockResolvedValue({ data: {} });
  apiMock.listChannels.mockResolvedValue({ data: [] });
});

afterEach(async () => {
  cleanup();
  // 卸载时 saveActiveNow 的串行写入在微任务里才发出，先排空再清校验记录，
  // 避免上一条用例的保存请求污染下一条的 mock 计数。
  await new Promise((resolve) => setTimeout(resolve, 0));
  vi.clearAllMocks();
});

describe('/chat 附件接线', () => {
  it('文本附件上限 3 个（接线前是 6）', async () => {
    render(<Chat />);
    await screen.findByText('开始一个新对话');

    paste([jsonFile('a.json'), jsonFile('b.json'), jsonFile('c.json'), jsonFile('d.json')]);
    await waitFor(() => expect(screen.getByText('a.json')).toBeTruthy());
    expect(screen.getByText('b.json')).toBeTruthy();
    expect(screen.getByText('c.json')).toBeTruthy();
    // 第 4 个超上限：不进附件行（给的是 toast 提示，不是静默收下）
    expect(screen.queryByText('d.json')).toBeNull();
  });

  it('粘贴 .json 会进文本附件（接线前按 image/ 过滤后静默丢弃）', async () => {
    render(<Chat />);
    await screen.findByText('开始一个新对话');

    paste([jsonFile('account.json')]);
    await waitFor(() => expect(screen.getByText('account.json')).toBeTruthy());
  });

  it('不支持的类型不落进附件行', async () => {
    render(<Chat />);
    await screen.findByText('开始一个新对话');

    paste([zipFile('bundle.zip')]);
    // 给它一拍时间去落地，然后断言什么都没加
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(screen.queryByText('bundle.zip')).toBeNull();
  });

  it('移除附件后附件行消失', async () => {
    render(<Chat />);
    await screen.findByText('开始一个新对话');

    paste([jsonFile('x.json')]);
    await waitFor(() => expect(screen.getByText('x.json')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '移除' }));
    await waitFor(() => expect(screen.queryByText('x.json')).toBeNull());
  });

  it('粘贴视频会进附件行，发送时携带 video_url 块', async () => {
    localStorage.setItem('token', 'fixture-token');
    apiMock.testChannelChatStream.mockResolvedValueOnce(undefined);
    render(<Chat />);
    await screen.findByText('开始一个新对话');

    const clip = new File(['AAAA'], 'clip.mp4', { type: 'video/mp4' });
    paste([clip]);
    const preview = await waitFor(() => {
      const video = document.querySelector('video.asst-att-img');
      if (!video) throw new Error('video preview not ready');
      return video;
    });
    expect(preview.getAttribute('src')).toMatch(/^data:video\/mp4;base64,/);

    fireEvent.change(screen.getByRole('textbox', { name: '聊天输入框' }), {
      target: { value: '看看这个视频' },
    });
    const send = screen.getByRole<HTMLButtonElement>('button', { name: '发送' });
    await waitFor(() => expect(send.disabled).toBe(false));
    fireEvent.click(send);

    await waitFor(() => expect(apiMock.testChannelChatStream).toHaveBeenCalled());
    const payload = apiMock.testChannelChatStream.mock.calls[0][0] as {
      message: string | Array<Record<string, unknown>>;
    };
    expect(Array.isArray(payload.message)).toBe(true);
    const blocks = payload.message as Array<Record<string, unknown>>;
    expect(blocks.some((b) => b.type === 'video_url')).toBe(true);
    const videoBlock = blocks.find((b) => b.type === 'video_url') as {
      video_url: { url: string };
    };
    expect(videoBlock.video_url.url).toMatch(/^data:video\/mp4;base64,/);
  });
  it('第五条 4 MiB 视频超限时不发送，旧历史不动，新对话带上草稿和附件', async () => {
    localStorage.setItem('token', 'fixture-token');
    const old = { id: 'old-session', title: '视频对话', model: 'gpt-4o-mini' };
    const newSession = { id: 'new-session', title: '', model: 'gpt-4o-mini' };
    const clipBytes = 4 * 1024 * 1024;
    const base64Bytes = 4 * Math.ceil(clipBytes / 3);
    const videoPrefix = 'data:video/mp4;base64,';
    // The real 4 MiB clip fits alone, but adding four 48 KiB encoded
    // history attachments exceeds this server-reported budget. Keep the
    // threshold crossing without rendering four additional 4 MiB blobs.
    apiMock.listChatSessions.mockResolvedValueOnce({
      data: [old],
      max_request_body_bytes: base64Bytes + 128 * 1024,
    });
    apiMock.createChatSession.mockResolvedValueOnce({ data: newSession });
    const url = videoPrefix + 'A'.repeat(48 * 1024);
    apiMock.getChatSession.mockResolvedValueOnce({ data: {
      session: old,
      messages: Array.from({ length: 4 }, (_, i) => ([
        { role: 'user', content: `视频 ${i + 1}`, extra: { attachments: [{ kind: 'video', url }] } },
        { role: 'assistant', content: '收到。' },
      ])).flat(),
    } });
    apiMock.testChannelChatStream.mockResolvedValueOnce(undefined);

    render(<Chat />);
    await screen.findByText('视频 4');
    paste([new File([new Uint8Array(clipBytes)], 'fifth.mp4', { type: 'video/mp4' })]);
    await waitFor(() => expect(document.querySelector('video.asst-att-img')).not.toBeNull());
    const input = screen.getByRole('textbox', { name: '聊天输入框' }) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: '第五条视频草稿' } });
    const send = screen.getByRole<HTMLButtonElement>('button', { name: '发送' });
    await waitFor(() => expect(send.disabled).toBe(false));
    fireEvent.click(send);

    await screen.findByText('当前消息和对话历史合计过大。请减少附件，或新开对话。');
    expect(apiMock.testChannelChatStream).not.toHaveBeenCalled();
    expect(apiMock.replaceChatMessages).not.toHaveBeenCalled();
    expect(input.value).toBe('第五条视频草稿');
    expect(screen.getByText('视频 4')).toBeTruthy();
    expect(document.querySelector('video.asst-att-img')).not.toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '保留草稿并新开对话' }));
    await waitFor(() => expect(screen.queryByText('视频 4')).toBeNull());
    expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: '聊天输入框' }).value).toBe('第五条视频草稿');
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(apiMock.testChannelChatStream).toHaveBeenCalledTimes(1));
    const sent = apiMock.testChannelChatStream.mock.calls[0][0] as {
      history: unknown[];
      message: Array<{ type: string; video_url?: { url: string } }>;
    };
    expect(sent).toMatchObject({
      history: [],
      message: expect.arrayContaining([{ type: 'video_url', video_url: { url: expect.stringMatching(/^data:video\/mp4;base64,/) } }]),
    });
    expect(sent.message.find(block => block.type === 'video_url')?.video_url?.url.length)
      .toBe(videoPrefix.length + base64Bytes);
  });

  it('服务器或代理返回 413 时回退到同样的恢复提示并保留草稿', async () => {
    localStorage.setItem('token', 'fixture-token');
    apiMock.testChannelChatStream.mockRejectedValueOnce(new ChatRequestError('Payload Too Large', 413));
    render(<Chat />);
    await screen.findByText('开始一个新对话');
    const input = screen.getByRole('textbox', { name: '聊天输入框' }) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: '请总结视频' } });
    const send = screen.getByRole<HTMLButtonElement>('button', { name: '发送' });
    await waitFor(() => expect(send.disabled).toBe(false));
    fireEvent.click(send);
    await screen.findByRole('button', { name: '保留草稿并新开对话' });
    expect(input.value).toBe('请总结视频');
    expect(apiMock.testChannelChatStream).toHaveBeenCalledTimes(1);
  });

});
