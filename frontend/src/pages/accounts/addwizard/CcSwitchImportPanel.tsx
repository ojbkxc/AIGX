import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import Button from '../../../components/ui/Button';
import { authHeaders, handleUnauthorized } from '../../../api/auth-session';
import * as accountApi from '../api';
import type { CcSwitchScanReport } from '../api';

export default function CcSwitchImportPanel({
  disabled,
  onImported,
  onClose,
}: {
  disabled?: boolean;
  onImported?: (count: number) => void;
  onClose?: () => void;
}) {
  const { t } = useTranslation();
  const [report, setReport] = useState<CcSwitchScanReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [importing, setImporting] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const scan = useCallback(async () => {
    setLoading(true);
    setError('');
    setNotice('');
    const ac = new AbortController();
    try {
      const data = await accountApi.scanCcSwitch(ac.signal);
      setReport(data);
      setSelected(new Set(data.providers.filter(p => p.importable).map(p => p.id)));
    } catch {
      setError(t('扫描 cc-switch 数据库失败，请确认服务端状态。'));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void scan();
  }, [scan]);

  const runImport = async () => {
    if (!report || selected.size === 0 || importing) return;
    setImporting(true);
    setError('');
    let ok = 0;
    let failed = 0;
    for (const item of report.providers.filter(p => selected.has(p.id) && p.importable)) {
      const channelType = item.protocol === 'anthropic' ? 'anthropic' : 'openai_compatible';
      const mapping: Record<string, string> = {};
      for (const m of item.modelMappings) mapping[m.alias] = m.target;
      const body: Record<string, unknown> = {
        name: item.name,
        channel_type: channelType,
        base_url: item.baseUrl.replace(/\/+$/, ''),
        api_key: item.apiKey,
        status: 'enabled',
        models: item.models,
        model_mapping: mapping,
        quirks: { protocol: item.protocol },
      };
      try {
        const res = await fetch('/api/channels', {
          method: 'POST',
          headers: { ...authHeaders(), 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          credentials: 'same-origin',
          cache: 'no-store',
        });
        if (res.status === 401) handleUnauthorized();
        if (res.ok) ok += 1;
        else failed += 1;
      } catch {
        failed += 1;
      }
    }
    setImporting(false);
    setNotice(t('cc-switch 导入完成：成功 {{ok}} · 失败 {{failed}}', { ok, failed }));
    onImported?.(ok);
  };

  return (
    <section className="pa-wiz-import-panel" aria-label={t('从 cc-switch 导入')}>
      <div className="pa-wiz-panel-head">
        <h4>{t('从 cc-switch 导入供应商')}</h4>
        <p className="pa-wiz-note">{t('只读扫描本机 ~/.cc-switch/cc-switch.db 中的 Claude / Codex 供应商并批量创建渠道。')}</p>
      </div>
      <div className="pa-login-actions">
        <Button size="sm" variant="outline" disabled={disabled || loading} onClick={() => void scan()}>
          {loading ? t('扫描中…') : t('重新扫描')}
        </Button>
        {report?.available && report.providers.some(p => p.importable) && (
          <Button
            size="sm"
            disabled={disabled || importing || selected.size === 0}
            loading={importing}
            onClick={() => void runImport()}
          >
            {t('导入所选 ({{n}})', { n: selected.size })}
          </Button>
        )}
        {onClose && <Button size="sm" variant="ghost" onClick={onClose}>{t('返回')}</Button>}
      </div>

      {report?.reason && <p role="status" className="pa-wiz-hint">{report.reason}</p>}
      {error && <p role="alert" className="pa-wiz-error">{error}</p>}
      {notice && <p role="status" className="pa-wiz-notice">{notice}</p>}

      {report && report.providers.length > 0 && (
        <ul className="pa-batchdlg-list">
          {report.providers.map(item => (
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
                  <small className="pa-wiz-hint"> · {item.appType} · {item.protocol}</small>
                  {item.models.length > 0 && (
                    <small className="pa-wiz-hint"> ({item.models.length} models)</small>
                  )}
                </span>
              </label>
              {item.reason && <small className="pa-wiz-hint">{item.reason}</small>}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
