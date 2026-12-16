/** Upstream model details may link to sales pricing, but cannot write it. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import i18n from 'i18next';
import ModelDrawer from './ModelDrawer';
import { ToastProvider } from './Toast';
import { api } from '../api';
import { i18nReady } from '../i18n';
import type { ManagedModel } from '../types';

const MODEL = {
  provider: 'openai',
  provider_label: 'OpenAI',
  id: 'gpt-4o-mini',
  enabled: true,
  default_enabled: true,
  sources: [{ kind: 'channel', channel_id: 'c1', name: '主渠道' }],
  owned_by: 'openai',
  capabilities: [],
  aliases: [],
  model_ratio: 1,
  price: {
    model_name: 'gpt-4o-mini', input_price: 2.5, output_price: 10, price_type: 'token',
  },
} as unknown as ManagedModel;

beforeEach(async () => {
  await i18nReady;
  localStorage.setItem('i18n_lang', 'zh');
  await i18n.changeLanguage('zh');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function renderDrawer(model = MODEL, publishedRequestIds?: string[]) {
  const onRemoveCustom = vi.fn();
  render(
    <MemoryRouter>
      <ToastProvider>
        <ModelDrawer
          model={model}
          shownModels={[model]}
          initialTab="pricing"
          publishedRequestIds={publishedRequestIds}
          onNavigate={vi.fn()}
          onClose={vi.fn()}
          onChanged={vi.fn()}
          onOpenTest={vi.fn()}
          onRemoveCustom={onRemoveCustom}
        />
      </ToastProvider>
    </MemoryRouter>,
  );
  return { onRemoveCustom, pricingLinks: () => within(document.querySelector('.mmd-sales-links')!) };
}

describe('ModelDrawer — read-only sales links', () => {
  it('links confirmed names with an encoded exact query and never exposes sales writes', () => {
    const save = vi.spyOn(api, 'upsertModelPrice');
    const remove = vi.spyOn(api, 'removeModelPrice');
    const { pricingLinks } = renderDrawer({
      ...MODEL,
      alias_entries: [
        { alias: 'team/name + premium', target: MODEL.id, enabled: true },
        { alias: 'disabled-alias', target: MODEL.id, enabled: false },
        { alias: 'unconfirmed-alias', target: MODEL.id, enabled: true },
        { alias: 'different-target', target: 'some-other-model', enabled: true },
      ],
    }, [MODEL.id, 'team/name + premium', 'disabled-alias', 'different-target']);

    expect(screen.getByRole('link', { name: '查看「gpt-4o-mini」的模型价格' }).getAttribute('href')).toBe('/pricing?model=gpt-4o-mini');
    expect(screen.getByRole('link', { name: '查看「team/name + premium」的模型价格' }).getAttribute('href')).toBe(
      '/pricing?model=team%2Fname+%2B+premium',
    );
    expect(pricingLinks().getByText('disabled-alias').nextElementSibling?.textContent).toBe('已停用');
    expect(pricingLinks().getByText('team/name + premium').nextElementSibling?.textContent).toBe('映射已启用，未核实上架');
    expect(pricingLinks().getByText('unconfirmed-alias').nextElementSibling?.textContent).toBe('映射已启用，未核实上架');
    expect(screen.queryByRole('link', { name: /disabled-alias|different-target/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /保存计价设置|删除定价/ })).toBeNull();
    expect(save).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  it('does not infer a live price link from a legacy alias list or an unbound upstream ID', () => {
    const { pricingLinks } = renderDrawer({ ...MODEL, default_enabled: false, aliases: ['legacy-alias'] }, [MODEL.id, 'legacy-alias']);
    expect(screen.queryByRole('link', { name: /gpt-4o-mini|legacy-alias/ })).toBeNull();
    expect(pricingLinks().getByText('legacy-alias').nextElementSibling?.textContent).toBe('未确认出现在对外清单');
    expect(screen.getByRole('link', { name: '打开模型价格' }).getAttribute('href')).toBe('/pricing');
  });

  it('keeps removal of a manual upstream registration separate and confirmation-gated', () => {
    const { onRemoveCustom } = renderDrawer({ ...MODEL, source: 'manual' });
    fireEvent.click(screen.getByRole('button', { name: /^移除$/ }));
    expect(onRemoveCustom).not.toHaveBeenCalled();
    const removeButtons = screen.getAllByRole('button', { name: /^移除$/ });
    fireEvent.click(removeButtons[removeButtons.length - 1]);
    expect(onRemoveCustom).toHaveBeenCalledTimes(1);
  });
});
