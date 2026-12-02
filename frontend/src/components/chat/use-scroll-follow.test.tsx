/**
 * use-scroll-follow —— 滚动跟随策略（线 B，DEMO-SPEC §5.3）。
 *
 * 钉住三件事（每条都能区分「旧 200px 一次性贴底」与「新 40px 跟随 + 上滚取消」）：
 * 1. 上滚离开底部 → atBottom=false（回底按钮出现）；
 * 2. 回到距底 < 40px → 恢复 atBottom=true；
 * 3. scrollToBottom() 命令式贴底并把状态复位为跟随。
 *
 * 用真实 DOM 挂 ref（React 在 effect 前完成 ref 挂载），这样 scroll 监听
 * 绑到的是真实节点。jsdom 无 ResizeObserver：hook 内部已跳过观察，不必打桩。
 */
import { describe, expect, it } from 'vitest';
import { act, render } from '@testing-library/react';
import { useScrollFollow, BOTTOM_THRESHOLD, type UseScrollFollowResult } from './use-scroll-follow';

function renderHarness(): { el: HTMLDivElement; get: () => UseScrollFollowResult } {
  let api: UseScrollFollowResult | null = null;
  function Harness(): JSX.Element {
    api = useScrollFollow();
    return <div data-testid="scroll" ref={api.scrollRef} />;
  }
  const view = render(<Harness />);
  const el = view.getByTestId('scroll') as HTMLDivElement;
  Object.defineProperty(el, 'scrollHeight', { value: 1000, configurable: true });
  Object.defineProperty(el, 'clientHeight', { value: 400, configurable: true });
  el.scrollTop = 600; // 距底 0
  return { el, get: () => api as UseScrollFollowResult };
}

describe('useScrollFollow', () => {
  it('默认在底部：atBottom=true', () => {
    const { get } = renderHarness();
    expect(get().atBottom).toBe(true);
  });

  it('上滚离开底部 → atBottom=false；回到距底 < 40px → 恢复 true', () => {
    const { el, get } = renderHarness();

    // 上滚：scrollTop=500 → 距底 100（> 40）
    el.scrollTop = 500;
    act(() => { el.dispatchEvent(new Event('scroll')); });
    expect(get().atBottom).toBe(false);

    // 回到距底 30（< 40）→ 恢复
    el.scrollTop = 1000 - 400 - (BOTTOM_THRESHOLD - 10);
    act(() => { el.dispatchEvent(new Event('scroll')); });
    expect(get().atBottom).toBe(true);
  });

  it('scrollToBottom 命令式贴底：scrollTop=scrollHeight 且 atBottom=true', () => {
    const { el, get } = renderHarness();
    el.scrollTop = 0;
    act(() => { el.dispatchEvent(new Event('scroll')); });
    expect(get().atBottom).toBe(false);

    act(() => { get().scrollToBottom(); });
    expect(el.scrollTop).toBe(1000);
    expect(get().atBottom).toBe(true);
  });
});
