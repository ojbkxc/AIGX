import { expect,it } from 'vitest';
import { readLocalBodyPhases } from './localBodyPhases';
const scope='openai_responses_native_winner_body';
const item=(count:unknown)=>({scope,local_instance_only:true,count});
it('accepts a real zero, never treats missing/unknown/cross-scope/locality as idle',()=>{
  expect(readLocalBodyPhases({local_native_responses_winner_bodies:item(0)})).toEqual([{protocol:'OpenAI Responses',count:0}]);
  for(const p of [undefined,null,item(null),item(-1),item('0'),item(1.5),item(Number.MAX_SAFE_INTEGER+1),{...item(1),local_instance_only:false},{...item(1),scope:'openai_chat_completions_native_winner_body'}]) {
    expect(readLocalBodyPhases({local_native_responses_winner_bodies:p})).toEqual([]);
  }
  expect(readLocalBodyPhases({local_native_legacy_completions_winner_bodies:item(10)})).toEqual([]);
});
