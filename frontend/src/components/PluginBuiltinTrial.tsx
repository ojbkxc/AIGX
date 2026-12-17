import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { runBuiltinPluginTrial } from '../api/pluginPreview';
import { adminHttpStatus } from '../lib/admin-api-message';
import { Button } from './ui';

export default function PluginBuiltinTrial(): JSX.Element {
  const { t } = useTranslation();
  const [running, setRunning] = useState(false);
  const [passed, setPassed] = useState(false);
  const [error, setError] = useState('');
  const inflight = useRef<AbortController | null>(null);
  useEffect(() => () => inflight.current?.abort(), []);

  async function run(): Promise<void> {
    if (inflight.current) return;
    const request = new AbortController();
    inflight.current = request;
    setRunning(true);
    setPassed(false);
    setError('');
    try {
      await runBuiltinPluginTrial(request.signal);
      if (!request.signal.aborted) setPassed(true);
    } catch (failure) {
      if (request.signal.aborted) return;
      switch (adminHttpStatus(failure)) {
        case 501: setError(t('此构建不提供内置试跑。')); break;
        case 503: setError(t('内置试跑未启用。')); break;
        case 429: setError(t('已有内置试跑正在进行。')); break;
        default: setError(t('内置试跑未通过。'));
      }
    } finally {
      if (inflight.current === request) {
        inflight.current = null;
        if (!request.signal.aborted) setRunning(false);
      }
    }
  }

  return (
    <details className="plugin-preview-result">
      <summary>{t('内置 worker 试跑')}</summary>
      <p className="form-hint">{t('仅测试内置 worker 的启动、心跳和终止。不运行第三方插件，不接客户请求，也不计费。')}</p>
      <Button type="button" size="sm" loading={running} disabled={running} onClick={() => void run()}>
        {t('开始内置试跑')}
      </Button>
      {error && <p role="alert" className="plugin-preview-alert">{error}</p>}
      {passed && <p role="status">{t('内置试跑通过：心跳和终止均已确认。')}</p>}
    </details>
  );
}
