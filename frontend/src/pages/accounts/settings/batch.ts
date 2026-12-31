import { sameEvidence } from '../../../api/pluginPreview';
import { failureStatus, updateAccountConfig } from '../api';
import { ACCOUNT_CONCURRENCY_MAX, type AccountConfigPatch, type AccountLimiterRule, type AccountProxyConfig } from '../configTypes';
import { isAccount, type Account } from '../types';
import { validateProxyUrl } from '../shared/ProxyForm';
import { isNewerSettingsReceipt, verifySavedFields } from './draft';

export type ConfigVerb = 'concurrency' | 'usageQuery' | 'proxy' | 'limiters';
export type LimiterMode = 'append' | 'replace' | 'enable' | 'disable' | 'clear';
export type BatchDraft = {
  concurrency: string;
  proxy: AccountProxyConfig;
  interval: string;
  timeout: string;
  retries: string;
  mode: LimiterMode;
  rules: AccountLimiterRule[];
};
type Patch = Omit<AccountConfigPatch, 'expected_revision'>;
type Step = { account: Account; patch: Patch; unchanged: boolean };
export type Outcome = 'saved' | 'unchanged' | 'conflict' | 'unknown' | 'unsent';

function integer(raw: string) {
  return /^\d+$/.test(raw) ? Number(raw) : NaN;
}

// Match the server's legacy_limiters_to_groups for newly authored rules only.
// Never rebuild a saved group from the lossy, one-row-per-condition table.
function newGroup(rule: AccountLimiterRule) {
  const balance = rule.kind === 'low_balance';
  const condition = {
    join: 'or', models: [], threshold: rule.threshold,
    sourceId: balance ? 'account' : 'local',
    metric: balance ? 'remaining' : rule.kind === 'token' ? 'tokens' : 'requests',
    comparison: balance ? 'lte' : 'gte',
    ...(!balance && { window: { reset: 'rolling', seconds: rule.window_seconds } }),
  };
  return { id: rule.id, enabled: rule.enabled, action: 'skip', target: 'account', conditions: [condition], legacy: rule };
}

function limiterPatch(account: Account, { mode, rules }: BatchDraft): Patch | string {
  const current = account.limiterGroups;
  if (!Array.isArray(current) || current.some(g => !g || typeof g !== 'object' || Array.isArray(g))) {
    return '无法读取完整限制器规则，请刷新后重试。';
  }
  if (mode === 'clear') return { limiterGroups: [] };
  if (mode === 'enable' || mode === 'disable') {
    const enabled = mode === 'enable';
    return { limiterGroups: current.map(g => ({
      ...g, enabled,
      ...(g.legacy && typeof g.legacy === 'object' ? { legacy: { ...g.legacy, enabled } } : {}),
    })) };
  }
  if (!rules.length) return '请至少添加一条限制规则，清空请使用清空操作。';
  const base = mode === 'append' ? current : [];
  if (base.length + rules.length > 32) return '每个账号最多可设置 32 组限制器规则。';
  const ids = new Set(base.map(g => g.id));
  for (const rule of rules) {
    if (!rule.id || ids.has(rule.id)) return '存在重复的限制器规则，请重新核对。';
    if (rule.condition || !Number.isFinite(rule.threshold) || rule.threshold <= 0 ||
        (rule.kind !== 'low_balance' && (!Number.isSafeInteger(rule.window_seconds) ||
          rule.window_seconds < 60 || rule.window_seconds > 86400))) return '请填写有效的限流阈值与窗口秒数';
    ids.add(rule.id);
  }
  return { limiterGroups: [...base, ...rules.map(newGroup)] };
}

function makePatch(account: Account, verb: ConfigVerb, draft: BatchDraft): Patch | string {
  switch (verb) {
    case 'concurrency': {
      const n = integer(draft.concurrency);
      if (!Number.isSafeInteger(n) || n > ACCOUNT_CONCURRENCY_MAX) return '并发上限必须是 0–999 的整数';
      return { maxConcurrent: n };
    }
    case 'usageQuery': {
      const interval = integer(draft.interval);
      const timeout = integer(draft.timeout);
      const retries = integer(draft.retries);
      if (interval !== 0 && !(interval >= 30 && interval <= 86400)) return '查询间隔必须是 0 秒（关闭）或 30 秒 ~ 24 小时';
      if (!(timeout >= 15 && timeout <= 180 && retries >= 0 && retries <= 10)) return '超时须为 15–180 秒，重试次数须为 0–10 的整数。';
      return { usageQuery: { interval_seconds: interval, timeout_seconds: timeout, retry_count: retries } };
    }
    case 'proxy': {
      const { mode, pool_id, url } = draft.proxy;
      if (mode === 'pool') return pool_id?.trim() ? { proxy: { mode, pool_id: pool_id.trim() } } : '请选择代理池条目';
      if (mode === 'custom') {
        if (!url || validateProxyUrl(url) || !/^(https?|socks5h?):\/\//.test(url.trim())) {
          return '代理 URL 格式不正确（支持 http/https/socks5/socks5h，端口须为 1-65535）';
        }
        return { proxy: { mode, url: url.trim() } };
      }
      return { proxy: { mode } };
    }
    case 'limiters': return limiterPatch(account, draft);
  }
}

// JSON object key order is not stable across the Rust boundary. Rule and condition order matters.
function orderedJson(value: unknown) {
  return JSON.stringify(value, (_, v) => v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
}

// Only offer templates the editor can reproduce without dropping scope, actions or conditions.
export function copyableRules(account: Account) {
  const rules = account.limiters;
  if (!Array.isArray(rules) || !rules.length || rules.some(r => !r || r.condition ||
      !['request', 'token', 'low_balance'].includes(r.kind) || typeof r.enabled !== 'boolean')) return null;
  const safe = rules.map(({ id, enabled, kind, threshold, window_seconds, condition }) =>
    ({ id, enabled, kind, threshold, window_seconds, condition }));
  return orderedJson(account.limiterGroups) === orderedJson(safe.map(newGroup)) ? safe : null;
}

function matches(account: Account, patch: Patch) {
  if (patch.limiterGroups) return orderedJson(account.limiterGroups) === orderedJson(patch.limiterGroups);
  if (patch.usageQuery) {
    const actual = account.usageQuery;
    return !!actual && actual.interval_seconds === patch.usageQuery.interval_seconds &&
      actual.timeout_seconds === patch.usageQuery.timeout_seconds && actual.retry_count === patch.usageQuery.retry_count;
  }
  if (patch.proxy && account.proxy?.mode !== patch.proxy.mode) return false;
  if (patch.proxy?.mode === 'round-robin') {
    // A subset and the full pool have the same legacy mode.
    return (account.proxy as { all?: boolean }).all === true;
  }
  return verifySavedFields(account, patch).ok;
}

export function planSettings(accounts: Account[], verb: ConfigVerb, draft: BatchDraft): Step[] | string {
  if (!accounts.length) return '未选择账号';
  const steps: Step[] = [];
  const ids = new Set<string>();
  for (const account of accounts) {
    if (!isAccount(account) || account.tenant_id !== accounts[0].tenant_id || ids.has(account.id) || account.status === 'revoked') {
      return '账号已变化或当前状态不允许此操作，请刷新后重试。';
    }
    ids.add(account.id);
    const patch = makePatch(account, verb, draft);
    if (typeof patch === 'string') return patch;
    steps.push({ account, patch, unchanged: matches(account, patch) });
  }
  return steps;
}

export async function saveSettingsBatch(signal: AbortSignal, steps: Step[], stop: () => boolean,
  onProgress: (done: number) => void): Promise<Outcome[]> {
  const results: Outcome[] = steps.map(s => s.unchanged ? 'unchanged' : 'unsent');
  for (const [i, { account, patch, unchanged }] of steps.entries()) {
    if (signal.aborted || stop()) break;
    if (!unchanged) {
      try {
        const saved = await updateAccountConfig(signal, account, patch);
        results[i] = isAccount(saved) && isNewerSettingsReceipt(saved, account) &&
          saved.channel_id === account.channel_id && saved.status === account.status &&
          sameEvidence(saved.source_lock, account.source_lock) && matches(saved, patch) ? 'saved' : 'unknown';
      } catch (error) {
        results[i] = failureStatus(error) === 409 ? 'conflict' : 'unknown';
      }
      if (results[i] !== 'saved') break;
    }
    onProgress(i + 1);
  }
  return results;
}
