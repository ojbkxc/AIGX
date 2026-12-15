import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { Bot } from 'lucide-react';
import { api } from '../api';
import type { TicketItem } from '../types';
import { Card } from './ui';

export type TicketQueue = '' | 'manual' | 'requested' | 'processing' | 'confirmation';

export function TicketQueues({ queue, onChange }: { queue: TicketQueue; onChange: (queue: TicketQueue) => void }) {
  const { t } = useTranslation();
  const stats = useQuery({
    queryKey: ['tickets', 'summary'],
    queryFn: async () => {
      const res = await api.ticketSummary();
      if (!res?.success || !res.data) throw new Error('Missing ticket counters');
      return res.data;
    },
    retry: false,
    refetchInterval: 30_000,
  });
  const data = stats.data;
  if (!data) return stats.isError
    ? <button type="button" className="btn btn-outline btn-sm" onClick={() => void stats.refetch()}>{t('重试分流概览')}</button>
    : null;
  const groups: [TicketQueue, string, number][] = [
    ['manual', t('人工待办'), data.manual],
    ['requested', t('其中主动转人工'), data.human_requested],
    ['processing', t('AI 处理中'), data.ai_pending],
    ['confirmation', t('等待用户确认'), data.awaiting_user_confirmation],
  ];
  return (
    <Card title={<span className="tk-meta"><Bot size={18} aria-hidden="true" />{t('工单自动处理')}</span>}
      actions={<Link to="/agent?settings=1">{t('助手设置')}</Link>}>
      <div className="tk-queue-grid">
        {groups.map(([key, label, count]) => (
          <button type="button" key={key} aria-pressed={key === queue}
            onClick={() => onChange(key === queue ? '' : key)}>
            <span>{label}</span><strong>{Number.isSafeInteger(count) ? count : '—'}</strong>
          </button>
        ))}
      </div>
      <div className="tk-summary-line">
        <span>{data.automation === 'configured' ? t('已配置 AI 自动回复')
          : data.automation === 'disabled' ? t('AI 自动回复已关闭') : t('暂未找到可用的 AI 运维模型')}</span>
        <span>{t('AI 已回复 {{total}} 单，用户随后关闭 {{closed}} 单', {
          total: data.ai_replied, closed: data.closed_by_customer_after_ai,
        })}</span>
        {stats.isError && <span role="status">{t('分流刷新失败，显示上次数据')}</span>}
        {queue && <button type="button" className="btn btn-outline btn-sm" onClick={() => onChange('')}>{t('清除筛选')}</button>}
      </div>
    </Card>
  );
}

export function TicketReview({ review }: { review: NonNullable<TicketItem['ai_review']> }) {
  const { t } = useTranslation();
  const reasons: Record<string, string> = {
    private: t('包含敏感信息或交易问题，未交给模型。'),
    high_priority: t('高优先级工单由人工处理。'),
    human_requested: t('用户已申请人工客服。'),
    not_configured: t('自动回复未启用或模型配置已变更。'),
    busy: t('自动处理队列繁忙'),
    unavailable: t('模型暂时不可用'),
    unsupported: t('没有匹配到可核实的答案。'),
    unresolved: t('用户反馈问题仍未解决。'),
    repeated: t('已提供相同指引，转人工跟进。'),
    turn_limit: t('已达自动回复轮数上限。'),
    no_evidence: t('没有找到足够的本人请求记录。'),
  };
  const topics: Record<string, string> = {
    wallet_location: t('钱包概览'), subscriptions: t('我的订阅'), checkin: t('每日签到'),
    api_docs: t('接入文档'), model_setup: t('模型配置'), request_history: t('请求日志'),
    request_failure: t('请求失败排查'), invitations: t('邀请奖励'), image_studio: t('图片生成'),
    redeem_location: t('兑换码'),
  };
  return <div className="tk-review">
    <strong>{t('自动处理记录')}</strong>
    <span>{t('已答复 {{turns}} 轮，本轮尝试 {{attempts}} 次', review)}</span>
    {review.topics?.length > 0 && <span>{review.topics.map(key => topics[key]).filter(Boolean).join(' · ')}</span>}
    {review.reason && <span>{reasons[review.reason] ?? t('需人工核实')}</span>}
  </div>;
}
