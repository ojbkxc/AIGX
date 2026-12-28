import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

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
  listCreateProviders: vi.fn(),
  createProviderAccount: vi.fn(),
  discoverProviderLoginMethods: vi.fn(),
  startLogin: vi.fn(),
  importCredential: vi.fn(),
  updateAccountConfig: vi.fn(),
  runAccountAction: vi.fn(),
  failureDetail: (err: unknown) => (err as { detail?: string })?.detail,
}));

import * as api from '../api';
import AddAccountDialog from '../AddAccountDialog';
import { builtinConfigOf, methodsOf } from './builtinFormConfigs';
import { detectWorkbuddyEdition, extractWorkbuddyCredentialCheck } from './builtinFileImport';
import {
  defaultPreCreateDraft, dirtyPaneFlags, draftToConfigPatch, validatePreCreateDraft,
} from './preCreateSettings';
import type { ProviderOption } from '../types';

const sha = 'a'.repeat(64);
const lock = (id: string) => ({
  id, version: '1.0.0', target: 'wasm32-unknown-unknown',
  catalog_sha256: sha, archive_sha256: sha, archive_bytes: 1024,
});
const provider = (over: Partial<ProviderOption> & { provider: string }): ProviderOption => ({
  label: over.provider, version: '1.0.0', family: 'agent', sourceLocks: [lock(over.provider)], preEnrollments: [],
  ...over,
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('preCreateSettings rules', () => {
  it('marks use_system proxy dirty, keeps maxConcurrent=0, gates rpmWaitSeconds on maxRpm>0, and validates ranges', () => {
    const base = defaultPreCreateDraft();
    const withSystemProxy = { ...base, proxy: { mode: 'direct' as const, use_system: true } };
    expect(dirtyPaneFlags(withSystemProxy)[5]).toBe(true);
    expect(draftToConfigPatch(withSystemProxy).proxy).toEqual({ mode: 'direct', use_system: true });

    const withZeroConcurrency = { ...base, maxConcurrent: '0', maxRpm: '0', rpmWaitSeconds: '30' };
    const patch = draftToConfigPatch(withZeroConcurrency);
    expect(patch.maxConcurrent).toBe(0);
    expect(patch.rpmWaitSeconds).toBeUndefined();

    expect(validatePreCreateDraft({ ...base, maxConcurrent: '1000' })?.pane).toBe(2);
    expect(validatePreCreateDraft({ ...base, usageQuery: { timeout_seconds: 5 } })?.pane).toBe(3);
    expect(validatePreCreateDraft({ ...base, proxy: { mode: 'custom', url: 'ftp://bad' } })?.pane).toBe(5);
    expect(validatePreCreateDraft(withZeroConcurrency)).toBeNull();
  });

  it('accepts A2A rpm ranges (100000/300), sends allowRouteSkip:false, and persists an explicit direct proxy', () => {
    const base = defaultPreCreateDraft();
    // 上限放宽到 A2A 口径：0～100000 rpm / 0～300 秒
    expect(validatePreCreateDraft({ ...base, maxRpm: '100000', rpmWaitSeconds: '300' })).toBeNull();
    expect(validatePreCreateDraft({ ...base, maxRpm: '100001' })?.pane).toBe(2);
    expect(validatePreCreateDraft({ ...base, maxRpm: '1000', rpmWaitSeconds: '301' })?.pane).toBe(2);

    // 关闭「失败后换号」时必须显式下发 allowRouteSkip:false（默认 true 不下发）
    expect(draftToConfigPatch({ ...base, allowRouteSkip: false }).allowRouteSkip).toBe(false);
    expect(draftToConfigPatch(base)).not.toHaveProperty('allowRouteSkip');
    expect(dirtyPaneFlags({ ...base, allowRouteSkip: false })[2]).toBe(true);

    // 显式选择「直连」代理也必须持久化，不能被当作「未修改」丢弃
    const directProxy = { ...base, proxy: { mode: 'direct' as const } };
    expect(draftToConfigPatch(directProxy).proxy).toEqual({ mode: 'direct' });
    expect(dirtyPaneFlags(directProxy)[5]).toBe(true);
  });
});

describe('AddAccountDialog Step 1 picker dedup & cross-category search', () => {
  it('deduplicates cc-switch/presets/templates and jumps to matching API template for siliconflow', async () => {
    vi.mocked(api.listCreateProviders).mockResolvedValue([
      provider({ provider: 'codearts', label: 'CodeArts', family: 'agent' }),
    ]);

    render(
      <MemoryRouter>
        <AddAccountDialog
          open
          accounts={[]}
          existingProviders={[{ id: 'ch-1', name: 'My Relay', baseUrl: 'https://relay.test' }]}
          onClose={() => {}}
          onCreated={() => {}}
        />
      </MemoryRouter>,
    );

    await screen.findByRole('button', { name: /CodeArts/ });

    // API template segment has single cc-switch button and no PRESET_PROVIDERS links
    fireEvent.click(screen.getByRole('button', { name: /API 模板：新建供应商/ }));
    expect(screen.getAllByRole('button', { name: '从 cc-switch 导入' })).toHaveLength(1);
    expect(screen.queryByRole('link', { name: /Google Gemini/ })).toBeNull();

    // Existing API segment does not dump API templates
    fireEvent.click(screen.getByRole('button', { name: /已建 API：管理供应商/ }));
    expect(screen.getByRole('button', { name: /My Relay/ })).toBeTruthy();
    expect(screen.queryByRole('list', { name: '预置 API 模板' })).toBeNull();

    // Cross-category search for siliconflow from Web tab switches to API template segment
    fireEvent.click(screen.getByRole('button', { name: /^Web/ }));
    fireEvent.change(screen.getByLabelText('搜索提供商'), { target: { value: 'siliconflow' } });
    fireEvent.click(screen.getByRole('button', { name: '看全部匹配' }));
    expect(screen.getByRole('button', { name: /SiliconFlow/i })).toBeTruthy();
  });
});

describe('builtinFormConfigs & WorkBuddy file detection', () => {
  it('disables unloginable qwenwork-intl web method, accepts .info for workbuddy, and checks accessToken/uid + auth.domain', () => {
    const qwenIntlWeb = methodsOf(builtinConfigOf('qwenwork-intl')!).find(m => m.id === 'web');
    expect(qwenIntlWeb?.disabled).toBe(true);

    const wbFile = methodsOf(builtinConfigOf('workbuddy')!).find(m => m.id === 'file');
    expect(wbFile?.accept).toContain('.info');

    const intlJson = JSON.stringify({
      auth: { accessToken: 'tok-abc', domain: 'workbuddy.ai' },
      account: { uid: 'uid-999' },
    });
    expect(detectWorkbuddyEdition('custom.info', intlJson)).toBe('intl');
    expect(extractWorkbuddyCredentialCheck(JSON.parse(intlJson) as Record<string, unknown>)).toEqual({
      accessToken: 'tok-abc',
      uid: 'uid-999',
    });
    expect(extractWorkbuddyCredentialCheck({ auth: { accessToken: 'tok-only' } })).toEqual({
      accessToken: 'tok-only',
      uid: '',
    });
  });
});
