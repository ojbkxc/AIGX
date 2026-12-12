/**
 * 提供商卡片（对齐 Agent2API v3.5.1 `routing-provider-card.tsx` 的卡片面）。
 *
 * AIGX 侧这张卡承载档案参与名单（`RoutingScope.providers` /
 * `disabled_providers`），只保留**提供商/渠道级**能力：
 * 序号 · 标记 · 名称 · 参与开关 · 更多（提高/降低优先级、移出/加入）。
 *
 * 账号级能力（账号行 / 账号消耗顺序 / 分组设置 / 批量启停）已随账号池
 * 整体下线删除（`RoutingScope.account_order` 等字段同步移除）。
 */
import { useTranslation } from 'react-i18next';
import { ArrowDown, ArrowUp, Search } from 'lucide-react';
import { RoutingActions, RoutingProviderMark } from './routing-actions';

export interface RoutingProviderCardProps {
  id: string;
  /** 提供商展示名（缺省 = id；A2A provider.label） */
  label?: string;
  /** 参与中的序号（排除的传 -1 → 显示「—」） */
  rank: number;
  included: boolean;
  first: boolean;
  last: boolean;
  locked: boolean;
  onJoin(on: boolean): void;
  onMove(direction: number): void;
}

export function RoutingProviderCard({
  id,
  label,
  rank,
  included,
  first,
  last,
  locked,
  onJoin,
  onMove,
}: RoutingProviderCardProps): JSX.Element {
  const { t } = useTranslation();
  const name = label || id;
  const summary = included ? t('本层参与') : t('本层排除');
  return (
    <section
      data-route-node={id}
      data-route-connected={included ? '' : undefined}
      className={`rt-config-provider${included ? '' : ' is-off'}`}
    >
      <header>
        <span className="rt-config-rank">{included ? String(rank + 1).padStart(2, '0') : '—'}</span>
        <RoutingProviderMark label={name} />
        <span className="rt-provider-name">
          <b title={name}>{name}</b>
          <small>{summary}</small>
        </span>
        <label className="rt-switch" title={included ? t('移出本路由') : t('加入路由')}>
          <input
            type="checkbox"
            checked={included}
            disabled={locked}
            aria-label={included ? t('{{provider}} 参与本路由', { provider: name }) : t('{{provider}} 加入路由', { provider: name })}
            onChange={(event) => onJoin(event.currentTarget.checked)}
          />
        </label>
        <RoutingActions
          label={t('提供商路由设置')}
          actions={[
            {
              label: t('提高优先级'),
              icon: <ArrowUp size={14} aria-hidden="true" />,
              disabled: locked || !included || first,
              onClick: () => onMove(-1),
            },
            {
              label: t('降低优先级'),
              icon: <ArrowDown size={14} aria-hidden="true" />,
              disabled: locked || !included || last,
              onClick: () => onMove(1),
            },
            {
              label: included ? t('移出本路由') : t('加入路由'),
              disabled: locked,
              onClick: () => onJoin(!included),
            },
          ]}
        />
      </header>
    </section>
  );
}

/** 参与 / 排除两段的卡片列表（A2A 折叠区的等价形态）。 */
export function RoutingProviderList({
  included,
  excluded,
  locked,
  query,
  onJoin,
  onMove,
}: {
  included: string[];
  excluded: string[];
  locked: boolean;
  query: string;
  onJoin(id: string, on: boolean): void;
  onMove(id: string, direction: number): void;
}): JSX.Element {
  const { t } = useTranslation();
  const visible = (id: string): boolean => !query || id.toLowerCase().includes(query);
  const activeVisible = included.filter(visible);
  const excludedVisible = excluded.filter(visible);
  return (
    <div className="rt-config-listcol">
      <div className="rt-config-participants" data-route-list>
        {activeVisible.map((id) => (
          <RoutingProviderCard
            key={id}
            id={id}
            rank={included.indexOf(id)}
            included
            first={included[0] === id}
            last={included[included.length - 1] === id}
            locked={locked}
            onJoin={(on) => onJoin(id, on)}
            onMove={(direction) => onMove(id, direction)}
          />
        ))}
      </div>
      {!included.length ? (
        <div className="rt-state-note rt-state-inherit">
          <b>{t('还没有参与的提供商')}</b>
          <span>{t('「全部提供商」档下新出现的提供商自动参与；「仅加入的参与」档下需要手动加入。')}</span>
        </div>
      ) : null}
      {excludedVisible.length ? (
        <div className="rt-config-excluded">
          <div className="rt-excluded-trigger">
            <Search size={12} aria-hidden="true" />
            {t('排除的提供商')} · {excludedVisible.length}
          </div>
          <div data-route-list>
            {excludedVisible.map((id) => (
              <RoutingProviderCard
                key={id}
                id={id}
                rank={-1}
                included={false}
                first={false}
                last={false}
                locked={locked}
                onJoin={(on) => onJoin(id, on)}
                onMove={() => undefined}
              />
            ))}
          </div>
        </div>
      ) : null}
      {query && !activeVisible.length && !excludedVisible.length ? (
        <div className="rt-state-note rt-state-inherit">{t('没有匹配的提供商')}</div>
      ) : null}
    </div>
  );
}
