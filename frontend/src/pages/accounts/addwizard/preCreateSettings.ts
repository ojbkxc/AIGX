import type { AccountConfigPatch, AccountLimiterRule, AccountProxyConfig, AccountUsageQueryConfig } from '../configTypes';

export type PreCreateSettingsDraft = {
  label: string;
  group: string;
  enabled: boolean;
  allowRouteSkip: boolean;
  priority: string;
  maxConcurrent: string;
  maxRpm: string;
  rpmWaitSeconds: string;
  userAgent: string;
  usageQuery: AccountUsageQueryConfig | null;
  limiters: AccountLimiterRule[];
  proxy: AccountProxyConfig | null;
};

export const USER_AGENT_PRESETS: { label: string; value: string }[] = [
  { label: '默认（不覆盖）', value: '' },
  { label: 'Claude Code CLI', value: 'claude-cli/1.0.0' },
  { label: 'Chrome (macOS)', value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' },
  { label: 'Chrome (Windows)', value: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' },
  { label: 'VS Code Extension', value: 'Mozilla/5.0 (compatible; VSCode/1.96)' },
];

export function defaultPreCreateDraft(): PreCreateSettingsDraft {
  return {
    label: '',
    group: '',
    enabled: true,
    allowRouteSkip: true,
    priority: '',
    maxConcurrent: '',
    maxRpm: '',
    rpmWaitSeconds: '',
    userAgent: '',
    usageQuery: null,
    limiters: [],
    proxy: null,
  };
}

export function dirtyPaneFlags(draft: PreCreateSettingsDraft): [boolean, boolean, boolean, boolean, boolean, boolean] {
  const basic = draft.label.trim() !== '' || draft.group.trim() !== '';
  const models = false;
  const routing = !draft.enabled || !draft.allowRouteSkip || draft.priority.trim() !== ''
    || draft.maxConcurrent.trim() !== '' || draft.maxRpm.trim() !== ''
    || draft.rpmWaitSeconds.trim() !== '' || draft.userAgent.trim() !== '';
  const query = draft.usageQuery !== null;
  const limiters = draft.limiters.length > 0;
  const network = draft.proxy !== null && draft.proxy.mode !== 'direct';
  return [basic, models, routing, query, limiters, network];
}

function parseOptionalInt(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const num = Number(trimmed);
  return Number.isSafeInteger(num) ? num : undefined;
}

export function draftToConfigPatch(draft: PreCreateSettingsDraft): Omit<AccountConfigPatch, 'expected_revision'> {
  const patch: Omit<AccountConfigPatch, 'expected_revision'> = {};
  if (draft.label.trim()) patch.label = draft.label.trim();
  if (draft.group.trim()) patch.group = draft.group.trim();
  const priority = parseOptionalInt(draft.priority);
  if (priority !== undefined) patch.priority = priority;
  const maxConcurrent = parseOptionalInt(draft.maxConcurrent);
  if (maxConcurrent !== undefined && maxConcurrent >= 1) patch.maxConcurrent = maxConcurrent;
  const maxRpm = parseOptionalInt(draft.maxRpm);
  if (maxRpm !== undefined && maxRpm >= 0) patch.maxRpm = maxRpm;
  const rpmWait = parseOptionalInt(draft.rpmWaitSeconds);
  if (rpmWait !== undefined && rpmWait >= 0) patch.rpmWaitSeconds = rpmWait;
  if (draft.userAgent.trim()) patch.userAgent = draft.userAgent.trim();
  if (draft.usageQuery) patch.usageQuery = draft.usageQuery;
  if (draft.limiters.length > 0) patch.limiters = draft.limiters;
  if (draft.proxy && draft.proxy.mode !== 'direct') patch.proxy = draft.proxy;
  return patch;
}

export function hasPendingConfigPatch(draft: PreCreateSettingsDraft): boolean {
  const patch = draftToConfigPatch(draft);
  return Object.keys(patch).length > 0;
}
