/**
 * PagedText 分页预览回归（对齐 A2A PagedTextViewer）。
 *
 * 覆盖：
 *   ① ≤ 阈值：原样渲染，不出现分页/复制控件（零回归）；
 *   ② > 阈值：出现分页控件，翻页内容正确；
 *   ③ 「复制全文」复制的是完整原文而非当前页。
 *
 * 阈值在用例里注入小值（避免造几 MB 字符串），分页与复制语义与线上一致。
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import i18n from 'i18next';
import PagedText, { utf8ByteLength, splitRangesByBytes, formatByteSize } from './PagedText';
import { i18nReady } from '../../i18n';

const copyTextMock = vi.fn();
vi.mock('../../lib/clipboard', () => ({
  copyText: (text: string) => copyTextMock(text),
}));

beforeEach(async () => {
  localStorage.setItem('i18n_lang', 'zh');
  await i18nReady;
  await i18n.changeLanguage('zh');
  copyTextMock.mockReset();
  copyTextMock.mockResolvedValue(true);
});

afterEach(() => cleanup());

/** 取当前 `<pre>` 渲染内容 */
function preText(): string {
  return document.querySelector('.paged-text-pre')?.textContent ?? '';
}

describe('PagedText 分页预览', () => {
  it('小文本（≤ 阈值）原样渲染，无分页/复制控件', () => {
    render(<PagedText text="hello world" collapseBytes={1024} />);
    expect(preText()).toBe('hello world');
    expect(document.querySelector('.paged-text-bar')).toBeNull();
    expect(screen.queryByText('复制全文')).toBeNull();
  });

  it('大文本（> 阈值）出现分页控件，翻页内容正确', async () => {
    // 每页 10 字节，构造 25 个 ASCII 字符 → 3 页（10 / 10 / 5）
    const text = 'abcdefghijklmnopqrstuvwxy'; // 25 chars
    render(<PagedText text={text} collapseBytes={10} pageBytes={10} />);

    // 首页 = 前 10 字符
    expect(preText()).toBe('abcdefghij');
    // 分页控件出现：页码显示 1 / 3
    expect(document.querySelector('.paged-text-bar')).not.toBeNull();
    expect(screen.getByText(/第 1 \/ 3 页/)).toBeTruthy();

    // 下一页 → 第 2 页（k..t）
    fireEvent.click(screen.getByText('展开下一页'));
    await waitFor(() => expect(preText()).toBe('klmnopqrst'));
    expect(screen.getByText(/第 2 \/ 3 页/)).toBeTruthy();

    // 再下一页 → 第 3 页（u..y）
    fireEvent.click(screen.getByText('展开下一页'));
    await waitFor(() => expect(preText()).toBe('uvwxy'));

    // 上一页回退
    fireEvent.click(screen.getByText('上一页'));
    await waitFor(() => expect(preText()).toBe('klmnopqrst'));
  });

  it('「复制全文」复制完整原文，而非当前页', async () => {
    const text = 'abcdefghijklmnopqrstuvwxy';
    render(<PagedText text={text} collapseBytes={10} pageBytes={10} />);
    // 当前页只显示前 10 字符
    expect(preText()).toBe('abcdefghij');
    fireEvent.click(screen.getByText('复制全文'));
    await waitFor(() => expect(copyTextMock).toHaveBeenCalledTimes(1));
    // 复制的是完整 25 字符，不是当前页 10 字符
    expect(copyTextMock).toHaveBeenCalledWith(text);
  });

  it('UTF-8 字节长度：ASCII / 中文 / emoji 均按字节计', () => {
    expect(utf8ByteLength('abc')).toBe(3);
    expect(utf8ByteLength('中')).toBe(3); // 3 bytes
    expect(utf8ByteLength('😀')).toBe(4); // 代理对 4 bytes
  });

  it('按字节分页不拆代理对（emoji 整体落在同一页）', () => {
    const text = '😀😀😀'; // 12 bytes
    const ranges = splitRangesByBytes(text, 4);
    // 每页恰好一个 emoji（2 码元 / 4 字节），不出现半截代理对
    expect(ranges).toEqual([[0, 2], [2, 4], [4, 6]]);
    for (const [s, e] of ranges) {
      const slice = text.slice(s, e);
      expect(slice).toBe('😀');
    }
  });

  it('字节大小格式化', () => {
    expect(formatByteSize(512)).toBe('512 B');
    expect(formatByteSize(2048)).toBe('2 KB');
    expect(formatByteSize(2 * 1024 * 1024)).toBe('2.0 MB');
  });
});
