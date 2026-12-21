/**
 * 模型管理分区切换（组 1 / 任务 #25）。
 *
 * 「模型管理」唯一入口 /model-manage 下分两个视图：
 *   - 模型目录（?tab=catalog，默认）：原有模型目录（启停/映射/定价/测试）。
 *   - 模型审核（?tab=review）：原「供应渠道 → 模型审核」并入后的账号级模型审核视图。
 * URL 参数是唯一状态来源（刷新 / 浏览器返回都保留视图选择）。
 */
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import './ModelManageTabs.css';

export type ModelManageTab = 'catalog' | 'review';

export function ModelManageTabs({ active }: { active: ModelManageTab }): JSX.Element {
  const { t } = useTranslation();
  const tabs: Array<{ key: ModelManageTab; label: string; to: string }> = [
    { key: 'catalog', label: t('模型目录'), to: '/model-manage?tab=catalog' },
    { key: 'review', label: t('模型审核'), to: '/model-manage?tab=review' },
  ];
  return (
    <nav className="mm-section-tabs" aria-label={t('模型管理分区')}>
      {tabs.map((tab) => (
        <Link
          key={tab.key}
          to={tab.to}
          className="mm-section-tab"
          aria-current={active === tab.key ? 'page' : undefined}
        >
          {tab.label}
        </Link>
      ))}
    </nav>
  );
}

export default ModelManageTabs;
