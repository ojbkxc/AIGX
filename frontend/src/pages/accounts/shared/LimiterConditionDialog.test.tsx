import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import i18n from 'i18next';
import { i18nReady } from '../../../i18n';
import type { AccountLimiterRule } from '../configTypes';
import LimiterConditionDialog from './LimiterConditionDialog';

const baseRule: AccountLimiterRule = {
  id: 'rule-1',
  enabled: true,
  kind: 'token',
  threshold: 100_000,
  window_seconds: 18_000,
  condition: 'model:gpt-4',
};

beforeEach(async () => {
  localStorage.setItem('i18n_lang', 'zh');
  await i18nReady;
  await i18n.changeLanguage('zh');
});

afterEach(() => {
  cleanup();
});

describe('LimiterConditionDialog', () => {
  it('open=false 不渲染；open=true 回填 initial 并实时预览人类可读条件摘要', () => {
    const { rerender } = render(
      <LimiterConditionDialog open={false} initial={baseRule} onCancel={vi.fn()} onConfirm={vi.fn()} />,
    );
    expect(screen.queryByRole('dialog')).toBeNull();

    rerender(<LimiterConditionDialog open initial={baseRule} onCancel={vi.fn()} onConfirm={vi.fn()} />);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.getByLabelText('阈值')).toHaveValue(100000);
    expect(screen.getByLabelText('条件表达式')).toHaveValue('model:gpt-4');
    expect(screen.getByText(/模型包含 gpt-4/)).toBeInTheDocument();
    expect(screen.getByText(/5 小时/)).toBeInTheDocument();
  });

  it('确认保留 initial.id，低余额模式禁用窗口并返回 window_seconds=0', () => {
    const onConfirm = vi.fn();
    render(<LimiterConditionDialog open initial={baseRule} onCancel={vi.fn()} onConfirm={onConfirm} />);

    fireEvent.change(screen.getByLabelText('规则类型'), { target: { value: 'low_balance' } });
    expect(screen.getByLabelText('数值')).toBeDisabled();
    expect(screen.getByLabelText('单位')).toBeDisabled();
    fireEvent.change(screen.getByLabelText('阈值'), { target: { value: '2.5' } });

    fireEvent.click(screen.getByRole('button', { name: '确定' }));
    expect(onConfirm).toHaveBeenCalledWith({
      id: 'rule-1',
      enabled: true,
      kind: 'low_balance',
      threshold: 2.5,
      window_seconds: 0,
      condition: 'model:gpt-4',
    });
  });

  it('阈值 <=0 或窗口超出 TOKEN_PERIOD（30 分钟–24 小时）范围时禁用确定并给出原因', () => {
    render(<LimiterConditionDialog open initial={baseRule} onCancel={vi.fn()} onConfirm={vi.fn()} />);
    const confirmBtn = screen.getByRole('button', { name: '确定' });

    fireEvent.change(screen.getByLabelText('阈值'), { target: { value: '0' } });
    expect(confirmBtn).toBeDisabled();
    expect(screen.getByRole('alert')).toHaveTextContent('阈值必须是大于 0 的数字');

    fireEvent.change(screen.getByLabelText('阈值'), { target: { value: '1000' } });
    expect(confirmBtn).toBeEnabled();

    // Token 窗口 10 分钟 = 600 秒 < 1800 秒（TOKEN_PERIOD_MIN_SECONDS）
    fireEvent.change(screen.getByLabelText('单位'), { target: { value: 'minutes' } });
    fireEvent.change(screen.getByLabelText('数值'), { target: { value: '10' } });
    expect(confirmBtn).toBeDisabled();
    expect(screen.getByRole('alert')).toHaveTextContent('30 分钟');

    // 超过 24 小时也不允许
    fireEvent.change(screen.getByLabelText('单位'), { target: { value: 'hours' } });
    fireEvent.change(screen.getByLabelText('数值'), { target: { value: '25' } });
    expect(confirmBtn).toBeDisabled();
  });

  it('请求次数窗口允许 30 秒（低于 token 下限 1800 秒）；快捷添加拼接条件，新增生成非空 id', () => {
    const onConfirm = vi.fn();
    render(
      <LimiterConditionDialog
        open
        initial={{ id: '', enabled: true, kind: 'request', threshold: 20, window_seconds: 30, condition: '' }}
        onCancel={vi.fn()}
        onConfirm={onConfirm}
      />,
    );
    expect(screen.getByRole('button', { name: '确定' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: '模型' }));
    expect(screen.getByLabelText('条件表达式')).toHaveValue('model:gpt-4');

    fireEvent.click(screen.getByRole('button', { name: '确定' }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    const saved = onConfirm.mock.calls[0]?.[0] as AccountLimiterRule;
    expect(saved.id).toBeTruthy();
    expect(saved.window_seconds).toBe(30);
    expect(saved.kind).toBe('request');
  });

  it('点击取消调用 onCancel', () => {
    const onCancel = vi.fn();
    render(<LimiterConditionDialog open initial={baseRule} onCancel={onCancel} onConfirm={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });
});
