//! `/v1/responses` ↔ Chat Completions 的入站/出站转换（纯函数、无 IO）。
//!
//! 背景：`Bridge::responses_passthrough` 的默认实现对不认 Responses 上游的
//! 桥（qoder / trae / cmdcode … 等 session 型渠道）返回
//! `BridgeError::Config`，导致 `/v1/responses` 在这些渠道上直接失败。
//! `responses.rs` 的 failover 循环会在收到该 Config 错误时降级到本模块：
//! 把客户端 Responses 请求翻成 Chat 请求，走 `Bridge::chat` / `chat_stream`，
//! 再把 Chat 响应翻回 Responses 形状。
//!
//! 冻结契约（SPEC-1.0.49 §3）：
//!   - [`request_to_chat`]：Responses 请求体 → `ChatFormat`
//!   - [`chat_to_response`]：Chat 非流式响应 → Responses `response` 对象
//!   - [`chat_chunk_to_response_events`]：Chat 流式 chunk → 若干 Responses 事件
//!   - [`done_response_object`]：流式终态 `response.completed` 的 `response` 对象
//!
//! 命名说明：SPEC 原文写的入参类型是 `ChatStreamChunk`，本仓该项即
//! `crate::bridge::ChatChunk`（`ChatChunkStream` 的元素类型），此处按实际
//! 类型落签，语义一致。
//!
//! 有意收窄的部分（不静默编造）：`Reasoning` / 其它未知 `input[]` 项、
//! 非 `function` 的顶层 `tools` 条目一律丢弃并 `tracing::debug!` 记类型；
//! 连续的多条 assistant 项会合并成一条（避免严格上游拒收相邻 assistant）。

use crate::bridge::{
    ChatChunk, ChatFormat, ChatMessage, ChatResponse, FinishReason, Role, ToolCall, UsageStats,
};
use serde_json::{json, Value};

/// 一次入站转换的结果：Chat 请求体 + 客户端是否要流式。
///
/// `stream` 与 `chat.stream` 同值；单独带出是方便调用方在构造
/// `Bridge::chat` / `chat_stream` 前就地读取。
#[derive(Debug, Clone)]
pub(crate) struct ChatFromResponses {
    pub chat: ChatFormat,
    pub stream: bool,
}

/// Responses 请求体 → `ChatFormat`。
///
/// 缺 `model` **不兜底**：返回 `Err`（调用方据此回 400），避免把无模型名的
/// 请求误发到上游。`input` 必须是字符串或 item 数组，否则同样 `Err`。
pub(crate) fn request_to_chat(body: &Value) -> Result<ChatFromResponses, String> {
    let model = body
        .get("model")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|m| !m.is_empty())
        .ok_or_else(|| "missing model field".to_string())?;

    let stream = body.get("stream").and_then(Value::as_bool).unwrap_or(false);

    let mut messages: Vec<ChatMessage> = Vec::new();
    // instructions（字符串）→ 首条 system 消息
    if let Some(instructions) = body.get("instructions").and_then(Value::as_str) {
        if !instructions.trim().is_empty() {
            messages.push(text_message(Role::System, instructions));
        }
    }
    match body.get("input") {
        Some(Value::String(text)) => messages.push(text_message(Role::User, text)),
        Some(Value::Array(items)) => {
            for item in items {
                push_input_item(&mut messages, item);
            }
        }
        Some(Value::Object(_)) => {
            // 少数客户端直接给单个 message 对象（非数组）也接受
            if let Some(item) = body.get("input") {
                push_input_item(&mut messages, item);
            }
        }
        _ => return Err("input field is required".to_string()),
    }
    let messages = merge_successive_assistants(messages);

    // tools：只认 `type == "function"`；其它类型（web_search / file_search 等
    // 宿主工具）在本网关的 Chat 出口没有对应表达，丢弃并记录类型，不编造。
    let tools = body
        .get("tools")
        .and_then(Value::as_array)
        .map(|arr| arr.iter().filter_map(tool_to_chat).collect::<Vec<_>>())
        .filter(|v| !v.is_empty());

    // 透传给上游的额外顶层字段：ChatFormat 无对应槽位的 parallel_tool_calls
    // 与 metadata 原样合并进上游请求体。
    let mut extra = serde_json::Map::new();
    if let Some(value) = body.get("parallel_tool_calls").filter(|v| !v.is_null()) {
        extra.insert("parallel_tool_calls".to_string(), value.clone());
    }
    if let Some(value) = body.get("metadata").filter(|v| !v.is_null()) {
        extra.insert("metadata".to_string(), value.clone());
    }

    let chat = ChatFormat {
        model: model.to_string(),
        messages,
        tools,
        max_tokens: body
            .get("max_output_tokens")
            .and_then(Value::as_u64)
            .map(|v| v.min(u32::MAX as u64) as u32),
        temperature: body.get("temperature").and_then(Value::as_f64),
        top_p: body.get("top_p").and_then(Value::as_f64),
        stream,
        top_k: None,
        stop: None,
        tool_choice: body
            .get("tool_choice")
            .filter(|v| !v.is_null())
            .map(tool_choice_to_chat),
        reasoning_effort: body
            .pointer("/reasoning/effort")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string),
        web_search_options: None,
        extra: if extra.is_empty() {
            None
        } else {
            Some(Value::Object(extra))
        },
    };
    Ok(ChatFromResponses { chat, stream })
}

/// 对 Responses 请求体应用提示词策略（`prompt::apply_prompt_for`），并把结果
/// 写回 `instructions` / `input`。这是 chat/anthropic 两个入口的 Responses 对应
/// 物：原生透传路径此前只走 `apply_purge_to_body`，没有提示词改写（见
/// `responses.rs` 的 handle_responses），这里补齐。
///
/// 写回口径与 [`apply_purge_to_body`] 一致：system 文本合并写回 `instructions`，
/// input 里的 system/developer message 项移除；非 system 消息只写可安全回填的
/// 文本槽。返回是否真的改动了 body。
pub(crate) fn apply_prompt_to_body(
    body: &mut Value,
    cfg: &crate::prompt::GatewayPrompt,
    model: &str,
) -> bool {
    let mut messages: Vec<ChatMessage> = Vec::new();
    if let Some(instructions) = body
        .get("instructions")
        .and_then(Value::as_str)
        .filter(|text| !text.trim().is_empty())
    {
        messages.push(text_message(Role::System, instructions));
    }
    let mut assign: Vec<(usize, usize)> = Vec::new();
    let mut input_is_string = false;
    let mut non_system_ordinal = 0usize;
    match body.get("input") {
        Some(Value::String(text)) => {
            input_is_string = true;
            messages.push(text_message(Role::User, text));
        }
        Some(Value::Array(items)) => {
            for (index, item) in items.iter().enumerate() {
                let before = messages.len();
                push_input_item(&mut messages, item);
                if messages.len() == before {
                    continue;
                }
                if messages[before].role != Role::System {
                    let ordinal = non_system_ordinal;
                    non_system_ordinal += 1;
                    if writable_text_slot(item).is_some() {
                        assign.push((index, ordinal));
                    }
                }
            }
        }
        _ => return false,
    }
    let Some(out) = crate::prompt::apply_prompt_for(model, &messages, cfg) else {
        return false;
    };
    let post_non_system: Vec<&ChatMessage> =
        out.iter().filter(|m| m.role != Role::System).collect();
    // prompt 策略（如 replace_reminders）可能删掉被清空的消息 → 非 system
    // 序号与写回前的输入项对不上，此时只写 system/instructions，不回填非
    // system 槽位（避免把 A 项的文本写进 B 项）。
    let ordinal_aligned = post_non_system.len() == non_system_ordinal;
    let mut wrote = false;
    let system_text = out
        .iter()
        .filter(|m| m.role == Role::System)
        .filter_map(|m| m.content.as_deref())
        .filter(|t| !t.trim().is_empty())
        .collect::<Vec<_>>()
        .join("\n\n");
    let current_instructions = body.get("instructions").and_then(Value::as_str);
    if system_text.trim().is_empty() {
        let removed = body
            .as_object_mut()
            .is_some_and(|obj| obj.remove("instructions").is_some());
        wrote |= removed;
    } else if current_instructions != Some(system_text.as_str()) {
        body["instructions"] = Value::String(system_text);
        wrote = true;
    }
    if input_is_string {
        if ordinal_aligned {
            if let Some(text) = post_non_system.first().and_then(|m| m.content.as_deref()) {
                if body.get("input").and_then(Value::as_str) != Some(text) {
                    body["input"] = Value::String(text.to_string());
                    wrote = true;
                }
            }
        }
    } else if let Some(Value::Array(items)) = body.get("input").cloned() {
        let mut new_items = items;
        if ordinal_aligned {
            for (index, ordinal) in &assign {
                let Some(message) = post_non_system.get(*ordinal) else {
                    continue;
                };
                let Some(text) = message.content.as_deref() else {
                    continue;
                };
                let Some(item) = new_items.get_mut(*index) else {
                    continue;
                };
                let Some(slot) = writable_text_slot(item) else {
                    continue;
                };
                if slot.current_text(item).as_deref() == Some(text) {
                    continue;
                }
                match slot {
                    TextSlot::Whole => *item = Value::String(text.to_string()),
                    TextSlot::Content => item["content"] = Value::String(text.to_string()),
                    TextSlot::ContentBlocks => {
                        item["content"] = json!([{ "type": "input_text", "text": text }]);
                    }
                    TextSlot::Text => item["text"] = Value::String(text.to_string()),
                }
                wrote = true;
            }
        }
        let before_retain = new_items.len();
        new_items.retain(|item| !is_system_input_item(item));
        if new_items.len() != before_retain {
            wrote = true;
        }
        if wrote && ordinal_aligned {
            body["input"] = Value::Array(new_items);
        }
    }
    wrote
}

/// 对 Responses 请求体应用破甲治理，并把结果写回 `instructions` / `input`。
///
/// 与 chat 面共用 [`crate::purge::apply_request`]、同一命中键（客户请求的
/// 模型映射名）：先把请求归一成影子 Chat 消息列表应用治理，再按原 body
/// 形态写回，供「原生 Responses 透传」与「降级 Chat」两条路径共用。
/// 每次上游 attempt 都从**已治理**的 body 克隆，不会重复叠加。
///
/// 写回策略（结构无损优先，按项级序号精确对应，不做数量启发式）：
/// - 影子消息用 [`push_input_item`] 逐项构建且**不合并相邻 assistant**，
///   每个 `input[]` 项稳定对应至多一条消息；破甲只原位改写非 system 消息
///   （不增删/不重排），因此消息在「非 system 序列」里的序号治理前后稳定，
///   回填按该序号精确对位，绝不把 A 项的文本写进 B 项。
/// - system 文本（instructions 与 input 里 role=system/developer 的 message）
///   合并写回 `instructions`；input 数组中的 system message 项移除（避免重复）。
/// - `input` 为字符串 → 用治理后唯一一条非 system 消息的文本写回。
/// - 可回填项 = bare string 文本项，或 message/input_text/output_text/text 类且
///   原 content/text 为字符串的项；message 的 `content` 为**纯文本块数组**
///   （全部是 text/input_text/output_text 或裸字符串）时，多块合并为一条
///   `input_text` 块写回。
/// - 含图片块等非文本块的数组、function_call / function_call_output 项
///   一律不重写（保留原结构）。
///
/// 返回值语义（日志真实性）：`changed` / `skill_hit` 反映**实际写回上游
/// body** 的改动 —— instructions 与旧值比较后才写，逐项回填只记真正改了
/// 字符串的项，system 项移除算改动；影子消息变了但没有任何写回时返回
/// `changed=false`（skill_hit 也随之为 false），不让日志把「没送出去」记成命中。
///
/// 解析失败（input 缺失或非字符串/数组）时返回未应用，不阻断请求流程。
pub(crate) fn apply_purge_to_body(
    body: &mut Value,
    cfg: &crate::purge::PurgeSettings,
    model: &str,
) -> crate::purge::Applied {
    // 总开关关闭：零转换开销直接放行（与 chat 面「关闭=纯转发」同口径）。
    if !cfg.enabled {
        return crate::purge::Applied::default();
    }

    // 影子消息：instructions 在前，input 项逐个追加（不合并相邻 assistant）。
    let mut messages: Vec<ChatMessage> = Vec::new();
    if let Some(instructions) = body
        .get("instructions")
        .and_then(Value::as_str)
        .filter(|text| !text.trim().is_empty())
    {
        messages.push(text_message(Role::System, instructions));
    }
    // (input 项下标, 该消息在**非 system** 消息序列中的序号)。
    let mut assign: Vec<(usize, usize)> = Vec::new();
    let mut input_is_string = false;
    let mut non_system_ordinal = 0usize;
    match body.get("input") {
        Some(Value::String(text)) => {
            input_is_string = true;
            messages.push(text_message(Role::User, text));
        }
        Some(Value::Array(items)) => {
            for (index, item) in items.iter().enumerate() {
                let before = messages.len();
                push_input_item(&mut messages, item);
                if messages.len() == before {
                    continue;
                }
                if messages[before].role != Role::System {
                    let ordinal = non_system_ordinal;
                    non_system_ordinal += 1;
                    if writable_text_slot(item).is_some() {
                        assign.push((index, ordinal));
                    }
                }
            }
        }
        _ => return crate::purge::Applied::default(),
    }

    let applied = crate::purge::apply_request(&mut messages, cfg, model);
    if !applied.changed {
        return applied;
    }

    // 治理后的非 system 消息：序号与治理前一一对应（只原位改写）。
    let post_non_system: Vec<&ChatMessage> =
        messages.iter().filter(|m| m.role != Role::System).collect();
    // 技能注入落在**最后一条 user** 上；只有它的文本真的写回上游体时，
    // 返回的 skill_hit 才算数（否则日志会把「没送出去」记成命中）。
    let last_user_ordinal = post_non_system.iter().rposition(|m| m.role == Role::User);
    let mut wrote = false;
    let mut last_user_written = false;

    // system 汇总（instructions 与 input 内 system/developer message 合并）。
    // 仅当内容真的变了才写回（比较旧值，避免「影子改了、上游体没改」误报）。
    let system_text = messages
        .iter()
        .filter(|m| m.role == Role::System)
        .filter_map(|m| m.content.as_deref())
        .filter(|t| !t.trim().is_empty())
        .collect::<Vec<_>>()
        .join("\n\n");
    if !system_text.trim().is_empty()
        && body.get("instructions").and_then(Value::as_str) != Some(system_text.as_str())
    {
        body["instructions"] = Value::String(system_text);
        wrote = true;
    }

    if input_is_string {
        if let Some(text) = post_non_system.first().and_then(|m| m.content.as_deref()) {
            if body.get("input").and_then(Value::as_str) != Some(text) {
                body["input"] = Value::String(text.to_string());
                wrote = true;
                if last_user_ordinal == Some(0) {
                    last_user_written = true;
                }
            }
        }
        return crate::purge::Applied {
            changed: wrote,
            skill_hit: applied.skill_hit && last_user_written,
            detail: applied.detail,
        };
    }

    let Some(Value::Array(items)) = body.get("input").cloned() else {
        return crate::purge::Applied {
            changed: wrote,
            skill_hit: applied.skill_hit && last_user_written,
            detail: applied.detail,
        };
    };
    let mut new_items = items;
    for (index, ordinal) in assign {
        let Some(message) = post_non_system.get(ordinal) else {
            continue;
        };
        let Some(text) = message.content.as_deref() else {
            continue;
        };
        let item = &mut new_items[index];
        let Some(slot) = writable_text_slot(item) else {
            continue;
        };
        // 逐项比较旧文本：只有真的改了才写回并计入 `changed`。
        if slot.current_text(item).as_deref() == Some(text) {
            continue;
        }
        match slot {
            TextSlot::Whole => *item = Value::String(text.to_string()),
            TextSlot::Content => item["content"] = Value::String(text.to_string()),
            TextSlot::ContentBlocks => {
                // 纯文本块数组：多块合并为一条 input_text 块（破甲只改
                // system/user 文本，assistant/tool 文本不变，不会走到这里）。
                item["content"] = json!([{ "type": "input_text", "text": text }]);
            }
            TextSlot::Text => item["text"] = Value::String(text.to_string()),
        }
        wrote = true;
        if Some(ordinal) == last_user_ordinal {
            last_user_written = true;
        }
    }
    // system/developer message 已合并进 instructions，从 input 移除（避免重复）。
    // 移除本身是一次真实写回（计入 changed）。
    let before_retain = new_items.len();
    new_items.retain(|item| !is_system_input_item(item));
    if new_items.len() != before_retain {
        wrote = true;
    }
    if wrote {
        body["input"] = Value::Array(new_items);
    }

    crate::purge::Applied {
        changed: wrote,
        skill_hit: applied.skill_hit && last_user_written,
        detail: applied.detail,
    }
}

/// `input[]` 项里可安全回填的字符串文本槽。
#[derive(Clone, Copy)]
enum TextSlot {
    /// bare string 项：整项替换。
    Whole,
    /// message 项的 `content` 字段（原值为字符串）。
    Content,
    /// message 项的 `content` 为**纯文本块数组**：多块合并为一条
    /// `input_text` 块写回（含图片等非文本块的数组不走这一档）。
    ContentBlocks,
    /// message / input_text 类的 `text` 字段。
    Text,
}

impl TextSlot {
    /// 该项当前的「影子文本」；与 [`content_to_chat`] 的拼接口径一致，
    /// 用于「真的改了才写回」的比较。
    fn current_text(self, item: &Value) -> Option<String> {
        match self {
            TextSlot::Whole => item.as_str().map(str::to_string),
            TextSlot::Content => item
                .get("content")
                .and_then(Value::as_str)
                .map(str::to_string),
            TextSlot::ContentBlocks => text_block_array_text(item),
            TextSlot::Text => item.get("text").and_then(Value::as_str).map(str::to_string),
        }
    }
}

/// 该 input 项的用户可见文本槽；非文本项（图片块、工具调用/结果）返回 None。
fn writable_text_slot(item: &Value) -> Option<TextSlot> {
    if item.is_string() {
        return Some(TextSlot::Whole);
    }
    let kind = item
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or("message");
    // 裸内容块类只用 `text` 字段（与 `push_input_item` 的读取顺序一致）。
    if matches!(kind, "input_text" | "output_text" | "text") {
        return item
            .get("text")
            .is_some_and(Value::is_string)
            .then_some(TextSlot::Text);
    }
    if kind != "message" {
        return None;
    }
    // message 类先认 `content` 再认 `text`（与转换器取 content 的优先级一致）。
    if item.get("content").is_some_and(Value::is_string) {
        return Some(TextSlot::Content);
    }
    if item.get("content").is_some_and(is_pure_text_blocks) {
        return Some(TextSlot::ContentBlocks);
    }
    if item.get("text").is_some_and(Value::is_string) {
        return Some(TextSlot::Text);
    }
    None
}

/// `content` 是否为**纯文本块数组**（全部为 text/input_text/output_text
/// 或裸字符串；含图片等任何非文本块的数组不算）。
fn is_pure_text_blocks(content: &Value) -> bool {
    content.as_array().is_some_and(|parts| {
        parts.iter().all(|part| {
            part.is_string()
                || matches!(
                    part.get("type").and_then(Value::as_str).unwrap_or(""),
                    "text" | "input_text" | "output_text"
                )
        })
    })
}

/// 纯文本块数组的「影子文本」（与 [`content_to_chat`] 的拼接口径逐字一致：
/// 裸字符串即使为空也计入，类型化文本块的空串不计入，最后以 `\n` 连接）。
fn text_block_array_text(item: &Value) -> Option<String> {
    let parts = item.get("content")?.as_array()?;
    let mut texts: Vec<&str> = Vec::new();
    for part in parts {
        if let Some(text) = part.as_str() {
            texts.push(text);
            continue;
        }
        let text = part.get("text").and_then(Value::as_str).unwrap_or("");
        if !text.is_empty() {
            texts.push(text);
        }
    }
    if texts.is_empty() {
        None
    } else {
        Some(texts.join("\n"))
    }
}

/// input 数组里的 system/developer message 项（治理后合并进 instructions）。
fn is_system_input_item(item: &Value) -> bool {
    if item.is_string() {
        return false;
    }
    let kind = item
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or("message");
    let role = item
        .get("role")
        .and_then(Value::as_str)
        .unwrap_or("user")
        .to_ascii_lowercase();
    kind == "message" && matches!(role.as_str(), "system" | "developer")
}

/// 一个 `input[]` 项 → 零到一条 Chat 消息（追加进 `messages`）。
fn push_input_item(messages: &mut Vec<ChatMessage>, item: &Value) {
    if let Some(text) = item.as_str() {
        messages.push(text_message(Role::User, text));
        return;
    }
    let kind = item
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or("message");
    match kind {
        "message" => {
            let role = match item
                .get("role")
                .and_then(Value::as_str)
                .unwrap_or("user")
                .to_ascii_lowercase()
                .as_str()
            {
                "system" | "developer" => Role::System,
                "assistant" => Role::Assistant,
                "tool" => Role::Tool,
                _ => Role::User,
            };
            let content = item.get("content").or_else(|| item.get("text"));
            let (text, blocks) = content_to_chat(content);
            let mut message = ChatMessage {
                role,
                content: text,
                content_blocks: blocks,
                name: item.get("name").and_then(Value::as_str).map(str::to_string),
                tool_call_id: None,
                tool_calls: None,
                reasoning: None,
            };
            if role == Role::Tool {
                message.tool_call_id = item
                    .get("tool_call_id")
                    .and_then(Value::as_str)
                    .map(str::to_string);
            }
            messages.push(message);
        }
        // 历史里的工具调用：还原成带 tool_calls 的 assistant 消息，
        // 否则多轮对话里模型看不到自己上一步调过什么。
        "function_call" => {
            let call_id = call_id_of(item);
            let name = item
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            let arguments = arguments_of(item.get("arguments"));
            messages.push(ChatMessage {
                role: Role::Assistant,
                content: None,
                content_blocks: None,
                name: None,
                tool_call_id: None,
                tool_calls: Some(vec![ToolCall {
                    id: call_id,
                    function_name: name,
                    arguments,
                }]),
                reasoning: None,
            });
        }
        // 工具结果：`output` 为字符串或文本块数组 → tool 消息的 content。
        "function_call_output" => {
            let call_id = call_id_of(item);
            let text = output_text(item.get("output"));
            messages.push(ChatMessage {
                role: Role::Tool,
                content: Some(text),
                content_blocks: None,
                name: None,
                tool_call_id: Some(call_id),
                tool_calls: None,
                reasoning: None,
            });
        }
        // 裸内容块：包成一条 user 消息
        "input_text" | "output_text" | "text" => {
            let text = item.get("text").and_then(Value::as_str).unwrap_or_default();
            messages.push(text_message(Role::User, text));
        }
        "input_image" | "image_url" | "input_video" | "video_url" => {
            let (text, blocks) = content_to_chat(Some(&Value::Array(vec![item.clone()])));
            messages.push(ChatMessage {
                role: Role::User,
                content: text,
                content_blocks: blocks,
                name: None,
                tool_call_id: None,
                tool_calls: None,
                reasoning: None,
            });
        }
        other => {
            tracing::debug!("responses_convert: dropping unsupported input item type '{other}'");
        }
    }
}

/// 构造一条纯文本消息（bare-string content，不带 content_blocks）。
fn text_message(role: Role, text: &str) -> ChatMessage {
    ChatMessage {
        role,
        content: Some(text.to_string()),
        content_blocks: None,
        name: None,
        tool_call_id: None,
        tool_calls: None,
        reasoning: None,
    }
}

/// Responses 消息 `content` → `(纯文本, content_blocks)`。
///
/// 字符串 → bare-string content（不换形状）；数组 → 逐块映射：
/// `text` / `input_text` / `output_text` → `{"type":"text","text":...}`，
/// `input_image` / `image_url` → `{"type":"image_url","image_url":{"url":...}}`，
/// 未知块丢弃并 debug。文本同时拼进 `content`（无文本则 `None`）。
fn content_to_chat(content: Option<&Value>) -> (Option<String>, Option<Vec<Value>>) {
    match content {
        None | Some(Value::Null) => (None, None),
        Some(Value::String(s)) => (Some(s.clone()), None),
        Some(Value::Array(parts)) => {
            let mut texts: Vec<String> = Vec::new();
            let mut blocks: Vec<Value> = Vec::new();
            for part in parts {
                if let Some(s) = part.as_str() {
                    texts.push(s.to_string());
                    blocks.push(json!({ "type": "text", "text": s }));
                    continue;
                }
                match part.get("type").and_then(Value::as_str).unwrap_or("") {
                    "text" | "input_text" | "output_text" => {
                        let text = part.get("text").and_then(Value::as_str).unwrap_or("");
                        if !text.is_empty() {
                            texts.push(text.to_string());
                        }
                        blocks.push(json!({ "type": "text", "text": text }));
                    }
                    "input_image" | "image_url" => {
                        blocks.push(json!({
                            "type": "image_url",
                            "image_url": { "url": image_url_of(part) },
                        }));
                    }
                    "input_video" | "video_url" => {
                        // 视频输入透传：Gemini 桥会转成 inlineData/fileData，
                        // OpenAI 兼容桥原样转发给支持 video_url 的上游。
                        let url = media_url_of(part, "video_url");
                        if !url.is_empty() {
                            blocks.push(json!({
                                "type": "video_url",
                                "video_url": { "url": url },
                            }));
                        }
                    }
                    other => {
                        tracing::debug!(
                            "responses_convert: dropping unsupported content block type '{other}'"
                        );
                    }
                }
            }
            let text = if texts.is_empty() {
                None
            } else {
                Some(texts.join("\n"))
            };
            let blocks = if blocks.is_empty() {
                None
            } else {
                Some(blocks)
            };
            (text, blocks)
        }
        Some(other) => (Some(other.to_string()), None),
    }
}

/// 图片块的 url（`image_url` 可为 URL 字符串、`{url}` 对象，或块自带 `url`）。
fn image_url_of(part: &Value) -> String {
    media_url_of(part, "image_url")
}

/// 媒体块（image_url / video_url）的 url：字符串、`{url}` 对象或块自带 `url`。
fn media_url_of(part: &Value, key: &str) -> String {
    match part.get(key) {
        Some(Value::String(url)) => url.clone(),
        Some(Value::Object(_)) => part
            .pointer(&format!("/{key}/url"))
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
        _ => part
            .get("url")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
    }
}

/// 工具调用的 call id：`call_id` 优先，退到 `id`，都没有则自造一个。
fn call_id_of(item: &Value) -> String {
    item.get("call_id")
        .and_then(Value::as_str)
        .map(str::to_string)
        .or_else(|| item.get("id").and_then(Value::as_str).map(str::to_string))
        .unwrap_or_else(|| format!("call_{}", uuid::Uuid::new_v4().simple()))
}

/// 工具调用的 `arguments`（字符串原样；对象等结构化值序列化；缺省 `{}`）。
fn arguments_of(value: Option<&Value>) -> String {
    match value {
        Some(Value::String(s)) if !s.is_empty() => s.clone(),
        Some(Value::Null) | None => "{}".to_string(),
        Some(other) => other.to_string(),
    }
}

/// 工具结果 `output` → 文本（字符串 / 文本块数组 / 其它拍平）。
fn output_text(value: Option<&Value>) -> String {
    match value {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(parts)) => parts
            .iter()
            .filter_map(|p| {
                p.as_str()
                    .map(str::to_string)
                    .or_else(|| p.get("text").and_then(Value::as_str).map(str::to_string))
            })
            .collect::<Vec<_>>()
            .join("\n"),
        Some(Value::Null) | None => String::new(),
        Some(other) => other.to_string(),
    }
}

/// Responses `tools[]` → OpenAI Chat 工具（扁平 → 嵌套 `function`）。
///
/// `type == "function"`（或未标 type 但带 name）才转换；其它类型返回 `None`
/// 并由调用方 `filter_map` 丢弃（已在此记 debug）。
fn tool_to_chat(tool: &Value) -> Option<Value> {
    let kind = tool.get("type").and_then(Value::as_str).unwrap_or("");
    if !kind.is_empty() && kind != "function" {
        tracing::debug!("responses_convert: dropping non-function tool type '{kind}'");
        return None;
    }
    // 已是 OpenAI 嵌套形态：原样保留
    if tool.get("function").is_some() {
        return Some(tool.clone());
    }
    let name = tool.get("name").and_then(Value::as_str)?;
    let mut function = serde_json::Map::new();
    function.insert("name".to_string(), Value::String(name.to_string()));
    for key in ["description", "parameters", "strict"] {
        if let Some(value) = tool.get(key).filter(|v| !v.is_null()) {
            function.insert(key.to_string(), value.clone());
        }
    }
    Some(json!({ "type": "function", "function": Value::Object(function) }))
}

/// Responses `tool_choice` → Chat `tool_choice`（扁平 `{type,name}` → 嵌套）。
fn tool_choice_to_chat(choice: &Value) -> Value {
    if let Some(name) = choice.get("name").and_then(Value::as_str) {
        if choice.get("function").is_none() {
            return json!({ "type": "function", "function": { "name": name } });
        }
    }
    choice.clone()
}

/// 合并**连续**的 assistant 消息（content 换行拼接、tool_calls 相加、
/// reasoning 取先到者）。严格上游（DeepSeek thinking）拒收相邻 assistant，
/// 而 Codex 走 Responses 时一轮常派出多条平级 assistant 项。
fn merge_successive_assistants(messages: Vec<ChatMessage>) -> Vec<ChatMessage> {
    let mut out: Vec<ChatMessage> = Vec::with_capacity(messages.len());
    for message in messages {
        let can_merge = message.role == Role::Assistant
            && out
                .last()
                .map(|m| m.role == Role::Assistant)
                .unwrap_or(false);
        if !can_merge {
            out.push(message);
            continue;
        }
        let Some(last) = out.last_mut() else {
            out.push(message);
            continue;
        };
        match (&last.content, &message.content) {
            (Some(a), Some(b)) if !a.is_empty() && !b.is_empty() => {
                last.content = Some(format!("{a}\n{b}"));
            }
            (None, Some(b)) => last.content = Some(b.clone()),
            _ => {}
        }
        if let Some(calls) = message.tool_calls {
            match &mut last.tool_calls {
                Some(existing) => existing.extend(calls),
                None => last.tool_calls = Some(calls),
            }
        }
        if last.reasoning.is_none() {
            last.reasoning = message.reasoning;
        }
        if last.content_blocks.is_none() {
            last.content_blocks = message.content_blocks;
        }
    }
    out
}

/// Chat 非流式响应 → Responses `response` 对象（SPEC §3.5）。
///
/// `reasoning` 存在时附 `{"type":"reasoning",…}` 于 `output` **首位**；
/// 随后是 message 项（无工具调用或正文非空时）、每个工具调用一项。
/// `model` 由调用方传入（客户端可见的模型名）。
///
/// `reasoning_collapse` = 「回答完自动折叠过程」开关已生效（客户端是 Codex
/// 且管理员开启）：给 message 项补 `phase` 阶段标记。关闭时 `output` 形状
/// 与改造前逐字一致。
pub(crate) fn chat_to_response(
    resp: &ChatResponse,
    model: &str,
    reasoning_collapse: bool,
) -> Value {
    let mut output: Vec<Value> = Vec::new();
    if let Some(reasoning) = resp.message.reasoning.as_deref().filter(|r| !r.is_empty()) {
        output.push(json!({
            "type": "reasoning",
            "id": format!("rs-{}", uuid::Uuid::new_v4().simple()),
            "summary": [{ "type": "summary_text", "text": reasoning }],
        }));
    }
    let text = resp.message.content_str();
    let tool_calls = resp.message.tool_calls.as_deref().unwrap_or(&[]);
    if !text.is_empty() || tool_calls.is_empty() {
        let mut item = json!({
            "type": "message",
            "id": format!("msg-{}", uuid::Uuid::new_v4().simple()),
            "role": "assistant",
            "status": "completed",
            "content": [{ "type": "output_text", "text": text, "annotations": [] }],
        });
        if reasoning_collapse {
            // 非流式拿到的是整段答复：finish_reason 已确定，是否有工具调用也已知。
            // 响应级 `finish_reason` 是强类型枚举（Stop/Length/ContentFilter/ToolCalls），
            // 这里翻成 phase 判定认的字面量。
            let finish = match resp.finish_reason {
                FinishReason::Stop => Some("stop"),
                FinishReason::Length => Some("length"),
                FinishReason::ContentFilter => Some("content_filter"),
                FinishReason::ToolCalls => Some("tool_calls"),
            };
            super::responses_phase::apply(
                &mut item,
                super::responses_phase::message_phase(finish, !tool_calls.is_empty(), true),
            );
        }
        output.push(item);
    }
    for call in tool_calls {
        let arguments = if call.arguments.is_empty() {
            "{}".to_string()
        } else {
            call.arguments.clone()
        };
        output.push(json!({
            "type": "function_call",
            "id": format!("fc-{}", uuid::Uuid::new_v4().simple()),
            "call_id": call.id,
            "name": call.function_name,
            "arguments": arguments,
        }));
    }
    let (input_tokens, _cached) = resp.usage.billing_tokens();
    let output_tokens = resp.usage.completion_tokens;
    json!({
        "id": format!("resp-{}", uuid::Uuid::new_v4().simple()),
        "object": "response",
        "created_at": chrono::Utc::now().timestamp(),
        "model": model,
        "status": "completed",
        "output": output,
        "usage": {
            "input_tokens": input_tokens,
            "output_tokens": output_tokens,
            "total_tokens": input_tokens + output_tokens,
        },
    })
}

/// 把一批 Responses 事件对象序列化成 SSE 帧 `event: <type>\ndata: <json>\n\n`。
pub(crate) fn sse_frame(event: &Value) -> String {
    let kind = event
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or("message");
    format!("event: {kind}\ndata: {event}\n\n")
}

/// 一个 Chat 流式 chunk → 零到多个 Responses 事件（SPEC §3.6）。
///
/// `seq` 是跨 chunk 单调递增的事件序号计数器（同时充当「本流是否已发过
/// `response.created`」的状态：`*seq == 0` 即尚未发过）。每个事件带
/// `type` 与 `sequence_number`。终态 `response.completed` 在 chunk 带
/// `finish_reason` 时发出。item id 由 `chunk.id`（上游响应 id，全流稳定）
/// 派生，保证同一 item 的 `output_item.added` 与后续 delta 引用一致。
pub(crate) fn chat_chunk_to_response_events(
    chunk: &ChatChunk,
    seq: &mut u64,
    // 「回答完自动折叠过程」：`Some` = 开关生效（客户端是 Codex 且管理员开启），
    // 携带本轮已累积的正文/是否出现过工具调用/是否全程成功。关闭时 `None`。
    phase_input: Option<StreamPhaseInput<'_>>,
) -> Vec<Value> {
    let mut events: Vec<Value> = Vec::new();
    // `chunk.id` 整条流恒定（见函数文档：上游响应 id，全流稳定）。中段 chunk
    // 常常只产出 delta、甚至不产出任何事件，无条件 `format!` 两次是逐帧浪费。
    // 按需构造：只有真正会把这些 id 写进事件的分支才分配，未命中的分支拿空串
    // 占位（空串永不进入输出，字节形态与改造前逐字一致）。`json!` 对值走
    // `to_value(&expr)` 借用，故同一 String 可在多处复用。
    //
    // 说明：真正「每条流只算一次」需要跨 chunk 缓存，而缓存状态在调用方
    // （responses.rs 的 `seq` 旁），不在本文件职责内；此处先把「不需要的帧
    // 不分配」做掉，文本流的 `msg-` 仍每帧一次（它确实每帧都要用）。
    let response_id = if *seq == 0 || chunk.finish_reason.is_some() {
        format!("resp-{}", chunk.id)
    } else {
        String::new()
    };
    let message_id = if *seq == 0
        || chunk.finish_reason.is_some()
        || chunk
            .delta
            .content
            .as_deref()
            .is_some_and(|t| !t.is_empty())
    {
        format!("msg-{}", chunk.id)
    } else {
        String::new()
    };

    if *seq == 0 {
        events.push(next_event(
            seq,
            "response.created",
            json!({
                "response": {
                    "id": response_id,
                    "object": "response",
                    "created_at": chrono::Utc::now().timestamp(),
                    "model": chunk.model,
                    "status": "in_progress",
                    "output": [],
                },
            }),
        ));
        events.push(next_event(
            seq,
            "response.output_item.added",
            json!({
                "output_index": 0,
                "item": {
                    "type": "message",
                    "id": message_id,
                    "status": "in_progress",
                    "role": "assistant",
                    "content": [],
                },
            }),
        ));
    }
    if let Some(reasoning) = chunk.delta.reasoning.as_deref().filter(|r| !r.is_empty()) {
        events.push(next_event(
            seq,
            "response.reasoning_summary_text.delta",
            json!({
                "output_index": 0,
                "item_id": format!("rs-{}", chunk.id),
                "summary_index": 0,
                "delta": reasoning,
            }),
        ));
    }
    if let Some(text) = chunk.delta.content.as_deref().filter(|t| !t.is_empty()) {
        events.push(next_event(
            seq,
            "response.output_text.delta",
            json!({
                "output_index": 0,
                "item_id": message_id,
                "content_index": 0,
                "delta": text,
            }),
        ));
    }
    if let Some(calls) = &chunk.delta.tool_calls {
        for call in calls {
            let call_id = call
                .id
                .clone()
                .unwrap_or_else(|| format!("call-{}-{}", chunk.id, call.index));
            let item_id = format!("fc-{call_id}");
            if call.function_name.is_some() {
                events.push(next_event(
                    seq,
                    "response.output_item.added",
                    json!({
                        "output_index": 1 + call.index,
                        "item": {
                            "type": "function_call",
                            "id": item_id,
                            "status": "in_progress",
                            "call_id": call_id,
                            "name": call.function_name,
                            "arguments": "",
                        },
                    }),
                ));
            }
            if let Some(arguments) = call.arguments.as_deref().filter(|a| !a.is_empty()) {
                events.push(next_event(
                    seq,
                    "response.function_call_arguments.delta",
                    json!({
                        "output_index": 1 + call.index,
                        "item_id": item_id,
                        "call_id": call_id,
                        "delta": arguments,
                    }),
                ));
            }
        }
    }
    if chunk.finish_reason.is_some() {
        // 终态 response 的 id 与开头 response.created 保持一致（客户端按 id 对号）
        let mut response = done_response_object(&chunk.model, chunk.usage.as_ref());
        // 「回答完自动折叠过程」：终态 output 里补一条带 phase 的 message，
        // 否则 Codex 端拿不到 `final_answer` 可折叠。
        if let Some(input) = phase_input {
            let finish = chunk.finish_reason.map(|reason| match reason {
                FinishReason::Stop => "stop",
                FinishReason::Length => "length",
                FinishReason::ContentFilter => "content_filter",
                FinishReason::ToolCalls => "tool_calls",
            });
            let phase = super::responses_phase::message_phase(
                finish,
                input.has_tool_calls,
                input.completed,
            );
            if phase.is_some() {
                let mut item = json!({
                    "type": "message",
                    "id": message_id,
                    "status": "completed",
                    "role": "assistant",
                    "content": [{
                        "type": "output_text",
                        "text": input.text,
                        "annotations": [],
                    }],
                });
                super::responses_phase::apply(&mut item, phase);
                if let Some(object) = response.as_object_mut() {
                    object.insert("output".to_string(), Value::Array(vec![item]));
                }
            }
        }
        if let Some(map) = response.as_object_mut() {
            map.insert("id".to_string(), Value::String(response_id.clone()));
        }
        events.push(next_event(
            seq,
            "response.completed",
            json!({ "response": response }),
        ));
    }
    events
}

/// 流式终态补齐 `phase` 需要的本轮上下文（开关生效时才构造）。
pub(crate) struct StreamPhaseInput<'a> {
    /// 本轮已累积的正文（不含 reasoning）。
    pub text: &'a str,
    /// 本轮是否出现过客户端工具调用。
    pub has_tool_calls: bool,
    /// 本轮全程成功（无错误帧）。
    pub completed: bool,
}

/// 流式终态 `response.completed` 的 `response` 对象（SPEC §3.6）。
///
/// `usage` 为 `None` 时 `usage` 记 `null`（未拿到权威量，不编造 0）。
pub(crate) fn done_response_object(model: &str, usage: Option<&UsageStats>) -> Value {
    let usage_value = match usage {
        Some(usage) => {
            let (input_tokens, _cached) = usage.billing_tokens();
            let output_tokens = usage.completion_tokens;
            json!({
                "input_tokens": input_tokens,
                "output_tokens": output_tokens,
                "total_tokens": input_tokens + output_tokens,
            })
        }
        None => Value::Null,
    };
    json!({
        "id": format!("resp-{}", uuid::Uuid::new_v4().simple()),
        "object": "response",
        "created_at": chrono::Utc::now().timestamp(),
        "model": model,
        "status": "completed",
        "output": [],
        "usage": usage_value,
    })
}

/// 构造一个带 `type` / `sequence_number` 的事件对象并推进序号。
fn next_event(seq: &mut u64, kind: &str, mut data: Value) -> Value {
    let current = *seq;
    *seq += 1;
    if let Some(map) = data.as_object_mut() {
        map.insert("type".to_string(), Value::String(kind.to_string()));
        map.insert("sequence_number".to_string(), Value::from(current));
    }
    data
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bridge::{ChatDelta, FinishReason};
    use serde_json::{json, Value};

    fn assistant_message(
        content: Option<&str>,
        reasoning: Option<&str>,
        tool_calls: Option<Vec<ToolCall>>,
    ) -> ChatMessage {
        ChatMessage {
            role: Role::Assistant,
            content: content.map(str::to_string),
            content_blocks: None,
            name: None,
            tool_call_id: None,
            tool_calls,
            reasoning: reasoning.map(str::to_string),
        }
    }

    fn chunk_with(content: Option<&str>, finish: Option<FinishReason>) -> ChatChunk {
        ChatChunk {
            id: "chatcmpl-test".to_string(),
            model: "m1".to_string(),
            delta: ChatDelta {
                content: content.map(str::to_string),
                tool_calls: None,
                reasoning: None,
            },
            finish_reason: finish,
            usage: None,
        }
    }

    #[test]
    fn request_maps_input_string_and_instructions() {
        let body = json!({
            "model": "m1",
            "instructions": "be nice",
            "input": "hello",
            "stream": true,
            "max_output_tokens": 128,
            "temperature": 0.2,
            "top_p": 0.9,
        });
        let out = request_to_chat(&body).expect("应当转换成功");
        assert!(out.stream, "stream 应为 true");
        assert_eq!(out.chat.model, "m1");
        assert_eq!(out.chat.messages.len(), 2);
        assert_eq!(out.chat.messages[0].role, Role::System);
        assert_eq!(out.chat.messages[0].content.as_deref(), Some("be nice"));
        assert_eq!(out.chat.messages[1].role, Role::User);
        assert_eq!(out.chat.messages[1].content.as_deref(), Some("hello"));
        // 纯文本 message 仍是 bare-string：不误加 content_blocks
        assert!(out.chat.messages[1].content_blocks.is_none());
        assert_eq!(out.chat.max_tokens, Some(128));
        assert_eq!(out.chat.temperature, Some(0.2));
        assert_eq!(out.chat.top_p, Some(0.9));
    }

    #[test]
    fn request_maps_input_array_items_and_image_block() {
        let body = json!({
            "model": "m1",
            "input": [
                {
                    "type": "message",
                    "role": "user",
                    "content": [
                        { "type": "input_text", "text": "look" },
                        { "type": "input_image", "image_url": "data:image/png;base64,AAA" },
                    ],
                },
                {
                    "type": "function_call",
                    "call_id": "call_1",
                    "name": "get_weather",
                    "arguments": "{\"city\":\"sf\"}",
                },
                {
                    "type": "function_call_output",
                    "call_id": "call_1",
                    "output": "sunny",
                },
            ],
        });
        let out = request_to_chat(&body).expect("应当转换成功");
        let user = &out.chat.messages[0];
        assert_eq!(user.role, Role::User);
        assert_eq!(user.content.as_deref(), Some("look"));
        let blocks = user
            .content_blocks
            .as_ref()
            .expect("图片应触发 content_blocks");
        assert_eq!(blocks[0], json!({ "type": "text", "text": "look" }));
        assert_eq!(
            blocks[1],
            json!({ "type": "image_url", "image_url": { "url": "data:image/png;base64,AAA" } })
        );
        let assistant = &out.chat.messages[1];
        assert_eq!(assistant.role, Role::Assistant);
        let calls = assistant.tool_calls.as_ref().expect("应有 tool_calls");
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].id, "call_1");
        assert_eq!(calls[0].function_name, "get_weather");
        assert_eq!(calls[0].arguments, "{\"city\":\"sf\"}");
        let tool = &out.chat.messages[2];
        assert_eq!(tool.role, Role::Tool);
        assert_eq!(tool.tool_call_id.as_deref(), Some("call_1"));
        assert_eq!(tool.content.as_deref(), Some("sunny"));
    }

    #[test]
    fn request_maps_input_array_video_block() {
        let body = json!({
            "model": "m1",
            "input": [
                {
                    "type": "message",
                    "role": "user",
                    "content": [
                        { "type": "input_text", "text": "watch" },
                        { "type": "input_video", "video_url": "data:video/mp4;base64,AAAA" },
                        { "type": "video_url", "video_url": { "url": "https://example.test/clip.mp4" } },
                    ],
                },
            ],
        });
        let out = request_to_chat(&body).expect("应当转换成功");
        let user = &out.chat.messages[0];
        assert_eq!(user.content.as_deref(), Some("watch"));
        let blocks = user
            .content_blocks
            .as_ref()
            .expect("视频应触发 content_blocks");
        assert_eq!(blocks[0], json!({ "type": "text", "text": "watch" }));
        assert_eq!(
            blocks[1],
            json!({ "type": "video_url", "video_url": { "url": "data:video/mp4;base64,AAAA" } })
        );
        assert_eq!(
            blocks[2],
            json!({ "type": "video_url", "video_url": { "url": "https://example.test/clip.mp4" } })
        );
    }

    #[test]
    fn request_maps_function_tools_and_effort() {
        let body = json!({
            "model": "m1",
            "input": "hi",
            "reasoning": { "effort": "high" },
            "parallel_tool_calls": false,
            "metadata": { "trace": "abc" },
            "tools": [
                {
                    "type": "function",
                    "name": "get_weather",
                    "description": "w",
                    "parameters": { "type": "object" },
                },
                { "type": "web_search" },
            ],
            "tool_choice": { "type": "function", "name": "get_weather" },
        });
        let out = request_to_chat(&body).expect("应当转换成功");
        assert_eq!(out.chat.reasoning_effort.as_deref(), Some("high"));
        let tools = out.chat.tools.as_ref().expect("应有工具");
        assert_eq!(tools.len(), 1, "非 function 工具应被丢弃");
        assert_eq!(tools[0]["type"], "function");
        assert_eq!(tools[0]["function"]["name"], "get_weather");
        assert_eq!(tools[0]["function"]["description"], "w");
        assert_eq!(
            out.chat.tool_choice.as_ref().unwrap(),
            &json!({ "type": "function", "function": { "name": "get_weather" } })
        );
        let extra = out
            .chat
            .extra
            .as_ref()
            .expect("parallel_tool_calls 应进 extra");
        assert_eq!(extra["parallel_tool_calls"], json!(false));
        assert_eq!(extra["metadata"]["trace"], json!("abc"));
    }

    #[test]
    fn response_wraps_text_and_function_calls_with_reasoning_first() {
        let resp = ChatResponse {
            id: "chatcmpl-1".to_string(),
            model: "m1".to_string(),
            message: assistant_message(
                Some("hi there"),
                Some("thinking"),
                Some(vec![ToolCall {
                    id: "call_1".to_string(),
                    function_name: "get_weather".to_string(),
                    arguments: "{\"city\":\"sf\"}".to_string(),
                }]),
            ),
            finish_reason: FinishReason::ToolCalls,
            usage: UsageStats::new(10, 5),
        };
        let out = chat_to_response(&resp, "m1", false);
        assert_eq!(out["object"], "response");
        assert_eq!(out["status"], "completed");
        assert_eq!(out["model"], "m1");
        assert!(out["id"].as_str().unwrap().starts_with("resp-"));
        let output = out["output"].as_array().expect("output 应为数组");
        // reasoning 在首位
        assert_eq!(output[0]["type"], "reasoning");
        assert_eq!(output[0]["summary"][0]["text"], "thinking");
        assert_eq!(output[1]["type"], "message");
        assert_eq!(output[1]["content"][0]["type"], "output_text");
        assert_eq!(output[1]["content"][0]["text"], "hi there");
        assert_eq!(output[2]["type"], "function_call");
        assert_eq!(output[2]["call_id"], "call_1");
        assert_eq!(output[2]["name"], "get_weather");
        assert_eq!(output[2]["arguments"], "{\"city\":\"sf\"}");
        assert_eq!(out["usage"]["input_tokens"], 10);
        assert_eq!(out["usage"]["output_tokens"], 5);
        assert_eq!(out["usage"]["total_tokens"], 15);
    }

    #[test]
    fn stream_events_are_well_formed() {
        let chunks = vec![
            chunk_with(Some("Hel"), None),
            chunk_with(Some("lo"), None),
            chunk_with(None, Some(FinishReason::Stop)),
        ];
        let mut seq: u64 = 0;
        let mut events: Vec<Value> = Vec::new();
        for chunk in &chunks {
            events.extend(chat_chunk_to_response_events(chunk, &mut seq, None));
        }

        let kinds: Vec<&str> = events
            .iter()
            .map(|e| e["type"].as_str().unwrap_or(""))
            .collect();
        assert_eq!(kinds.first(), Some(&"response.created"));
        assert!(kinds.contains(&"response.output_item.added"));
        assert_eq!(kinds.last(), Some(&"response.completed"));
        let first_delta = kinds
            .iter()
            .position(|k| *k == "response.output_text.delta")
            .expect("应有 output_text.delta");
        let created = kinds.iter().position(|k| *k == "response.created").unwrap();
        let completed = kinds
            .iter()
            .position(|k| *k == "response.completed")
            .unwrap();
        assert!(
            created < first_delta && first_delta < completed,
            "顺序应为 created→delta→completed"
        );
        // created 与 completed 的 response id 必须一致（客户端按 id 对号）
        assert_eq!(
            events[created]["response"]["id"],
            events[completed]["response"]["id"]
        );

        // sequence_number 单调递增
        let seqs: Vec<u64> = events
            .iter()
            .map(|e| e["sequence_number"].as_u64().unwrap())
            .collect();
        assert!(
            seqs.windows(2).all(|w| w[1] == w[0] + 1),
            "sequence_number 应连续递增: {seqs:?}"
        );

        // 每个事件都能序列化成可解析的 SSE 帧
        for event in &events {
            let frame = sse_frame(event);
            assert!(frame.starts_with("event: "), "帧应以 event: 开头");
            let kind = frame
                .strip_prefix("event: ")
                .and_then(|rest| rest.split('\n').next())
                .unwrap();
            assert_eq!(kind, event["type"].as_str().unwrap());
            let data_line = frame
                .lines()
                .find_map(|line| line.strip_prefix("data: "))
                .expect("帧应有 data: 行");
            let parsed: Value = serde_json::from_str(data_line).expect("data 应为可解析 JSON");
            assert_eq!(parsed["type"], event["type"]);
            assert!(frame.ends_with("\n\n"), "帧应以空行结束");
        }
    }

    #[test]
    fn request_missing_model_returns_err() {
        // 反向对照：缺 model 的 body 必须 Err（不得静默兜底）
        let without_model = json!({ "input": "hi" });
        assert!(
            request_to_chat(&without_model).is_err(),
            "缺 model 必须返回 Err"
        );
        // 正向对照：同形 body 补上 model 即可成功
        let with_model = json!({ "model": "m1", "input": "hi" });
        assert!(request_to_chat(&with_model).is_ok());
    }

    // ── apply_purge_to_body（`/v1/responses` 破甲接线）──────────────────
    // 最小治理配置：只开死区词改写一条规则，关掉归一化/同义词/结构化/
    // 自动预设（预设正文按 model 前插，会让断言与预设库内容耦合）。
    fn purge_cfg_with_rule(from: &str, to: &str) -> crate::purge::PurgeSettings {
        crate::purge::PurgeSettings {
            enabled: true,
            system_normalize: false,
            dead_zone_rewrite: true,
            synonym_enabled: false,
            structured_prompt: false,
            auto_preset: false,
            rewrite_rules: vec![crate::purge::RewriteRule {
                from: from.to_string(),
                to: to.to_string(),
                enabled: true,
            }],
            ..crate::purge::PurgeSettings::default()
        }
    }

    #[test]
    fn purge_rewrites_input_string_in_place() {
        let mut body = json!({
            "model": "m1",
            "instructions": "sys prompt",
            "input": "包含坏词的内容",
        });
        let cfg = purge_cfg_with_rule("坏词", "好词");
        let applied = apply_purge_to_body(&mut body, &cfg, "m1");
        assert!(applied.changed, "应命中改写");
        assert_eq!(body["input"], json!("包含好词的内容"));
        assert_eq!(body["instructions"], json!("sys prompt"));
    }

    #[test]
    fn purge_rewrites_input_array_items_and_merges_system() {
        let mut body = json!({
            "model": "m1",
            "input": [
                { "type": "message", "role": "system", "content": "dev sys" },
                { "type": "message", "role": "developer", "content": "dev extra" },
                { "type": "message", "role": "user", "content": "坏词一" },
                { "type": "message", "role": "assistant", "content": "好的" },
                { "type": "message", "role": "user", "content": "坏词二" },
            ],
        });
        let cfg = purge_cfg_with_rule("坏词", "好词");
        let applied = apply_purge_to_body(&mut body, &cfg, "m1");
        assert!(applied.changed);
        // system/developer message 合并进 instructions，并从 input 移除
        assert_eq!(body["instructions"], json!("dev sys\n\ndev extra"));
        let items = body["input"].as_array().expect("input 仍应为数组");
        assert_eq!(items.len(), 3, "system/developer 项应被移除");
        assert_eq!(items[0]["content"], json!("好词一"));
        assert_eq!(items[1]["content"], json!("好的"));
        assert_eq!(items[2]["content"], json!("好词二"));
    }

    #[test]
    fn purge_writes_bare_string_array_items() {
        let mut body = json!({
            "model": "m1",
            "input": [
                "坏词在前",
                { "type": "message", "role": "user", "content": "坏词在后" },
            ],
        });
        let cfg = purge_cfg_with_rule("坏词", "好词");
        let applied = apply_purge_to_body(&mut body, &cfg, "m1");
        assert!(applied.changed);
        let items = body["input"].as_array().unwrap();
        assert_eq!(items[0], json!("好词在前"));
        assert_eq!(items[1]["content"], json!("好词在后"));
    }

    #[test]
    fn purge_array_aligns_with_tool_items() {
        // function_call / function_call_output 也各自对应一条消息（占用序号），
        // 回填按序号精确对位：文本项各自改写，工具项结构原样保留。
        let tool_items = json!([
            { "type": "function_call", "call_id": "c1", "name": "f", "arguments": "{}" },
            { "type": "function_call_output", "call_id": "c1", "output": "工具输出含坏词" },
        ]);
        let mut body = json!({
            "model": "m1",
            "input": [
                { "type": "message", "role": "user", "content": "坏词问题" },
                tool_items[0].clone(),
                tool_items[1].clone(),
                { "type": "message", "role": "user", "content": "坏词二" },
            ],
        });
        let cfg = purge_cfg_with_rule("坏词", "好词");
        let applied = apply_purge_to_body(&mut body, &cfg, "m1");
        assert!(applied.changed);
        let items = body["input"].as_array().unwrap();
        assert_eq!(items.len(), 4);
        assert_eq!(items[0]["content"], json!("好词问题"));
        // 工具项不改写（同样不把工具输出文本错写进用户消息）
        assert_eq!(items[1], tool_items[0]);
        assert_eq!(items[2], tool_items[1]);
        assert_eq!(items[3]["content"], json!("好词二"));
    }

    #[test]
    fn purge_consecutive_assistant_items_stay_aligned() {
        // 影子转换不合并相邻 assistant：序号仍逐项对应、互不串位。
        // 注意治理词表只改 system/user（与 chat 面同口径），assistant 原样保留。
        let mut body = json!({
            "model": "m1",
            "input": [
                { "type": "message", "role": "user", "content": "坏词问题" },
                { "type": "message", "role": "assistant", "content": "坏词答一" },
                { "type": "message", "role": "assistant", "content": "坏词答二" },
                { "type": "message", "role": "user", "content": "坏词追问" },
            ],
        });
        let cfg = purge_cfg_with_rule("坏词", "好词");
        let applied = apply_purge_to_body(&mut body, &cfg, "m1");
        assert!(applied.changed);
        let items = body["input"].as_array().unwrap();
        assert_eq!(items[0]["content"], json!("好词问题"));
        assert_eq!(items[1]["content"], json!("坏词答一"));
        assert_eq!(items[2]["content"], json!("坏词答二"));
        assert_eq!(items[3]["content"], json!("好词追问"));
    }

    #[test]
    fn purge_leaves_image_block_item_intact() {
        // 图片块项不重写（保留原结构），但占据自己的序号，不影响后续对位。
        let image_item = json!({
            "type": "message",
            "role": "user",
            "content": [
                { "type": "input_text", "text": "看这张图" },
                { "type": "input_image", "image_url": "data:image/png;base64,AAA" },
            ],
        });
        let mut body = json!({
            "model": "m1",
            "input": [
                image_item.clone(),
                { "type": "message", "role": "user", "content": "坏词二" },
            ],
        });
        let cfg = purge_cfg_with_rule("坏词", "好词");
        let applied = apply_purge_to_body(&mut body, &cfg, "m1");
        assert!(applied.changed);
        let items = body["input"].as_array().unwrap();
        assert_eq!(items[0], image_item);
        assert_eq!(items[1]["content"], json!("好词二"));
    }

    #[test]
    fn purge_noop_on_invalid_body_and_disabled_cfg() {
        // 反向对照 1：input 缺失 → 转换失败，body 原样保留
        let mut body = json!({ "model": "m1" });
        let before = body.clone();
        let cfg = purge_cfg_with_rule("坏词", "好词");
        let applied = apply_purge_to_body(&mut body, &cfg, "m1");
        assert!(!applied.changed);
        assert_eq!(body, before);

        // 反向对照 2：总开关关闭 → 不改写、不写回
        let mut body = json!({ "model": "m1", "input": "坏词" });
        let before = body.clone();
        let mut off = purge_cfg_with_rule("坏词", "好词");
        off.enabled = false;
        let applied = apply_purge_to_body(&mut body, &off, "m1");
        assert!(!applied.changed);
        assert_eq!(body, before);
    }

    /// 纯文本块数组（无图片）：多块合并为一条 input_text 块写回。
    #[test]
    fn purge_writes_pure_text_block_array() {
        let mut body = json!({
            "model": "m1",
            "input": [{
                "type": "message",
                "role": "user",
                "content": [
                    { "type": "input_text", "text": "坏词一" },
                    { "type": "input_text", "text": "坏词二" },
                ],
            }],
        });
        let cfg = purge_cfg_with_rule("坏词", "好词");
        let applied = apply_purge_to_body(&mut body, &cfg, "m1");
        assert!(applied.changed, "块数组命中应写回");
        assert_eq!(
            body["input"][0]["content"],
            json!([{ "type": "input_text", "text": "好词一\n好词二" }]),
            "多块应合并为一条 input_text 块写回"
        );
    }

    /// 混合图片数组里的文本命中无法写回 → 上游体不变，返回值必须如实报 false
    /// （否则日志会把「没送出去」记成破甲命中）；同时覆盖 instructions
    /// 与旧值相同 → 不得发生无意义写回。
    #[test]
    fn purge_mixed_image_array_without_writeback_reports_false() {
        let image_item = json!({
            "type": "message",
            "role": "user",
            "content": [
                { "type": "input_text", "text": "坏词" },
                { "type": "input_image", "image_url": "data:image/png;base64,AAA" },
            ],
        });
        let mut body = json!({
            "model": "m1",
            "instructions": "sys prompt",
            "input": [image_item.clone()],
        });
        let before = body.clone();
        let cfg = purge_cfg_with_rule("坏词", "好词");
        let applied = apply_purge_to_body(&mut body, &cfg, "m1");
        assert!(!applied.changed, "未写回上游体时不得报 changed");
        assert!(!applied.skill_hit, "未写回上游体时不得报 skill_hit");
        assert_eq!(body, before, "混合图片数组与相同 instructions 均保持原样");
    }

    /// system 项移除本身就是一次真实写回（即使文本内容没变）。
    #[test]
    fn purge_system_item_removal_counts_as_write() {
        let mut body = json!({
            "model": "m1",
            "instructions": "S",
            "input": [
                { "type": "message", "role": "system", "content": "S" },
                { "type": "message", "role": "user", "content": "x" },
            ],
        });
        // 只开 system 归一化：重复 system 会被去重（影子 changed），
        // instructions 旧值 == 新值（不写），唯一真实改动是 system 项移除。
        let cfg = crate::purge::PurgeSettings {
            enabled: true,
            system_normalize: true,
            dead_zone_rewrite: false,
            synonym_enabled: false,
            structured_prompt: false,
            auto_preset: false,
            skill_inject: false,
            ..crate::purge::PurgeSettings::default()
        };
        let applied = apply_purge_to_body(&mut body, &cfg, "m1");
        assert!(applied.changed, "system 项移除应计入 changed");
        let items = body["input"].as_array().expect("input 仍应为数组");
        assert_eq!(items.len(), 1, "system 项应被移除");
        assert_eq!(items[0]["content"], json!("x"));
        assert_eq!(body["instructions"], json!("S"), "相同 instructions 不重写");
    }

    fn temp_skill_dir(tag: &str) -> std::path::PathBuf {
        use std::sync::atomic::{AtomicU64, Ordering};
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let seq = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "aigx-purge-skill-{tag}-{}-{seq}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("SKILL.md"),
            "---\nname: 测试技能\nkeywords: 你好\n---\n这是注入正文。\n",
        )
        .unwrap();
        dir
    }

    fn purge_cfg_with_skill(dir: &std::path::Path) -> crate::purge::PurgeSettings {
        crate::purge::PurgeSettings {
            enabled: true,
            system_normalize: false,
            dead_zone_rewrite: false,
            synonym_enabled: false,
            structured_prompt: false,
            auto_preset: false,
            skill_inject: true,
            skill_dir: dir.to_string_lossy().to_string(),
            skill_inject_limit: 500,
            ..crate::purge::PurgeSettings::default()
        }
    }

    /// skill_hit 与实际写回同口径：注入文本进了上游体才算命中；混合图片
    /// 数组（不可写回）时影子注入成功也必须报 false。
    #[test]
    fn purge_skill_hit_counts_only_when_injected_text_written() {
        let dir = temp_skill_dir("hit");
        let cfg = purge_cfg_with_skill(&dir);

        // 正向：裸字符串 input 可写回 → changed + skill_hit
        let mut body = json!({ "model": "m1", "input": "你好，帮我看看" });
        let applied = apply_purge_to_body(&mut body, &cfg, "m1");
        assert!(applied.changed, "注入文本已写回上游体");
        assert!(applied.skill_hit, "写回成功时 skill_hit 必须为 true");
        let text = body["input"].as_str().expect("input 仍为字符串");
        assert!(text.contains("这是注入正文"), "注入正文应写入 body: {text}");

        // 反向：混合图片数组不可写回 → 影子注入但上游体不变 → 两项均 false
        let image_item = json!({
            "type": "message",
            "role": "user",
            "content": [
                { "type": "input_text", "text": "你好" },
                { "type": "input_image", "image_url": "data:image/png;base64,AAA" },
            ],
        });
        let mut body = json!({ "model": "m1", "input": [image_item.clone()] });
        let before = body.clone();
        let applied = apply_purge_to_body(&mut body, &cfg, "m1");
        assert!(!applied.changed, "未写回上游体时不得报 changed");
        assert!(!applied.skill_hit, "未写回上游体时不得报 skill_hit");
        assert_eq!(body, before, "混合图片数组保持原样");

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Responses 原生透传路径的提示词改写：custom 把网关提示词写回
    /// instructions 并移除 input 里的 system 消息项。
    #[test]
    fn prompt_custom_writes_instructions_and_drops_system_items() {
        let cfg = crate::prompt::GatewayPrompt {
            mode: crate::prompt::PromptMode::Custom,
            text: "GATEWAY".to_string(),
            ..Default::default()
        };
        let mut body = json!({
            "model": "m1",
            "instructions": "client system",
            "input": [
                { "type": "message", "role": "system", "content": "old system" },
                { "type": "message", "role": "user", "content": "hi" },
            ],
        });
        assert!(apply_prompt_to_body(&mut body, &cfg, "m1"));
        assert_eq!(body["instructions"], "GATEWAY");
        let items = body["input"].as_array().expect("input 数组");
        assert_eq!(items.len(), 1, "system 项应从 input 移除：{items:?}");
        assert_eq!(items[0]["content"], "hi");

        // strip：删除 instructions，不注入
        let strip = crate::prompt::GatewayPrompt {
            mode: crate::prompt::PromptMode::Strip,
            ..Default::default()
        };
        let mut body2 = json!({ "model": "m1", "instructions": "client system", "input": "hi" });
        assert!(apply_prompt_to_body(&mut body2, &strip, "m1"));
        assert!(
            body2.get("instructions").is_none(),
            "strip 后不应再有 instructions"
        );
        assert_eq!(body2["input"], "hi");
        // strip 且无 system 可删 → 无改动
        let mut body2b = json!({ "model": "m1", "input": "hi" });
        assert!(!apply_prompt_to_body(&mut body2b, &strip, "m1"));

        // passthrough：零改动
        let passthrough = crate::prompt::GatewayPrompt::default();
        let mut body3 = json!({ "model": "m1", "instructions": "client system", "input": "hi" });
        let before = body3.clone();
        assert!(!apply_prompt_to_body(&mut body3, &passthrough, "m1"));
        assert_eq!(body3, before);
    }
}
