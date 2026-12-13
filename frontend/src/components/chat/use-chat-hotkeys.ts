/**
 * use-chat-hotkeys —— /chat 的全局键盘快捷键（线 B）。
 *
 * 对齐 DEMO-SPEC §4 / 缺口 14：
 *   · Esc：生成中 → 停止生成（不 busy 时忽略，交给各组件自己的 Esc 语义）；
 *   · ⌘/Ctrl+Shift+O：新对话，输入框内兼容旧快捷键 ⌘/Ctrl+K；
 *   · `/`：聚焦输入框（仅在焦点**不在**可编辑元素时触发，否则会吃掉用户
 *     正在输入的斜杠）。
 *
 * 守卫：
 *   · `isComposing`（输入法组词中）一律跳过 —— 组词时的按键不能当快捷键；
 *   · 可编辑目标（input / textarea / contenteditable）里，除 ⌘/Ctrl+K 与
 *     Esc-停流外不响应，避免抢键。
 *
 * 为什么挂在 document 上而不是某个容器：快捷键要在整页（含消息区）都生效。
 * 依赖项里用 ref 镜像回调，避免调用方每帧换引用导致监听反复摘挂。
 */
import { useEffect, useRef } from 'react';

export interface UseChatHotkeysOptions {
  /** 是否正在生成（Esc 停流只在 busy 时生效） */
  busy: boolean;
  onStop: () => void;
  onNewChat: () => void;
  /** 输入框 ref：`/` 聚焦它 */
  inputRef: React.RefObject<HTMLTextAreaElement | null>;
}

/** 焦点是否落在可编辑元素上（决定 `/` 是否让位给用户输入） */
function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return target.isContentEditable;
}

export function useChatHotkeys({ busy, onStop, onNewChat, inputRef }: UseChatHotkeysOptions): void {
  // 回调走 ref：监听只装一次，内部读最新值（否则 busy/回调变化就要重装监听）
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const stopRef = useRef(onStop);
  stopRef.current = onStop;
  const newChatRef = useRef(onNewChat);
  newChatRef.current = onNewChat;

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      // 输入法组词中：任何快捷键都跳过（组词回车/斜杠不能被当成命令）
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.repeat) return;
      if (event.target instanceof Element && event.target.closest('[aria-modal="true"]')) return;

      const mod = event.metaKey || event.ctrlKey;
      // 输入框外 Ctrl+K 交给全局搜索，避免一次按键既切会话又弹搜索框。
      if (mod && !event.altKey && (
        (event.shiftKey && event.key.toLowerCase() === 'o') ||
        (event.key.toLowerCase() === 'k' && event.target === inputRef.current)
      )) {
        event.preventDefault();
        newChatRef.current();
        return;
      }

      // Esc：生成中 → 停止。可编辑目标里也生效（Esc 不用于输入内容）。
      if (event.key === 'Escape') {
        if (busyRef.current) {
          event.preventDefault();
          stopRef.current();
        }
        return;
      }

      // `/`：聚焦输入框。仅在焦点不在可编辑元素时触发，否则会吃掉用户输入的斜杠。
      if (event.key === '/' && !mod && !event.altKey && !isEditableTarget(event.target)) {
        event.preventDefault();
        inputRef.current?.focus();
      }
    };

    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [inputRef]);
}
