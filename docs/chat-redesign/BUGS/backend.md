# 聊天页改版 · 后端链路维度 Bug 报告

- 猎人：hunter-backend（任务 #20）
- 日期：2026-12-03
- 范围：`POST /api/channels/chat_test`（管理面旁路，非 `/v1/chat/completions`）、`src/chat_session/*`、`src/log/inflight.rs`、`GuardedStream`
- 方法：读代码为主 + 跑单测（`cargo test --bin aigx api::admin::legacy::tests` → 19 passed / 0 failed，含 `with_system_message_prepends_only_non_empty`）。未跑真机、未改任何文件、未提交。

---

## 汇总

| 级别 | 条数 |
|---|---|
| P0 | 0 |
| P1 | 2 |
| P2 | 8 |
| P3 | 1 |

**最严重 3 条**：
1. **B-01** 多协议缺口：聊天页 `protocol` 恒为 `openai`，而 chat_test 只按「请求里的 protocol」选协议、不看 `channel_type` → 只被 Anthropic/Gemini 原生渠道承载的模型，从聊天页一发必失败。
2. **B-02** 配额不足不拦截：chat_test 无任何前置配额校验，扣费发生在上游成功**之后**、失败仅 `warn` → 欠费用户可无限对话。
3. **B-04** 停止/断连仍扣满 2 额度：流式扣费在 Drop 守卫里，用户点「停止」或首帧前中止也照扣 2 额度，且断流请求落成 `status=200` 成功日志。

**system_prompt 是否真生效：是（三路都生效）**。`with_system_message` 已把 system 拼到 OpenAI/账号池 messages 头（`legacy.rs:3763-3767, 3788-3798, 3918-3920`），Anthropic 走顶层 `system`（`legacy.rs:4073-4075`）；账号池经 `parse_messages`→`Role::System`→各家 bridge（`bridge/anthropic.rs:201/294` 等）落顶层 system。**唯一遗留是验证缺口（B-09）**：单测只钉住纯函数 `with_system_message`，没有一条测试断言「三路出站 payload 真含 system」。代码路径本身正确。

---

## B-01 [P1] 聊天页硬编码 `protocol: openai`，chat_test 按「请求 protocol」而非 `channel_type` 选协议 → Anthropic/Gemini 原生渠道模型不可用

**验证方法**：读 `Chat.tsx` / `chat-state.ts` 请求体 + `chat_test_attempt_once` 协议分支 + `chat_test_candidates` 选路判据。

**期望 vs 实际**
- 期望：用户在聊天页选中任意模型（含只挂在 Anthropic/Gemini 渠道上的模型），后端按**渠道类型**选正确协议（Anthropic→`/v1/messages`+顶层 system；Gemini→原生端点），与数据面 `bridge` 一致。
- 实际：聊天页请求体 `protocol` 恒为 `"openai"`；后端 `is_anthropic = protocol == "anthropic"`（`legacy.rs:3750-3751`），完全无视 `ch.channel_type`。于是命中 Anthropic 渠道时，会把 OpenAI 请求发到 `{base}/v1/chat/completions`（`legacy.rs:3916-3917`），Anthropic 原生上游没有该端点 → 404/400。

**证据**
- 前端硬编码：`frontend/src/pages/Chat.tsx:742`（`protocol: 'openai'`）、`Chat.tsx:595/633`、`chat-state.ts:154`。
- 仅调试器按渠道类型推协议：`Channels.tsx:2654` `initialProtocol={chatChannel.channel_type === 'anthropic' ? 'anthropic' : 'openai'}`——聊天页没有这一步。
- 后端按请求 protocol 分支：`legacy.rs:3750-3751`；Gemini 无对应分支（`chat_test_attempt_once` 只有 Account / OpenAI / Anthropic 三支，`legacy.rs:3787,3916,4064`）。
- 选路不按协议过滤：`resolve.rs:757-762 chat_test_candidates` 只按模型名 + 健康档排序，Anthropic/Gemini 渠道会进候选并可能排第一。
- 模型清单不过滤协议：`channels.rs:512-565 handle_available_models` 聚合全部渠道模型。

**请求/响应样例（预期实际）**
```
POST /api/channels/chat_test  {"protocol":"openai","model":"claude-xxx","message":"hi","stream":true}
→ 命中 channel_type=Anthropic 的渠道
→ 后端实际出站 POST https://api.anthropic.com/v1/chat/completions   ← 404 Not Found
→ 聚合错误：所有 1 个候选渠道均失败：xxx（anthropic-…）→ Upstream HTTP 404 …
```

**疑似根因**：`src/api/admin/legacy.rs:3750-3751`（协议只读 `body.protocol`）；前端 `frontend/src/pages/Chat.tsx:742`、`frontend/src/pages/chat-state.ts:154`。修复方向：后端按 `ch.channel_type` 覆盖/校验协议，或前端按所选模型的承载渠道类型下发 `protocol`。

---

## B-02 [P1] 配额不足不拦截：无前置校验，扣费在成功后静默失败

**验证方法**：读 `handle_channel_chat_test` 全流程 + `charge_chat_test_request` + `record_chat_test_usage`。

**期望 vs 实际**
- 期望：余额/配额 < 2 的用户发聊天请求时，先返回可读的「配额不足」错误，不发上游。
- 实际：`handle_channel_chat_test` 只校验登录、分组模型白名单、渠道存在（`legacy.rs:4215-4340`），**没有任何配额/余额预检**；扣费 `charge_chat_test_request`（`legacy.rs:3330-3353`）在上游**成功之后**由 `record_chat_test_usage` 调用（`legacy.rs:4900-4903`），且 `try_charge` 失败只 `tracing::warn!`（`legacy.rs:3350-3352`）——请求照样成功返回内容。结果：欠费用户可无限免费聊天，上游 token 真实消耗。

**证据**
- 无预检：`legacy.rs:4207-4340`（仅 verify_user / 分组 / 渠道）。
- 扣费失败只告警：`legacy.rs:3350-3352`。
- 扣费时机在成功之后：`record_chat_test_usage` `legacy.rs:4900-4903`（流式在 Drop 守卫 `legacy.rs:4794-4822` / `5155-5200`，非流式在 `legacy.rs:4431-4445`）。

**疑似根因**：`src/api/admin/legacy.rs:4207-4340`（缺配额闸）+ `legacy.rs:3350-3352`（扣费失败不阻断）。

---

## B-03 [P2] chat_test 无 `ensure_model_priced`，未定价模型与数据面 403 口径不一致；空 model 绕过分组白名单

**验证方法**：对照数据面 `ensure_model_priced` 调用点与 chat_test 分支。

**期望 vs 实际**
- 期望：与数据面同口径——未定价模型 403（`model_not_priced`），空 model 也应按用户分组白名单约束。
- 实际：chat_test 全程未调用 `ensure_model_priced`（`resolve.rs:938` 全仓调用点无 chat_test 路径）。`/api/models/available` 虽过滤未定价模型（`channels.rs:530-533`），但直接构造请求仍可用未定价模型（按次收 2 额度，`calculate_cost_quoted` 返回 0，`legacy.rs:4915-4918`）。另外分组白名单只在 `requested_model` 非空时校验（`legacy.rs:4237-4248`），`model:""` 时跳过 → 可被路由到任意渠道的 `models[0]`。

**证据**：`legacy.rs:4237-4248`（空 model 跳过白名单）、`legacy.rs:4327-4354`（空 model 时全量候选+推断模型）、无 `ensure_model_priced` 调用。

**疑似根因**：`src/api/admin/legacy.rs:4237-4248,4327-4354`；对照 `src/api/openai/chat.rs:176,216`。

---

## B-04 [P2] 停止/断连仍扣满 2 额度（含首帧前中止），且断流请求落 200 成功日志

**验证方法**：读流式 Drop 守卫 + 前端 stop（AbortController）。

**期望 vs 实际**
- 期望：用户主动停止（尤其首帧前）不应照扣整次费用；被中止的请求不应记 `status=200`。
- 实际：流式扣费在 `AccountStreamGuard::drop` / `ChatTestLogGuard::drop`（`legacy.rs:4794-4822,5155-5200`）里无条件执行 `record_chat_test_usage`→`charge_chat_test_request`；客户端 abort → hyper drop 响应体 → 守卫 drop → 照扣 2 额度，并写一条 `status_code: 200` 的日志（`legacy.rs:4936`）。前端停止就是 `controller.abort()`（`Chat.tsx:858-859`）。

**证据**：`legacy.rs:4794-4822`、`legacy.rs:5155-5200`、`legacy.rs:4936`（`status_code: 200`）、`Chat.tsx:858-859`。

**疑似根因**：`src/api/admin/legacy.rs:4794-4822`（Drop 无条件计费/记 200）。行为是否属预期需产品确认。

---

## B-05 [P2] reasoning「用时 N 秒」无真实耗时数据源：`reasoningMs` 从未接线，永远只显示「已思考」

**验证方法**：全局 grep `reasoningMs` + 读渲染链路。

**期望 vs 实际**
- 期望：完成后显示「已思考（用时 N 秒）」。
- 实际：`MessageViewer` 支持 `reasoningMs` 并据此渲染「用时 N 秒」（`MessageViewer.tsx:27,81-87`；`formatSeconds` 30-35），但**全仓无任何调用点传 `reasoningMs`**（`AsstMessages.tsx:192/196` 只传 content/reasoning/reasoningStatus；`ChatBubble.tsx:123` 同）。`DebugMessage` 也无耗时字段（`types.ts:4-48`）。故 `formatSeconds(undefined)` 返回 `''` → 标签恒为「已思考」，秒数永远不出现。

**证据**：`grep -rn reasoningMs frontend/src` 仅命中 `MessageViewer.tsx` 与 `MessageViewer.test.tsx:73`；`AsstMessages.tsx:192,196`；`types.ts` 无 `reasoningMs`。

**低成本补法**：Chat.tsx 流式里记录「首个 reasoning delta 时刻」与「首个 content delta（或流结束）时刻」差值，存入 `extra.reasoning_ms`（`chat-session.ts:124` 写入侧 + `152` 读取侧各加一行），渲染时传入 `reasoningMs`。无需后端改动。

---

## B-06 [P2] Anthropic 透传链路：usage 不显示、thinking 不显示、tool_use 丢失

**验证方法**：读 Anthropic 透传（原始字节转发）+ 前端 `handleSseFrame`/`extractUsage`/`extractToolCalls`。

**期望 vs 实际**（仅调试器/Playground 走 anthropic 时命中；聊天页因 B-01 恒 openai，但同属多协议归一化缺口）
- usage：Anthropic `message_delta.usage` 为 `input_tokens/output_tokens`，前端 `extractUsage` 只认 `prompt_tokens/completion_tokens/total_tokens`（`toolCallAdapter.ts:119-134`）→ 不显示。后端 `openai_stream_usage` 也刻意不收（`legacy.rs:5033-5038`）。
- thinking：Anthropic 思考为 `content_block_delta.delta.thinking`，前端只读 `delta.text`（`stream.ts:111-115`）→ 思考内容不显示。
- tool_use：`extractToolCalls` 显式忽略 Anthropic 原生 `tool_use`（`toolCallAdapter.ts:66-69` 注释），而 Anthropic 透传链路后端**未做归一化**（`chat_test_logged_stream` 原样转发，`legacy.rs:5095-5138`）→ 工具调用丢失。

**证据**：`legacy.rs:4064-4156`（Anthropic 透传原样）；`stream.ts:99-127`；`toolCallAdapter.ts:66-69,119-134`。

**疑似根因**：`src/api/admin/legacy.rs:4064-4156`（透传不归一化）+ `frontend/src/api/stream.ts:99-127`、`frontend/src/lib/toolCallAdapter.ts:119-134`。

---

## B-07 [P2] 账号池链路 usage 恒为估算：bridge `build_body` 未注入 `stream_options.include_usage`

**验证方法**：读 `bridge/openai.rs::build_body` + 账号池 usage 合成路径。

**期望 vs 实际**
- 期望：账号池链路也能拿到上游真实 usage（`estimated=false`）。
- 实际：`OpenaiCompatibleBridge::build_body` 只写 `stream:true`，**不注入 `stream_options.include_usage`**（`bridge/openai.rs:411-414`；对比 chat_test 直连路径显式注入 `legacy.rs:3400-3402`）。OpenAI 兼容上游在未请求 include_usage 时不发 usage 终帧 → bridge `chunk.usage` 恒 None → `account_chat_test_stream` 用 `resolve_tail_usage` 自报估算（`legacy.rs:4563-4581`），尾帧带 `estimated:true`。故账号池用户看到的 token 数多为估算值。

**证据**：`bridge/openai.rs:348-414`（无 stream_options）、`legacy.rs:3400-3402`（直连有）、`legacy.rs:4704-4711`（bridge usage 仅在有时留存）、`legacy.rs:4563-4581`。

**疑似根因**：`src/bridge/openai.rs:411-414`（build_body 未注入 include_usage）。

---

## B-08 [P2] OpenAI/Anthropic 透传流中途上游断流无错误帧（账号池链路有），前端可能静默截断

**验证方法**：对照两条流包装的错误分支。

**期望 vs 实际**
- 期望：上游中途断流时，下游收到一个标准 SSE 错误帧（`event: error` + `data:[DONE]`），前端以错误气泡收尾。
- 实际：账号池链路在 `Err(e)` 分支合成错误帧（`legacy.rs:4758-4770`）；**OpenAI/Anthropic 透传链路 `chat_test_logged_stream` 的 `mapped` 只做旁路嗅探、原样 `return item`**（`legacy.rs:5095-5138`），上游 `bytes_stream` 的 `Err` 直接透传给 axum `Body::from_stream` → 连接中止，前端要么看到无 `[DONE]` 的截断正文被当正常结束（`stream.ts:267-268` 补收尾），要么收到网络异常，无统一错误帧。

**证据**：`legacy.rs:4758-4770`（账号池有错误帧）vs `legacy.rs:5095-5138`（透传无）；`stream.ts:259-268`。

**疑似根因**：`src/api/admin/legacy.rs:5095-5138`（透传流未把 `Err` 转错误帧）。

---

## B-09 [P2·验证缺口] system_prompt 单测只覆盖纯函数，未钉住三路出站 payload（功能本身正确）

**验证方法**：读测试 + 代码路径。

**期望 vs 实际**
- 期望：有测试断言「OpenAI 出站 payload.messages[0] 是 system」「账号池 parse 后首条是 System」「Anthropic 出站 payload.system 存在」。
- 实际：唯一相关测试是 `with_system_message_prepends_only_non_empty`（`legacy.rs:5398-5417`），只测纯函数；`build_openai_chat_test_payload` 的测试（`legacy.rs:5713-5793`）不涉及 system；账号池/Anthropic 无出站断言。功能路径经代码核验正确（见汇总），但缺回归护栏，未来改动可能静默丢 system。

**证据**：`legacy.rs:5398-5417`、`legacy.rs:5713-5793`；注入点 `legacy.rs:3763-3767,3788-3798,3918-3920,4073-4075`。测试实跑 19 passed。

**疑似根因**：测试覆盖不足（非代码缺陷）。

---

## B-10 [P2] 非流式 chat_test 不登记 inflight（不可查看/终止）；`GuardedStream.cancel` 非 waker 驱动，空闲期 terminate 延迟到下一 chunk

**验证方法**：读 inflight 登记点 + `GuardedStream::poll_next`。

**期望 vs 实际**
- 非流式：`inflight.begin_with_source` 只在 `chat_test_logged_stream`/`account_chat_test_stream`（流式包装）里调用（`legacy.rs:4673-4676,5071-5074`）；非流式成功/失败路径不登记 → 管理面「在途请求」看不到、也无法终止非流式 chat_test（聊天页恒流式，影响小）。
- cancel 生效时机：`GuardedStream::poll_next` 仅在**每次被 poll 时**检查 `is_cancelled()`（`billing.rs:1485-1488`），并未 `select` 到 `CancelSignal`。当上游长时间无输出（深度思考）时，`poll_next` 已返回 `Pending`，管理员 `terminate` 置位后**不会唤醒**该 poll，要等上游下一个 chunk 到达才生效——表现为「终止后仍挂着」。注意：用户「停止」走连接断开→stream drop，不依赖此信号，故用户侧停止仍即时生效。

**证据**：`legacy.rs:4673-4676,5071-5074`（仅流式登记）；`billing.rs:1476-1490`（cancel 只在 poll 起始检查）；`inflight.rs:64-81`（`Notify` 存在但 GuardedStream 未 await）。

**疑似根因**：`src/api/openai/billing.rs:1479-1489`（cancel 非 waker 驱动）；`src/api/admin/legacy.rs` 非流式未登记 inflight。

---

## B-11 [P3] `append_message` 的 `next_seq` 用 `keys.len()`，稀疏/并发下有 seq 冲突风险

**验证方法**：读 `ChatSessionStore::next_seq` / `append_message` / `replace_messages`。

**期望 vs 实际**：`next_seq` 返回 `keys.len()` 作为下一个 seq（`mod.rs:309-314`），`append_message` 读后即写、无锁（`mod.rs:249-264`）。正常路径（先 replace 写 0..n 连续、再 append）不会冲突；但若两路并发 append，或用其它方式造成键不连续，会写出重复 seq 覆盖既有消息。

**证据**：`src/chat_session/mod.rs:309-314,249-264`。

**疑似根因**：`src/chat_session/mod.rs:309-314`。

---

## 会话 API（`/api/chat/sessions*`）结论：越权与返回结构 OK

- **越权**：全部 handler 先 `verify_user`，再以 `user.id` 进键（`chat_session:{user_id}:{id}` / `chat_msg:{user_id}:{id}:{seq}`，`mod.rs:121-127`）。用户 A 用 B 的会话 id 调 GET/rename/fork/append/replace/delete 时，键空间不含 A 的 id → `get` 返回 None → 404（`mod.rs:454-474,482-502,519-544,556-591,606-656,659-678`）。**无越权**。
- **fork 返回结构**：`{session, copied, dropped}` 与前端 `agent_chat.ts:88-89` 契约一致；父缺失 404、`message_seq` 越界 400（`mod.rs:519-544,324-381`）。**OK**。
- **错误码**：404「会话不存在」、400 越界、500 存储错误，均中文可读。**OK**。

---

## 错误路径可读性小结

| 场景 | 实际文案/码 | 评价 |
|---|---|---|
| 渠道不存在（仅管理员指定 channel_id） | `Channel not found` 404（英文） | 可读，建议中文化 |
| 模型未被任何渠道声明 | `No channel declares model '...'` 400（英文） | 可读 |
| 模型不在分组白名单 | `模型 '...' 不在当前分组允许范围内` 403（中文） | 可读 |
| 未定价模型 | **无 403**（见 B-03） | 缺闸 |
| 配额不足 | **无报错**，静默继续（见 B-02） | 缺闸 |
| 上游超时 | `Request failed: ...`（120s reqwest 超时，`legacy.rs:4368-4382`）聚合为 502 | 可读 |

---

## 计数

- P0：0
- P1：2（B-01, B-02）
- P2：8（B-03, B-04, B-05, B-06, B-07, B-08, B-09, B-10）
- P3：1（B-11）
- 合计：11 条

## 关键结论速览

- **system_prompt 端到端真生效**（OpenAI 拼 messages 头 / 账号池经 parse→System / Anthropic 顶层 system），P0 修复成立；仅缺 payload 级回归测试（B-09）。
- **SSE**：`include_usage` 直连链路注入 OK、usage 终帧可到达前端；账号池链路 usage 恒估算（B-07）；Anthropic 透传 usage/thinking/tool_use 归一化缺失（B-06）；透传中途断流无错误帧（B-08）。
- **停止/取消**：客户端断连 → 上游连接随流 drop 真取消（reqwest body drop）；`inflight.source` 正确（`admin_chat_test`/`user_chat`，`legacy.rs:4668-4676,5066-5074`）；但**停止仍扣 2 额度**（B-04）；管理端 `terminate` 在空闲期非即时（B-10）。
- **会话 API**：无越权、fork 结构正确、错误码可读。
- **reasoning 用时 N 秒**：属实——无数据源、`reasoningMs` 从未接线，UI 永远只显示「已思考」（B-05），有低成本纯前端补法。
