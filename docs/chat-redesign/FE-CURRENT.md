# AIGX 聊天页前端现状地图（FE-CURRENT）

> 审计日期：2026-12-02 ｜ 审计人：fe-auditor ｜ 范围：`frontend/src` 聊天页（只读，未改产品代码）
> 目标：参照 DeepSeek 官方 chat demo 改版前，先钉清「现状到底长什么样」，作为 architect 出蓝图的事实底座。
> 数据来源：实读源码 + `grep` + `wc -l`。所有行号对应当前工作树。

---

## 0. 结论速览（TL;DR）

- **渲染已不是纯文本**：`MessageViewer.tsx` 自带一套**无依赖的行级 Markdown 子集**（标题/列表/引用/链接/粗体/行内 code/fenced code + 复制 + 流式容错），reasoning 走折叠块。但**代码块无语法高亮**、**无表格、无斜体/删除线、无数学公式**。
- **`package.json` 没有任何 markdown / 高亮 / 数学依赖**（无 react-markdown、highlight.js、prismjs、katex、markdown-it、marked）——现状是「自写解析器」，改版若要真正的 markdown 体验必须引入依赖或大幅扩写解析器。
- **能力覆盖已相当高**：复制、编辑重发、重新生成、停止生成、分叉、删除、会话历史、自动标题、token 用量（含「估算」角标）、错误重试（工具级）、reasoning 折叠——现代聊天产品清单里大部分已有。
- **主要缺口集中在「显示层质量」与「交互细节」**：语法高亮、markdown 表格/斜体/公式、滚底悬浮按钮、键盘快捷键（除 Enter 外基本没有）、消息级错误重试（只有工具卡内有）、流式整树重渲染。
- **架构是双层**：`Chat.tsx` 是新 A2A 风格主页面（1271 行，自持布局/状态），`ChatDebugger.tsx`（1418 行）降级为「调试视图」入口 + `Channels.tsx` 复用。渲染核心组件 `AsstMessages`（新）与 `ChatBubble`（旧，懒加载、仅调试器/渠道用）**两套并存**，都最终调 `MessageViewer`。

---

## 1. 组件树（实际渲染层级 + 职责 + 行数）

`Chat.tsx` 的 `return` 是唯一权威层级（Chat.tsx:1101-1270）。

```
Chat (pages/Chat.tsx, 1271 行)  ← 页面根，自持全部状态
├─ AsstSidebar (components/chat/AsstShell.tsx:65)          [左栏]
│    新对话 / 会话列表(标题+时间+模型+手工/自动/分叉徽标) / 行内重命名 / 删除 / 分叉
│    底部：标题总结设置 · 聊天设置(admin) · 清空全部
│
├─ .asst-main
│  ├─ AsstTopbar (AsstShell.tsx:205)                        [顶栏]
│  │    会话标题 / 模型胶囊 / 调试入口 / 助手设置
│  │
│  ├─ [debugOpen=true 分支] .asst-debug
│  │   └─ ChatDebugger (components/ChatDebugger.tsx, 1418 行)   ← 独立调试视图
│  │        └─ lazy(ChatBubble) (components/chat/ChatBubble.tsx, 305 行) ← 旧气泡，懒加载
│  │
│  └─ [debugOpen=false 分支]
│     ├─ .asst-scroll (滚动容器，ref=scrollRef)
│     │   ├─ loading → .asst-loading
│     │   ├─ 空态 → AsstEmpty (AsstShell.tsx:262)  logo+标题+建议卡网格+警告
│     │   └─ .asst-flow (840px 内容列)
│     │       ├─ AsstMessages (components/chat/AsstMessages.tsx, 297 行)  ← 消息流核心
│     │       │    用户消息: .asst-bubble (右对齐) + 附件 + AsstFileChips + 操作条
│     │       │    助手消息: 无气泡，头像 + who 行 + 正文/工具卡 + 操作条
│     │       │      ├─ MessageViewer (components/MessageViewer.tsx, 211 行)  ← Markdown 渲染
│     │       │      │    reasoning 折叠块 + 文本块(dangerouslySetInnerHTML) + code 块(复制)
│     │       │      └─ ToolCallCard (components/chat/ToolCallCard.tsx, 272 行)  ← 工具卡
│     │       │           参数/结果分块复制、风险徽标、三态、用量收尾
│     │       └─ StreamPhaseIndicator (components/chat/StreamPhase.tsx, 62 行)
│     │            思考中/生成中/停滞(20s 无事件)
│     │
│     └─ AsstComposer (components/chat/AsstComposer.tsx, 567 行)  ← 输入区
│          附件缩略图 + 文本附件条 + 自增高文本域 + 底部工具条
│          ├─ EffortPicker (components/chat/EffortPicker.tsx)  4 档思考快捷 pill
│          ├─ 权限胶囊 + AsstPopover (AsstPopover.tsx)  confirm/full（disabled）
│          └─ 模型·等级胶囊 + AsstPopover  三屏(根/模型搜索/推理等级)
│
├─ AsstSettingsDrawer (components/chat/AsstSettingsDrawer.tsx, 约 17KB) [设置抽屉]
│    默认行为 / 系统提示词 / 工具 / AIGX 独有项
│
├─ [sidebarOpen] MobileDrawer > AsstSidebar                  [窄屏左栏]
├─ ConfirmDialog (components/ConfirmDialog)                  [删除二次确认]
└─ [admin && chatSettingsOpen] MobileDrawer > ChatSettingsPanel (components/ChatSettingsPanel.tsx, 152 行)
```

### 辅助模块（非渲染，纯逻辑，各带单测）
| 文件 | 行数 | 职责 |
|---|---|---|
| `chat-state.ts` | 236 | 流式对话请求层 `streamChat`、`buildChatBody`、`toWireMessages`、在途闸、默认系统提示词、`REASONING_LEVELS` |
| `chat-session.ts` | 310 | 会话持久化、旧 localStorage 迁移、`toPersistedMessage/fromPersistedMessage`、服务端配置同步、标题清洗 |
| `asst-attach.ts` | 12.9KB | 附件限额/类型/降采样（`planAttachmentAdd`/`prepareImage`） |
| `asst-model.ts` | 7.6KB | 模型可用性、读图能力、思考档位解析 |
| `asst-message-ops.ts` | 6.7KB | 消息操作判据 `messageActions`（复制/编辑/重生成/分叉是否可用） |
| `tool-calls.ts` | 9.8KB | 工具卡参数/结果视图、阶段推导 |
| `tool-steps.ts` | 10.4KB | 工具步骤聚合 |
| `tool-images.ts` / `tool-meta.ts` | 7.5/5KB | 工具图片、风险元数据 |
| `approval-card.tsx` | 17.5KB | 审批卡（Agent 运维页用，聊天页未直接挂） |
| `channel-lock.tsx` | 8.3KB | 渠道锁徽标（调试器/运维用） |
| `debug-*.tsx` | 多个 | 调试视图专用（流状态机 `debug-stream-state`、报文查看等） |

> **两套渲染并存说明**：`Chat.tsx` 用 `AsstMessages`（新，A2A 形态）；`ChatDebugger`/`Channels.tsx` 用 `ChatBubble`（旧，懒加载）。二者最终都调 `MessageViewer`。改版若统一到 `AsstMessages`，`ChatBubble` 仍被 `Channels.tsx`（渠道调试弹窗）依赖，不能直接删。

---

## 2. 数据流

### 2.1 消息数据结构（`components/chat/types.ts`，31 行）
```ts
interface DebugMessage {
  role: 'user' | 'assistant';
  content: string;
  reasoning?: string;                      // SSE reasoning_content，与正文分离
  attachments?: Array<{kind:'image'|'video'|'audio'; url:string}>;  // 用户多模态
  files?: AssistantTextFile[];             // 用户文本附件(JSON/.info) —— ⚠️ 字段已落，接线部分在 ChatDebugger
  toolCalls?: ToolCallState[];             // 聚合后的工具调用（按 index 拼接）
  usage?: ChatStreamUsage;                 // usage 终帧
  toolState?: 'streaming'|'done'|'interrupted'|'error';  // 驱动气泡/工具卡着色
}
```
- 根类型在 `types/index.ts`：`ChatStreamDelta`(1369)、`ChatStreamUsage`(1329)、`ToolCallDelta`(1342)、`ToolCallState`(1351)、`ChatStreamCallback`(1379)、`ChatSessionSummary`(2916)。
- **消息没有 `id`、没有 `timestamp`、没有 `status` 字段**：`AsstMessages` 用数组 `index` 作 React key，助手消息时间显示用 `timeLabel(Date.now())`（渲染时刻，非发送时刻，AsstMessages.tsx:168）。这是改版的潜在风险点（重排/编辑后时间失真、key 不稳）。

### 2.2 会话状态（全部在 `Chat.tsx` useState/useRef）
- `sessions: PlaygroundSession[]` + `activeId` + `messages: DebugMessage[]`（当前会话消息）。
- **ref 镜像**：`sessionsRef/activeRef/messagesRef` 与 state 同步，避免异步闭包读旧值（Chat.tsx:228-230）。
- **持久化**：`messages` 变更 → 500ms debounce → `api.replaceChatMessages` 整表替换（Chat.tsx:391-399）；卸载时 flush（401-407）。
- **配置**：`config`（模型/思考/系统提示/权限模式/titleModel/titlePrompt），localStorage 键 `aigx_chat_assistant_cfg`，并与服务端 `/api/assistant/config` 双向同步（首启拉取为权威，`configSyncedRef` 防首帧覆盖远端）。
- **模型清单**：`/api/models/available`（含 capabilities），`/api/models/meta`（管理员，reasoning_levels，403 静默降级）。

### 2.3 流式事件如何进状态机（`send`，Chat.tsx:555-679）
1. 组装 `wireHistory`（历史消息 → OpenAI 形态；带附件展开为 content blocks）。
2. `setMessages([...prev, userMsg, {role:'assistant', content:'…', toolState:'streaming'}])` —— **先塞一条占位助手消息**。
3. `streamChat(body, onDelta, signal)` → `api.stream.ts::testChannelChatStream` → `POST /api/channels/chat_test`（SSE）。
4. 每帧经 `readSseResponse` 解析为 `ChatStreamDelta`，回调里 `patchLast()` 只改**最后一条** assistant 消息：
   - `kind:'reasoning'` → 追加 `reasoning`
   - `kind:'tool_call'` → `mergeToolCallDelta` 按 index 拼接
   - `kind:'usage'` → 落 `usage`
   - `kind:'error'` → 拼 `⚠️` + 标 `error`
   - 默认 → 追加 `content`
5. 结束/异常 → `toolState` 置 `done`/`interrupted`/`error`；`busy` 复位。
- **在途闸**：`streamInFlight` 模块级布尔，第二条流直接抛错（chat-state.ts:174-196）。

### 2.4 发送 / 停止 / 重试链路
- **发送**：`send(text, images, files)`；空内容或 busy 直接 return；无模型 toast 拦截。
- **停止**：`stop()` → `controllerRef.current.abort()` → `AbortError` → `toolState:'interrupted'`，正文保留（Chat.tsx:663-672, 681-683）。
- **重试（重新生成）**：`regenerate(index)` 找前一条 user，截断到 index 后重发（Chat.tsx:904-910）。**只对「最后一条有正文的助手消息」可用**（`messageActions` 判据），且**只重发，无「错误消息内联重试按钮」**（仅 ToolCallCard 有 `onRetry`，但聊天页未传）。
- **编辑重发**：`beginEdit(index)` 把内容回填草稿并截断到该条（Chat.tsx:878-883）。

### 2.5 附件与工具调用数据流
- **附件**：`AsstComposer` 拖拽/粘贴/文件选择 → `routeFiles` 按 MIME 分流 → `onAddImages`/`onAddFiles`（Chat.tsx:961-1039）。图片经 `prepareImage` canvas 降采样（≤10MB，≤6 张），文本附件 ≤512KB/≤3 个。发送时展开成 `image_url`/`video_url`/`audio_url` content blocks + 文本附件拼进 text。
- **工具调用**：SSE `tool_calls` 分片 → `lib/toolCallAdapter.ts` 归一化 → `mergeToolCallDelta` 聚合成 `ToolCallState[]` → `ToolCallCard` 渲染。
- **⚠️ 工具执行通道缺失**：聊天页链路（`/api/channels/chat_test`）**不执行工具**，只展示模型吐出的 tool_calls；`chat-state.ts::toolRunUnsupported` 明确返回「暂无执行通道」。真正的工具执行 + 审批在 `ChatDebugger`（调试视图）与 Agent 运维页。

---

## 3. 消息渲染现状（核心）

渲染统一走 `components/MessageViewer.tsx`（211 行，**无第三方依赖，自写解析器**）。

### 3.1 已支持的 Markdown 子集
| 能力 | 支持 | 实现位置 |
|---|---|---|
| 标题 `#~######` | ✅ | MessageViewer.tsx:80-81 |
| 无序/有序列表 | ✅ | :86-94 |
| 引用 `>` | ✅ | :84-85 |
| 分割线 `---` | ✅ | :82-83 |
| 链接（自动识别 URL） | ✅ | :44-65（URL 先占位再转义，防二次转义） |
| 粗体 `**` | ✅ | :56 |
| 行内 code `` ` `` | ✅ | :55 |
| fenced code ` ``` ` | ✅ 语言标签 + 一键复制 + 流式未闭合容错 | :103-137, 189-208 |
| **XSS 安全** | ✅ 全 HTML 先 `escapeHtml` 再 `dangerouslySetInnerHTML` | :35-41 |
| reasoning 折叠块 | ✅ 默认收起、可展开 | :174-188 |

### 3.2 明显缺失（渲染层）
| 能力 | 现状 | 影响 |
|---|---|---|
| **代码语法高亮** | ❌ 纯 `<pre><code>`，无 token 着色 | DeepSeek 风格核心观感缺失 |
| **Markdown 表格** | ❌ 未解析，`\|a\|b\|` 当普通段落 | 数据类回答可读性差 |
| **斜体 / 删除线** | ❌ 只有 `**粗体**`，`*斜体*`/`~~删除~~` 不处理 | 表达力弱 |
| **数学公式** | ❌ 无 KaTeX/MathJax，`$...$` 原样显示 | 技术/学术场景不可用 |
| **嵌套列表 / 任务列表** | ❌ 列表不处理缩进层级，`- [ ]` 不渲染复选框 | — |
| **图片 markdown `![]()`** | ❌ 不解析（仅附件走 `<img>`） | — |
| **脚注 / 定义列表** | ❌ | 低优先 |

> **关键确认**：`package.json`（v1.0.132）**无** `react-markdown`/`remark`/`highlight.js`/`prismjs`/`katex`/`markdown-it`/`marked`。改版若要「DeepSeek 级」markdown 体验，必须在**扩写 MessageViewer 自写解析器** 与 **引入成熟依赖** 之间做架构决策（依赖是负债 vs 体验完整度）。

### 3.3 usage / token
- ✅ 有。无工具卡时在消息 `who` 行下方（AsstMessages 走 ToolCallCard 兜底 `calls=[]`），或 `ChatBubble` 的 `.chat-debugger-msg-meta`。显示输入/输出/总 token，`estimated:true` 时带「估算」角标（ToolCallCard.tsx:253-269）。

### 3.4 复制 / 重新生成 / 编辑
| 操作 | 用户消息 | 助手消息 | 判据 |
|---|---|---|---|
| 复制 | ✅（含 reasoning 拼入） | ✅ | `messageActions` |
| 编辑并重发 | ✅ | ❌ | 仅 user |
| 重新生成 | ❌ | ✅（仅最后一条） | 仅 assistant 最后一条 |
| 从此条分叉 | ❌ | ✅ | `forkAt` |
| 删除 | ✅ | ✅ | 二次确认 |

（`asst-message-ops.ts` 集中判据；流式中的最后一条操作条整条隐藏，AsstMessages.tsx:199-208）

---

## 4. 已有能力 vs 缺失能力（对照现代聊天产品）

| 能力 | 状态 | 证据 |
|---|---|---|
| Markdown 基础 | ✅ 子集 | MessageViewer |
| 代码块 + 复制 | ✅ | MessageViewer:189-208 |
| **代码语法高亮** | ❌ | 无 hljs/prism 依赖 |
| **表格 / 公式 / 斜体** | ❌ | 解析器未覆盖 |
| 思考折叠（reasoning） | ✅ | MessageViewer:174-188 |
| Token 用量 | ✅ 含估算角标 | ToolCallCard |
| 重新生成 | ✅（仅末条） | Chat.tsx:904 |
| 编辑消息 | ✅（仅 user） | Chat.tsx:878 |
| 停止生成 | ✅ | Chat.tsx:681 |
| 会话历史 | ✅ 含搜索?（列表无搜索框，仅模型选择器内搜索） | AsstShell |
| 自动标题 | ✅（前端 summarTitle + 后端 autoTitle 两套） | Chat.tsx:493, ChatSettingsPanel |
| 错误重试 | ⚠️ 工具卡内有 `onRetry`（聊天页未接）；**消息级错误无内联重试按钮** | 仅能点「重新生成」 |
| **滚底悬浮按钮** | ❌ | 无「回到底部」按钮，只有自动贴底（近底 200px 内） |
| **键盘快捷键** | ❌ 仅 Enter 发送 / Shift+Enter 换行 / 编辑框 Esc；**无 ⌘/Ctrl+K、无 Esc 停流、无快捷键面板** | Chat.tsx/Composer 无 ctrlKey/metaKey 处理 |
| 多模态附件 | ✅ 图/视频/音频/文本文件 | asst-attach |
| 消息时间戳 | ⚠️ 助手消息用渲染时刻 `Date.now()`，非真实发送时刻 | AsstMessages.tsx:168 |
| 会话搜索 | ❌ 左栏无搜索框 | — |
| 流式 Markdown 增量渲染 | ⚠️ 每个 delta 全量 `parseBlocks` 重算（无增量） | MessageViewer:144 `useMemo([content])` |

### 缺失能力 Top 10（按改版价值排序）
1. **代码语法高亮**（无高亮依赖，最影响观感）
2. **Markdown 表格**（数据类回答刚需）
3. **数学公式**（KaTeX，技术场景）
4. **滚底悬浮按钮**（长对话必须）
5. **键盘快捷键**（Esc 停流、⌘K 新对话、/ 聚焦输入等）
6. **消息级错误内联重试**（当前只能「重新生成」整条）
7. **Markdown 斜体/删除线/嵌套列表/任务列表**
8. **消息真实时间戳**（当前是渲染时刻）
9. **会话搜索**（左栏）
10. **图片 markdown `![]()` 渲染**（模型输出的图无法显示）

---

## 5. 性能现状

| 维度 | 现状 | 风险 |
|---|---|---|
| 懒加载 | ✅ `ChatBubble` 用 `lazy()`（ChatDebugger.tsx:29）；`ChatDebugger` 整块在 Chat 页**静态 import**（Chat.tsx:30），仅当 debugOpen 才渲染但代码仍进主 chunk | ChatDebugger 63KB+ 体积可考虑 lazy |
| `React.memo` | ❌ **全聊天组件零 memo** | 父组件任何 state 变更（如 `copiedIndex`、`draft`）→ AsstMessages 整列表重渲染 |
| `useMemo` | 部分：Chat.tsx 8 处（派生 sessionItems/title/模型可用性等）；AsstMessages **0 处**；Composer 2 处 | 消息列表无记忆化 |
| 流式整树重渲染 | ⚠️ **是**。每 delta → `setMessages` 新数组 → AsstMessages 全 map 重渲染 → **每条消息的 `MessageViewer` 都重跑 `parseBlocks`**（尽管只有最后一条变）。无 `memo` + key 用 index，全量 reconcile | **核心性能风险**：长对话 + 高频 delta 时 CPU 抖动，尤其带大段代码/工具卡时 |
| 大列表虚拟化 | ❌ **无**（无 react-window/react-virtual/virtuoso） | 超长历史（数百条）全量 DOM，滚动/首屏变慢 |
| 滚动 | 自动贴底（近底 200px 阈值，Chat.tsx:373-378）；CSS `overflow-anchor:none` | 无「新消息提示条」，用户上翻时新消息静默追加 |
| 解析成本 | `parseBlocks` 每次 content 变化全量切分 + `renderText` 全量转 HTML 字符串 | 流式时 O(n²) 式重算（每帧从头解析整段） |

> **性能 Top 风险**：① 无 memo → 流式整树重渲染；② 无虚拟化 → 长会话 DOM 膨胀；③ `parseBlocks` 流式全量重算；④ `ChatDebugger` 未懒加载进主包。

---

## 6. 测试覆盖

### 6.1 基线用例数（`it/test` 计数）
| 文件 | 用例 |
|---|---|
| `pages/Chat.test.tsx` | 5 |
| `components/chat/asst-messages.test.tsx` | 10 |
| `components/chat/asst-composer.test.tsx` | 11 |
| `components/chat/tool-call-card.test.tsx` | 12 |
| `components/chat/debug-stream-state.test.tsx` | 23 |
| `components/chat/approval-card.test.tsx` | 22 |
| `components/chat/approval-hook.test.tsx` | 9 |
| `components/chat/channel-lock.test.tsx` / `channel-lock-hook.test.tsx` | 10 / 7 |
| `components/chat/asst-attach.test.ts` | 12 |
| `components/chat/asst-model.test.ts` | 10 |
| `components/chat/asst-message-ops.test.ts` | 9 |
| `components/chat/tool-calls.test.ts` | 12 |
| `components/chat/tool-images.test.ts` | 12 |
| `components/chat/tool-meta.test.ts` | 8 |
| `components/chat/tool-steps.test.ts` | 10 |
| `components/chat/debug-chunk/message-meta/mount/traffic-view` | 11/9/4/9 |
| `components/MessageViewer.test.tsx` | 5 |
| **components/chat + MessageViewer 合计** | **约 214** |
| **含 Chat.test.tsx 前端聊天相关合计** | **约 219** |

### 6.2 E2E（Playwright）
| 文件 | test |
|---|---|
| `e2e/chat-asst-surfaces.spec.ts` | 7 |
| `e2e/chat-sessions.spec.ts` | 7 |
| `e2e/chat-sse-tool-calls.spec.ts` | 8 |

### 6.3 覆盖行为摘要
- `Chat.test.tsx`：钉四件事——左栏（新对话/列表/空态）、右栏空态、输入区（文本域/发送/模型胶囊/权限胶囊/思考 pill）、调试入口切换、设置抽屉含「AIGX 独有项」。
- `MessageViewer.test.tsx`：粗体+行内 code、fenced code 独立成块+复制、流式未闭合 fence 兜底、**XSS 转义**、reasoning 折叠。
- `asst-messages/composer`：消息操作判据、附件分流/上限。
- `tool-*`：工具卡三态、参数/结果视图、阶段推导、图片、元数据。
- **缺口**：无「流式增量正确拼接」的 AsstMessages 级单测（在 debug-stream-state 里测）；无「滚底/快捷键/高亮/表格」用例（功能本身也不存在）。

---

## 7. 样式体系

- **框架**：**Tailwind CSS 3.4**（`tailwind.config.ts`，`darkMode: ['selector','[data-theme="dark"]']`）+ **大量手写 CSS**（聊天页主样式在 `pages/Chat.css`，**1632 行**；组件另有 `MessageViewer.css` / `ToolCallCard.css` / `ChatDebugger.css`）。
- **配色 token 定义在 `src/App.css`**（`index.css` 为空/不存在）：
  - `:root`（浅色，App.css:167 起）与 `:root[data-theme="dark"]`（:302 起）。
  - 语义 token：`--bg-color`、`--surface-2/3`、`--text-1/2/3`、`--control-bg/border`、`--accent-color`（浅黑/深白）、`--border-color`、`--card-bg`、`--danger-color` 等；聊天页大量用 `--text-faint`、`--hover-bg`、`--line-strong`、`--danger-soft`。
  - Tailwind 通过 `glass.*` 桥接这些 CSS 变量（tailwind.config.ts colors）。
- **主题切换机制**：`<html data-theme="dark">`（非 `.dark` 类），由 `lib/theme.ts` 控制。
- **聊天页布局关键尺寸**：`.asst-layout`（Chat.css:495）左右分栏；`.asst-flow` 840px 内容列（:779）；移动端 900px 断点左栏转 MobileDrawer（:1594-1595）。

> **改版提示**：聊天页样式**主要靠手写 CSS 类**（`.asst-*`），Tailwind 更多用于其他页面。改版若要贴 DeepSeek 视觉，改 `Chat.css` + `MessageViewer.css` + `ToolCallCard.css` 三处即可，token 统一从 App.css 语义变量取，勿硬编码颜色。

---

## 8. 给 architect 的关键提醒

1. **markdown 依赖是首要架构决策**：现自写解析器只覆盖子集且无高亮。DeepSeek 级体验需在「扩写自写解析器」与「引入 react-markdown+shiki/katex」间拍板——后者动 package.json + 需评估 XSS（当前靠全量 escape 保安全，引入依赖要保留这条）。
2. **两套渲染并存**：`AsstMessages`(新) vs `ChatBubble`(旧，被 `Channels.tsx` 依赖)。改版渲染层改动需明确是否同步 `ChatBubble`，否则渠道调试弹窗视觉割裂。
3. **消息无 id/时间戳**：重排、编辑、虚拟化前需补稳定 key 与真实时间戳，否则改版会踩 key 不稳的坑。
4. **性能三条硬伤**：无 memo、无虚拟化、流式 `parseBlocks` 全量重算。改版若保留「整树 setState 流式」，长对话必卡。
5. **工具执行通道在聊天页缺失**：`/api/channels/chat_test` 只出 tool_calls 不执行；DeepSeek 式「工具卡交互」若要真执行，需走后端工具通道（当前只在 ChatDebugger/Agent 页）。
6. **测试基线约 219（前端单测）+ 22（E2E）**：改版须保绿；新增 markdown/高亮/滚底/快捷键需补对应用例（MessageViewer.test.tsx 是首要扩展点）。
7. **样式改动面收敛**：Chat.css / MessageViewer.css / ToolCallCard.css 三文件 + App.css 语义 token，不要引入第二套配色源。

---

*本文档为只读审计产物，未修改任何 `frontend/src` 文件。工作区同事未提交改动（pricing/storage_reports/subscriptions/users_models/RatioPanel/Dashboard/ModelPricePage 等）未触碰。*
