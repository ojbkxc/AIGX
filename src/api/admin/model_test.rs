//! 模型测试 —— `POST /api/models/test`。
//!
//! 统一模型管理页的「测试」按钮：钉住 `(provider, model)`（可选再钉某个渠道），
//! 沿真实上游链路发一条最小对话，把结论（用时 / 首字延迟 / 用量 / 回复 / 错误）
//! 结构化返回。对照 Agent2API `api::model_test`。
//!
//! 口径：
//! - 仅管理员（渠道凭证是运营资产，普通用户走 Playground）。
//! - 单发不顺延：不像数据面那样换渠道重试 —— 测试要的是「这条链路到底通不通」
//!   的确定结论，重试会把失败掩盖掉。
//! - 响应永远 200，结论在 `data.ok` / `data.error`（与 Agent2API 同约定）。
//! - 每次测试落请求日志（`key_id = "model_test"`），管理员不计费、不进配额扣减。
//! - 协议：对话三选一（chat_completions / responses / anthropic）+ 图片生成/编辑
//!   （`/v1/images/*`）+ 嵌入（`/v1/embeddings`）。没有出站实现的协议明确 400，不放假选项。
//! - `test_id`：前端后台测试任务携带的取消句柄；可通过 `POST /api/stats/requests/terminate?id=<test_id>`
//!   中止在途测试（服务端丢弃请求 future、断开上游连接，返回 `error_code="cancelled"`）。

use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    response::Json,
};
use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use futures::StreamExt;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use super::super::openai::AppState;
use super::common::{error_response, verify_admin};
use crate::bridge::{
    Bridge, BridgeContext, BridgeError, ChatFormat, ChatMessage, EmbeddingRequest,
    EmbeddingResponse, ImageEditFormPart, ResponsesPassthrough, Role, UsageStats,
};
use crate::channel::{Channel, ChannelType};

mod jobs;
pub use jobs::{
    handle_cancel_model_test_job, handle_create_model_test_job, handle_list_model_test_jobs,
};

/// 单次测试的总时间预算（构造 + 上游响应），对齐 Agent2API v3.7.4 默认 180 秒。
const DEFAULT_TEST_TIMEOUT_SECS: u64 = 180;
/// `timeout_secs` 允许范围（对齐 Agent2API v3.7.4 10..=600 整数秒）。
const MIN_TEST_TIMEOUT_SECS: u64 = 10;
const MAX_TEST_TIMEOUT_SECS: u64 = 600;
/// 给传输层留出的缓冲：后端先以结构化超时结论返回，避免底层 client 抢先报错。
const TEST_TIMEOUT_BUFFER_SECS: u64 = 15;
const DEFAULT_TEST_TIMEOUT: Duration = Duration::from_secs(DEFAULT_TEST_TIMEOUT_SECS);
/// 默认测试提示词（与 Agent2API `DEFAULT_TEST_PROMPT` 同句）。
const DEFAULT_PROMPT: &str = "你好";

#[derive(Debug, Deserialize)]
pub struct ModelTestRequest {
    /// 统一模型管理视图里的 provider（渠道类型）；插件账号路径可省，
    /// 给出时须与账号来源锁的插件 ID 一致。
    #[serde(default)]
    pub provider: String,
    /// 模型 id（视图行里的上游名）；插件账号路径可改用 `model_id`。
    #[serde(default)]
    pub model: String,
    /// 钉住某个渠道（渠道来源）
    #[serde(default)]
    pub channel_id: Option<String>,
    #[serde(default)]
    pub prompt: Option<String>,
    #[serde(default)]
    pub system_prompt: Option<String>,
    /// low / medium / high / off 等，原样透传给 bridge；兼容 A2A 的 `reasoning` 键名。
    #[serde(default, alias = "reasoning")]
    pub reasoning_effort: Option<String>,
    /// 默认 true：同时验证 SSE 链路与首字延迟
    #[serde(default = "default_stream")]
    pub stream: bool,
    /// 对话协议：`chat_completions`（默认，走该来源原生链路，完全向后兼容）/
    /// `responses`（OpenAI Responses 透传）/ `anthropic`（按 Anthropic 线格式构造）。
    #[serde(default)]
    pub protocol: Option<String>,
    /// 测试出口：`direct` / `pool:<id>` / `node:<id>` / 代理 URL；
    /// 缺省（None/空）= 渠道默认直连。
    #[serde(default)]
    pub proxy: Option<String>,
    /// `proxy` 的别名（A2A 桌面端叫「测试节点」）；与 `proxy` 同时给出时 `proxy` 优先。
    #[serde(default)]
    pub node: Option<String>,
    /// 单次测试总超时（秒）：10..=600 整数；缺省或 null = 180。
    /// 用 `Value` 接收以兼容 A2A 的数字字符串写法，并由 [`parse_timeout_secs`] 统一校验。
    #[serde(default)]
    pub timeout_secs: Option<Value>,
    /// 插件账号（pre-enrollment 路由账号 UUID）。给出时走真实插件链路并钉住
    /// 该账号，而不是普通渠道；`provider` 可省，若给出须与账号插件一致。
    #[serde(default)]
    pub account_id: Option<String>,
    /// 插件账号路径的上游模型 ID（缺省用 `model`）。
    #[serde(default)]
    pub model_id: Option<String>,
    /// 插件账号路径绑定的公开别名（缺省用账号已审核别名，再回落模型 ID）。
    #[serde(default)]
    pub public_model: Option<String>,
    /// 前端后台测试任务的取消句柄（非空、最长 128 字节）；用于在途取消。
    #[serde(default)]
    pub test_id: Option<String>,
    /// 图片编辑测试的参考图（data URL 字符串或 `{image_url}`），最多 4 张；仅 `images_edits` 使用。
    #[serde(default)]
    pub images: Option<Value>,
    /// 生图测试的输出尺寸：`auto` / 空 = 上游默认；否则 `WxH`。
    #[serde(default, alias = "image_size")]
    pub size: Option<String>,
}

/// `POST /api/models/test/batch` 的一项。
#[derive(Debug, Deserialize)]
pub struct ModelTestBatchItem {
    pub account_id: String,
    #[serde(default)]
    pub model_id: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub public_model: Option<String>,
    #[serde(default)]
    pub provider: Option<String>,
}

/// `POST /api/models/test/batch` 请求体。逐项独立执行，任一项失败不影响其他项，
/// 也不会自动禁用模型。
#[derive(Debug, Deserialize)]
pub struct ModelTestBatchRequest {
    pub items: Vec<ModelTestBatchItem>,
    #[serde(default)]
    pub prompt: Option<String>,
    #[serde(default)]
    pub system_prompt: Option<String>,
    #[serde(default = "default_stream")]
    pub stream: bool,
    #[serde(default)]
    pub timeout_secs: Option<Value>,
}

const MAX_BATCH_TEST_ITEMS: usize = 64;
const BATCH_TEST_CONCURRENCY: usize = 4;

/// 解析测试超时（秒）：缺省或 null 使用默认 180 秒，允许范围 10..=600 秒。
///
/// 与 Agent2API v3.7.4 `api/model_test.rs::parse_timeout_secs` 同口径：接受
/// 无符号整数、非负整数与纯数字字符串；负数/小数/布尔/空串一律 400。
fn parse_timeout_secs(raw: Option<&Value>) -> Result<Duration, String> {
    let Some(raw) = raw else {
        return Ok(DEFAULT_TEST_TIMEOUT);
    };
    if raw.is_null() {
        return Ok(DEFAULT_TEST_TIMEOUT);
    }
    let parsed = raw
        .as_u64()
        .or_else(|| raw.as_i64().and_then(|v| u64::try_from(v).ok()))
        .or_else(|| {
            raw.as_str()
                .and_then(|text| text.trim().parse::<u64>().ok())
        });
    let Some(secs) = parsed else {
        return Err(format!(
            "超时时间需为 {MIN_TEST_TIMEOUT_SECS} 到 {MAX_TEST_TIMEOUT_SECS} 之间的整数（秒）"
        ));
    };
    if !(MIN_TEST_TIMEOUT_SECS..=MAX_TEST_TIMEOUT_SECS).contains(&secs) {
        return Err(format!(
            "超时时间需在 {MIN_TEST_TIMEOUT_SECS} 到 {MAX_TEST_TIMEOUT_SECS} 秒之间"
        ));
    }
    Ok(Duration::from_secs(secs))
}

/// 构造模型测试专用 HTTP client：总超时按本次 `timeout` + 缓冲设置，
/// 让外层 `tokio::time::timeout` 先触发并返回结构化 504；代理串沿用 egress 的
/// socks5 → socks5h 归一规则。
fn build_test_http_client(
    proxy: Option<&str>,
    timeout: Duration,
) -> Result<Arc<reqwest::Client>, String> {
    let trimmed_proxy = proxy.map(str::trim).filter(|p| !p.is_empty());
    if trimmed_proxy.is_none() {
        static DIRECT_CLIENT: std::sync::OnceLock<Arc<reqwest::Client>> =
            std::sync::OnceLock::new();
        if let Some(cached) = DIRECT_CLIENT.get() {
            return Ok(Arc::clone(cached));
        }
        let ceiling = Duration::from_secs(MAX_TEST_TIMEOUT_SECS + TEST_TIMEOUT_BUFFER_SECS);
        let built = reqwest::Client::builder()
            // 强制 HTTP/1.1：与共享 client 同口径（防 h2 PING 帧掩蔽读超时）；
            // 具体单次超时由外层 tokio::time::timeout 精确控制，这里设总上限并复用连接池。
            .http1_only()
            .timeout(ceiling)
            .build()
            .map(Arc::new)
            .map_err(|e| format!("HTTP client error: {e}"))?;
        return Ok(Arc::clone(DIRECT_CLIENT.get_or_init(|| built)));
    }
    let total = timeout.saturating_add(Duration::from_secs(TEST_TIMEOUT_BUFFER_SECS));
    let mut builder = reqwest::Client::builder()
        // 强制 HTTP/1.1：与共享 client 同口径（防 h2 PING 帧掩蔽读超时）
        .http1_only()
        .timeout(total);
    if let Some(proxy) = trimmed_proxy {
        let normalized = match proxy.strip_prefix("socks5://") {
            Some(rest) => format!("socks5h://{rest}"),
            None => proxy.to_string(),
        };
        let parsed = reqwest::Proxy::all(normalized.as_str())
            .map_err(|e| format!("测试出口代理无效：{e}"))?;
        builder = builder.proxy(parsed);
    }
    builder
        .build()
        .map(Arc::new)
        .map_err(|e| format!("HTTP client error: {e}"))
}

/// 测试协议：AIGX 渠道桥有真实出站实现的可适配子集（对话三选一 + 图片生成/编辑 + 嵌入）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TestProtocol {
    ChatCompletions,
    Responses,
    Anthropic,
    ImagesGenerations,
    ImagesEdits,
    Embeddings,
}

impl TestProtocol {
    fn parse(raw: Option<&str>) -> Result<Self, String> {
        let normalized = raw
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_ascii_lowercase);
        match normalized.as_deref() {
            None | Some("chat") | Some("chat_completions") => Ok(Self::ChatCompletions),
            Some("responses") => Ok(Self::Responses),
            Some("anthropic") | Some("messages") => Ok(Self::Anthropic),
            Some("images")
            | Some("image")
            | Some("images_generations")
            | Some("image_generations")
            | Some("openai_images") => Ok(Self::ImagesGenerations),
            Some("images_edits") | Some("image_edits") | Some("images_edit")
            | Some("image_edit") | Some("edit") => Ok(Self::ImagesEdits),
            Some("embeddings") | Some("embedding") | Some("openai_embeddings") => {
                Ok(Self::Embeddings)
            }
            Some(other) => Err(format!(
                "不支持的测试协议「{other}」：支持 chat_completions / responses / anthropic / \
                 images_generations / images_edits / embeddings；gemini / rerank / decisions / \
                 systemone / tts 暂无可用出站测试实现"
            )),
        }
    }

    fn as_str(&self) -> &'static str {
        match self {
            Self::ChatCompletions => "chat_completions",
            Self::Responses => "responses",
            Self::Anthropic => "anthropic",
            Self::ImagesGenerations => "images_generations",
            Self::ImagesEdits => "images_edits",
            Self::Embeddings => "embeddings",
        }
    }

    fn is_chat_like(self) -> bool {
        matches!(
            self,
            Self::ChatCompletions | Self::Responses | Self::Anthropic
        )
    }
}

const MAX_TEST_REFERENCE_IMAGES: usize = 4;
const MAX_REFERENCE_IMAGE_CHARS: usize = 12 * 1024 * 1024;
const DEFAULT_IMAGE_GENERATE_PROMPT: &str = "一只坐在窗台晒太阳的橘猫";
const DEFAULT_IMAGE_EDIT_PROMPT: &str = "把画面改成温暖的日落色调";
const MAX_TEST_ID_BYTES: usize = 128;

struct ReferenceImage {
    data_url: String,
}

impl ReferenceImage {
    fn mime(&self) -> &str {
        data_url_mime(&self.data_url).unwrap_or("image/png")
    }

    fn filename(&self, index: usize) -> String {
        let ext = match self.mime() {
            "image/jpeg" => "jpg",
            "image/webp" => "webp",
            "image/gif" => "gif",
            _ => "png",
        };
        format!("reference-{index}.{ext}")
    }
}

fn data_url_mime(data_url: &str) -> Option<&str> {
    let rest = data_url.strip_prefix("data:")?;
    let mime = rest.split(';').next()?.trim();
    (!mime.is_empty()).then_some(mime)
}

fn parse_reference_images(raw: Option<&Value>) -> Result<Vec<ReferenceImage>, String> {
    let Some(value) = raw else {
        return Ok(Vec::new());
    };
    if value.is_null() {
        return Ok(Vec::new());
    }
    let items = value
        .as_array()
        .ok_or_else(|| "images 必须是数组".to_string())?;
    if items.len() > MAX_TEST_REFERENCE_IMAGES {
        return Err(format!(
            "图片编辑测试最多支持 {MAX_TEST_REFERENCE_IMAGES} 张参考图"
        ));
    }
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let link = match item {
            Value::String(text) => text.trim(),
            Value::Object(map) => ["image_url", "url", "data_url"]
                .iter()
                .filter_map(|key| map.get(*key).and_then(Value::as_str))
                .map(str::trim)
                .find(|text| !text.is_empty())
                .unwrap_or(""),
            _ => "",
        };
        if link.is_empty() {
            return Err("参考图内容为空，请重新选择图片".to_string());
        }
        if link.len() > MAX_REFERENCE_IMAGE_CHARS {
            return Err("参考图过大（单张上限约 8MB）".to_string());
        }
        if !link.starts_with("data:") {
            return Err("参考图需为 data URL（data:image/...;base64,...）".to_string());
        }
        out.push(ReferenceImage {
            data_url: link.to_string(),
        });
    }
    Ok(out)
}

fn parse_image_size(raw: Option<&str>) -> Result<Option<String>, String> {
    let trimmed = raw.map(str::trim).unwrap_or("");
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("auto") {
        return Ok(None);
    }
    let Some((w, h)) = trimmed.split_once('x').or_else(|| trimmed.split_once('X')) else {
        return Err("图片尺寸格式无效，请使用 auto 或 WIDTHxHEIGHT（例如 1024x1024）".to_string());
    };
    let (Ok(width), Ok(height)) = (w.trim().parse::<u32>(), h.trim().parse::<u32>()) else {
        return Err("图片尺寸必须为正整数（例如 1024x1024）".to_string());
    };
    if !(1..=8192).contains(&width) || !(1..=8192).contains(&height) {
        return Err("图片尺寸边长必须在 1 到 8192 之间".to_string());
    }
    Ok(Some(format!("{width}x{height}")))
}

// ─── 按 test_id 的在途测试取消表 ─────────────────────────────────────────
struct ModelTestCancel {
    cancelled: AtomicBool,
    notify: tokio::sync::Notify,
}

fn model_test_cancels() -> &'static Mutex<HashMap<String, Arc<ModelTestCancel>>> {
    static TABLE: OnceLock<Mutex<HashMap<String, Arc<ModelTestCancel>>>> = OnceLock::new();
    TABLE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// RAII 注册项：测试结束（含超时 / 报错提前 return）自动从取消表移除。
struct ModelTestCancelGuard {
    key: Option<String>,
    inner: Arc<ModelTestCancel>,
}

impl Drop for ModelTestCancelGuard {
    fn drop(&mut self) {
        if let Some(key) = &self.key {
            if let Ok(mut map) = model_test_cancels().lock() {
                if map
                    .get(key)
                    .is_some_and(|cur| Arc::ptr_eq(cur, &self.inner))
                {
                    map.remove(key);
                }
            }
        }
    }
}

fn register_model_test_cancel(raw: Option<&str>) -> Result<ModelTestCancelGuard, String> {
    let inner = Arc::new(ModelTestCancel {
        cancelled: AtomicBool::new(false),
        notify: tokio::sync::Notify::new(),
    });
    let trimmed = raw.map(str::trim).filter(|s| !s.is_empty());
    let Some(key) = trimmed else {
        return Ok(ModelTestCancelGuard { key: None, inner });
    };
    if key.len() > MAX_TEST_ID_BYTES {
        return Err(format!("test_id 过长（最多 {MAX_TEST_ID_BYTES} 字节）"));
    }
    let mut map = model_test_cancels()
        .lock()
        .map_err(|_| "取消表锁定失败".to_string())?;
    map.insert(key.to_string(), Arc::clone(&inner));
    Ok(ModelTestCancelGuard {
        key: Some(key.to_string()),
        inner,
    })
}

/// 供 `POST /api/stats/requests/terminate` 回落调用：命中在途模型测试则触发取消。
pub fn terminate_model_test(test_id: &str) -> bool {
    let inner = model_test_cancels()
        .lock()
        .ok()
        .and_then(|map| map.get(test_id).cloned());
    match inner {
        Some(inner) => {
            inner.cancelled.store(true, Ordering::SeqCst);
            inner.notify.notify_one();
            true
        }
        None => false,
    }
}

enum TimedRun<T> {
    Done(Result<T, BridgeError>),
    TimedOut,
    Cancelled,
}

impl<T> TimedRun<T> {
    fn map<U, F>(self, f: F) -> TimedRun<U>
    where
        F: FnOnce(Result<T, BridgeError>) -> Result<U, BridgeError>,
    {
        match self {
            TimedRun::Done(result) => TimedRun::Done(f(result)),
            TimedRun::TimedOut => TimedRun::TimedOut,
            TimedRun::Cancelled => TimedRun::Cancelled,
        }
    }
}

async fn run_with_budget_and_cancel<F, T>(
    budget: Duration,
    cancel: &Arc<ModelTestCancel>,
    fut: F,
) -> TimedRun<T>
where
    F: std::future::Future<Output = Result<T, BridgeError>>,
{
    if cancel.cancelled.load(Ordering::SeqCst) {
        return TimedRun::Cancelled;
    }
    tokio::select! {
        biased;
        _ = cancel.notify.notified() => TimedRun::Cancelled,
        result = tokio::time::timeout(budget, fut) => match result {
            Ok(out) => TimedRun::Done(out),
            Err(_) => TimedRun::TimedOut,
        },
    }
}

#[cfg(feature = "sqlite-kv")]
fn resolve_published_model_id_for_account(
    state: &AppState,
    account_id: &str,
    name: &str,
) -> Option<(String, String)> {
    if !state.plugin_account_registry_local {
        return None;
    }
    let registry = crate::plugin_package::account_registry::Registry::with_runtime(
        &state.alert_store,
        state.plugin_transport.ready(),
    )
    .ok()?;
    let bindings = registry.published_bindings_for(name).ok()?;
    bindings
        .into_iter()
        .find(|b| b.account_id == account_id)
        .map(|b| (b.model_id, b.public_model))
}

#[cfg(not(feature = "sqlite-kv"))]
fn resolve_published_model_id_for_account(
    _state: &AppState,
    _account_id: &str,
    _name: &str,
) -> Option<(String, String)> {
    None
}

/// 把测试出口描述归一为 `proxy_pool::resolve_proxy` 能识别的 spec。
///
/// - `direct` / 空 → `None`（直连，不使用任何代理）；
/// - `pool:<id>` 原样；`node:<id>` → `pool:<id>`（「测试节点」语义）；
/// - 其余按代理 URL 原样透传。
///
/// 旧的 `pool`（轮询全部条目）档已随账号池移除，由 [`test_client_override`]
/// 显式报错，不会落到这里。
fn normalize_proxy_spec(raw: Option<&str>) -> Option<String> {
    let raw = raw.map(str::trim).filter(|s| !s.is_empty())?;
    if raw.eq_ignore_ascii_case("direct") {
        return None;
    }
    if let Some(id) = raw.strip_prefix("node:") {
        return Some(format!("pool:{}", id.trim()));
    }
    Some(raw.to_string())
}

fn default_stream() -> bool {
    true
}

/// 选中的承载方（渠道），附带构造好的 Bridge 与上游模型名。
struct Picked {
    kind: &'static str, // 恒为 "channel"（账号型来源已随账号池下线）
    channel_id: String,
    name: String,
    bridge: Arc<dyn Bridge>,
    upstream_model: String,
    /// 生效上游地址 / 凭证 / 出口 Client：供 `protocol=anthropic` 时按需
    /// 重建同一来源的 Anthropic 线格式桥（不改变默认 chat 行为）。
    base_url: String,
    secret: String,
    client: Arc<reqwest::Client>,
}

/// POST /api/models/test
pub async fn handle_model_test(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<ModelTestRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    run_model_test(state, headers, body, None).await
}

async fn run_model_test(
    state: AppState,
    headers: HeaderMap,
    body: ModelTestRequest,
    pinned_snapshot: Option<&Channel>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;

    // 对话协议：默认 chat_completions = 走来源原生链路（完全向后兼容）。
    let protocol = match TestProtocol::parse(body.protocol.as_deref()) {
        Ok(p) => p,
        Err(message) => return Err(error_response(&message, StatusCode::BAD_REQUEST)),
    };

    // 单次测试总超时：缺省/null = 180s，范围 10..=600 整数秒；非法 400。
    let timeout = match parse_timeout_secs(body.timeout_secs.as_ref()) {
        Ok(timeout) => timeout,
        Err(message) => return Err(error_response(&message, StatusCode::BAD_REQUEST)),
    };
    let cancel_guard = match register_model_test_cancel(body.test_id.as_deref()) {
        Ok(guard) => guard,
        Err(message) => return Err(error_response(&message, StatusCode::BAD_REQUEST)),
    };
    let cancel = &cancel_guard.inner;

    // 插件账号路径：钉住服务端账号走真实插件链路（与普通渠道测试分开）。
    if let Some(account_id) = body
        .account_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        if protocol != TestProtocol::ChatCompletions {
            return Err(error_response(
                "插件账号测试仅支持 chat_completions 协议",
                StatusCode::BAD_REQUEST,
            ));
        }
        if body
            .proxy
            .as_deref()
            .or(body.node.as_deref())
            .map(str::trim)
            .is_some_and(|value| !value.is_empty())
        {
            // 插件账号经宿主插件传输链路出站，不吃 reqwest client_override；显式拒绝而非静默忽略。
            return Err(error_response(
                "插件账号测试不支持自定义测试出口（proxy/node），请留空跟随账号或改用渠道来源测试",
                StatusCode::BAD_REQUEST,
            ));
        }
        let cancelled_data = |duration_ms: u64| {
            json!({
                "ok": false,
                "status": 499,
                "error": "测试已中止",
                "error_code": "cancelled",
                "duration_ms": duration_ms,
                "stream": body.stream,
                "protocol": protocol.as_str(),
            })
        };
        if cancel.cancelled.load(Ordering::SeqCst) {
            return Ok(Json(json!({ "success": true, "data": cancelled_data(0) })));
        }
        let plugin_started = Instant::now();
        let public_model_owned = body
            .public_model
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string);
        let explicit_model_id = body
            .model_id
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty());
        // 模型管理行按公开别名（public_model）调用时，若未显式给 model_id，
        // 从该账号已发布绑定还原真实上游 model_id，避免把别名当上游 model_id 送审校验。
        let model_id = explicit_model_id.unwrap_or_else(|| body.model.trim());
        let binding_target = if explicit_model_id.is_none() {
            resolve_published_model_id_for_account(
                &state,
                account_id,
                public_model_owned.as_deref().unwrap_or(model_id),
            )
        } else {
            None
        };
        let model_id_owned = binding_target
            .as_ref()
            .map(|(mid, _)| mid.clone())
            .unwrap_or_else(|| model_id.to_string());
        let public_model = public_model_owned.or_else(|| binding_target.map(|(_, public)| public));
        let prompt = body
            .prompt
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .unwrap_or(DEFAULT_PROMPT);
        let system_text = body
            .system_prompt
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty());
        let reasoning_effort = body
            .reasoning_effort
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty());
        let data = tokio::select! {
            biased;
            _ = cancel.notify.notified() => cancelled_data(plugin_started.elapsed().as_millis() as u64),
            data = run_plugin_account_test(
                &state,
                account_id,
                body.provider.trim(),
                &model_id_owned,
                public_model.as_deref(),
                prompt,
                system_text,
                reasoning_effort,
                body.stream,
                timeout,
            ) => data,
        };
        return Ok(Json(json!({ "success": true, "data": data })));
    }

    if !protocol.is_chat_like() {
        let provider = body.provider.trim().to_string();
        let model = body.model.trim().to_string();
        if provider.is_empty() || model.is_empty() {
            return Err(error_response(
                "provider 与 model 不能为空",
                StatusCode::BAD_REQUEST,
            ));
        }
        let proxy_raw = body.proxy.as_deref().or(body.node.as_deref());
        let client_override = match test_client_override(proxy_raw, timeout) {
            Ok(c) => c,
            Err(message) => {
                return Ok(Json(json!({
                    "success": true,
                    "data": { "ok": false, "error": message, "model": model, "provider": provider, "protocol": protocol.as_str() }
                })));
            }
        };
        let picked = match if let Some(channel) = pinned_snapshot {
            if body.channel_id.as_deref() != Some(channel.id.as_str()) {
                Err("测试渠道已变化".to_string())
            } else {
                pick_channel(channel, &provider, &model, client_override, timeout)
            }
        } else {
            pick_source(&state, &provider, &model, &body, client_override, timeout)
        } {
            Ok(p) => p,
            Err(message) => {
                return Ok(Json(json!({
                    "success": true,
                    "data": { "ok": false, "error": message, "model": model, "provider": provider, "protocol": protocol.as_str() }
                })));
            }
        };
        let data = handle_non_chat_test(&state, &body, protocol, timeout, cancel, &picked).await;
        return Ok(Json(json!({ "success": true, "data": data })));
    }

    let provider = body.provider.trim().to_string();
    let model = body.model.trim().to_string();
    if provider.is_empty() || model.is_empty() {
        return Err(error_response(
            "provider 与 model 不能为空",
            StatusCode::BAD_REQUEST,
        ));
    }

    // 测试出口：`proxy` 优先于 `node`；空 = 渠道默认直连。
    let proxy_raw = body.proxy.as_deref().or(body.node.as_deref());
    let client_override = match test_client_override(proxy_raw, timeout) {
        Ok(c) => c,
        Err(message) => {
            // 出口配置有问题是「结论」而非 500：200 + ok:false，前端原样展示
            return Ok(Json(json!({
                "success": true,
                "data": { "ok": false, "error": message, "model": model, "provider": provider }
            })));
        }
    };

    // Durable jobs pass the exact in-memory channel snapshot already checked
    // against current state. Do not look up a possibly replaced channel again.
    let picked = match if let Some(channel) = pinned_snapshot {
        if body.channel_id.as_deref() != Some(channel.id.as_str()) {
            Err("测试渠道已变化".into())
        } else {
            pick_channel(channel, &provider, &model, client_override, timeout)
        }
    } else {
        pick_source(&state, &provider, &model, &body, client_override, timeout)
    } {
        Ok(p) => p,
        Err(message) => {
            // 没有可用来源也是「结论」：200 + ok:false，前端原样展示
            return Ok(Json(json!({
                "success": true,
                "data": { "ok": false, "error": message, "model": model, "provider": provider }
            })));
        }
    };

    let prompt = body
        .prompt
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_PROMPT)
        .to_string();
    let system_text = body
        .system_prompt
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let mut messages: Vec<ChatMessage> = Vec::new();
    if let Some(sys) = &system_text {
        messages.push(ChatMessage {
            role: Role::System,
            content: Some(sys.clone()),
            content_blocks: None,
            name: None,
            tool_call_id: None,
            tool_calls: None,
            reasoning: None,
        });
    }
    messages.push(ChatMessage {
        role: Role::User,
        content: Some(prompt.clone()),
        content_blocks: None,
        name: None,
        tool_call_id: None,
        tool_calls: None,
        reasoning: None,
    });

    let reasoning_effort = body
        .reasoning_effort
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    let req = ChatFormat {
        model: picked.upstream_model.clone(),
        messages,
        tools: None,
        max_tokens: None,
        temperature: None,
        top_p: None,
        stream: body.stream,
        top_k: None,
        stop: None,
        tool_choice: None,
        reasoning_effort,
        web_search_options: None,
        extra: None,
    };
    let ctx = BridgeContext::new(uuid::Uuid::new_v4().to_string(), model.clone());

    let started = Instant::now();
    let anthropic_bridge = if protocol == TestProtocol::Anthropic {
        Some(crate::bridge::anthropic::make_bridge(
            &picked.base_url,
            &picked.secret,
            picked.client.as_ref(),
        ))
    } else {
        None
    };
    let responses_payload = if protocol == TestProtocol::Responses {
        Some(responses_request(
            &picked.upstream_model,
            &prompt,
            system_text.as_deref(),
        ))
    } else {
        None
    };
    let bridge = anthropic_bridge.unwrap_or_else(|| picked.bridge.clone());
    let stream_flag = body.stream;
    let outcome = run_with_budget_and_cancel(timeout, cancel, async move {
        match protocol {
            TestProtocol::ChatCompletions | TestProtocol::Anthropic => {
                execute(bridge, req, ctx, stream_flag).await
            }
            TestProtocol::Responses => {
                execute_responses(bridge, responses_payload.unwrap_or_default(), ctx).await
            }
            TestProtocol::ImagesGenerations
            | TestProtocol::ImagesEdits
            | TestProtocol::Embeddings => unreachable!("non-chat handled above"),
        }
    })
    .await;
    let duration_ms = started.elapsed().as_millis() as u64;

    let source_json = json!({
        "kind": picked.kind,
        "channel_id": picked.channel_id,
        "name": picked.name,
        "account_id": Value::Null,
    });

    let data = match outcome {
        TimedRun::Done(Ok(out)) => {
            write_test_log(
                &state,
                &picked,
                &model,
                true,
                200,
                None,
                &out.usage,
                duration_ms,
            );
            state.usage_tracker.accumulate(
                out.usage.prompt_tokens,
                out.usage.completion_tokens,
                0,
                0,
                0,
                0.0,
            );
            json!({
                "ok": true,
                "reply": out.reply,
                "reasoning": out.reasoning,
                "upstream_model": out.upstream_model,
                "duration_ms": duration_ms,
                "ttfb_ms": out.ttfb_ms,
                "prompt_tokens": out.usage.prompt_tokens,
                "completion_tokens": out.usage.completion_tokens,
                "total_tokens": out.usage.total_tokens,
                "stream": body.stream,
                "protocol": protocol.as_str(),
                "source": source_json,
            })
        }
        TimedRun::Done(Err(e)) => {
            let status = match &e {
                BridgeError::UpstreamStatus { status, .. } => *status,
                _ => 502,
            };
            let message = e.to_string();
            write_test_log(
                &state,
                &picked,
                &model,
                false,
                status,
                Some(&message),
                &UsageStats::default(),
                duration_ms,
            );
            let mut result = json!({
                "ok": false,
                "error": message,
                "status": status,
                "duration_ms": duration_ms,
                "stream": body.stream,
                "protocol": protocol.as_str(),
                "source": source_json,
            });
            if let Some(code) = model_test_error_code(&e) {
                result["error_code"] = json!(code);
            }
            result
        }
        TimedRun::TimedOut => {
            let message = format!("测试超时（{}s 未返回）", timeout.as_secs());
            write_test_log(
                &state,
                &picked,
                &model,
                false,
                504,
                Some(&message),
                &UsageStats::default(),
                duration_ms,
            );
            json!({
                "ok": false,
                "error": message,
                "status": 504,
                "duration_ms": duration_ms,
                "stream": body.stream,
                "protocol": protocol.as_str(),
                "source": source_json,
            })
        }
        TimedRun::Cancelled => {
            write_test_log(
                &state,
                &picked,
                &model,
                false,
                499,
                Some("测试已中止"),
                &UsageStats::default(),
                duration_ms,
            );
            json!({
                "ok": false,
                "error": "测试已中止",
                "status": 499,
                "error_code": "cancelled",
                "duration_ms": duration_ms,
                "stream": body.stream,
                "protocol": protocol.as_str(),
                "source": source_json,
            })
        }
    };

    Ok(Json(json!({ "success": true, "data": data })))
}

/// 非对话协议（图片生成 / 图片编辑 / 嵌入）测试链路：钉渠道 `channel_id` 同样生效。
async fn handle_non_chat_test(
    state: &AppState,
    body: &ModelTestRequest,
    protocol: TestProtocol,
    timeout: Duration,
    cancel: &Arc<ModelTestCancel>,
    picked: &Picked,
) -> Value {
    let model = body.model.trim().to_string();
    let provider = body.provider.trim().to_string();
    let size = match parse_image_size(body.size.as_deref()) {
        Ok(size) => size,
        Err(message) => {
            return json!({ "ok": false, "status": 400, "error": message, "protocol": protocol.as_str() })
        }
    };
    let references = match parse_reference_images(body.images.as_ref()) {
        Ok(references) => references,
        Err(message) => {
            return json!({ "ok": false, "status": 400, "error": message, "protocol": protocol.as_str() })
        }
    };
    if protocol == TestProtocol::ImagesEdits && references.is_empty() {
        return json!({
            "ok": false,
            "status": 400,
            "error": "图片编辑测试需要至少上传 1 张参考图（data URL）",
            "protocol": protocol.as_str(),
        });
    }
    if protocol != TestProtocol::ImagesEdits && !references.is_empty() {
        return json!({
            "ok": false,
            "status": 400,
            "error": "images 仅用于 images_edits 协议",
            "protocol": protocol.as_str(),
        });
    }

    let prompt = body
        .prompt
        .as_deref()
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .unwrap_or(match protocol {
            TestProtocol::ImagesGenerations => DEFAULT_IMAGE_GENERATE_PROMPT,
            TestProtocol::ImagesEdits => DEFAULT_IMAGE_EDIT_PROMPT,
            _ => DEFAULT_PROMPT,
        })
        .to_string();
    let ctx = || BridgeContext::new(uuid::Uuid::new_v4().to_string(), model.clone());
    let started = Instant::now();
    enum NonChatOut {
        Images(Value),
        Embedding(EmbeddingResponse),
    }
    let outcome = match protocol {
        TestProtocol::ImagesGenerations => {
            let payload = image_generation_body(&picked.upstream_model, &prompt, size.as_deref());
            let out = run_with_budget_and_cancel(
                timeout,
                cancel,
                picked.bridge.generate_image(&payload, &ctx()),
            )
            .await;
            out.map(|r| r.map(NonChatOut::Images))
        }
        TestProtocol::ImagesEdits => {
            let parts = image_edit_parts(
                &picked.upstream_model,
                &prompt,
                size.as_deref(),
                &references,
            );
            let out = run_with_budget_and_cancel(
                timeout,
                cancel,
                picked.bridge.edit_image(&parts, &ctx()),
            )
            .await;
            out.map(|r| r.map(NonChatOut::Images))
        }
        TestProtocol::Embeddings => {
            let req = EmbeddingRequest {
                model: picked.upstream_model.clone(),
                input: vec![prompt],
            };
            let out =
                run_with_budget_and_cancel(timeout, cancel, picked.bridge.embed(&req, &ctx()))
                    .await;
            out.map(|r| r.map(NonChatOut::Embedding))
        }
        _ => unreachable!("chat-like handled by caller"),
    };
    let duration_ms = started.elapsed().as_millis() as u64;
    let source_json = json!({
        "kind": picked.kind,
        "channel_id": picked.channel_id,
        "name": picked.name,
        "account_id": Value::Null,
    });
    let timeout_json = || {
        let message = format!("测试超时（{}s 未返回）", timeout.as_secs());
        write_test_log(
            state,
            picked,
            &model,
            false,
            504,
            Some(&message),
            &UsageStats::default(),
            duration_ms,
        );
        json!({
            "ok": false, "error": message, "status": 504, "duration_ms": duration_ms,
            "protocol": protocol.as_str(), "source": source_json,
        })
    };
    let cancel_json = || {
        write_test_log(
            state,
            picked,
            &model,
            false,
            499,
            Some("测试已中止"),
            &UsageStats::default(),
            duration_ms,
        );
        json!({
            "ok": false, "error": "测试已中止", "error_code": "cancelled", "status": 499,
            "duration_ms": duration_ms, "protocol": protocol.as_str(), "source": source_json,
        })
    };
    match outcome {
        TimedRun::Cancelled => cancel_json(),
        TimedRun::TimedOut => timeout_json(),
        TimedRun::Done(Err(error)) => {
            let status = error.http_status();
            let message = error.to_string();
            write_test_log(
                state,
                picked,
                &model,
                false,
                status,
                Some(&message),
                &UsageStats::default(),
                duration_ms,
            );
            let mut result = json!({
                "ok": false, "error": message, "status": status, "duration_ms": duration_ms,
                "protocol": protocol.as_str(), "source": source_json,
            });
            if matches!(error, BridgeError::Unsupported(_)) {
                result["error_code"] = json!("unsupported");
            }
            result
        }
        TimedRun::Done(Ok(out)) => {
            let (summary, usage) = match out {
                NonChatOut::Images(value) => (
                    summarize_generated_images(&value, &picked.upstream_model),
                    UsageStats::default(),
                ),
                NonChatOut::Embedding(resp) => (
                    summarize_embeddings(&resp, &picked.upstream_model),
                    embed_usage(&resp),
                ),
            };
            write_test_log(state, picked, &model, true, 200, None, &usage, duration_ms);
            state.usage_tracker.accumulate(
                usage.prompt_tokens,
                usage.completion_tokens,
                0,
                0,
                0,
                0.0,
            );
            let mut value = summary;
            value["ok"] = json!(true);
            value["duration_ms"] = json!(duration_ms);
            value["ttfb_ms"] = json!(duration_ms);
            value["prompt_tokens"] = json!(usage.prompt_tokens);
            value["completion_tokens"] = json!(usage.completion_tokens);
            value["total_tokens"] = json!(usage.total_tokens);
            value["protocol"] = json!(protocol.as_str());
            value["source"] = source_json;
            value
        }
    }
}

fn summarize_embeddings(response: &EmbeddingResponse, upstream_model: &str) -> Value {
    let first = response.data.first();
    let dimension = first.map(|item| item.embedding.len()).unwrap_or(0);
    let preview: Vec<f64> = first
        .map(|item| {
            let mut preview = item.embedding.iter().copied().take(8).collect::<Vec<_>>();
            for value in &mut preview {
                *value = (*value * 1e6).round() / 1e6;
            }
            preview
        })
        .unwrap_or_default();
    json!({
        "count": response.data.len(),
        "dimension": dimension,
        "embedding_preview": preview,
        "upstream_model": if upstream_model.is_empty() { Value::Null } else { json!(upstream_model) },
        "reply": format!("返回 {} 条向量，维度 {dimension}", response.data.len()),
    })
}

fn summarize_generated_images(value: &Value, upstream_model: &str) -> Value {
    let items = value
        .get("data")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let first = items.first();
    let b64 = first
        .and_then(|item| item.get("b64_json"))
        .and_then(Value::as_str);
    let url = first
        .and_then(|item| item.get("url"))
        .and_then(Value::as_str);
    let (mime, width, height) = b64
        .and_then(inspect_base64_image)
        .map(|(mime, width, height)| (mime.to_string(), Some(width), Some(height)))
        .unwrap_or_else(|| ("image/png".to_string(), None, None));
    let image_preview = match (b64, url) {
        (Some(encoded), _) if encoded.len() <= 8 * 1024 * 1024 => {
            Some(format!("data:{mime};base64,{encoded}"))
        }
        (_, Some(link)) if link.starts_with("https://") || link.starts_with("http://") => {
            Some(link.to_string())
        }
        _ => None,
    };
    let revised_prompt = first
        .and_then(|item| item.get("revised_prompt"))
        .and_then(Value::as_str);
    json!({
        "count": items.len(),
        "mime": mime,
        "width": width,
        "height": height,
        "revised_prompt": revised_prompt,
        "image": image_preview,
        "upstream_model": if upstream_model.is_empty() { Value::Null } else { json!(upstream_model) },
        "reply": format!("已生成 {} 张图片（{mime}）", items.len()),
    })
}

fn image_generation_body(model: &str, prompt: &str, size: Option<&str>) -> Value {
    let mut request = json!({
        "model": model,
        "prompt": prompt,
        "n": 1,
    });
    if let Some(size) = size {
        request["size"] = Value::String(size.to_string());
    }
    request
}

fn image_edit_parts(
    model: &str,
    prompt: &str,
    size: Option<&str>,
    references: &[ReferenceImage],
) -> Vec<ImageEditFormPart> {
    let mut parts = vec![
        ImageEditFormPart::Text {
            name: "model".to_string(),
            value: model.to_string(),
        },
        ImageEditFormPart::Text {
            name: "prompt".to_string(),
            value: prompt.to_string(),
        },
        ImageEditFormPart::Text {
            name: "n".to_string(),
            value: "1".to_string(),
        },
    ];
    if let Some(size) = size {
        parts.push(ImageEditFormPart::Text {
            name: "size".to_string(),
            value: size.to_string(),
        });
    }
    for (index, reference) in references.iter().enumerate() {
        let Some((_, payload)) = reference.data_url.split_once(',') else {
            continue;
        };
        let Ok(bytes) = STANDARD.decode(payload.trim()) else {
            continue;
        };
        parts.push(ImageEditFormPart::File {
            name: "image".to_string(),
            filename: reference.filename(index),
            content_type: reference.mime().to_string(),
            data: bytes::Bytes::from(bytes),
        });
    }
    parts
}

fn embed_usage(response: &EmbeddingResponse) -> UsageStats {
    UsageStats {
        prompt_tokens: response.usage.prompt_tokens,
        completion_tokens: 0,
        total_tokens: response
            .usage
            .total_tokens
            .max(response.usage.prompt_tokens),
        ..UsageStats::default()
    }
}

fn inspect_base64_image(payload: &str) -> Option<(&'static str, u32, u32)> {
    let bytes = STANDARD.decode(payload.trim()).ok()?;
    if bytes.len() >= 24 && bytes.starts_with(&[0x89, b'P', b'N', b'G']) {
        let width = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
        let height = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
        return Some(("image/png", width, height));
    }
    if bytes.starts_with(&[0xFF, 0xD8]) {
        return Some(("image/jpeg", 0, 0));
    }
    if bytes.starts_with(b"GIF8") {
        return Some(("image/gif", 0, 0));
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some(("image/webp", 0, 0));
    }
    None
}

/// Structured failure of one pinned plugin-account test item. Always reported
/// inside a 200 response (`data.ok=false` + `error_code`/`http_status`), never
/// as an endpoint-level error.
struct PluginTestFailure {
    error_code: &'static str,
    http_status: u16,
    error: String,
}

impl PluginTestFailure {
    fn new(error_code: &'static str, http_status: u16, error: impl Into<String>) -> Self {
        Self {
            error_code,
            http_status,
            error: error.into(),
        }
    }

    #[cfg(feature = "sqlite-kv")]
    fn internal(error: impl Into<String>) -> Self {
        Self::new("internal_error", 500, error)
    }
}

#[cfg(feature = "sqlite-kv")]
struct PluginAccountTestTarget {
    account_id: String,
    provider: String,
    plugin_version: String,
    target: String,
    model_id: String,
    public_model: String,
    catalog_revision: u16,
    route_version: u64,
    route_available: bool,
    reason_code: String,
    channel_id: String,
    channel_name: String,
    mode: crate::bridge::plugin::PluginRouteMode,
    role: crate::bridge::plugin::PluginRouteRole,
    priority: i64,
    weight: u32,
}

#[allow(clippy::too_many_arguments)]
fn plugin_test_failure_item(
    account_id: &str,
    provider: &str,
    model_id: &str,
    public_model: &str,
    plugin_version: &str,
    route_available: Option<bool>,
    reason_code: Option<&str>,
    failure: PluginTestFailure,
    aborted: bool,
    stream: bool,
    duration_ms: u64,
) -> Value {
    json!({
        "ok": false,
        "http_status": failure.http_status,
        "status": failure.http_status,
        "error": failure.error,
        "error_code": failure.error_code,
        "aborted": aborted,
        "account_id": account_id,
        "provider": provider,
        "model_id": model_id,
        "public_model": public_model,
        "route_available": route_available,
        "reason_code": reason_code,
        "duration_ms": duration_ms,
        "ttfb_ms": Value::Null,
        "reply": "",
        "reasoning": "",
        "upstream_model": "",
        "prompt_tokens": 0,
        "completion_tokens": 0,
        "total_tokens": 0,
        "stream": stream,
        "protocol": "chat_completions",
        "source": {
            "kind": "plugin_account",
            "account_id": account_id,
            "provider": provider,
            "plugin_version": plugin_version,
            "model_id": model_id,
        },
    })
}

#[cfg(feature = "sqlite-kv")]
fn plugin_test_target_failure(
    target: &PluginAccountTestTarget,
    failure: PluginTestFailure,
    aborted: bool,
    stream: bool,
    duration_ms: u64,
) -> Value {
    plugin_test_failure_item(
        &target.account_id,
        &target.provider,
        &target.model_id,
        &target.public_model,
        &target.plugin_version,
        Some(target.route_available),
        Some(target.reason_code.as_str()),
        failure,
        aborted,
        stream,
        duration_ms,
    )
}

/// Build the exact pinned binding for one plugin account test. The binding is
/// derived from the account's own catalog, source lock and current route
/// network snapshot (same route eligibility predicate as dispatch); when the
/// model is not routable yet (draft/未发布) the test is still allowed and
/// reports the truthful `route_available=false` + `reason_code`, mirroring the
/// admin diagnostic "test before enabling" convention.
#[cfg(feature = "sqlite-kv")]
async fn prepare_plugin_account_target(
    state: &AppState,
    account_id: &str,
    provider: &str,
    model_id: &str,
    public_model: Option<&str>,
) -> Result<PluginAccountTestTarget, PluginTestFailure> {
    use crate::bridge::plugin::{PluginRouteMode, PluginRouteRole};
    let runtime_ready = state.plugin_transport.ready();
    let store = state.alert_store.clone();
    let account_id_owned = account_id.to_string();
    let provider_owned = provider.to_string();
    let model_id_owned = model_id.to_string();
    let public_model_owned = public_model.map(str::to_string);
    let task = tokio::task::spawn_blocking(
        move || -> Result<PluginAccountTestTarget, PluginTestFailure> {
            use crate::plugin_package::account_registry::{Refusal, Registry, Status};
            let registry = Registry::with_runtime(&store, runtime_ready).map_err(|_| {
                PluginTestFailure::internal("Plugin account registry is unavailable")
            })?;
            let account = match registry.get(&account_id_owned) {
                Ok(account) => account,
                Err(error) => {
                    return Err(match error.downcast_ref::<Refusal>() {
                        Some(Refusal::NotFound) => PluginTestFailure::new(
                            "account_not_found",
                            404,
                            "Plugin account was not found",
                        ),
                        Some(Refusal::Input) => PluginTestFailure::new(
                            "invalid_account_id",
                            400,
                            "Invalid plugin account id",
                        ),
                        _ => PluginTestFailure::internal("Could not read plugin account"),
                    });
                }
            };
            if !provider_owned.is_empty() && provider_owned.as_str() != account.source_lock.id() {
                return Err(PluginTestFailure::new(
                    "provider_mismatch",
                    400,
                    "provider does not match the plugin account source lock",
                ));
            }
            if account.status != Status::PreEnrolled {
                return Err(PluginTestFailure::new(
                    "account_revoked",
                    409,
                    "Plugin account is revoked",
                ));
            }
            let catalog = serde_json::to_value(registry.catalog(&account.id).map_err(|_| {
                PluginTestFailure::internal("Could not read plugin account catalog")
            })?)
            .map_err(|_| PluginTestFailure::internal("Could not encode plugin account catalog"))?;
            let staged = catalog["model_ids"]
                .as_array()
                .map(|rows| {
                    rows.iter()
                        .filter_map(Value::as_str)
                        .any(|id| id == model_id_owned.as_str())
                })
                .unwrap_or(false);
            if !staged {
                return Err(PluginTestFailure::new(
                    "model_not_found",
                    404,
                    "Model is not staged in the plugin account catalog",
                ));
            }
            let approved_alias = catalog["approved_aliases"].as_array().and_then(|rows| {
                rows.iter()
                    .find(|row| row["model_id"].as_str() == Some(model_id_owned.as_str()))
                    .and_then(|row| row["alias"].as_str())
                    .map(str::to_string)
            });
            let public_model = public_model_owned
                .filter(|value| !value.is_empty())
                .or(approved_alias)
                .unwrap_or_else(|| model_id_owned.clone());
            let network =
                serde_json::to_value(registry.route_network().map_err(|_| {
                    PluginTestFailure::internal("Could not read plugin route network")
                })?)
                .map_err(|_| {
                    PluginTestFailure::internal("Could not encode plugin route network")
                })?;
            let candidate = network["models"].as_array().and_then(|models| {
                models
                    .iter()
                    .find(|model| {
                        model["public_model"]
                            .as_str()
                            .is_some_and(|name| name.eq_ignore_ascii_case(&public_model))
                    })
                    .and_then(|model| model["candidates"].as_array())
                    .and_then(|candidates| {
                        candidates.iter().find(|candidate| {
                            candidate["account_id"].as_str() == Some(account.id.as_str())
                                && candidate["model_id"].as_str() == Some(model_id_owned.as_str())
                        })
                    })
            });
            let (
                route_available,
                reason_code,
                route_version,
                channel_id,
                channel_name,
                mode,
                role,
                priority,
                weight,
            ) = match candidate {
                Some(row) => {
                    let route_available = row["eligible"].as_bool().unwrap_or(false);
                    let reason_code = if route_available {
                        "eligible".to_string()
                    } else {
                        row["reason"]
                            .as_str()
                            .unwrap_or("publication_blocked")
                            .to_string()
                    };
                    let mode = match row["mode"].as_str() {
                        Some("single_key") => PluginRouteMode::SingleKey,
                        Some("upstream_managed") => PluginRouteMode::UpstreamManaged,
                        _ => PluginRouteMode::Ordinary,
                    };
                    let role = match row["role"].as_str() {
                        Some("backup") => PluginRouteRole::Backup,
                        _ => PluginRouteRole::Primary,
                    };
                    (
                        route_available,
                        reason_code,
                        row["route_version"].as_u64().unwrap_or(0),
                        row["channel_id"]
                            .as_str()
                            .unwrap_or("model_test")
                            .to_string(),
                        row["channel_name"]
                            .as_str()
                            .unwrap_or("model_test")
                            .to_string(),
                        mode,
                        role,
                        row["priority"].as_i64().unwrap_or(0),
                        u32::try_from(row["weight"].as_u64().unwrap_or(1)).unwrap_or(1),
                    )
                }
                None => {
                    let preflight_reason = catalog["route_preflight"]
                        .as_array()
                        .and_then(|rows| {
                            rows.iter().find(|row| {
                                row["model_id"].as_str() == Some(model_id_owned.as_str())
                            })
                        })
                        .and_then(|row| row["reason"].as_str())
                        .unwrap_or("model_not_approved");
                    // The model has an eligible alias, but the requested
                    // public_model is not one of the account's approved aliases.
                    let reason_code = if preflight_reason == "eligible" {
                        "alias_binding_missing".to_string()
                    } else {
                        preflight_reason.to_string()
                    };
                    (
                        false,
                        reason_code,
                        catalog["route_version"].as_u64().unwrap_or(0),
                        "model_test".to_string(),
                        "model_test".to_string(),
                        PluginRouteMode::Ordinary,
                        PluginRouteRole::Primary,
                        0,
                        1,
                    )
                }
            };
            Ok(PluginAccountTestTarget {
                account_id: account.id.clone(),
                provider: account.source_lock.id().to_string(),
                plugin_version: account.source_lock.version().to_string(),
                target: account.source_lock.target().to_string(),
                model_id: model_id_owned,
                public_model,
                catalog_revision: u16::try_from(catalog["catalog_revision"].as_u64().unwrap_or(0))
                    .unwrap_or(0),
                route_version,
                route_available,
                reason_code,
                channel_id,
                channel_name,
                mode,
                role,
                priority,
                weight,
            })
        },
    );
    match task.await {
        Ok(result) => result,
        Err(_) => Err(PluginTestFailure::internal(
            "Plugin account test task failed",
        )),
    }
}

#[cfg(feature = "sqlite-kv")]
fn plugin_bridge_error_fields(error: &BridgeError) -> (&'static str, u16, bool, String) {
    let message = error.to_string();
    match error {
        BridgeError::Timeout { .. } => ("plugin_timeout", 504, false, message),
        BridgeError::UpstreamStatus { status, .. } => {
            ("upstream_http_error", *status, false, message)
        }
        BridgeError::UpstreamDecode(text) if text.contains("plugin route account") => {
            ("plugin_account_unavailable", 503, false, message)
        }
        BridgeError::UpstreamDecode(_) => ("plugin_decode_error", 502, false, message),
        BridgeError::Config(_)
        | BridgeError::InvalidUpstreamConfig(_)
        | BridgeError::InvalidUpstreamCredentials(_) => {
            ("plugin_config_error", 502, false, message)
        }
        BridgeError::Transport(_) => ("plugin_transport_error", 502, false, message),
        BridgeError::ConnectBeforeSend(_) => ("plugin_unavailable", 503, false, message),
        BridgeError::StreamAborted => ("plugin_aborted", 499, true, message),
        BridgeError::AuthError(_) => ("plugin_auth_error", 502, false, message),
        BridgeError::RateLimited => ("plugin_rate_limited", 429, false, message),
        BridgeError::ModelNotFound(_) => ("upstream_model_not_found", 404, false, message),
        BridgeError::AllAccountsFailed(_) => ("plugin_all_failed", 502, false, message),
        BridgeError::AccountBusy(_) => ("plugin_busy", 503, false, message),
        BridgeError::Unsupported(_) => ("plugin_unsupported", 501, false, message),
    }
}

/// Execute one pinned plugin-account test through the real plugin transport.
/// Never retries or rotates accounts: the answer is about this exact account.
#[cfg(feature = "sqlite-kv")]
#[allow(clippy::too_many_arguments)]
async fn run_plugin_account_test(
    state: &AppState,
    account_id: &str,
    provider: &str,
    model_id: &str,
    public_model: Option<&str>,
    prompt: &str,
    system_text: Option<&str>,
    reasoning_effort: Option<&str>,
    stream: bool,
    timeout: Duration,
) -> Value {
    let fallback_public = public_model.unwrap_or(model_id).to_string();
    let target =
        match prepare_plugin_account_target(state, account_id, provider, model_id, public_model)
            .await
        {
            Ok(target) => target,
            Err(failure) => {
                return plugin_test_failure_item(
                    account_id,
                    provider,
                    model_id,
                    &fallback_public,
                    "",
                    None,
                    None,
                    failure,
                    false,
                    stream,
                    0,
                );
            }
        };
    if !state.plugin_transport.ready() {
        return plugin_test_target_failure(
            &target,
            PluginTestFailure::new("runner_unavailable", 503, "Plugin runner is not ready"),
            false,
            stream,
            0,
        );
    }
    let binding = crate::bridge::plugin::PluginRouteBinding {
        public_model: target.public_model.clone(),
        model_id: target.model_id.clone(),
        account_id: target.account_id.clone(),
        plugin_id: target.provider.clone(),
        plugin_version: target.plugin_version.clone(),
        target: target.target.clone(),
        catalog_revision: target.catalog_revision,
        route_version: target.route_version,
        channel_id: target.channel_id.clone(),
        channel_name: target.channel_name.clone(),
        mode: target.mode,
        role: target.role,
        priority: target.priority,
        weight: target.weight,
    };
    let bridge: Arc<dyn Bridge> = Arc::new(crate::bridge::plugin::PluginBridge::new(
        state.plugin_transport.clone(),
        binding,
    ));
    let mut messages: Vec<ChatMessage> = Vec::new();
    if let Some(system) = system_text {
        messages.push(ChatMessage {
            role: Role::System,
            content: Some(system.to_string()),
            content_blocks: None,
            name: None,
            tool_call_id: None,
            tool_calls: None,
            reasoning: None,
        });
    }
    messages.push(ChatMessage {
        role: Role::User,
        content: Some(prompt.to_string()),
        content_blocks: None,
        name: None,
        tool_call_id: None,
        tool_calls: None,
        reasoning: None,
    });
    let req = ChatFormat {
        model: target.model_id.clone(),
        messages,
        tools: None,
        max_tokens: None,
        temperature: None,
        top_p: None,
        stream,
        top_k: None,
        stop: None,
        tool_choice: None,
        reasoning_effort: reasoning_effort.map(str::to_string),
        web_search_options: None,
        extra: None,
    };
    let ctx = BridgeContext::new(
        uuid::Uuid::new_v4().to_string(),
        target.public_model.clone(),
    );
    let started = Instant::now();
    let outcome = tokio::time::timeout(timeout, execute(bridge, req, ctx, stream)).await;
    let duration_ms = started.elapsed().as_millis() as u64;
    let source = json!({
        "kind": "plugin_account",
        "account_id": &target.account_id,
        "provider": &target.provider,
        "plugin_version": &target.plugin_version,
        "target": &target.target,
        "model_id": &target.model_id,
        "public_model": &target.public_model,
    });
    match outcome {
        Ok(Ok(out)) => json!({
            "ok": true,
            "http_status": 200,
            "status": 200,
            "error": Value::Null,
            "error_code": Value::Null,
            "aborted": false,
            "account_id": &target.account_id,
            "provider": &target.provider,
            "model_id": &target.model_id,
            "public_model": &target.public_model,
            "route_available": target.route_available,
            "reason_code": &target.reason_code,
            "duration_ms": duration_ms,
            "ttfb_ms": out.ttfb_ms,
            "reply": out.reply,
            "reasoning": out.reasoning,
            "upstream_model": out.upstream_model,
            "prompt_tokens": out.usage.prompt_tokens,
            "completion_tokens": out.usage.completion_tokens,
            "total_tokens": out.usage.total_tokens,
            "stream": stream,
            "protocol": "chat_completions",
            "source": source,
        }),
        Ok(Err(error)) => {
            let (error_code, http_status, aborted, message) = plugin_bridge_error_fields(&error);
            plugin_test_failure_item(
                &target.account_id,
                &target.provider,
                &target.model_id,
                &target.public_model,
                &target.plugin_version,
                Some(target.route_available),
                Some(target.reason_code.as_str()),
                PluginTestFailure::new(error_code, http_status, message),
                aborted,
                stream,
                duration_ms,
            )
        }
        Err(_) => plugin_test_target_failure(
            &target,
            PluginTestFailure::new(
                "plugin_timeout",
                504,
                format!("测试超时（{}s 未返回）", timeout.as_secs()),
            ),
            false,
            stream,
            duration_ms,
        ),
    }
}

/// Non-SQLite-KV builds have no plugin route transport: every pinned account
/// test reports a structured 503 instead of failing the endpoint.
#[cfg(not(feature = "sqlite-kv"))]
#[allow(clippy::too_many_arguments)]
async fn run_plugin_account_test(
    _state: &AppState,
    account_id: &str,
    provider: &str,
    model_id: &str,
    public_model: Option<&str>,
    _prompt: &str,
    _system_text: Option<&str>,
    _reasoning_effort: Option<&str>,
    stream: bool,
    _timeout: Duration,
) -> Value {
    plugin_test_failure_item(
        account_id,
        provider,
        model_id,
        public_model.unwrap_or(model_id),
        "",
        None,
        None,
        PluginTestFailure::new(
            "plugin_account_unavailable",
            503,
            "Plugin account routes are unavailable in this build",
        ),
        false,
        stream,
        0,
    )
}

/// POST /api/models/test/batch — pinned plugin-account batch connectivity test.
/// Each item is executed independently; per-item HTTP status, error code and
/// abort flag are reported, and a failed item never disables a model.
pub async fn handle_model_test_batch(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<ModelTestBatchRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    if body.items.is_empty() || body.items.len() > MAX_BATCH_TEST_ITEMS {
        return Err(error_response(
            &format!("items 数量须在 1..={MAX_BATCH_TEST_ITEMS} 之间"),
            StatusCode::BAD_REQUEST,
        ));
    }
    let timeout = match parse_timeout_secs(body.timeout_secs.as_ref()) {
        Ok(timeout) => timeout,
        Err(message) => return Err(error_response(&message, StatusCode::BAD_REQUEST)),
    };
    let prompt = body
        .prompt
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(DEFAULT_PROMPT)
        .to_string();
    let system_text = body
        .system_prompt
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    let stream = body.stream;
    let tasks = body.items.into_iter().enumerate().map(|(index, item)| {
        let state = state.clone();
        let prompt = prompt.clone();
        let system_text = system_text.clone();
        async move {
            let account_id = item.account_id.trim().to_string();
            let provider = item
                .provider
                .as_deref()
                .map(str::trim)
                .unwrap_or("")
                .to_string();
            let model_id = item
                .model_id
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .or_else(|| {
                    item.model
                        .as_deref()
                        .map(str::trim)
                        .filter(|value| !value.is_empty())
                })
                .unwrap_or("")
                .to_string();
            let public_model = item
                .public_model
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .unwrap_or(model_id.as_str())
                .to_string();
            let mut result = if account_id.is_empty() || model_id.is_empty() {
                plugin_test_failure_item(
                    &account_id,
                    &provider,
                    &model_id,
                    &public_model,
                    "",
                    None,
                    None,
                    PluginTestFailure::new(
                        "invalid_request",
                        400,
                        "account_id 与 model_id 不能为空",
                    ),
                    false,
                    stream,
                    0,
                )
            } else {
                run_plugin_account_test(
                    &state,
                    &account_id,
                    &provider,
                    &model_id,
                    item.public_model
                        .as_deref()
                        .map(str::trim)
                        .filter(|value| !value.is_empty()),
                    &prompt,
                    system_text.as_deref(),
                    None,
                    stream,
                    timeout,
                )
                .await
            };
            if let Some(object) = result.as_object_mut() {
                object.insert("index".to_string(), json!(index));
            }
            result
        }
    });
    let mut results: Vec<Value> = futures::stream::iter(tasks)
        .buffer_unordered(BATCH_TEST_CONCURRENCY)
        .collect()
        .await;
    results.sort_by_key(|row| row["index"].as_u64().unwrap_or(u64::MAX));
    let ok_count = results
        .iter()
        .filter(|row| row["ok"].as_bool() == Some(true))
        .count();
    Ok(Json(json!({
        "success": true,
        "data": {
            "ok": ok_count == results.len(),
            "total": results.len(),
            "ok_count": ok_count,
            "failed_count": results.len() - ok_count,
            "results": results,
        }
    })))
}

fn model_test_error_code(error: &BridgeError) -> Option<&'static str> {
    let BridgeError::UpstreamStatus {
        status: 429,
        parsed: Some(parsed),
        ..
    } = error
    else {
        return None;
    };
    (parsed.code.as_deref() == Some("routing_cooldown")).then_some("routing_cooldown")
}

/// 一次测试的结构化产出。
struct TestOutcome {
    reply: String,
    reasoning: String,
    upstream_model: String,
    usage: UsageStats,
    ttfb_ms: Option<u64>,
}

/// 流式：边收边累积，记录首字延迟；非流式：一次性读回。
async fn execute(
    bridge: Arc<dyn Bridge>,
    req: ChatFormat,
    ctx: BridgeContext,
    stream: bool,
) -> Result<TestOutcome, BridgeError> {
    if !stream {
        let started = Instant::now();
        let resp = bridge.chat(&req, &ctx).await?;
        return Ok(TestOutcome {
            reply: resp.message.content_str().to_string(),
            reasoning: resp.message.reasoning.clone().unwrap_or_default(),
            upstream_model: resp.model,
            usage: resp.usage,
            ttfb_ms: Some(started.elapsed().as_millis() as u64),
        });
    }

    let started = Instant::now();
    let mut s = bridge.chat_stream(&req, &ctx).await?;
    let mut reply = String::new();
    let mut reasoning = String::new();
    let mut ttfb_ms: Option<u64> = None;
    let mut usage = UsageStats::default();
    let mut upstream_model = req.model.clone();
    while let Some(item) = s.next().await {
        let chunk = item?;
        if !chunk.model.is_empty() {
            upstream_model = chunk.model.clone();
        }
        let has_delta = chunk.delta.content.is_some() || chunk.delta.reasoning.is_some();
        if ttfb_ms.is_none() && has_delta {
            ttfb_ms = Some(started.elapsed().as_millis() as u64);
        }
        if let Some(c) = chunk.delta.content {
            reply.push_str(&c);
        }
        if let Some(r) = chunk.delta.reasoning {
            reasoning.push_str(&r);
        }
        if let Some(u) = chunk.usage {
            usage = u;
        }
    }
    Ok(TestOutcome {
        reply,
        reasoning,
        upstream_model,
        usage,
        ttfb_ms,
    })
}

/// 解析测试出口并构造出口 Client。
///
/// - 空 → `Ok(None)`：渠道默认直连；
/// - `direct` → 强制直连（显式无代理）；
/// - `pool`（旧轮询档）→ 报错并提示改用 `pool:<id>`；
/// - `pool:<id>` / `node:<id>` / 代理 URL → 经 `proxy_pool` 解析后建 client。
fn test_client_override(
    raw: Option<&str>,
    timeout: Duration,
) -> Result<Option<Arc<reqwest::Client>>, String> {
    let Some(raw) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    if raw.eq_ignore_ascii_case("direct") {
        return build_test_http_client(None, timeout).map(Some);
    }
    if raw.eq_ignore_ascii_case("pool") {
        return Err(
            "测试出口「pool」已下线（轮询档随账号池移除）：请用 pool:<id> 指定具体代理条目"
                .to_string(),
        );
    }
    let spec =
        normalize_proxy_spec(Some(raw)).expect("非空 raw 归一后必为 Some（direct 已在上方返回）");
    let resolved = crate::proxy_pool::resolve_proxy(Some(&spec))
        .map_err(|e| format!("测试出口解析失败：{e}"))?;
    build_test_http_client(resolved.as_deref(), timeout).map(Some)
}

/// 构造 OpenAI Responses 形状的最小请求体（system → `instructions`）。
fn responses_request(model: &str, prompt: &str, instructions: Option<&str>) -> Value {
    let mut body = json!({
        "model": model,
        "input": prompt,
        "stream": false,
    });
    if let Some(sys) = instructions {
        body["instructions"] = Value::String(sys.to_string());
    }
    body
}

/// Responses 透传执行：非流式 JSON 回包 → 统一 [`TestOutcome`]。
async fn execute_responses(
    bridge: Arc<dyn Bridge>,
    payload: Value,
    ctx: BridgeContext,
) -> Result<TestOutcome, BridgeError> {
    let started = Instant::now();
    match bridge.responses_passthrough(&payload, false, &ctx).await? {
        ResponsesPassthrough::Json(value) => Ok(responses_outcome(value, started.elapsed())),
        ResponsesPassthrough::Stream(_) => Err(BridgeError::Config(
            "responses 测试不支持流式回包（已请求非流式）".to_string(),
        )),
    }
}

/// 从 Responses JSON 回包提取回复 / 用量 / 上游模型名。
fn responses_outcome(value: Value, elapsed: Duration) -> TestOutcome {
    let reply = value
        .get("output_text")
        .and_then(Value::as_str)
        .map(str::to_string)
        .or_else(|| {
            let mut text = String::new();
            if let Some(items) = value.get("output").and_then(Value::as_array) {
                for item in items {
                    if let Some(content) = item.get("content").and_then(Value::as_array) {
                        for part in content {
                            if let Some(t) = part.get("text").and_then(Value::as_str) {
                                text.push_str(t);
                            }
                        }
                    }
                }
            }
            (!text.is_empty()).then_some(text)
        })
        .unwrap_or_default();
    let mut usage = UsageStats::default();
    if let Some(u) = value.get("usage") {
        usage.prompt_tokens = u.get("input_tokens").and_then(Value::as_u64).unwrap_or(0);
        usage.completion_tokens = u.get("output_tokens").and_then(Value::as_u64).unwrap_or(0);
        usage.total_tokens = u
            .get("total_tokens")
            .and_then(Value::as_u64)
            .unwrap_or(usage.prompt_tokens + usage.completion_tokens);
    }
    TestOutcome {
        reply,
        reasoning: String::new(),
        upstream_model: value
            .get("model")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
        usage,
        ttfb_ms: Some(elapsed.as_millis() as u64),
    }
}

/// 选来源：钉渠道 > 自动（第一条匹配的启用渠道）。
fn pick_source(
    state: &AppState,
    provider: &str,
    model: &str,
    body: &ModelTestRequest,
    client_override: Option<Arc<reqwest::Client>>,
    timeout: Duration,
) -> Result<Picked, String> {
    // ① 钉渠道
    if let Some(id) = body
        .channel_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let channel = state
            .channel_store
            .get(id)
            .ok_or_else(|| format!("渠道 {id} 不存在"))?;
        // 账号型渠道：渠道本身无凭证，账号池已下线，不能再落到账号
        if channel.channel_type == ChannelType::Account {
            return Err(format!(
                "渠道「{}」是账号型渠道（账号池已下线），请改选具体渠道",
                channel.name
            ));
        }
        return pick_channel(&channel, provider, model, client_override, timeout);
    }

    // ② 自动：第一条匹配的启用渠道
    let channel = state
        .channel_store
        .list()
        .into_iter()
        .find(|ch| channel_matches(ch, provider, model));
    if let Some(channel) = channel {
        return pick_channel(&channel, provider, model, client_override, timeout);
    }
    Err("该模型在此提供商下没有可用渠道（启用且模型在白名单内）".to_string())
}

fn channel_matches(channel: &Channel, provider: &str, model: &str) -> bool {
    channel.is_enabled()
        && channel.channel_type.supports_direct_model_test()
        && channel.channel_type.as_str() == provider
        && channel
            .effective_models()
            .iter()
            .any(|m| m.as_str().eq_ignore_ascii_case(model))
}

fn pick_channel(
    channel: &Channel,
    provider: &str,
    model: &str,
    client_override: Option<Arc<reqwest::Client>>,
    timeout: Duration,
) -> Result<Picked, String> {
    if !channel_matches(channel, provider, model) {
        return Err(format!(
            "渠道「{}」不可用于该模型（未启用 / 类型不符 / 模型不在白名单）",
            channel.name
        ));
    }
    let key = crate::api::openai::first_usable_key(channel);
    let http: Arc<reqwest::Client> = match client_override {
        Some(client) => client,
        None => build_test_http_client(None, timeout)?,
    };
    let bridge: Arc<dyn Bridge> = match channel.channel_type {
        ChannelType::OpenaiCompatible => crate::bridge::openai::make_bridge_with_quirks(
            &channel.base_url,
            &key,
            http.as_ref(),
            channel.quirks.clone(),
        ),
        ChannelType::Anthropic => crate::bridge::anthropic::make_bridge_with_quirks(
            &channel.base_url,
            &key,
            http.as_ref(),
            channel.quirks.clone(),
        ),
        ChannelType::Gemini => crate::bridge::gemini::make_bridge_with_quirks(
            &channel.base_url,
            &key,
            http.as_ref(),
            channel.quirks.clone(),
        ),
        ChannelType::Zai => crate::bridge::zai::make_bridge_with_quirks(
            &channel.base_url,
            &key,
            http.as_ref(),
            channel.quirks.clone(),
        ),
        ChannelType::Vertex => crate::bridge::gemini::make_vertex_bridge_with_quirks(
            &channel.base_url,
            &channel.quirks.vertex_project,
            &channel.quirks.vertex_location,
            &key,
            http.as_ref(),
            channel.quirks.clone(),
        )?,
        // Cloudflare / 账号型渠道（account，存量类型）等不支持对话测试
        other => return Err(format!("渠道类型 {} 暂不支持对话测试", other.as_str())),
    };
    // 渠道级模型映射：上游真名 = 映射后的名字（与探活 / 数据面同口径）
    let upstream_model = channel
        .resolve_channel_mapping(model)
        .unwrap_or_else(|| model.to_string());
    Ok(Picked {
        kind: "channel",
        channel_id: channel.id.clone(),
        name: channel.name.clone(),
        bridge,
        upstream_model,
        base_url: channel.base_url.clone(),
        secret: key,
        client: http,
    })
}

/// 测试请求落日志（`key_id = "model_test"`）：管理员不计费，只留可追溯记录。
#[allow(clippy::too_many_arguments)]
fn write_test_log(
    state: &AppState,
    picked: &Picked,
    model: &str,
    ok: bool,
    status_code: u16,
    error: Option<&str>,
    usage: &UsageStats,
    latency_ms: u64,
) {
    let log = crate::log::RequestLog {
        user_id: None,
        key_id: Some("model_test".to_string()),
        channel_id: Some(picked.channel_id.clone()),
        channel_name: Some(picked.name.clone()),
        // 供应商（与数据面同口径）：取渠道协议族。
        provider: crate::api::openai::resolve::provider_of_channel_id(state, &picked.channel_id),
        model: model.to_string(),
        origin_model: Some(model.to_string()),
        input_tokens: usage.prompt_tokens,
        output_tokens: usage.completion_tokens,
        cost: 0,
        station_charge_unconfirmed: false,
        channel_cost: 0,
        channel_cost_known: false,
        latency_ms,
        status_code,
        error_msg: error.map(|e| e.chars().take(500).collect()),
        ip: None,
        client_name: crate::api::client_id::SELF_CLIENT.to_string(),
        client_version: String::new(),
        request_id: None,
        candidate_channels: Vec::new(),
        cache_hit: false,
        conversation: None,
        filtered_channels: Vec::new(),
        selected_channel: ok.then(|| picked.channel_id.clone()),
        debug: None,
        first_response_ms: None,
        attempts: 1,
        sensitive_hits: Vec::new(),
        phase: String::new(),
        route_config: None,
        route_truncated: 0,
        attempt_details: Vec::new(),
        attempt_details_truncated: 0,
        account_skips: Vec::new(),
        ..crate::log::RequestLog::direct_upstream()
    };
    if let Err(e) = state.log_store.requests.add(log) {
        tracing::warn!("model_test request log write failed: {e}");
    }
    crate::metrics::global().record_request(
        model,
        &picked.channel_id,
        if ok { "ok" } else { "error" },
        latency_ms,
    );
    if ok {
        crate::metrics::global().record_tokens(model, "prompt", usage.prompt_tokens);
        crate::metrics::global().record_tokens(model, "completion", usage.completion_tokens);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_explicit_upstream_429_cooldown_has_a_model_test_code() {
        let upstream = |status, code: &str| BridgeError::UpstreamStatus {
            status,
            message: "An upstream message in any language".into(),
            parsed: Some(Box::new(crate::bridge::UpstreamErrorView {
                kind: None,
                message: None,
                code: Some(code.into()),
                param: None,
            })),
            wire: crate::bridge::UpstreamWire::OpenAI,
            retry_after: None,
        };
        assert_eq!(
            model_test_error_code(&upstream(429, "routing_cooldown")),
            Some("routing_cooldown")
        );
        assert_eq!(
            model_test_error_code(&upstream(429, "insufficient_quota")),
            None
        );
        assert_eq!(
            model_test_error_code(&upstream(503, "routing_cooldown")),
            None
        );
        assert_eq!(
            model_test_error_code(&BridgeError::upstream_status(429, "routing_cooldown")),
            None
        );
    }

    #[test]
    fn protocol_parse_defaults_to_chat_completions() {
        assert_eq!(
            TestProtocol::parse(None).unwrap(),
            TestProtocol::ChatCompletions
        );
        assert_eq!(
            TestProtocol::parse(Some("")).unwrap(),
            TestProtocol::ChatCompletions
        );
        assert_eq!(
            TestProtocol::parse(Some("chat_completions")).unwrap(),
            TestProtocol::ChatCompletions
        );
        assert_eq!(
            TestProtocol::parse(Some("responses")).unwrap(),
            TestProtocol::Responses
        );
        assert_eq!(
            TestProtocol::parse(Some("anthropic")).unwrap(),
            TestProtocol::Anthropic
        );
        assert_eq!(
            TestProtocol::parse(Some(" chat ")).unwrap(),
            TestProtocol::ChatCompletions
        );
        assert_eq!(
            TestProtocol::parse(Some("Messages")).unwrap(),
            TestProtocol::Anthropic
        );
        assert!(TestProtocol::parse(Some("bogus")).is_err());
    }

    #[test]
    fn proxy_spec_normalization() {
        assert_eq!(normalize_proxy_spec(None), None);
        assert_eq!(normalize_proxy_spec(Some("  ")), None);
        assert_eq!(normalize_proxy_spec(Some("direct")), None);
        // 旧轮询档 `pool` 的报错在 test_client_override（需要 AppState，单测不覆盖）；
        // 归一函数本身只做透传，不会把它翻译成任何引用形态。
        assert_eq!(normalize_proxy_spec(Some("pool")), Some("pool".to_string()));
        assert_eq!(
            normalize_proxy_spec(Some("pool:abc")),
            Some("pool:abc".to_string())
        );
        assert_eq!(
            normalize_proxy_spec(Some("node:n1")),
            Some("pool:n1".to_string())
        );
        assert_eq!(
            normalize_proxy_spec(Some("http://127.0.0.1:8080")),
            Some("http://127.0.0.1:8080".to_string())
        );
    }

    #[test]
    fn responses_request_shape() {
        let body = responses_request("gpt-5", "hi", Some("be nice"));
        assert_eq!(body["model"], "gpt-5");
        assert_eq!(body["input"], "hi");
        assert_eq!(body["stream"], false);
        assert_eq!(body["instructions"], "be nice");
        let no_sys = responses_request("m", "p", None);
        assert!(no_sys.get("instructions").is_none());
    }

    #[test]
    fn responses_outcome_extracts_text_and_usage() {
        let v = serde_json::json!({
            "model": "gpt-5",
            "output": [{ "content": [
                { "type": "output_text", "text": "hello " },
                { "type": "output_text", "text": "world" }
            ] }],
            "usage": { "input_tokens": 3, "output_tokens": 5, "total_tokens": 8 }
        });
        let out = responses_outcome(v, std::time::Duration::from_millis(12));
        assert_eq!(out.reply, "hello world");
        assert_eq!(out.upstream_model, "gpt-5");
        assert_eq!(out.usage.prompt_tokens, 3);
        assert_eq!(out.usage.completion_tokens, 5);
        assert_eq!(out.usage.total_tokens, 8);
    }

    #[test]
    fn timeout_secs_defaults_and_bounds_follow_a2a() {
        assert_eq!(parse_timeout_secs(None).unwrap(), Duration::from_secs(180));
        assert_eq!(
            parse_timeout_secs(Some(&serde_json::Value::Null)).unwrap(),
            Duration::from_secs(180)
        );
        assert_eq!(
            parse_timeout_secs(Some(&serde_json::json!(10))).unwrap(),
            Duration::from_secs(10)
        );
        assert_eq!(
            parse_timeout_secs(Some(&serde_json::json!(600))).unwrap(),
            Duration::from_secs(600)
        );
        assert_eq!(
            parse_timeout_secs(Some(&serde_json::json!(" 45 "))).unwrap(),
            Duration::from_secs(45)
        );
        for invalid in [
            serde_json::json!(9),
            serde_json::json!(601),
            serde_json::json!(0),
            serde_json::json!(-1),
            serde_json::json!(10.5),
            serde_json::json!(true),
            serde_json::json!(""),
            serde_json::json!("abc"),
            serde_json::json!([10]),
        ] {
            assert!(
                parse_timeout_secs(Some(&invalid)).is_err(),
                "should reject timeout_secs={invalid}"
            );
        }
    }

    #[test]
    fn request_accepts_timeout_secs_and_a2a_reasoning_alias() {
        let parsed: ModelTestRequest = serde_json::from_value(serde_json::json!({
            "provider": "openai_compatible",
            "model": "gpt-test",
            "reasoning": "high",
            "timeout_secs": 90,
        }))
        .unwrap();
        assert_eq!(parsed.reasoning_effort.as_deref(), Some("high"));
        assert_eq!(parsed.timeout_secs, Some(serde_json::json!(90)));
        assert_eq!(
            parse_timeout_secs(parsed.timeout_secs.as_ref()).unwrap(),
            Duration::from_secs(90)
        );
    }

    #[test]
    fn request_accepts_a2a_test_id_field() {
        // 前端后台任务以 test_id 标记每次探测，后端解析后用于在途取消，不再忽略。
        let parsed: ModelTestRequest = serde_json::from_value(serde_json::json!({
            "provider": "openai_compatible",
            "model": "gpt-test",
            "prompt": "1 355 2 354",
            "stream": false,
            "protocol": "chat_completions",
            "timeout_secs": 180,
            "test_id": "a2a-style-test-id",
            "account_id": "acc-1",
        }))
        .expect("A2A test_id field should deserialize");
        assert_eq!(parsed.provider, "openai_compatible");
        assert_eq!(parsed.prompt.as_deref(), Some("1 355 2 354"));
        assert!(!parsed.stream);
        assert_eq!(parsed.test_id.as_deref(), Some("a2a-style-test-id"));
        assert_eq!(parsed.protocol.as_deref(), Some("chat_completions"));
    }

    #[test]
    fn request_accepts_test_id_images_and_size() {
        let parsed: ModelTestRequest = serde_json::from_value(serde_json::json!({
            "provider": "openai_compatible",
            "model": "gpt-image-1",
            "protocol": "images_generations",
            "size": "1024x1024",
            "test_id": "mt-task-1-slot-0",
        }))
        .unwrap();
        assert_eq!(parsed.test_id.as_deref(), Some("mt-task-1-slot-0"));
        assert_eq!(parsed.size.as_deref(), Some("1024x1024"));
        assert!(parsed.images.is_none());
    }

    #[test]
    fn unsupported_protocols_are_identifiable_errors() {
        for raw in ["gemini", "rerank", "decisions", "systemone", "tts"] {
            let err = TestProtocol::parse(Some(raw)).unwrap_err();
            assert!(
                err.contains(raw) && err.contains("不支持的测试协议"),
                "unsupported protocol error should be explicit: {err}"
            );
        }
    }

    #[test]
    fn non_chat_protocols_parse_with_aliases() {
        for alias in ["images", "openai_images", "Images_Generations"] {
            assert_eq!(
                TestProtocol::parse(Some(alias)).unwrap(),
                TestProtocol::ImagesGenerations
            );
        }
        for alias in ["images_edits", "edit", "image_edit"] {
            assert_eq!(
                TestProtocol::parse(Some(alias)).unwrap(),
                TestProtocol::ImagesEdits
            );
        }
        assert_eq!(
            TestProtocol::parse(Some("embeddings")).unwrap(),
            TestProtocol::Embeddings
        );
        assert!(!TestProtocol::ImagesGenerations.is_chat_like());
        assert!(!TestProtocol::Embeddings.is_chat_like());
        assert!(TestProtocol::Responses.is_chat_like());
    }

    #[test]
    fn image_size_and_reference_validation() {
        assert_eq!(parse_image_size(None).unwrap(), None);
        assert_eq!(parse_image_size(Some("auto")).unwrap(), None);
        assert_eq!(
            parse_image_size(Some("1024x768")).unwrap(),
            Some("1024x768".to_string())
        );
        assert!(parse_image_size(Some("1024")).is_err());
        assert!(parse_image_size(Some("0x100")).is_err());
        assert!(parse_image_size(Some("9999x100")).is_err());
        let data = "data:image/png;base64,iVBORw0KGgo=";
        let refs = parse_reference_images(Some(&json!([data, { "image_url": data }]))).unwrap();
        assert_eq!(refs.len(), 2);
        assert_eq!(refs[0].filename(0), "reference-0.png");
        assert!(parse_reference_images(Some(&json!(["https://x/y.png"]))).is_err());
        assert!(parse_reference_images(Some(&json!([data, data, data, data, data]))).is_err());
    }

    #[test]
    fn non_chat_summaries_report_real_fields() {
        let png_1x1: [u8; 24] =
            *b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01";
        let encoded = Base64.encode(png_1x1);
        let summary = summarize_generated_images(
            &json!({ "data": [{ "b64_json": encoded, "revised_prompt": "rp" }] }),
            "img-upstream",
        );
        assert_eq!(summary["count"], 1);
        assert_eq!(summary["mime"], "image/png");
        assert_eq!(summary["width"], 1);
        assert_eq!(summary["height"], 1);
        assert_eq!(summary["revised_prompt"], "rp");
        assert_eq!(summary["upstream_model"], "img-upstream");
        assert!(summary["image"]
            .as_str()
            .unwrap()
            .starts_with("data:image/png;base64,"));

        let emb = summarize_embeddings(
            &EmbeddingResponse {
                data: vec![crate::bridge::EmbeddingObject {
                    index: 0,
                    embedding: (1..=12).map(|v| v as f64 / 3.0).collect(),
                }],
                usage: crate::bridge::EmbeddingUsage {
                    prompt_tokens: 5,
                    total_tokens: 5,
                },
            },
            "embed-upstream",
        );
        assert_eq!(emb["dimension"], 12);
        assert_eq!(emb["count"], 1);
        assert_eq!(emb["embedding_preview"].as_array().unwrap().len(), 8);
        assert_eq!(emb["upstream_model"], "embed-upstream");
    }

    #[tokio::test]
    async fn cancel_registry_notifies_in_flight_and_cleans_up_on_drop() {
        let guard = register_model_test_cancel(Some("cancel-positive-1")).unwrap();
        assert!(terminate_model_test("cancel-positive-1"));
        assert!(!terminate_model_test("cancel-nonexistent-id"));
        let run = run_with_budget_and_cancel(Duration::from_secs(60), &guard.inner, async {
            tokio::time::sleep(Duration::from_secs(30)).await;
            Ok::<(), BridgeError>(())
        });
        assert!(matches!(run.await, TimedRun::Cancelled));
        drop(guard);
        assert!(
            !terminate_model_test("cancel-positive-1"),
            "dropped guard must unregister test_id"
        );
    }

    #[tokio::test]
    async fn uncancelled_run_completes_normally_and_unknown_terminate_is_false() {
        let guard = register_model_test_cancel(Some("cancel-negative-1")).unwrap();
        assert!(!terminate_model_test("cancel-negative-other"));
        let run = run_with_budget_and_cancel(Duration::from_secs(5), &guard.inner, async {
            Ok::<u32, BridgeError>(42)
        });
        match run.await {
            TimedRun::Done(Ok(v)) => assert_eq!(v, 42),
            _ => panic!("expected normal completion"),
        }
        drop(guard);
        assert!(!terminate_model_test("cancel-negative-1"));
    }
}
