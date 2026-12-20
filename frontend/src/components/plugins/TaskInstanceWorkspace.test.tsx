import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import TaskInstanceWorkspace from './TaskInstanceWorkspace';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
afterEach(cleanup);
const instance = { id: 'task-1', revision: '8', name: 'Fixture', enabled: true,
  draft: { cron: '0 8 * * *', timezone: 'UTC', parameters: { location: 'local' } } };
it('shows no fabricated instance, history or controls without data', () => {
  render(<TaskInstanceWorkspace />);
  expect(screen.getByRole('status').textContent).toMatch(/尚未接入/);
  expect(screen.queryByRole('button')).toBeNull();
});
it('binds a local draft to its actual instance revision only on explicit save', async () => {
  const save = vi.fn().mockResolvedValue(undefined);
  render(<TaskInstanceWorkspace instances={[instance]} gateway={{ save }} />);
  fireEvent.change(screen.getByLabelText('Cron'), { target: { value: '0 9 * * *' } });
  expect(save).not.toHaveBeenCalled();
  expect((screen.getByRole('button', { name: '运行' }) as HTMLButtonElement).disabled).toBe(true);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '保存' })); });
  expect(save).toHaveBeenCalledWith({ kind: 'save', id: 'task-1', revision: '8', draft: { ...instance.draft, cron: '0 9 * * *' } });
});
it('requires a separate delete confirmation and renders only provided history', async () => {
  const remove = vi.fn().mockResolvedValue(undefined);
  render(<TaskInstanceWorkspace instances={[{ ...instance, history: [{ id: 'run-1', status: 'failed', summary: 'Fixture failure' }] }]}
    gateway={{ delete: remove }} />);
  expect(screen.getByText('Fixture failure')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '删除' }));
  expect(remove).not.toHaveBeenCalled();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '确认删除' })); });
  expect(remove).toHaveBeenCalledWith({ kind: 'delete', id: 'task-1', revision: '8' });
});
it('requires explicit approved version and schedule before creating a disabled instance', async () => {
  const submit = vi.fn().mockResolvedValue(undefined);
  const run = vi.fn();
  render(<TaskInstanceWorkspace instances={[]} gateway={{ run }}
    creation={{ approved: [{ pluginId: 'fixture', version: 'v2' }], submit }} />);
  const create = screen.getByRole('button', { name: '创建任务' }) as HTMLButtonElement;
  const select = screen.getByRole('combobox') as HTMLSelectElement;
  expect(select.value).toBe('');
  expect(create.disabled).toBe(true);
  fireEvent.change(screen.getByLabelText('Cron'), { target: { value: '0 9 * * *' } });
  fireEvent.change(screen.getByLabelText('计划时区'), { target: { value: 'UTC' } });
  expect(create.disabled).toBe(true);
  fireEvent.change(select, { target: { value: JSON.stringify(['fixture', 'v2']) } });
  expect(submit).not.toHaveBeenCalled();
  expect(run).not.toHaveBeenCalled();
  await act(async () => { fireEvent.click(create); });
  expect(submit).toHaveBeenCalledWith({ pluginId: 'fixture', version: 'v2', cron: '0 9 * * *', timezone: 'UTC', enabled: false });
  expect(run).not.toHaveBeenCalled();
});
it('only exposes enable for disabled instances with explicit adapter capability', async () => {
  const enable = vi.fn().mockResolvedValue(undefined);
  const disabled = { ...instance, enabled: false };
  const { rerender } = render(<TaskInstanceWorkspace instances={[disabled]} />);
  expect(screen.queryByRole('button', { name: '启用' })).toBeNull();
  rerender(<TaskInstanceWorkspace instances={[disabled]} gateway={{ enable }} />);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '启用' })); });
  expect(enable).toHaveBeenCalledWith({ kind: 'enable', id: 'task-1', revision: '8' });
});
it('shows supplied schedule and run evidence; clearing history requires its current revision', async () => {
  const clearHistory = vi.fn().mockResolvedValue(undefined);
  const row = { ...instance, nextAt: '2026-12-21T08:00:00Z', historyRevision: 'h1',
    history: [{id:'r1', status:'succeeded' as const, trigger:'schedule' as const, durationMs:250}] };
  const { rerender } = render(<TaskInstanceWorkspace instances={[row]} gateway={{ clearHistory }}/>);
  expect(screen.getByText(row.nextAt)).toBeTruthy();
  fireEvent.click(screen.getByText('执行记录'));
  expect(screen.getByText(/250 ms/)).toBeTruthy();
  fireEvent.click(screen.getByText('清空记录'));
  rerender(<TaskInstanceWorkspace instances={[{...row, historyRevision:'h2'}]} gateway={{clearHistory}}/>);
  expect(screen.queryByText('确认清空记录')).toBeNull();
  fireEvent.click(screen.getByText('清空记录'));
  await act(async () => { fireEvent.click(screen.getByText('确认清空记录')); });
  expect(clearHistory).toHaveBeenCalledWith({id:row.id, revision:'8', historyRevision:'h2'});
});
it('labels an uncertain run distinctly from success and failure', () => {
  const row = { ...instance, history: [{ id: 'r1', status: 'uncertain' as const, summary: 'interrupted' }] };
  render(<TaskInstanceWorkspace instances={[row]} />);
  fireEvent.click(screen.getByText('执行记录'));
  expect(screen.getByText(/结果不确定/)).toBeTruthy();
  expect(screen.getByText('interrupted')).toBeTruthy();
});
