import { act, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import QuotaRateNotice from '../components/QuotaRateNotice';
import { fmtCost, formatCurrency } from './format';
import { settleInitialQuotaRate, setQuotaPerYuan, useQuotaRate } from './quotaRate';
import { fmtQuota } from './utils';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

function Ledger(): JSX.Element {
  useQuotaRate();
  return (
    <>
      <QuotaRateNotice />
      <div data-testid="cost">{fmtCost(250)}</div>
      <div data-testid="quota">{fmtQuota(250)}</div>
      <div data-testid="server-quote">{formatCurrency(7.25)}</div>
    </>
  );
}

it('shows placeholders through pending and failed fetch, then renders an authoritative rate without a reload', () => {
  render(<Ledger />);
  expect(screen.getByRole('status').textContent).toContain('正在加载');
  expect(screen.getByTestId('cost').textContent).toBe('—');
  expect(screen.getByTestId('quota').textContent).toBe('—');
  expect(screen.getByTestId('server-quote').textContent).toBe('¥7.25');

  act(() => { settleInitialQuotaRate(); });
  expect(screen.getByRole('status').textContent).toContain('暂不可用');
  expect(screen.getByTestId('cost').textContent).toBe('—');
  expect(screen.getByTestId('quota').textContent).toBe('—');
  expect(screen.getByTestId('server-quote').textContent).toBe('¥7.25');

  act(() => { setQuotaPerYuan(100); });
  expect(screen.queryByRole('status')).toBeNull();
  expect(screen.getByTestId('cost').textContent).toBe('¥2.50');
  expect(screen.getByTestId('quota').textContent).toBe('2.50');

  act(() => { settleInitialQuotaRate(200); });
  expect(screen.getByTestId('cost').textContent).toBe('¥2.50');
});
