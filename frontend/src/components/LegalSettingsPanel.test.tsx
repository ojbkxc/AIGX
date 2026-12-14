import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import LegalSettingsPanel from './LegalSettingsPanel';

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('../api/client', () => ({ API_BASE: '/api', request }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, replacements: Record<string, string> = {}) =>
      key.replace(/{{(\w+)}}/g, (_, name: string) => replacements[name] ?? ''),
  }),
}));

const initial = { terms_enabled: true, privacy_enabled: false, terms_text: '', privacy_text: 'Existing text' };
const ok = (data = initial) => ({ success: true, data });
afterEach(() => { cleanup(); request.mockReset(); });

it('shows only saved public links and sends independent visibility flags', async () => {
  const next = { ...initial, terms_enabled: false, privacy_enabled: true };
  request.mockResolvedValueOnce(ok()).mockResolvedValueOnce(ok(next));
  render(<LegalSettingsPanel />);
  const terms = await screen.findByRole('switch', { name: '公开使用条款' });
  const privacy = screen.getByRole('switch', { name: '公开隐私政策' });
  const termsLink = screen.getByRole('link', { name: '查看已公开的使用条款' });
  expect(termsLink.getAttribute('href')).toBe('/terms');
  expect(termsLink.getAttribute('target')).toBe('_blank');
  expect(termsLink.getAttribute('rel')).toContain('noreferrer');
  expect(screen.queryByRole('link', { name: '查看已公开的隐私政策' })).toBeNull();
  fireEvent.click(terms);
  fireEvent.click(privacy);
  expect(terms.getAttribute('aria-checked')).toBe('false');
  expect(privacy.getAttribute('aria-checked')).toBe('true');
  expect(request).toHaveBeenCalledTimes(1);
  expect(screen.getByRole('link', { name: '查看已公开的使用条款' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '保存更改' }));
  await screen.findByText('设置更新成功');
  expect(request).toHaveBeenLastCalledWith('PUT', '/api/legal-settings', next);
  expect(screen.queryByRole('link', { name: '查看已公开的使用条款' })).toBeNull();
  expect(screen.getByRole('link', { name: '查看已公开的隐私政策' }).getAttribute('href')).toBe('/privacy');
});

it('never overwrites newer edits and keeps the draft after a failed save', async () => {
  let finish!: (response: ReturnType<typeof ok>) => void;
  request.mockResolvedValueOnce(ok())
    .mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }))
    .mockRejectedValueOnce(new Error('offline'));
  render(<LegalSettingsPanel />);
  const text = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: '使用条款正文' });
  fireEvent.change(text, { target: { value: 'Sent text' } });
  fireEvent.click(screen.getByRole('button', { name: '保存更改' }));
  fireEvent.change(text, { target: { value: 'Newer draft' } });
  finish(ok({ ...initial, terms_text: 'Sent text' }));
  const save = await screen.findByRole<HTMLButtonElement>('button', { name: '保存更改' });
  await waitFor(() => expect(save.disabled).toBe(false));
  expect(text.value).toBe('Newer draft');
  fireEvent.click(save);
  expect((await screen.findByRole('alert')).textContent).toContain('编辑内容已保留');
  expect(text.value).toBe('Newer draft');
});

it('checks Unicode code points and prevents an oversized save', async () => {
  request.mockResolvedValueOnce(ok());
  render(<LegalSettingsPanel />);
  const terms = await screen.findByRole('textbox', { name: '使用条款正文' });
  const save = screen.getByRole<HTMLButtonElement>('button', { name: '保存更改' });
  fireEvent.change(terms, { target: { value: '💡'.repeat(16_000) } });
  expect(save.disabled).toBe(false);
  fireEvent.change(terms, { target: { value: '💡'.repeat(16_001) } });
  expect(save.disabled).toBe(true);
  expect(screen.getByText('正文最多可填写 16,000 个字符。')).toBeTruthy();
  expect(request).toHaveBeenCalledTimes(1);
});

it('keeps settings read only after a malformed read and can retry', async () => {
  request.mockResolvedValueOnce({ success: true, data: { terms_enabled: null } }).mockResolvedValueOnce(ok());
  render(<LegalSettingsPanel />);
  expect((await screen.findByRole('alert')).textContent).toContain('读取公开条款设置失败');
  expect(screen.queryByRole('switch')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  expect(await screen.findByRole('switch', { name: '公开使用条款' })).toBeTruthy();
});
