import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import ProviderAccountRail from './ProviderAccountRail';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const groups = [
  { provider: 'CodeArts', total: 2, pendingLogin: 0, active: 2, disabled: 0, revoked: 0 },
  { provider: 'WB', total: 3, pendingLogin: 1, active: 1, disabled: 1, revoked: 1 },
];

describe('ProviderAccountRail', () => {
  it('lists 全部 plus each provider with counts and marks the active one', () => {
    const onChange = vi.fn();
    render(<ProviderAccountRail groups={groups} total={5} active="WB" onChange={onChange} />);
    expect(screen.getByRole('button', { name: /全部/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /CodeArts/ })).toBeTruthy();
    const wb = screen.getByRole('button', { name: /WB/ });
    expect(wb.getAttribute('aria-current')).toBe('true');
    expect(wb.textContent).toContain('1 待登录');
    fireEvent.click(screen.getByRole('button', { name: /CodeArts/ }));
    expect(onChange).toHaveBeenCalledWith('CodeArts');
  });
});
