import type { AgentSettingsItem } from '../types';

export type AgentReasoning = 'off' | 'low' | 'medium' | 'high';

export interface AgentSettingsDraft {
  enabled: boolean;
  autoReply: boolean;
  model: string;
  channel: string;
  systemPrompt: string;
  effort: AgentReasoning;
  maxTurns: string;
  approvalTimeout: string;
  maxHistory: string;
  disabledTools: string[];
}

export function readAgentSettings(data: AgentSettingsItem | undefined): AgentSettingsDraft | null {
  if (!data || typeof data.enabled !== 'boolean' || typeof data.model !== 'string' ||
      typeof data.channel !== 'string' || typeof data.systemPrompt !== 'string' ||
      ![data.maxTurns, data.approvalTimeoutSecs, data.maxHistory].every(Number.isSafeInteger) ||
      !Array.isArray(data.disabledTools) || !data.disabledTools.every((item) => typeof item === 'string')) {
    return null;
  }
  const effort = data.reasoningEffort;
  if (effort != null && !['', 'off', 'low', 'medium', 'high'].includes(effort)) return null;
  return {
    enabled: data.enabled,
    autoReply: data.ticketAutoReply !== false,
    model: data.model,
    channel: data.channel,
    systemPrompt: data.systemPrompt,
    effort: effort === 'low' || effort === 'medium' || effort === 'high' ? effort : 'off',
    maxTurns: String(data.maxTurns),
    approvalTimeout: String(data.approvalTimeoutSecs),
    maxHistory: String(data.maxHistory),
    disabledTools: [...new Set(data.disabledTools)].sort(),
  };
}

const FIELD_WIRE = {
  enabled: 'enabled', autoReply: 'ticket_auto_reply', model: 'model', channel: 'channel',
  systemPrompt: 'system_prompt', effort: 'reasoning_effort', maxTurns: 'max_turns',
  approvalTimeout: 'approval_timeout_secs', maxHistory: 'max_history', disabledTools: 'disabled_tools',
} as const;

export const AGENT_NUMBER_FIELDS = {
  maxTurns: [1, 50],
  approvalTimeout: [0, 3600],
  maxHistory: [1, 200],
} as const;

export type AgentNumberField = keyof typeof AGENT_NUMBER_FIELDS;

export function agentNumberValid(value: string, field: AgentNumberField): boolean {
  const [min, max] = AGENT_NUMBER_FIELDS[field];
  const number = Number(value);
  return /^\d+$/.test(value) && Number.isSafeInteger(number) && number >= min && number <= max;
}

function comparable(key: keyof AgentSettingsDraft, draft: AgentSettingsDraft): AgentSettingsDraft[keyof AgentSettingsDraft] | number {
  if (key === 'model' || key === 'channel' || key === 'systemPrompt') return draft[key].trim();
  if (key === 'maxTurns' || key === 'approvalTimeout' || key === 'maxHistory') {
    return agentNumberValid(draft[key], key) ? Number(draft[key]) : draft[key];
  }
  return draft[key];
}

export function agentSettingsPatch(base: AgentSettingsDraft, draft: AgentSettingsDraft): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  for (const key of Object.keys(FIELD_WIRE) as Array<keyof AgentSettingsDraft>) {
    const before = comparable(key, base);
    const after = comparable(key, draft);
    if (key === 'disabledTools') {
      if (base.disabledTools.join('\0') !== draft.disabledTools.join('\0')) patch[FIELD_WIRE[key]] = draft.disabledTools;
    } else if (before !== after) {
      patch[FIELD_WIRE[key]] = after;
    }
  }
  return patch;
}
