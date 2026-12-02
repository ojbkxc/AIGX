# 聊天页改版 · 会话与布局维度 Bug 报告

- 猎人：hunter-session（任务 #19）
- 日期：2026-12-03
- 方法：真浏览器（Playwright `e2e/tmp-bug-session.spec.ts`，desktop 1440×900 / mobile 390×844，跑在入库 `static/` + `e2e/static-server.mjs` 桩上），截图存 `D:\tmp\bugshots\`。
- 说明：桩的 `/api/chat/sessions` 列表**按插入序返回**（真后端 `src/chat_session/mod.rs:244` 按 `updated_at` 倒序），凡涉及「刷新后落到哪条」的断言已在报告里区分「真 bug」与「桩差异」。

---

## 汇总

| 级别 | 条数 |
|---|---|
| P0 | 0 |
| P1 | 1 |
| P2 | 7 |

最严重：**S-01 新建对话不写 `ACTIVE_SESSION_KEY`，刷新后落回旧会话，用户以为新对话丢了**（数据其实还在后端列表里，只是没被选中）。

---

## S-01 [P1] 新建对话后刷新，活动会话指针不更新 → 落回旧会话，新对话"看似丢失"

**复现步骤**
1. 进入 `/chat`，点左栏任一条**非首条**旧会话（例如「会话 5」）使其成为活动会话（此时 `localStorage.aigx_playground_active = cs-seed-5`）。
2. 点左栏「+ 新对话」→ 出现空态。
3. 输入并发送一条消息（如「C1新会话独有内容XYZ」），确认消息出现在消息流。
4. 浏览器刷新（F5）。

**期望**：刷新后仍是刚建的新会话，刚发的消息还在。
**实际**：刷新后回到「会话 5」（旧会话），新会话的消息在界面上"消失"（实际已落库在后端，作为列表里一条「未命名对话」，需手动点回去）。

**证据**
- 实测（干净桩，隔离场景 C1）：
  - `openedTitle="会话 5"  keyAfterOpen="cs-seed-5"`
  - `keyAfterNewChat="cs-seed-5"`（**没变**，说明 newChat 未写 key）
  - `keyAfterSend="cs-seed-5"`
  - `afterReload_title="会话 5"  hasNewContent=false`
- 截图：`D:\tmp\bugshots\c1-reload-wrong.png`、`f3-before-reload.png`（有消息）vs `f3-after-reload.png`（回到别的会话）。
- 另一形态（首次访问、key 为 null）：`E1_activeKeyAfterNewChat=null`、`E1_afterReload_hasProbe=false`——null 时回退到 `list[0]`；真后端按 updated_at 倒序时新会话恰为 `list[0]` 可侥幸恢复，但**只要浏览器里之前选过任何会话，key 就是脏的，必现 S-01**。

**疑似根因**
- `frontend/src/pages/Chat.tsx:924-953`（`newChat`）创建会话、设 `activeRef.current=freshId`，但**没有** `localStorage.setItem(ACTIVE_SESSION_KEY, freshId)`；对比 `openSession` 在 `Chat.tsx:921` 有这一步。
- 同源：`doRemoveSession`（`Chat.tsx:974-978`）在「删的是活动会话且列表空了」时调用 `newChat()`，同样漏写 key。
- 加载逻辑读脏 key：`Chat.tsx:494-495`（`active = localStorage.getItem(ACTIVE_SESSION_KEY)`；只有 key 不在列表才回退 `list[0]`）——脏 key 恰在列表里，于是被采纳。
- 修复方向：`newChat` 生成 `freshId` 后立即写 `ACTIVE_SESSION_KEY`（与 `openSession` 对齐）。

**lead 追加线索复核（2026-12-03）**
- **Ctrl+K 快捷键同样中招**：`use-chat-hotkeys.ts:52-55` 的 `⌘/Ctrl+K` → `onNewChat()` → `newChatRef.current()`（`Chat.tsx:868`）→ 同一个 `newChat`（`Chat.tsx:956`），**共用缺陷路径**，Ctrl+K 新建后刷新同样回到旧会话。
- **切换会话正常**：`openSession` 在 `Chat.tsx:921` 有 `localStorage.setItem(ACTIVE_SESSION_KEY, id)`；实测「打开第 4 条」后 key 正确为 `cs-seed-4`。
- **删除活动会话正常**：`doRemoveSession`（`Chat.tsx:970-978`）在删活动会话后调用 `openSession(rest[0].id)`，间接补写了 key；实测删除活动会话 `cs-seed-4` 后 key 正确指向 `cs-seed-1`，刷新后仍落在「会话 1」，**不会**指向已删除 id。
- 结论：**唯一缺口是 `newChat`**（新建按钮 / Ctrl+K / 删空后新建 三条入口共用）。

---

## S-02 [P2] 输入卡顶部渐隐遮罩在滚到底时盖住最后一条消息的底部/操作行

**复现步骤**
1. 打开一条消息较多的会话（实测注入 40 条）。
2. 把消息区滚到最底。
3. 观察最后一条助手消息底部的一行（文字尾行 + 复制/编辑/分叉/删除操作图标）。

**期望**：滚到底时最后一条消息完整、清晰地露在渐隐遮罩之上。
**实际**：渐隐遮罩（28px 渐变）从输入卡顶向上延伸，最后一条消息底部约 18px 落在遮罩区内，文字尾行与操作图标被"洗淡"。

**证据**（实测 D3）
- `lastMsgBottom=576  compTop=586  fadeTop=558` → 最后消息底边 576 落在遮罩区 [558,586] 内。
- 截图：`D:\tmp\bugshots\d3-fade-overlap.png`（「消息行 39」操作图标处于渐变带内，偏淡）。

**疑似根因**
- `frontend/src/pages/Chat.css:993-1003` `.asst-composer-wrap::before { height:28px; transform:translateY(-100%) }`（遮罩高 28px）与 `Chat.css:867` `.asst-scroll { padding: 14px 2px 10px }`（底部仅 10px）不匹配。
- 修复方向：把 `.asst-scroll` 的 `padding-bottom` 抬到 ≥28px（或把遮罩高度降到 ≤10px）。

---

## S-03 [P2] 自动生成的标题被打上"手工"徽标（title_source 写错）

**复现步骤**
1. 新建对话，发一条消息触发首轮标题总结（客户端 `summarizeTitle`）。
2. 刷新页面（或在真后端上观察列表）。
3. 看该会话左侧标题的徽标。

**期望**：自动/LLM 生成的标题显示「自动」或不显示来源徽标。
**实际**：客户端总结通过**用户改名端点**回写，后端把 `title_source` 置为 `"user"`，于是自动标题被标成「手工」。

**证据**（代码链 + 桩限制说明）
- 前端：`frontend/src/pages/Chat.tsx:605` `await api.renameChatSession(id, title)`；`Chat.tsx:606` 只回写 `title`，不写 `title_source`。
- 后端：`src/chat_session/mod.rs:161-163` `rename()` → `set_title(..., TITLE_SOURCE_USER)`。
- 桩不还原：`e2e/static-server.mjs:1982-1985` 的 `/rename` 只改 `s.title`，不设 `title_source`，故 e2e 里徽标不翻（此为桩差异，非无 bug）。
- 附：前端保存消息走 `PUT .../messages`（`Chat.tsx:452`），而后端「首条消息自动命名 + LLM 标题」只在 `POST .../messages` 的 `seq==0` 分支触发（`src/chat_session/mod.rs:583-590`）——所以**服务端自动标题在主页流程里根本不会跑**，全靠客户端总结，才导致 S-03。
- 修复方向：客户端总结改走专用 LLM 标题端点（后端已有 `try_set_llm_title` / `spawn_auto_title`），或前端回写时置 `title_source:'llm'`。

---

## S-04 [P2] `title_source="llm"` 无任何徽标（三态只渲染了两态）

**复现步骤**
1. 用 `title_source` 分别为 `user / auto / llm / null` 的会话渲染左栏（route 注入）。
2. 观察每行标题后的徽标。

**期望**：三态各有可辨识徽标（或至少 llm 与 user 可区分）。
**实际**：`user→「手工」`、`auto→「自动」`、`llm→无徽标`、`null→无徽标`——llm 与无来源在 UI 上无法区分。

**证据**（实测 F1）
- `F1_badges=[{"title":"手工命名会话","tags":["手工"]},{"title":"自动命名会话","tags":["自动"]},{"title":"LLM命名会话","tags":[]},{"title":"无来源会话","tags":[]}]`
- 截图：`D:\tmp\bugshots\f1-badges.png`。

**疑似根因**
- `frontend/src/components/chat/AsstShell.tsx:165-167` 仅对 `title_source === 'user'` 和 `'auto'` 渲染徽标，缺 `'llm'`。

---

## S-05 [P2] 移动端顶栏出现两个汉堡按钮（全局 ☰ 与聊天 ☰ 并排）

**复现步骤**
1. 390px 视口打开 `/chat`。
2. 看顶栏最左侧。

**期望**：聊天页只保留一个明确的「历史会话」入口（或二者合并/其一隐藏）。
**实际**：全局侧栏汉堡（`.mobile-menu-btn`，fixed，left:12）与聊天历史汉堡（`.asst-menu`，left:72）**并排出现两个 ☰**，含义不同（一个开全站导航、一个开会话抽屉），用户易误触。

**证据**（实测 G1）
- `G1_hamburgers=[{"cls":"mobile-menu-btn","left":12,"top":12,"visible":true},{"cls":"asst-menu","left":72,"top":16,"visible":true}]`
- 截图：`D:\tmp\bugshots\m1-mobile-top.png`（左上两个 ☰ 清晰可见）。

**疑似根因**
- `frontend/src/pages/Chat.css:1614`（`.asst-menu { display:grid }` 在 ≤900px 显示）与 `frontend/src/App.css` 的全局 `.mobile-menu-btn`（≤768px fixed，z-index 150）同时生效；`Chat.css:1613` 已把 `.asst-top` 左内边距 56px 让位，说明作者知道二者并存，但未解决"两个同名按钮"的识别问题。

---

## S-06 [P2] 移动端顶栏操作按钮过多，390px 下折成两行

**复现步骤**
1. 390px 视口打开 `/chat`。
2. 观察顶栏「调试 / 导出 / 反推角色卡 / 助手设置」+ 标题。

**期望**：窄屏顶栏收进溢出菜单，保持单行。
**实际**：「调试 导出 反推角色卡」占第一行右侧，「助手设置」被挤到第二行，顶栏高度翻倍、观感拥挤。

**证据**
- 截图：`D:\tmp\bugshots\m1-mobile-top.png`（第二行「助手设置」）。
- 实测：`.asst-top` 宽度 390 下 flex-wrap 触发换行。

**疑似根因**
- `frontend/src/pages/Chat.css:770-778` `.asst-top { flex-wrap: wrap }` + `AsstTopbar`（`AsstShell.tsx:282-343`）在窄屏未收起 `调试/导出/反推` 按钮；仅 `.asst-top-model`（`Chat.css:1616`）被隐藏。
- 修复方向：≤640px 把这些次要动作收进「⋯」菜单。

---

## S-07 [P2] 时间分组「7 天内 / 30 天内」边界差一天（语义与标签不符）

**复现步骤**
1. 构造 `updated_at` 分别落在「6 天前 / 7 天前 / 29 天前 / 30 天前」的会话。
2. 看各自落在哪个分组。

**期望**：「7 天内」含第 7 天，「30 天内」含第 30 天。
**实际**：第 6 天→7天内，第 7 天→30天内；第 29 天→30天内，第 30 天→更早（各少一天）。

**证据**（实测 T1，边界完整通过但暴露此语义）
- `SECTIONS=[{"head":"今天",...},{"head":"昨天",...},{"head":"7 天内","items":["六天前","两天前"]},{"head":"30 天内","items":["七天前","二九天前"]},{"head":"更早","items":["三十天前"]}]`
- 截图：`D:\tmp\bugshots\t1-groups.png`。

**疑似根因**
- `frontend/src/components/chat/AsstShell.tsx:78-79`：`week` 用 `todayStart - 6*dayMs`、`month` 用 `todayStart - 29*dayMs`；按"含当天"应是 7 与 30。
- 说明：这是命名口径问题，非功能阻塞；如果产品定义就是"近 6 天/近 29 天"则忽略。

---

## S-08 [P2] 左栏行内重命名清空标题时静默取消（无报错，与抽屉变体不一致）

**复现步骤**
1. 左栏某会话点 ✎ 进入行内重命名。
2. 清空输入框，按 Enter。

**期望**：提示「标题不能为空」（与 `SessionDrawer` 一致）或维持编辑态。
**实际**：编辑器直接关闭，标题保持原值，无任何提示。

**证据**（实测 F4）
- `F4_emptyRename_stillEditing=0  title="行 0 内容。"`（编辑态关闭、标题未变、无错误）。
- 对比：`frontend/src/components/chat/SessionDrawer.tsx:149-151` 空标题会 `setRenameError('标题不能为空')`。

**疑似根因**
- `frontend/src/components/chat/AsstShell.tsx:112-116` `commitRename` 里 `if (next) onRename(...)`——空串直接跳过，`setRenameId(null)` 关闭且无反馈。

---

## 已实测「无问题」的项（供终验参考）

- **时间分组正确性**：今天零点→今天、昨天 23:59→昨天、今天 00:01→今天、昨天 00:00→昨天，边界全部正确；空分组不渲染标题（`AsstShell.tsx:137` filter 生效）。
- **组头 sticky**：`position:sticky` 且背景不透明（`rgb(250,250,250)`），滚动时命中测试落在组头本身，**不遮挡**；截图中"会话0 残影"只是首条半露，非 bleed。
- **搜索**：标题/模型、大小写、中文、无结果空态（「没有匹配的对话」）、清空恢复、搜索时分组正确，全部通过。
- **CRUD**：新建/切换/重命名（显示「手工」徽标）/删除二次确认/分叉（新增带「分叉」徽标）全部通过。
- **持久化**：消息 `extra.id` 与 `extra.created_at` 落库回读正常；消息顺序保持（user 在 assistant 前）；只有「刷新落到哪条会话」受 S-01 影响。
- **布局**：208px 侧栏、840px（宽屏）/712px（≤1023）消息列、断点 900 处侧栏隐藏（899 隐藏/901 显示）均正确。
- **移动端**：侧栏变全高抽屉（settle 后 x:0、w:280、h:844）、列表可滚（2573/627）、点选/新建自动收起、遮罩关闭、消息列 354px 适配。
- **空态**：欢迎态 + 4 个建议，首条消息后消失。
- **视觉**：长标题 ellipsis + `title` tooltip（scrollW 413 > clientW 109）；暗色主题生效（`data-theme=dark`，侧栏底 `rgb(31,31,31)`）。
