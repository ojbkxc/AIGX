import { expect, it, vi } from 'vitest';
import { loadSupplyRoutingChannels, parseSupplyRoutingChannels } from './supplyRoutingChannels';

const listChannels = vi.hoisted(() => vi.fn());
vi.mock('../../api', () => ({ api: { listChannels } }));
const sample = {id:'a', name:'same supplier', channel_type:'openai_compatible', status:'enabled', models:['provider-model'],
  api_key:'do-not-keep', api_keys:[{id:'nope'}], base_url:'nope'};
const snapshot = (...rows: unknown[]) => ({success:true,data:rows,page:1,page_size:0,total:rows.length});

it('loads an exact full snapshot and preserves separate enabled channel IDs without credentials', async () => {
  const signal = new AbortController().signal;
  listChannels.mockResolvedValueOnce(snapshot(sample, {...sample,id:'b'}, {...sample,id:'c',status:'disabled'},
    {...sample,id:'d',channel_type:'plugin'}, {...sample,id:'e',channel_type:'unknown'}));
  expect(await loadSupplyRoutingChannels(signal)).toEqual(['a','b'].map(id => ({
    id, name:'same supplier', channelType:'openai_compatible', channel_type:'openai_compatible', status:'enabled', models:['provider-model'],
  })));
  expect(listChannels).toHaveBeenLastCalledWith({}, signal);
});

it('rejects incomplete, denied, malformed and duplicate snapshots', () => {
  for (const raw of [{...snapshot(sample),total:2}, {...snapshot(),success:false}, {...snapshot(),page_size:20},
    snapshot(sample,sample),snapshot({...sample,models:null})]) {
    expect(() => parseSupplyRoutingChannels(raw)).toThrow();
  }
  expect(parseSupplyRoutingChannels(snapshot())).toEqual([]);
});

it('allows explicit disabled rows only for management and whitelists metadata', () => {
  const data = snapshot({...sample,status:'disabled',priority:2,weight:4,balance:8,balance_unit:'USD',failure_policy:'request_only'},
    {...sample,id:'unknown',status:'unknown'});
  expect(parseSupplyRoutingChannels(data)).toEqual([]);
  expect(parseSupplyRoutingChannels(data, true)).toEqual([{
    id:'a',name:'same supplier',channelType:'openai_compatible',channel_type:'openai_compatible',
    status:'disabled',models:['provider-model'],priority:2,weight:4,balance:8,balance_unit:'USD',failure_policy:'request_only',
  }]);
});
