/**
 * 成员卡片（对齐 Agent2API v3.5.1 `routing-member-card.tsx`）。
 *
 * 一个成员 = 组里的一条 (provider, model) 槽位。卡片结构照 A2A：
 *
 *   header: 把手 · 序号 · 提供商标记 · 名称/副标题(provider · model) · 参与开关 · 更多
 *
 * AIGX 差异（如实登记，不静默变形）：
 * - 成员没有独立 id，身份键 = `routeModelKey(member)`（provider + model）；
 * - 成员只到 provider × model 粒度：账号级参与名单 / 消耗顺序已随账号池
 *   整体下线删除（`RoutingMember.accounts` 等字段同步移除）。
 */
import { useTranslation } from 'react-i18next';
import { ArrowDown, ArrowUp } from 'lucide-react';
import type { RoutingMember } from '../../types/routing-profile';
import type { useRoutingDrag } from './routing-drag';
import { DragHandle, RoutingActions, RoutingProviderMark, routingOrderKey } from './routing-actions';
import { routeModelKey } from './routing-group-form';

export function RoutingMemberCard({
  groupId,
  member,
  label,
  name,
  index,
  first,
  last,
  locked,
  query,
  drag,
  onJoin,
  onMove,
}: {
  /** 所属路由组 id（供拖拽落点定位组索引） */
  groupId: string;
  member: RoutingMember;
  /** 提供商展示名（缺省 = provider id） */
  label: string;
  /** 模型展示名（缺省 = model id） */
  name: string;
  index: number;
  first: boolean;
  last: boolean;
  locked: boolean;
  /** 搜索关键字（小写）：命中时禁止排序（A2A 同口径） */
  query: string;
  drag: ReturnType<typeof useRoutingDrag>;
  onJoin(on: boolean): void;
  onMove(direction: number): void;
}): JSX.Element {
  const { t } = useTranslation();
  const key = routeModelKey(member);
  const orderLocked = locked || Boolean(query);
  return (
    <section
      data-route-sort={member.included ? key : undefined}
      data-route-node={key}
      data-route-connected={member.included ? '' : undefined}
      className={`rt-config-provider${member.included ? '' : ' is-off'}${
        drag.state?.id === key ? ' is-dragging' : ''
      }${drag.state?.target === key ? (drag.state.after ? ' drop-after' : ' drop-before') : ''}`}
    >
      <header>
        <DragHandle
          disabled={orderLocked || !member.included}
          ariaLabel={t('调整模型顺序')}
          onPointerDown={(event) => drag.start(event, 'member', groupId, key)}
          onKeyDown={(event) => routingOrderKey(event, onMove)}
        />
        <span className="rt-config-rank">{member.included ? String(index + 1).padStart(2, '0') : '—'}</span>
        <RoutingProviderMark label={label} />
        <span className="rt-provider-name">
          <b title={name}>{name}</b>
          <small title={`${label} · ${member.model}`}>{label} · {member.model}</small>
        </span>
        <label className="rt-switch" title={member.included ? t('移出本路由') : t('加入路由')}>
          <input
            type="checkbox"
            checked={member.included}
            disabled={locked}
            aria-label={t('{{model}} 参与本路由', { model: name })}
            onChange={(event) => onJoin(event.currentTarget.checked)}
          />
        </label>
        <RoutingActions
          label={t('路由成员操作')}
          actions={[
            {
              label: t('提高优先级'),
              icon: <ArrowUp size={14} aria-hidden="true" />,
              disabled: orderLocked || !member.included || first,
              onClick: () => onMove(-1),
            },
            {
              label: t('降低优先级'),
              icon: <ArrowDown size={14} aria-hidden="true" />,
              disabled: orderLocked || !member.included || last,
              onClick: () => onMove(1),
            },
          ]}
        />
      </header>
    </section>
  );
}
