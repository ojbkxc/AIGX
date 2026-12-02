# 输入交互维度 · 真机走查报告（bug 猎人）

- 日期：2026-12-03
- 版本：v1.0.135（static 已重建，`Chat-B8nz_Ynf.js` 含全部被测文案）
- 方式：Playwright 真浏览器（desktop 1440×900 + 移动 390×844），桩后端（`e2e/static-server.mjs`）+ SSE 桩（`/api/channels/chat_test`）
- 截图目录：`D:\tmp\bugshots\`；原始日志：`run1.log` ~ `run8.log`（同目录）
- 临时 spec 已删除（`e2e/tmp-bug-composer*.spec.ts`），未改 `frontend/src`

## 结论速览

被测的 8 大项中，**发送 / 附件三入口与上限 / 停止 / 快捷键 / 滚动跟随主路径 / 思考档与模型选择 / 移动端** 主路径全部通过；**2 个 P1 + 4 个 P2** 真实缺陷集中在「重新生成」「编辑重发」「调试视图往返」「文本附件回显」。

| 级别 | 数量 |
|---|---|
| P0 | 0 |
| P1 | 2 |
| P2 | 4 |

---

## P1-1 重新生成会重复用户气泡，并把重复的 user 轮次送进上游 history

**复现步骤**
1. 新建会话，发一条「我的问题」→ 得到一条助手回复。
2. 点该助手气泡的「重新生成」。
3. 观察：用户气泡由 1 条变 2 条（内容都是「我的问题」），助手气泡仍 1 条；再点一次变 3 条。

**期望**：重新生成只替换最后一条助手回复，用户轮次数量不变。
**实际**：每点一次多一条重复的用户气泡；且发往上游的 `history` 里出现重复的 user 消息。

**证据**
- 截图 `D:\tmp\bugshots\probe-regen-1.png`（2 个用户气泡 + 1 个助手）、`probe-regen-2.png`（3 个用户气泡 + 1 个助手）。
- 日志 `run2.log`：
  - `[regen 重生成1] users=["我的问题","我的问题"] bots=1`
  - `[regen 重生成2] users=["我的问题","我的问题","我的问题"] bots=1`
  - 第 5 个请求体：`message="我的问题" history=[{"role":"user","content":"我的问题"},{"role":"user","content":"我的问题"},{"role":"assistant","content":"回复A"}]` —— 上游收到**连续两条相同 user 轮**。
- DOM：`.asst-msg.user` 计数 1→2→3。

**疑似根因**：`frontend/src/pages/Chat.tsx:1103-1109` `regenerate`
```ts
const previousUser = list.slice(0, index).reverse().find((m) => m.role === 'user');
if (!previousUser) return;
setMessages(list.slice(0, index));               // 截到助手之前，但保留了那条 user
void send(previousUser.content, ...);             // send 又 append 一条新 user 气泡
```
`slice(0, index)` 仍包含 index-1 的 user 消息，`send()`（`Chat.tsx:724-728`）再 `[...prev, userMessage, assistantPlaceholder]`，于是同一条用户输入被追加第二次。修法方向：截断应到 `index-1`（同时去掉 user 与 assistant），由 `send` 重新追加唯一一条。

---

## P1-2 点击「编辑并重发」立即清空整轮（含助手回复），无取消；debounce 会把空列表落库

**复现步骤**
1. 发「会被编辑的问题」→ 得到助手回复「重要回复」。
2. 点该用户气泡的「编辑并重发」（**不点发送**）。
3. 观察：会话视图立刻被清空到空态（助手回复消失），草稿框回填原文；等 >500ms 后后端会话被写成 0 条消息。此时没有任何「取消编辑」入口，若不重发，这一轮从可见会话里丢失。

**期望**：点编辑进入编辑态，但原对话（尤其助手回复）保留到用户真正重发时才截断；或提供取消。
**实际**：点击即 `setMessages(prev => prev.slice(0, index))`，立即截断；500ms debounce 持久化空表。

**证据**
- 截图 `D:\tmp\bugshots\probe2-edit.png`：右侧已是「开始一个新对话」空态，底部草稿 = 原文。
- 日志 `run3.log`：
  - `[edit] puts before= 2 last persisted count= 2`
  - `[edit] after click: puts= 3 lastPersistedCount= 0 onScreen= {"users":0,"bots":0} draft= "会被编辑的问题"`
  - 即点击后产生了一次 `PUT /api/chat/sessions/{id}/messages`，`messages.length=0`。

**疑似根因**：`frontend/src/pages/Chat.tsx:1077-1082` `beginEdit`
```ts
setDraft(target.content);
setMessages((prev) => prev.slice(0, index));   // 点击瞬间就截断，且无「取消」
```
配合 `Chat.tsx:459-467` 的 500ms debounce 持久化（`messages` 变化即落库）。建议：编辑态只回填草稿、不立即截断；把截断挪到「重发」时（`send` 成功后截到 index-1）。

> 备注：因 E2E 桩进程内会话态跨用例共享，重载后是否为空偶有串扰；上述 PUT `count=0` 是干净的单点证据，请修复方以该端点为准复核。

---

## P2-1 编辑带图片的消息：图片附件不回填，静默丢失

**复现**：贴一张图 + 文字发送 → 点「编辑并重发」→ 草稿框只有文字，输入区无图片。
**期望**：编辑态应把原消息的图片一并回填到附件行。
**实际**：`images back in composer= 0`（日志 `run7.log` `[edit-att] draft= "带图问题" images back in composer= 0`）。
**根因**：`Chat.tsx:1077-1082` `beginEdit` 只 `setDraft(target.content)`，未恢复 `target.attachments` 到 `images`。

---

## P2-2 进入「调试」视图再返回后，滚动监听失效——回底按钮不再出现

**复现**：长回复（溢出 >2000px）→ 上滚，回底按钮正常出现（基线）→ 点顶栏「调试」→ 点「返回对话」→ 再上滚，回底按钮**不再出现**。
**期望**：返回对话后滚动跟随/回底按钮与基线一致。
**实际**：`baseline backBtn=1`，`after debug roundtrip backBtn=0`（dist 同为 2493）。
**证据**：日志 `run8.log` `[debug2] overflow= 2493 baseline backBtn= 1 dist= 2493` / `after debug roundtrip overflow= 2493 backBtn= 0`。
**根因**：`frontend/src/components/chat/use-scroll-follow.ts:63-73` 的 scroll 监听 effect 依赖 `[]`，只在首挂载时把监听绑到当时的 `.asst-scroll` 节点。切调试视图时 `.asst-scroll` 被卸载（`Chat.tsx:1367-1385` 用 `.asst-debug` 分支替换），返回后是**新节点**，但 effect 不重跑，监听仍挂在已分离的旧节点上 → `atBottom` 不再更新 → 回底按钮永不显示。（ResizeObserver 那条 effect 依赖 `contentEl` 回调 ref，会重挂，所以「自动贴底」仍工作；坏的是「上滚检测/回底按钮」。）修法方向：scroll effect 依赖 `contentEl`（或滚动容器 ref 的节点身份），节点变化时重绑。

---

## P2-3 发出的文本附件不在用户气泡里显示 chip（`files` 字段从不填充）

**复现**：拖入 `cred.json` + 文字发送 → 用户气泡只显示文字，没有文件条；刷新后也没有。
**期望**：与图片一致——发出的文本附件应在用户气泡里以 `.asst-msg-file` chip 回显（`AsstMessages` 已实现 `AsstFileChips`，仅消息 `files` 字段有值才渲染）。
**实际**：`user msg file-chips= 0`，刷新后仍 0（日志 `run6.log`）。
**根因**：`Chat.tsx:716-723` 构造 `userMessage` 只塞 `attachments`（图片），从不设置 `files`；`types.ts:36` 的 `files?: AssistantTextFile[]` 成为**半死字段**（`AsstMessages.tsx:128` 的 `message.files?.length` 恒假）。用户无法核对「我到底发了哪个文件」。

---

## P2-4 文本附件内容全量内联进请求，未走设计好的「预览 + 截断」口径

**复现**：拖入一个 512KB 上限内的 JSON + 发送 → 请求体 `message` 里是**全文**，不是 `asst-attach.ts` 设计的「元信息 + 顶层字段 + 前 1200 字符 + 截断提示」。
**期望**：按 `userContentWithFiles`/`fileBlock` 的口径发预览（`MAX_FILE_PREVIEW_CHARS=1200`）。
**实际**：`Chat.tsx:210-226` 的 `blocksForAttachments` 直接 `【附件 ${name}】\n${file.text}` 全文拼入；`asst-attach.ts:243` 的 `userContentWithFiles`（含 1200 字截断 + `attachment:N` 引用）**导出但全仓无调用**。后果：大文件当轮把整份内容灌进上下文，且每轮 history 重建时图片会重展开（文本附件则被丢弃、模型后续无记忆——见 P2-3 同源）。
**证据**：`run1.log` `[2-mixed] message= [{"type":"text","text":"混合发送"},{"type":"text","text":"\n\n【附件 d.json】\n{\"token\":\"x\"}"}, ...]`（全文直拼，无预览/截断标注）。

---

## 已实测通过的项（无缺陷，供终验对照）

| 项 | 结果 | 证据 |
|---|---|---|
| Enter 发送 / Shift+Enter 换行 | ✅ 换行不发送、Enter 发送 | `run1.log` test1 |
| 纯空白 / 空消息不发 | ✅ 请求数不增、无 user 气泡 | `[1] whitespace Enter hits 1→1` |
| 中文 IME 组合中 Enter 不误发 | ✅ `isComposing` 守卫有效，users=0 | `[1-ime] hits=1 users=0` |
| 超长文本自增高封顶 168px + 内部滚动 | ✅ `h=168 sh=1111` | `[1-long]` |
| 发送后清空 + 高度回落 | ✅ 长文 168→30 | `run2.log` `[height-probe] long h=168 after send h=30` |
| 附件三入口（粘贴/拖拽/点击两 input） | ✅ 图/文本各入口均进列表 | `run1.log` test4 `hidden inputs count=2` |
| 图上限 6 / 文本上限 3 + 提示 | ✅ 第7张/第4个被拒并有 toast | `run1.log` test5 |
| 超大文件（>10MB 图 / >512KB 文本）与不支持类型跳过提示 | ✅ | `run1.log` test6 |
| 移除附件 / 发出后清空 / 图文混合请求体 | ✅ `message` 为 blocks（text+image_url） | `run1.log` test7 |
| 忙碌显示停止键 / 点击即停 / 已生成保留 / 停后再发 | ✅ 「已停止生成」标记，正文保留 | `run1.log` test8 |
| Esc 停流 | ✅ | `run1.log` test9 |
| 忙碌时编辑/重生成/删除/分叉隐藏、复制仍可用 | ✅ 四者 count=0 | `run1.log` test12 |
| ⌘/Ctrl+K 新对话、`/` 聚焦、输入框内 `/` 不抢、侧栏搜索框内 `/` 正常输入 | ✅ | `run1.log` test13、`run4.log` `[slash-search] value="/"` |
| 流式跟底 / 上滚不拉回 / 回底按钮 / 40px 阈值（30px 隐藏、60px 显示）/ 点回底 | ✅ | `run1.log` test14、`run4.log` test1 |
| 模型候选来自后端、选 high 进 wire、忙碌态 effort pill/textarea/mode 禁用 | ✅ `reasoning_effort=high`；忙碌 `effortDisabled=true` | `run3.log` `[m]` |
| 移动端 390px：无横向溢出、发送键不被遮挡、能发出 | ✅ `docScrollW=390`，sendHit 命中自身 svg | `run1.log` test16、`8-mobile.png` |

> 附：移动端截图 `8-mobile.png` 显示输入区贴底、工具栏换行后发送键独占右侧、无遮挡。

---

## 次要观察（未单列为 bug，供修复方一并考虑）

- **Ctrl+K / 左栏「新对话」不写 `ACTIVE_SESSION_KEY`**：`Chat.tsx:924-953` `newChat` 只更新内存 `activeRef`，未 `localStorage.setItem(ACTIVE_SESSION_KEY, id)`（`openSession` 在 `:921` 才写）。后果：新对话后刷新页面会回到旧活动会话（数据没丢，只是「活动指针」没跟上）。与「会话布局维度」相邻，交由其复核归属。

---

## 计数

- **P0 = 0**
- **P1 = 2**（重新生成重复用户气泡+上游重复轮次；编辑并重发点击即截断并落库为空、无取消）
- **P2 = 4**（编辑带图不回填；调试视图往返后回底按钮失效；文本附件气泡无 chip；文本附件全量内联未走预览截断）

最严重 3 条：**P1-1 重新生成重复用户气泡**（含上游 context 污染）> **P1-2 编辑重发点击即丢整轮**（无取消）> **P2-2 调试视图往返后回底按钮失效**。
