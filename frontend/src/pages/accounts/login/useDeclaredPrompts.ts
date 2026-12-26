import { useEffect, useRef, useState } from 'react';
import { promptValue, visiblePrompts } from '../methodInputs';
import { isLoginMethod, type LoginMethodInfo, type LoginMethodPrompt } from '../types';

type Refresh = (index: number, inputs: Record<string, string>) => Promise<LoginMethodPrompt[] | null>;
type Receipt = { method: LoginMethodInfo; key: string; attempt: number; fields: LoginMethodPrompt[] | null };

/** Input changes may finish out of order. Only the current published field list can authorize a submit. */
function selectorKey(method: LoginMethodInfo | undefined, inputs: Record<string, string>): string {
  const selectors = method?.dynamic_prompts ? visiblePrompts(method, inputs)
    .filter(p => !p.secret && p.key !== method.file?.field && promptValue(p, inputs) !== '')
    .map(p => [p.key, promptValue(p, inputs)]) : [];
  return JSON.stringify(Object.fromEntries(selectors));
}

export function useDeclaredPrompts(method: LoginMethodInfo | undefined, refresh?: Refresh) {
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [attempt, setAttempt] = useState(0);
  const current = receipt && receipt.method === method ? receipt : null;
  const selected = method && current?.fields ? { ...method, prompts: current.fields } : method;
  // Discovery is provider-scoped (not tied to the account's pinned package). Never stream typed secrets to it.
  // A returned schema can itself declare defaults. Do not turn those into an unbounded request/response loop.
  const [query, setQuery] = useState<{ method: LoginMethodInfo; key: string } | null>(null);
  const key = method && query?.method === method ? query.key : selectorKey(method, {});
  const edited = (values: Record<string, string>) => {
    if (!selected?.dynamic_prompts || !method) return false;
    const nextKey = selectorKey(selected, values);
    if (nextKey === key) return false;
    setQuery({ method, key: nextKey });
    return true;
  };
  const reset = () => { setQuery(null); setReceipt(null); };
  const refreshRef = useRef(refresh);
  useEffect(() => { refreshRef.current = refresh; }, [refresh]);
  const available = !!refresh;
  useEffect(() => {
    if (!method?.dynamic_prompts || method.unavailable_reason || !available) return;
    let active = true;
    const timer = window.setTimeout(async () => {
      let fields: LoginMethodPrompt[] | null = null;
      try {
        const next = await refreshRef.current?.(method.method_index, JSON.parse(key));
        // The endpoint also uses [] for an unavailable runner method / source. Never treat that as an empty valid form.
        if (Array.isArray(next) && next.length > 0 && isLoginMethod({ ...method, prompts: next })) fields = next;
      } catch { /* Display a retry; do not submit the previous schema. */ }
      if (active) setReceipt({ method, key, attempt, fields });
    }, 180);
    return () => { active = false; window.clearTimeout(timer); };
  }, [method, available, key, attempt]);
  const matches = current?.key === key && current.attempt === attempt;
  const blocked = !!method?.dynamic_prompts && (!available || !matches || !current?.fields);
  const failed = blocked && (!available || !!(matches && !current?.fields));
  return { selected, blocked, failed, edited, reset, retry: () => setAttempt(n => n + 1) };
}
