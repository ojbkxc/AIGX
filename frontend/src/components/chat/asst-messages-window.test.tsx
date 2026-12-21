import { describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, opts?: Record<string, unknown>) => (opts ? `${key}:${JSON.stringify(opts)}` : key) }),
}));

vi.mock('../MessageViewer', () => ({
  default: ({ content }: { content: string }) => <div data-testid="mv">{content}</div>,
}));

import AsstMessages, { MESSAGE_WINDOW } from './AsstMessages';
import type { DebugMessage } from './types';

const noop = (): void => undefined;

function messages(count: number): DebugMessage[] {
  return Array.from({ length: count }, (_, i) => ({ role: 'assistant', content: `m${i}` } as DebugMessage));
}

function mount(list: DebugMessage[]) {
  return render(
    <AsstMessages
      messages={list}
      model="gpt-4o"
      busy={false}
      copiedIndex={null}
      onCopy={noop}
      onBeginEdit={noop}
      onDelete={noop}
      onRegenerate={noop}
      onFork={noop}
    />,
  );
}

describe('AsstMessages long-conversation window', () => {
  it('renders only the most recent window and reports how many earlier messages are hidden', () => {
    const total = MESSAGE_WINDOW + 40;
    mount(messages(total));
    expect(screen.getAllByTestId('mv')).toHaveLength(MESSAGE_WINDOW);
    expect(screen.getByText(`m${total - 1}`)).toBeTruthy();
    expect(screen.queryByText('m0')).toBeNull();
    expect(screen.getByText(`还有 {{n}} 条更早的消息未显示:${JSON.stringify({ n: 40 })}`)).toBeTruthy();
  });

  it('reveals the next chunk when asked, then stops offering once everything is shown', () => {
    const total = MESSAGE_WINDOW + 40;
    mount(messages(total));
    fireEvent.click(screen.getByRole('button', { name: '显示更早消息' }));
    expect(screen.getAllByTestId('mv')).toHaveLength(total);
    expect(screen.queryByRole('button', { name: '显示更早消息' })).toBeNull();
    cleanup();
  });

  it('keeps the original index for callbacks after windowing', () => {
    const onCopy = vi.fn();
    const list = messages(MESSAGE_WINDOW + 5);
    render(
      <AsstMessages
        messages={list}
        model="gpt-4o"
        busy={false}
        copiedIndex={null}
        onCopy={onCopy}
        onBeginEdit={noop}
        onDelete={noop}
        onRegenerate={noop}
        onFork={noop}
      />,
    );
    // 最旧可见那条是 index 5（m5），点它的复制应回传全量下标 5。
    const first = screen.getByText('m5');
    const row = first.closest('.asst-msg');
    const copyBtn = row?.querySelector('button[aria-label="复制"]') as HTMLButtonElement;
    fireEvent.click(copyBtn);
    expect(onCopy).toHaveBeenCalledWith(5);
  });

  it('does not show the earlier-message affordance for short conversations', () => {
    mount(messages(3));
    expect(screen.getAllByTestId('mv')).toHaveLength(3);
    expect(screen.queryByRole('button', { name: '显示更早消息' })).toBeNull();
  });
});
