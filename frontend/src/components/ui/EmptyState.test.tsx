/**
 * EmptyState —— default / guide 两个变体的统一空状态组件。
 *
 * 覆盖：default 变体（文案 + 默认 Inbox 图标 + action）、自定义图标兼容
 * （ReactNode / emoji 字符串）、guide 变体（标题 + 引导文案 + 行动 + 补充行 +
 * 默认 Compass 图标 + sr-only 文案），以及 GuideEmptyState 兼容壳内部确实
 * 渲染为 <EmptyState variant="guide" />。
 *
 * i18n 不初始化：`t()` 对未注册 key 原样返回中文，sr-only 断言直接比中文字面量。
 */
import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';
import { Compass, Inbox } from 'lucide-react';
import EmptyState from './EmptyState';
import GuideEmptyState from './GuideEmptyState';

describe('EmptyState default 变体', () => {
  it('渲染文案、默认 Inbox 图标与 action', () => {
    const { container, getByText } = render(
      <EmptyState message="暂无数据" action={<button type="button">刷新</button>} />,
    );
    expect(getByText('暂无数据')).toBeTruthy();
    expect(container.querySelector('.empty-state')).not.toBeNull();
    // 未传 icon 时使用默认 Inbox 图标
    expect(container.querySelector('svg')).not.toBeNull();
    expect(getByText('刷新')).toBeTruthy();
  });

  it('接受 ReactNode 自定义图标', () => {
    const { container } = render(
      <EmptyState message="无渠道" icon={<Compass size={24} />} />,
    );
    expect(container.querySelector('svg')).not.toBeNull();
  });

  it('兼容字符串 emoji 图标', () => {
    const { container, getByText } = render(
      <EmptyState message="无渠道" icon="📭" />,
    );
    expect(getByText('📭')).toBeTruthy();
    expect(container.querySelector('.empty-state-icon')).not.toBeNull();
  });

  it('className 追加到根节点', () => {
    const { container } = render(
      <EmptyState message="暂无数据" className="page-empty" />,
    );
    expect(container.firstElementChild?.className).toContain('page-empty');
  });
});

describe('EmptyState guide 变体', () => {
  it('渲染标题、引导文案、行动与补充行，默认 Compass 图标', () => {
    const { container, getByText } = render(
      <EmptyState
        variant="guide"
        title="还没有渠道"
        hint="创建第一个渠道后即可开始调用"
        action={<button type="button">创建渠道</button>}
        footer={<a href="/docs">查看文档</a>}
      />,
    );
    expect(getByText('还没有渠道')).toBeTruthy();
    expect(getByText('创建第一个渠道后即可开始调用')).toBeTruthy();
    expect(getByText('创建渠道')).toBeTruthy();
    expect(getByText('查看文档')).toBeTruthy();
    expect(container.querySelector('.guide-empty')).not.toBeNull();
    // 未传 icon 时使用默认 Compass 图标
    expect(container.querySelector('svg')).not.toBeNull();
    // sr-only 文案（i18n 未初始化时原样返回 key）
    expect(container.querySelector('.sr-only')?.textContent).toBe('暂无数据');
  });

  it('无 hint/action/footer 时不渲染对应区块', () => {
    const { container } = render(<EmptyState variant="guide" title="空" />);
    expect(container.querySelector('.guide-empty-hint')).toBeNull();
    expect(container.querySelector('.guide-empty-action')).toBeNull();
    expect(container.querySelector('.guide-empty-footer')).toBeNull();
  });

  it('接受自定义图标', () => {
    const { container } = render(
      <EmptyState variant="guide" title="空" icon={<Inbox size={20} />} />,
    );
    expect(container.querySelector('.guide-empty-icon svg')).not.toBeNull();
  });
});

describe('GuideEmptyState 兼容壳', () => {
  it('内部渲染为 <EmptyState variant="guide" /> 的引导布局', () => {
    const { container, getByText } = render(
      <GuideEmptyState
        title="还没有渠道"
        hint="创建第一个渠道后即可开始调用"
        action={<button type="button">创建渠道</button>}
      />,
    );
    expect(getByText('还没有渠道')).toBeTruthy();
    expect(getByText('创建第一个渠道后即可开始调用')).toBeTruthy();
    expect(container.querySelector('.guide-empty')).not.toBeNull();
    // 必须走 guide 布局，而不是 default 的 .empty-state
    expect(container.querySelector('.empty-state')).toBeNull();
    expect(container.querySelector('.sr-only')?.textContent).toBe('暂无数据');
  });
});

describe('EmptyState error 变体', () => {
  it('role=alert，渲染主文案/补充说明/重试行动与危险色图标容器', () => {
    const { container, getByRole, getByText } = render(
      <EmptyState
        variant="error"
        message="加载失败"
        hint="请检查网络后重试"
        action={<button type="button">重试</button>}
      />,
    );
    const alert = getByRole('alert');
    expect(alert.className).toContain('empty-state--error');
    expect(getByText('加载失败')).toBeTruthy();
    expect(container.querySelector('.empty-state-detail')?.textContent).toBe('请检查网络后重试');
    expect(container.querySelector('.empty-state-actions button')?.textContent).toBe('重试');
    // 默认图标（未传 icon）渲染为 svg
    expect(container.querySelector('.empty-state-icon svg')).not.toBeNull();
  });

  it('无 hint/action 时不渲染对应节点；未传 message 时回退标题/默认文案', () => {
    const { container, getByText } = render(<EmptyState variant="error" title="请求失败" />);
    expect(getByText('请求失败')).toBeTruthy();
    expect(container.querySelector('.empty-state-detail')).toBeNull();
    expect(container.querySelector('.empty-state-actions')).toBeNull();
  });
});
