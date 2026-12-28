import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { parseModelFetchError } from '../lib/modelFetchError';

/** 模型拉取失败展示：人读摘要 + 脱敏后的上游原始响应 + 复制原文。 */
export default function ModelFetchError({ message }: { message: string }): JSX.Element {
  const { t } = useTranslation();
  const details = useMemo(() => parseModelFetchError(message), [message]);
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const timerRef = useRef<number | null>(null);
  useEffect(() => () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
  }, []);

  const bytes = new TextEncoder().encode(details.body).length;
  const copyOriginal = async (): Promise<void> => {
    if (!details.body) return;
    try {
      await navigator.clipboard.writeText(details.body);
      setCopyFailed(false);
      setCopied(true);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setCopied(false), 1600);
    } catch {
      setCopyFailed(true);
    }
  };

  const footerHint = details.upstream
    ? details.upstream.truncated
      ? t('响应过长，显示前 {{n}} 字节', { n: bytes })
      : !details.upstream.complete
        ? t('响应传输中断，以下是已收到的部分内容')
        : details.upstream.body.length === 0
          ? t('上游返回空正文')
          : t('上游实际返回，可直接复制排查')
    : details.bodyKind === 'request'
      ? t('请求未能到达上游服务')
      : null;

  return (
    <div className="mm-fetch-error" role="alert" style={{ display: 'grid', gap: 4, fontSize: 12, overflowWrap: 'anywhere' }}>
      <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
        {details.status && (
          <span className="mm-bt-badge err" data-testid="fetch-error-status">HTTP {details.status}</span>
        )}
        <span>{details.message}</span>
      </div>
      {details.upstream && (
        <>
          {details.upstream.contentType && (
            <span className="mm-bt-muted">{details.upstream.contentType} · {details.upstream.bodyBytes} B</span>
          )}
          <pre
            data-testid="fetch-error-upstream-body"
            style={{ margin: 0, maxHeight: 180, overflow: 'auto', whiteSpace: 'pre-wrap', fontSize: 11 }}
          >
            {details.body}
          </pre>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <button type="button" className="btn btn-outline btn-xs" onClick={() => void copyOriginal()} disabled={!details.body}>
              {copied ? t('已复制') : t('复制原文')}
            </button>
            {copyFailed && <span className="mm-bt-detail is-fail">{t('无法访问剪贴板，请选中原文手动复制。')}</span>}
          </div>
        </>
      )}
      {footerHint && <span className="mm-bt-muted">{footerHint}</span>}
    </div>
  );
}
