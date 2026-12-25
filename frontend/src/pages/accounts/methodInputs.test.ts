import { expect, it } from 'vitest';
import { methodInputs } from './methodInputs';
import type { LoginMethodInfo, LoginMethodPrompt } from './types';

const p = (key: string, other: Partial<LoginMethodPrompt> = {}): LoginMethodPrompt =>
  ({ key, placeholder: '', label: key, optional: false, secret: false, ...other });
const method = (...prompts: LoginMethodPrompt[]): LoginMethodInfo => ({method_index: 0, kind: 'api', label: 'method', prompts});
it('keeps optional choices unset, applies explicit defaults, excludes undeclared fields', () => {
  const options = [{value:'a', label:'Choice A'}];
  expect(methodInputs(method(p('ok',{default:'x'}),p('scope',{options,optional:true})),{other:'ignore'})).toEqual({ok:'x'});
  expect(methodInputs(method(p('scope',{options})),{scope:'other'})).toBeNull();
});
it('never auto-selects or prepopulates secret inputs', () => {
  expect(methodInputs(method(p('key',{secret:true,default:'no'})),{})).toBeNull();
  expect(methodInputs(method(p('key',{secret:true,options:[{label:'A',value:'a'}]})),{})).toBeNull();
  expect(methodInputs(method(p('toString')),{})).toBeNull();
  expect(methodInputs(method(p('key',{secret:true})),{key:' entered '})).toEqual({key:' entered '});
});
it('enforces UTF-8 and aggregate caps, preserving exactly the entered data', () => {
  const m = method(p('one'),p('two'),p('three',{optional:true}));
  expect(methodInputs(m,{one:'一'.repeat(2731),two:'x'})).toBeNull();
  expect(methodInputs(m,{one:'x'.repeat(8192),two:'x'.repeat(8192),three:'x'})).toBeNull();
  expect(methodInputs(m,{one:'x\0',two:'ok'})).toBeNull();
});
it('supports when.op === neq conditions for dynamic prompt visibility', () => {
  const mode = p('mode', { options: [{ value: 'api', label: 'API' }, { value: 'oauth', label: 'OAuth' }], default: 'api' });
  const token = p('token', { when: { key: 'mode', op: 'neq', value: 'oauth' } });
  const m = method(mode, token);
  expect(methodInputs(m, { mode: 'api', token: 'abc' })).toEqual({ mode: 'api', token: 'abc' });
  expect(methodInputs(m, { mode: 'oauth', token: 'abc' })).toEqual({ mode: 'oauth' });
});

