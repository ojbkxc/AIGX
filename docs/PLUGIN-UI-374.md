# 插件中心前端对照

[Agent2API v3.7.4 固定源码](https://github.com/aimod-cc/Agent2API/tree/ba2afa31f8b6f81df4b37682f774e7399563aa49/desktop-tauri/ui-islands/src/islands) 下表中省略 plugins- 前缀和 .tsx 后缀。AIGX 入口均从 frontend/src 开始。浏览器用例使用隔离的 API 桩，只验证页面行为。

| A2A 文件与行 | AIGX 入口 | 可用范围与差距 |
| --- | --- | --- |
| rail 8–55、page 1046–1172 | pages/PluginOverview、PluginInstallations、components/plugins/PluginRail | 六类导航共用安装中心，另有安装与来源。启动异常保留说明入口，原生安装状态不能证明启动成功或失败。 |
| gallery-pane 415–520、filter-bar 33、93、toolbar 23 | components/plugins/PluginProviderGallery、pluginGalleryRows | 三种插件类别，按来源、状态、版本搜索，卡片与列表共用详情。真实目录有核验依据才标更新。 |
| cards 14–33、dialogs 33、notes 16 | pages/PluginCenter | 版本来源、权限、审批、安装、启停、回滚、卸载沿用现有接口。无独立发行说明时不生成说明。 |
| sources-pane 7、third-party-controller 29、ui-shared/plugins-unified-install.tsx 15–47 | pages/PluginCenter、components/PluginPreviewPanel | HTTPS 目录与本地文件检查。文件检查不直接安装，未支持任意远程仓库一键安装。 |
| scheduled-pane 31 | pages/PluginTasks、components/plugins/TaskInstanceWorkspace | 目录与实例管理分别进入。页面回归不代表官方原包已通过到期调度验收。 |
| collectors-pane 178、368 | pages/PluginCenter | 采集目录与详情，不扫描用户设备。 |
| settings 17、page-tools 9、49 | components/plugins/PluginMaintenanceSnapshots、pages/PluginCenter | 更新页可进入自动维护检查目录。未实现自动升级、完整启动诊断。 |
| bun-runtime-pane 43、page 1046–1172 | components/plugins/MagpieInventory | 同一画廊。仅展示契约授予的操作，缺少实际适配器时提示不可用。运行时下载、探针、切换、脚本设置未接通。 |
| pack-settings 14、pack-extras 294、pack-admin-panels 88、149 | pages/PluginProviderAccounts | 已有账号操作不等同于各供应商专属配置。专属面板未完整移植，人机验证须人工处理。 |

## 验证

- pluginGalleryRows.test.ts 检查来源、版本、归档摘要以及类别隔离。
- e2e/plugin-sweep-ui.spec.ts 覆盖分类跳转、跨来源隔离、文件检查入口与生命周期。
- e2e/plugin-workspace-navigation.spec.ts 覆盖管理权限和喜鹊入口。
- e2e/plugin-task-instances.spec.ts 覆盖任务表单与密钥写入。
