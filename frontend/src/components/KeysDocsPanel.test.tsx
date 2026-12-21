/**
 * 接入文档面板长名布局回归（2026-12-04 审计，keys-docs-390 截图）：
 * 1. 模型列表卡片在「长 owner + 长模型名」时把名字挤成一列竖排 ——
 *    名字/归属方都必须带全名 title（CSS 负责不再挤压，见 Docs.css）；
 * 2. 价格走独立入口，快速上手只加载一份模型列表。
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, waitFor, cleanup, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import i18n from 'i18next';
import KeysDocsPanel from './KeysDocsPanel';
import { ToastProvider } from './Toast';
import { api } from '../api';
import { i18nReady } from '../i18n';
import { resetAvailableModelsCache } from '../lib/models-cache';

const LONG_ID = 'sn-sensenova-6-8-flash-lite-very-long-name';
const LONG_OWNER = 'deepseek-ai-platform-very-long-org-name';

beforeEach(async () => {
  await i18nReady;
  localStorage.clear(); // 非管理员：不触发 gateway/settings（adminOnly）
  localStorage.setItem('i18n_lang', 'zh');
  await i18n.changeLanguage('zh');
  vi.restoreAllMocks();
  resetAvailableModelsCache();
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
  return render(
    <MemoryRouter>
      <ToastProvider>
        <KeysDocsPanel />
      </ToastProvider>
    </MemoryRouter>,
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

  it('links to the canonical price catalog and fetches the model list only once', async () => {
    const { container } = renderPanel();
    await waitFor(() => expect(container.textContent).toContain(LONG_ID));
    expect(screen.getByRole('link', { name: '模型价格' }).getAttribute('href')).toBe('/pricing');
    expect(api.listModels).toHaveBeenCalledTimes(1);
    expect(container.querySelector('.mpt-wrap table')).toBeNull();
  });
});

describe('KeysDocsPanel — 普通用户接入', () => {
  it('copies the correct SDK base for each protocol without reading admin settings', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const oldClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    try {
      renderPanel();
      await screen.findByText(window.location.origin + '/v1');
      expect(api.getGatewaySettings).not.toHaveBeenCalled();
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: '复制 OpenAI 地址' })); });
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: '复制 Anthropic 地址' })); });
      expect(writeText.mock.calls).toEqual([[window.location.origin + '/v1'], [window.location.origin]]);
      expect(screen.getByRole('link', { name: '查看用量日志' }).getAttribute('href')).toBe('/logs');
    } finally {
      if (oldClipboard) Object.defineProperty(navigator, 'clipboard', oldClipboard);
      else Reflect.deleteProperty(navigator, 'clipboard');
    }
  });

  it('explains Key-scoped discovery and avoids directing the user to operation settings', async () => {
    vi.mocked(api.listModels).mockResolvedValue({ success: true, data: [] });
    renderPanel();
    expect(await screen.findByText('当前账号暂无可用模型。请联系管理员确认模型权限。')).toBeTruthy();
    expect(screen.getByText(/客户端调用 GET \/v1\/models 时，需要带上要使用的 API 密钥/)).toBeTruthy();
    expect(screen.queryByText(/先添加渠道|先在供应商|回仪表盘检查测试结果/)).toBeNull();
  });
});
