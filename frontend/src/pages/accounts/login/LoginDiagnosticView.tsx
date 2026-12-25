import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import Button from '../../../components/ui/Button';
import type { LoginDiagnostic } from '../types';

export default function LoginDiagnosticView({
  message,
  diagnostic,
}: {
  message: string;
  diagnostic?: LoginDiagnostic | null;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const hasDetails = !!diagnostic && (
    !!diagnostic.stage ||
    diagnostic.status !== undefined ||
    !!diagnostic.code ||
    !!diagnostic.summary ||
    !!diagnostic.detail
  );

  return (
    <div className="pa-diagnostic-box" role="alert">
      <div className="pa-diagnostic-head">
        <span>{message}</span>
        {hasDetails && (
          <Button size="sm" variant="ghost" onClick={() => setExpanded(v => !v)}>
            {expanded ? t('收起诊断') : t('查看诊断')}
          </Button>
        )}
      </div>
      {expanded && hasDetails && (
        <dl className="pa-diagnostic-details">
          {diagnostic.stage && (
            <>
              <dt>{t('阶段')}</dt>
              <dd><code>{diagnostic.stage}</code></dd>
            </>
          )}
          {diagnostic.status !== undefined && (
            <>
              <dt>{t('状态码')}</dt>
              <dd><code>{diagnostic.status}</code></dd>
            </>
          )}
          {diagnostic.code && (
            <>
              <dt>{t('错误码')}</dt>
              <dd><code>{diagnostic.code}</code></dd>
            </>
          )}
          {diagnostic.summary && (
            <>
              <dt>{t('上游摘要')}</dt>
              <dd>{diagnostic.summary}</dd>
            </>
          )}
          {diagnostic.detail && (
            <>
              <dt>{t('详情')}</dt>
              <dd><code>{diagnostic.detail}</code></dd>
            </>
          )}
        </dl>
      )}
    </div>
  );
}
