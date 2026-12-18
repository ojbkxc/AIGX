use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    Json,
};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};

use super::*;
use crate::api::common::extract_client_ip;
use serde_json::Value;

/// 音频三端点共用的 Hub 身份（音频只经 CfApiClient 转发，无渠道概念）。
///
/// 成功/失败日志的 `provider` 列都写它——此前音频行 provider 恒空，
/// 排障时无法区分「Hub 上游失败」与「网关内部失败」。
const AUDIO_HUB_PROVIDER: &str = "hub:cloudflare";

/// `CfError` → 真实 HTTP 状态 + 明确错误码（C4：不再一律 502 `api_error`）。
///
/// 口径与 `bridge::cf::map_cf_error` 同语义（错误语义不许在两条路径上漂移）：
/// - 上游认证失败：502 `upstream_auth_error`（错误在 Hub 侧，不是客户端 key 错）
/// - 429 限流 / 额度耗尽：429（原样透出，客户端可退避重试）
/// - 上游 4xx：原样透出该状态码；上游 5xx / 状态缺失：502
/// - 模型不存在：404；CF 兜底全败：503；网络不可达：502
fn audio_cf_error_response(e: &crate::proxy::CfError) -> (StatusCode, Json<Value>) {
    use crate::proxy::CfError;
    match e {
        CfError::AuthError(_) => openai_error_response(
            "upstream_auth_error",
            &e.to_string(),
            StatusCode::BAD_GATEWAY,
        ),
        // B3：403 是「上游无权限」，原样 403 + upstream_forbidden
        CfError::Forbidden(_) => {
            openai_error_response("upstream_forbidden", &e.to_string(), StatusCode::FORBIDDEN)
        }
        CfError::RateLimited { .. } => openai_error_response(
            "rate_limit_exceeded",
            &e.to_string(),
            StatusCode::TOO_MANY_REQUESTS,
        ),
        CfError::ServerError { status, .. } => {
            let mapped = if (400..500).contains(status) {
                StatusCode::from_u16(*status).unwrap_or(StatusCode::BAD_GATEWAY)
            } else {
                StatusCode::BAD_GATEWAY
            };
            openai_error_response("upstream_error", &e.to_string(), mapped)
        }
        CfError::ModelNotFound(_) => {
            openai_error_response("model_not_found", &e.to_string(), StatusCode::NOT_FOUND)
        }
        CfError::QuotaExceeded => openai_error_response(
            "quota_exceeded",
            &e.to_string(),
            StatusCode::TOO_MANY_REQUESTS,
        ),
        CfError::AllAccountsFailed(_) => openai_error_response(
            "no_upstream_account",
            &e.to_string(),
            StatusCode::SERVICE_UNAVAILABLE,
        ),
        CfError::NetworkError(_) => openai_error_response(
            "upstream_unreachable",
            &e.to_string(),
            StatusCode::BAD_GATEWAY,
        ),
    }
}

/// POST /v1/audio/transcriptions - 语音转文字
///
/// 注：Bridge 暂未定义音频方法，仍直接使用 CfApiClient
pub(crate) async fn handle_audio_transcriptions(
    State(state): State<AppState>,
    headers: HeaderMap,
    connect: Option<axum::extract::ConnectInfo<std::net::SocketAddr>>,
    body: axum::body::Body,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let request_start = std::time::Instant::now();
    let request_id = format!("req-{}", uuid::Uuid::new_v4());
    let client_ip = extract_client_ip(&headers).or_else(|| connect.map(|c| c.0.ip().to_string()));
    // 客户端识别（只读请求头；不改转发/计费行为）
    let client = crate::api::client_id::identify(&headers);

    let content_type = headers
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");

    let boundary = content_type
        .split("boundary=")
        .nth(1)
        .map(|s| s.to_string())
        .ok_or_else(|| {
            openai_error_response(
                "invalid_request",
                "Missing boundary in content-type",
                StatusCode::BAD_REQUEST,
            )
        })?;

    let bytes = match axum::body::to_bytes(body, current_body_limit_bytes(&state)).await {
        Ok(b) => b,
        Err(e) => {
            return Err(openai_error_response(
                "read_error",
                &format!("Failed to read body: {e}"),
                StatusCode::BAD_REQUEST,
            ))
        }
    };

    let (audio_data, model, filename) = parse_multipart_audio(&bytes, &boundary)?;

    // 完整鉴权（问题 1）
    let (api_key, _usage_lease) = verify_api_key_for_call(&state, &headers, &model)?;

    // 网络层闸门：管理员关闭网络层时拒绝转发
    let _nl_cfg = crate::api::admin::network::load_network_config(&state);
    if !_nl_cfg.enabled {
        return Err(openai_error_response(
            "network_layer_disabled",
            "网络层已停用：推理转发被管理员关闭。请稍后重试。",
            StatusCode::SERVICE_UNAVAILABLE,
        ));
    }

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
            return Err(openai_error_response(
                "rate_limit_exceeded",
                &format!("Rate limit exceeded. Retry after {} seconds.", retry_after),
                StatusCode::TOO_MANY_REQUESTS,
            ));
        }
    };

    // 校验用户分组模型权限并解析计费分组（问题 5）
    let billing_group = check_group_model_permission(&state, &api_key, &model)?;
    let upstream = state.model_mapper.resolve(&model);
    if super::family_access::protected(&upstream)
        && super::family_access::key_restricted(&state, &api_key)
    {
        return Err(openai_error_response(
            "model_not_allowed",
            "Model is not allowed",
            StatusCode::FORBIDDEN,
        ));
    }

    // B09：前置校验模型定价——未配置价格的模型拒绝请求，避免免费用量
    let sales_quote = quote_usage(&state, &api_key, &model, &billing_group)?;

    let mime_type = mime_guess::from_path(&filename)
        .first_or_octet_stream()
        .to_string();

    match state
        .api_client
        .run_resolved_audio(
            &upstream,
            audio_data.to_vec(),
            &mime_type,
            "/v1/audio/transcriptions",
        )
        .await
    {
        Ok(result) => {
            let latency_ms = request_start.elapsed().as_millis() as u64;
            // P2-1：200 成功体必须含 `text` 字符串（显式 error 信封转错误）。
            // 旧实现 `unwrap_or("")` 会把未知 200 体当「空转写」按次扣费。
            let Some(text) = result.get("text").and_then(|t| t.as_str()) else {
                let message = result
                    .get("error")
                    .map(|e| e.to_string())
                    .unwrap_or_else(|| format!("unrecognized body: {result}"));
                let mut log = crate::log::RequestLog::new();
                log.user_id = api_key.user_id.clone();
                log.key_id = Some(api_key.id.clone());
                log.model = model.clone();
                log.provider = Some(AUDIO_HUB_PROVIDER.to_string());
                log.latency_ms = latency_ms;
                log.status_code = 502;
                log.error_msg = Some(format!("Transcription error: {message}"));
                log.ip = client_ip.clone();
                log.request_id = Some(request_id.clone());
                crate::api::client_id::attach(&mut log, &client);
                state.log_store.record_request(log);
                rate_bundle.commit_tokens(0).await;
                crate::metrics::global().record_request(&model, "unknown", "error", latency_ms);
                return Err(openai_error_response(
                    "upstream_decode_error",
                    &format!("Transcription upstream returned an unrecognized 200 body: {message}"),
                    StatusCode::BAD_GATEWAY,
                ));
            };

            state.usage_tracker.accumulate(0, 0, 0, 0, 0, 0.0);

            // 计费扣减（按次计价，问题 2/5/6）
            let cost = charge_usage(&state, &api_key, &sales_quote, 0, 0, 0);

            // 事后限流记账（按次计价，记 0 token）
            rate_bundle.commit_tokens(0).await;

            // 记录请求日志（功能 1）— 音频转写按次计价，tokens 设为 0
            let mut log = crate::log::RequestLog::new();
            log.user_id = api_key.user_id.clone();
            log.key_id = Some(api_key.id.clone());
            log.model = model.clone();
            log.provider = Some(AUDIO_HUB_PROVIDER.to_string());
            log.cost = cost;
            log.latency_ms = latency_ms;
            log.status_code = 200;
            log.ip = client_ip.clone();
            log.request_id = Some(request_id);
            crate::api::client_id::attach(&mut log, &client);
            state.log_store.record_request(log);

            // Prometheus 指标
            crate::metrics::global().record_request(&model, "unknown", "ok", latency_ms);

            Ok(Json(serde_json::json!({ "text": text })))
        }
        Err(e) => {
            let latency_ms = request_start.elapsed().as_millis() as u64;
            // C4：真实状态码/错误码（不再一律 502 api_error）+ Hub 归因
            let (status, payload) = audio_cf_error_response(&e);
            let mut log = crate::log::RequestLog::new();
            log.user_id = api_key.user_id.clone();
            log.key_id = Some(api_key.id.clone());
            log.model = model.clone();
            log.provider = Some(AUDIO_HUB_PROVIDER.to_string());
            log.latency_ms = latency_ms;
            log.status_code = status.as_u16();
            log.error_msg = Some(format!("Transcription error: {e}"));
            log.ip = client_ip.clone();
            log.request_id = Some(request_id);
            crate::api::client_id::attach(&mut log, &client);
            state.log_store.record_request(log);
            rate_bundle.commit_tokens(0).await;
            crate::metrics::global().record_request(&model, "unknown", "error", latency_ms);
            // 渠道故障通知
            state
                .notify_service
                .notify_spawn(crate::notify::NotifyEvent::ChannelFailure {
                    channel_name: model.clone(),
                    error: format!("Transcription error: {e}"),
                });
            Err((status, payload))
        }
    }
}
/// POST /v1/audio/translations - 语音翻译
///
/// 注：Bridge 暂未定义音频方法，仍直接使用 CfApiClient
pub(crate) async fn handle_audio_translations(
    State(state): State<AppState>,
    headers: HeaderMap,
    connect: Option<axum::extract::ConnectInfo<std::net::SocketAddr>>,
    body: axum::body::Body,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let request_start = std::time::Instant::now();
    let request_id = format!("req-{}", uuid::Uuid::new_v4());
    let client_ip = extract_client_ip(&headers).or_else(|| connect.map(|c| c.0.ip().to_string()));
    // 客户端识别（只读请求头；不改转发/计费行为）
    let client = crate::api::client_id::identify(&headers);

    let content_type = headers
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");

    let boundary = content_type
        .split("boundary=")
        .nth(1)
        .map(|s| s.to_string())
        .ok_or_else(|| {
            openai_error_response(
                "invalid_request",
                "Missing boundary in content-type",
                StatusCode::BAD_REQUEST,
            )
        })?;

    let bytes = match axum::body::to_bytes(body, current_body_limit_bytes(&state)).await {
        Ok(b) => b,
        Err(e) => {
            return Err(openai_error_response(
                "read_error",
                &format!("Failed to read body: {e}"),
                StatusCode::BAD_REQUEST,
            ))
        }
    };

    let (audio_data, model, filename) = parse_multipart_audio(&bytes, &boundary)?;

    // 完整鉴权（问题 1）
    let (api_key, _usage_lease) = verify_api_key_for_call(&state, &headers, &model)?;

    // 网络层闸门：管理员关闭网络层时拒绝转发
    let _nl_cfg = crate::api::admin::network::load_network_config(&state);
    if !_nl_cfg.enabled {
        return Err(openai_error_response(
            "network_layer_disabled",
            "网络层已停用：推理转发被管理员关闭。请稍后重试。",
            StatusCode::SERVICE_UNAVAILABLE,
        ));
    }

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
            return Err(openai_error_response(
                "rate_limit_exceeded",
                &format!("Rate limit exceeded. Retry after {} seconds.", retry_after),
                StatusCode::TOO_MANY_REQUESTS,
            ));
        }
    };

    // 校验用户分组模型权限并解析计费分组（问题 5）
    let billing_group = check_group_model_permission(&state, &api_key, &model)?;
    let upstream = state.model_mapper.resolve(&model);
    if super::family_access::protected(&upstream)
        && super::family_access::key_restricted(&state, &api_key)
    {
        return Err(openai_error_response(
            "model_not_allowed",
            "Model is not allowed",
            StatusCode::FORBIDDEN,
        ));
    }

    // B09：前置校验模型定价——未配置价格的模型拒绝请求，避免免费用量
    let sales_quote = quote_usage(&state, &api_key, &model, &billing_group)?;

    let mime_type = mime_guess::from_path(&filename)
        .first_or_octet_stream()
        .to_string();

    match state
        .api_client
        .run_resolved_audio(
            &upstream,
            audio_data.to_vec(),
            &mime_type,
            "/v1/audio/translations",
        )
        .await
    {
        Ok(result) => {
            let latency_ms = request_start.elapsed().as_millis() as u64;
            // P2-1：同 transcriptions —— 未知 200 体不得当空翻译成功并扣费。
            let Some(text) = result.get("text").and_then(|t| t.as_str()) else {
                let message = result
                    .get("error")
                    .map(|e| e.to_string())
                    .unwrap_or_else(|| format!("unrecognized body: {result}"));
                let mut log = crate::log::RequestLog::new();
                log.user_id = api_key.user_id.clone();
                log.key_id = Some(api_key.id.clone());
                log.model = model.clone();
                log.provider = Some(AUDIO_HUB_PROVIDER.to_string());
                log.latency_ms = latency_ms;
                log.status_code = 502;
                log.error_msg = Some(format!("Translation error: {message}"));
                log.ip = client_ip.clone();
                log.request_id = Some(request_id.clone());
                crate::api::client_id::attach(&mut log, &client);
                state.log_store.record_request(log);
                rate_bundle.commit_tokens(0).await;
                crate::metrics::global().record_request(&model, "unknown", "error", latency_ms);
                return Err(openai_error_response(
                    "upstream_decode_error",
                    &format!("Translation upstream returned an unrecognized 200 body: {message}"),
                    StatusCode::BAD_GATEWAY,
                ));
            };

            state.usage_tracker.accumulate(0, 0, 0, 0, 0, 0.0);

            // 计费扣减（按次计价，问题 2/5/6）
            let cost = charge_usage(&state, &api_key, &sales_quote, 0, 0, 0);

            // 事后限流记账（按次计价，记 0 token）
            rate_bundle.commit_tokens(0).await;

            // 记录请求日志（功能 1）— 音频翻译按次计价，tokens 设为 0
            let mut log = crate::log::RequestLog::new();
            log.user_id = api_key.user_id.clone();
            log.key_id = Some(api_key.id.clone());
            log.model = model.clone();
            log.provider = Some(AUDIO_HUB_PROVIDER.to_string());
            log.cost = cost;
            log.latency_ms = latency_ms;
            log.status_code = 200;
            log.ip = client_ip.clone();
            log.request_id = Some(request_id);
            crate::api::client_id::attach(&mut log, &client);
            state.log_store.record_request(log);

            // Prometheus 指标
            crate::metrics::global().record_request(&model, "unknown", "ok", latency_ms);

            Ok(Json(serde_json::json!({ "text": text })))
        }
        Err(e) => {
            let latency_ms = request_start.elapsed().as_millis() as u64;
            // C4：真实状态码/错误码（不再一律 502 api_error）+ Hub 归因
            let (status, payload) = audio_cf_error_response(&e);
            let mut log = crate::log::RequestLog::new();
            log.user_id = api_key.user_id.clone();
            log.key_id = Some(api_key.id.clone());
            log.model = model.clone();
            log.provider = Some(AUDIO_HUB_PROVIDER.to_string());
            log.latency_ms = latency_ms;
            log.status_code = status.as_u16();
            log.error_msg = Some(format!("Translation error: {e}"));
            log.ip = client_ip.clone();
            log.request_id = Some(request_id);
            crate::api::client_id::attach(&mut log, &client);
            state.log_store.record_request(log);
            rate_bundle.commit_tokens(0).await;
            crate::metrics::global().record_request(&model, "unknown", "error", latency_ms);
            // 渠道故障通知
            state
                .notify_service
                .notify_spawn(crate::notify::NotifyEvent::ChannelFailure {
                    channel_name: model.clone(),
                    error: format!("Translation error: {e}"),
                });
            Err((status, payload))
        }
    }
}
/// POST /v1/audio/speech - 文本转语音
///
/// 注：Bridge 暂未定义音频方法，仍直接使用 CfApiClient
pub(crate) async fn handle_audio_speech(
    State(state): State<AppState>,
    headers: HeaderMap,
    connect: Option<axum::extract::ConnectInfo<std::net::SocketAddr>>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let request_start = std::time::Instant::now();
    let request_id = format!("req-{}", uuid::Uuid::new_v4());
    let client_ip = extract_client_ip(&headers).or_else(|| connect.map(|c| c.0.ip().to_string()));
    // 客户端识别（只读请求头；不改转发/计费行为）
    let client = crate::api::client_id::identify(&headers);

    let model = body.get("model").and_then(|m| m.as_str()).unwrap_or("tts");

    // 完整鉴权（问题 1）
    let (api_key, _usage_lease) = verify_api_key_for_call(&state, &headers, model)?;
    let model_owned = model.to_string();

    // 网络层闸门：管理员关闭网络层时拒绝转发
    let _nl_cfg = crate::api::admin::network::load_network_config(&state);
    if !_nl_cfg.enabled {
        return Err(openai_error_response(
            "network_layer_disabled",
            "网络层已停用：推理转发被管理员关闭。请稍后重试。",
            StatusCode::SERVICE_UNAVAILABLE,
        ));
    }

    // 限流检查（功能 3）：鉴权后、推理前
    let rate_bundle = match state
        .rate_limiter
        .check(
            &api_key.id,
            &model_owned,
            api_key.user_id.as_deref(),
            client_ip.as_deref(),
        )
        .await
    {
        Ok(b) => b,
        Err(e) => {
            let retry_after = e.retry_after_secs().unwrap_or(60);
            return Err(openai_error_response(
                "rate_limit_exceeded",
                &format!("Rate limit exceeded. Retry after {} seconds.", retry_after),
                StatusCode::TOO_MANY_REQUESTS,
            ));
        }
    };

    // 校验用户分组模型权限并解析计费分组（问题 5）
    let billing_group = check_group_model_permission(&state, &api_key, &model_owned)?;

    // B09：前置校验模型定价——未配置价格的模型拒绝请求，避免免费用量
    let sales_quote = quote_usage(&state, &api_key, &model_owned, &billing_group)?;

    let input = body.get("input").and_then(|i| i.as_str()).ok_or_else(|| {
        openai_error_response(
            "invalid_input",
            "Missing input field",
            StatusCode::BAD_REQUEST,
        )
    })?;

    let voice = body
        .get("voice")
        .and_then(|v| v.as_str())
        .unwrap_or("default");

    let cf_body = serde_json::json!({
        "model": model,
        "input": input,
        "voice": voice,
    });

    match state
        .api_client
        .run_audio_speech(&model_owned, cf_body)
        .await
    {
        Ok(audio) => {
            let latency_ms = request_start.elapsed().as_millis() as u64;

            state.usage_tracker.accumulate(0, 0, 0, 0, 0, 0.0);

            // 计费扣减（按次计价，问题 2/5/6）
            let cost = charge_usage(&state, &api_key, &sales_quote, 0, 0, 0);

            // 事后限流记账（按次计价，记 0 token）
            rate_bundle.commit_tokens(0).await;

            // 记录请求日志（功能 1）— 文本转语音按次计价，tokens 设为 0
            let mut log = crate::log::RequestLog::new();
            log.user_id = api_key.user_id.clone();
            log.key_id = Some(api_key.id.clone());
            log.model = model_owned.clone();
            log.provider = Some(AUDIO_HUB_PROVIDER.to_string());
            log.cost = cost;
            log.latency_ms = latency_ms;
            log.status_code = 200;
            log.ip = client_ip.clone();
            log.request_id = Some(request_id);
            crate::api::client_id::attach(&mut log, &client);
            state.log_store.record_request(log);

            // Prometheus 指标
            crate::metrics::global().record_request(&model_owned, "unknown", "ok", latency_ms);

            Ok(Json(serde_json::json!({
                "audio_base64": BASE64.encode(&audio.bytes),
                "content_type": audio.content_type
            })))
        }
        Err(e) => {
            let latency_ms = request_start.elapsed().as_millis() as u64;
            // C4：真实状态码/错误码（不再一律 502 api_error）+ Hub 归因
            let (status, payload) = audio_cf_error_response(&e);
            let mut log = crate::log::RequestLog::new();
            log.user_id = api_key.user_id.clone();
            log.key_id = Some(api_key.id.clone());
            log.model = model_owned.clone();
            log.provider = Some(AUDIO_HUB_PROVIDER.to_string());
            log.latency_ms = latency_ms;
            log.status_code = status.as_u16();
            log.error_msg = Some(format!("Text-to-speech error: {e}"));
            log.ip = client_ip.clone();
            log.request_id = Some(request_id);
            crate::api::client_id::attach(&mut log, &client);
            state.log_store.record_request(log);
            rate_bundle.commit_tokens(0).await;
            crate::metrics::global().record_request(&model_owned, "unknown", "error", latency_ms);
            // 渠道故障通知
            state
                .notify_service
                .notify_spawn(crate::notify::NotifyEvent::ChannelFailure {
                    channel_name: model_owned.clone(),
                    error: format!("Text-to-speech error: {e}"),
                });
            Err((status, payload))
        }
    }
}
/// 在字节切片中查找子序列的起始位置（从 `from` 开始）。
///
/// 用于 multipart 字节级解析（B04）：`str::find` 无法处理二进制 body，
/// 需要等价的字节序列搜索。
pub(crate) fn find_sub_slice(haystack: &[u8], needle: &[u8], from: usize) -> Option<usize> {
    if needle.is_empty() || haystack.len() < needle.len() {
        return None;
    }
    let last_start = haystack.len() - needle.len();
    let mut i = from;
    while i <= last_start {
        if &haystack[i..i + needle.len()] == needle {
            return Some(i);
        }
        i += 1;
    }
    None
}
/// 解析 multipart 表单中的音频文件。
///
/// B04 修复：multipart 必须按字节级解析——音频是任意二进制数据，
/// 旧实现用 `String::from_utf8_lossy` 解码整个 body，无效字节会被替换为
/// U+FFFD（6 EF BF BD）从而破坏音频内容；且音频流中恰好出现与 boundary
/// 相同的字节序列时还会截断数据。本实现按 boundary 字节序列分割 part，
/// 头部（Content-Disposition 等）按 UTF-8 解析，文件 body 保持原始字节。
pub(crate) fn parse_multipart_audio(
    bytes: &bytes::Bytes,
    boundary: &str,
) -> Result<(bytes::Bytes, String, String), (StatusCode, Json<Value>)> {
    let mut file_data: Option<(bytes::Bytes, String)> = None;
    let mut model = String::from("whisper");

    let boundary_tag = format!("--{boundary}");
    let delim = boundary_tag.as_bytes();

    // 收集所有 boundary 出现位置，相邻两个位置之间即一个 part 的字节区间
    let mut positions: Vec<usize> = Vec::new();
    let mut cursor = 0usize;
    while let Some(pos) = find_sub_slice(bytes, delim, cursor) {
        positions.push(pos);
        cursor = pos + delim.len();
    }

    for window in positions.windows(2) {
        let start = window[0] + delim.len();
        let end = window[1];
        if start >= end {
            continue;
        }
        let mut part = &bytes[start..end];
        // 去掉 boundary 之后紧跟的 CRLF（part 的开始）
        if let Some(p) = part.strip_prefix(b"\r\n") {
            part = p;
        }
        // part 结尾与下一 boundary 之间的 CRLF 属于分隔符语法，不属于 body
        if let Some(p) = part.strip_suffix(b"\r\n") {
            part = p;
        }
        // 终止 boundary（--boundary--）后剩余 "--"，跳过
        if part.is_empty() || part == b"--" {
            continue;
        }

        // 头部与 body 之间以空行（\r\n\r\n）分隔
        let Some(header_end) = find_sub_slice(part, b"\r\n\r\n", 0) else {
            continue;
        };
        let header_bytes = &part[..header_end];
        let body_bytes = &part[header_end + 4..];

        // 头部为文本字段（Content-Disposition 等），按 UTF-8 解析是安全的
        let headers = String::from_utf8_lossy(header_bytes);
        if headers.contains("name=\"model\"") {
            model = String::from_utf8_lossy(body_bytes).trim().to_string();
        } else if headers.contains("name=\"file\"") || headers.contains("name=\"audio\"") {
            let filename = headers
                .split(';')
                .find_map(|s| {
                    let s = s.trim();
                    s.strip_prefix("filename=\"")
                        .or_else(|| s.strip_prefix("filename="))
                        .map(|f| f.trim_matches('"').to_string())
                })
                .unwrap_or_else(|| "audio.wav".to_string());

            // body 保持原始字节，不经过任何文本解码
            let data = bytes::Bytes::copy_from_slice(body_bytes);
            file_data = Some((data, filename));
        }
    }

    file_data
        .ok_or_else(|| {
            openai_error_response(
                "invalid_request",
                "Missing audio file in request",
                StatusCode::BAD_REQUEST,
            )
        })
        .map(|(data, filename)| (data, model, filename))
}

#[cfg(test)]
mod tests {
    use super::audio_cf_error_response;
    use crate::proxy::CfError;

    fn status_and_code(
        resp: &(axum::http::StatusCode, axum::Json<serde_json::Value>),
    ) -> (u16, String) {
        let (status, axum::Json(body)) = resp;
        (
            status.as_u16(),
            body.get("error")
                .and_then(|e| e.get("code"))
                .and_then(|c| c.as_str())
                .unwrap_or_default()
                .to_string(),
        )
    }

    /// ★C4：音频错误不再一律 502 `api_error`——真实状态码与明确错误码。
    #[test]
    fn audio_cf_error_maps_real_status_and_code() {
        let cases: Vec<(CfError, u16, &str)> = vec![
            (CfError::AuthError("401".into()), 502, "upstream_auth_error"),
            (CfError::Forbidden("403".into()), 403, "upstream_forbidden"),
            (
                CfError::RateLimited {
                    retry_after: Some(3),
                },
                429,
                "rate_limit_exceeded",
            ),
            (CfError::ModelNotFound("m".into()), 404, "model_not_found"),
            (CfError::QuotaExceeded, 429, "quota_exceeded"),
            (
                CfError::AllAccountsFailed("x".into()),
                503,
                "no_upstream_account",
            ),
            (
                CfError::NetworkError("x".into()),
                502,
                "upstream_unreachable",
            ),
            (
                CfError::ServerError {
                    status: 400,
                    message: "bad".into(),
                },
                400,
                "upstream_error",
            ),
            (
                CfError::ServerError {
                    status: 500,
                    message: "boom".into(),
                },
                502,
                "upstream_error",
            ),
        ];
        for (err, want_status, want_code) in cases {
            let (status, code) = status_and_code(&audio_cf_error_response(&err));
            assert_eq!(
                (status, code.as_str()),
                (want_status, want_code),
                "CfError::{err:?} 的状态码/错误码映射错误"
            );
        }
    }
}
