import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import MagpieInventory, { type MagpieInventoryContract } from './MagpieInventory';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (s: string) => s }) }));
afterEach(cleanup);
const a = {version:'1.0', integrity:'sha512-a'};
const b = {version:'2.0', integrity:'sha512-b'};
const install = {id:'record',revision:7,artifact:a,enabled:true,runtime:'unknown' as const,providerIds:['one','two']};
const pkg = {id:'catalog-row',packageName:'@test/pkg',artifacts:[a,b]};
const target = {action:'install' as const, sourceId:'first',packageId:pkg.id,installId:null,revision:null,...a};
const sources = [{id:'first',label:'First',packages:[pkg]},{id:'second',label:'Second',packages:[pkg]}];
const fixture = {sources,grants:[target]};

it('displays unavailable without an adapter, and no mutation controls', () => {
  render(<MagpieInventory />);
  expect(screen.getByRole('status').textContent).toContain('未提供');
  expect(screen.queryByRole('button')).toBeNull();
});

it('offers no mutation for a read-only adapter', () => {
  render(<MagpieInventory contract={fixture} />);
  fireEvent.click(screen.getByText(pkg.packageName));
  expect(screen.getByText(a.integrity)).toBeTruthy();
  expect(screen.queryByRole('button')).toBeNull();
});

it('requires explicit confirmation and limits grants to the selected source', async () => {
  const perform = vi.fn(async () => undefined);
  render(<MagpieInventory contract={{...fixture,perform}} />);
  fireEvent.click(screen.getByText(pkg.packageName));
  fireEvent.click(screen.getByRole('button',{name:'安装'}));
  expect(perform).not.toHaveBeenCalled();
  fireEvent.change(screen.getByRole('combobox'),{target:{value:'second'}});
  expect(screen.queryByRole('button',{name:'确认操作'})).toBeNull();
  fireEvent.change(screen.getByRole('combobox'),{target:{value:'first'}});
  fireEvent.click(screen.getByText(pkg.packageName));
  fireEvent.click(screen.getByRole('button',{name:'安装'}));
  fireEvent.click(screen.getByRole('button',{name:'确认操作'}));
  await waitFor(() => expect(screen.queryByRole('button',{name:'确认操作'})).toBeNull());
  expect(perform).toHaveBeenCalledTimes(1); expect(perform).toHaveBeenCalledWith(target);
});

it.each([['disable','禁用'],['enable','启用'],['upgrade','升级'],['remove','卸载']] as const)('sends exact lifecycle target: %s', async (action,label) => {
  const perform = vi.fn(async () => undefined);
  const grant = {...target,...(action === 'upgrade' ? b : a),action,installId:install.id,revision:install.revision};
  const contract: MagpieInventoryContract = {
    sources:[{...sources[0],packages:[{...pkg,installation:{...install,enabled:action !== 'enable'}}]}],
    grants:[grant],perform,
  };
  const { rerender } = render(<MagpieInventory contract={contract} />);
  fireEvent.click(screen.getByText(pkg.packageName));
  expect(screen.getByText('one')).toBeTruthy();
  expect(screen.getByText('two')).toBeTruthy();
  expect(screen.getByText(/尚无运行证据/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button',{name:label}));
  rerender(<MagpieInventory contract={{...contract,grants:[]}} />);
  expect((screen.getByRole('button',{name:'确认操作'}) as HTMLButtonElement).disabled).toBe(true);
  expect(perform).not.toHaveBeenCalled();
  rerender(<MagpieInventory contract={contract} />);
  fireEvent.click(screen.getByRole('button',{name:'确认操作'}));
  await waitFor(() => expect(screen.queryByRole('button',{name:'确认操作'})).toBeNull());
  expect(perform).toHaveBeenCalledTimes(1); expect(perform).toHaveBeenCalledWith(grant);
});

it('searches exact package fields and recorded provider IDs without retaining a pending write', () => {
  const perform = vi.fn();
  const other = { id: 'other-row', packageName: '@test/other', artifacts: [a], installation: install, tier: 'community' as const };
  render(<MagpieInventory contract={{ sources: [{ ...sources[0], packages: [pkg, other] }], grants: [target], perform }} />);
  fireEvent.click(screen.getByText(pkg.packageName));
  fireEvent.click(screen.getByRole('button', { name: '安装' }));
  fireEvent.change(screen.getByRole('searchbox', { name: '搜索插件' }), { target: { value: 'two' } });
  expect(screen.queryByText(pkg.packageName)).toBeNull();
  expect(screen.getByText(other.packageName)).toBeTruthy();
  expect(screen.queryByRole('button', { name: '确认操作' })).toBeNull();
  expect(perform).not.toHaveBeenCalled();
});

it('uses exact package IDs for local icons rather than package display text', () => {
  const { container } = render(<MagpieInventory contract={{ sources: [{ ...sources[0], packages: [
    { ...pkg, id: 'magpie-gemini-app', packageName: 'package-alias' },
    { ...pkg, id: 'another-package', packageName: 'Gemini' },
  ] }], grants: [] }} />);
  const summaries = container.querySelectorAll('summary');
  expect(summaries[0].querySelector('img')?.getAttribute('src')).toBe('/providers/gemini-color.svg');
  expect(summaries[1].querySelector('img')).toBeNull();
});
