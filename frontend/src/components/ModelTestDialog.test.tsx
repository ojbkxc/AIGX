import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import i18n from 'i18next';
import ModelTestDialog, { type ModelTestTarget } from './ModelTestDialog';
import { ToastProvider } from './Toast';
import { api } from '../api';
import { resetModelTestTasks } from '../lib/modelTestTasks';
import { i18nReady } from '../i18n';
import type { ManagedModel } from '../types';

const model = {
  provider: 'openai',
  provider_label: 'OpenAI',
  id: 'gpt-test',
  enabled: true,
  default_enabled: true,
  sources: [{ kind: 'channel', channel_id: 'ch-1', name: 'Channel One' }],
  owned_by: 'openai',
  capabilities: [],
  aliases: [],
  alias_entries: [],
  model_ratio: 1,
  price: null,
} as unknown as ManagedModel;

const target: ModelTestTarget = {
  provider: 'openai',
  providerLabel: 'OpenAI',
  model,
};

beforeEach(async () => {
  resetModelTestTasks();
  localStorage.clear();
  localStorage.setItem('i18n_lang', 'zh');
  await i18nReady;
  await i18n.changeLanguage('zh');
  vi.restoreAllMocks();
  vi.spyOn(api, 'testModel').mockResolvedValue({
    success: true,
    data: { ok: true, reply: 'ok' },
  } as never);
});

afterEach(() => {
  cleanup();
  resetModelTestTasks();
});

function exitSelect(): HTMLSelectElement {
  const select = screen.getByText('测试出口').parentElement?.querySelector('select');
  expect(select).toBeTruthy();
  return select as HTMLSelectElement;
}

describe('ModelTestDialog — request options', () => {
  it('does not offer the retired pool round-robin option', () => {
    render(
      <ToastProvider>
        <ModelTestDialog target={target} onClose={() => {}} />
      </ToastProvider>,
    );
    const select = exitSelect();
    expect(Array.from(select.options).map((option) => option.value)).toEqual(['', 'direct', 'custom']);
    expect(Array.from(select.options).map((option) => option.textContent)).not.toContain('代理池轮询');
  });

  it('sends a specific pool:<id> node through the custom exit instead of the retired pool value', async () => {
    render(
      <ToastProvider>
        <ModelTestDialog target={target} onClose={() => {}} />
      </ToastProvider>,
    );
    fireEvent.change(exitSelect(), { target: { value: 'custom' } });
    const nodeInput = screen.getByPlaceholderText(/pool:<id>/);
    fireEvent.change(nodeInput, { target: { value: 'pool:entry-1' } });
    fireEvent.click(screen.getByRole('button', { name: '开始测试' }));

    await waitFor(() => expect(api.testModel).toHaveBeenCalledTimes(1));
    expect(vi.mocked(api.testModel).mock.calls[0][0]).toMatchObject({
      provider: 'openai',
      model: 'gpt-test',
      channel_id: 'ch-1',
      protocol: 'chat_completions',
      proxy: 'pool:entry-1',
    });
  });
});
