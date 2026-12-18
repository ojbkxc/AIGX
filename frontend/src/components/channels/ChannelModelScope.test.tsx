import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChannelItem } from '../../types';
import ChannelModelScope, { modelScopeDelta } from './ChannelModelScope';

const mocks = vi.hoisted(() => ({ patchChannel: vi.fn(), listChannels: vi.fn(), fetchChannelModels: vi.fn() }));
vi.mock('../../api', () => ({ api: mocks }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (term: string) => term }) }));
afterEach(() => { cleanup(); vi.resetAllMocks(); });
const channel = {
  id: 'deepseek-fixture', name: 'DeepSeek 专线', status: 'enabled',
  can_edit_model_scope: true, saved_manual_models: [],
  models: Array.from({ length: 7 }, (_, i) => `m-${i}`),
  discovered_models: Array.from({ length: 53 }, (_, i) => `m-${i}`),
};

describe('channel model scope', () => {
  it('previews the difference without writing, then switches seven entries in one request', async () => {
    const onSaved = vi.fn();
    const reply = { ...channel, models: [], saved_manual_models: channel.models };
    mocks.patchChannel.mockResolvedValue({ success: true, data: reply });
    render(<ChannelModelScope channel={channel} onClose={vi.fn()} onSaved={onSaved} />);
    fireEvent.click(screen.getByRole('radio', { name: /自动发现/ }));
    const preview = screen.getByRole('region', { name: '影响预览' });
    expect(within(preview).getByText('46')).toBeTruthy();
    expect(within(preview).getByText('0')).toBeTruthy();
    expect(mocks.patchChannel).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '保存模型范围' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith(reply));
    expect(mocks.patchChannel).toHaveBeenCalledTimes(1);
    expect(mocks.patchChannel).toHaveBeenCalledWith(channel.id, { set_model_scope: {
      mode: 'automatic', models: [], expected_models: channel.models,
      expected_discovered: channel.discovered_models, expected_backup: [], expected_status: 'enabled',
    } });
  });

  it('recovers the prior manual list as an editable draft, but does not write until save', async () => {
    const old = { ...channel, models: [], saved_manual_models: ['m-0', 'm-1'] };
    mocks.patchChannel.mockResolvedValue({ success: true, data: { ...old, models: ['m-1'], saved_manual_models: ['m-1'] } });
    render(<ChannelModelScope channel={old} onClose={vi.fn()} onSaved={vi.fn()} />);
    fireEvent.click(screen.getByRole('radio', { name: /手动名单/ }));
    expect((screen.getByRole('checkbox', { name: 'm-0', exact: true }) as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByRole('checkbox', { name: 'm-0', exact: true }));
    expect(mocks.patchChannel).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '保存模型范围' }));
    await waitFor(() => expect(mocks.patchChannel).toHaveBeenCalledWith(old.id,
      expect.objectContaining({ set_model_scope: expect.objectContaining({ mode: 'manual', models: ['m-1'] }) })));
  });

  it('fails closed on a stale preview and requeries without overwriting', async () => {
    mocks.patchChannel.mockRejectedValue(Object.assign(new Error('changed'), { status: 409 }));
    const changed = { ...channel, models: ['m-0', 'm-5'] } satisfies ChannelItem;
    mocks.listChannels.mockResolvedValue({ success: true, data: [changed] });
    render(<ChannelModelScope channel={channel} onClose={vi.fn()} onSaved={vi.fn()} />);
    fireEvent.click(screen.getByRole('radio', { name: /自动发现/ }));
    const save = screen.getByRole('button', { name: '保存模型范围' }) as HTMLButtonElement;
    fireEvent.click(save);
    await screen.findByText('渠道配置已变化，请重新载入并核对，未覆盖他人更改。');
    expect(save.disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '重新载入配置' }));
    await screen.findByText('已载入最新配置，原草稿未保存。');
    expect(mocks.patchChannel).toHaveBeenCalledTimes(1);
  });

  it('does not interpret new casing as a new candidate', () => {
    expect(modelScopeDelta(['GPT-A', 'm-1'], ['gpt-a', 'm-2'])).toEqual({ added: ['m-2'], removed: ['m-1'] });
  });
});
