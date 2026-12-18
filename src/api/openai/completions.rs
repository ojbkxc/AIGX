use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    Json,
};

use super::resolve::{attempt_provider, provider_of_channel_id, resolve_log_provider};
use super::*;
use crate::api::common::extract_client_ip;
use crate::bridge::BridgeContext;
use serde_json::Value;

/// POST /v1/completions - 文本补全
///
/// 通过 Bridge::complete 委托给 Bridge 处理
pub(crate) async fn handle_completions(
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

    let model = body.get("model").and_then(|m| m.as_str()).ok_or_else(|| {
        openai_error_response(
            "invalid_model",
            "Missing model field",
            StatusCode::BAD_REQUEST,
        )
    })?;
    ensure_model_len(model)?;

    // 完整鉴权（问题 1）+ Key 用量限额准入（真实模型调用）
    let (api_key, _usage_lease) = verify_api_key_for_call(&state, &headers, model)?;
    let model_owned = model.to_string();

    // log_body 开关：客户端请求体快照（一次序列化，失败/成功路径共用）
    let debug_request_body = if crate::config::log_body_enabled() {
        Some(body.to_string())
    } else {
        None
    };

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

    // B06：获取候选渠道列表（priority/weight 排序），失败时逐个 failover
    let provider_filter = api_key.provider_filter();
    // 别名选路键（上游真名）：失败归因/过滤解释与 resolve 同口径
    let routing_model = routing_model_for(&state.model_mapper, &model_owned);
    let mut candidates = resolve_bridges(&state, &model_owned, provider_filter.as_deref(), None);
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

    // B06：failover 循环——依次尝试候选渠道，仅对上游可重试错误切换
    let mut result_opt = None;
    let mut used_channel_id: Option<String> = None;
    let mut used_upstream: Option<String> = None;
    let mut last_error: Option<crate::bridge::BridgeError> = None;
    // C5：候选投影（Hub 占位）；C1/C6：失败尝试跟踪（不依赖 route_replay）
    let candidate_channels = candidate_channel_ids(&candidates);
    let mut failure_trace = AttemptTrace::new();
    // P2-3：最后一次实际尝试的 provider（Hub 成功行自报 hub:cloudflare用）
    let mut last_attempt_provider: Option<String> = None;
    let (mut budget, window) = crate::api::failover::FailoverBudget::for_nonstream();
    for (bridge, cid, ch_ref, hit_target) in candidates {
        if !budget.can_attempt() {
            tracing::debug!("{}", budget.exhausted_reason());
            break;
        }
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

        // 计价绑定请求别名（§4）：入口已按 alias 定价，target 自身未定价不再
        // 跳过渠道（多 target / 别名价格是销售侧唯一计费键）；仅保留改名诊断。
        if upstream != model_owned {
            tracing::debug!(
                "completions mapping: {model_owned} -> {upstream} (billed by alias), channel {cid:?}"
            );
        }
        // 按上游模型名改写请求 body（bridges 从 body["model"] 构造上游请求）
        let mut attempt_body = body.clone();
        // P2-10：指纹脱敏挂载（Completions 路径）——在这一家即将发送之前判定
        // provider 作用域（A2A `send_body` 同口径）
        if crate::config::sanitize_fingerprints_enabled() {
            let provider = super::sanitize_provider_id(&state, ch_ref.as_ref());
            crate::sanitize::strip_for_provider(&provider, &mut attempt_body);
        }
        attempt_body["model"] = Value::String(upstream.clone());
        let health_start = std::time::Instant::now();
        let attempt_started_at = chrono::Utc::now().timestamp();
        // E1：主入口 DNS/连接失败时按序改试 backup_base_urls（其余错误原样
        // 交给既有 failover）。
        budget.record_attempt();
        let original_bridge = std::sync::Arc::clone(&bridge);
        let attempt = super::resolve::call_with_backup_entries_guarded(
            &state,
            ch_ref.as_ref(),
            bridge,
            Some(&route_exclusion),
            |b| {
                let attempt_body = &attempt_body;
                let ctx = &ctx;
                async move { b.complete(attempt_body, ctx).await }
            },
        );
        let ((attempt_result, used_bridge), gateway_deadline) =
            match budget.run_candidate(Some(window), attempt).await {
                Ok(result) => (result, false),
                Err(deadline) => {
                    let gateway_deadline = deadline.request_budget_exhausted;
                    (
                        (Err(deadline.into_bridge_error()), original_bridge),
                        gateway_deadline,
                    )
                }
            };
        match attempt_result {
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
                if gateway_deadline {
                    last_error = Some(e);
                    break;
                }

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
                if !is_retryable_bridge_error(&e) {
                    // 4xx 客户端错误与请求本身相关，换渠道大概率同样失败，直接返回
                    // E4：Hub 兜底的次生错误不覆盖真实渠道错误
                    prefer_non_hub_error(&mut last_error, cid.is_none(), e);
                    used_channel_id = cid;
                    break;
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
                    "completions failover: channel {cid:?} failed: {e}, trying next channel"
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
                    "all channels failed for completions request".into(),
                )
            });
            let latency_ms = request_start.elapsed().as_millis() as u64;
            let status_code =
                StatusCode::from_u16(e.http_status()).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
            let mut log = crate::log::RequestLog::new();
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
            log.request_id = Some(request_id);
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
            log.first_response_ms = ctx.first_response_ms.lock().ok().and_then(|g| *g);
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
            return Err(bridge_error_response(e));
        }
    };
    {
        let latency_ms = request_start.elapsed().as_millis() as u64;
        let prompt_tokens = result
            .get("usage")
            .and_then(|u| u.get("prompt_tokens"))
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        let completion_tokens = result
            .get("usage")
            .and_then(|u| u.get("completion_tokens"))
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        state
            .usage_tracker
            .accumulate(prompt_tokens, completion_tokens, 0, 0, 0, 0.0);

        // 计费扣减（问题 2/5/6）——日志用映射后的上游模型名；
        // 计价键双名感知：对外请求名优先、上游名兜底
        let billing_model = used_upstream.as_deref().unwrap_or(&model_owned);
        // OpenAI 形状缓存命中量（prompt_tokens_details.cached_tokens）
        let cached_tokens = result
            .pointer("/usage/prompt_tokens_details/cached_tokens")
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        let cost = charge_usage(
            &state,
            &api_key,
            &sales_quote,
            prompt_tokens,
            completion_tokens,
            cached_tokens,
        );

        // 事后限流记账（TPM）
        let total_tokens = prompt_tokens + completion_tokens;
        rate_bundle.commit_tokens(total_tokens).await;

        // 记录请求日志（功能 1）
        let mut log = crate::log::RequestLog::new();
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
        log.request_id = Some(request_id);
        log.upstream_request_id = ctx.upstream_request_id();
        crate::api::client_id::attach(&mut log, &client);
        // log_body：快照 = 请求体 + 响应 JSON
        if let Some(rb) = debug_request_body.as_deref() {
            log.debug = crate::log::LogDebugSnapshot::new(
                Some(rb.to_string()),
                Some(result.to_string()),
                None,
            );
        }
        log.first_response_ms = ctx.first_response_ms.lock().ok().and_then(|g| *g);
        state.log_store.record_request(log);

        // Prometheus 指标
        crate::metrics::global().record_request(
            billing_model,
            used_channel_id.as_deref().unwrap_or("unknown"),
            "ok",
            latency_ms,
        );
        crate::metrics::global().record_tokens(billing_model, "prompt", prompt_tokens);
        crate::metrics::global().record_tokens(billing_model, "completion", completion_tokens);

        Ok(Json(result))
    }
}
