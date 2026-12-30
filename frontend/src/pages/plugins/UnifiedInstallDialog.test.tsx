import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { UnifiedInstallDialog } from './UnifiedInstallDialog';
import type { TaskScriptParseResult } from '../../api/taskPlugins';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (s: string) => s }),
}));
const api = vi.hoisted(() => ({ locks: vi.fn(), sources: vi.fn(), saveSource: vi.fn(), refresh: vi.fn(), rename: vi.fn(), meta: vi.fn(), preview: vi.fn(), save: vi.fn(), parse: vi.fn(), draft: vi.fn() }));
vi.mock('../../api/pluginPreview', async (original) => ({
  ...await original<typeof import('../../api/pluginPreview')>(), listPluginSourceLocks: api.locks, previewPluginFile: api.preview, savePluginReceipt: api.save,
}));
vi.mock('../../api/taskPlugins', () => ({ parseTaskPluginScript: api.parse, importTaskPluginDraft: api.draft }));
vi.mock('../../api/pluginCenter', async original => ({
  ...await original<typeof import('../../api/pluginCenter')>(), listPluginSources: api.sources,
  savePluginSource: api.saveSource, refreshPluginSource: api.refresh,
}));
vi.mock('../../api/pluginExtras', () => ({ patchPluginSourceMeta: api.rename, getPluginSourcesMeta: api.meta }));
const hash = 'a'.repeat(64);
const parsed = (id: string) => ({
  rawScript: `normalized ${id}`,
  plugin: { id, version: '1', defaultCron: '0 9 * * *', domains: ['api.example.test'], declaresNotify: true, declaresCaptcha: false },
} as TaskScriptParseResult);
function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{JSON.stringify([location.pathname, location.state])}</output>;
}
function mount(remote = false) {
  render(<MemoryRouter><LocationProbe /><UnifiedInstallDialog open initialTab={remote ? 'remote' : 'local'} onClose={vi.fn()} onReload={vi.fn()} /></MemoryRouter>);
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

const source = { id: 'sample', url: 'https://example.test/catalog.json', signature_format: 'detached_zip_sha256', revision: 1, trusted_keys: [] };
function fillSource(name: string) {
  mount(true);
  fireEvent.change(screen.getByLabelText('在线目录地址'), { target: { value: source.url } });
  fireEvent.change(screen.getByLabelText('源标识'), { target: { value: source.id } });
  fireEvent.change(screen.getByLabelText('来源名称'), { target: { value: name } });
  fireEvent.click(screen.getByRole('button', { name: '添加并刷新' }));
}
describe('remote plugin source registration', () => {
  it('registers a signed source and refuses to retry after the publisher key changes', async () => {
    const saved = { ...source, signature_format: 'a2a_task_v1', trusted_keys: [{ key_id: 'release', public_key: hash }] };
    api.saveSource.mockResolvedValue(saved);
    api.refresh.mockRejectedValue(new Error('offline'));
    mount(true);
    fireEvent.change(screen.getByLabelText('在线目录地址'), { target: { value: source.url } });
    fireEvent.change(screen.getByLabelText('源标识'), { target: { value: source.id } });
    fireEvent.change(screen.getByLabelText('签名格式'), { target: { value: 'a2a_task_v1' } });
    const save = screen.getByRole('button', { name: '添加并刷新' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('源信任公钥列表'), { target: { value: 'release=' + hash } });
    fireEvent.click(save);
    const retry = await screen.findByRole('button', { name: '刷新目录' });
    expect(api.saveSource).toHaveBeenCalledWith('sample', expect.objectContaining({
      trusted_keys: saved.trusted_keys, signature_format: 'a2a_task_v1',
    }), expect.any(AbortSignal));
    api.sources.mockResolvedValue([{ ...saved, revision: 3, trusted_keys: [{ key_id: 'release', public_key: 'b'.repeat(64) }] }]);
    fireEvent.click(retry);
    expect(await screen.findByText('操作结果未确认，请刷新后核对。')).toBeTruthy();
    expect(api.refresh).toHaveBeenCalledTimes(1);
    expect(api.saveSource).toHaveBeenCalledTimes(1);
  });

  it('retains the committed source and retries only the failed stage with a checked fresh revision', async () => {
    api.saveSource.mockResolvedValue(source);
    api.rename.mockRejectedValueOnce(new Error('uncertain')).mockResolvedValue({ displayName: 'Demo', enabled: false });
    api.refresh.mockRejectedValueOnce(new Error('conflict'));
    fillSource('Demo');
    expect(await screen.findByText('已添加插件源：{{id}}')).toBeTruthy();
    expect(screen.getByText(/Demo.*未确认/)).toBeTruthy();
    expect(screen.getByText('刷新插件源目录失败：{{id}}')).toBeTruthy();
    expect(api.rename).toHaveBeenCalledWith('sample', { displayName: 'Demo' }, expect.any(AbortSignal));
    api.sources.mockResolvedValue([{ ...source, revision: 3 }]);
    api.meta.mockResolvedValue({ sample: { enabled: false } });
    fireEvent.click(screen.getByRole('button', { name: '重试保存' }));
    expect(await screen.findByText(/Demo.*已保存/)).toBeTruthy();
    expect(api.refresh).toHaveBeenCalledTimes(1);
    api.refresh.mockResolvedValue({ ...source, revision: 3, snapshot: { source_revision: 3 } });
    fireEvent.click(screen.getByRole('button', { name: '刷新目录' }));
    expect(await screen.findByText('已刷新目录快照：{{id}}')).toBeTruthy();
    expect(api.refresh).toHaveBeenLastCalledWith('sample', 3, expect.any(AbortSignal));
    expect(api.saveSource).toHaveBeenCalledTimes(1);
    expect(api.rename).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('button', { name: '刷新目录' })).toBeNull();
  });
  it('does not retry against a changed URL or trust policy', async () => {
    api.saveSource.mockResolvedValue(source);
    api.refresh.mockRejectedValue(new Error());
    fillSource('');
    const retry = await screen.findByRole('button', { name: '刷新目录' });
    api.sources.mockResolvedValue([{ ...source, revision: 2, url: 'https://another.test/catalog' }]);
    fireEvent.click(retry);
    expect(await screen.findByText('操作结果未确认，请刷新后核对。')).toBeTruthy();
    expect(api.refresh).toHaveBeenCalledTimes(1);
    expect(api.saveSource).toHaveBeenCalledTimes(1);
  });
  it('rejects registration pointing to a different source ID before refreshing or renaming', async () => {
    api.saveSource.mockResolvedValue({ ...source, id: 'other' });
    fillSource('Demo');
    expect(await screen.findByText('核对返回了异常结果，请刷新后核对。')).toBeTruthy();
    expect(api.refresh).not.toHaveBeenCalled();
    expect(api.rename).not.toHaveBeenCalled();
  });

  it('does not refresh or write a name after an unconfirmed registration', async () => {
    api.saveSource.mockRejectedValue(Object.assign(new Error(), { status: 409 }));
    fillSource('x');
    expect(await screen.findByText('该插件源标识已存在，请更换标识或前往设置页刷新。')).toBeTruthy();
    expect(api.rename).not.toHaveBeenCalled();
    expect(api.refresh).not.toHaveBeenCalled();
  });
});
it('hands off only a saved provider receipt with one exact lock and current catalog match', async () => {
  const dialog = mount();
  select(dialog, sample('demo.zip'));
  const lock = { id:'demo', version:'1', archive_sha256:hash, catalog_sha256:'b'.repeat(64),
    target:'wasm32-unknown-unknown', archive_bytes:3 };
  api.preview.mockResolvedValue({ kind:'package', inspection:{ layout:'recognized', sha256:hash, pack:{ id:'demo',version:'1' } } });
  fireEvent.click(screen.getByRole('button',{name:'离线检查'}));
  const save = await screen.findByRole('button',{name:'保存检查回执'});
  api.save.mockResolvedValue({kind:'provider_wasm',id:'demo',version:'1',sha256:hash,expected_digest_matched:true,state:'inspected_pending'});
  fireEvent.click(save);
  const match = await screen.findByRole('button',{name:'匹配来源'});
  expect(api.locks).not.toHaveBeenCalled();
  api.locks.mockResolvedValue([lock, { ...lock, catalog_sha256:'d'.repeat(64) }]);
  fireEvent.click(match);
  expect(await screen.findByText('没有与此来源和归档匹配的记录')).toBeTruthy();
  expect(api.sources).not.toHaveBeenCalled();
  api.locks.mockResolvedValue([lock]);
  api.sources.mockResolvedValue([{...source,snapshot:{ source_revision:1,catalog_sha256:lock.catalog_sha256,
    entries:[{id:'demo',releases:[{version:'1',target:lock.target,sha256:hash,size:3}]}] }}]);
  fireEvent.click(match);
  fireEvent.click(await screen.findByRole('link', {name:'查看插件详情'}));
  expect(JSON.parse(screen.getByTestId('location').textContent!)).toEqual(['/plugin-installations', {pluginSourceLock:lock}]);
  expect(api.save).toHaveBeenCalledTimes(1);
  expect(api.refresh).not.toHaveBeenCalled();
});
