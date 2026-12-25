import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) => {
      if (!vars) return key;
      return key.replace(/\{\{(\w+)\}\}/g, (_, k: string) => String(vars[k] ?? ''));
    },
    i18n: { language: 'zh-CN' },
  }),
}));

vi.mock('../api', () => ({
  createProviderAccount: vi.fn(),
  updateAccountLabel: vi.fn(),
  discoverLoginMethods: vi.fn(),
  importCredential: vi.fn(),
  startLogin: vi.fn(),
  batchImportCredentialBundle: vi.fn(),
  scanZcodeSwitch: vi.fn(),
  importZcodeSwitch: vi.fn(),
  scanCcSwitch: vi.fn(),
}));

import {
  detectWorkbuddyEdition,
  isZsbSealedBundleText,
  parseCredentialBatchText,
} from './builtinFileImport';
import { builtinConfigOf, methodsOf } from './builtinFormConfigs';
import BuiltinProviderForm from './BuiltinProviderForm';
import { defaultPreCreateDraft, dirtyPaneFlags, draftToConfigPatch, hasPendingConfigPatch } from './preCreateSettings';
import {
  A2A_PROTOCOLS,
  detectTrailingEndpoint,
  previewCustomEndpointUrl,
  stripTrailingEndpoint,
} from './customProtocol';
import { parseExtraBodyJson } from './CustomProviderAdvancedFields';
import CustomProviderPanel from './CustomProviderPanel';

const lock = {
  id: 'deepseek-web', version: '1.0.0', target: 'wasm32-unknown-unknown',
  catalog_sha256: 'a'.repeat(64), archive_sha256: 'b'.repeat(64), archive_bytes: 10,
};

beforeEach(() => { vi.clearAllMocks(); });
afterEach(() => { vi.unstubAllGlobals(); });

describe('Wave 3 helpers & guards', () => {
  it('parses multi-account JSON bundles and skips other providers', () => {
    const bundle = JSON.stringify({
      format: 'aigx-provider-accounts/v1',
      accounts: [
        { provider: 'raccoon', credential: { token: 'r-1' } },
        { provider: 'catpaw', credential: { token: 'c-1', uid: 'u-1' } },
        { provider: 'raccoon', credential: { access_token: 'r-2' } },
      ],
    });
    const res = parseCredentialBatchText('raccoon', bundle);
    expect(res.sealedBundle).toBe(false);
    expect(res.items).toHaveLength(2);
    expect(res.otherProviderSkipped).toBe(1);
    expect(res.errors).toEqual([]);
  });

  it('detects .zsb sealed bundles and WorkBuddy editions', () => {
    const zsb = JSON.stringify({
      format: 'zsw-accounts-bundle',
      kdf: { algo: 'pbkdf2' },
      cipher: { algo: 'aes-256-gcm' },
    });
    expect(isZsbSealedBundleText(zsb)).toBe(true);
    expect(isZsbSealedBundleText('{"token":"abc"}')).toBe(false);

    expect(detectWorkbuddyEdition('workbuddy-desktop-ai.info')).toBe('intl');
    expect(detectWorkbuddyEdition('workbuddy-desktop.info')).toBe('cn');
    expect(detectWorkbuddyEdition('export.info', '{"edition":"intl"}')).toBe('intl');
    expect(detectWorkbuddyEdition('unknown.json', '{"foo":"bar"}')).toBeNull();
  });

  it('computes dirty flags and config patch for pre-create 6-pane settings', () => {
    const base = defaultPreCreateDraft();
    expect(dirtyPaneFlags(base)).toEqual([false, false, false, false, false, false]);
    expect(hasPendingConfigPatch(base)).toBe(false);

    const edited = {
      ...base,
      label: '主力号',
      maxConcurrent: '4',
      maxRpm: '30',
      userAgent: 'CustomUA/1.0',
      usageQuery: { interval_seconds: 1800 },
      proxy: { mode: 'custom' as const, url: 'http://127.0.0.1:7890' },
    };
    expect(dirtyPaneFlags(edited)).toEqual([true, false, true, true, false, true]);
    expect(hasPendingConfigPatch(edited)).toBe(true);
    expect(draftToConfigPatch(edited)).toMatchObject({
      label: '主力号',
      maxConcurrent: 4,
      maxRpm: 30,
      userAgent: 'CustomUA/1.0',
      usageQuery: { interval_seconds: 1800 },
      proxy: { mode: 'custom', url: 'http://127.0.0.1:7890' },
    });
  });

  it('aligns desktop chip availability and removes empty manual tab on qwenwork', () => {
    expect(methodsOf(builtinConfigOf('raccoon')!).map(m => m.id)).toContain('desktop');
    expect(methodsOf(builtinConfigOf('workbuddy')!).map(m => m.id)).toContain('desktop');
    expect(methodsOf(builtinConfigOf('codearts')!).map(m => m.id)).not.toContain('desktop');
    expect(methodsOf(builtinConfigOf('lobsterai')!).map(m => m.id)).toEqual(['web']);
    expect(methodsOf(builtinConfigOf('qwenwork')!).map(m => m.id)).not.toContain('manual');
    expect(methodsOf(builtinConfigOf('qwenwork')!).map(m => m.id)).not.toContain('desktop');
  });

  it('blocks sk- paid API keys on DeepSeek Web form and renders userToken guide', () => {
    const onSubmit = vi.fn();
    render(<BuiltinProviderForm providerId="deepseek-web" lock={lock} onSubmit={onSubmit} />);
    expect(screen.getByText('如何获取 userToken？')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '填写凭证' }));
    fireEvent.change(screen.getByLabelText(/网页访问令牌/), { target: { value: 'sk-paid-key-123' } });
    fireEvent.click(screen.getByRole('button', { name: '开始添加 / 登录' }));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toContain('sk-');
  });
});

describe('Wave 4 custom protocol, advanced payload & CustomProviderPanel', () => {
  it('supports 12 A2A protocols, endpoint previews, and trailing path stripping', () => {
    expect(A2A_PROTOCOLS).toHaveLength(12);
    expect(previewCustomEndpointUrl('https://api.example.com/v1', 'chat_completions')).toBe(
      'https://api.example.com/v1/chat/completions',
    );
    expect(previewCustomEndpointUrl('https://api.anthropic.com/v1', 'anthropic')).toBe(
      'https://api.anthropic.com/v1/messages',
    );
    expect(previewCustomEndpointUrl('https://api.anthropic.com', 'anthropic')).toBe(
      'https://api.anthropic.com/v1/messages',
    );
    expect(detectTrailingEndpoint('https://api.example.com/v1/chat/completions')).toBe('/v1/chat/completions');
    expect(stripTrailingEndpoint('https://api.example.com/v1/chat/completions/')).toBe('https://api.example.com');
    expect(detectTrailingEndpoint('https://api.example.com/v1')).toBeNull();
  });

  it('validates extraBody JSON object strictly', () => {
    expect(parseExtraBodyJson('')).toEqual({ ok: true, value: {} });
    expect(parseExtraBodyJson('{"top_p":0.9}')).toEqual({ ok: true, value: { top_p: 0.9 } });
    expect(parseExtraBodyJson('[1,2]').ok).toBe(false);
    expect(parseExtraBodyJson('{oops').ok).toBe(false);
  });

  it('appends API key in existing mode via PATCH /api/channels/:id/patch', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true, status: 200,
      json: async () => ({ success: true, data: { id: 'ch-42' } }),
    });
    vi.stubGlobal('fetch', fetchMock);
    const onCreated = vi.fn();
    render(
      <CustomProviderPanel
        mode="existing"
        existingChannelId="ch-42"
        existingChannelName="Relay Alpha"
        onCreated={onCreated}
      />,
    );
    fireEvent.change(screen.getByLabelText('API Key'), { target: { value: 'sk-extra-999' } });
    fireEvent.change(screen.getByLabelText('Key 备注（可选）'), { target: { value: 'backup' } });
    fireEvent.click(screen.getByRole('button', { name: '追加 API Key' }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/channels/ch-42/patch');
    expect(init.method).toBe('PATCH');
    expect(JSON.parse(String(init.body))).toEqual({
      append_api_key: { key: 'sk-extra-999', enabled: true, note: 'backup' },
    });
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
  });

  it('strips trailing endpoint path and fetches upstream models with inline quirks', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true, status: 200,
      json: async () => ({ success: true, data: { models: ['gpt-4o', 'o3-mini'] } }),
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<CustomProviderPanel />);
    fireEvent.change(screen.getByLabelText('API 地址（Base URL）'), {
      target: { value: 'https://relay.example.com/v1/chat/completions' },
    });
    fireEvent.click(screen.getByRole('button', { name: '一键清理末尾路径' }));
    expect((screen.getByLabelText('API 地址（Base URL）') as HTMLInputElement).value).toBe('https://relay.example.com');

    fireEvent.change(screen.getByLabelText('API Key'), { target: { value: 'sk-fetch-1' } });
    fireEvent.click(screen.getByRole('button', { name: '拉取上游模型' }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/channels/fetch_models');
    expect(init.method).toBe('POST');
    const body = JSON.parse(String(init.body));
    expect(body).toMatchObject({
      channel_type: 'openai_compatible',
      base_url: 'https://relay.example.com',
      api_key: 'sk-fetch-1',
      quirks: { protocol: 'chat_completions' },
    });
    await waitFor(() => {
      expect((screen.getByLabelText('模型名列表') as HTMLTextAreaElement).value).toContain('o3-mini');
    });
  });
});
