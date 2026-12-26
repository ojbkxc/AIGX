use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};

use super::resolve::{
    attempt_provider, call_with_precommit_key_recovery_guarded, is_key_auth_failure,
    provider_of_channel_id, resolve_log_provider, DispatchRouteGuard,
};
use super::responses_convert;
use super::*;
use crate::api::common::extract_client_ip;
use crate::bridge::{BridgeContext, BridgeError, ChatFormat, ResponsesPassthrough};
use crate::channel::ChannelStore;
use futures::StreamExt;
use serde_json::Value;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

/// `/v1/responses` failover 单次尝试的结果。
///
/// 透传（上游原生 Responses）与降级转换（Responses → Chat，session 型渠道）
/// 共用同一套 failover / 熔断 / 计费骨架，只在最终回包时分支。
//
// `ConvertedJson` 比 `Passthrough` 大约 224 字节：本枚举只在单次上游尝试内
// 短暂存活（failover 循环的局部量），不在热路径上堆叠，故不 box。
#[allow(clippy::large_enum_variant)]
enum ResponsesAttempt {
    /// 上游原生 Responses 透传（既有路径，零行为变化）
    Passthrough(ResponsesPassthrough),
    /// 降级：Chat 非流式响应（待转换为 Responses 形状）
    ConvertedJson(crate::bridge::ChatResponse),
    /// 降级：Chat 流式 chunk 流（待转换为 Responses SSE 事件）
    ConvertedStream(crate::bridge::ChatChunkStream),
}

type ResponsesByteStream = futures::stream::BoxStream<'static, Result<bytes::Bytes, BridgeError>>;

/// Retry only positively identified provider availability failures. Caller
/// errors and incomplete responses keep their original protocol semantics.
fn retryable_responses_body(body: &Value) -> Option<BridgeError> {
    let event_type = body.get("type").and_then(Value::as_str);
    let error = match event_type {
        Some("response.failed") => body.get("response")?.get("error")?,
        Some("error") => body
            .get("error")
            .filter(|error| error.is_object())
            .unwrap_or(body),
        _ => {
            if matches!(
                body.get("status").and_then(Value::as_str),
                Some("completed" | "incomplete")
            ) {
                return None;
            }
            body.get("error").filter(|error| error.is_object())?
        }
    };
    let code = error
        .get("code")
        .and_then(Value::as_str)
        .or_else(|| error.get("type").and_then(Value::as_str))?;
    let status = match code {
        "rate_limit_exceeded" | "rate_limit_error" => 429,
        "server_error" | "internal_server_error" => 502,
        "overloaded_error" | "server_overloaded" => 503,
        "timeout" | "upstream_timeout" => 504,
        _ => return None,
    };
    Some(BridgeError::upstream_status(
        status,
        "Responses upstream rejected the request before a usable response",
    ))
}

/// Keep initial SSE metadata private until the upstream commits to a usable
/// event. A retry after we forward an output/tool event could duplicate work
/// or splice two unrelated responses, so the stream is never replayed then.
async fn guard_responses_prelude(
    mut stream: ResponsesByteStream,
    deadline: std::time::Duration,
) -> Result<ResponsesByteStream, BridgeError> {
    const MAX_PRELUDE_BYTES: usize = 256 * 1024;
    const MAX_PRELUDE_CHUNKS: usize = 128;
    tokio::time::timeout(deadline, async move {
        use crate::sse::SseEvent;
        let mut decoder = crate::sse::SseDecoder::new();
        let mut chunks = Vec::new();
        let mut retained = 0usize;
        'prelude: loop {
            let chunk = stream.next().await.ok_or(BridgeError::StreamAborted)??;
            retained = retained.saturating_add(chunk.len());
            chunks.push(chunk);
            // Bound buffering. Unusual, oversized metadata keeps legacy
            // passthrough semantics instead of forcing another upstream call.
            if retained > MAX_PRELUDE_BYTES || chunks.len() > MAX_PRELUDE_CHUNKS {
                break;
            }
            for event in decoder.feed(chunks.last().expect("just appended").as_ref()) {
                match event {
                    SseEvent::Data(data) => {
                        let Ok(body) = serde_json::from_str::<Value>(&data) else {
                            break 'prelude;
                        };
                        match body.get("type").and_then(Value::as_str) {
                            Some("response.created" | "response.in_progress") => continue,
                            Some("response.failed" | "error") => {
                                if let Some(error) = retryable_responses_body(&body) {
                                    return Err(error);
                                }
                            }
                            _ => {}
                        }
                        break 'prelude;
                    }
                    SseEvent::Done => return Err(BridgeError::StreamAborted),
                    SseEvent::Error(message) => return Err(BridgeError::UpstreamDecode(message)),
                }
            }
        }
        let buffered = futures::stream::iter(chunks.into_iter().map(Ok));
        let replay: ResponsesByteStream =
            Box::pin(buffered.chain(crate::bridge::idle_timeout_stream(stream)));
        Ok(replay)
    })
    .await
    .map_err(|_| BridgeError::Timeout {
        elapsed_ms: deadline.as_millis() as u64,
        cause: "no usable Responses SSE event before the initial deadline".into(),
    })?
}

/// 单次 Responses 尝试（透传 → 降级转换），在给定 bridge 上执行。
///
/// 拆成独立函数供 E1 的 [`call_with_backup_entries`] 用备用入口重建的
/// bridge 重试同一逻辑；返回 `(尝试结果, 降级转换成功时的续写上下文
/// (bridge, chat_req))`——续写轮必须复用实际成功的那一个 bridge。
async fn responses_attempt_with_bridge(
    bridge: Arc<dyn crate::bridge::Bridge>,
    attempt_body: &Value,
    is_stream: bool,
    upstream: &str,
    ctx: &BridgeContext,
    guard: DispatchRouteGuard<'_>,
) -> Result<
    (
        ResponsesAttempt,
        Option<(Arc<dyn crate::bridge::Bridge>, Arc<ChatFormat>)>,
    ),
    BridgeError,
> {
    let first_event_window = crate::bridge::first_event_deadline_for(bridge.name());
    match bridge
        .responses_passthrough(attempt_body, is_stream, ctx)
        .await
    {
        Ok(ResponsesPassthrough::Stream(s)) => guard_responses_prelude(s, first_event_window)
            .await
            .map(|s| {
                (
                    ResponsesAttempt::Passthrough(ResponsesPassthrough::Stream(s)),
                    None,
                )
            }),
        Ok(ResponsesPassthrough::Json(body)) => match retryable_responses_body(&body) {
            Some(error) => Err(error),
            None => Ok((
                ResponsesAttempt::Passthrough(ResponsesPassthrough::Json(body)),
                None,
            )),
        },
        // The native attempt may have awaited while the route was removed. Preserve
        // its error rather than send a second request on a stale route.
        Err(error @ (BridgeError::Config(_) | BridgeError::Unsupported(_)))
            if guard.is_some_and(|check| check().is_some()) =>
        {
            Err(error)
        }
        // 渠道不支持 Responses 透传（session 型桥的默认实现）：降级为
        // 「Responses → Chat 转换 + chat/chat_stream」。P2-10 起 trait 默认
        // 实现返回 `Unsupported`（可重试/跳过候选），本端点把它与 Config
        // 同等视为「不支持透传」走降级；Transport / Upstream* 维持既有
        // failover 语义。
        Err(BridgeError::Config(reason)) | Err(BridgeError::Unsupported(reason)) => {
            tracing::debug!(
                "responses passthrough unsupported ({reason}), \
                 falling back to responses->chat conversion"
            );
            match responses_convert::request_to_chat(attempt_body) {
                Ok(converted) => {
                    let mut chat_req = converted.chat;
                    chat_req.model = upstream.to_string();
                    // Arc 化：续写轮要复用同一份请求（与 chat.rs 的
                    // `cont_req` 同口径）；成功后再由调用方登记到 cont_*。
                    let chat_req = Arc::new(chat_req);
                    if is_stream {
                        let s = bridge.chat_stream(&chat_req, ctx).await?;
                        let s = super::chat::guard_chat_prelude(s).await?;
                        Ok((
                            ResponsesAttempt::ConvertedStream(s),
                            Some((bridge, chat_req)),
                        ))
                    } else {
                        match bridge.chat(&chat_req, ctx).await {
                            Ok(r) => {
                                Ok((ResponsesAttempt::ConvertedJson(r), Some((bridge, chat_req))))
                            }
                            Err(e) => Err(e),
                        }
                    }
                }
                Err(msg) => Err(BridgeError::Config(format!(
                    "responses request cannot be converted to chat: {msg}"
                ))),
            }
        }
        Err(e) => Err(e),
    }
}

/// POST /v1/responses - OpenAI Responses API 透传（并支持降级转换）
///
/// 与 handle_chat_completions 不同，本端点默认不做协议转换（不构建
/// ChatFormat / 不走 Bridge::chat），而是把请求 body 原样转发给上游
/// 的 /v1/responses 端点（参考 aisix 的 responses_to_target 透传方案）：
/// 1. 认证 → 2. 限流 → 3. 分组权限 → 4. 定价校验 → 5. resolve_bridges
/// 6. failover 循环调用 Bridge::responses_passthrough
/// 7. 计费从 Responses 格式 usage（input_tokens/output_tokens）提取，
///    流式缺 usage 时回退 token 估算
///
/// **降级**：session 型渠道（qoder/trae/cmdcode…）的 responses_passthrough
/// 默认实现返回 `BridgeError::Config`；此时改为「Responses → Chat 转换 +
/// Bridge::chat/chat_stream」（见 `responses_convert`）。仅 `Config` 降级，
/// 其它 `BridgeError`（Transport/Upstream*）维持既有 failover 语义。
pub(crate) async fn handle_responses(
    State(state): State<AppState>,
    headers: HeaderMap,
    connect: Option<axum::extract::ConnectInfo<std::net::SocketAddr>>,
    Json(body): Json<Value>,
) -> Response {
    let request_start = std::time::Instant::now();
    let request_id = format!("req-{}", uuid::Uuid::new_v4());
    let client_ip = extract_client_ip(&headers).or_else(|| connect.map(|c| c.0.ip().to_string()));
    // 客户端识别（只读请求头；不改转发/计费行为）
    let client = crate::api::client_id::identify(&headers);
    // 「回答完自动折叠过程」：只对严格识别为 Codex 的客户端 + 管理员开启时生效。
    // 关闭（默认）时下游转换零改动，响应形状与改造前逐字一致。
    let reasoning_collapse = client.name.eq_ignore_ascii_case("Codex")
        && crate::config::third_party_reasoning_collapse_enabled();

    let model = match body.get("model").and_then(|m| m.as_str()) {
        Some(m) => m.to_string(),
        // 缺省模型回落（对齐 A2A `defaultModel`）：只补「完全没带 model」。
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

    // 完整鉴权：校验状态/过期/模型白名单/额度/IP。
    // 真实模型调用：额外核对并预占 Key 用量限额（租约随请求持有，流式随流存活）。
    let (api_key, mut usage_lease) = match verify_api_key_for_call(&state, &headers, &model) {
        Ok(v) => v,
        Err(e) => return e.into_response(),
    };

    // log_body 开关：客户端请求体快照（一次序列化，失败/成功路径共用）
    let debug_request_body = if crate::config::log_body_enabled() {
        Some(body.to_string())
    } else {
        None
    };
    // 图片兼容的压缩会就地改写请求体（上游实际发送形态）；debug 快照上面已取
    // 原始版本，日志/调试看到的仍是客户端原请求。
    let mut body = body;

    // 网络层闸门：管理员关闭网络层时拒绝转发（管理面不受影响）
    if let Err(resp) = crate::api::admin::network::network_layer_gate(&state) {
        return *resp;
    }

    // 限流检查：鉴权后、推理前（Responses 端点同样纳入限流）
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

    // 校验用户分组模型权限并解析计费分组
    let billing_group = match check_group_model_permission(&state, &api_key, &model) {
        Ok(g) => g,
        Err(e) => return e.into_response(),
    };

    // B09：前置校验模型定价——未配置价格的模型拒绝请求，避免免费用量
    if let Err(e) = ensure_model_priced(&state, &model) {
        return e.into_response();
    }
    // 破甲控制台：进入转发链路的请求计入响应总数（与 chat / anthropic 同口径；
    // 每请求一次，位于定价门禁之后、候选解析之前）
    let purge_cfg = state
        .purge
        .snapshot_for_group(state.user_group_store.purge_enabled(&billing_group));
    crate::purge::record_response();

    // 阶段2：亲和性 session 标识（Responses 透传：user_id 兜底）
    let session_id: Option<String> = api_key.user_id.clone();

    // 图片兼容（#7）：与 chat 面同一裁决。有图请求按快照做 describe / reroute；
    // reroute 命中时只改选路模型，销售计费仍用请求名。视觉模型未定价时
    // build 内自动降级回原模型。源模型已在上面
    // 完成鉴权 / 限流 / 分组 / 定价校验，切换只影响后续转发口径。
    let body_needs = from_chat_body(&body);
    let image_ctx =
        crate::image_compat::RequestImageContext::build(&state, &model, body_needs.images);
    let sales_model = model;
    let mut model = image_ctx.routing_model(&sales_model);
    // 特殊路由（compact/title）：与 chat 面同一裁决，但读 Responses 原生
    // `input` 数组 / `client_metadata`（协议翻译前判，块类型与轮次边界才完整）。
    // 源模型已在上面完成鉴权 / 限流 / 分组 / 定价校验；改写后的目标同样要求已定价。
    // 日志留痕：模型改写优先于视觉裁决。
    let mut special_route = crate::route_special::vision_trace(&image_ctx);
    if let Some(rewrite) = crate::route_special::apply_request(
        &client,
        &headers,
        &mut body,
        crate::route_special::Format::Responses,
    ) {
        model = rewrite.target.clone();
        special_route = Some(crate::route_special::rewrite_trace(&rewrite));
        if let Err(e) = ensure_model_priced(&state, &model) {
            return e.into_response();
        }
    }

    // B06：获取候选渠道列表（priority/weight 排序），失败时逐个 failover。
    // 阶段2：带亲和性选取——粘性窗口内命中渠道置顶
    // #40 §1：请求体 → 能力需求（tools / images / video）在选路前推出；
    // Responses 形态的消息在 `input` 里（推导层两个列表都扫）
    // 亲和写入键：与 resolve 的查找同键（全局映射后的 upstream 真名）。
    let affinity_model = routing_model_for(&state.model_mapper, &model);
    let provider_filter = api_key.provider_filter();
    let key_scope = super::KeyScopeFilter::for_api_key(&api_key);
    let candidates = super::resolve_bridges_with_affinity_needs_scope(
        &state,
        &model,
        session_id.as_deref(),
        provider_filter.as_deref(),
        key_scope.as_ref(),
        None,
        body_needs,
    );
    if candidates.is_empty() {
        // C2：no_bridge 早退也写请求日志（此前这条 503 完全无日志行）。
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

    let is_stream = body
        .get("stream")
        .and_then(|s| s.as_bool())
        .unwrap_or(false);

    // Responses 协议以 input 字段承载输入（字符串或 item 数组均可），
    // 不使用 chat 的 messages 字段；缺失即 400
    if !matches!(
        body.get("input"),
        Some(Value::String(_)) | Some(Value::Array(_))
    ) {
        return openai_error_response(
            "invalid_input",
            "input field is required",
            StatusCode::BAD_REQUEST,
        )
        .into_response();
    }

    // 图片兼容数据面（#7）：describe（识图改写）+ 压缩（纯 CPU，spawn_blocking；
    // 有图才做）。一次处理，后续 failover 各轮的 attempt_body 都从改写后的
    // body 克隆。describe 失败/超上限的图保留原样，不阻断请求。
    if image_ctx.has_images && image_ctx.prepare_responses_body(&state, &mut body).await {
        tracing::debug!("image_compat: responses request image processing applied");
    }

    // 系统提示词注入（与 chat/anthropic 入口同口径；Responses 此前缺这条路径）：
    // 在破甲治理之前应用到 body（instructions / input 写回），各 attempt 从改写后
    // 的 body 克隆。解析失败（input 非法）时零改动放行。
    let gateway_prompt = state.gateway_prompt.snapshot();
    let _ = responses_convert::apply_prompt_to_body(&mut body, &gateway_prompt, &model);

    // 破甲控制台：请求治理（system 归一化 / 死区词改写 / 结构化提示 / 技能注入）。
    // 与 chat 面同一套 `purge::apply_request`、同一命中键（请求侧模型名）；
    // 在 failover 循环之前只应用一次，各 attempt 从治理后的 body 克隆，
    // 不会重复叠加。解析失败（input 缺失/非法）时零改动放行。
    let purge_applied = responses_convert::apply_purge_to_body(&mut body, &purge_cfg, &model);
    if purge_applied.skill_hit {
        crate::purge::record_skill_hit();
    }
    let purge_log_applied = purge_cfg.enabled && (purge_applied.changed || purge_applied.skill_hit);

    // Freeze sale pricing at the requested alias before attempting an upstream.
    let input_for_estimate = responses_input_text(&body);
    let estimator_model = model.clone();
    let estimated_prompt = match tokio::task::spawn_blocking(move || {
        crate::token_estimate::count_text(&estimator_model, &input_for_estimate) as u64
    })
    .await
    {
        Ok(tokens) => tokens,
        Err(_) => {
            return openai_error_response(
                "token_estimation_failed",
                "Unable to estimate request usage",
                StatusCode::INTERNAL_SERVER_ERROR,
            )
            .into_response()
        }
    };
    let estimated_output = body
        .get("max_output_tokens")
        .and_then(Value::as_u64)
        .unwrap_or(256)
        .clamp(256, 4096);
    let quota = match reserve_usage(
        &state,
        &api_key,
        &request_id,
        &sales_model,
        &model,
        &billing_group,
        estimated_prompt,
        estimated_output,
    ) {
        Ok(reservation) => ResponsesReservation {
            state: state.clone(),
            api_key: api_key.clone(),
            reservation,
        },
        Err(error) => return error.into_response(),
    };

    let ctx = BridgeContext::new(request_id.clone(), model.clone()).with_client_headers(
        headers
            .iter()
            .filter_map(|(name, value)| value.to_str().ok().map(|v| (name.as_str(), v))),
    );

    // 与 Chat / Messages 一致：登记所有通过预扣的请求。流式响应交接
    // 给 GuardedStream 后，可通过现有管理员入口终止；非流仅展示在途。
    let (_inflight_id, inflight_guard) = state.inflight.begin(
        model.clone(),
        is_stream,
        api_key.user_id.clone(),
        Some(api_key.id.clone()),
    );
    let cancel_signal = inflight_guard.cancel_signal();

    // B06：failover 循环——依次尝试候选渠道透传，仅对上游可重试错误切换
    let mut result_opt = None;
    let mut used_channel_id: Option<String> = None;
    let mut used_upstream: Option<String> = None;
    let mut last_error: Option<crate::bridge::BridgeError> = None;
    // 连接稳定性：failover 预算（候选数 + 总时间上限），与 chat 面同口径
    let (mut failover_budget, body_window) = if is_stream {
        (crate::api::failover::FailoverBudget::new(), None)
    } else {
        let (budget, body_window) = crate::api::failover::FailoverBudget::for_nonstream();
        (budget, Some(body_window))
    };
    // auto-continue：留住**降级转换成功**那轮的桥与（映射后）请求，续写轮
    // 复用同一渠道（与 chat.rs 的 cont_bridge/cont_req 同口径）。
    //
    // 仅「Responses → Chat 降级转换」链路可续写：原生 Responses 透传是字节流
    // （无 ChatFormat / ChatChunk），判据无从下手 —— 与上游 `forward_chat`
    // 的「同协议原生转发不自动拼接续写」同口径。
    let mut winner_receipt = None;
    let mut cont_bridge: Option<Arc<dyn crate::bridge::Bridge>> = None;
    let mut cont_req: Option<Arc<ChatFormat>> = None;
    // 响应前断线的日志兜底（499，AIGX 统一口径；与 AttemptStartGuard 同码同文案）。
    // 原生 Responses 透传端点此前既无 AttemptStartGuard 也无日志兜底 —— handler
    // 在写出任何终态日志前被取消（客户端断连）时，这条请求在统计里彻底消失。
    // 日志兜底独立于额度所有权：ResponsesReservation 在取消时释放预留。
    // 正常结束的每个出口都必须 disarm（幂等，绝不重复写）。
    let mut disconnect_log = {
        let mut log = crate::log::RequestLog::new();
        log.special_route = special_route.clone();
        log.user_id = api_key.user_id.clone();
        log.key_id = Some(api_key.id.clone());
        log.model = model.clone();
        log.ip = client_ip.clone();
        log.request_id = Some(request_id.clone());
        log.upstream_request_id = ctx.upstream_request_id();
        log.record_purge_evaluation(purge_log_applied);
        log.record_purge_detail(&purge_applied);
        crate::api::client_id::attach(&mut log, &client);
        crate::log::inflight::DisconnectLogGuard::new(state.log_store.clone(), log, request_start)
    };
    // C5：候选渠道投影（Hub 兜底用 `hub:cloudflare` 占位）；C1/C6：失败尝试
    // 跟踪（不依赖 route_replay，失败路径才有明细）。
    let candidate_channels = candidate_channel_ids(&candidates);
    let mut failure_trace = AttemptTrace::new();
    // P2-3：最后一次实际尝试的 provider（Hub 成功行自报 hub:cloudflare用）
    let mut last_attempt_provider: Option<String> = None;
    let mut remaining_candidates = candidates.into_iter();
    while let Some((bridge, cid, ch_ref, hit_target)) = remaining_candidates.next() {
        // An earlier attempt may have awaited while the operator changed this route.
        // The API key's provider allowlist is not a provider-qualified model request.
        let route_exclusion = || {
            ch_ref.as_ref().and_then(|ch| {
                super::resolve::formal_route_exclusion(
                    &state,
                    ch,
                    &model,
                    hit_target.as_deref(),
                    false,
                )
            })
        };
        if let Some(reason) = route_exclusion() {
            tracing::debug!(channel_id = ?cid, reason, "Skipping stale model route");
            continue;
        }
        let request_only = ch_ref
            .as_ref()
            .is_some_and(|ch| state.channel_store.request_only_failures(&ch.id));
        if !failover_budget.can_attempt() {
            // 预算耗尽：保留上一次真实上游错误（不覆盖为 Config，审计 E3）。
            let reason = failover_budget.exhausted_reason();
            tracing::warn!("failover budget exhausted: {reason}");
            if last_error.is_none() {
                last_error = Some(crate::bridge::BridgeError::Config(reason));
            }
            break;
        }
        // 记账必须在循环顶部：下方「未定价映射」一类 continue 发生在候选已
        // 进入之后。旧实现放在循环末尾，continue 跳过记账会让 attempts 永远
        // 数不满，5 次候选上限失效（与 anthropic/chat 循环顶部同口径）。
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
        last_attempt_provider = Some(attempt_provider(&state, ch_ref.as_ref(), bridge.as_ref()));
        // 渠道级模型映射最优先；否则用选路命中的 target 作上游真名（§1 多 target）。
        let upstream = resolve_upstream_model_for(
            &model,
            ch_ref.as_ref(),
            &state.model_mapper,
            hit_target.as_deref(),
        );
        // 计价绑定请求别名（§4）：入口已按 alias 定价，target 自身未定价不再
        // 跳过渠道（多 target / 别名价格是销售侧唯一计费键）；仅保留改名诊断。
        if upstream != model {
            tracing::debug!(
                "responses mapping: {model} -> {upstream} (billed by alias), channel {cid:?}"
            );
        }
        // 按上游模型名改写请求 body（bridges 从 body["model"] 构造上游请求）
        let mut attempt_body = body.clone();
        // P2-10：指纹脱敏挂载（Responses 透传路径）——在这一家即将发送之前判定
        // provider 作用域（A2A `send_body` 同口径）
        if crate::config::sanitize_fingerprints_enabled() {
            let provider = super::sanitize_provider_id(&state, ch_ref.as_ref());
            crate::sanitize::strip_for_provider(&provider, &mut attempt_body);
        }
        attempt_body["model"] = Value::String(upstream.clone());
        let attempt_start = std::time::Instant::now();
        let attempt_started_at = chrono::Utc::now().timestamp();
        // For native Responses, hold startup metadata until a usable event.
        // Known availability failures in HTTP-200 JSON/SSE follow normal failover.
        // E1：主入口 DNS/连接失败时按序改试 backup_base_urls（其余错误原样
        // 交给既有 failover；透传与降级转换两条路径都吃同一重试器的保护）。
        // Count response headers, backup entry handling and the first usable event
        // against the same window. Do not attach this timeout to the returned stream.
        let provider_window = crate::api::failover::managed_gateway_window(
            ch_ref.as_ref(),
            is_stream,
            body_window.unwrap_or_else(|| crate::bridge::first_event_deadline_for(bridge.name())),
        );
        let fast = failover_budget.fast_window(cid.as_deref(), &model, provider_window, || {
            is_stream
                && !request_only
                && !body_needs.tools
                && remaining_candidates
                    .as_slice()
                    .iter()
                    .any(|(_, _, candidate, target)| {
                        candidate.as_ref().is_some_and(|backup| {
                            Some(backup.id.as_str()) != cid.as_deref()
                                && super::resolve::formal_route_exclusion(
                                    &state,
                                    backup,
                                    &model,
                                    target.as_deref(),
                                    false,
                                )
                                .is_none()
                        })
                    })
        });
        let dispatch_guard: DispatchRouteGuard<'_> = Some(&route_exclusion);
        let budget_result = failover_budget
            .run_stream_candidate(
                provider_window,
                fast,
                call_with_precommit_key_recovery_guarded(
                    &state,
                    ch_ref.as_ref(),
                    Arc::clone(&bridge),
                    &failover_budget,
                    dispatch_guard,
                    |b| {
                        let attempt_body = &attempt_body;
                        let upstream = upstream.as_str();
                        let ctx = &ctx;
                        async move {
                            responses_attempt_with_bridge(
                                b,
                                attempt_body,
                                is_stream,
                                upstream,
                                ctx,
                                dispatch_guard,
                            )
                            .await
                        }
                    },
                ),
            )
            .await;
        let (attempt_result, used_bridge, request_budget_exhausted, early_cutover) =
            match budget_result {
                Ok((result, used_bridge)) => (result, used_bridge, false, false),
                Err(deadline) => {
                    let exhausted = deadline.request_budget_exhausted;
                    {
                        let early = deadline.early_cutover;
                        (Err(deadline.into_bridge_error()), bridge, exhausted, early)
                    }
                }
            };
        let attempt: Result<ResponsesAttempt, BridgeError> = match attempt_result {
            Ok((att, cont)) => {
                // 降级转换成功：登记续写轮复用的桥与请求（可能来自备用入口的那一个）
                if let Some((cb, cr)) = cont {
                    cont_bridge = Some(cb);
                    cont_req = Some(cr);
                }
                Ok(att)
            }
            Err(e) => Err(e),
        };
        match attempt {
            Ok(r) => {
                // 阶段2：成功——记入断路器/健康追踪/亲和性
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
                winner_receipt = used_bridge.native_winner_receipt();
                result_opt = Some(r);
                used_channel_id = cid;
                used_upstream = Some(upstream);
                break;
            }
            Err(e) => {
                // C1/C6：逐次失败明细（route_replay 关闭时也有界采集）
                failure_trace.record(
                    &state,
                    cid.as_deref(),
                    ch_ref.as_ref(),
                    used_bridge.as_ref(),
                    &upstream,
                    attempt_started_at,
                    &e,
                );
                if request_budget_exhausted {
                    // This candidate may have received far less than its own
                    // timeout; do not penalize its health or clear its affinity.
                    last_error = Some(e);
                    used_channel_id = cid;
                    break;
                }
                if early_cutover {
                    // A customer latency window is not evidence of a channel outage.
                    prefer_non_hub_error(&mut last_error, cid.is_none(), e);
                    continue;
                }
                // 阶段2：失败分类记入断路器/健康追踪/亲和清除
                let key_failure_only = ch_ref.as_ref().is_some_and(|ch| !ch.api_keys.is_empty())
                    && if request_only {
                        super::request_only_key_failure(&e)
                    } else {
                        is_key_auth_failure(&e)
                    };
                if let Some(c) = cid
                    .as_ref()
                    .filter(|_| !key_failure_only && !e.is_applicability_error())
                {
                    let failure_type = ChannelStore::classify_bridge_error(&e);
                    state.channel_store.record_channel_failure(
                        c,
                        Some(&upstream),
                        failure_type,
                        &e.to_string(),
                        session_id.as_deref(),
                    );
                    // P0-2/P0-1：确定性失败隔离（404 → 渠道×模型负缓存；
                    // 余额类 → 渠道级长隔离），首次建立时按渠道去重告警。
                    // §1 多 target：隔离键 = 本候选命中的 target（与选路侧
                    // `is_model_isolated` 同键）；无命中时退回链式选路键。
                    let isolation_model = hit_target
                        .clone()
                        .unwrap_or_else(|| routing_model_for(&state.model_mapper, &model));
                    if let Some(event) =
                        state
                            .channel_store
                            .note_deterministic_isolation(c, &isolation_model, &e)
                    {
                        super::resolve::notify_isolation_event(&state, c, &event);
                    }
                }
                if (request_only && super::request_only_stops_failover(&e))
                    || (!key_failure_only && !is_retryable_bridge_error(&e))
                {
                    // 4xx 客户端错误与请求本身相关，换渠道大概率同样失败，直接返回
                    // E4：Hub 兜底的次生错误不覆盖真实渠道错误
                    prefer_non_hub_error(&mut last_error, cid.is_none(), e);
                    used_channel_id = cid;
                    break;
                }
                // P2-10/P0-2/P0-1：候选不适用（桥不支持该端点）不冷却；
                // 404 只记负缓存不冷却渠道；余额类长隔离已由
                // note_deterministic_isolation 设置。
                let cooldown_type = ChannelStore::classify_bridge_error(&e);
                if let Some(cid) = cid.as_deref().filter(|_| {
                    !key_failure_only
                        && !e.is_applicability_error()
                        && !matches!(
                            cooldown_type,
                            crate::channel::circuit_breaker::FailureType::ModelNotFound
                                | crate::channel::circuit_breaker::FailureType::PaymentRequired
                        )
                }) {
                    state.channel_store.mark_cooldown(cid, e.to_string(), 60);
                }
                tracing::warn!(
                    "responses failover: channel {cid:?} failed: {e}, trying next channel"
                );
                prefer_non_hub_error(&mut last_error, cid.is_none(), e);
            }
        }
    }
    let attempt = match result_opt {
        Some(r) => r,
        None => {
            let e = last_error.unwrap_or_else(|| {
                crate::bridge::BridgeError::AllAccountsFailed(
                    "all channels failed for responses request".into(),
                )
            });
            let latency_ms = request_start.elapsed().as_millis() as u64;
            let status_code =
                StatusCode::from_u16(e.http_status()).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
            let mut log = crate::log::RequestLog::new();
            log.special_route = special_route.clone();
            log.user_id = api_key.user_id.clone();
            log.key_id = Some(api_key.id.clone());
            log.model = used_upstream.clone().unwrap_or_else(|| model.clone());
            log.origin_model = if used_upstream.as_deref() == Some(model.as_str()) {
                None
            } else {
                Some(model.clone())
            };
            log.latency_ms = latency_ms;
            log.status_code = status_code.as_u16();
            log.error_msg = Some(e.to_string());
            log.candidate_channels = candidate_channels.clone();
            // C1/C6/D2：失败终态归因（最后一次实际尝试的渠道/provider）、
            // 有界 attempt_details、失败过滤原因（不依赖 route_replay）。
            apply_failure_trace(
                &state,
                &mut log,
                used_channel_id.as_deref(),
                &failure_trace,
                &model,
                &affinity_model,
                provider_filter.as_deref(),
            );
            log.ip = client_ip.clone();
            log.request_id = Some(request_id.clone());
            log.upstream_request_id = ctx.upstream_request_id();
            log.record_purge_evaluation(purge_log_applied);
            log.record_purge_detail(&purge_applied);
            crate::api::client_id::attach(&mut log, &client);
            // log_body：失败路径快照——上游原始错误信息进 response_body
            if debug_request_body.is_some() {
                log.debug = crate::log::LogDebugSnapshot::new(
                    debug_request_body.clone(),
                    Some(e.to_string()),
                    None,
                );
            }
            log.first_response_ms = ctx.first_response_ms.lock().ok().and_then(|g| *g);
            state.log_store.record_request(log);
            // 终态日志已写：解除断线兜底（幂等）
            disconnect_log.disarm();
            rate_bundle.commit_tokens(0).await;
            crate::metrics::global().record_request(
                &model,
                used_channel_id.as_deref().unwrap_or("unknown"),
                "error",
                latency_ms,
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
            let retry_after = used_channel_id
                .as_deref()
                .filter(|id| state.channel_store.request_only_failures(id))
                .and_then(|_| super::upstream_retry_after(&e));
            return super::with_retry_after(bridge_error_response(e).into_response(), retry_after);
        }
    };

    match attempt {
        ResponsesAttempt::Passthrough(ResponsesPassthrough::Json(json)) => {
            // 非流式：上游 JSON body 原样转回客户端，
            // usage 为 Responses 格式（input_tokens/output_tokens）
            let mut json = json;
            let latency_ms = request_start.elapsed().as_millis() as u64;
            let usage = json.get("usage");
            let mut prompt_tokens = usage
                .and_then(|u| u.get("input_tokens"))
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            let mut completion_tokens = usage
                .and_then(|u| u.get("output_tokens"))
                .and_then(|v| v.as_u64())
                .unwrap_or(0);

            // 上游未携带 usage 时复用入口已计算的 prompt 估算，并把 output 估算放到阻塞线程池。
            if prompt_tokens == 0 && completion_tokens == 0 {
                let output_text = responses_output_text(&json);
                prompt_tokens = estimated_prompt;
                completion_tokens =
                    crate::token_estimate::count_text_blocking(model.clone(), output_text).await
                        as u64;
            }

            // 记录用量
            state
                .usage_tracker
                .accumulate(prompt_tokens, completion_tokens, 0, 0, 0, 0.0);

            // 计费扣减（用户 quota + key used_quota）
            let billing_model = used_upstream.as_deref().unwrap_or(&model);
            // Responses 形状缓存命中量（input_tokens_details.cached_tokens）
            let cached_tokens = usage
                .and_then(|u| {
                    u.pointer("/input_tokens_details/cached_tokens")
                        .or_else(|| u.pointer("/prompt_tokens_details/cached_tokens"))
                        .and_then(|v| v.as_u64())
                })
                .unwrap_or(0);
            let cost = settle_usage(
                &state,
                &api_key,
                &model,
                billing_model,
                &billing_group,
                &quota.reservation,
                prompt_tokens,
                completion_tokens,
                cached_tokens,
                None,
            );

            // 事后限流记账（TPM）
            let total_tokens = prompt_tokens + completion_tokens;
            rate_bundle.commit_tokens(total_tokens).await;

            // 记录请求日志
            let mut log = crate::log::RequestLog::new();
            log.special_route = special_route.clone();
            log.user_id = api_key.user_id.clone();
            log.key_id = Some(api_key.id.clone());
            log.channel_id = used_channel_id.clone();
            log.channel_name = used_channel_id
                .as_ref()
                .and_then(|cid| state.channel_store.get(cid))
                .map(|c| c.name.clone());
            // P2-3：Hub 兜底成功（channel_id=None）行也要自报 provider，不再留空
            log.provider = resolve_log_provider(
                used_channel_id
                    .as_deref()
                    .and_then(|cid| provider_of_channel_id(&state, cid)),
                last_attempt_provider.as_deref(),
            );
            // C5：候选渠道（含 Hub 兜底占位）在成功行同样可见
            log.candidate_channels = candidate_channels.clone();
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
                    prompt_tokens,
                    completion_tokens,
                ),
                cost,
            );
            log.input_tokens = prompt_tokens;
            log.output_tokens = completion_tokens;
            log.cost = cost;
            log.latency_ms = latency_ms;
            log.status_code = 200;
            log.ip = client_ip.clone();
            log.request_id = Some(request_id.clone());
            log.upstream_request_id = ctx.upstream_request_id();
            log.record_purge_evaluation(purge_log_applied);
            log.record_purge_detail(&purge_applied);
            crate::api::client_id::attach(&mut log, &client);
            // log_body：快照 = 请求体 + 上游响应 JSON
            if debug_request_body.is_some() {
                log.debug = crate::log::LogDebugSnapshot::new(
                    debug_request_body.clone(),
                    Some(json.to_string()),
                    None,
                );
            }
            log.first_response_ms = ctx.first_response_ms.lock().ok().and_then(|g| *g);
            state.log_store.record_request(log);
            // 终态日志已写：解除断线兜底（幂等）
            disconnect_log.disarm();

            // Prometheus 指标
            crate::metrics::global().record_request(
                billing_model,
                used_channel_id.as_deref().unwrap_or("unknown"),
                "ok",
                latency_ms,
            );
            crate::metrics::global().record_tokens(billing_model, "prompt", prompt_tokens);
            crate::metrics::global().record_tokens(billing_model, "completion", completion_tokens);

            // 对客户端回显请求的对外模型名（A2A `rewrite_response_model`
            // 同口径）：上游清单的实际大小写只在内部路由/日志使用
            json["model"] = Value::String(model.clone());
            crate::bridge::logical_accounts::hold_response(
                Json(json).into_response(),
                winner_receipt,
                "openai_responses_native_winner_body",
            )
        }
        ResponsesAttempt::Passthrough(ResponsesPassthrough::Stream(byte_stream)) => {
            // 流式：请求已成功打到上游并在出流，请求计数就此锁定
            // （handler 持有的 bundle 原件马上 Drop；token 记账由流守卫
            // 在流结束时补交，见 chat 面同一处理）。
            rate_bundle.retain_counts();
            // 流式：上游 SSE 字节流原样透传给客户端，旁路解析 SSE
            // 提取 usage / 累积输出文本，流 drop 时由守卫计费
            let billing = Arc::new(ResponsesBillingState {
                state: state.clone(),
                api_key: api_key.clone(),
                model: used_upstream.clone().unwrap_or_else(|| model.clone()),
                origin_model: if used_upstream.as_deref() == Some(model.as_str()) {
                    None
                } else {
                    Some(model.clone())
                },
                group: billing_group.clone(),
                quota,
                billable_output: AtomicBool::new(false),
                input_text: responses_input_text(&body),
                usage: Arc::new(parking_lot::Mutex::new(None)),
                acc: Arc::new(parking_lot::Mutex::new(String::new())),
                rate_bundle: Some(rate_bundle.clone()),
                request_start,
                client_ip: client_ip.clone(),
                request_id: request_id.clone(),
                upstream_request_id: ctx.upstream_request_id.clone(),
                purge_applied: purge_log_applied,
                channel_id: used_channel_id.clone(),
                channel_name: used_channel_id
                    .as_ref()
                    .and_then(|cid| state.channel_store.get(cid))
                    .map(|c| c.name.clone()),
                client: client.clone(),
                debug_request_body,
                errored: Arc::new(AtomicBool::new(false)),
                native_stream_error: parking_lot::Mutex::new(None),
            });

            // 旁路解析：每个 chunk 原样转发（yield 不变），同时喂给
            // SseDecoder 解析终止事件 usage 与输出文本增量
            let billing_for_map = billing.clone();
            let mut sse_decoder = crate::sse::SseDecoder::new();
            let passthrough_stream = byte_stream.map(move |chunk| {
                match &chunk {
                    Ok(bytes) => {
                        for ev in sse_decoder.feed(bytes.as_ref()) {
                            if let crate::sse::SseEvent::Data(json_str) = ev {
                                if let Ok(json) = serde_json::from_str::<Value>(&json_str) {
                                    if let Some(error) = responses_native_event_error(&json) {
                                        billing_for_map
                                            .native_stream_error
                                            .lock()
                                            .get_or_insert(error);
                                    }
                                    observe_responses_sse_event(&json, &billing_for_map);
                                }
                            }
                        }
                    }
                    Err(error) => {
                        let code = if error.http_status() == 504 {
                            "responses_upstream_timeout"
                        } else {
                            "responses_upstream_read_error"
                        };
                        billing_for_map
                            .native_stream_error
                            .lock()
                            .get_or_insert(code);
                    }
                }
                chunk
            });

            let keepalive_stream = crate::sse::KeepaliveStream::new(
                passthrough_stream,
                crate::bridge::SSE_KEEPALIVE_INTERVAL,
            );
            let guarded = GuardedStream {
                inner: Box::pin(keepalive_stream),
                _guard: ResponsesStreamGuard { billing },
                cancel: Some(cancel_signal),
                _inflight: Some(inflight_guard),
                // 用量租约随流存活：断连/结束才释放在途占额
                _usage_lease: usage_lease.take(),
            };
            // 响应体交给 axum：收尾归 ResponsesStreamGuard（随流 Drop 落日志），
            // 本守卫解除（幂等）。
            disconnect_log.disarm();

            let mut response = Response::new(axum::body::Body::from_stream(guarded));
            response.headers_mut().insert(
                axum::http::header::CONTENT_TYPE,
                axum::http::HeaderValue::from_static("text/event-stream"),
            );
            crate::sse::mark_unbuffered(response.headers_mut());
            crate::bridge::logical_accounts::hold_response(
                response,
                winner_receipt,
                "openai_responses_native_winner_body",
            )
        }
        // 降级路径（Responses → Chat）：非流式。计费口径与 chat 非流式一致：
        // usage 归一口径复用 UsageStats::billing_tokens（缓存分量进 prompt）。
        ResponsesAttempt::ConvertedJson(mut response) => {
            // auto-continue（非流式）：与 chat 非流式完全同一条判据与预算闸
            // （`max_tokens` 低于可见正文下限时不续写，见
            // `bridge::MIN_VISIBLE_OUTPUT_TOKENS`）。续写轮的成功/失败都保留
            // 已得内容（见 `continue_non_streaming`）。
            let budget_allows_visible = cont_req
                .as_ref()
                .map(|r| {
                    crate::bridge::output_budget_allows_visible_text(r.declared_output_budget())
                })
                .unwrap_or(false);
            if let (Some(max_rounds), Some(bridge), Some(req)) = (
                crate::continuation::plan().filter(|_| budget_allows_visible),
                cont_bridge.take(),
                cont_req.take(),
            ) {
                response = crate::continuation::continue_non_streaming(
                    bridge,
                    ChatFormat::from_arc(req),
                    &ctx,
                    response,
                    max_rounds,
                )
                .await;
            }
            let latency_ms = request_start.elapsed().as_millis() as u64;
            let json = responses_convert::chat_to_response(&response, &model, reasoning_collapse);

            state.usage_tracker.accumulate(
                response.usage.prompt_tokens,
                response.usage.completion_tokens,
                0,
                0,
                0,
                0.0,
            );

            let billing_model = used_upstream.as_deref().unwrap_or(&model);
            let (billing_prompt, billing_cached) = response.usage.billing_tokens();
            let cost = settle_usage(
                &state,
                &api_key,
                &model,
                billing_model,
                &billing_group,
                &quota.reservation,
                billing_prompt,
                response.usage.completion_tokens,
                billing_cached,
                None,
            );

            // 事后限流记账（TPM）
            let total_tokens = billing_prompt + response.usage.completion_tokens;
            rate_bundle.commit_tokens(total_tokens).await;

            let mut log = crate::log::RequestLog::new();
            log.special_route = special_route.clone();
            log.user_id = api_key.user_id.clone();
            log.key_id = Some(api_key.id.clone());
            log.channel_id = used_channel_id.clone();
            log.channel_name = used_channel_id
                .as_ref()
                .and_then(|cid| state.channel_store.get(cid))
                .map(|c| c.name.clone());
            // P2-3：Hub 兜底成功（channel_id=None）行也要自报 provider，不再留空
            log.provider = resolve_log_provider(
                used_channel_id
                    .as_deref()
                    .and_then(|cid| provider_of_channel_id(&state, cid)),
                last_attempt_provider.as_deref(),
            );
            // C5：候选渠道（含 Hub 兜底占位）在成功行同样可见
            log.candidate_channels = candidate_channels.clone();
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
            log.record_purge_evaluation(purge_log_applied);
            log.record_purge_detail(&purge_applied);
            crate::api::client_id::attach(&mut log, &client);
            if debug_request_body.is_some() {
                log.debug = crate::log::LogDebugSnapshot::new(
                    debug_request_body.clone(),
                    Some(json.to_string()),
                    None,
                );
            }
            log.first_response_ms = ctx.first_response_ms.lock().ok().and_then(|g| *g);
            state.log_store.record_request(log);
            // 终态日志已写：解除断线兜底（幂等）
            disconnect_log.disarm();

            crate::metrics::global().record_request(
                billing_model,
                used_channel_id.as_deref().unwrap_or("unknown"),
                "ok",
                latency_ms,
            );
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

            crate::bridge::logical_accounts::hold_response(
                Json(json).into_response(),
                winner_receipt,
                "openai_responses_native_winner_body",
            )
        }
        // 降级路径（Responses → Chat）：流式。把 Chat chunk 流翻成 Responses
        // SSE 事件，计费仍走 ResponsesStreamGuard（usage 从 chunk 的权威
        // UsageStats 取，缺失时回退 token 估算）。
        ResponsesAttempt::ConvertedStream(chat_stream) => {
            // auto-continue（流式）：与 chat 流式完全同一条判据与预算闸；在
            // ChatChunk 层透传全部续写轮，再交给 Responses SSE 转换。关着时
            // 不包装（零开销），下发字节与接线前逐字一致。
            let budget_allows_visible = cont_req
                .as_ref()
                .map(|r| {
                    crate::bridge::output_budget_allows_visible_text(r.declared_output_budget())
                })
                .unwrap_or(false);
            let chat_stream = match (
                crate::continuation::plan().filter(|_| budget_allows_visible),
                cont_bridge.take(),
                cont_req.take(),
            ) {
                (Some(max_rounds), Some(bridge), Some(req)) => crate::continuation::wrap_stream(
                    chat_stream,
                    bridge,
                    ChatFormat::from_arc(req),
                    ctx.clone(),
                    max_rounds,
                ),
                _ => chat_stream,
            };
            // 流式（Responses→Chat 降级）：请求已成功打到上游并在出流，
            // 请求计数就此锁定（handler 持有的 bundle 原件马上 Drop；
            // token 记账由流守卫补交）。
            rate_bundle.retain_counts();
            // 流中途出错标志：置位后终帧不再补 [DONE]（与 chat 流式约定一致）；
            // 同时供计费守卫把日志 status 记为 error。
            let errored = Arc::new(AtomicBool::new(false));
            let billing = Arc::new(ResponsesBillingState {
                state: state.clone(),
                api_key: api_key.clone(),
                model: used_upstream.clone().unwrap_or_else(|| model.clone()),
                origin_model: if used_upstream.as_deref() == Some(model.as_str()) {
                    None
                } else {
                    Some(model.clone())
                },
                group: billing_group.clone(),
                quota,
                billable_output: AtomicBool::new(false),
                input_text: responses_input_text(&body),
                usage: Arc::new(parking_lot::Mutex::new(None)),
                acc: Arc::new(parking_lot::Mutex::new(String::new())),
                rate_bundle: Some(rate_bundle.clone()),
                request_start,
                client_ip: client_ip.clone(),
                request_id: request_id.clone(),
                upstream_request_id: ctx.upstream_request_id.clone(),
                purge_applied: purge_log_applied,
                channel_id: used_channel_id.clone(),
                channel_name: used_channel_id
                    .as_ref()
                    .and_then(|cid| state.channel_store.get(cid))
                    .map(|c| c.name.clone()),
                client: client.clone(),
                debug_request_body,
                errored: errored.clone(),
                native_stream_error: parking_lot::Mutex::new(None),
            });

            let billing_for_map = billing.clone();
            let errored_for_map = errored.clone();
            let errored_for_terminal = errored.clone();
            // 零信号守卫（与 chat 的 EOF 守卫同款）：本流是否产出过任何有效
            // 信号（正文/推理/工具调用/finish/usage）。一个都没有 = 上游 200
            // 后静默收尾/错误帧被吞，不得发 [DONE] 当成功完成。
            let stream_output_seen = Arc::new(AtomicBool::new(false));
            let stream_output_seen_for_map = stream_output_seen.clone();
            let stream_output_seen_for_terminal = stream_output_seen.clone();
            let client_model = model.clone();
            let mut seq: u64 = 0;
            // 「回答完自动折叠过程」：本轮累积状态（只在开关生效时使用）。
            // text 单独累积（正文，不含 reasoning）；has_tool_calls 一旦置位不再清零；
            // completed 初始 true，任一错误帧置 false。
            let phase_text = Arc::new(parking_lot::Mutex::new(String::new()));
            let phase_text_for_map = phase_text.clone();
            let phase_has_tools = Arc::new(AtomicBool::new(false));
            let phase_has_tools_for_map = phase_has_tools.clone();
            let phase_completed = Arc::new(AtomicBool::new(true));
            let phase_completed_for_map = phase_completed.clone();
            let sse_stream = chat_stream.flat_map(move |item| {
                let mut out: Vec<Result<bytes::Bytes, BridgeError>> = Vec::new();
                match item {
                    Ok(chunk) => {
                        // 零信号守卫：与 chat 共用同一判据。
                        if super::chat_chunk_has_output(&chunk) {
                            stream_output_seen_for_map.store(true, Ordering::SeqCst);
                            billing_for_map
                                .billable_output
                                .store(true, Ordering::Release);
                        }
                        // 累积输出文本（content + reasoning + 工具名/参数）用于
                        // 上游未上报 usage 时的 completion token 估算
                        {
                            let mut buf = billing_for_map.acc.lock();
                            if let Some(text) = &chunk.delta.content {
                                crate::token_estimate::push_capped(&mut buf, text);
                            }
                            if let Some(reasoning) = &chunk.delta.reasoning {
                                crate::token_estimate::push_capped(&mut buf, reasoning);
                            }
                            if let Some(calls) = &chunk.delta.tool_calls {
                                for tc in calls {
                                    if let Some(name) = &tc.function_name {
                                        crate::token_estimate::push_capped(&mut buf, name);
                                    }
                                    if let Some(args) = &tc.arguments {
                                        crate::token_estimate::push_capped(&mut buf, args);
                                    }
                                }
                            }
                        }
                        // 上游权威 usage（流式终帧携带）
                        if let Some(usage) = chunk.usage {
                            // 缓存量必须一起存：`billing_tokens()` 已经归一了
                            // OpenAI（cached 是 prompt 子集）与 Anthropic
                            // （cache_creation+read 在 prompt 之外）两种形状。
                            // 曾经这里写 `let (prompt, _cached) = ...`，把缓存量
                            // 丢掉 → 流式按正价收（多扣）。
                            let (prompt, cached) = usage.billing_tokens();
                            *billing_for_map.usage.lock() =
                                Some((prompt, usage.completion_tokens, cached));
                        }
                        if reasoning_collapse {
                            if let Some(text) = &chunk.delta.content {
                                crate::token_estimate::push_capped(
                                    &mut phase_text_for_map.lock(),
                                    text,
                                );
                            }
                            if chunk.delta.tool_calls.is_some() {
                                phase_has_tools_for_map.store(true, Ordering::Relaxed);
                            }
                        }
                        // 只在终态 chunk 需要 phase 输入：中间帧不构造，避免每帧
                        // 都克隆一遍累计正文。
                        let phase_text = (reasoning_collapse && chunk.finish_reason.is_some())
                            .then(|| phase_text_for_map.lock().clone());
                        let phase_input =
                            phase_text
                                .as_deref()
                                .map(|text| responses_convert::StreamPhaseInput {
                                    text,
                                    has_tool_calls: phase_has_tools_for_map.load(Ordering::Relaxed),
                                    completed: phase_completed_for_map.load(Ordering::Relaxed),
                                });
                        for mut event in responses_convert::chat_chunk_to_response_events(
                            &chunk,
                            &mut seq,
                            phase_input,
                        ) {
                            // 终态 response 由 chunk.model（上游名）构造；对客户端
                            // 回显原始请求模型名，与透传路径的可见行为一致
                            if event.get("type").and_then(Value::as_str)
                                == Some("response.completed")
                            {
                                if let Some(obj) =
                                    event.get_mut("response").and_then(|r| r.as_object_mut())
                                {
                                    obj.insert(
                                        "model".to_string(),
                                        Value::String(client_model.clone()),
                                    );
                                }
                            }
                            out.push(Ok(bytes::Bytes::from(responses_convert::sse_frame(&event))));
                        }
                    }
                    Err(e) => {
                        errored_for_map.store(true, Ordering::SeqCst);
                        phase_completed_for_map.store(false, Ordering::Relaxed);
                        tracing::warn!("responses converted stream aborted: {e}");
                        // type/code 与非流式同口径（上游凭证失败不冒充客户端
                        // authentication_error，B6 的流式对称面）；P2-2：code 一并
                        // 下发 —— SDK 按 code 分支（upstream_auth_error 等）。
                        let (err_type, err_code) = crate::error_translate::sse_error_type_code(&e);
                        let event = serde_json::json!({
                            "type": "error",
                            "error": {
                                "message": crate::error_translate::sanitize_error_message(
                                    &e.to_string(),
                                ),
                                "type": err_type,
                                "code": err_code,
                            },
                        });
                        out.push(Ok(bytes::Bytes::from(responses_convert::sse_frame(&event))));
                    }
                }
                futures::stream::iter(out)
            });
            let terminal = futures::stream::once(async move {
                if errored_for_terminal.load(Ordering::SeqCst) {
                    // 已发 error 事件：不再补 [DONE]
                    Ok::<bytes::Bytes, BridgeError>(bytes::Bytes::new())
                } else if !stream_output_seen_for_terminal.load(Ordering::SeqCst) {
                    // P1-1 同款零信号守卫（chat 已修，Responses 降级流此处补齐）：
                    // 流 EOF 时从未产出正文/推理/工具调用/finish/usage =
                    // 上游 200 后静默收尾（或错误帧被吞）。不得发 [DONE] 把零
                    // 输出当成功完成；给客户端发标准 error 事件，并置 errored
                    // 让守卫单独记录流错误，而不改写已发送的 HTTP 状态。
                    errored_for_terminal.store(true, Ordering::SeqCst);
                    let e = BridgeError::UpstreamDecode(
                        "upstream closed the stream before producing any content or \
                         finish_reason"
                            .into(),
                    );
                    let (err_type, err_code) = crate::error_translate::sse_error_type_code(&e);
                    let event = serde_json::json!({
                        "type": "error",
                        "error": {
                            "message": crate::error_translate::sanitize_error_message(
                                &e.to_string(),
                            ),
                            "type": err_type,
                            "code": err_code,
                        },
                    });
                    Ok::<bytes::Bytes, BridgeError>(bytes::Bytes::from(
                        responses_convert::sse_frame(&event),
                    ))
                } else {
                    Ok::<bytes::Bytes, BridgeError>(bytes::Bytes::from_static(b"data: [DONE]\n\n"))
                }
            });
            let sse_stream = sse_stream.chain(terminal);

            let keepalive_stream =
                crate::sse::KeepaliveStream::new(sse_stream, crate::bridge::SSE_KEEPALIVE_INTERVAL);
            let guarded = GuardedStream {
                inner: Box::pin(keepalive_stream),
                _guard: ResponsesStreamGuard { billing },
                cancel: Some(cancel_signal),
                _inflight: Some(inflight_guard),
                // 用量租约随流存活：断连/结束才释放在途占额
                _usage_lease: usage_lease.take(),
            };
            // 响应体交给 axum：收尾归 ResponsesStreamGuard（随流 Drop 落日志），
            // 本守卫解除（幂等）。
            disconnect_log.disarm();

            let mut response = Response::new(axum::body::Body::from_stream(guarded));
            response.headers_mut().insert(
                axum::http::header::CONTENT_TYPE,
                axum::http::HeaderValue::from_static("text/event-stream"),
            );
            crate::sse::mark_unbuffered(response.headers_mut());
            crate::bridge::logical_accounts::hold_response(
                response,
                winner_receipt,
                "openai_responses_native_winner_body",
            )
        }
    }
}
/// 提取 Responses 请求体的 input 文本（token 估算兜底用）。
///
/// input 为字符串，或 item 数组（item 为裸字符串或对象；对象的
/// content / output / reason 槽位可为字符串或 typed parts 数组）；
/// 顶层 instructions 一并计入。参考 aisix 的 responses_input_to_chat
/// / responses_item_text。
pub(crate) fn responses_input_text(body: &Value) -> String {
    let mut parts: Vec<String> = Vec::new();
    if let Some(instructions) = body.get("instructions").and_then(|v| v.as_str()) {
        if !instructions.is_empty() {
            parts.push(instructions.to_string());
        }
    }
    match body.get("input") {
        Some(Value::String(s)) => {
            if !s.is_empty() {
                parts.push(s.clone());
            }
        }
        Some(Value::Array(items)) => {
            for item in items {
                // 裸字符串元素视为用户文本
                if let Some(s) = item.as_str() {
                    if !s.is_empty() {
                        parts.push(s.to_string());
                    }
                    continue;
                }
                // 对象元素：收集 content / output / reason 槽位的文本
                for key in ["content", "output", "reason"] {
                    if let Some(v) = item.get(key) {
                        let text = responses_value_text(v);
                        if !text.is_empty() {
                            parts.push(text);
                        }
                    }
                }
            }
        }
        _ => {}
    }
    parts.join("\n")
}
/// 提取 Responses 内容槽位的纯文本：裸字符串或 typed parts
/// 数组（取各 part 的 text 字段，忽略图片等非文本 part）。
pub(crate) fn responses_value_text(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Array(parts) => parts
            .iter()
            .filter_map(|p| p.get("text").and_then(|t| t.as_str()))
            .filter(|t| !t.is_empty())
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}
/// 提取 Responses 非流式响应的输出文本（token 估算兜底用）。
///
/// 遍历 output 数组：message item 的 content parts 的 text，以及
/// 工具调用 item 顶层的 name / arguments / input。参考 aisix 的
/// responses_output_text。
pub(crate) fn responses_output_text(resp: &Value) -> String {
    let Some(items) = resp.get("output").and_then(|v| v.as_array()) else {
        return String::new();
    };
    let mut parts: Vec<String> = Vec::new();
    for it in items {
        if let Some(content) = it.get("content").and_then(|c| c.as_array()) {
            for p in content {
                if let Some(t) = p.get("text").and_then(|t| t.as_str()) {
                    if !t.is_empty() {
                        parts.push(t.to_string());
                    }
                }
            }
        }
        // 工具调用 item 的输出在顶层 name / arguments / input 字段
        for key in ["name", "arguments", "input"] {
            if let Some(s) = it.get(key).and_then(|v| v.as_str()) {
                if !s.is_empty() {
                    parts.push(s.to_string());
                }
            }
        }
    }
    parts.join("\n")
}
// Classify the protocol outcome without logging upstream response text.
fn responses_native_event_error(json: &Value) -> Option<&'static str> {
    match json.get("type").and_then(Value::as_str) {
        Some("response.failed") => Some("responses_upstream_failed"),
        Some("error") => Some("responses_upstream_error_event"),
        _ => None,
    }
}

/// 从一个 Responses SSE 事件中旁路提取计费信息（不影响原样转发）。
///
/// - `response.completed` / `response.incomplete` / `response.failed`
///   终止事件：从 `.response.usage` 提取权威 usage（参考 aisix 的
///   parse_responses_terminal_usage，三者在 `max_output_tokens` 截断
///   / 失败场景下同样携带完整 usage）
/// - `response.output_text.delta`：累积输出文本增量（估算兜底用）
fn responses_event_is_billable(json: &Value) -> bool {
    match json.get("type").and_then(Value::as_str) {
        Some("response.completed" | "response.incomplete") => true,
        Some(
            "response.output_text.delta"
            | "response.reasoning_summary_text.delta"
            | "response.reasoning_text.delta"
            | "response.refusal.delta"
            | "response.function_call_arguments.delta",
        ) => json
            .get("delta")
            .and_then(Value::as_str)
            .is_some_and(|delta| !delta.is_empty()),
        Some("response.output_item.added" | "response.output_item.done") => json
            .pointer("/item/type")
            .and_then(Value::as_str)
            .is_some_and(|kind| {
                matches!(
                    kind,
                    "function_call"
                        | "custom_tool_call"
                        | "web_search_call"
                        | "file_search_call"
                        | "image_generation_call"
                        | "code_interpreter_call"
                )
            }),
        _ => false,
    }
}

pub(crate) fn observe_responses_sse_event(json: &Value, billing: &ResponsesBillingState) {
    if responses_event_is_billable(json) {
        billing.billable_output.store(true, Ordering::Release);
    }
    match json.get("type").and_then(|t| t.as_str()) {
        Some("response.completed" | "response.incomplete" | "response.failed") => {
            if let Some(usage) = json.get("response").and_then(|r| r.get("usage")) {
                let input_tokens = usage
                    .get("input_tokens")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0);
                let output_tokens = usage
                    .get("output_tokens")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0);
                // 同一份 `.response.usage` 里也有缓存量（OpenAI 形状
                // `input_tokens_details.cached_tokens`）；取不到就是 0。
                let cached_tokens = usage
                    .get("input_tokens_details")
                    .and_then(|d| d.get("cached_tokens"))
                    .or_else(|| usage.get("cached_tokens"))
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0);
                *billing.usage.lock() = Some((input_tokens, output_tokens, cached_tokens));
            }
        }
        Some(
            "response.output_text.delta"
            | "response.reasoning_summary_text.delta"
            | "response.reasoning_text.delta"
            | "response.refusal.delta"
            | "response.function_call_arguments.delta",
        ) => {
            if let Some(delta) = json.get("delta").and_then(|d| d.as_str()) {
                let mut buf = billing.acc.lock();
                crate::token_estimate::push_capped(&mut buf, delta);
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bytes::Bytes;
    use serde_json::json;
    use std::time::Duration;

    #[test]
    fn native_responses_stream_distinguishes_failure_and_incomplete() {
        for (kind, expected) in [
            ("response.failed", Some("responses_upstream_failed")),
            ("error", Some("responses_upstream_error_event")),
            ("response.incomplete", None),
            ("response.completed", None),
            ("response.in_progress", None),
        ] {
            assert_eq!(
                responses_native_event_error(&json!({"type": kind, "message":"private fixture"})),
                expected
            );
        }
    }

    #[test]
    fn responses_metadata_is_not_a_billable_stream_signal() {
        for kind in [
            "response.created",
            "response.in_progress",
            "response.failed",
            "error",
        ] {
            assert!(!responses_event_is_billable(&json!({"type": kind})));
        }
        assert!(!responses_event_is_billable(&json!({
            "type": "response.output_text.delta", "delta": ""
        })));
        for event in [
            json!({"type": "response.output_text.delta", "delta": "text"}),
            json!({"type": "response.reasoning_summary_text.delta", "delta": "reason"}),
            json!({"type": "response.output_item.added", "item": {"type": "function_call"}}),
            json!({"type": "response.completed"}),
        ] {
            assert!(responses_event_is_billable(&event));
        }
    }

    #[test]
    fn responses_http_ok_only_retries_known_failure_envelopes() {
        let failure = json!({"status":"failed","error":{"code":"server_error"}});
        assert!(matches!(
            retryable_responses_body(&failure),
            Some(BridgeError::UpstreamStatus { status: 502, .. })
        ));
        for body in [
            json!({"status":"completed","output":[]}),
            json!({"status":"incomplete","incomplete_details":{"reason":"max_output_tokens"}}),
            json!({"error":{"code":"invalid_request_error"}}),
        ] {
            assert!(retryable_responses_body(&body).is_none());
        }
    }

    #[tokio::test]
    async fn responses_credential_error_can_only_reach_recovery_before_output() {
        let retryable = || BridgeError::upstream_status(401, "expired fixture credential");
        let metadata = Bytes::from_static(b"data: {\"type\":\"response.created\"}\n\n");
        let output = Bytes::from_static(
            b"data: {\"type\":\"response.output_text.delta\",\"delta\":\"hello\"}\n\n",
        );
        let prior: ResponsesByteStream = Box::pin(futures::stream::iter(vec![
            Ok(metadata.clone()),
            Err(retryable()),
        ]));
        assert!(guard_responses_prelude(prior, Duration::from_secs(1))
            .await
            .err()
            .is_some_and(|error| is_key_auth_failure(&error)));
        let committed: ResponsesByteStream = Box::pin(futures::stream::iter(vec![
            Ok(metadata.clone()),
            Ok(output.clone()),
            Err(retryable()),
        ]));
        let mut stream = guard_responses_prelude(committed, Duration::from_secs(1))
            .await
            .unwrap();
        assert_eq!(stream.next().await.unwrap().unwrap(), metadata);
        assert_eq!(stream.next().await.unwrap().unwrap(), output);
        assert!(matches!(stream.next().await, Some(Err(_))));
        assert!(!is_key_auth_failure(&BridgeError::upstream_status(
            429,
            "quota exceeded"
        )));
    }

    fn mock_sse(chunks: Vec<&'static [u8]>) -> ResponsesByteStream {
        Box::pin(futures::stream::iter(
            chunks.into_iter().map(|b| Ok(Bytes::from_static(b))),
        ))
    }

    #[tokio::test]
    async fn responses_metadata_then_split_provider_failure_is_retryable() {
        let chunks: Vec<&'static [u8]> = vec![
            b"data: {\"type\":\"response.created\"}\n\n",
            b"data: {\"type\":\"response.failed\",\"response\":{\"error\":{",
            b"\"code\":\"server_error\"}}}\n\n",
        ];
        let result = guard_responses_prelude(mock_sse(chunks), Duration::from_secs(1)).await;
        assert!(matches!(
            result,
            Err(BridgeError::UpstreamStatus { status: 502, .. })
        ));
    }

    #[tokio::test]
    async fn responses_keeps_bytes_after_first_output_or_client_rejection() {
        let meta: &'static [u8] = b"data: {\"type\":\"response.created\"}\n\n";
        let delta: &'static [u8] = b"data: {\"type\":\"response.output_text.delta\"}\n\n";
        let late: &'static [u8] = b"data: {\"type\":\"error\",\"code\":\"server_error\"}\n\n";
        let invalid: &'static [u8] =
            b"data: {\"type\":\"error\",\"code\":\"invalid_request_error\"}\n\n";
        for chunks in [vec![meta, delta, late], vec![meta, invalid]] {
            let original = chunks.concat();
            let output = guard_responses_prelude(mock_sse(chunks), Duration::from_secs(1))
                .await
                .unwrap()
                .collect::<Vec<_>>()
                .await
                .into_iter()
                .flat_map(|chunk| chunk.unwrap().to_vec())
                .collect::<Vec<_>>();
            assert_eq!(original, output);
        }
    }

    #[tokio::test]
    async fn responses_without_usable_event_fails_before_committing() {
        let meta: &'static [u8] = b"data: {\"type\":\"response.created\"}\n\n";
        let prelude = mock_sse(vec![meta]);
        assert!(matches!(
            guard_responses_prelude(prelude, Duration::from_secs(1)).await,
            Err(BridgeError::StreamAborted)
        ));
        let stalled = Box::pin(mock_sse(vec![meta]).chain(futures::stream::pending()));
        assert!(matches!(
            guard_responses_prelude(stalled, Duration::from_millis(1)).await,
            Err(BridgeError::Timeout { .. })
        ));
    }

    #[tokio::test(start_paused = true)]
    async fn stalled_headers_and_prelude_yield_to_next_stream_without_leaking() {
        use crate::api::failover::FailoverBudget;
        let mut budget = FailoverBudget::with_limits(5, Duration::from_secs(10));
        let window = Duration::from_secs(3);
        let stalled_metadata: &'static [u8] =
            b"data: {\"type\":\"response.created\",\"response\":{\"id\":\"stalled\"}}\n\n";
        let healthy_metadata: &'static [u8] =
            b"data: {\"type\":\"response.created\",\"response\":{\"id\":\"healthy\"}}\n\n";
        let healthy_output: &'static [u8] =
            b"data: {\"type\":\"response.output_text.delta\",\"delta\":\"hello\"}\n\n";
        budget.record_attempt();
        let first = budget
            .run_candidate(Some(window), async {
                tokio::time::sleep(Duration::from_secs(2)).await; // headers
                let response = mock_sse(vec![stalled_metadata]).chain(futures::stream::pending());
                guard_responses_prelude(Box::pin(response), window).await
            })
            .await;
        assert!(matches!(first, Err(timeout) if !timeout.request_budget_exhausted));

        assert!(budget.can_attempt());
        budget.record_attempt();
        let accepted = budget
            .run_candidate(
                Some(window),
                guard_responses_prelude(mock_sse(vec![healthy_metadata, healthy_output]), window),
            )
            .await
            .unwrap()
            .unwrap();

        // Ownership of the committed stream is no longer tied to the failover
        // timer, even after the budget has elapsed.
        tokio::time::sleep(Duration::from_secs(10)).await;
        let chunks: Vec<_> = accepted.map(|chunk| chunk.unwrap()).collect().await;
        assert_eq!(
            chunks,
            vec![
                Bytes::from_static(healthy_metadata),
                Bytes::from_static(healthy_output),
            ]
        );
        assert_eq!(budget.attempts(), 2);
    }

    /// 续写闸（/v1/responses 降级转换链路）：预算够才允许续写，判据与
    /// chat.rs 逐字同一把刀（`bridge::output_budget_allows_visible_text`）。
    /// 这里的断言钉住「本入口用的是哪条闸」—— 换掉判据会让 `Some(32)`
    /// 从 false 变 true，测试立刻红。
    #[test]
    fn continuation_budget_gate_matches_chat() {
        // 声明预算低于可见正文下限：不续写（否则只拼出 markdown 残渣）
        assert!(!crate::bridge::output_budget_allows_visible_text(Some(32)));
        assert!(!crate::bridge::output_budget_allows_visible_text(Some(512)));
        // 未声明 / 足够：允许
        assert!(crate::bridge::output_budget_allows_visible_text(None));
        assert!(crate::bridge::output_budget_allows_visible_text(Some(2048)));
    }

    /// 入口的总轮数换算与 chat.rs 同源（设 1 = 续一轮 = 共 2 轮）。
    #[test]
    fn continuation_rounds_follow_shared_conversion() {
        assert_eq!(crate::continuation::total_rounds_of(1), 2);
        assert_eq!(crate::continuation::total_rounds_of(3), 4);
    }
}
