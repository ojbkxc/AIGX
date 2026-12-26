# A2A 菜单移植：上游基准与升级验收

**上游行为基准：** [Agent2API 3.7.6，da471ec](https://github.com/aimod-cc/Agent2API/tree/da471ecf86ad15583514fb209b19762161e138e3)。版本号相同也要比较提交。**本轮起点：** AIGX `5f3609a`；本文件随账号↔模型管理这一轮更新。不表示已发版、线上部署、所有供应商均可用或全部 1:1。

本表对照的是用户在菜单里看到的内容、操作的前置条件和保存后的效果。AIGX 保留自己的存储、审批和网关权限；上游是只读行为参照，不用整目录覆盖。上游入口清单为 `desktop-tauri/ui/sidebar-layout.js`；表中上游 UI 文件简称均在 `desktop-tauri/ui-islands/src/islands/`。AIGX 页面路径集中在 [plugin-routes.ts](../frontend/src/lib/plugin-routes.ts)，管理端路由以 [router.rs](../src/app/router.rs) 为准。旧版对照见 [3.7.5 账号清单](PLUGIN-ACCOUNT-A2A-V375-MENU-CHECKLIST.md)、[3.7.4 兼容矩阵](PLUGIN-A2A-V374-FULL-GAP-MATRIX.md)。

| 上游菜单 / 操作（追踪入口） | AIGX 对应入口、行为与证据 | 不可据此宣称已移植的部分 |
|---|---|---|
| **账号**：标题、增删、分组/筛选、列设置、排序、行操作；`accounts-page.tsx`、`accounts-columns.ts`、`accounts-table-row.tsx` | `/channels?tab=provider-accounts`；`frontend/src/pages/accounts/{PluginAccountsPage,AccountTable,AccountColumns}` 对接 `/api/plugins/provider-accounts`。名称/ID、凭据状态与到期、余额窗口、同单位今日读数和行操作兼容手机；看 `plugin-account-table-layout`、`plugin-account-daily-unit-sort` 浏览器用例。 | 展示顺序不是调度优先级，未读不是零；RPM 不等于逻辑并发，单机观测不等于跨实例限额。 |
| **账号 → 添加 / 设置**：Agent、Web、API、授权、模型窗格；`add-account-modal.tsx`、`add-account-models-pane.tsx`、`accounts-settings-dialog.tsx` | `AddAccountDialog`、`LoginPanel`、`BuiltinAccountModelsPane`；发现当前插件声明的方式，显式确认后保存。见 `plugin-account-add-dialog`、`plugin-provider-accounts`。共享渠道预览只展示已保存摘要。 | 不承诺原生桌面窗口、系统凭据读取、真实供应商认证或任意账号代理；没有可信实现的选项不应伪装成可执行。 |
| **模型管理**：目录、刷新、映射、批量设置/测试；`models-page.tsx`、`models-fetch-modal.tsx`、`models-batch-test-dialog.tsx` | `/model-manage?tab=catalog` 对应 `ModelManage.tsx`、`/api/models/manage`；账号目录审核在 `?tab=review`，对应 `models/ModelReviewPane.tsx`、`/api/plugins/account-catalog`。模型目录启停与账号私有草稿分开。验收：`models-batch-test`、`plugin-account-model-registry`。 | 上游 provider 级操作不能由任意同名账号推断；私有目录关联、暂存、审核、发布、可路由、客户可用是不同状态。新增账号不自动公开模型、改价格或执行测试。 |
| **签到中心**：中心、计划、补签、记录；`checkin-page.tsx`、`checkin-center-tab.tsx`、`checkin-records-tab.tsx` | `/channels/checkins` → `frontend/src/pages/checkin/` 与 `/api/plugins/checkins`。已登记账号单独可见，只有与预登记精确匹配时显示对应记录；可查看计划、按真实能力执行。验收：`plugin-account-checkin-link`、`upstream-checkin-calendar`、`upstream-checkin-history`。 | 已登记不等于可签到；查看详情不会领用额度。供应商活动/福利展示不等于可执行，过去日期或结果未知不自动重复执行；与客户钱包签到分离。 |
| **插件**：侧栏、清单、详情、来源、检查/审批/安装、升级/回滚；`plugins-page.tsx`、`plugins-navigation.ts`、`plugins-file-install.tsx` | `/plugin-workspace` 与 `/plugin-installations` → `frontend/src/pages/plugins/`；`/api/plugins/sources`、`/api/plugins/installs`。本地包检查须对应原包；脚本停用草稿不等于启用。验收：`plugin-workspace-navigation`、`plugin-local-import`、`plugin-source-discovery`。 | 本机桌面文件夹选择与浏览器文件导入不是同一能力；不可把目录可见、安装回执、签名审查或脚本检查误写成运行成功。 |
| **插件 → 采集器；定时任务**：本地/远端目录、预览、调度/运行记录；`plugins-collectors-pane.tsx`、`scheduled-jobs-page.tsx` | `plugins/panes/{CollectorsPane,ScheduledPane}.tsx`、`ScheduledTasksPage.tsx`；`/api/plugins/collectors`、`/plugin-tasks`。验收：`CollectorsPane.test.tsx`、`plugin-task-instances`。 | Web 端不等于桌面双目标执行端；未提供的调度代理、宿主或权限不能靠前端开关实现。 |

### 如何读验证状态

- **已验证到指定边界**：AIGX `5f3609a` 的账号/签到批次本地 494 项组件、36 项桌面和手机浏览器用例通过；包括创建后出现在签到目录、同名账号不串号、空绑定不可执行，以及换代或删除后的处理。此数字不覆盖本表列出的所有运行时操作。
- **本轮新增验收**：账号↔模型管理见 `frontend/e2e/plugin-account-model-registry.spec.ts`；同名未绑定与已绑定空目录必须各回各的账号，打开可读草稿不发布。该文件的存在不等于 CI 通过，验收以对应提交上的运行记录为准。
- **部分或依赖宿主**：上表最后一列及旧清单的未核实项保留为差距。不因同名标签、同名路由或按钮可点击就改成“已完成”。

**跨页身份契约。** 注册账号按 `id + tenant_id + provider + generation` 定位；预登记 UUID 是另一个命名空间，不能用备注、模型名、当前队首或提供商名替代。签到、模型审核都读取各自索引的只读 `registry_accounts`；只有可验证的预登记和来源锁才允许关联。未绑定者应可见但不借用同名账号的模型或记录；旧链接只在关系唯一且仍有效时恢复。验收应包括新建后尚未授权的账号、空私有草稿、换代、撤销、删除、双向返回以及页面打开时没有隐藏写操作。

## 3.7.6 同基准后续补齐（账号、签到、模型、定时任务）

- 账号菜单：批量 RPM 走 native 账号的账号修订及策略修订双校验，逐账号确认回执，结果未知即停止。仅当前实例 60 秒出站尝试限速；不是 A2A 的队列等待或跨实例逻辑连接限制。
- 签到：平台计划结果页按当前登记与预登记关系显示已保存计划配置一致、不同、未配置、日历窗口优先、未关联和未知；不推断计划归属或自动继承。记录关键词在服务端保留范围内先搜索后分页，仅使用明确的当前绑定标签、账号/插件标识、日期和结果等字段，不搜索凭据、原始响应；历史仍不自动删除。
- 模型批测：同一模型管理页允许收起、显示真实进度、还原固定目标与结果；退出页面或刷新不会续跑，也不是 A2A 的持久服务端后台任务。
- 插件子页：定时任务列表和详情历史、清空后回读，区分失败与确实为空；采集器详情显示明确回执与未知状态。Web 不具备原生桌面目录、系统通知和任意任务代理执行能力。
- 验收入口：`BatchRpmPolicy.test.tsx`、`PlatformPlanCoverage.test.tsx`、`CheckinRetainedHistory.test.tsx`、`models-batch-test.spec.ts`、`ScheduledTasksPage.test.tsx`、`ScheduledPane.test.tsx`、`CollectorsPane.test.tsx`。真实隔离账本通过 `tests/e2e/plugin-lifecycle.mjs` 核验，不能由前端 fixture 测试替代。

## 3.7.6 同基准：剩余操作的进一步落地

- **模型管理 → 服务端连通性批测**：新增 `GET/POST /api/models/test-jobs` 与 `POST /api/models/test-jobs/:id/cancel`。SQLite 事务登记，单管理员可回读自己任务，仍是原管理端的连通性测试权限；显式确认固定模型目标，每项必须存在唯一可用原生渠道，未找到、多个候选或配置变化则跳过。原始渠道配置及管理员会话只在当次执行进程内，任务记录仅保留目标、渠道 ID、状态、有限数值/原因。每任务至多 12 项，按项串行，24h 之内全局至多 16 条任务，单活动任务，不自动换渠道、重试或重启续跑。停止只阻止后续派发，已发请求可能完成；失联到期限后结果区分未知与未发。服务端恢复入口读取真实回执；不支持 SQLite 的实例明确不可用。插件账号/指纹批测仍为原有页内模式；不是任意任务代理或调整上游限制。
- **签到计划 → 按账号计划分组**：`GET /api/plugins/checkins/schedule-plan-overview` 投影已保存独立账号的真实 cron/时区/开关或日历时段、平台计划关系、当前登记关联与未知状态。可从实际账号入口逐个编辑独立计划；总览本身不创建、写入、继承或运行。上游独立平台计划 ID 的多对多 CRUD 未移植，因为 AIGX 现有平台级存储按插件为键、保存和删除影响整插件，扩展时须另建互斥所有权与旧计划迁移机制。
- **签到历史**：服务端筛选后的保留历史事件总数、25/50/100 条加载尺寸、UTC 当月筛选、已知台账原因码；总数可能随保留/新增事件变化，不是完成签到次数或收益。旧后端未返回总数时仅显示已加载数量。
- **账号 → 共享供应商配置**：明确渠道 ID/读取时间/渠道记录更新时间、同租户同提供商在册关联量、相邻可信读取的可见字段差异。非原子快照、并非 CAS 或全渠道影响范围；不把密钥或隐藏配置当作未变化。原有渠道更新接口整条替换且无配置 CAS，故仍只从核实的入口进入实际渠道管理，未新增共享写接口。
- 新的验收入口包括 `PlanOverview.test.tsx`、`ModelManage.batchTest.test.tsx`、`models-batch-test.spec.ts`、`plugin-account-checkin-link.spec.ts`，以及真实隔离后端 `tests/e2e/{plugin-lifecycle,run-browser-e2e}.mjs`。证据以本次提交 CI 结果为准，真实商业供应商、桌面独占宿主和跨实例逻辑并发/多规则等待仍未验收。

## 账号真实公开资料与跨菜单显示修正

- A2A 账号列的主名/邮箱来自实际账号公开资料，而 AIGX 原列表和多个确认框只显示备注、插件来源或内部 UUID。新的管理员只读投影 `account_profiles`（账号和签到列表）、`account_profile`（单账号）、`registry_profiles`（模型审核）从**同一个已保存规范化账号的 public 对象**选取 name/displayName、nickname 和 email。账号 ID、租户、provider、revision、generation 均须吻合；与凭据明文、原始 opaque identity、整份 public 内容分离，拒绝与 secret 重叠的值。撤销、旧代次、损坏或旧格式没有可信资料时用真实登记 UUID，不从插件名或同名账号猜测，不主动登录/刷新/执行任务。
- 账号表、设置、筛选与批量目标、签到中心、模型目录使用共同展示名规则；管理员备注优先，公开资料次之，落到 UUID 仅代表缺资料。邮箱为副行，备注与真实昵称可同时核对。所有管理操作仍按精确 ID 而非名称，脱敏状态下表格和批量选中/预览使用一致序号。签到历史不会用今天的公开资料改写当时的身份。
- 余额读数仅匹配唯一账号 ID 及真实 provider；缺失或不一致是无读数，不能挪用同名账号的读数。验收入口包括 `AccountTable.test.tsx`、`PluginAccountsPage.test.tsx`、`api.test.ts`、`CheckinCenterPage.test.tsx`、`accountModelReview.test.ts`、`plugin-account-table-layout.spec.ts` 及真实隔离 `plugin-lifecycle.mjs`。真实供应商未返回公开资料时不宣称 1:1。

## 插件菜单跨页数据一致性回归（AIGX 15260e7 后续）

- 账号表的选择、行详情和批量目标跟随账号真实身份与登录代次；同代次修订保留选择，换代或删除不得把旧选择转给新账号。迟到的单账号回读不得覆盖较新的登记列表。设置写入按确认回执更新；失效或部分成功时保留待核对草稿，不重复提交不确定的操作。
- 账号查询配置与凭证分开处理：清除操作只清除指定已保存凭证，未保存的草稿不随之提交；读数与清除回执均检查目标，缺失或不匹配不显示成功。
- 签到历史深链使用记录实际的插件与预登记账号，侧栏筛选只作为返回上下文；仅登记账号的平台仍可过滤记录；不参与的账号不计自动执行，最近一次与今日状态分开；核对回执按真实验证结果展示。
- 模型审核区分公共别名整体可用与当前账号来源可用；草稿别名不借用其他发布别名的状态。真实公开昵称/邮箱可用于目录查找；无效模型目录不渲染成正常数据。
- 插件目录中同 ID 的不同来源不借用安装状态、候选版本、权限与动作目标。采集器保持按真实包 ID 聚合，但主名称优先匹配已安装版本来源，无唯一匹配则使用真实 ID；运行器读数检查安装修订和活动版本，未知不显示成 0，启用不选择仅在目录出现的版本。
- 定时任务使用同一次插件目录回执，失败的插件/实例计数显示未知。导出显式请求所显示的版本并核对草稿/已启用类型；不把另一种脚本或新版本误导出。未提供的宿主和实际供应商行为仍不在本轮验收内。
- 验收入口见账号表、设置、签到中心与历史、模型审核目录、插件中心、采集器及定时任务组件，以及对应的桌面和手机浏览器用例。正式发布和部署须另行验证。

## 每次跟进升级

1. 在独立的只读 A2A 检出上选定新提交；记下完整 SHA、版本、上一基准和此次审查的 AIGX SHA。不要只看 tag、生成的压缩包或前端文件名。
2. 列出**全部**变更，再按表定位用户路径。特别留意新增页面、重命名、移动端独立组件、服务端能力/宿主、协议、默认值与 i18n。可在本地对比（不执行上游脚本）：
   ```sh
   OLD=da471ecf86ad15583514fb209b19762161e138e3
   NEW=$(git -C ../A2A rev-parse HEAD)
   git -C ../A2A diff --find-renames --name-status "$OLD" "$NEW"
   git -C ../A2A diff --stat "$OLD" "$NEW" -- desktop-tauri/ui/sidebar-layout.js desktop-tauri/ui-islands/src desktop-tauri/mobile/src desktop-tauri/src-tauri desktop-tauri/i18n docs
   ```
3. 每项记「上游路径/版本 → AIGX 页面/API → 前置权限 → 成功、取消、失败和回读 → 证据/遗留」。按身份和状态而非原始响应外形适配；不能在当前宿主实现的标记原因，不以静态占位充数。
4. 按 AGENTS.md 分别验证组件、桌面/手机 Playwright、真实隔离后端＋环回插件、路由清单、TypeScript 和 i18n；静态产物与源码同一提交。隔离浏览器通过只说明该旅程通过，不证明真实供应商可用。需修改依赖、权限、计费、破坏性格式或上线时按仓库规则单独确认。
5. 将新 SHA、变更行、对应测试与实际 CI 链接一同提交；有未核对项就保留旧基准或注明仅覆盖哪些行。记录「提交」「CI」「正式发布」「部署」四种状态，不相互替代。
