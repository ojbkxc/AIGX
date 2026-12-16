import { useTranslation } from 'react-i18next';
import type { SalesPricingModel, SalesPricingRelationship } from '../api/endpoints/pricing';
import { formatPriceNumber } from '../lib/pricingUnits';

function CostReadout({ cost }: { cost: SalesPricingRelationship['cost'] }) {
  const { t } = useTranslation();
  const amount = (value: number | null | undefined) =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 ? formatPriceNumber(value) : '—';
  if (!cost) return <p>{t('未知上游成本')}</p>;
  if (cost.unit_status === 'unit_independent_free') return <p>{t('已配置上游免费')}</p>;
  if (cost.price_type !== 'token' && cost.price_type !== 'count') return <p>{t('未知上游成本')}</p>;
  const allMissing = [cost.input_price, cost.output_price, cost.cache_price, cost.count_price]
    .every((value) => amount(value) === '—');
  if (allMissing) return <p>{t('未知上游成本')}</p>;
  return (
    <>
      <p>{t('上游成本单位未核实，不能计算毛利风险。')}</p>
      <dl className="mpg-source-cost">
      {cost.price_type === 'count' ? (
        <div><dt>{t('上游按次成本原值')}</dt><dd>{amount(cost.input_price)}</dd></div>
      ) : (
        <div>
          <dt>{t('上游按量成本原值')}</dt>
          <dd>{t('输入')} {amount(cost.input_price)} · {t('输出')} {amount(cost.output_price)} · {t('缓存')} {amount(cost.cache_price)}</dd>
        </div>
      )}
      {amount(cost.count_price) !== '—' && (
        <div><dt>{t('单独配置的每次成本原值')}</dt><dd>{amount(cost.count_price)}</dd></div>
      )}
      </dl>
    </>
  );
}

export default function SalesPricingRelationships({ model }: { model?: SalesPricingModel }): JSX.Element {
  const { t } = useTranslation();
  const stateLabels = {
    priced: t('已定价'),
    pending: t('未定价'),
    free: t('免费'),
    unlisted: t('已下架'),
    conflict: t('待核对'),
  };
  const count = (value: number) => Number.isSafeInteger(value) && value >= 0 ? value : '—';
  return (
    <section className="mpg-source-projection" aria-label={t('上游关联与成本')}>
      <h3>{t('上游关联与成本')}</h3>
      {!model ? <p>{t('没有可用的关联快照；渠道与成本状态未知。')}</p> : (
        <>
          <p>{t('这是已保存且声明过的渠道配置，不代表当前请求分流或实际成本。')}</p>
          <dl className="mpg-source-counts">
            <div><dt>{t('价格状态')}</dt><dd>{stateLabels[model.price_status] ?? '—'}</dd></div>
            <div><dt>{t('供应商')}</dt><dd>{count(model.provider_count)}</dd></div>
            <div><dt>{t('渠道')}</dt><dd>{count(model.channel_count)}</dd></div>
            <div><dt>{t('上游模型')}</dt><dd>{count(model.upstream_model_count)}</dd></div>
            <div><dt>{t('候选渠道')}</dt><dd>{count(model.eligible_channel_count)}</dd></div>
          </dl>
          {model.relationships.length === 0 ? <p>{t('已保存的声明中没有关联记录。')}</p> : (
            <ul className="mpg-source-list">
              {model.relationships.map((source) => (
                <li key={JSON.stringify([source.channel_id, source.routing_model, source.upstream_model])}>
                  <div className="mpg-source-title">
                    <strong>{source.channel_name}</strong>
                    <span>{source.provider}</span>
                    <span>{source.state === 'candidate' ? t('已配置候选') : t('配置中不可用')}</span>
                  </div>
                  <div className="mpg-source-route">
                    <code>{source.routing_model}</code> <span aria-hidden="true">→</span> <code>{source.upstream_model}</code>
                  </div>
                  <CostReadout cost={source.cost} />
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  );
}
