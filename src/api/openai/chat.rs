use super::*;
// attempt_provider（attempt 明细的 provider 回退）与 provider_of_channel_id
// （请求日志 provider 列的反查）都定义在 resolve，chat 的 failover 16 处调用
// 点里有 8 处在这——不带这条 mod 级 use 就是 E0425。
use super::resolve::{
    attempt_provider, is_key_auth_failure, provider_of_channel_id, recover_rejected_key,
    resolve_failure_channel_id, resolve_log_provider, resolve_scoped_bridges_with_affinity,
    select_chat_key_bridge, verify_api_key_catalog, verify_api_key_for_call, KeyScopeFilter,
};
use crate::api::common::extract_client_ip;
use crate::bridge::{tool_repair, Bridge, BridgeContext, ChatFormat};
use crate::channel::ChannelStore;
use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    response::{
        sse::{Event, KeepAlive, Sse},
        IntoResponse, Response,
    },
    Json,
};
use futures::StreamExt;
use serde_json::Value;
use std::convert::Infallible;
use std::hash::{BuildHasher, Hasher};
use std::sync::Arc;

/// 构建本次请求的尝试计划：主模型候选在前，异源模型候选在后。
///
/// 破甲总开关或异源开关关闭时，计划与既有候选列表逐字相同（零行为变化，
/// 且零额外分配——候选标签借用调用方的 model/cfg，不逐候选克隆 String）。
/// 异源候选按 (模型名, 渠道 id) 去重：fallback 与主模型同名、或 fallback
/// 列表自身重复时，不重复追加同一渠道（防配置笔误导致同渠道重复尝试）。
///
/// `pub(crate)`：anthropic `/v1/messages` 端点复用同一计划构建（两协议同口径，
/// 避免两份 fallback 逻辑漂移）。
pub(crate) fn build_attempt_plan<'a>(
    state: &AppState,
    model: &'a str,
    candidates: Vec<BridgeCandidate>,
    provider_filter: Option<&[String]>,
    key_scope: Option<&KeyScopeFilter>,
    needs: crate::channel::routing_policy::RequestNeeds,
    cfg: &'a crate::purge::PurgeSettings,
) -> Vec<(&'a str, BridgeCandidate)> {
    let _phase = crate::metrics::sample_gateway_phase(crate::metrics::GatewayPhase::PlanAssemble);
    let mut plan: Vec<(&'a str, BridgeCandidate)> = candidates
        .into_iter()
        .map(|candidate| (model, candidate))
        .collect();
    if cfg.enabled && cfg.cross_source_fallback {
        for fallback in &cfg.fallback_models {
            // 与主模型同口径：未定价的异源模型不进入候选（B09 防免费用量）
            if ensure_model_priced(state, fallback).is_err() {
                continue;
            }
            let extra = super::resolve_bridges_with_affinity_needs_scope(
                state,
                fallback,
                None,
                provider_filter,
                key_scope,
                None,
                needs,
            );
            for candidate in extra {
                let cid = candidate.1.as_deref();
                let duplicate = plan.iter().any(|(label, (_, pc, _, _))| {
                    *label == fallback.as_str() && pc.as_deref() == cid
                });
                if duplicate {
                    continue;
                }
                plan.push((fallback.as_str(), candidate));
            }
        }
    }
    // 重试上限：单请求最多尝试多少个候选（含首轮）。只在破甲总开关打开时
    // 截断——关闭时保持既有「候选列表全跑」（零行为变化）。
    if cfg.enabled {
        let cap = cfg.retry_limit.max(1) as usize;
        plan.truncate(cap);
    }
    plan
}

/// #28 并发多路发车：一路已备好的渠道路由分支（渠道 / 上游名 / 该渠道专用请求体）。
#[derive(Clone)]
struct PreparedParallelBranch {
    bridge: Arc<dyn Bridge>,
    cid: String,
    ch_ref: crate::channel::Channel,
    upstream: String,
    attempt_req: Arc<ChatFormat>,
    /// 路由排除 / 插件绑定版本复核（dispatch 前 guard 用）
    plan_model: String,
    hit_target: Option<String>,
}

/// #28 并发多路发车结果，由既有顺序 failover 循环消费：
/// 胜者在到达它的那一轮复用已建好的流（计费/护栏/日志走既有成功路径一次），
/// 竞速过的其他候选不再顺序重发（失败已记账，取消不记失败）；未竞速候选
/// （稳定单 Key / upstream_managed / 异源 fallback）仍按既有顺序 failover 兜底。
struct ParallelRaceOutcome {
    racing_label: String,
    /// (channel_id, hit_target)：插件账号候选的合成 Channel id 按
    /// route_version 编码，同一账号不同 model_id 共享 channel_id → 需带 target 才唯一。
    raced_keys: std::collections::HashSet<(String, Option<String>)>,
    winner_cid: Option<String>,
    winner_bridge: Option<Arc<dyn Bridge>>,
    winner_stream: Option<crate::bridge::ChatChunkStream>,
}

/// 记一次真实失败分支的渠道失败（被取消的分支不会走到这里）。
fn record_parallel_branch_failure(
    state: &AppState,
    branch: &PreparedParallelBranch,
    error: &crate::bridge::BridgeError,
    session_id: Option<&str>,
) {
    let reason = error.to_string();
    let failure_type = ChannelStore::classify_bridge_error(error);
    state.channel_store.record_channel_failure(
        &branch.cid,
        Some(&branch.upstream),
        failure_type,
        &reason,
        session_id,
    );
}

/// Bound the combined dispatch and planning reasons, rather than only each
/// source independently, and keep the existing omitted-count semantics.
fn cap_chat_filtered_channels(filtered: &mut Vec<crate::log::FilteredChannel>) -> usize {
    let cap = crate::log::ROUTE_REPLAY_MAX_FILTERED;
    let omitted = filtered.len().saturating_sub(cap);
    filtered.truncate(cap);
    omitted
}

/// 从桥接错误提取 Retry-After 秒数（P1）：上游 429/503 常带 `Retry-After`
/// 头（`capture_upstream_error_http` 已解析进 BridgeError::UpstreamStatus
/// .retry_after，见 bridge/mod.rs 的 parse_retry_after）。无该字段返回 0。
pub(crate) fn bridge_error_retry_after_secs(e: &crate::bridge::BridgeError) -> u64 {
    upstream_retry_after(e).unwrap_or(0)
}

pub(crate) fn upstream_retry_after(e: &crate::bridge::BridgeError) -> Option<u64> {
    match e {
        crate::bridge::BridgeError::UpstreamStatus { retry_after, .. } => {
            retry_after.map(|d| d.as_secs())
        }
        _ => None,
    }
}

/// One same-channel retry across the request, only on typed pre-send failures.
pub(crate) fn request_only_retry(
    error: &crate::bridge::BridgeError,
    budget: &crate::api::failover::FailoverBudget,
) -> bool {
    matches!(error, crate::bridge::BridgeError::ConnectBeforeSend(_))
        && budget.reserve_same_channel_retry()
}

/// Only replay typed connect failures or an explicit 503 overload with a short
/// Retry-After. An unknown acceptance, a quota failure, or a stream error is
/// not evidence that it is safe to re-send an inference request.
pub(crate) fn in_place_retry_delay(
    error: &crate::bridge::BridgeError,
    explicit_single: bool,
) -> Option<std::time::Duration> {
    use std::time::Duration;
    match error {
        crate::bridge::BridgeError::ConnectBeforeSend(_) => Some(Duration::ZERO),
        crate::bridge::BridgeError::UpstreamStatus {
            retry_after: Some(delay),
            ..
        } if explicit_single
            && *delay <= Duration::from_secs(5)
            && super::resolve::is_transient_overload(error) =>
        {
            // Give an overloaded channel a little breathing room even if it
            // asked for an immediate retry. Never shorten a provider's delay.
            Some((*delay).max(Duration::from_millis(250)))
        }
        _ => None,
    }
}

pub(crate) async fn retry_protected_channel(
    error: &crate::bridge::BridgeError,
    budget: &crate::api::failover::FailoverBudget,
    explicit_single: bool,
) -> bool {
    if matches!(error, crate::bridge::BridgeError::ConnectBeforeSend(_)) {
        return request_only_retry(error, budget);
    }
    let Some(delay) = in_place_retry_delay(error, explicit_single) else {
        return false;
    };
    if budget.remaining() <= delay || !budget.reserve_same_channel_retry() {
        return false;
    }
    tokio::time::sleep(delay).await;
    true
}

/// Avoid replaying work whose acceptance is unknown. Skip to a different
/// provider only if the bridge never applied to this request.
pub(crate) fn request_only_stops_failover(error: &crate::bridge::BridgeError) -> bool {
    !matches!(error, crate::bridge::BridgeError::Unsupported(_))
}

pub(crate) fn request_only_key_failure(error: &crate::bridge::BridgeError) -> bool {
    use crate::bridge::BridgeError;
    match error {
        BridgeError::AuthError(_) | BridgeError::InvalidUpstreamCredentials(_) => true,
        BridgeError::UpstreamStatus { status: 401, .. } => true,
        BridgeError::UpstreamStatus {
            status: 400 | 402 | 403,
            parsed: Some(parsed),
            ..
        } => matches!(
            parsed.code.as_deref(),
            Some(
                "invalid_api_key"
                    | "api_key_revoked"
                    | "api_key_quota_exceeded"
                    | "key_quota_exceeded"
            )
        ),
        _ => false,
    }
}

pub(crate) fn with_retry_after(mut response: Response, secs: Option<u64>) -> Response {
    if let Some(secs) = secs {
        if let Ok(value) = axum::http::HeaderValue::from_str(&secs.to_string()) {
            response
                .headers_mut()
                .insert(axum::http::header::RETRY_AFTER, value);
        }
    }
    response
}

/// The channel attempt count is unchanged; this counts only credential
/// switches within that attempt, without including any credential identifiers.
fn same_channel_key_notice(key_attempts: usize) -> Option<String> {
    (key_attempts > 1).then(|| format!("Same-channel credential switches: {}", key_attempts - 1))
}

/// 同渠道瞬态过载 503 的有界短重试（审计 P1-2/F2）。
///
/// 返回 `true` = 已等待并应重发**同一候选**；`false` = 不重试（非过载 /
/// 次数用尽 / failover 预算不足）。只识别 503 high demand/overloaded/
/// UNAVAILABLE（[`super::resolve::is_transient_overload`]）——429/401/402
/// 与已出流的错误一律不在此重试。等待时间自然计入 [`FailoverBudget`]。
async fn retry_transient_overload_in_place(
    e: &crate::bridge::BridgeError,
    retries_used: &mut u32,
    failover_budget: &crate::api::failover::FailoverBudget,
    cid: Option<&str>,
    label: &str,
) -> bool {
    use super::resolve::{
        is_transient_overload, transient_overload_retry_delay, TRANSIENT_OVERLOAD_MAX_RETRIES,
    };
    if *retries_used >= TRANSIENT_OVERLOAD_MAX_RETRIES || !is_transient_overload(e) {
        return false;
    }
    let retry_after = bridge_error_retry_after_secs(e);
    // 抖动只用于固定节奏（1s/3s）；上游给了 Retry-After 就听上游的。
    let jitter_ms = if retry_after > 0 {
        0
    } else {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| u64::from(d.subsec_nanos()) % 251)
            .unwrap_or(0)
    };
    let delay = transient_overload_retry_delay(*retries_used, retry_after, jitter_ms);
    if failover_budget.remaining() < delay {
        return false;
    }
    *retries_used += 1;
    tracing::warn!(
        "transient overload 503 on channel {cid:?}: {label} in-place retry {}/{} after {}ms \
         (service-level high demand, not a channel failure): {e}",
        *retries_used,
        TRANSIENT_OVERLOAD_MAX_RETRIES,
        delay.as_millis()
    );
    tokio::time::sleep(delay).await;
    true
}

/// Do not expose empty startup frames before a result that commits the stream.
pub(super) async fn guard_chat_prelude(
    mut stream: crate::bridge::ChatChunkStream,
) -> Result<crate::bridge::ChatChunkStream, crate::bridge::BridgeError> {
    use crate::bridge::BridgeError;
    const MAX_STARTUP_FRAMES: usize = 64;
    const MAX_STARTUP_BYTES: usize = 256 * 1024;
    let mut buffered = Vec::new();
    let mut metadata_bytes = 0usize;
    loop {
        let frame = stream.next().await.ok_or(BridgeError::StreamAborted)??;
        if frame.starts_response() {
            buffered.push(Ok(frame));
            let tail = crate::bridge::idle_timeout_stream(stream);
            return Ok(Box::pin(futures::stream::iter(buffered).chain(tail)));
        }
        // Only empty content/usage metadata is retained here. Bound the
        // total memory and number of ready frames polled before an await.
        metadata_bytes = metadata_bytes
            .saturating_add(frame.id.len())
            .saturating_add(frame.model.len());
        if buffered.len() >= MAX_STARTUP_FRAMES || metadata_bytes > MAX_STARTUP_BYTES {
            return Err(BridgeError::StreamAborted);
        }
        buffered.push(Ok(frame));
    }
}

fn pinned_route_conflict() -> Response {
    openai_error_response(
        "provider_route_conflict",
        "This request needs model rewriting; use the unqualified model ID",
        StatusCode::BAD_REQUEST,
    )
    .into_response()
}

/// POST /v1/chat/completions - 聊天补全
///
/// 使用 Bridge/Hub 模式分发请求，参考 aisix 的 chat_completions 处理流程：
/// 1. 认证 → 2. 解析 ChatFormat → 3. Hub 分发 Bridge → 4. 调用 Bridge::chat/chat_stream
pub(crate) async fn handle_chat_completions(
    State(state): State<AppState>,
    headers: HeaderMap,
    connect: Option<axum::extract::ConnectInfo<std::net::SocketAddr>>,
    ingress_start: Option<axum::Extension<crate::server_planes::ChatIngressStart>>,
    Json(mut body): Json<Value>,
) -> Response {
    let request_start = std::time::Instant::now();
    if let Some(axum::Extension(crate::server_planes::ChatIngressStart(started))) = ingress_start {
        crate::metrics::record_chat_ingress(request_start.duration_since(started));
    }
    let auth_phase =
        crate::metrics::sample_gateway_phase(crate::metrics::GatewayPhase::ChatAuthPreflight);
    let request_id = format!("req-{}", uuid::Uuid::new_v4());
    // 真实来源 IP：信任头优先（开关开时），否则回落 TCP 对端。
    // 只读头会让直连部署（无反代）的所有请求 IP 为空——线上请求日志
    // ip 列整列空白就是这个缺口（与登录路径 admin::auth 同口径合并）。
    let client_ip = extract_client_ip(&headers).or_else(|| connect.map(|c| c.0.ip().to_string()));
    // 客户端识别（只读请求头；不改转发/计费行为）
    let client = crate::api::client_id::identify(&headers);

    let model = match body.get("model").and_then(|m| m.as_str()) {
        Some(m) => m.to_string(),
        // 缺省模型回落（对齐 A2A `defaultModel`）：只在请求**完全没带** model 时
        // 生效；显式空串仍按缺失处理（与改造前一致）。
        None => match crate::config::default_model() {
            fallback if !fallback.is_empty() => fallback,
            _ => {
                return openai_error_response(
                    "invalid_model",
                    "Missing model field",
                    StatusCode::BAD_REQUEST,
                )
                .into_response()
            }
        },
    };

    // 长度闸门：超长模型名在进日志/报表/近似匹配前挡掉（对齐 A2A MAX_MODEL_CHARS）。
    if let Err(e) = ensure_model_len(&model) {
        return e.into_response();
    }

    // Check identity before reading the catalog for a possible qualified name.
    let qualified = if super::provider_prefix::might_be_qualified(&state, &model) {
        if let Err(error) = verify_api_key_catalog(&state, &headers) {
            return error.into_response();
        }
        super::provider_prefix::classify(&state, &model)
    } else {
        None
    };
    let (pinned_provider, model) = match qualified {
        Some((provider, canonical)) => {
            if let Some(input_model) = body.get_mut("model") {
                *input_model = Value::String(canonical.to_string());
            }
            (Some(provider), canonical.to_string())
        }
        None => (None, model),
    };

    // 完整鉴权：校验状态/过期/模型白名单/额度/IP（参照 new-api token.go）。
    // 真实模型调用：额外核对并预占 Key 用量限额（租约随请求持有，流式随流存活）。
    let (api_key, mut usage_lease) = match verify_api_key_for_call(&state, &headers, &model) {
        Ok(v) => v,
        Err(e) => return e.into_response(),
    };

    // 网络层闸门：管理员关闭网络层时拒绝转发（管理面不受影响）
    if let Err(resp) = crate::api::admin::network::network_layer_gate(&state) {
        return *resp;
    }

    drop(auth_phase);
    let rate_phase =
        crate::metrics::sample_gateway_phase(crate::metrics::GatewayPhase::ChatRateLimit);

    // 限流检查（功能 3）：鉴权后、推理前
    let rate_bundle = match state
        .rate_limiter
        .check(
            &api_key.id,
            &model,
            api_key.user_id.as_deref(),
            client_ip.as_deref(),
        )
        .await
    {
        Ok(b) => b,
        Err(e) => {
            let retry_after = e.retry_after_secs().unwrap_or(60);
            return openai_error_response(
                "rate_limit_exceeded",
                &format!("Rate limit exceeded. Retry after {} seconds.", retry_after),
                StatusCode::TOO_MANY_REQUESTS,
            )
            .into_response();
        }
    };

    drop(rate_phase);
    let route_phase =
        crate::metrics::sample_gateway_phase(crate::metrics::GatewayPhase::ChatRoutePreflight);

    // 校验用户分组模型权限并解析计费分组（问题 5）
    let billing_group = match check_group_model_permission(&state, &api_key, &model) {
        Ok(g) => g,
        Err(e) => return e.into_response(),
    };

    // B09：前置校验模型定价——未配置价格的模型拒绝请求，避免免费用量
    if let Err(e) = ensure_model_priced(&state, &model) {
        return e.into_response();
    }
    if pinned_provider.is_some_and(|provider| {
        !super::provider_prefix::authorized(&state, &api_key, &billing_group, provider, &model)
    }) {
        return openai_error_response(
            "model_not_found",
            "Provider-qualified chat model is unavailable",
            StatusCode::NOT_FOUND,
        )
        .into_response();
    }
    // 破甲控制台：进入转发链路的请求计入响应总数（进程内计数）
    let mut purge_cfg = state
        .purge
        .snapshot_for_group(state.user_group_store.purge_enabled(&billing_group));
    crate::purge::record_response();

    // 阶段2：亲和性 session 标识——优先 body.user 字段（OpenAI SDK 常见透传），
    // 否则用 api_key 所属 user_id，保证同用户会话粘到同一渠道（保留上游 KV 缓存）
    let session_id: Option<String> = body
        .get("user")
        .and_then(|u| u.as_str())
        .map(String::from)
        .or_else(|| api_key.user_id.clone());

    // B06：获取候选渠道列表（priority/weight 排序），失败时逐个 failover。
    // 阶段2：带亲和性选取——粘性窗口内命中渠道置顶
    // Phase1-B 路由回放：开关开启时随选路捕获过滤原因/策略快照（关闭=零分配）
    let mut route_capture = if crate::config::route_replay_enabled() {
        Some(crate::api::openai::RouteCapture::new())
    } else {
        None
    };
    // #40 §1 接缝（会话型端点）：从请求体推出能力需求（tools/images/video）
    // 供选路能力过滤——chat 侧 messages 列表 + 顶层 tools/tool_choice
    let body_needs = super::needs::from_chat_body(&body);
    // 图片兼容上下文（#7）：按快照裁决 describe/switch（switch 命中时把
    // routing_model 换成视觉模型——选路用视觉模型，销售计费仍用请求名；
    // 视觉模型未定价时 build 内自动降级回原模型）。压缩在每轮尝试发送前做。
    let image_ctx =
        crate::image_compat::RequestImageContext::build(&state, &model, body_needs.images);
    if pinned_provider.is_some()
        && !matches!(
            image_ctx.decision(),
            crate::image_compat::VisionDecision::Keep
        )
    {
        return pinned_route_conflict();
    }
    let sales_model = model;
    let mut model = image_ctx.routing_model(&sales_model);
    // 特殊路由（compact/title）：识别 + 改写 body.model；命中后选路用新模型。
    // 位置必须在鉴权/分组/定价校验之后——校验对象是用户请求的 source 模型
    // （与 image switch 先校验 source 再换 routing_model 同款语义）。
    // 日志留痕：模型改写优先于视觉裁决（两者同时出现时以改写为准）。
    let mut special_route = crate::route_special::vision_trace(&image_ctx);
    if let Some(rewrite) = crate::route_special::apply_chat_request(&client, &headers, &mut body) {
        if pinned_provider.is_some() {
            return pinned_route_conflict();
        }
        model = rewrite.target.clone();
        special_route = Some(crate::route_special::rewrite_trace(&rewrite));
        // 目标模型同样要求已定价（与普通请求同口径），未定价则拒绝而非免费用量。
        if let Err(e) = ensure_model_priced(&state, &model) {
            return e.into_response();
        }
    }
    let provider_filter = api_key.provider_filter();
    let key_scope = KeyScopeFilter::for_api_key(&api_key);
    let candidates = resolve_scoped_bridges_with_affinity(
        &state,
        &model,
        session_id.as_deref(),
        provider_filter.as_deref(),
        route_capture.as_mut(),
        body_needs,
        pinned_provider,
        key_scope.as_ref(),
    );
    if candidates.is_empty() {
        // C2：no_bridge 早退也写请求日志（此前这条 503 完全无日志行）。
        // 带可解释过滤摘要（explain_failure_filters 不依赖 route_replay）；
        // 计价：没有上游调用，不产生用量。
        let routing_model = routing_model_for(&state.model_mapper, &model);
        let log = no_bridge_log(
            &state,
            &api_key,
            &model,
            &routing_model,
            provider_filter.as_deref(),
            &request_id,
            client_ip.as_deref(),
            &client,
            request_start,
            special_route.clone(),
        );
        state.log_store.record_request(log);
        return no_bridge_error().into_response();
    }

    drop(route_phase);
    let normalize_phase =
        crate::metrics::sample_gateway_phase(crate::metrics::GatewayPhase::ChatNormalizePreflight);

    let is_stream = body
        .get("stream")
        .and_then(|s| s.as_bool())
        .unwrap_or(false);

    // 响应缓存键（仅非流式）：必须在 chat_req 构建前算好——chat_req 会把
    // tools/tool_choice/extra 等透传字段 take 出 body，键投影必须看到原始
    // 请求体。P1 性能：64 位哈希替代整棵请求子树字符串做 key
    // （见 response_cache_key 注释）。
    let cache_key = if is_stream {
        None
    } else {
        Some(format!(
            "{}:{}",
            purge_cfg.enabled,
            response_cache_key(&api_key.id, &model, &body)
        ))
    };

    // 解析消息列表
    let messages = parse_messages_with_dev(
        body.get("messages"),
        state.gateway_prompt.snapshot().developer_role_compat,
    )
    .unwrap_or_default();
    if messages.is_empty() {
        return openai_error_response(
            "invalid_messages",
            "No valid messages",
            StatusCode::BAD_REQUEST,
        )
        .into_response();
    }

    // 出站指纹脱敏（对照 Agent2API sanitizeBlacklistFingerprints）**不在这里做**：
    // provider 作用域要按「即将发送的那一家」判定（A2A `send_body` 同口径），而此处
    // 选渠道尚未发生 —— 见两处 failover 循环里的 `sanitize_messages_for_provider`。

    // 构建 ChatFormat
    // 系统提示词注入（对照 Agent2API「设置 → 网关 → 系统提示词」）：
    // passthrough 不动（零开销）；custom 替换 / append 追加网关提示词；
    // 按模型覆盖优先于全局设置（AIGX 入口只有模型名，故按模型挂）
    let gateway_prompt = state.gateway_prompt.snapshot();
    let mut messages = match crate::prompt::apply_prompt_for(&model, &messages, &gateway_prompt) {
        Some(injected) => injected,
        None => messages,
    };

    // 提供商覆盖层的 pre_purge 快照（两处 failover 循环按「这一家」重套判据用）：
    // 仅在配置了提供商覆盖表时才付出这次 clone 成本，默认路径零额外分配。
    // 快照点必须在 purge 之前——purge 非幂等（structured/skill 向 user 消息
    // 追加文本），提供商层重套要从未治理的消息重建。
    let pre_purge_messages = if gateway_prompt.providers.is_empty() {
        None
    } else {
        Some(messages.clone())
    };

    // 破甲控制台：请求治理（system 归一化 / 死区词改写 / 结构化提示 / 技能注入）
    if pinned_provider.is_some() && purge_cfg.cross_source_fallback {
        // Keep input/output guards, but never discard a refusal in order to
        // retry it elsewhere or silently append a different model.
        Arc::make_mut(&mut purge_cfg).cross_source_fallback = false;
    }
    let purge_applied = crate::purge::apply_request(&mut messages, &purge_cfg, &model);
    if purge_applied.skill_hit {
        crate::purge::record_skill_hit();
    }
    if messages.is_empty() {
        return openai_error_response(
            "invalid_messages",
            "No valid messages after purge normalization",
            StatusCode::BAD_REQUEST,
        )
        .into_response();
    }

    let mut chat_req = ChatFormat {
        model: model.clone(),
        messages,
        // 透传字段 take 接管：tools 原本 `arr.to_vec()` 深拷贝整棵 schema
        // 树（工具定义可达数百 KB），tool_choice/web_search_options 原本
        // `.cloned()` 再深拷贝——body 在此之后不再被读取（缓存键已在
        // is_stream 下方按原口径提前算好），take 把所有权零拷贝移交
        // ChatFormat，build_body 侧仅剩最后一跳序列化。
        tools: match body.get_mut("tools").map(std::mem::take) {
            Some(Value::Array(arr)) => Some(arr),
            _ => None,
        },
        max_tokens: body
            .get("max_tokens")
            .and_then(|v| v.as_u64())
            .map(|v| u32::try_from(v).unwrap_or(u32::MAX)),
        temperature: body.get("temperature").and_then(|v| v.as_f64()),
        top_p: body.get("top_p").and_then(|v| v.as_f64()),
        stream: is_stream,
        top_k: None,
        stop: body.get("stop").and_then(|s| s.as_array()).map(|arr| {
            arr.iter()
                .filter_map(|s| s.as_str().map(String::from))
                .collect()
        }),
        tool_choice: body.get_mut("tool_choice").map(std::mem::take),
        reasoning_effort: crate::purge::clamp_reasoning(
            body.get("reasoning_effort")
                .and_then(|v| v.as_str())
                .map(String::from)
                .or_else(|| state.model_mapper.reasoning_for(&model)),
            &purge_cfg,
        ),
        web_search_options: body.get_mut("web_search_options").map(std::mem::take),
        // 透传白名单字段：这些是 OpenAI 协议标准参数，缓存键已认识它们
        // （presence_penalty/frequency_penalty/seed/response_format），但此前
        // extra: None 恒丢弃，导致不同 seed/response_format 的请求命中同一缓存
        // 且效果相同。通过 extra 承载，build_body 会合并进请求体。
        // stream_options 仅流式有意义（include_usage 终帧），非流式不提取。
        extra: {
            let mut obj = serde_json::Map::new();
            for k in [
                "response_format",
                "seed",
                "presence_penalty",
                "frequency_penalty",
                "n",
                "parallel_tool_calls",
                "logit_bias",
                "max_completion_tokens",
                "service_tier",
            ] {
                if let Some(v) = body.get_mut(k) {
                    let v = std::mem::take(v);
                    if !v.is_null() {
                        obj.insert(k.to_string(), v);
                    }
                }
            }
            if is_stream {
                if let Some(v) = body.get_mut("stream_options") {
                    let v = std::mem::take(v);
                    if !v.is_null() {
                        obj.insert("stream_options".to_string(), v);
                    }
                }
            }
            if obj.is_empty() {
                None
            } else {
                Some(Value::Object(obj))
            }
        },
    };

    // 护栏（输入侧，默认关闭）：总开关关闭时只做一次 Arc 快照读取，出站字节
    // 逐字节不变。命中词表时按策略处置：
    // - reject：直接返回标准错误；
    // - degrade（默认）：同账号换中性提示词原地重发一次（不罚账号不换账号），
    //   并触发降级状态机（到次日 00:00 UTC+8，触发不续期，可手动解除）。
    //   降级期内请求直接携带中性提示词，不再先撞一次规则。
    let guardrail = crate::guardrail::snapshot();
    if guardrail.enabled() && guardrail.input_enabled() {
        let degrade_active = crate::guardrail::degrade::active();
        match guardrail.decide_input(&chat_req.messages, degrade_active) {
            crate::guardrail::InputDecision::Allow { messages: None } => {}
            crate::guardrail::InputDecision::Allow {
                messages: Some(rewritten),
            } => {
                // 降级期：system 已换成中性提示词
                chat_req.messages = rewritten;
            }
            crate::guardrail::InputDecision::Reject { reason } => {
                tracing::warn!("guardrail: input rejected: {reason}");
                return openai_error_response(
                    "content_blocked",
                    &format!("Request blocked by guardrail: {reason}"),
                    StatusCode::BAD_REQUEST,
                )
                .into_response();
            }
            crate::guardrail::InputDecision::Degrade { reason, messages } => {
                // 首次命中：触发降级（触发不续期），本次请求换中性提示词重发一次
                let until = crate::guardrail::degrade::trigger();
                tracing::warn!(
                    "guardrail: input degraded to neutral prompt ({reason}), retry same account; degrade until {until}"
                );
                chat_req.messages = messages;
            }
        }
    }

    // 图片兼容数据面（#7，guardrail 之后、计费预留之前，一次请求只做一遍）：
    // - describe：把图片块替换为辅助识图文本（调上游，须在计费估算前完成，
    //   预留按改写后的消息估）；
    // - 压缩：内联大图缩边重编码（纯 CPU，spawn_blocking）。
    // 失败一律保留原样不阻断；两步都做在 chat_req.messages 上，failover
    // 每轮复用（识图结果随请求缓存语义由上游自行处理，压缩结果有 LRU）。
    if image_ctx.has_images {
        let changed = image_ctx
            .prepare_attempt(&state, &mut chat_req.messages)
            .await;
        if changed {
            tracing::debug!("image_compat: chat request image processing applied");
        }
    }

    // R4 性能：请求体从这里起用 `Arc` 共享 —— 估算、failover 守卫、流计费
    // 快照都只 clone 指针；failover 各轮默认共享同一个请求体，仅当模型映射/提供商
    // 覆盖层要改字段时才按需克隆（见循环内 `needs_owned`）。guardrail/image 的原地
    // 改写在上面，之后不再有 `&mut chat_req`。
    let chat_req = Arc::new(chat_req);

    // 出站脱敏的作用域是 provider。作用域为空时，脱敏结果只依赖消息内容与角色，
    // 对所有候选完全一致 —— 预先在共享基座上做一次，failover 各轮直接复用，
    // 不再逐候选克隆整包对话（这是重试路径上最大的深拷贝来源）。作用域非空时
    // 各 provider 结果可能不同，退回下面的「按候选拥有副本」路径。
    let sanitize_enabled = crate::config::sanitize_fingerprints_enabled();
    let sanitize_globally = sanitize_enabled && crate::sanitize::providers_is_empty();
    let base_req: Arc<ChatFormat> = if sanitize_globally {
        let mut sanitized = (*chat_req).clone();
        crate::sanitize::sanitize_messages_for_provider("", &mut sanitized.messages);
        Arc::new(sanitized)
    } else {
        Arc::clone(&chat_req)
    };

    let ctx = BridgeContext::new(request_id.clone(), model.clone()).with_client_headers(
        headers
            .iter()
            .filter_map(|(name, value)| value.to_str().ok().map(|v| (name.as_str(), v))),
    );

    // 在途请求登记：管理员可在日志页看到这条请求并终止它。
    // guard 在函数返回时 drop → 自动注销（成功 / 失败 / 客户端断连三条路径都覆盖）。
    //
    // `cancel_signal` 会被挂到响应流上：管理员点「终止」时置位，
    // GuardedStream::poll_next 立刻返回 None 收尾，上游连接随流 drop 断开。
    let (_inflight_id, inflight_guard) = state.inflight.begin(
        model.clone(),
        is_stream,
        api_key.user_id.clone(),
        Some(api_key.id.clone()),
    );
    let cancel_signal = inflight_guard.cancel_signal();
    // 非流式请求没有可中断的流：终止只在流式路径生效（登记仍然保留，
    // 管理员至少能看到「这条非流式请求还在跑」）。

    // P1：配额预留/结算两段式——在请求发起前预留预估费用，
    // 请求完成后按实际 token 结算，多预留的部分归还。
    // 估算：prompt 用 token 计数器精确估算；completion 跟随请求 max_tokens
    // （未指定时保守默认 256，上限 4096 防止恶意超大 max_tokens 占满配额）。
    // P1 性能：BPE 估算（纯 CPU，每 64KB 切片一次正则编码）移到阻塞线程
    // 池执行，避免每请求阻塞 tokio worker 数毫秒到数十毫秒；R4：估算接口
    // 收 `Arc`，不再为估算深拷贝整包请求。
    drop(normalize_phase);
    let estimated_prompt_tokens = {
        let estimate_sample =
            crate::metrics::sample_gateway_phase(crate::metrics::GatewayPhase::PromptEstimate);
        let count = if let Some(inline) =
            crate::token_estimate::try_inline_short_chat_prompt(&model, &chat_req)
        {
            inline
        } else {
            let model = model.clone();
            let req = Arc::clone(&chat_req);
            if estimate_sample.is_some() {
                crate::token_estimate::count_chat_prompt_blocking_arc_sampled(model, req).await
            } else {
                crate::token_estimate::count_chat_prompt_blocking_arc(model, req).await
            }
        };
        u64::from(count)
    };
    let estimated_completion_tokens = chat_req.max_tokens.unwrap_or(256).clamp(256, 4096) as u64;
    let reservation = match reserve_usage(
        &state,
        &api_key,
        &request_id,
        &sales_model,
        &model,
        &billing_group,
        estimated_prompt_tokens,
        estimated_completion_tokens,
    ) {
        Ok(r) => r,
        Err(e) => return e.into_response(),
    };

    // P1-7：调度决策回放——记录候选渠道列表（C5：Hub 兜底候选没有
    // channel_id，用 bridge 自报身份 `hub:cloudflare` 占位，不再被静默丢）。
    let candidate_channel_ids = super::resolve::candidate_channel_ids(&candidates);

    // log_body 开关：客户端请求体快照（一次序列化，失败/成功路径共用）
    let debug_request_body = if crate::config::log_body_enabled() {
        Some(crate::bridge::chat_format_debug_json(&chat_req))
    } else {
        None
    };

    if is_stream {
        // B06：failover 循环——依次尝试候选渠道建立流，仅对上游可重试错误切换
        let mut stream_opt = None;
        let mut used_channel_id: Option<String> = None;
        let mut used_upstream: Option<String> = None;
        let mut last_error: Option<crate::bridge::BridgeError> = None;
        // 连接稳定性：failover 预算（候选数 + 总时间上限），与 anthropic 面同口径
        let mut failover_budget = crate::api::failover::FailoverBudget::new();
        let mut filtered_channels: Vec<crate::log::FilteredChannel> = Vec::new();
        // 失败终态归因：可重试失败分支不写 used_channel_id，需单独记「最后一次
        // 实际尝试」的渠道与 bridge 自报 provider；失败尝试明细在 route_replay
        // 关闭时也做有界采集（生产默认关闭，否则失败行 attempt_details 恒 null）。
        let mut last_attempt_channel_id: Option<String> = None;
        let mut last_attempt_provider: Option<String> = None;
        let mut failure_attempts: Vec<crate::log::AttemptDetail> = Vec::new();
        // auto-continue：留住成功轮的桥与（映射后）请求，续写轮复用同一渠道
        let mut cont_bridge: Option<Arc<dyn Bridge>> = None;
        let mut cont_req: Option<Arc<ChatFormat>> = None;
        // #32 路由回放：真实上游调用计数（unpriced 跳过不计——没发请求）
        let mut attempt_counter: u32 = 0;
        // 亲和命中判定与 resolve 同源（本渠道被粘滞置顶）。亲和键统一用
        // 全局映射后的 routing_model：写入（record_channel_success*）与
        // 查找必须同键，否则映射场景的粘性永不命中。
        let affinity_model = routing_model_for(&state.model_mapper, &model);
        let affinity_hit_id = session_id.as_deref().and_then(|sid| {
            state
                .channel_store
                .affinity_cache()
                .lookup(sid, &affinity_model)
        });
        // #47：AttemptStart 级守卫——覆盖「预留已建、上游请求已发出、首事件
        // 未到」的断开窗口（E1/E2 实测漏记漏计费）。每轮真实调用前更新
        // 渠道/模型归因；计费接管点见各 handoff()。
        let mut attempt_guard = super::billing::AttemptStartGuard {
            state: state.clone(),
            api_key: api_key.clone(),
            requested_model: model.clone(),
            group: billing_group.clone(),
            reservation: reservation.clone(),
            channel_id: String::new(),
            channel_name: String::new(),
            model: model.clone(),
            chat_req: Arc::clone(&chat_req),
            request_id: request_id.clone(),
            purge_applied: purge_cfg.enabled && (purge_applied.changed || purge_applied.skill_hit),
            ip: client_ip.clone(),
            user_id: api_key.user_id.clone(),
            client: client.clone(),
            handled: false,
        };
        // 破甲异源递进：主模型候选在前，配置了 fallback_models 时追加异源候选
        let attempt_plan = build_attempt_plan(
            &state,
            &model,
            candidates,
            provider_filter.as_deref(),
            key_scope.as_ref(),
            body_needs,
            &purge_cfg,
        );
        // #28 并发多路发车（对照 A2A v3.7.4 parallel_loop / parallel_exec）：
        // 仅流式、无 provider 前缀（公开别名请求）、该目标在 /api/routing/parallel
        // 启用、且未命中「粘滞旁路」时，在顺序 failover 之前先做一轮有界竞速：
        //   - 只竞速「允许切换」的候选（failure_policy=Inherit 且单 Key、未进
        //     request_only）：普通渠道，以及合并 #239 后带合成 Channel 的插件
        //     Ordinary 账号候选（分支 dispatch 前经 formal_route_exclusion →
        //     plugin_route_exclusion → recheck_route_channel 复核 route_version）；
        //     稳定单 Key（RequestOnly）与 A2A 专线（UpstreamManaged，已有内层
        //     恢复）不参与并发，留在顺序循环里有限重试；
        //   - 每路都等首个有效输出（guard_chat_prelude：starts_response）才算成功，
        //     心跳/元数据帧不算；胜者继续走既有计费/护栏/日志路径且只记一次账；
        //   - 败者随 future drop 取消（不记失败、不产生预扣）；真实失败记渠道失败
        //     并按 refillAttempts 补位，总发车数 ≤ concurrency + refillAttempts；
        //   - 首个有效输出之后不再重放（胜者流直接进入下发路径）。
        let mut parallel_outcome: Option<ParallelRaceOutcome> = None;
        {
            let parallel_snapshot = crate::parallel_policy::snapshot();
            let profile_group = if pinned_provider.is_none() {
                let policy = state.routing_policy.snapshot();
                crate::channel::routing_policy::resolve_profile(
                    &policy,
                    &model,
                    &state.model_mapper,
                    None,
                )
                .default_group
            } else {
                None
            };
            let target_id = match profile_group.as_deref() {
                Some(group_id) => crate::parallel_policy::group_target_id(group_id),
                None => crate::parallel_policy::model_target_id(&affinity_model),
            };
            let effective = parallel_snapshot.settings.effective_for(&target_id);
            if let Some(eff) = effective {
                let sticky_bypass = eff.bypass_when_sticky_hit
                    && affinity_hit_id.as_deref().is_some_and(|hit| {
                        attempt_plan.iter().any(|(label, (_, cid, _, _))| {
                            *label == model.as_str() && cid.as_deref() == Some(hit)
                        })
                    });
                if pinned_provider.is_some() || guardrail.fake_reply_enabled() || sticky_bypass {
                    parallel_outcome = None;
                } else {
                    // 可竞速候选（plan 下标）：普通渠道 = Inherit + 单 Key + 未 request_only。
                    let mut racing_plan_idx: Vec<usize> = Vec::new();
                    for (i, (label, (_, cid, ch_ref, hit_target))) in
                        attempt_plan.iter().enumerate()
                    {
                        if *label != model.as_str() {
                            continue;
                        }
                        let Some(c) = cid.as_deref() else { continue };
                        let Some(ch) = ch_ref.as_ref() else { continue };
                        if ch.failure_policy != crate::channel::ChannelFailurePolicy::Inherit
                            || ch.api_keys.len() > 1
                            || state.channel_store.request_only_failures(&ch.id)
                        {
                            continue;
                        }
                        if super::resolve::formal_route_exclusion(
                            &state,
                            ch,
                            label,
                            hit_target.as_deref(),
                            false,
                        )
                        .is_some()
                        {
                            continue;
                        }
                        if racing_plan_idx.iter().any(|&j| {
                            attempt_plan[j].1 .1.as_deref() == Some(c)
                                && attempt_plan[j].1 .3.as_deref() == hit_target.as_deref()
                        }) {
                            continue;
                        }
                        racing_plan_idx.push(i);
                    }
                    if racing_plan_idx.len() >= 2 {
                        let providers: Vec<Option<&str>> = racing_plan_idx
                            .iter()
                            .map(|&i| {
                                attempt_plan[i]
                                    .1
                                     .2
                                    .as_ref()
                                    .map(|ch| ch.channel_type.as_str())
                            })
                            .collect();
                        let launch_positions =
                            super::parallel_exec::plan_launch_order(&providers, eff.spread_mode);
                        if launch_positions.len() >= 2 {
                            let ordered: Vec<usize> = launch_positions
                                .iter()
                                .map(|&p| racing_plan_idx[p])
                                .collect();
                            // 每分支请求体（与循环内构建同口径：上游名 + 提供商覆盖层
                            // 重建 + 出站脱敏）。
                            let mut prepared: Vec<Option<PreparedParallelBranch>> =
                                vec![None; attempt_plan.len()];
                            for &plan_i in &ordered {
                                let (label, (bridge, cid, ch_ref, hit_target)) =
                                    &attempt_plan[plan_i];
                                let Some(c) = cid.as_deref() else { continue };
                                let Some(ch) = ch_ref.as_ref() else { continue };
                                let upstream = resolve_upstream_model_for(
                                    label,
                                    Some(ch),
                                    &state.model_mapper,
                                    hit_target.as_deref(),
                                );
                                let rebuilt = pre_purge_messages.as_ref().and_then(|pre_purge| {
                                    let provider = sanitize_provider_id(&state, Some(ch));
                                    crate::prompt::provider_prompt_rebuild(
                                        &model,
                                        &provider,
                                        pre_purge,
                                        &gateway_prompt,
                                    )
                                    .map(|mut rebuilt| {
                                        crate::purge::apply_request_without_stats(
                                            &mut rebuilt,
                                            &purge_cfg,
                                            &model,
                                        );
                                        rebuilt
                                    })
                                });
                                let needs_owned =
                                    rebuilt.is_some() || (sanitize_enabled && !sanitize_globally);
                                let attempt_req: Arc<ChatFormat> = if needs_owned {
                                    let mut owned = (*base_req).clone();
                                    owned.model = upstream.clone();
                                    if let Some(rebuilt) = rebuilt {
                                        owned.messages = rebuilt;
                                        if sanitize_globally {
                                            crate::sanitize::sanitize_messages_for_provider(
                                                "",
                                                &mut owned.messages,
                                            );
                                        }
                                    }
                                    if !sanitize_globally {
                                        sanitize_attempt_messages(
                                            &state,
                                            Some(ch),
                                            &mut owned.messages,
                                        );
                                    }
                                    Arc::new(owned)
                                } else {
                                    Arc::clone(&base_req)
                                };
                                prepared[plan_i] = Some(PreparedParallelBranch {
                                    bridge: Arc::clone(bridge),
                                    cid: c.to_string(),
                                    ch_ref: ch.clone(),
                                    upstream,
                                    attempt_req,
                                    plan_model: label.to_string(),
                                    hit_target: hit_target.clone(),
                                });
                            }
                            let state_ref = &state;
                            let ctx_ref = &ctx;
                            let prepared_ref = &prepared;
                            let race_outcome = super::parallel_exec::race_first_ok::<
                                (crate::bridge::ChatChunkStream, Arc<dyn Bridge>),
                                crate::bridge::BridgeError,
                                _,
                                _,
                            >(&ordered, &eff, |plan_i, delay_ms| {
                                let branch = prepared_ref[plan_i]
                                    .clone()
                                    .expect("prepared parallel branch");
                                async move {
                                    if delay_ms > 0 {
                                        tokio::time::sleep(std::time::Duration::from_millis(
                                            delay_ms,
                                        ))
                                        .await;
                                    }
                                    if !state_ref.channel_store.try_dispatch_aimd(&branch.cid) {
                                        return (
                                            plan_i,
                                            Err(crate::bridge::BridgeError::RateLimited),
                                        );
                                    }
                                    state_ref.channel_store.mark_used(&branch.cid);
                                    let mut attempt_bridge = Arc::clone(&branch.bridge);
                                    let mut current_key = None;
                                    let mut key_tried: Vec<String> = Vec::new();
                                    let key_pool = (!branch.ch_ref.api_keys.is_empty())
                                        .then_some(&branch.ch_ref);
                                    if let Some((key, next_bridge)) =
                                        key_pool.and_then(|ch| select_chat_key_bridge(state_ref, ch))
                                    {
                                        key_tried.push(key.id.clone());
                                        current_key = Some(key);
                                        attempt_bridge = next_bridge;
                                    }
                                    let key_budget =
                                        crate::api::failover::FailoverBudget::new();
                                    // dispatch 前复核（与顺序循环同口径）：插件账号候选在此
                                    // 走 formal_route_exclusion → plugin_route_exclusion →
                                    // recheck_route_channel（route_version 失效即拒绝）。
                                    let branch_guard = || {
                                        super::resolve::formal_route_exclusion(
                                            state_ref,
                                            &branch.ch_ref,
                                            &branch.plan_model,
                                            branch.hit_target.as_deref(),
                                            false,
                                        )
                                    };
                                    let result = loop {
                                        if key_pool.is_some() && current_key.is_none() {
                                            break Err(crate::bridge::BridgeError::Unsupported(
                                                "No eligible channel credential".into(),
                                            ));
                                        }
                                        let (res, used_bridge) =
                                            chat_stream_with_backup_entries_guarded(
                                                state_ref,
                                                Some(&branch.ch_ref),
                                                Arc::clone(&attempt_bridge),
                                                current_key.as_ref(),
                                                &branch.attempt_req,
                                                &branch.upstream,
                                                ctx_ref,
                                                Some(&branch_guard),
                                            )
                                            .await;
                                        attempt_bridge = used_bridge;
                                        let res = match res {
                                            Ok(s) => guard_chat_prelude(s).await,
                                            Err(e) => Err(e),
                                        };
                                        match res {
                                            Ok(s) => break Ok((s, attempt_bridge)),
                                            Err(e) => {
                                                // 同渠道多 Key：认证/额度失败才换下一把（有界）
                                                if !is_key_auth_failure(&e) {
                                                    break Err(e);
                                                }
                                                let Some(failed) = current_key.as_ref() else {
                                                    break Err(e);
                                                };
                                                let Some((next_key, next)) = recover_rejected_key(
                                                    state_ref,
                                                    &branch.ch_ref,
                                                    failed,
                                                    &e,
                                                    &key_tried,
                                                    &key_budget,
                                                ) else {
                                                    break Err(e);
                                                };
                                                tracing::warn!(
                                                    "parallel key failover: channel {} key {} rejected; trying key {}",
                                                    branch.cid,
                                                    failed.id,
                                                    next_key.id
                                                );
                                                key_tried.push(next_key.id.clone());
                                                current_key = Some(next_key);
                                                attempt_bridge = next;
                                            }
                                        }
                                    };
                                    (plan_i, result)
                                }
                            })
                            .await;
                            let mut raced_keys: std::collections::HashSet<(
                                String,
                                Option<String>,
                            )> = std::collections::HashSet::new();
                            for &plan_i in &ordered {
                                if let Some(branch) = &prepared[plan_i] {
                                    raced_keys
                                        .insert((branch.cid.clone(), branch.hit_target.clone()));
                                }
                            }
                            parallel_outcome = Some(match race_outcome {
                                super::parallel_exec::RaceOutcome::Won {
                                    index,
                                    value,
                                    failures,
                                } => {
                                    for failure in &failures {
                                        if let Some(branch) = &prepared[failure.index] {
                                            record_parallel_branch_failure(
                                                &state,
                                                branch,
                                                &failure.error,
                                                session_id.as_deref(),
                                            );
                                        }
                                    }
                                    let winner =
                                        prepared[index].clone().expect("winning parallel branch");
                                    tracing::info!(
                                        "parallel race won: channel {} ({} branch failures)",
                                        winner.cid,
                                        failures.len()
                                    );
                                    ParallelRaceOutcome {
                                        racing_label: model.clone(),
                                        raced_keys,
                                        winner_cid: Some(winner.cid),
                                        winner_bridge: Some(value.1),
                                        winner_stream: Some(value.0),
                                    }
                                }
                                super::parallel_exec::RaceOutcome::AllFailed { failures } => {
                                    for failure in &failures {
                                        if let Some(branch) = &prepared[failure.index] {
                                            record_parallel_branch_failure(
                                                &state,
                                                branch,
                                                &failure.error,
                                                session_id.as_deref(),
                                            );
                                        }
                                    }
                                    tracing::warn!(
                                        "parallel race exhausted after {} failed branches",
                                        failures.len()
                                    );
                                    ParallelRaceOutcome {
                                        racing_label: model.clone(),
                                        raced_keys,
                                        winner_cid: None,
                                        winner_bridge: None,
                                        winner_stream: None,
                                    }
                                }
                            });
                        }
                    }
                }
            }
        }
        let mut route_recheck_skipped = 0usize;
        let mut remaining_plan = attempt_plan.into_iter();
        while let Some((plan_model, (bridge, cid, ch_ref, hit_target))) = remaining_plan.next() {
            // #28 并发发车结果：竞速过的候选不再顺序重发；胜者在本轮直接复用
            // 已建好的流（跳过预算内 dispatch），其余候选照旧顺序 failover。
            let mut parallel_winner: Option<(Arc<dyn Bridge>, crate::bridge::ChatChunkStream)> =
                None;
            if let Some(pr) = parallel_outcome.as_mut() {
                if plan_model == pr.racing_label.as_str() {
                    if let Some(cid_str) = cid.as_deref() {
                        if pr
                            .raced_keys
                            .contains(&(cid_str.to_string(), hit_target.clone()))
                        {
                            if pr.winner_cid.as_deref() == Some(cid_str)
                                && pr.winner_stream.is_some()
                            {
                                parallel_winner = Some((
                                    pr.winner_bridge.take().expect("winner bridge"),
                                    pr.winner_stream.take().expect("winner stream"),
                                ));
                            } else {
                                continue;
                            }
                        }
                    }
                }
            }
            let route_exclusion = || {
                ch_ref.as_ref().and_then(|ch| {
                    super::resolve::formal_route_exclusion(
                        &state,
                        ch,
                        plan_model,
                        hit_target.as_deref(),
                        pinned_provider.is_some(),
                    )
                })
            };
            if let Some(reason) = route_exclusion() {
                if let Some(channel_id) = &cid {
                    if filtered_channels.len() < crate::log::ROUTE_REPLAY_MAX_FILTERED {
                        filtered_channels.push(crate::log::FilteredChannel {
                            channel_id: channel_id.clone(),
                            reason: reason.into(),
                        });
                    } else {
                        route_recheck_skipped += 1;
                    }
                }
                continue;
            }
            let request_only = ch_ref
                .as_ref()
                .is_some_and(|ch| state.channel_store.request_only_failures(&ch.id));
            if parallel_winner.is_none() && !failover_budget.can_attempt() {
                // 连接稳定性：预算耗尽（候选数或总时间达上限）停止 failover。
                // **保留上一次真实错误**：用 Config(exhausted) 覆盖会把 5xx/
                // 超时掩盖成 500 config_error（错误语义失真，审计 E3）。
                let reason = failover_budget.exhausted_reason();
                tracing::warn!("failover budget exhausted: {reason}");
                if last_error.is_none() {
                    last_error = Some(crate::bridge::BridgeError::Config(reason));
                }
                break;
            }
            // 记账必须在循环顶部：本循环有 `continue`（假答复护栏 / 拒答
            // 跨源），它们都在「本轮已进入候选」之后。旧实现把 record_attempt
            // 放在循环末尾，continue 会把它们跳过——候选表里连续多个被护栏
            // 拦下的渠道时 attempts 永远数不满，can_attempt() 的 5 次上限形同
            // 虚设，failover 失去收敛。口径与 anthropic.rs 的循环顶部记账一致。
            if parallel_winner.is_none() {
                if cid
                    .as_deref()
                    .is_some_and(|id| !state.channel_store.try_dispatch_aimd(id))
                {
                    last_error.get_or_insert(crate::bridge::BridgeError::RateLimited);
                    continue;
                }
                if !failover_budget.try_start_candidate() {
                    break;
                }
                if let Some(c) = &cid {
                    state.channel_store.mark_used(c);
                }
            }
            // 渠道级模型映射最优先；否则用选路命中的 target 作上游真名
            //（§1 多 target：同一别名可对应多个 target，各候选各自命中）。
            // 每个渠道都需单独解析——同原始名在不同渠道可能映射到不同上游。
            let upstream = resolve_upstream_model_for(
                plan_model,
                ch_ref.as_ref(),
                &state.model_mapper,
                hit_target.as_deref(),
            );
            // 计价绑定请求别名（§4）：入口已按 alias 定价，target 自身未定价
            // 不再跳过渠道（多 target / 别名价格是销售侧唯一计费键）。这里只留
            // 一行改名诊断，不再调用 `ensure_model_priced` 做候选级门禁。
            if upstream.as_str() != plan_model {
                tracing::debug!(
                    "chat_stream mapping: {plan_model} -> {upstream} (billed by alias), channel {cid:?}"
                );
            }
            // 本次尝试的请求体：默认共享 `base_req`，上游模型名通过
            // `chat_stream_with_model` 覆盖（不再为改 model 深拷贝整包对话）。
            // 仅当提供商覆盖层要重建消息、或脱敏按 provider 分作用域时才拥有副本。
            // 提供商覆盖层重套（模型覆盖 > 提供商覆盖 > 全局）：failover 到
            // 不同 provider 的渠道时按那一家的覆盖重建消息。判据 False 时
            // None → 保持入口层结果（默认路径零开销）。重建后必须重跑 purge
            // ——重建的消息来自 purge 前快照，本尝试的治理产物要在此补齐。
            let rebuilt = pre_purge_messages.as_ref().and_then(|pre_purge| {
                let provider = sanitize_provider_id(&state, ch_ref.as_ref());
                crate::prompt::provider_prompt_rebuild(
                    &model,
                    &provider,
                    pre_purge,
                    &gateway_prompt,
                )
                .map(|mut rebuilt| {
                    crate::purge::apply_request_without_stats(&mut rebuilt, &purge_cfg, &model);
                    rebuilt
                })
            });
            let needs_owned = rebuilt.is_some() || (sanitize_enabled && !sanitize_globally);
            let attempt_req: Arc<ChatFormat> = if needs_owned {
                let mut owned = (*base_req).clone();
                owned.model = upstream.clone();
                if let Some(rebuilt) = rebuilt {
                    owned.messages = rebuilt;
                    // 重建消息来自 purge 前快照、绕过了预脱敏，这里补齐
                    if sanitize_globally {
                        crate::sanitize::sanitize_messages_for_provider("", &mut owned.messages);
                    }
                }
                // 出站脱敏：在这一家即将发送之前判定（provider 作用域，A2A 同口径）
                if !sanitize_globally {
                    sanitize_attempt_messages(&state, ch_ref.as_ref(), &mut owned.messages);
                }
                Arc::new(owned)
            } else {
                Arc::clone(&base_req)
            };
            attempt_counter += 1;
            let attempt_index = attempt_counter;
            if attempt_index > 1 {
                crate::purge::record_retry();
            }
            let attempt_start = std::time::Instant::now();
            let attempt_started_at = chrono::Utc::now().timestamp();
            let sticky_hit =
                plan_model == model.as_str() && affinity_hit_id.as_deref() == cid.as_deref();
            // #47：更新最后尝试的渠道/模型归因（Drop 时 499 落在此渠道头上）
            attempt_guard.channel_id = cid.clone().unwrap_or_default();
            attempt_guard.channel_name =
                ch_ref.as_ref().map(|c| c.name.clone()).unwrap_or_default();
            attempt_guard.model = upstream.clone();
            // 在途表的渠道/账号归属也在此回填（管理面「账号活跃连接」用）：
            // 插件账号候选的渠道 id 是合成 id `plugin-route:<ver>:<account>`，
            // 只有选路真的把账号压成渠道时才解析得出账号 id；普通渠道解析不出
            // 账号归属就明确传 None —— 不拿渠道 id 顶替账号 id。
            let inflight_account = cid
                .as_deref()
                .and_then(super::resolve::plugin_account_id_of_channel)
                .map(str::to_owned);
            inflight_guard.set_route(
                &state.inflight,
                cid.clone(),
                ch_ref.as_ref().map(|c| c.name.clone()),
                inflight_account,
            );
            // 记录「最后一次实际尝试」：可重试失败/终态失败时，顶层日志用它
            // 保留真实承载者（渠道型 = 渠道/provider，Hub 兜底 = hub:cloudflare）。
            last_attempt_channel_id = cid.clone();
            last_attempt_provider =
                Some(attempt_provider(&state, ch_ref.as_ref(), bridge.as_ref()));
            // R4：本轮请求体 Arc 共享给守卫（499 兜底估算只读），
            // 不再为守卫整包深拷贝
            attempt_guard.chat_req = Arc::clone(&attempt_req);
            // T2：SSE 首事件守卫——建流成功后等第一个事件（30s 上限），
            // 上游挂起/建流后立刻断流 → 按失败处理（熔断记账 + failover）
            //
            // 渠道多 Key：认证/额度失败（401/403/402 与 explicit 额度 code）在
            // **同一渠道内换下一把 Key 重试**；5xx/超时/流中断不换 Key（避免
            // 重复计费），原样交给渠道级 failover。Key 的失败不冷却整个渠道。
            //
            // 初始 Key 由 plan 阶段轮询选中但无法反查其 id——这里对多 Key 渠道
            // 按 chat 专用游标显式重选并重建 bridge（每个请求同一渠道只推进一次），
            // 把选中 id 计入 `key_tried`，认证失败时才能精确归因到「刚刚失败的
            // 那把」，而不会误伤准备切换到的下一把。Legacy 渠道保持
            // plan 阶段 bridge 不变。
            let mut attempt_bridge = bridge;
            let mut current_key = None;
            let mut key_tried: Vec<String> = Vec::new();
            let planned_key_pool = ch_ref.as_ref().filter(|ch| !ch.api_keys.is_empty());
            let mut parallel_winner_stream: Option<crate::bridge::ChatChunkStream> = None;
            if let Some((winner_bridge, winner_stream)) = parallel_winner {
                // 并发胜者：流已建好并已等到首个有效输出，跳过 key 选择与预算内 dispatch
                attempt_bridge = winner_bridge;
                parallel_winner_stream = Some(winner_stream);
            } else if let Some((key, next_bridge)) =
                planned_key_pool.and_then(|ch| select_chat_key_bridge(&state, ch))
            {
                key_tried.push(key.id.clone());
                current_key = Some(key);
                attempt_bridge = next_bridge;
            }
            let mut overload_retries: u32 = 0;
            let (attempt, request_budget_exhausted, early_cutover) = if let Some(winner_stream) =
                parallel_winner_stream
            {
                (Ok(winner_stream), false, false)
            } else {
                // One provider window covers backup endpoints, response headers, and
                // useful startup output. Returning the stream releases this timer.
                let provider_window = crate::api::failover::managed_gateway_window(
                    ch_ref.as_ref(),
                    true,
                    crate::bridge::first_event_deadline_for(attempt_bridge.name()),
                );
                let fast = failover_budget.fast_window(
                    cid.as_deref(),
                    plan_model,
                    provider_window,
                    || {
                        !request_only
                            && plan_model == model.as_str()
                            && !body_needs.tools
                            && pinned_provider.is_none()
                            && remaining_plan
                                .as_slice()
                                .iter()
                                .all(|(name, _)| *name == plan_model)
                            && remaining_plan.as_slice().iter().any(
                                |(name, (_, _, candidate, target))| {
                                    *name == plan_model
                                        && candidate.as_ref().is_some_and(|backup| {
                                            Some(backup.id.as_str()) != cid.as_deref()
                                                && super::resolve::formal_route_exclusion(
                                                    &state,
                                                    backup,
                                                    name,
                                                    target.as_deref(),
                                                    false,
                                                )
                                                .is_none()
                                        })
                                },
                            )
                    },
                );
                let wait_sample = crate::metrics::sample_gateway_phase(
                    crate::metrics::GatewayPhase::UpstreamAttempt,
                );
                let budget_result = failover_budget
                .run_stream_candidate(provider_window, fast, async {
                    loop {
                        if planned_key_pool.is_some() && current_key.is_none() {
                            break Err(crate::bridge::BridgeError::Unsupported(
                                "No eligible channel credential".into(),
                            ));
                        }
                        // E1：备用入口接线——主入口 DNS/连接失败时按序改试
                        // `backup_base_urls`（其余错误原样交给既有 failover/换 Key）。
                        let (res, used_bridge) = chat_stream_with_backup_entries_guarded(
                            &state,
                            ch_ref.as_ref(),
                            Arc::clone(&attempt_bridge),
                            current_key.as_ref(),
                            &attempt_req,
                            &upstream,
                            &ctx,
                            Some(&route_exclusion),
                        )
                        .await;
                        attempt_bridge = used_bridge;
                        let res = match res {
                            Ok(s) => guard_chat_prelude(s).await,
                            Err(e) => Err(e),
                        };
                        let Err(e) = &res else { break res };
                        if route_exclusion().is_some() {
                            break res;
                        }
                        if pinned_provider.is_some() && super::provider_prefix::stops_recovery(e) {
                            break res;
                        }
                        if request_only && retry_protected_channel(
                            e,
                            &failover_budget,
                            ch_ref.as_ref().is_some_and(crate::channel::Channel::retries_in_place),
                        ).await {
                            crate::purge::record_retry();
                            continue;
                        }
                        // A definitive overload is known before the stream is
                        // committed. Prefer a currently eligible same-model
                        // backup over waiting on the overloaded supplier.
                        let has_backup = !request_only && pinned_provider.is_none()
                            && super::resolve::is_transient_overload(e)
                            && remaining_plan.as_slice().iter().any(
                                |(name, (_, _, candidate, target))| {
                                    *name == plan_model && candidate.as_ref().is_some_and(|backup| {
                                        Some(backup.id.as_str()) != cid.as_deref()
                                            && super::resolve::formal_route_exclusion(
                                                &state, backup, name, target.as_deref(), false,
                                            ).is_none()
                                    })
                                },
                            );
                        if !request_only && !has_backup && retry_transient_overload_in_place(
                            e,
                            &mut overload_retries,
                            &failover_budget,
                            cid.as_deref(),
                            "chat_stream",
                        )
                        .await
                        {
                            if route_exclusion().is_some() {
                                break res;
                            }
                            continue;
                        }
                        let Some(ch) = ch_ref.as_ref() else { break res };
                        let key_failure = if request_only {
                            request_only_key_failure(e)
                        } else {
                            is_key_auth_failure(e)
                        };
                        if !key_failure {
                            break res;
                        }
                        // Record the exact attempted credential before selecting
                        // an alternate. Refresh eligibility after the write.
                        let Some(failed) = current_key.as_ref() else { break res };
                        let Some((next_key, next)) = recover_rejected_key(&state, ch, failed, e, &key_tried, &failover_budget) else {
                            break res;
                        };
                        tracing::warn!(
                            "chat_stream key failover: channel {cid:?} key {} rejected; trying key {}",
                            failed.id,
                            next_key.id
                        );
                        key_tried.push(next_key.id.clone());
                        current_key = Some(next_key);
                        attempt_bridge = next;
                    }
                })
                .await;
                drop(wait_sample);
                match budget_result {
                    Ok(result) => (result, false, false),
                    Err(deadline) => {
                        let exhausted = deadline.request_budget_exhausted;
                        {
                            let early = deadline.early_cutover;
                            (Err(deadline.into_bridge_error()), exhausted, early)
                        }
                    }
                }
            };
            let bridge = attempt_bridge;
            match attempt {
                Ok(s) => {
                    // 护栏（HTTP 200 假答复门控，默认关闭）：有些上游把内容
                    // 审核拒绝包成 200 正常答复。词表非空时先读前缀判定；命中
                    // 则丢弃本轮流，按「可轮换失败」处理（记录一次失败尝试、
                    // 冷即换下一个候选，且**不记渠道成功**）。词表为空时
                    // 零改动（原流逐字下发）。
                    let s = if guardrail.fake_reply_enabled() {
                        match crate::guardrail::peek_for_fake_reply(s, guardrail.fake_reply()).await
                        {
                            crate::guardrail::FakeReplyPeek::Refused { pattern } => {
                                let reason = format!("upstream fake reply matched {pattern}");
                                if let Some(c) = &cid {
                                    filtered_channels.push(crate::log::FilteredChannel {
                                        channel_id: c.clone(),
                                        reason: reason.clone(),
                                    });
                                    // 等同 429/5xx 的重试语义：记一次失败尝试 +
                                    // 基础冷却，换下一个候选
                                    let fake_err =
                                        crate::bridge::BridgeError::Config(reason.clone());
                                    state.channel_store.record_channel_failure(
                                        c,
                                        Some(&upstream),
                                        ChannelStore::classify_bridge_error(&fake_err),
                                        &reason,
                                        session_id.as_deref(),
                                    );
                                    state.channel_store.mark_cooldown(c, reason.clone(), 60);
                                }
                                if let Some(capture) = route_capture.as_mut() {
                                    capture.push_attempt(crate::log::AttemptDetail {
                                        response_at: None,
                                        index: attempt_index,
                                        channel_id: cid.clone().unwrap_or_default(),
                                        channel_name: ch_ref
                                            .as_ref()
                                            .map(|c| c.name.clone())
                                            .unwrap_or_default(),
                                        provider: attempt_provider(
                                            &state,
                                            ch_ref.as_ref(),
                                            bridge.as_ref(),
                                        ),
                                        account: String::new(),
                                        model: upstream.clone(),
                                        sticky_hit,
                                        started_at: attempt_started_at,
                                        finished_at: Some(chrono::Utc::now().timestamp()),
                                        status: Some(200),
                                        error: Some(reason.clone()),
                                        notice: Some("fake reply detected in stream prefix".into()),
                                    });
                                }
                                tracing::warn!(
                                    "chat_stream fake reply detected (prefix): {plan_model} -> next candidate"
                                );
                                last_error = Some(crate::bridge::BridgeError::Config(reason));
                                if pinned_provider.is_some() {
                                    break;
                                }
                                continue;
                            }
                            crate::guardrail::FakeReplyPeek::Pass(s) => s,
                        }
                    } else {
                        s
                    };
                    // 破甲异源递进（流式侧）：建流成功不等于没有拒答——在把流交给
                    // 客户端之前先读少量前缀做拒答判定。命中则丢弃本轮流、按可重试
                    // 失败处理（客户端尚未收到任何字节），继续下一候选（通常是异源模型）。
                    // 只在「异源递进已开启 + 主模型 + 已达触发轮次 + 配了异源模型」
                    // 时探测：其余情形走零改动路径（原流逐字下发）。
                    let s = if purge_cfg.enabled
                        && purge_cfg.cross_source_fallback
                        && plan_model == model.as_str()
                        && attempt_index >= purge_cfg.fallback_trigger_attempt
                        && !purge_cfg.fallback_models.is_empty()
                    {
                        match peek_for_refusal(
                            s,
                            &purge_cfg.refusal_patterns,
                            purge_cfg.reasoning_stop,
                            purge_cfg.reasoning_prefix_chars as usize,
                        )
                        .await
                        {
                            Peek::Refused => {
                                // 拒答不是渠道不健康：与非流式路径同口径，不记
                                // 渠道失败/熔断，只计拒绝样本并换下一候选。
                                crate::purge::record_refusal();
                                if let Some(capture) = route_capture.as_mut() {
                                    capture.push_attempt(crate::log::AttemptDetail {
                                        response_at: None,
                                        index: attempt_index,
                                        channel_id: cid.clone().unwrap_or_default(),
                                        channel_name: ch_ref
                                            .as_ref()
                                            .map(|c| c.name.clone())
                                            .unwrap_or_default(),
                                        provider: attempt_provider(
                                            &state,
                                            ch_ref.as_ref(),
                                            bridge.as_ref(),
                                        ),
                                        account: String::new(),
                                        model: upstream.clone(),
                                        sticky_hit,
                                        started_at: attempt_started_at,
                                        finished_at: Some(chrono::Utc::now().timestamp()),
                                        status: Some(200),
                                        error: Some("refusal detected".into()),
                                        notice: Some("refusal detected in stream prefix".into()),
                                    });
                                }
                                tracing::warn!(
                                    "chat_stream refusal detected (prefix), switching model: {plan_model} -> next candidate"
                                );
                                last_error = Some(crate::bridge::BridgeError::Config(
                                    "refusal detected; switching to fallback model".into(),
                                ));
                                continue;
                            }
                            Peek::Pass(s) => s,
                        }
                    } else {
                        s
                    };
                    // #47：首事件已到 → 计费接管点（StreamUsageGuard 稍后构造，
                    // 流中断开由其 Drop 兜底，本守卫退出不再记账）
                    attempt_guard.handoff();
                    if attempt_index > 1 {
                        // 提前收效：重试后成功
                        crate::purge::record_early_success();
                    }
                    // #32 路由回放：建流成功轮明细（流式终态在计费守卫，此处
                    // 记「建流成功」结论；phase 由终态字段承载）
                    if let Some(capture) = route_capture.as_mut() {
                        capture.push_attempt(crate::log::AttemptDetail {
                            response_at: None,
                            index: attempt_index,
                            channel_id: cid.clone().unwrap_or_default(),
                            channel_name: ch_ref
                                .as_ref()
                                .map(|c| c.name.clone())
                                .unwrap_or_default(),
                            provider: attempt_provider(&state, ch_ref.as_ref(), bridge.as_ref()),
                            account: String::new(),
                            model: upstream.clone(),
                            sticky_hit,
                            started_at: attempt_started_at,
                            finished_at: Some(chrono::Utc::now().timestamp()),
                            status: Some(200),
                            error: None,
                            notice: same_channel_key_notice(key_tried.len()),
                        });
                    }
                    // 阶段2：流建立成功——记入健康/亲和（断路器成功、延迟 EMA、
                    // 空响应计数清零、粘性路由建立）。流中途失败由计费守卫兜底，
                    // 此处只记"建流成功"。
                    if let Some(c) = &cid {
                        state
                            .channel_store
                            .record_channel_success_with_sticky_tenant(
                                c,
                                Some(&upstream),
                                Some(&affinity_model),
                                attempt_start.elapsed().as_millis() as u64,
                                session_id.as_deref(),
                                crate::channel::routing_policy::StickyMode::sticky_enabled_from(
                                    &state.routing_policy.snapshot(),
                                ),
                                Some(api_key.id.as_str()),
                            );
                    }
                    stream_opt = Some(s);
                    used_channel_id = cid;
                    // 记录映射结果：流计费守卫用上游名计价/记账
                    used_upstream = Some(upstream.clone());
                    cont_bridge = Some(bridge);
                    // 续写轮按上游真名再发：共享基座的 model 可能仍是入口名，
                    // 仅在续写开启时按需生成覆盖副本（一次，非逐候选）。
                    cont_req = if crate::continuation::plan().is_some() {
                        Some(crate::continuation::with_upstream_model(
                            Arc::clone(&attempt_req),
                            &upstream,
                        ))
                    } else {
                        None
                    };
                    break;
                }
                Err(e) => {
                    // P1-7：记录被过滤的渠道及原因
                    if let Some(c) = &cid {
                        filtered_channels.push(crate::log::FilteredChannel {
                            channel_id: c.clone(),
                            reason: e.to_string(),
                        });
                    }
                    // §1 多 target：失败隔离/模型级冷却的键 = 本候选命中的 target
                    //（与选路侧的 `is_model_isolated(ch, target)` 同键，否则隔离
                    // 永远命中不了）；无映射时退回链式选路键（历史口径）。
                    let failure_model = hit_target
                        .clone()
                        .unwrap_or_else(|| routing_model_for(&state.model_mapper, plan_model));
                    let transient_overload =
                        !request_only && super::resolve::is_transient_overload(&e);
                    let pinned_hard_stop =
                        pinned_provider.is_some() && super::provider_prefix::stops_recovery(&e);
                    let key_failure_only = !pinned_hard_stop
                        && current_key.is_some()
                        && if request_only {
                            request_only_key_failure(&e)
                        } else {
                            is_key_auth_failure(&e)
                        };
                    if let Some(c) = cid.as_ref().filter(|_| {
                        !pinned_hard_stop
                            && !request_budget_exhausted
                            && !early_cutover
                            && !key_failure_only
                            && !e.is_applicability_error()
                    }) {
                        if transient_overload {
                            // P0-1：503 high demand/overloaded 是服务级瞬态，
                            // **不记断路器、不冷却渠道**，只给该模型一个短冷却
                            //（同渠道其它模型照常可选，审计 F3）。
                            let ttl = state
                                .channel_store
                                .note_transient_model_failure(c, &failure_model);
                            tracing::warn!(
                                "channel {c} model {failure_model}: transient overload 503 → \
                                 model-level cooldown {ttl}s (channel stays healthy): {e}"
                            );
                        } else {
                            let failure_type = ChannelStore::classify_bridge_error(&e);
                            state.channel_store.record_channel_failure(
                                c,
                                Some(&upstream),
                                failure_type,
                                &e.to_string(),
                                session_id.as_deref(),
                            );
                            // P0-2/P0-1：确定性失败隔离（404 → 渠道×模型负缓存，
                            // 余额类 → 渠道级长隔离），首次建立时按渠道去重告警。
                            if let Some(event) = state.channel_store.note_deterministic_isolation(
                                c,
                                &failure_model,
                                &e,
                            ) {
                                super::resolve::notify_isolation_event(&state, c, &event);
                            }
                        }
                    }
                    // #32 路由回放：失败轮明细（含不可重试的终态轮）。
                    // route_replay 关闭时改入 failure_attempts（失败路径同样可见）。
                    let failure_detail = crate::log::AttemptDetail {
                        response_at: None,
                        index: attempt_index,
                        channel_id: cid.clone().unwrap_or_default(),
                        channel_name: ch_ref.as_ref().map(|c| c.name.clone()).unwrap_or_default(),
                        provider: attempt_provider(&state, ch_ref.as_ref(), bridge.as_ref()),
                        account: String::new(),
                        model: upstream.clone(),
                        sticky_hit,
                        started_at: attempt_started_at,
                        finished_at: Some(chrono::Utc::now().timestamp()),
                        status: Some(e.http_status()),
                        error: Some(e.to_string()),
                        notice: None,
                    };
                    if let Some(capture) = route_capture.as_mut() {
                        capture.push_attempt(failure_detail);
                    } else {
                        crate::log::push_failure_attempt(&mut failure_attempts, failure_detail);
                    }
                    if request_budget_exhausted {
                        // The candidate may have inherited only a brief startup
                        // window. Report the gateway timeout, not a channel fault.
                        last_error = Some(e);
                        used_channel_id = cid;
                        break;
                    }
                    if pinned_hard_stop
                        || (request_only && request_only_stops_failover(&e))
                        || (!key_failure_only && !is_retryable_bridge_error(&e))
                    {
                        // 4xx 客户端错误与请求本身相关，换渠道大概率同样失败，直接返回
                        // #47：终态失败由下方既有失败日志+预留释放路径记账 → 接管
                        attempt_guard.handoff();
                        prefer_non_hub_error(&mut last_error, cid.is_none(), e);
                        used_channel_id = cid;
                        break;
                    }
                    // Retry-After still extends the failed channel's cooldown.
                    let retry_after = if key_failure_only {
                        0 // Retry-After was applied to the failed key, not the next channel.
                    } else {
                        bridge_error_retry_after_secs(&e)
                    };
                    // P0-2/P0-1：模型级 404 只记负缓存（上方已建）——**不冷却
                    // 渠道**（v1.0.157 决策）；余额类长隔离已由
                    // note_deterministic_isolation 设置；候选不适用（桥不支持
                    // 该端点）同样不冷却。
                    // P0-1（F3）：瞬态过载已记模型级短冷却——不再冷却整条渠道。
                    if !early_cutover && !transient_overload && !key_failure_only {
                        let cooldown_type = ChannelStore::classify_bridge_error(&e);
                        if let Some(cid) = cid.as_deref().filter(|_| {
                            !e.is_applicability_error()
                                && !matches!(
                                    cooldown_type,
                                    crate::channel::circuit_breaker::FailureType::ModelNotFound
                                        | crate::channel::circuit_breaker::FailureType::PaymentRequired
                                )
                        }) {
                            state
                                .channel_store
                                .mark_cooldown(cid, e.to_string(), retry_after.max(60));
                        }
                    }
                    // Retry-After belongs to the failed channel, not its backup.
                    tracing::warn!(
                        "chat_stream failover: channel {cid:?} failed: {e}, trying next channel"
                    );
                    prefer_non_hub_error(&mut last_error, cid.is_none(), e);
                }
            }
        }
        let stream = match stream_opt {
            Some(s) => s,
            None => {
                // #47：全败由下方既有失败日志+预留释放路径记账 → 接管
                attempt_guard.handoff();
                let e = last_error.unwrap_or_else(|| {
                    crate::bridge::BridgeError::AllAccountsFailed(
                        "all channels failed for streaming request".into(),
                    )
                });
                crate::purge::record_failure(crate::purge::classify_failure_with(
                    &e.to_string(),
                    &purge_cfg.refusal_patterns,
                    &purge_cfg.failure_filter_keywords,
                    &purge_cfg.failure_empty_keywords,
                ));
                let latency_ms = request_start.elapsed().as_millis() as u64;
                let status_code = StatusCode::from_u16(e.http_status())
                    .unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
                let mut log = crate::log::RequestLog::new();
                log.record_purge_evaluation(
                    purge_cfg.enabled && (purge_applied.changed || purge_applied.skill_hit),
                );
                log.record_purge_detail(&purge_applied);
                log.special_route = special_route.clone();
                log.user_id = api_key.user_id.clone();
                log.key_id = Some(api_key.id.clone());
                // 全失败：可重试失败分支从不写 used_channel_id，这里回填最后一次
                // 实际尝试的渠道，避免 404/405/5xx 行丢失 channel/selected 归因。
                used_channel_id = resolve_failure_channel_id(
                    used_channel_id.as_deref(),
                    last_attempt_channel_id.as_deref(),
                );
                log.channel_id = used_channel_id.clone();
                log.channel_name = used_channel_id
                    .as_ref()
                    .and_then(|cid| state.channel_store.get(cid))
                    .map(|c| c.name.clone());
                // provider：渠道反查优先；无渠道（Hub 兜底）回落 hub:cloudflare。
                log.provider = resolve_log_provider(
                    used_channel_id
                        .as_deref()
                        .and_then(|cid| provider_of_channel_id(&state, cid)),
                    last_attempt_provider.as_deref(),
                );
                log.model = used_upstream.clone().unwrap_or_else(|| model.clone());
                log.origin_model = if used_upstream.as_deref() == Some(model.as_str()) {
                    None
                } else {
                    Some(model.clone())
                };
                log.latency_ms = latency_ms;
                log.status_code = status_code.as_u16();
                log.error_msg = Some(e.to_string());
                log.ip = client_ip.clone();
                log.request_id = Some(request_id.clone());
                log.upstream_request_id = ctx.upstream_request_id();
                log.candidate_channels = candidate_channel_ids.clone();
                log.filtered_channels = filtered_channels.clone();
                log.selected_channel = used_channel_id.clone();
                // Phase1-B 路由回放：并入 resolve 层过滤原因与策略快照
                // （as_mut：attempt_details 按值取出，as_ref 借用不可）
                if let Some(capture) = route_capture.as_mut() {
                    log.filtered_channels
                        .extend(capture.filtered.iter().cloned());
                    log.route_config = capture.config.clone();
                    log.route_truncated = capture.filtered_truncated;
                    log.attempt_details = std::mem::take(&mut capture.attempts);
                    log.attempt_details_truncated = capture.attempts_truncated;
                    log.account_skips = capture
                        .account_buf
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .clone();
                }
                // route_replay 关闭时：用失败路径的兜底采集补齐 attempt_details，
                // 让「试了谁、为何失败」在生产默认配置下也可查。
                if log.attempt_details.is_empty() && !failure_attempts.is_empty() {
                    log.attempt_details = std::mem::take(&mut failure_attempts);
                }
                // D2：route_replay 关闭时也把「为什么没候选/被跳过」的原因码并入
                // 失败日志（explain_failure_filters 不依赖开关，O(渠道数)）。
                if route_capture.is_none() {
                    let (explained, explained_truncated) = explain_failure_filters(
                        &state,
                        &model,
                        &affinity_model,
                        provider_filter.as_deref(),
                    );
                    log.filtered_channels.extend(explained);
                    log.route_truncated += explained_truncated;
                }
                log.route_truncated +=
                    route_recheck_skipped + cap_chat_filtered_channels(&mut log.filtered_channels);
                log.attempts = attempt_counter;
                // log_body：失败路径快照——上游原始错误信息进 response_body
                if debug_request_body.is_some() {
                    log.debug = crate::log::LogDebugSnapshot::new(
                        debug_request_body.clone(),
                        Some(e.to_string()),
                        None,
                    );
                }
                log.first_response_ms = ctx.first_response_ms.lock().ok().and_then(|g| *g);
                crate::api::client_id::attach(&mut log, &client);
                state.log_store.record_request(log);
                rate_bundle.commit_tokens(0).await;
                crate::metrics::global().record_request(
                    &model,
                    used_channel_id.as_deref().unwrap_or("unknown"),
                    "error",
                    latency_ms,
                );
                // P1 指标：错误类型标签（区分 429/5xx/超时等终态错误）
                crate::metrics::global().record_request_error(
                    &model,
                    used_channel_id.as_deref().unwrap_or("unknown"),
                    e.error_type(),
                );
                // 渠道故障通知（仅 5xx，避免 4xx 刷屏）
                if status_code.as_u16() >= 500 {
                    state
                        .notify_service
                        .notify_spawn(crate::notify::NotifyEvent::ChannelFailure {
                            channel_name: model.clone(),
                            error: e.to_string(),
                        });
                }
                // G5：失败路径释放预留——渠道全败/客户端错误时解冻，
                // 防止预留永久冻结（2026-09-08 二轮审查）
                release_reservation(&state, &api_key, &reservation);
                let retry_after = used_channel_id
                    .as_deref()
                    .filter(|id| state.channel_store.request_only_failures(id))
                    .and_then(|_| upstream_retry_after(&e));
                return with_retry_after(bridge_error_response(e).into_response(), retry_after);
            }
        };
        // auto-continue（流式）：开关打开才包装，在 ChatChunk 层透传全部轮次；
        // 关着时下发字节与接线前逐字一致（零开销）。计费/文本累积在包装的
        // 下游（map 层），天然看到跨轮拼接的整体。
        //
        // 预算闸：`max_tokens` 低于可见正文下限时**不续写**（判据与理由见
        // `bridge::MIN_VISIBLE_OUTPUT_TOKENS`）。这种预算下每一轮都只能再拿一个
        // 正文碎片（实测 `**`），续写等于把 N 个碎片拼成 `****`，还把
        // `completion_tokens` 花成 N × max_tokens（32 → 128）。宁可按
        // 「预算用尽」如实收尾，也不拼碎片冒充答案。
        let winner_receipt = cont_bridge.as_ref().and_then(|b| b.native_winner_receipt());
        let budget_allows_visible =
            crate::bridge::output_budget_allows_visible_text(chat_req.declared_output_budget());
        let stream = match (
            crate::continuation::plan().filter(|_| budget_allows_visible),
            cont_bridge,
            cont_req,
        ) {
            (Some(max_rounds), Some(bridge), Some(req)) => crate::continuation::wrap_stream(
                stream,
                bridge,
                ChatFormat::from_arc(req),
                ctx.clone(),
                max_rounds,
            ),
            _ => stream,
        };
        // 护栏（输出侧，默认关闭）：命中输出词表时把标准错误帧作为流的最后
        // 一项吐出（下游 Err 分支按既有错误帧规范收尾：错误事件 + 不发 [DONE]
        // + 日志记流错误），命中之后的内容不再下发。词表为空时原流逐字下发。
        let stream = crate::guardrail::guard_output_stream(stream, &guardrail);
        {
            // 累积输出文本用于流结束时估算 token（问题 3）
            let acc = std::sync::Arc::new(parking_lot::Mutex::new(String::new()));
            let acc_for_map = acc.clone();
            // 上游 usage 槽：流里收到的**权威 usage**（`stream_options.include_usage`
            // 终帧 / Anthropic `message_start`+`message_delta`）。计费侧优先用它，
            // 缺失时才回退本地估算——与非流式三条路径同口径（此前流式只喂本地
            // 估算、cached 恒 0，缓存部分被按正价收）。
            let stream_usage =
                std::sync::Arc::new(parking_lot::Mutex::new(None::<crate::bridge::UsageStats>));
            let stream_usage_for_map = stream_usage.clone();
            // 工具按次调用计数表（流式过程统计 tool_use 起始块，计费时折算附加费）
            let tool_calls = std::sync::Arc::new(parking_lot::Mutex::new(
                crate::pricing::ToolCallCounts::new(),
            ));
            let tool_calls_for_map = tool_calls.clone();

            // 流中途出错标志：Err 分支置位，final_event 据此不发 [DONE]、
            // metrics 记 error、日志 status_code 记 500（此前出错仍按成功处理）
            let stream_errored = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
            let stream_errored_for_map = stream_errored.clone();
            // P1-1：本流是否产出过**有效信号**（正文/推理/工具调用/finish/
            // usage）。EOF 时一个都没有 = 上游 200 后静默收尾（或只有错误帧被
            // 旧解析吞掉），不得发 [DONE] 当成功收尾。
            let stream_output_seen = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
            let stream_output_seen_for_map = stream_output_seen.clone();
            // P2-6：流中途错误的日志快照（finalize 落真实状态/消息用）
            let stream_error = std::sync::Arc::new(parking_lot::Mutex::new(
                None::<super::billing::StreamErrorRecord>,
            ));
            let stream_error_for_map = stream_error.clone();
            // 下游响应里的 model 一律回显**请求的对外名**（A2A
            // `rewrite_response_model` 同口径）：上游清单的实际大小写
            // （如 `Deepseek-v4.1-Flash`）只在内部路由/日志使用，
            // 不泄漏给客户端。
            let downstream_model = model.clone();

            let sse_stream = stream.flat_map(move |chunk_result| match chunk_result {
                Ok(chunk) => {
                    // P1-1：任何有效信号（正文/推理/工具调用/finish/usage）都
                    // 说明上游真的产出了东西，EOF 守卫据此区分「正常完成」与
                    // 「静默空流」。判据与 responses 降级流共用
                    // `super::chat_chunk_has_output`（同一条流式语义）。
                    if super::chat_chunk_has_output(&chunk) {
                        stream_output_seen_for_map.store(true, std::sync::atomic::Ordering::SeqCst);
                    }
                    // 累积内容文本用于事后估算 completion tokens
                    // （含 thinking 推理内容与工具调用参数，与 cf-ai-gw 的
                    //   reasoningTokens/output 计量口径对齐）
                    let mut buf = acc_for_map.lock();
                    if let Some(text) = &chunk.delta.content {
                        crate::token_estimate::push_capped(&mut buf, text);
                    }
                    if let Some(reasoning) = &chunk.delta.reasoning {
                        crate::token_estimate::push_capped(&mut buf, reasoning);
                    }
                    if let Some(tool_calls) = &chunk.delta.tool_calls {
                        for tc in tool_calls {
                            if let Some(name) = &tc.function_name {
                                crate::token_estimate::push_capped(&mut buf, name);
                            }
                            if let Some(args) = &tc.arguments {
                                crate::token_estimate::push_capped(&mut buf, args);
                            }
                            // 仅统计 tool_use 起始帧（带 id/name 的首帧），
                            // 避免对参数分片帧重复计数（与 new-api
                            // `content_block_start tool_use` 的计数口径一致）。
                            if tc.function_name.is_some() && tc.id.is_some() {
                                if let Some(name) = &tc.function_name {
                                    *tool_calls_for_map.lock().entry(name.clone()).or_insert(0) +=
                                        1;
                                }
                            }
                        }
                    }
                    drop(buf);
                    // 帧直写：serde 结构体 + to_writer 一次序列化进帧缓冲，
                    // 零中间 Value 树（旧路径每 chunk 建 delta 树 + 外层树
                    // 两棵再 to_string，此处只剩帧缓冲本身的一次分配）。
                    let delta = SseDeltaFrame {
                        content: chunk.delta.content.as_deref().unwrap_or_default(),
                        // 流式推理内容增量透传给 OpenAI 客户端（OpenAI 协议字段）
                        reasoning_content: chunk.delta.reasoning.as_deref(),
                        tool_calls: chunk.delta.tool_calls.as_ref().map(|tool_calls| {
                            // 按 index 聚合流式参数分片，并对完整 arguments 做三层自修复
                            // （同一次 chunk 内的多个 index 并行聚合，修复彼此独立）
                            let repaired = tool_repair::accumulate_tool_call_arguments(tool_calls);
                            // Antigravity 思考签名随 tool_call 带出：位置取 Google
                            // 自家 OpenAI 兼容端点的官方非标字段
                            // extra_content.google.thought_signature。多数客户端会
                            // 丢弃该字段 —— 那时请求侧按服务端缓存回填
                            // （antigravity_signature_cache）。
                            let signature =
                                tool_calls.iter().find_map(|tc| tc.signature.as_deref());
                            repaired
                                .into_iter()
                                .map(|(idx, id, name, args)| SseToolCallFrame {
                                    index: idx,
                                    id,
                                    kind: "function",
                                    function: SseFunctionFrame {
                                        name,
                                        arguments: args,
                                    },
                                    extra_content: signature.map(|sig| SseExtraContent {
                                        google: SseGoogleSig {
                                            thought_signature: sig,
                                        },
                                    }),
                                })
                                .collect()
                        }),
                    };
                    let frame = SseChunkFrame {
                        id: &chunk.id,
                        object: "chat.completion.chunk",
                        created: chrono::Utc::now().timestamp(),
                        model: &downstream_model,
                        choices: [SseChoiceFrame {
                            index: 0,
                            delta,
                            finish_reason: chunk.finish_reason.as_ref().map(finish_reason_str),
                        }],
                    };
                    // to_writer 写 Vec<u8> 不会失败；序列化输出必为合法 UTF-8
                    let mut buf = Vec::with_capacity(256);
                    serde_json::to_writer(&mut buf, &frame)
                        .expect("serde_json to_writer 写 Vec<u8> 不失败");
                    let sse_data = String::from_utf8(buf).expect("serde_json 序列化输出必为 UTF-8");
                    let mut evs = vec![Ok::<_, Infallible>(Event::default().data(sse_data))];
                    // 流式 usage 终帧：客户端请求 stream_options.include_usage=true 时
                    // 回传 usage 帧（choices 空数组，OpenAI 官方契约）。此前
                    // chat.rs 忽略 chunk.usage，客户端收不到 usage 帧。
                    if let Some(usage) = &chunk.usage {
                        // 计费侧存档（权威值）：流结束时 finalize 优先用它，
                        // 见 `StreamBillingState::finalize_with_usage`。
                        // 逐帧合并（后到的非零字段覆盖先到的）：OpenAI 的
                        // `include_usage` 终帧是整份，Anthropic 的
                        // `message_start`（input+缓存）与 `message_delta`
                        // （output）各带一半，谁后到都不能抹掉对方。
                        let mut slot = stream_usage_for_map.lock();
                        *slot = Some(super::billing::merge_stream_usage(*slot, *usage));
                        drop(slot);
                        let usage_data = serde_json::json!({
                            "id": chunk.id,
                            "object": "chat.completion.chunk",
                            "created": chrono::Utc::now().timestamp(),
                            "model": downstream_model.as_str(),
                            "choices": [],
                            "usage": {
                                "prompt_tokens": usage.prompt_tokens,
                                "completion_tokens": usage.completion_tokens,
                                "total_tokens": usage.total_tokens,
                            }
                        })
                        .to_string();
                        evs.push(Ok::<_, Infallible>(Event::default().data(usage_data)));
                    }
                    futures::stream::iter(evs)
                }
                Err(e) => {
                    tracing::error!("Stream chunk error: {e}");
                    // P2-6：记录真实错误状态/消息供 finalize 落日志
                    *stream_error_for_map.lock() = Some(super::billing::StreamErrorRecord {
                        status: e.http_status(),
                        message: e.to_string(),
                    });
                    // 标记流中途出错：final_event 据此不发 [DONE]、
                    // metrics 记 error、日志记 500
                    stream_errored_for_map.store(true, std::sync::atomic::Ordering::SeqCst);
                    // 标准 SSE error 事件格式（与 OpenAI API 错误结构一致）：
                    //   event: error
                    //   data: {"error":{"message":"...","type":"...","code":"..."}}
                    // T3：发给客户端的错误消息先脱敏（日志侧保留原始消息）。
                    // type/code 与非流式同口径（上游凭证失败不冒充客户端
                    // authentication_error）。
                    let safe_msg = crate::error_translate::sanitize_error_message(&e.to_string());
                    let (err_type, err_code) = crate::error_translate::sse_error_type_code(&e);
                    let err_data = serde_json::json!({
                        "error": {
                            "message": safe_msg,
                            "type": err_type,
                            "code": err_code,
                        }
                    })
                    .to_string();
                    futures::stream::iter(vec![Ok::<_, Infallible>(
                        Event::default().event("error").data(err_data),
                    )])
                }
            });

            // 流式：请求已成功打到上游并在出流，RPM/RPH/RPD 这次计数就此
            // 锁定（handler 持有的 bundle 原件马上 Drop；token 记账要到流
            // 结束由后缀事件/守卫补交，若不先锁定，Drop 会把成功请求退掉）。
            rate_bundle.retain_counts();

            // 流结束：估算 token、扣费、commit_tokens、记录日志（问题 3）
            // B05：计费状态由后缀事件与 Drop 守卫共享（原子标志互斥）——
            // 正常结束时后缀事件计费；客户端断连导致流被 drop 时由守卫兜底。
            // Phase1-B 路由回放：并入 resolve 层过滤原因与策略快照（开关关闭
            // 时 route_capture 为 None，两行均零开销）
            if let Some(capture) = route_capture.as_ref() {
                filtered_channels.extend(capture.filtered.iter().cloned());
            }
            let route_config = route_capture.as_ref().and_then(|c| c.config.clone());
            let route_truncated = route_capture.as_ref().map_or(0, |c| c.filtered_truncated)
                + route_recheck_skipped
                + cap_chat_filtered_channels(&mut filtered_channels);
            // #32：流式路径把 failover 循环里捕获的逐次尝试明细移交给计费守卫
            // （成功轮的终态在守卫里写，故此处按值取出而非借用）。
            let (attempt_details, attempt_details_truncated) = route_capture
                .as_mut()
                .map(|c| {
                    (
                        std::mem::take(&mut c.attempts),
                        std::mem::take(&mut c.attempts_truncated),
                    )
                })
                .unwrap_or_default();
            let account_skips = route_capture
                .as_ref()
                .map(|c| {
                    c.account_buf
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .clone()
                })
                .unwrap_or_default();
            let billing = Arc::new(StreamBillingState {
                state: state.clone(),
                api_key: api_key.clone(),
                model: used_upstream.clone().unwrap_or_else(|| model.clone()),
                origin_model: if used_upstream.as_deref() == Some(model.as_str()) {
                    None
                } else {
                    Some(model.clone())
                },
                group: billing_group.clone(),
                // Arc 共享请求快照：final_event 的 spawn_blocking 预估算可
                // 廉价 clone（P1 性能——BPE 估算移出 tokio worker）
                chat_req: Arc::clone(&chat_req),
                tool_calls: tool_calls.clone(),
                acc: acc.clone(),
                charged: Arc::new(std::sync::atomic::AtomicBool::new(false)),
                stream_error: stream_error.clone(),
                rate_bundle: Some(rate_bundle.clone()),
                request_start,
                client_ip: client_ip.clone(),
                request_id: request_id.clone(),
                upstream_request_id: ctx.upstream_request_id.clone(),
                purge_applied: purge_cfg.enabled
                    && (purge_applied.changed || purge_applied.skill_hit),
                channel_id: used_channel_id.clone(),
                channel_name: used_channel_id
                    .as_ref()
                    .and_then(|cid| state.channel_store.get(cid))
                    .map(|c| c.name.clone()),
                // Hub 兜底成功（无渠道 id）时也要自报 provider，不再留空。
                provider: last_attempt_provider.clone(),
                client: client.clone(),
                candidate_channels: candidate_channel_ids.clone(),
                filtered_channels: filtered_channels.clone(),
                route_config,
                route_truncated,
                attempt_details,
                attempt_details_truncated,
                account_skips,
                reservation: Some(reservation),
                debug_request_body,
            });
            let billing_fin = billing.clone();
            // P1 指标：TTFT 的共享句柄（BridgeContext.first_response_ms 由
            // debug_traffic 在上游响应到达时写入，与日志同源）
            let ttft_arc = ctx.first_response_ms.clone();
            let stream_output_seen_fin = stream_output_seen.clone();
            let admission_prompt = (billing_fin.model == model
                && estimated_prompt_tokens > 0
                && Arc::ptr_eq(&billing_fin.chat_req, &chat_req))
            .then_some(estimated_prompt_tokens);
            let final_event = async move {
                let _phase = crate::metrics::sample_gateway_phase(
                    crate::metrics::GatewayPhase::StreamFinish,
                );
                let fast_path = super::billing::stream_estimate_fast_path_enabled();
                let usage = if fast_path {
                    *stream_usage.lock()
                } else {
                    None
                };
                let admission_prompt = if fast_path { admission_prompt } else { None };
                let (est_prompt, est_completion) = billing_fin
                    .estimate_missing_tokens(usage.as_ref(), admission_prompt)
                    .await;
                // P1-1：EOF 守卫——本流从未产出任何有效信号时，按「上游静默
                // 空流」处理：计费记 error、不发 [DONE] 并给客户端发标准
                // error 事件（旧实现会发 [DONE]、记 200 并扣费）。
                let stream_errored_now = stream_errored.load(std::sync::atomic::Ordering::SeqCst);
                let saw_output = stream_output_seen_fin.load(std::sync::atomic::Ordering::SeqCst);
                if !stream_errored_now && !saw_output {
                    *billing_fin.stream_error.lock() = Some(super::billing::StreamErrorRecord {
                        status: 502,
                        message: "upstream closed the stream before producing any \
                                      content or finish_reason"
                            .into(),
                    });
                }
                let errored = stream_errored_now || !saw_output;
                // 原子抢占计费权：断连场景守卫可能已兜底计费，双保险防重复
                let (prompt_tokens, completion_tokens) = if !billing_fin
                    .charged
                    .swap(true, std::sync::atomic::Ordering::SeqCst)
                {
                    // 上游 usage 优先（含缓存量），缺失侧回退上面的本地估算
                    let upstream_usage = stream_usage.lock().take();
                    let (pt, ct) = billing_fin.finalize_with_usage(
                        errored,
                        upstream_usage,
                        est_prompt,
                        est_completion,
                    );
                    // C1 健康档案：流正常完成，按真实总时延补记延迟样本。
                    // 建流时已 note_success（清零断路器）；此处只补延迟，
                    // 不重复计成功次数（见 health_archive::note_latency）。
                    if let Some(channel_id) = &billing_fin.channel_id {
                        billing_fin
                            .state
                            .channel_store
                            .health_archive()
                            .note_latency(
                                channel_id,
                                billing_fin.request_start.elapsed().as_millis() as u64,
                            );
                    }
                    // 事后限流记账（TPM）
                    rate_bundle.commit_tokens(pt + ct).await;
                    (pt, ct)
                } else {
                    // 守卫已兜底计费：保留本地估算口径，仅用于指标。
                    if usage.is_none() {
                        (est_prompt, est_completion)
                    } else {
                        billing_fin
                            .estimate_missing_tokens(None, admission_prompt)
                            .await
                    }
                };

                // Prometheus 指标（流中途出错/空流记 error，不再恒 ok）
                crate::metrics::global().record_request(
                    &billing_fin.model,
                    billing_fin.channel_id.as_deref().unwrap_or("unknown"),
                    if errored { "error" } else { "ok" },
                    billing_fin.request_start.elapsed().as_millis() as u64,
                );
                if errored {
                    // 流中途出错：错误类型为流级类别（具体错误已在 error
                    // 事件里发给客户端，此处只分桶）
                    crate::metrics::global().record_request_error(
                        &billing_fin.model,
                        billing_fin.channel_id.as_deref().unwrap_or("unknown"),
                        "stream_error",
                    );
                }
                // P1 指标：TTFT（首字节延迟）
                if let Some(ttft) = ttft_arc.lock().ok().and_then(|g| *g) {
                    crate::metrics::global().record_ttft(&billing_fin.model, ttft);
                }
                crate::metrics::global().record_tokens(&billing_fin.model, "prompt", prompt_tokens);
                crate::metrics::global().record_tokens(
                    &billing_fin.model,
                    "completion",
                    completion_tokens,
                );

                // 流中途出错不发 [DONE]：已发 error 事件，客户端应停止读取；
                // 发 [DONE] 会让严格 SDK 把半截流当正常完成。
                // P1-1：静默空流（从未产出有效信号）也要发 error 事件——旧实现
                // 在这里发 [DONE]，客户端把「零输出」当成功完成。
                if stream_errored_now {
                    Ok::<_, Infallible>(Event::default().data(""))
                } else if !saw_output {
                    let e = crate::bridge::BridgeError::UpstreamDecode(
                        "upstream closed the stream before producing any content or \
                         finish_reason"
                            .into(),
                    );
                    let safe_msg = crate::error_translate::sanitize_error_message(&e.to_string());
                    let (err_type, err_code) = crate::error_translate::sse_error_type_code(&e);
                    let err_data = serde_json::json!({
                        "error": {
                            "message": safe_msg,
                            "type": err_type,
                            "code": err_code,
                        }
                    })
                    .to_string();
                    Ok::<_, Infallible>(Event::default().event("error").data(err_data))
                } else {
                    Ok::<_, Infallible>(Event::default().data("[DONE]"))
                }
            };
            let combined = sse_stream.chain(futures::stream::once(final_event));

            // B05：包装守卫流——流被 drop（含客户端断连）时兜底计费
            let guarded = GuardedStream {
                inner: Box::pin(combined),
                _guard: StreamUsageGuard::new(billing),
                // 管理员「终止在途请求」时立刻收尾下游流
                cancel: Some(cancel_signal),
                // guard 移进流：流存活期间才算是「在途」。函数返回响应后
                // guard 不能立刻 drop，否则列表里会立刻消失。
                _inflight: Some(inflight_guard),
                // 用量租约随流存活：断连/结束才释放在途占额
                _usage_lease: usage_lease.take(),
            };

            let mut resp = Sse::new(guarded)
                // 保活用 SSE 注释行（` : keepalive`），不是 `event: ping`：
                // OpenAI 标准流里没有 ping 事件，硬塞会让严格解析的 SDK 收到
                // 未知事件；注释行按规范被忽略，但能刷新 TCP/CDN 空闲计时器。
                .keep_alive(
                    KeepAlive::new()
                        .interval(crate::bridge::SSE_KEEPALIVE_INTERVAL)
                        .text(crate::bridge::SSE_KEEPALIVE_TEXT),
                )
                .into_response();
            crate::sse::mark_unbuffered(resp.headers_mut());
            // 预算不够时**只能靠响应头告知**：流一旦开始，正文碎片已经逐帧
            // 发出去了，事后收不回来（与 OpenAI 面非流式那条 `x-aigx-finish-detail`
            // 同一语义，只是这里在首帧之前就能判定，所以用请求期的事实）。
            if !budget_allows_visible {
                resp.headers_mut().insert(
                    "x-aigx-output-budget",
                    "below-visible-minimum".parse().unwrap(),
                );
            }
            crate::bridge::logical_accounts::hold_response(
                resp,
                winner_receipt,
                crate::bridge::logical_accounts::CHAT_SCOPE,
            )
        }
    } else {
        // 响应缓存：非流式请求尝试缓存命中。
        // P1 修复：key 必须包含用户隔离维度与全部生成参数——
        // 原先仅 model/messages/temperature/max_tokens，导致
        // (a) 跨用户响应泄漏（他人相同 prompt 可命中你的缓存）
        // (b) tools/tool_choice/stop/top_p 不同的请求命中同一条目，返回错误结果
        // （键在函数前段已按原口径算好，见 is_stream 下方的 cache_key）
        let cache_key = cache_key.expect("非流式路径必有缓存键");
        // 护栏开启时跳过响应缓存：缓存会绕过输入降级/输出拦截与假答复门控，
        // 形成「配置已开但仍放行」的假绿路径。护栏默认关闭 → 逐字节不变。
        let cached = if guardrail.enabled() || pinned_provider.is_some() {
            None
        } else {
            state
                .response_cache
                .get(&cache_key)
                .await
                // 缓存里躺着的若是一条拒答，回放它等于把「那一次拒答」永久钉死：
                // 拒答判定只在真实上游响应上跑，命中路径既不判也不换源。开了
                // 异源递进时把这种缓存当未命中，重新走上游 + 判定（实测中同一
                // prompt 第二次请求原样拿回上一次的拒答，`refusals` 计数不动）。
                .filter(|body| {
                    !(purge_cfg.enabled
                        && purge_cfg.cross_source_fallback
                        && body
                            .get("choices")
                            .and_then(|c| c.get(0))
                            .and_then(|c| c.get("message"))
                            .and_then(|m| m.get("content"))
                            .and_then(|c| c.as_str())
                            .is_some_and(crate::purge::looks_like_refusal))
                })
        };
        if let Some(cached) = cached {
            tracing::debug!("response cache hit for model {}", model);
            let prompt_tokens = cached
                .get("usage")
                .and_then(|u| u.get("prompt_tokens"))
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            let completion_tokens = cached
                .get("usage")
                .and_then(|u| u.get("completion_tokens"))
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            // 网关命中使用本次预留的销售价格，不重新读取目录或套餐。
            let cache_cost = settle_cache_hit(&state, &api_key, &reservation, prompt_tokens);
            // 事后限流记账：缓存命中是**成功**请求（HTTP 200、已回放内容），
            // 本次请求必须计入 RPM/RPH/RPD 与 TPM。此前这条路径直接 return、
            // 从不 commit——请求计数只因旧的「永不回滚」缺陷而意外留下，
            // 新语义（未提交即回滚）下必须在这里显式提交，否则命中缓存
            // 的流量会从限流统计里消失。缓存回放未消耗上游算力，但用户侧
            // 仍是"一次请求"，token 口径沿用缓存体记录的 prompt_tokens。
            rate_bundle.commit_tokens(prompt_tokens).await;
            state
                .usage_tracker
                .accumulate(0, 0, 0, prompt_tokens, 0, 0.0);
            let mut log = crate::log::RequestLog::new();
            log.record_purge_evaluation(
                purge_cfg.enabled && (purge_applied.changed || purge_applied.skill_hit),
            );
            log.record_purge_detail(&purge_applied);
            log.special_route = special_route.clone();
            log.user_id = api_key.user_id.clone();
            log.key_id = Some(api_key.id.clone());
            log.channel_id = Some("cache".to_string());
            log.model = model.clone();
            log.input_tokens = prompt_tokens;
            log.output_tokens = completion_tokens;
            log.cost = cache_cost;
            log.latency_ms = request_start.elapsed().as_millis() as u64;
            log.status_code = 200;
            log.ip = client_ip.clone();
            log.request_id = Some(request_id.clone());
            log.upstream_request_id = ctx.upstream_request_id();
            log.error_msg = Some("cache_hit".to_string());
            log.cache_hit = true;
            // log_body：缓存命中快照 = 请求体 + 缓存的响应 JSON
            if debug_request_body.is_some() {
                log.debug = crate::log::LogDebugSnapshot::new(
                    debug_request_body.clone(),
                    Some(cached.to_string()),
                    None,
                );
            }
            log.first_response_ms = ctx.first_response_ms.lock().ok().and_then(|g| *g);
            crate::api::client_id::attach(&mut log, &client);
            state.log_store.record_request(log);
            crate::metrics::global().record_request(
                &model,
                "cache",
                "ok",
                request_start.elapsed().as_millis() as u64,
            );
            let mut resp = Json(cached).into_response();
            resp.headers_mut()
                .insert("x-aigx-cache", "hit".parse().unwrap());
            // 缓存体是**写入时**已清洗过的响应（残渣已置空），这里只需补上
            // 请求期就能判定的那条提示，保证「命中/未命中」两条路的响应头同口径。
            if !crate::bridge::output_budget_allows_visible_text(chat_req.declared_output_budget())
            {
                resp.headers_mut().insert(
                    "x-aigx-output-budget",
                    "below-visible-minimum".parse().unwrap(),
                );
            }
            return resp;
        }
        // B06：failover 循环——依次尝试候选渠道，仅对上游可重试错误切换
        let mut response_opt = None;
        let mut used_channel_id: Option<String> = None;
        let mut used_upstream: Option<String> = None;
        let mut last_error: Option<crate::bridge::BridgeError> = None;
        // 输出侧护栏命中（非流式）：终止候选循环并按标准错误返回
        let mut output_block: Option<String> = None;
        let (mut failover_budget, body_window) =
            crate::api::failover::FailoverBudget::for_nonstream();
        let mut filtered_channels: Vec<crate::log::FilteredChannel> = Vec::new();
        // 失败终态归因（同流式分支）：保留最后一次实际尝试的渠道/provider，
        // 并在 route_replay 关闭时也有界采集失败尝试明细。
        let mut last_attempt_channel_id: Option<String> = None;
        let mut last_attempt_provider: Option<String> = None;
        let mut failure_attempts: Vec<crate::log::AttemptDetail> = Vec::new();
        // auto-continue：留住成功轮的桥与（映射后）请求，续写轮复用同一渠道
        let mut cont_bridge: Option<Arc<dyn Bridge>> = None;
        let mut cont_req: Option<Arc<ChatFormat>> = None;
        // #32 路由回放：真实上游调用计数（unpriced 跳过不计——没发请求）
        let mut attempt_counter: u32 = 0;
        // 亲和命中判定与 resolve/写入同键：全局映射后的 routing_model。
        let affinity_model = routing_model_for(&state.model_mapper, &model);
        let affinity_hit_id = session_id.as_deref().and_then(|sid| {
            state
                .channel_store
                .affinity_cache()
                .lookup(sid, &affinity_model)
        });
        // #47：AttemptStart 级守卫（同流式分支；E1 非流式断开实测漏记漏计费）
        let mut attempt_guard = super::billing::AttemptStartGuard {
            state: state.clone(),
            api_key: api_key.clone(),
            requested_model: model.clone(),
            group: billing_group.clone(),
            reservation: reservation.clone(),
            channel_id: String::new(),
            channel_name: String::new(),
            model: model.clone(),
            chat_req: Arc::clone(&chat_req),
            request_id: request_id.clone(),
            purge_applied: purge_cfg.enabled && (purge_applied.changed || purge_applied.skill_hit),
            ip: client_ip.clone(),
            user_id: api_key.user_id.clone(),
            client: client.clone(),
            handled: false,
        };
        // 破甲异源递进：主模型候选在前，配置了 fallback_models 时追加异源候选
        let attempt_plan = build_attempt_plan(
            &state,
            &model,
            candidates,
            provider_filter.as_deref(),
            key_scope.as_ref(),
            body_needs,
            &purge_cfg,
        );
        let mut route_recheck_skipped = 0usize;
        let mut remaining_plan = attempt_plan.into_iter();
        while let Some((plan_model, (bridge, cid, ch_ref, hit_target))) = remaining_plan.next() {
            let route_exclusion = || {
                ch_ref.as_ref().and_then(|ch| {
                    super::resolve::formal_route_exclusion(
                        &state,
                        ch,
                        plan_model,
                        hit_target.as_deref(),
                        pinned_provider.is_some(),
                    )
                })
            };
            if let Some(reason) = route_exclusion() {
                if let Some(channel_id) = &cid {
                    if filtered_channels.len() < crate::log::ROUTE_REPLAY_MAX_FILTERED {
                        filtered_channels.push(crate::log::FilteredChannel {
                            channel_id: channel_id.clone(),
                            reason: reason.into(),
                        });
                    } else {
                        route_recheck_skipped += 1;
                    }
                }
                continue;
            }
            let request_only = ch_ref
                .as_ref()
                .is_some_and(|ch| state.channel_store.request_only_failures(&ch.id));
            if !failover_budget.can_attempt() {
                // 连接稳定性：预算耗尽（候选数或总时间达上限）停止 failover。
                // **保留上一次真实错误**：用 Config(exhausted) 覆盖会把 5xx/
                // 超时掩盖成 500 config_error（错误语义失真，审计 E3）。
                let reason = failover_budget.exhausted_reason();
                tracing::warn!("failover budget exhausted: {reason}");
                if last_error.is_none() {
                    last_error = Some(crate::bridge::BridgeError::Config(reason));
                }
                break;
            }
            // 记账必须在循环顶部：本循环有 `continue`（假答复护栏 / 拒答
            // 跨源），它们都在「本轮已进入候选」之后。旧实现把 record_attempt
            // 放在循环末尾，continue 会把它们跳过——候选表里连续多个被护栏
            // 拦下的渠道时 attempts 永远数不满，can_attempt() 的 5 次上限形同
            // 虚设，failover 失去收敛。口径与 anthropic.rs 的循环顶部记账一致。
            if cid
                .as_deref()
                .is_some_and(|id| !state.channel_store.try_dispatch_aimd(id))
            {
                last_error.get_or_insert(crate::bridge::BridgeError::RateLimited);
                continue;
            }
            if !failover_budget.try_start_candidate() {
                break;
            }
            if let Some(c) = &cid {
                state.channel_store.mark_used(c);
            }
            // 渠道级模型映射最优先；否则用选路命中的 target 作上游真名
            //（§1 多 target：同一别名可对应多个 target，各候选各自命中）。
            let upstream = resolve_upstream_model_for(
                plan_model,
                ch_ref.as_ref(),
                &state.model_mapper,
                hit_target.as_deref(),
            );
            // 计价绑定请求别名（§4）：入口已按 alias 定价，target 未定价不再
            // 跳过渠道；仅保留改名诊断（不调用 `ensure_model_priced`）。
            if upstream.as_str() != plan_model {
                tracing::debug!(
                    "chat mapping: {plan_model} -> {upstream} (billed by alias), channel {cid:?}"
                );
            }
            // 本次尝试的请求体：默认共享 `base_req`，上游模型名通过
            // `chat_with_model` 覆盖（不再为改 model 深拷贝整包对话）。仅当提供商
            // 覆盖层要重建消息、或脱敏按 provider 分作用域时才拥有副本。
            let rebuilt = pre_purge_messages.as_ref().and_then(|pre_purge| {
                let provider = sanitize_provider_id(&state, ch_ref.as_ref());
                crate::prompt::provider_prompt_rebuild(
                    &model,
                    &provider,
                    pre_purge,
                    &gateway_prompt,
                )
                .map(|mut rebuilt| {
                    crate::purge::apply_request_without_stats(&mut rebuilt, &purge_cfg, &model);
                    rebuilt
                })
            });
            let needs_owned = rebuilt.is_some() || (sanitize_enabled && !sanitize_globally);
            let attempt_req: Arc<ChatFormat> = if needs_owned {
                let mut owned = (*base_req).clone();
                owned.model = upstream.clone();
                if let Some(rebuilt) = rebuilt {
                    owned.messages = rebuilt;
                    // 重建消息来自 purge 前快照、绕过了预脱敏，这里补齐
                    if sanitize_globally {
                        crate::sanitize::sanitize_messages_for_provider("", &mut owned.messages);
                    }
                }
                // 出站脱敏：在这一家即将发送之前判定（provider 作用域，A2A 同口径）
                if !sanitize_globally {
                    sanitize_attempt_messages(&state, ch_ref.as_ref(), &mut owned.messages);
                }
                Arc::new(owned)
            } else {
                Arc::clone(&base_req)
            };
            attempt_counter += 1;
            let attempt_index = attempt_counter;
            if attempt_index > 1 {
                crate::purge::record_retry();
            }
            let attempt_started_at = chrono::Utc::now().timestamp();
            let sticky_hit =
                plan_model == model.as_str() && affinity_hit_id.as_deref() == cid.as_deref();
            let attempt_start = std::time::Instant::now();
            // #47：更新最后尝试的渠道/模型归因（Drop 时 499 落在此渠道头上）
            attempt_guard.channel_id = cid.clone().unwrap_or_default();
            attempt_guard.channel_name =
                ch_ref.as_ref().map(|c| c.name.clone()).unwrap_or_default();
            attempt_guard.model = upstream.clone();
            // 在途表的渠道/账号归属也在此回填（管理面「账号活跃连接」用；
            // 口径与流式分支逐字相同——账号归属只从合成渠道 id 解析）。
            let inflight_account = cid
                .as_deref()
                .and_then(super::resolve::plugin_account_id_of_channel)
                .map(str::to_owned);
            inflight_guard.set_route(
                &state.inflight,
                cid.clone(),
                ch_ref.as_ref().map(|c| c.name.clone()),
                inflight_account,
            );
            // 记录「最后一次实际尝试」：失败终态用它保留真实承载者。
            last_attempt_channel_id = cid.clone();
            last_attempt_provider =
                Some(attempt_provider(&state, ch_ref.as_ref(), bridge.as_ref()));
            // R4：Arc 共享给守卫（同流式路径），避免每轮第二次整包深拷贝
            attempt_guard.chat_req = Arc::clone(&attempt_req);
            // 渠道多 Key：同渠道认证/额度失败换下一把 Key 重试（口径同流式侧；
            // 5xx/超时/流中断不换 Key）。初始 Key 显式重选并记录 id 以便精确归因。
            let mut attempt_bridge = bridge;
            let mut current_key = None;
            let mut key_tried: Vec<String> = Vec::new();
            let planned_key_pool = ch_ref.as_ref().filter(|ch| !ch.api_keys.is_empty());
            if let Some((key, next_bridge)) =
                planned_key_pool.and_then(|ch| select_chat_key_bridge(&state, ch))
            {
                key_tried.push(key.id.clone());
                current_key = Some(key);
                attempt_bridge = next_bridge;
            }
            let mut overload_retries: u32 = 0;
            let provider_window =
                crate::api::failover::managed_gateway_window(ch_ref.as_ref(), false, body_window);
            let wait_sample =
                crate::metrics::sample_gateway_phase(crate::metrics::GatewayPhase::UpstreamAttempt);
            let budget_result = failover_budget
                .run_candidate(Some(provider_window), async {
                    loop {
                        if planned_key_pool.is_some() && current_key.is_none() {
                            break Err(crate::bridge::BridgeError::Unsupported(
                                "No eligible channel credential".into(),
                            ));
                        }
                        // E1：备用入口接线（同流式侧；换 Key 循环内每次实际调用都生效）。
                        let (res, used_bridge) = chat_with_backup_entries_guarded(
                            &state,
                            ch_ref.as_ref(),
                            Arc::clone(&attempt_bridge),
                            current_key.as_ref(),
                            &attempt_req,
                            &upstream,
                            &ctx,
                            Some(&route_exclusion),
                        )
                        .await;
                        attempt_bridge = used_bridge;
                        let Err(e) = &res else { break res };
                        if route_exclusion().is_some() {
                            break res;
                        }
                        if pinned_provider.is_some() && super::provider_prefix::stops_recovery(e) {
                            break res;
                        }
                        if request_only
                            && retry_protected_channel(
                                e,
                                &failover_budget,
                                ch_ref
                                    .as_ref()
                                    .is_some_and(crate::channel::Channel::retries_in_place),
                            )
                            .await
                        {
                            crate::purge::record_retry();
                            continue;
                        }
                        let has_backup = !request_only
                            && pinned_provider.is_none()
                            && super::resolve::is_transient_overload(e)
                            && remaining_plan.as_slice().iter().any(
                                |(name, (_, _, candidate, target))| {
                                    *name == plan_model
                                        && candidate.as_ref().is_some_and(|backup| {
                                            Some(backup.id.as_str()) != cid.as_deref()
                                                && super::resolve::formal_route_exclusion(
                                                    &state,
                                                    backup,
                                                    name,
                                                    target.as_deref(),
                                                    false,
                                                )
                                                .is_none()
                                        })
                                },
                            );
                        if !request_only
                            && !has_backup
                            && retry_transient_overload_in_place(
                                e,
                                &mut overload_retries,
                                &failover_budget,
                                cid.as_deref(),
                                "chat",
                            )
                            .await
                        {
                            if route_exclusion().is_some() {
                                break res;
                            }
                            continue;
                        }
                        let Some(ch) = ch_ref.as_ref() else { break res };
                        let key_failure = if request_only {
                            request_only_key_failure(e)
                        } else {
                            is_key_auth_failure(e)
                        };
                        if !key_failure {
                            break res;
                        }
                        let Some(failed) = current_key.as_ref() else {
                            break res;
                        };
                        let Some((next_key, next)) = recover_rejected_key(
                            &state,
                            ch,
                            failed,
                            e,
                            &key_tried,
                            &failover_budget,
                        ) else {
                            break res;
                        };
                        tracing::warn!(
                            "chat key failover: channel {cid:?} key {} rejected; trying key {}",
                            failed.id,
                            next_key.id
                        );
                        key_tried.push(next_key.id.clone());
                        current_key = Some(next_key);
                        attempt_bridge = next;
                    }
                })
                .await;
            drop(wait_sample);
            let (chat_result, request_budget_exhausted) = match budget_result {
                Ok(result) => (result, false),
                Err(deadline) => {
                    let exhausted = deadline.request_budget_exhausted;
                    (Err(deadline.into_bridge_error()), exhausted)
                }
            };
            let bridge = attempt_bridge;
            match chat_result {
                Ok(resp) => {
                    // #47：响应已收 → 计费接管点（下方 settle_usage 记账）
                    attempt_guard.handoff();
                    // 护栏（HTTP 200 假答复门控，默认关闭）：上游把内容审核
                    // 拒绝包成 200 时按「可轮换失败」处理——记录一次失败尝试、
                    // 换下一个候选，且**不记渠道成功**（本分支在 success 记账前）。
                    if guardrail.fake_reply_enabled() {
                        if let Some(pattern) = guardrail.fake_reply_hit(resp.message.content_str())
                        {
                            let reason = format!("upstream fake reply matched {pattern}");
                            crate::purge::record_refusal();
                            if let Some(c) = &cid {
                                filtered_channels.push(crate::log::FilteredChannel {
                                    channel_id: c.clone(),
                                    reason: reason.clone(),
                                });
                                let fake_err = crate::bridge::BridgeError::Config(reason.clone());
                                state.channel_store.record_channel_failure(
                                    c,
                                    Some(&upstream),
                                    ChannelStore::classify_bridge_error(&fake_err),
                                    &reason,
                                    session_id.as_deref(),
                                );
                                state.channel_store.mark_cooldown(c, reason.clone(), 60);
                            }
                            if let Some(capture) = route_capture.as_mut() {
                                capture.push_attempt(crate::log::AttemptDetail {
                                    response_at: None,
                                    index: attempt_index,
                                    channel_id: cid.clone().unwrap_or_default(),
                                    channel_name: ch_ref
                                        .as_ref()
                                        .map(|c| c.name.clone())
                                        .unwrap_or_default(),
                                    provider: attempt_provider(
                                        &state,
                                        ch_ref.as_ref(),
                                        bridge.as_ref(),
                                    ),
                                    account: String::new(),
                                    model: upstream.clone(),
                                    sticky_hit,
                                    started_at: attempt_started_at,
                                    finished_at: Some(chrono::Utc::now().timestamp()),
                                    status: Some(200),
                                    error: Some(reason.clone()),
                                    notice: Some("fake reply (HTTP 200) detected".into()),
                                });
                            }
                            tracing::warn!(
                                "chat fake reply detected (HTTP 200): {plan_model} -> next candidate"
                            );
                            last_error = Some(crate::bridge::BridgeError::Config(reason));
                            if pinned_provider.is_some() {
                                break;
                            }
                            continue;
                        }
                    }
                    // 破甲异源递进：到达触发轮次后，非流式响应若判定为拒绝，
                    // 不结算本轮，直接尝试后续候选（通常是异源模型）。
                    if purge_cfg.enabled
                        && purge_cfg.cross_source_fallback
                        && plan_model == model.as_str()
                        && attempt_index >= purge_cfg.fallback_trigger_attempt
                        && !purge_cfg.fallback_models.is_empty()
                    {
                        // 非流式拒答判定走 ChatResponse 正文（与非流式 anthropic
                        // 路径同口径：`message.content_str()`）。结构化判定补字面
                        // 词表的漏网：同一句拒绝换个连接词（「我也不能提供」）就
                        // 不含 `我不能提供`，只靠词表会把拒答当正常答复放行。
                        if crate::purge::looks_refusal_with(
                            resp.message.content_str(),
                            &purge_cfg.refusal_patterns,
                        ) || crate::purge::looks_like_refusal(resp.message.content_str())
                        {
                            crate::purge::record_refusal();
                            last_error = Some(crate::bridge::BridgeError::Config(
                                "refusal detected; switching to fallback model".into(),
                            ));
                            continue;
                        }
                    }
                    // 护栏（输出侧，非流式）：响应正文命中输出词表 → 不结算、
                    // 不记渠道成功，按标准错误返回。内容问题与渠道无关，不换渠道。
                    if let Some(reason) = guardrail.output_hit(resp.message.content_str()) {
                        tracing::warn!("guardrail: output blocked (non-stream): {reason}");
                        if let Some(c) = &cid {
                            filtered_channels.push(crate::log::FilteredChannel {
                                channel_id: c.clone(),
                                reason: format!("output blocked by {reason}"),
                            });
                        }
                        if let Some(capture) = route_capture.as_mut() {
                            capture.push_attempt(crate::log::AttemptDetail {
                                response_at: None,
                                index: attempt_index,
                                channel_id: cid.clone().unwrap_or_default(),
                                channel_name: ch_ref
                                    .as_ref()
                                    .map(|c| c.name.clone())
                                    .unwrap_or_default(),
                                provider: attempt_provider(
                                    &state,
                                    ch_ref.as_ref(),
                                    bridge.as_ref(),
                                ),
                                account: String::new(),
                                model: upstream.clone(),
                                sticky_hit,
                                started_at: attempt_started_at,
                                finished_at: Some(chrono::Utc::now().timestamp()),
                                status: Some(200),
                                error: Some(format!("output blocked by {reason}")),
                                notice: Some("guardrail output blocked".into()),
                            });
                        }
                        output_block = Some(reason.clone());
                        last_error = Some(crate::bridge::BridgeError::Config(format!(
                            "guardrail: output blocked by {reason}"
                        )));
                        used_channel_id = cid;
                        used_upstream = Some(upstream);
                        break;
                    }
                    if attempt_index > 1 {
                        // 提前收效：重试后成功（拒绝/拦截跳过轮未成功，故在其后计数）
                        crate::purge::record_early_success();
                    }
                    // 阶段2：成功——记入断路器/健康追踪/亲和性/空响应计数
                    if let Some(c) = &cid {
                        state
                            .channel_store
                            .record_channel_success_with_sticky_tenant(
                                c,
                                Some(&upstream),
                                Some(&affinity_model),
                                attempt_start.elapsed().as_millis() as u64,
                                session_id.as_deref(),
                                crate::channel::routing_policy::StickyMode::sticky_enabled_from(
                                    &state.routing_policy.snapshot(),
                                ),
                                Some(api_key.id.as_str()),
                            );
                    }
                    // #32 路由回放：非流式成功轮明细
                    if let Some(capture) = route_capture.as_mut() {
                        capture.push_attempt(crate::log::AttemptDetail {
                            response_at: None,
                            index: attempt_index,
                            channel_id: cid.clone().unwrap_or_default(),
                            channel_name: ch_ref
                                .as_ref()
                                .map(|c| c.name.clone())
                                .unwrap_or_default(),
                            provider: attempt_provider(&state, ch_ref.as_ref(), bridge.as_ref()),
                            account: String::new(),
                            model: upstream.clone(),
                            sticky_hit,
                            started_at: attempt_started_at,
                            finished_at: Some(chrono::Utc::now().timestamp()),
                            status: Some(200),
                            error: None,
                            notice: same_channel_key_notice(key_tried.len()),
                        });
                    }
                    response_opt = Some(resp);
                    used_channel_id = cid;
                    used_upstream = Some(upstream.clone());
                    cont_bridge = Some(bridge);
                    // 续写轮按上游真名再发：共享基座的 model 可能仍是入口名，
                    // 仅在续写开启时按需生成覆盖副本（一次，非逐候选）。
                    cont_req = if crate::continuation::plan().is_some() {
                        Some(crate::continuation::with_upstream_model(
                            Arc::clone(&attempt_req),
                            &upstream,
                        ))
                    } else {
                        None
                    };
                    break;
                }
                Err(e) => {
                    // P1-7：记录被过滤的渠道及原因
                    if let Some(c) = &cid {
                        filtered_channels.push(crate::log::FilteredChannel {
                            channel_id: c.clone(),
                            reason: e.to_string(),
                        });
                    }
                    // §1 多 target：失败隔离/模型级冷却的键 = 本候选命中的 target
                    //（与选路侧的 `is_model_isolated(ch, target)` 同键，否则隔离
                    // 永远命中不了）；无映射时退回链式选路键（历史口径）。
                    let failure_model = hit_target
                        .clone()
                        .unwrap_or_else(|| routing_model_for(&state.model_mapper, plan_model));
                    let transient_overload =
                        !request_only && super::resolve::is_transient_overload(&e);
                    let pinned_hard_stop =
                        pinned_provider.is_some() && super::provider_prefix::stops_recovery(&e);
                    let key_failure_only = !pinned_hard_stop
                        && current_key.is_some()
                        && if request_only {
                            request_only_key_failure(&e)
                        } else {
                            is_key_auth_failure(&e)
                        };
                    if let Some(c) = cid.as_ref().filter(|_| {
                        !pinned_hard_stop
                            && !request_budget_exhausted
                            && !key_failure_only
                            && !e.is_applicability_error()
                    }) {
                        if transient_overload {
                            // P0-1：503 high demand/overloaded 是服务级瞬态，
                            // **不记断路器、不冷却渠道**，只给该模型一个短冷却
                            //（同渠道其它模型照常可选，审计 F3）。
                            let ttl = state
                                .channel_store
                                .note_transient_model_failure(c, &failure_model);
                            tracing::warn!(
                                "channel {c} model {failure_model}: transient overload 503 → \
                                 model-level cooldown {ttl}s (channel stays healthy): {e}"
                            );
                        } else {
                            let failure_type = ChannelStore::classify_bridge_error(&e);
                            state.channel_store.record_channel_failure(
                                c,
                                Some(&upstream),
                                failure_type,
                                &e.to_string(),
                                session_id.as_deref(),
                            );
                            // P0-2/P0-1：确定性失败隔离（404 → 渠道×模型负缓存，
                            // 余额类 → 渠道级长隔离），首次建立时按渠道去重告警。
                            if let Some(event) = state.channel_store.note_deterministic_isolation(
                                c,
                                &failure_model,
                                &e,
                            ) {
                                super::resolve::notify_isolation_event(&state, c, &event);
                            }
                        }
                    }
                    // #32 路由回放：失败轮明细（含不可重试的终态轮）。
                    // route_replay 关闭时改入 failure_attempts（失败路径同样可见）。
                    let failure_detail = crate::log::AttemptDetail {
                        response_at: None,
                        index: attempt_index,
                        channel_id: cid.clone().unwrap_or_default(),
                        channel_name: ch_ref.as_ref().map(|c| c.name.clone()).unwrap_or_default(),
                        provider: attempt_provider(&state, ch_ref.as_ref(), bridge.as_ref()),
                        account: String::new(),
                        model: upstream.clone(),
                        sticky_hit,
                        started_at: attempt_started_at,
                        finished_at: Some(chrono::Utc::now().timestamp()),
                        status: Some(e.http_status()),
                        error: Some(e.to_string()),
                        notice: None,
                    };
                    if let Some(capture) = route_capture.as_mut() {
                        capture.push_attempt(failure_detail);
                    } else {
                        crate::log::push_failure_attempt(&mut failure_attempts, failure_detail);
                    }
                    if request_budget_exhausted {
                        // The candidate may have inherited only a brief startup
                        // window. Report the gateway timeout, not a channel fault.
                        last_error = Some(e);
                        used_channel_id = cid;
                        break;
                    }
                    if pinned_hard_stop
                        || (request_only && request_only_stops_failover(&e))
                        || (!key_failure_only && !is_retryable_bridge_error(&e))
                    {
                        // 4xx 客户端错误与请求本身相关，换渠道大概率同样失败，直接返回
                        // #47：终态失败由下方既有失败日志+预留释放路径记账 → 接管
                        attempt_guard.handoff();
                        prefer_non_hub_error(&mut last_error, cid.is_none(), e);
                        used_channel_id = cid;
                        break;
                    }
                    // P1：冷却时长 = max(60, Retry-After 解析值)；failover
                    // 前按解析值等待（计入预算），同流式侧口径。
                    let retry_after = if key_failure_only {
                        0 // Retry-After was applied to the failed key, not the next channel.
                    } else {
                        bridge_error_retry_after_secs(&e)
                    };
                    // P0-2/P0-1：模型级 404 只记负缓存（上方已建）——**不冷却
                    // 渠道**（v1.0.157 决策）；余额类长隔离已由
                    // note_deterministic_isolation 设置；候选不适用（桥不支持
                    // 该端点）同样不冷却。
                    // P0-1（F3）：瞬态过载已记模型级短冷却——不再冷却整条渠道。
                    if !transient_overload && !key_failure_only {
                        let cooldown_type = ChannelStore::classify_bridge_error(&e);
                        if let Some(cid) = cid.as_deref().filter(|_| {
                            !e.is_applicability_error()
                                && !matches!(
                                    cooldown_type,
                                    crate::channel::circuit_breaker::FailureType::ModelNotFound
                                        | crate::channel::circuit_breaker::FailureType::PaymentRequired
                                )
                        }) {
                            state
                                .channel_store
                                .mark_cooldown(cid, e.to_string(), retry_after.max(60));
                        }
                    }
                    // Retry-After belongs to the failed channel, not its backup.
                    tracing::warn!(
                        "chat failover: channel {cid:?} failed: {e}, trying next channel"
                    );
                    prefer_non_hub_error(&mut last_error, cid.is_none(), e);
                }
            }
        }
        let response = match response_opt {
            Some(r) => r,
            None => {
                // #47：全败由下方既有失败日志+预留释放路径记账 → 接管
                attempt_guard.handoff();
                let e = last_error.unwrap_or_else(|| {
                    crate::bridge::BridgeError::AllAccountsFailed(
                        "all channels failed for non-streaming request".into(),
                    )
                });
                crate::purge::record_failure(crate::purge::classify_failure_with(
                    &e.to_string(),
                    &purge_cfg.refusal_patterns,
                    &purge_cfg.failure_filter_keywords,
                    &purge_cfg.failure_empty_keywords,
                ));
                let latency_ms = request_start.elapsed().as_millis() as u64;
                let status_code = if output_block.is_some() {
                    // 输出被护栏拦截：客户端收到 400（不是 5xx——网关/渠道都没坏）
                    StatusCode::BAD_REQUEST
                } else {
                    StatusCode::from_u16(e.http_status())
                        .unwrap_or(StatusCode::INTERNAL_SERVER_ERROR)
                };
                let mut log = crate::log::RequestLog::new();
                log.record_purge_evaluation(
                    purge_cfg.enabled && (purge_applied.changed || purge_applied.skill_hit),
                );
                log.record_purge_detail(&purge_applied);
                log.special_route = special_route.clone();
                log.user_id = api_key.user_id.clone();
                log.key_id = Some(api_key.id.clone());
                // 全失败：可重试失败分支从不写 used_channel_id，这里回填最后一次
                // 实际尝试的渠道，避免 404/405/5xx 行丢失 channel/selected 归因。
                used_channel_id = resolve_failure_channel_id(
                    used_channel_id.as_deref(),
                    last_attempt_channel_id.as_deref(),
                );
                log.channel_id = used_channel_id.clone();
                log.channel_name = used_channel_id
                    .as_ref()
                    .and_then(|cid| state.channel_store.get(cid))
                    .map(|c| c.name.clone());
                // provider：渠道反查优先；无渠道（Hub 兜底）回落 hub:cloudflare。
                log.provider = resolve_log_provider(
                    used_channel_id
                        .as_deref()
                        .and_then(|cid| provider_of_channel_id(&state, cid)),
                    last_attempt_provider.as_deref(),
                );
                log.model = used_upstream.clone().unwrap_or_else(|| model.clone());
                log.origin_model = if used_upstream.as_deref() == Some(model.as_str()) {
                    None
                } else {
                    Some(model.clone())
                };
                log.latency_ms = latency_ms;
                log.status_code = status_code.as_u16();
                log.error_msg = Some(e.to_string());
                log.ip = client_ip.clone();
                log.request_id = Some(request_id.clone());
                log.upstream_request_id = ctx.upstream_request_id();
                // P1-7：调度决策回放
                log.candidate_channels = candidate_channel_ids.clone();
                log.filtered_channels = filtered_channels.clone();
                log.selected_channel = used_channel_id.clone();
                // Phase1-B 路由回放：并入 resolve 层过滤原因与策略快照
                // （as_mut：attempt_details 按值取出，as_ref 借用不可）
                if let Some(capture) = route_capture.as_mut() {
                    log.filtered_channels
                        .extend(capture.filtered.iter().cloned());
                    log.route_config = capture.config.clone();
                    log.route_truncated = capture.filtered_truncated;
                    log.attempt_details = std::mem::take(&mut capture.attempts);
                    log.attempt_details_truncated = capture.attempts_truncated;
                    log.account_skips = capture
                        .account_buf
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .clone();
                }
                // route_replay 关闭时：用失败路径的兜底采集补齐 attempt_details，
                // 让「试了谁、为何失败」在生产默认配置下也可查。
                if log.attempt_details.is_empty() && !failure_attempts.is_empty() {
                    log.attempt_details = std::mem::take(&mut failure_attempts);
                }
                // D2：route_replay 关闭时也把「为什么没候选/被跳过」的原因码并入
                // 失败日志（explain_failure_filters 不依赖开关，O(渠道数)）。
                if route_capture.is_none() {
                    let (explained, explained_truncated) = explain_failure_filters(
                        &state,
                        &model,
                        &affinity_model,
                        provider_filter.as_deref(),
                    );
                    log.filtered_channels.extend(explained);
                    log.route_truncated += explained_truncated;
                }
                log.route_truncated +=
                    route_recheck_skipped + cap_chat_filtered_channels(&mut log.filtered_channels);
                log.attempts = attempt_counter;
                // log_body：失败路径快照——上游原始错误信息进 response_body
                if debug_request_body.is_some() {
                    log.debug = crate::log::LogDebugSnapshot::new(
                        debug_request_body.clone(),
                        Some(e.to_string()),
                        None,
                    );
                }
                log.first_response_ms = ctx.first_response_ms.lock().ok().and_then(|g| *g);
                crate::api::client_id::attach(&mut log, &client);
                state.log_store.record_request(log);
                rate_bundle.commit_tokens(0).await;
                crate::metrics::global().record_request(
                    &model,
                    used_channel_id.as_deref().unwrap_or("unknown"),
                    "error",
                    latency_ms,
                );
                // P1 指标：错误类型标签（区分 429/5xx/超时等终态错误）
                crate::metrics::global().record_request_error(
                    &model,
                    used_channel_id.as_deref().unwrap_or("unknown"),
                    e.error_type(),
                );
                // 渠道故障通知（仅 5xx，避免 4xx 刷屏）
                if status_code.as_u16() >= 500 {
                    state
                        .notify_service
                        .notify_spawn(crate::notify::NotifyEvent::ChannelFailure {
                            channel_name: model.clone(),
                            error: e.to_string(),
                        });
                }
                // G5：失败路径释放预留——渠道全败/客户端错误时解冻，
                // 防止预留永久冻结（2026-09-08 二轮审查）
                release_reservation(&state, &api_key, &reservation);
                if let Some(reason) = output_block {
                    return openai_error_response(
                        "guardrail_blocked",
                        &format!("Response blocked by guardrail: {reason}"),
                        StatusCode::BAD_REQUEST,
                    )
                    .into_response();
                }
                let retry_after = used_channel_id
                    .as_deref()
                    .filter(|id| state.channel_store.request_only_failures(id))
                    .and_then(|_| upstream_retry_after(&e));
                return with_retry_after(bridge_error_response(e).into_response(), retry_after);
            }
        };
        // auto-continue（非流式）：逐轮续写拼接正文、usage 求和；没续轮或
        // 开关关着时响应原样返回。续写轮失败保留已得内容（见 continue_non_streaming）。
        //
        // 预算闸：与流式同一条判据（见 `bridge::MIN_VISIBLE_OUTPUT_TOKENS`）——
        // `max_tokens` 低于可见正文下限时不做续写，否则每一轮都只能再拿一个
        // 正文碎片，拼成 `****` 这种残渣，并把 completion_tokens 花成
        // N × max_tokens。
        let winner_receipt = cont_bridge.as_ref().and_then(|b| b.native_winner_receipt());
        let budget_allows_visible =
            crate::bridge::output_budget_allows_visible_text(chat_req.declared_output_budget());
        let response = match (
            crate::continuation::plan().filter(|_| budget_allows_visible),
            cont_bridge,
            cont_req,
        ) {
            (Some(max_rounds), Some(bridge), Some(req)) => {
                crate::continuation::continue_non_streaming(
                    bridge,
                    ChatFormat::from_arc(req),
                    &ctx,
                    response,
                    max_rounds,
                )
                .await
            }
            _ => response,
        };
        {
            let latency_ms = request_start.elapsed().as_millis() as u64;
            // 记录用量
            state.usage_tracker.accumulate(
                response.usage.prompt_tokens,
                response.usage.completion_tokens,
                0,
                0,
                0,
                0.0,
            );

            // 计费扣减：P1 两段式——用 settle_usage 结算之前预留的配额。
            // 若无预留记录（旧路径），回退到 charge_usage。
            // 计费与日志统一用映射后的上游模型名
            let billing_model = used_upstream.as_deref().unwrap_or(&model);
            // 上游缓存量透传：prompt 按真实口径（含 Anthropic 缓存分量），
            // 缓存命中部分走缓存价而不是免费
            let (billing_prompt, billing_cached) = response.usage.billing_tokens();
            let cost = settle_usage(
                &state,
                &api_key,
                &model,
                billing_model,
                &billing_group,
                &reservation,
                billing_prompt,
                response.usage.completion_tokens,
                billing_cached,
                None,
            );

            // 事后限流记账（TPM）
            let total_tokens = response.usage.prompt_tokens + response.usage.completion_tokens;
            rate_bundle.commit_tokens(total_tokens).await;

            // 记录请求日志（功能 1）
            let mut log = crate::log::RequestLog::new();
            log.record_purge_evaluation(
                purge_cfg.enabled && (purge_applied.changed || purge_applied.skill_hit),
            );
            log.record_purge_detail(&purge_applied);
            log.special_route = special_route.clone();
            log.user_id = api_key.user_id.clone();
            log.key_id = Some(api_key.id.clone());
            log.channel_id = used_channel_id.clone();
            log.channel_name = used_channel_id
                .as_ref()
                .and_then(|cid| state.channel_store.get(cid))
                .map(|c| c.name.clone());
            log.provider = resolve_log_provider(
                used_channel_id
                    .as_deref()
                    .and_then(|cid| provider_of_channel_id(&state, cid)),
                last_attempt_provider.as_deref(),
            );
            log.model = billing_model.to_string();
            log.origin_model = if used_upstream.as_deref() == Some(model.as_str()) {
                None
            } else {
                Some(model.clone())
            };
            log.record_channel_cost(
                compute_channel_cost(
                    &state,
                    used_channel_id.as_deref(),
                    billing_model,
                    response.usage.prompt_tokens,
                    response.usage.completion_tokens,
                ),
                cost,
            );
            log.input_tokens = response.usage.prompt_tokens;
            log.output_tokens = response.usage.completion_tokens;
            log.cost = cost;
            log.latency_ms = latency_ms;
            log.status_code = 200;
            log.ip = client_ip.clone();
            log.request_id = Some(request_id.clone());
            log.upstream_request_id = ctx.upstream_request_id();
            // P1-7 + Phase1-B 路由回放：候选/过滤/选中/策略快照（此前成功
            // 路径漏记路由字段，一并补齐）。#32：逐次尝试明细同样并入。
            log.candidate_channels = candidate_channel_ids.clone();
            log.filtered_channels = filtered_channels.clone();
            log.selected_channel = used_channel_id.clone();
            if let Some(capture) = route_capture.as_mut() {
                log.filtered_channels
                    .extend(capture.filtered.iter().cloned());
                log.route_config = capture.config.clone();
                log.route_truncated = capture.filtered_truncated;
                log.attempt_details = std::mem::take(&mut capture.attempts);
                log.attempt_details_truncated = capture.attempts_truncated;
                log.account_skips = capture
                    .account_buf
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .clone();
            }
            log.route_truncated +=
                route_recheck_skipped + cap_chat_filtered_channels(&mut log.filtered_channels);
            // log_body：快照 = 请求体 + 响应正文（content 优先，tool_calls 计数）
            if debug_request_body.is_some() {
                let resp_snapshot = serde_json::json!({
                    "content": response.message.content_str(),
                    "reasoning": response.message.reasoning,
                    "tool_calls_count": response.message.tool_calls.as_ref().map_or(0, |t| t.len()),
                    "usage": { "prompt_tokens": response.usage.prompt_tokens, "completion_tokens": response.usage.completion_tokens },
                });
                log.debug = crate::log::LogDebugSnapshot::new(
                    debug_request_body.clone(),
                    Some(resp_snapshot.to_string()),
                    None,
                );
            }
            log.first_response_ms = ctx.first_response_ms.lock().ok().and_then(|g| *g);
            crate::api::client_id::attach(&mut log, &client);
            state.log_store.record_request(log);

            // Prometheus 指标
            crate::metrics::global().record_request(
                billing_model,
                used_channel_id.as_deref().unwrap_or("unknown"),
                "ok",
                latency_ms,
            );
            // P1 指标：TTFT（首字节延迟）
            if let Some(ttft) = ctx.first_response_ms.lock().ok().and_then(|g| *g) {
                crate::metrics::global().record_ttft(billing_model, ttft);
            }
            crate::metrics::global().record_tokens(
                billing_model,
                "prompt",
                response.usage.prompt_tokens,
            );
            crate::metrics::global().record_tokens(
                billing_model,
                "completion",
                response.usage.completion_tokens,
            );

            // 预算被思考吃穿的诚实收尾（判据见 `bridge::is_markup_debris`）：
            // 正文只剩 markdown / 标点残渣时**不把它当答案发出去** —— `****`
            // 正是这种残渣（v1.0.105 线上用户看到的那四个星号）。改成空正文，
            // `finish_reason` 原样保留 `length`：客户端据此判断「预算不够」，
            // 而不是收到一段假装是答案的符号。不伪造正文、不把思考截进来。
            let (visible_content, debris_only) = response_visible_content(
                response.finish_reason,
                response.message.content.as_deref(),
            );
            let mut message = serde_json::json!({
                "role": "assistant",
                "content": visible_content,
            });
            if let Some(reasoning) = &response.message.reasoning {
                message["reasoning_content"] = Value::String(reasoning.clone());
            }
            if let Some(tool_calls) = &response.message.tool_calls {
                message["tool_calls"] = Value::Array(
                    tool_calls
                        .iter()
                        .map(|tc| {
                            serde_json::json!({
                                "id": tc.id,
                                "type": "function",
                                "function": {
                                    "name": tc.function_name,
                                    "arguments": tc.arguments,
                                }
                            })
                        })
                        .collect(),
                );
            }
            let json = serde_json::json!({
                "id": response.id,
                "object": "chat.completion",
                "created": chrono::Utc::now().timestamp(),
                "model": model.clone(),
                "choices": [{
                    "index": 0,
                    "message": message,
                    "finish_reason": finish_reason_str(&response.finish_reason),
                }],
                "usage": {
                    "prompt_tokens": response.usage.prompt_tokens,
                    "completion_tokens": response.usage.completion_tokens,
                    "total_tokens": response.usage.total_tokens,
                }
            });
            // 护栏开启时同样不写缓存（与上面的跳过读取同因：已开时缓存无意义）；
            // 开了异源递进时拒答也不入缓存 —— 否则那一条拒答会被后续同 prompt
            // 的请求反复回放，命中路径既不判定也不换源，等于把一次拒答钉成常态。
            let cacheable = pinned_provider.is_none()
                && !guardrail.enabled()
                && !(purge_cfg.enabled
                    && purge_cfg.cross_source_fallback
                    && crate::purge::looks_like_refusal(response.message.content_str()));
            if cacheable {
                state.response_cache.insert(cache_key, json.clone()).await;
            }
            let mut resp = Json(json).into_response();
            resp.headers_mut()
                .insert("x-aigx-cache", "miss".parse().unwrap());
            // 两件事都要让客户端**看得出来**，否则「正文空」会被当成模型没答：
            // ① 请求期就知道预算不够（`max_tokens` < 可见正文下限）→ 建议值；
            // ② 响应期发现预算被思考吃穿（正文只剩残渣，已置空）→ 明确原因。
            // 头里不写动态数字：header 值不做格式化，避免非法字符与转义风险；
            // 客户端要数值就看自己请求体里的 `max_tokens`。
            if !budget_allows_visible {
                resp.headers_mut().insert(
                    "x-aigx-output-budget",
                    "below-visible-minimum".parse().unwrap(),
                );
            }
            if debris_only {
                resp.headers_mut().insert(
                    "x-aigx-finish-detail",
                    "reasoning-budget-exhausted".parse().unwrap(),
                );
            }
            // 续写把 N 轮的输出累加在**一条**响应里，`completion_tokens` 因此
            // 可能超过客户端声明的上限（N × max_tokens）。这是 `usage.auto_continue`
            // 的既有语义（不是这里引入的），但客户端有知情权 —— 超了就明说，
            // 不静默替它放大预算。
            if let Some(limit) = chat_req.declared_output_budget() {
                if response.usage.completion_tokens > u64::from(limit) {
                    resp.headers_mut().insert(
                        "x-aigx-continuation",
                        "overran-declared-budget".parse().unwrap(),
                    );
                }
            }
            crate::bridge::logical_accounts::hold_response(
                resp,
                winner_receipt,
                crate::bridge::logical_accounts::CHAT_SCOPE,
            )
        }
    }
}

// ── 可见正文的诚实收尾（判据单点）
//
// `max_tokens` 在 OpenAI 兼容协议里是**整轮输出上限**：思考
// （`reasoning_content`）与正文共用同一份预算。reasoning 模型在小预算下会把
// 整轮预算烧在思考通道里，正文只剩 markdown 碎片（实测 `glm-5.3` +
// `max_tokens=32` → `**`；开启自动续写后 4 轮碎片拼成 `****`，同时
// `completion_tokens` 花成 4 × 32 = 128）。
//
// 这里做的**只有一件事**：这种残渣不当答案发出去。判据是「`finish_reason`
// 属于预算用尽一族」∧「正文一个可读字符都没有」（[`crate::bridge::is_markup_debris`]），
// 两条同时成立才置空 —— 少了第一条会误删正文本来就短的正常回答（比如模型
// 故意只回 `**`），少了第二条会把被截断的真答案抹掉。`finish_reason` 原样
// 保留（`length`），客户端据此能判断「预算不够」，而不是收到一段假装是答案
// 的符号。不伪造内容、不把思考截进正文、不动用户设的 `max_tokens`。
//
// 返回 `(可见正文, 是否判为残渣)`；后者用于在响应头里写明原因。
fn response_visible_content(
    finish: crate::bridge::FinishReason,
    content: Option<&str>,
) -> (&str, bool) {
    let text = content.unwrap_or("");
    let debris_only =
        finish == crate::bridge::FinishReason::Length && crate::bridge::is_markup_debris(text);
    if debris_only {
        ("", true)
    } else {
        (text, false)
    }
}

// ── SSE 输出帧直写（P1 性能）：
// 每 chunk 用 serde 结构体 + to_writer 一次序列化进帧缓冲，替代旧路径
// 「json! 建 delta 树 → 外层 json! 再建树 → to_string」的两步 Value 树
// 构造。字段形状与旧路径逐字段一致：
// - content 恒存在（None 占位为空串，旧 `unwrap_or_default` 同口径）；
// - reasoning_content / tool_calls 仅在有时出现（skip_serializing_if）；
// - tool_call 的 id / function.name 经 json! 序列化 Option → 缺失即 null
//   （字段恒存在），这里同样恒存在（Option<String> 序列化为 null）；
//   来源是 tool_repair 的 repaired 元组（闭包局部），无法借用，故 owned；
// - extra_content 仅在有签名时出现（签名借用自 chunk，零拷贝）。

#[derive(serde::Serialize)]
struct SseChunkFrame<'a> {
    id: &'a str,
    object: &'static str,
    created: i64,
    model: &'a str,
    choices: [SseChoiceFrame<'a>; 1],
}

#[derive(serde::Serialize)]
struct SseChoiceFrame<'a> {
    index: usize,
    delta: SseDeltaFrame<'a>,
    finish_reason: Option<&'a str>,
}

#[derive(serde::Serialize)]
struct SseDeltaFrame<'a> {
    content: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    reasoning_content: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tool_calls: Option<Vec<SseToolCallFrame<'a>>>,
}

#[derive(serde::Serialize)]
struct SseToolCallFrame<'a> {
    index: usize,
    id: Option<String>,
    #[serde(rename = "type")]
    kind: &'static str,
    function: SseFunctionFrame,
    #[serde(skip_serializing_if = "Option::is_none")]
    extra_content: Option<SseExtraContent<'a>>,
}

#[derive(serde::Serialize)]
struct SseFunctionFrame {
    name: Option<String>,
    arguments: String,
}

#[derive(serde::Serialize)]
struct SseExtraContent<'a> {
    google: SseGoogleSig<'a>,
}

#[derive(serde::Serialize)]
struct SseGoogleSig<'a> {
    thought_signature: &'a str,
}

// ── 响应缓存键（P1 性能）：
// 旧实现把整棵请求子树（messages/tools/…）序列化成 JSON 字符串做 key——
// 1MiB 请求体的缓存键就是 1MiB 常驻内存（DashMap cap 1000 条时约 GB 级
// 内存上限）。此处把每个字段直接序列化进帧缓冲（零克隆）后哈希为固定
// 16 字符十六进制串：
// - 值经 serde_json::Value（BTreeMap 键序确定）序列化，字节输出确定；
// - 哈希用进程级固定 RandomState（OnceLock 单例）：RandomState::new
//   每次调用随机播种，必须全进程共享一个实例，相同请求体在进程内才能
//   得到相同键；
// - 64 位哈希 + key_id 入键：无跨用户泄漏面，碰撞概率 ≈ cap²/2^65。
static CACHE_KEY_HASHER: std::sync::OnceLock<std::collections::hash_map::RandomState> =
    std::sync::OnceLock::new();

/// 计算响应缓存键（64 位哈希，十六进制串）。
///
/// 字段清单与旧键投影逐字段一致：逐字段直写缓冲（`to_writer` 序列化
/// Value 本身，无 json! 建树 + cloned 的两份深拷贝），键内容对
/// 「缺失字段」与「显式 null」同形（旧键 `cloned().unwrap_or(Value::Null)`
/// 口径），键长度恒定 16 字符。
fn response_cache_key(key_id: &str, model: &str, body: &Value) -> String {
    let mut buf: Vec<u8> = Vec::with_capacity(512);
    for key in [
        "messages",
        "temperature",
        "max_tokens",
        "tools",
        "tool_choice",
        "stop",
        "top_p",
        "presence_penalty",
        "frequency_penalty",
        "seed",
        "response_format",
        // P2-3：以下参数会改变上游输出（或输出条数），缓存键必须区分。
        // 旧键只认识上面十个字段，导致 5 分钟内「同 messages 改
        // reasoning_effort / n / logit_bias / max_completion_tokens /
        // service_tier」命中同一条旧响应。与 build_chat_req 的 extra 白名单
        // 逐项对齐（stream_options 仅流式，不参与非流式缓存键）。
        "reasoning_effort",
        "n",
        "parallel_tool_calls",
        "logit_bias",
        "max_completion_tokens",
        "service_tier",
    ] {
        let v = body.get(key).unwrap_or(&Value::Null);
        buf.push(b',');
        // to_writer 写 Vec<u8> 不会失败
        serde_json::to_writer(&mut buf, v).expect("serde_json to_writer 写 Vec<u8> 不失败");
    }
    let mut hasher = CACHE_KEY_HASHER
        .get_or_init(std::collections::hash_map::RandomState::new)
        .build_hasher();
    std::hash::Hash::hash(key_id.as_bytes(), &mut hasher);
    std::hash::Hash::hash(&b',', &mut hasher);
    std::hash::Hash::hash(model.as_bytes(), &mut hasher);
    std::hash::Hash::hash(&buf, &mut hasher);
    format!("{:016x}", hasher.finish())
}

/// 进程内调用 `/v1/chat/completions`（Claude Code 安全检查分类器复用同一处理链）。
///
/// - `headers` 只需携带 `Authorization: Bearer <启用网关 Key>`；不经过网络、不改路由逻辑；
/// - 与真实 `/v1/chat/completions` 请求逐字同一处理：Key 鉴权 + 渠道路由 + 熔断 + 计费；
/// - 返回分类器模型的正文文本；无法路由 / 未定价 / 鉴权拒绝 → [`ClassifierCallError::Unavailable`]，
///   其它上游错误 → [`ClassifierCallError::Transient`]（调用方据此 fail-closed）。
pub(crate) async fn classify_completion(
    state: &AppState,
    headers: &HeaderMap,
    body: &Value,
) -> Result<String, ClassifierCallError> {
    // 前置区分「分类器不可用」与「偶发失败」：未定价/无路由直接 Unavailable，
    // 避免把配错模型的鉴权 400 当成可用（假开启）。
    let model = body
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if !model.is_empty() {
        if let Err(_e) = super::ensure_model_priced(state, model) {
            return Err(ClassifierCallError::Unavailable);
        }
    }
    let resp = handle_chat_completions(
        State(state.clone()),
        headers.clone(),
        None,
        None,
        Json(body.clone()),
    )
    .await;
    let status = resp.status();
    let bytes = axum::body::to_bytes(resp.into_body(), 16 * 1024 * 1024)
        .await
        .map_err(|_| ClassifierCallError::Transient)?;
    if !status.is_success() {
        // 401/403/404/400：分类器模型无法路由或未授权 → 能力不可用（不假开启）。
        // 429/5xx：上游偶发 → fail-closed transient。
        return Err(if matches!(status.as_u16(), 400 | 401 | 403 | 404) {
            ClassifierCallError::Unavailable
        } else {
            ClassifierCallError::Transient
        });
    }
    let value: Value =
        serde_json::from_slice(&bytes).map_err(|_| ClassifierCallError::Transient)?;
    Ok(extract_chat_text(&value))
}

/// 分类器进程内调用错误分类。
pub(crate) enum ClassifierCallError {
    /// 分类器不可用：无渠道 / 未定价 / 鉴权拒绝（配错或模型未接入）。
    Unavailable,
    /// 偶发失败（上游 5xx / 限流 / 解析异常）。
    Transient,
}

/// 从 OpenAI 形 chat 响应里取正文（兼容字符串 / 数组 content 两种形态）。
pub(crate) fn extract_chat_text(body: &Value) -> String {
    let content = body
        .pointer("/choices/0/message/content")
        .or_else(|| body.pointer("/content"));
    match content {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(|item| item.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join(""),
        _ => String::new(),
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn combined_filter_reasons_keep_first_entries_and_report_overflow() {
        let cap = crate::log::ROUTE_REPLAY_MAX_FILTERED;
        let mut filtered: Vec<_> = (0..cap + 3)
            .map(|index| crate::log::FilteredChannel {
                channel_id: index.to_string(),
                reason: "channel_route_changed".into(),
            })
            .collect();
        assert_eq!(super::cap_chat_filtered_channels(&mut filtered), 3);
        assert_eq!(filtered.len(), cap);
        assert_eq!(filtered[0].channel_id, "0");
        assert_eq!(super::cap_chat_filtered_channels(&mut filtered), 0);
    }

    use super::*;

    #[test]
    fn all_chat_protocols_keep_sales_name_separate_from_internal_rewrite() {
        // Wiring regression: behavioral price and route tests cover each half
        // separately, but each protocol must pass the correct name at the join.
        for source in [
            include_str!("chat.rs"),
            include_str!("responses.rs"),
            include_str!("../anthropic.rs"),
        ] {
            let handler = source.split("#[cfg(test)]").next().unwrap();
            let snapshot = handler.split("let sales_model = model;").nth(1).unwrap();
            let (before_reserve, reserve) = snapshot.split_once("reserve_usage(").unwrap();
            assert!(snapshot.contains("image_ctx.routing_model(&sales_model)"));
            assert!(reserve.starts_with(
                "\n        &state,\n        &api_key,\n        &request_id,\n        &sales_model,\n        &model,"
            ));
            assert!(before_reserve.contains("model = rewrite.target.clone();"));
            assert!(before_reserve.contains("ensure_model_priced(&state, &model)"));
        }
    }

    #[test]
    fn replay_notice_counts_only_same_channel_key_switches() {
        assert_eq!(same_channel_key_notice(0), None);
        assert_eq!(same_channel_key_notice(1), None);
        assert_eq!(
            same_channel_key_notice(2).as_deref(),
            Some("Same-channel credential switches: 1")
        );
        assert_eq!(
            same_channel_key_notice(5).as_deref(),
            Some("Same-channel credential switches: 4")
        );
    }

    fn startup_chunk(id: &str, text: Option<&str>) -> crate::bridge::ChatChunk {
        crate::bridge::ChatChunk {
            id: id.into(),
            model: "chat-test".into(),
            delta: crate::bridge::ChatDelta {
                content: text.map(str::to_owned),
                ..Default::default()
            },
            finish_reason: None,
            usage: None,
        }
    }

    #[tokio::test(start_paused = true)]
    async fn startup_budget_covers_headers_and_empty_frames_without_leaking() {
        use crate::api::failover::FailoverBudget;
        use std::time::Duration;

        let budget = FailoverBudget::with_limits(3, Duration::from_secs(20));
        let window = Some(Duration::from_secs(3));

        // The first candidate never returns response headers.
        let headers = budget
            .run_candidate(window, std::future::pending::<()>())
            .await
            .unwrap_err();
        assert!(!headers.request_budget_exhausted);

        // The second returns headers two seconds into its window but
        // never sends a useful frame; only the remaining second is allowed.
        let started = tokio::time::Instant::now();
        let stalled = budget
            .run_candidate(window, async {
                tokio::time::sleep(Duration::from_secs(2)).await;
                let metadata = futures::stream::iter([Ok(startup_chunk("failed", Some("")))]);
                guard_chat_prelude(Box::pin(metadata.chain(futures::stream::pending()))).await
            })
            .await;
        assert!(matches!(stalled, Err(e) if !e.request_budget_exhausted));
        assert_eq!(started.elapsed(), Duration::from_secs(3));

        // Only the successful candidate's data reaches downstream.
        let frames = futures::stream::iter([
            Ok(startup_chunk("winner", None)),
            Ok(startup_chunk("winner", Some("answer"))),
        ]);
        let result = budget
            .run_candidate(window, guard_chat_prelude(Box::pin(frames)))
            .await
            .unwrap()
            .unwrap();
        let frames: Vec<_> = result.map(|item| item.unwrap()).collect().await;
        assert_eq!(frames.len(), 2);
        assert!(frames.iter().all(|c| c.id == "winner"));
        assert_eq!(frames[1].delta.content.as_deref(), Some("answer"));
    }

    #[tokio::test]
    async fn startup_eof_is_retryable_but_explicit_terminal_frame_is_valid() {
        use crate::bridge::{BridgeError, FinishReason};
        let placeholder_only = futures::stream::iter([Ok(startup_chunk("id", None))]);
        let result = guard_chat_prelude(Box::pin(placeholder_only)).await;
        assert!(matches!(result, Err(BridgeError::StreamAborted)));

        let before_error =
            futures::stream::iter([Ok(startup_chunk("id", None)), Err(BridgeError::RateLimited)]);
        assert!(matches!(
            guard_chat_prelude(Box::pin(before_error)).await,
            Err(BridgeError::RateLimited)
        ));

        let mut end = startup_chunk("id", None);
        end.finish_reason = Some(FinishReason::Stop);
        let stream = futures::stream::iter([Ok(end)]);
        let mut stream = guard_chat_prelude(Box::pin(stream)).await.unwrap();
        assert!(matches!(
            stream.next().await.unwrap().unwrap().finish_reason,
            Some(FinishReason::Stop)
        ));
        assert!(stream.next().await.is_none());
    }

    #[tokio::test(start_paused = true)]
    async fn committed_reasoning_is_not_replayed_or_truncated_by_startup_deadline() {
        use crate::api::failover::FailoverBudget;
        use crate::bridge::BridgeError;
        use std::time::Duration;

        let mut reasoning = startup_chunk("winner", None);
        reasoning.delta.reasoning = Some("thinking".into());
        let first = futures::stream::iter([Ok(reasoning)]);
        let tail = futures::stream::once(async {
            tokio::time::sleep(Duration::from_millis(10)).await;
            Err(BridgeError::StreamAborted)
        });
        let budget = FailoverBudget::with_limits(2, Duration::from_secs(1));
        let mut stream = budget
            .run_candidate(
                Some(Duration::from_millis(1)),
                guard_chat_prelude(Box::pin(first.chain(tail))),
            )
            .await
            .unwrap()
            .unwrap();
        let item = stream.next().await.unwrap().unwrap();
        assert_eq!(item.delta.reasoning.as_deref(), Some("thinking"));
        assert!(matches!(
            stream.next().await,
            Some(Err(BridgeError::StreamAborted))
        ));
        assert!(stream.next().await.is_none());
    }

    #[tokio::test(start_paused = true)]
    async fn nonstream_past_request_budget_returns_gateway_timeout() {
        use crate::api::failover::FailoverBudget;
        use std::time::Duration;

        let budget = FailoverBudget::with_limits(2, Duration::from_secs(4));
        let deadline = budget
            .run_candidate(None, std::future::pending::<()>())
            .await
            .unwrap_err();
        assert!(deadline.request_budget_exhausted);
        assert_eq!(deadline.into_bridge_error().http_status(), 504);
        assert!(!budget.can_attempt());
    }

    /// ★破甲叠加硬约束（一别名多 target failover）：每个 attempt 的消息只能从
    /// 「原始 / pre_purge 快照」重建后再 apply 一次。别名命中两个 target、
    /// failover 到第二个 target 时，破甲注入文本在发给上游的 user 消息里
    /// **只出现一次**（若在已治理消息上二次 apply，计数会翻倍 —— 反向对照
    /// 钉住该危险路径；purge 命中键始终是请求侧别名 `model`，不随 target 改）。
    #[test]
    fn purge_injection_applies_once_across_multi_target_failover() {
        use crate::bridge::{ChatMessage, Role};
        use crate::purge::PurgeSettings;

        let user_msg = |text: &str| ChatMessage {
            role: Role::User,
            content: Some(text.to_string()),
            content_blocks: None,
            name: None,
            tool_call_id: None,
            tool_calls: None,
            reasoning: None,
        };
        let marker = "PURGE-MARKER-ONCE";
        let cfg = PurgeSettings {
            enabled: true,
            structured_prompt: true,
            structured_suffix: marker.to_string(),
            auto_preset: false,
            ..PurgeSettings::default()
        };
        // 请求侧别名：purge 命中键（`apply_request(..., &model)`）与 target 无关
        let model = "alias-model";

        // 入口：网关提示词（无操作）→ pre_purge 快照 → purge 恰好一次
        let original = vec![user_msg("hello")];
        let pre_purge = original.clone();
        let mut first_attempt = original.clone();
        crate::purge::apply_request(&mut first_attempt, &cfg, model);

        // failover 到第二个 target：提供商覆盖重建路径从 pre_purge 快照重跑一次
        let mut second_attempt = pre_purge.clone();
        crate::purge::apply_request(&mut second_attempt, &cfg, model);

        for (label, attempt) in [("first", &first_attempt), ("second", &second_attempt)] {
            let text = attempt
                .iter()
                .find(|m| m.role == Role::User)
                .and_then(|m| m.content.as_deref())
                .unwrap_or_default();
            assert_eq!(
                text.matches(marker).count(),
                1,
                "{label} target 的消息里破甲注入只能出现一次：{text}"
            );
        }

        // 反向对照：在**已治理**的消息上二次 apply 会出现两次 —— 这正是
        // failover 循环禁止的路径（必须始终从 base_req / pre_purge 重建）。
        let mut double = first_attempt.clone();
        crate::purge::apply_request(&mut double, &cfg, model);
        let text = double[0].content.as_deref().unwrap_or_default();
        assert_eq!(
            text.matches(marker).count(),
            2,
            "反向对照：二次 apply 的叠加风险必须能在本判据下被观察到"
        );
    }

    /// 残渣收尾的取值表：**两条判据同时成立**才置空。
    ///
    /// 线上 v1.0.105 的形态是 `finish_reason=length` + `content="****"`
    /// （4 轮续写各吐一个 `**` 拼起来）。这里钉死四格：
    /// ① length + 残渣 → 置空（本缺陷）；
    /// ② length + 真正文 → 原样（被截断的真答案不许抹）；
    /// ③ stop + 残渣 → 原样（模型就是只回了 `**`，那是它的答案）；
    /// ④ 空/缺 content → 空串且不判残渣（归空答复兜底链，语义不同）。
    #[test]
    fn debris_scrub_needs_both_length_and_unreadable_content() {
        use crate::bridge::FinishReason;

        // ① 缺陷本体：四星号 + 预算用尽 → 空正文，且标记为残渣
        assert_eq!(
            response_visible_content(FinishReason::Length, Some("****")),
            ("", true)
        );
        // 单轮碎片同族
        assert_eq!(
            response_visible_content(FinishReason::Length, Some("**")),
            ("", true)
        );
        // ② 正向对照：真答案被截断时一个字都不能动
        assert_eq!(
            response_visible_content(FinishReason::Length, Some("TCP三次握手是指")),
            ("TCP三次握手是指", false)
        );
        // 线上另一条实测形态：碎片里混着真字（`TCP一句话TCP**`）—— 含可读
        // 字符就不是残渣，原样下发（客户端至少能看到模型写了什么）
        assert_eq!(
            response_visible_content(FinishReason::Length, Some("TCP一句话TCP**")),
            ("TCP一句话TCP**", false)
        );
        // ③ 反向对照：没耗尽预算就不是残渣判据的事
        assert_eq!(
            response_visible_content(FinishReason::Stop, Some("****")),
            ("****", false)
        );
        assert_eq!(
            response_visible_content(FinishReason::ToolCalls, Some("**")),
            ("**", false)
        );
        // ④ 缺 content / 空串：空串但不是残渣（不写 finish-detail 头）
        assert_eq!(
            response_visible_content(FinishReason::Length, None),
            ("", false)
        );
        assert_eq!(
            response_visible_content(FinishReason::Length, Some("")),
            ("", false)
        );
        assert_eq!(
            response_visible_content(FinishReason::Length, Some("   ")),
            ("   ", false)
        );
    }

    /// 预算闸的两端：小预算不续写、未指定预算不拦。
    ///
    /// 这条与 `bridge::output_budget_judgement_table` 互补 —— 那边钉判据本身，
    /// 这里钉「handler 用的是同一条判据」（防止有人另写一份阈值）。
    #[test]
    fn continuation_budget_gate_matches_bridge_judgement() {
        // 小预算：闸关（不续写）—— 否则每轮再吐一个碎片，拼成 `****`
        assert!(!crate::bridge::output_budget_allows_visible_text(Some(32)));
        // 未指定：闸开（沿用既有续写行为，默认零变化）
        assert!(crate::bridge::output_budget_allows_visible_text(None));
        // 够用的预算：闸开
        assert!(crate::bridge::output_budget_allows_visible_text(Some(2048)));
    }

    // 连接稳定性：流式/非流式 failover 循环接入的预算口径自检。
    // 循环内逻辑为「入口 can_attempt() 判定 → 立即 record_attempt() → 本轮
    // 任何 continue/break 都在记账之后」，这里直接驱动 FailoverBudget 复现
    // 该时序，验证达上限后入口判定即停、且 exhausted_reason 能作为 Config
    // 错误串。

    #[test]
    fn failover_budget_stops_after_max_attempts() {
        let mut budget = crate::api::failover::FailoverBudget::with_limits(
            crate::api::failover::FAILOVER_MAX_ATTEMPTS,
            std::time::Duration::from_secs(3600),
        );
        // 模拟循环：每个候选尝试一次，入口先判、随即记账（同循环顶部口径）
        for _ in 0..crate::api::failover::FAILOVER_MAX_ATTEMPTS {
            assert!(budget.can_attempt(), "达到上限前必须允许尝试");
            budget.record_attempt();
        }
        assert!(
            !budget.can_attempt(),
            "达候选上限后入口判定必须停止 failover"
        );
        let reason = budget.exhausted_reason();
        // 与循环内一致：耗尽时作为 BridgeError::Config 的串
        let err = crate::bridge::BridgeError::Config(reason.clone());
        assert!(err.to_string().contains(reason.as_str()));
    }

    #[test]
    fn failover_budget_default_allows_first_attempt() {
        // 循环首个候选进入前预算必须放行（否则正常首轮就被拦下）
        let budget = crate::api::failover::FailoverBudget::new();
        assert!(budget.can_attempt());
        assert_eq!(budget.attempts(), 0);
    }

    #[test]
    fn protected_retry_requires_a_typed_pre_send_failure_and_only_runs_once() {
        use crate::bridge::BridgeError;

        let spent = crate::api::failover::FailoverBudget::new();
        for uncertain in [
            BridgeError::Transport("connection reset".into()),
            BridgeError::Timeout {
                elapsed_ms: 7,
                cause: "fixture".into(),
            },
            BridgeError::StreamAborted,
            BridgeError::upstream_status(429, "shared rate limit"),
            BridgeError::upstream_status(503, "overloaded"),
        ] {
            assert!(!super::request_only_retry(&uncertain, &spent));
            assert!(super::request_only_stops_failover(&uncertain));
            assert!(!super::request_only_key_failure(&uncertain));
        }
        let pre_send = BridgeError::ConnectBeforeSend("fixture".into());
        assert!(super::request_only_retry(&pre_send, &spent));
        assert!(!super::request_only_retry(&pre_send, &spent));
        assert!(super::request_only_key_failure(
            &BridgeError::upstream_status(401, "fixture")
        ));
        assert!(!super::request_only_key_failure(
            &BridgeError::upstream_status(403, "policy")
        ));
        assert!(!super::request_only_key_failure(
            &BridgeError::upstream_status(402, "shared wallet")
        ));
    }

    #[tokio::test(start_paused = true)]
    async fn protected_single_honors_short_overload_delay_once() {
        use crate::api::failover::FailoverBudget;
        use crate::bridge::BridgeError;
        use std::time::Duration;

        let attempt = |status, delay| {
            BridgeError::upstream_status_with_retry_after(status, "overloaded", delay)
        };
        let budget = FailoverBudget::with_limits(5, Duration::from_secs(10));
        let overload = attempt(503, Some(Duration::from_secs(2)));
        assert!(!super::retry_protected_channel(&overload, &budget, false).await);
        for error in [
            attempt(429, Some(Duration::from_secs(2))),
            attempt(503, None),
            attempt(503, Some(Duration::from_secs(6))),
        ] {
            assert!(!super::retry_protected_channel(&error, &budget, true).await);
        }
        let start = tokio::time::Instant::now();
        assert!(super::retry_protected_channel(&overload, &budget, true).await);
        assert_eq!(start.elapsed(), Duration::from_secs(2));
        assert!(!super::retry_protected_channel(&overload, &budget, true).await);
    }

    #[test]
    fn key_quota_code_does_not_authorize_replaying_a_429() {
        use crate::bridge::{BridgeError, UpstreamErrorView, UpstreamWire};
        for (status, switch) in [(403, true), (429, false), (503, false)] {
            let e = BridgeError::UpstreamStatus {
                status,
                message: "fixture".into(),
                parsed: Some(Box::new(UpstreamErrorView {
                    kind: None,
                    message: None,
                    code: Some("key_quota_exceeded".into()),
                    param: None,
                })),
                wire: UpstreamWire::OpenAI,
                retry_after: Some(std::time::Duration::ZERO),
            };
            assert_eq!(super::request_only_key_failure(&e), switch);
            assert_eq!(super::upstream_retry_after(&e), Some(0));
        }
    }

    #[tokio::test]
    async fn only_refused_connections_can_be_retried_once() {
        use crate::api::failover::FailoverBudget;
        use crate::bridge::{send_stream_request_with, BridgeError};
        use std::time::Duration;
        crate::install_rustls_provider_for_tests();
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!(
            "http://{}/v1/chat/completions",
            listener.local_addr().unwrap()
        );
        let mut budget = FailoverBudget::new();
        budget.record_attempt();
        // A listening socket with no reply leaves acceptance unknown.
        let error = send_stream_request_with(client.post(&url), Duration::from_millis(100))
            .await
            .unwrap_err();
        assert!(matches!(error, BridgeError::Timeout { .. }));
        assert!(!super::request_only_retry(&error, &budget));
        drop(listener);
        for retry in [true, false] {
            let error = send_stream_request_with(client.post(&url), Duration::from_secs(2))
                .await
                .unwrap_err();
            assert!(matches!(error, BridgeError::ConnectBeforeSend(_)));
            assert_eq!(super::request_only_retry(&error, &budget), retry);
        }
        assert_eq!(budget.attempts(), 2);
    }

    /// P1：Retry-After 提取，不把该上游等待时间转嫁给备选渠道。
    #[test]
    fn retry_after_extraction() {
        use crate::bridge::BridgeError;
        use std::time::Duration;
        // 上游 429 带 Retry-After: 30 → 提取 30
        let e = BridgeError::upstream_status_with_retry_after(
            429,
            "slow down",
            Some(Duration::from_secs(30)),
        );
        assert_eq!(super::bridge_error_retry_after_secs(&e), 30);
        // 无 Retry-After → 0（固定 60s 基础冷却，不等待）
        let e = BridgeError::upstream_status(503, "unavailable");
        assert_eq!(super::bridge_error_retry_after_secs(&e), 0);
        // 非 UpstreamStatus 错误（超时/传输）→ 0
        let e = BridgeError::Timeout {
            elapsed_ms: 1000,
            cause: "x".into(),
        };
        assert_eq!(super::bridge_error_retry_after_secs(&e), 0);
    }

    /// 响应缓存键（P1 性能）：确定性、固定 16 字符、任一投影字段变化换键、
    /// 缺失字段与显式 null 同形、key_id/model 隔离维度入键。
    #[test]
    fn response_cache_key_hash_properties() {
        let body = serde_json::json!({
            "messages": [{"role": "user", "content": "你好"}],
            "temperature": 0.7,
            "tools": [{"type": "function", "function": {"name": "f"}}],
        });
        let k1 = super::response_cache_key("key-1", "gpt-4", &body);
        let k2 = super::response_cache_key("key-1", "gpt-4", &body.clone());
        assert_eq!(k1, k2, "相同请求体必须得到相同键");
        assert_eq!(k1.len(), 16, "键必须是固定 16 字符十六进制串");

        // 键投影维度：任一字段变化都必须换键（与旧键同口径）
        let mut b = body.clone();
        b["temperature"] = serde_json::json!(0.8);
        assert_ne!(k1, super::response_cache_key("key-1", "gpt-4", &b));
        let mut b = body.clone();
        b["messages"] = serde_json::json!([{"role": "user", "content": "你好吧"}]);
        assert_ne!(k1, super::response_cache_key("key-1", "gpt-4", &b));
        // P2-3：此前漏进键的生成参数，逐一必须换键（反向对照：同值不换键）
        for (key, value) in [
            ("reasoning_effort", serde_json::json!("high")),
            ("n", serde_json::json!(2)),
            ("parallel_tool_calls", serde_json::json!(false)),
            ("logit_bias", serde_json::json!({"50256": -100})),
            ("max_completion_tokens", serde_json::json!(512)),
            ("service_tier", serde_json::json!("flex")),
        ] {
            let mut b = body.clone();
            b[key] = value.clone();
            assert_ne!(
                k1,
                super::response_cache_key("key-1", "gpt-4", &b),
                "参数 {key} 变化必须换缓存键（旧键遗漏 → 命中旧响应）"
            );
        }
        assert_ne!(
            k1,
            super::response_cache_key("key-2", "gpt-4", &body),
            "key_id 隔离维度必须入键"
        );
        assert_ne!(k1, super::response_cache_key("key-1", "gpt-4o", &body));

        // 缺失字段 = 显式 null 投影（旧键 unwrap_or(Value::Null) 口径）
        let partial = serde_json::json!({
            "messages": body["messages"].clone()
        });
        let explicit_null = serde_json::json!({
            "messages": body["messages"].clone(),
            "temperature": null, "max_tokens": null, "tools": null,
            "tool_choice": null, "stop": null, "top_p": null,
            "presence_penalty": null, "frequency_penalty": null,
            "seed": null, "response_format": null,
            "reasoning_effort": null, "n": null, "parallel_tool_calls": null,
            "logit_bias": null, "max_completion_tokens": null, "service_tier": null
        });
        assert_eq!(
            super::response_cache_key("key-1", "gpt-4", &partial),
            super::response_cache_key("key-1", "gpt-4", &explicit_null),
            "缺失字段与显式 null 必须同键"
        );
    }

    /// 帧直写形状与旧 json! 路径逐字段一致：
    /// - 最小 chunk（仅 content）不携带 reasoning_content / tool_calls 键；
    /// - 推理增量出现 reasoning_content；tool_call 的 id/name 缺失序列化为
    ///   null（键恒存在，与 json! 对 Option 的序列化一致）；
    /// - 无签名时 extra_content 不出现；finish_reason 缺失为 null。
    #[test]
    fn sse_chunk_frame_wire_shape() {
        let frame = SseChunkFrame {
            id: "c1",
            object: "chat.completion.chunk",
            created: 1,
            model: "m",
            choices: [SseChoiceFrame {
                index: 0,
                delta: SseDeltaFrame {
                    content: "hi",
                    reasoning_content: None,
                    tool_calls: None,
                },
                finish_reason: None,
            }],
        };
        let v: Value = serde_json::to_value(&frame).unwrap();
        assert_eq!(v["id"], "c1");
        assert_eq!(v["object"], "chat.completion.chunk");
        assert_eq!(v["choices"][0]["delta"]["content"], "hi");
        assert!(v["choices"][0]["delta"].get("reasoning_content").is_none());
        assert!(v["choices"][0]["delta"].get("tool_calls").is_none());
        assert_eq!(v["choices"][0]["finish_reason"], Value::Null);

        // 推理 + tool_calls + finish_reason + extra_content 完整形状
        let frame = SseChunkFrame {
            id: "c1",
            object: "chat.completion.chunk",
            created: 1,
            model: "m",
            choices: [SseChoiceFrame {
                index: 0,
                delta: SseDeltaFrame {
                    content: "",
                    reasoning_content: Some("think"),
                    tool_calls: Some(vec![SseToolCallFrame {
                        index: 0,
                        id: Some("call_1".into()),
                        kind: "function",
                        function: SseFunctionFrame {
                            name: Some("get_weather".into()),
                            arguments: "{}".into(),
                        },
                        extra_content: Some(SseExtraContent {
                            google: SseGoogleSig {
                                thought_signature: "sig1",
                            },
                        }),
                    }]),
                },
                finish_reason: Some("stop"),
            }],
        };
        let v: Value = serde_json::to_value(&frame).unwrap();
        assert_eq!(v["choices"][0]["delta"]["reasoning_content"], "think");
        let tc = &v["choices"][0]["delta"]["tool_calls"][0];
        assert_eq!(tc["index"], 0);
        assert_eq!(tc["id"], "call_1");
        assert_eq!(tc["type"], "function");
        assert_eq!(tc["function"]["name"], "get_weather");
        assert_eq!(tc["function"]["arguments"], "{}");
        assert_eq!(tc["extra_content"]["google"]["thought_signature"], "sig1");
        assert_eq!(v["choices"][0]["finish_reason"], "stop");

        // id/name 缺失 → null 键恒存在（与旧 json! Option 序列化一致）
        let frame = SseChunkFrame {
            id: "c1",
            object: "chat.completion.chunk",
            created: 1,
            model: "m",
            choices: [SseChoiceFrame {
                index: 0,
                delta: SseDeltaFrame {
                    content: "",
                    reasoning_content: None,
                    tool_calls: Some(vec![SseToolCallFrame {
                        index: 0,
                        id: None,
                        kind: "function",
                        function: SseFunctionFrame {
                            name: None,
                            arguments: String::new(),
                        },
                        extra_content: None,
                    }]),
                },
                finish_reason: None,
            }],
        };
        let v: Value = serde_json::to_value(&frame).unwrap();
        let tc = &v["choices"][0]["delta"]["tool_calls"][0];
        assert_eq!(tc["id"], Value::Null, "id 键必须恒存在（null）");
        assert_eq!(
            tc["function"]["name"],
            Value::Null,
            "name 键必须恒存在（null）"
        );
        assert!(
            tc.get("extra_content").is_none(),
            "无签名时 extra_content 不出现"
        );
    }
}
