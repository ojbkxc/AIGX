//! Bridge 模式 — 提供商适配器 trait。
//!
//! 参考 aisix 项目的 Bridge 架构，将每个 AI 提供商封装为统一的 Bridge trait，
//! 通过 Hub 进行分发调度。当前主要实现 Cloudflare Workers AI 的适配器。
//!
//! 每个 Bridge 实现负责：
//! - 将归一化的 ChatFormat 转换为上游请求体
//! - 执行 HTTP 调用（认证、超时、传输层重试）
//! - 对于流式请求，产生 `Stream<Item = ChatChunk>`
//! - 对于非流式请求，产生完整的 ChatResponse
//! - 将错误映射为类型化的 BridgeError 变体

use async_trait::async_trait;
use futures::stream::BoxStream;
use serde_json::Value;
use std::sync::Arc;
use std::time::Duration;

/// Anthropic Messages API（`/v1/messages`）原生 bridge
pub mod anthropic;
pub mod cf;
/// Google Gemini 原生 bridge（`/v1beta/models/{model}:generateContent`）
pub mod gemini;
/// Hub 无渠道兜底的观测性包装（`hub:cloudflare`）：见 `hub_fallback` 模块头——
/// 兜底候选没有渠道 id，不包装时线上日志会出现 `channel None` 与空 provider。
pub mod hub_fallback;
pub mod openai;
/// Persisted route-channel ID prefix. Historical log readers also use it when
/// the runtime plugin bridge is not compiled (e.g., JSON FileStore builds).
pub(crate) const PLUGIN_ROUTE_CHANNEL_PREFIX: &str = "plugin-route:";

pub mod logical_accounts;
/// 插件路由桥：精确绑定账号/模型/插件版本/路由版本的注入式传输。
#[cfg(feature = "sqlite-kv")]
pub mod plugin;
// Codec-only experiment; the production dispatcher still uses the legacy ID.
#[cfg(any(test, feature = "experimental-plugin-alias-route-id"))]
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) mod plugin_alias_route_id;
/// 连接阶段失败分类（备用入口只在 DNS/连接失败时启用）
pub mod reachability;
/// 工具调用健壮解析（借鉴 ds-free-api tool_parser 的归一化/修复思路，独立实现）
pub mod tool_repair;
/// Vertex AI 服务账号鉴权（RS256 JWT → OAuth token 缓存 + publisher 端点）
pub mod vertex_auth;
/// 智谱 AI（Z.AI）bridge — Anthropic 兼容协议 + Bearer 鉴权
pub mod zai;

/// 完整的工具调用（非流式响应）
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ToolCall {
    pub id: String,
    pub function_name: String,
    /// 函数参数（JSON 字符串）
    pub arguments: String,
}

/// 流式工具调用增量（对应 OpenAI delta.tool_calls 结构）
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ToolCallDelta {
    pub index: usize,
    pub id: Option<String>,
    pub function_name: Option<String>,
    pub arguments: Option<String>,
    /// Antigravity 思考签名（`thoughtSignature`）：随 tool_call 带出给
    /// OpenAI 兼容客户端（放在非标位置 `extra_content.google.thought_signature`，
    /// Google 自家端点同款），同时入服务端缓存（antigravity_signature_cache）。
    /// 其余 bridge 恒为 `None`。
    pub signature: Option<String>,
}

/// 聊天消息角色
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Role {
    System,
    User,
    Assistant,
    Tool,
}

/// 归一化的聊天消息，参考 aisix ChatMessage 设计
#[derive(Debug, Clone)]
pub struct ChatMessage {
    pub role: Role,
    pub content: Option<String>,
    /// 原始 content-block 数组（vision/多模态 `content:[{type:image_url,...}]`）。
    ///
    /// 参照 aisix ChatMessage.content_blocks：调用方发送 typed-block 形式时
    /// 原样保留，支持 content blocks 的 bridge（OpenAI 兼容）将其 verbatim
    /// 转发给上游，使 vision/音频输入到达上游不变；不支持 blocks 的 bridge
    /// 只读 `content`（拼接文本），静默丢弃非文本块。
    /// `None` 表示调用方发送的是 bare-string 或 `null` 形式。
    pub content_blocks: Option<Vec<Value>>,
    pub name: Option<String>,
    pub tool_call_id: Option<String>,
    /// 助手消息携带的工具调用（多轮对话回传）
    pub tool_calls: Option<Vec<ToolCall>>,
    /// 非流式推理内容（DeepSeek reasoning_content / OpenAI reasoning）
    pub reasoning: Option<String>,
}

impl ChatMessage {
    pub fn assistant(content: impl Into<String>) -> Self {
        Self {
            role: Role::Assistant,
            content: Some(content.into()),
            content_blocks: None,
            name: None,
            tool_call_id: None,
            tool_calls: None,
            reasoning: None,
        }
    }

    /// 获取消息内容字符串
    pub fn content_str(&self) -> &str {
        self.content.as_deref().unwrap_or("")
    }

    /// user 消息。图片端点把单条 `prompt` 当作用户消息套用提示词治理时用它。
    pub fn user(content: impl Into<String>) -> Self {
        Self {
            role: Role::User,
            content: Some(content.into()),
            content_blocks: None,
            name: None,
            tool_call_id: None,
            tool_calls: None,
            reasoning: None,
        }
    }

    /// system 消息。破甲「按模型自动套用」在没有 system 时用它前插一条。
    pub fn system(content: impl Into<String>) -> Self {
        Self {
            role: Role::System,
            content: Some(content.into()),
            content_blocks: None,
            name: None,
            tool_call_id: None,
            tool_calls: None,
            reasoning: None,
        }
    }
}

/// 归一化的聊天请求格式
#[derive(Debug, Clone)]
pub struct ChatFormat {
    pub model: String,
    pub messages: Vec<ChatMessage>,
    /// 工具定义列表（OpenAI 格式，透传给上游）
    pub tools: Option<Vec<Value>>,
    pub max_tokens: Option<u32>,
    pub temperature: Option<f64>,
    pub top_p: Option<f64>,
    pub stream: bool,
    /// Anthropic top_k（仅 Anthropic 协议支持，透传给 Anthropic bridge）
    pub top_k: Option<u32>,
    /// 停止序列（OpenAI `stop` / Anthropic `stop_sequences`）
    pub stop: Option<Vec<String>>,
    /// 工具选择策略（OpenAI `tool_choice`，字符串或 `{type,function:{name}}`）。
    /// 与 `tools` 一致，内部统一存 OpenAI 形状；Anthropic bridge 在
    /// `build_body` 里翻译为 Anthropic `tool_choice`。
    pub tool_choice: Option<Value>,
    /// OpenAI 推理强度（`reasoning_effort`：low/medium/high）。
    /// OpenAI bridge 原样透传；Anthropic bridge 在无原生 `thinking` 配置时
    /// 翻译为 Claude `thinking` 块。
    pub reasoning_effort: Option<String>,
    /// OpenAI `web_search_options`（`{search_context_size?, user_location?}`）。
    /// Anthropic bridge 据此注入 `web_search_20250305` 内置工具。
    pub web_search_options: Option<Value>,
    /// 透传给上游的额外顶层字段（metadata 等），原样合并进请求体
    pub extra: Option<Value>,
}

impl ChatFormat {
    /// Anthropic Messages API 要求 max_tokens 必填，缺失时兜底 4096
    /// （参照 aisix DEFAULT_MAX_TOKENS）。
    pub fn anthropic_max_tokens(&self) -> u32 {
        self.max_tokens.unwrap_or(4096)
    }

    /// 客户端**声明**的输出预算：`max_tokens` 与 `max_completion_tokens`
    /// 两处取有值的那个（新客户端只发后者，旧客户端只发前者）。
    ///
    /// 只用于「这条请求够不够 reasoning 模型留下正文」这类**判断**，不改写
    /// 请求体 —— 两者在 `extra` 里分别透传，语义由上游自己决定。`None` 表示
    /// 客户端没声明上限（交给上游默认值），不等于 0。
    pub fn declared_output_budget(&self) -> Option<u32> {
        self.max_tokens.or_else(|| {
            self.extra
                .as_ref()
                .and_then(|extra| extra.get("max_completion_tokens"))
                .and_then(|v| v.as_u64())
                .and_then(|v| u32::try_from(v).ok())
        })
    }

    /// 从共享的 `Arc` 取回 owned 副本：唯一引用时零拷贝，否则退化为
    /// 一次深拷贝。续写（auto-continue）路径需要 owned 请求体，用它把
    /// 数据面的 `Arc<ChatFormat>` 交接出去（R4 性能）。
    pub fn from_arc(req: std::sync::Arc<Self>) -> Self {
        std::sync::Arc::try_unwrap(req).unwrap_or_else(|arc| (*arc).clone())
    }
}

/// ChatFormat 的调试序列化（log_body 快照用）。
///
/// ChatFormat 不派生 Serialize（Role 等枚举无 serde 实现），此处手工
/// 拼一个精简 JSON：只保留排障需要的 model/messages/参数，tools/extra
/// 之类大对象省略（快照有 4KB 截断上限，塞大工具定义无意义）。
pub fn chat_format_debug_json(req: &ChatFormat) -> String {
    let messages: Vec<serde_json::Value> = req
        .messages
        .iter()
        .map(|m| {
            serde_json::json!({
                "role": format!("{:?}", m.role).to_lowercase(),
                "content": m.content_str(),
            })
        })
        .collect();
    let mut obj = serde_json::json!({
        "model": req.model,
        "messages": messages,
        "stream": req.stream,
    });
    if let Some(t) = req.temperature {
        obj["temperature"] = serde_json::json!(t);
    }
    if let Some(t) = req.top_p {
        obj["top_p"] = serde_json::json!(t);
    }
    if let Some(t) = req.max_tokens {
        obj["max_tokens"] = serde_json::json!(t);
    }
    obj.to_string()
}

/// 聊天完成原因
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FinishReason {
    Stop,
    Length,
    ContentFilter,
    ToolCalls,
}

/// `finish_reason` 是否属于「输出预算用尽」一族（大小写不敏感）。
///
/// 别名表与 Agent2API `continuation::LENGTH_FINISH_ALIASES` 逐字对应
/// （8 个上游写法）：少认一个 = 那一族的截断整族漏掉，续写判据看不见它。
/// 各桥的 `map_finish` 都先过这里，命中即 `FinishReason::Length`。
pub fn is_length_finish(raw: &str) -> bool {
    const LENGTH_FINISH_ALIASES: &[&str] = &[
        "length",
        "max_tokens",
        "max_output_tokens",
        "max_token",
        "token_limit",
        "model_context_window_exceeded",
        "context_window_exceeded",
        "context_length_exceeded",
    ];
    let trimmed = raw.trim();
    LENGTH_FINISH_ALIASES
        .iter()
        .any(|alias| alias.eq_ignore_ascii_case(trimmed))
}

/// reasoning 模型留下**可见正文**所需的最低 `max_tokens` 预算（token）。
///
/// ── 为什么需要这条线 ────────────────────────────────────────
/// OpenAI 兼容协议里 `max_tokens` 是**整轮输出上限**，思考
/// （`reasoning_content`）与正文共用同一份预算 —— 各家实现不一致，但
/// reasoning 模型普遍把思考计入。实测（`glm-5.3` / codearts 上游，
/// 2026-11-26，同一句 prompt 连打两轮取一致值）：
///
/// | `max_tokens` | 可见正文 | 结论 |
/// |---|---|---|
/// | 32 / 48 / 96 / 128 | `****` / `**` | 全是 markdown 碎片 |
/// | 256 / 384 / 512 / 768 | `##TCP####` / `####` / `#****` | **仍然是碎片** |
/// | 1024 / 1536 / 2048 | 441 / 463 / 正常整段 | 首个可读正文出现在 1024 |
///
/// 阈值因此取 1024 而不是「看起来差不多」的 256：256~768 这几档实测一个
/// 可读字符都没有，只有 markdown 标记在漏出来。
///
/// 所以「预算低于这条线」不是「答案被截断」，而是**模型根本没机会说话**：
/// 自动续写在这种预算下每一轮都只能再拿一个碎片，把 N 轮的 `**` 拼成
/// `****`（v1.0.105 线上用户看到的四星号就是这个拼接产物，不是脱敏占位符），
/// 同时把 `completion_tokens` 花成 N × max_tokens（32 → 128、384 → 768、
/// 768 → 1536 —— 实测 `completion` 恒为请求值的 2~4 倍）。
pub const MIN_VISIBLE_OUTPUT_TOKENS: u32 = 1024;

/// 客户端给的 `max_tokens` 是否够 reasoning 模型留下可见正文。
///
/// 未指定（`None`）= 交给上游默认值，按「够」处理；只有**显式**设了过小值
/// 才判不够 —— 判据要能区分「用户没设」与「用户设了 32」。
pub fn output_budget_allows_visible_text(max_tokens: Option<u32>) -> bool {
    match max_tokens {
        Some(n) => n >= MIN_VISIBLE_OUTPUT_TOKENS,
        None => true,
    }
}

/// 可见正文是否只剩 markdown / 标点碎片（一个字母、数字、CJK 都没有）。
///
/// 判据用 `char::is_alphanumeric`（CJK 属于 Alphabetic，因此中文正文不会被
/// 误判成碎片）。命中它的正文是**预算被思考吃穿后的残渣**，不是答案：
/// `****`、`**`、`---`、`| |` 都在这一类。空串不算碎片（那是「本来就没
/// 内容」，归空答复兜底链，两者语义不同，不能合并）。
pub fn is_markup_debris(text: &str) -> bool {
    let trimmed = text.trim();
    !trimmed.is_empty() && !trimmed.chars().any(char::is_alphanumeric)
}

/// 聊天响应
#[derive(Debug, Clone)]
pub struct ChatResponse {
    pub id: String,
    pub model: String,
    pub message: ChatMessage,
    pub finish_reason: FinishReason,
    pub usage: UsageStats,
}

/// 用量统计
#[derive(Debug, Clone, Copy, Default)]
pub struct UsageStats {
    pub prompt_tokens: u64,
    pub completion_tokens: u64,
    pub total_tokens: u64,
    /// OpenAI 形状：已包含在 prompt_tokens 内的缓存命中子集
    /// （`prompt_tokens_details.cached_tokens`）。
    pub cached_prompt_tokens: u64,
    /// Anthropic 形状：在 prompt_tokens 之上的缓存创建计数
    /// （`cache_creation_input_tokens`）。
    pub cache_creation_tokens: u64,
    /// Anthropic 形状：在 prompt_tokens 之上的缓存读取计数
    /// （`cache_read_input_tokens`）。
    pub cache_read_tokens: u64,
}

impl UsageStats {
    pub fn new(prompt: u64, completion: u64) -> Self {
        Self {
            prompt_tokens: prompt,
            completion_tokens: completion,
            total_tokens: prompt + completion,
            cached_prompt_tokens: 0,
            cache_creation_tokens: 0,
            cache_read_tokens: 0,
        }
    }

    /// 计费口径的 `(prompt_tokens, 缓存折扣 token 数)`。
    ///
    /// 两种线路形状对「缓存」的表达完全不同，计费前必须归一：
    ///
    /// | 线路 | prompt_tokens 含义 | 缓存字段含义 |
    /// |---|---|---|
    /// | OpenAI | **已含**缓存命中量 | `cached_prompt_tokens` 是 prompt 的**子集** |
    /// | Anthropic | **不含**缓存量（只是 `input_tokens`） | `cache_read`/`cache_creation` 是 prompt **之外的追加量** |
    ///
    /// 所以：
    /// - 计费用的 prompt 总量 = `prompt_tokens` + Anthropic 的两项追加量；
    /// - 其中按缓存价计的部分 = 缓存**读**量（`cache_read` 或 OpenAI 的子集值）。
    ///
    /// `cache_creation`（写入缓存）**不计入折扣**：它通常比普通输入更贵，
    /// 当作折扣会少收。它被并入 prompt 总量、按正价计 —— 宁可略高估，
    /// 也不要把写入当读取来打折。
    pub fn billing_tokens(&self) -> (u64, u64) {
        let anthropic_extra = self
            .cache_creation_tokens
            .saturating_add(self.cache_read_tokens);
        if anthropic_extra > 0 {
            // Anthropic 形状：缓存量在 prompt 之外
            let prompt = self.prompt_tokens.saturating_add(anthropic_extra);
            return (prompt, self.cache_read_tokens);
        }
        // OpenAI 形状（或没有缓存）：cached 已是 prompt 的子集
        (self.prompt_tokens, self.cached_prompt_tokens)
    }
}

/// 流式聊天块
#[derive(Debug, Clone)]
pub struct ChatChunk {
    pub id: String,
    pub model: String,
    pub delta: ChatDelta,
    pub finish_reason: Option<FinishReason>,
    /// 流式 usage 帧（OpenAI `stream_options.include_usage` 终帧 /
    /// Anthropic `message_delta.usage`）。`None` 表示该 chunk 不携带 usage。
    pub usage: Option<UsageStats>,
}

impl ChatChunk {
    pub(crate) fn starts_response(&self) -> bool {
        self.delta.content.as_ref().is_some_and(|t| !t.is_empty())
            || self.delta.reasoning.as_ref().is_some_and(|t| !t.is_empty())
            || self
                .delta
                .tool_calls
                .as_ref()
                .is_some_and(|calls| !calls.is_empty())
            || self.finish_reason.is_some()
    }
}

/// 聊天增量
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ChatDelta {
    pub content: Option<String>,
    /// 流式工具调用增量（OpenAI delta.tool_calls）
    pub tool_calls: Option<Vec<ToolCallDelta>>,
    /// 流式推理内容增量（OpenAI delta.reasoning_content，Anthropic thinking）
    pub reasoning: Option<String>,
}

/// 流式聊天块流
pub type ChatChunkStream = BoxStream<'static, Result<ChatChunk, BridgeError>>;

/// 嵌入请求
#[derive(Debug, Clone)]
pub struct EmbeddingRequest {
    pub model: String,
    pub input: Vec<String>,
}

/// 嵌入响应
#[derive(Debug, Clone)]
pub struct EmbeddingResponse {
    pub data: Vec<EmbeddingObject>,
    pub usage: EmbeddingUsage,
}

/// 嵌入对象
#[derive(Debug, Clone)]
pub struct EmbeddingObject {
    pub index: usize,
    pub embedding: Vec<f64>,
}

/// 嵌入用量
#[derive(Debug, Clone, Default)]
pub struct EmbeddingUsage {
    pub prompt_tokens: u64,
    pub total_tokens: u64,
}

/// 重排序请求（`/v1/rerank`）。
///
/// 语义参照 Cohere/Jina/OpenAI 兼容上游的 rerank 端点：
/// 对 `documents` 按 `query` 的相关性打分并按分数降序返回。
#[derive(Debug, Clone)]
pub struct RerankRequest {
    pub model: String,
    pub query: String,
    pub documents: Vec<RerankDocument>,
    /// 只返回前 N 条（None = 全量返回）
    pub top_n: Option<usize>,
}

/// 重排序文档
#[derive(Debug, Clone)]
pub struct RerankDocument {
    pub content: String,
}

/// 重排序响应
#[derive(Debug, Clone)]
pub struct RerankResponse {
    pub results: Vec<RerankResult>,
    pub usage: EmbeddingUsage,
}

/// 重排序结果项（index 指向请求 documents 的下标）
#[derive(Debug, Clone)]
pub struct RerankResult {
    pub index: usize,
    pub relevance_score: f64,
}

/// Responses API（`/v1/responses`）透传结果。
///
/// 透传方案（参考 aisix 的 responses_to_target）：AIGX 不做协议转换
/// （不经过 ChatFormat），请求 body 原样转发给上游的同名端点，响应也
/// 原样转回客户端——非流式为上游 JSON body，流式为上游 SSE 原始字节流。
/// 计费所需的 usage 由调用方从响应中旁路提取（Responses 格式的
/// `input_tokens` / `output_tokens`，非 chat 的 prompt/completion 命名）。
pub enum ResponsesPassthrough {
    /// 非流式：上游完整 JSON body（原样转回客户端）
    Json(Value),
    /// 流式：上游 SSE 原始字节流（原样透传给客户端，保留 wire 格式）
    Stream(BoxStream<'static, Result<bytes::Bytes, BridgeError>>),
}

/// 桥接上下文，参考 aisix BridgeContext 设计
#[derive(Debug, Clone)]
#[allow(dead_code)] // 预留/线表符号（见 main.rs 债务清单）
pub struct BridgeContext {
    pub request_id: String,
    pub model: String,
    pub account_id: Option<String>,
    pub api_token: Option<String>,
    pub deadline: Option<Duration>,
    /// 客户端入站头（**已小写化**的头名 → 值）。
    ///
    /// 数据面在构造上下文时填入；插件桥把它们原样转发给插件（上游
    /// `forward_conversation` 的 `headers` 字段），并从中取 `x-session-id`
    /// 作为会话 id。未填 = 无客户端头（`headers` 发空对象，与旧行为一致）。
    pub client_headers: Option<Arc<std::collections::BTreeMap<String, String>>>,
    /// 请求发出时刻（Unix 毫秒），创建时填入。用于计算首字节延迟。
    pub request_start_ms: Arc<std::sync::Mutex<Option<u64>>>,
    /// 首字节延迟（TTFB，毫秒）。`traced_response` 收到响应时填入。
    pub first_response_ms: Arc<std::sync::Mutex<Option<u64>>>,
    /// 上游返回的请求 ID（`x-request-id` / `request-id` / `cf-ray` 等）。
    /// `traced_response` 每次收到响应时覆盖为**最后一次**尝试的值，
    /// 请求日志落盘后可与上游对账（D3，A2A v3.6.6 usage.rs 同口径）。
    pub upstream_request_id: Arc<std::sync::Mutex<Option<String>>>,
}

impl BridgeContext {
    pub fn new(request_id: impl Into<String>, model: impl Into<String>) -> Self {
        let now_ms = chrono::Utc::now().timestamp_millis() as u64;
        Self {
            request_id: request_id.into(),
            model: model.into(),
            account_id: None,
            api_token: None,
            deadline: None,
            client_headers: None,
            request_start_ms: Arc::new(std::sync::Mutex::new(Some(now_ms))),
            first_response_ms: Arc::new(std::sync::Mutex::new(None)),
            upstream_request_id: Arc::new(std::sync::Mutex::new(None)),
        }
    }

    /// 取最后一次上游响应携带的请求 ID（无则 `None`）。
    pub fn upstream_request_id(&self) -> Option<String> {
        self.upstream_request_id
            .lock()
            .ok()
            .and_then(|guard| guard.clone())
    }

    /// 挂上客户端入站头（插件桥转发时原样带给插件）。
    ///
    /// 头名统一小写化（与 HTTP/2 / 上游协议一致）：插件按小写键查，
    /// 网关按小写键给——两边各写一套大小写规则会表现为「插件收不到某个头」
    /// 且没有任何报错。
    ///
    /// 数据面接线（`api/openai/*` 在构造 [`BridgeContext`] 时把入站
    /// `HeaderMap` 转换后挂上）在下一批处理——本批只把字段/转发路径打通，
    /// 插件侧已能接收 `headers` 与 `session`。
    #[allow(dead_code)] // 结构先就位；数据面接线见上方说明
    pub fn with_client_headers<I, K, V>(mut self, headers: I) -> Self
    where
        I: IntoIterator<Item = (K, V)>,
        K: AsRef<str>,
        V: AsRef<str>,
    {
        let map: std::collections::BTreeMap<String, String> = headers
            .into_iter()
            .filter_map(|(name, value)| {
                let name = name.as_ref().trim();
                if name.is_empty() {
                    return None;
                }
                Some((name.to_ascii_lowercase(), value.as_ref().to_string()))
            })
            .collect();
        self.client_headers = Some(Arc::new(map));
        self
    }
}

/// 上游请求 ID 头候选（按优先级取第一个非空值）。
///
/// 覆盖常见上游：OpenAI 系 `x-request-id`/`x-llm-request-id`、
/// Anthropic `request-id`、Google `x-goog-request-id`、
/// AWS `x-amzn-requestid`、Cloudflare `cf-ray`。
const UPSTREAM_REQUEST_ID_HEADERS: &[&str] = &[
    "x-request-id",
    "request-id",
    "x-llm-request-id",
    "openai-request-id",
    "x-goog-request-id",
    "x-amzn-requestid",
    "cf-ray",
];

/// 从上游响应头提取请求 ID（去控制字符、截断 160 字符）。
pub fn upstream_request_id_from_headers(headers: &reqwest::header::HeaderMap) -> Option<String> {
    for name in UPSTREAM_REQUEST_ID_HEADERS {
        let Some(value) = headers.get(*name) else {
            continue;
        };
        let Ok(text) = value.to_str() else {
            continue;
        };
        let cleaned: String = text
            .trim()
            .chars()
            .filter(|c| !c.is_control())
            .take(160)
            .collect();
        if !cleaned.is_empty() {
            return Some(cleaned);
        }
    }
    None
}

/// 上游主体错误信息的结构化视图，参考 aisix UpstreamErrorView 设计
#[derive(Debug, Clone, Default)]
pub struct UpstreamErrorView {
    pub kind: Option<String>,
    pub message: Option<String>,
    pub code: Option<String>,
    pub param: Option<String>,
}

/// 上游 SSE 流内 `{"error":…}` 帧 → 结构化 bridge 错误（P1-1）。
///
/// 上游在 HTTP 200 之后中途失败时，new-api/one-api 系聚合中转的典型行为是
/// 在流里发一帧 `data: {"error":{"message":…}}` 再关连接。该帧**必须**变成
/// `Err`：解析成空 chunk（OpenAI 兼容桥旧行为）或被直接丢弃（CF 桥旧行为）
/// 都会让下游按「正常收尾」发 `[DONE]`、记 200 状态并照常扣费。
///
/// 状态固定 502：HTTP 状态位已经发出去了，这里只影响日志/指标/错误分桶；
/// 与同仓 anthropic/zai/gemini 的流内 error 分支同语义。
pub(crate) fn stream_error_from_value(err: &serde_json::Value, wire: UpstreamWire) -> BridgeError {
    let message = err
        .get("message")
        .and_then(|m| m.as_str())
        .map(str::to_string)
        .unwrap_or_else(|| {
            let raw = err.to_string();
            let mut truncated: String = raw.chars().take(500).collect();
            if raw.chars().count() > 500 {
                truncated.push('…');
            }
            truncated
        });
    BridgeError::UpstreamStatus {
        status: 502,
        message: message.clone(),
        parsed: Some(Box::new(UpstreamErrorView {
            kind: err.get("type").and_then(|t| t.as_str()).map(str::to_string),
            message: Some(message),
            code: match err.get("code") {
                Some(serde_json::Value::String(s)) => Some(s.clone()),
                Some(serde_json::Value::Number(n)) => Some(n.to_string()),
                _ => None,
            },
            param: err
                .get("param")
                .and_then(|p| p.as_str())
                .map(str::to_string),
        })),
        wire,
        retry_after: None,
    }
}

/// 上游响应使用的传输协议格式，参考 aisix UpstreamWire 设计
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[allow(dead_code)] // 预留/线表符号（见 main.rs 债务清单）
pub enum UpstreamWire {
    /// OpenAI 兼容协议：`{error:{message,type,code,param}}`
    OpenAI,
    /// Anthropic 协议：`{type:"error",error:{type,message}}`
    Anthropic,
    /// Azure OpenAI：OpenAI-like 但 content policy 有 inner_error 特例
    AzureOpenAI,
    /// AWS Bedrock 结构化错误，`kind` 携带 AWS 异常码（如 `ThrottlingException`）
    Bedrock,
    /// Vertex AI：`{error:{code:int,message,status}}`，`status` 为 gRPC 规范码字符串
    Vertex,
    /// 未知 / 不适用（测试，合成错误）
    Unknown,
}

/// 桥接错误，参考 aisix BridgeError 设计
#[derive(Debug, thiserror::Error)]
#[allow(dead_code)] // 预留/线表符号（见 main.rs 债务清单）
pub enum BridgeError {
    #[error("upstream request timed out after {elapsed_ms}ms: {cause}")]
    Timeout { elapsed_ms: u64, cause: String },

    #[error("upstream returned HTTP {status}: {message}")]
    UpstreamStatus {
        status: u16,
        message: String,
        parsed: Option<Box<UpstreamErrorView>>,
        wire: UpstreamWire,
        retry_after: Option<Duration>,
    },

    #[error("upstream returned an unparseable body: {0}")]
    UpstreamDecode(String),

    #[error("bridge is misconfigured: {0}")]
    Config(String),

    #[error("invalid upstream configuration: {0}")]
    InvalidUpstreamConfig(String),

    #[error("invalid upstream credentials: {0}")]
    InvalidUpstreamCredentials(String),

    #[error("transport error: {0}")]
    Transport(String),

    /// The HTTP client could not establish a connection; no request was sent.
    #[error("transport error: {0}")]
    ConnectBeforeSend(String),

    #[error("upstream cancelled the response mid-stream")]
    StreamAborted,

    #[error("authentication error: {0}")]
    AuthError(String),

    #[error("rate limited")]
    RateLimited,

    #[error("model not found: {0}")]
    ModelNotFound(String),

    #[error("all accounts failed: {0}")]
    AllAccountsFailed(String),

    /// 账号池里的可用账号**全忙**（各自的 `max_concurrency` 都占满）。
    ///
    /// 与 [`Self::AllAccountsFailed`] 是两件事：这一档**没有向上游发出过任何
    /// 请求**（选号阶段就没占到槽位），因此重试是安全的，客户端应当「稍后再来」
    /// 而不是把这条请求当作已失败处理（换渠道重发也不会重复计费）。
    ///
    /// 对齐 Agent2API v3.5.1 `core/upstream/account_admission.rs::busy()`：
    /// HTTP 503 + 错误码 `account_busy` + `Retry-After: 1`。上线前的旧口径把
    /// 「全忙」混进 `all_accounts_failed`，客户端只能看到一个不可重试的耗尽错误。
    #[error("all accounts busy: {0}")]
    AccountBusy(String),

    /// **该桥不支持这个端点**（trait 默认实现）。
    ///
    /// P2-10：与 [`Self::Config`]（本地构造失败，重试同样失败）分开：
    /// 多协议渠道并存时，首个候选可能是不支持 `/v1/embeddings` 等端点的桥，
    /// 但后面的候选能服务。此变体按「可重试」处理——failover 跳过该候选，
    /// 而不是直接 500 返回客户端；同时**不计渠道失败**（跳过不是渠道不健康，
    /// 与 `Config` 同档归 `ClientError`）。
    #[error("provider does not support this endpoint: {0}")]
    Unsupported(String),
}

impl BridgeError {
    /// Convenience constructor for synthesised upstream errors (tests,
    /// cooldown fixtures) where no real upstream envelope is involved.
    /// Sets `UpstreamWire::Unknown` and `parsed: None`.
    pub fn upstream_status(status: u16, message: impl Into<String>) -> Self {
        Self::UpstreamStatus {
            status,
            message: message.into(),
            parsed: None,
            wire: UpstreamWire::Unknown,
            retry_after: None,
        }
    }

    /// Convenience constructor for synthesised upstream errors that
    /// carry a parsed `Retry-After` hint.
    #[allow(dead_code)] // 仅单测使用：生产构造点直接写 `UpstreamStatus` 字面量
    pub fn upstream_status_with_retry_after(
        status: u16,
        message: impl Into<String>,
        retry_after: Option<Duration>,
    ) -> Self {
        Self::UpstreamStatus {
            status,
            message: message.into(),
            parsed: None,
            wire: UpstreamWire::Unknown,
            retry_after,
        }
    }

    /// 稳定的 HTTP 状态映射
    pub fn http_status(&self) -> u16 {
        match self {
            BridgeError::Timeout { .. } => 504,
            BridgeError::UpstreamStatus { status, .. } => {
                if (400..500).contains(status) {
                    *status
                } else if *status == 503 {
                    // 服务不可用（含插件忙 `plugin_busy` / 资源超限服务码）：
                    // 原样保留 503（可附 Retry-After），而非像其它上游 5xx
                    // 那样折成 502——「稍后重试」语义对客户端才有意义。
                    503
                } else {
                    502
                }
            }
            BridgeError::UpstreamDecode(_) => 502,
            BridgeError::Config(_) => 500,
            BridgeError::InvalidUpstreamConfig(_) => 400,
            BridgeError::InvalidUpstreamCredentials(_) => 401,
            BridgeError::Transport(_) | BridgeError::ConnectBeforeSend(_) => 502,
            BridgeError::StreamAborted => 502,
            BridgeError::AuthError(_) => 401,
            BridgeError::RateLimited => 429,
            BridgeError::ModelNotFound(_) => 404,
            // 全忙 = 可重试：与 `all_accounts_failed` 同为 503，但错误码区分
            // （见变体文档），客户端据此知道「过一会再来」而不是「这条请求死了」。
            BridgeError::AllAccountsFailed(_) | BridgeError::AccountBusy(_) => 503,
            // P2-10：桥不支持该端点是「候选不适用」，最终浮出时与本地配置
            // 错误同档（500），但 failover 会先跳过该候选（见 is_retryable）。
            BridgeError::Unsupported(_) => 500,
        }
    }

    /// 稳定错误类型标识
    pub fn error_type(&self) -> &'static str {
        match self {
            BridgeError::Timeout { .. } => "timeout",
            BridgeError::UpstreamStatus { .. } => "upstream_error",
            BridgeError::UpstreamDecode(_) => "upstream_decode_error",
            BridgeError::Config(_) => "config_error",
            BridgeError::InvalidUpstreamConfig(_) => "invalid_request_error",
            BridgeError::InvalidUpstreamCredentials(_) => "authentication_error",
            BridgeError::Transport(_) | BridgeError::ConnectBeforeSend(_) => "transport_error",
            BridgeError::StreamAborted => "stream_aborted",
            BridgeError::AuthError(_) => "authentication_error",
            BridgeError::RateLimited => "rate_limit_error",
            BridgeError::ModelNotFound(_) => "model_not_found",
            BridgeError::AllAccountsFailed(_) => "all_accounts_failed",
            BridgeError::AccountBusy(_) => "account_busy",
            BridgeError::Unsupported(_) => "unsupported_endpoint",
        }
    }

    /// 是否属于「该候选不适用」类错误（P2-10）。
    ///
    /// 这类错误**没有向上游发出过请求**，也不代表渠道不健康：failover 应
    /// 跳过该候选继续尝试，但不得给它记冷却/断路器失败（否则一次
    /// `/v1/embeddings` 就能把一条只会聊天的渠道从聊天轮换里冷却 60s）。
    pub fn is_applicability_error(&self) -> bool {
        matches!(self, BridgeError::Unsupported(_))
    }
}

/// 解析 `Retry-After` 响应头为 Duration（RFC 9110 §10.2.3）。
///
/// 支持两种形式：
/// - delta-seconds：`120`
/// - HTTP-date：RFC 1123（IMF-fixdate）、RFC 850（obsolete）、asctime（obsolete）
///
/// HTTP-date 解析为「自当前时刻到该时刻的秒数」；时刻已过（客户端可立即
/// 重试）按 0 处理。头缺失/畸形返回 `None`，由下游用默认冷却值兜底。
pub fn parse_retry_after(headers: &http::HeaderMap) -> Option<Duration> {
    let raw = headers.get(http::header::RETRY_AFTER)?.to_str().ok()?;
    parse_retry_after_str(raw)
}

/// `parse_retry_after` 的字符串版（纯函数，便于单测直接注入头值）。
///
/// 上游给的恢复时间夹到 8 天（[`crate::error_policy::UPSTREAM_RESET_MAX_SECS`]，
/// 与 A2A `UPSTREAM_RESET_MAX_MS` 同口径）：一次离谱的 `Retry-After` 不能把
/// 账号冷却写到几十年后。
fn parse_retry_after_str(raw: &str) -> Option<Duration> {
    let raw = raw.trim();
    if raw.is_empty() {
        return None;
    }
    if let Ok(seconds) = raw.parse::<u64>() {
        return Some(Duration::from_secs(
            seconds.min(crate::error_policy::UPSTREAM_RESET_MAX_SECS),
        ));
    }
    let when = parse_http_date(raw)?;
    let now = chrono::Utc::now();
    let secs = (when - now)
        .num_seconds()
        .max(0)
        .min(crate::error_policy::UPSTREAM_RESET_MAX_SECS as i64) as u64;
    Some(Duration::from_secs(secs))
}

/// 解析 HTTP-date 的三种历史格式（RFC 9110 §5.6.7 / RFC 7231 §7.1.1.1）：
///
/// - RFC 1123 IMF-fixdate：`Wed, 21 Oct 2015 07:28:00 GMT`
/// - RFC 850（obsolete）：`Sunday, 02-Oct-97 20:00:00 GMT`
/// - asctime（obsolete）：`Sun Oct  2 07:28:00 1997`
///
/// 首选 chrono 的 RFC 2822 解析器（其句法即 IMF-fixdate）；obsolete 形态
/// （长星期名/横杠日期/无逗号/年份在尾）chrono 不认，退回手工解析。
/// obsolete 形态不校验星期名与日期的对应关系（宽松解析：Retry-After 是
/// 「再等多久」的指令，误判方向取宽松——宁可少等也不多等）。
fn parse_http_date(s: &str) -> Option<chrono::DateTime<chrono::Utc>> {
    if let Ok(dt) = chrono::DateTime::parse_from_rfc2822(s) {
        return Some(dt.with_timezone(&chrono::Utc));
    }
    let mut rest = s.trim();
    // obsolete 形态的时区标注：RFC 850 以 GMT 结尾；asctime 无时区
    if rest.ends_with("GMT") {
        rest = rest[..rest.len() - 3].trim_end();
    }
    // RFC 850：`Sunday, 02-Oct-97 20:00:00`
    if let Some((_, tail)) = rest.split_once(',') {
        let tail = tail.trim();
        let (date, time) = tail.split_once(' ')?;
        let mut parts = date.split('-');
        let day: u32 = parts.next()?.parse().ok()?;
        let month = month_from_short(parts.next()?)?;
        let year = expand_two_digit_year(parts.next()?)?;
        if parts.next().is_some() {
            return None;
        }
        let (h, m, sec) = parse_hms(time)?;
        return naive_utc(year, month, day, h, m, sec);
    }
    // asctime：`Sun Oct  2 07:28:00 1997`（split_whitespace 吞掉日字段的双空格）
    let fields: Vec<&str> = rest.split_whitespace().collect();
    if fields.len() != 5 {
        return None;
    }
    let month = month_from_short(fields[1])?;
    let day: u32 = fields[2].parse().ok()?;
    let (h, m, sec) = parse_hms(fields[3])?;
    let year: i32 = fields[4].parse().ok()?;
    naive_utc(year, month, day, h, m, sec)
}

/// 英文月份短名 → 数字（1..=12）。
fn month_from_short(name: &str) -> Option<u32> {
    match name {
        "Jan" => Some(1),
        "Feb" => Some(2),
        "Mar" => Some(3),
        "Apr" => Some(4),
        "May" => Some(5),
        "Jun" => Some(6),
        "Jul" => Some(7),
        "Aug" => Some(8),
        "Sep" => Some(9),
        "Oct" => Some(10),
        "Nov" => Some(11),
        "Dec" => Some(12),
        _ => None,
    }
}

/// 年份映射：1-2 位年份按 chrono RFC 2822 的 obsolete 年份规则
/// （<50 → 2000+年，>=50 → 1900+年）——与 `DateTime::parse_from_rfc2822`
/// 的口径一致，保证同一输入走两条路径映射出同一年份；>=100 原样使用。
fn expand_two_digit_year(s: &str) -> Option<i32> {
    let y: u32 = s.parse().ok()?;
    if y < 100 {
        Some(if y < 50 {
            y as i32 + 2000
        } else {
            y as i32 + 1900
        })
    } else {
        Some(y as i32)
    }
}

/// "HH:MM:SS" → (时, 分, 秒)。
fn parse_hms(s: &str) -> Option<(u32, u32, u32)> {
    let parts: Vec<&str> = s.split(':').collect();
    if parts.len() != 3 {
        return None;
    }
    let h: u32 = parts[0].parse().ok()?;
    let m: u32 = parts[1].parse().ok()?;
    let sec: u32 = parts[2].parse().ok()?;
    Some((h, m, sec))
}

/// 组装 UTC 时刻；日期/时间字段越界（如 2 月 30 日、25 时）返回 None。
fn naive_utc(
    year: i32,
    month: u32,
    day: u32,
    h: u32,
    m: u32,
    sec: u32,
) -> Option<chrono::DateTime<chrono::Utc>> {
    let naive = chrono::NaiveDate::from_ymd_opt(year, month, day)?.and_hms_opt(h, m, sec)?;
    Some(naive.and_utc())
}

/// 空密钥不发送鉴权头（免鉴权上游 / 网关侧 IP 白名单场景）。
///
/// 各 bridge（openai/gemini/zai/anthropic）共用的条件式鉴权辅助：
/// 避免发出畸形的 `Authorization: Bearer `（部分上游直接 401）。
pub fn apply_conditional_bearer(
    req: reqwest::RequestBuilder,
    api_key: &str,
) -> reqwest::RequestBuilder {
    if api_key.is_empty() {
        req
    } else {
        req.bearer_auth(api_key)
    }
}

/// 限制读取响应体，至多 `limit` 字节
pub async fn read_body_capped(resp: reqwest::Response, limit: usize) -> bytes::Bytes {
    use futures::StreamExt;
    let mut buf = bytes::BytesMut::with_capacity(limit.min(16 * 1024));
    let mut stream = resp.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let Ok(chunk) = chunk else { break };
        if buf.len() >= limit {
            continue;
        }
        let remaining = limit - buf.len();
        let take = chunk.len().min(remaining);
        buf.extend_from_slice(&chunk[..take]);
    }
    buf.freeze()
}

/// 从上游错误响应中捕获并解析错误体，返回 BridgeError::UpstreamStatus
///
/// 参考 aisix 的 `capture_upstream_error_http` 设计。
/// `ctx` 用于在错误路径抓取响应体（调试模式），不影响错误解析。
pub async fn capture_upstream_error_http(
    ctx: &BridgeContext,
    status: http::StatusCode,
    resp: reqwest::Response,
    wire: UpstreamWire,
    parse: impl FnOnce(&[u8]) -> Option<UpstreamErrorView>,
) -> BridgeError {
    let retry_after = parse_retry_after(resp.headers());
    let body = read_body_capped(resp, 64 * 1024).await;
    // 调试模式：抓取错误响应体（best-effort，不影响错误解析）
    crate::debug_traffic::traced_response_body(&String::from_utf8_lossy(&body), ctx);
    let parsed = parse(&body).map(|mut v| {
        v.message = v.message.map(|m| truncate_lossy(&m, 1024));
        v.kind = v.kind.map(|k| truncate_lossy(&k, 1024));
        v.code = v.code.map(|c| truncate_lossy(&c, 1024));
        v.param = v.param.map(|p| truncate_lossy(&p, 1024));
        v
    });
    let message = parsed
        .as_ref()
        .and_then(|v| v.message.clone())
        .unwrap_or_else(|| String::from_utf8_lossy(&body).into_owned());
    BridgeError::UpstreamStatus {
        status: status.as_u16(),
        message: truncate_lossy(&message, 1024),
        parsed: parsed.map(Box::new),
        wire,
        retry_after,
    }
}

/// 截断字符串至最多 `max` 字节，仅切在 UTF-8 边界上
fn truncate_lossy(s: &str, max: usize) -> String {
    if s.len() <= max {
        return s.to_string();
    }
    let mut end = max;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…", &s[..end])
}

/// T2：SSE 首事件等待上限（默认 30s，可在设置页「请求超时」调整）。
///
/// 流式请求一旦开始转发，上游挂起就无人能救——上游已返回 200 开始流式
/// 响应，但首个事件迟迟不到时，客户端只能空等共享 client 的总超时。
/// 把"首个事件"的等待上限独立收紧：超时判 `BridgeError::Timeout`
/// （可重试错误），调度循环可照常熔断记账并切换下一渠道。仅约束首事件；
/// 后续事件的间隔由请求级总超时兜底。（参照 rust-tunnel 的
/// FIRST_EVENT_DEADLINE 设计，默认 30s。）
static SSE_FIRST_EVENT_MS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(30_000);

/// 当前首事件等待上限。
pub fn sse_first_event_deadline() -> Duration {
    Duration::from_millis(SSE_FIRST_EVENT_MS.load(std::sync::atomic::Ordering::Relaxed))
}

/// 设置首事件等待上限（启动时与设置保存时调用，实时生效）。
pub fn set_sse_first_event_deadline(deadline: Duration) {
    let ms = deadline.as_millis().clamp(1, 600_000) as u64;
    SSE_FIRST_EVENT_MS.store(ms, std::sync::atomic::Ordering::Relaxed);
}

/// 响应头等待上限。与 SSE 首事件守卫共用 `headers_timeout_secs` 这一个配置项
/// （「响应头等待上限（秒）——同时用作 SSE 首事件守卫」）：流式请求的 `send()`
/// 阶段与「响应头已到、首事件未到」阶段各自受它约束。
pub fn headers_deadline() -> Duration {
    sse_first_event_deadline()
}

/// Gemini/Vertex 专属首事件/响应头等待上限（秒；`0` = 继承全局）。
///
/// 与全局 `headers_timeout_secs` 分开：Google 大 prompt / flash 冷启动接近
/// 60s 时会被全局窗口误杀（审计 P1-4）。只影响 `gemini` / `vertex` 两个
/// provider；非流式 body、流空闲、api_timeout 均不变。
static GEMINI_FIRST_EVENT_MS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// 读取 Gemini/Vertex 首事件上限（`None` = 继承全局）。
pub fn gemini_first_event_deadline() -> Option<Duration> {
    let ms = GEMINI_FIRST_EVENT_MS.load(std::sync::atomic::Ordering::Relaxed);
    (ms > 0).then(|| Duration::from_millis(ms))
}

/// 由 main 启动与设置保存写入快照（秒；0 = 继承全局；上限 600s）。
pub fn set_gemini_first_event_deadline(deadline: Duration) {
    let ms = deadline.as_millis().clamp(0, 600_000) as u64;
    GEMINI_FIRST_EVENT_MS.store(ms, std::sync::atomic::Ordering::Relaxed);
}

/// 纯判据：按 provider 选择首事件/响应头等待上限。
///
/// `provider_override == Duration::ZERO` = 继承全局；否则 provider 专属值。
/// 抽成纯函数便于表驱动单测（生产包装见 [`first_event_deadline_for`]）。
pub(crate) fn resolve_first_event_deadline(
    provider: &str,
    global: Duration,
    provider_override: Duration,
) -> Duration {
    let is_google = matches!(
        provider.trim().to_ascii_lowercase().as_str(),
        "gemini" | "vertex"
    );
    if is_google && provider_override > Duration::ZERO {
        provider_override
    } else {
        global
    }
}

/// 当前 provider 生效的首事件/响应头等待上限。
pub fn first_event_deadline_for(provider: &str) -> Duration {
    resolve_first_event_deadline(
        provider,
        headers_deadline(),
        gemini_first_event_deadline().unwrap_or(Duration::ZERO),
    )
}

/// 所有 provider 中最大的首事件/响应头等待上限（failover 总预算用）。
///
/// 预算必须按**最大**候选窗口重算，否则调大 Gemini 窗口后「最多尝试 5 个
/// 候选」会在第 N 个之前被固定预算截断（原 `default_total_budget` 的设计
/// 理由，见 `api/failover.rs`）。
pub fn max_first_event_deadline() -> Duration {
    let global = headers_deadline();
    match gemini_first_event_deadline() {
        Some(gemini) => global.max(gemini),
        None => global,
    }
}

/// 流式响应体的空闲上限（默认 30s，配置项 `stream_idle_secs`）。
///
/// **为什么不能交给 reqwest 的 `read_timeout`**：reqwest 的 `read_timeout`
/// 是**单一计时器**，从请求发出开始计时——它既管「等响应头」也管「读 body」。
/// 于是 `stream_idle_secs`（默认 30s）会把「等响应头」也压到 30s，令
/// `headers_timeout_secs`（默认 60s）永远无法生效：上游只要首字节慢于 30s，
/// 请求就在 `send()` 阶段被掐断（表现为 `error sending request for url (...)`，
/// 线上 Gemini 大请求即此形态）。reqwest 也不支持请求级覆盖 read_timeout。
///
/// 因此共享 client 不再设 `read_timeout`：响应头等待由 [`headers_deadline`]
/// 显式约束，响应体空闲由本函数在流消费层逐 chunk 约束（见
/// [`idle_timeout_stream`]），两个配置项各归其位。
static STREAM_IDLE_MS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(30_000);

/// 当前流空闲上限。
pub fn stream_idle_deadline() -> Duration {
    Duration::from_millis(STREAM_IDLE_MS.load(std::sync::atomic::Ordering::Relaxed))
}

/// 设置流空闲上限（启动时与设置保存时调用，实时生效）。
pub fn set_stream_idle_deadline(deadline: Duration) {
    let ms = deadline.as_millis().clamp(1, 600_000) as u64;
    STREAM_IDLE_MS.store(ms, std::sync::atomic::Ordering::Relaxed);
}

/// 流式请求的总超时（从发起建连到响应体读完）。
///
/// **为什么不能沿用共享 client 的 `api_timeout`**：reqwest 的
/// `ClientBuilder::timeout` 语义是「从建连开始、到响应体读完为止」的
/// **累计**上限，不是空闲上限。共享 client 设的是 300s，长对话 / 长思考
/// 模型很容易超过——超时后 reqwest 直接掐断 body 流，表现为转发到一半突然
/// 断开，客户端只看到 `error decoding response body` 或被截断的流。
///
/// 流式请求给一个远大于任何合理对话的总上限（24h），把实际掐断交给
/// [`headers_deadline`]（响应头）、[`stream_idle_deadline`]（body 空闲）
/// 与首事件守卫。共享 client 不设 `read_timeout`，原因见
/// [`stream_idle_deadline`] 的文档。
///
/// 24 小时：足以覆盖最长的 agent 任务；超过仍会断开，避免连接泄漏。
pub fn stream_request_timeout() -> Duration {
    Duration::from_secs(24 * 3600)
}

/// 发起流式请求：`send()` 阶段受 [`headers_deadline`] 约束。
///
/// 上游迟迟不返回响应头时判 `BridgeError::Timeout`（可重试错误），让调度
/// 循环照常熔断记账并切换候选，而不是把连接挂到 24h 总超时。
pub async fn send_stream_request(
    req: reqwest::RequestBuilder,
) -> Result<reqwest::Response, BridgeError> {
    send_stream_request_with(req, headers_deadline()).await
}

/// [`send_stream_request`] 的显式窗口变体（provider 级 deadline 用）。
pub async fn send_stream_request_with(
    req: reqwest::RequestBuilder,
    deadline: Duration,
) -> Result<reqwest::Response, BridgeError> {
    match tokio::time::timeout(deadline, req.send()).await {
        Ok(Ok(resp)) => Ok(resp),
        Ok(Err(e)) => Err(transport_error(&e)),
        Err(_) => Err(BridgeError::Timeout {
            elapsed_ms: deadline.as_millis() as u64,
            cause: "上游响应头未在等待上限内到达".into(),
        }),
    }
}

/// reqwest 传输错误 → `BridgeError::Transport`，保留完整 source 链。
///
/// `reqwest::Error` 的 `Display` 只有「error sending request for url (...)」，
/// 真正的根因（connection reset / timed out / TLS 失败）在 `source()` 链里。
/// 只记 Display 会让线上日志无法区分连接被重置与上游挂起（v1.0.149 的
/// Gemini 502 排障就卡在这里），因此把 source 链一并拼进消息。
pub fn transport_error(e: &reqwest::Error) -> BridgeError {
    let mut msg = e.to_string();
    let mut source = std::error::Error::source(e);
    while let Some(s) = source {
        let text = s.to_string();
        if !text.is_empty() && !msg.contains(&text) {
            msg.push_str(": ");
            msg.push_str(&text);
        }
        source = s.source();
    }
    if e.is_connect() {
        BridgeError::ConnectBeforeSend(msg)
    } else {
        BridgeError::Transport(msg)
    }
}

/// 给流式响应体加「逐 chunk 空闲超时」：每次等下一个元素超过
/// [`stream_idle_deadline`] 就产出 `BridgeError::Timeout` 并终止该流。
///
/// 放在首事件守卫之后统一施加，覆盖所有经 `first_event_or_timeout` 的模型流
/// （chat / messages / responses，含各 bridge 的协议流），替代共享 client
/// 原先的 `read_timeout`。超时后流终止：上游已停止发送数据，继续等待没有
/// 意义，交由下游按失败收尾。
pub fn idle_timeout_stream<T>(
    stream: BoxStream<'static, Result<T, BridgeError>>,
) -> BoxStream<'static, Result<T, BridgeError>>
where
    T: Send + 'static,
{
    use futures::StreamExt;
    let idle = stream_idle_deadline();
    Box::pin(futures::stream::unfold(
        Some(stream),
        move |state| async move {
            let mut stream = state?;
            match tokio::time::timeout(idle, stream.next()).await {
                Ok(Some(item)) => Some((item, Some(stream))),
                Ok(None) => None,
                Err(_) => Some((
                    Err(BridgeError::Timeout {
                        elapsed_ms: idle.as_millis() as u64,
                        cause: "流式响应空闲超过上限（上游停止发送数据）".into(),
                    }),
                    None,
                )),
            }
        },
    ))
}

/// 非流式请求的响应体总超时（配置项 `body_timeout_secs`，默认 300s）。
///
/// 只用于**非流式**请求：`RequestBuilder::timeout` 是「建连到响应体读完」的
/// 累计上限，对流式请求会掐断长流（流式走 `stream_request_timeout` + 空闲
/// 超时）。非流式请求读完整 body 是必须的，给它一个独立可调的兜底。
pub fn nonstream_request_timeout() -> Duration {
    Duration::from_secs(crate::config::body_timeout_secs().max(1))
}

/// 下游 SSE 保活帧的间隔。
pub const SSE_KEEPALIVE_INTERVAL: Duration = Duration::from_secs(15);

/// 下游 SSE 保活帧的注释文本。
///
/// 用 SSE 注释行（以 `:` 开头）而非 `event: ping`：
/// - OpenAI / Anthropic 的官方流里都**没有** `ping` 事件，硬塞一个 `event: ping`
///   会让严格按事件类型解析的 SDK 收到未知事件；
/// - 注释行按 SSE 规范必须被客户端忽略，但同时会刷新 TCP/CDN/反向代理的
///   空闲计时器 —— 这正是保活要的效果。
///
/// axum 的 `KeepAlive::new()` 默认发的是空注释 `:`，功能等价但日志/抓包时
/// 看不出意图，这里显式写明 `keepalive`，与 Responses 透传路径
/// （`sse::KeepaliveStream` 发的 `: keepalive\n\n`）保持一致。
pub const SSE_KEEPALIVE_TEXT: &str = "keepalive";

/// SSE 首事件守卫：等待流的第一个事件，`sse_first_event_deadline()` 内到达则
/// 原样重组返回；未到则判 `BridgeError::Timeout`（上游挂起）。
///
/// 首 chunk 本身是 Err（上游 200 后立刻断流）时原样返回该错误，让调用方
/// 按失败处理（熔断记账 + failover）——此时尚未开始转发，仍可换渠道救回。
/// 上游直接正常关闭（空流）时原样返回空流；端点层（chat 的 EOF 守卫）会把
/// 「从未产出有效信号」判为失败（发 error 事件、不发 `[DONE]`），不会记成
/// 成功。
///
/// 首事件之后，返回的流会套上 [`idle_timeout_stream`]：相邻两个事件之间
/// 的静默超过 `stream_idle_secs` 即判超时并终止，防止上游半途挂起后连接
/// 一直占到 24h 总超时。
#[cfg(test)]
pub async fn first_event_or_timeout<T>(
    stream: BoxStream<'static, Result<T, BridgeError>>,
) -> Result<BoxStream<'static, Result<T, BridgeError>>, BridgeError>
where
    T: Send + 'static,
{
    first_event_or_timeout_with(stream, sse_first_event_deadline()).await
}

/// 等待首个上游事件（显式 provider 窗口），并给后续流加空闲超时。
#[cfg(test)]
pub async fn first_event_or_timeout_with<T>(
    stream: BoxStream<'static, Result<T, BridgeError>>,
    deadline: Duration,
) -> Result<BoxStream<'static, Result<T, BridgeError>>, BridgeError>
where
    T: Send + 'static,
{
    use futures::StreamExt;
    match tokio::time::timeout(deadline, stream.into_future()).await {
        // 首事件到达：iter + chain 重组，顺序与原流一致
        // （首元素已解包为 T，iter 的 Item 与 rest 同为 Result<T, BridgeError>）
        Ok((Some(Ok(first)), rest)) => Ok(Box::pin(
            futures::stream::iter([Ok(first)]).chain(idle_timeout_stream(rest)),
        )),
        // 首事件即错误：短路为失败，走熔断 + failover
        Ok((Some(Err(e)), _rest)) => Err(e),
        // 上游 200 后直接正常关闭（空流）：原样返回空流
        Ok((None, rest)) => Ok(idle_timeout_stream(rest)),
        // 首事件未到：判上游挂起
        Err(_) => Err(BridgeError::Timeout {
            elapsed_ms: deadline.as_millis() as u64,
            cause: "首个 SSE 事件未在等待上限内到达，上游疑似挂起".into(),
        }),
    }
}

/// `/v1/images/edits` 的 multipart 表单项。
///
/// 客户端 multipart 由数据面解析成该枚举（文本字段 + 文件字段），
/// Bridge 端再重组为上游 multipart 转发——与 `generate_image` 的
/// JSON 透传形态对齐：解析在 handler、协议转换在 Bridge。
#[derive(Debug, Clone)]
pub enum ImageEditFormPart {
    /// 文本字段（model、prompt、n、size、response_format…）
    Text { name: String, value: String },
    /// 文件字段（image / image[] / mask），body 保持原始字节
    File {
        name: String,
        filename: String,
        content_type: String,
        data: bytes::Bytes,
    },
}

/// 提供商适配器 trait，参考 aisix Bridge trait 设计
///
/// async_trait 宏会为返回 `Pin<Box<dyn Future>>` 的方法生成 `#[must_use]`，
/// 与 Future 自带的 must_use 重复（clippy 1.99 的 `double_must_use`）；
/// 该属性由宏生成无法手改，此处对 trait 显式豁免。
#[allow(clippy::double_must_use)]
#[async_trait]
pub trait Bridge: Send + Sync + 'static {
    fn native_winner_receipt(&self) -> Option<logical_accounts::Receipt> {
        None
    }
    /// 人类可读的 Bridge 名称，用于日志和指标
    #[allow(dead_code)] // 预留/线表符号（见 main.rs 债务清单）
    fn name(&self) -> &'static str;

    /// 非流式聊天补全
    async fn chat(
        &self,
        req: &ChatFormat,
        ctx: &BridgeContext,
    ) -> Result<ChatResponse, BridgeError>;

    /// 流式聊天补全
    async fn chat_stream(
        &self,
        req: &ChatFormat,
        ctx: &BridgeContext,
    ) -> Result<ChatChunkStream, BridgeError>;

    /// 非流式聊天补全，上游模型名由调用方覆盖。
    ///
    /// failover 每个候选只需改 `model`（渠道映射后的上游名），消息体在各候选间
    /// 完全一致。默认实现按「是否需要覆盖」决定是否克隆：模型未变化直接借用；
    /// 变化时克隆一次后改写（与旧 failover 的 `(*req).clone()` 等价）。能直接从
    /// 覆盖模型构造上游体的 bridge 覆写本方法，从而在多候选重试间共享消息体。
    async fn chat_with_model(
        &self,
        req: &ChatFormat,
        model: &str,
        ctx: &BridgeContext,
    ) -> Result<ChatResponse, BridgeError> {
        if model == req.model {
            self.chat(req, ctx).await
        } else {
            let mut owned = req.clone();
            owned.model = model.to_string();
            self.chat(&owned, ctx).await
        }
    }

    /// 流式聊天补全的上游模型覆盖版。语义同 [`Bridge::chat_with_model`]。
    async fn chat_stream_with_model(
        &self,
        req: &ChatFormat,
        model: &str,
        ctx: &BridgeContext,
    ) -> Result<ChatChunkStream, BridgeError> {
        if model == req.model {
            self.chat_stream(req, ctx).await
        } else {
            let mut owned = req.clone();
            owned.model = model.to_string();
            self.chat_stream(&owned, ctx).await
        }
    }

    /// 嵌入调用
    async fn embed(
        &self,
        _req: &EmbeddingRequest,
        _ctx: &BridgeContext,
    ) -> Result<EmbeddingResponse, BridgeError> {
        Err(BridgeError::Unsupported(
            "this provider does not support embeddings".into(),
        ))
    }

    /// 重排序调用（`/v1/rerank`）。默认不支持（返回 `Unsupported`，
    /// failover 循环会跳过该候选、切换到下一渠道且不记渠道冷却）。
    async fn rerank(
        &self,
        _req: &RerankRequest,
        _ctx: &BridgeContext,
    ) -> Result<RerankResponse, BridgeError> {
        Err(BridgeError::Unsupported(
            "this provider does not support reranking".into(),
        ))
    }

    /// 文本补全
    async fn complete(&self, _body: &Value, _ctx: &BridgeContext) -> Result<Value, BridgeError> {
        Err(BridgeError::Unsupported(
            "this provider does not support text completions".into(),
        ))
    }

    /// 图片生成
    async fn generate_image(
        &self,
        _body: &Value,
        _ctx: &BridgeContext,
    ) -> Result<Value, BridgeError> {
        Err(BridgeError::Unsupported(
            "this provider does not support image generation".into(),
        ))
    }

    /// 图片编辑（`/v1/images/edits`）：把解析好的 multipart 表单项
    /// 重组为上游请求转发。默认不支持（返回 `Unsupported`，failover
    /// 循环跳过该候选且不记渠道冷却）。
    async fn edit_image(
        &self,
        _parts: &[ImageEditFormPart],
        _ctx: &BridgeContext,
    ) -> Result<Value, BridgeError> {
        Err(BridgeError::Unsupported(
            "this provider does not support image edits".into(),
        ))
    }

    /// OpenAI Responses API（`/v1/responses`）透传。
    ///
    /// 将请求 body 原样转发给上游的 `/v1/responses` 端点，不经过
    /// ChatFormat 协议转换；`stream` 与 body 中的 `stream` 字段一致，
    /// 决定返回完整 JSON 还是 SSE 原始字节流。默认不支持（返回
    /// `Unsupported`——responses 端点据此降级为 Chat 转换，其它 failover
    /// 语义与端点其余候选一致）。
    async fn responses_passthrough(
        &self,
        _body: &Value,
        _stream: bool,
        _ctx: &BridgeContext,
    ) -> Result<ResponsesPassthrough, BridgeError> {
        Err(BridgeError::Unsupported(
            "this provider does not support the Responses API".into(),
        ))
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use futures::StreamExt;

    /// F4：Timeout 的 Display 必须带上 cause——headers / 首事件 / idle 三种
    /// 窗口在旧日志里完全同形（都只有 elapsed_ms），排障无法区分。
    #[test]
    fn timeout_display_includes_cause() {
        let e = BridgeError::Timeout {
            elapsed_ms: 60_000,
            cause: "上游响应头未在等待上限内到达".into(),
        };
        let text = e.to_string();
        assert!(text.contains("60000ms"), "{text}");
        assert!(text.contains("上游响应头未在等待上限内到达"), "{text}");
        let first = BridgeError::Timeout {
            elapsed_ms: 90_000,
            cause: "首个 SSE 事件未在等待上限内到达，上游疑似挂起".into(),
        };
        assert_ne!(text, first.to_string(), "不同窗口必须可区分");
        assert!(first.to_string().contains("首个 SSE 事件"), "{first}");
    }

    /// F4：provider 级首事件窗口选择（纯函数）——0 = 继承全局；
    /// 只对 gemini/vertex 生效；其它 provider 永远用全局。
    #[test]
    fn provider_first_event_deadline_selection() {
        let global = Duration::from_secs(60);
        let gemini = Duration::from_secs(90);
        assert_eq!(
            super::resolve_first_event_deadline("gemini", global, gemini),
            gemini
        );
        assert_eq!(
            super::resolve_first_event_deadline("vertex", global, gemini),
            gemini
        );
        assert_eq!(
            super::resolve_first_event_deadline("gemini", global, Duration::ZERO),
            global,
            "0 = 继承全局"
        );
        assert_eq!(
            super::resolve_first_event_deadline("openai_compatible", global, gemini),
            global,
            "非 Google provider 不受 gemini 窗口影响"
        );
        assert_eq!(
            super::resolve_first_event_deadline("hub:cloudflare", global, gemini),
            global
        );
        // 大小写/空白容错
        assert_eq!(
            super::resolve_first_event_deadline(" GEMINI ", global, gemini),
            gemini
        );
    }

    /// 流式请求的总超时必须显著大于共享 client 的 api_timeout 默认值（300s）。
    ///
    /// reqwest 的 `ClientBuilder::timeout` 是「建连到响应体读完」的**累计**上限，
    /// 不是空闲上限；长对话/长思考模型的流会超过 300s。若这里退回成小值，
    /// 长流会被中途掐断（历史 bug：转发到一半断开）。
    #[test]
    fn stream_request_timeout_is_far_above_api_timeout() {
        let stream_timeout = stream_request_timeout();
        assert!(
            stream_timeout >= Duration::from_secs(6 * 3600),
            "流式总超时应远大于 300s 的 api_timeout，实际 {stream_timeout:?}"
        );
    }

    /// 预算判据的取值表：区分「没设」与「显式设了小值」。
    ///
    /// 这条线的存在理由是线上 v1.0.105 的 `max_tokens=32` + `glm-5.3`：
    /// 思考吃穿预算 → 正文只剩 `**` → 续写把 4 轮碎片拼成 `****`。
    /// 阈值 1024 来自实测（见常量文档的表格）：256/384/512/768 全是碎片，
    /// 1024 才第一次出现可读正文。
    #[test]
    fn output_budget_judgement_table() {
        // 没设 = 交给上游默认值，不能判「不够」（否则关掉了正常的续写）
        assert!(output_budget_allows_visible_text(None));
        // 边界：等于下限算够
        assert!(output_budget_allows_visible_text(Some(
            MIN_VISIBLE_OUTPUT_TOKENS
        )));
        // 线上实测「一个可读字符都没有」的全部档位（含 256~768 这段
        // 「看起来够、实测仍是碎片」的区间 —— 少了它们这条线就是摆设）
        for tiny in [
            1u32, 2, 4, 8, 16, 24, 32, 48, 64, 96, 128, 192, 256, 384, 512, 768,
        ] {
            assert!(
                !output_budget_allows_visible_text(Some(tiny)),
                "max_tokens={tiny} 低于可见正文下限，应判「不够」"
            );
        }
        // 正向对照：够的档位不得被误判
        assert!(output_budget_allows_visible_text(Some(1536)));
        assert!(output_budget_allows_visible_text(Some(2048)));
        assert!(output_budget_allows_visible_text(Some(4096)));
    }

    /// 碎片判据：只认「一个可读字符都没有」的残渣，中文/英文/数字都不是碎片。
    #[test]
    fn markup_debris_only_matches_unreadable_residue() {
        // 线上实测抓到的真实形态：四星号（两轮 `**` 拼接）、单轮 `**`、
        // 以及 256~768 档位漏出来的 `####` / `#****`
        for debris in [
            "****", "**", "** **", "---", "| |", "###", "```", "* *", "####", "#****",
        ] {
            assert!(is_markup_debris(debris), "{debris:?} 是残渣，应判碎片");
        }
        // 空串不是碎片：那是「本来就没内容」，走空答复兜底链
        assert!(!is_markup_debris(""));
        assert!(!is_markup_debris("   "));
        // 正向对照：任何可读正文都不是碎片（含 CJK —— is_alphanumeric 覆盖
        // Alphabetic，中文不会被误伤）
        for text in ["你好", "TCP", "答案是 42。", "**加粗**", "- 第一条"] {
            assert!(!is_markup_debris(text), "{text:?} 含可读字符，不是碎片");
        }
        // 实测 256 档的 `##TCP####`：碎片里夹着真字母 —— 按「含可读字符」处理，
        // 原样下发（它确实是模型写出来的东西，只是被预算腰斩）。
        assert!(!is_markup_debris("##TCP####"));
    }

    /// 构造仅含 `Retry-After` 头的 HeaderMap。
    fn retry_after_headers(value: &str) -> http::HeaderMap {
        let mut map = http::HeaderMap::new();
        map.insert(
            http::header::RETRY_AFTER,
            value.parse().expect("测试头值须为合法 HeaderValue"),
        );
        map
    }

    /// delta-seconds 形式（既有行为不回归）+ 畸形值兜底。
    #[test]
    fn retry_after_delta_seconds() {
        assert_eq!(
            parse_retry_after_str("120").unwrap(),
            Duration::from_secs(120)
        );
        // 首尾空白容忍
        assert_eq!(
            parse_retry_after_str("  30 ").unwrap(),
            Duration::from_secs(30)
        );
        // 非数字/空/负数 → None（行为与既往一致）
        assert!(parse_retry_after_str("abc").is_none());
        assert!(parse_retry_after_str("").is_none());
        assert!(parse_retry_after_str("-5").is_none());
    }

    /// 上游恢复时间夹到 8 天：离谱的 Retry-After 不能把冷却写穿；正常值不变。
    #[test]
    fn retry_after_is_clamped_to_eight_days() {
        let eight_days = Duration::from_secs(8 * 86_400);
        // 30 天 → 夹到 8 天
        assert_eq!(parse_retry_after_str("2592000"), Some(eight_days));
        // u64 极大值同样夹取（不 panic、不溢出）
        assert_eq!(
            parse_retry_after_str("18446744073709551615"),
            Some(eight_days)
        );
        // 正常 60 秒不变
        assert_eq!(parse_retry_after_str("60"), Some(Duration::from_secs(60)));
        // HTTP-date 形式：未来 30 天 → 夹到 8 天（容差覆盖运行时刻漂移）
        let future = chrono::Utc::now() + chrono::TimeDelta::days(30);
        let raw = future.format("%a, %d %b %Y %H:%M:%S GMT").to_string();
        let d = parse_retry_after(&retry_after_headers(&raw)).expect("RFC 1123 应解析成功");
        assert!(
            d <= eight_days && d >= eight_days - Duration::from_secs(60),
            "期望≈8 天，实际 {d:?}"
        );
    }

    /// RFC 1123 IMF-fixdate（RFC 9110 首选形式）解析为「距该时刻的秒数」。
    #[test]
    fn retry_after_http_date_rfc1123() {
        // 未来时刻：≈ 7200s（容差 60s，覆盖测试运行时刻漂移）
        let future = chrono::Utc::now() + chrono::TimeDelta::seconds(7200);
        let raw = future.format("%a, %d %b %Y %H:%M:%S GMT").to_string();
        let d = parse_retry_after(&retry_after_headers(&raw)).expect("RFC 1123 应解析成功");
        assert!(
            (7200i64 - d.as_secs() as i64).abs() <= 60,
            "期望≈7200s，实际 {d:?}"
        );
        // 已过时刻 → 0（客户端可立即重试）
        let past = chrono::Utc::now() - chrono::TimeDelta::hours(1);
        let raw = past.format("%a, %d %b %Y %H:%M:%S GMT").to_string();
        assert_eq!(
            parse_retry_after(&retry_after_headers(&raw)),
            Some(Duration::from_secs(0))
        );
    }

    /// RFC 850 obsolete 形式（长星期名 + 横杠日期 + 两位年）。
    #[test]
    fn retry_after_http_date_rfc850() {
        // RFC 7231 §7.1.1.1 的 obsolete 示例：1997-10-02 07:28:00 GMT → 已过 → 0
        let d = parse_retry_after(&retry_after_headers("Sunday, 02-Oct-97 07:28:00 GMT"))
            .expect("RFC 850 应解析成功");
        assert_eq!(d, Duration::from_secs(0));
        // 两位年 49 → 2049（chrono 规则 <50 → 2000+）：未来时刻
        let when = chrono::NaiveDate::from_ymd_opt(2049, 1, 2)
            .expect("valid date")
            .and_hms_opt(20, 0, 0)
            .expect("valid time")
            .and_utc();
        let raw = format!("{}, 02-Jan-49 20:00:00 GMT", when.format("%A"));
        // 日期解析本身精确（远期时刻；`parse_retry_after` 会对返回值做 8 天夹取）
        assert_eq!(parse_http_date(&raw), Some(when));
        let d = parse_retry_after(&retry_after_headers(&raw)).expect("RFC 850 两位年应解析成功");
        assert_eq!(
            d,
            Duration::from_secs(8 * 86_400),
            "远期时刻应夹到 8 天上限"
        );
    }

    /// asctime obsolete 形式（无逗号、年份在尾、日字段可双空格）。
    #[test]
    fn retry_after_http_date_asctime() {
        // RFC 7231 §7.1.1.1 的 obsolete 示例：1997-10-02 07:28:00 GMT → 已过 → 0
        let d = parse_retry_after(&retry_after_headers("Sun Oct  2 07:28:00 1997"))
            .expect("asctime 应解析成功");
        assert_eq!(d, Duration::from_secs(0));
        // 4 位年份在尾：未来时刻
        let when = chrono::NaiveDate::from_ymd_opt(2097, 10, 2)
            .expect("valid date")
            .and_hms_opt(7, 28, 0)
            .expect("valid time")
            .and_utc();
        // 日期解析本身精确（远期时刻；`parse_retry_after` 会对返回值做 8 天夹取）
        assert_eq!(parse_http_date("Sun Oct  2 07:28:00 2097"), Some(when));
        let d = parse_retry_after(&retry_after_headers("Sun Oct  2 07:28:00 2097"))
            .expect("asctime 应解析成功");
        assert_eq!(
            d,
            Duration::from_secs(8 * 86_400),
            "远期时刻应夹到 8 天上限"
        );
    }

    /// 越界日期字段（2 月 30 日）不 panic、按畸形返回 None。
    #[test]
    fn retry_after_http_date_invalid_fields() {
        // 2023-02-30 不存在 → None
        assert!(parse_retry_after_str("Wed, 30 Feb 2023 07:28:00 GMT").is_none());
    }

    fn boxed<T: Send + 'static>(
        items: Vec<Result<T, BridgeError>>,
    ) -> BoxStream<'static, Result<T, BridgeError>> {
        futures::stream::iter(items).boxed()
    }

    /// 首事件到达后重组，顺序与原流一致。
    #[tokio::test]
    async fn first_event_guard_preserves_order() {
        let stream = boxed(vec![Ok(1u32), Ok(2), Ok(3)]);
        let mut stream = first_event_or_timeout(stream).await.expect("首事件应放行");
        let mut got = Vec::new();
        while let Some(chunk) = stream.next().await {
            got.push(chunk.expect("全部应为 Ok"));
        }
        assert_eq!(got, vec![1, 2, 3]);
    }

    /// 首 chunk 即 Err：短路为失败，错误原样透出（走熔断 + failover）。
    #[tokio::test]
    async fn first_event_guard_short_circuits_on_error_chunk() {
        let stream = boxed(vec![Err::<u32, _>(BridgeError::Transport("boom".into()))]);
        // expect_err 需要 Ok 值实现 Debug（BoxStream 未实现），改用 match 断言
        let err = match first_event_or_timeout(stream).await {
            Err(e) => e,
            Ok(_) => panic!("首 Err 应短路为失败"),
        };
        match err {
            BridgeError::Transport(msg) => assert_eq!(msg, "boom"),
            other => panic!("应为 Transport 变体，实际 {other:?}"),
        }
    }

    /// 上游 200 后直接正常关闭（空流）：原样返回空流，不判超时。
    #[tokio::test]
    async fn first_event_guard_passes_empty_stream_through() {
        let stream: BoxStream<'static, Result<u32, BridgeError>> = futures::stream::empty().boxed();
        let mut stream = first_event_or_timeout(stream)
            .await
            .expect("空流应原样放行");
        assert!(stream.next().await.is_none());
    }

    /// 首事件 30s 未到：判 Timeout（挂起流模拟上游 200 后 body 不再产出）。
    #[tokio::test(start_paused = true)]
    async fn first_event_guard_times_out_when_no_first_event() {
        let hung: BoxStream<'static, Result<u32, BridgeError>> = futures::stream::pending().boxed();
        // expect_err 需要 Ok 值实现 Debug（BoxStream 未实现），改用 match 断言
        let err = match first_event_or_timeout(hung).await {
            Err(e) => e,
            Ok(_) => panic!("挂起流应判超时"),
        };
        match err {
            BridgeError::Timeout { elapsed_ms, .. } => {
                assert_eq!(elapsed_ms, sse_first_event_deadline().as_millis() as u64);
            }
            other => panic!("应为 Timeout 变体，实际 {other:?}"),
        }
    }

    /// 首事件之后相邻事件静默超过 `stream_idle_deadline()`：产出 Timeout 并
    /// 终止该流（替代共享 client 的 read_timeout；start_paused 自动推进时间）。
    #[tokio::test(start_paused = true)]
    async fn idle_timeout_stream_terminates_after_silence() {
        let hung: BoxStream<'static, Result<u32, BridgeError>> =
            Box::pin(futures::stream::iter([Ok(1u32)]).chain(futures::stream::pending()));
        let mut stream = idle_timeout_stream(hung);
        assert_eq!(
            stream.next().await.expect("首元素应到达").expect("应为 Ok"),
            1
        );
        match stream.next().await.expect("应产出超时错误") {
            Err(BridgeError::Timeout { elapsed_ms, .. }) => {
                assert_eq!(elapsed_ms, stream_idle_deadline().as_millis() as u64);
            }
            other => panic!("应为 Timeout 变体，实际 {other:?}"),
        }
        assert!(stream.next().await.is_none(), "超时后流应终止");
    }

    /// 首事件守卫之后的流同样套用空闲超时：首事件照常放行，后续静默判超时。
    #[tokio::test(start_paused = true)]
    async fn first_event_guard_applies_idle_timeout_to_rest() {
        let hung: BoxStream<'static, Result<u32, BridgeError>> =
            Box::pin(futures::stream::iter([Ok(7u32)]).chain(futures::stream::pending()));
        let mut stream = first_event_or_timeout(hung).await.expect("首事件应放行");
        assert_eq!(
            stream.next().await.expect("首元素应到达").expect("应为 Ok"),
            7
        );
        match stream.next().await.expect("应产出超时错误") {
            Err(BridgeError::Timeout { .. }) => {}
            other => panic!("应为 Timeout 变体，实际 {other:?}"),
        }
    }
}
