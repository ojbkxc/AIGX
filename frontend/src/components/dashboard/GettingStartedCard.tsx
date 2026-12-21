import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { CheckCircle2, Circle, KeyRound, MessageSquare } from 'lucide-react';
import './GettingStartedCard.css';

export interface GettingStartedCardProps {
  /** 是否已有一把可用密钥；undefined = 还在读取 */
  hasUsableKey: boolean | undefined;
  /** 是否已有真实调用记录；undefined = 还在读取 */
  hasRequests: boolean | undefined;
}

/**
 * 用户首页的「新手任务」卡片：两步都用真实数据判定（可用密钥、真实调用），
 * 不读本地打勾。两步都完成时不渲染，避免老用户首页多一块噪音。
 */
export default function GettingStartedCard({ hasUsableKey, hasRequests }: GettingStartedCardProps): JSX.Element | null {
  const { t } = useTranslation();
  if (hasUsableKey === undefined || hasRequests === undefined) return null;
  if (hasUsableKey && hasRequests) return null;

  const steps = [
    {
      done: hasUsableKey,
      icon: <KeyRound size={15} aria-hidden="true" />,
      title: t('创建并保存 API Key'),
      hint: t('密钥只在创建时显示一次明文，请妥善保存。'),
      to: '/keys',
      action: hasUsableKey ? t('管理密钥') : t('去创建密钥'),
    },
    {
      done: hasRequests,
      icon: <MessageSquare size={15} aria-hidden="true" />,
      title: t('发起第一次调用'),
      hint: t('可以用在线聊天，也可以用任意 OpenAI 兼容客户端。'),
      to: '/chat',
      action: t('打开聊天体验'),
    },
  ];

  const remaining = steps.filter((step) => !step.done).length;

  return (
    <section className="customer-home-card getting-started" aria-labelledby="getting-started-heading">
      <div className="getting-started-head">
        <h2 id="getting-started-heading">{t('新手任务')}</h2>
        <span className="getting-started-count">{t('还差 {{n}} 步', { n: remaining })}</span>
      </div>
      <ol className="getting-started-list">
        {steps.map((step) => (
          <li key={step.title} className={`getting-started-item${step.done ? ' is-done' : ''}`}>
            <span className="getting-started-icon" aria-hidden="true">
              {step.done ? <CheckCircle2 size={16} /> : <Circle size={16} />}
            </span>
            <div className="getting-started-body">
              <p className="getting-started-title">
                <span className="getting-started-step-icon">{step.icon}</span>
                {step.title}
              </p>
              <p className="getting-started-hint">{step.hint}</p>
            </div>
            <Link className="getting-started-link" to={step.to}>{step.action}</Link>
          </li>
        ))}
      </ol>
      <p className="getting-started-note">{t('完成情况按账户真实数据判断（可用密钥与调用记录）。')}</p>
    </section>
  );
}
