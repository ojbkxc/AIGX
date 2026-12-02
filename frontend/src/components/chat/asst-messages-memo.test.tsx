/**
 * MessageRow memo 生效性（PLAN §4 硬伤① 的验收指标）。
 *
 * 钉住：流式期间只有「最后一条」消息对象变化时，前面历史消息的 MessageViewer
 * **不重渲染**（render 次数保持 1）。这是 memo + 稳定 key 的核心收益——没有它，
 * 每个 delta 都会让整列消息重跑 markdown 解析。
 *
 * 手段：把 MessageViewer 换成带计数的桩（按 content 计数），渲染两轮——第二轮
 * 只替换最后一条消息对象，断言第一条的计数没涨。
 */
import { describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';

const renderCount = new Map<string, number>();

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('../MessageViewer', () => ({
  default: ({ content }: { content: string }) => {
    renderCount.set(content, (renderCount.get(content) ?? 0) + 1);
    return <div data-testid="mv">{content}</div>;
  },
}));

import AsstMessages from './AsstMessages';
import type { DebugMessage } from './types';

const noop = (): void => undefined;

function props(messages: DebugMessage[]) {
  return {
    messages,
    model: 'gpt-4o',
    busy: true,
    copiedIndex: null,
    onCopy: noop,
    onBeginEdit: noop,
    onDelete: noop,
    onRegenerate: noop,
    onFork: noop,
  };
}

describe('AsstMessages — MessageRow memo', () => {
  it('只改最后一条：前面历史消息的 MessageViewer 不重渲染', () => {
    renderCount.clear();
    const first: DebugMessage = { role: 'assistant', content: '历史回复', toolState: 'done' };
    const second: DebugMessage = { role: 'assistant', content: '正在写', toolState: 'streaming' };

    const { rerender } = render(<AsstMessages {...props([first, second])} />);
    expect(renderCount.get('历史回复')).toBe(1);
    expect(renderCount.get('正在写')).toBe(1);

    // 第二轮：只替换最后一条（模拟流式 patchLast），第一条对象引用不变
    const secondGrown: DebugMessage = { ...second, content: '正在写更多' };
    rerender(<AsstMessages {...props([first, secondGrown])} />);

    // 历史消息的 MessageViewer 不应重渲染
    expect(renderCount.get('历史回复')).toBe(1);
    // 最后一条确实更新了
    expect(renderCount.get('正在写更多')).toBe(1);
  });

  it('删除中间一条：其之前的历史消息不重渲染（id 稳定、index 不变）', () => {
    renderCount.clear();
    const a: DebugMessage = { role: 'assistant', content: 'A', toolState: 'done', id: 'a' };
    const b: DebugMessage = { role: 'assistant', content: 'B', toolState: 'done', id: 'b' };
    const c: DebugMessage = { role: 'assistant', content: 'C', toolState: 'done', id: 'c' };
    const d: DebugMessage = { role: 'assistant', content: 'D', toolState: 'done', id: 'd' };

    const { rerender } = render(<AsstMessages {...props([a, b, c, d])} />);
    expect(renderCount.get('A')).toBe(1);

    // 删除中间 B：A 的 index(0)/isLast/message 引用均不变 → 不重渲染。
    // （B 之后的 C/D 因 index 回调口径下移会重渲染，但那是罕见的一次性删除，
    //  不是流式高频路径——流式只动最后一条，见上一条用例。）
    rerender(<AsstMessages {...props([a, c, d])} />);
    expect(renderCount.get('A')).toBe(1);
    expect(renderCount.get('B')).toBe(1);
  });
});
