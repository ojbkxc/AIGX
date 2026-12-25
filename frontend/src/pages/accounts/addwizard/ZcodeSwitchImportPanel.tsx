import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import Button from '../../../components/ui/Button';
import * as accountApi from '../api';
import type { BatchImportResult, ZcodeScanReport } from '../api';

export default function ZcodeSwitchImportPanel({
  provider,
  labelPrefix,
  group,
  disabled,
  onImported,
}: {
  provider: 'zcode' | 'zcode-intl';
  labelPrefix?: string;
  group?: string;
  disabled?: boolean;
  onImported?: (result: BatchImportResult) => void;
}) {
  const { t } = useTranslation();
  const [report, setReport] = useState<ZcodeScanReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [importing, setImporting] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [error, setError] = useState('');
  const [result, setResult] = useState<BatchImportResult | null>(null);

  const scan = async () => {
    setLoading(true);
    setError('');
    setResult(null);
    const ac = new AbortController();
    try {
      const data = await accountApi.scanZcodeSwitch(ac.signal, provider);
      setReport(data);
      setSelected(new Set(data.accounts.filter(a => a.importable).map(a => a.id)));
    } catch {
      setError(t('扫描 zcode-switch 目录失败，请确认服务端可访问。'));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void scan();
  }, [provider]); // eslint-disable-line react-hooks/exhaustive-deps

  const runImport = async () => {
    if (selected.size === 0 || importing) return;
    setImporting(true);
    setError('');
    const ac = new AbortController();
    try {
      const summary = await accountApi.importZcodeSwitch(ac.signal, {
        provider,
        ids: Array.from(selected),
        ...(labelPrefix?.trim() ? { labelPrefix: labelPrefix.trim() } : {}),
        ...(group?.trim() ? { group: group.trim() } : {}),
      });
      setResult(summary);
      onImported?.(summary);
    } catch {
      setError(t('zcode-switch 批量导入失败，请稍后重试。'));
    } finally {
      setImporting(false);
    }
  };

  return (
    <section className="pa-wiz-import-panel" aria-label={t('从 zcode-switch 导入')}>
      <div className="pa-login-actions">
        <Button size="sm" variant="outline" disabled={disabled || loading} onClick={() => void scan()}>
          {loading ? t('扫描中…') : t('重新扫描')}
        </Button>
        {report && report.accounts.some(a => a.importable) && (
          <Button
            size="sm"
            disabled={disabled || importing || selected.size === 0}
            loading={importing}
            onClick={() => void runImport()}
          >
            {t('导入所选 ({{n}})', { n: selected.size })}
          </Button>
        )}
      </div>

      {report?.reason && <p role="status" className="pa-wiz-hint">{report.reason}</p>}
      {error && <p role="alert" className="pa-wiz-error">{error}</p>}

      {report && report.accounts.length > 0 && (
        <ul className="pa-batchdlg-list">
          {report.accounts.map(item => (
            <li key={item.id}>
              <label className="pa-checkbox-row">
                <input
                  type="checkbox"
                  disabled={!item.importable || disabled || importing}
                  checked={selected.has(item.id)}
                  onChange={event => {
                    const next = new Set(selected);
                    if (event.currentTarget.checked) next.add(item.id);
                    else next.delete(item.id);
                    setSelected(next);
                  }}
                />
                <span>
                  <strong>{item.name}</strong>
                  {item.email && item.email !== item.name ? ` · ${item.email}` : ''}
                  <small className="pa-wiz-hint"> ({item.sourceFile})</small>
                </span>
              </label>
              {item.reason && <small className="pa-wiz-hint">{item.reason}</small>}
            </li>
          ))}
        </ul>
      )}

      {result && (
        <p role="status" className="pa-wiz-notice">
          {t('导入完成：新增 {{added}} · 跳过 {{other}} · 失败 {{failed}}', {
            added: result.added,
            other: result.other_provider_skipped,
            failed: result.failed,
          })}
        </p>
      )}
    </section>
  );
}
