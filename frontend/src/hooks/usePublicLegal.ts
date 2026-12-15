import { useEffect, useState } from 'react';

interface PublicLegal {
  terms_enabled: boolean;
  privacy_enabled: boolean;
  terms_text: string;
  privacy_text: string;
  operator_location?: string;
}
type State = { status: 'loading' | 'error' } | { status: 'ready'; data: PublicLegal };

function parse(value: unknown): PublicLegal {
  const result = value as { success?: unknown; data?: Partial<PublicLegal> } | undefined;
  const data = result?.data;
  if (result?.success !== true || !data || typeof data.terms_enabled !== 'boolean'
    || typeof data.privacy_enabled !== 'boolean' || typeof data.terms_text !== 'string'
    || typeof data.privacy_text !== 'string') throw new Error('Invalid legal settings');
  return {
    terms_enabled: data.terms_enabled, privacy_enabled: data.privacy_enabled,
    terms_text: data.terms_enabled ? data.terms_text : '',
    privacy_text: data.privacy_enabled ? data.privacy_text : '',
    operator_location: data.operator_location === 'singapore' ? 'singapore' : '',
  };
}

export function usePublicLegal() {
  const [state, setState] = useState<State>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    const timeout = window.setTimeout(() => controller.abort(), 8000);
    async function load() {
      try {
        const res = await fetch('/api/public/legal', { signal: controller.signal, cache: 'no-store' });
        if (!res.ok) throw new Error('Could not load public legal configuration');
        const data = parse(await res.json());
        if (active) setState({ status: 'ready', data });
      } catch {
        if (active) setState({ status: 'error' });
      } finally {
        window.clearTimeout(timeout);
      }
    }
    void load();
    return () => {
      active = false;
      window.clearTimeout(timeout);
      controller.abort();
    };
  }, [attempt]);
  const retry = () => {
    setState({ status: 'loading' });
    setAttempt(n => n + 1);
  };
  return { state, retry };
}
