import {afterEach, describe, expect, it, vi} from 'vitest';
import {cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import ProviderGroupsPanel from './ProviderGroupsPanel';
import {getProviderGroups, saveProviderGroups} from '../api';
vi.mock('react-i18next',()=>({useTranslation:()=>({t:(s:string)=>s})}));
vi.mock('../api',()=>({getProviderGroups:vi.fn(),saveProviderGroups:vi.fn()}));
afterEach(()=>{cleanup();vi.clearAllMocks();});
const base={groups:[{id:'g',name:'Old',color:'blue'}],assignments:{p:'g',hidden:'g'}};
async function open(onFilter?: (ids:string[])=>void) {
  vi.mocked(getProviderGroups).mockResolvedValue(base);
  render(<ProviderGroupsPanel providers={['p','q']} onFilter={onFilter}/>);
  expect(getProviderGroups).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button',{name:'读取供应商展示分组'}));
  await screen.findByRole('textbox',{name:'分组名称'});
}
describe('supplier presentation groups',()=>{
  it('retains unlisted assignments, requires explicit save and original document',async()=>{
    await open();
    fireEvent.change(screen.getByLabelText('分组名称'),{target:{value:'New'}});
    fireEvent.change(screen.getByLabelText('q'),{target:{value:'g'}});
    expect(saveProviderGroups).not.toHaveBeenCalled();
    const value={groups:[{id:'g',name:'New',color:'blue'}],assignments:{p:'g',hidden:'g',q:'g'}};
    vi.mocked(saveProviderGroups).mockResolvedValue(value);
    fireEvent.click(screen.getByRole('button',{name:'保存供应商分组'}));
    await screen.findByText('已保存');
    expect(saveProviderGroups).toHaveBeenCalledWith(expect.any(AbortSignal),value,base);
  });
  it('filters only explicitly assigned and currently visible providers; not hidden assignments or unsaved drafts',async()=>{
    const onFilter=vi.fn(); await open(onFilter);
    fireEvent.click(screen.getByRole('button',{name:'筛选此组供应商'}));
    expect(onFilter).toHaveBeenCalledWith(['p']);
    fireEvent.change(screen.getByLabelText('分组名称'),{target:{value:'New'}});
    expect(screen.getByRole('button',{name:'筛选此组供应商'})).toBeDisabled();
  });
  it('rejects wrong-scope receipt and requires a new read instead of replay',async()=>{
    await open();
    fireEvent.change(screen.getByLabelText('分组名称'),{target:{value:'New'}});
    vi.mocked(saveProviderGroups).mockResolvedValue(base);
    fireEvent.click(screen.getByRole('button',{name:'保存供应商分组'}));
    await screen.findByText('未确认保存，请重新读取后再编辑。');
    expect(screen.queryByRole('button',{name:'保存供应商分组'})).not.toBeInTheDocument();
    expect(saveProviderGroups).toHaveBeenCalledTimes(1);
  });
  it('requires confirmation to detach providers and separate save to persist deletion',async()=>{
    await open();
    fireEvent.click(screen.getByRole('button',{name:'删除分组'}));
    fireEvent.click(screen.getByRole('button',{name:'取消'}));
    expect(screen.getByRole('textbox',{name:'分组名称'})).toHaveValue('Old');
    fireEvent.click(screen.getByRole('button',{name:'删除分组'}));
    fireEvent.click(screen.getByRole('button',{name:'确认移除该分组及其供应商关联'}));
    expect(saveProviderGroups).not.toHaveBeenCalled();
    vi.mocked(saveProviderGroups).mockResolvedValue({groups:[],assignments:{}});
    fireEvent.click(screen.getByRole('button',{name:'保存供应商分组'}));
    await waitFor(()=>expect(saveProviderGroups).toHaveBeenCalledWith(expect.any(AbortSignal),{groups:[],assignments:{}},base));
  });
});
