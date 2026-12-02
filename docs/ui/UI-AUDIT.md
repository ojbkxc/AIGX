# AIGX 前端 UI 质量审计报告

> 审计范围：`D:\GitHub\AIGX\frontend`（48+ 页面 / 47080 行 .tsx；`src/components/ui/` 组件层；`src/components/chat|dashboard|routing|plugins/` 子组件）
> 技术栈：React 18 + TypeScript + Vite + Tailwind 3.4 + 自有组件层（非 shadcn）
> 方法：全量结构扫描（grep/脚本）+ 主路径/账户/系统三组深读 + 关键 P1 逐条回读源码核验
> 日期：2026-12-03 ｜ 审计员：ui-auditor ｜ 只读审计，未改 `frontend/src`

## 0. 概览

| 维度 | 问题数 | P0 | P1 | P2 |
|---|---|---|---|---|
| 1 可访问性 | 18 | 0 | 7 | 11 |
| 2 交互一致性 | 15 | 0 | 2 | 13 |
| 3 i18n | 17 | 0 | 2 | 15 |
| 4 响应式 | 4 | 0 | 0 | 4 |
| 5 体验硬伤 | 13 | 0 | 2 | 11 |
| 6 视觉一致性 | 11 | 1 | 1 | 9 |
| **合计** | **78** | **1** | **14** | **63** |

**关键结论**

1. **基础原语质量高**：`Modal.tsx`（焦点圈定/滚动锁/焦点还原/弹窗栈）、`ConfirmDialog.tsx`（Esc/焦点陷阱/异步防重/失败不静默）、`Pagination.tsx`、`EmptyState.tsx`、`Input/Select/Textarea`（useId 兜底、aria-invalid）均实现扎实。**问题主要不在原语本身，而在“采用率”** —— 页面大量手写 `modal-overlay` 绕过了 Modal 的焦点陷阱。
2. **无 P0 白屏级缺陷**，但存在 **1 个数据丢失级 P0**：`Keys.tsx` 轮换后的一次性密钥弹窗点遮罩即关闭，会永久丢失唯一可见的新密钥。
3. **暗色模式是“半成品”**：`App.css` 用 `:root[data-theme="dark"]` 变量体系，全站 `dark:` Tailwind 用法为 0；但 `NetworkLayer.tsx` 整页硬编码 73 处 `text-gray-*/bg-gray-900/text-white`，在亮色主题下彻底崩坏。
4. **日期/数字格式三套并存**：`zh-CN`(9 处)、`en-US`(1 处)、裸 `toLocaleString()`(41 处)，同一产品跨页格式漂移。
5. **“删除无确认”的原疑点经核验为误报**：Agent/Gateways/Epay 的删除均已在共享组件（SessionDrawer/Channels）或草稿行层面处理，见附录。

---

## 维度 1 · 可访问性

### P1

| 文件:行号 | 问题 | 影响 | 修复建议 |
|---|---|---|---|
| `Keys.tsx:1324` | 轮换密钥弹窗 `onClick={() => setRotatedKey(null)}` 绑在遮罩上 | 误触遮罩 → 唯一可见新密钥永久丢失（旧密钥已失效）→ Key 彻底不可用 | 移除遮罩关闭，仅“我已保存”按钮关闭（**升 P0，见维度6**） |
| `Agent.tsx:812-813` | 高危审批卡 `.agent-approval-mask` 无 `role="dialog"`/`aria-modal`/`aria-labelledby`、无 Esc、无焦点约束 | 高危写操作审批对读屏/键盘不可识别、不可达 | 加 dialog 语义 + `useDialogBehavior` + 焦点陷阱 |
| `Combobox.tsx:113-163` | input 缺 `role="combobox"`/`aria-expanded`/`aria-controls`/`aria-activedescendant`，listbox 与输入无关联 | 读屏无法感知展开态与高亮项，键盘语义残缺 | 补完整 combobox ARIA 组合 |
| `Notify.tsx:373-640` | 大量 `<label>` 无 `htmlFor`、input 无 `id`（通知表单全区） | 点标签不聚焦、读屏字段不关联 | 改用 `<Input label=…>` 或补 id/htmlFor |
| `Login.tsx:558,774` | 密码显隐按钮 `tabIndex={-1}` | 键盘用户无法切换明文密码 | 移除 tabIndex（保留 aria-label） |
| `Plans.tsx:462-467` | 编辑/删除为纯图标按钮，无 `aria-label`/`title` | AT/键盘无法识别 | 补 aria-label |
| `ModelManage.tsx:2684…3333`、`Channels.tsx:2157,2574,2641`、`Prompts.tsx:632,678`、`AccountSessions.tsx`(8 处)、`Login.tsx:701`、`Plans.tsx:477,688`、`Users.tsx:610` | 手写 `.modal-overlay`，仅靠 `useDialogBehavior` 管 Esc；该 hook **明确不做焦点陷阱**（`useDialogBehavior.ts:26-27`） | 弹窗内 Tab 逃逸到背景页，键盘用户迷失 | 统一迁移到 `Modal`/`FormDialog`（见批次 A） |

### P2

| 文件:行号 | 问题 | 修复建议 |
|---|---|---|
| `Input/Select/Textarea/PasswordInput.tsx` error/hint `<span>` | 无 `id`，输入框未设 `aria-describedby` | 生成 id 并绑定 aria-describedby |
| `PasswordInput.tsx:47-56` | 切换按钮无 `:focus-visible`（App.css 仅 `:hover`） | 补 focus-visible outline |
| `Tabs.tsx:68-92` | 有 role=tablist/tab 但缺 `aria-controls`/`tabpanel`；`.ui-tab` 无 focus-visible | 补 ARIA 关联与焦点样式 |
| `TableColumnSettings.tsx:167-174` | 拖拽把手是 `<span onPointerDown>`，不可聚焦、无键盘重排 | 改可聚焦 button + 方向键 |
| `ConfirmDialog.tsx:177-190` | 密码 `<label>` 无 htmlFor、input 无 id；`aria-labelledby` 用固定 id（嵌套会撞） | useId 生成绑定 |
| `MultiSelect.tsx:93-165` | 容器无 `aria-expanded`/`role=combobox`，点击区不可键盘聚焦 | 补 ARIA 状态 |
| `Tooltip.tsx:49-55` | `cloneElement` 无条件覆盖子元素 onMouseEnter/Leave/Focus/Blur | 合并调用原 handler |
| `Login.tsx:437-443` | error/success 提示无 `role="alert"`/`aria-live` | 加 role="alert" |
| `Login.tsx:509-522` | 登录方式切换无 `role="tab"`/`aria-selected` | 补语义 |
| `AsstComposer.tsx:270-286`、`Agent.tsx:671` | 主输入 textarea 仅 placeholder，无 aria-label | 加 aria-label |
| `Dreamland.tsx:743-770` | 卡片底部 8 个图标按钮仅 `title`、无 aria-label | 补 aria-label |

---

## 维度 2 · 交互一致性

### P1

| 文件:行号 | 问题 | 影响 | 修复建议 |
|---|---|---|---|
| `Wallet.tsx:189-221` | `load()` 对 7 个请求全部 `.catch(()=>null)`，外层 `setError` 实际成为死代码 | 网络/后端故障被静默吞掉；`epay===null` 时渲染“管理员尚未配置易支付”，用户无法判断真因 | 区分“请求失败”与“未启用”，失败走错误态/Toast |
| `Login.tsx:603` | 邮箱验证码登录的验证码框 label 写成 `t('两步验证码')`，与真正 2FA 字段（L452）同名 | 用户误以为是两步验证 | 改为「邮箱验证码」 |

### P2

| 文件:行号 | 问题 | 修复建议 |
|---|---|---|
| `Dreamland.tsx:155-161` | `removePersona` 一键删人设无确认；同页角色删除（L291）却走 ConfirmDialog | 统一走 ConfirmDialog |
| `Dreamland.tsx:322-327` | `startingId` 期间点其他卡片“开始对话”直接 return，无禁用/提示 | 全局禁用或提示 |
| `Chat.tsx:1573` | `modeDisabled` 恒 true，权限胶囊常驻禁用却可点 | 隐藏或明确标注不可用 |
| `Chat.tsx:1136-1144` | `copyMessage` 失败静默（`.catch(()=>undefined)`） | 失败 Toast |
| `Wallet.tsx:387-392,417-421` | 签到/领取失败 `addToast(msg)` 未传 `'error'` | 传 error 级别 |
| `Wallet.tsx:398` | 复制邀请链接无 textarea 回退（Plans 有） | 复用 Plans 回退 |
| `Keys.tsx:892` | `load` 失败 `tokens=[]`，错误横幅 + “暂无令牌”空态同时出现 | error 时走错误态 |
| `Settings.tsx:282/1032` | `confirmState` 声明并渲染 ConfirmDialog 但全文件无 `setConfirmState` 调用（死代码） | 移除或接真正危险操作 |
| `Users.tsx:527-530` | 状态徽标 `active ? 成功 : 禁用`，`undefined`/未知值也显示红色“禁用” | 显式判断 `=== 'disabled'` |
| `MyOrders.tsx:160,296` | 请求失败时 error 横幅与 EmptyState 同时出现 | error 时走错误态 |
| `Profile.tsx:110-121,231-245` | OAuth 解绑 / 停用 2FA 无二次确认 | 加确认 |
| `Agent.tsx:743-751` | “清空对话”直接 `clearAll()` 无确认 | 加确认/可撤销 |
| `CheckinCenter.tsx:388-392` | `autoChain` 被 `stopped` 中断仍弹“自动链完成” | 依 stopped 区分文案 |
| `Epay.tsx:100` | `handleSave` 非表单，Enter 不提交 | 包 `<form onSubmit>` |

---

## 维度 3 · i18n

### P1

| 文件:行号 | 问题 | 影响 | 修复建议 |
|---|---|---|---|
| `Wallet.tsx:269-277` | `fmtYuan` 硬编码 `¥` + `toLocaleString('zh-CN')`；额度同样写死 zh-CN | 英文/其他语言界面显示人民币符号与中文千分位 | 走 locale + 币种配置 |
| `Wallet.tsx:344,673` | 订阅售价 `¥${...toFixed(2)}` 硬编码 | 同币种问题 | 走统一 fmtYuan |

### P2

| 文件:行号 | 问题 | 修复建议 |
|---|---|---|
| 全站 | 日期/数字三套格式并存：`zh-CN`(9)、`en-US`(1: Keys.tsx:1128)、裸 `toLocaleString()`(41: Logs/Users/Profile/CheckinCenter/Agent/AccountSessions/Keys/Wallet/ModelPricePage…) | 抽共享 `formatDate/formatNumber` |
| `Logs.tsx:119-126` | `SOURCE_LABELS`（供应商调试/AI 运维/Playground…）硬编码中文，L1324 直接渲染未走 t() | 包 t()/改 i18n key |
| `Login.tsx:310-316` | OAUTH_ERRORS 七条错误文案硬编码中文 | 包 t() |
| `CheckinCenter.tsx:555-556` | `runSchedule` toast 拼接硬编码“（成功…保活…失败…）” | 包 t() 插值 |
| `Wallet.tsx:593` | 支付方式「支付宝/微信」硬编码 | 包 t() |
| `Chat.tsx:1501` | `entry.name \|\| '角色'` 硬编码 | 包 t() |
| `Plans.tsx:398,703` | `¥${...}` 硬编码 | 走 fmt |
| `MyOrders/Orders.tsx` | `toLocaleString('zh-CN')` 与 Keys 的 `en-US` 不一致 | 统一格式化 |
| `FileInput.tsx:40-58` | 按钮文案硬编码 `'选择文件'` | 走 t() |
| `zh-Hant.json` | 仅 6232 key，较 zh/en 的 7476 缺 1245 条（多为长文档/帮助文案） | 补齐或标记 fallback |
| `Wallet.tsx:739-740,915`、`Keys.tsx:866…`、`Profile.tsx:293` 等 | 日期裸 `toLocaleString()` 未传 locale | 统一格式化 |

> 注：`zh.json` 与 `en.json` key 完全对齐（各 7476，0 缺失），i18n 骨架健康；问题集中在 zh-Hant 滞后与“硬编码中文绕过 t()”。

---

## 维度 4 · 响应式

### P2

| 文件:行号 | 问题 | 影响 | 修复建议 |
|---|---|---|---|
| `Diagnostics.tsx:244,301,349` | 3 个 `dx-table` 无 `.table-wrapper`/overflow 包裹（Diagnostics.css:48 无 overflow） | 窄屏固定列宽 + 长消息溢出容器 | 包 `.table-wrapper` |
| `Dreamland.tsx:743-770` | 卡片底部一行 8 个图标按钮 | 窄屏溢出 | 换行/收纳 |
| `Wallet.tsx:852-923`、`MyOrders.tsx`、`ModelPricePage.tsx:1124-1190` | 长列表/大表无分页 | 移动端整页超长 | 接 Pagination |
| 全站表格 | 31 个 `<table>` 仅 29 个 overflow 包裹、TableShell 仅 11 页采用 | 个别表格窄屏溢出 | 统一 TableShell/table-wrapper |

---

## 维度 5 · 体验硬伤

### P1

| 文件:行号 | 问题 | 影响 | 修复建议 |
|---|---|---|---|
| `Wallet.tsx:189-221` | 7 请求 `.catch(()=>null)` 静默失败（同维度2） | 故障不可见、误报“未配置支付” | 失败态/Toast |
| `NetworkLayer.tsx:304-831` | （视觉主导，见维度6）整页硬编码暗色 | 亮色主题不可用 | 见维度6 |

### P2

| 文件:行号 | 问题 | 修复建议 |
|---|---|---|
| `Dreamland.tsx:101-119` | 全文件无 loading/skeleton；服务端同步静默、失败无提示 | 加同步中/失败提示（复用 Toast） |
| `Chat.tsx:1508-1509` | 消息区加载态为纯文本“加载中…”，非 Skeleton | 用 Skeleton |
| `Epay.tsx:160` | 加载态 `<div className="loading">纯文本</div>` | 用 Skeleton |
| `Wallet.tsx:852-923` | 订单表一次性渲染全部，无分页/虚拟滚动 | 接 Pagination |
| `ModelPricePage.tsx:1124-1190` | 非管理员模型表无分页 | 接 Pagination |
| `MyOrders.tsx:125-142,261-278` | 全量拉取订单无分页 | 加分页 |
| `ModelPricePage.tsx:584-586` | 渲染期 `setCurrency('CNY')` 纠偏 | 移到 effect/派生值 |
| `Plans.tsx:191-240` | 保存仅校验 name，price/quota/duration 允许负数/NaN | 加数值校验 |
| `Profile.tsx:123-136,299` | `load` 失败静默 `setMe(null)`，错误态无重试 | 加错误信息+重试 |
| `Keys.tsx:904` | 搜索 input 仅 placeholder 无 aria-label | 加 aria-label |
| `Wallet.tsx:515-518,852-853` | EmptyState 用 emoji（💳/🧾），与 lucide 体系割裂 | 换 lucide |

---

## 维度 6 · 视觉一致性

### P0

| 文件:行号 | 问题 | 影响 | 修复建议 |
|---|---|---|---|
| `Keys.tsx:1324` | 轮换新密钥弹窗遮罩可关闭 → 唯一可见密钥永久丢失（数据丢失级） | 用户不可恢复地失去 Key | 遮罩不关闭，仅“我已保存”按钮关闭 |

### P1

| 文件:行号 | 问题 | 影响 | 修复建议 |
|---|---|---|---|
| `NetworkLayer.tsx:304-831` | 73 处硬编码 Tailwind `text-gray-300/400/500/600`、`text-white`、`bg-gray-900/800/700`、`border-gray-700`（非 `dark:`、非变量） | 写死暗色：亮色主题下深底白字/浅灰字对比失衡，完全无视 `data-theme` | 改 `--text-main/--text-muted/--card-bg` 或 glass-* token |

### P2

| 文件:行号 | 问题 | 修复建议 |
|---|---|---|
| `App.css` 暗色体系 | `:root[data-theme="dark"]` 变量，全站 `dark:` 用法 0；纯 Tailwind 类页面无法跟随主题 | 约束：新页面只用变量/glass-* token |
| `Logs.tsx:839,844-845` | 时间线 SVG 硬编码 `#34d399`/`rgba(239,68,68,…)` | 改 CSS 变量 |
| `Prompts.tsx:726` | 静态 `style={{color:'#c0392b'}}` | 换 `var(--danger-text)` |
| `Redemptions.tsx:392` | 删除按钮 `color:'rgb(239,68,68)'` | 用 danger 变量/类 |
| `Epay.tsx:199-330` | 表单大量内联 style，L243 `rgba(99,102,241,0.12)` 硬编码 | 抽类/用 token |
| `Chat.tsx:1644-1698` | 反推角色卡抽屉大量内联 style（padding/flex/fontSize/border） | 抽类/token |
| `ModelPricePage.tsx:682-694,697-713` | 刷新按钮、错误条内联 style（gap/flexShrink） | 抽类 |
| `Agent.tsx:622-660` | 两处横幅大量内联 style | 迁 CSS 类 |
| `AccountSessions.tsx:4289-4294,5473,5533-5537,5734` | 多处内联 style（说明块、网格、弹窗 maxWidth） | 抽 CSS 类 |

> 说明：`Settings.tsx`(31)、`AccountSessions.tsx`(25)、`Epay.tsx`(24)、`Notify.tsx`(23) 为内联 style 热点；其中动态值（宽度/进度/坐标）可接受，静态视觉样式应抽类。`Login.tsx` 已完成类化（`Login.css` 存在、0 内联 style），可作为范式参考。

---

## 用户主路径专列（登录 → 梦境 → 聊天 → 钱包 → 充值 → 模型价格）

| 步骤 | 页面 | 关键问题 | 级别 |
|---|---|---|---|
| 登录 | `Login.tsx` | 验证码框 label 错写“两步验证码”(:603)；密码显隐 `tabIndex=-1`(:558,774)；OAUTH 错误硬编码(:310) | P1/P2 |
| 登录 | `Login.tsx` | 忘记密码弹窗手写 overlay 无焦点陷阱(:701) | P1 |
| 梦境 | `Dreamland.tsx` | 零加载态、同步静默失败(:101)；删人设无确认(:155)；startChat 静默 return(:322) | P2 |
| 聊天 | `Chat.tsx` / `AsstComposer` | 输入框无 aria-label；复制失败静默；权限胶囊常驻禁用 | P2 |
| 钱包 | `Wallet.tsx` | **请求全静默失败、误报“未配置支付”**(:189)；**¥/zh-CN 硬编码**(:269)；失败 Toast 当成功 | **P1** |
| 充值 | `Epay.tsx` | 标签未关联、Enter 不提交、内联 style、纯文本加载 | P2（管理员配置面） |
| 模型价格 | `ModelPricePage.tsx` | 无分页、日期/数字裸 toLocaleString、渲染期 setState | P2 |

**主路径结论**：钱包 `Wallet.tsx` 是主路径最脆弱环节（P1×2），应优先修复；登录页有两处 P1 可访问性；其余为主路径 P2 体验打磨。

---

## 建议修复批次

### 批次 A — 弹窗焦点陷阱统一（P1，可并行，建议 1 人集中做）
- 迁移 `ModelManage(7)`、`Channels(3)`、`Prompts(2)`、`AccountSessions(8)`、`Login(1)`、`Plans(2)`、`Users(1)`、`Keys(2)` 的手写 `modal-overlay` → `Modal`/`FormDialog`。
- 一次性获得 portal/z-index/滚动锁/焦点圈定/焦点还原，消除 26 处焦点陷阱缺失。
- **需同一人**：改动横跨 8 文件且模式统一，拆多人易产生样式分叉。

### 批次 B — 数据丢失 & 主题崩坏（P0/P1，2 人可并行）
- **B1（P0）**：`Keys.tsx:1324` 轮换密钥弹窗禁止遮罩关闭 —— 独立小改，1 人。
- **B2（P1）**：`NetworkLayer.tsx` 73 处硬编码暗色 → 设计 token —— 独立单文件，可与 B1 并行另一人。

### 批次 C — 主路径体验（P1，1 人，Wallet 为主）
- `Wallet.tsx`：请求失败态 + 币种/locale 化 + 失败 Toast 级别 + 分页（维度2/3/5 交叉）。
- `Login.tsx`：label 修正、密码按钮 tabIndex、OAuth 文案 t()。
- **需同一人**：Wallet 的失败态与 i18n 改动同源，避免两人抢改同文件。

### 批次 D — 可访问性原语增强（P1/P2，1 人）
- `Combobox`/`MultiSelect`/`Tabs` ARIA 补全；`Input/Select/Textarea` 的 `aria-describedby`；`PasswordInput/Tabs` focus-visible；`ConfirmDialog` useId。
- `Notify.tsx` 表单 label 关联（P1）；`Agent.tsx` 审批卡 dialog 语义。
- **需同一人**：全部落在 `components/ui/` 与共享表单，集中改可保证 ARIA 口径一致。

### 批次 E — i18n 格式化收口（P2，可并行）
- 抽 `lib/format.ts`：`formatDate/formatNumber/formatCurrency`，替换全站 41 处裸 `toLocaleString` + 1 处 `en-US`。
- 补齐硬编码中文（Logs SOURCE_LABELS、CheckinCenter、Plans、Chat、FileInput、Wallet 支付方式）。
- `zh-Hant` 补齐 1245 key 可单列（量最大，独立一人）。

### 批次 F — 体验打磨（P2，可并行，按页面分人）
- 加载态类化：`Dreamland`（零加载态）、`Chat`、`Epay` → Skeleton。
- 分页：`MyOrders`、`ModelPricePage`、`Wallet` 订单表 → Pagination。
- 二次确认：`Dreamland` 删人设、`Profile` 解绑/停 2FA、`Agent` 清空。
- 内联 style 抽类：`Chat`/`Agent`/`ModelPricePage`/`AccountSessions`（Settings/Epay/Notify 归批次 D/E）。

**并行建议**：A / B / C / D / E / F 六批彼此文件基本不重叠，可 5–6 线并行；其中 A、C、D 因“同文件多处交叉”各需固定一人，B1/B2、E、F 可按文件拆分给多人。

---

## 附录 · 误报澄清（已回读源码核验）

| 原疑点 | 核验结论 |
|---|---|
| `Agent.tsx` 删除无确认 | **误报**：删除走共享 `SessionDrawer`，`SessionDrawer.tsx:97-102` 内建 ConfirmDialog |
| `Gateways.tsx` 删除无确认 | **误报**：Gateways 仅为 tab shell，删除在 `Channels.tsx:1722`，经 ConfirmDialog(`:2638`) |
| `Epay.tsx` 删除无确认 | **误报**：仅删除未保存的草稿折扣档位行，无需确认 |
| 全站 icon-only 按钮缺 aria-label | **基本已修**：367 个 button 中仅 `SystemMonitorPanel.tsx:161` 1 处无标签；`Plans.tsx` 图标按钮为漏网 |
| `Dashboard` 加载/空态不足 | **误报**：状态收敛在 `PanelWrap`（isPending→SkeletonList / isError→重试 / 空→EmptyState） |
| `Login.tsx` 大量内联 style | **已修**：`Login.css` 存在、Login.tsx 内联 style=0 |

## 附录 · 审计局限

- 超大页面 `AccountSessions(5762)`、`PurgeConsole(4783)`、`ModelManage(3459)`、`Channels(2665)` 为**采样审计**（表格/弹窗/状态/内联热点），未逐行通读，可能存在未覆盖的局部缺陷。
- 响应式为静态代码推断，未在真机/浏览器逐页缩放验证；建议修复后由 verifier 用 Playwright mobile 视口回归。
- 暗色模式结论基于 `App.css` 变量体系 + 代码中 `dark:`/硬编码类分布推断，未做逐页截图对比。
