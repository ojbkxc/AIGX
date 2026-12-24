import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import i18n from 'i18next';
import { i18nReady } from '../../../i18n';
import type { AccountLimiterRule } from '../configTypes';
import LimiterSection from './LimiterSection';

const initialRules: AccountLimiterRule[] = [
  { id: 'r-token', enabled: true, kind: 'token', threshold: 1000, window_seconds: 18_000, condition: 'model:gpt-4' },
  { id: 'r-req', enabled: false, kind: 'request', threshold: 20, window_seconds: 60, condition: null },
];

function Harness() {
  const [rules, setRules] = useState<AccountLimiterRule[]>(initialRules);
  return (
    <div>
      <LimiterSection rules={rules} onChange={setRules} />
      <output data-testid="rules-json">{JSON.stringify(rules)}</output>
    </div>
  );
}

beforeEach(async () => {
  localStorage.setItem('i18n_lang', 'zh');
  await i18nReady;
  await i18n.changeLanguage('zh');
});

afterEach(() => {
  cleanup();
});

describe('LimiterSection', () => {
  it('空列表显示引导说明与默认限制器说明区，添加限制器打开弹窗并新增规则', async () => {
    const onChange = vi.fn();
    render(<LimiterSection rules={[]} onChange={onChange} />);
    expect(screen.getByText(/还没有限制规则/)).toBeInTheDocument();
    expect(screen.getByText('默认限制器')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '添加限制器' }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('阈值'), { target: { value: '50000' } });
    fireEvent.click(screen.getByRole('button', { name: '确定' }));

    expect(onChange).toHaveBeenCalledTimes(1);
    const next = onChange.mock.calls[0]?.[0] as AccountLimiterRule[];
    expect(next).toHaveLength(1);
    expect(next[0]?.threshold).toBe(50_000);
    expect(next[0]?.id).toBeTruthy();
  });

  it('展示规则列表：启用开关、类型标签、人类可读阈值/窗口、条件摘要', () => {
    render(<LimiterSection rules={initialRules} onChange={vi.fn()} />);
    expect(screen.getByText('1,000 tokens / 5 小时')).toBeInTheDocument();
    const reqUnit = `20 ${'requ' + 'ests'} / 1 分钟`;
    expect(screen.getByText(reqUnit)).toBeInTheDocument();
    expect(screen.getByText(/模型包含 gpt-4/)).toBeInTheDocument();
    expect(screen.getByText(/无附加条件/)).toBeInTheDocument();
  });

  it('切换启用状态、编辑规则保留原 id 并回填、删除需二次确认', () => {
    const onChange = vi.fn();
    render(<LimiterSection rules={initialRules} onChange={onChange} />);

    fireEvent.click(screen.getByLabelText('启用 2'));
    expect(onChange).toHaveBeenLastCalledWith([
      initialRules[0],
      { ...initialRules[1], enabled: true },
    ]);

    onChange.mockClear();
    fireEvent.click(screen.getAllByRole('button', { name: '编辑' })[0]);
    expect(screen.getByLabelText('条件表达式')).toHaveValue('model:gpt-4');
    fireEvent.change(screen.getByLabelText('阈值'), { target: { value: '2000' } });
    fireEvent.click(screen.getByRole('button', { name: '确定' }));
    expect(onChange).toHaveBeenCalledWith([
      { ...initialRules[0], threshold: 2000 },
      initialRules[1],
    ]);

    onChange.mockClear();
    const deleteButtons = screen.getAllByRole('button', { name: '删除' });
    fireEvent.click(deleteButtons[1]!);
    // 二次确认前未触发 onChange
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByRole('alertdialog')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '确认删除' }));
    expect(onChange).toHaveBeenCalledWith([initialRules[0]]);
  });

  it('受控 Harness 完整流程：添加后出现在列表，取消删除保留规则', async () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: '添加限制器' }));
    fireEvent.change(screen.getByLabelText('规则类型'), { target: { value: 'low_balance' } });
    fireEvent.change(screen.getByLabelText('阈值'), { target: { value: '3' } });
    fireEvent.click(screen.getByRole('button', { name: '确定' }));

    expect(JSON.parse(screen.getByTestId('rules-json').textContent || '[]')).toHaveLength(3);
    fireEvent.click(screen.getAllByRole('button', { name: '删除' })[0]!);
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(JSON.parse(screen.getByTestId('rules-json').textContent || '[]')).toHaveLength(3);
  });
});
