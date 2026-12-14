import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import GlobalSearchEntry from './GlobalSearchEntry';

const state = vi.hoisted(() => ({ imports: 0, complete: undefined as (() => void) | undefined }));
vi.mock('./GlobalSearch', async () => {
  state.imports += 1;
  await new Promise<void>((resolve) => { state.complete = resolve; });
  return { default: () => <input aria-label="search-input" /> };
});
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
afterEach(cleanup);

function Shell() {
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" onClick={() => setOpen(true)}>open search</button>
    {open && <GlobalSearchEntry navItems={[]} onClose={() => setOpen(false)} />}
  </>;
}

it('does not load unopened search, lets users dismiss a slow first load, and reuses the result', async () => {
  render(<Shell />);
  await Promise.resolve();
  expect(state.imports).toBe(0);
  fireEvent.click(screen.getByRole('button', { name: 'open search' }));
  const dialog = screen.getByRole('dialog');
  expect(within(dialog).getByRole('status').textContent).toBe('加载中…');
  await vi.waitFor(() => expect(state.imports).toBe(1));
  fireEvent.keyDown(window, { key: 'Escape' });
  expect(screen.queryByRole('dialog')).toBeNull();
  state.complete?.();
  fireEvent.click(screen.getByRole('button', { name: 'open search' }));
  expect(await screen.findByRole('textbox', { name: 'search-input' })).toBeTruthy();
  expect(state.imports).toBe(1);
});
