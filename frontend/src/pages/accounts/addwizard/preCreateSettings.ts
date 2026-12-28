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
  { label: 'Claude Code CLI', value: 'claude-cli/1.0.35 (external, cli)' },
  { label: 'Codex CLI', value: 'codex_cli_rs/0.29.0' },
  { label: 'Cursor', value: 'Cursor/0.50.0' },
  { label: 'Windsurf', value: 'Windsurf/1.9.0' },
  { label: 'Cline', value: 'Cline/3.17.0' },
  { label: 'VS Code Extension', value: 'Mozilla/5.0 (compatible; VSCode/1.96)' },
  { label: 'Chrome (macOS)', value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36' },
  { label: 'Chrome (Windows)', value: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36' },
  { label: 'Safari (macOS)', value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.3 Safari/605.1.15' },
  { label: 'Firefox', value: 'Mozilla/5.0 (X11; Linux x86_64; rv:136.0) Gecko/20100101 Firefox/136.0' },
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

function isProxyModified(proxy: AccountProxyConfig | null): boolean {
  return proxy !== null;
}

export function dirtyPaneFlags(draft: PreCreateSettingsDraft): [boolean, boolean, boolean, boolean, boolean, boolean] {
  const basic = draft.label.trim() !== '' || draft.group.trim() !== '';
  const models = false;
  const routing = !draft.enabled || !draft.allowRouteSkip || draft.priority.trim() !== ''
    || draft.maxConcurrent.trim() !== '' || draft.maxRpm.trim() !== ''
    || draft.rpmWaitSeconds.trim() !== '' || draft.userAgent.trim() !== '';
  const query = draft.usageQuery !== null;
  const limiters = draft.limiters.length > 0;
  const network = isProxyModified(draft.proxy);
  return [basic, models, routing, query, limiters, network];
}

function parseOptionalInt(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const num = Number(trimmed);
  return Number.isSafeInteger(num) ? num : undefined;
}

export function validatePreCreateDraft(draft: PreCreateSettingsDraft): { pane: number; message: string } | null {
  if (draft.maxConcurrent.trim() !== '') {
    const val = parseOptionalInt(draft.maxConcurrent);
    if (val === undefined || val < 0 || val > 999) {
      return { pane: 2, message: '并发上限需为 0～999 之间的整数。' };
    }
  }
  if (draft.maxRpm.trim() !== '') {
    const val = parseOptionalInt(draft.maxRpm);
    if (val === undefined || val < 0 || val > 100_000) {
      return { pane: 2, message: '每分钟请求上限需为 0～100000 之间的整数。' };
    }
  }
  if (draft.rpmWaitSeconds.trim() !== '' && Number(draft.maxRpm) > 0) {
    const val = parseOptionalInt(draft.rpmWaitSeconds);
    if (val === undefined || val < 0 || val > 300) {
      return { pane: 2, message: '超速等待秒数需为 0～300 之间的整数。' };
    }
  }
  if (draft.usageQuery) {
    const uq = draft.usageQuery;
    if (uq.interval_seconds !== undefined && uq.interval_seconds !== 0
      && (!Number.isFinite(uq.interval_seconds) || uq.interval_seconds < 30 || uq.interval_seconds > 86_400)) {
      return { pane: 3, message: '查询间隔需在 30～86400 秒之间。' };
    }
    if (uq.timeout_seconds !== undefined
      && (!Number.isFinite(uq.timeout_seconds) || uq.timeout_seconds < 15 || uq.timeout_seconds > 180)) {
      return { pane: 3, message: '整轮查询时限需在 15～180 秒之间。' };
    }
    if (uq.retry_count !== undefined
      && (!Number.isInteger(uq.retry_count) || uq.retry_count < 0 || uq.retry_count > 10)) {
      return { pane: 3, message: '失败重试次数需为 0～10 之间的整数。' };
    }
    if (uq.low_balance_threshold !== undefined && uq.low_balance_threshold !== null
      && (!Number.isFinite(uq.low_balance_threshold) || uq.low_balance_threshold < 0)) {
      return { pane: 3, message: '低余额告警阈值不能为负数。' };
    }
  }
  if (draft.proxy) {
    if (draft.proxy.mode === 'pool' && !draft.proxy.pool_id?.trim()) {
      return { pane: 5, message: '请选择代理池节点。' };
    }
    if (draft.proxy.mode === 'custom') {
      const url = draft.proxy.url?.trim() ?? '';
      if (!url) return { pane: 5, message: '请填写自定义代理地址。' };
      try {
        const parsed = new URL(url);
        if (!['http:', 'https:', 'socks5:', 'socks5h:'].includes(parsed.protocol)) {
          return { pane: 5, message: '代理地址协议需为 http / https / socks5。' };
        }
      } catch {
        return { pane: 5, message: '代理地址格式不正确（示例：http://127.0.0.1:7890）。' };
      }
    }
  }
  return null;
}

export function draftToConfigPatch(draft: PreCreateSettingsDraft): Omit<AccountConfigPatch, 'expected_revision'> {
  const patch: Omit<AccountConfigPatch, 'expected_revision'> = {};
  if (draft.label.trim()) patch.label = draft.label.trim();
  if (draft.group.trim()) patch.group = draft.group.trim();
  const priority = parseOptionalInt(draft.priority);
  if (priority !== undefined) patch.priority = priority;
  const maxConcurrent = parseOptionalInt(draft.maxConcurrent);
  if (maxConcurrent !== undefined && maxConcurrent >= 0) patch.maxConcurrent = maxConcurrent;
  const maxRpm = parseOptionalInt(draft.maxRpm);
  if (maxRpm !== undefined && maxRpm >= 0) patch.maxRpm = maxRpm;
  const rpmWait = parseOptionalInt(draft.rpmWaitSeconds);
  if (rpmWait !== undefined && rpmWait >= 0 && (maxRpm ?? 0) > 0) patch.rpmWaitSeconds = rpmWait;
  if (draft.userAgent.trim()) patch.userAgent = draft.userAgent.trim();
  if (!draft.allowRouteSkip) patch.allowRouteSkip = false;
  if (draft.usageQuery) patch.usageQuery = { ...draft.usageQuery };
  if (draft.limiters.length > 0) patch.limiters = draft.limiters;
  if (draft.proxy && isProxyModified(draft.proxy)) patch.proxy = draft.proxy;
  return patch;
}

export function hasPendingConfigPatch(draft: PreCreateSettingsDraft): boolean {
  const patch = draftToConfigPatch(draft);
  return Object.keys(patch).length > 0;
}
