import { expect, it } from 'vitest';
import { parseChannelPage, parseChannelSelection } from './channel-page-result';

it('requires server pagination, exact total, unique identities, and the requested page size', () => {
  const data = [{ id: 'p61', name: 'provider fixture' }];
  const page = { success: true, view: 'page', page: 4, page_size: 20, total: 61, all_total: 100, data };
  expect(parseChannelPage(page, 4, 20)).toEqual({ rows: data, total: 61, allTotal: 100 });
  expect(parseChannelPage({ success: true, data }, 4, 20)).toBeNull();
  expect(parseChannelPage({ ...page, total: 62, data: [...data, ...data] }, 4, 20)).toBeNull();
  expect(parseChannelPage({ ...page, data: [] }, 4, 20)).toBeNull();
  expect(parseChannelPage(page, 3, 20)).toBeNull();
});

it('only acts on complete unique ID selections of the declared scope', () => {
  const selection = { success: true, view: 'selection', scope: 'filtered', complete: true, total: 2, ids: ['p1', 'p80'] };
  expect(parseChannelSelection(selection, 'filtered')).toEqual(['p1', 'p80']);
  expect(parseChannelSelection(selection, 'testable')).toBeNull();
  expect(parseChannelSelection({ ...selection, complete: false }, 'filtered')).toBeNull();
  expect(parseChannelSelection({ ...selection, ids: ['p1'] }, 'filtered')).toBeNull();
  expect(parseChannelSelection({ ...selection, ids: ['p1', 'p1'] }, 'filtered')).toBeNull();
});
