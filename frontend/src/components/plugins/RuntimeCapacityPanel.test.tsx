import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import RuntimeCapacityPanel from './RuntimeCapacityPanel';
import type { CapacitySnapshot } from '../../api/runtimeCapacity';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const revision = 'a'.repeat(64);
const nextRevision = 'b'.repeat(64);

function snapshot(overrides: Partial<CapacitySnapshot> = {}): CapacitySnapshot {
  return {
    settings: {
      mode: 'auto',
      maxConversations: 1024,
      maxInteractive: 64,
      maxBackground: 32,
      backgroundPerProvider: 8,
      maxImages: 16,
      maxConnections: 4096,
      memoryMib: 0,
      queueRequests: 2048,
      queueMemoryMib: 256,
      queueWaitSeconds: 10,
      providerLimits: {},
    },
    revision,
    error: null,
    effective: {
      conversations: 512, interactive: 64, background: 32, backgroundPerProvider: 8,
      images: 16, connections: 4096, memoryBytes: 512 * 1024 * 1024,
      queueRequests: 2048, queueBytes: 256 * 1024 * 1024, queueWaitSeconds: 10,
      cpuPressure: false, memoryPressure: false,
    },
    resources: {
      totalBytes: 1024 * 1024 * 1024, availableBytes: 512 * 1024 * 1024, processBytes: 0,
      containerBytes: null, cpuPercent: 0, cores: 4, connectionCeiling: 32768,
    },
    usage: {
      conversations: 0, interactive: 0, background: 0, images: 0, connections: 0,
      memoryBytes: 0, queued: 0, queueBytes: 0, requests: 3, imageRequests: 0,
    },
    rejected: 0,
    ...overrides,
  };
}

function envelope(data: unknown) {
  return Response.json({ success: true, data });
}

describe('RuntimeCapacityPanel', () => {
  it('loads GET /api/plugins/capacity and saves manual settings with revision CAS', async () => {
    const calls: { url: string; method: string; body?: unknown }[] = [];
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (method === 'GET') return envelope(snapshot());
      if (method === 'PATCH') {
        const body = JSON.parse(String(init?.body));
        expect(body.revision).toBe(revision);
        expect(body.settings.mode).toBe('manual');
        expect(body.settings.maxConversations).toBe(1200);
        return envelope(snapshot({
          settings: body.settings, revision: nextRevision,
        }));
      }
      throw new Error(`Unexpected request ${method} ${url}`);
    });
    vi.stubGlobal('fetch', fetch);
    render(<RuntimeCapacityPanel />);
    expect(await screen.findByText('3 / 512')).toBeTruthy();
    expect(screen.getByText('0 / 32')).toBeTruthy();
    expect(screen.getByText('0 / 512 MiB')).toBeTruthy();
    expect(screen.queryByLabelText('对话并发上限')).toBeNull();

    fireEvent.change(screen.getByRole('combobox', { name: '运行容量' }), { target: { value: 'manual' } });
    const maxConversations = screen.getByLabelText('对话并发上限') as HTMLInputElement;
    expect(maxConversations.value).toBe('1024');
    fireEvent.change(maxConversations, { target: { value: '1200' } });
    const save = screen.getByRole('button', { name: '保存' }) as HTMLButtonElement;
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    expect(await screen.findByText('运行容量已保存')).toBeTruthy();
    const patch = calls.find(call => call.method === 'PATCH');
    expect(patch?.url).toBe('/api/plugins/capacity');
    expect(patch?.body).toMatchObject({ revision, settings: { mode: 'manual', maxConversations: 1200 } });
  });

  it('shows conflict and permission errors without hiding the form', async () => {
    const fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if ((init?.method ?? 'GET') === 'GET') return envelope(snapshot());
      return Response.json({ success: false, error: 'conflict' }, { status: 409 });
    });
    vi.stubGlobal('fetch', fetch);
    render(<RuntimeCapacityPanel />);
    await screen.findByText('3 / 512');
    fireEvent.change(screen.getByRole('combobox', { name: '运行容量' }), { target: { value: 'manual' } });
    fireEvent.change(screen.getByLabelText('最长排队时间（秒）'), { target: { value: '20' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect((await screen.findByRole('alert')).textContent).toBe('运行容量已在其他位置修改，请重新读取后再保存。');
    expect(screen.getByLabelText('最长排队时间（秒）')).toBeTruthy();
  });

  it('reports permission failure on load and validation failure on save', async () => {
    const fetch = vi.fn(async () => Response.json({ success: false }, { status: 403 }));
    vi.stubGlobal('fetch', fetch);
    const { unmount } = render(<RuntimeCapacityPanel />);
    expect((await screen.findByRole('alert')).textContent).toBe('权限不足，只有管理员可以查看或修改运行容量。');
    unmount();
    vi.unstubAllGlobals();

    const fetch2 = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if ((init?.method ?? 'GET') === 'GET') return envelope(snapshot());
      return Response.json({ success: false, error: '运行容量设置校验失败：对话并发必须在 1～4096 之间' }, { status: 400 });
    });
    vi.stubGlobal('fetch', fetch2);
    render(<RuntimeCapacityPanel />);
    await screen.findByText('3 / 512');
    fireEvent.change(screen.getByRole('combobox', { name: '运行容量' }), { target: { value: 'manual' } });
    const field = screen.getByLabelText('对话并发上限');
    fireEvent.change(field, { target: { value: '99999' } });
    expect(screen.getByText('设置值超出允许范围。')).toBeTruthy();
    expect((screen.getByRole('button', { name: '保存' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(field, { target: { value: '2000' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('运行容量设置校验失败'));
  });
});
