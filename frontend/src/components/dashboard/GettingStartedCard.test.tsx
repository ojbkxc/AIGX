import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import GettingStartedCard from './GettingStartedCard';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, opts?: Record<string, unknown>) => (opts ? `${key}:${JSON.stringify(opts)}` : key) }),
}));

function mount(props: { hasUsableKey: boolean | undefined; hasRequests: boolean | undefined }) {
  return render(<MemoryRouter><GettingStartedCard {...props} /></MemoryRouter>);
}

afterEach(() => cleanup());

describe('GettingStartedCard', () => {
  it('shows both tasks when the account has neither a usable key nor a call yet', () => {
    mount({ hasUsableKey: false, hasRequests: false });
    expect(screen.getByRole('region', { name: '新手任务' })).toBeTruthy();
    expect(screen.getByText('还差 {{n}} 步:{"n":2}')).toBeTruthy();
    expect(screen.getByRole('link', { name: '去创建密钥' }).getAttribute('href')).toBe('/keys');
    expect(screen.getByRole('link', { name: '打开聊天体验' }).getAttribute('href')).toBe('/chat');
  });

  it('shows only the remaining task once a usable key exists', () => {
    mount({ hasUsableKey: true, hasRequests: false });
    expect(screen.getByText('还差 {{n}} 步:{"n":1}')).toBeTruthy();
    expect(screen.getByRole('link', { name: '管理密钥' })).toBeTruthy();
  });

  it('renders nothing once both facts are true, or while either fact is unknown', () => {
    const { container } = mount({ hasUsableKey: true, hasRequests: true });
    expect(container.firstChild).toBeNull();
    cleanup();
    const loading = mount({ hasUsableKey: undefined, hasRequests: false });
    expect(loading.container.firstChild).toBeNull();
  });
});
