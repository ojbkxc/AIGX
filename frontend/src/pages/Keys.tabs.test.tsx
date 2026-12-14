import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import Keys from './Keys';

const loaded = vi.hoisted(() => ({ reference: false, pricing: false }));
vi.mock('../components/docs-api-browser', () => {
  loaded.reference = true;
  return { default: () => <h2>接口地址</h2> };
});
vi.mock('./ModelPricePage', () => {
  loaded.pricing = true;
  return { default: ({ embedded, modelPreset }: { embedded: boolean; modelPreset: string }) => (
    <p>{embedded ? '嵌入' : '独立'}：{modelPreset}</p>
  ) };
});
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'zh' } }) }));

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function LocationProbe() {
  const { search } = useLocation();
  return <output aria-label="地址参数">{search}</output>;
}

it('keeps compatibility tabs while deferring reference and pricing until selection', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    headers: { get: () => 'application/json' },
    text: async () => JSON.stringify({ success: true, data: [] }),
  }));
  render(<MemoryRouter initialEntries={['/keys?model=model-sample']}><Keys /><LocationProbe /></MemoryRouter>);
  const quick = screen.getByRole('region', { name: '快速接入' });
  expect(within(quick).getByRole('link', { name: '模型价格' }).getAttribute('href')).toBe('/pricing');
  expect(within(quick).getByRole('link', { name: '快速上手' }).getAttribute('href')).toBe('/keys?tab=docs');
  expect(within(quick).getByRole('link', { name: 'API 参考' }).getAttribute('href')).toBe('/keys?tab=api');
  expect(loaded).toEqual({ reference: false, pricing: false });

  fireEvent.click(screen.getByRole('tab', { name: 'API 参考' }));
  await screen.findByRole('heading', { name: '接口地址' });
  expect(loaded).toEqual({ reference: true, pricing: false });
  fireEvent.click(screen.getByRole('tab', { name: '模型价格' }));
  await screen.findByText('嵌入：model-sample');
  expect(loaded).toEqual({ reference: true, pricing: true });
  await waitFor(() => expect(screen.getByLabelText('地址参数').textContent).toContain('model=model-sample&tab=pricing'));
});

it('maps the price spelling to the retained pricing tab without dropping the exact model filter', async () => {
  render(<MemoryRouter initialEntries={['/keys?tab=price&model=a.b']}><Keys /><LocationProbe /></MemoryRouter>);
  expect(screen.getByRole('tab', { name: '模型价格' }).getAttribute('aria-selected')).toBe('true');
  await screen.findByText('嵌入：a.b');
  expect(screen.getByLabelText('地址参数').textContent).toBe('?tab=pricing&model=a.b');
});
