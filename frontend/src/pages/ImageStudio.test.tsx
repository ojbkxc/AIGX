import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import ImageStudio from './ImageStudio';
import { readImagePrompts, writeImagePrompts } from '../lib/image-prompt-history';

const deps = vi.hoisted(() => ({
  getMe: vi.fn(), listTokens: vi.fn(), getTokenKey: vi.fn(), getToken: vi.fn(),
  create: vi.fn(), revoke: vi.fn(),
}));
vi.mock('../api', () => ({ api: deps }));
vi.mock('../api/auth-session', () => ({ getToken: deps.getToken }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, values?: { amount: string }) => values ? key.replace('{{amount}}', values.amount) : key, i18n: { language: 'zh-CN' } }) }));

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRXsAAAAASUVORK5CYII=';
const userKey = { id: 'mine', user_id: 'me', name: '我的测试密钥', status: 'active', is_active: true };
const catalog = { data: [{ id: 'image-test', capabilities: ['image'] }, { id: 'vision', capabilities: ['vision'] }] };

beforeEach(() => {
  localStorage.clear();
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

afterEach(() => { cleanup(); localStorage.clear(); vi.resetAllMocks(); vi.unstubAllGlobals(); });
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
  expect(screen.getByText(/尺寸、比例和质量由上游使用默认设置/)).toBeTruthy();
  expect(screen.getByRole('link', { name: '查看当前模型价格' }).getAttribute('href')).toBe('/pricing?model=image-test');
  expect(screen.queryByRole('combobox', { name: /尺寸|比例|质量/ })).toBeNull();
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
  expect(screen.getByRole('link', { name: '用量日志' }).getAttribute('href')).toBe('/logs');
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


it('links an uncertain result to the exact owned-log lookup without creating another request', async () => {
  const request = vi.fn(async (path: string) => path === '/v1/models' ? Response.json(catalog) : Response.json({
    request_id: 'req:test',
    error: { code: 'image_result_uncertain' },
  }, { status: 502 }));
  vi.stubGlobal('fetch', request);
  mount();
  await chooseKey();
  await screen.findByRole('combobox', { name: '选择模型' });
  fireEvent.change(screen.getByRole('textbox', { name: '提示词' }), { target: { value: '一张图' } });
  fireEvent.click(screen.getByRole('button', { name: '生成图片' }));
  await screen.findByRole('alert');
  expect(screen.getByRole('link', { name: '查看此请求日志' }).getAttribute('href')).toBe('/logs?request=req%3Atest');
  expect(request).toHaveBeenCalledTimes(2);
});

it('saves only an explicit successful prompt, then reloads, reuses and deletes it without making another generation request', async () => {
  const request = vi.fn(async (path: string) =>
    Response.json(path === '/v1/models' ? catalog : { data: [{ b64_json: png }] }));
  vi.stubGlobal('fetch', request);
  const initial = mount();
  await chooseKey();
  await screen.findByRole('combobox', { name: '选择模型' });
  const draft = screen.getByRole('textbox', { name: '提示词' });
  fireEvent.change(draft, { target: { value: '雨夜书店' } });
  fireEvent.click(screen.getByRole('button', { name: '生成图片' }));
  await screen.findByRole('img', { name: '生成图片' });
  expect(readImagePrompts(localStorage, 'me')).toEqual([]);
  const panel = screen.getByText('本机保存的生图提示词').closest('details')!;
  panel.open = true;
  fireEvent.click(screen.getByRole('button', { name: '保存上次成功生成的提示词' }));
  expect(readImagePrompts(localStorage, 'me')).toEqual(['雨夜书店']);
  expect(localStorage.getItem(localStorage.key(0)!)).not.toContain('fixture-key');
  expect(localStorage.getItem(localStorage.key(0)!)).not.toContain(png);
  initial.unmount();

  mount();
  (await screen.findByText('本机保存的生图提示词')).closest('details')!.open = true;
  fireEvent.click(screen.getByRole('button', { name: '填入草稿' }));
  expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: '提示词' }).value).toBe('雨夜书店');
  fireEvent.click(screen.getByRole('button', { name: '删除' }));
  expect(readImagePrompts(localStorage, 'me')).toEqual([]);
  expect(request).toHaveBeenCalledTimes(2);
});

it('clears the previous account history and draft before rendering the next verified owner', async () => {
  writeImagePrompts(localStorage, 'me', ['账号甲独有提示词']);
  writeImagePrompts(localStorage, 'someone-else', ['账号乙独有提示词']);
  const request = vi.fn();
  vi.stubGlobal('fetch', request);
  mount();
  expect(await screen.findByText('账号甲独有提示词')).toBeTruthy();
  await act(async () => {
    deps.getToken.mockReturnValue('next-session');
    deps.getMe.mockResolvedValue({ success: true, data: { id: 'someone-else' } });
    window.dispatchEvent(new StorageEvent('storage'));
  });
  expect(await screen.findByText('账号乙独有提示词')).toBeTruthy();
  expect(screen.queryByText('账号甲独有提示词')).toBeNull();
  expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: '提示词' }).value).toBe('');
  expect(request).not.toHaveBeenCalled();
});

it('does not allow saving a prompt that contains the current API credential', async () => {
  vi.stubGlobal('fetch', vi.fn(async (path: string) =>
    Response.json(path === '/v1/models' ? catalog : { data: [{ b64_json: png }] })));
  mount();
  await chooseKey();
  await screen.findByRole('combobox', { name: '选择模型' });
  fireEvent.change(screen.getByRole('textbox', { name: '提示词' }), { target: { value: 'synthetic fixture-key' } });
  fireEvent.click(screen.getByRole('button', { name: '生成图片' }));
  await screen.findByRole('img', { name: '生成图片' });
  screen.getByText('本机保存的生图提示词').closest('details')!.open = true;
  expect(screen.getByRole<HTMLButtonElement>('button', { name: '保存上次成功生成的提示词' }).disabled).toBe(true);
  expect(localStorage.length).toBe(0);
});


it.each([
  [{ state: 'known', amount_quota: '0' }, /单张预估 0 额度/],
  [{ state: 'known', amount_quota: '10000' }, /单张预估 10,000 额度/],
  [{ state: 'unavailable', amount_quota: null }, /暂时无法估价，不代表免费/],
  [{ state: 'known', amount_quota: 0 }, /暂时无法估价，不代表免费/],
])('queries a selected owned model only on request, preserving unknown vs explicit zero', async (estimate, message) => {
  const request = vi.fn(async (path: string) => Response.json(path === '/v1/models' ? catalog : {
    model: 'image-test', image_count: 1, estimate,
  }));
  vi.stubGlobal('fetch', request);
  mount();
  await chooseKey();
  await screen.findByRole('combobox', { name: '选择模型' });
  expect(request).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: '查看单张估价' }));
  expect(await screen.findByText(message)).toBeTruthy();
  expect(request).toHaveBeenNthCalledWith(2, '/v1/images/quote', expect.objectContaining({
    body: JSON.stringify({ model: 'image-test' }),
    headers: { Authorization: 'Bearer fixture-key', 'Content-Type': 'application/json' },
  }));
  expect(request).toHaveBeenCalledTimes(2);
});

it('cancels or replaces a stale estimate without changing the image request', async () => {
  let completeQuote!: (res: Response) => void;
  const request = vi.fn(async (path: string) => {
    if (path === '/v1/models') return Response.json(catalog);
    if (path === '/v1/images/quote') return new Promise<Response>((resolve) => { completeQuote = resolve; });
    return Response.json({ data: [{ b64_json: png }] });
  });
  vi.stubGlobal('fetch', request);
  mount();
  await chooseKey();
  await screen.findByRole('combobox', { name: '选择模型' });
  fireEvent.click(screen.getByRole('button', { name: '查看单张估价' }));
  await waitFor(() => expect(request).toHaveBeenCalledTimes(2));
  fireEvent.change(screen.getByRole('textbox', { name: '提示词' }), { target: { value: '草稿' } });
  const generate = screen.getByRole<HTMLButtonElement>('button', { name: '生成图片' });
  expect(generate.disabled).toBe(false);
  fireEvent.click(generate);
  await screen.findByRole('img', { name: '生成图片' });
  await act(async () => {
    completeQuote(Response.json({ model: 'image-test', image_count: 1, estimate: { state: 'known', amount_quota: '100' } }));
  });
  expect(screen.queryByText(/单张预估 100 额度/)).toBeNull();
  expect(request).toHaveBeenCalledTimes(3);
});

it('does not dispatch a quote if cancelled while the owned key lookup is still pending', async () => {
  const request = vi.fn(async () => Response.json(catalog));
  vi.stubGlobal('fetch', request);
  mount();
  await chooseKey();
  await screen.findByRole('combobox', { name: '选择模型' });
  let completeKey!: (res: unknown) => void;
  deps.getTokenKey.mockReturnValueOnce(new Promise((resolve) => { completeKey = resolve; }));
  fireEvent.click(screen.getByRole('button', { name: '查看单张估价' }));
  fireEvent.click(screen.getByRole('button', { name: '取消估价' }));
  await act(async () => {
    completeKey({ success: true, data: { id: 'mine', plain_key: 'fixture-key' } });
  });
  expect(request).toHaveBeenCalledTimes(1);
  expect(screen.queryByText(/正在估算单张费用/)).toBeNull();
});
