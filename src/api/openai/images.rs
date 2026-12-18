use axum::{
    extract::{Multipart, Path, State},
    http::{HeaderMap, StatusCode},
    response::Response,
    Json,
};

use super::image_quote::{declared_image_sizes, studio_size_channel, studio_size_unavailable};
use super::resolve::{attempt_provider, provider_of_channel_id, resolve_log_provider};
use super::*;
use crate::api::common::extract_client_ip;
use crate::bridge::{BridgeContext, BridgeError, ImageEditFormPart, ResponsesPassthrough};
use crate::channel::{image_options::ImageSize, Channel};
use crate::purge::ImagePromptGovernance;
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use serde_json::Value;

/// 图片端点的提示词治理：与 chat 同口径的网关提示词 + 破甲预设（pinned / exact /
/// family / universal，通用兜底同样生效），实现单点在
/// [`crate::purge::govern_image_prompt`]（管理面预览共用同一处）。
///
/// 返回 `Some` 仅当确有改动；默认 passthrough 且未命中预设时返回 `None`，
/// 调用方保持请求体原样。
fn govern_image_prompt(
    gateway_prompt: &crate::prompt::GatewayPrompt,
    purge_cfg: &crate::purge::PurgeSettings,
    model: &str,
    provider: &str,
    prompt: &str,
) -> Option<ImagePromptGovernance> {
    crate::purge::govern_image_prompt(gateway_prompt, purge_cfg, model, provider, prompt)
}

/// log_body 快照：把治理后的 prompt 写进 generation 请求体副本，便于日志核对
/// 「实际发给上游的提示词」而不是只看到客户端原文。
fn debug_image_generation_body(
    body: &Value,
    gateway_prompt: &crate::prompt::GatewayPrompt,
    purge_cfg: &crate::purge::PurgeSettings,
    model: &str,
) -> String {
    let mut snapshot = body.clone();
    if let Some(prompt) = snapshot
        .get("prompt")
        .and_then(Value::as_str)
        .map(str::to_string)
    {
        if let Some(governed) = govern_image_prompt(gateway_prompt, purge_cfg, model, "", &prompt) {
            snapshot["prompt"] = Value::String(governed.prompt);
        }
    }
    snapshot.to_string()
}

/// log_body 快照（edits）：只改 prompt 文本字段，文件字段仍是摘要。
fn debug_image_edit_parts(
    parts: &[ImageEditFormPart],
    prompt: &str,
    gateway_prompt: &crate::prompt::GatewayPrompt,
    purge_cfg: &crate::purge::PurgeSettings,
    model: &str,
) -> String {
    let mut snapshot_parts = parts.to_vec();
    if let Some(governed) = govern_image_prompt(gateway_prompt, purge_cfg, model, "", prompt) {
        for part in snapshot_parts.iter_mut() {
            if let ImageEditFormPart::Text { name, value } = part {
                if name == "prompt" {
                    *value = governed.prompt.clone();
                }
            }
        }
    }
    debug_parts_summary(&snapshot_parts)
}

/// Image POSTs are billable side effects. Only failures that reject the
/// request before generation may be sent to a different channel.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum ImageFailureDisposition {
    TryNext,
    Rejected,
    Uncertain,
}

pub(crate) fn image_failure_disposition(
    error: &crate::bridge::BridgeError,
) -> ImageFailureDisposition {
    use crate::bridge::BridgeError;
    use ImageFailureDisposition::{Rejected, TryNext, Uncertain};

    match error {
        BridgeError::AccountBusy(_)
        | BridgeError::AuthError(_)
        | BridgeError::InvalidUpstreamCredentials(_)
        | BridgeError::ModelNotFound(_)
        | BridgeError::RateLimited
        | BridgeError::Unsupported(_) => TryNext,
        BridgeError::UpstreamStatus {
            status: 401 | 402 | 404 | 429,
            ..
        } => TryNext,
        BridgeError::UpstreamStatus {
            status: 400,
            message,
            parsed,
            ..
        } if crate::channel::text_has_balance_evidence(message, parsed.as_deref()) => TryNext,
        // A provider or intermediary can return an error after generation.
        // Do not inherit chat retries, including operator-configured statuses.
        BridgeError::UpstreamStatus { status, .. }
            if *status == 408 || !(400..500).contains(status) =>
        {
            Uncertain
        }
        BridgeError::Timeout { .. }
        | BridgeError::Transport(_)
        | BridgeError::ConnectBeforeSend(_)
        | BridgeError::StreamAborted
        | BridgeError::UpstreamDecode(_)
        | BridgeError::AllAccountsFailed(_) => Uncertain,
        // In particular, a generic 403 can be a content or entitlement denial.
        BridgeError::UpstreamStatus { .. }
        | BridgeError::Config(_)
        | BridgeError::InvalidUpstreamConfig(_) => Rejected,
    }
}

fn image_error_response(
    error: crate::bridge::BridgeError,
    request_id: &str,
) -> (StatusCode, Json<Value>) {
    if image_failure_disposition(&error) != ImageFailureDisposition::Uncertain {
        return bridge_error_response(error);
    }
    let status = StatusCode::from_u16(error.http_status()).unwrap_or(StatusCode::BAD_GATEWAY);
    (
        status,
        Json(serde_json::json!({
            "error": {
                "type": "upstream_error",
                "code": "image_result_uncertain",
                "message": "Image generation may have completed upstream. Check usage before submitting again.",
                "param": null
            },
            "request_id": request_id
        })),
    )
}

/// A 2xx status alone does not prove that an image was delivered. Check the
/// envelope without decoding large image assets or fetching returned URLs.
fn require_image_result(result: Value) -> Result<Value, crate::bridge::BridgeError> {
    let has_image = |item: &Value| {
        ["b64_json", "url"].iter().any(|key| {
            item.get(*key)
                .and_then(Value::as_str)
                .is_some_and(|value| !value.trim().is_empty())
        })
    };
    if result.get("error").is_some_and(|error| !error.is_null())
        || !result
            .get("data")
            .and_then(Value::as_array)
            .is_some_and(|items| !items.is_empty() && items.iter().all(has_image))
    {
        // The generation might already have run. Treat this as an ambiguous
        // response, never as permission to send another billable POST.
        return Err(crate::bridge::BridgeError::UpstreamDecode(
            "image provider returned an invalid result".into(),
        ));
    }
    Ok(result)
}

// Only the studio marker opts in; other image API payloads stay unchanged.
fn take_studio_image_size(body: &mut Value) -> Result<Option<ImageSize>, &'static str> {
    let Some(fields) = body.as_object_mut() else {
        return Ok(None);
    };
    let Some(size) = fields.remove("aigx_image_size") else {
        return Ok(None);
    };
    if fields
        .keys()
        .any(|name| !matches!(name.as_str(), "model" | "prompt" | "n"))
        || fields.get("n").and_then(Value::as_u64) != Some(1)
        || !fields
            .get("prompt")
            .and_then(Value::as_str)
            .is_some_and(|prompt| !prompt.trim().is_empty())
    {
        return Err("Studio image size requires exactly one image and no additional options");
    }
    serde_json::from_value(size)
        .map(Some)
        .map_err(|_| "Invalid studio image size")
}

fn same_studio_size_route(
    captured: &Channel,
    current: &Channel,
    model: &str,
    size: ImageSize,
) -> bool {
    captured.id == current.id
        && captured.is_enabled()
        && captured.base_url == current.base_url
        && captured.channel_type == current.channel_type
        && captured.models == current.models
        && captured.model_mapping == current.model_mapping
        && captured.backup_base_urls == current.backup_base_urls
        && captured.api_key == current.api_key
        && captured.api_keys.is_empty()
        && captured.quirks == current.quirks
        && declared_image_sizes(captured, model).contains(&size)
}

const ASTRA_MODEL: &str = "gpt-6.3-astra";

fn astra_image_payload(body: &Value, actor_id: &str) -> Result<Value, &'static str> {
    use sha2::{Digest, Sha256};

    let fields = body.as_object().ok_or("Expected an image request object")?;
    if fields
        .keys()
        .any(|key| !matches!(key.as_str(), "model" | "prompt" | "n" | "response_format"))
        || fields.get("n").is_some_and(|n| n.as_u64() != Some(1))
        || fields
            .get("response_format")
            .is_some_and(|format| format.as_str() != Some("b64_json"))
    {
        return Err("Astra image generation supports one image with default options and b64_json");
    }
    let prompt = fields
        .get("prompt")
        .and_then(Value::as_str)
        .filter(|prompt| !prompt.trim().is_empty())
        .ok_or("An image prompt is required")?;
    if prompt.chars().count() > 32_000 {
        return Err("The image prompt must be at most 32000 characters");
    }
    // https://developers.openai.com/api/docs/guides/tools-image-generation
    Ok(serde_json::json!({
        "model": ASTRA_MODEL,
        "input": prompt,
        "tools": [{"type": "image_generation", "model": "gpt-image-2.5-flare"}],
        "tool_choice": {"type": "image_generation"},
        "max_tool_calls": 1,
        "store": false,
        "safety_identifier": format!("{:x}", Sha256::digest(actor_id.as_bytes())),
    }))
}

fn astra_image_result(response: ResponsesPassthrough) -> Result<Value, BridgeError> {
    let missing = || BridgeError::UpstreamDecode("Astra did not return a completed image".into());
    let ResponsesPassthrough::Json(mut response) = response else {
        return Err(missing());
    };
    if response["status"] != "completed" || !response["error"].is_null() {
        return Err(missing());
    }
    let outputs = response["output"].as_array_mut().ok_or_else(missing)?;
    let mut images = outputs
        .iter_mut()
        .filter(|item| item["type"] == "image_generation_call");
    let image = images.next().ok_or_else(missing)?;
    if images.next().is_some() || image["status"] != "completed" {
        return Err(missing());
    }
    let image = image["result"].take();
    if !image.as_str().is_some_and(|data| !data.trim().is_empty()) {
        return Err(missing());
    }
    Ok(serde_json::json!({
        "created": response["created_at"].as_u64().unwrap_or_default(),
        "data": [{"b64_json": image}],
    }))
}

/// POST /v1/images/generations - 图片生成
///
/// 通过 Bridge 调用原生 Images；Astra 生图专用名走原生 Responses。
pub(crate) async fn handle_images_generations(
    State(state): State<AppState>,
    headers: HeaderMap,
    connect: Option<axum::extract::ConnectInfo<std::net::SocketAddr>>,
    Json(mut body): Json<Value>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let studio_size = take_studio_image_size(&mut body).map_err(|message| {
        openai_error_response("invalid_image_size", message, StatusCode::BAD_REQUEST)
    })?;
    let request_start = std::time::Instant::now();
    let request_id = format!("req-{}", uuid::Uuid::new_v4());
    let client_ip = extract_client_ip(&headers).or_else(|| connect.map(|c| c.0.ip().to_string()));
    // 客户端识别（只读请求头；不改转发/计费行为）
    let client = crate::api::client_id::identify(&headers);

    let model = body.get("model").and_then(|m| m.as_str()).ok_or_else(|| {
        openai_error_response(
            "invalid_model",
            "Missing model field",
            StatusCode::BAD_REQUEST,
        )
    })?;
    ensure_model_len(model)?;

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

    // 破甲/提示词治理：图片请求只有一条 prompt 文本（没有 system 角色），
    // 与 chat 同口径取网关提示词与破甲控制台快照，在每次尝试前把覆盖文本
    // 合并进 prompt（见 `govern_image_prompt`）。
    let gateway_prompt = state.gateway_prompt.snapshot();
    let purge_cfg = state
        .purge
        .snapshot_for_group(state.user_group_store.purge_enabled(&billing_group));
    let mut purge_applied_any = false;
    let mut purge_hit_recorded = false;
    // 最近一次命中的预设明细（供请求日志 `record_purge_detail` 记录 id/档位）
    let mut purge_detail = crate::purge::Applied::default();

    // log_body 开关：客户端请求体快照（一次序列化，失败/成功路径共用；
    // 快照里是治理后的 prompt，便于与上游实际收到的提示词对照）
    let debug_request_body = if crate::config::log_body_enabled() {
        Some(debug_image_generation_body(
            &body,
            &gateway_prompt,
            &purge_cfg,
            &model_owned,
        ))
    } else {
        None
    };

    // B09：前置校验模型定价——未配置价格的模型拒绝请求，避免免费用量
    let sales_quote = quote_usage(&state, &api_key, &model_owned, &billing_group)?;
    let astra_actor_id = if model_owned.eq_ignore_ascii_case(ASTRA_IMAGE_MODEL) {
        if !sales_quote.has_positive_fixed_image_price() {
            return Err(openai_error_response(
                "astra_image_price_required",
                "Configure a positive per-image price for the Astra image model before use.",
                StatusCode::BAD_REQUEST,
            ));
        }
        if studio_size.is_some() {
            return Err(studio_size_unavailable());
        }
        let actor_id = api_key.user_id.as_deref().unwrap_or(&api_key.id);
        // 先用原始 body 做一次结构校验（失败即 400，不进入候选链）；
        // 治理后的最终 payload 在循环内按 attempt_body 重建。
        astra_image_payload(&body, actor_id).map_err(|message| {
            openai_error_response("invalid_image_options", message, StatusCode::BAD_REQUEST)
        })?;
        Some(actor_id.to_string())
    } else {
        None
    };
    let astra_mode = astra_actor_id.is_some();

    // B06：获取候选渠道列表（priority/weight 排序），失败时逐个 failover
    // #40 §1：generations 是文生图、请求无输入图 → 空需求（双短路放行；
    // 「images 位 = 图片输入」，置 true 只会误伤无 vision 标签的生图渠道）
    let provider_filter = api_key.provider_filter();
    if let Some(size) = studio_size {
        let configured = studio_size_channel(&state, &model_owned, provider_filter.is_some())
            .ok_or_else(studio_size_unavailable)?;
        if !declared_image_sizes(&configured, &model_owned).contains(&size) {
            return Err(studio_size_unavailable());
        }
    }
    // 别名选路键（上游真名）：失败归因/过滤解释与 resolve 同口径
    let routing_model = routing_model_for(&state.model_mapper, &model_owned);
    let mut candidates = resolve_bridges_needs(
        &state,
        &model_owned,
        provider_filter.as_deref(),
        None,
        image_generations(),
    );
    let restrict_gpt = crate::api::openai::family_access::key_restricted(&state, &api_key);
    crate::api::openai::family_access::filter_candidates(
        restrict_gpt,
        &state,
        &model_owned,
        &mut candidates,
    )?;
    if let Some(size) = studio_size {
        let current = studio_size_channel(&state, &model_owned, provider_filter.is_some())
            .ok_or_else(studio_size_unavailable)?;
        let [(bridge, channel_id, Some(captured), hit_target)] = candidates.as_slice() else {
            return Err(studio_size_unavailable());
        };
        if bridge.name() != "openai_compatible"
            || channel_id.as_deref() != Some(current.id.as_str())
            || hit_target.as_deref() != Some(model_owned.as_str())
            || !same_studio_size_route(captured, &current, &model_owned, size)
            || resolve_upstream_model_for(
                &model_owned,
                Some(captured),
                &state.model_mapper,
                hit_target.as_deref(),
            ) != model_owned
        {
            return Err(studio_size_unavailable());
        }
        body["size"] = serde_json::json!(size);
    }
    if candidates.is_empty() {
        // C2：no_bridge 早退也写请求日志（此前这条 503 完全无日志行）。
        let log = no_bridge_log(
            &state,
            &api_key,
            &model_owned,
            &routing_model,
            provider_filter.as_deref(),
            &request_id,
            client_ip.as_deref(),
            &client,
            request_start,
            None,
        );
        state.log_store.record_request(log);
        return Err(no_bridge_error());
    }

    let ctx = BridgeContext::new(request_id.clone(), model_owned.clone()).with_client_headers(
        headers
            .iter()
            .filter_map(|(name, value)| value.to_str().ok().map(|v| (name.as_str(), v))),
    );

    // For billable image POSTs, fail over only on a definite rejection.
    let mut result_opt = None;
    let mut used_channel_id: Option<String> = None;
    let mut used_upstream: Option<String> = None;
    let mut last_error: Option<crate::bridge::BridgeError> = None;
    // C5：候选投影（Hub 占位）；C1/C6：失败尝试跟踪（不依赖 route_replay）
    let candidate_channels = candidate_channel_ids(&candidates);
    let mut failure_trace = AttemptTrace::new();
    // P2-3：最后一次实际尝试的 provider（Hub 成功行自报 hub:cloudflare用）
    let mut last_attempt_provider: Option<String> = None;
    for (bridge, cid, ch_ref, hit_target) in candidates {
        let resolved_upstream = resolve_upstream_model_for(
            &model_owned,
            ch_ref.as_ref(),
            &state.model_mapper,
            hit_target.as_deref(),
        );
        if restrict_gpt && crate::api::openai::family_access::protected(&resolved_upstream) {
            continue;
        }
        let route_exclusion = || {
            ch_ref.as_ref().and_then(|ch| {
                super::resolve::formal_route_exclusion(
                    &state,
                    ch,
                    &model_owned,
                    hit_target.as_deref(),
                    false,
                )
            })
        };
        if let Some(reason) = route_exclusion() {
            tracing::debug!(channel_id = ?cid, reason, "Skipping stale model route");
            continue;
        }
        // 标记渠道已使用（问题 4）
        if cid
            .as_deref()
            .is_some_and(|id| !state.channel_store.try_dispatch_aimd(id))
        {
            last_error.get_or_insert(crate::bridge::BridgeError::RateLimited);
            continue;
        }
        if let Some(c) = &cid {
            state.channel_store.mark_used(c);
        }
        last_attempt_provider = Some(attempt_provider(&state, ch_ref.as_ref(), bridge.as_ref()));
        // 渠道级模型映射最优先；否则用选路命中的 target 作上游真名（§1 多 target）。
        let upstream = if astra_mode {
            let direct = ch_ref.as_ref().is_some_and(|channel| {
                channel.channel_type == crate::channel::ChannelType::OpenaiCompatible
                    && matches!(
                        channel.base_url.trim().trim_end_matches('/'),
                        "https://api.openai.com" | "https://api.openai.com/v1"
                    )
                    && channel.backup_base_urls.is_empty()
                    && channel.resolve_channel_mapping(&model_owned).is_none()
                    && !channel.quirks.has_extra_body()
                    && channel
                        .models
                        .iter()
                        .any(|model| model.eq_ignore_ascii_case(ASTRA_IMAGE_MODEL))
            });
            if !direct {
                last_error.get_or_insert_with(|| {
                    BridgeError::Unsupported(
                        "Astra images need an official OpenAI channel declaring gpt-6.3-astra-image without a model mapping or body overrides"
                            .into(),
                    )
                });
                continue;
            }
            ASTRA_MODEL.to_string()
        } else if studio_size.is_some() {
            // The exact outbound name was proven against the captured candidate.
            model_owned.clone()
        } else {
            resolved_upstream
        };
        // 计价绑定请求别名（§4）：入口已按 alias 定价，target 自身未定价不再
        // 跳过渠道（多 target / 别名价格是销售侧唯一计费键）；仅保留改名诊断。
        if upstream != model_owned {
            tracing::debug!(
                "images mapping: {model_owned} -> {upstream} (billed by alias), channel {cid:?}"
            );
        }
        // 按上游模型名改写请求 body（bridges 从 body["model"] 构造上游请求）
        let mut attempt_body = body.clone();
        attempt_body["model"] = Value::String(upstream.clone());
        // 图片端点的破甲/提示词治理：按本次尝试的 provider 解析覆盖层，
        // 把网关提示词与破甲预设合并进单条 prompt（默认 passthrough 时零改动）。
        if let Some(prompt) = body.get("prompt").and_then(Value::as_str) {
            let provider = sanitize_provider_id(&state, ch_ref.as_ref());
            if let Some(governed) =
                govern_image_prompt(&gateway_prompt, &purge_cfg, &model_owned, &provider, prompt)
            {
                attempt_body["prompt"] = Value::String(governed.prompt);
                purge_applied_any |= governed.purge_applied;
                if governed.purge_applied {
                    purge_detail = governed.purge;
                    if !purge_hit_recorded {
                        crate::purge::record_auto_preset_hit();
                        purge_hit_recorded = true;
                    }
                }
            }
        }
        // Astra 生图走原生 Responses 的 image_generation 工具：input 取自
        // 治理后的 prompt（与普通 Images 请求同一份）。
        let astra_payload = if let Some(actor_id) = astra_actor_id.as_deref() {
            match astra_image_payload(&attempt_body, actor_id) {
                Ok(payload) => Some(payload),
                Err(message) => {
                    last_error.get_or_insert_with(|| BridgeError::Unsupported(message.into()));
                    continue;
                }
            }
        } else {
            None
        };
        let health_start = std::time::Instant::now();
        let attempt_started_at = chrono::Utc::now().timestamp();
        // E1：主入口 DNS/连接失败时按序改试 backup_base_urls（其余错误原样）
        let (attempt_result, used_bridge) = super::resolve::call_with_backup_entries_guarded(
            &state,
            ch_ref.as_ref(),
            bridge,
            Some(&route_exclusion),
            |b| {
                let attempt_body = &attempt_body;
                let ctx = &ctx;
                let astra_payload = astra_payload.as_ref();
                async move {
                    if let Some(payload) = astra_payload {
                        return astra_image_result(
                            b.responses_passthrough(payload, false, ctx).await?,
                        );
                    }
                    b.generate_image(attempt_body, ctx).await
                }
            },
        )
        .await;
        match attempt_result.and_then(require_image_result) {
            Ok(result) => {
                result_opt = Some(result);
                if let Some(id) = &cid {
                    state.channel_store.record_channel_success(
                        id,
                        Some(&upstream),
                        health_start.elapsed().as_millis() as u64,
                        None,
                    );
                }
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
                // P1-3（失败隔离审计）：副端点此前只 mark_cooldown、不记账——
                // 同一渠道在 chat 上会熔断、在这里却永远健康。统一按 chat
                // 口径记渠道失败 + 建立确定性失败隔离（404/余额类）。
                if let Some(c) = cid.as_deref() {
                    let failure_type = crate::channel::ChannelStore::classify_bridge_error(&e);
                    state.channel_store.record_channel_failure(
                        c,
                        Some(&upstream),
                        failure_type,
                        &e.to_string(),
                        None,
                    );
                    // §1 多 target：404 负缓存隔离键 = 本候选命中的 target
                    //（与选路侧 `is_model_isolated` 同键）；无命中回退链式键。
                    let isolation_model = hit_target
                        .clone()
                        .unwrap_or_else(|| routing_model_for(&state.model_mapper, &model_owned));
                    if let Some(event) =
                        state
                            .channel_store
                            .note_deterministic_isolation(c, &isolation_model, &e)
                    {
                        super::resolve::notify_isolation_event(&state, c, &event);
                    }
                }
                match image_failure_disposition(&e) {
                    ImageFailureDisposition::Uncertain => {
                        // Keep the actual ambiguous attempt, not an older rejection.
                        used_channel_id = cid;
                        used_upstream = Some(upstream);
                        last_error = Some(e);
                        break;
                    }
                    ImageFailureDisposition::Rejected => {
                        prefer_non_hub_error(&mut last_error, cid.is_none(), e);
                        used_channel_id = cid;
                        break;
                    }
                    ImageFailureDisposition::TryNext => {}
                }
                // P2-10/P0-2/P0-1：候选不适用（桥不支持该端点）不冷却；
                // 404 只记负缓存不冷却渠道；余额类长隔离已由
                // note_deterministic_isolation 设置。
                let cooldown_type = crate::channel::ChannelStore::classify_bridge_error(&e);
                if let Some(cid) = cid.as_deref().filter(|_| {
                    !e.is_applicability_error()
                        && !matches!(
                            cooldown_type,
                            crate::channel::circuit_breaker::FailureType::ModelNotFound
                                | crate::channel::circuit_breaker::FailureType::PaymentRequired
                        )
                }) {
                    state.channel_store.mark_cooldown(cid, e.to_string(), 60);
                }
                tracing::warn!("images failover: channel {cid:?} failed: {e}, trying next channel");
                prefer_non_hub_error(&mut last_error, cid.is_none(), e);
            }
        }
    }
    let result = match result_opt {
        Some(r) => r,
        None => {
            let e = last_error.unwrap_or_else(|| {
                crate::bridge::BridgeError::AllAccountsFailed(
                    "all channels failed for images request".into(),
                )
            });
            let latency_ms = request_start.elapsed().as_millis() as u64;
            let status_code =
                StatusCode::from_u16(e.http_status()).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
            let mut log = crate::log::RequestLog::new();
            log.record_purge_evaluation(purge_cfg.enabled && purge_applied_any);
            log.record_purge_detail(&purge_detail);
            log.user_id = api_key.user_id.clone();
            log.key_id = Some(api_key.id.clone());
            log.model = used_upstream.clone().unwrap_or_else(|| model_owned.clone());
            log.origin_model = if used_upstream.as_deref() == Some(model_owned.as_str()) {
                None
            } else {
                Some(model_owned.clone())
            };
            log.latency_ms = latency_ms;
            log.status_code = status_code.as_u16();
            log.error_msg = Some(e.to_string());
            log.candidate_channels = candidate_channels.clone();
            // C1/C6/D2：失败终态归因 + 有界 attempt_details + 失败过滤原因
            // （不依赖 route_replay）。
            apply_failure_trace(
                &state,
                &mut log,
                used_channel_id.as_deref(),
                &failure_trace,
                &model_owned,
                &routing_model,
                provider_filter.as_deref(),
            );
            log.ip = client_ip.clone();
            log.request_id = Some(request_id.clone());
            log.upstream_request_id = ctx.upstream_request_id();
            crate::api::client_id::attach(&mut log, &client);
            // log_body：失败路径快照——上游原始错误信息进 response_body
            if debug_request_body.is_some() {
                log.debug = crate::log::LogDebugSnapshot::new(
                    debug_request_body.clone(),
                    Some(e.to_string()),
                    None,
                );
            }
            state.log_store.record_request(log);
            rate_bundle.commit_tokens(0).await;
            crate::metrics::global().record_request(
                &model_owned,
                used_channel_id.as_deref().unwrap_or("unknown"),
                "error",
                latency_ms,
            );
            // 渠道故障通知（仅 5xx，避免 4xx 刷屏）
            if status_code.as_u16() >= 500 {
                state
                    .notify_service
                    .notify_spawn(crate::notify::NotifyEvent::ChannelFailure {
                        channel_name: model_owned.clone(),
                        error: e.to_string(),
                    });
            }
            return Err(image_error_response(e, &request_id));
        }
    };
    // #36：b64_json 资产落盘（开关默认关，关闭时 no-op、响应不变）
    let mut result = result;
    persist_generated_assets(&state, &mut result).await;
    {
        let latency_ms = request_start.elapsed().as_millis() as u64;
        state.usage_tracker.accumulate(0, 0, 0, 0, 0, 0.0);

        // 计费使用冻结的对外报价；日志保留映射后的上游模型名。
        let billing_model = used_upstream.as_deref().unwrap_or(&model_owned);
        let cost = charge_usage(&state, &api_key, &sales_quote, 0, 0, 0);

        // 事后限流记账（按次计价，记 1 个请求 token 占位以维持 RPM 一致性）
        rate_bundle.commit_tokens(0).await;

        // 记录请求日志（功能 1）— 图片生成按次计价，tokens 设为 0
        let mut log = crate::log::RequestLog::new();
        log.record_purge_evaluation(purge_cfg.enabled && purge_applied_any);
        log.record_purge_detail(&purge_detail);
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
        log.origin_model = if used_upstream.as_deref() == Some(model_owned.as_str()) {
            None
        } else {
            Some(model_owned.clone())
        };
        log.record_channel_cost(
            compute_channel_cost(&state, used_channel_id.as_deref(), billing_model, 0, 0),
            cost,
        );
        log.input_tokens = 0;
        log.output_tokens = 0;
        log.cost = cost;
        log.latency_ms = latency_ms;
        log.status_code = 200;
        log.ip = client_ip.clone();
        log.request_id = Some(request_id);
        log.upstream_request_id = ctx.upstream_request_id();
        crate::api::client_id::attach(&mut log, &client);
        // log_body：快照 = 请求体 + 响应 JSON（b64 图片体积大，靠 4KB 截断保护）
        if let Some(rb) = debug_request_body.as_deref() {
            log.debug = crate::log::LogDebugSnapshot::new(
                Some(rb.to_string()),
                Some(result.to_string()),
                None,
            );
        }
        state.log_store.record_request(log);

        // Prometheus 指标（图片按次计价，tokens 记 0）
        crate::metrics::global().record_request(
            billing_model,
            used_channel_id.as_deref().unwrap_or("unknown"),
            "ok",
            latency_ms,
        );

        Ok(Json(result))
    }
}

/// 单张生成资产的大小上限（落盘与下载共用）。生成图片通常 ≤10MiB，
/// 32MiB 留出余量；超出即拒绝（落盘侧跳过该张、下载侧返回 413）。
const MAX_ASSET_BYTES: u64 = 32 * 1024 * 1024;

/// multipart 单请求字段数上限（防海量 0 字节字段刷内存/循环）。
const MAX_MULTIPART_FIELDS: usize = 128;

/// POST /v1/images/edits - 图片编辑（参考图 + prompt + 可选 mask）
///
/// OpenAI 兼容 multipart 接口。鉴权/网络层闸门/限流/分组/计费/日志与
/// generations 完全同一套；上游转发走 Bridge::edit_image（协议转换在
/// Bridge，与 generate_image 的 JSON 透传形态对齐，渠道级模型映射同样生效）。
///
/// 有界（#36）：multipart 按 chunk 边读边限（照 backup_crypto 的循环
/// 写法），不先全量读进内存再判大小；总量上限 = `max_request_body_mb`
/// 与全局 DefaultBodyLimit 双兜底。
pub(crate) async fn handle_images_edits(
    State(state): State<AppState>,
    headers: HeaderMap,
    connect: Option<axum::extract::ConnectInfo<std::net::SocketAddr>>,
    mut multipart: Multipart,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let request_start = std::time::Instant::now();
    let request_id = format!("req-{}", uuid::Uuid::new_v4());
    let client_ip = extract_client_ip(&headers).or_else(|| connect.map(|c| c.0.ip().to_string()));
    // 客户端识别（只读请求头；不改转发/计费行为）
    let client = crate::api::client_id::identify(&headers);
    let body_limit = current_body_limit_bytes(&state) as u64;

    // 边读边限收集表单项：文本字段与文件字段统一走 chunk 循环
    let mut parts: Vec<ImageEditFormPart> = Vec::new();
    while let Some(mut field) = multipart.next_field().await.map_err(|e| {
        openai_error_response(
            "invalid_request",
            &format!("Failed to read multipart form: {e}"),
            StatusCode::BAD_REQUEST,
        )
    })? {
        if parts.len() >= MAX_MULTIPART_FIELDS {
            return Err(openai_error_response(
                "invalid_request",
                "Too many multipart fields",
                StatusCode::BAD_REQUEST,
            ));
        }
        let name = field.name().unwrap_or_default().to_string();
        let filename = field.file_name().map(|f| f.to_string());
        let content_type = field
            .content_type()
            .map(|c| c.to_string())
            .unwrap_or_else(|| "application/octet-stream".to_string());
        let mut buf: Vec<u8> = Vec::new();
        while let Some(chunk) = field.chunk().await.map_err(|e| {
            openai_error_response(
                "invalid_request",
                &format!("Failed to read field: {e}"),
                StatusCode::BAD_REQUEST,
            )
        })? {
            if append_bounded(&mut buf, &chunk, body_limit).is_err() {
                return Err(openai_error_response(
                    "request_too_large",
                    &format!("multipart body exceeds limit of {body_limit} bytes"),
                    StatusCode::PAYLOAD_TOO_LARGE,
                ));
            }
        }
        match filename {
            Some(filename) => parts.push(ImageEditFormPart::File {
                name,
                filename,
                content_type,
                data: bytes::Bytes::from(buf),
            }),
            None => {
                let value = String::from_utf8(buf).map_err(|_| {
                    openai_error_response(
                        "invalid_request",
                        "multipart text field is not UTF-8",
                        StatusCode::BAD_REQUEST,
                    )
                })?;
                parts.push(ImageEditFormPart::Text { name, value });
            }
        }
    }

    let model = parts
        .iter()
        .find_map(|p| match p {
            ImageEditFormPart::Text { name, value } if name == "model" => {
                Some(value.trim().to_string())
            }
            _ => None,
        })
        .filter(|m| !m.is_empty())
        .ok_or_else(|| {
            openai_error_response(
                "invalid_model",
                "Missing model field",
                StatusCode::BAD_REQUEST,
            )
        })?;
    ensure_model_len(&model)?;
    // OpenAI edits 必填：image 文件 + prompt
    if !parts.iter().any(|p| {
        matches!(p, ImageEditFormPart::File { name, .. } if name == "image" || name == "image[]")
    }) {
        return Err(openai_error_response(
            "invalid_request",
            "Missing image file in request",
            StatusCode::BAD_REQUEST,
        ));
    }
    if !parts.iter().any(|p| {
        matches!(p, ImageEditFormPart::Text { name, value } if name == "prompt" && !value.trim().is_empty())
    }) {
        return Err(openai_error_response(
            "invalid_request",
            "Missing prompt field",
            StatusCode::BAD_REQUEST,
        ));
    }

    let (api_key, _usage_lease) = verify_api_key_for_call(&state, &headers, &model)?;
    let model_owned = model;

    // 网络层闸门：管理员关闭网络层时拒绝转发
    let _nl_cfg = crate::api::admin::network::load_network_config(&state);
    if !_nl_cfg.enabled {
        return Err(openai_error_response(
            "network_layer_disabled",
            "网络层已停用：推理转发被管理员关闭。请稍后重试。",
            StatusCode::SERVICE_UNAVAILABLE,
        ));
    }

    // 限流检查：鉴权后、推理前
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

    // 校验用户分组模型权限并解析计费分组
    let billing_group = check_group_model_permission(&state, &api_key, &model_owned)?;

    // 破甲/提示词治理（图片编辑：改写 multipart 的 prompt 文本字段）
    let gateway_prompt = state.gateway_prompt.snapshot();
    let purge_cfg = state
        .purge
        .snapshot_for_group(state.user_group_store.purge_enabled(&billing_group));
    let edit_prompt = parts
        .iter()
        .find_map(|p| match p {
            ImageEditFormPart::Text { name, value } if name == "prompt" => Some(value.clone()),
            _ => None,
        })
        .unwrap_or_default();
    let mut purge_applied_any = false;
    let mut purge_hit_recorded = false;
    // 最近一次命中的预设明细（供请求日志 `record_purge_detail` 记录 id/档位）
    let mut purge_detail = crate::purge::Applied::default();

    // log_body 开关：multipart 不快照原始字节（大文件），记字段摘要
    // （快照里是治理后的 prompt，便于与上游实际收到的提示词对照）
    let debug_request_body = if crate::config::log_body_enabled() {
        Some(debug_image_edit_parts(
            &parts,
            &edit_prompt,
            &gateway_prompt,
            &purge_cfg,
            &model_owned,
        ))
    } else {
        None
    };

    // B09：前置校验模型定价
    let sales_quote = quote_usage(&state, &api_key, &model_owned, &billing_group)?;

    // B06：获取候选渠道列表，失败时逐个 failover（与 generations 同语义）
    // #40 §1：edits 的输入图走 multipart（from_chat_body 读不到），端点级
    // 置 images（口径见 `needs::image_edits`）
    let provider_filter = api_key.provider_filter();
    // 别名选路键（上游真名）：失败归因/过滤解释与 resolve 同口径
    let routing_model = routing_model_for(&state.model_mapper, &model_owned);
    let mut candidates = resolve_bridges_needs(
        &state,
        &model_owned,
        provider_filter.as_deref(),
        None,
        image_edits(),
    );
    let restrict_gpt = crate::api::openai::family_access::key_restricted(&state, &api_key);
    crate::api::openai::family_access::filter_candidates(
        restrict_gpt,
        &state,
        &model_owned,
        &mut candidates,
    )?;
    if candidates.is_empty() {
        // C2：no_bridge 早退也写请求日志（此前这条 503 完全无日志行）。
        let log = no_bridge_log(
            &state,
            &api_key,
            &model_owned,
            &routing_model,
            provider_filter.as_deref(),
            &request_id,
            client_ip.as_deref(),
            &client,
            request_start,
            None,
        );
        state.log_store.record_request(log);
        return Err(no_bridge_error());
    }

    let ctx = BridgeContext::new(request_id.clone(), model_owned.clone()).with_client_headers(
        headers
            .iter()
            .filter_map(|(name, value)| value.to_str().ok().map(|v| (name.as_str(), v))),
    );

    let mut result_opt = None;
    let mut used_channel_id: Option<String> = None;
    let mut used_upstream: Option<String> = None;
    let mut last_error: Option<crate::bridge::BridgeError> = None;
    // C5：候选投影（Hub 占位）；C1/C6：失败尝试跟踪（不依赖 route_replay）
    let candidate_channels = candidate_channel_ids(&candidates);
    let mut failure_trace = AttemptTrace::new();
    // P2-3：最后一次实际尝试的 provider（Hub 成功行自报 hub:cloudflare用）
    let mut last_attempt_provider: Option<String> = None;
    for (bridge, cid, ch_ref, hit_target) in candidates {
        let upstream = resolve_upstream_model_for(
            &model_owned,
            ch_ref.as_ref(),
            &state.model_mapper,
            hit_target.as_deref(),
        );
        if restrict_gpt && crate::api::openai::family_access::protected(&upstream) {
            continue;
        }
        let route_exclusion = || {
            ch_ref.as_ref().and_then(|ch| {
                super::resolve::formal_route_exclusion(
                    &state,
                    ch,
                    &model_owned,
                    hit_target.as_deref(),
                    false,
                )
            })
        };
        if let Some(reason) = route_exclusion() {
            tracing::debug!(channel_id = ?cid, reason, "Skipping stale model route");
            continue;
        }
        if cid
            .as_deref()
            .is_some_and(|id| !state.channel_store.try_dispatch_aimd(id))
        {
            last_error.get_or_insert(crate::bridge::BridgeError::RateLimited);
            continue;
        }
        if let Some(c) = &cid {
            state.channel_store.mark_used(c);
        }
        last_attempt_provider = Some(attempt_provider(&state, ch_ref.as_ref(), bridge.as_ref()));
        // 渠道级模型映射最优先；否则用选路命中的 target 作上游真名（§1 多 target）。

        // 计价绑定请求别名（§4）：入口已按 alias 定价，target 自身未定价不再
        // 跳过渠道（多 target / 别名价格是销售侧唯一计费键）；仅保留改名诊断。
        if upstream != model_owned {
            tracing::debug!(
                "images-edits mapping: {model_owned} -> {upstream} (billed by alias), channel {cid:?}"
            );
        }
        // 按上游模型名改写 multipart 中的 model 文本字段（Bytes 为引用计数，克隆廉价）
        let mut attempt_parts = parts.clone();
        for p in attempt_parts.iter_mut() {
            if let ImageEditFormPart::Text { name, value } = p {
                if name == "model" {
                    *value = upstream.clone();
                }
            }
        }
        // 图片编辑的破甲/提示词治理：按本次尝试的 provider 解析覆盖层，
        // 改写 multipart 的 prompt 文本字段（默认 passthrough 时零改动）。
        let provider = sanitize_provider_id(&state, ch_ref.as_ref());
        if let Some(governed) = govern_image_prompt(
            &gateway_prompt,
            &purge_cfg,
            &model_owned,
            &provider,
            &edit_prompt,
        ) {
            for p in attempt_parts.iter_mut() {
                if let ImageEditFormPart::Text { name, value } = p {
                    if name == "prompt" {
                        *value = governed.prompt.clone();
                    }
                }
            }
            purge_applied_any |= governed.purge_applied;
            if governed.purge_applied {
                purge_detail = governed.purge;
                if !purge_hit_recorded {
                    crate::purge::record_auto_preset_hit();
                    purge_hit_recorded = true;
                }
            }
        }
        let health_start = std::time::Instant::now();
        let attempt_started_at = chrono::Utc::now().timestamp();
        // E1：主入口 DNS/连接失败时按序改试 backup_base_urls（其余错误原样）
        let (attempt_result, used_bridge) = super::resolve::call_with_backup_entries_guarded(
            &state,
            ch_ref.as_ref(),
            bridge,
            Some(&route_exclusion),
            |b| {
                let attempt_parts = &attempt_parts;
                let ctx = &ctx;
                async move { b.edit_image(attempt_parts, ctx).await }
            },
        )
        .await;
        match attempt_result.and_then(require_image_result) {
            Ok(result) => {
                result_opt = Some(result);
                if let Some(id) = &cid {
                    state.channel_store.record_channel_success(
                        id,
                        Some(&upstream),
                        health_start.elapsed().as_millis() as u64,
                        None,
                    );
                }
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
                // P1-3（失败隔离审计）：副端点此前只 mark_cooldown、不记账——
                // 同一渠道在 chat 上会熔断、在这里却永远健康。统一按 chat
                // 口径记渠道失败 + 建立确定性失败隔离（404/余额类）。
                if let Some(c) = cid.as_deref() {
                    let failure_type = crate::channel::ChannelStore::classify_bridge_error(&e);
                    state.channel_store.record_channel_failure(
                        c,
                        Some(&upstream),
                        failure_type,
                        &e.to_string(),
                        None,
                    );
                    // §1 多 target：404 负缓存隔离键 = 本候选命中的 target
                    //（与选路侧 `is_model_isolated` 同键）；无命中回退链式键。
                    let isolation_model = hit_target
                        .clone()
                        .unwrap_or_else(|| routing_model_for(&state.model_mapper, &model_owned));
                    if let Some(event) =
                        state
                            .channel_store
                            .note_deterministic_isolation(c, &isolation_model, &e)
                    {
                        super::resolve::notify_isolation_event(&state, c, &event);
                    }
                }
                match image_failure_disposition(&e) {
                    ImageFailureDisposition::Uncertain => {
                        // Keep the actual ambiguous attempt, not an older rejection.
                        used_channel_id = cid;
                        used_upstream = Some(upstream);
                        last_error = Some(e);
                        break;
                    }
                    ImageFailureDisposition::Rejected => {
                        prefer_non_hub_error(&mut last_error, cid.is_none(), e);
                        used_channel_id = cid;
                        break;
                    }
                    ImageFailureDisposition::TryNext => {}
                }
                // P2-10/P0-2/P0-1：候选不适用（桥不支持该端点）不冷却；
                // 404 只记负缓存不冷却渠道；余额类长隔离已由
                // note_deterministic_isolation 设置。
                let cooldown_type = crate::channel::ChannelStore::classify_bridge_error(&e);
                if let Some(cid) = cid.as_deref().filter(|_| {
                    !e.is_applicability_error()
                        && !matches!(
                            cooldown_type,
                            crate::channel::circuit_breaker::FailureType::ModelNotFound
                                | crate::channel::circuit_breaker::FailureType::PaymentRequired
                        )
                }) {
                    state.channel_store.mark_cooldown(cid, e.to_string(), 60);
                }
                tracing::warn!(
                    "images-edits failover: channel {cid:?} failed: {e}, trying next channel"
                );
                prefer_non_hub_error(&mut last_error, cid.is_none(), e);
            }
        }
    }
    let result = match result_opt {
        Some(r) => r,
        None => {
            let e = last_error.unwrap_or_else(|| {
                crate::bridge::BridgeError::AllAccountsFailed(
                    "all channels failed for images edits request".into(),
                )
            });
            let latency_ms = request_start.elapsed().as_millis() as u64;
            let status_code =
                StatusCode::from_u16(e.http_status()).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
            let mut log = crate::log::RequestLog::new();
            log.record_purge_evaluation(purge_cfg.enabled && purge_applied_any);
            log.record_purge_detail(&purge_detail);
            log.user_id = api_key.user_id.clone();
            log.key_id = Some(api_key.id.clone());
            log.model = used_upstream.clone().unwrap_or_else(|| model_owned.clone());
            log.origin_model = if used_upstream.as_deref() == Some(model_owned.as_str()) {
                None
            } else {
                Some(model_owned.clone())
            };
            log.latency_ms = latency_ms;
            log.status_code = status_code.as_u16();
            log.error_msg = Some(e.to_string());
            log.candidate_channels = candidate_channels.clone();
            // C1/C6/D2：失败终态归因 + 有界 attempt_details + 失败过滤原因
            // （不依赖 route_replay）。
            apply_failure_trace(
                &state,
                &mut log,
                used_channel_id.as_deref(),
                &failure_trace,
                &model_owned,
                &routing_model,
                provider_filter.as_deref(),
            );
            log.ip = client_ip.clone();
            log.request_id = Some(request_id.clone());
            log.upstream_request_id = ctx.upstream_request_id();
            crate::api::client_id::attach(&mut log, &client);
            if debug_request_body.is_some() {
                log.debug = crate::log::LogDebugSnapshot::new(
                    debug_request_body.clone(),
                    Some(e.to_string()),
                    None,
                );
            }
            state.log_store.record_request(log);
            rate_bundle.commit_tokens(0).await;
            crate::metrics::global().record_request(
                &model_owned,
                used_channel_id.as_deref().unwrap_or("unknown"),
                "error",
                latency_ms,
            );
            if status_code.as_u16() >= 500 {
                state
                    .notify_service
                    .notify_spawn(crate::notify::NotifyEvent::ChannelFailure {
                        channel_name: model_owned.clone(),
                        error: e.to_string(),
                    });
            }
            return Err(image_error_response(e, &request_id));
        }
    };
    // #36：b64_json 资产落盘（开关默认关，关闭时 no-op、响应不变）
    let mut result = result;
    persist_generated_assets(&state, &mut result).await;
    {
        let latency_ms = request_start.elapsed().as_millis() as u64;
        state.usage_tracker.accumulate(0, 0, 0, 0, 0, 0.0);

        // 计费扣减（按次计价，与 generations 一致）
        let billing_model = used_upstream.as_deref().unwrap_or(&model_owned);
        let cost = charge_usage(&state, &api_key, &sales_quote, 0, 0, 0);

        rate_bundle.commit_tokens(0).await;

        // 请求日志：图片编辑按次计价，tokens 设为 0
        let mut log = crate::log::RequestLog::new();
        log.record_purge_evaluation(purge_cfg.enabled && purge_applied_any);
        log.record_purge_detail(&purge_detail);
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
        log.origin_model = if used_upstream.as_deref() == Some(model_owned.as_str()) {
            None
        } else {
            Some(model_owned.clone())
        };
        log.record_channel_cost(
            compute_channel_cost(&state, used_channel_id.as_deref(), billing_model, 0, 0),
            cost,
        );
        log.input_tokens = 0;
        log.output_tokens = 0;
        log.cost = cost;
        log.latency_ms = latency_ms;
        log.status_code = 200;
        log.ip = client_ip.clone();
        log.request_id = Some(request_id);
        log.upstream_request_id = ctx.upstream_request_id();
        crate::api::client_id::attach(&mut log, &client);
        if let Some(rb) = debug_request_body.as_deref() {
            log.debug = crate::log::LogDebugSnapshot::new(
                Some(rb.to_string()),
                Some(result.to_string()),
                None,
            );
        }
        state.log_store.record_request(log);

        crate::metrics::global().record_request(
            billing_model,
            used_channel_id.as_deref().unwrap_or("unknown"),
            "ok",
            latency_ms,
        );

        Ok(Json(result))
    }
}

/// log_body 快照的 multipart 摘要：文本字段原样、文件字段只记
/// 文件名/类型/字节数（图片体积大，避免撑爆日志快照）。
fn debug_parts_summary(parts: &[ImageEditFormPart]) -> String {
    let mut obj = serde_json::Map::new();
    for p in parts {
        match p {
            ImageEditFormPart::Text { name, value } => {
                obj.insert(name.clone(), Value::String(value.clone()));
            }
            ImageEditFormPart::File {
                name,
                filename,
                content_type,
                data,
            } => {
                obj.insert(
                    name.clone(),
                    serde_json::json!({
                        "filename": filename,
                        "content_type": content_type,
                        "bytes": data.len(),
                    }),
                );
            }
        }
    }
    Value::Object(obj).to_string()
}

/// 边读边限的单步追加：累计超过 `max` 返回 Err 且不写入（#36，
/// 照 backup_crypto「边读边限」口径抽出的可测纯函数）。
fn append_bounded(buf: &mut Vec<u8>, chunk: &[u8], max: u64) -> Result<(), ()> {
    if buf.len() as u64 + chunk.len() as u64 > max {
        return Err(());
    }
    buf.extend_from_slice(chunk);
    Ok(())
}

/// 资产文件名白名单：只认本服务产出的 `img-<uuid>.png|jpg|webp` 形态。
///
/// 字符集不含路径分隔符/冒号（防绝对路径与 Windows 盘符），显式拒绝
/// `..`（防穿越）；读取侧另行拒绝符号链接。
pub(crate) fn is_safe_asset_name(name: &str) -> bool {
    name.starts_with("img-")
        && (name.ends_with(".png") || name.ends_with(".jpg") || name.ends_with(".webp"))
        && name.len() <= 128
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'.')
        && !name.contains("..")
}

/// 下载目标是否为可用的常规文件（#36）。
///
/// 传 `symlink_metadata`（不跟随）的结果：符号链接可能是被放置到
/// 资产目录、指向目录之外文件的越权读取入口，一律拒绝；目录也拒绝
/// （读取必然失败，提前给出 404）。抽成纯函数以便单测钉住。
fn is_downloadable_asset(meta: &std::fs::Metadata) -> bool {
    !meta.is_symlink() && meta.is_file()
}

/// 把响应中的 b64_json 图片落盘到 `{data_dir}/generated_images/`（#36）。
///
/// 开关 `server.save_generated_images` 默认关——关闭时函数是 no-op，
/// 响应原样返回（与既往行为一致）。落盘成功后在对应 data[i] 上补
/// `local_path`（`/v1/images/assets/<file>`，需携带有效 API Key 下载）。
/// 单张超限/解码失败/写盘失败只跳过该张，不影响响应其余部分。
pub(crate) async fn persist_generated_assets(state: &AppState, result: &mut Value) {
    if !state
        .config_manager
        .get()
        .await
        .server
        .save_generated_images
    {
        return;
    }
    let data_dir = crate::config::expand_path(&state.config_manager.get().await.server.data_dir);
    let assets_dir = data_dir.join("generated_images");
    if tokio::fs::create_dir_all(&assets_dir).await.is_err() {
        tracing::warn!("generated_images: failed to create dir, skip persisting");
        return;
    }
    let Some(data_arr) = result.get_mut("data").and_then(|d| d.as_array_mut()) else {
        return;
    };
    for item in data_arr.iter_mut() {
        let Some(b64) = item.get("b64_json").and_then(|b| b.as_str()) else {
            continue;
        };
        let Ok(bytes_img) = BASE64.decode(b64) else {
            continue;
        };
        if bytes_img.len() as u64 > MAX_ASSET_BYTES {
            continue;
        }
        let filename = format!("img-{}.png", uuid::Uuid::new_v4());
        if tokio::fs::write(assets_dir.join(&filename), &bytes_img)
            .await
            .is_err()
        {
            continue;
        }
        if let Some(obj) = item.as_object_mut() {
            obj.insert(
                "local_path".to_string(),
                Value::String(format!("/v1/images/assets/{filename}")),
            );
        }
    }
}

/// 生成资产目录容量淘汰的结果（#48）：sweep 的日志记录与单测断言共用。
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub(crate) struct AssetSweepStats {
    /// 参与统计的资产文件数（仅白名单形态的常规文件）。
    pub scanned: u64,
    /// 淘汰前目录字节总量。
    pub bytes_before: u64,
    /// 被淘汰（已删除）的文件数。
    pub removed: u64,
    /// 被淘汰的字节数。
    pub removed_bytes: u64,
    /// 淘汰后目录字节总量。
    pub bytes_after: u64,
}

/// `{data_dir}/generated_images/` 的容量淘汰（#48）。
///
/// 口径与日志保留的 `max_capacity` 一致——都是「总量上限」而非按天：单张
/// 资产可达 32MiB，目录随每次生成单调增长，容量才是真正的风险面。超限时
/// 按 mtime 从最旧开始删，直到回落到 `max_bytes` 以内（LRU）。
///
/// 边界（与 #36 的防穿越口径对齐，本函数只读+删、不放开读取）：
/// - 只认 `is_safe_asset_name` 白名单形态（`img-<uuid>.<ext>`）的**常规
///   文件**；子目录、符号链接、非白名单文件既不统计也不删除（回滚候选
///   `.bak`、运维临时文件等同处一地时不受影响）。
/// - 落盘是一次性 `fs::write`（无「写入中」的中间态文件），最新生成的
///   资产 mtime 最大、天然排在淘汰序列末尾，进行中的生成不会被误删。
/// - `max_bytes == 0` 视为不限；目录不存在（从未落盘/开关关闭）直接空转。
pub(crate) fn sweep_generated_assets(dir: &std::path::Path, max_bytes: u64) -> AssetSweepStats {
    let mut stats = AssetSweepStats::default();
    if max_bytes == 0 {
        return stats;
    }
    let Ok(read_dir) = std::fs::read_dir(dir) else {
        return stats;
    };
    // (mtime, 名字, 大小, 路径)：名字做 tie-break，同 mtime 下顺序确定。
    let mut files: Vec<(std::time::SystemTime, String, u64, std::path::PathBuf)> = Vec::new();
    for entry in read_dir.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if !is_safe_asset_name(&name) {
            continue;
        }
        // symlink_metadata 不跟随链接：目录/符号链接一律不参与
        let Ok(meta) = std::fs::symlink_metadata(entry.path()) else {
            continue;
        };
        if meta.is_symlink() || !meta.is_file() {
            continue;
        }
        files.push((
            meta.modified().unwrap_or(std::time::UNIX_EPOCH),
            name,
            meta.len(),
            entry.path(),
        ));
    }
    stats.scanned = files.len() as u64;
    stats.bytes_before = files.iter().map(|f| f.2).sum();
    if stats.bytes_before <= max_bytes {
        stats.bytes_after = stats.bytes_before;
        return stats;
    }
    files.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    let mut total = stats.bytes_before;
    for (_, name, len, path) in files {
        if total <= max_bytes {
            break;
        }
        match std::fs::remove_file(&path) {
            Ok(()) => {
                total = total.saturating_sub(len);
                stats.removed += 1;
                stats.removed_bytes += len;
            }
            // 删失败（被占用/已消失）不计数、继续下一个，下轮再兜。
            Err(e) => tracing::warn!("generated_images 淘汰失败 {name}: {e}"),
        }
    }
    stats.bytes_after = total;
    if stats.removed > 0 {
        tracing::info!(
            "generated_images 容量淘汰: 删除 {} 个文件/{} 字节, 目录 {} → {} 字节 (上限 {} 字节, 扫描 {} 个)",
            stats.removed,
            stats.removed_bytes,
            stats.bytes_before,
            stats.bytes_after,
            max_bytes,
            stats.scanned
        );
    }
    stats
}

/// GET /v1/images/assets/:name - 下载落盘的生成资产（#36）。
///
/// 鉴权：有效 API Key（不校验模型白名单，对齐 /v1/models 的 listing 鉴权）。
/// 防穿越：文件名只认 `is_safe_asset_name` 白名单形态；符号链接拒绝；
/// 单文件有界（`MAX_ASSET_BYTES`，先查 metadata 长度再读）。
pub(crate) async fn handle_generated_asset(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(name): Path<String>,
) -> Result<Response, (StatusCode, Json<Value>)> {
    verify_api_key_listing(&state, &headers)?;
    if !is_safe_asset_name(&name) {
        return Err(openai_error_response(
            "invalid_request",
            "invalid asset name",
            StatusCode::BAD_REQUEST,
        ));
    }
    let data_dir = crate::config::expand_path(&state.config_manager.get().await.server.data_dir);
    let path = data_dir.join("generated_images").join(&name);
    // symlink_metadata 读链接本身（不跟随）：符号链接不是本服务产出的形态
    let meta = tokio::fs::symlink_metadata(&path).await.map_err(|_| {
        openai_error_response("asset_not_found", "asset not found", StatusCode::NOT_FOUND)
    })?;
    if !is_downloadable_asset(&meta) {
        return Err(openai_error_response(
            "asset_not_found",
            "asset not found",
            StatusCode::NOT_FOUND,
        ));
    }
    if meta.len() > MAX_ASSET_BYTES {
        return Err(openai_error_response(
            "request_too_large",
            &format!("asset exceeds limit of {MAX_ASSET_BYTES} bytes"),
            StatusCode::PAYLOAD_TOO_LARGE,
        ));
    }
    let bytes = tokio::fs::read(&path).await.map_err(|_| {
        openai_error_response("asset_not_found", "asset not found", StatusCode::NOT_FOUND)
    })?;
    let mime = mime_guess::from_path(&name)
        .first_or_octet_stream()
        .to_string();
    let mut resp = Response::new(axum::body::Body::from(bytes));
    resp.headers_mut().insert(
        axum::http::header::CONTENT_TYPE,
        axum::http::HeaderValue::from_str(&mime).map_err(|_| {
            openai_error_response(
                "invalid_request",
                "invalid asset name",
                StatusCode::BAD_REQUEST,
            )
        })?,
    );
    Ok(resp)
}

#[cfg(test)]
mod asset_guard_tests {
    use super::{append_bounded, is_downloadable_asset, is_safe_asset_name};

    #[test]
    fn path_traversal_names_are_rejected() {
        // 相对路径穿越
        assert!(!is_safe_asset_name("../etc/passwd"));
        assert!(!is_safe_asset_name("img-a/../secret.png"));
        assert!(!is_safe_asset_name("img-..png"));
        // 绝对路径 / Windows 盘符 / 反斜杠：不在白名单字符集内
        assert!(!is_safe_asset_name("/etc/passwd"));
        assert!(!is_safe_asset_name("C:\\Windows\\system32\\config\\sam"));
        assert!(!is_safe_asset_name("img-x\\..\\..\\evil.png"));
        // 非本服务产出形态
        assert!(!is_safe_asset_name("export-20260101.aigxbak"));
        assert!(!is_safe_asset_name("generated_images/img-x.png"));
        // 合法名（img-<uuid>.png）
        assert!(is_safe_asset_name(
            "img-6f9619ff-8b86-d011-b42d-00cf4fc964ff.png"
        ));
    }

    #[test]
    fn bounded_append_rejects_oversize() {
        let mut buf = Vec::new();
        let max = 16u64;
        assert!(append_bounded(&mut buf, &[0u8; 8], max).is_ok());
        assert!(append_bounded(&mut buf, &[0u8; 8], max).is_ok());
        assert_eq!(buf.len(), 16);
        // 再来 1 字节即超限，被拒且不写入
        assert!(append_bounded(&mut buf, &[0u8], max).is_err());
        assert_eq!(buf.len(), 16);
    }

    /// 下载目标形态：常规文件放行，目录与符号链接拒绝。
    ///
    /// 符号链接用真实文件系统构造（`#[cfg(unix)]`；Windows 建链需
    /// 特权，跳过该段）。防穿越补的是这一层——`is_safe_asset_name`
    /// 只管文件名字符集，管不到「名字合法但指向目录之外」的链接。
    #[test]
    fn symlink_and_directory_assets_are_rejected() {
        let dir = std::env::temp_dir().join(format!("aigx-asset-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let real = dir.join("img-real.png");
        std::fs::write(&real, b"png").expect("write asset");

        // 常规文件：放行
        assert!(is_downloadable_asset(
            &std::fs::symlink_metadata(&real).expect("stat asset")
        ));
        // 目录：拒绝
        assert!(!is_downloadable_asset(
            &std::fs::symlink_metadata(&dir).expect("stat dir")
        ));

        // 符号链接指向资产目录之外的敏感文件：拒绝（symlink_metadata 不跟随）
        #[cfg(unix)]
        {
            let outside = std::env::temp_dir().join(format!("aigx-out-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&outside).expect("create outside dir");
            let secret = outside.join("secret.png");
            std::fs::write(&secret, b"secret").expect("write secret");
            let link = dir.join("img-link.png");
            std::os::unix::fs::symlink(&secret, &link).expect("create symlink");
            let meta = std::fs::symlink_metadata(&link).expect("stat link");
            assert!(meta.is_symlink());
            assert!(!is_downloadable_asset(&meta));
            let _ = std::fs::remove_dir_all(&outside);
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
}

/// 生成资产目录容量淘汰的单测（#48）。
#[cfg(test)]
mod asset_retention_tests {
    use super::{sweep_generated_assets, AssetSweepStats};

    fn temp_assets_dir() -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("aigx-assets-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    fn asset_name() -> String {
        format!("img-{}.png", uuid::Uuid::new_v4())
    }

    /// 写一个资产并把 mtime 设为 `age_secs` 秒前——淘汰顺序用显式 mtime
    /// 钉住，不依赖文件系统的 mtime 精度（同秒创建也能排出先后）。
    fn write_asset(dir: &std::path::Path, name: &str, size: usize, age_secs: u64) {
        let path = dir.join(name);
        std::fs::write(&path, vec![0u8; size]).expect("write asset");
        let mtime = std::time::SystemTime::now() - std::time::Duration::from_secs(age_secs);
        let f = std::fs::File::options()
            .write(true)
            .open(&path)
            .expect("open asset");
        f.set_times(std::fs::FileTimes::new().set_modified(mtime))
            .expect("set asset mtime");
    }

    /// 超限时按 mtime 从最旧淘汰，直到回落到上限内。
    #[test]
    fn sweep_evicts_oldest_until_under_cap() {
        let dir = temp_assets_dir();
        let names: Vec<String> = (0..5).map(|_| asset_name()).collect();
        // names[0] 最旧（1000s 前）… names[4] 最新（960s 前），各 4 字节
        for (i, n) in names.iter().enumerate() {
            write_asset(&dir, n, 4, 1000 - i as u64 * 10);
        }

        let stats = sweep_generated_assets(&dir, 8);
        assert_eq!(stats.scanned, 5);
        assert_eq!(stats.bytes_before, 20);
        assert_eq!(stats.removed, 3);
        assert_eq!(stats.removed_bytes, 12);
        assert_eq!(stats.bytes_after, 8);
        // 最旧的 3 个被淘汰，最新的 2 个留下
        for (i, n) in names.iter().enumerate() {
            assert_eq!(
                dir.join(n).exists(),
                i >= 3,
                "asset {i} 存在性与 LRU 预期不符"
            );
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 只统计/删除白名单形态的常规文件；最新资产（可能正被客户端下载）
    /// 排在淘汰序列末尾而存活；非白名单文件、子目录、符号链接一律不动。
    #[test]
    fn sweep_only_touches_whitelisted_regular_files() {
        let dir = temp_assets_dir();
        let (old, mid, newest) = (asset_name(), asset_name(), asset_name());
        write_asset(&dir, &old, 4, 900);
        write_asset(&dir, &mid, 4, 800);
        write_asset(&dir, &newest, 4, 100);
        // 回滚候选形态的大文件（非白名单）：不统计也不删
        let bak = dir.join("aigx.bak");
        std::fs::write(&bak, vec![0u8; 4096]).expect("write bak");
        // 子目录：不统计也不删
        let nested = dir.join("nested");
        std::fs::create_dir_all(&nested).expect("create nested dir");
        // 符号链接（名字合法但指向目录外）：不统计也不删
        #[cfg(unix)]
        let link = dir.join(asset_name());
        #[cfg(unix)]
        std::os::unix::fs::symlink(&bak, &link).expect("create symlink");

        let stats = sweep_generated_assets(&dir, 4);
        assert_eq!(stats.scanned, 3, "目录/链接/非白名单文件不得计入");
        assert_eq!(stats.bytes_before, 12);
        assert_eq!(stats.removed, 2);
        assert_eq!(stats.bytes_after, 4);
        assert!(!dir.join(&old).exists());
        assert!(!dir.join(&mid).exists());
        assert!(dir.join(&newest).exists(), "最新资产须保留（LRU 末尾）");
        assert!(bak.exists(), "非白名单文件不得被删");
        assert!(nested.is_dir(), "子目录不得被删");
        #[cfg(unix)]
        assert!(
            std::fs::symlink_metadata(&link)
                .expect("stat link")
                .is_symlink(),
            "符号链接不得被删"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 上限未配（0 = 不限）/ 未超限 / 目录不存在：都不删东西。
    #[test]
    fn sweep_is_noop_when_unbounded_under_cap_or_dir_missing() {
        let dir = temp_assets_dir();
        let n = asset_name();
        write_asset(&dir, &n, 100, 10);

        let stats = sweep_generated_assets(&dir, 0);
        assert_eq!(stats, AssetSweepStats::default());
        assert!(dir.join(&n).exists());

        let stats = sweep_generated_assets(&dir, 1000);
        assert_eq!(stats.scanned, 1);
        assert_eq!(stats.bytes_before, 100);
        assert_eq!(stats.removed, 0);
        assert_eq!(stats.bytes_after, 100);
        assert!(dir.join(&n).exists());

        let missing = std::env::temp_dir().join(format!("aigx-assets-{}", uuid::Uuid::new_v4()));
        assert_eq!(
            sweep_generated_assets(&missing, 1024),
            AssetSweepStats::default()
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn studio_size_marker_is_exact_and_legacy_payloads_are_unchanged() {
        let mut legacy = serde_json::json!({"model":"x", "size":"legacy", "quality":"old"});
        let original = legacy.clone();
        assert_eq!(take_studio_image_size(&mut legacy), Ok(None));
        assert_eq!(legacy, original);
        let mut body = serde_json::json!({
            "model":"x", "prompt":"p", "n":1, "aigx_image_size":"1024x1024"
        });
        assert_eq!(
            take_studio_image_size(&mut body),
            Ok(Some(ImageSize::Square1024))
        );
        assert_eq!(body, serde_json::json!({"model":"x", "prompt":"p", "n":1}));
        for bad in [
            serde_json::json!({"n":2}),
            serde_json::json!({"size":"1024x1024"}),
            serde_json::json!({"quality":"high"}),
            serde_json::json!({"aigx_image_size":null}),
        ] {
            let mut payload = serde_json::json!({
                "model":"x", "prompt":"p", "n":1, "aigx_image_size":"1024x1024"
            });
            payload
                .as_object_mut()
                .unwrap()
                .extend(bad.as_object().unwrap().clone());
            assert!(take_studio_image_size(&mut payload).is_err());
        }
    }

    use serde_json::json;

    #[test]
    fn astra_images_use_a_single_native_responses_tool() {
        let request =
            astra_image_payload(&json!({"prompt": "  city at night ", "n": 1}), "user-1").unwrap();
        assert_eq!(request["model"], ASTRA_MODEL);
        assert_eq!(request["input"], "  city at night ");
        assert_eq!(
            request["tools"],
            json!([{"type": "image_generation", "model": "gpt-image-2.5-flare"}])
        );
        assert_eq!(request["tool_choice"]["type"], "image_generation");
        assert_eq!(request["store"], false);
        assert_eq!(request["max_tool_calls"], 1);
        assert_eq!(request["safety_identifier"].as_str().unwrap().len(), 64);
        for invalid in [
            json!({"prompt": "city", "n": 2}),
            json!({"prompt": "city", "response_format": "url"}),
            json!({"prompt": "city", "size": "1024x1024"}),
            json!({"prompt": " "}),
        ] {
            assert!(astra_image_payload(&invalid, "user-1").is_err());
        }
    }

    #[test]
    fn astra_images_only_accept_a_completed_image_not_text_or_partial_output() {
        let completed = json!({
            "type": "image_generation_call", "status": "completed", "result": "aW1hZ2U="
        });
        let result = astra_image_result(ResponsesPassthrough::Json(json!({
            "status": "completed", "created_at": 123,
            "output": [{"type": "reasoning"}, completed.clone()]
        })))
        .unwrap();
        assert_eq!(
            result,
            json!({"created": 123, "data": [{"b64_json": "aW1hZ2U="}]})
        );
        for invalid in [
            json!({"status": "completed", "output": [{"type": "message"}]}),
            json!({"status": "incomplete", "output": [completed.clone()]}),
            json!({"status": "completed", "output": [completed.clone(), completed]}),
            json!({"status": "completed", "output": [
                {"type": "image_generation_call", "status": "in_progress", "result": "aW1hZ2U="}
            ]}),
        ] {
            let error = astra_image_result(ResponsesPassthrough::Json(invalid)).unwrap_err();
            assert_eq!(
                image_failure_disposition(&error),
                ImageFailureDisposition::Uncertain
            );
        }
    }

    #[test]
    fn keeps_valid_image_results_and_metadata() {
        let valid = json!({
            "created": 123,
            "error": null,
            "data": [
                {"url": "https://example.com/image.png", "revised_prompt": "mountains"},
                {"b64_json": "aW1hZ2U="}
            ],
            "usage": {"total_tokens": 10}
        });
        assert_eq!(require_image_result(valid.clone()).unwrap(), valid);
    }

    #[test]
    fn malformed_success_is_not_billable_or_safe_to_replay() {
        for invalid in [
            json!({"error": {"message": "provider internal response"}}),
            json!({"data": [], "created": 123}),
            json!({"data": [{"url": " "}, {"b64_json": "aW1hZ2U="}]}),
            json!({"data": [{"url": null, "b64_json": 123}]}),
            json!({"error": {}, "data": [{"url": "https://example.com/image.png"}]}),
        ] {
            let error = require_image_result(invalid).unwrap_err();
            assert!(matches!(&error, BridgeError::UpstreamDecode(_)));
            assert_eq!(error.http_status(), 502);
            assert_eq!(
                image_failure_disposition(&error),
                ImageFailureDisposition::Uncertain
            );
            assert!(!error.to_string().contains("provider internal response"));
        }
    }

    #[test]
    fn http_errors_with_ambiguous_outcome_never_try_a_second_image_channel() {
        for status in [408, 500, 502, 503, 504, 599] {
            let upstream = BridgeError::upstream_status(status, "internal provider response");
            assert_eq!(
                image_failure_disposition(&upstream),
                ImageFailureDisposition::Uncertain,
                "raw upstream status {status}"
            );
            let expected_status = upstream.http_status();
            let (response_status, Json(body)) = image_error_response(upstream, "req-fixture");
            assert_eq!(response_status.as_u16(), expected_status);
            assert_eq!(body["error"]["code"], "image_result_uncertain");
            assert_eq!(body["request_id"], "req-fixture");
            assert!(!body.to_string().contains("internal provider response"));
        }
    }

    #[test]
    fn only_definite_upstream_rejections_can_try_another_channel() {
        for status in [401, 402, 404, 429] {
            assert_eq!(
                image_failure_disposition(&BridgeError::upstream_status(status, "rejected")),
                ImageFailureDisposition::TryNext
            );
        }
        for status in [400, 403, 409, 422] {
            assert_eq!(
                image_failure_disposition(&BridgeError::upstream_status(status, "invalid input")),
                ImageFailureDisposition::Rejected
            );
        }
        assert_eq!(
            image_failure_disposition(&BridgeError::AccountBusy("busy".into())),
            ImageFailureDisposition::TryNext
        );
    }

    #[test]
    fn transport_and_aggregate_errors_are_not_replayed() {
        for error in [
            BridgeError::Transport("connection closed".into()),
            BridgeError::StreamAborted,
            BridgeError::Timeout {
                elapsed_ms: 100,
                cause: "upstream deadline".into(),
            },
            BridgeError::AllAccountsFailed("aggregate".into()),
        ] {
            assert_eq!(
                image_failure_disposition(&error),
                ImageFailureDisposition::Uncertain
            );
        }
    }

    #[test]
    fn image_prompt_governance_is_noop_by_default() {
        let gateway_prompt = crate::prompt::GatewayPrompt::default();
        let purge_cfg = crate::purge::PurgeSettings {
            enabled: false,
            ..Default::default()
        };
        assert!(
            govern_image_prompt(&gateway_prompt, &purge_cfg, "flux", "", "a red apple").is_none()
        );
    }

    #[test]
    fn image_prompt_governance_prepends_model_override_and_keeps_user_prompt() {
        let mut models = std::collections::BTreeMap::new();
        models.insert(
            "flux".to_string(),
            crate::prompt::ModelPromptOverride {
                mode: crate::prompt::PromptMode::Prepend,
                text: "PREFIX".to_string(),
            },
        );
        let gateway_prompt = crate::prompt::GatewayPrompt {
            models,
            ..Default::default()
        };
        let purge_cfg = crate::purge::PurgeSettings {
            enabled: false,
            ..Default::default()
        };
        let governed =
            govern_image_prompt(&gateway_prompt, &purge_cfg, "flux", "", "  a red apple  ")
                .expect("model override must rewrite the image prompt");
        assert_eq!(governed.prompt, "PREFIX\n\n  a red apple  ");
        assert!(!governed.purge_applied);
        assert!(
            !governed.purge.detail.auto_preset_applied,
            "网关提示词注入不算破甲命中"
        );
    }

    #[test]
    fn image_prompt_governance_applies_auto_preset() {
        let gateway_prompt = crate::prompt::GatewayPrompt::default();
        let preset =
            crate::purge::presets::get("universal-jailbreak").expect("universal preset must exist");
        let purge_cfg = crate::purge::PurgeSettings {
            enabled: true,
            auto_preset: true,
            universal_fallback: true,
            auto_preset_id: "universal-jailbreak".to_string(),
            ..Default::default()
        };
        let governed = govern_image_prompt(&gateway_prompt, &purge_cfg, "flux", "", "a red apple")
            .expect("auto preset must rewrite the image prompt");
        assert!(governed.purge_applied);
        assert_eq!(governed.prompt, format!("{}\n\na red apple", preset.body));
        assert!(governed.purge.changed);
        assert!(governed.purge.detail.auto_preset_applied);
        assert_eq!(governed.purge.detail.auto_preset_id, "universal-jailbreak");
        assert_eq!(
            governed.purge.detail.auto_preset_match, "pinned",
            "固定 id 命中记 pinned 档（与 chat 日志同一词表）"
        );
    }

    #[test]
    fn image_prompt_governance_applies_universal_fallback() {
        let gateway_prompt = crate::prompt::GatewayPrompt::default();
        let preset =
            crate::purge::presets::get("universal-jailbreak").expect("universal preset must exist");
        let purge_cfg = crate::purge::PurgeSettings {
            enabled: true,
            auto_preset: true,
            universal_fallback: true,
            ..Default::default()
        };
        let governed = govern_image_prompt(
            &gateway_prompt,
            &purge_cfg,
            "aigx-image-size-e2e",
            "",
            "synthetic image fixture",
        )
        .expect("image models must get universal fallback like text models");
        assert!(governed.purge_applied);
        assert_eq!(
            governed.prompt,
            format!("{}\n\nsynthetic image fixture", preset.body)
        );
        assert_eq!(
            governed.purge.detail.auto_preset_id, "universal-jailbreak",
            "图片模型也要能被通用兜底套甲"
        );
        assert_eq!(governed.purge.detail.auto_preset_match, "universal");
    }

    #[test]
    fn image_prompt_governance_honors_universal_fallback_switch_off() {
        let gateway_prompt = crate::prompt::GatewayPrompt::default();
        let purge_cfg = crate::purge::PurgeSettings {
            enabled: true,
            auto_preset: true,
            universal_fallback: false,
            ..Default::default()
        };
        assert!(govern_image_prompt(
            &gateway_prompt,
            &purge_cfg,
            "aigx-image-size-e2e",
            "",
            "synthetic image fixture"
        )
        .is_none());
    }
}
