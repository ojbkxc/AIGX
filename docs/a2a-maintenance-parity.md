# 自动维护 1:1 + parity — 差距矩阵（对照 A2A v3.7.4）

参考（只读）：`ui-shared/maintenance-panel.tsx`、`server/api/maintenance*.rs`。
注意：本轮执行环境未找到 A2A 源码目录（`D:\\tmp\\a2a-beta4`），矩阵依据 AIGX 现状与既有注释中的 A2A 对照；未能逐行复核处标「待源码复核」。

## 前端

| A2A 能力 | AIGX 现状 | 状态 |
|---|---|---|
| 页头说明 + 刷新记录 / 维护设置 | MaintenancePage 同形 | 已做 |
| 左右分栏：维护项目清单（点选联动筛选）+ 执行记录 | MaintenanceSummary / MaintenanceRecords | 已做 |
| 记录筛选：维护项 / 触发方式 / 结果 / 关键词（300ms 防抖）/ 重置 | 已做，翻页越界回退 | 已做 |
| 明细弹窗（逐项结果、原因、重试失败项 / 单项重试） | MaintenanceDetailDialog | 已做 |
| 维护设置弹窗（间隔校验、跟随软件计划、冷却） | MaintenanceSettingsDialog | 已做 |
| 20s 静默轮询 + 可见性刷新；执行中 2s 快轮询 | 已做（document.hidden 跳过） | 已做 |
| 刷新失败保留旧数据并标历史时间 | 已做，不冒充最新 | 已做 |
| 保留期/最大条数说明；不展示密钥令牌 | 来自后端 retentionDays/maxRecords | 已做 |
| AIGX 自有：插件目录快照 + 离线文件检查 | `<details className="maintenance-advanced" open>`，默认展开（e2e-browser 依赖） | 保留 |
| 逐项分类/文案细节与 A2A 逐字一致 | 待源码复核 | 待复核 |

## 后端

| 能力 | 状态 |
|---|---|
| /maintenance overview / record / run / retry / settings 接口 | 已有，前端已接 |
| 无需新增后端；无法由前端补齐的指标一律不展示（不造假数据） | 无缺口（待源码复核后再确认） |

## 守卫测试

- `frontend/src/pages/maintenance/a2a-parity-contract.test.tsx`：区块文案、轮询/防抖/历史数据语义、无伪造数据、`maintenance-advanced` 默认 `open`。
- `frontend/src/pages/scheduled/a2a-parity-contract.test.tsx`：对照 `a2a-scheduled-parity.md`，两 tab、工具栏、弹窗、降级项「禁用+原因」、运行中轮询。
- i18n：本轮未新增 UI 文案，无需新增 key。
