import { describe, expect, it } from 'vitest';
import { readImpact, type DraftRoute } from './pluginRouteNetwork';
const draft: DraftRoute = { name:'draft', mode:'ordinary', accounts:[], expected_revision:1, expected_route_version:4 };
const receipt = { kind:'draft_impact', scope:'plugin_routes_only',channel_id:'test',base_channel_revision:1,base_route_version:4,
  impact_token:'a'.repeat(64),changed_models:[] };
const change = { public_model:'alias',before_eligible_count:1,after_eligible_count:0,lost_last_eligible_plugin_route:true,candidates:[] };
describe('route impact confirmation receipt', () => {
  it('accepts exact draft receipts only', () => {
    expect(readImpact({impact:receipt},'test',draft)).toEqual({token:receipt.impact_token,changes:[]});
    for (const bad of [{kind:'rollback_impact'},{scope:'all_routes'},{channel_id:'other'},{base_channel_revision:0},{base_route_version:3},{impact_token:null}])
      expect(() => readImpact({impact:{...receipt,...bad}},'test',draft)).toThrow();
  });
  it('preserves distinct non-ASCII aliases, matching the gateway ASCII fold', () => {
    const changed_models=[{...change,public_model:'Å-v1'},{...change,public_model:'å-v1'}];
    expect(readImpact({impact:{...receipt,changed_models}},'test',draft).changes.map(c=>c.alias)).toEqual(['Å-v1','å-v1']);
  });
  it('cannot suppress a last-plugin-route warning or count ineligible accounts as backups', () => {
    for (const changed_models of [[{...change,lost_last_eligible_plugin_route:false}],
      [{...change,after_eligible_count:1,lost_last_eligible_plugin_route:false}], [change,{...change,public_model:'Alias'}]])
      expect(() => readImpact({impact:{...receipt,changed_models}},'test',draft)).toThrow();
  });
});

it('requires exact order acknowledgement and both ordered, eligible pre-enrollment lists', () => {
  const a = '00000000-0000-4000-8000-000000000001';
  const b = '00000000-0000-4000-8000-000000000002';
  const candidate = (id:string) => ({public_model:'Alias', model_id:'up', account_id:id,
    role:'primary', eligible:true, reason:'eligible', channel_name:'plugin'});
  const changed = {...change,public_model:'Alias',before_eligible_count:2,after_eligible_count:2,
    lost_last_eligible_plugin_route:false,before_candidates:[candidate(a),candidate(b)], candidates:[candidate(b),candidate(a)]};
  const input = {...draft,use_account_order:true};
  const exact = {...receipt,use_account_order:true,changed_models:[changed]};
  const view = readImpact({impact:exact},'test',input).changes[0];
  expect(view.beforeCandidates?.map(c => c.account_id)).toEqual([a,b]);
  expect(view.candidates.map(c => c.account_id)).toEqual([b,a]);
  for (const mismatch of [{use_account_order:false},{use_account_order:undefined},
    {changed_models:[{...changed,before_candidates:[]}]},
    {changed_models:[{...changed,before_candidates:[candidate('bad'),candidate(a)]}]}]) {
    expect(() => readImpact({impact:{...exact,...mismatch}},'test',input)).toThrow();
  }
});
