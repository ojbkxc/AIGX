import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { CalendarCheck } from 'lucide-react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { api } from '../api';
import { getToken } from '../api/auth-session';
import { formatNumber } from '../lib/format';

type View = { kind: 'loading' | 'checked' | 'disabled' | 'unknown' | 'error' }
  | { kind: 'ready' | 'locked'; completed: number; required: number };

const LOADING: View = { kind: 'loading' };
const ERROR: View = { kind: 'error' };

function readView(result: Awaited<ReturnType<typeof api.checkinStatus>>): View {
  const data = result?.data;
  if (data?.enabled === false || (result?.success === false && result.message === '签到功能未启用')) {
    return { kind: 'disabled' };
  }
  if (result?.success !== true || data?.enabled !== true || typeof data.checked_today !== 'boolean') return ERROR;
  if (data.checked_today) return { kind: 'checked' };
  const { completed_calls: completed, required_calls: required, eligible } = data;
  if (typeof completed !== 'number' || !Number.isSafeInteger(completed) || completed < 0
    || typeof required !== 'number' || !Number.isSafeInteger(required) || required < 1
    || eligible !== (completed >= required)) return { kind: 'unknown' };
  return { kind: eligible ? 'ready' : 'locked', completed, required };
}

export default function SidebarCheckin({ open, onNavigate }: { open: boolean; onNavigate: () => void }) {
  const { t, i18n } = useTranslation();
  const queryClient = useQueryClient();
  const statusId = useId();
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
      const response = await api.checkinStatus({ eligibility: true, signal: controller.signal, skipAuthRedirect: true });
      if (!controller.signal.aborted && mounted.current && session === getToken()) {
        setSnapshot({ token: session, view: readView(response) });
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
      const result = await api.doCheckin({ skipAuthRedirect: true });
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

  const disabled = busy || view.kind !== 'ready';
  const progress = (view.kind === 'ready' || view.kind === 'locked') ? t('成功调用 {{completed}}/{{required}} 次', {
    completed: formatNumber(view.completed, i18n.language), required: formatNumber(view.required, i18n.language),
  }) : null;
  const message = view.kind === 'checked' ? t('今日已签')
    : failed ? t('未能确认签到结果，请稍后重试。')
      : view.kind === 'error' ? t('无法读取签到状态。')
        : view.kind === 'disabled' ? t('签到功能未启用')
          : view.kind === 'unknown' ? t('暂无法确认签到资格')
            : view.kind === 'loading' ? t('加载中…') : progress;

  return (
    <div className="sidebar-checkin">
      <div className="sidebar-checkin-details">
        <Link className="sidebar-checkin-link" to="/profile?section=checkin" onClick={onNavigate}>
          <CalendarCheck size={15} aria-hidden="true" />
          <span>{t('每日签到')}</span>
        </Link>
        <span className="sidebar-checkin-status" id={statusId} role="status">{message}</span>
      </div>
      <button
        type="button"
        className="sidebar-checkin-action"
        data-eligible={!disabled}
        disabled={disabled}
        aria-describedby={statusId}
        onClick={() => void claim()}
      >
        {busy ? t('签到中...') : view.kind === 'checked' ? t('今日已签') : t('立即签到')}
      </button>
    </div>
  );
}
