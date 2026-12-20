import {cleanup,fireEvent,render,screen} from '@testing-library/react';
import {afterEach,expect,it,vi} from 'vitest';
import {MemoryRouter} from 'react-router-dom';
import AsyncCheckinProgress,{type BatchReceipt,type BatchMonitor} from './AsyncCheckinProgress';
vi.mock('react-i18next',()=>({useTranslation:()=>({t:(s:string)=>s})}));
afterEach(cleanup);
it('requires a separate confirmation and never treats the stop request as completion',()=>{
 const receipt:BatchReceipt={id:'batch-a',revision:8,total:5,done:2,failed:1,remainingSeconds:10,phase:'running',manualAccountIds:['a/b']};
 const stop=vi.fn().mockResolvedValue(undefined),off=vi.fn();
 const monitor:BatchMonitor={subscribe:cb=>{cb(receipt);return off;},stop};
 const v=render(<MemoryRouter><AsyncCheckinProgress monitor={monitor}/></MemoryRouter>);
 expect(screen.getByRole('link').getAttribute('href')).toBe('/channels/checkins?account=a%2Fb');
 fireEvent.click(screen.getByText('停止此批次'));expect(stop).not.toHaveBeenCalled();
 fireEvent.click(screen.getByText('确认停止'));expect(stop).toHaveBeenCalledWith('batch-a',8);
 expect(screen.getByText('已请求停止，等待批次确认。')).toBeTruthy();
 v.unmount();expect(off).toHaveBeenCalledOnce();expect(stop).toHaveBeenCalledOnce();
});
it('does not expose stop when no async adapter exists',()=>{
 render(<AsyncCheckinProgress/>);expect(screen.queryByRole('button')).toBeNull();
});
