/**
 * 接入文档面板长名布局回归（2026-12-04 审计，keys-docs-390 截图）：
 * 1. 模型列表卡片在「长 owner + 长模型名」时把名字挤成一列竖排 ——
 *    名字/归属方都必须带全名 title（CSS 负责不再挤压，见 Docs.css）；
 * 2. 面板内嵌的用户价格表（ModelPriceTable）390px 下曾撑出卡片：
 *    必须包在 .table-wrapper 里走全局卡片化。
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { render, waitFor, cleanup } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import i18n from 'i18next';
import KeysDocsPanel from './KeysDocsPanel';
import { ToastProvider } from './Toast';
import { api } from '../api';
import '../i18n';

const LONG_ID = 'sn-sensenova-6-8-flash-lite-very-long-name';
const LONG_OWNER = 'deepseek-ai-platform-very-long-org-name';

beforeEach(async () => {
  localStorage.clear(); // 非管理员：不触发 gateway/settings（adminOnly）
  localStorage.setItem('i18n_lang', 'zh');
  await i18n.changeLanguage('zh');
  vi.restoreAllMocks();
  vi.spyOn(api, 'listModels').mockResolvedValue({
    success: true,
    data: [{ id: LONG_ID, owned_by: LONG_OWNER }],
  } as never);
  vi.spyOn(api, 'getGatewaySettings').mockResolvedValue({ success: true, data: {} } as never);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function renderPanel(): ReturnType<typeof render> {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <KeysDocsPanel />
      </ToastProvider>
    </QueryClientProvider>,
  );
}

describe('KeysDocsPanel — 长模型名布局', () => {
  it('模型列表项：模型名与归属方都带全名 title，结构未变', async () => {
    const { container } = renderPanel();
    await waitFor(() => expect(container.textContent).toContain(LONG_ID));

    const item = container.querySelector('.docs-model-item') as HTMLElement;
    expect(item).toBeTruthy();
    const name = item.querySelector('.docs-model-name') as HTMLElement;
    const owner = item.querySelector('.docs-model-owner') as HTMLElement;
    expect(name.textContent).toBe(LONG_ID);
    expect(name.getAttribute('title')).toBe(LONG_ID);
    expect(owner.textContent).toBe(LONG_OWNER);
    expect(owner.getAttribute('title')).toBe(LONG_OWNER);
    // 复制按钮仍在（截断不牺牲操作入口）
    expect(item.querySelector('button')).toBeTruthy();
  });

  it('内嵌价格表在 .table-wrapper 卡片容器内（≤767px 不再撑破卡片）', async () => {
    const { container } = renderPanel();
    await waitFor(() => expect(container.textContent).toContain(LONG_ID));
    const table = container.querySelector('.mpt-wrap table');
    expect(table).toBeTruthy();
    expect(table?.parentElement?.classList.contains('table-wrapper')).toBe(true);
  });
});
