/**
 * Keys 轮换密钥弹窗（B1 P0）回归：守卫「一次性新密钥不因误触而永久丢失」。
 *
 * 覆盖审计验收口径（IMPL-PLAN §1 / §6.3）：
 *   ① 遮罩点击不关闭（closeOnOverlayClick=false）；
 *   ② 未复制时点关闭按钮 → 先进入内联二次确认，不直接关；
 *   ③ 复制成功 →「复制并关闭」真正关闭并 toast；
 *   ④ 复制失败 → 弹窗保持打开（绝不因复制失败而关闭丢 Key）。
 *
 * 复制通道打桩（jsdom 无 navigator.clipboard），语言钉死 zh。
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import i18n from 'i18next';
import { RotatedKeyDialog } from './Keys';
import { i18nReady } from '../i18n';

const copyTextMock = vi.fn();
vi.mock('../lib/clipboard', () => ({
  copyText: (text: string) => copyTextMock(text),
}));

const ROTATED = { name: 'prod-key', key: 'sk-rotated-secret-123' };

function renderDialog(onClose = vi.fn(), addToast = vi.fn()): {
  onClose: ReturnType<typeof vi.fn>;
  addToast: ReturnType<typeof vi.fn>;
  container: HTMLElement;
} {
  const { container } = render(
    <RotatedKeyDialog rotatedKey={ROTATED} onClose={onClose} addToast={addToast} />,
  );
  return { onClose, addToast, container };
}

beforeEach(async () => {
  await i18nReady;
  localStorage.setItem('i18n_lang', 'zh');
  await i18n.changeLanguage('zh');
  copyTextMock.mockReset();
});

afterEach(() => cleanup());

describe('RotatedKeyDialog（P0 轮换密钥防护）', () => {
  it('遮罩点击不关闭弹窗，新密钥仍可见', () => {
    const { onClose, container } = renderDialog();
    const overlay = container.ownerDocument.querySelector('.ui-modal-overlay');
    expect(overlay).not.toBeNull();
    fireEvent.click(overlay!);
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByText(ROTATED.key)).toBeTruthy();
  });

  it('未复制时点关闭按钮：进入二次确认，不直接关闭', () => {
    const { onClose, container } = renderDialog();
    const closeBtn = container.ownerDocument.querySelector('.ui-modal-close');
    expect(closeBtn).not.toBeNull();
    fireEvent.click(closeBtn!);
    // 未直接关闭
    expect(onClose).not.toHaveBeenCalled();
    // 进入确认态：出现「仍要关闭」按钮
    expect(screen.getByText('仍要关闭')).toBeTruthy();
  });

  it('确认态点「仍要关闭」才真正关闭', () => {
    const { onClose, container } = renderDialog();
    fireEvent.click(container.ownerDocument.querySelector('.ui-modal-close')!);
    fireEvent.click(screen.getByText('仍要关闭'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('「复制并关闭」复制成功后关闭并 toast', async () => {
    copyTextMock.mockResolvedValue(true);
    const { onClose, addToast, container } = renderDialog();
    fireEvent.click(container.ownerDocument.querySelector('.ui-modal-close')!);
    // 返回复制态
    fireEvent.click(screen.getByText('返回'));
    fireEvent.click(screen.getByText('复制并关闭'));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(copyTextMock).toHaveBeenCalledWith(ROTATED.key);
    expect(addToast).toHaveBeenCalled();
  });

  it('复制失败：弹窗保持打开，不调用 onClose（正控）', async () => {
    copyTextMock.mockResolvedValue(false);
    const { onClose, addToast } = renderDialog();
    fireEvent.click(screen.getByText('复制并关闭'));
    await waitFor(() => expect(copyTextMock).toHaveBeenCalled());
    expect(onClose).not.toHaveBeenCalled();
    expect(addToast).toHaveBeenCalledWith(expect.any(String), 'error');
    // 密钥仍在屏幕上
    expect(screen.getByText(ROTATED.key)).toBeTruthy();
  });
});
