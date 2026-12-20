import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import i18n from 'i18next';
import ModelManage from './ModelManage';
import { ToastProvider } from '../components/Toast';
import { api } from '../api';
import { i18nReady } from '../i18n';
import type { ManageView, ManagedModel, ModelTestPayload } from '../types';
import {
  buildFingerprintRecord,
  candidateScoreText,
  displayFingerprintCandidates,
  fingerprintRefreshFailure,
  formatFingerprintTime,
  formatProbabilityPct,
  isFingerprintStaleRecord,
  isPersistableFingerprintVerdict,
} from '../lib/modelFingerprint';
import {
  __resetFingerprintStoreForTest,
  getFingerprintRecord,
  getFingerprintStoreState,
  loadFingerprintRecords,
  persistFingerprintRecord,
  removeFingerprintRecord,
} from '../lib/modelFingerprintStore';

function model(patch: Partial<ManagedModel>): ManagedModel {
  return {
    provider: 'openai_compatible',
    provider_label: 'OpenAI 兼容',
    id: 'model',
    enabled: true,
    default_enabled: true,
    sources: [{ kind: 'channel', channel_id: 'ch-1', name: 'Channel One' }],
    owned_by: 'aigx',
    capabilities: ['chat'],
    model_ratio: 1,
    aliases: [],
    alias_entries: [],
    ...patch,
  } as ManagedModel;
}

function makeModels(extra: ManagedModel[] = []): ManagedModel[] {
  return [
    model({ id: 'alpha-model' }),
    model({
      id: 'gamma-embed',
      capabilities: ['embedding'],
    }),
    ...extra,
  ];
}

function makeView(models: ManagedModel[] = makeModels()): ManageView {
  return {
    providers: [{
      id: 'openai_compatible',
      label: 'OpenAI 兼容',
      total: models.length,
      enabled: models.filter((m) => m.enabled).length,
      account: false,
    }],
    models,
    mappings: [],
    mappingsFlat: {},
    unpriced: models.length,
  } as unknown as ManageView;
}

function renderPage() {
  const client = new QueryClient();
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/model-manage']}>
        <ToastProvider>
          <ModelManage />
        </ToastProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const KEY_ALPHA = 'openai_compatible|alpha-model';
const BANK_READY = {
  ready: true,
  model_count: 120,
  built_at: '2026-12-01',
  models: [
    { id: 'gpt-4o', display_name: 'GPT-4o', family: 'gpt', family_name: 'GPT 系列' },
    { id: 'claude-3', display_name: 'Claude', family: 'claude', family_name: 'Claude' },
  ],
};

const CH_C1 = { id: 'c1', expected_count: 292, lang: 'ZH', prompt: '请列出 292 个随机整数' };
const CH_C2 = { id: 'c2', expected_count: 300, lang: 'EN', prompt: 'List 300 random integers' };

function analysisFixture(patch: Record<string, unknown> = {}) {
  return {
    decision: 'scored',
    verdict: 'match',
    prediction: 'gpt-4o',
    prediction_name: 'GPT-4o',
    family_prediction: 'gpt',
    family_prediction_name: 'GPT 系列',
    reference_model: null,
    probability: 0.934,
    probability_status: 'calibrated',
    can_supplement: false,
    used_outputs: 2,
    total_outputs: 2,
    diagnostics: [
      { index: 0, parsed_numbers: 292, minimum_numbers: 200, accepted: true, round_top_name: 'GPT-4o' },
      { index: 1, parsed_numbers: 300, minimum_numbers: 200, accepted: true, round_top_name: 'GPT-4o' },
    ],
    results: [
      { model: 'gpt-4o', display_name: 'GPT-4o', family: 'gpt', family_name: 'GPT 系列', score: 1.25, probability: 0.934, relative_share: 0.9 },
      { model: 'claude-3', display_name: 'Claude', family: 'claude', family_name: 'Claude', score: 0.2, probability: 0.066, relative_share: 0.1 },
    ],
    evidence: { label: '指纹一致', reason: '与参考库一致', method: 'lmfpd' },
    summary: '与对照 gpt-4o 行为指纹一致（闭集置信度 93.4%）。',
    bank_built_at: '2026-12-01',
    bank_model_count: 120,
    ...patch,
  };
}

function mockBank(ready = true) {
  return vi.spyOn(api, 'getFingerprintStatus').mockResolvedValue({
    status: ready ? BANK_READY : { ready: false, model_count: 0, built_at: null, models: [] },
    sample_probe: 'sample',
  } as never);
}

async function openFingerprintDialog() {
  await screen.findByLabelText('选择 alpha-model');
  fireEvent.click(screen.getByTestId(`fp-open-${KEY_ALPHA}`));
  const dialog = await screen.findByRole('dialog', { name: /行为指纹检测/ });
  return dialog;
}

beforeEach(async () => {
  localStorage.clear();
  localStorage.setItem('i18n_lang', 'zh');
  await i18nReady;
  await i18n.changeLanguage('zh');
  vi.restoreAllMocks();
  __resetFingerprintStoreForTest();
  vi.spyOn(api, 'listManageModels').mockResolvedValue({ success: true, data: makeView() } as never);
  vi.spyOn(api, 'listModelMeta').mockResolvedValue({ success: true, data: {} } as never);
  vi.spyOn(api, 'getFingerprintRecords').mockResolvedValue({ records: [], bank_built_at: null } as never);
});

afterEach(() => {
  cleanup();
  __resetFingerprintStoreForTest();
});

describe('modelFingerprint — 纯函数口径', () => {
  it('keeps top 3 candidates and appends the reference model outside top 3', () => {
    const results = [
      { model: 'a', display_name: 'A', relative_share: 0.4 },
      { model: 'b', display_name: 'B', relative_share: 0.3 },
      { model: 'c', display_name: 'C', relative_share: 0.2 },
      { model: 'ref_model', display_name: 'Ref', relative_share: 0.1 },
    ];
    const shown = displayFingerprintCandidates({ results, reference_model: 'ref-model' });
    expect(shown.map((c) => c.model)).toEqual(['a', 'b', 'c', 'ref_model']);
    const inside = displayFingerprintCandidates({ results, reference_model: 'a' });
    expect(inside.map((c) => c.model)).toEqual(['a', 'b', 'c']);
  });

  it('formats probability, score, time and refuses to build records from error/unscorable verdicts', () => {
    expect(formatProbabilityPct(0.934)).toBe('93%');
    expect(formatProbabilityPct(Number.NaN)).toBe('');
    expect(candidateScoreText({ model: 'x', probability: 0.934 })).toBe('93.4%');
    expect(candidateScoreText({ model: 'x', probability: null, score: -1.2 })).toBe('-1.20');
    expect(candidateScoreText({ model: 'x', probability: null, score: 0.5 })).toBe('+0.50');

    const now = new Date(2026, 11, 21, 12, 0, 0).getTime();
    const sameDay = new Date(2026, 11, 21, 9, 5, 0).getTime();
    const otherDay = new Date(2026, 11, 20, 9, 5, 0).getTime();
    expect(formatFingerprintTime(sameDay, now)).toBe('09:05');
    expect(formatFingerprintTime(otherDay, now)).toBe('12-20 09:05');
    expect(formatFingerprintTime(0, now)).toBe('');

    expect(isPersistableFingerprintVerdict('match')).toBe(true);
    expect(isPersistableFingerprintVerdict('error')).toBe(false);
    expect(buildFingerprintRecord('p', 'm', analysisFixture({ verdict: 'error' }) as never)).toBeNull();

    const rec = buildFingerprintRecord('p', 'm', analysisFixture() as never, { updatedAtMs: 123 });
    expect(rec).toMatchObject({
      provider: 'p',
      model: 'm',
      verdict: 'match',
      top_model: 'GPT-4o',
      probability: 0.934,
      summary: '与对照 gpt-4o 行为指纹一致（闭集置信度 93.4%）。',
      reference_model: null,
      bank_built_at: '2026-12-01',
      updated_at_ms: 123,
    });
    expect(isFingerprintStaleRecord({ bank_built_at: '2026-12-01' }, '2026-12-02')).toBe(true);
    expect(isFingerprintStaleRecord({ bank_built_at: '2026-12-01' }, '2026-12-01')).toBe(false);
  });
});

describe('fingerprintRefreshFailure — 刷新失败原因口径', () => {
  it('reports failures even when an old ready bank is kept, but not for "already latest"', () => {
    expect(fingerprintRefreshFailure({
      updated: false,
      message: '拉取指纹参考库失败：timeout',
      status: { ready: true, error: '拉取指纹参考库失败：timeout' },
    })).toBe('拉取指纹参考库失败：timeout');
    // 旧后端/缺 status.error 时，updated:false 的非「已是最新」文案仍视为失败
    expect(fingerprintRefreshFailure({
      updated: false,
      message: '拉取指纹参考库失败：timeout',
      status: { ready: true },
    })).toBe('拉取指纹参考库失败：timeout');
    expect(fingerprintRefreshFailure({
      updated: false,
      message: '本地指纹库已是最新版本',
      status: { ready: true, error: null },
    })).toBe('');
    expect(fingerprintRefreshFailure({
      updated: true,
      message: '指纹库已就绪（共 120 个基准模型）',
      status: { ready: true, error: null },
    })).toBe('');
    expect(fingerprintRefreshFailure({
      updated: false,
      message: '拉取指纹参考库失败：x',
      status: { ready: false, error: null },
    })).toBe('拉取指纹参考库失败：x');
  });
});

describe('modelFingerprintStore — 读取 / 固化 / 删除', () => {
  it('loads records, persists a record and removes it via the records endpoints', async () => {
    const initial = {
      provider: 'p', model: 'm', verdict: 'drift', top_model: 'Old', probability: 0.5,
      summary: '旧记录', reference_model: null, bank_built_at: '2026-12-01', updated_at_ms: 100,
    };
    const get = vi.spyOn(api, 'getFingerprintRecords').mockResolvedValue({
      records: [initial], bank_built_at: '2026-12-01',
    } as never);
    await loadFingerprintRecords();
    expect(get).toHaveBeenCalledTimes(1);
    expect(getFingerprintRecord('p', 'm')?.verdict).toBe('drift');
    expect(getFingerprintStoreState().bankBuiltAt).toBe('2026-12-01');

    const saved = { ...initial, verdict: 'match' as const, top_model: 'GPT-4o', updated_at_ms: 200 };
    const saveSpy = vi.spyOn(api, 'saveFingerprintRecord').mockResolvedValue({ record: saved } as never);
    const saveRes = await persistFingerprintRecord(saved);
    expect(saveRes.ok).toBe(true);
    expect(saveSpy).toHaveBeenCalledWith(saved, undefined);
    expect(getFingerprintRecord('p', 'm')?.verdict).toBe('match');

    const delSpy = vi.spyOn(api, 'deleteFingerprintRecord').mockResolvedValue({ deleted: true } as never);
    const delRes = await removeFingerprintRecord('p', 'm');
    expect(delRes).toMatchObject({ ok: true, deleted: true });
    expect(delSpy).toHaveBeenCalledWith({ provider: 'p', model: 'm' });
    expect(getFingerprintRecord('p', 'm')).toBeUndefined();
  });

  it('reports deleted:false from the server instead of claiming a deletion', async () => {
    vi.spyOn(api, 'getFingerprintRecords').mockResolvedValue({
      records: [{
        provider: 'p', model: 'm', verdict: 'match', top_model: 'GPT-4o', probability: 0.9,
        summary: '', reference_model: null, bank_built_at: '2026-12-01', updated_at_ms: 1,
      }],
      bank_built_at: '2026-12-01',
    } as never);
    await loadFingerprintRecords();
    vi.spyOn(api, 'deleteFingerprintRecord').mockResolvedValue({ deleted: false } as never);
    const res = await removeFingerprintRecord('p', 'm');
    expect(res).toMatchObject({ ok: true, deleted: false });
    expect(getFingerprintRecord('p', 'm')).toBeUndefined();
  });

  it('exposes load failures honestly and keeps the previous cache on save failure', async () => {
    vi.spyOn(api, 'getFingerprintRecords').mockRejectedValue(new Error('records endpoint 500'));
    await loadFingerprintRecords();
    expect(getFingerprintStoreState().error).toBe('records endpoint 500');
    expect(getFingerprintStoreState().loaded).toBe(false);

    vi.spyOn(api, 'saveFingerprintRecord').mockRejectedValue(new Error('Forbidden'));
    const res = await persistFingerprintRecord({
      provider: 'p', model: 'm', verdict: 'match', top_model: 'X', probability: 0.9, summary: '', updated_at_ms: 1,
    });
    expect(res).toMatchObject({ ok: false, error: 'Forbidden' });
    expect(getFingerprintRecord('p', 'm')).toBeUndefined();
  });
});

describe('ModelManage — 单模型行为指纹检测', () => {
  it('opens from the row action/cell, runs real endpoints, renders verdict/candidates/rounds, saves and deletes the record', async () => {
    mockBank(true);
    const challengeSpy = vi.spyOn(api, 'generateFingerprintChallenges').mockResolvedValue({
      challenges: [CH_C1, CH_C2],
    } as never);
    const testCalls: ModelTestPayload[] = [];
    const testSpy = vi.spyOn(api, 'testModel').mockImplementation((payload) => {
      testCalls.push(payload);
      const reply = payload.prompt === CH_C1.prompt ? '1 2 3' : '4 5 6';
      return Promise.resolve({
        success: true,
        data: { ok: true, reply, ttfb_ms: 45, duration_ms: 1400, total_tokens: 512 },
      }) as never;
    });
    const analyzeSpy = vi.spyOn(api, 'analyzeFingerprint').mockResolvedValue({
      analysis: analysisFixture(),
      status: BANK_READY,
    } as never);
    const saveSpy = vi.spyOn(api, 'saveFingerprintRecord').mockImplementation((payload) => Promise.resolve({
      record: payload,
    }) as never);
    const deleteSpy = vi.spyOn(api, 'deleteFingerprintRecord').mockResolvedValue({ deleted: true } as never);

    renderPage();
    await screen.findByLabelText('选择 alpha-model');
    // 行为指纹列：表头与行内入口均存在
    const heads = [...document.querySelectorAll('.mm-table thead th')].map((th) => th.textContent ?? '');
    expect(heads.join('|')).toContain('行为指纹');
    await waitFor(() => expect(screen.getByTestId(`fp-cell-${KEY_ALPHA}`)).toHaveTextContent('未探测'));
    // 非对话模型显示 — 且操作列按钮禁用
    expect(screen.getByTestId('fp-open-openai_compatible|gamma-embed')).toBeDisabled();

    fireEvent.click(screen.getByTestId(`fp-open-${KEY_ALPHA}`));
    const dialog = await screen.findByRole('dialog', { name: /行为指纹检测/ });
    await waitFor(() => expect(within(dialog).getByTestId('fp-bank-state')).toHaveTextContent('指纹库就绪'));
    expect(within(dialog).getByTestId('fp-bank')).toHaveTextContent('已加载 120 个参考模型指纹');
    expect(within(dialog).getByTestId('fp-run')).toBeEnabled();

    fireEvent.change(within(dialog).getByTestId('fp-rounds'), { target: { value: '2' } });
    fireEvent.click(within(dialog).getByTestId('fp-run'));

    await waitFor(() => expect(within(dialog).getByTestId('fp-verdict')).toHaveTextContent('指纹一致'));
    expect(within(dialog).getByTestId('fp-probability')).toHaveTextContent('93.4%');
    expect(within(dialog).getByTestId('fp-candidates')).toHaveTextContent('GPT-4o');
    expect(within(dialog).getByTestId('fp-candidates')).toHaveTextContent('93.4%');
    expect(within(dialog).getByTestId('fp-candidates')).toHaveTextContent('Claude');
    expect(within(dialog).getByTestId('fp-candidates')).toHaveTextContent('6.6%');
    expect(within(dialog).getByTestId('fp-round-1')).toHaveTextContent('探针 1 · ZH');
    expect(within(dialog).getByTestId('fp-round-1')).toHaveTextContent('提取 292/292 整数');
    expect(within(dialog).getByTestId('fp-round-1')).toHaveTextContent('单轮 Top1：GPT-4o');
    expect(within(dialog).getByTestId('fp-round-1')).toHaveTextContent('1.40 s');
    expect(within(dialog).getByTestId('fp-round-1')).toHaveTextContent('首字 45 ms');
    expect(within(dialog).getByTestId('fp-summary')).toHaveTextContent('行为指纹一致');

    expect(challengeSpy).toHaveBeenCalledWith({ count: 2 }, expect.any(AbortSignal));
    expect(testSpy).toHaveBeenCalledTimes(2);
    expect(testCalls[0]).toMatchObject({
      provider: 'openai_compatible',
      model: 'alpha-model',
      prompt: CH_C1.prompt,
      stream: true,
      protocol: 'chat_completions',
      timeout_secs: 180,
    });
    expect(testCalls[1]).toMatchObject({ prompt: CH_C2.prompt });
    expect(analyzeSpy).toHaveBeenCalledWith(
      {
        outputs: [
          { text: '1 2 3', expected_count: 292 },
          { text: '4 5 6', expected_count: 300 },
        ],
        reference_model: null,
      },
      expect.any(AbortSignal),
    );

    // 固化记录 → 服务端记录 + 行内徽标
    fireEvent.click(within(dialog).getByTestId('fp-save-record'));
    await waitFor(() => expect(saveSpy).toHaveBeenCalledTimes(1));
    const payload = (saveSpy.mock.calls[0] as unknown[])[0] as Record<string, unknown>;
    expect(payload).toMatchObject({
      provider: 'openai_compatible',
      model: 'alpha-model',
      verdict: 'match',
      top_model: 'GPT-4o',
      probability: 0.934,
      reference_model: null,
      bank_built_at: '2026-12-01',
    });
    await waitFor(() => expect(within(dialog).getByTestId('fp-saved-record')).toHaveTextContent('已固化记录'));
    expect(within(dialog).getByTestId('fp-saved-record')).toHaveTextContent('指纹一致');
    expect(within(dialog).getByTestId('fp-saved-time').textContent).not.toBe('');
    fireEvent.click(within(dialog).getByTestId('fp-close'));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /行为指纹检测/ })).toBeNull());
    const cell = screen.getByTestId(`fp-cell-${KEY_ALPHA}`);
    expect(cell).toHaveTextContent('指纹一致');
    expect(cell).toHaveTextContent('93%');

    // 重新打开查看详情 / 删除记录
    fireEvent.click(cell);
    const dialog2 = await screen.findByRole('dialog', { name: /行为指纹检测/ });
    await waitFor(() => expect(within(dialog2).getByTestId('fp-saved-record')).toHaveTextContent('指纹一致'));
    fireEvent.click(within(dialog2).getByTestId('fp-delete-record'));
    await waitFor(() => expect(deleteSpy).toHaveBeenCalledWith({ provider: 'openai_compatible', model: 'alpha-model' }));
    await waitFor(() => expect(within(dialog2).queryByTestId('fp-saved-record')).toBeNull());
    fireEvent.click(within(dialog2).getByTestId('fp-close'));
    await waitFor(() => expect(screen.getByTestId(`fp-cell-${KEY_ALPHA}`)).toHaveTextContent('未探测'));
  });

  it('shows explicit unavailable states (404/503) and never calls probe endpoints', async () => {
    vi.spyOn(api, 'getFingerprintStatus')
      .mockRejectedValueOnce(Object.assign(new Error('not integrated'), { status: 404 }))
      .mockRejectedValueOnce(Object.assign(new Error('disabled'), { status: 503 }));
    const challenges = vi.spyOn(api, 'generateFingerprintChallenges');
    const analyze = vi.spyOn(api, 'analyzeFingerprint');
    const testModel = vi.spyOn(api, 'testModel');

    renderPage();
    let dialog = await openFingerprintDialog();
    await waitFor(() => expect(within(dialog).getByTestId('fp-unavailable')).toHaveTextContent('后端尚未接入指纹检测接口（404）'));
    expect(within(dialog).getByTestId('fp-run')).toBeDisabled();
    expect(challenges).not.toHaveBeenCalled();
    expect(testModel).not.toHaveBeenCalled();
    expect(analyze).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByTestId('fp-close'));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /行为指纹检测/ })).toBeNull());

    dialog = await openFingerprintDialog();
    await waitFor(() => expect(within(dialog).getByTestId('fp-unavailable')).toHaveTextContent('指纹检测服务当前不可用（503）'));
    expect(within(dialog).getByTestId('fp-run')).toBeDisabled();
    expect(challenges).not.toHaveBeenCalled();
    expect(testModel).not.toHaveBeenCalled();
  });

  it('shows honest not-ready state when the reference bank cannot be refreshed', async () => {
    mockBank(false);
    const refresh = vi.spyOn(api, 'refreshFingerprintBank').mockResolvedValue({
      updated: false,
      message: '参考库下载失败：timeout',
      status: { ready: false, model_count: 0, built_at: null, models: [], error: 'timeout' },
    } as never);
    const testModel = vi.spyOn(api, 'testModel');

    renderPage();
    const dialog = await openFingerprintDialog();
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    expect(within(dialog).getByTestId('fp-bank-state')).toHaveTextContent('指纹库未就绪');
    expect(within(dialog).getByTestId('fp-bank-error')).toHaveTextContent('参考库下载失败：timeout');
    expect(within(dialog).getByTestId('fp-not-ready')).toHaveTextContent('指纹参考库尚未就绪');
    expect(within(dialog).getByTestId('fp-run')).toBeDisabled();
    expect(testModel).not.toHaveBeenCalled();
  });

  it('short-circuits on upstream 429, shows the hint, never analyzes, and keeps the existing saved record', async () => {
    mockBank(true);
    vi.spyOn(api, 'getFingerprintRecords').mockResolvedValue({
      records: [{
        provider: 'openai_compatible',
        model: 'alpha-model',
        verdict: 'drift',
        top_model: 'Old-Model',
        probability: 0.5,
        summary: '旧记录仍保留',
        reference_model: null,
        bank_built_at: '2026-12-01',
        updated_at_ms: Date.now() - 60_000,
      }],
      bank_built_at: '2026-12-01',
    } as never);
    vi.spyOn(api, 'generateFingerprintChallenges').mockResolvedValue({
      challenges: [CH_C1, CH_C2],
    } as never);
    const testModel = vi.spyOn(api, 'testModel').mockResolvedValue({
      success: true,
      data: { ok: false, status: 429, error: 'upstream cooldown active' },
    } as never);
    const analyze = vi.spyOn(api, 'analyzeFingerprint');

    renderPage();
    await waitFor(() => expect(screen.getByTestId(`fp-cell-${KEY_ALPHA}`)).toHaveTextContent('存在漂移'));
    const dialog = await openFingerprintDialog();
    await waitFor(() => expect(within(dialog).getByTestId('fp-bank-state')).toHaveTextContent('指纹库就绪'));
    expect(within(dialog).getByTestId('fp-saved-record')).toHaveTextContent('旧记录仍保留');
    fireEvent.click(within(dialog).getByTestId('fp-run'));

    await waitFor(() => expect(within(dialog).getByTestId('fp-run-error')).toHaveTextContent('检测未完成'));
    expect(within(dialog).getByTestId('fp-run-error')).toHaveTextContent('HTTP 429');
    expect(within(dialog).getByTestId('fp-run-error')).toHaveTextContent('upstream cooldown active');
    expect(within(dialog).getByTestId('fp-run-error')).toHaveTextContent('限额冷却');
    expect(testModel).toHaveBeenCalledTimes(1);
    expect(analyze).not.toHaveBeenCalled();
    expect(within(dialog).queryByTestId('fp-result')).toBeNull();
    // 失败不覆盖已有固化记录（也不出现固化按钮）
    expect(within(dialog).queryByTestId('fp-save-record')).toBeNull();
    expect(within(dialog).getByTestId('fp-saved-record')).toHaveTextContent('存在漂移');
    fireEvent.click(within(dialog).getByTestId('fp-close'));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /行为指纹检测/ })).toBeNull());
    expect(screen.getByTestId(`fp-cell-${KEY_ALPHA}`)).toHaveTextContent('存在漂移');
  });

  it('blocks non-chat and sourceless models with clear disabled/blocked states', async () => {
    vi.mocked(api.listManageModels).mockResolvedValue({
      success: true,
      data: makeView(makeModels([model({ id: 'no-source-model', sources: [] })])),
    } as never);
    mockBank(true);

    renderPage();
    await screen.findByLabelText('选择 alpha-model');
    expect(screen.getByTestId('fp-open-openai_compatible|gamma-embed')).toBeDisabled();
    expect(screen.getByTestId('fp-open-openai_compatible|no-source-model')).toBeDisabled();
    const runBtn = screen.getByTestId('fp-open-openai_compatible|no-source-model');
    expect(runBtn.getAttribute('title') ?? '').toContain('承载来源');

    // 无来源模型的指纹单元格仍可打开详情弹窗，但明确 blocked 且不可检测
    fireEvent.click(screen.getByTestId('fp-cell-openai_compatible|no-source-model'));
    const dialog = await screen.findByRole('dialog', { name: /行为指纹检测/ });
    await waitFor(() => expect(within(dialog).getByTestId('fp-bank-state')).toHaveTextContent('指纹库就绪'));
    expect(within(dialog).getByTestId('fp-blocked')).toHaveTextContent('没有可用承载来源');
    expect(within(dialog).getByTestId('fp-run')).toBeDisabled();
  });

  it('reports save permission/API errors without faking a saved record', async () => {
    mockBank(true);
    vi.spyOn(api, 'generateFingerprintChallenges').mockResolvedValue({ challenges: [CH_C1, CH_C2] } as never);
    vi.spyOn(api, 'testModel').mockResolvedValue({
      success: true, data: { ok: true, reply: '1 2 3', duration_ms: 10, ttfb_ms: 5 },
    } as never);
    vi.spyOn(api, 'analyzeFingerprint').mockResolvedValue({
      analysis: analysisFixture(), status: BANK_READY,
    } as never);
    vi.spyOn(api, 'saveFingerprintRecord').mockRejectedValue(
      Object.assign(new Error('Forbidden'), { status: 403 }),
    );

    renderPage();
    const dialog = await openFingerprintDialog();
    await waitFor(() => expect(within(dialog).getByTestId('fp-bank-state')).toHaveTextContent('指纹库就绪'));
    fireEvent.click(within(dialog).getByTestId('fp-run'));
    await waitFor(() => expect(within(dialog).getByTestId('fp-verdict')).toHaveTextContent('指纹一致'));
    fireEvent.click(within(dialog).getByTestId('fp-save-record'));
    await waitFor(() => expect(within(dialog).getByTestId('fp-record-error')).toHaveTextContent('Forbidden'));
    expect(within(dialog).queryByTestId('fp-saved-record')).toBeNull();
  });

  it('supplements one round with a fresh challenge and updates the verdict', async () => {
    mockBank(true);
    const challengeSpy = vi.spyOn(api, 'generateFingerprintChallenges')
      .mockResolvedValueOnce({ challenges: [CH_C1] } as never)
      .mockResolvedValueOnce({ challenges: [{ id: 'c3', expected_count: 310, lang: 'FR', prompt: 'List 310' }] } as never);
    vi.spyOn(api, 'testModel').mockResolvedValue({
      success: true, data: { ok: true, reply: '1 2 3', duration_ms: 20, ttfb_ms: 10 },
    } as never);
    const analyzeSpy = vi.spyOn(api, 'analyzeFingerprint')
      .mockResolvedValueOnce({
        analysis: analysisFixture({
          verdict: 'blind', probability: null, can_supplement: true, used_outputs: 1, total_outputs: 1,
          diagnostics: [{ index: 0, parsed_numbers: 292, minimum_numbers: 200, accepted: true, round_top_name: 'GPT-4o' }],
          summary: '盲测暂排首位为 GPT-4o',
        }),
        status: BANK_READY,
      } as never)
      .mockResolvedValueOnce({
        analysis: analysisFixture({
          verdict: 'blind', probability: 0.88, can_supplement: false, used_outputs: 2, total_outputs: 2,
          summary: '补测后盲测置信度 88.0%',
        }),
        status: BANK_READY,
      } as never);

    renderPage();
    const dialog = await openFingerprintDialog();
    await waitFor(() => expect(within(dialog).getByTestId('fp-bank-state')).toHaveTextContent('指纹库就绪'));
    fireEvent.change(within(dialog).getByTestId('fp-rounds'), { target: { value: '1' } });
    fireEvent.click(within(dialog).getByTestId('fp-run'));
    await waitFor(() => expect(within(dialog).getByTestId('fp-verdict')).toHaveTextContent('盲测完成'));
    expect(within(dialog).getByTestId('fp-supplement')).toBeVisible();

    fireEvent.click(within(dialog).getByTestId('fp-supplement'));
    await waitFor(() => expect(within(dialog).getByTestId('fp-summary')).toHaveTextContent('补测后盲测置信度 88.0%'));
    expect(challengeSpy).toHaveBeenNthCalledWith(2, { count: 1, used_lengths: [292] }, expect.any(AbortSignal));
    expect(analyzeSpy).toHaveBeenCalledTimes(2);
    expect(within(dialog).getByTestId('fp-round-2')).toHaveTextContent('探针 2 · FR');
    expect(within(dialog).getByTestId('fp-probability')).toHaveTextContent('88.0%');
    expect(within(dialog).queryByTestId('fp-supplement')).toBeNull();
  });

  it('shows delete errors even when no analysis was run in this dialog session', async () => {
    mockBank(true);
    vi.spyOn(api, 'getFingerprintRecords').mockResolvedValue({
      records: [{
        provider: 'openai_compatible',
        model: 'alpha-model',
        verdict: 'drift',
        top_model: 'Old-Model',
        probability: 0.5,
        summary: '旧记录仍在',
        reference_model: null,
        bank_built_at: '2026-12-01',
        updated_at_ms: Date.now() - 60_000,
      }],
      bank_built_at: '2026-12-01',
    } as never);
    vi.spyOn(api, 'deleteFingerprintRecord').mockRejectedValue(
      Object.assign(new Error('Forbidden'), { status: 403 }),
    );

    renderPage();
    await waitFor(() => expect(screen.getByTestId(`fp-cell-${KEY_ALPHA}`)).toHaveTextContent('存在漂移'));
    const dialog = await openFingerprintDialog();
    await waitFor(() => expect(within(dialog).getByTestId('fp-bank-state')).toHaveTextContent('指纹库就绪'));
    // 本会话尚未运行检测（无 analysis / fp-result），删除失败仍必须可见
    expect(within(dialog).queryByTestId('fp-result')).toBeNull();
    expect(within(dialog).getByTestId('fp-saved-record')).toHaveTextContent('旧记录仍在');

    fireEvent.click(within(dialog).getByTestId('fp-delete-record'));
    await waitFor(() => expect(within(dialog).getByTestId('fp-record-error')).toHaveTextContent('Forbidden'));
    expect(within(dialog).getByTestId('fp-record-error')).toHaveAttribute('role', 'alert');
    // 失败不删本地记录，且同时给出 toast
    expect(within(dialog).getByTestId('fp-saved-record')).toHaveTextContent('旧记录仍在');
    expect(within(screen.getByRole('region', { name: '通知' })).getByText('Forbidden')).toBeInTheDocument();
  });

  it('reports a not-found message instead of "deleted" when the server returns deleted:false', async () => {
    mockBank(true);
    vi.spyOn(api, 'getFingerprintRecords').mockResolvedValue({
      records: [{
        provider: 'openai_compatible',
        model: 'alpha-model',
        verdict: 'drift',
        top_model: 'Old-Model',
        probability: 0.5,
        summary: '旧记录仍在',
        reference_model: null,
        bank_built_at: '2026-12-01',
        updated_at_ms: Date.now() - 60_000,
      }],
      bank_built_at: '2026-12-01',
    } as never);
    const del = vi.spyOn(api, 'deleteFingerprintRecord').mockResolvedValue({ deleted: false } as never);

    renderPage();
    await waitFor(() => expect(screen.getByTestId(`fp-cell-${KEY_ALPHA}`)).toHaveTextContent('存在漂移'));
    const dialog = await openFingerprintDialog();
    await waitFor(() => expect(within(dialog).getByTestId('fp-saved-record')).toHaveTextContent('旧记录仍在'));
    fireEvent.click(within(dialog).getByTestId('fp-delete-record'));
    await waitFor(() => expect(del).toHaveBeenCalledWith({ provider: 'openai_compatible', model: 'alpha-model' }));
    await waitFor(() => expect(screen.getByText('指纹记录不存在或已被删除（未找到）')).toBeInTheDocument());
    expect(screen.queryByText('已删除固化指纹记录')).toBeNull();
    await waitFor(() => expect(within(dialog).queryByTestId('fp-saved-record')).toBeNull());
    expect(within(dialog).queryByTestId('fp-record-error')).toBeNull();
  });

  it('shows the refresh failure reason while an old ready bank is kept, and stays quiet for already-latest', async () => {
    mockBank(true);
    const refresh = vi.spyOn(api, 'refreshFingerprintBank')
      .mockResolvedValueOnce({
        updated: false,
        message: '拉取指纹参考库失败：timeout',
        status: { ...BANK_READY, error: '拉取指纹参考库失败：timeout' },
      } as never)
      .mockResolvedValueOnce({
        updated: false,
        message: '本地指纹库已是最新版本',
        status: { ...BANK_READY, error: null },
      } as never);

    renderPage();
    const dialog = await openFingerprintDialog();
    await waitFor(() => expect(within(dialog).getByTestId('fp-bank-state')).toHaveTextContent('指纹库就绪'));
    fireEvent.click(within(dialog).getByRole('button', { name: '刷新指纹库' }));

    await waitFor(() => expect(within(dialog).getByTestId('fp-bank-error')).toHaveTextContent('拉取指纹参考库失败：timeout'));
    // 旧库仍可用：徽标仍「指纹库就绪」、可运行，但失败原因如实显示
    expect(within(dialog).getByTestId('fp-bank-state')).toHaveTextContent('指纹库就绪');
    expect(within(dialog).getByTestId('fp-run')).toBeEnabled();

    await waitFor(() => expect(within(dialog).getByRole('button', { name: '刷新指纹库' })).toBeEnabled());
    fireEvent.click(within(dialog).getByRole('button', { name: '刷新指纹库' }));
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(within(dialog).queryByTestId('fp-bank-error')).toBeNull());
  });
});
