import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import i18n from 'i18next';
import { i18nReady } from '../../../i18n';
import type { AccountProxyConfig } from '../configTypes';
import ProxyForm from './ProxyForm';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function Harness({ initial = { mode: 'direct' }, showTest }: { initial?: AccountProxyConfig; showTest?: boolean }) {
  const [value, setValue] = useState<AccountProxyConfig | undefined>(initial);
  return (
    <div>
      <ProxyForm value={value} onChange={setValue} showTest={showTest} />
      <output data-testid="proxy-value">{JSON.stringify(value)}</output>
    </div>
  );
}

beforeEach(async () => {
  localStorage.setItem('i18n_lang', 'zh');
  await i18nReady;
  await i18n.changeLanguage('zh');
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('ProxyForm', () => {
  it('value 为空时显示直连；切换自定义模式输入非法 URL 提示错误、合法 URL 与内嵌认证实时 onChange', async () => {
    const onChange = vi.fn();
    render(<ProxyForm value={undefined} onChange={onChange} />);
    expect(screen.getByRole('radio', { name: '直连' })).toBeChecked();

    fireEvent.click(screen.getByRole('radio', { name: '自定义 URL' }));
    expect(onChange).toHaveBeenLastCalledWith({ mode: 'custom' });

    onChange.mockClear();
    render(<ProxyForm value={{ mode: 'custom', url: 'ftp://bad' }} onChange={onChange} />);
    expect(screen.getByText('代理 URL 格式不正确（支持 http/https/socks5/socks5h，端口须为 1-65535）')).toBeInTheDocument();

    const input = screen.getAllByLabelText('代理 URL')[0];
    fireEvent.change(input, { target: { value: 'socks5://127.0.0.1:1080' } });
    expect(onChange).toHaveBeenLastCalledWith({ mode: 'custom', url: 'socks5://127.0.0.1:1080' });

    onChange.mockClear();
    fireEvent.change(screen.getAllByLabelText('Clash / 订阅地址')[0], { target: { value: 'https://sub.example.com/clash' } });
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ subscription_url: 'https://sub.example.com/clash' }));

    onChange.mockClear();
    fireEvent.click(screen.getAllByRole('checkbox', { name: /跟随系统代理/ })[0]);
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ use_system: true }));
  });

  it('代理池模式从 GET /api/proxy-pool 加载真实条目并选择 pool_id', async () => {
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
      jsonResponse({
        success: true,
        items: [
          { id: 'px_1', name: '香港出口', protocol: 'http', host: '1.2.3.4', port: 8080, enabled: true },
          { id: 'px_2', name: '已停用的出口', protocol: 'socks5', host: '5.6.7.8', port: 1080, enabled: false },
        ],
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    render(<Harness initial={{ mode: 'pool' }} />);
    expect(await screen.findByRole('option', { name: /香港出口/ })).toBeInTheDocument();
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe('/api/proxy-pool');

    fireEvent.change(screen.getByLabelText('代理池条目'), { target: { value: 'px_1' } });
    expect(screen.getByTestId('proxy-value').textContent).toContain('"pool_id":"px_1"');
  });

  it('代理池加载失败显示真实原因，点击重试后成功加载', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ success: false, error: '无管理员权限' }, 403))
      .mockResolvedValueOnce(
        jsonResponse({ success: true, items: [{ id: 'px_ok', name: '可用出口', enabled: true }] }),
      );
    vi.stubGlobal('fetch', fetchMock);

    render(<ProxyForm value={{ mode: 'pool' }} onChange={vi.fn()} />);
    await screen.findByRole('alert');
    expect(screen.getByRole('alert').textContent).toContain('无管理员权限');
    expect(screen.queryByRole('option', { name: /可用出口/ })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await screen.findByRole('option', { name: /可用出口/ });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('测试按钮对自定义 URL 发 POST /api/proxies/test，成功展示延迟与出口 IP', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ success: true, data: { success: true, status: 204, ip: '203.0.113.9', duration_ms: 187, error: null } }),
    );
    vi.stubGlobal('fetch', fetchMock);

    render(<ProxyForm value={{ mode: 'custom', url: 'http://127.0.0.1:7890' }} onChange={vi.fn()} showTest />);
    fireEvent.click(screen.getByRole('button', { name: '测试出口' }));

    await screen.findByText(/✅ 出口可用/);
    expect(screen.getByText(/出口 IP 203.0.113.9/)).toBeInTheDocument();
    expect(screen.getByText(/187ms/)).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/proxies/test');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({ proxy: 'http://127.0.0.1:7890' });
  });

  it('测试返回 success:false 或 HTTP 400 时如实显示失败原因，绝不假成功', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ success: true, data: { success: false, status: null, ip: '', duration_ms: 8010, error: '连接超时（10 秒）' } }))
      .mockResolvedValueOnce(jsonResponse({ success: false, error: '代理引用缺少 proxyId' }, 400));
    vi.stubGlobal('fetch', fetchMock);

    const { rerender } = render(<ProxyForm value={{ mode: 'custom', url: 'socks5://10.0.0.1:1080' }} onChange={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: '测试出口' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('连接超时（10 秒）');

    rerender(<ProxyForm value={{ mode: 'pool', pool_id: 'px_missing' }} onChange={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: '测试出口' }));
    await waitFor(() => {
      expect(screen.getAllByRole('alert').some(el => el.textContent?.includes('代理引用缺少 proxyId'))).toBe(true);
    });
  });

  it('直连与池引用测试 body 分别为 null 与 pool 配置；非法自定义 URL 不发请求', async () => {
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
      jsonResponse({ success: true, data: { success: true, status: 200, ip: '', duration_ms: 12 } }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const { rerender } = render(<ProxyForm value={{ mode: 'direct' }} onChange={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: '测试出口' }));
    await screen.findByText(/✅ 出口可用/);
    const testCalls = () =>
      fetchMock.mock.calls.filter(call => String(call[0]) === '/api/proxies/test') as unknown as Array<[string, RequestInit]>;
    expect(JSON.parse(String(testCalls()[0]?.[1].body))).toEqual({ proxy: null });

    rerender(<ProxyForm value={{ mode: 'pool', pool_id: 'px_42' }} onChange={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: '测试出口' }));
    await waitFor(() => expect(testCalls()).toHaveLength(2));
    expect(JSON.parse(String(testCalls()[1]?.[1].body))).toEqual({
      proxy: { source: 'pool', proxyId: 'px_42' },
    });

    fetchMock.mockClear();
    rerender(<ProxyForm value={{ mode: 'custom', url: 'not-a-url' }} onChange={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: '测试出口' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('请先修正代理 URL 格式再测试');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('轮询模式测试逐条测启用的池条目（跳过禁用项）并汇总结果，不伪造 rotate 引用请求', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/proxy-pool') {
        return jsonResponse({
          success: true,
          items: [
            { id: 'px_a', name: '出口A', enabled: true },
            { id: 'px_b', name: '出口B', enabled: false },
            { id: 'px_c', name: '出口C', enabled: true },
          ],
        });
      }
      return jsonResponse({ success: true, data: { success: true, status: 200, ip: '198.51.100.2', duration_ms: 40 } });
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<ProxyForm value={{ mode: 'round-robin' }} onChange={vi.fn()} />);
    await screen.findByText(/2 个已启用出口/);
    fireEvent.click(screen.getByRole('button', { name: '测试出口' }));
    await screen.findByText(/✅ 2\/2 个出口可用/);

    const testCalls = fetchMock.mock.calls.filter(call => String(call[0]) === '/api/proxies/test');
    expect(testCalls).toHaveLength(2);
    expect(JSON.parse(String(testCalls[0]?.[1]?.body))).toEqual({ proxy: { source: 'pool', proxyId: 'px_a' } });
    expect(JSON.parse(String(testCalls[1]?.[1]?.body))).toEqual({ proxy: { source: 'pool', proxyId: 'px_c' } });
  });

  it('showTest=false 时不渲染测试按钮', () => {
    render(<ProxyForm value={{ mode: 'direct' }} onChange={vi.fn()} showTest={false} />);
    expect(screen.queryByRole('button', { name: '测试出口' })).toBeNull();
  });
});
