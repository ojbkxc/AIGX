import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) => {
      if (!vars) return key;
      return key.replace(/\{\{(\w+)\}\}/g, (_, k: string) => String(vars[k] ?? ''));
    },
  }),
}));

import CustomProviderPanel from './CustomProviderPanel';

beforeEach(() => { vi.clearAllMocks(); });
afterEach(() => { vi.unstubAllGlobals(); });

describe('CustomProviderPanel', () => {
  it('fills form fields from preset templates and quick model chips', () => {
    render(<CustomProviderPanel />);
    fireEvent.change(screen.getByLabelText('从模板填入'), { target: { value: 'deepseek' } });
    expect((screen.getByLabelText('名称') as HTMLInputElement).value).toBe('DeepSeek');
    expect((screen.getByLabelText('API 地址（Base URL）') as HTMLInputElement).value).toBe('https://api.deepseek.com');
    expect((screen.getByLabelText('模型名列表') as HTMLTextAreaElement).value).toContain('deepseek-chat');

    fireEvent.click(screen.getByRole('button', { name: 'gpt-4o / gpt-4o-mini' }));
    expect((screen.getByLabelText('模型名列表') as HTMLTextAreaElement).value).toBe('gpt-4o, gpt-4o-mini');
  });

  it('validates name, Base URL format, and requires API Key or noAuth', async () => {
    const onCreateCustom = vi.fn();
    render(<CustomProviderPanel onCreateCustom={onCreateCustom} />);
    fireEvent.click(screen.getByRole('button', { name: '开始添加 / 创建供应商' }));
    expect(onCreateCustom).not.toHaveBeenCalled();
    expect(screen.getByText('请填写名称')).toBeTruthy();
    expect(screen.getByText('请填写 Base URL')).toBeTruthy();

    fireEvent.change(screen.getByLabelText('名称'), { target: { value: '我的网关' } });
    fireEvent.change(screen.getByLabelText('API 地址（Base URL）'), { target: { value: 'not-a-url' } });
    fireEvent.click(screen.getByRole('button', { name: '开始添加 / 创建供应商' }));
    expect(screen.getByText(/Base URL 格式不正确/)).toBeTruthy();
    expect(onCreateCustom).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText('API 地址（Base URL）'), { target: { value: 'https://api.example.com/v1' } });
    fireEvent.click(screen.getByRole('button', { name: '开始添加 / 创建供应商' }));
    expect(screen.getByText(/请填写 API Key/)).toBeTruthy();

    // 勾选免鉴权后即可提交
    fireEvent.click(screen.getByLabelText('该上游无需鉴权（不发送 API Key）'));
    fireEvent.click(screen.getByRole('button', { name: '开始添加 / 创建供应商' }));
    await waitFor(() => expect(onCreateCustom).toHaveBeenCalledTimes(1));
    expect(onCreateCustom.mock.calls[0][0]).toMatchObject({ name: '我的网关', baseUrl: 'https://api.example.com/v1', noAuth: true });
  });

  it('detects duplicate baseUrl (normalized) and submits only after confirming "仍要添加"', async () => {
    const onCreateCustom = vi.fn();
    render(<CustomProviderPanel
      existingProviders={[{ name: '已有中转站', baseUrl: 'https://api.example.com/v1/' }]}
      onCreateCustom={onCreateCustom}
    />);
    fireEvent.change(screen.getByLabelText('名称'), { target: { value: '新名字' } });
    fireEvent.change(screen.getByLabelText('API 地址（Base URL）'), { target: { value: 'https://api.example.com/v1' } });
    fireEvent.change(screen.getByLabelText('API Key'), { target: { value: 'demo-key-value-123' } });
    fireEvent.click(screen.getByRole('button', { name: '开始添加 / 创建供应商' }));

    // 确认弹窗出现，尚未提交
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('该地址已存在（已有中转站），仍要添加？')).toBeTruthy();
    expect(onCreateCustom).not.toHaveBeenCalled();

    // 点取消：仍不提交
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByText('该地址已存在（已有中转站），仍要添加？')).toBeNull());
    expect(onCreateCustom).not.toHaveBeenCalled();

    // 再次提交并点「仍要添加」
    fireEvent.click(screen.getByRole('button', { name: '开始添加 / 创建供应商' }));
    const dialog2 = await screen.findByRole('dialog');
    fireEvent.click(within(dialog2).getByRole('button', { name: '仍要添加' }));
    await waitFor(() => expect(onCreateCustom).toHaveBeenCalledTimes(1));
    expect(onCreateCustom.mock.calls[0][0].apiKey).toBe('demo-key-value-123');
  });

  it('calls real POST /api/channels when onCreateCustom is not provided', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true, status: 200,
      json: async () => ({ success: true, data: { id: 'ch-1', name: 'OpenAI', base_url: 'https://api.openai.com/v1' } }),
    });
    vi.stubGlobal('fetch', fetchMock);
    const onCreated = vi.fn();
    render(<CustomProviderPanel initialTemplateKey="openai" onCreated={onCreated} />);
    fireEvent.change(screen.getByLabelText('API Key'), { target: { value: 'demo-key-value-123' } });
    fireEvent.click(screen.getByRole('button', { name: '开始添加 / 创建供应商' }));

    await waitFor(() => expect(fetchMock.mock.calls.some(call => (call[1] as RequestInit | undefined)?.method === 'POST')).toBe(true));
    const postCall = fetchMock.mock.calls.find(call => (call[1] as RequestInit | undefined)?.method === 'POST')!;
    const [url, init] = postCall as [string, RequestInit];
    expect(url).toBe('/api/channels');
    expect(init.method).toBe('POST');
    const body = JSON.parse(String(init.body));
    expect(body).toMatchObject({
      name: 'OpenAI', channel_type: 'openai_compatible', base_url: 'https://api.openai.com/v1',
    });
    expect(body.api_key).toBe('demo-key-value-123');
    expect(Array.isArray(body.models)).toBe(true);
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
  });
});
