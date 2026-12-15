import { useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowDown } from 'lucide-react';
import type { TicketMessageItem, TicketItem } from '../types';
import { Button, EmptyState } from './ui';

export function ticketDate(ts: number | null | undefined): Date | null {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return null;
  const date = new Date(ts > 1e12 ? ts : ts * 1000);
  return Number.isFinite(date.getTime()) ? date : null;
}

/** The wire's is_me is relative to the ticket owner, not the current reader. */
export function ticketSpeaker(message: TicketMessageItem, admin: boolean): { own: boolean; label: string } {
  switch (message.origin) {
    case 'customer': return { own: !admin, label: admin ? '客户' : '我' };
    case 'human_support': return { own: admin, label: '人工客服' };
    case 'automated_support': return { own: admin, label: '自动处理 · 规则回复' };
    case 'ai_support': return { own: admin, label: 'AI 运维回复' };
    case 'operator_tool': return { own: admin, label: '运维工具回复' };
    default: return message.is_me === true
      ? { own: !admin, label: admin ? '客户' : '我' }
      : { own: admin, label: '客服' };
  }
}

export function needsHuman(ticket: TicketItem): boolean {
  return (!ticket.ai_pending && ticket.support_outcome === 'human_required') || ticketDate(ticket.human_requested_at) !== null;
}

export default function TicketThread({ messages, admin }: {
  messages: TicketMessageItem[];
  admin: boolean;
}): JSX.Element {
  const { t, i18n } = useTranslation();
  const logRef = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const tail = messages[messages.length - 1]?.id;
  const [unseen, setUnseen] = useState(false);

  const toLatest = () => {
    const log = logRef.current;
    if (log) log.scrollTop = log.scrollHeight;
    follow.current = true;
    setUnseen(false);
  };

  useLayoutEffect(() => {
    const log = logRef.current;
    if (!log) return;
    if (follow.current) {
      log.scrollTop = log.scrollHeight;
    } else {
      setUnseen(true);
    }
  }, [tail, messages.length]);

  return (
    <div className="tk-thread-wrap">
      <div
        ref={logRef}
        className="tk-thread"
        role="log"
        aria-label={t('工单对话')}
        aria-live="polite"
        aria-relevant="additions"
        tabIndex={0}
        onScroll={(event) => {
          const log = event.currentTarget;
          follow.current = log.scrollHeight - log.scrollTop - log.clientHeight < 64;
          if (follow.current) setUnseen(false);
        }}
      >
        {messages.length === 0 ? <EmptyState message={t('暂无消息')} /> : (
          <ol className="tk-message-list">
            {messages.map((message) => {
              const { own, label } = ticketSpeaker(message, admin);
              const stamp = ticketDate(message.created_at);
              const who = t(label);
              return (
                <li key={message.id} className={`tk-msg ${own ? 'tk-msg-me' : 'tk-msg-other'}`} aria-label={who}>
                  <div className="tk-msg-head">
                    <strong>{who}</strong>
                    {stamp && <time className="tk-msg-time" dateTime={stamp.toISOString()}>{stamp.toLocaleString(i18n.language || undefined)}</time>}
                  </div>
                  <div className="tk-msg-body">{message.message}</div>
                </li>
              );
            })}
          </ol>
        )}
      </div>
      {unseen && (
        <div className="tk-latest">
          <Button size="sm" variant="outline" onClick={toLatest}><ArrowDown size={14} aria-hidden="true" />{t('查看最新消息')}</Button>
        </div>
      )}
    </div>
  );
}
