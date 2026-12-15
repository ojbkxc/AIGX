import { useTranslation } from 'react-i18next';
import { type RoutingProfiles, type RoutingProfile, type RoutingGroup, type ProfileField } from '../../types/routing-profile';
import { PROFILE_FIELD_LABELS, profileFieldText } from './profileSummary';
import { profileChanges } from './profileChanges';
import './RoutingChanges.css';
import { balanceOrderText } from './ProviderConsumptionOrder';

const GROUP_LABELS: Record<string, string> = { name: '名称', model: '模型', members: '路由成员' };

export default function RoutingChanges({ before, after }: { before: RoutingProfiles; after: RoutingProfiles }) {
  const { t } = useTranslation();
  const diff = profileChanges(before, after);
  const summarize = (values: string[]) => values.length > 5
    ? t('{{items}} 等 {{n}} 项', { items: values.slice(0, 5).join(', '), n: values.length })
    : values.join(', ') || t('（无）');
  const valueText = (value: RoutingGroup | RoutingProfile | undefined, field: string): string => {
    if (!value) return t('（无）');
    if (field === 'strategy' && value.strategy) {
      if (value.strategy === 'weighted') return t('加权随机');
      if (value.strategy === 'round_robin') return t('组内轮询');
      if (value.strategy === 'ranked') return t('多因子调度');
      if (value.strategy === 'order') return t('顺序优先');
      if (value.strategy === 'provider') return t('家内轮询');
    }
    if (field === 'sticky' && value.sticky) {
      if (value.sticky === 'auto') return t('自动');
      if (value.sticky === 'session') return t('会话内');
      if (value.sticky === 'turn') return t('每轮');
      if (value.sticky === 'off') return t('关闭');
    }
    if ('id' in value) {
      if (field === 'members') return summarize(value.members.map((member) => member.included
        ? `${member.provider}/${member.model}`
        : t('{{member}}（未加入）', { member: `${member.provider}/${member.model}` })));
      return String(value[field as keyof RoutingGroup] ?? t('继承'));
    }
    const key = field as ProfileField;
    if (value[key] == null) return t('继承');
    if (key === 'scope' && value.scope) {
      return value.scope.provider_scope === 'listed'
        ? t('仅允许：{{items}}', { items: summarize(value.scope.providers) })
        : t('全部提供商；排除：{{items}}', { items: summarize(value.scope.disabled_providers) });
    }
    return profileFieldText(value, key, t);
  };
  return (
    <div className="rt-profile-changes">
      {diff.global ? <p><strong>{t('全局默认变更会影响继承这些字段的模型。')}</strong></p> : null}
      {diff.inheritance ? <p>{t('部分继承关系将改变，请检查实际生效的档案。')}</p> : null}
      {diff.removedGroups ? <p>{t('将删除 {{n}} 个路由组。依赖这些组的请求可能改变选路。', { n: diff.removedGroups })}</p> : null}
      {diff.groupOrder ? <p>{t('路由组的顺序将改变。')}</p> : null}
      {diff.rows.length > 0 ? (
        <ul className="rt-profile-changes-list" aria-label={t('路由档案变更范围')} tabIndex={0}>
          {diff.rows.map((row) => {
            if (row.scope === 'balance') {
              const describe = (profiles: RoutingProfiles) => summarize(
                Object.entries(profiles.provider_balance_order ?? {}).map(([family, order]) =>
                  `${family}: ${t(balanceOrderText[order])}`),
              );
              return <li key="balance"><strong>{t('渠道消耗顺序')}</strong>: {describe(before)} {' → '} {describe(after)}</li>;
            }
            const layer = (source: RoutingProfiles) => row.scope === 'global' ? source.global
              : row.scope === 'group' ? source.groups.find((group) => group.id === row.id) : source.models[row.id];
            const left = layer(before);
            const right = layer(after);
            const label = row.scope === 'global' ? t('全局默认') : row.scope === 'model'
              ? t('模型：{{name}}', { name: row.name })
              : t('路由组：{{name}}', { name: row.name === row.id ? row.name : `${row.name} (${row.id})` });
            return (
              <li key={`${row.scope}:${row.id}`}>
                <strong>{label}</strong>
                {row.kind === 'added' ? <> · {t('新增')}</> : row.kind === 'removed' ? <> · {t('删除')}</> : null}
                <ul>
                  {row.fields.map((field) => {
                    const oldValue = valueText(left, field);
                    const newValue = valueText(right, field);
                    return (
                      <li key={field}>{t(GROUP_LABELS[field] ?? PROFILE_FIELD_LABELS[field as ProfileField])}
                        {': '}{oldValue === newValue
                          ? t('详细设置有变更，摘要未展开。')
                          : <>{oldValue}{' → '}{newValue}</>}
                      </li>
                    );
                  })}
                </ul>
              </li>
            );
          })}
        </ul>
      ) : !diff.groupOrder ? <p>{t('没有档案变更。')}</p> : null}
    </div>
  );
}
