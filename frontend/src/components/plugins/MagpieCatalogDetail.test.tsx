import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { parseMagpieCatalog } from '../../api/magpieCatalog';
import MagpieCatalogDetail from './MagpieCatalogDetail';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ i18n: { language: 'en' }, t: (key: string) => key }) }));
afterEach(cleanup);

it('shows a local icon for the exact catalog identity, never the external icon URL or display label', () => {
  const catalog = parseMagpieCatalog({ source: 'catalog-fixture', fetched_at_utc_ms: 1800000000000, entries: [
    { id: 'magpie-gemini-app', name: 'magpie-gemini-app', label: 'My alias', tier: 'community', icon_url: 'https://example.invalid/icon.svg' },
    { id: 'custom-app', name: 'custom-app', label: 'Gemini', tier: 'community', icon_url: 'https://example.invalid/untrusted.png' },
  ] });
  if (!catalog) throw new Error('Invalid catalog fixture');
  const draw = (i: number) => <MagpieCatalogDetail entry={catalog.entries[i]} catalog={catalog} refreshing={false} onRefresh={() => {}} />;
  const { container, rerender } = render(draw(0));
  expect(container.querySelector('img')?.getAttribute('src')).toBe('/providers/gemini-color.svg');
  expect(container.textContent).toContain('catalog-fixture');
  expect(container.querySelector('time')?.dateTime).toBe(new Date(1800000000000).toISOString());
  rerender(draw(1));
  expect(container.querySelector('img')).toBeNull();
});
