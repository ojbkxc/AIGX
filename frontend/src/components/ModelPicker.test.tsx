import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import ModelPicker from './ModelPicker';

const { listModels } = vi.hoisted(() => ({ listModels: vi.fn() }));
vi.mock('../api', () => ({ api: { listModels } }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

beforeEach(() => listModels.mockReset());
afterEach(cleanup);

function open(channelModels?: string[], lockToChannel = false) {
  const onChange = vi.fn();
  render(<ModelPicker value="" onChange={onChange} channelModels={channelModels} lockToChannel={lockToChannel} />);
  fireEvent.click(screen.getByRole('button', { name: '选择模型' }));
  return onChange;
}

describe('ModelPicker load states', () => {
  it('can retry a failed load and retains the typed filter', async () => {
    listModels.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({
      data: [{ id: 'deepseek-v4.1' }, { id: 'gpt-6.3-astra' }],
    });
    const select = open();
    const search = screen.getByRole<HTMLInputElement>('textbox', { name: '搜索模型…' });
    fireEvent.change(search, { target: { value: 'astra' } });
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.queryByText('无匹配模型')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    const model = await screen.findByRole('button', { name: 'gpt-6.3-astra' });
    expect(search.value).toBe('astra');
    expect(screen.queryByRole('button', { name: 'deepseek-v4.1' })).toBeNull();
    fireEvent.click(model);
    expect(select).toHaveBeenCalledWith('gpt-6.3-astra');
  });

  it('separates a loaded empty list from an unmatched search', async () => {
    listModels.mockResolvedValueOnce({ data: [] });
    open();
    expect(await screen.findByText('暂无可用模型')).toBeTruthy();
    expect(screen.queryByText('无匹配模型')).toBeNull();
    cleanup();

    open(['gpt-6.3-astra'], true);
    expect(screen.queryByText('暂无可用模型')).toBeNull();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'not-found' } });
    expect(screen.getByText('无匹配模型')).toBeTruthy();
    expect(listModels).toHaveBeenCalledTimes(1);
  });

  it('does not fall back to global models for a locked empty channel', () => {
    open([], true);
    expect(screen.getByText('暂无可用模型')).toBeTruthy();
    expect(listModels).not.toHaveBeenCalled();
  });
});
