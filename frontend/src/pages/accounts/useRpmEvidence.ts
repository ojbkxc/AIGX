import { useCallback, useEffect, useRef, useState } from 'react';
import { accountRpmPolicy } from './api';
import type { Account } from './types';
import { UUID } from './types';

export type RpmFacet = 'all' | 'below' | 'reached' | 'unknown';
const MAX_READ = 32;
const WINDOW_MS = 60_000;
type Evidence = { value: RpmFacet; checkedAt: number };

const identity = (a: Account) => JSON.stringify([a.tenant_id, a.id, a.provider, a.generation, a.revision, a.pre_enroll_account_id]);
export function useRpmEvidence(rows: readonly Account[], disabled: boolean) {
  const eligible = rows.filter(a => a.status === 'active' && a.pre_enroll_account_id && UUID.test(a.id));
  const scope = JSON.stringify(eligible.map(identity));
  const latest = useRef(scope); latest.current = scope;
  const blocked = useRef(disabled); blocked.current = disabled;
  const request = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [snapshot, setSnapshot] = useState<{ scope: string; values: Map<string, Evidence> } | null>(null);
  useEffect(() => {
    setSnapshot(null);
    return () => { request.current?.abort(); request.current = null; };
  }, [scope, disabled]);
  useEffect(() => { setBusy(false); }, [scope, disabled]);
  const [now, setNow] = useState(Date.now);
  // Expire old evidence on a display timer; never issue a new read automatically.
  useEffect(() => {
    if (!snapshot) return;
    const time = Date.now();
    const expiry = Math.min(...[...snapshot.values.values()].map(v=>v.checkedAt + WINDOW_MS).filter(t=>t > time));
    if (!Number.isFinite(expiry)) return;
    const timer=setTimeout(()=>setNow(Date.now()), Math.max(1,expiry-time));
    return ()=>clearTimeout(timer);
  },[snapshot, now]);
  const canRead = !disabled && eligible.length > 0 && eligible.length <= MAX_READ;
  async function read() {
    if (!canRead || request.current) return;
    const ctl = new AbortController(); request.current = ctl;
    setBusy(true); setSnapshot(null);
    const values = new Map<string, Evidence>();
    try {
      for (const account of eligible) {
        if (ctl.signal.aborted || latest.current !== scope || blocked.current) return;
        try {
          const policy = await accountRpmPolicy(ctl.signal, account.id);
          if (policy.storage_supports_enable && policy.max_rpm > 0 && policy.observation) {
            const checkedAt = policy.observation.checkedAt, readAt = Date.now();
            if (checkedAt <= readAt && readAt - checkedAt < WINDOW_MS) {
              values.set(identity(account), { value:policy.observation.counted >= policy.max_rpm ? 'reached' : 'below',checkedAt });
            }
          }
        } catch { /* Missing or unreadable is not evidence that the account is below its limit. */ }
      }
      if (!ctl.signal.aborted && latest.current === scope && !blocked.current) setSnapshot({ scope, values });
    } finally {
      if (request.current === ctl) { request.current = null; setBusy(false); }
    }
  }
  const matches = useCallback((a: Account, facet: RpmFacet) => {
    if (facet === 'all') return true;
    const evidence = snapshot?.scope === scope ? snapshot.values.get(identity(a)) : undefined;
    return (evidence && Math.max(now, Date.now()) - evidence.checkedAt < WINDOW_MS ? evidence.value : 'unknown') === facet;
  }, [scope, snapshot, now]);
  return { read, matches, busy, canRead, tooMany: eligible.length > MAX_READ };
}
