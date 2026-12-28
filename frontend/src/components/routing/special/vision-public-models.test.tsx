import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const apiMock = vi.hoisted(() => ({
  getVisionCompatibility: vi.fn(),
  saveVisionCompatibility: vi.fn(),
}));
vi.mock('../../../api', () => ({ api: apiMock }));

import VisionCompat, { visionLabel, visionPublicModels } from './VisionCompat';
import type { VisionCompatView } from '../../../types/routing-workspace';

const viewData: VisionCompatView = {
  config: {
    enabled: true,
    rules: [
      {
        enabled: true,
        models: [{ provider: 'openai', model: 'legacy-reader' }],
        mode: 'assist',
        source: 'custom',
        target: { provider: 'openai', model: 'legacy-vision', reasoning: '' },
        reuseResults: true,
        preferCurrentRoute: false,
        fallback: 'stop',
        targets: [],
      },
    ],
  },
  revision: 'v1',
  models: [
    { provider: 'openai', providerLabel: 'OpenAI', model: 'legacy-vision', capabilities: { supportsImages: true } },
    { provider: 'openai', providerLabel: 'OpenAI', model: 'text-only', capabilities: { supportsImages: false } },
  ],
  publicModels: [
    {
      id: 'text-only',
      name: 'Text Only',
      providers: ['openai'],
      capabilities: { supportsImages: false },
      supportsVision: false,
    },
    {
      id: 'vision-public',
      name: 'Vision Public',
      provider: 'openai',
      providerLabel: 'OpenAI',
      providers: ['openai', 'openrouter'],
      capabilities: { supportsImages: true },
      supportsVision: true,
    },
  ],
  maxTargets: 8,
};

describe('VisionCompat v3.7.5 publicModels 绑定', () => {
  beforeEach(() => {
    apiMock.getVisionCompatibility.mockReset();
    apiMock.saveVisionCompatibility.mockReset();
    apiMock.getVisionCompatibility.mockResolvedValue({ success: true, data: viewData });
    apiMock.saveVisionCompatibility.mockImplementation((cfg: unknown) =>
      Promise.resolve({ success: true, data: { ...viewData, config: cfg } }),
    );
  });
  afterEach(() => cleanup());

  it('visionPublicModels 优先用后端 publicModels，缺省时从通道级 models 聚合三态能力', () => {
    expect(visionPublicModels({ publicModels: viewData.publicModels, models: viewData.models })).toHaveLength(2);
    const aggregated = visionPublicModels({
      models: [
        { provider: 'openai', model: 'gpt-4o', capabilities: { supportsImages: true } },
        { provider: 'openrouter', model: 'GPT-4O', capabilities: { supportsImages: false } },
      ],
    });
    expect(aggregated).toHaveLength(1);
    expect(aggregated[0]!.capabilities?.supportsImages).toBe(false);
    expect(aggregated[0]!.supportsVision).toBe(true);
    expect(aggregated[0]!.providers).toEqual(['openai', 'openrouter']);

    expect(visionLabel(viewData, { provider: '', model: 'vision-public' })).toBe('vision-public');
    expect(visionLabel(viewData, { provider: 'openai', model: 'legacy-vision' })).toBe('OpenAI · legacy-vision');
  });

  it('新建规则绑定公开模型 ID（provider 为空）并经保存链持久化', async () => {
    const { container } = render(<VisionCompat active />);
    await waitFor(() => expect(container.textContent).toContain('OpenAI · legacy-vision'));

    fireEvent.click(screen.getByText('添加规则'));
    const listSelect = screen.getByLabelText('选择一个或多个模型') as HTMLSelectElement;
    const pubOpt = Array.from(listSelect.options).find((o) => o.textContent === 'text-only');
    expect(pubOpt).toBeTruthy();
    fireEvent.change(listSelect, { target: { value: pubOpt!.value } });

    // 视觉目标下拉也是对外公开模型 ID，不再拼「提供商 · 模型」
    const targetSelect = screen.getByLabelText('用哪只模型识图') as HTMLSelectElement;
    const targetOpt = Array.from(targetSelect.options).find((o) => o.textContent === 'vision-public');
    expect(targetOpt).toBeTruthy();
    fireEvent.change(targetSelect, { target: { value: targetOpt!.value } });
    // 选 vision-public 后已切换为 custom 指定来源
    expect((screen.getByLabelText('用哪只模型识图') as HTMLSelectElement).value).not.toBe('__shared');

    fireEvent.click(screen.getByRole('button', { name: '保存规则' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(apiMock.saveVisionCompatibility).toHaveBeenCalledTimes(1));
    const saved = apiMock.saveVisionCompatibility.mock.calls[0]![0] as {
      rules: Array<{ models: Array<{ provider: string; model: string }>; source: string; target: { provider: string; model: string } | null }>;
    };
    expect(saved.rules).toHaveLength(2);
    const added = saved.rules.find((r) => r.models.some((m) => m.provider === '' && m.model === 'text-only'));
    expect(added).toBeTruthy();
    expect(added!.source).toBe('custom');
    expect(added!.target).toMatchObject({ provider: '', model: 'vision-public' });
  });

  it('旧版 provider 绑定引用不在 publicModels 中仍保留显示且不被静默改写成公开引用', async () => {
    const { container } = render(<VisionCompat active />);
    await waitFor(() => expect(container.textContent).toContain('OpenAI · legacy-vision'));

    fireEvent.click(container.querySelector('.rt-special-row-btn') as HTMLElement);
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('openai · legacy-reader');
    // 旧引用补进了下拉/标签，目标下拉也能显示 legacy-vision 标签
    const targetSelect = screen.getByLabelText('用哪只模型识图') as HTMLSelectElement;
    expect(Array.from(targetSelect.options).some((o) => o.textContent === 'OpenAI · legacy-vision')).toBe(true);

    // 修改一个真实字段（停用规则）使面板 dirty，再保存整份配置
    fireEvent.click(within(dialog).getByRole('switch'));
    fireEvent.click(screen.getByRole('button', { name: '保存规则' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(apiMock.saveVisionCompatibility).toHaveBeenCalledTimes(1));
    const saved = apiMock.saveVisionCompatibility.mock.calls[0]![0] as {
      rules: Array<{ models: Array<{ provider: string; model: string }>; target: { provider: string; model: string } | null }>;
    };
    expect(saved.rules[0]!.models).toEqual([{ provider: 'openai', model: 'legacy-reader' }]);
    expect(saved.rules[0]!.target).toMatchObject({ provider: 'openai', model: 'legacy-vision' });
  });
});
