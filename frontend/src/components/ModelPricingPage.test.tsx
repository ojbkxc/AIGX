import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import i18n from 'i18next';
import ModelPricingPage from './ModelPricingPage';
import { i18nReady } from '../i18n';

/**
 * ModelPricingPage 的单测 —— 守卫「用户价格页不许说谎」这条判据。
 *
 * 2026-12 重标定后后端已是 CNY / 百万 token，本页直接展示原值（不 ×1000）：
 * 1. 展示口径：后端给 0.3（元/百万）就显示 0.3，不被二次放大成 300。
 * 2. 未定价不许显示成 0 元，必须标「未定价（不可用）」。
 * 3. 官方价没填时显示「未登记」、不算折扣；填了才按 0.3/3.0 = 1 折显示。
 *
 * 接口按两跳真实回落路径打桩：`/api/user/models` 命中时用它，否则回落
 * `/api/models/available`（后者是已上线端点，字段名是 price_input/price_output）。
 */
const fetchMock = vi.fn();

function jsonResponse(body: unknown): Response {
  return {
    ok: true,
    status: 200,
    headers: { get: () => 'application/json' },
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

beforeEach(async () => {
  // 等 i18n 初始化收敛再切语言，避免与模块顶层异步 init 的 changeLanguage 竞态
  // （jsdom navigator=en-US，抢跑会被 initialLang 覆盖，偶发渲染成英文）。
  await i18nReady;
  localStorage.clear();
  localStorage.setItem('i18n_lang', 'zh');
  await i18n.changeLanguage('zh');
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('ModelPricingPage — CNY/百万 口径（原值直出）', () => {
  it('后端 0.3（元/百万）直接显示 0.3，不二次放大成 300', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).includes('/api/user/models')) {
        return jsonResponse({
          success: true,
          data: [{ model: 'deepseek-v4.1-flash', input_price: 0.3, output_price: 0.6, cache_price: 0.0025 }],
        });
      }
      throw new Error('unexpected');
    });

    render(<ModelPricingPage />);
    await waitFor(() => expect(screen.getByText('0.3')).toBeTruthy());
    expect(screen.getByText('0.6')).toBeTruthy();
    // 缓存读原值展示，无浮点尾巴
    expect(screen.getByText('0.0025')).toBeTruthy();
    // 绝不出现 ×1000 后的 300
    expect(screen.queryByText('300')).toBeNull();
  });

  it('官方价 1.0 对 0.1 → 显示「1 折」；官方价显示为 1（不二次换算）', async () => {
    // 种子表有 deepseek-v4.1-flash 官网空闲档官方价 1.0/4.0/0.02
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).includes('/api/user/models')) {
        return jsonResponse({
          success: true,
          data: [{ model: 'deepseek-v4.1-flash', input_price: 0.1, output_price: 0.4 }],
        });
      }
      throw new Error('unexpected');
    });

    render(<ModelPricingPage />);
    await waitFor(() => expect(screen.getByText('1 折')).toBeTruthy());
    expect(screen.getByText('1')).toBeTruthy();
  });

  it('未定价模型标「未定价（不可用）」，不显示成 0 元', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).includes('/api/user/models')) {
        return jsonResponse({
          success: true,
          data: [
            { model: 'priced-model', input_price: 0.3, output_price: 0.6 },
            { model: 'unpriced-model', input_price: 0, output_price: 0 },
          ],
        });
      }
      throw new Error('unexpected');
    });

    render(<ModelPricingPage />);
    await waitFor(() => expect(screen.getByText('unpriced-model')).toBeTruthy());
    // 未定价两处（模型名旁徽标 + 输入价格格）
    expect(screen.getAllByText('未定价（不可用）').length).toBeGreaterThanOrEqual(1);
  });

  it('/api/user/models 不可用时回落 /api/models/available（已上线端点，原值直出）', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).includes('/api/user/models')) {
        throw new Error('404');
      }
      if (String(url).includes('/api/models/available')) {
        return jsonResponse({
          success: true,
          data: [{ id: 'glm-4.7-flash', price_input: 1, price_output: 2, price_type: 'token' }],
        });
      }
      throw new Error('unexpected');
    });

    render(<ModelPricingPage />);
    await waitFor(() => expect(screen.getByText('glm-4.7-flash')).toBeTruthy());
    // 1 / 2 元 / 百万（原值直出）
    expect(screen.getByText('1')).toBeTruthy();
    expect(screen.getByText('2')).toBeTruthy();
  });

  it('搜索按模型名过滤', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).includes('/api/user/models')) {
        return jsonResponse({
          success: true,
          data: [
            { model: 'alpha-model', input_price: 0.3, output_price: 0.6 },
            { model: 'beta-model', input_price: 0.5, output_price: 1 },
          ],
        });
      }
      throw new Error('unexpected');
    });

    render(<ModelPricingPage />);
    await waitFor(() => expect(screen.getByText('alpha-model')).toBeTruthy());
    const search = screen.getByLabelText('搜索模型名');
    fireEvent.change(search, { target: { value: 'beta' } });
    await waitFor(() => expect(screen.queryByText('alpha-model')).toBeNull());
    expect(screen.getByText('beta-model')).toBeTruthy();
  });
});