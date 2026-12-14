import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import ImageStudio from './ImageStudio';

const deps = vi.hoisted(() => ({
  getMe: vi.fn(), listTokens: vi.fn(), getTokenKey: vi.fn(), getToken: vi.fn(),
  create: vi.fn(), revoke: vi.fn(),
}));
vi.mock('../api', () => ({ api: deps }));
vi.mock('../api/auth-session', () => ({ getToken: deps.getToken }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRXsAAAAASUVORK5CYII=';
const userKey = { id: 'mine', user_id: 'me', name: '我的测试密钥', status: 'active', is_active: true };
const catalog = { data: [{ id: 'image-test', capabilities: ['image'] }, { id: 'vision', capabilities: ['vision'] }] };

beforeEach(() => {
  deps.getToken.mockReturnValue('session-test');
  deps.getMe.mockResolvedValue({ success: true, data: { id: 'me' } });
  deps.listTokens.mockResolvedValue({ success: true, data: [userKey, { ...userKey, id: 'foreign', user_id: 'other', name: '其他用户' }] });
  deps.getTokenKey.mockResolvedValue({ success: true, data: { id: 'mine', plain_key: 'fixture-key' } });
  deps.create.mockReturnValue('blob:studio-fixture');
  const patchedUrl = class extends URL {
    static createObjectURL = deps.create;
    static revokeObjectURL = deps.revoke;
  };
  vi.stubGlobal('URL', patchedUrl);
});

afterEach(() => { cleanup(); vi.resetAllMocks(); vi.unstubAllGlobals(); });
const mount = () => render(<MemoryRouter><ImageStudio /></MemoryRouter>);

async function chooseKey() {
  const key = await screen.findByRole('combobox', { name: 'API Key' });
  expect(screen.queryByText('其他用户')).toBeNull();
  expect(deps.getTokenKey).not.toHaveBeenCalled();
  fireEvent.change(key, { target: { value: 'mine' } });
  fireEvent.click(screen.getByRole('button', { name: '读取生图模型' }));
}

it('requires a selected own key and an explicit request, then downloads the one-image result', async () => {
  const request = vi.fn(async (path: string) =>
    Response.json(path === '/v1/models' ? catalog : { data: [{ b64_json: png }] }));
  vi.stubGlobal('fetch', request);
  const { unmount } = mount();
  await chooseKey();
  await screen.findByRole('combobox', { name: '选择模型' });
  expect(request).toHaveBeenCalledTimes(1);
  expect(screen.queryByText('vision')).toBeNull();
  fireEvent.change(screen.getByRole('textbox', { name: '提示词' }), { target: { value: '雨夜里的书店' } });
  const form = screen.getByRole('form', { name: '图片生成' });
  fireEvent.submit(form);
  fireEvent.submit(form);
  await screen.findByRole('img', { name: '生成图片' });
  expect(screen.getByRole('link', { name: '下载' }).getAttribute('download')).toBe('aigx-image.png');
  expect(deps.getTokenKey).toHaveBeenCalledTimes(2);
  expect(request).toHaveBeenCalledTimes(2);
  expect(document.body.textContent).not.toContain('fixture-key');
  unmount();
  expect(deps.revoke).toHaveBeenCalledWith('blob:studio-fixture');
});

it('rejects mismatched key details without calling the data plane', async () => {
  const request = vi.fn();
  vi.stubGlobal('fetch', request);
  deps.getTokenKey.mockResolvedValue({ success: true, data: { id: 'foreign', plain_key: 'wrong' } });
  mount();
  await chooseKey();
  await screen.findByRole('alert');
  expect(request).not.toHaveBeenCalled();
});

it('keeps the prompt after a possible upstream charge without sending another request', async () => {
  const request = vi.fn(async (path: string) => path === '/v1/models' ? Response.json(catalog) : Response.json({}, { status: 504 }));
  vi.stubGlobal('fetch', request);
  mount();
  await chooseKey();
  await screen.findByRole('combobox', { name: '选择模型' });
  const prompt = screen.getByRole<HTMLTextAreaElement>('textbox', { name: '提示词' });
  fireEvent.change(prompt, { target: { value: '保留我的提示词' } });
  fireEvent.click(screen.getByRole('button', { name: '生成图片' }));
  expect((await screen.findByRole('alert')).textContent).toContain('请先核对用量');
  expect(prompt.value).toBe('保留我的提示词');
  expect(request).toHaveBeenCalledTimes(2);
});

it('does not use a key response arriving after the logged-in identity changes', async () => {
  const request = vi.fn();
  vi.stubGlobal('fetch', request);
  let finish!: (value: unknown) => void;
  deps.getTokenKey.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
  mount();
  await chooseKey();
  await act(async () => {
    deps.getToken.mockReturnValue('other-session');
    window.dispatchEvent(new StorageEvent('storage'));
    finish({ success: true, data: { id: 'mine', plain_key: 'old' } });
  });
  await waitFor(() => expect(deps.getMe).toHaveBeenCalledTimes(2));
  expect(request).not.toHaveBeenCalled();
});
