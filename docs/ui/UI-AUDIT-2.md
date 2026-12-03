# AIGX 前端 UI 深度审计（第二轮）

> 基线：`d9941e39`（v1.0.139）｜日期：2026-12-03｜审计员：ui-sweeper（只读审计，未改 `frontend/src`）
> 方法：① `frontend/src` 全量代码审查（三路并行深读，逐条回读源码核验）；② 真实浏览器（Playwright + `e2e/static-server.mjs` 桩）在 desktop 1280×800 / mobile 390×844 两视口对 17 个主路径页截图（亮/暗主题）；③ 对可疑布局做运行时 DOM 取证（`probe-*.json`）；④ 对最严重的数据丢失路径写了可复现实验（`probe-chat-wipe.json`）。
> 上一轮 `docs/ui/UI-AUDIT.md` 已修复项不重复报（抽样核验见 §8）。截图与探针证据都在 `docs/ui/shots-2/`。

## 0. 概览

| 维度 | 条数 | P0 | P1 | P2 |
|---|---|---|---|---|
| 1 数据安全 / 主流程破损（§1–§2） | 14 | 1 | 13 | 0 |
| 2 移动端 / 响应式（§3，截图实测） | 7 | 0 | 0 | 7 |
| 3 错误态 / 失败反馈（§4） | 7 | 0 | 0 | 7 |
| 4 表单校验 / 边界（§5） | 9 | 0 | 0 | 9 |
| 5 交互竞态 / 键盘 / 可访问性（§6） | 14 | 0 | 0 | 14 |
| 6 i18n / 文案（§7） | 3 | 0 | 0 | 3 |
| **合计** | **54** | **1** | **13** | **40** |

**本轮最重的结论**

1. **P0（数据丢失，已用运行时实验证实）**：`/chat` 在读取会话详情失败时会把空消息表写回服务端——一次瞬时 500/断网即永久清空该会话历史（实测 2 条 → 0 条，PUT body `{"messages":[]}`）。
2. **移动端有三类系统性破版**：全站页面标题被固定汉堡按钮遮住；`.dense-table` 的 30px 固定行高与“表格卡片化”相撞，多行单元格互相重叠（Logs 实测）；Keys 页在 390px 下被拉成超 2 万 px 的长页且右侧列被裁切。
3. **弹窗层级/错误通道有两处“点了没反应”**：ui `Modal`（z≥1001）内部触发的 `ConfirmDialog`（z=1000）被压在下层（模型覆盖管理删除）；用户管理的保存失败错误渲染在弹窗背后。
4. **静默失败仍在多处吞错**：日志保留天数输入 0 被静默改成 1 天并每日自动清理；分组倍率一次读取失败后保存会删除真实倍率（计费口径被静默改回 ×1）；路由总开关会覆盖未保存的分层档案草稿。

---

## 1. P0 · 数据丢失

### P0-1 聊天会话读取失败会把「空消息表」写回服务端，永久清空历史
- 文件:行号：`frontend/src/pages/Chat.tsx:460-467`（`saveActiveNow` 整表 PUT）、`:476-479`（messages 变更 500ms debounce 落库）、`:519-521`、`:545-547`（`getChatSession` 失败 `catch` 后仍 `setMessages([])`）、`:585-591`（`loadedRef.current = true; setLoading(false)`）；后端契约 `src/api/admin/openapi.rs:259`（PUT messages = “整表替换消息”）
- 问题：首启加载或 `openSession()` 拉会话详情失败时，异常被 `catch { msgs = [] }` 吞掉，代码照常 `setMessages([])`；此时 `loadedRef` 已被置 true，500ms 后的 debounce 直接 `PUT {"messages":[]}`，把服务端该会话历史整表替换为空。全程无错误提示、无重试入口。
- 影响：**一次瞬时网络错误 / 后端 5xx 即永久删除该会话全部历史**（本地无备份，不可恢复）。慢网络下切换会话时最易触发。
- 证据：`docs/ui/shots-2/probe-chat-wipe.json`（同一会话 `beforeCount: 2 → afterCount: 0`，抓到的 PUT body 为 `{"messages":[],"touch":true}`）。复现方式：播种 2 条消息 → 只让 `GET /api/chat/sessions/{id}` 返回 500 → 打开 `/chat` 等 2.5s → 再读服务端。
- 修复建议：读取失败时**不得进入持久化路径**——加 `loadError` 状态（保留旧消息或空但 `loadedRef` 不置 true、跳过 debounce），页面显示错误态 + 重试；`openSession` 增加请求代次/AbortController，丢弃过期响应。
- 级别：**P0**

---

## 2. P1 · 主流程破损 / 静默失败 / 移动端不可用

### P1-1 聊天「编辑消息」后无编辑态提示也无取消，下一次发送会静默截断会话尾部
- 文件:行号：`frontend/src/pages/Chat.tsx:1171-1181`（`beginEdit` 只回填草稿并置 `editingIndex`）、`:1420-1424`（`sendDraft` 按 `editingIndex` 执行 `slice(0, editingIndex)`）、`:772`（发送后才复位）；全文件无“编辑中”标识/取消入口（grep `editingIndex` 仅 6 处）
- 问题：点某条消息的“编辑”后，界面没有任何编辑态标识；用户放弃编辑、清空输入框改发一条全新消息时，`sendDraft` 仍以旧 `editingIndex` 截断——该消息之后的全部回复被删除后不可恢复，并随后落库。
- 影响：静默丢失一段对话；与“删除消息”有二次确认形成反差。
- 修复建议：输入区显示“正在编辑：xxx / 取消编辑”条；发送后或用户改写为新内容时复位 `editingIndex`；或仅在草稿仍等于被编辑原文时才执行截断。
- 级别：P1

### P1-2 移动端全站页面标题被固定汉堡按钮压住（截图实测，12 页全部中招）
- 文件:行号：`frontend/src/App.css:1320-1348`（`.mobile-menu-btn { position: fixed; top:12px; left:12px; width:40px; z-index:150 }`，≤767px 显示）、`App.css:1064-1069`（`.main-content { padding:16px }`，无顶部让位）
- 问题：移动端内容区从 (16,16) 起排，汉堡按钮占据 (12,12)-(52,52)，直接覆盖每页 `<h1>` 的前 2~3 个字。
- 影响：全站页面标题不可读（钱包充值→“充值”、心动梦境→“梦境”、供应商→“商”、用量日志→“与审计”、模型管理→“管理”、用户管理→“管理”、系统设置→“设置”、API 密钥→“密钥”…）。截图：`wallet-mobile.png`、`dreamland-mobile.png`、`users-mobile.png`、`channels-mobile.png`、`logs-mobile.png`、`model-manage-mobile.png`、`settings-mobile.png` 等。
- 证据：`probe-hamburger.json`（12 页：按钮 rect `x12 y12 40×40`，h1 rect `x16 y16`，完全重叠）。
- 修复建议：≤767px 给 `.main-content` 增加 `padding-top: 64px`（或给 `.page-header` 让位 56px），或把汉堡按钮放进页面流式页头而非 fixed。
- 级别：P1

### P1-3 移动端 `.dense-table` 卡片化：单元格固定 30px 高，内容溢出叠到下一格（Logs 实测）
- 文件:行号：`frontend/src/styles/density.css:17-22`（`.dense-table th, .dense-table td { height: var(--row-h) }`＝30px）、`frontend/src/App.css:2926-2966`（≤767px 把 `table/tr/td` 改成 block/grid/flex 卡片化）、`frontend/src/pages/Logs.tsx:1206`（`<table className="dense-table">`）
- 问题：桌面表格里 `height:30px` 是“最小行高”；移动端 `td` 变成 flex 网格项后 `height` 变成**固定高度**，任何两行以上内容（时间+徽标、多徽标、TOKENS 输入/输出两行）都会溢出自己的格子，压到下一行单元格上。
- 影响：`/logs` 移动端卡片里“客户端/成功/Playground 对话/TOKENS/延迟”文字互相重叠、数值不可读（截图 `crop-logs-overlap.png`，全页 `logs-mobile.png`）。同用 `dense-table` 的 MyOrders/Orders/Wallet 订单表/Redemptions/ToolsPage/NetworkLayer 同类风险。
- 证据：`probe-logs-cards.json`（每个 `td` 实测 `h=30`，而 td 内 `<div>` 位于 y+31、高 46——内容完全落在 td 盒外，与下一行 `td.y` 重叠）。
- 修复建议：移动端覆盖 `.dense-table td { height: auto; min-height: 0 }`（或把固定高度改成 `min-height`）；并给 `td` 加 `overflow:hidden`。
- 级别：P1

### P1-4 Keys 移动端：卡片化后页面超 2 万 px 高，右侧 75px 内容被裁掉且无法滚动
- 文件:行号：`frontend/src/pages/Keys.css:83-100`（`.keys-table-wrap{overflow-x:auto}`、`.keys-table{min-width:1220px; table-layout:fixed}`、`td{white-space:nowrap}`）、`frontend/src/App.css:2926-2930`（≤767px `.table-wrapper { overflow-x:hidden !important }`）、`frontend/src/pages/Keys.tsx:1044`
- 问题：14 列宽表在窄屏走通用卡片化：每张“令牌卡”约 **465px 高**（13 个字段 + 纵向堆叠的操作按钮），50 行 = 23,689px 长页（整页截图实测 29,689px）；同时 `<colgroup>` 的固定列宽（170/240/200…）仍作用于单元格，单元格实测宽 170px、右缘到 x=428，超出 390 视口并被 `overflow:hidden` 裁掉。
- 影响：API 密钥是普通用户主路径页；移动端首屏之后几乎无法浏览（超长滚动），“提供商/模型”等右侧字段被裁切且不可水平滚动（截图 `keys-mobile.png`）。
- 证据：`probe-keys-pagination.json`（`firstRowH:465`、`overflowCells[].right:428`）。
- 修复建议：Keys 移动端不该套通用卡片化——改用专用移动卡片（名称/状态/额度/操作四要素，其余折叠进详情），或允许横向滚动、去掉 `!important` 的 overflow 隐藏并让 `colgroup` 宽度在 ≤767px 失效。
- 级别：P1

### P1-5 模型管理「覆盖管理」弹窗内的删除确认框被压在下层，点击删除无任何可见反应
- 文件:行号：`frontend/src/components/ui/Modal.tsx:113`（`.ui-modal-overlay` 内联 `zIndex: 1000 + depth`，`depth` 从 1 起 ⇒ ≥1001）、`frontend/src/components/ConfirmDialog.tsx:154` + `frontend/src/App.css:831-840`（`.modal-overlay` 固定 `z-index:1000`）、`frontend/src/pages/ModelManage.tsx:2677`（覆盖管理 `Modal`）、`:2733`（行内删除 → `removeMeta`）、`:3392`（页面级 `ConfirmDialog`）
- 问题：从 ui `Modal` 内部触发的 `ConfirmDialog` 层级永远低一层，确认框被渲染在弹窗遮罩之后——用户看不到、也点不到。
- 影响：管理页「模型管理 → 覆盖管理 → 删除」点了没有反应（实际确认框在底下）；同类“Modal 内再开 ConfirmDialog”的页面都有此风险。
- 修复建议：`ConfirmDialog` 改用 ui `Modal` 原语（共享 `modalDepth` 栈），或至少让其 z-index 跟随当前弹窗栈顶 +1。
- 级别：P1

### P1-6 用户管理新建/编辑保存失败时，错误显示在弹窗背后，弹窗内无任何反馈
- 文件:行号：`frontend/src/pages/Users.tsx:294-297`（`catch` 写页面级 `setError`）、`:610-620`（`FormDialog` 未传 `error` prop）、`frontend/src/components/ui/FormDialog.tsx:114`（只在 `localError`/`error` prop 时渲染表单错误）
- 问题：`handleSave` 自己 catch 了异常，FormDialog 收不到 rejection，也不会显示页面级 error（被遮罩挡住的 ListPage 顶部错误条）。
- 影响：新建/编辑用户被后端拒绝（重名邮箱、密码策略等）时，弹窗不关、无 toast、无红字，用户反复点“保存”以为卡死。对比 Channels 的弹窗是显式把 error 渲染进弹窗的。
- 修复建议：给 `FormDialog` 传 `error={error}`，`openCreate/openEdit` 时清空。
- 级别：P1

### P1-7 日志保留天数输入 0/负数被静默改成「保留 1 天」，随后每日自动删日志
- 文件:行号：`frontend/src/pages/LogRetention.tsx:79-82`（`daysVal = days.trim()==='' ? undefined : Math.max(1, parseInt(days)||0)`；`auditDays` 同理）
- 问题：输入 `0` → `parseInt('0')||0 = 0` → `Math.max(1,0) = 1`；输入 `-5` 同样变 1；非法输入截断后也照存。保存按钮不校验、无提示。同页其它数值字段的站内惯例是“留空=不限”，用户很容易试 0。
- 影响：管理员以为关闭了按天清理，实际把请求/审计日志保留期设成 1 天，后端每日自动清理 → 不可恢复的数据删除。
- 修复建议：非空时必须为 ≥1 的整数，否则字段级报错并禁用保存；禁止 `Math.max` 静默兜底；明确「留空=不清理」。
- 级别：P1（数据删除，建议按 P0 风险优先处理）

### P1-8 分组倍率表一次读取失败后，编辑分组保存会删除真实倍率（计费被静默改回 ×1）
- 文件:行号：`frontend/src/pages/Groups.tsx:104-112`（`ratiosQuery` 失败静默为空表）、`:146`（`openEdit` 回填 `groupRatios[name] ?? 1`）、`:168-169`（`syncGroupRatio` 对 `ratio===1` 执行 `delete nextGroup[name]`）、`:200`（保存串行调用）
- 问题：倍率查询失败时 `groupRatios={}`，编辑弹窗把倍率显示成 1；用户只改描述点保存，`syncGroupRatio` 会在**新的** `getRatios()` 结果上把该分组条目删掉再整体写回。
- 影响：一次瞬时读取失败后，原本 ×2.0 的计费倍率被静默删除，全组按原价计费——属于计费数据损坏，且界面上看不出异常。
- 修复建议：倍率读取失败时显式报错并禁用倍率编辑/保存；「未读到原值」不得触发删除；只有用户明确把值改成 1 才删。
- 级别：P1

### P1-9 路由「多规则」总开关会覆盖未保存的分层档案草稿
- 文件:行号：`frontend/src/pages/Routing.tsx:292-304`（`applyPolicy` 无条件 `setProfiles(p.profiles)`）、`:445`（`toggleEnabled` 成功后 `applyPolicy(res.data)`）；接口响应含 `profiles`（`frontend/src/api/endpoints/tickets.ts:413-418` 注释与契约）
- 问题：后端 PUT `/api/routing` 返回的是服务端已保存的完整 policy（含 `profiles`）；用户改完分层档案未点保存、顺手拨总开关，本地草稿被服务端快照整体替换，`dirty` 黄标随即消失。
- 影响：未保存的全局/模型/路由组档案编辑静默丢失；同页「重新读取」在 dirty 时反而有确认，行为不一致。
- 修复建议：`applyPolicy` 在 `dirty` 时只同步 `enabled` 等标量、保留本地 profiles；或开关前复用 dirty 确认。
- 级别：P1

### P1-10 账号池「账号设置 / 批量导入」弹窗的校验与保存错误不可见（写在被遮罩挡住的页顶）
- 文件:行号：`frontend/src/pages/AccountSessions.tsx:1496-1625`（`handleSave`/`handleBulk` 全部 `setError`）、`:3887`（页面级唯一 `{error && …}` 渲染）、`:4732-4753`（账号设置 `Modal`，footer 只显示 `limiterError`）、`:5402-5416`（批量导入 `Modal`）
- 问题：表单校验错误（“该供应商需要填写上游地址”“余额阈值必须是大于 0 的数字”“请粘贴至少一条凭证”）与请求失败都写进页面级 `error`，而弹窗 body/footer 不渲染它；`Modal` 遮罩覆盖整页。
- 影响：管理员在弹窗内反复提交，按钮从「保存中…」恢复但无任何提示，误以为已保存。
- 修复建议：把表单错误渲染进弹窗（复用 FormDialog 的 `error` 通道），页面级 error 只保留列表加载错误。
- 级别：P1

### P1-11 破甲控制台「预览」在空样例输入后锁死，本页生命周期内预览永久失效
- 文件:行号：`frontend/src/pages/PurgeConsole.tsx:2177-2191`（先置 `previewingRef.current=true`，`parsed.length===0` 分支只 toast 后 return）、`:2228-2230`（复位只在后续 try/finally 内）
- 问题：任何解析不出消息的输入（空串、纯空白、无内容行）都会让锁泄漏；此后每次点「预览」都在 `:2178` 的守卫处静默返回。
- 影响：用户输错一次后，预览/「试」按钮全部失效且无反馈，只能刷新整页。
- 修复建议：把置位放进 `try/finally` 包住整个函数体，或校验通过后再置位；早退分支显式复位。
- 级别：P1

### P1-12 签到「成长任务」逐条领取会覆盖任务树：树消失并误报「全部完成」
- 文件:行号：`frontend/src/pages/checkin-sections.tsx:218-226`（查询与领取共用结果键 `${id}:growth`）、`:539`（领取 `runBenefit(id,'growth',{code},…)`）、`:97-100`（`upstreamTasks` 只认 `data.tasks`）、`:725-728`（badge 用 `pending` 判定“全部完成”）；后端 `src/checkin/benefits/growth.rs:156-160`（claim 响应体 `with_data(body)`，不含 tasks）
- 问题：领取结果覆盖同键查询结果；`upstreamTasks()` 取不到 `tasks` → `growthDetail()` 返回 null（整个任务树消失），徽标 `pending=0` 直接落到“全部完成”。
- 影响：点任一条「领取」后任务列表立即消失、状态徽标错误宣称全部完成（实际只领了一条）。
- 存疑：若上游 claim 响应恰好内嵌 `data.tasks` 则不触发；按当前后端实现（原样透传上游 claim body）判断不会。
- 修复建议：领取结果用独立键，或领取成功后重查任务树再合并展示。
- 级别：P1

### P1-13 移动端抽屉遮罩 `aria-hidden="true"` 把整个 dialog 从无障碍树移除
- 文件:行号：`frontend/src/components/ui/MobileDrawer.tsx:85-96`
- 问题：`<div class="mobile-drawer-overlay" aria-hidden="true">` 包住 `<aside role="dialog" aria-modal="true">`；`aria-hidden` 作用于整棵子树，抽屉内所有导航/按钮对读屏不可见（焦点虽被移入，读屏读不到任何内容）。
- 影响：移动端侧栏导航、Agent 设置抽屉、运行信息抽屉对屏幕阅读器用户完全不可达，属阻断性 a11y 缺陷。
- 修复建议：把 `aria-hidden` 只放到纯背景层，或移除该属性仅保留点击关闭。
- 级别：P1

---

## 3. P2 · 移动端 / 响应式

### P2-1 用户管理工具栏不换行：390px 下「+ 新建用户」被压成竖排按钮（46×121px）
- 文件:行号：`frontend/src/pages/Users.tsx:417-423`（toolbar 包裹 div `display:flex; gap:8` 无 `flexWrap`，搜索框内联 `width:220`）、`:448`（Button）
- 问题：卡片内容宽 318px，子项总宽 ≈352px；flex 收缩把按钮压成 46px 宽，中文逐字换行。
- 证据：`probe-users-mobile.json`（button 46×121）、`crop-users-button.png`、`users-mobile.png`。
- 修复建议：工具栏 `flexWrap:'wrap'`，窄屏搜索框 `width:'100%'`。
- 级别：P2

### P2-2 供应商页头：桌面标题与描述挤在同一行零间距；移动端描述被 flex-basis 撑成 320px 高空白
- 文件:行号：`frontend/src/pages/Gateways.tsx:86-89`（PageHeader 无 `forceLeftWrapper`，h1/p 成为 flex 兄弟）、`frontend/src/pages/Gateways.css:19-21`（`.gw-header p { flex: 1 1 320px }`）
- 问题：桌面 h1 与长描述同行起步、首行紧贴标题（crop-channels-header.png）；≤767px 列方向下 `flex-basis:320px` 变成高度，实测 `<p>` 高 320px、文字仅 ~90px，页头留下约 200px 空白（crop-channels-top.png）。
- 证据：`probe-channels-layout.json`（p y=56 h=320；tab shell y=396）。
- 修复建议：用 PageHeader 左侧 wrapper（`forceLeftWrapper`）让 h1+p 竖排；移动端 `flex: none`。
- 存疑：桌面端“标题与描述同行”可能是有意的紧凑页头（但零间距、首行贴字观感明显受损）；移动端 320px 高度为确定性缺陷。
- 级别：P2

### P2-3 Dashboard 移动端排行榜表格右侧列需要横向滑动，无任何提示
- 文件:行号：`frontend/src/components/dashboard/TrendPanels.tsx`（top-rank-table）、`App.css` `.section-card-body` 滚动容器
- 问题：390px 下表格宽 549px，装进 356px 容器，仅靠触屏横向滑动查看“消费/TOKEN”列，无渐变/滚动条提示（桌面/移动截图对比可见列被裁）。
- 证据：`probe-dashboard-mobile.json`（table 549px / 容器 356px，`section-card-body` scrollW 569）。
- 修复建议：移动端隐藏次要列或加右侧渐隐提示。
- 级别：P2

### P2-4 签到记录表没有横向滚动容器，移动端右侧列被卡片直接裁掉
- 文件:行号：`frontend/src/pages/checkin-records.tsx:445`（`<table className="ck-table">` 未包 `.table-wrapper`）、`frontend/src/pages/CheckinCenter.css:37-58`（固定列宽 ~950px）、`.card{overflow:hidden}`
- 影响：390px 下“结果/说明”列不可见且无法滚动。
- 修复建议：包 `.table-wrapper` 或按优先级隐藏次要列。
- 级别：P2

### P2-5 心动梦境移动端卡片操作区拥挤，「开始对话」在黑色胶囊内折成两行
- 文件:行号：`frontend/src/pages/Dreamland.tsx:743-770`（卡片底部 8 个图标按钮 + 开始按钮一行）
- 影响：390px 下主 CTA 文字 “开始对/话” 换行，按钮高度不齐（dreamland-mobile.png）。
- 修复建议：窄屏收成“开始对话”整行 + 溢出菜单。
- 级别：P2

### P2-6 「套餐列表」头部「创建套餐」出现两个加号（图标 + 文案自带 “+”）
- 文件:行号：`frontend/src/pages/Plans.tsx:376`（`<Button><Plus size={14}/> {t('+ 创建套餐')}</Button>`）
- 证据：`crop-products-header.png`（渲染为 “+ + 创建套餐”）。
- 修复建议：文案去掉 “+ ” 或移除图标。
- 级别：P2

### P2-7 系统资源面板「运行时间」把巡检时间戳当秒数，恒显示约 20700d
- 文件:行号：`frontend/src/components/SystemMonitorPanel.tsx:29`（`uptime: raw.last_check_at`）、`:179`（`运行时间: ${formatDuration(metrics.uptime)}`）、`src/api/admin/network.rs:331`（`last_check_at: Utc::now().timestamp()`）
- 影响：CPU 卡恒显示类似 “运行时间: 20700d”，运维据此判断 uptime 完全失真。
- 修复建议：改用真实 uptime 字段，或展示“上次检查时间”。
- 级别：P2

---

## 4. P2 · 错误态 / 失败反馈

### P2-8 个人仪表盘取 `/users/me` 失败时配额显示为 0 / 未设限额，无错误态
- 文件:行号：`frontend/src/pages/Dashboard.tsx:125`（`usePersonalMe`）、`:178-179`（`me?.used_quota ?? … ?? 0`）、`:330`（QuotaCards 未接 query 状态）；`src/components/dashboard/QuotaCards.tsx:16-47`（无错误/加载分支）
- 影响：接口故障时普通用户看到“已用配额 0 / 未设限额”，与真实数据不可区分，也可能误以为额度被清空/无限。
- 修复建议：把 `meQ.isError/isPending` 传入，错误显示横幅+重试。
- 级别：P2

### P2-9 工单列表失败时错误横幅与「暂无工单」空态同现，且错误不会清除
- 文件:行号：`frontend/src/pages/Tickets.tsx:174-178`（只在 isError 时 setError）、`:355`（横幅）、`:460-464`（列表只有 loading/空态分支）
- 影响：用户同时看到“报错”和“没有工单”，恢复后旧错误仍常驻。
- 修复建议：isError 单独渲染错误态（带重试），成功后清空。
- 级别：P2

### P2-10 Keys 页同一错误横幅渲染两次
- 文件:行号：`frontend/src/pages/Keys.tsx:978`（页顶横幅）、`:1024-1028`（卡内错误态+重试）
- 影响：同一错误出现两处。
- 修复建议：保留带重试的卡内错误态。
- 级别：P2

### P2-11 安全事件页错误条永不消失，成功响应后仍挂着
- 文件:行号：`frontend/src/pages/Security.tsx:174-183`（只 set 不清）、`:228`（常驻渲染）
- 影响：网络抖一次后永久显示“出错 + 有数据”的矛盾界面。
- 修复建议：isSuccess 时清空，或提供关闭/重试。
- 级别：P2

### P2-12 系统监控首次加载失败后面板整块消失，无错误提示、无重试
- 文件:行号：`frontend/src/components/SystemMonitorPanel.tsx:114-124`（catch 仅 console.error）、`:135-150`（`metrics===null` 时 `return null`）
- 影响：“安全 → 系统资源”卡在接口抖动后永久空白，直到整页刷新。
- 修复建议：加 error 状态 + 重试，失败保留上次数据。
- 级别：P2

### P2-13 「价格同步」加载失败被静默当成“未启用”，且保活 Tab 下无法自愈
- 文件:行号：`frontend/src/pages/Products.tsx:66-78`（`loadPriceSync` catch 空实现）、`:166-172`（失败与未启用共用空态，无重试，保存表单只在 `priceSync` 非空时渲染）；`src/components/ui/TabPageShell.tsx:78`（keepAlive 默认 true）
- 影响：一次接口抖动后，管理员在本页永远无法重新配置价格同步，只能整页刷新；并把“加载失败”误报成“未启用”。
- 修复建议：区分失败/未启用，失败给重试；未配置时也渲染默认表单。
- 级别：P2

### P2-14 工具页安装目标探测失败被吞：已安装服务显示「安装」且「卸载」永久禁用
- 文件:行号：`frontend/src/pages/ToolsPage.tsx:59-71`（catch 一律 `return [key, []]`）、`:202-204`（installed 由 targets 派生）、`:258`（卸载 `disabled={installed===0}`）
- 影响：探测瞬时失败后无法卸载/正确更新，且无任何说明。
- 修复建议：区分“探测失败”与“未安装”，失败行给重试。
- 级别：P2

---

## 5. P2 · 表单校验 / 边界

### P2-15 注册页用户名已占用仍允许提交
- 文件:行号：`frontend/src/pages/Register.tsx:146-151`（显示“✗ 已占用”）、`:167-215`（handleSubmit 不检查 `usernameStatus`）
- 影响：用户白填一遍表单，提交失败错误显示在页顶而非字段旁。
- 修复建议：`taken/checking` 时拦截并定位到用户名字段。
- 级别：P2

### P2-16 易支付「显示/隐藏商户密钥」按钮缺 `type`，点击会顺带提交并保存整份支付配置
- 文件:行号：`frontend/src/pages/Epay.tsx:210-213`（`<form onSubmit={handleSave}>`）、`:240-245`（按钮无 `type`，默认 submit）、`:111-112`（`price: Number(cfg.price)`，清空即 0）
- 影响：只想核对密钥，却把当前（可能半填的）配置写回；`price` 空值会被保存成 0，影响全站额度↔元折算。
- 修复建议：加 `type="button"`；price/min_topup 做正数校验。
- 级别：P2

### P2-17 渠道权重/优先级空值或异常值被 `parseInt || 1/0` 静默兜底，负数原样提交
- 文件:行号：`frontend/src/pages/Channels.tsx:1519-1520`（`parseInt(...) || 0 / || 1`）、`:1741-1754`（行内编辑只查 isNaN）
- 影响：想设权重 0（摘流）实际变 1；负数直接下发。
- 修复建议：保存前显式校验整数与下限，字段级报错。
- 级别：P2

### P2-18 模型映射编辑器：重复源/空目标只告警仍可保存，前一条映射被静默覆盖
- 文件:行号：`frontend/src/components/ModelMappingEditor.tsx:47-54`（`rowsToObj` 后者覆盖前者）、`:78-87`（dups 只 `setJsonError` 仍 `onChange`）
- 影响：管理员以为配了两条，实际只剩一条；空目标同样提交。
- 修复建议：存在重复/空目标时禁用保存并定位到行。
- 级别：P2

### P2-19 模型测试弹窗运行中可点遮罩关闭（关闭按钮却禁用），拖选文本也会误关
- 文件:行号：`frontend/src/components/ModelTestDialog.tsx:217`（overlay `onClick={onClose}`）对比 `:372`（关闭按钮 `disabled={running}`）
- 影响：测试中误点/拖选直接关窗，结果层丢失。
- 修复建议：running/结果层打开时禁用遮罩关闭；用 mousedown 起点判定。
- 级别：P2

### P2-20 模型抽屉：切 Tab / ↑↓ 切模型会丢弃未保存的计价草稿；删除定价/映射无确认
- 文件:行号：`frontend/src/components/ModelDrawer.tsx:671-675`（Tab 条件渲染，切走即卸载）、`:411-421`（PricingTab 在 model 变化时重置）、`:536-538`（删除定价直接执行）、`:152-160/189`（删除映射直接执行）
- 影响：算价到一半切模型回来全丢；抽屉里的破坏性操作与列表页（有 ConfirmDialog）口径不一致。
- 修复建议：草稿提升到抽屉层或离开确认；删除操作加二次确认。
- 级别：P2

### P2-21 新建自定义提供商命中重复时，唯一的「仍要新建」按钮藏在折叠的「账号设置」里
- 文件:行号：`frontend/src/components/AddAccountDialog.tsx:686`（错误让用户点上方“仍要新建”）、`:1634`（`<details class="add-advanced">` 默认折叠）、`:1658-1670`（按钮在 details 内）
- 影响：用户按提示也找不到按钮，只能放弃（新用户创建自定义上游的必经路径）。
- 修复建议：把重复警告条移到提交区，或错误文案内直接给按钮。
- 级别：P2

### P2-22 用户列表请求无序号守卫，慢网络下快速翻页/筛选会显示过期页数据
- 文件:行号：`frontend/src/pages/Users.tsx:195-213`（load 无 seq/abort）、`:181-184`（page/size/keyword 变更即重发）
- 影响：分页器显示第 3 页、内容是第 2 页；据此禁用/删除会作用到错误对象。
- 修复建议：自增 seq 或 AbortController，只接受最后一次响应。
- 级别：P2

### P2-23 Keys「查看全部用户/只看自己的」切换无请求代次保护
- 文件:行号：`frontend/src/pages/Keys.tsx:421-457`（load 无取消）、`:460-467`（切换立即再发）
- 影响：标题与列表口径可能不一致（显示“我的令牌”但内容是全员）。
- 修复建议：load 带代次 token，过期响应丢弃。
- 级别：P2

---

## 6. P2 · 交互竞态 / 键盘 / 可访问性

### P2-24 聊天首启加载期间输入区/新对话可交互，加载完成会整体覆盖用户操作
- 文件:行号：`frontend/src/pages/Chat.tsx:490-593`（首启加载完成后 `persistSessions(list)/setActiveId/setMessages`）、`:1615-1647`（composer 始终渲染，`canSend` 不含 `loading`）、`:1506-1514`（AsstSidebar `disabled={busy||historyBusy}` 不含 loading）
- 影响：慢网络下首启期间新建会话/发送，随后被首启结果覆盖：新会话从列表消失、提问被替换。
- 修复建议：首启完成前禁用新对话与发送，或加载结果返回时检测用户已操作则不覆盖。
- 级别：P2

### P2-25 切换会话请求无代次/最后点击校验，响应乱序且失败静默成空对话
- 文件:行号：`frontend/src/pages/Chat.tsx:962-997`（openSession 无序号；catch → msgs=[]）
- 影响：左侧高亮与消息内容不一致；读取失败展示空白对话且无错误/重试（配合 P0-1 还会覆盖落库）。
- 修复建议：与 P0-1 一并修：请求代次 + 失败错误态。
- 级别：P2

### P2-26 SSE 错误帧在收尾时被改回 `done`：失败轮次显示“完成”，重试入口消失
- 文件:行号：`frontend/src/pages/Chat.tsx:866-869`（error 帧置 error）、`:881-888`（收尾无条件置 done）；`frontend/src/components/chat/AsstMessages.tsx:182,237-247`（仅 `toolState==='error'` 且无工具卡时渲染“生成失败+重试”）
- 影响：带工具调用的失败轮次工具卡显示绿色“完成”；普通失败轮次不再出现重试条。
- 修复建议：用 ref 记录本轮是否收到错误帧，收尾时保持 error。
- 级别：P2

### P2-27 消息编辑框 Enter 未判 IME 组词，中文选词回车直接重发
- 文件:行号：`frontend/src/components/chat/ChatBubble.tsx:61-66`（无 `isComposing` 判断）；对照 `frontend/src/components/chat/AsstComposer.tsx:281` 有判断
- 影响：调试视图编辑中文消息时，选词回车即提交截断。
- 修复建议：补 `!e.nativeEvent.isComposing`。
- 级别：P2

### P2-28 助手设置抽屉无 Esc / 焦点陷阱；「编辑系统提示词」弹层点遮罩即丢弃草稿
- 文件:行号：`frontend/src/components/chat/AsstSettingsDrawer.tsx:152-158`（role=dialog 无键盘处理）、`:357-359`（prompt 弹层遮罩 onClick 关闭）、`:367-373`（promptDraft 仅内存）
- 影响：键盘用户 Tab 跑到背景页、Esc 关不掉；长时间编写的系统提示词误点遮罩即丢失。
- 修复建议：加 Esc/焦点循环；编辑弹层 dirty 时遮罩关闭需确认。
- 级别：P2

### P2-29 全局 `useListKeyboard` 的 Enter 拦截会劫持行内按钮
- 文件:行号：`frontend/src/hooks/useListKeyboard.ts:61-78`（只排除输入框，Enter 无条件 `preventDefault` 转去 `onEnter(activeIndex)`）
- 影响：鼠标悬停过某行后再用键盘在行内按钮上按 Enter，会打开“编辑”弹窗而不是触发按钮。
- 修复建议：target 为 button/a/[role=button] 时不拦截。
- 级别：P2

### P2-30 心动梦境：删除已勾选角色后勾选条不清洗，按钮可点但静默无响应
- 文件:行号：`frontend/src/pages/Dreamland.tsx:366-378`（remove 不动 `pickedIds`）、`:405-407`（startGroupChat 重新 filter 后不足 2 静默 return）、`:729-740`（计数/按钮用 `pickedIds.length`）
- 影响：显示“已选 2 位角色”、按钮可用，点击无任何反应。
- 修复建议：删除时同步移除；不满足人数时 toast 并禁用。
- 级别：P2

### P2-31 AI 运维会话创建失败时，已输入内容被清空且不可恢复
- 文件:行号：`frontend/src/pages/Agent.tsx:403`（先 `setInput('')`）、`:419-424`（创建失败只 setBusy/setError 后 return）
- 影响：长指令白写；错误条只说明“创建会话失败”。
- 修复建议：失败分支恢复 `setInput(text)`，或成功后再清空。
- 级别：P2

### P2-32 插件批量操作轮询不判卸载；空批次会空转 300 轮约 7.5 分钟并锁死确认框
- 文件:行号：`frontend/src/components/plugins/PluginManagerPage.tsx:805-822`（循环条件 `latest.length>0 && every(!active)`，无 mounted/取消检查）
- 影响：空操作列表要等 300×1.5s；离开页面后仍持续请求；批量卸载确认框长时间不可取消。
- 修复建议：空列表立即结束；每轮检查 mounted；确认只等待提交。
- 级别：P2

### P2-33 签到自动链异常被空 catch 吞掉：进度条停在半途，无失败提示
- 文件:行号：`frontend/src/pages/CheckinCenter.tsx:370-407`（关键 `:403-405` 空 catch）
- 影响：中途 500/断网后界面留下静止进度条，既不显示“已停止”也无原因。
- 修复建议：catch 中置 `stopped:true` 并 toast error，或清空进度条。
- 级别：P2

### P2-34 签到分区筛选计数用“全量完成数”对比“已限定供应商总数”
- 文件:行号：`frontend/src/pages/checkin-sections.tsx:370-381`（`sectionTotal` 按 provider 过滤，`sectionDone` 对全部 railOptions 求和）
- 影响：可出现“已签到 10 > 全部 2”的自相矛盾计数。
- 修复建议：`sectionDone` 同样按当前供应商限定。
- 级别：P2

### P2-35 页面自动刷新控件保存失败完全静默，开关/间隔假切换
- 文件:行号：`frontend/src/components/PageAutoRefreshControl.tsx:58-71`（空 catch）、`:74-82`（越界静默回滚）
- 影响：PATCH 失败后开关弹回且无解释，用户反复点击。
- 修复建议：catch 中 error Toast 并保留可重试状态。
- 级别：P2

### P2-36 提示词新建/编辑与公开源弹窗显式开启遮罩关闭，未保存内容静默丢失
- 文件:行号：`frontend/src/pages/Prompts.tsx:635,672`（`closeOnOverlayClick`）；对照 `frontend/src/components/ui/FormDialog.tsx:49-51` 默认禁用正是为防误丢草稿
- 影响：长提示词编辑误点遮罩即全部丢失。
- 修复建议：移除 `closeOnOverlayClick`，或 dirty 时忽略。
- 级别：P2

### P2-37 特殊请求路由面板「重新读取」在 dirty 时无确认，直接丢弃草稿
- 文件:行号：`frontend/src/components/routing/special/shared.tsx:127-129`（按钮直接 `reload()`；同文件 `:92-101` 的冲突提示自己写明会丢草稿）
- 影响：改完多条压缩/标题/图片兼容规则后误点，草稿清空且保存按钮变灰。
- 修复建议：dirty 时走 ConfirmDialog（与 Routing 页 `reloadWithConfirm` 同口径）。
- 级别：P2

---

## 7. P2 · i18n / 文案

### P2-38 聊天空态默认建议卡硬编码中文，英文界面整屏中文
- 文件:行号：`frontend/src/pages/Chat.tsx:149-154`（`DEFAULT_SUGGESTS` 中文字面量）、`:1392-1396`（直接使用）
- 影响：英文/繁中用户进入新对话看到四张中文建议卡，点击后把中文原样发给模型。
- 修复建议：改 i18n key 并补齐资源。
- 级别：P2

### P2-39 模型管理空态用拆词 i18n 拼接，英文输出缺引号且词序错乱
- 文件:行号：`frontend/src/pages/ModelManage.tsx:2554`（`t('没有匹配「') + query + t('」的模型')`）；`frontend/src/i18n/en.json:413`（`"」的模型": " model"`）
- 影响：英文渲染为 `No model matching "gpt model`（缺右引号、model 词序错）。
- 修复建议：改用整句插值 key（en.json:4281 已有 `没有匹配「{{q}}」的模型`）。
- 级别：P2

### P2-40 品牌设置错误提示直接展示 JS 异常原文
- 文件:行号：`frontend/src/components/BrandingSettingsPanel.tsx:42`（`d.current.panel_name` 无防御）、`:53-54`、`:222`（`error` 原样渲染）
- 影响：接口返回形状异常时，用户看到 “Cannot read properties of undefined (reading 'panel_name')”（截图 settings-mobile/desktop 红条）。
- 存疑：E2E 中由 `GET /api/public/branding` 无桩返回 `data:[]` 触发；生产正常响应不会出现，但版本错配/代理畸形响应时会。
- 修复建议：`if (!d?.current) throw new Error(t('品牌配置加载失败'))`；错误展示友好文案。
- 级别：P2（建议顺手修）

---

## 8. 上一轮已修核验（抽样，避免重复报）

| 上轮问题 | 现状 |
|---|---|
| Keys 轮换密钥弹窗点遮罩丢密钥（P0） | **已修**：`Keys.tsx:215-230` 抽出 `RotatedKeyDialog`，`closeOnOverlayClick={false}`，未复制时二次确认 |
| Wallet 七请求静默失败 / ¥+zh-CN 硬编码 | **已修**：`Wallet.tsx:214-245` `Promise.allSettled` 区分关键/可选失败；`:317` 走 `formatCurrency` |
| NetworkLayer 73 处硬编码暗色 | **已修**：`text-gray-*`/`bg-gray-900` 计数为 0（仅剩彩色按钮上的 `text-white`） |
| Chat copyMessage 复制失败静默 | **已修**：`Chat.tsx:1153-1170` 不支持/失败均 error Toast |

> 结论：上轮 P0/P1 修复均已落到源码；本轮问题集中在**状态机/失败路径**与**移动端**，与上轮不重叠。

---

## 9. 截图 / 证据索引（`docs/ui/shots-2/`）

- **运行探针**：`probe-chat-wipe.json`（P0 实证）、`probe-hamburger.json`（标题遮挡 12 页坐标）、`probe-logs-cards.json`（dense-table 溢出坐标）、`probe-keys-pagination.json`（23k 高/裁剪）、`probe-channels-layout.json`（320px 空 p）、`probe-users-mobile.json`（46×121 竖排按钮）、`probe-dashboard-mobile.json`（榜单表 549px）。
- **移动端截图**：`login|dashboard|chat|dreamland|wallet|keys|users|logs|model-manage|settings|channels|products|pricing|profile|agent|routing|tickets-mobile.png`（390×844 fullPage）。
- **桌面截图**：同名 `-desktop.png`（1280×800）。
- **暗色截图**：`dark-*-desktop.png` / `dark-*-mobile.png`（10 页）。暗色下未发现新的硬编码亮色破版（Login 主按钮白底黑字为设计内反色）。
- **局部放大**：`crop-logs-overlap.png`（日志卡重叠）、`crop-channels-top.png`（页头 320px 空白）、`crop-users-button.png`（竖排按钮）、`crop-mm-right.png`（映射芯片截断）、`crop-products-header.png`（双加号）。

### 环境伪差（非产品缺陷，判读截图时注意）
1. **登录页红色「验证失败，请重试」+ 破图 Logo**：E2E 桩没有 `/api/auth/captcha` 与 `/api/public/branding`，落到 `EMPTY_LIST` 兜底 → Altcha 领题解析失败、品牌对象是空数组。生产环境不会出现（`useAltcha.ts:52-62` 只在 fetch 失败时置 error）。
2. **fullPage 截图中部的「今日请求…」状态条**：`.statusline` 是 fixed 元素，全页截图会把它画在视口底部位置（页面中部），不是布局重叠。
3. 设置页品牌面板的 JS 异常原文见 P2-41，属畸形响应下的真实鲁棒性问题，但触发条件是桩形状。

---

## 10. Top 10 最值得先修

| # | 问题 | 级别 | 理由 |
|---|---|---|---|
| 1 | Chat 会话读取失败 → 空表覆盖服务端历史（P0-1） | P0 | 不可恢复的数据删除，已运行时实证 |
| 2 | 移动端全站标题被汉堡按钮遮挡（P1-2） | P1 | 每页必现、零成本修（padding-top） |
| 3 | Logs 等 dense-table 移动端卡片内容重叠（P1-3） | P1 | 通用 CSS 一处修，覆盖多页 |
| 4 | Keys 移动端超长页 + 列裁切（P1-4） | P1 | 用户主路径页移动端不可用 |
| 5 | 覆盖管理弹窗内 ConfirmDialog 被压层（P1-5） | P1 | 管理员“删除点了没反应”，修复面小 |
| 6 | 用户管理保存失败错误被弹窗遮住（P1-6） | P1 | 新建用户必经路径，一行 `error={error}` |
| 7 | 日志保留 0/负数静默变 1 天（P1-7） | P1 | 定时删日志，风险最高的一条配置项 |
| 8 | 分组倍率读取失败后保存删真实倍率（P1-8） | P1 | 计费口径静默损坏 |
| 9 | Routing 总开关覆盖未保存档案（P1-9） | P1 | 草稿静默丢失 |
| 10 | 账号池弹窗错误不可见（P1-10） | P1 | 表单失败无反馈，重复提交 |

---

## 11. 审计方法与局限

- **代码审查**：分三路并行深读（主路径 / 管理页 / 复杂页），全部候选问题由审计员回读源码二次核验；最终报告中除标注「存疑」的条目外，均为源码可定位 + 交互可触达的问题。
- **浏览器验证**：Playwright + 项目自带 static-server 桩（`frontend/e2e/`），17 页 × 亮/暗 × 桌面/移动截图；关键布局问题用 `getBoundingClientRect`/`getComputedStyle` 运行时取证；P0 用拦截路由复现（结果落 `probe-chat-wipe.json`）。
- **局限**：
  1. 截图跑的是已入库的 `static/` 产物（= HEAD v1.0.139），与 `frontend/src` 一致；未在真实后端上跑。
  2. 复杂页（AccountSessions 5762 行、PurgeConsole 4783 行、ModelManage 3459 行、Channels 2665 行）为分区采样深读，可能仍有局部遗漏。
  3. 暗色主题只抽查 10 页主结构，未做逐元素对比度计算。
  4. 移动端截图用桌面 Chromium + 390×844 视口（未启用 touch 仿真），横向溢出/裁切结论经 DOM 实测复核，不依赖触感差异。

