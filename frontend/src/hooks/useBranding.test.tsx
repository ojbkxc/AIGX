import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { useBranding, resetBrandingCache } from './useBranding';

const mocks = vi.hoisted(() => ({ getPublicBranding: vi.fn() }));

vi.mock('../api/endpoints/users_models', () => ({ endpoints: { getPublicBranding: mocks.getPublicBranding } }));

function Brand() {
  const b = useBranding();
  return <span data-testid="brand">{b.panel_name}</span>;
}

const ok = (name: string) => ({ success: true, data: { panel_name: name, logo_url: '/l.png', favicon_url: '/f.png', title: name } });

beforeEach(() => {
  resetBrandingCache();
  document.title = 'AIGX';
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  resetBrandingCache();
});

describe('useBranding', () => {
  it('shares one public branding request between concurrent mounts', async () => {
    let release!: (value: unknown) => void;
    mocks.getPublicBranding.mockReturnValue(new Promise((resolve) => { release = resolve; }));
    render(<><Brand /><Brand /></>);
    expect(mocks.getPublicBranding).toHaveBeenCalledTimes(1);
    release(ok('Acme'));
    await waitFor(() => expect(screen.getAllByTestId('brand').map((n) => n.textContent)).toEqual(['Acme', 'Acme']));
  });

  it('reuses a successful result within the cache window on remount', async () => {
    mocks.getPublicBranding.mockResolvedValue(ok('Acme'));
    const first = render(<Brand />);
    await waitFor(() => expect(screen.getByTestId('brand').textContent).toBe('Acme'));
    first.unmount();
    render(<Brand />);
    await waitFor(() => expect(screen.getByTestId('brand').textContent).toBe('Acme'));
    expect(mocks.getPublicBranding).toHaveBeenCalledTimes(1);
  });

  it('does not cache a failure, so a later mount can retry', async () => {
    mocks.getPublicBranding.mockResolvedValueOnce({ success: false });
    const first = render(<Brand />);
    await waitFor(() => expect(mocks.getPublicBranding).toHaveBeenCalledTimes(1));
    first.unmount();
    mocks.getPublicBranding.mockResolvedValueOnce(ok('Acme'));
    render(<Brand />);
    await waitFor(() => expect(screen.getByTestId('brand').textContent).toBe('Acme'));
    expect(mocks.getPublicBranding).toHaveBeenCalledTimes(2);
  });
});
