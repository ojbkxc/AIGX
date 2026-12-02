/**
 * AsstSidebar —— 会话时间段分组 + 搜索（线 B，PLAN §5.2 / 缺口 15）。
 *
 * 钉住三件事（每条都能区分「改造前平铺列表」与「改造后分组/搜索」）：
 * 1. 会话按「今天/昨天/7 天内/30 天内/更早」分到对应分组标题下；
 * 2. 搜索框按标题子串过滤，命中项保留、未命中项消失；
 * 3. 搜索无命中时出现「没有匹配的对话」空态。
 */
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { AsstSidebar, type AsstSessionItem } from './AsstShell';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

function baseProps(sessions: AsstSessionItem[], patch: Record<string, unknown> = {}) {
  return {
    sessions,
    activeId: '',
    disabled: false,
    onNew: vi.fn(),
    onOpen: vi.fn(),
    onRemove: vi.fn(),
    onRename: vi.fn(),
    onFork: vi.fn(),
    onClear: vi.fn(),
    onTitleSettings: vi.fn(),
    ...patch,
  };
}

const nowSec = Math.floor(Date.now() / 1000);

function item(id: string, title: string, updatedAt: number): AsstSessionItem {
  return { id, title, updated_at: updatedAt };
}

describe('AsstSidebar — 时间段分组', () => {
  it('今天/更早的会话落在对应分组标题下', () => {
    render(<AsstSidebar {...baseProps([
      item('t1', '今天的会话', nowSec),
      item('o1', '很久以前的会话', nowSec - 60 * 86400),
    ])} />);
    expect(screen.getByText('今天')).toBeTruthy();
    expect(screen.getByText('更早')).toBeTruthy();
    // 昨天/7 天内/30 天内 没有对应会话 → 不渲染标题
    expect(screen.queryByText('昨天')).toBeNull();
    expect(screen.queryByText('7 天内')).toBeNull();
    expect(screen.queryByText('30 天内')).toBeNull();
  });
});

describe('AsstSidebar — 搜索', () => {
  it('按标题子串过滤：命中保留，未命中消失', () => {
    render(<AsstSidebar {...baseProps([
      item('a', '排查 502 错误', nowSec),
      item('b', '总结日志', nowSec),
    ])} />);
    const search = screen.getByRole('searchbox');
    fireEvent.change(search, { target: { value: '502' } });
    expect(screen.getByText('排查 502 错误')).toBeTruthy();
    expect(screen.queryByText('总结日志')).toBeNull();
  });

  it('无命中 → 空态「没有匹配的对话」', () => {
    render(<AsstSidebar {...baseProps([item('a', '排查 502 错误', nowSec)])} />);
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'zzz-none' } });
    expect(screen.getByText('没有匹配的对话')).toBeTruthy();
  });
});
