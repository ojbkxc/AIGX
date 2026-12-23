/**
 * GroupParallelDialog —— 路由组卡片的「并发请求 · 配置」入口（页面级挂载一份）
 *
 * A2A 的组卡片自带 `RoutingParallelTargetDialog`（routing-group-panel.tsx）；
 * AIGX 的组卡片在 `GroupEditor` 列表里逐组渲染，若每组各自挂弹窗会同时存在
 * 多份「拉取 + 保存」钩子。这里把弹窗收到页面级：组卡片只上报目标描述，
 * 数据与保存由本组件独占一个 `useParallelTargetConfig`。
 *
 * 目标键 = `group:<id>`（与后端执行面 `parallel_policy::group_target_id` 同格式）。
 */
import { useTranslation } from 'react-i18next';
import { useParallelTargetConfig } from '../../components/routing/useParallelTargetConfig';
import type { ParallelOverride } from './ParallelRequestsPanel';
import { RoutingParallelTargetDialog } from './RoutingParallelTargetDialog';
import { useState } from 'react';

export default function GroupParallelDialog({
  target,
  onClose,
}: {
  target: { id: string; kind: 'model' | 'group'; label: string; providerCount: number; accountCount: number };
  onClose(): void;
}): JSX.Element | null {
  const { t } = useTranslation();
  const config = useParallelTargetConfig(true);
  const [saveError, setSaveError] = useState('');

  if (!config.view) {
    return (
      <RoutingParallelTargetDialog
        target={target}
        settings={{
          enabled: false,
          concurrency: 2,
          refillAttempts: 4,
          refillIntervalSeconds: 0,
          spreadMode: 'queue_order',
          triggerMode: 'immediate',
          hedgeDelaySeconds: 3,
          bypassWhenStickyHit: true,
          enabledTargets: [],
          overrides: {},
        }}
        busy
        error={config.error ? t('无法读取并发请求配置：{{error}}', { error: config.error }) : t('读取并发请求配置…')}
        onSave={() => undefined}
        onClose={onClose}
      />
    );
  }

  const save = async (enabled: boolean, override: ParallelOverride | null): Promise<void> => {
    setSaveError('');
    try {
      await config.saveTarget(target.id, enabled, override);
      onClose();
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <RoutingParallelTargetDialog
      target={target}
      settings={config.view.settings}
      busy={config.busy}
      error={saveError || config.error}
      onSave={save}
      onClose={onClose}
    />
  );
}
