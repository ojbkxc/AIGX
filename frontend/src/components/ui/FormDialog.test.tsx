/**
 * FormDialog 原语回归：默认底栏 / saving 态 / 错误通道 / 自定义 footer /
 * 默认标题推断 / Modal 行为衔接（Esc 关闭）。
 *
 * 断言语言在 beforeEach 里钉死为 zh（jsdom 的 navigator 是 en-US，不钉会
 * 随环境在中/英之间漂移，按文字断言会假绿或假红——Modal 测试的既有教训）。
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { useState } from 'react';
import { render, fireEvent, screen, waitFor } from '@testing-library/react';
import i18n from 'i18next';
import FormDialog from './FormDialog';
import { i18nReady } from '../../i18n';

const OVERLAY = '.ui-modal-overlay';
const ERROR_BAR = '.ui-form-dialog-error';

beforeEach(async () => {
  localStorage.setItem('i18n_lang', 'zh');
  await i18nReady;
  await i18n.changeLanguage('zh');
});

describe('FormDialog', () => {
  it('open=false：不渲染任何弹窗节点', () => {
    const { container } = render(
      <FormDialog open={false} onClose={vi.fn()} onSubmit={vi.fn()}><div>内容</div></FormDialog>,
    );
    expect(container.querySelector(OVERLAY)).toBeNull();
    expect(document.body.querySelector(OVERLAY)).toBeNull();
  });

  it('open=true：标题、内容、默认底栏（取消/保存）都渲染', () => {
    render(
      <FormDialog open onClose={vi.fn()} onSubmit={vi.fn()} title={<>分组表单</>}>
        <div>表单内容</div>
      </FormDialog>,
    );
    expect(document.body.querySelector(OVERLAY)).not.toBeNull();
    expect(screen.getByRole('heading', { name: '分组表单' })).toBeTruthy();
    expect(screen.getByText('表单内容')).toBeTruthy();
    expect(screen.getByRole('button', { name: '取消' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '保存' })).toBeTruthy();
  });

  it('未传 title 时按 editing 推断默认标题：编辑/创建', () => {
    const { unmount } = render(
      <FormDialog open onClose={vi.fn()} onSubmit={vi.fn()} editing={{ id: 1 }}>
        <div>表单内容</div>
      </FormDialog>,
    );
    expect(screen.getByRole('heading', { name: '编辑' })).toBeTruthy();
    unmount();

    render(
      <FormDialog open onClose={vi.fn()} onSubmit={vi.fn()}>
        <div>表单内容</div>
      </FormDialog>,
    );
    expect(screen.getByRole('heading', { name: '创建' })).toBeTruthy();
  });

  it('error 渲染在表单顶部（children 之前，不被遮罩遮挡）', () => {
    render(
      <FormDialog open onClose={vi.fn()} onSubmit={vi.fn()} error="保存失败：名称重复">
        <div data-testid="field">字段</div>
      </FormDialog>,
    );
    const bar = document.body.querySelector(ERROR_BAR);
    expect(bar).not.toBeNull();
    expect(bar?.textContent).toContain('保存失败：名称重复');
    // DOM 顺序：错误条在字段之前
    expect(bar!.compareDocumentPosition(screen.getByTestId('field'))).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });

  it('saving=true：保存按钮禁用并显示「保存中…」，取消也禁用', () => {
    render(
      <FormDialog open onClose={vi.fn()} onSubmit={vi.fn()} saving>
        <div>字段</div>
      </FormDialog>,
    );
    const save = screen.getByRole('button', { name: '保存中…' });
    expect(save.getAttribute('disabled')).not.toBeNull();
    expect(screen.getByRole('button', { name: '取消' }).getAttribute('disabled')).not.toBeNull();
  });

  it('点击保存调用 onSubmit', () => {
    const onSubmit = vi.fn();
    render(<FormDialog open onClose={vi.fn()} onSubmit={onSubmit}><div>字段</div></FormDialog>);
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it('onSubmit 同步抛错：兜底渲染进错误条（不被事件处理吞掉）', () => {
    render(
      <FormDialog
        open
        onClose={vi.fn()}
        onSubmit={() => {
          throw new Error('校验不通过');
        }}
      >
        <div>字段</div>
      </FormDialog>,
    );
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    const bar = document.body.querySelector(ERROR_BAR);
    expect(bar?.textContent).toContain('校验不通过');
  });

  it('onSubmit 返回未接住的 rejection：兜底渲染进错误条', async () => {
    render(
      <FormDialog
        open
        onClose={vi.fn()}
        onSubmit={() => Promise.reject(new Error('网络炸了'))}
      >
        <div>字段</div>
      </FormDialog>,
    );
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => {
      expect(document.body.querySelector(ERROR_BAR)?.textContent).toContain('网络炸了');
    });
  });

  it('关闭后重新打开：上一次的兜底错误不残留', async () => {
    function Harness(): JSX.Element {
      const [open, setOpen] = useStateOpen();
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>打开</button>
          <FormDialog
            open={open}
            onClose={() => setOpen(false)}
            onSubmit={() => {
              throw new Error('一次性错误');
            }}
          >
            <div>字段</div>
          </FormDialog>
        </>
      );
    }
    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: '打开' }));
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(document.body.querySelector(ERROR_BAR)).not.toBeNull();
    // 关掉再打开：错误条清空
    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.click(screen.getByRole('button', { name: '打开' }));
    await waitFor(() => {
      expect(document.body.querySelector(ERROR_BAR)).toBeNull();
    });
  });

  it('自定义 footer：替换默认底栏', () => {
    render(
      <FormDialog
        open
        onClose={vi.fn()}
        onSubmit={vi.fn()}
        footer={<button type="button">自定义操作</button>}
      >
        <div>字段</div>
      </FormDialog>,
    );
    expect(screen.getByRole('button', { name: '自定义操作' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '保存' })).toBeNull();
    expect(screen.queryByRole('button', { name: '取消' })).toBeNull();
  });

  it('Esc 关闭：FormDialog 正确接上 Modal 的 Esc 行为', () => {
    const onClose = vi.fn();
    render(<FormDialog open onClose={onClose} onSubmit={vi.fn()}><div>字段</div></FormDialog>);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('点遮罩默认不关闭（表单草稿不因误点丢失）', () => {
    const onClose = vi.fn();
    render(<FormDialog open onClose={onClose} onSubmit={vi.fn()}><div>字段</div></FormDialog>);
    fireEvent.click(document.body.querySelector(OVERLAY)!);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('closeOnOverlayClick=true：点遮罩关闭（可显式开启）', () => {
    const onClose = vi.fn();
    render(
      <FormDialog open onClose={onClose} onSubmit={vi.fn()} closeOnOverlayClick>
        <div>字段</div>
      </FormDialog>,
    );
    fireEvent.click(document.body.querySelector(OVERLAY)!);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

/** 测试内联的开/关状态（避免测试文件顶部再引 useState 的样板） */
function useStateOpen(): [boolean, (v: boolean) => void] {
  const [open, setOpen] = useState(false);
  return [open, setOpen];
}
