import { describe, expect, it } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import MarkdownRenderer from './MarkdownRenderer';
import '../../../i18n';

describe('MarkdownRenderer — GFM 全集', () => {
  it('表格渲染成 table（外包横向滚动容器）', () => {
    render(<MarkdownRenderer content={'| a | b |\n|---|---|\n| 1 | 2 |'} />);
    expect(document.querySelector('.md-table-wrap table')).toBeTruthy();
    expect(screen.getByText('a')).toBeTruthy();
    expect(screen.getByText('2')).toBeTruthy();
  });

  it('斜体与删除线', () => {
    render(<MarkdownRenderer content={'*斜* ~~删~~'} />);
    expect(document.querySelector('em')?.textContent).toBe('斜');
    expect(document.querySelector('del')?.textContent).toBe('删');
  });

  it('任务列表渲染复选框', () => {
    render(<MarkdownRenderer content={'- [x] 已完成\n- [ ] 未完成'} />);
    const boxes = document.querySelectorAll('input[type="checkbox"]');
    expect(boxes.length).toBe(2);
    expect((boxes[0] as HTMLInputElement).checked).toBe(true);
  });

  it('嵌套列表与有序列表', () => {
    render(<MarkdownRenderer content={'1. 一\n2. 二\n   - 子项'} />);
    expect(document.querySelectorAll('ol').length).toBeGreaterThanOrEqual(1);
    expect(document.querySelector('li ul')).toBeTruthy();
  });

  it('XSS：原始 HTML 当文本、绝不执行', () => {
    render(<MarkdownRenderer content={'<script>alert(1)</script>'} />);
    expect(document.querySelector('script')).toBeNull();
    expect(document.querySelector('.md-body')?.textContent).toContain('<script>');
  });

  it('链接 target=_blank rel=noopener', () => {
    render(<MarkdownRenderer content={'[官网](https://example.com)'} />);
    const a = document.querySelector('a');
    expect(a?.getAttribute('href')).toBe('https://example.com');
    expect(a?.getAttribute('target')).toBe('_blank');
    expect(a?.getAttribute('rel')).toContain('noopener');
  });
});

describe('MarkdownRenderer — 代码块', () => {
  it('闭合围栏渲染 CodeBlock（语言名 + 复制按钮）', () => {
    render(<MarkdownRenderer content={'```ts\nconst a = 1;\n```'} />);
    const block = document.querySelector('[data-testid="md-code-block"]');
    expect(block).toBeTruthy();
    expect(block?.querySelector('.md-code-lang')?.textContent).toBe('typescript');
    expect(block?.querySelector('.md-code-copy')).toBeTruthy();
  });

  it('闭合围栏 + 已注册语言 → 有高亮 token', () => {
    render(<MarkdownRenderer content={'```typescript\nconst a = 1;\n```'} />);
    const code = document.querySelector('.md-code-pre code');
    expect(code?.innerHTML).toContain('token');
  });

  it('未闭合围栏（流式）→ 纯文本，不出现高亮 token', () => {
    render(<MarkdownRenderer content={'```typescript\nconst a = 1;'} />);
    const block = document.querySelector('[data-testid="md-code-block"]');
    expect(block).toBeTruthy();
    // 未闭合：走纯文本分支，无 token span
    expect(block?.querySelector('.token')).toBeNull();
    expect(block?.textContent).toContain('const a = 1;');
  });

  it('行内代码与围栏代码区分', () => {
    render(<MarkdownRenderer content={'前 `inline()` 后'} />);
    expect(document.querySelector('.md-inline-code')?.textContent).toBe('inline()');
    expect(document.querySelector('[data-testid="md-code-block"]')).toBeNull();
  });
});

describe('MarkdownRenderer — 数学懒加载', () => {
  it('含 $…$ 时异步加载 KaTeX 并渲染公式', async () => {
    render(<MarkdownRenderer content={'质能方程 $E=mc^2$'} />);
    // 未加载完成时是纯文本
    await waitFor(() => {
      expect(document.querySelector('.katex')).toBeTruthy();
    }, { timeout: 5000 });
  });

  it('无数学定界符：不渲染 katex', () => {
    render(<MarkdownRenderer content={'普通文本，没有公式'} />);
    expect(document.querySelector('.katex')).toBeNull();
  });
});
