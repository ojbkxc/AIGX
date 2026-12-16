import { useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import type { SalesPricingModel } from '../api/endpoints/pricing';

export const aliasPricingCatalogKey = ['pricing', 'catalog'] as const;

const MAPPING_PRICE_STATUS = {
  priced: '已定价',
  pending: '未定价',
  free: '免费',
  unlisted: '已下架',
  conflict: '待核对',
} as const;

export type AliasImpactBinding = { alias: string; target: string };

export default function AliasPricingImpact({ before, after, savedProvider }: {
  before: AliasImpactBinding | null;
  after: AliasImpactBinding;
  savedProvider?: string;
}): JSX.Element {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  // Read the pricing page's already-loaded admin snapshot; opening the editor never fetches.
  const snapshot = queryClient.getQueryState<{ sales_catalog?: SalesPricingModel[]; truncated?: boolean }>(aliasPricingCatalogKey);
  const sales = snapshot?.status === 'success' && !snapshot.isInvalidated && snapshot.data?.truncated !== true
    && Array.isArray(snapshot.data?.sales_catalog) ? snapshot.data.sales_catalog : [];
  const bindings = before ? [before, after] : [after];
  return (
    <section className="mm-alias-impact" aria-label={t('映射保存前核对')}>
      <p className="mm-dialog-note">{t('以下是已加载的售价状态，不代表保存后的路由。保存映射不会修改或复制售价；输入新对外名不会删除旧映射。')}</p>
      {bindings.map(({ alias, target }, index) => {
        const matches = sales.filter((entry) => entry.sales_model === alias
          && entry.coverage === 'saved_declared_channels_only');
        const record = matches.length === 1 ? matches[0] : undefined;
        const statusKey = record && Object.prototype.hasOwnProperty.call(MAPPING_PRICE_STATUS, record.price_status)
          ? MAPPING_PRICE_STATUS[record.price_status] : '售价状态未知';
        const exactCandidate = !!savedProvider && Array.isArray(record?.relationships) && record.relationships.some((link) =>
          link.state === 'candidate' && link.provider === savedProvider && link.upstream_model === target);
        return (
          <div key={index} className="mm-alias-preview">
            <span>{before && index === 0 ? t('保存前') : t('拟保存')}</span>
            <code>{alias}</code><span aria-hidden="true">→</span><code>{target}</code>
            <Link to={`/pricing?model=${encodeURIComponent(alias)}`}>
              {t(statusKey)}
            </Link>
            {exactCandidate && <span>{t('快照已有同目标的候选渠道')}</span>}
          </div>
        );
      })}
    </section>
  );
}
