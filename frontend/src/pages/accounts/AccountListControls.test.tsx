import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { AccountWindowControls, accountPageWindow, useAccountWindow } from './AccountListControls';
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (s: string) => s }) }));
describe('local account window', () => {
  it('does not count collapsed members in pages and keeps their headings available to expand', () => {
    const rows = [{ provider: 'A', accounts: [1, 2, 3] }, { provider: 'B', accounts: [4] }, { provider: 'C', accounts: [5, 6] }];
    expect(accountPageWindow(rows, new Set(['B']), 2, 4).map(r => [r.provider, r.pageMembers])).toEqual([
      ['A', [3]], ['B', []], ['C', [5]],
    ]);
    expect(rows.flatMap(r => r.accounts)).toEqual([1, 2, 3, 4, 5, 6]);
  });
  it('clamps page on shrink, resets with the filter, and offers manual continuous loading without network', () => {
    function Fixture({ scope, total }: { scope: string; total: number }) {
      const win = useAccountWindow(scope, total);
      return <AccountWindowControls win={win} total={total} />;
    }
    const { rerender } = render(<Fixture scope="a" total={113} />);
    fireEvent.click(screen.getByRole('button', { name: '下一页' }));
    expect(screen.getByText('51–100 / 113')).toBeTruthy();
    rerender(<Fixture scope="a" total={8} />);
    expect(screen.getByText('1–8 / 8')).toBeTruthy();
    rerender(<Fixture scope="b" total={120} />);
    expect(screen.getByText('1–50 / 120')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('每页条数'), { target: { value: '25' } });
    fireEvent.click(screen.getByRole('checkbox', { name: '连续显示已加载的账号' }));
    fireEvent.click(screen.getByRole('button', { name: '加载更多' }));
    expect(screen.getByText('1–50 / 120')).toBeTruthy();
  });
});
