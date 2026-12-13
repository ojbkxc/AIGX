import { useEffect, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from './ui';
import { mapReadinessResponse, type ConsoleReadiness as Readiness } from '../lib/console-readiness';
import './ConsoleReadiness.css';

export default function ConsoleReadiness(): JSX.Element {
  const { t } = useTranslation();
  const [status, setStatus] = useState<Readiness | 'unchecked'>('unchecked');
  const [loading, setLoading] = useState(false);
  const [lastReadyAt, setLastReadyAt] = useState<number | null>(null);
  const current = useRef<AbortController | null>(null);

  useEffect(() => () => {
    const active = current.current;
    current.current = null;
    active?.abort();
  }, []);

  const check = async (): Promise<void> => {
    if (current.current) return;
    const controller = new AbortController();
    current.current = controller;
    setLoading(true);
    const timeout = window.setTimeout(() => controller.abort(), 8_000);
    try {
      const response = await fetch('/readyz', {
        method: 'GET',
        signal: controller.signal,
        cache: 'no-store',
        credentials: 'omit',
        redirect: 'error',
      });
      const contentType = response.headers.get('content-type');
      const body = contentType?.toLowerCase().startsWith('text/plain') ? await response.text() : '';
      if (current.current !== controller) return;
      const next = mapReadinessResponse(response.status, contentType, body);
      setStatus(next);
      if (next === 'ready') setLastReadyAt(Date.now());
    } catch {
      if (current.current === controller) setStatus('unavailable');
    } finally {
      window.clearTimeout(timeout);
      if (current.current === controller) {
        current.current = null;
        setLoading(false);
      }
    }
  };

  return (
    <div className="console-readiness" data-testid="console-readiness">
      <div role="status" aria-live="polite" aria-atomic="true">
        <span className="console-readiness-label">{t('网关与存储')}</span>
        {loading ? t('正在检查运行状态…')
          : status === 'ready' ? t('探测就绪')
            : status === 'not-ready' ? t('网关报告未就绪')
              : status === 'unavailable' ? t('暂时读不到运行状态')
                : t('尚未检查运行状态')}
        {lastReadyAt !== null ? (
          <span className="console-readiness-time">
            {t('上次就绪：{{time}}', { time: new Date(lastReadyAt).toLocaleTimeString() })}
          </span>
        ) : null}
      </div>
      <Button variant="outline" size="sm" onClick={() => void check()} disabled={loading}>
        <RefreshCw size={14} aria-hidden="true" />
        {t('刷新运行状态')}
      </Button>
    </div>
  );
}
