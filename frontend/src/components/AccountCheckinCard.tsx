import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api';
import { getToken } from '../api/auth-session';
import { readCheckinView, type CheckinView } from '../lib/checkin-eligibility';
import { formatNumber } from '../lib/format';
import { Button, Card } from './ui';

type ClaimError = true | { completed: number; required: number };

/** A single explicit claim against the existing account wallet endpoint. */
export default function AccountCheckinCard({ focus, onClaim }: {
  focus: boolean;
  onClaim: () => void;
}): JSX.Element {
  const { t, i18n } = useTranslation();
  const [view, setView] = useState<CheckinView>({ kind: 'loading' });
  const [awarded, setAwarded] = useState<number>();
  const [busy, setBusy] = useState(false);
  const [claimError, setClaimError] = useState<ClaimError | false>(false);
  const block = useRef<HTMLElement>(null);
  const active = useRef(0);
  const inFlight = useRef(false);

  const refresh = useCallback(async () => {
    const request = ++active.current;
    const token = getToken();
    setView({ kind: 'loading' });
    try {
      const result = await api.checkinStatus({ eligibility: true, skipAuthRedirect: true });
      if (request === active.current && token === getToken()) setView(readCheckinView(result));
    } catch {
      if (request === active.current && token === getToken()) setView({ kind: 'error' });
    }
  }, []);

  useEffect(() => {
    const onFocus = () => { if (!inFlight.current) void refresh(); };
    onFocus();
    window.addEventListener('focus', onFocus);
    return () => {
      active.current += 1;
      window.removeEventListener('focus', onFocus);
    };
  }, [refresh]);

  useEffect(() => {
    if (!focus) return;
    block.current?.focus();
    block.current?.scrollIntoView?.({ block: 'start' });
  }, [focus]);

  const claim = async () => {
    if (view.kind !== 'ready' || inFlight.current) return;
    const token = getToken();
    const request = ++active.current;
    const isCurrent = () => request === active.current && token === getToken();
    inFlight.current = true;
    setBusy(true);
    setClaimError(false);
    let confirmed = false;
    try {
      const result = await api.doCheckin({ skipAuthRedirect: true });
      if (!isCurrent()) return;
      const reward = result.data?.quota_awarded;
      if (result.success && typeof reward === 'number' && Number.isSafeInteger(reward) && reward > 0) {
        confirmed = true;
        setAwarded(reward);
        setView({ kind: 'checked' });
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
      if (isCurrent()) setClaimError(true);
    } finally {
      if (!confirmed && isCurrent()) await refresh();
      inFlight.current = false;
      if (token === getToken()) setBusy(false);
    }
  };

  const number = (value: number) => formatNumber(value, i18n.language);
  return (
    <section id="daily-checkin" ref={block} tabIndex={-1} aria-label={t('每日签到')}>
      <Card title={t('每日签到')}>
        {view.kind === 'loading' && <p role="status">{t('加载中…')}</p>}
        {view.kind === 'disabled' && <p>{t('签到功能未启用')}</p>}
        {view.kind === 'error' && (
          <p role="alert">{t('无法读取签到状态。')} <Button size="sm" variant="outline" onClick={() => void refresh()}>{t('重试')}</Button></p>
        )}
        {(view.kind === 'ready' || view.kind === 'locked' || view.kind === 'checked' || view.kind === 'unknown') && (
          <>
            {(view.kind === 'ready' || view.kind === 'locked') && (
              <p>{t('当天成功调用满 {{required}} 次后，可手动签到。', { required: number(view.required) })}</p>
            )}
            {view.kind === 'locked' && (
              <p role="status">{t('成功调用 {{completed}}/{{required}} 次', {
                completed: number(view.completed), required: number(view.required),
              })}</p>
            )}
            {view.kind === 'unknown' && <p role="status">{t('暂无法确认签到资格')}</p>}
            {(view.kind === 'locked' || view.kind === 'unknown') && (
              <Button size="sm" variant="outline" onClick={() => void refresh()}>{t('重试')}</Button>
            )}
            {awarded !== undefined && <p role="status">{t('已领取 {{quota}} 额度。', { quota: number(awarded) })}</p>}
            {claimError && view.kind !== 'checked' && (
              <p role="alert">{claimError === true
                ? t('未能确认签到结果，请稍后重试。')
                : t('今日已成功调用 {{completed}} 次，还差 {{remaining}} 次即可签到。', {
                  completed: number(claimError.completed),
                  remaining: number(claimError.required - claimError.completed),
                })}</p>
            )}
            <Button size="sm" disabled={busy || view.kind !== 'ready'} onClick={() => void claim()}>
              {view.kind === 'checked' ? t('今日已签') : busy ? t('签到中...') : t('立即签到')}
            </Button>
          </>
        )}
      </Card>
    </section>
  );
}
