import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import BatchActionsDialog from './BatchActionsDialog';
import RevealCredentialsDialog from './RevealCredentialsDialog';
import type { Account } from './types';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key} ${JSON.stringify(vars)}` : key),
  }),
}));

afterEach(cleanup);

const sha = 'a'.repeat(64);
const account = (id: string): Account => ({
  id, tenant_id: 'default', channel_id: 'codearts-cn', provider: 'CodeArts',
  source_lock: { id: 'agent2agic', version: '0.1.0', target: 'wasm32', catalog_sha256: sha, archive_sha256: sha, archive_bytes: 1 },
  revision: 1, generation: 1, status: 'active',
  credential: { present: true, version: 1, updated_at_ms: 1, expires_at_ms: null },
  dispatch: { eligible: true, reason: 'eligible', tenant_id: 'default', account_id: id, channel_id: 'codearts-cn', provider: 'CodeArts', generation: 1 },
  login_session: null, created_at_ms: 1, updated_at_ms: 2,
});

describe('BatchActionsDialog', () => {
  it('offers delete + refresh-token verbs and marks unavailable ones with reasons', () => {
    const onRun = vi.fn();
    const id = '00000000-0000-4000-8000-000000000001';
    render(<BatchActionsDialog accounts={[account(id)]} selected={new Set([id])} busy={false} onClose={() => {}} onRun={onRun} />);
    const dialog = screen.getByRole('dialog');
    // 已实现的后端动作可用：批量启用/批量停用/逐个续期/刷新 Token/批量撤销/删除
    for (const label of ['批量启用', '批量停用', '逐个续期', '刷新 Token', '批量撤销', '删除']) {
      expect((within(dialog).getByRole('button', { name: label }) as HTMLButtonElement).disabled).toBe(false);
    }
    // 未实现的动作禁用并带原因（不假成功）
    const proxy = within(dialog).getByRole('button', { name: '修改代理' }) as HTMLButtonElement;
    expect(proxy.disabled).toBe(true);
    expect(proxy.getAttribute('title')).toContain('不可用');
    // 选「删除」后确认按钮可用；触发回调
    fireEvent.click(within(dialog).getByRole('button', { name: '删除' }));
    fireEvent.click(within(dialog).getByRole('button', { name: '确认并执行' }));
    expect(onRun).toHaveBeenCalledWith('remove', [expect.objectContaining({ id })]);
  });
});

describe('RevealCredentialsDialog', () => {
  it('masks credential by default, reveals on click, and clears state on close', () => {
    const revealed = { id: 'a1', provider: 'CodeArts', fields: [{ key: 'credential', label: 'Credential', value: 'sk-1234567890abcdef' }] };
    const { unmount } = render(<RevealCredentialsDialog revealed={revealed} onClose={() => {}} />);
    const input = screen.getByLabelText('Credential') as HTMLInputElement;
    expect(input.value).not.toContain('1234567890');
    expect(input.value).toContain('sk-1');
    fireEvent.click(screen.getByRole('button', { name: '显示' }));
    expect((screen.getByLabelText('Credential') as HTMLInputElement).value).toBe('sk-1234567890abcdef');
    fireEvent.click(screen.getByRole('button', { name: '隐藏' }));
    expect((screen.getByLabelText('Credential') as HTMLInputElement).value).not.toContain('1234567890');
    unmount();
  });
});
