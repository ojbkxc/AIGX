import { useTranslation } from 'react-i18next';
import { EmptyState } from '../ui';
import type { RoutingPreviewState, RoutingQueueEntryItem } from '../../types';

const emptyLabels: Partial<Record<RoutingPreviewState, string>> = {
  not_declared: '没有渠道匹配该模型',
  unavailable: '有匹配渠道，但目前均不可用',
  filtered_by_profile: '当前路由规则排除了所有可用渠道',
};

const reasonLabels: Readonly<Record<string, string>> = {
  channel_disabled: '渠道已停用',
  model_not_declared: '渠道未声明该模型',
  channel_cooldown: '渠道冷却中',
  cooldown_probe_in_flight: '渠道恢复探测已在进行',
  circuit_unavailable: '渠道被断路器拦截',
  breaker_probe_in_flight: '断路器恢复探测已在进行',
  aimd_limited: '渠道受自适应限流',
  model_isolated: '该渠道的模型已隔离',
  model_cooldown: '该渠道的模型暂时冷却',
  capability_unavailable: '渠道不满足能力要求',
  provider_disabled: '提供商被当前规则排除',
  provider_not_allowed: '提供商不在当前规则名单',
  simulated_fail_first: '模拟首选失败（仅预演推演）',
};

export function PreviewEmpty({ state }: { state?: RoutingPreviewState }) {
  const { t } = useTranslation();
  return <EmptyState message={t((state && emptyLabels[state]) || '没有可用候选')} />;
}

export function PreviewExclusions({ channels }: { channels?: RoutingQueueEntryItem[] }) {
  const { t } = useTranslation();
  if (!channels?.length) return null;
  return (
    <>
      <div className="form-hint">{t('被挡在门外：')}</div>
      <ul className="rt-list rt-list--tight">
        {channels.map((channel) => {
          const label = channel.reasonCode ? reasonLabels[channel.reasonCode] : undefined;
          const reason = label ? t(label) : (channel.reason ?? '');
          return <li key={channel.id}>{reason ? `${channel.name} — ${reason}` : channel.name}</li>;
        })}
      </ul>
    </>
  );
}
