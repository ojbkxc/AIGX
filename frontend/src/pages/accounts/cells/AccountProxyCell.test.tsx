import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import AccountProxyCell from './AccountProxyCell';
import type { Account } from '../types';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'zh', resolvedLanguage: 'zh', isInitialized: false, exists: () => false } }),
}));

const baseAccount = {
  id: '123e4567-e89b-42d3-a456-426614174000',
  provider: 'demo',
  proxy: null,
} as Account;

afterEach(() => {
  cleanup();
});

describe('AccountProxyCell', () => {
  it('shows direct badge by default and switches pool / round-robin / direct modes', async () => {
    const onChangeProxy = vi.fn().mockResolvedValue(undefined);
    render(<AccountProxyCell account={baseAccount} onChangeProxy={onChangeProxy} />);
    const trigger = screen.getByRole('button', { name: '出网代理' });
    expect(trigger.textContent).toContain('直连');

    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('menuitem', { name: '池' }));
    await waitFor(() => expect(onChangeProxy).toHaveBeenCalledWith(baseAccount, { mode: 'pool', pool_id: null }));

    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('menuitem', { name: '轮询' }));
    await waitFor(() => expect(onChangeProxy).toHaveBeenCalledWith(baseAccount, { mode: 'round-robin' }));
  });

  it('switches a pool account to direct by passing null', async () => {
    const onChangeProxy = vi.fn().mockResolvedValue(undefined);
    const poolAccount = { ...baseAccount, proxy: { mode: 'pool', pool_id: 'pool-1' } } as Account;
    render(<AccountProxyCell account={poolAccount} onChangeProxy={onChangeProxy} />);
    fireEvent.click(screen.getByRole('button', { name: '出网代理' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '直连' }));
    await waitFor(() => expect(onChangeProxy).toHaveBeenCalledWith(poolAccount, null));
  });

  it('truncates long custom URL in badge while keeping full URL in title', () => {
    const longUrl = 'socks5://proxy.example.com:10808/a/very/long/path/segment';
    const account = { ...baseAccount, proxy: { mode: 'custom', url: longUrl } } as Account;
    render(<AccountProxyCell account={account} onChangeProxy={vi.fn()} />);
    const trigger = screen.getByRole('button', { name: '出网代理' });
    expect(trigger.title).toContain(longUrl);
    expect(trigger.textContent).toContain('…');
    expect(trigger.textContent).not.toContain(longUrl);
  });

  it('keeps user info and query parameters out of the account list and hover text', () => {
    const url = 'https://operator:example@proxy.example.org:8080/?key=sample';
    const account = { ...baseAccount, proxy: { mode: 'custom', url } } as Account;
    render(<AccountProxyCell account={account} onChangeProxy={vi.fn()} />);
    const trigger = screen.getByRole('button', { name: '出网代理' });
    expect(trigger.title).toContain('proxy.example.org:8080');
    expect(trigger.outerHTML).not.toMatch(/operator|example@|sample/);
  });

  it('opens custom URL editor with confirm and cancel', async () => {
    const onChangeProxy = vi.fn().mockResolvedValue(undefined);
    render(<AccountProxyCell account={baseAccount} onChangeProxy={onChangeProxy} />);
    fireEvent.click(screen.getByRole('button', { name: '出网代理' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '自定义' }));

    const input = screen.getByRole('textbox', { name: '代理 URL' });
    fireEvent.change(input, { target: { value: 'socks5://127.0.0.1:1080' } });
    fireEvent.click(screen.getByRole('button', { name: '确定' }));
    await waitFor(() => expect(onChangeProxy).toHaveBeenCalledWith(baseAccount, { mode: 'custom', url: 'socks5://127.0.0.1:1080' }));

    fireEvent.click(screen.getByRole('button', { name: '出网代理' }));
    fireEvent.click(screen.getByRole('menuitem', { name: /自定义/ }));
    fireEvent.change(screen.getByRole('textbox', { name: '代理 URL' }), { target: { value: 'http://ignored:8080' } });
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(onChangeProxy).toHaveBeenCalledTimes(1);
  });

  it('disables controls while saving, rolls back display and shows reason on failure', async () => {
    const poolAccount = { ...baseAccount, proxy: { mode: 'pool', pool_id: 'pool-1' } } as Account;
    let rejectSave!: (err: unknown) => void;
    const onChangeProxy = vi.fn(() => new Promise<void>((_resolve, reject) => { rejectSave = reject; }));
    render(<AccountProxyCell account={poolAccount} onChangeProxy={onChangeProxy} />);

    fireEvent.click(screen.getByRole('button', { name: '出网代理' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '轮询' }));

    expect(onChangeProxy).toHaveBeenCalledOnce();
    await waitFor(() => expect(screen.getByRole('button', { name: '出网代理' }).textContent).toContain('轮询'));
    expect((screen.getByRole('button', { name: '出网代理' }) as HTMLButtonElement).disabled).toBe(true);

    rejectSave(Object.assign(new Error('proxy unreachable'), { status: 400 }));
    await screen.findByRole('alert');
    expect(screen.getByRole('alert').textContent).toContain('proxy unreachable');
    await waitFor(() => expect(screen.getByRole('button', { name: '出网代理' }).textContent).toContain('池'));
    expect((screen.getByRole('button', { name: '出网代理' }) as HTMLButtonElement).disabled).toBe(false);
  });
});
