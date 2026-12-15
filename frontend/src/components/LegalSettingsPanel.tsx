import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { API_BASE, request } from '../api/client';
import type { ApiResponse } from '../types';
import { Button, Card, Switch, Textarea } from './ui';
import './LegalSettingsPanel.css';

interface LegalSettings {
  terms_enabled: boolean;
  privacy_enabled: boolean;
  terms_text: string;
  privacy_text: string;
  operator_location?: string;
}

const LIMIT = 16_000;
const endpoint = `${API_BASE}/legal-settings`;
const documents = [
  { title: '使用条款', path: '/terms', enabled: 'terms_enabled', text: 'terms_text' },
  { title: '隐私政策', path: '/privacy', enabled: 'privacy_enabled', text: 'privacy_text' },
] as const;

function settingsFrom(response: ApiResponse<LegalSettings>): LegalSettings {
  const data = response.data;
  if (!response.success || !data || documents.some((doc) =>
    typeof data[doc.enabled] !== 'boolean' || typeof data[doc.text] !== 'string'
  )) throw new Error();
  return {
    terms_enabled: data.terms_enabled,
    privacy_enabled: data.privacy_enabled,
    terms_text: data.terms_text,
    privacy_text: data.privacy_text,
    operator_location: data.operator_location,
  };
}

function equal(a: LegalSettings, b: LegalSettings): boolean {
  return a.operator_location === b.operator_location && documents.every((doc) => a[doc.enabled] === b[doc.enabled] && a[doc.text] === b[doc.text]);
}

export default function LegalSettingsPanel(): JSX.Element {
  const { t } = useTranslation();
  const [saved, setSaved] = useState<LegalSettings>();
  const [draft, setDraft] = useState<LegalSettings>();
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [loadError, setLoadError] = useState(false);
  const [saving, setSaving] = useState(false);
  const activeSave = useRef(false);
  const [saveStatus, setSaveStatus] = useState<'saved' | 'error'>();

  useEffect(() => {
    const controller = new AbortController();
    setLoadError(false);
    void request<ApiResponse<LegalSettings>>('GET', endpoint, null, { signal: controller.signal })
      .then(settingsFrom)
      .then((data) => {
        if (controller.signal.aborted) return;
        setSaved(data);
        setDraft(data);
      })
      .catch(() => { if (!controller.signal.aborted) setLoadError(true); });
    return () => controller.abort();
  }, [loadAttempt]);

  const textCounts = draft ? {
    terms_text: [...draft.terms_text].length,
    privacy_text: [...draft.privacy_text].length,
  } : null;
  const tooLong = textCounts && Object.values(textCounts).some((count) => count > LIMIT);
  const dirty = saved && draft && !equal(saved, draft);

  const save = async () => {
    if (!draft || !dirty || tooLong || activeSave.current) return;
    const sent = draft;
    activeSave.current = true;
    setSaving(true);
    setSaveStatus(undefined);
    try {
      const data = settingsFrom(await request<ApiResponse<LegalSettings>>('PUT', endpoint, sent));
      setSaved(data);
      // The server may normalize the request. If somebody is still typing,
      // leave their newer edits untouched and compare against the saved state.
      setDraft((current) => current && equal(current, sent) ? data : current);
      setSaveStatus('saved');
    } catch {
      setSaveStatus('error');
    } finally {
      activeSave.current = false;
      setSaving(false);
    }
  };

  return (
    <Card title={t('公开条款和隐私政策')} className="legal-settings-card">
      {loadError ? (
        <p role="alert">
          {t('读取公开条款设置失败。')}{' '}
          <Button size="sm" variant="outline" onClick={() => setLoadAttempt((attempt) => attempt + 1)}>{t('重试')}</Button>
        </p>
      ) : !draft || !saved || !textCounts ? (
        <p role="status">{t('加载中…')}</p>
      ) : (
        <div className="legal-settings-panel">
          <p>{t('开启后，所选文件可在登录和注册页查看，无需登录。两个开关独立，保存后生效。')}</p>
          <p className="form-hint">{t('正文仅作说明，不会自动限制地区或 IP 访问。请勿填写凭据或其他非公开信息。')}</p>
          {draft.operator_location !== undefined && (
            <div className="form-group">
              <label htmlFor="legal-operator-location">{t('运营方所在地')}</label>
              <select id="legal-operator-location" className="form-input" value={draft.operator_location}
                onChange={(event) => {
                  const value = event.target.value;
                  setDraft((current) => current && ({ ...current, operator_location: value }));
                }}>
                <option value="">{t('不显示')}</option>
                <option value="singapore">{t('新加坡')}</option>
              </select>
            </div>
          )}
          {documents.map((doc) => {
            const title = t(doc.title);
            const id = `legal-${doc.text}`;
            const count = textCounts[doc.text];
            return (
              <section key={doc.path} className="legal-settings-doc" aria-labelledby={`${id}-title`}>
                <div className="legal-settings-row">
                  <h3 id={`${id}-title`}>{title}</h3>
                  <Switch
                    checked={draft[doc.enabled]}
                    ariaLabel={t('公开{{title}}', { title })}
                    onChange={(enabled) => setDraft((current) => current && ({ ...current, [doc.enabled]: enabled }))}
                  />
                </div>
                <Textarea
                  id={id}
                  label={t('{{title}}正文', { title })}
                  hint={t('留空则使用内置双语文本。')}
                  error={count > LIMIT ? t('正文最多可填写 16,000 个字符。') : undefined}
                  rows={5}
                  value={draft[doc.text]}
                  onChange={(event) => {
                    const value = event.target.value;
                    setDraft((current) => current && ({ ...current, [doc.text]: value }));
                  }}
                />
                <div className="legal-settings-row legal-settings-meta">
                  {saved[doc.enabled] ? (
                    <a href={doc.path} target="_blank" rel="noopener noreferrer">{t('查看已公开的{{title}}', { title })}</a>
                  ) : <span>{t('未公开')}</span>}
                  <span>{count.toLocaleString()} / {LIMIT.toLocaleString()}</span>
                </div>
              </section>
            );
          })}
          <div className="settings-actions legal-settings-actions">
            <Button onClick={() => void save()} disabled={!dirty || Boolean(tooLong) || saving}>
              {saving ? t('保存中...') : t('保存更改')}
            </Button>
            {dirty && <span>{t('有未保存的改动')}</span>}
            {saveStatus === 'error' && <p role="alert" className="error-message">{t('未能确认保存成功，编辑内容已保留。')}</p>}
            {saveStatus === 'saved' && !dirty && <p role="status">{t('设置更新成功')}</p>}
          </div>
        </div>
      )}
    </Card>
  );
}
