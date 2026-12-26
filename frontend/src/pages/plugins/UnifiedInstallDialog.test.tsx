import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UnifiedInstallDialog } from './UnifiedInstallDialog';
import type { TaskScriptParseResult } from '../../api/taskPlugins';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (s: string) => s }),
}));
const api = vi.hoisted(() => ({ preview: vi.fn(), save: vi.fn(), parse: vi.fn(), draft: vi.fn() }));
vi.mock('../../api/pluginPreview', async (original) => ({
  ...await original<typeof import('../../api/pluginPreview')>(), previewPluginFile: api.preview, savePluginReceipt: api.save,
}));
vi.mock('../../api/taskPlugins', () => ({ parseTaskPluginScript: api.parse, importTaskPluginDraft: api.draft }));
const hash = 'a'.repeat(64);
const parsed = (id: string) => ({
  rawScript: `normalized ${id}`,
  plugin: { id, version: '1', defaultCron: '0 9 * * *', domains: ['api.example.test'], declaresNotify: true, declaresCaptcha: false },
} as TaskScriptParseResult);
function mount() {
  render(<UnifiedInstallDialog open onClose={vi.fn()} onReload={vi.fn()} />);
  return screen.getByRole('dialog');
}
function select(dialog: HTMLElement, ...files: File[]) {
  fireEvent.change(dialog.querySelector('input[type=file]')!, { target: { files } });
}
function sample(name: string, size = 3) {
  const file = new File(['abc'], name);
  Object.defineProperty(file, 'size', { value: size });
  Object.defineProperty(file, 'text', { value: vi.fn(() => Promise.resolve('task source')) });
  return file;
}
beforeEach(() => { vi.resetAllMocks(); });
afterEach(cleanup);

describe('unified local plugin import', () => {
  it('checks each item using its type-specific server limit without reading or uploading rejected files', async () => {
    const dialog = mount();
    fireEvent.change(screen.getByLabelText('包类型'), { target: { value: 'scheduled_task' } });
    const inputs = [sample('other.bin'), sample('empty.js', 0), sample('over.js', 320 * 1024 + 1), sample('over.zip', 2 * 1024 * 1024 + 1)];
    select(dialog, ...inputs, sample('valid.MJS', 320 * 1024));
    for (const file of inputs) {
      const row = screen.getByText(file.name).closest('li')!;
      expect(within(row).queryByRole('button', { name: /解析脚本|离线检查/ })).toBeNull();
      expect(file.text).not.toHaveBeenCalled();
    }
    api.parse.mockResolvedValue(parsed('good'));
    fireEvent.click(within(screen.getByText('valid.MJS').closest('li')!).getByRole('button', { name: '解析脚本' }));
    expect(await screen.findByText('api.example.test')).toBeTruthy();
    expect(api.parse).toHaveBeenCalledTimes(1);
    expect(api.preview).not.toHaveBeenCalled();
    expect(api.draft).not.toHaveBeenCalled();
  });
  it('binds receipt writes to the inspected package kind, and rejects a different digest in the reply', async () => {
    const dialog = mount();
    const file = sample('collector.zip');
    fireEvent.change(screen.getByLabelText('包类型'), { target: { value: 'local_collector' } });
    select(dialog, file);
    api.preview.mockResolvedValue({ kind: 'package', inspection: { layout: 'recognized', sha256: hash } });
    fireEvent.click(screen.getByRole('button', { name: '离线检查' }));
    const save = await screen.findByRole('button', { name: '保存检查回执' });
    fireEvent.change(screen.getByLabelText('包类型'), { target: { value: 'scheduled_task' } });
    api.save.mockResolvedValue({ kind: 'local_collector', id: 'demo', version: '1', sha256: 'b'.repeat(64), expected_digest_matched: true });
    fireEvent.click(save);
    expect(api.save).toHaveBeenCalledWith('local_collector', file, hash, expect.any(AbortSignal));
    expect(await screen.findByText('保存检查回执失败。')).toBeTruthy();
    expect(api.save).toHaveBeenCalledTimes(1);
  });
  it('never enables import for a stale paste response and shows the current requested permissions before draft import', async () => {
    mount();
    fireEvent.click(screen.getByText('粘贴定时脚本源码导入 (.js)'));
    const input = screen.getByLabelText('定时脚本源码');
    const inspect = screen.getByRole('button', { name: '解析脚本' });
    const draft = screen.getByRole('button', { name: '导入为停用草稿' }) as HTMLButtonElement;
    let done!: (value: TaskScriptParseResult) => void;
    api.parse.mockImplementationOnce(() => new Promise(resolve => { done = resolve; }));
    fireEvent.change(input, { target: { value: 'source A' } });
    fireEvent.click(inspect);
    fireEvent.change(input, { target: { value: 'source B' } });
    await act(async () => { done(parsed('a')); });
    expect(draft.disabled).toBe(true);
    expect(screen.queryByText('api.example.test')).toBeNull();
    api.parse.mockResolvedValue(parsed('b'));
    fireEvent.click(inspect);
    expect(await screen.findByText('api.example.test')).toBeTruthy();
    expect(api.draft).not.toHaveBeenCalled();
    api.draft.mockResolvedValue({ id: 'b' });
    fireEvent.click(draft);
    await act(async () => {});
    expect(api.draft).toHaveBeenCalledWith('normalized b');
    expect(draft.disabled).toBe(true);
  });
});
