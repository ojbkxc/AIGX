import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { CalendarCheck } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { endpoints as ticketsApi } from '../api/endpoints/tickets';
import { getToken } from '../api/auth-session';
import { formatNumber } from '../lib/format';

import { readCheckinView, type CheckinView as View } from '../lib/checkin-eligibility';

const LOADING: View = { kind: 'loading' };
const ERROR: View = { kind: 'error' };

export default function SidebarCheckin({ open, onNavigate }: { open: boolean; onNavigate: () => void }) {
  const { t, i18n } = useTranslation();
  const queryClient = useQueryClient();
  const statusId = useId();
  const navigate = useNavigate();
  const token = getToken();
  const [snapshot, setSnapshot] = useState<{ token: string; view: View }>();
  const [action, setAction] = useState<{ token: string; kind: 'busy' | 'failed' }>();
  const inFlight = useRef<string>();
  const mounted = useRef(false);
  const pendingRead = useRef<AbortController>();
  const view = snapshot && snapshot.token === token ? snapshot.view : LOADING;
  const busy = !!action && action.token === token && action.kind === 'busy';
  const failed = !!action && action.token === token && action.kind === 'failed';
  const current = (session: string) => mounted.current && session === getToken();

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const refresh = useCallback(async (session: string, afterClaim = false) => {
    if (!mounted.current || session !== getToken() || (!afterClaim && inFlight.current === session)) return;
    pendingRead.current?.abort();
    const controller = new AbortController();
    pendingRead.current = controller;
    setSnapshot({ token: session, view: LOADING });
    try {
      const response = await ticketsApi.checkinStatus({ eligibility: true, signal: controller.signal, skipAuthRedirect: true });
      if (!controller.signal.aborted && mounted.current && session === getToken()) {
        setSnapshot({ token: session, view: readCheckinView(response) });
      }
    } catch {
      if (!controller.signal.aborted && mounted.current && session === getToken()) setSnapshot({ token: session, view: ERROR });
    } finally {
      if (pendingRead.current === controller) pendingRead.current = undefined;
    }
  }, []);

  useEffect(() => {
    if (!open || !token) return;
    const onFocus = () => { void refresh(token); };
    onFocus();
    window.addEventListener('focus', onFocus);
    return () => {
      pendingRead.current?.abort();
      window.removeEventListener('focus', onFocus);
    };
  }, [open, token, refresh]);

  const claim = async () => {
    if (!open || !token || !current(token) || inFlight.current || view.kind !== 'ready') return;
    inFlight.current = token;
    pendingRead.current?.abort();
    setAction({ token, kind: 'busy' });
    try {
      const result = await ticketsApi.doCheckin({ skipAuthRedirect: true });
      if (!current(token)) return;
      const amount = result?.data?.quota_awarded;
      if (result?.success === true && typeof amount === 'number' && Number.isSafeInteger(amount) && amount > 0) {
        setSnapshot({ token, view: { kind: 'checked' } });
        setAction(undefined);
        void queryClient.invalidateQueries({ queryKey: ['dashboard', 'me', 'd30', 'personal'] });
        return;
      }
      await refresh(token, true);
    } catch {
      if (current(token)) await refresh(token, true);
    } finally {
      inFlight.current = undefined;
      if (current(token)) {
        setAction((previous) => previous?.kind === 'busy' ? { token, kind: 'failed' } : previous);
      }
    }
  };

  const eligible = !busy && view.kind === 'ready';
  const progress = (view.kind === 'ready' || view.kind === 'locked') ? t('成功调用 {{completed}}/{{required}} 次', {
    completed: formatNumber(view.completed, i18n.language), required: formatNumber(view.required, i18n.language),
  }) : null;
  const message = busy ? t('签到中...') : view.kind === 'checked' ? t('今日已签')
    : failed ? t('未能确认签到结果，请稍后重试。')
      : view.kind === 'error' ? t('无法读取签到状态。')
        : view.kind === 'disabled' ? t('签到功能未启用')
          : view.kind === 'unknown' ? t('暂无法确认签到资格')
            : view.kind === 'loading' ? t('加载中…') : progress;

  return (
    <>
      <button type="button" className="sidebar-checkin-row" data-eligible={eligible}
        aria-disabled={busy || undefined} aria-describedby={statusId}
        onClick={() => {
          if (busy || (token && inFlight.current === token)) return;
          if (eligible) {
            void claim();
            return;
          }
          onNavigate();
          navigate('/profile?section=checkin');
        }}>
        <CalendarCheck size={15} aria-hidden="true" />
        <span>{t('每日签到')}</span>
      </button>
      <span className="sr-only" id={statusId} role="status">
        {eligible && !failed ? `${t('立即签到')}。 ${message ?? ''}` : message}
      </span>
    </>
  );
}
