import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api';
import { formatNumber } from '../lib/format';
import { Button, Card } from './ui';

type Settings = { enabled: boolean; min_quota: number; max_quota: number };

function settings(value: unknown): Settings | null {
  if (!value || typeof value !== 'object') return null;
  const { enabled, min_quota, max_quota } = value as Partial<Settings>;
  if (typeof enabled !== 'boolean' || typeof min_quota !== 'number' || typeof max_quota !== 'number') return null;
  return enabled && min_quota === 100 && max_quota === 100
    ? { enabled, min_quota: 85, max_quota: 125 }
    : { enabled, min_quota, max_quota };
}

export default function CheckinSettingsCard(): JSX.Element {
  const { t, i18n } = useTranslation();
  const [current, setCurrent] = useState<Settings | null>(null);
  const [loading, setLoading] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);

  useEffect(() => {
    let active = true;
    void api.getLimits().then((res) => {
      if (active) setCurrent(res.success ? settings(res.data?.checkin) : null);
    }).catch(() => {
      if (active) setCurrent(null);
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, [attempt]);

  const save = async (enabled: boolean) => {
    if (savingRef.current || !current) return;
    savingRef.current = true;
    setSaving(true);
    setFailed(false);
    try {
      const res = await api.updateLimits({
        checkin: enabled ? { enabled: true, min_quota: 85, max_quota: 125 } : { enabled: false },
      });
      const readBack = settings(res.data?.checkin);
      if (!res.success || !readBack || readBack.enabled !== enabled
        || (enabled && (readBack.min_quota !== 85 || readBack.max_quota !== 125))) {
        setFailed(true);
      }
      if (readBack) setCurrent(readBack);
    } catch {
      setFailed(true);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const standard = current?.min_quota === 85 && current?.max_quota === 125;
  return (
    <Card title={t('每日签到')}>
      {loading && <p role="status">{t('加载中…')}</p>}
      {!loading && !current && <p role="alert">{t('无法读取签到状态。')}{' '}
        <Button size="sm" variant="outline" onClick={() => { setLoading(true); setAttempt(n => n + 1); }}>{t('重试')}</Button>
      </p>}
      {current && (
        <>
          <p role="status">{current.enabled
            ? t('每日签到奖励 {{min}} 至 {{max}} 额度。', {
              min: formatNumber(current.min_quota, i18n.language),
              max: formatNumber(current.max_quota, i18n.language),
            })
            : t('签到功能未启用')}</p>
          <Button size="sm" disabled={saving || (current.enabled && standard)} onClick={() => void save(true)}>
            {t('启用每日签到（随机 85–125 额度）')}
          </Button>{' '}
          {current.enabled && <Button size="sm" variant="outline" disabled={saving} onClick={() => void save(false)}>
            {t('停用签到')}
          </Button>}
          {failed && <p role="alert">{t('未能确认签到设置已保存。')}</p>}
        </>
      )}
    </Card>
  );
}
