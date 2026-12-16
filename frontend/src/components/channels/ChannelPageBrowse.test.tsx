import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ChannelPageBrowse from './ChannelPageBrowse';

const listChannels = vi.hoisted(() => vi.fn());
vi.mock('../../api', () => ({ api: { listChannels } }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const page = {
  success: true,
  view: 'page',
  data: [],
  page: 2,
  page_size: 50,
  total: 51,
  all_total: 80,
};

function renderBrowse(entry = '/channels?browse=page&page=2') {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <ChannelPageBrowse />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  listChannels.mockReset().mockResolvedValue(page);
});
afterEach(() => cleanup());

describe('ChannelPageBrowse filters', () => {
  it('sends every real filter value with the backend query parameter names', async () => {
    const { container } = renderBrowse();
    await waitFor(() => expect(listChannels).toHaveBeenCalled());
    listChannels.mockClear();

    fireEvent.change(container.querySelector('input[name="search"]')!, { target: { value: ' gpt-4o ' } });
    fireEvent.change(container.querySelector('select[name="state"]')!, { target: { value: 'on' } });
    fireEvent.change(container.querySelector('select[name="kind"]')!, { target: { value: 'key' } });
    fireEvent.change(container.querySelector('select[name="channel_type"]')!, { target: { value: 'anthropic' } });
    fireEvent.change(container.querySelector('select[name="sort"]')!, { target: { value: 'priority' } });
    fireEvent.change(container.querySelector('select[name="page_size"]')!, { target: { value: '50' } });
    fireEvent.click(screen.getByRole('button', { name: '应用筛选' }));

    await waitFor(() => expect(listChannels).toHaveBeenCalledWith(
      {
        view: 'page',
        page: 1,
        page_size: 50,
        state: 'on',
        kind: 'key',
        channel_type: 'anthropic',
        sort: 'priority',
        search: 'gpt-4o',
      },
      expect.any(AbortSignal),
    ));
  });

  it('ignores out-of-range URL filters and clamps overlong search before requesting', async () => {
    const long = 'm'.repeat(300);
    renderBrowse(`/channels?browse=page&state=broken&kind=broken&channel_type=nope&sort=weird&page_size=999&search=${long}`);
    await waitFor(() => expect(listChannels).toHaveBeenCalledWith(
      {
        view: 'page',
        page: 1,
        page_size: 20,
        state: 'all',
        kind: 'all',
        channel_type: 'all',
        sort: 'default',
        search: 'm'.repeat(256),
      },
      expect.any(AbortSignal),
    ));
  });
});
