import { useTranslation } from 'react-i18next';
import type { ProviderBalanceOrders } from '../../types/routing-profile';

const families = [
  ['openai_compatible', 'OpenAI 兼容'],
  ['zai', 'z.ai'],
] as const;

export const balanceOrderText = {
  high: '余额高的优先',
  low: '余额低的优先',
} as const;

export default function ProviderConsumptionOrder({
  value,
  onChange,
  disabled,
  profilesEnabled,
}: {
  value?: ProviderBalanceOrders;
  onChange(value?: ProviderBalanceOrders): void;
  disabled?: boolean;
  profilesEnabled: boolean;
}): JSX.Element {
  const { t } = useTranslation();
  return (
    <details className="rt-state-note rt-mt10">
      <summary>{t('渠道消耗顺序')}</summary>
      <p>{t('仅在多规则档案已开启且请求使用「家内轮询」时生效，不改变供应商组之间的顺序。')}</p>
      {!profilesEnabled ? <p>{t('多规则档案关闭，已保存的余额规则暂不生效。')}</p> : null}
      {families.map(([family, label]) => (
        <label key={family} className="rt-mt10">
          <span>{t(label)}</span>{' '}
          <select
            className="form-input"
            aria-label={t('{{provider}} 渠道余额排序', { provider: t(label) })}
            disabled={disabled}
            value={value?.[family] ?? ''}
            onChange={(event) => {
              const next = { ...value };
              const choice = event.currentTarget.value;
              if (choice === 'high' || choice === 'low') next[family] = choice;
              else delete next[family];
              onChange(Object.keys(next).length ? next : undefined);
            }}
          >
            <option value="">{t('不按余额排序')}</option>
            <option value="high">{t(balanceOrderText.high)}</option>
            <option value="low">{t(balanceOrderText.low)}</option>
          </select>
        </label>
      ))}
      <p>{t('只比较同一上游地址、同一余额方案下的单 Key 渠道。DeepSeek 和 z.ai 支持使用 24 小时内同币种（USD 或 CNY）的余额。')}</p>
      <p>{t('有余额未知、过期或币种不同时，继续按原策略轮询。相同余额保留原有顺序，账号或积分到期时间未接入。')}</p>
    </details>
  );
}
