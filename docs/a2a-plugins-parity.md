# A2A v3.7.4 插件页（/plugins）1:1 对照清单（AIGX）

参照：`D:\tmp\a2a-beta4\desktop-tauri\ui-islands\src\islands\` 在本机**不存在**，故以 `docs/PLUGIN-A2A-FRONTEND-PARITY.md`、`docs/PLUGIN-A2A-V374-FULL-GAP-MATRIX.md` 及 `frontend/src/pages/plugins/docs.ts` 中记录的 A2A 口径（plugins-rail / plugins-toolbar / plugins-filter-bar / plugins-scheduled-pane）为准。未能逐行比对 A2A 源码，下表中「已做」仅指与上述文档口径一致。
AIGX 落点：`frontend/src/pages/plugins/**`。守卫测试：`frontend/src/pages/plugins/a2a-parity-contract.test.tsx`。

状态：✅ 已做 · 🟡 降级（前端诚实表达）· ❌ 需后端

| A2A 能力 | AIGX 现状 | 需要的后端 | 状态 |
|---|---|---|---|
| 六类 rail（已安装/可更新/启动异常/提供商/定时/采集）+ 移动横条 | `PluginsRail.tsx`；异常项仅计数>0 出现；计数 null 不渲染 0 | — | ✅ |
| 工具栏：插件源 / 批量检查更新 / 刷新 / 更多 / 搜索 | `PluginsToolbar.tsx`；检查更新只检查不批量安装（AIGX 需逐版本审批） | — | ✅ |
| 排序六项（最近更新/默认/已安装优先/下载量/热门度/名称） | 有；下载量/热门度/最近更新在目录无数据时禁用，不伪造排序 | 目录下载量、star、更新时间字段 | 🟡 |
| 卡片/列表视图（localStorage） | 有 | — | ✅ |
| 概览筛选（全部/提供商/定时/采集）+ 计数 | `OverviewFilterBar` | — | ✅ |
| 提供商筛选：生态/分级/仅官方推荐/安装状态 | `ProvidersFilterBar`；AIGX 增「安装状态未确认」以诚实表达未知 | — | ✅ |
| 批量管理（多选） | 有（`canBatch`） | — | ✅ |
| 定时任务 pane（任务插件目录/已安装） | `panes/ScheduledPane.tsx`；时间缺失显示「—」 | 任务实例 CRUD 见 `a2a-scheduled-parity.md` | 🟡 |
| 用量采集 pane（预览/增量扫描） | `panes/CollectorsPane.tsx` | — | ✅ |
| 插件源管理（添加/刷新/移除/目录） | 有（`DELETE /api/plugins/sources/:id` 与 `PluginsDialogs.tsx` 移除流程已实现）；无「任意仓库/包直装」 | 仓库直装 | 🟡 |
| 版本管理/升级/回滚/审批 | 有（`PluginsDialogs.tsx`） | — | ✅ |
| 运行健康/启动异常的真实判定 | 仅用安装记录与启动失败状态，不由安装推断健康 | 运行健康接口 | ❌ |
| 下载量/star/最近更新元数据 | 缺数据时显示「—」或禁用排序项 | 目录元数据 | ❌ |
| 桌面宿主本机安装 | 不在网页伪造 | 桌面宿主 | ❌ |

## 本轮闭合（前端）

- 补齐 zh / en / zh-Hant 中 `docs.ts` 里缺失的 8 条静态文案（rail 副标题 5 条、「按热门度」「全部分级」，zh-Hant 另缺「最近更新」），此前这些标签在 en / 繁体界面回退为中文原文。
- 新增守卫测试：rail 顺序、工具栏控件、无数据排序项禁用、筛选条、pane 挂载、缺失数据显示「—」、三语言 key 完整。

## 仍需后端

仓库直装、目录下载量/star/更新时间、运行健康接口、定时任务实例 CRUD（见 `a2a-scheduled-parity.md`）。
