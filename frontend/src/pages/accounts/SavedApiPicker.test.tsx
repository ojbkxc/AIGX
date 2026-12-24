import {render,screen,fireEvent,waitFor} from '@testing-library/react';
import {MemoryRouter} from 'react-router-dom';
import {expect,it,vi} from 'vitest';
import {api} from '../../api';
import SavedApiPicker from './SavedApiPicker';

vi.mock('react-i18next',()=>({useTranslation:()=>({t:(key:string)=>key})}));
vi.mock('../../api',()=>({api:{listChannels:vi.fn()}}));

it('lists only safe names, carries the exact saved provider ID and recovers from invalid replies',async()=>{
  const rows=vi.mocked(api.listChannels);
  rows.mockResolvedValueOnce({success:true,data:[]} as never).mockResolvedValueOnce({
    success:true,view:'page',page:1,page_size:20,total:1,all_total:1,
    data:[{id:'native/a',name:'Acme',api_key:'never-render-this'}],
  } as never);
  render(<MemoryRouter><SavedApiPicker query="Acme"/></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button',{name:'重试'}));
  await waitFor(()=>expect(screen.getByRole('link',{name:'Acme'}).getAttribute('href')).toBe('/channels?tab=providers&channel_id=native%2Fa'));
  expect(document.body.textContent).not.toContain('never-render-this');
  expect(rows.mock.calls.map(([params])=>params)).toEqual(Array(2).fill({view:'page',kind:'key',sort:'name',search:'Acme',page:1,page_size:20}));
});
