/**
 * AsstMessages —— 消息操作判据接线（对齐 A2A `assistant-messages.tsx` 的
 * `AssistantMessageActions` + `assistant-message-operations.ts`）。
 *
 * 钉住四件事（每条都能区分接线前后）：
 * 1. 忙碌时**不渲染**编辑/删除/分叉/重生成（A2A 是 `if (busy()) return`，
 *    不是「灰着但还能点」）；
 * 2. 空消息不给复制与重生成（占位气泡不该能点出一次新请求）；
 * 3. 重生成只给「最后一条有正文的助手消息」，分叉只给助手消息；
 * 4. 工具调用按**每条调用**着色（一成一败不该同色）。
 */
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import AsstMessages from './AsstMessages';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const noop = (): void => undefined;

function renderMessages(
  messages: Parameters<typeof AsstMessages>[0]['messages'],
  patch: Partial<Parameters<typeof AsstMessages>[0]> = {},
): ReturnType<typeof render> {
  return render(
    <AsstMessages
      messages={messages}
      model="gpt-4o-mini"
      busy={false}
      copiedIndex={null}
      onCopy={noop}
      onBeginEdit={noop}
      onDelete={noop}
      onRegenerate={noop}
      onFork={noop}
      {...patch}
    />,
  );
}

describe('AsstMessages — 忙碌时不给操作', () => {
  it('busy：用户消息只剩可复制（编辑/删除都不渲染）', () => {
    renderMessages([{ role: 'user', content: '你好' }], { busy: true });
    expect(screen.getByRole('button', { name: '复制' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '编辑并重发' })).toBeNull();
    expect(screen.queryByRole('button', { name: '删除这条' })).toBeNull();
  });

  it('busy：助手消息不给重生成/分叉/删除', () => {
    renderMessages([{ role: 'assistant', content: '回复', toolState: 'done' }], { busy: true });
    expect(screen.queryByRole('button', { name: '重新生成' })).toBeNull();
    expect(screen.queryByRole('button', { name: '从此条分叉' })).toBeNull();
    expect(screen.queryByRole('button', { name: '删除这条' })).toBeNull();
  });
});

describe('AsstMessages — 空消息与最后一条', () => {
  it('空助手消息：不给复制与重生成（避免复制空串 / 对空回复发新请求）', () => {
    // 只放这一条：用户消息自己也有「复制」，全局查询会命中它（断言会失去意义）
    renderMessages([{ role: 'assistant', content: '   ', toolState: 'done' }]);
    expect(screen.queryByRole('button', { name: '复制' })).toBeNull();
    expect(screen.queryByRole('button', { name: '重新生成' })).toBeNull();
    // 删除仍然可用：空回复正是用户想删掉的东西
    expect(screen.getByRole('button', { name: '删除这条' })).toBeTruthy();
  });

  it('非最后一条助手消息：有分叉，没有重生成', () => {
    renderMessages([
      { role: 'assistant', content: '第一条回复', toolState: 'done' },
      { role: 'user', content: '继续' },
    ]);
    expect(screen.queryByRole('button', { name: '重新生成' })).toBeNull();
    expect(screen.getAllByRole('button', { name: '从此条分叉' })).toHaveLength(1);
  });

  it('最后一条助手消息：重生成与分叉都在', () => {
    renderMessages([{ role: 'user', content: '问' }, { role: 'assistant', content: '答', toolState: 'done' }]);
    expect(screen.getByRole('button', { name: '重新生成' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '从此条分叉' })).toBeTruthy();
  });

  it('用户消息没有分叉（分叉语义是「从这一轮起复制」，只有助手消息是完整一轮）', () => {
    renderMessages([{ role: 'user', content: '问' }]);
    expect(screen.queryByRole('button', { name: '从此条分叉' })).toBeNull();
    expect(screen.getByRole('button', { name: '编辑并重发' })).toBeTruthy();
  });

  it('流式中的最后一条：整条操作栏隐藏', () => {
    renderMessages([{ role: 'assistant', content: '正在写', toolState: 'streaming' }]);
    expect(screen.queryByRole('button', { name: '复制' })).toBeNull();
    expect(screen.queryByRole('button', { name: '删除这条' })).toBeNull();
  });
});

describe('AsstMessages — 附件与工具卡', () => {
  it('文本附件与图片同泡显示（文件名 + 体积）', () => {
    renderMessages([{
      role: 'user',
      content: '看下这个',
      attachments: [{ kind: 'image', url: 'data:image/png;base64,AA' }],
      files: [{ name: 'acc.json', size: 2048, text: '{}' }],
    }]);
    expect(screen.getByText('acc.json')).toBeTruthy();
    expect(screen.getByText('2 KB')).toBeTruthy();
  });

  it('工具卡按每条调用着色：一成一败不同色', () => {
    renderMessages([{
      role: 'assistant',
      content: '处理完了',
      toolState: 'done',
      toolCalls: [
        { index: 0, name: 'list_accounts', arguments: '{}', result: '共 2 个' },
        { index: 1, name: 'create_key', arguments: '{"name":"x"}', result: '{"ok":false,"error":"quota"}' },
      ],
    }]);
    const phases = screen.getAllByTestId('tool-call-phase').map((node) => node.textContent);
    expect(phases).toHaveLength(2);
    expect(phases[0]).toContain('完成');
    expect(phases[1]).toContain('失败');
  });

  it('无工具调用但有 usage：仍渲染用量收尾', () => {
    renderMessages([{ role: 'assistant', content: '答', toolState: 'done', usage: { total_tokens: 12 } }]);
    expect(screen.getByTestId('usage-summary').textContent).toContain('12');
  });
});

describe('AsstMessages — R1 用量不再寄生「工具调用」卡', () => {
  it('无工具调用 + usage：不渲染「工具调用 0 完成」表头，只出独立用量行', () => {
    renderMessages([{
      role: 'assistant',
      content: '普通回答',
      toolState: 'done',
      usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
    }]);
    // 用量行在
    const usage = screen.getByTestId('usage-summary');
    expect(usage.textContent).toContain('10');
    expect(usage.textContent).toContain('30');
    // 不再出现工具卡表头「工具调用」与计数 0
    expect(screen.queryByText('工具调用')).toBeNull();
    // 独立用量行带 standalone 类（不套卡片边框）
    expect(usage.className).toContain('tc-usage-standalone');
  });

  it('有工具调用时：工具卡照常，usage 随卡片收尾（不另出独立行，避免重复）', () => {
    renderMessages([{
      role: 'assistant',
      content: '处理完',
      toolState: 'done',
      toolCalls: [{ index: 0, name: 'list_accounts', arguments: '{}', result: 'ok' }],
      usage: { total_tokens: 7 },
    }]);
    // 工具卡与表头都在（有真实调用）
    const card = screen.getByTestId('tool-call-card');
    expect(screen.getByText('工具调用')).toBeTruthy();
    // 用量在卡片内（与 e2e 形状用例一致），且整条气泡只一处
    expect(card.querySelector('[data-testid="usage-summary"]')?.textContent).toContain('7');
    expect(screen.getAllByTestId('usage-summary')).toHaveLength(1);
  });
});

describe('AsstMessages — R5 空 usage 不渲染空块', () => {
  it('usage={}（空对象）：不渲染用量行，也不渲染工具卡', () => {
    renderMessages([{ role: 'assistant', content: '答', toolState: 'done', usage: {} }]);
    expect(screen.queryByTestId('usage-summary')).toBeNull();
    expect(screen.queryByTestId('tool-call-card')).toBeNull();
    expect(screen.queryByText('工具调用')).toBeNull();
  });
});

describe('AsstMessages — R2 占位符 `…` 不当正文', () => {
  it('content 恰为 `…`（纯思考阶段占位）：不渲染正文 body', () => {
    renderMessages([{
      role: 'assistant',
      content: '…',
      reasoning: 'Thinking hard about the answer.',
      toolState: 'streaming',
    }]);
    // 正文区不应有「…」
    const viewer = document.querySelector('.message-viewer-body');
    expect(viewer?.textContent ?? '').not.toContain('…');
    // 思考块仍在（思考内容不丢）
    expect(document.querySelector('[data-testid="reasoning-block"]')).toBeTruthy();
  });
});

describe('AsstMessages — R4 reasoningMsOf 透传', () => {
  it('传入 reasoningMsOf 后，思考面板显示用时（done 态）', () => {
    renderMessages(
      [{ role: 'assistant', content: '正文', reasoning: '想好了', toolState: 'done' }],
      { reasoningMsOf: () => 3200 },
    );
    const label = document.querySelector('.md-reasoning-label');
    // t() 在测试里是透传 key；有 reasoningMs 时走「已思考（用时…）」分支而非裸「已思考」
    expect(label?.textContent).toContain('用时');
  });

  it('不传 reasoningMsOf：退回「已思考」无秒数（向后兼容）', () => {
    renderMessages([{ role: 'assistant', content: '正文', reasoning: '想好了', toolState: 'done' }]);
    const label = document.querySelector('.md-reasoning-label');
    expect(label?.textContent).not.toContain('用时');
  });
});

describe('AsstMessages — 群聊角色归属渲染（批 4）', () => {
  it('message.character 存在时 who 行显示角色名与头像', () => {
    renderMessages([{
      role: 'assistant',
      content: '还没睡吗',
      toolState: 'done',
      character: { id: 'a', name: '温言', avatar: '🌙' },
    }]);
    expect(screen.getByText('温言')).toBeTruthy();
    // emoji 头像渲染在 chip 里
    expect(screen.getByText('🌙')).toBeTruthy();
    // 不再显示模型名
    expect(screen.queryByText('gpt-4o-mini')).toBeNull();
  });

  it('无 character 时 who 行维持模型名', () => {
    renderMessages([{ role: 'assistant', content: '普通回复', toolState: 'done' }]);
    expect(screen.getByText('gpt-4o-mini')).toBeTruthy();
    expect(screen.queryByText('🌙')).toBeNull();
  });

  it('character 缺名字时兜底「角色」，缺头像时不渲染头像', () => {
    renderMessages([{
      role: 'assistant',
      content: 'x',
      toolState: 'done',
      character: { id: 'a', name: '', avatar: '' },
    }]);
    expect(screen.getByText('角色')).toBeTruthy();
  });
});

describe('AsstMessages — stream failure recovery', () => {
  it('offers explicit retry for a failed response without any text to copy', () => {
    const onRegenerate = vi.fn();
    renderMessages([
      { role: 'user', content: '原问题' },
      { role: 'assistant', content: '', toolState: 'error' },
    ], { onRegenerate });
    const notice = screen.getByTestId('msg-error');
    expect(notice.textContent).toContain('没有收到回复内容');
    expect(screen.getAllByRole('button', { name: '复制' })).toHaveLength(1);
    expect(onRegenerate).not.toHaveBeenCalled();
    fireEvent.click(within(notice).getByRole('button', { name: '重试' }));
    expect(onRegenerate).toHaveBeenCalledWith(1);
  });

  it('keeps partial output copyable and labels the one retry action as replacement', () => {
    const onRegenerate = vi.fn();
    renderMessages([
      { role: 'user', content: '原问题' },
      { role: 'assistant', content: '部分回答', toolState: 'error' },
    ], { onRegenerate });
    expect(screen.getByText('部分回答')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: '复制' })).toHaveLength(2);
    expect(screen.queryByRole('button', { name: '重新生成' })).toBeNull();
    expect(onRegenerate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '重试并替换回复' }));
    expect(onRegenerate).toHaveBeenCalledWith(1);
  });
});
