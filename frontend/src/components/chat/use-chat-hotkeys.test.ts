/**
 * use-chat-hotkeys —— /chat 全局快捷键（线 B，缺口 14）。
 *
 * 钉住四件事（每条都能区分「接线前无任何快捷键」与「接线后」）：
 * 1. Esc：busy 时 → onStop；不 busy 时 → 不触发（把 Esc 留给组件自己的语义）；
 * 2. ⌘/Ctrl+K → onNewChat（输入框里也生效，全局命令）；
 * 3. `/` → 聚焦输入框；但焦点已在可编辑元素里时不抢键（否则吃掉用户的斜杠）；
 * 4. 输入法组词中（isComposing）→ 全部跳过。
 */
import { describe, expect, it, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useChatHotkeys } from './use-chat-hotkeys';

function setup(opts: Partial<{ busy: boolean }> = {}) {
  const onStop = vi.fn();
  const onNewChat = vi.fn();
  const ta = document.createElement('textarea');
  document.body.appendChild(ta);
  const inputRef = { current: ta };
  const view = renderHook(({ busy }: { busy: boolean }) => useChatHotkeys({
    busy, onStop, onNewChat, inputRef,
  }), { initialProps: { busy: opts.busy ?? false } });
  return { onStop, onNewChat, ta, inputRef, view };
}

function press(init: KeyboardEventInit, target: EventTarget = document.body): void {
  target.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }));
}

describe('useChatHotkeys', () => {
  it('Esc：busy 时停止生成', () => {
    const { onStop } = setup({ busy: true });
    press({ key: 'Escape' });
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it('Esc：不 busy 时不触发（不抢组件自身的 Esc）', () => {
    const { onStop } = setup({ busy: false });
    press({ key: 'Escape' });
    expect(onStop).not.toHaveBeenCalled();
  });

  it('输入框外 Ctrl+K 交给搜索，Ctrl+Shift+O 只创建一次会话', () => {
    const { onNewChat } = setup();
    press({ key: 'k', ctrlKey: true }, document.body);
    expect(onNewChat).not.toHaveBeenCalled();
    press({ key: 'O', ctrlKey: true, shiftKey: true }, document.body);
    press({ key: 'O', ctrlKey: true, shiftKey: true, repeat: true }, document.body);
    expect(onNewChat).toHaveBeenCalledTimes(1);
  });

  it('⌘/Ctrl+K：新对话（输入框里也生效）', () => {
    const { onNewChat, ta } = setup();
    press({ key: 'k', ctrlKey: true }, ta);
    expect(onNewChat).toHaveBeenCalledTimes(1);
  });

  it('/：焦点不在可编辑元素时聚焦输入框', () => {
    const { ta } = setup();
    press({ key: '/' }, document.body);
    expect(document.activeElement).toBe(ta);
  });

  it('/：焦点已在输入框里时不抢键（斜杠留给用户输入）', () => {
    const { ta } = setup();
    ta.focus();
    const spy = vi.spyOn(ta, 'focus');
    press({ key: '/' }, ta);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it('输入法组词中（isComposing）→ 全部跳过', () => {
    const { onStop, onNewChat } = setup({ busy: true });
    press({ key: 'Escape', isComposing: true } as KeyboardEventInit);
    press({ key: 'k', ctrlKey: true, isComposing: true } as KeyboardEventInit);
    expect(onStop).not.toHaveBeenCalled();
    expect(onNewChat).not.toHaveBeenCalled();
  });
});
