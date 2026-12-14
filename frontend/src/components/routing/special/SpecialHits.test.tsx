import { render, screen, fireEvent } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { api } from '../../../api';
import SpecialHits from './SpecialHits';

vi.mock('../../../api', () => ({ api: { getRoutingReplays: vi.fn() } }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: translate }),
}));
const translate = (key: string, vars?: Record<string, string | number>) =>
  key.replace(/{{(\w+)}}/g, (_, name: string) => String(vars?.[name] ?? ''));

it('shows the bounded scan and opens only the matching historical request', async () => {
  vi.mocked(api.getRoutingReplays).mockResolvedValue({
    data: {
      entries: [
        { id: 'req_001', route: { compactRoute: { source: 'original', target: 'override' } } },
        { id: 'other', route: { titleRoute: { source: 'original', target: 'title' } } },
        { id: '../bad', route: { compactRoute: { source: 'old', target: 'new' } } },
      ],
    },
  } as Awaited<ReturnType<typeof api.getRoutingReplays>>);
  const open = vi.fn();
  render(<SpecialHits kind="compact" active onOpenReplay={open} />);
  expect(screen.getByText('最多扫描最近 50 条回放')).toBeTruthy();
  const hit = await screen.findByRole('button', { name: /查看此请求回放/ });
  expect(hit.textContent).toContain('override');
  expect(screen.queryByText('title')).toBeNull();
  fireEvent.click(hit);
  expect(open).toHaveBeenCalledWith('req_001');
  fireEvent.click(screen.getByRole('button', { name: /^请求回放$/ }));
  expect(open).toHaveBeenLastCalledWith();
  expect(api.getRoutingReplays).toHaveBeenCalledWith({ offset: 0, limit: 50 });
});
