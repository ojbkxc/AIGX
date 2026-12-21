/**
 * 模型管理 →「模型审核」页（组 1 / 任务 #25）。
 *
 * 「供应渠道 → 模型审核」并入 /model-manage 后的落点：
 *   - 顶部：PageHeader（模型管理）+ 分区切换（模型目录 / 模型审核）；
 *   - 主体：账号级模型审核视图（筛选 / 状态 / 线路 / 抽屉审核操作）；
 *   - 底部（折叠，按需挂载）：原有账号预登记（新建/撤销）与路由网络面板，功能不丢。
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import PageHeader from '../../components/PageHeader';
import PluginAccountPreEnrollments from '../PluginAccountPreEnrollments';
import { ModelManageTabs } from './ModelManageTabs';
import ModelReviewPane from './ModelReviewPane';

export default function ModelReviewPage(): JSX.Element {
  const { t } = useTranslation();
  // 旧版面板只在展开后挂载：避免进入审核页就多拉一份账号列表/目录。
  const [legacyOpen, setLegacyOpen] = useState(false);
  return (
    <div data-testid="model-review-page">
      <PageHeader
        title={t('模型管理')}
        subtitle={t('在这里审核账号的模型草稿与公开别名、发布与下架，并查看路由可用与排除原因。')}
      />
      <ModelManageTabs active="review" />
      <ModelReviewPane />
      <details
        className="mr-legacy"
        open={legacyOpen}
        onToggle={(event) => setLegacyOpen(event.currentTarget.open)}
      >
        <summary>{t('账号预登记与路由网络')}</summary>
        {legacyOpen && <PluginAccountPreEnrollments />}
      </details>
    </div>
  );
}
