/**
 * 助手工具回路（A2A assistant 对齐补齐）回归：
 * - 待确认卡只在「pendingConfirmId 命中 + 有 toolCalls + 尚无结果」时渲染；
 * - 确认/取消回调分别传 true/false；
 * - 工具结果经 toPersistedMessage → fromPersistedMessage 往返不丢（落库回放）。
 */
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import AsstMessages from './AsstMessages';
import { fromPersistedMessage, toPersistedMessage } from '../../pages/chat-session';
import type { DebugMessage } from './types';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const noop = (): void => undefined;

function renderPending(
  message: DebugMessage,
  patch: Partial<Parameters<typeof AsstMessages>[0]> = {},
): ReturnType<typeof render> {
  return render(
    <AsstMessages
      messages={[message]}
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

const toolMessage: DebugMessage = {
  role: 'assistant',
  content: '',
  id: 'bot-1',
  toolState: 'done',
  toolCalls: [
    { index: 0, id: 'call-1', name: 'aigx_query_usage', arguments: '{"days":7}' },
  ],
};

describe('助手工具回路确认卡', () => {
  it('pendingConfirmId 命中带 toolCalls 的消息 → 渲染确认卡', () => {
    renderPending(toolMessage, { pendingConfirmId: 'bot-1' });
    expect(screen.getByTestId('tool-confirm-card')).toBeTruthy();
  });

  it('确认执行 / 取消 分别回调 true / false', () => {
    const calls: boolean[] = [];
    renderPending(toolMessage, { pendingConfirmId: 'bot-1', onConfirmTool: (run) => calls.push(run) });
    fireEvent.click(screen.getByRole('button', { name: '确认执行' }));
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(calls).toEqual([true, false]);
  });

  it('非目标消息或未给 pendingConfirmId 时不渲染确认卡', () => {
    renderPending(toolMessage, { pendingConfirmId: 'other-message' });
    expect(screen.queryByTestId('tool-confirm-card')).toBeNull();
    renderPending(toolMessage);
    expect(screen.queryByTestId('tool-confirm-card')).toBeNull();
  });

  it('已有工具结果的消息不再渲染确认卡（防重复执行）', () => {
    renderPending({ ...toolMessage, toolResults: ['ok: 3 requests'] }, { pendingConfirmId: 'bot-1' });
    expect(screen.queryByTestId('tool-confirm-card')).toBeNull();
  });
});

describe('工具结果持久化往返', () => {
  it('toolResults 写入 extra.tool_results 并读回（与 toolCalls 对齐）', () => {
    const msg: DebugMessage = { ...toolMessage, content: '查到用量', toolResults: ['{"requests":3}'] };
    const persisted = toPersistedMessage(msg) as { role: string; content: string; extra?: unknown };
    const extra = persisted.extra as Record<string, unknown>;
    expect(extra.tool_results).toEqual(['{"requests":3}']);
    const back = fromPersistedMessage(persisted);
    expect(back.toolResults).toEqual(['{"requests":3}']);
    expect(back.toolCalls).toEqual(msg.toolCalls);
  });

  it('坏 tool_results 形状防御式忽略（非字符串项丢弃，不 throw）', () => {
    const back = fromPersistedMessage({
      role: 'assistant',
      content: 'x',
      extra: { tool_results: 'not-array' },
    });
    expect(back.toolResults).toBeUndefined();
    const mixed = fromPersistedMessage({
      role: 'assistant',
      content: 'x',
      extra: { tool_results: [1, 'ok', null] },
    });
    expect(mixed.toolResults).toEqual(['ok']);
  });
});
