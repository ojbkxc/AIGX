import { cleanup, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import MobilePrimaryNav from './MobilePrimaryNav';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
afterEach(cleanup);

it.each([
  ['/', '首页'],
  ['/chat/images', '聊天'],
  ['/keys', '密钥'],
  ['/wallet', '钱包'],
  ['/profile', '我的'],
  ['/logs', undefined],
])('renders five customer destinations and marks only the active route: %s', (route, active) => {
  render(<MemoryRouter initialEntries={[route]}><MobilePrimaryNav admin={false} /></MemoryRouter>);
  const links = within(screen.getByRole('navigation', { name: '移动端常用导航' })).getAllByRole('link');
  expect(links.map((link) => [link.textContent, link.getAttribute('href')])).toEqual([
    ['首页', '/'], ['聊天', '/chat'], ['密钥', '/keys'], ['钱包', '/wallet'], ['我的', '/profile'],
  ]);
  expect(links.filter((link) => link.getAttribute('aria-current') === 'page').map((link) => link.textContent))
    .toEqual(active ? [active] : []);
});

it('does not render customer tabs for administrators', () => {
  render(<MemoryRouter><MobilePrimaryNav admin /></MemoryRouter>);
  expect(screen.queryByRole('navigation')).toBeNull();
});
