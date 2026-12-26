import { authHeaders, handleUnauthorized } from './auth-session';
import { readRegistryCheckins, type RegistryCheckinAccount } from './checkinRegistry';
import { UUID } from '../pages/accounts/types';

type Kind = 'cron' | 'calendar_window' | 'not_configured' | 'unknown' | 'not_linked' | 'binding_mismatch';
type Relation = 'matches' | 'differs' | 'calendar_window' | 'not_configured' | 'unknown' | 'not_linked' | 'binding_mismatch' | 'no_platform';
type Account = {
  account_id: string | null; registry_account: RegistryCheckinAccount | null;
  plan_revision: number | null; updated_utc_ms: number | null; platform_relation: Relation;
  effective_auto_enabled: boolean | null;
};
export type OverviewGroup = {
  kind: Kind; cron: string | null; timezone: string | null; auto_enabled: boolean | null;
  window: { start_minute: number; end_minute: number } | null; accounts: Account[];
};
type Platform = { plugin_id: string; revision: number; cron: string; timezone: string; enabled: boolean };
export type PlanOverview = {
  as_of_utc_ms: number; master_enabled: boolean;
  plugins: { plugin_id: string; platform_schedule: Platform | null; groups: OverviewGroup[] }[];
};
const obj = (v: unknown): Record<string, unknown> | null =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null;
const int = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const str = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';

function parse(value: unknown): PlanOverview {
  const fail = (): never => { throw new Error('Invalid check-in plan overview'); };
  const envelope = obj(value);
  const data = obj(envelope?.data);
  if (!data || envelope?.success !== true || data.mode !== 'admin_upstream_checkin_schedule_plan_overview'
      || data.customer_checkin_separate !== true || !int(data.as_of_utc_ms)
      || !Number.isFinite(new Date(data.as_of_utc_ms).getTime()) || typeof data.master_enabled !== 'boolean' || !Array.isArray(data.plugins)) return fail();
  const registry: RegistryCheckinAccount[] = [];
  const ids = new Set<string>(), plugins = new Set<string>();
  const parsed = data.plugins.map(entry => {
    const p = obj(entry);
    if (!p || !str(p.plugin_id) || plugins.has(p.plugin_id) || !Array.isArray(p.groups)) return fail();
    const plugin_id = p.plugin_id;
    plugins.add(plugin_id);
    const platform = obj(p.platform_schedule);
    let platform_schedule: Platform | null = null;
    if (p.platform_schedule !== null) {
      if (!platform || platform.plugin_id !== plugin_id || !int(platform.revision) || !platform.revision
          || !str(platform.cron) || !str(platform.timezone) || typeof platform.enabled !== 'boolean') return fail();
      platform_schedule = { plugin_id, revision: platform.revision, cron: platform.cron, timezone: platform.timezone, enabled: platform.enabled };
    }
    const groups = p.groups.map((entry: unknown): OverviewGroup => {
      const g = obj(entry);
      if (!g || !Array.isArray(g.accounts) || g.accounts.length < 1) return fail();
      const { kind, cron, timezone, auto_enabled } = g;
      if (kind !== 'cron' && kind !== 'calendar_window' && kind !== 'not_configured' && kind !== 'unknown' && kind !== 'not_linked' && kind !== 'binding_mismatch') return fail();
      let window: OverviewGroup['window'] = null;
      if (kind === 'cron') {
        if (!str(cron) || !str(timezone) || typeof auto_enabled !== 'boolean' || g.window !== null) return fail();
      } else if (kind === 'calendar_window') {
        const w = obj(g.window);
        if (cron !== null || !str(timezone) || typeof auto_enabled !== 'boolean' || !w ||
            !int(w.start_minute) || !int(w.end_minute) || w.end_minute < w.start_minute || w.end_minute >= 1440) return fail();
        window = { start_minute: w.start_minute, end_minute: w.end_minute };
      } else if (cron !== null || timezone !== null || auto_enabled !== null || g.window !== null) return fail();

      const accounts = g.accounts.map((entry: unknown): Account => {
        const a = obj(entry);
        if (!a) return fail();
        const { account_id, plan_revision, updated_utc_ms, platform_relation, effective_auto_enabled } = a;
        const unbound = kind === 'not_linked' || kind === 'binding_mismatch';
        if (unbound ? account_id !== null : typeof account_id !== 'string' || !UUID.test(account_id) || ids.has(account_id)) return fail();
        if (typeof account_id === 'string') ids.add(account_id);
        const member = a.registry_account === null ? null : readRegistryCheckins([a.registry_account])[0];
        if (member && (member.plugin_id !== plugin_id || member.checkin_account_id !== account_id)) return fail();
        if (unbound && (!member || member.binding_state !== (kind === 'not_linked' ? 'unlinked' : 'mismatch'))) return fail();
        if (member) registry.push(member);
        if (kind === 'cron' || kind === 'calendar_window') {
          if (!int(plan_revision) || plan_revision < 1) return fail();
        } else if (plan_revision !== (kind === 'not_configured' ? 0 : null)) return fail();
        if (updated_utc_ms !== null && !int(updated_utc_ms)) return fail();
        if (effective_auto_enabled !== null && typeof effective_auto_enabled !== 'boolean') return fail();
        if (platform_relation !== 'matches' && platform_relation !== 'differs' && platform_relation !== 'calendar_window'
            && platform_relation !== 'not_configured' && platform_relation !== 'unknown' && platform_relation !== 'not_linked'
            && platform_relation !== 'binding_mismatch' && platform_relation !== 'no_platform') return fail();
        if (platform_relation === 'matches' || platform_relation === 'differs') {
          if (!platform || kind !== 'cron') return fail();
          const equal = cron === platform.cron && timezone === platform.timezone && auto_enabled === platform.enabled;
          if (equal !== (platform_relation === 'matches')) return fail();
        }
        if (effective_auto_enabled === true && auto_enabled !== true) return fail();
        if (kind !== 'cron' && platform_relation !==
            ((kind === 'calendar_window' || kind === 'not_configured') && !platform ? 'no_platform' : kind)) return fail();
        if (kind === 'cron' && (platform ? !['matches', 'differs'].includes(platform_relation)
            : platform_relation !== 'no_platform')) return fail();
        return { account_id: account_id as string | null, registry_account: member, plan_revision: plan_revision as number | null,
          updated_utc_ms, platform_relation, effective_auto_enabled };
      });
      return { kind, cron: cron as string | null, timezone: timezone as string | null, auto_enabled: auto_enabled as boolean | null, window, accounts };
    });
    return { plugin_id, platform_schedule, groups };
  });
  readRegistryCheckins(registry);
  return { as_of_utc_ms: data.as_of_utc_ms, master_enabled: data.master_enabled, plugins: parsed };
}

export async function getCheckinPlanOverview(signal: AbortSignal): Promise<PlanOverview> {
  const response = await fetch('/api/plugins/checkins/schedule-plan-overview', {
    method: 'GET', headers: authHeaders(), signal, credentials: 'same-origin', redirect: 'error', cache: 'no-store',
  });
  if (response.status === 401) handleUnauthorized();
  if (!response.ok) throw new Error('Check-in plan overview unavailable');
  return parse(await response.json());
}
