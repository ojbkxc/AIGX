import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import './ChannelSetupGuide.css';

export type SetupStep = 'channel' | 'models' | 'price' | 'routing' | 'test' | 'launch';

const copy: Record<SetupStep, readonly [string, string]> = {
  channel: ['添加渠道', '核对上游地址和凭证，先保存供应商配置。'],
  models: ['获取模型', '先拉取模型清单，再逐个选择需要登记的模型。'],
  price: ['核对定价', '在模型行打开「定价」，确认实际对外价格。'],
  routing: ['核对路由', '核对对外模型名与渠道，使用预演查看当前配置的候选渠道。'],
  test: ['手动测试', '在模型行点「测试」，确认供应商和模型；测试可能消耗上游额度。'],
  launch: ['确认后上线', '确认价格、路由和测试结果后，再手动启用对外模型。'],
};

export function channelSetupModelsLink(channelId: string | number): string {
  return '/model-manage?' + new URLSearchParams({ channel_id: String(channelId), setup: '1' });
}

interface Props {
  initiallyOpen?: boolean;
  channelName?: string;
  actions: Partial<Record<SetupStep, ReactNode>>;
}

export default function ChannelSetupGuide({ initiallyOpen = false, channelName, actions }: Props): JSX.Element {
  const { t } = useTranslation();
  return (
    <details className="ch-setup-guide" open={initiallyOpen || undefined}>
      <summary>{t('渠道上线检查清单')}{channelName && <> · {channelName}</>}</summary>
      <p>{t('这是一份操作指引，不代表已验证或已上线。不会自动拉取、测试或启用。')}</p>
      <ol>
        {(Object.keys(copy) as SetupStep[]).map((step) => (
          <li key={step}>
            <div>
              <strong>{t(copy[step][0])}</strong>
              <span>{t(copy[step][1])}</span>
            </div>
            {actions[step]}
          </li>
        ))}
      </ol>
    </details>
  );
}
