/**
 * 并发请求面板（`/routing` 左栏「并发请求」项）—— 对照 A2A v3.7.4 `RoutingParallelPanel`。
 *
 * AIGX 后端目前**没有**并发多路发车（parallel）接口：`/api/routing/parallel*`
 * 不存在，`RoutingPolicy` 也没有对应字段。按本仓「不造假数据、不按钮无反应」的
 * 口径，这里只做如实说明，不放任何假开关 / 假表格。
 */
import { useTranslation } from 'react-i18next';
import { Layers } from 'lucide-react';

export default function ParallelRequestsPanel(): JSX.Element {
  const { t } = useTranslation();
  return (
    <section className="rt-parallel-panel" aria-label={t('并发请求')}>
      <div className="rt-notice rt-notice-warn" role="status">
        <p>
          {t('AIGX 后端尚未提供「并发请求」（同一请求多路发车取最快）接口与配置字段，此处不可配置。')}
        </p>
        <p className="form-hint">
          {t('现有可用的提速/容错能力：渠道权重与优先级、「多因子调度（ranked）」策略、渠道熔断与失败退避、上游托管失败策略（upstream_managed）。')}
        </p>
      </div>
      <div className="rt-parallel-panel-body" aria-hidden="true">
        <Layers size={18} />
        <span>{t('等待后端提供 /api/routing/parallel 后，这里会显示按模型启用的并发路数与补位次数。')}</span>
      </div>
    </section>
  );
}
