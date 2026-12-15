import { expect, it } from 'vitest';
import type { AgentSettingsItem } from '../types';
import { agentNumberValid, agentSettingsPatch, readAgentSettings } from './agent-settings-draft';

const response: AgentSettingsItem = {
  enabled: true, ticketAutoReply: false, model: 'server-model', channel: 'saved-channel',
  maxTurns: 27, approvalTimeoutSecs: 0, maxHistory: 128, reasoningEffort: 'medium',
  systemPrompt: 'Operator instructions', disabledTools: ['b', 'a'], tools: [],
};

it('uses saved camelCase runtime values and produces no write for unchanged settings', () => {
  const draft = readAgentSettings(response)!;
  expect(draft).toMatchObject({ maxTurns: '27', approvalTimeout: '0', maxHistory: '128',
    effort: 'medium', disabledTools: ['a','b'] });
  expect(agentSettingsPatch(draft, { ...draft, maxTurns: '027' })).toEqual({});
});

it('submits only user edits with the original contract, including a literal zero and clearing a model', () => {
  const previous = readAgentSettings({ ...response, approvalTimeoutSecs: 505 })!;
  expect(agentSettingsPatch(previous, { ...previous, autoReply: true, model: '', approvalTimeout: '0' }))
    .toEqual({ ticket_auto_reply: true, model: '', approval_timeout_secs: 0 });
});

it('does not populate defaults or treat an incomplete response as a load or save acknowledgment', () => {
  expect(readAgentSettings(undefined)).toBeNull();
  expect(readAgentSettings({ ...response, approvalTimeoutSecs: Number.NaN })).toBeNull();
  expect(readAgentSettings({ ...response, reasoningEffort: 'other' })).toBeNull();
  for (const bad of ['', '2.5', '1e2', '-1', '3601']) expect(agentNumberValid(bad, 'approvalTimeout')).toBe(false);
  expect(agentNumberValid('0', 'approvalTimeout')).toBe(true);
});
