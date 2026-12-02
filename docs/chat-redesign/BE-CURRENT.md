# AIGX 聊天链路后端现状地图（BE-CURRENT）

> 审计日期：2026-12-02 ｜ 审计人：be-auditor ｜ 范围：`src/`（Rust/axum 后端）聊天链路（只读，未编译 Rust、未改产品代码）
> 目标：参照 DeepSeek 官方 chat demo 改版前，钉清「后端已提供什么、还缺什么」，作为 architect 出蓝图的事实底座。
> 数据来源：实读源码 + `grep`。所有行号对应当前工作树（VERSION 1.0.132）。
> ⚠️ 工作区有同事未提交改动（`src/api/admin/purge.rs`、`src/main.rs` 等），本审计**未触碰、未提交**；引用 main.rs 行号时以当前工作树为准。

---

## 0. 结论速览（TL;DR）

- **聊天页（`/chat`）不走数据面 `/v1/chat/completions`**，而走管理面旁路 **`POST /api/channels/chat_test`**（`handle_channel_chat_test`）。它按「登录用户 + 按次扣配额」计费（每次 2 配额，管理员豁免），**不绑定 API Key**。这是理解全部行为的前提。
- **会话/历史已完整落库**：`src/chat_session/` 提供会话 CRUD + 消息整表替换 + fork + 手工/自动/LLM 三态标题，按用户隔离。前端 500ms debounce 整表替换。
- **流式基础能力齐全**：OpenAI 协议路径 SSE 原样透传（含 `reasoning_content` / `tool_calls` 增量），并**注入 `stream_options.include_usage`** 让上游回 usage 终帧；账号池路径由后端把各家私有协议归一化成 OpenAI 方言 SSE，并在流尾**合成 usage 帧**（带 `estimated` 标记）。前端 `stream.ts` 已能解析 reasoning / usage / tool_call。
- **主要缺口集中在 3 处**：① **`system_prompt` 被后端静默丢弃**（请求结构体无该字段，serde 忽略未知键）——用户在聊天页配的系统提示词到不了上游，这是真 bug；② **Anthropic 协议透传路径**的 `thinking`（推理）与 `usage` 不会归一化给前端（但聊天页硬编码 `protocol:'openai'`，主路径不受影响）；③ **`chat_test` 未登记在途请求**，因此没有服务端协作取消/在途可见（停止=纯客户端 AbortController 断连）。
- **相对新 UI 六项需求**：流式 usage（部分支持，OpenAI 主路径已支持）、思考过程（部分支持，主路径已支持）、停止生成（部分支持，客户端断连有效、无服务端协作取消）、重生成参数（已支持，复用 chat_test，无专门端点）、标题生成（已支持，后端默认关闭）、消息编辑持久化（已支持）。

---

## 1. 前端实际调用的接口清单

聊天页前端调用面（实读 `frontend/src/pages/Chat.tsx`、`chat-state.ts`、`chat-session.ts`、`api/stream.ts`、`api/endpoints/*.ts`，并反查后端 handler）：

| # | 方法 + 路径 | 用途 | 请求结构 | 响应结构 | 后端 handler |
|---|---|---|---|---|---|
| 1 | `POST /api/channels/chat_test` | **本轮对话（SSE 流式）** —— 聊天主链路 | `ChannelChatTestRequest`（见 §2.1） | 流式：`text/event-stream`（见 §2.2）；非流式：`{success, data:{content, model, usage}}` | `api::admin::handle_channel_chat_test`（`src/api/admin/legacy.rs:4159`） |
| 2 | `GET /api/chat/sessions` | 列出我的会话（按 `updated_at` 倒序） | — | `{success, data: ChatSession[]}` | `chat_session::handle_list_chat_sessions`（`src/chat_session/mod.rs:406`） |
| 3 | `POST /api/chat/sessions` | 新建会话 | `{title?, model?, updated_at?}` | `{success, data: ChatSession}` | `handle_create_chat_session`（mod.rs:430） |
| 4 | `GET /api/chat/sessions/:id` | 会话详情 + 全部消息 | — | `{success, data:{session, messages[]}}` | `handle_get_chat_session`（mod.rs:454） |
| 5 | `POST /api/chat/sessions/:id/rename` | 改标题（→ `title_source="user"`） | `{title}` | `{success, data:null}` | `handle_rename_chat_session`（mod.rs:482） |
| 6 | `POST /api/chat/sessions/:id/fork` | 从第 N 条分叉（含该条，0-based） | `{message_seq}` | `{success, data:{session, copied, dropped}}` | `handle_fork_chat_session`（mod.rs:519） |
| 7 | `PUT /api/chat/sessions/:id/messages` | **整表替换消息**（编辑/重发后 debounce 落盘） | `{messages:[{role,content,extra?}], touch?}` | `{success, data:{count}}` | `handle_replace_chat_messages`（mod.rs:606） |
| 8 | `POST /api/chat/sessions/:id/messages` | 追加一条（导入旧 localStorage） | `{role, content, extra?}` | `{success, data:{seq}}` | `handle_append_chat_message`（mod.rs:556） |
| 9 | `DELETE /api/chat/sessions/:id` | 删会话（不级联子会话） | — | `{success, data:null}` | `handle_delete_chat_session`（mod.rs:659） |
| 10 | `GET /api/models/available` | 模型下拉（含 `capabilities`，剔除未定价） | — | `{success, data:[{id, owned_by, context_length, capabilities, price_*}]}` | `api::admin::handle_available_models`（`src/api/admin/channels.rs:512`） |
| 11 | `GET /api/models/meta` | 逐模型 `reasoning_levels`（**仅管理员**，403 静默降级） | — | `{success, data:{model: meta}}` | `api::admin::handle_model_meta_list`（`src/api/admin/pricing.rs:545`） |
| 12 | `GET/PUT /api/assistant/config` | 助手配置服务端权威副本（整块 JSON） | PUT `{config}`（**仅管理员**写） | `{success, config}` | `admin::assistant_config::handle_get/put_assistant_config`（`src/api/admin/assistant_config.rs`） |
| 13 | `GET/PUT /api/chat/settings` | LLM 自动标题开关/模型/渠道（**仅管理员**） | PUT snake_case：`{auto_title?, title_model?, title_channel?, title_prompt_chars?}` | `{success, data:{autoTitle, titleModel, titleChannel, titlePromptChars}}` | `admin::settings::handle_get/update_chat_settings`（`src/api/admin/settings.rs:544/557`） |

> 前端请求体走 `frontend/src/api/endpoints/agent_chat.ts`（会话）+ `api/endpoints/routing.ts::testChannelChat`（聊天）+ `api/stream.ts::testChannelChatStream`（SSE）。

---

## 2. 流式协议

### 2.1 请求体 `ChannelChatTestRequest`（`src/api/admin/legacy.rs:3239-3275`）

```
channel_id        String   // 普通用户必须为空（否则 403，防探测他人渠道）；管理员可指定
protocol          String   // "openai"(默认) | "anthropic"；聊天页硬编码 "openai"
message           Value    // string 或 OpenAI content blocks 数组（多模态：text/image_url/video_url/audio_url）
history           Vec<Value> // 之前的轮次（role/content，OpenAI 形态）
model             String
stream            bool     // 默认 true
temperature/top_p/max_tokens/frequency_penalty/presence_penalty  Option<...>
reasoning_effort  Option<String>  // off/空→不发；low/medium/high 原样
```

**⚠️ 关键缺口：结构体没有 `system_prompt` 字段，也无 `#[serde(flatten)]`。** 前端 `Chat.tsx:611` 与 `ChatDebugger.tsx:606` 都会 `body.system_prompt = ...`，但 serde 默认忽略未知键 ⇒ **系统提示词被静默丢弃，到不了上游**（后端构建 messages 时只 `history + 当前 message`，`legacy.rs:4317-4318`，无 system 注入）。

**权限**：`verify_user`（登录即可，`legacy.rs:4167`）；普通用户 `channel_id` 非空 → 403（4172-4178）；普通用户受分组模型白名单约束（4189-4200）。**计费**：每次成功请求扣 2 配额（订阅池优先 + 钱包兜底），管理员豁免（`charge_chat_test_request`，`legacy.rs:3306`）。

### 2.2 三条流式实现路径

聊天页 `protocol:'openai'`，按渠道类型落到两条之一：

| 路径 | 触发条件 | 实现 | wire 形状 |
|---|---|---|---|
| **A. OpenAI 透传** | 普通（非账号池）渠道 | `chat_test_attempt_once` → `resp.bytes_stream()` 原样转发，外包 `KeepaliveStream`（`legacy.rs:3939-3978`） | 上游 OpenAI SSE 原样；后端**不改写**，仅每 15s 空闲注入 `: keepalive` 注释行 |
| **B. 账号池归一化** | `channel_type == Account` | `AccountBridge::chat_stream` → `account_chat_test_stream`（`legacy.rs:4600-4802`） | 后端把各家私有协议归一化为 **OpenAI `chat.completion.chunk`** SSE |
| C. Anthropic 透传 | `protocol:'anthropic'`（聊天页不用） | `resp.bytes_stream()` 原样转发（`legacy.rs:4072-4108`） | Anthropic 原生 SSE 原样（`event: content_block_delta` 等） |

### 2.3 chunk 结构（账号池归一化路径 B 的帧，`legacy.rs:4645-4689`）

```jsonc
data: {
  "id":"...", "object":"chat.completion.chunk", "created":1700000000, "model":"...",
  "choices":[{
    "index":0,
    "delta":{
      "content":"正文增量",
      "reasoning_content":"思考增量",      // 仅当 chunk.delta.reasoning 存在（见下）
      "tool_calls":[{"index":0,"id":"...","type":"function","function":{"name":"...","arguments":"..."}}]
    },
    "finish_reason":"stop|length|content_filter|tool_calls|null"
  }]
}
```

OpenAI 透传路径 A 的帧结构由上游决定，通常是同样的 `choices[0].delta`（含 `reasoning_content`、`tool_calls`）。

### 2.4 reasoning（思考过程）是否下发

- **账号池路径 B**：`bridge` 把 Anthropic `thinking_delta`、OpenAI `reasoning_content`、各家私有推理字段统一归一化到 `chunk.delta.reasoning`，后端写进 `delta.reasoning_content`（`legacy.rs:4648-4651`）。✅ 下发。
- **OpenAI 透传路径 A**：上游发 `reasoning_content` 就原样透传（后端不改写）。✅ 取决于上游是否发；主流推理模型（DeepSeek 等）会发。
- **Anthropic 透传路径 C**：上游发 `content_block_delta` / `delta.type=="thinking_delta"` / `delta.thinking`，**后端不改写**；前端 `handleSseFrame`（`api/stream.ts:111-115`）只认 `parsed.delta.text`，**不解析 `thinking`** ⇒ Anthropic 协议下思考过程**到不了 UI**。⚠️（聊天页不走此路径）

### 2.5 usage（token 用量）是否下发

- **注入 `include_usage`**：OpenAI 请求体在 `build_openai_chat_test_payload` 里 `stream_options.include_usage=true`（`legacy.rs:3376-3378`），让上游在流尾发 usage 终帧；个别不识别该字段的老上游 400 时**去字段重试一次**（`legacy.rs:3895-3922`）。
- **账号池路径 B**：上游真 usage 优先（`chunk.usage` → `usage_slot`）；缺失时**合成** `{prompt_tokens, completion_tokens, total_tokens}` 并带顶层 `estimated:true`（`resolve_tail_usage` / `usage_tail_frame`，`legacy.rs:4494-4533`）。尾帧形态：`choices:[]` + `usage:{...}`，紧接 `data: [DONE]`。✅ 下发（含估算角标语义）。
- **OpenAI 透传路径 A**：上游若回 usage 终帧，原样透传（前端 `extractUsage` 认 `choices:[]` + 顶层 `usage`，`lib/toolCallAdapter.ts:119`）。✅ 取决于上游。
- **Anthropic 透传路径 C**：上游 usage 是 `input_tokens/output_tokens` 命名，`openai_stream_usage`（`legacy.rs:4966`）**刻意不消费**（避免计费打成 0），前端 `extractUsage` 也只认 `prompt_tokens/completion_tokens` ⇒ Anthropic 协议下 usage **不到 UI**。⚠️（聊天页不走此路径）

> **计费口径 vs 展示口径**：账号池路径「展示 = 扣费」同源（估算分支回写 slot 供 Drop 守卫记账，`legacy.rs:4773-4790`）；OpenAI 透传路径**不做** prompt 估算兜底，断线时日志 token 仅供参考（`legacy.rs:5078-5092` 有裁决注释）。

### 2.6 结束信号 / 中断处理

- **结束信号**：OpenAI 路径 A 由上游发 `data: [DONE]`；账号池路径 B 由后端补 `usage 尾帧 + data: [DONE]`；Anthropic 路径 C 由上游发 `message_stop`。前端 `handleSseFrame`（`stream.ts:53-128`）终止判据：`[DONE]` / `message_stop` / 错误帧；**缺 `[DONE]` 不算错误**（Trae 等上游不发，调用方在流结束补收尾，`stream.ts:267-268`）。
- **错误帧**：
  - 账号池路径 B 中途出错：`event: error` + `data: {"error":{"message","type","code"}}` + `data: [DONE]`（`legacy.rs:4691-4703`）；**出错后不补 usage 尾帧**（防错误气泡后挂估算数字，`usage_tail_bytes`，`legacy.rs:4550-4565`）。
  - OpenAI 透传路径 A：后端**不合成**错误帧，原样透传上游（上游可能直接断流或发错误）。
  - 非流式全败：HTTP 502 + `{success:false, error, attempts[], filtered[], candidateCount, triedCount}`（`legacy.rs:4474-4485`）。
- **中断（用户点「停止」）**：前端 `stop()` → `AbortController.abort()`（`Chat.tsx:681`）→ 浏览器断连 → 后端流被 drop → **Drop 守卫兜底记账**（`AccountStreamGuard` / `ChatTestLogGuard`，`legacy.rs:4727-4756 / 5069-5114`），不漏记不重记。**`chat_test` 未登记在途请求**（`cancel: None, _inflight: None`，`legacy.rs:5130-5138 / 4793-4801`），所以**没有服务端协作取消**、也**不出现在「在途请求」列表**（数据面 `/v1/*` 有，见 §4）。

### 2.7 保活

`KeepaliveStream`（`src/sse.rs:269`）在空闲期注入 `: keepalive\n\n` 注释行（间隔 `SSE_KEEPALIVE_INTERVAL = 15s`，`src/bridge/mod.rs:967`），防长思考时 CDN/反代断流。前端 `splitSseFrames` 忽略注释行。

---

## 3. 会话 / 历史持久化

**已落库，按用户物理隔离**（`src/chat_session/mod.rs`）。

- **存储键**：`chat_session:{user_id}:{id}`（元信息）、`chat_msg:{user_id}:{id}:{seq:08}`（单条消息，seq 8 位零填充保字典序=时间序）。底层 `FileStore`（默认 SQLite KV / 文件）。
- **会话元信息 `ChatSession`**（mod.rs:66-83）：`id, user_id, title, model, created_at, updated_at, parent_session_id?, forked_from_seq?, title_source?`。
- **消息 `ChatMessage`**（mod.rs:94-103）：`role, content, extra?(自由 JSON), created_at`。**`extra` 是扩展位**：前端把 `reasoning / tool_calls / tool_state / usage / attachments` 全部塞进 `extra` 存取（`chat-session.ts:124-163` 的 `toPersistedMessage/fromPersistedMessage`），保证旧后端（忽略 extra）与旧数据（无 extra）双向兼容。
- **保存策略**：前端 `messages` 变更 → 500ms debounce → `PUT .../messages` **整表替换**（`Chat.tsx:391-399`）；卸载时 flush（401-407）。后端 `replace_messages` 先删旧再写新（mod.rs:281-307）。
- **标题三态**（`title_source`）：`"user"`（手工改名，永不自动覆盖）/ `"auto"`（首条消息截 30 字）/ `"llm"`（LLM 生成）。旧数据无字段时保守按「非缺省标题=用户命名」处理。
- **LLM 自动标题**（`src/chat_session/title.rs`）：会话首条用户消息落库后，`append`/`replace` 触发 `spawn_auto_title`，`tokio::spawn` 进程内自环调用（复用 `agent::llm::chat_once_as`，渠道调度+failover），**开关 `[chat].auto_title` 默认 `false`**（`config.rs:428-429`），失败静默保持截断标题；飞行中用户改名则写回守卫拒绝覆盖。
- **fork**：从第 N 条（含）复制，有界（200 条 / 128KiB，超限保尾部，`dropped` 如实返回）；删父不级联（子会话悬空容忍）。
- **旧数据迁移**：旧版存 localStorage，首启 `listChatSessions` 为空时 `importLegacySessions()` 一次性搬进后端并清旧键（`chat-session.ts:188`）。

> 结论：**会话/历史/编辑/分叉/标题持久化后端已完备**，前端改版不需要为「存哪里」另造机制。

---

## 4. 相对新 UI 需求的缺口清单

按任务给定的六项 + 审计额外发现，逐条标「已支持 / 部分支持 / 缺失」，附证据与影响。

| 需求 | 状态 | 证据 / 说明 |
|---|---|---|
| **① 流式 usage（token 用量）** | **部分支持**（主路径已支持） | OpenAI 协议 + 普通渠道：注入 `include_usage`，上游回 usage 终帧原样透传；账号池渠道：后端合成 usage 尾帧（带 `estimated`）。前端 `extractUsage` 已解析。**缺口**：Anthropic 协议透传路径 usage 不到 UI（聊天页不用）；上游若不回 usage 且非账号池路径，则无数字。 |
| **② 思考过程字段（reasoning/thinking）** | **部分支持**（主路径已支持） | OpenAI 协议：`delta.reasoning_content` 下发（账号池归一化 / 普通渠道透传）；前端 `handleSseFrame` 认 `reasoning_content`/`reasoning`（`stream.ts:117-126`），`DebugMessage.reasoning` 已存/已渲染折叠块。**缺口**：Anthropic 协议透传 `thinking_delta` 不归一化（聊天页硬编码 openai，不受影响）。 |
| **③ 停止生成取消语义** | **部分支持** | 客户端 `AbortController.abort()` 断连有效，Drop 守卫兜底记账，正文/推理保留（`toolState:'interrupted'`）。**缺口**：`chat_test` 未登记在途请求 ⇒ 无服务端协作取消、无「终止」API、不显示在在途列表。数据面 `/v1/*` 有在途登记 + `POST /api/logs/inflight/:id/terminate`（`admin::logs::handle_terminate_inflight`，`src/api/admin/logs.rs:716`）+ `GuardedStream.cancel` 信号，但**聊天页走的是 chat_test 旁路，享受不到**。 |
| **④ 重生成参数** | **已支持**（数据面无需改） | 后端无专门「重生成」端点；前端 `regenerate()` 截断到最后一条 user 后重发 chat_test（`Chat.tsx:904`）。参数（temperature 等）已在 `ChannelChatTestRequest` 透传。**若新 UI 要「换参数重生成」，后端字段已具备**（除非要 system_prompt，见缺口 ⑦）。 |
| **⑤ 标题生成** | **已支持**（后端默认关闭） | 后端 LLM 自动标题（`chat_session/title.rs`）已实现，开关 `[chat].auto_title` **默认 false**，管理员经 `PUT /api/chat/settings` 开。前端另有 `summarizeTitle()` 走 chat_test 自生成（双路径并存）。**缺口**：默认关 + 仅管理员可开，普通用户拿不到后端 LLM 标题（前端本地总结可兜底）。 |
| **⑥ 消息编辑持久化** | **已支持** | `PUT .../messages` 整表替换（debounce）；前端 `beginEdit()` 回填草稿并截断，重发后 debounce 落盘。编辑历史、`extra` 扩展位（reasoning/tool_calls/usage）均随存随取。 |

### 审计额外发现（超出六项，但影响改版）

| # | 发现 | 状态 | 证据 / 影响 |
|---|---|---|---|
| ⑦ | **`system_prompt` 被后端静默丢弃** | **缺失（真 bug）** | `ChannelChatTestRequest`（legacy.rs:3239-3275）无 `system_prompt` 字段，serde 忽略未知键；构建 messages 只 `history + message`（legacy.rs:4317-4318）。前端 `Chat.tsx:611`、`ChatDebugger.tsx:606` 都发该字段 ⇒ **用户配的系统提示词永远到不了上游**。若新 UI 把「系统提示词」当显性功能，必须先修此缺口。 |
| ⑧ | **工具调用只展示不执行** | 缺失（产品选择） | chat_test 只把模型吐的 `tool_calls` 透传给前端展示，**不执行**（`chat-state.ts::toolRunUnsupported` 明确「暂无执行通道」）。真执行在 ChatDebugger/Agent 运维页。DeepSeek 式「工具卡真跑」需另建后端工具通道。 |
| ⑨ | **消息无服务端真实时间戳到 UI** | 部分 | `ChatMessage.created_at` 后端有存（append/replace 写 `now_ts()`），但前端 `fromPersistedMessage`（chat-session.ts:145）**不读 `created_at`**，助手消息时间用渲染时刻 `Date.now()`（AsstMessages.tsx:168，见 FE-CURRENT §2.1）。后端字段已具备，前端未接。 |
| ⑩ | **无消息级「重新生成」参数化 / 无多候选** | 缺失 | 一次请求一条流，无 n>1 / 无候选切换。DeepSeek 式「多版本重生成切换」需后端支持多候选（当前无）。 |
| ⑪ | **`/api/models/meta` 仅管理员** | 部分 | `reasoning_levels` 普通用户 403（`pricing.rs:549` verify_admin），前端静默降级到本地四档。普通用户的思考档位候选不精确。 |

### 优先级（供 architect）

- **P0（阻塞改版体验 / 真 bug）**：⑦ `system_prompt` 丢弃 —— 若新 UI 显性暴露系统提示词，必须先修。
- **P1（影响核心观感）**：①③ —— usage/停止若要在主路径做到「DeepSeek 级」完整，需确认 Anthropic 协议是否纳入（当前聊天页只 openai，风险低）；③ 若要「服务端可取消/在途可见」，需把 chat_test 接入 inflight。
- **P2（增强）**：⑤ 后端自动标题默认关（可保持前端兜底）、⑧ 工具真执行、⑨ 时间戳接线、⑩ 多候选。

---

## 5. 若改后端：涉及文件与大致改动面（只判断，不实施）

### 5.1 方案判断

聊天页当前走 `POST /api/channels/chat_test`（管理面旁路，按次扣配额、不绑 Key、不登记在途、system_prompt 丢失、只出 tool_calls 不执行）。新 UI 若要「更丰富的返回展示 + 停止 + 重生成 + 工具执行」，有两条路：

- **路线 A（小改，保留 chat_test）**：补齐 chat_test 的字段与流行为。改动集中、风险低，但 chat_test 本质是「调试旁路」，长期扩展（工具执行、多候选、服务端取消）会越补越拧。
- **路线 B（迁到数据面 `/v1/chat/completions`）**：让聊天页走正式数据面（已有 `reasoning_content` 透传、usage 终帧、在途登记、`GuardedStream.cancel`、工具调用透传），但要解决「会话认证用户如何拿到 API Key / 如何按次计费」的身份桥接（数据面按 Key 计费，聊天页是会话认证 + 按次扣配额）。**这是架构决策，需 lead/architect 拍板**，不是单纯补字段。

> 审计倾向：**近期路线 A 修 ⑦③ 等硬缺口，中期评估路线 B**（身份/计费桥接是主要成本）。

### 5.2 路线 A 的改动面（若维持 chat_test）

| 文件 | 改动面 | 目的 |
|---|---|---|
| `src/api/admin/legacy.rs:3239-3275` | `ChannelChatTestRequest` 加 `system_prompt: Option<String>`（及可选 `n`/候选数等） | 修 ⑦；为多候选留字段 |
| `src/api/admin/legacy.rs:3340-3380` `build_openai_chat_test_payload` | 注入 system message（OpenAI 协议把 system 拼到 messages 头；Anthropic 协议塞 `system` 顶层字段，见 `legacy.rs:4023-4049` 现有 Anthropic 体） | 让 system_prompt 真正生效 |
| `src/api/admin/legacy.rs:4317-4318`（消息构建）/`3748-3756`（账号池 messages） | 把 system_prompt 并入 messages | 同上 |
| `src/api/admin/legacy.rs:3939-3978 / 4600-4802` | 若要在途可见/服务端取消：用 `state.inflight.begin(...)` 登记 + `GuardedStream.cancel = Some(cancel_signal)`（当前 `cancel: None`） | 修 ③（对齐数据面 `chat.rs:465-471` 的写法） |
| `src/api/admin/legacy.rs:4072-4108`（Anthropic 透传） | 若要支持 Anthropic 协议 reasoning/usage：不能原样透传，需经 bridge 归一化（参考数据面 `api/anthropic.rs` + `bridge/anthropic.rs:918-943`） | 修 ②① 的 Anthropic 分支（当前聊天页不用，优先级低） |
| `src/chat_session/mod.rs` + `title.rs` | 标题默认开关、`created_at` 透出（若要真实时间戳） | ⑤⑨ |
| `src/config.rs:422-454` | `ChatConfig`（自动标题开关/模型/渠道/截断长度） | ⑤（如需调整默认或加字段） |
| `src/sse.rs:269` `KeepaliveStream` | 已够用，无需改 | — |

### 5.3 路线 B 的改动面（若迁数据面，供参考）

| 文件 | 关注点 |
|---|---|
| `src/api/openai/chat.rs:1061-1199` | 流式已具备：`reasoning_content` 透传（1099）、usage 终帧（1147-1174）、tool_calls 聚合（1100-1128）、错误帧（1177-1198） |
| `src/api/openai/chat.rs:465-471 / 1372-1380` | 在途登记 + `cancel_signal` 挂流（`GuardedStream`），`/api/logs/inflight/:id/terminate` 可终止 |
| `src/api/anthropic.rs:803-1813` | Anthropic 数据面：`thinking_delta`→reasoning（bridge 内）、usage 合并、在途登记 + 取消 |
| `src/api/auth.rs` / `src/api/openai/billing.rs` | **身份/计费桥接**：会话认证用户 → 数据面 Key 语义；按次 2 配额 vs 按 token 计费的切换（路线 B 的主要成本） |
| `src/main.rs:3618-3680` | 数据面路由注册（`/v1/chat/completions`、`/v1/messages`） |

### 5.4 改后端的纪律提醒（写进蓝图时保留）

- 本仓**本地不编译 Rust**（无 MSVC），改动靠 CI（`cargo check` 6 组合 + `clippy -D warnings` + `cargo test`）。
- `chat_test` 计费（按次 2 配额）与数据面（按 token）**口径不同**，迁移方案 B 时不能混用记账路径，否则重复/漏扣。
- 账号池路径「展示 = 扣费同源」（估算回写 slot）；OpenAI 透传路径刻意不做 prompt 估算兜底（`legacy.rs:5078-5092` 有裁决注释）——改动 usage 尾帧逻辑时勿破坏「错误帧后不补 usage 帧」不变量（有单测钉住，`usage_tail_bytes`）。
- `chat_session` 的 `extra` 是自由 JSON、前端拥有形状；后端**不要**给 `extra` 加白名单/合并（沿用 `assistant_config.rs` 的「不透明存储」先例）。

---

## 6. 关键锚点速查

| 主题 | 位置 |
|---|---|
| chat_test handler | `src/api/admin/legacy.rs:4159` |
| chat_test 请求体 | `src/api/admin/legacy.rs:3239-3275` |
| OpenAI 请求体构造（含 include_usage） | `src/api/admin/legacy.rs:3340-3380` |
| 单渠道尝试（三协议分支） | `src/api/admin/legacy.rs:3714-4156` |
| failover 候选链 | `src/api/admin/legacy.rs:3599-3701` |
| 账号池归一化流 | `src/api/admin/legacy.rs:4600-4802` |
| usage 尾帧合成 | `src/api/admin/legacy.rs:4494-4565` |
| OpenAI/Anthropic 透传包装流 | `src/api/admin/legacy.rs:4980-5138` |
| 会话存储/CRUD/fork | `src/chat_session/mod.rs` |
| LLM 自动标题 | `src/chat_session/title.rs` |
| `[chat]` 配置 | `src/config.rs:422-454` |
| 聊天设置端点 | `src/api/admin/settings.rs:544/557` |
| 助手配置端点 | `src/api/admin/assistant_config.rs` |
| 模型清单（含 capabilities） | `src/api/admin/channels.rs:512` |
| 模型 meta（reasoning_levels，admin） | `src/api/admin/pricing.rs:545` |
| 在途登记 + 终止 | `src/log/inflight.rs` / `src/api/admin/logs.rs:716` |
| SSE 保活 | `src/sse.rs:269` / `src/bridge/mod.rs:967` |
| 数据面 chat（对照） | `src/api/openai/chat.rs:1061-1199` |
| 数据面 Anthropic（对照） | `src/api/anthropic.rs:803-1813` |
| 前端 SSE 解析 | `frontend/src/api/stream.ts:53-128` |
| 前端 usage/tool 适配 | `frontend/src/lib/toolCallAdapter.ts:70-134` |

---

*本文档为只读审计产物，未修改任何 `src/` 文件、未编译 Rust。工作区同事未提交改动（`src/api/admin/purge.rs`、`src/main.rs` 等）未触碰、未提交。*

---

## 7. 本轮决策与修复范围（lead 拍板，2026-12-02）

> 本节记录 lead 的决策与审计员的执行建议。**本轮只落文档，不改后端代码**；后端改动由 architect 在 PLAN 中排期、交 CI 实施（本地不编译 Rust）。

### 7.1 路线拍板：走路线 A（保留 `chat_test` 旁路）

- **决策**：本轮采用 **路线 A** —— 保留 `POST /api/channels/chat_test`，在其上补齐 `system_prompt` 字段与在途登记/协作取消。
- **理由**：改动面小、风险低；不触碰数据面 `/v1/chat/completions` 的**身份桥接**（会话认证用户 → API Key）与**按次计费**语义（chat_test 按次 2 配额，数据面按 token）。这两处正是路线 B 的主要成本与回归面，本轮不引入。
- **路线 B 记录为后续演进项（本轮不做）**：迁数据面 `/v1/chat/completions` 可一次性获得完整的 reasoning/usage/在途/取消/工具执行能力，但需先解决身份与计费桥接，作为中长期方向保留（见 §5.3）。

### 7.2 P0 修复纳入本轮：`system_prompt` 静默丢弃

- **决策**：**纳入本轮修复**。这是现有功能真缺陷（与是否显性做系统提示词无关）：前端 `Chat.tsx:611`、`ChatDebugger.tsx:606` 都发 `body.system_prompt`，但 `ChannelChatTestRequest`（`src/api/admin/legacy.rs:3239-3275`）无该字段、无 `#[serde(flatten)]`，serde 忽略未知键 ⇒ 系统提示词永远到不了上游。
- **修复面（供 architect 排期，不在此实施）**：
  - `ChannelChatTestRequest` 增 `system_prompt: Option<String>`（`legacy.rs:3239-3275`）。
  - 构建 messages 时注入：OpenAI 协议把 system 拼到 messages 头（`legacy.rs:4317-4318` 与账号池分支 `3748-3756`）；Anthropic 协议塞 `system` 顶层字段（现有 Anthropic 体 `legacy.rs:4023-4049`）。
  - 需补测试钉住「带 system_prompt 时上游请求含 system 消息」；CI 跑 `cargo test`。

### 7.3 P1：停止生成 / 在途登记 —— 审计员建议

- **现状**：客户端「停止」经 `AbortController.abort()` 断连已**有效**（正文/推理保留、Drop 守卫兜底记账、`toolState:'interrupted'`）；缺的是**服务端协作取消 + 在途可见**（`chat_test` 当前 `cancel: None, _inflight: None`，`legacy.rs:5130-5138 / 4793-4801`）。
- **审计员建议：纳入本轮，做最小版**。理由：
  1. 改动就是复用数据面现成写法几行 —— `state.inflight.begin(...)` 登记 + `GuardedStream.cancel = Some(cancel_signal)`（对齐 `src/api/openai/chat.rs:465-471`），风险低。
  2. 让「停止」立即断上游连接（省上游算力），而不仅是客户端单方面断连。
  3. 管理员可经 `POST /api/logs/inflight/:id/terminate` 终止卡死请求。
- **一个待 architect 定的细节**：登记后，普通用户的 chat_test 请求会出现在**管理员「在途请求」列表**（数据面本来就全登记，口径一致；若在意客户隐私/列表膨胀，可只对 `stream=true` 登记或加来源标记）。此项不阻塞最小版落地。
- **lead 拍板（补充）**：P1 纳入本轮做最小版，但**必须带来源标记**区分（如 inflight 条目带 `source: "user_chat"` / `"admin_chat_test"`），避免普通用户聊天污染管理员在途列表、运维混淆。**现状需注意**：`InflightEntry`/`Entry` 目前**无 `source` 字段**，`InflightRegistry::begin()` 签名是 `(model, stream, user_id, key_id)`（`src/log/inflight.rs:27/105`），因此落地需给 `Entry`/`InflightEntry` 增 `source` 字段、并给 `begin()` 加参数（或新增 `begin_with_source()` 保持旧调用点不变），列表接口同步透出该字段供前端展示区分。
- 若 lead/architect 判断本轮范围要收紧，**可把 P1 拆出**：用户侧「停止」体验不依赖它，只是少了服务端协作取消与在途可见。

### 7.4 P2：本轮不做的结论

| 项 | 结论 | 说明 |
|---|---|---|
| ⑤ 后端 LLM 自动标题默认关 | **本轮不改默认** | 后端已实现（`chat_session/title.rs`），开关 `[chat].auto_title=false`；前端已有本地 `summarizeTitle` 兜底。是否默认开属产品策略，不在本轮范围。 |
| ⑧ 工具调用只展示不执行 | **本轮不做** | chat_test 只透传 `tool_calls` 给 UI 展示，不执行（`chat-state.ts::toolRunUnsupported`）。真工具执行 + 审批在 Agent 运维页/调试器；DeepSeek 式「工具卡真跑」需另建后端工具通道，超本轮范围。 |
| ⑨ `created_at` 未接前端 | **本轮后端不改** | 后端已存 `ChatMessage.created_at`；缺口在前端 `fromPersistedMessage` 未读（属前端线 A/B）。后端字段已就绪，无需动。 |
| ⑩ 无多候选 / 参数化重生成 | **本轮不做** | 一次请求一条流，无 n>1/候选切换。参数化重生成（换 temperature 重发）现有字段已支持，前端可直接用；「多候选切换」需后端新能力，不做。 |
| ⑪ `/api/models/meta` 仅管理员 | **本轮不做** | 普通用户 403、前端静默降级本地四档。是否放开属权限策略，不在本轮范围。 |

### 7.5 本轮后端修复范围小结（交 architect 排入 PLAN）

- **纳入**：⑦ `system_prompt` 字段 + 注入（P0）；③ 在途登记 + 协作取消最小版（P1，建议纳入，可拆）。
- **不做**：路线 B 迁移、⑤默认改、⑧工具执行、⑨（前端线）、⑩多候选、⑪权限放开。
- **约束**：本轮不实施后端代码（本地不编译 Rust）；改动靠 CI（`cargo check` 6 组合 + `clippy -D warnings` + `cargo test`）；不改数据面身份/计费语义；不碰同事未提交的 `src/api/admin/purge.rs`、`src/main.rs`。
