/**
 * 模型管理长名布局回归（2026-12-04 审计）：
 * 1. 目录表「上游模型」列是 14.5% 固定宽 + ellipsis，原 title 只有交互提示，
 *    超长模型名被截断后**没有任何地方能看到全名** —— title 首行必须是完整 ID；
 * 2. 覆盖管理弹窗的模型键（.mm-mid）同样被 ellipsis 截断，必须有全名 title。
 *
 * 用真实页面渲染（fetch 层按 api 打桩）而不是只断言样式字符串：
 * 表格结构与关键列（模型 / 映射 / 操作）必须仍在。
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { StrictMode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import i18n from 'i18next';
import ModelManage from './ModelManage';
import { ToastProvider } from '../components/Toast';
import { api } from '../api';
import { i18nReady } from '../i18n';
import type { ManageView } from '../types';

const LONG_ID = 'sn-sensenova-6-8-flash-lite-very-long-name';

const MODEL = {
  provider: 'openai',
  provider_label: 'OpenAI',
  id: LONG_ID,
  enabled: true,
  default_enabled: true,
  sources: [],
  owned_by: 'sensenova',
  capabilities: [],
  aliases: [],
  alias_entries: [],
  model_ratio: 1,
  price: null,
};

const VIEW = {
  providers: [{ id: 'openai', label: 'OpenAI', total: 1, enabled: 1, account: false }],
  models: [MODEL],
  mappings: [],
  mappingsFlat: {},
  unpriced: 1,
} as unknown as ManageView;

beforeEach(async () => {
  localStorage.clear();
  localStorage.setItem('i18n_lang', 'zh');
  await i18nReady;
  await i18n.changeLanguage('zh');
  vi.restoreAllMocks();
  vi.spyOn(api, 'listManageModels').mockResolvedValue({ success: true, data: VIEW } as never);
  vi.spyOn(api, 'listModelMeta').mockResolvedValue({
    success: true,
    data: { [LONG_ID]: { owned_by: 'sensenova', context_length: 128000, capabilities: [] } },
  } as never);
});

afterEach(() => cleanup());

function renderPage(): ReturnType<typeof render> {
  return render(
    <MemoryRouter>
      <ToastProvider>
        <ModelManage />
      </ToastProvider>
    </MemoryRouter>,
  );
}

describe('ModelManage — 长模型名布局', () => {
  it('目录表：模型名单元格 title 首行是完整 ID，关键列仍在', async () => {
    const { container } = renderPage();
    await waitFor(() => expect(container.textContent).toContain(LONG_ID));

    const cell = container.querySelector('.mm-table .mm-c-model .mm-mid') as HTMLElement | null;
    expect(cell).toBeTruthy();
    expect(cell?.textContent).toBe(LONG_ID);
    // 截断只发生在视觉层：title 首行必须是全名（其后才是「点击打开详情」提示）
    expect((cell?.getAttribute('title') ?? '').split('\n')[0]).toBe(LONG_ID);

    // 关键列存在：上游模型 / 模型映射 / 操作（不得为修标题牺牲列或交互入口）
    const heads = [...container.querySelectorAll('.mm-table thead th')].map((th) => th.textContent ?? '');
    expect(heads.join('|')).toContain('上游模型');
    expect(heads.join('|')).toContain('模型映射');
    expect(heads.join('|')).toContain('操作');
  });

  it('keeps free, unpriced, count and token prices distinct in the catalog', async () => {
    const token = { model_name: 'token-row', input_price: 0.001, output_price: 1000, price_type: 'token' };
    vi.mocked(api.listManageModels).mockResolvedValue({
      success: true,
      data: {
        ...VIEW,
        models: [
          { ...MODEL, id: 'no-price-fixture', price: null },
          { ...MODEL, id: 'free-fixture', price: { ...token, input_price: 0, output_price: 0 } },
          { ...MODEL, id: 'call-fixture', price: { ...token, price_type: 'count', input_price: 0.25 } },
          { ...MODEL, id: 'token-fixture', price: token },
        ],
      } as ManageView,
    } as never);
    const { container } = renderPage();
    const priceCell = (id: string) => Array.from(container.querySelectorAll('.mm-table tbody tr'))
      .find((row) => row.querySelector('.mm-mid')?.textContent === id)
      ?.querySelector('.mm-c-price');
    await waitFor(() => expect(priceCell('token-fixture')).toBeTruthy());
    expect(priceCell('no-price-fixture')?.textContent).toBe('未定价');
    expect(priceCell('free-fixture')?.textContent).toBe('免费');
    expect(priceCell('call-fixture')?.textContent).toBe('¥0.25/次');
    expect(priceCell('token-fixture')?.textContent).toBe('¥0.001/¥1000.00');
    expect(priceCell('token-fixture')?.getAttribute('title')).toContain('0.001 / 1000');
    expect(priceCell('call-fixture')?.getAttribute('title')).not.toContain('0.25 / 1000');
  });

  it('较晚完成的旧目录响应不会覆盖当前目录', async () => {
    let finishOld!: (value: Awaited<ReturnType<typeof api.listManageModels>>) => void;
    vi.mocked(api.listManageModels).mockImplementationOnce(() => new Promise((resolve) => { finishOld = resolve; }));
    const { container } = render(<StrictMode><MemoryRouter><ToastProvider><ModelManage /></ToastProvider></MemoryRouter></StrictMode>);
    const catalogId = () => container.querySelector('.mm-table .mm-c-model .mm-mid')?.textContent;
    await waitFor(() => expect(catalogId()).toBe(LONG_ID));
    await act(async () => finishOld({
      success: true, data: { ...VIEW, models: [{ ...MODEL, id: 'older-snapshot' }] } as ManageView,
    }));
    expect(catalogId()).toBe(LONG_ID);
    expect(screen.queryByText('older-snapshot')).toBeNull();
  });

  it('覆盖管理弹窗：长模型键同样带全名 title', async () => {
    const { container } = renderPage();
    await waitFor(() => expect(container.textContent).toContain(LONG_ID));

    fireEvent.click(screen.getByRole('button', { name: '覆盖管理' }));
    const span = await waitFor(() => {
      const el = document.querySelector('.mm-overrides-table .mm-mid') as HTMLElement | null;
      expect(el).toBeTruthy();
      return el as HTMLElement;
    });
    expect(span.getAttribute('title')).toBe(LONG_ID);
    expect(span.textContent).toBe(LONG_ID);
  });
});
