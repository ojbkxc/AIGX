import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { issueBuiltinTrialGrant, revokeBuiltinTrialGrant, runBuiltinPluginTrial, type BuiltinTrialGrant } from '../api/pluginPreview';
import { adminHttpStatus } from '../lib/admin-api-message';
import { Button } from './ui';

type Action = 'grant' | 'run' | 'revoke';

export default function PluginBuiltinTrial(): JSX.Element {
  const { t } = useTranslation();
  const [pending, setPending] = useState<BuiltinTrialGrant | null>(null);
  const [action, setAction] = useState<Action | null>(null);
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const inflight = useRef<AbortController | null>(null);
  useEffect(() => () => inflight.current?.abort(), []);
  useEffect(() => {
    if (!pending) return;
    const timer = setTimeout(() => {
      setPending(null);
      setNote('');
    }, pending.expires_in_seconds * 1000);
    return () => clearTimeout(timer);
  }, [pending]);

  async function send(next: Action): Promise<void> {
    const issued = pending;
    if (inflight.current || (next !== 'grant' && !issued)) return;
    const request = new AbortController();
    inflight.current = request;
    setAction(next);
    setNote('');
    setError('');
    // A retry should always require fresh explicit permission. The server
    // independently enforces one use even when a response gets lost.
    if (next !== 'grant') setPending(null);
    try {
      if (next === 'grant') {
        const grant = await issueBuiltinTrialGrant(request.signal);
        if (!request.signal.aborted) {
          setPending(grant);
          setNote(t('已允许一次内置试跑，{{time}} 秒内有效。', { time: grant.expires_in_seconds }));
        }
      } else if (next === 'run' && issued) {
        await runBuiltinPluginTrial(issued.grant, request.signal);
        if (!request.signal.aborted) setNote(t('内置试跑通过：心跳和终止均已确认。'));
      } else if (issued) {
        const removed = await revokeBuiltinTrialGrant(issued.grant, request.signal);
        if (!request.signal.aborted) setNote(removed ? t('已撤销尚未开始的试跑。') : t('没有可撤销的待运行授权。'));
      }
    } catch (failure) {
      if (request.signal.aborted) return;
      switch (adminHttpStatus(failure)) {
        case 501: setError(t('此构建不提供内置试跑。')); break;
        case 503: setError(t('内置试跑未启用。')); break;
        case 409:
        case 410: setError(t('单次授权已失效，请重新允许。')); break;
        case 429: setError(t('已有内置试跑正在进行。')); break;
        default: setError(t('内置试跑未通过。'));
      }
    } finally {
      if (inflight.current === request) {
        inflight.current = null;
        if (!request.signal.aborted) setAction(null);
      }
    }
  }

  return (
    <details className="plugin-preview-result">
      <summary>{t('内置 worker 试跑')}</summary>
      <p className="form-hint">{t('仅测试内置 worker 的启动、心跳和终止。不运行第三方插件，不接客户请求，也不计费。')}</p>
      <div className="plugin-preview-badges">
        <Button type="button" size="sm" loading={action === 'grant'} disabled={!!action || !!pending}
          onClick={() => void send('grant')}>{t('允许一次内置试跑')}</Button>
        <Button type="button" size="sm" loading={action === 'run'} disabled={!!action || !pending}
          onClick={() => void send('run')}>{t('开始内置试跑')}</Button>
        <Button type="button" size="sm" loading={action === 'revoke'} disabled={!!action || !pending}
          onClick={() => void send('revoke')}>{t('撤销试跑授权')}</Button>
      </div>
      {error && <p role="alert" className="plugin-preview-alert">{error}</p>}
      {note && <p role="status">{note}</p>}
    </details>
  );
}
