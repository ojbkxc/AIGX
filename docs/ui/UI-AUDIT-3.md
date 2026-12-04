# AIGX 前端 UI 细节审计（第三轮）

> 基线：`f9611274`（v1.0.142，工作区干净）｜日期：2026-12-04｜审计员：detail-auditor（只读审计，未改产品代码、未提交）
> 方法：Playwright 1.63 + 项目自带 `e2e/static-server.mjs` 桩，真实渲染 + DOM 探针：
> ① 37 条路由 × desktop 1440×900 / mobile 390×844 × 亮/暗全量截图 + 探针 JSON；
> ② 普通用户视角 4 页（仪表盘/模型价格/钱包/密钥）；
> ③ 360 / 320 两档窄屏横向溢出扫描；
> ④ 交互态 18 组（弹窗/抽屉/错误注入/加载骨架/超长文本/焦点遍历/移动抽屉）；
> ⑤ 英文界面（`i18n_lang=en`）逐页扫描中文残留；
> ⑥ 探针量化：横向溢出、元素遮挡（elementFromPoint）、文本裁剪、对比度（WCAG 相对亮度）、可点元素尺寸、icon 按钮可访问名、img alt、焦点轮廓、字号/圆角/按钮高度直方图。
> 去重声明：已通读 `docs/ui/UI-AUDIT.md`（78 项）与 `docs/ui/UI-AUDIT-2.md`（54 项），建立已报/已修清单；**本轮 37 条均为新问题**。前两轮未修干净的 4 项在 §5 以 REGRESSION 标注原 ID。
> 截图/探针：`docs/ui/shots-3/`（未入库）。

## 0. 概览

| 分组 | P0 | P1 | P2 | 合计 |
|---|---|---|---|---|
| A 管理/运营端 | 0 | 1 | 20 | 21 |
| B 用户端 | 0 | 1 | 6 | 7 |
| S 共享层/全局 | 0 | 1 | 8 | 9 |
| **本轮新增** | **0** | **3** | **34** | **37** |
| 前两轮遗留（REGRESSION，§5） | — | — | 4 | 4 |

**结论摘要**

1. **无 P0**：未发现新的数据丢失/安全问题；上轮 P0（聊天清空历史）与 P1 系修复均在位（§6 抽样核验）。
2. **3 条 P1**：供应商页移动端「+ 添加供应商」被卡片完全裁出（不可达）；移动端所有卡片化表格缺列名（`useMobileColumns` 只对 tbody 变更重绘，整表插入不绘制）；聊天页移动端发送按钮下半截被固定状态栏压住。
3. **本轮最强系统性发现**：移动端表格卡片化「有卡无标签」——Logs/供应商/模型管理/密钥/订单等页的卡片只堆数值不标字段名，根因是 `useMobileColumns` 的 MutationObserver 漏判「整表一次性插入」。
4. **细节一致性热点**：空态 lucide 图标左对齐（4 页实测偏移 -555px）；设计 token 漂移（20 档字号 / 12 档圆角 / 999 与 9999 双 pill）；失败 Toast 渲染成绿色成功；深色模式键盘焦点不可见；移动端开关被全局 `min-height:36` 撑成椭圆。
5. **健壮性**：3 处把原始 JS 异常文本直接渲染给用户；OAuth 配置 Tab 在响应缺字段时整页 ErrorBoundary；限流页缓存条目数渲染 `NaN`（`[].entries` 命中了 `Array.prototype.entries`）。

---

## 1. P1 · 常见路径可见破版 / 阻断操作

| ID | 页面 | file:line | 问题 | 证据 | 建议修法 |
|---|---|---|---|---|---|
| **A-01** | 供应商（移动端 390） | `src/pages/Channels.css:585-589`（`.channels-toolbar{display:inline-flex}` 不换行）、`:599`（`.channels-search{min-width:220px}`）、`src/pages/Channels.tsx:1937-1940`（`+ 添加供应商`）、`src/App.css:509-517`（`.card{overflow:hidden}`） | 工具栏 4 个子项总宽 395px > 卡片 356px；「+ 添加供应商」被压成 **55×102 竖排按钮**且 **x377..432 完全在卡片（右缘 374）之外**，被 `.card` 裁掉 → 移动端**无法添加供应商**（`elementFromPoint(389,中心)` 命中 `main-content`） | `probe-channels-mobile.json`（btn 55×102 @x377）、`channels-mobile-light.png`、DOM 实测（toolbar 395 / card 358） | 工具栏 `flex-wrap:wrap` + 搜索框 `min-width:0;flex:1 1 100%`；或窄屏把「添加供应商」提升为独立整行主按钮（与上轮 Users P2-1 同口径） |
| **B-01** | 聊天（移动端 390） | `src/pages/Chat.css:488-499`（`.asst-layout{height:calc(100vh - 56px)}` 未扣状态条 26px）、`src/components/StatusLine.css:3`（`.statusline` 固定底栏 z90）、`src/App.css:472-474`（只给 `.main-content` 加 padding-bottom） | 输入区底边贴视口底 844，状态栏占 818-844；`.asst-send` 实测 y799-835 → **下半截 17px 被状态栏盖住**（桌面 1440 无此问题，composer bottom 862 < 874） | `crop-chat-mobile-bottom.png`（发送圆钮被切半）、`probe-ix-chat-statusline-mobile.json`（status y818-844 / send y799-835） | `.asst-layout` 高度改为 `calc(100dvh - 56px - 26px)`，或状态栏存在时给 `.asst-composer-wrap` 加 `padding-bottom:26px`（与 `.main-content:has(.statusline)` 同口径） |
| **S-01** | 全站移动端表格（Logs/供应商/模型管理/密钥/订单…） | `src/hooks/useMobileColumns.ts:101-123`（MutationObserver 只对 `record.target.closest('table')` 置脏；整表插入时 target 是 `.table-wrapper` → 永不重绘）、`:75-82`（`trackTable` 只在 run/runDirty 内调用） | 移动端卡片化（`App.css:2970 td::before{content:attr(data-col)}`）依赖 td 的 `data-col`，但实测 **td[data-col] 全站为 0**（ModelPricePage 除外——它 JSX 里写死）。卡片里「0 / 3」「¥0.50」「2400ms」等数值无字段名，不可读；强制一次 tbody 变更后立刻注入 48 个 data-col（根因实证） | `probe-logs-mobile.json`、`crop-logs-mobile-cards.png`、`crop-keys-mobile.png`、`channels-mobile-light.png`、`probe-keys-mobile.json`（td data-col=null）；对照 `account-sessions-mobile-light.png`（该页 tbody 后置变更 → 有标签） | observer 里对 addedNodes 递归查找 `.table-wrapper table` 入脏；`run()` 在路由懒加载挂载后再执行一次（rAF/延时兜底）；补一条「整表一次性插入」的单测（现有测试只在 hook 挂载前就有表，覆盖不到） |

---

## 2. P2 · A 管理/运营端

| ID | 页面 | file:line | 问题 | 证据 | 建议修法 |
|---|---|---|---|---|---|
| A-02 | 全局侧栏 | `src/App.css:1511-1518`（`.sidebar-nav{overflow-y:auto}`，滚动条 `auto` 且无提示） | 1440×900 下 nav 可视高 724 / 内容 933，**「AI 运维、破甲控制台、钱包、我的订单、工单、个人中心」6 项藏在滚动区**，末行被切半、无滚动条可见提示（仅 hover 才显形） | `probe-ix-sidebar.json`（nav h724 / scrollH933；clippedItems 6 项）、`crop-sidebar.png` | 给 nav 增加底部渐隐遮罩/常显细滚动条；或按语义分组折叠（菜单已 27 项，平铺到 900px 已放不下） |
| A-03 | 供应商（桌面） | `src/pages/Channels.css:84-92`（sticky 操作列背景 `var(--card-bg)`）、`:1178-1180`（`tr.ch-off td{opacity:.5}`） | 禁用行整格 50% 透明 → sticky 操作列的白色底也变半透明，**下层「响应 2400ms」徽标从操作图标之间透出**（实测 actions 1255-1387 z3，badge 1337-1399 在其下） | `crop-ch-row3-right.png`、DOM 实测（actBg #fff、act z3、badge 1337..1399） | `tr.ch-off td{opacity:.5}` 改为对单元格内容降透明度（`.ch-off td > *`）或给 sticky 列加不透明背景（如 `background:var(--card-bg)` + 行级色叠 mix） |
| A-04 | 供应商 | `src/pages/Channels.tsx:1926-1928` | 工具栏「更多」是纯图标按钮（MoreHorizontal），**无 aria-label / title** | `probe-channels-desktop.json` iconNoLabel=1 | 补 `aria-label={t('更多操作')}` |
| A-05 | 系统设置 › 网络代理 | `src/pages/ProxyPool.tsx:589-595` | 代理卡「编辑」「删除」两个纯图标按钮**无 aria-label/title**（4 个实例） | `probe-settings-proxy-desktop.json` iconNoLabel=4、`settings-proxy-mobile-light.png` | 补 aria-label；删除按钮可加 `title` |
| A-06 | 模型管理 › 覆盖管理弹窗 | `src/pages/ModelManage.tsx:2718-2733` | 行内「编辑/删除」按钮仅被 `Tooltip` 包裹（Tooltip 只在悬停/聚焦后挂 `aria-describedby`，**不提供可访问名**），实测按钮 **25×19 / 29×19**，无 aria-label/title | `probe-ix-mm-overlays.json`、DOM 实测（title=null、aria=null、25×19） | 给按钮补 `aria-label={t('编辑')}/{t('删除')}`；尺寸对齐 28×28 以上 |
| A-07 | 供应商 › 账号池（桌面 1440） | `src/pages/AccountSessions.css:839-843`（`.as-c-conn` 固定 56px + ellipsis）、`src/pages/AccountSessions.tsx`（连接数 cell） | 「连接数」列宽 56px 而内容 68px → 显示成 **`0 / 3…`**，最大并发值被截 | DOM 实测（td 56 / scrollW 68）、`channels-accounts-desktop-light.png` | 列宽加到 72px 或改为 `0/3` 紧凑格式 + title 展示完整值 |
| A-08 | 用户管理 / 供应商 | `src/pages/Users.tsx:461`（`isEmpty` 只看列表空）、`src/pages/Channels.tsx:1943-1948` | 列表请求 500 时：页顶红条显示错误，**同时**渲染「所有用户(0)/暂无用户」「所有供应商(0)/暂无供应商」，且**无重试按钮**（错误条不可操作） | `ix-error-users.png`、`ix-error-channels.png`、`probe-ix-error-users.json`（hasError+hasEmpty、hasRetry=false） | 错误态与空态互斥（照 MyOrders/Keys 已修口径）：`error ? 错误态+重试 : isEmpty ? 空态` |
| A-09 | 自动维护 | `src/components/MaintenancePanel.tsx:777-780` | overview 缺 `retentionDays/maxRecords` 时插值成空串，页面渲染 **「维护记录保留 天，最多 次；」** | `maintenance-desktop-light.png`（底部文案） | 缺失时显示 `—` 或整句不渲染；`{{days}}`/`{{count}}` 加兜底 |
| A-10 | 系统设置 › 限流 | `src/pages/LimitPage.tsx:244` | 接口返回数组形状时 `cacheStats.entries` 命中 **`Array.prototype.entries`（函数）** → `Number(fn)` = NaN，页面显示 **「缓存条目数 NaN」** | `settings-limit-desktop-light.png`、DOM 实测 value="NaN"、stub 响应 `data:[]` | 取数前判形状（`Array.isArray(data) ? null : data`）并兜底 `—` |
| A-11 | 破甲控制台 / 系统设置›安全 / OAuth | `src/pages/PurgeConsole.tsx`（错误态渲染 `err.message`）、`src/components/SystemMonitorPanel.tsx`、`src/components/OAuthConfigPanel.tsx` | 把**原始 JS 异常文本**直接渲染给用户：破甲页「原因：Cannot read properties of undefined (reading 'rewrite_rules')」；安全页「系统资源取失败: Cannot read properties of undefined (reading 'successful_requests')」；OAuth 错误页同 | `purge-desktop-light.png`、`settings-security-desktop-light.png`、`settings-oauth-desktop-light.png` | 统一友好文案（「数据加载失败，请稍后重试」）+ 详情折叠/console；与上轮 P2-40 同口径 |
| A-12 | 系统设置 › OAuth 登录 | `src/components/OAuthConfigPanel.tsx:61-66`（`deriveSiteOriginAny` 直接 `server[key].redirect_uri`） | `/api/oauth/config` 响应缺 provider（空数组/旧版本代理）→ `useMemo` 抛错 → **整个 Tab 被 ErrorBoundary 接管**（「出错了」），重试必再崩 | `settings-oauth-desktop-light.png`、`probe-settings-oauth-desktop.json`（console TypeError client_id） | `applyServer`/`deriveSiteOriginAny` 对 `server?.[key]` 判空回退 `emptyDraft()`；错误页提供「重置本地草稿」 |
| A-13 | 用户管理 / 供应商 / 心动梦境 / 账号池 弹窗 | `src/components/ui/Modal.css:22,85`（panel max-height 80vh，body `overflow-y:auto` 但无滚动提示） | 字段较多的弹窗在折线处把**最后一个字段截半**（用户备注 textarea、供应商 Base URL、群聊专用开场白、并发上限 hint），视觉上像渲染截断，用户不知道可滚 | `ix-users-create-manual.png`、`ix-channels-add-manual.png`、`ix-dreamland-create.png`、`ix-as-bulk.png` | body 顶部/底部加滚动渐隐阴影，或按内容自适应加高（`max-height:min(86vh,…)`） |
| A-14 | 系统设置 › 网络代理（390） | `src/pages/ProxyPool.tsx:393-433`（在 `display:grid` 的 `.proxy-form-row` 上写 `flex:1 1 220px/320px` —— 死属性）、`src/pages/ProxyPool.css:115-130` | 390 下搜索框实测 **343px**（卡片可用 324）右侧被裁；「按状态筛选」Tabs 362px，**「已禁用 (1)」不可见**（无滚动容器，`.ui-tabs` inline-flex 不换行） | `probe-settings-proxy-mobile.json`（input right 415 / tabs right 415，card right 374）、`settings-proxy-mobile-light.png` | 删掉 grid 上的 flex 死属性；窄屏 `grid-template-columns:1fr` + 子项 `min-width:0`；Tabs 允许 `flex-wrap:wrap` 或横向滚动 |
| A-15 | 插件管理（390） | `src/components/plugins/PluginManagerPage.tsx:1040-1046`（来源筛选 4 项不换行） | 来源筛选组 418px > 390，「定时任务」项 **完全在视口外**；`window.scrollTo(60,0)` 无效（body overflow-x hidden）、`.pl-seg` 自身无滚动 → **不可达** | `probe-plugins-mobile.json`（docOverflow 418）、`probe-narrow-360`、`plugins-mobile-light.png` | 来源筛选允许换行（两行 chip）或容器 `overflow-x:auto` |
| A-16 | API 密钥（390） | `src/pages/Keys.tsx:989-1028`（`.keys-toolbar` inline-flex 不换行）、`src/pages/Keys.css:33-37` | 「+ 创建令牌」被压成 **53×121 竖排**且右缘裁 8px；「只看自己的」开关 **38×~100 竖排** | `crop-keys-mobile.png`、DOM 实测（53×121 @x345..398；卡片右缘 374） | 工具栏 wrap + 搜索框整行；开关保留整行右侧 |
| A-17 | 用户管理 | `src/pages/Users.tsx:419`（`(me.quota || 0) - (me.used_quota || 0)`） | 管理员 `quota=null`（不限）时「剩余配额」显示 **0.00**；同数据在个人中心显示 **∞**（`Profile.tsx:298` 判 `!= null`）→ 同义不同显 | `users-desktop-light.png`（0.00）、`profile-desktop-light.png`（∞） | null 视为不限：显示 `∞`（与 Profile 同口径） |
| A-18 | 供应商测试 / 更新 / OAuth 复制 | `src/pages/Channels.tsx:1659`、`src/components/UpdatePanel.tsx:170`、`src/components/OAuthConfigPanel.tsx:166`、`src/pages/Wallet.tsx:444` | 失败提示 `addToast(...)` **未传 `'error'`** → Toast 默认 success 类型，渲染成**绿色成功样式**（如「测试失败: …」绿条） | 源码定位；`Toast.tsx:43`（默认 `'success'`） | 失败分支统一 `addToast(msg,'error')`；可给 addToast 增加 lint 规则 |
| A-19 | 插件/代理/账号池/签到等开关 | `src/App.css:3016-3018`（`@media ≤767px .btn,button{min-height:36px}`）覆盖 `src/App.css:103-118`（触屏开关 44×24） | 移动端 `.glass-switch` 实测 **44×36、圆角 24px** → 渲染成黑色「鸡蛋」而非胶囊（白点 thumb 偏上），插件页/网络代理页均可见 | `crop-plugin-switch2.png`、`settings-proxy-mobile-light.png`、DOM 实测 44×36 | 给 `.glass-switch` 加 `min-height:24px !important`（或把全局规则改为 `button:not(.glass-switch)`) |
| A-20 | 多页（英文界面） | 见右列 | 英文界面残留中文 UI 文案：`Logs.tsx:256/290`（速度/本月，zh/en 均无 key）；`ImageCompressPanel.tsx:26-53`（长边像素上限/重编码质量/触发阈值等 9 个 key 缺失）；`checkin-sections.tsx:63-67`（分区脚注 4 条无 key）；`RoutingPanel.tsx:30,48`（策略说明硬编码中文）；`RouteSticky.tsx:77`（「会话来源：后端未记录」硬编码）；`AccountSessions.tsx:268-272`（`expiryInWords` 硬编码「N 天后/N 小时后」，供应商/账号池页共用） | `probe-english-cjk-desktop.json`（logs/settings-gateway/channels-checkin/routing/channels-accounts 条目）、`ix-*` 英文扫描 | 补 zh/en key；`expiryInWords` 走 i18n 插值；RoutingPanel/RouteSticky 包 `t()` |
| A-21 | 日志 / 用户管理 | `src/pages/Logs.tsx`（视图/筛选为内存 state）、`src/pages/Users.tsx`（query/page 为 state） | 筛选/搜索/分页/视图（表格↔时间线）**不进 URL 也不持久化**：刷新后 Logs 回到表格视图、Users 搜索清空；无法深链分享 | 实测：切换时间线→reload→`timelineActive:false`；Users 搜索 reload 后 value="" | 至少把 `tab/range/status/page/q` 写进 `useSearchParams`（Settings/Products 已有范式） |

---

## 3. P2 · B 用户端

| ID | 页面 | file:line | 问题 | 证据 | 建议修法 |
|---|---|---|---|---|---|
| B-02 | 心动梦境（390） | `src/pages/Dreamland.tsx:660-676`（PageHeader actions 三按钮） | 移动端三个操作按钮各自一行堆叠（「我的人设」126 / 「导入角色卡」173 / 「新建角色」220），页头总高 **193px**，首屏被页头吃掉约 1/4 | `dreamland-mobile-light.png`、DOM 实测（header 193px、三按钮 x16 纵排） | ≤640px 把三个动作收成一行图标按钮或「新建角色 + 更多」两枚 |
| B-03 | 聊天（390） | `src/components/Sidebar.tsx:287`（全局 `.mobile-menu-btn` 40×40 @12,12）+ `src/components/chat/AsstShell.tsx:313`（会话抽屉 `.asst-menu` 28×36 @72,64） | 同一屏出现**两个汉堡按钮**（全局导航 vs 会话列表），样式相近、位置相邻，用户无法分辨 | `crop-chat-mobile-top.png`、DOM 实测（12,12 40×40 / 72,64 28×36） | 聊天页顶栏改用「会话列表」图标（如 PanelLeft）并与全局菜单做视觉区分 |
| B-04 | 仪表盘（用户/管理员通用） | `src/components/dashboard/StatCards.tsx:147` | 「当前连续天数」的说明文案是 **「含今天在内往前数」**——半句话（更像时间范围说明被误用），语义不完整 | `user-dashboard-desktop-light.png`（第六张卡） | 改为「含今天在内连续有请求的天数」 |
| B-05 | 仪表盘 | `src/components/dashboard/RangeSwitcher.tsx:41-43`（`rangeLabel()` 返回裸中文）+ `StatCards.tsx:108`（`t('范围：{{r}}', {r: rangeLabel})`） | 英文界面显示 **「Range: 近 30 日」**：外壳已翻译、插值仍是中文（`rangeLabel` 未过 `t()`） | `probe-english-cjk-desktop.json`（dashboard: "Range: 近 30 日"） | `rangeLabel` 返回 `t(LABEL_KEYS[key])` 或返回 key 由调用方翻译 |
| B-06 | 个人中心 | `src/pages/Profile.tsx:277-289`（原生 `.btn btn-primary` 无 size） | 「保存」按钮实测 **60×56**，同页其他按钮 37-39、输入框 40 → 明显高出周边，视觉突兀 | DOM 实测（保存 60×56 / 修改密码 88×37 / 绑定 60×37）、`profile-desktop-light.png` | 用 `Button size="sm"` 或 `.btn-sm`，与输入行同高 |
| B-07 | 模型价格 / 聊天（390） | `src/pages/ModelPricePage.tsx`（行展开箭头）、`src/components/chat/AsstMessages.tsx`（消息操作图标） | 移动端触摸目标偏小：定价行展开箭头 **24×24**、聊天消息操作图标 **20×20**、会话项删除/编辑 20×20；探针 mobile 页 smallTargets：pricing 2、chat 12 | `probe-pricing-mobile.json`、`probe-chat-mobile.json` | 图标按钮统一 ≥32×32 触达（可用 padding/伪元素扩热区，不影响视觉尺寸） |

---

## 4. P2 · SHARED 共享层/全局

| ID | 范围 | file:line | 问题 | 证据 | 建议修法 |
|---|---|---|---|---|---|
| S-02 | 全站空态 | `src/components/ui/EmptyState.tsx:60-64`（图标放 block div）+ Tailwind preflight 使 `svg{display:block}`；`src/App.css:689-704`（`text-align:center` 无法居中 block 子元素） | **lucide 图标的空态全部左对齐**：实测图标中心比容器中心偏 **-555 ~ -561px**（钱包订单/我的订单/订单管理/兑换码 4 页）；emoji 图标（inline）则正常居中 → 同一组件两种对齐 | `crop-wallet-empty2.png`、`crop-users-empty.png`、DOM 实测 4 页 offPx -555/-561 | `.empty-state-icon{display:flex;justify-content:center}` 或 `svg{margin:0 auto}`；顺手把 emoji 空态统一为 lucide |
| S-03 | ModelManage / AccountSessions / Logs / ChatDebugger | `src/lib/utils.ts:37-45`（`fmtCompact` 硬编码 万/亿 + `zh-CN`） | 英文界面上下文长度显示 **「12.8万」**（应为 128K）；与 `src/lib/format.ts` 已有语言感知的 compact 实现重复且口径分叉 | `probe-english-cjk-desktop.json`（model-manage: "· 12.8万"） | 收敛到 `format.ts` 的语言感知版本（zh 万/亿 ⇄ en k/M） |
| S-04 | 全站视觉 token | `src/App.css:160-190`（token 定义） | 直方图实测：**20 档字号**在用（9.5/10/10.5/11/11.5/12/12.5/13/13.5/14/15/16/18/18.4/20/22/24/26/28/36；11.5 与 12.5 各 500+ 次）；**12 档圆角**（0/4/5/6/7/8/10/12/20/50%/999/9999，pill 同时存在 999 与 9999 两种写法）；**14 档按钮高度**（18-45） | `probe-*-desktop.json` 聚合（radii/buttonHeights/fontSizes） | 定义 5-6 档字号阶梯与 4 档圆角 token，新代码只用 token；`9999`/`999` 二选一 |
| S-05 | 全站徽标/弱文本 | `src/App.css:171`（`--text-3:#b0b0b0`）；各页 badge 配色（如 `Keys.css` 状态徽标、`Channels.css` 余额/响应徽标） | 对比度不达 WCAG AA（4.5:1）：Keys「启用」**2.27**（#10b981 on #e2f7f0）、供应商余额警告 **1.92**（#f59e0b on #fef0da）、模型绿 chip **2.07**（#84bd28 on #f5f5f5）、暗色下 gpt-4o-mini chip **1.85**；弱文本 `#b0b0b0` on 白 **2.17**（URL/时间戳/分区标题，量大） | `probe-keys-desktop.json`、`probe-channels-desktop.json`、`probe-channels-desktop-dark.json`、`probe-model-manage-desktop.json` | 徽标前景改用同色系 -700/-800 档；`--text-3` 提到 ~#767676（或仅限装饰性文本使用并标注） |
| S-06 | 全站键盘焦点（暗色） | `src/App.css:1521+`（`.nav-item` 等无 `:focus-visible`） | 暗色下 Tab 焦点只有浏览器默认 `outline:1px rgb(16,16,16)`，背景 `#1f1f1f` → 对比 ≈1.1，**焦点不可见**（导航、多数按钮）；仅 glass-switch/输入框有自定义 focus 环 | `probe-ix-focus-visible-settings.json`（outline rgb(16,16,16) on rgb(31,31,31)） | 全局 `:focus-visible{outline:2px solid var(--accent-color);outline-offset:2px}`，暗色用白色/亮蓝 |
| S-07 | AI 运维 / 聊天 | `src/pages/Agent.tsx`（大标题为 div，页面无 h1）、`src/pages/Chat.tsx`（无 h1） | 两页 h1=0（探针全站扫描），Agent 的「AI 运维工作台」是纯样式 div → 读屏/大纲缺失 | `probe-agent-desktop.json`、`probe-chat-desktop.json`（h1s=[]） | Agent 标题改 h1；Chat 给会话标题栏加 h1（sr-only 亦可） |
| S-08 | 仪表盘环形图 | `src/components/dashboard/DonutChart.tsx:224-227` | 图例行 `cursor:pointer` 但**只有 onMouseEnter（hover 高亮），无 onClick** → 鼠标手势暗示可点，点击无任何反应；键盘也无法触发高亮 | `probe-dashboard-desktop.json` pointerNoRole 30、源码 | 去掉 pointer 光标（改 default）或补点击固定高亮 |
| S-09 | 窄屏 360/320 | 见右列 | 320px 页面级横向溢出：**plugins 418 / logs 356 / model-manage 328 / maintenance 336 / agent 338**；360px 仅 plugins 418。根因多为分段控件（`.lg-seg/.mm-seg/.pl-seg`）nowrap、Agent 输入框 `min-width`、维护卡按钮不换行 | `probe-narrow-320-desktop.json`、`probe-narrow-360-desktop.json`、`overflow-320-*.png` | 分段控件允许换行或横向滚动；Agent textarea `min-width:0`；维护卡 ops 按钮 wrap |

---

## 5. 前两轮遗留（REGRESSION）

| ID | 原 ID | 问题 | 现状证据 | 建议 |
|---|---|---|---|---|
| R-01 | UI-AUDIT 维度3 P2「zh-Hant 缺 1245 key」 | `src/i18n/zh-Hant.json` 仍只有 **6241** key，zh/en 已各 **7626** → 缺 **1385** 条（缺口比上轮更大） | `node` 计数；上轮为 6232/7476 | 补齐 zh-Hant 或显式声明 fallback 策略并在 CI 卡住增量 |
| R-02 | UI-AUDIT 维度3 P2「全站日期/数字三套格式」 | 裸 `toLocaleString()` 仍 **60 处**（LogDetailDialogs/RouteSticky/MaintenancePanel/PluginManagerPage/ScriptPluginsPanel/RouteReplay…）；`format.ts` 仅 4 页 16 处采用 | `grep -rn "toLocaleString(" src`（排除显式 locale） | 继续收口到 `formatDateTime/formatNumber`；可先按目录分批 |
| R-03 | UI-AUDIT-2 P2-30 | 心动梦境删除已勾选角色后 `pickedIds` 不清洗：chip 仍显示「已选 2 位角色」、群聊按钮可点，但 `startGroupChat` 过滤后 <2 **静默 return**（无 toast） | `Dreamland.tsx:405-407`（filter 后静默 return）、`:729-740`（计数/禁用仍按 pickedIds.length） | 删除角色时同步 `setPickedIds(prev.filter(...))`；不满足时 toast + 禁用 |
| R-04 | UI-AUDIT 维度1 P2「AsstComposer 主输入 textarea 无 aria-label」 | 聊天输入框仍**只有 placeholder 没有 aria-label**（Agent 页已补，Chat 漏改） | `src/components/chat/AsstComposer.tsx:270-286` | 补 `aria-label={t('聊天输入框')}` |

> 另：上轮 P2-5（心动梦境移动卡片拥挤）已由角色卡视觉改版解决；P2-21/24/25/26/29/32/34/36/38/39/40 抽样核验均在位（§6）。

## 6. 上两轮已修核验（抽样，避免重复报）

| 上轮问题 | 现状 |
|---|---|
| UI-AUDIT-2 P0-1 聊天读取失败清空历史 | **已修**：`Chat.tsx:610-615` loadError + loadedRef=false，错误态+重试（:1657-1665） |
| P1-2 移动端标题被汉堡遮挡 | **已修**：全站 mobile 截图标题均从 64px 起排 |
| P1-3 dense-table 移动卡片重叠 | **已修**：Logs 移动卡片高度自适应（本轮的缺列名是另一问题） |
| P1-5 Modal 内 ConfirmDialog 被压层 | **已修**：实测 confirm z=1002 > ui-modal z=1001，可见可点（`ix-mm-confirm-manual.png`） |
| P1-6 用户保存失败错误被遮罩挡住 | **已修**：实测弹窗内显示「邮箱已存在（e2e）」（`ix-users-save-error-manual.png`） |
| P1-7 日志保留 0 被改 1 天 | **已修**：`LogRetention.tsx:78-93` 字段级校验 |
| P1-8 分组倍率读失败删真实倍率 | **已修**：`Groups.tsx:149-154,261-267` 读取失败错误条+重试 |
| P1-9 路由总开关覆盖草稿 | **已修**：`Routing.tsx:292-299` keepLocalProfiles |
| P1-13 MobileDrawer aria-hidden | **已修**：`MobileDrawer.tsx:85-96` 移除 aria-hidden（实测 ariaHidden=false） |
| P2-7 运行时长 20700d | **已修**：`SystemMonitorPanel.tsx:220,363` 改「上次检查」 |
| P2-12 系统监控失败整块消失 | **已修**：错误条+重试（文案仍泄漏原始异常，见 A-11） |
| P2-24/25/26 聊天首启/切换竞态、SSE 错误帧 | **已修**：`Chat.tsx:366,1026-1061` seq 守卫；`:883,917,934` sawError |
| P2-29 useListKeyboard 劫持行内按钮 | **已修**：`useListKeyboard.ts` 守卫 |
| P2-36 提示词弹窗遮罩关闭丢草稿 | **已修**：`Prompts.tsx` 无 `closeOnOverlayClick` |
| P2-40 品牌错误显示 JS 原文 | **已修**：友好文案「品牌配置加载失败（前端缺少 current 字段）」 |

## 7. 证据索引（`docs/ui/shots-3/`）

- **全站截图**：`<page>-desktop-light.png` / `<page>-mobile-light.png`（37 路由）；`<page>-desktop-dark.png` / `<page>-mobile-dark.png`（15 个重点页）；`user-*`（普通用户 4 页）。
- **交互态**：`ix-users-create-manual.png`、`ix-channels-add-manual.png`、`ix-keys-create.png`、`ix-prompts-create.png`、`ix-as-bulk.png`、`ix-chat-settings.png`、`ix-chat-empty.png`、`ix-dreamland-create.png`、`ix-plugins-install.png`、`ix-model-manage-overlay.png`、`ix-mm-confirm-manual.png`、`ix-mobile-drawer.png`。
- **错误/加载态**：`ix-error-{users,channels,tokens,dashboard-overview,logs,wallet-me}.png`、`ix-loading-{users,channels,tokens,dashboard}.png`。
- **局部放大**：`crop-chat-mobile-top/bottom.png`（双汉堡/发送钮被压）、`crop-ch-row3-right.png`（sticky 列透出）、`crop-keys-mobile.png`（工具栏竖排）、`crop-plugin-switch2.png`（椭圆开关）、`crop-wallet-empty2.png`/`crop-users-empty.png`（空态图标）、`crop-sidebar.png`（菜单溢出）、`crop-logs-mobile-cards.png`（卡片无列名）。
- **探针 JSON**：`probe-<page>-<project>[-dark].json`（逐页 DOM 量化）、`probe-ix-*.json`（交互态）、`probe-narrow-{360,320}-*.json`、`probe-english-cjk-*.json`。
- **复现 spec**（临时，审计后删除，未提交）：`frontend/e2e/zz-audit3.spec.ts`、`frontend/e2e/zz-audit3b.spec.ts`。

## 8. 修复分工建议

- **A 组（管理/运营端，21 条）**：A-01（P1）、A-02…A-21。其中 A-01/A-14/A-15/A-16 同属「移动端工具栏/筛选不换行」家族，建议同一人一次修（Channels/Keys/ProxyPool/Plugins 四处同模式）。
- **B 组（用户端，7 条）**：B-01（P1）、B-02…B-07。
- **SHARED（9 条，建议归 A 组共享层 owner）**：S-01（P1，hooks）、S-02（EmptyState 原语）、S-03（lib/utils）、S-04（token）、S-05（token/徽标配色）、S-06（全局 focus-visible）、S-07（页面语义）、S-08（DonutChart）、S-09（窄屏）。S-01 修复会同时消除 A/B 两侧移动端表格的可读性问题，**优先做**。
- **遗留 4 条**：R-01/R-02 独立收口（i18n/format），R-03 归 B 组，R-04 归 B 组。

## 9. 审计局限

1. 截图跑的是入库 `static/`（= HEAD v1.0.142 构建），与 `frontend/src` 一致；未接真实后端，桩数据形状差异导致的「环境伪差」已在条目中排除（登录页破图 Logo/验证失败红条、设置页品牌面板红条、fullPage 截图里状态条画在页面中部）。
2. 对比度探针跳过渐变/图片背景与半透明叠层，报出值为近似下限；每条均已人工核对截图。
3. 复杂页（AccountSessions 5762 行、PurgeConsole 4783 行、ModelManage 3459 行、Channels 2665 行）为探针 + 采样阅读，可能仍有局部遗漏。
4. 未做真实触屏手势测试（移动端为桌面 Chromium + 390×844 视口 + hasTouch 仿真），横向可达性结论均经 `window.scrollTo`/`elementFromPoint`/DOM 实测复核。
5. P1 判定标准：常见路径可见破版、误导状态或阻断操作；P2 为打磨细节。
