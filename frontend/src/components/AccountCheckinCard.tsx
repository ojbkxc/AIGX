import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api';
import { formatNumber } from '../lib/format';
import { Button, Card } from './ui';

type Status = { checked: boolean; min: number; max: number; required?: number };
type ClaimError = true | { completed: number; required: number };
type View = Status | 'loading' | 'disabled' | 'error';

/** A single explicit claim against the existing account wallet endpoint. */
export default function AccountCheckinCard({ focus, onClaim }: {
  focus: boolean;
  onClaim: () => void;
}): JSX.Element {
  const { t, i18n } = useTranslation();
  const [view, setView] = useState<View>('loading');
  const [awarded, setAwarded] = useState<number>();
  const [busy, setBusy] = useState(false);
  const [claimError, setClaimError] = useState<ClaimError | false>(false);
  const block = useRef<HTMLElement>(null);
  const active = useRef(0);
  const inFlight = useRef(false);

  const refresh = useCallback(async () => {
    const request = ++active.current;
    try {
      const result = await api.checkinStatus();
      const data = result.data;
      if (request !== active.current) return;
      if (!result.success || data?.enabled === false) {
        setView('disabled');
        return;
      }
      const min = data?.min_quota;
      const max = data?.max_quota;
      if (data?.enabled !== true || typeof data.checked_today !== 'boolean'
        || typeof min !== 'number' || typeof max !== 'number'
        || !Number.isSafeInteger(min) || !Number.isSafeInteger(max) || min <= 0 || max < min) {
        setView('error');
        return;
      }
      const required = data.required_calls;
      setView({
        checked: data.checked_today, min, max,
        required: typeof required === 'number' && Number.isSafeInteger(required) && required > 0 ? required : undefined,
      });
    } catch {
      if (request === active.current) setView('error');
    }
  }, []);

  useEffect(() => {
    void refresh();
    return () => { active.current += 1; };
  }, [refresh]);

  useEffect(() => {
    if (!focus) return;
    block.current?.focus();
    block.current?.scrollIntoView?.({ block: 'start' });
  }, [focus]);

  const claim = async () => {
    if (typeof view !== 'object' || view.checked || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setClaimError(false);
    let confirmed = false;
    try {
      const result = await api.doCheckin();
      const reward = result.data?.quota_awarded;
      if (result.success && typeof reward === 'number' && Number.isSafeInteger(reward) && reward > 0) {
        confirmed = true;
        setAwarded(reward);
        setView({ ...view, checked: true });
        onClaim();
      } else {
        const { code, completed_calls: completed, required_calls: required } = result.data ?? {};
        if (code === 'insufficient_daily_calls'
          && typeof completed === 'number' && Number.isSafeInteger(completed) && completed >= 0
          && typeof required === 'number' && Number.isSafeInteger(required) && required > completed) {
          setClaimError({ completed, required });
        } else {
          setClaimError(true);
        }
      }
    } catch {
      setClaimError(true);
    } finally {
      if (!confirmed) await refresh();
      inFlight.current = false;
      setBusy(false);
    }
  };

  const number = (value: number) => formatNumber(value, i18n.language);
  return (
    <section id="daily-checkin" ref={block} tabIndex={-1} aria-label={t('每日签到')}>
      <Card title={t('每日签到')}>
        {view === 'loading' && <p role="status">{t('加载中…')}</p>}
        {view === 'disabled' && <p>{t('签到功能未启用')}</p>}
        {view === 'error' && (
          <p role="alert">{t('无法读取签到状态。')} <Button size="sm" variant="outline" onClick={() => void refresh()}>{t('重试')}</Button></p>
        )}
        {typeof view === 'object' && (
          <>
            <p>{view.min === view.max
              ? t('每天签到可领取 {{quota}} 额度。', { quota: number(view.min) })
              : t('每日签到奖励 {{min}} 至 {{max}} 额度。', { min: number(view.min), max: number(view.max) })}</p>
            {view.required !== undefined && !view.checked && (
              <p>{t('当天成功调用满 {{required}} 次后，可手动签到。', { required: number(view.required) })}</p>
            )}
            {awarded !== undefined && <p role="status">{t('已领取 {{quota}} 额度。', { quota: number(awarded) })}</p>}
            {claimError && !view.checked && (
              <p role="alert">{claimError === true
                ? t('未能确认签到结果，请稍后重试。')
                : t('今日已成功调用 {{completed}} 次，还差 {{remaining}} 次即可签到。', {
                  completed: number(claimError.completed),
                  remaining: number(claimError.required - claimError.completed),
                })}</p>
            )}
            <Button size="sm" disabled={busy || view.checked} onClick={() => void claim()}>
              {view.checked ? t('今日已签') : busy ? t('签到中...') : t('立即签到')}
            </Button>
          </>
        )}
      </Card>
    </section>
  );
}
