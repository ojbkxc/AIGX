import { useEffect, useState } from 'react';
import { api } from '../../api';

// A2A joins live attempts by group/account. AIGX currently returns only the requested
// model and channel, which cannot identify the group or member selected at dispatch.
const POLL_MS = 2500;

export function useRoutingCanvasActivity(active: boolean): number | null {
  const [count, setCount] = useState<number | null>(null);

  useEffect(() => {
    if (!active || typeof api.listInflightRequests !== 'function') return;
    let controller: AbortController | null = null;
    const load = async () => {
      if (document.hidden || controller) return;
      const request = new AbortController();
      controller = request;
      const expiry = window.setTimeout(() => {
        if (controller !== request) return;
        request.abort();
        controller = null;
        setCount(null);
      }, POLL_MS);
      try {
        const res = await api.listInflightRequests(request.signal);
        if (request.signal.aborted || document.hidden) return;
        setCount(res?.success === true && Array.isArray(res.data)
          && res.total === res.data.length && res.data.every(row => typeof row?.source === 'string')
          ? res.data.filter(row => row.source === 'data_plane').length : null);
      } catch {
        if (!request.signal.aborted) setCount(null);
      } finally {
        window.clearTimeout(expiry);
        if (controller === request) controller = null;
      }
    };
    const onVisibility = () => {
      if (document.hidden) {
        controller?.abort();
        controller = null;
        setCount(null);
      } else {
        void load();
      }
    };
    void load();
    const timer = window.setInterval(() => void load(), POLL_MS);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      controller?.abort();
      controller = null;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
      setCount(null);
    };
  }, [active]);

  return active ? count : null;
}
