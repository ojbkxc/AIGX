import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import Button from '../../../components/ui/Button';

export type HeaderRow = { key: string; value: string };

export type CustomAdvancedPayloadValue = {
  headers: HeaderRow[];
  extraBody: string;
  extraBodyMode: 'default' | 'override';
  imagesEditStyle: 'multipart' | 'json';
};

export const defaultCustomAdvancedPayload = (): CustomAdvancedPayloadValue => ({
  headers: [],
  extraBody: '',
  extraBodyMode: 'default',
  imagesEditStyle: 'multipart',
});

export function parseExtraBodyJson(raw: string): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: {} };
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, error: 'extraBody 必须是 JSON 对象' };
    }
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch {
    return { ok: false, error: 'extraBody 不是有效的 JSON，请检查语法' };
  }
}

export default function CustomProviderAdvancedFields({
  value,
  showImagesEditStyle,
  disabled,
  onChange,
}: {
  value: CustomAdvancedPayloadValue;
  showImagesEditStyle?: boolean;
  disabled?: boolean;
  onChange: (next: CustomAdvancedPayloadValue) => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [jsonError, setJsonError] = useState('');

  const addHeader = () => {
    if (value.headers.length >= 16) return;
    onChange({ ...value, headers: [...value.headers, { key: '', value: '' }] });
  };

  const updateHeader = (idx: number, field: 'key' | 'value', nextVal: string) => {
    const next = value.headers.map((row, i) => (i === idx ? { ...row, [field]: nextVal } : row));
    onChange({ ...value, headers: next });
  };

  const removeHeader = (idx: number) => {
    onChange({ ...value, headers: value.headers.filter((_, i) => i !== idx) });
  };

  const formatJson = () => {
    const parsed = parseExtraBodyJson(value.extraBody);
    if (!parsed.ok) {
      setJsonError(t(parsed.error));
      return;
    }
    setJsonError('');
    if (value.extraBody.trim()) {
      onChange({ ...value, extraBody: JSON.stringify(parsed.value, null, 2) });
    }
  };

  return (
    <details className="pa-wiz-extras" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
      <summary className="pa-wiz-extras-summary">{t('高级请求载荷（Headers / extraBody）')}</summary>
      <div className="pa-wiz-extras-body">
        <div className="pa-wiz-field">
          <span className="pa-wiz-label">{t('自定义请求头（最多 16 条）')}</span>
          {value.headers.map((row, idx) => (
            <div key={idx} className="pa-external-link-row">
              <input
                className="pa-input"
                placeholder="Header-Name"
                value={row.key}
                disabled={disabled}
                onChange={e => updateHeader(idx, 'key', e.target.value)}
              />
              <input
                className="pa-input"
                placeholder="Value"
                value={row.value}
                disabled={disabled}
                onChange={e => updateHeader(idx, 'value', e.target.value)}
              />
              <Button size="sm" variant="ghost" disabled={disabled} onClick={() => removeHeader(idx)}>
                {t('删除')}
              </Button>
            </div>
          ))}
          <Button size="sm" variant="outline" disabled={disabled || value.headers.length >= 16} onClick={addHeader}>
            + {t('添加请求头')}
          </Button>
        </div>

        <div className="pa-wiz-field">
          <div className="pa-captcha-header">
            <span className="pa-wiz-label">{t('extraBody（JSON 对象）')}</span>
            <Button size="sm" variant="ghost" disabled={disabled} onClick={formatJson}>
              {t('格式化 JSON')}
            </Button>
          </div>
          <textarea
            className="pa-input pa-secret-textarea-input"
            rows={4}
            spellCheck={false}
            placeholder={'{\n  "temperature": 0.7\n}'}
            value={value.extraBody}
            disabled={disabled}
            onChange={e => {
              const raw = e.target.value;
              onChange({ ...value, extraBody: raw });
              const res = parseExtraBodyJson(raw);
              setJsonError(res.ok ? '' : t(res.error));
            }}
          />
          {jsonError && <p role="alert" className="pa-wiz-error">{jsonError}</p>}
        </div>

        <label className="pa-wiz-field">
          <span className="pa-wiz-label">{t('extraBody 合并模式')}</span>
          <select
            className="pa-input"
            value={value.extraBodyMode}
            disabled={disabled}
            onChange={e => onChange({ ...value, extraBodyMode: e.target.value as 'default' | 'override' })}
          >
            <option value="default">{t('缺省补充（default）')}</option>
            <option value="override">{t('强制覆盖（override）')}</option>
          </select>
        </label>

        {showImagesEditStyle && (
          <label className="pa-wiz-field">
            <span className="pa-wiz-label">{t('Images Edit 请求格式')}</span>
            <select
              className="pa-input"
              value={value.imagesEditStyle}
              disabled={disabled}
              onChange={e => onChange({ ...value, imagesEditStyle: e.target.value as 'multipart' | 'json' })}
            >
              <option value="multipart">multipart/form-data</option>
              <option value="json">application/json</option>
            </select>
          </label>
        )}
      </div>
    </details>
  );
}
