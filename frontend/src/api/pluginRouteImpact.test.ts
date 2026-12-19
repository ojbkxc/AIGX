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
