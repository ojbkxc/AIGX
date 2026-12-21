import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import RoutingDraftDialog, { makeRoutingDraftCatalog } from './RoutingDraftDialog';
import type { ManageView } from '../../types';

const apiMock = vi.hoisted(() => ({ listManageModels: vi.fn() }));
vi.mock('../../api', () => ({ api: apiMock }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
const catalog: ManageView = {
  providers: [], unpriced: 0,
  models: [{ id: 'raw-model', provider: 'ordinary-origin', provider_label: 'Ordinary', enabled: true,
    default_enabled: true, sources: [], owned_by: 'ordinary-origin', capabilities: [], model_ratio: 1, aliases: [] }],
  mappings: [
    { alias: 'public-chat', target: 'raw-model', enabled: true },
    { alias: 'disabled', target: 'raw-model', enabled: false },
    { alias: 'dangling', target: 'unknown', dangling: true },
  ],
  published_request_ids: ['public-direct'],
};
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

it('lists confirmed public aliases separately from raw provider members', () => {
  const data = makeRoutingDraftCatalog(catalog, ['public-chat', 'plugin-alias']);
  expect(data.aliases).toEqual(['plugin-alias', 'public-chat', 'public-direct']);
  expect(data.members.map(row => row.model)).toEqual(['raw-model']);
});

it('creates only a selected alias draft or an explicitly named group draft', async () => {
  apiMock.listManageModels.mockResolvedValue({success: true, data: catalog});
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({
    success: true, data: { network: { route_version: 1, runner_ready: false, channels: [], models: [] } },
  })));
  const onModel = vi.fn(() => true), onGroup = vi.fn(() => true), onClose = vi.fn();
  render(<MemoryRouter><RoutingDraftDialog existingAliases={['public-direct']} existingGroups={[]}
    onModel={onModel} onGroup={onGroup} onClose={onClose} /></MemoryRouter>);
  const picker = await screen.findByRole('combobox', { name: '公开别名' });
  expect((screen.getByRole('option', { name: 'public-direct · 已配置' }) as HTMLOptionElement).disabled).toBe(true);
  expect(screen.queryByRole('option', { name: 'raw-model' })).toBeNull();
  fireEvent.change(picker, { target: { value: 'public-chat' } });
  fireEvent.click(screen.getByRole('button', { name: '创建路由草稿' }));
  expect(onModel).toHaveBeenCalledWith('public-chat');
  expect(onClose).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('radio', { name: '路由组' }));
  fireEvent.change(screen.getByLabelText('组 id'), { target: { value: 'group-a' } });
  fireEvent.change(screen.getByLabelText('对外模型 ID'), { target: { value: 'raw-model' } });
  fireEvent.click(screen.getByRole('button', { name: '创建路由草稿' }));
  expect(onGroup).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText('对外模型 ID'), { target: { value: 'PUBLIC-CHAT' } });
  fireEvent.click(screen.getByRole('button', { name: '创建路由草稿' }));
  expect(onGroup).toHaveBeenCalledWith(expect.objectContaining({id: 'group-a', model: 'public-chat', members: []}));
});
