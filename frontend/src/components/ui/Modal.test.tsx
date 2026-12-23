/**
 * Modal 原语回归：遮罩 / Esc / Tab 焦点圈定 / 焦点还原 / 滚动锁 / 多层叠层。
 *
 * 断言用结构与 aria 角色，不钉文案：测试环境的初始语言取自 navigator
 * （jsdom 是 en-US），文案会随环境在中/英之间漂移（ConfirmDialog 测试的
 * 既有教训），按文字断言会假绿或假红。
 */
import { describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { render, fireEvent, screen } from '@testing-library/react';
import Modal from './Modal';
import '../../i18n';

const OVERLAY = '.ui-modal-overlay';
const PANEL = '.ui-modal-panel';

describe('Modal', () => {
  it('open=false：不渲染任何弹窗节点，也不锁滚动', () => {
    document.body.style.overflow = '';
    const { container } = render(<Modal open={false} onClose={vi.fn()}><div>内容</div></Modal>);
    expect(container.querySelector(OVERLAY)).toBeNull();
    expect(document.body.querySelector(OVERLAY)).toBeNull();
    expect(document.body.style.overflow).toBe('');
  });

  it('open=true：portal 挂到 body，标题与内容可见', () => {
    render(<Modal open onClose={vi.fn()} title={<>标题</>}><div>内容</div></Modal>);
    const overlay = document.body.querySelector(OVERLAY);
    expect(overlay).not.toBeNull();
    expect(overlay?.getAttribute('role')).toBe('dialog');
    expect(overlay?.getAttribute('aria-modal')).toBe('true');
    expect(overlay?.getAttribute('aria-labelledby')).toBeTruthy();
    expect(screen.getByRole('heading', { name: '标题' })).toBeTruthy();
    expect(screen.getByText('内容')).toBeTruthy();
  });

  it('Esc 调用 onClose', () => {
    const onClose = vi.fn();
    render(<Modal open onClose={onClose}><div>内容</div></Modal>);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('点遮罩关闭；点面板内容不触发关闭', () => {
    const onClose = vi.fn();
    render(<Modal open onClose={onClose}><button type="button">面板内</button></Modal>);
    // 点面板内元素：stopPropagation，不关
    fireEvent.click(screen.getByRole('button', { name: '面板内' }));
    expect(onClose).not.toHaveBeenCalled();
    // 点遮罩：关闭
    fireEvent.click(document.body.querySelector(OVERLAY)!);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('closeOnOverlayClick=false：点遮罩不关闭', () => {
    const onClose = vi.fn();
    render(<Modal open onClose={onClose} closeOnOverlayClick={false}><div>内容</div></Modal>);
    fireEvent.click(document.body.querySelector(OVERLAY)!);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('Tab 焦点圈定：焦点在末位可聚焦元素时，Tab 回到首位', () => {
    render(
      <Modal open onClose={vi.fn()}>
        <button type="button">一</button>
        <button type="button">二</button>
      </Modal>,
    );
    const panel = document.body.querySelector(PANEL) as HTMLElement;
    // 面板自带关闭按钮，可聚焦元素共 3 个：[关闭, 一, 二]
    const focusables = panel.querySelectorAll('button');
    expect(focusables.length).toBe(3);
    (focusables[focusables.length - 1] as HTMLElement).focus();
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(document.activeElement).toBe(focusables[0]);
  });

  it('打开时锁定 body 滚动，关闭后还原', () => {
    document.body.style.overflow = '';
    const onClose = vi.fn();
    const { rerender } = render(<Modal open onClose={onClose}><div>内容</div></Modal>);
    expect(document.body.style.overflow).toBe('hidden');
    rerender(<Modal open={false} onClose={onClose}><div>内容</div></Modal>);
    expect(document.body.style.overflow).toBe('');
  });

  it('关闭后焦点还原到打开前的触发元素', () => {
    function Harness(): JSX.Element {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>打开</button>
          <Modal open={open} onClose={() => setOpen(false)}><div>内容</div></Modal>
        </>
      );
    }
    render(<Harness />);
    const trigger = screen.getByRole('button', { name: '打开' });
    // jsdom 不会在 click 时自动聚焦，显式聚焦模拟真实点击后的状态
    (trigger as HTMLElement).focus();
    fireEvent.click(trigger);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(document.activeElement).toBe(trigger);
  });

  it('多层弹窗：Esc 只关栈顶，z-index 按打开顺序叠加', () => {
    const onCloseA = vi.fn();
    const onCloseB = vi.fn();
    render(
      <>
        <Modal open onClose={onCloseA}><div>A</div></Modal>
        <Modal open onClose={onCloseB}><div>B</div></Modal>
      </>,
    );
    const overlays = Array.from(document.body.querySelectorAll<HTMLElement>(OVERLAY));
    expect(overlays.length).toBe(2);
    const zA = Number(overlays[0].style.zIndex);
    const zB = Number(overlays[1].style.zIndex);
    expect(zB).toBeGreaterThan(zA);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onCloseB).toHaveBeenCalledTimes(1);
    expect(onCloseA).not.toHaveBeenCalled();
  });

  it('嵌套弹窗乱序关闭时仍正确锁定并还原 body 滚动', () => {
    document.body.style.overflow = '';
    const onClose = vi.fn();
    const { rerender } = render(
      <>
        <Modal open onClose={onClose}><div>A</div></Modal>
      </>,
    );
    expect(document.body.style.overflow).toBe('hidden');
    rerender(
      <>
        <Modal open onClose={onClose}><div>A</div></Modal>
        <Modal open onClose={onClose}><div>B</div></Modal>
      </>,
    );
    expect(document.body.style.overflow).toBe('hidden');
    // 先关底层 A，B 仍打开 → 滚动必须保持锁定
    rerender(
      <>
        <Modal open={false} onClose={onClose}><div>A</div></Modal>
        <Modal open onClose={onClose}><div>B</div></Modal>
      </>,
    );
    expect(document.body.style.overflow).toBe('hidden');
    // 再关顶层 B → 全部关闭，滚动恢复初始值
    rerender(
      <>
        <Modal open={false} onClose={onClose}><div>A</div></Modal>
        <Modal open={false} onClose={onClose}><div>B</div></Modal>
      </>,
    );
    expect(document.body.style.overflow).toBe('');
  });
});
