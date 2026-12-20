/**
 * ListPage —— 列表页骨架原语单测。
 *
 * 覆盖内容态决策：
 * 1) 首屏骨架：loading 且从未结束加载 → 整页骨架（无卡片/工具栏/页脚），页头在；
 * 2) 首次加载结束后再次 loading → 工具栏保持挂载，骨架只在卡片内容区；
 * 3) 空态：isEmpty 且 loading=false → EmptyState（loading 优先于空态）；
 * 4) 错误条：非空时渲染、清空后不渲染；
 * 5) 自定义骨架 / 自定义空态节点 / extra 槽；
 * 6) footerInCard 页脚槽位置：true 时页脚在 Card 内、默认 false 时在 Card 外。
 *
 * i18n 不初始化：断言走类名与自定义节点，不比对翻译文案。
 */
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render } from '@testing-library/react';
import ListPage from './ListPage';

const HEADER = '列表页标题';
const TOOLBAR = '工具栏按钮';
const FOOTER = '页脚标记';
const CONTENT = '表格内容';

describe('ListPage 首屏骨架', () => {
  it('loading 且从未结束加载 → 整页骨架，无卡片/工具栏/页脚，页头在', () => {
    const { container } = render(
      <ListPage
        title={HEADER}
        loading
        toolbar={<button type="button">{TOOLBAR}</button>}
        footer={<span>{FOOTER}</span>}
      >
        <div>{CONTENT}</div>
      </ListPage>,
    );
    expect(container.querySelector('.page-header')).not.toBeNull();
    expect(container.querySelector('.skeleton-table')).not.toBeNull();
    expect(container.querySelector('.card')).toBeNull();
    expect(container.textContent).not.toContain(TOOLBAR);
    expect(container.textContent).not.toContain(FOOTER);
  });

  it('首屏骨架期间错误条仍可见', () => {
    const { container } = render(<ListPage title={HEADER} loading error="出错了" />);
    expect(container.querySelector('.error-message')?.textContent).toBe('出错了');
  });

  it('首次加载结束后再次 loading → 工具栏保持挂载，骨架只在卡片内', () => {
    const { container, rerender } = render(
      <ListPage title={HEADER} loading toolbar={<button type="button">{TOOLBAR}</button>}>
        <div>{CONTENT}</div>
      </ListPage>,
    );
    // 首屏：无卡片
    expect(container.querySelector('.card')).toBeNull();
    expect(container.querySelector('.skeleton-table')).not.toBeNull();

    // 首次加载完成 → 内容渲染
    rerender(
      <ListPage title={HEADER} toolbar={<button type="button">{TOOLBAR}</button>}>
        <div>{CONTENT}</div>
      </ListPage>,
    );
    expect(container.querySelector('.card')).not.toBeNull();
    expect(container.querySelector('.skeleton-table')).toBeNull();
    expect(container.textContent).toContain(CONTENT);

    // 再次加载（翻页/搜索）：工具栏不卸载，内容区显示骨架
    rerender(
      <ListPage title={HEADER} loading toolbar={<button type="button">{TOOLBAR}</button>}>
        <div>{CONTENT}</div>
      </ListPage>,
    );
    expect(container.querySelector('.card')).not.toBeNull();
    expect(container.querySelector('.skeleton-table')).not.toBeNull();
    expect(container.textContent).toContain(TOOLBAR);
  });
});

describe('ListPage 内容态', () => {
  it('加载结束且有数据 → 渲染内容 + 工具栏 + 页脚 + 卡片标题', () => {
    const { container } = render(
      <ListPage
        title={HEADER}
        listTitle="所有用户"
        toolbar={<button type="button">{TOOLBAR}</button>}
        footer={<span>{FOOTER}</span>}
      >
        <div>{CONTENT}</div>
      </ListPage>,
    );
    expect(container.querySelector('.card')).not.toBeNull();
    expect(container.querySelector('.card-header')).not.toBeNull();
    expect(container.textContent).toContain('所有用户');
    expect(container.textContent).toContain(CONTENT);
    expect(container.textContent).toContain(TOOLBAR);
    expect(container.textContent).toContain(FOOTER);
  });

  it('空态：isEmpty 且 loading=false → EmptyState，内容不渲染', () => {
    const { container } = render(
      <ListPage title={HEADER} isEmpty empty={{ message: '暂无用户', icon: '👥' }}>
        <div>{CONTENT}</div>
      </ListPage>,
    );
    const empty = container.querySelector('.empty-state');
    expect(empty).not.toBeNull();
    expect(empty?.textContent).toContain('暂无用户');
    expect(container.textContent).not.toContain(CONTENT);
  });

  it('加载优先于空态：首次加载结束前的加载显示骨架，结束后再次加载仍显示骨架', () => {
    const { container, rerender } = render(
      <ListPage title={HEADER} loading isEmpty empty={{ message: '暂无用户' }}>
        <div>{CONTENT}</div>
      </ListPage>,
    );
    expect(container.querySelector('.skeleton-table')).not.toBeNull();
    expect(container.querySelector('.empty-state')).toBeNull();

    // 加载完成、无数据 → 空态
    rerender(
      <ListPage title={HEADER} isEmpty empty={{ message: '暂无用户' }}>
        <div>{CONTENT}</div>
      </ListPage>,
    );
    expect(container.querySelector('.empty-state')).not.toBeNull();

    // 再次加载：骨架优先于空态
    rerender(
      <ListPage title={HEADER} loading isEmpty empty={{ message: '暂无用户' }}>
        <div>{CONTENT}</div>
      </ListPage>,
    );
    expect(container.querySelector('.skeleton-table')).not.toBeNull();
    expect(container.querySelector('.empty-state')).toBeNull();
  });

  it('错误条：非空时渲染，清空后不渲染', () => {
    const { container, rerender } = render(<ListPage title={HEADER} error="出错了" />);
    expect(container.querySelector('.error-message')?.textContent).toBe('出错了');
    // 错误条 role=alert：异步失败时读屏即时播报
    expect(container.querySelector('.list-error')?.getAttribute('role')).toBe('alert');
    rerender(<ListPage title={HEADER} />);
    expect(container.querySelector('.error-message')).toBeNull();
  });

  it('错误与空态互斥：有错误时不再渲染空态', () => {
    const { container } = render(
      <ListPage title={HEADER} error="出错了" isEmpty empty={{ message: '暂无用户' }}>
        <div>{CONTENT}</div>
      </ListPage>,
    );
    expect(container.querySelector('.error-message')?.textContent).toBe('出错了');
    expect(container.querySelector('.empty-state')).toBeNull();
    expect(container.textContent).not.toContain('暂无用户');
  });

  it('onRetry 传入时错误条附重试按钮，点击触发回调', () => {
    const onRetry = vi.fn();
    const { getByText } = render(<ListPage title={HEADER} error="出错了" onRetry={onRetry} />);
    fireEvent.click(getByText('重试'));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('hidden=true → 页头不渲染（embedded 模式），内容照常', () => {
    const { container } = render(
      <ListPage title={HEADER} hidden toolbar={<button type="button">{TOOLBAR}</button>}>
        <div>{CONTENT}</div>
      </ListPage>,
    );
    expect(container.querySelector('.page-header')).toBeNull();
    expect(container.querySelector('.card')).not.toBeNull();
    expect(container.textContent).toContain(TOOLBAR);
    expect(container.textContent).toContain(CONTENT);
  });
});

describe('ListPage 自定义节点与槽', () => {
  it('自定义骨架节点：首屏与局部加载均渲染，加载结束不渲染', () => {
    const { container, rerender } = render(
      <ListPage
        title={HEADER}
        loading
        skeleton={<div className="my-skeleton" />}
        toolbar={<span>{TOOLBAR}</span>}
      />,
    );
    expect(container.querySelector('.my-skeleton')).not.toBeNull();

    rerender(
      <ListPage title={HEADER} skeleton={<div className="my-skeleton" />} toolbar={<span>{TOOLBAR}</span>} />,
    );
    expect(container.querySelector('.my-skeleton')).toBeNull();

    rerender(
      <ListPage
        title={HEADER}
        loading
        skeleton={<div className="my-skeleton" />}
        toolbar={<span>{TOOLBAR}</span>}
      />,
    );
    expect(container.querySelector('.my-skeleton')).not.toBeNull();
  });

  it('空态支持自定义 ReactNode，原样渲染', () => {
    const { container } = render(
      <ListPage title={HEADER} isEmpty empty={<div className="my-empty">自定义空态</div>}>
        <div>{CONTENT}</div>
      </ListPage>,
    );
    expect(container.querySelector('.my-empty')?.textContent).toBe('自定义空态');
    expect(container.querySelector('.empty-state')).toBeNull();
  });

  it('extra 槽渲染在列表卡片之前', () => {
    const { container } = render(
      <ListPage
        title={HEADER}
        extra={<div className="page-extra">附加内容</div>}
        toolbar={<span>{TOOLBAR}</span>}
      >
        <div>{CONTENT}</div>
      </ListPage>,
    );
    const extra = container.querySelector('.page-extra');
    const card = container.querySelector('.card');
    expect(extra).not.toBeNull();
    expect(card).not.toBeNull();
    expect(extra!.compareDocumentPosition(card!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe('ListPage footerInCard 页脚槽位置', () => {
  it('footerInCard=true → footer 渲染在 Card 内部（DOM 上为 Card 的后代）', () => {
    const { container } = render(
      <ListPage
        title={HEADER}
        footerInCard
        footer={<span className="page-footer">{FOOTER}</span>}
      >
        <div>{CONTENT}</div>
      </ListPage>,
    );
    const card = container.querySelector('.card');
    const footer = container.querySelector('.page-footer');
    expect(card).not.toBeNull();
    expect(footer).not.toBeNull();
    // footer 是 Card 的后代
    expect(card!.contains(footer!)).toBe(true);
    // 且 footer 在内容之后
    expect(card!.textContent).toContain(CONTENT);
    expect(card!.textContent).toContain(FOOTER);
  });

  it('footerInCard 默认 false → footer 是 Card 的兄弟节点（既有行为不变）', () => {
    const { container } = render(
      <ListPage
        title={HEADER}
        footer={<span className="page-footer">{FOOTER}</span>}
      >
        <div>{CONTENT}</div>
      </ListPage>,
    );
    const card = container.querySelector('.card');
    const footer = container.querySelector('.page-footer');
    expect(card).not.toBeNull();
    expect(footer).not.toBeNull();
    // footer 不在 Card 内部
    expect(card!.contains(footer!)).toBe(false);
    // 且紧跟在 Card 之后（Card 的兄弟节点）
    expect(card!.nextElementSibling).toBe(footer);
  });
});
