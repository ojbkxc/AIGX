# v3.7.4 账号菜单：桌面与手机验收

参照物是 [Agent2API v3.7.4 固定提交](https://github.com/aimod-cc/Agent2API/tree/ba2afa31f8b6f81df4b37682f774e7399563aa49)。AIGX 验收入口是管理员工作台的 `/channels?tab=provider-accounts`，不是已退役的账号池。

| 场景 | 上游可复核依据 | AIGX 检查点 |
|---|---|---|
| 桌面入口与列表 | [账号页源码](https://github.com/aimod-cc/Agent2API/blob/ba2afa31f8b6f81df4b37682f774e7399563aa49/desktop-tauri/ui-islands/src/islands/accounts-page.tsx)；[官方桌面截图](https://github.com/aimod-cc/Agent2API/blob/ba2afa31f8b6f81df4b37682f774e7399563aa49/assets/screenshots/accounts.png) 显示侧栏独立入口、横向工具条、分组表头、行内按钮、页脚。 | 现有工作台入口、可折叠提供商表格及列设置；不把 AIGX 工作台导航称为上游独立侧栏。桌面的状态列和模型目录保持自身数据含义。 |
| 添加第一步 | [官方截图](https://github.com/aimod-cc/Agent2API/blob/ba2afa31f8b6f81df4b37682f774e7399563aa49/assets/screenshots/add-account.png) 展示可搜索的多列卡片和返回/关闭入口；[固定版本 picker 源码](https://github.com/aimod-cc/Agent2API/blob/ba2afa31f8b6f81df4b37682f774e7399563aa49/desktop-tauri/ui-islands/src/islands/add-provider-pick.tsx) 包含「全部 / Agent / Web / API 模板 / 已建 API」，独立导入段在上游关闭。截图与源码有差异时以源码判定行为。 | 检查真实可用的类型、卡片、取消/返回、后续流程与焦点恢复。不能把没有实际保存或绑定能力的入口当作完成。逐插件登录证据另见 [来源矩阵](PLUGIN-ACCOUNT-LOGIN-SOURCE-MATRIX.md)。 |
| 手机账号列表 | [AccountsView.tsx](https://github.com/aimod-cc/Agent2API/blob/ba2afa31f8b6f81df4b37682f774e7399563aa49/desktop-tauri/mobile/src/views/AccountsView.tsx) 使用提供商分组、紧凑卡片、搜索、筛选、加载更多；[AccountSheets.tsx](https://github.com/aimod-cc/Agent2API/blob/ba2afa31f8b6f81df4b37682f774e7399563aa49/desktop-tauri/mobile/src/views/AccountSheets.tsx) 展示有依据的账号操作。 | 390px 不显示 980px 宽的桌面表格；提供商可折叠、行内动作使用同一账号/修订/禁用规则，切换布局不重复挂载授权面板。当前返回完整账号列表；不声称具有服务端分页。 |
| 手机筛选 | [AccountsFilterSheet.tsx](https://github.com/aimod-cc/Agent2API/blob/ba2afa31f8b6f81df4b37682f774e7399563aa49/desktop-tauri/mobile/src/views/AccountsFilterSheet.tsx) 使用提供商多选、状态、凭据有效期、额度与余额。 | 搜索留在页内；筛选底部弹层可多选提供商、选已有账号组/状态、重置和完成。没有数据的余额、限额不能假设为零或正常。 |
| 选择与写操作 | 上游有勾选、本页/全部结果、隐藏选择提示。 | 保留 AIGX 安全边界：被筛选隐藏的不参与批量写入；只读浏览、折叠、筛选、取消不能发出账号写请求。 |

浏览器回归：`frontend/e2e/plugin-account-menu-journey.spec.ts`，桌面及 Pixel 5 两套项目。用带精确来源的合成账号、只读 API 桩和本地构建，覆盖键盘折叠/展开、搜索空态恢复、手机卡片与筛选、取消弹窗焦点回原处。它不是生产验收、原包登录或像素级对照。以上两张官方截图均为桌面；移动端对照的是同一提交的源码，不据此声称已做手机截图比对。
