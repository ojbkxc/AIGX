/**
 * AsstComposer —— 判据层接线的可见行为（对齐 A2A `assistant-composer.tsx`）。
 *
 * 钉住五件事，每一条都能区分「接线前 / 接线后」：
 * 1. 有图但模型**明确**不支持读图 → 提示出现，但发送键**仍可用**（只提示不拦）；
 * 2. 模型未声明能力（`undefined`）→ 不提示（「不知道」≠「不支持」）；
 * 3. 当前模型不在可用列表 → 提示出现，胶囊**仍显示已选模型**（不清空）；
 * 4. 推理档位只显示模型声明；没有声明时不会用通用表猜测；
 * 5. 粘贴按类型分流：`.json` 走文本附件、`png` 走图片（旧实现一律当图片）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import AsstComposer, { type AsstComposerProps } from './AsstComposer';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, options?: Record<string, unknown>) => (
    options ? `${key}|${Object.entries(options).map(([k, v]) => `${k}=${String(v)}`).join(',')}` : key
  ) }),
}));

afterEach(cleanup);

function baseProps(patch: Partial<AsstComposerProps> = {}): AsstComposerProps {
  return {
    draft: 'hi',
    onDraftChange: () => undefined,
    images: [],
    files: [],
    onAddImages: () => undefined,
    onAddFiles: () => undefined,
    onRemoveImage: () => undefined,
    onRemoveFile: () => undefined,
    models: ['gpt-4o-mini', 'claude-3-5-sonnet'],
    model: 'gpt-4o-mini',
    modelsLoading: false,
    onRefreshModels: () => undefined,
    onPickModel: () => undefined,
    reasoning: null,
    onPickReasoning: () => undefined,
    mode: 'confirm',
    onModeChange: () => undefined,
    busy: false,
    awaiting: false,
    canSend: true,
    onSend: () => undefined,
    onStop: () => undefined,
    ...patch,
  };
}

describe('AsstComposer — 读图兼容（只提示不拦）', () => {
  it('有图且模型明确不支持 → 提示出现，发送键仍可用', () => {
    render(<AsstComposer {...baseProps({ images: ['data:image/png;base64,AA'], modelSupportsImages: false })} />);
    expect(screen.getByTestId('asst-image-warning')).toBeTruthy();
    const send = screen.getByRole('button', { name: '发送' }) as HTMLButtonElement;
    expect(send.disabled).toBe(false);
  });

  it('模型未声明能力（undefined）→ 不提示', () => {
    render(<AsstComposer {...baseProps({ images: ['data:image/png;base64,AA'] })} />);
    expect(screen.queryByTestId('asst-image-warning')).toBeNull();
  });

  it('模型声明支持 → 不提示', () => {
    render(<AsstComposer {...baseProps({ images: ['data:image/png;base64,AA'], modelSupportsImages: true })} />);
    expect(screen.queryByTestId('asst-image-warning')).toBeNull();
  });

  it('没图时不提示（哪怕模型不支持）', () => {
    render(<AsstComposer {...baseProps({ modelSupportsImages: false })} />);
    expect(screen.queryByTestId('asst-image-warning')).toBeNull();
  });
});

describe('AsstComposer — 模型可用性', () => {
  it('不在可用列表 → 提示出现，但胶囊仍显示已选模型', () => {
    render(<AsstComposer {...baseProps({ model: 'gone-model', modelAvailable: false })} />);
    expect(screen.getByTestId('asst-model-warning')).toBeTruthy();
    expect(screen.getByTitle('gone-model')).toBeTruthy();
  });

  it('列表为空（未知）→ 不提示', () => {
    render(<AsstComposer {...baseProps({ modelAvailable: true })} />);
    expect(screen.queryByTestId('asst-model-warning')).toBeNull();
  });

  it('正在拉清单时不提示（避免闪一下「不可用」）', () => {
    render(<AsstComposer {...baseProps({ modelAvailable: false, modelsLoading: true })} />);
    expect(screen.queryByTestId('asst-model-warning')).toBeNull();
  });
});

describe('AsstComposer — 推理档位候选', () => {
  it('候选按传入表渲染（收窄到本网关值域），不含被剔除的档位', () => {
    render(<AsstComposer {...baseProps({ effortLevels: ['off', 'low', 'high'] })} />);
    fireEvent.click(screen.getByTitle('gpt-4o-mini'));
    fireEvent.click(screen.getByText('推理等级'));
    // 收窄表里的三档都在
    expect(screen.getByText('off')).toBeTruthy();
    expect(screen.getByText('low')).toBeTruthy();
    expect(screen.getByText('high')).toBeTruthy();
    // A2A 八档里本网关不认的档位不该出现
    expect(screen.queryByText('minimal')).toBeNull();
    expect(screen.queryByText('xhigh')).toBeNull();
  });

  it('未声明时只有跟随模型，不把 off 或 max 当通用支持', () => {
    render(<AsstComposer {...baseProps()} />);
    fireEvent.click(screen.getByTitle('gpt-4o-mini'));
    fireEvent.click(screen.getByText('推理等级'));
    expect(screen.getByText('当前模型未声明可切换档位')).toBeTruthy();
    expect(screen.queryByText('off')).toBeNull();
    expect(screen.queryByText('max')).toBeNull();
  });
});

describe('AsstComposer — 粘贴分流', () => {
  const file = (name: string, type: string): File => new File(['x'], name, { type });

  it('粘贴 .json 走文本附件，png 走图片（旧实现一律当图片）', () => {
    const onAddImages = vi.fn();
    const onAddFiles = vi.fn();
    render(<AsstComposer {...baseProps({ onAddImages, onAddFiles })} />);
    const textarea = screen.getByRole('textbox');
    const jsonFile = file('acc.json', '');
    const pngFile = file('shot.png', 'image/png');
    fireEvent.paste(textarea, {
      clipboardData: {
        items: [
          { kind: 'file', getAsFile: () => jsonFile },
          { kind: 'file', getAsFile: () => pngFile },
        ],
      },
    });
    expect(onAddFiles).toHaveBeenCalledTimes(1);
    expect((onAddFiles.mock.calls[0][0] as File[])[0].name).toBe('acc.json');
    expect(onAddImages).toHaveBeenCalledTimes(1);
    expect((onAddImages.mock.calls[0][0] as File[])[0].name).toBe('shot.png');
  });
});

describe('AsstComposer — 可访问名（R-04）', () => {
  it('主输入 textarea 有 aria-label（不只靠 placeholder）', () => {
    render(<AsstComposer {...baseProps()} />);
    expect(screen.getByRole('textbox').getAttribute('aria-label')).toBe('聊天输入框');
  });
});

describe('AsstComposer — 仅从有权使用的模型收藏和搜索', () => {
  it('收藏不会切换，键盘可以浏览搜索结果并明确选中', () => {
    localStorage.clear();
    const onPickModel = vi.fn();
    render(<AsstComposer {...baseProps({ modelMemoryOwner: 'owner-a', onPickModel })} />);
    const trigger = screen.getByTitle('gpt-4o-mini');
    fireEvent.click(trigger);
    fireEvent.click(screen.getByText('模型'));
    const search = screen.getByRole('textbox', { name: '搜索模型…' });
    expect(document.activeElement).toBe(search);
    fireEvent.click(screen.getByRole('button', { name: '收藏模型 {{model}}|model=claude-3-5-sonnet' }));
    expect(onPickModel).not.toHaveBeenCalled();
    expect(screen.getByRole('group', { name: '收藏模型' }).textContent).toContain('claude-3-5-sonnet');
    fireEvent.change(search, { target: { value: 'GPT' } });
    expect(screen.queryByRole('group', { name: '收藏模型' })).toBeNull();
    fireEvent.keyDown(search, { key: 'ArrowDown' });
    const result = screen.getByRole('button', { name: 'gpt-4o-mini' });
    expect(document.activeElement).toBe(result);
    fireEvent.keyDown(result, { key: 'Escape' });
    expect(document.activeElement).toBe(trigger);
    expect(onPickModel).not.toHaveBeenCalled();
  });
  it('切换账号后到达的收藏点击不写原账号记录', () => {
    localStorage.clear();
    render(<AsstComposer {...baseProps({ modelMemoryOwner: 'owner-a', canRememberModels: () => false })} />);
    fireEvent.click(screen.getByTitle('gpt-4o-mini'));
    fireEvent.click(screen.getByText('模型'));
    fireEvent.click(screen.getByRole('button', { name: '收藏模型 {{model}}|model=claude-3-5-sonnet' }));
    expect(localStorage.getItem('aigx.chat.model-memory.v1.owner-a')).toBeNull();
  });

});
