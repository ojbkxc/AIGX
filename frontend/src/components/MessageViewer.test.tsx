import { describe, expect, it } from 'vitest';
import { render, fireEvent } from '@testing-library/react';
import MessageViewer from './MessageViewer';
import '../i18n';

describe('MessageViewer — Markdown 渲染', () => {
  it('粗体与行内 code', () => {
    render(<MessageViewer content={'**重点** `fn()`'} />);
    const body = document.querySelector('.message-viewer-body');
    expect(body?.querySelector('strong')?.textContent).toBe('重点');
    expect(body?.querySelector('code')?.textContent).toBe('fn()');
  });

  it('表格 / 斜体 / 删除线 / 任务列表', () => {
    render(<MessageViewer content={'| a | b |\n|---|---|\n| 1 | 2 |\n\n*斜* ~~删~~\n\n- [x] 完成'} />);
    expect(document.querySelector('.message-viewer-body table')).toBeTruthy();
    expect(document.querySelector('.message-viewer-body em')?.textContent).toBe('斜');
    expect(document.querySelector('.message-viewer-body del')?.textContent).toBe('删');
    expect(document.querySelector('input[type="checkbox"]')).toBeTruthy();
  });

  it('fenced code 独立成块（语言标签 + 复制按钮）', () => {
    render(<MessageViewer content={'```ts\nconst a = 1;\n```'} />);
    expect(document.querySelector('.md-code-lang')?.textContent).toBe('typescript');
    expect(document.querySelector('.md-code-pre code')?.textContent?.trim()).toBe('const a = 1;');
  });

  it('代码块高亮：已注册语言产出 token', () => {
    render(<MessageViewer content={'```typescript\nconst a = 1;\n```'} />);
    expect(document.querySelector('.md-code-pre code')?.innerHTML).toContain('token');
  });

  it('流式截断未闭合 fence 兜底为代码块（纯文本不高亮）', () => {
    render(<MessageViewer content={'```rust\nlet x = 42;'} />);
    const block = document.querySelector('[data-testid="md-code-block"]');
    expect(block?.textContent).toContain('let x = 42;');
    // 未闭合：不出现高亮 token
    expect(block?.querySelector('.token')).toBeNull();
  });

  it('XSS 转义：上游 HTML 永不执行', () => {
    render(<MessageViewer content={'<script>alert(1)</script>'} />);
    const body = document.querySelector('.message-viewer-body');
    expect(body?.textContent).toContain('<script>');
    expect(document.querySelector('.message-viewer-body script')).toBeNull();
  });

  it('代码块内的 <script> 被转义（不执行）', () => {
    render(<MessageViewer content={'```html\n<script>alert(1)</script>\n```'} />);
    expect(document.querySelector('.md-code-block script')).toBeNull();
    expect(document.querySelector('.md-code-pre')?.textContent).toContain('<script>');
  });
});

describe('MessageViewer — 思考区新范式', () => {
  it('默认收起、点击展开', () => {
    render(<MessageViewer content="正文" reasoning="思考过程" />);
    expect(document.querySelector('.md-reasoning-body')).toBeNull();
    fireEvent.click(document.querySelector('.md-reasoning-head') as HTMLButtonElement);
    expect(document.querySelector('.md-reasoning-body')?.textContent).toContain('思考过程');
  });

  it('进行中（streaming）默认展开 + shimmer', () => {
    render(<MessageViewer content="" reasoning="推理中" reasoningStatus="streaming" />);
    expect(document.querySelector('.md-reasoning-body')).toBeTruthy();
    // 结构断言（不依赖 i18n 当前语言）：进行中圆点 + shimmer 类 + 有文案
    expect(document.querySelector('.md-reasoning-dot-streaming')).toBeTruthy();
    const label = document.querySelector('.md-reasoning-label');
    expect(label?.className).toContain('md-shimmer');
    expect((label?.textContent ?? '').length).toBeGreaterThan(0);
  });

  it('完成态显示用时（reasoningMs）', () => {
    render(<MessageViewer content="正文" reasoning="想好了" reasoningStatus="done" reasoningMs={3200} />);
    const label = document.querySelector('.md-reasoning-label');
    // 用时数字与语言无关（插值后任何语言都含 "3.2"）
    expect(label?.textContent).toContain('3.2');
  });

  it('停止态：圆点降档 + 有状态文案', () => {
    render(<MessageViewer content="正文" reasoning="半截" reasoningStatus="stopped" />);
    expect(document.querySelector('.md-reasoning-dot-stopped')).toBeTruthy();
    expect((document.querySelector('.md-reasoning-label')?.textContent ?? '').length).toBeGreaterThan(0);
  });
});

describe('MessageViewer — R6 纯空白 reasoning', () => {
  it('reasoning 全空白：不渲染思考块', () => {
    render(<MessageViewer content="正文" reasoning="   " />);
    expect(document.querySelector('[data-testid="reasoning-block"]')).toBeNull();
    // 正文仍在
    expect(document.querySelector('.message-viewer-body')?.textContent).toContain('正文');
  });

  it('reasoning 为换行/制表符空白：同样不渲染', () => {
    render(<MessageViewer content="正文" reasoning={'\n\t  \n'} />);
    expect(document.querySelector('[data-testid="reasoning-block"]')).toBeNull();
  });
});

describe('MessageViewer — R7 完成态自动收起', () => {
  it('streaming→done：思考块自动收起（与重新载入一致）', () => {
    const { rerender } = render(
      <MessageViewer content="正文" reasoning="思考" reasoningStatus="streaming" />,
    );
    // 流式中默认展开
    expect(document.querySelector('.md-reasoning-body')).toBeTruthy();

    // 转为 done：应自动收起
    rerender(<MessageViewer content="正文" reasoning="思考" reasoningStatus="done" />);
    expect(document.querySelector('.md-reasoning-body')).toBeNull();
  });

  it('streaming 中用户手动展开后转 done：尊重手动状态，不被强制收起', () => {
    const { rerender } = render(
      <MessageViewer content="正文" reasoning="思考" reasoningStatus="streaming" />,
    );
    // 用户先收起（手动干预）
    fireEvent.click(document.querySelector('.md-reasoning-head') as HTMLButtonElement);
    expect(document.querySelector('.md-reasoning-body')).toBeNull();
    // 用户再展开
    fireEvent.click(document.querySelector('.md-reasoning-head') as HTMLButtonElement);
    expect(document.querySelector('.md-reasoning-body')).toBeTruthy();

    // 转 done：用户已手动干预过 → 保持展开
    rerender(<MessageViewer content="正文" reasoning="思考" reasoningStatus="done" />);
    expect(document.querySelector('.md-reasoning-body')).toBeTruthy();
  });
});

describe('MessageViewer — R8 超宽块级公式横向滚动', () => {
  it('MessageViewer.css 给 .katex-display 加了 overflow-x:auto（防整列横向滚动）', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    // vitest 以 frontend/ 为 cwd 运行
    const css = readFileSync(resolve(process.cwd(), 'src/components/MessageViewer.css'), 'utf-8');
    // 规则存在性守卫：防止后续改动误删（jsdom 不做布局，只能静态断言）
    expect(css).toMatch(/\.katex-display\s*\{[^}]*overflow-x:\s*auto/);
  });
});
