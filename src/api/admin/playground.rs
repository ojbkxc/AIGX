//! Playground API（P0-W1 自 `admin.rs` 迁移）
//!
//! 提供在线聊天 Playground 功能，直接测试渠道连接。

use axum::{
    body::Body,
    extract::State,
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Json, Response},
};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use serde::Deserialize;
use serde_json::{json, Value};

use super::super::openai::AppState;
use super::common::{error_response, verify_user};
use crate::api::openai::{
    compute_cost_from_snapshot_pure, pack_candidates, snapshot_for_billing_mode, PriceSnapshot,
};
use crate::channel::Channel;
use crate::model::{manage::ModelRules, ModelMapper};
use crate::plan::subscription::{SubscriptionStore, UserSubscription};
use crate::plan::{usage_pack, DirectChargeOutcome};

/// The exact sale quote chosen before dispatch; test admins are never charged.
#[derive(Clone)]
struct AudioSaleQuote {
    quota: i64,
    snapshot: Option<PriceSnapshot>,
}

type AudioRoute = (Channel, String, String);

/// 销售名保留给用户组检查及报价，只有出站请求使用上游名。
fn audio_route(
    channels: &[Channel],
    mapper: &ModelMapper,
    rules: &ModelRules,
    requested: &str,
) -> Result<AudioRoute, (StatusCode, Json<Value>)> {
    let model = if requested.is_empty() {
        channels
            .iter()
            .filter(|ch| ch.is_enabled() && ch.channel_type.has_runtime_dispatch())
            .find_map(|ch| ch.effective_models().first())
            .cloned()
            .unwrap_or_default()
    } else {
        requested.to_owned()
    };
    if model.is_empty() {
        return Err(error_response("model is required", StatusCode::BAD_REQUEST));
    }
    let (ch, target) = crate::api::openai::pick_direct_target(mapper, rules, channels, &model)
        .ok_or_else(|| {
            error_response(
                &format!("No enabled channel provides model '{model}'"),
                StatusCode::BAD_REQUEST,
            )
        })?;
    let upstream =
        crate::api::openai::resolve_upstream_model_for(&model, Some(&ch), mapper, Some(&target));
    Ok((ch, model, upstream))
}

/// Freeze the base sale terms before dispatch; a usage-pack charge re-prices
/// these frozen terms with that pack's own multiplier at completion.
fn quote_playground_audio(
    state: &AppState,
    user: &crate::user::User,
    model: &str,
    prompt_tokens: u64,
) -> Result<AudioSaleQuote, (StatusCode, Json<Value>)> {
    if user.is_admin() {
        return Ok(AudioSaleQuote {
            quota: 0,
            snapshot: None,
        });
    }
    // Recheck the final public name, including an inferred model on a blank input.
    if model.is_empty() || !state.user_group_store.allows_model(&user.group, model) {
        return Err(error_response(
            "模型不在当前分组允许范围内",
            StatusCode::FORBIDDEN,
        ));
    }
    crate::api::openai::ensure_model_priced(state, model)?;
    let row = state
        .pricing_store
        .get_price(model)
        .ok_or_else(|| error_response("模型未设置销售价格", StatusCode::FORBIDDEN))?;
    let snapshot = snapshot_for_billing_mode(state, false, &row, &user.group);
    let quota = compute_cost_from_snapshot_pure(&snapshot, prompt_tokens, 0, 0);
    Ok(AudioSaleQuote {
        quota,
        snapshot: Some(snapshot),
    })
}

/// Charge one whole covering usage pack at its own multiplier. An insufficient
/// pack is skipped whole; a pack debit never falls back to another pack or wallet.
fn charge_covering_pack<'a>(
    subscriptions: &SubscriptionStore,
    subs: &'a [UserSubscription],
    snapshot: &'a PriceSnapshot,
    cost: impl Fn(&PriceSnapshot) -> i64 + 'a,
) -> Option<(i64, DirectChargeOutcome)> {
    for (sub, _, amount) in pack_candidates(subs, snapshot, cost) {
        let outcome = subscriptions.try_charge_with_receipt(&sub.id, amount);
        if outcome != DirectChargeOutcome::Rejected {
            return Some((amount, outcome));
        }
    }
    None
}

/// 钱包策略属于本次请求，不取决于是否有音频报价。助手中断时也沿用同一准入结果。
#[derive(Clone, Copy)]
pub(super) enum PlaygroundPayer {
    Admin,
    User { wallet_allowed: bool },
}

impl PlaygroundPayer {
    fn admit_user(
        subscriptions: &SubscriptionStore,
        user_id: &str,
        balance: i64,
        now: i64,
    ) -> Option<Self> {
        let wallet_allowed = subscriptions.wallet_overflow_allowed(user_id, now);
        if (balance <= 0 || !wallet_allowed)
            && !subscriptions.has_active_available_pool(user_id, now)
        {
            return None;
        }
        Some(Self::User { wallet_allowed })
    }

    fn collect_remainder(
        self,
        subscriptions: &SubscriptionStore,
        user_id: &str,
        now: i64,
        remaining: i64,
        charge: impl FnOnce(i64) -> DirectChargeOutcome,
    ) -> (i64, DirectChargeOutcome) {
        let admitted = matches!(
            self,
            Self::User {
                wallet_allowed: true
            }
        );
        let permitted =
            remaining > 0 && admitted && subscriptions.wallet_overflow_allowed(user_id, now);
        collect_wallet_remainder(remaining, admitted, permitted, charge)
    }
}

fn collect_wallet_remainder(
    remaining: i64,
    permitted_at_admission: bool,
    permitted_at_completion: bool,
    charge: impl FnOnce(i64) -> DirectChargeOutcome,
) -> (i64, DirectChargeOutcome) {
    use DirectChargeOutcome::Confirmed;
    if remaining <= 0 || !permitted_at_admission || !permitted_at_completion {
        return (0, Confirmed);
    }
    let outcome = charge(remaining);
    (if outcome == Confirmed { remaining } else { 0 }, outcome)
}

/// 助手使用同一条日志保存实际结算与最终状态，不再另写一条成功记录。
#[allow(clippy::too_many_arguments)]
pub(super) fn record_assistant_usage(
    state: &AppState,
    user_id: &str,
    payer: PlaygroundPayer,
    model: &str,
    channel_id: &str,
    channel_name: &str,
    prompt_tokens: u64,
    completion_tokens: u64,
    latency_ms: u64,
    log: crate::log::RequestLog,
) {
    record_playground_usage_with_quote(
        state,
        user_id,
        payer,
        "assistant",
        model,
        Some(channel_id),
        Some(channel_name),
        prompt_tokens,
        completion_tokens,
        latency_ms,
        None,
        Some(log),
    );
}

#[allow(clippy::too_many_arguments)]
fn record_playground_usage_with_quote(
    state: &AppState,
    user_id: &str,
    payer: PlaygroundPayer,
    kind: &str,
    model: &str,
    channel_id: Option<&str>,
    channel_name: Option<&str>,
    prompt_tokens: u64,
    completion_tokens: u64,
    latency_ms: u64,
    audio_quote: Option<AudioSaleQuote>,
    assistant_log: Option<crate::log::RequestLog>,
) {
    let mut log = assistant_log.unwrap_or_else(|| {
        let mut log = crate::log::RequestLog::direct_upstream();
        log.model = model.to_string();
        log.client_name = crate::api::client_id::SELF_CLIENT.to_string();
        log
    });
    log.user_id = Some(user_id.to_string());
    log.key_id = Some(format!("playground:{kind}"));
    log.channel_id = channel_id.map(str::to_owned);
    log.channel_name = channel_name.map(str::to_owned);
    log.provider =
        channel_id.and_then(|cid| crate::api::openai::resolve::provider_of_channel_id(state, cid));
    log.origin_model = Some(model.to_string());
    log.input_tokens = prompt_tokens;
    log.output_tokens = completion_tokens;
    log.latency_ms = latency_ms;
    let is_admin = matches!(payer, PlaygroundPayer::Admin);
    let Some(u) = state.user_store.get_by_id(user_id) else {
        finalize_usage_log(&mut log, 0, !is_admin);
        state.log_store.record_request(log);
        return;
    };
    let (cost, pack_snapshot) = match &audio_quote {
        Some(quote) => (quote.quota, quote.snapshot.clone()),
        None => match state.pricing_store.get_price(model) {
            Some(row) => {
                let snapshot = snapshot_for_billing_mode(state, false, &row, &u.group);
                let cost =
                    compute_cost_from_snapshot_pure(&snapshot, prompt_tokens, completion_tokens, 0);
                (cost, Some(snapshot))
            }
            None => (0, None),
        },
    };
    let mut collected = 0;
    let mut unconfirmed = false;
    if !is_admin {
        use DirectChargeOutcome::{Confirmed, Rejected, Unconfirmed};
        // 订阅优先，仅准入和结算时均允许才能扣钱包差额。
        let now = chrono::Utc::now().timestamp();
        let subs = state.subscription_store.find_active(user_id, now);
        let mut remaining = cost;
        let count_billing = state
            .subscription_store
            .has_active_count_billing(user_id, now);
        let pack_charge = if count_billing {
            None
        } else {
            pack_snapshot.as_ref().and_then(|snapshot| {
                charge_covering_pack(&state.subscription_store, &subs, snapshot, move |terms| {
                    compute_cost_from_snapshot_pure(terms, prompt_tokens, completion_tokens, 0)
                })
            })
        };
        if let Some((amount, outcome)) = pack_charge {
            remaining = 0;
            match outcome {
                Confirmed => collected += amount,
                Unconfirmed => unconfirmed = true,
                Rejected => {}
            }
        }
        for sub in subs.iter().filter(|sub| usage_pack::ratio(sub).is_none()) {
            if remaining <= 0 {
                break;
            }
            let pool = if sub.amount_total > 0 {
                sub.amount_total - sub.amount_used
            } else {
                remaining
            };
            let take = pool.min(remaining);
            if take > 0 {
                match state
                    .subscription_store
                    .try_charge_with_receipt(&sub.id, take)
                {
                    Confirmed => {
                        remaining -= take;
                        collected += take;
                    }
                    Unconfirmed => {
                        // The legacy debit was applied in memory. Do not charge
                        // this remainder again or substitute a wallet debit.
                        remaining -= take;
                        unconfirmed = true;
                    }
                    Rejected => {}
                }
            }
        }
        let (wallet_credit, outcome) =
            payer.collect_remainder(&state.subscription_store, user_id, now, remaining, |q| {
                state.user_store.try_charge_with_receipt(user_id, q)
            });
        collected += wallet_credit;
        unconfirmed |= outcome == Unconfirmed;
        if outcome == Rejected {
            // 入口预检挡住了「余额为 0」，但余额不足以覆盖**本次**成本时仍会走到
            // 这里：上游已经产出、响应已经构造，此时改 402 会丢掉用户已经拿到的
            // 结果。改为记一条安全事件，让管理员能看到「有用户长期欠费跑量」，
            // 而不是只留一行 warn 埋在日志里。
            tracing::warn!("playground charge failed for user {user_id} (insufficient quota)");
            state.log_store.record_security(crate::log::SecurityEvent::new(
                crate::log::SecurityEventType::RateLimit,
                "warning",
                format!(
                    "Playground 欠费：用户 {user_id} 的余额不足以支付本次 {kind} 调用（应扣 {remaining}）"
                ),
            ));
        }
    }
    // 只展示确实入账的金额，拒扣不能显示为已扣，未知采购价不能套用售价。
    finalize_usage_log(&mut log, collected, unconfirmed);
    if audio_quote.is_none() {
        state.log_store.record_request(log);
    } else if let Err(e) = state.log_store.requests.add(log) {
        tracing::warn!("playground request log write failed: {e}");
    }
    // 全局 usage 统计同步累加
    state
        .usage_tracker
        .accumulate(prompt_tokens, completion_tokens, 0, 0, 0, 0.0);
}

fn finalize_usage_log(log: &mut crate::log::RequestLog, collected: i64, unconfirmed: bool) {
    log.cost = if unconfirmed { 0 } else { collected };
    log.station_charge_unconfirmed = unconfirmed;
    if log.status_code == 200 && log.error_msg.is_none() {
        log.selected_channel = log.channel_id.clone();
    }
}

/// 从响应 JSON 中提取 usage 的 prompt/completion tokens（无 usage 时按 0）
pub(crate) fn extract_usage_tokens(j: &Value) -> (u64, u64) {
    let p = j
        .get("usage")
        .and_then(|u| u.get("prompt_tokens"))
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let c = j
        .get("usage")
        .and_then(|u| u.get("completion_tokens"))
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    (p, c)
}

/// Playground 失败落日志（不计费、不进 usage 统计）。
///
/// 状态码 + 上游错误体进 error_msg，用量日志页可见失败原因。
#[allow(clippy::too_many_arguments)]
pub(crate) fn record_playground_failure(
    state: &AppState,
    user_id: &str,
    kind: &str,
    model: &str,
    channel_id: Option<&str>,
    channel_name: Option<&str>,
    status_code: u16,
    upstream_error: &str,
    latency_ms: u64,
) {
    let log = crate::log::RequestLog {
        user_id: Some(user_id.to_string()),
        key_id: Some(format!("playground:{kind}")),
        channel_id: channel_id.map(|s| s.to_string()),
        channel_name: channel_name.map(|s| s.to_string()),
        // 供应商（与数据面同口径）：按 channel_id 反查；未知渠道 → None。
        provider: channel_id
            .and_then(|cid| crate::api::openai::resolve::provider_of_channel_id(state, cid)),
        model: model.to_string(),
        origin_model: Some(model.to_string()),
        input_tokens: 0,
        output_tokens: 0,
        cost: 0,
        station_charge_unconfirmed: false,
        channel_cost: 0,
        channel_cost_known: false,
        latency_ms,
        status_code,
        error_msg: Some(upstream_error.chars().take(500).collect()),
        ip: None,
        client_name: crate::api::client_id::SELF_CLIENT.to_string(),
        client_version: String::new(),
        request_id: None,
        candidate_channels: Vec::new(),
        cache_hit: false,
        conversation: None,
        filtered_channels: Vec::new(),
        selected_channel: None,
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
        tracing::warn!("playground failure log write failed: {e}");
    }
}

#[derive(Debug, Deserialize)]
#[allow(dead_code)] // 预留/线表符号（见 main.rs 债务清单）
pub struct PlaygroundChatRequest {
    pub channel_id: Option<String>,
    pub model: String,
    #[serde(default)]
    pub messages: Vec<serde_json::Value>,
    /// P1 Playground V2：Completions 模式用顶层 prompt；缺省走 chat messages
    #[serde(default)]
    pub prompt: Option<String>,
    /// 参数透传（chat 与 completions 共用）：None 时不写入上游
    #[serde(default)]
    pub top_p: Option<f32>,
    #[serde(default)]
    pub presence_penalty: Option<f32>,
    #[serde(default)]
    pub frequency_penalty: Option<f32>,
    #[serde(default)]
    pub response_format: Option<serde_json::Value>,
    /// JSON mode 快捷开关：response_format = { "type": "json_object" }
    #[serde(default)]
    pub json_mode: Option<bool>,
    pub temperature: Option<f32>,
    pub max_tokens: Option<i32>,
}

/// 助手和音频请求共用准入检查：订阅池或获准使用的钱包有余额，且分组允许该模型。
pub(super) fn playground_guard(
    state: &AppState,
    user: &crate::user::User,
    model: &str,
) -> Result<PlaygroundPayer, (StatusCode, Json<Value>)> {
    if user.is_admin() {
        return Ok(PlaygroundPayer::Admin);
    }
    let payer = PlaygroundPayer::admit_user(
        &state.subscription_store,
        &user.id,
        user.remaining(),
        chrono::Utc::now().timestamp(),
    )
    .ok_or_else(|| error_response("可用额度不足", StatusCode::PAYMENT_REQUIRED))?;
    let model = model.trim();
    if !model.is_empty() && !state.user_group_store.allows_model(&user.group, model) {
        return Err(error_response(
            &format!("模型 '{model}' 不在当前分组允许范围内"),
            StatusCode::FORBIDDEN,
        ));
    }
    Ok(payer)
}

/// POST /api/playground/tts - Playground 文本转语音（登录即可）
///
/// 请求体透传上游 OpenAI 兼容 /audio/speech（model/input/voice），
/// 返回 { audio_base64, content_type }，前端 <audio> 直接播放。
#[derive(Debug, Deserialize)]
pub struct PlaygroundTtsRequest {
    pub model: String,
    pub input: String,
    #[serde(default)]
    pub voice: Option<String>,
}

pub async fn handle_playground_tts(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<PlaygroundTtsRequest>,
) -> Response {
    let user = match verify_user(&state, &headers).await {
        Ok(u) => u,
        Err(e) => return e.into_response(),
    };
    if body.input.trim().is_empty() {
        return error_response("input is required", StatusCode::BAD_REQUEST).into_response();
    }

    // 余额预检 + 分组模型白名单（改造前 tts 无这两项校验）
    let payer = match playground_guard(&state, &user, body.model.trim()) {
        Ok(payer) => payer,
        Err(response) => return response.into_response(),
    };

    // 按 model 路由到声明该模型的启用渠道（与 playground/chat 同口径）
    let requested_model = body.model.trim().to_string();
    let (ch, model, upstream) = match audio_route(
        &state.channel_store.snapshot(),
        &state.model_mapper,
        &state.model_rules,
        &requested_model,
    ) {
        Ok(route) => route,
        Err(response) => return response.into_response(),
    };
    // Preserve the existing station estimate; do not reinterpret it as metered audio.
    let est_tokens = (body.input.chars().count() as u64) / 4;
    let quote = match quote_playground_audio(&state, &user, &model, est_tokens) {
        Ok(quote) => quote,
        Err(response) => return response.into_response(),
    };
    let api_key = crate::api::openai::first_usable_key(&ch);
    let base = crate::bridge::openai::normalize_base_url(ch.base_url.trim().to_string());
    let url = format!("{base}/audio/speech");

    let mut payload = json!({ "model": upstream, "input": body.input });
    if let Some(v) = body.voice.as_deref() {
        payload["voice"] = json!(v);
    }

    let request_start = std::time::Instant::now();
    let mut req = state
        .http_client
        .post(&url)
        .timeout(std::time::Duration::from_secs(180))
        .json(&payload);
    if !api_key.is_empty() {
        req = req.bearer_auth(&api_key);
    }

    match req.send().await {
        Ok(resp) => {
            let status = resp.status();
            if !status.is_success() {
                let text = crate::net_guard::read_text_truncated(resp, 64 * 1024).await;
                record_playground_failure(
                    &state,
                    &user.id,
                    "tts",
                    &model,
                    Some(&ch.id),
                    Some(&ch.name),
                    status.as_u16(),
                    &text,
                    request_start.elapsed().as_millis() as u64,
                );
                let shown: String = text.chars().take(1024).collect();
                return error_response(
                    &format!("Upstream HTTP {status}: {shown}"),
                    StatusCode::BAD_GATEWAY,
                )
                .into_response();
            }
            let content_type = resp
                .headers()
                .get(axum::http::header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("audio/mpeg")
                .to_string();
            match crate::net_guard::read_bytes_bounded(resp, 32 * 1024 * 1024).await {
                Ok(b) => {
                    record_playground_usage_with_quote(
                        &state,
                        &user.id,
                        payer,
                        "tts",
                        &model,
                        Some(&ch.id),
                        Some(&ch.name),
                        est_tokens,
                        0,
                        request_start.elapsed().as_millis() as u64,
                        Some(quote),
                        None,
                    );
                    Json(json!({
                        "success": true,
                        "data": {
                            "audio_base64": BASE64.encode(&b),
                            "content_type": content_type
                        }
                    }))
                    .into_response()
                }
                Err(e) => error_response(
                    &format!("Upstream returned no audio: {e}"),
                    StatusCode::BAD_GATEWAY,
                )
                .into_response(),
            }
        }
        Err(e) => {
            error_response(&format!("Request failed: {e}"), StatusCode::BAD_GATEWAY).into_response()
        }
    }
}

/// POST /api/playground/transcriptions - Playground 语音转文字（登录即可）
///
/// multipart/form-data（file + model + 可选 language）透传上游
/// /audio/transcriptions，返回上游 JSON（含 text）。
pub async fn handle_playground_transcriptions(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let user = match verify_user(&state, &headers).await {
        Ok(u) => u,
        Err(e) => return e.into_response(),
    };

    let content_type = headers
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let boundary = match content_type.split("boundary=").nth(1) {
        Some(b) => b.to_string(),
        None => {
            return error_response("Missing boundary in content-type", StatusCode::BAD_REQUEST)
                .into_response()
        }
    };

    let bytes =
        match axum::body::to_bytes(body, super::super::openai::current_body_limit_bytes(&state))
            .await
        {
            Ok(b) => b,
            Err(e) => {
                return error_response(
                    &format!("Failed to read body: {e}"),
                    StatusCode::BAD_REQUEST,
                )
                .into_response()
            }
        };

    let (audio_data, model, filename) =
        match super::super::openai::parse_multipart_audio(&bytes, &boundary) {
            Ok(v) => v,
            Err((_status, json_err)) => {
                let msg = json_err
                    .get("error")
                    .and_then(|e| e.get("message"))
                    .and_then(|m| m.as_str())
                    .unwrap_or("invalid multipart")
                    .to_string();
                return error_response(&msg, StatusCode::BAD_REQUEST).into_response();
            }
        };

    // 按上传的 model 路由到声明该模型的启用渠道（与 playground/chat 同口径）
    let requested_model = model.trim().to_string();
    // 余额预检 + 分组模型白名单（改造前 transcriptions 无这两项校验）
    let payer = match playground_guard(&state, &user, &requested_model) {
        Ok(payer) => payer,
        Err(response) => return response.into_response(),
    };

    let (ch, model, upstream) = match audio_route(
        &state.channel_store.snapshot(),
        &state.model_mapper,
        &state.model_rules,
        &requested_model,
    ) {
        Ok(route) => route,
        Err(response) => return response.into_response(),
    };
    // Preserve the existing station estimate; do not reinterpret it as metered audio.
    let est_tokens = (audio_data.len() as u64) / 1024;
    let quote = match quote_playground_audio(&state, &user, &model, est_tokens) {
        Ok(quote) => quote,
        Err(response) => return response.into_response(),
    };
    let api_key = crate::api::openai::first_usable_key(&ch);
    let base = crate::bridge::openai::normalize_base_url(ch.base_url.trim().to_string());
    let url = format!("{base}/audio/transcriptions");

    let mime_type = mime_guess::from_path(&filename)
        .first_or_octet_stream()
        .to_string();

    let part = reqwest::multipart::Part::bytes(audio_data.to_vec())
        .file_name(filename)
        .mime_str(&mime_type)
        .unwrap_or_else(|_| {
            reqwest::multipart::Part::bytes(audio_data.to_vec()).file_name("audio.webm")
        });
    let form = reqwest::multipart::Form::new()
        .text("model", upstream.clone())
        .part("file", part);

    let request_start = std::time::Instant::now();
    let mut req = state
        .http_client
        .post(&url)
        .timeout(std::time::Duration::from_secs(180))
        .multipart(form);
    if !api_key.is_empty() {
        req = req.bearer_auth(&api_key);
    }

    match req.send().await {
        Ok(resp) => {
            let status = resp.status();
            if !status.is_success() {
                let text = crate::net_guard::read_text_truncated(resp, 64 * 1024).await;
                record_playground_failure(
                    &state,
                    &user.id,
                    "transcriptions",
                    &model,
                    Some(&ch.id),
                    Some(&ch.name),
                    status.as_u16(),
                    &text,
                    request_start.elapsed().as_millis() as u64,
                );
                let shown: String = text.chars().take(1024).collect();
                return error_response(
                    &format!("Upstream HTTP {status}: {shown}"),
                    StatusCode::BAD_GATEWAY,
                )
                .into_response();
            }
            match resp.json::<Value>().await {
                Ok(j) => {
                    record_playground_usage_with_quote(
                        &state,
                        &user.id,
                        payer,
                        "transcriptions",
                        &model,
                        Some(&ch.id),
                        Some(&ch.name),
                        est_tokens,
                        0,
                        request_start.elapsed().as_millis() as u64,
                        Some(quote),
                        None,
                    );
                    Json(json!({ "success": true, "data": j })).into_response()
                }
                Err(e) => error_response(
                    &format!("Upstream returned non-JSON: {e}"),
                    StatusCode::BAD_GATEWAY,
                )
                .into_response(),
            }
        }
        Err(e) => {
            error_response(&format!("Request failed: {e}"), StatusCode::BAD_GATEWAY).into_response()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{collect_wallet_remainder, DirectChargeOutcome::*};

    #[test]
    fn audio_routes_skip_legacy_channels_for_default_and_explicit_models() {
        use super::{audio_route, Channel, ModelMapper, ModelRules, StatusCode};
        use serde_json::json;
        use std::sync::Arc;

        let dir = tempfile::TempDir::new().unwrap();
        let store = Arc::new(crate::storage::FileStore::new(dir.path().to_path_buf()));
        let mapper = ModelMapper::new(Arc::clone(&store));
        let rules = ModelRules::new(store);
        let channels: [Channel; 2] = serde_json::from_value(json!([
            {
                "id": "legacy", "name": "legacy", "channel_type": "plugin",
                "plugin_provider": "openai_compatible", "priority": 100,
                "base_url": "https://legacy.example.test/v1", "models": ["legacy-only", "shared"]
            },
            {
                "id": "native", "name": "native", "channel_type": "openai_compatible",
                "priority": 1, "base_url": "https://native.example.test/v1", "models": ["Shared"]
            }
        ]))
        .unwrap();

        for (requested, expected_model) in [("", "Shared"), ("shared", "shared")] {
            let (channel, model, upstream) =
                audio_route(&channels, &mapper, &rules, requested).unwrap();
            assert_eq!(channel.id, "native");
            assert_eq!(model, expected_model);
            assert_eq!(upstream, "Shared");
        }
        assert_eq!(
            audio_route(&channels, &mapper, &rules, "legacy-only")
                .unwrap_err()
                .0,
            StatusCode::BAD_REQUEST
        );
        for requested in ["", "shared"] {
            assert_eq!(
                audio_route(&channels[..1], &mapper, &rules, requested)
                    .unwrap_err()
                    .0,
                StatusCode::BAD_REQUEST
            );
        }
    }

    #[test]
    fn usage_log_keeps_charge_and_channel_evidence_separate() {
        for (status, paid, pending, expected) in [
            (200, 10, false, 10),
            (200, 0, false, 0),
            (200, 10, true, 0),
            (502, 5, false, 5),
            (499, 0, false, 0),
        ] {
            let mut log = crate::log::RequestLog::direct_upstream();
            log.channel_id = Some("direct".into());
            log.status_code = status;
            super::finalize_usage_log(&mut log, paid, pending);
            assert_eq!(log.cost, expected);
            assert_eq!(log.station_charge_unconfirmed, pending);
            assert_eq!(log.selected_channel.is_some(), status == 200);
            assert!(!log.channel_cost_known);
        }
    }

    #[test]
    fn usage_pack_charge_uses_one_covering_pack_at_its_own_multiplier() {
        use super::charge_covering_pack;
        use crate::api::openai::{compute_cost_from_snapshot_pure, PriceSnapshot};
        use crate::plan::subscription::{SubscriptionStore, UserSubscription};
        use crate::pricing::ModelPrice;
        use std::sync::Arc;

        let dir = tempfile::TempDir::new().unwrap();
        let subscriptions = SubscriptionStore::new(Arc::new(crate::storage::FileStore::new(
            dir.path().to_path_buf(),
        )));
        let now = chrono::Utc::now().timestamp();
        let make = |id: &str, plan_id: &str, user_id: &str, total: i64, end: i64| {
            let sub: UserSubscription = serde_json::from_value(serde_json::json!({
                "id": id, "user_id": user_id, "plan_id": plan_id, "amount_total": total,
                "start_time": now, "end_time": end, "created_at": now
            }))
            .unwrap();
            subscriptions.create(sub).unwrap();
        };
        // Pack multipliers replace the 1.5 group ratio: Pro=1445, Plus=1700.
        let snapshot = PriceSnapshot {
            count_flat: None,
            count_price: None,
            price: Some(ModelPrice::new("m", 10.0, 0.0)),
            model_ratio: 1.0,
            group_ratio: 1.5,
            quota_rate: 200.0,
            tool_prices: None,
        };
        let cost = |terms: &PriceSnapshot| compute_cost_from_snapshot_pure(terms, 1_000_000, 0, 0);

        make("pro-short", "test-pro-usage", "u1", 1444, now + 100);
        make("plus-full", "test-plus-usage", "u1", 1700, now + 200);
        let active = subscriptions.find_active("u1", now);
        assert_eq!(
            charge_covering_pack(&subscriptions, &active, &snapshot, cost),
            Some((1700, Confirmed))
        );
        assert_eq!(subscriptions.get("pro-short").unwrap().amount_used, 0);
        assert_eq!(subscriptions.get("plus-full").unwrap().amount_used, 1700);

        make("pro-small", "test-pro-usage", "u2", 700, now + 100);
        make("plus-small", "test-plus-usage", "u2", 1000, now + 200);
        let active = subscriptions.find_active("u2", now);
        assert_eq!(
            charge_covering_pack(&subscriptions, &active, &snapshot, cost),
            None,
            "two packs whose combined balances cover the charge are never split"
        );
        assert_eq!(subscriptions.get("pro-small").unwrap().amount_used, 0);
        assert_eq!(subscriptions.get("plus-small").unwrap().amount_used, 0);

        make("a-tie-pro", "test-pro-usage", "u3", 2000, now + 100);
        make("z-tie-plus", "test-plus-usage", "u3", 2000, now + 100);
        let active = subscriptions.find_active("u3", now);
        assert_eq!(
            charge_covering_pack(&subscriptions, &active, &snapshot, cost),
            Some((1445, Confirmed))
        );
        assert_eq!(subscriptions.get("a-tie-pro").unwrap().amount_used, 1445);
        assert_eq!(subscriptions.get("z-tie-plus").unwrap().amount_used, 0);
    }

    #[test]
    fn assistant_and_audio_keep_the_stricter_wallet_policy_across_subscription_boundaries() {
        use super::{PlaygroundPayer, SubscriptionStore};
        use std::sync::Arc;

        let dir = tempfile::TempDir::new().unwrap();
        let subscriptions = SubscriptionStore::new(Arc::new(crate::storage::FileStore::new(
            dir.path().to_path_buf(),
        )));
        let start = chrono::Utc::now().timestamp() - 60;
        let end = start + 3600;
        let sub = serde_json::from_value(serde_json::json!({
            "id": "strict", "user_id": "user", "plan_id": "plan",
            "start_time": start, "end_time": end, "created_at": start,
            "amount_total": 10, "allow_wallet_overflow": false
        }))
        .unwrap();
        subscriptions.create(sub).unwrap();
        let admit =
            |balance, now| PlaygroundPayer::admit_user(&subscriptions, "user", balance, now);
        let before = admit(100, start - 1).unwrap();
        let during = admit(0, start).unwrap();
        assert_eq!(
            subscriptions.try_charge_with_receipt("strict", 10),
            Confirmed
        );
        // 钱包有余额也不能为已耗尽且禁止溢出的订阅放行。
        assert!(admit(100, start + 1).is_none());
        for (payer, now) in [
            (before, start + 1),
            (during, start + 1),
            (during, end),
            (PlaygroundPayer::Admin, end),
        ] {
            assert_eq!(
                payer.collect_remainder(&subscriptions, "user", now, 7, |_| panic!(
                    "unexpected wallet debit"
                )),
                (0, Confirmed),
            );
        }
        assert!(admit(0, end).is_none());
        let after = admit(100, end).unwrap();
        assert_eq!(
            after.collect_remainder(&subscriptions, "user", end, 7, |amount| {
                assert_eq!(amount, 7);
                Confirmed
            }),
            (7, Confirmed),
        );
    }

    #[test]
    fn playground_wallet_is_only_called_when_both_policies_allow_it() {
        for (before, after) in [(false, false), (false, true), (true, false)] {
            assert_eq!(
                collect_wallet_remainder(70, before, after, |_| panic!("wallet was blocked")),
                (0, Confirmed)
            );
        }
        assert_eq!(
            collect_wallet_remainder(70, true, true, |q| {
                assert_eq!(q, 70);
                Confirmed
            }),
            (70, Confirmed)
        );
        assert_eq!(
            collect_wallet_remainder(70, true, true, |_| Rejected),
            (0, Rejected)
        );
        assert_eq!(
            collect_wallet_remainder(70, true, true, |_| Unconfirmed),
            (0, Unconfirmed)
        );
    }
}
