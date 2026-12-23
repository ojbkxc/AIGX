export const PLUGIN_PAGES = {
  // 统一插件工作区（六类 rail + 子导航）；总览/安装管理/定时任务/兼容矩阵都在其子导航直达。
  workspace: '/plugin-workspace',
  overview: '/plugin-center',
  compatibility: '/plugin-compatibility',
  system: '/plugin-system',
  center: '/plugin-installations',
  magpie: '/plugin-installations?ecosystem=magpie',
  legacyMagpie: '/magpie-plugins',
  scheduledCatalog: '/plugin-installations?kind=scheduled_task',
  scheduledTasks: '/plugin-tasks',
  checkins: '/channels/checkins',
  accounts: '/channels?tab=provider-accounts',
  preEnrollments: '/model-manage?tab=review',
  models: '/model-manage',
  routing: '/routing?tab=plugins',
} as const;
