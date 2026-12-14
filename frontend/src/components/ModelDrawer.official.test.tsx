/**
 * ModelDrawer「计价与来源」保存 —— 官方基准价回传守卫（must-fix：官方价被 UI 保存静默清空）。
 *
 * 后端 `POST /api/models/price` 是整条 upsert：请求体不带 `official_*` 时后端会把
 * 管理员登记的官方价写成 null，价格页的「官方价 1 折」徽标随之消失。本用例钉住
 * 抽屉保存必须从行数据原样回传三个官方价字段。
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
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
    model_name: 'gpt-4o-mini',
    input_price: 2.5,
    output_price: 10,
    cache_price: 1.25,
    price_type: 'token',
    count_price: 0.4,
    official_input_price: 25,
    official_output_price: 100,
    official_cache_price: 12.5,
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

function renderDrawer(): void {
  render(
    <ToastProvider>
      <ModelDrawer
        model={MODEL}
        shownModels={[MODEL]}
        initialTab="pricing"
        onNavigate={vi.fn()}
        onClose={vi.fn()}
        onChanged={vi.fn()}
        onOpenTest={vi.fn()}
        onRemoveCustom={vi.fn()}
      />
    </ToastProvider>,
  );
}

describe('ModelDrawer — 计价保存回传官方价', () => {
  it('保存计价设置：请求体保留 official_input/output/cache_price', async () => {
    const spy = vi
      .spyOn(api, 'upsertModelPrice')
      .mockResolvedValue({ success: true, data: {} } as never);

    renderDrawer();
    fireEvent.click(screen.getByRole('button', { name: '保存计价设置' }));

    await waitFor(() => expect(spy).toHaveBeenCalledTimes(1));
    expect(spy.mock.calls[0][0]).toMatchObject({
      model: 'gpt-4o-mini',
      official_input_price: 25,
      official_output_price: 100,
      official_cache_price: 12.5,
    });
  });

  it('无官方价的行：显式传 null（语义明确，不依赖后端缺省）', async () => {
    const noOfficial = {
      ...MODEL,
      price: { model_name: 'gpt-4o-mini', input_price: 2.5, output_price: 10, price_type: 'token' },
    } as unknown as ManagedModel;
    const spy = vi
      .spyOn(api, 'upsertModelPrice')
      .mockResolvedValue({ success: true, data: {} } as never);

    render(
      <ToastProvider>
        <ModelDrawer
          model={noOfficial}
          shownModels={[noOfficial]}
          initialTab="pricing"
          onNavigate={vi.fn()}
          onClose={vi.fn()}
          onChanged={vi.fn()}
          onOpenTest={vi.fn()}
          onRemoveCustom={vi.fn()}
        />
      </ToastProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: '保存计价设置' }));

    await waitFor(() => expect(spy).toHaveBeenCalledTimes(1));
    const body = spy.mock.calls[0][0];
    expect(body.official_input_price).toBeNull();
    expect(body.official_output_price).toBeNull();
    expect(body.official_cache_price).toBeNull();
  });

  it('官方价输入框预填当前值；修改 / 清空后随保存提交（PP-04）', async () => {
    const spy = vi
      .spyOn(api, 'upsertModelPrice')
      .mockResolvedValue({ success: true, data: {} } as never);

    renderDrawer();
    const officialInput = screen.getByLabelText(
      '官方输入价（元 / 百万 Token，可空）',
    ) as HTMLInputElement;
    expect(officialInput.value).toBe('25');
    expect(
      (screen.getByLabelText('官方输出价（元 / 百万 Token，可空）') as HTMLInputElement).value,
    ).toBe('100');
    expect(
      (screen.getByLabelText('官方缓存价（元 / 百万 Token，可空）') as HTMLInputElement).value,
    ).toBe('12.5');

    fireEvent.change(officialInput, { target: { value: '30' } });
    // 清空输出价 = 显式清除登记（null）
    fireEvent.change(screen.getByLabelText('官方输出价（元 / 百万 Token，可空）'), {
      target: { value: '' },
    });
    fireEvent.click(screen.getByRole('button', { name: '保存计价设置' }));

    await waitFor(() => expect(spy).toHaveBeenCalledTimes(1));
    expect(spy.mock.calls[0][0]).toMatchObject({
      model: 'gpt-4o-mini',
      official_input_price: 30,
      official_output_price: null,
      official_cache_price: 12.5,
    });
  });

  it('switches to per-call pricing without multiplying the entered amount or losing hidden metadata', async () => {
    const spy = vi.spyOn(api, 'upsertModelPrice').mockResolvedValue({ success: true, data: {} } as never);
    renderDrawer();
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'count' } });
    const [priceInput] = screen.getAllByRole('spinbutton');
    fireEvent.change(priceInput, { target: { value: '0.0123' } });
    fireEvent.click(screen.getByRole('button', { name: '保存计价设置' }));

    await waitFor(() => expect(spy).toHaveBeenCalledTimes(1));
    expect(spy.mock.calls[0][0]).toEqual({
      model: 'gpt-4o-mini',
      price_type: 'count',
      input_price: 0.0123,
      output_price: 0,
      cache_price: null,
      count_price: 0.4,
      model_ratio: undefined,
      official_input_price: 25,
      official_output_price: 100,
      official_cache_price: 12.5,
    });
  });

  it('官方价非法（负数）：拦截提交并提示', async () => {
    const spy = vi
      .spyOn(api, 'upsertModelPrice')
      .mockResolvedValue({ success: true, data: {} } as never);

    renderDrawer();
    fireEvent.change(screen.getByLabelText('官方输入价（元 / 百万 Token，可空）'), {
      target: { value: '-1' },
    });
    fireEvent.click(screen.getByRole('button', { name: '保存计价设置' }));

    await waitFor(() =>
      expect(screen.getByText('官方价必须是非负数字（留空表示未登记）')).toBeTruthy(),
    );
    expect(spy).not.toHaveBeenCalled();
  });
});
