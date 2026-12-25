//! 路由策略管理 API — 对照 Agent2API `api/routing_api.rs`（GET/PUT /api/routing）。
//!
//! AIGX 的选路组件（priority+weight、RoundRobin、多因子调度、亲和、断路器）
//! 原本全部硬编码；本 API 把它们收敛成一份可热更新的 `RoutingPolicy`：
//!
//! - `GET /api/routing`：当前策略 + 运行时状态（亲和条目数、断路器开/半开数）
//! - `PUT /api/routing`：整份保存（校验后落 FileStore + 热应用到各组件）
//!
//! 热应用点：
//! - 策略/粘性：数据面 `resolve_bridges` 每请求读快照分派
//! - 断路器参数：`CircuitBreaker::update_params`（下一请求生效）
//! - 调度权重：`ChannelStore::set_scheduler_config`（原闲置接线，接上）

use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::super::openai::AppState;
use super::common::verify_admin;
use super::routing_workspace::provider_label;
use crate::channel::routing_policy::{
    caps, BreakerPolicy, RequestNeeds, RouteStrategy, RoutingGroup, RoutingPolicy,
    RoutingPolicyStore, RoutingProfile, RoutingProfiles, RoutingWriteError, StickyMode,
};
use crate::channel::Channel;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

type RoutingApiError = (StatusCode, Json<Value>);

fn routing_write_error(error: RoutingWriteError<RoutingApiError>) -> RoutingApiError {
    match error {
        RoutingWriteError::Conflict => super::common::error_response(
            "路由已被其他操作修改，请重新读取后再试",
            StatusCode::CONFLICT,
        ),
        RoutingWriteError::InvalidProfiles(error) => super::common::error_response(
            &format!("路由档案超限：{error}"),
            StatusCode::BAD_REQUEST,
        ),
        RoutingWriteError::Rejected(error) => error,
        RoutingWriteError::Storage(error) => super::common::error_response(
            &format!("路由策略持久化失败: {error}"),
            StatusCode::INTERNAL_SERVER_ERROR,
        ),
    }
}

fn profiles_response(policy: &RoutingPolicy, revision: String) -> Json<Value> {
    Json(json!({
        "enabled": policy.enabled,
        "profiles": policy.profiles,
        "revision": revision,
    }))
}

/// GET /api/routing — 当前路由策略 + 运行时状态。
pub async fn handle_get_routing(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (axum::http::StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let (policy, revision) = state.routing_policy.versioned_snapshot();
    let breaker_map = state.channel_store.circuit_breaker().get_status_map();
    let breaker_open = breaker_map.values().filter(|s| *s == "open").count();
    let breaker_halfopen = breaker_map.values().filter(|s| *s == "halfopen").count();
    Ok(Json(json!({
        "strategy": policy.strategy,
        "sticky": policy.sticky,
        // A2A 3.6.1 生效优先级（会话粘滞 vs 消耗顺序）
        "priority": policy.priority,
        "breaker": policy.breaker,
        "scheduler_weights": policy.scheduler_weights,
        "provider_prefixed_models": policy.provider_prefixed_models,
        // #40：只**新增**字段（既有字段语义不变，旧前端不受影响）
        "enabled": policy.enabled,
        "profiles": policy.profiles,
        "revision": revision,
        "runtime": {
            "affinity_entries": state.channel_store.affinity_cache().len(),
            "breaker_open": breaker_open,
            "breaker_halfopen": breaker_halfopen,
        }
    })))
}

/// PUT /api/routing 请求体。
#[derive(Debug, Deserialize)]
pub struct RoutingUpdateRequest {
    /// 选路策略：weighted / round_robin / ranked
    #[serde(default)]
    pub strategy: Option<String>,
    /// 粘性档位：auto / session / off
    #[serde(default)]
    pub sticky: Option<String>,
    /// 生效优先级：sticky（会话粘滞优先）/ consumption（消耗顺序优先）
    #[serde(default)]
    pub priority: Option<String>,
    /// 断路器参数
    #[serde(default)]
    pub breaker: Option<BreakerUpdate>,
    /// 调度权重（health/cost/rpm，strategy=ranked 时生效）
    #[serde(default)]
    pub scheduler_weights: Option<SchedulerWeightsUpdate>,
    #[serde(default)]
    pub provider_prefixed_models: Option<bool>,
    /// #40 多规则档案总开关（缺省 = 保持现值）
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default)]
    pub expected_revision: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct BreakerUpdate {
    pub enabled: Option<bool>,
    pub threshold: Option<u32>,
    pub cooldown_secs: Option<u64>,
    /// HalfOpen 连续成功多少次才真正关闭（1-10；A2A routingBreakerSuccessThreshold）
    pub success_threshold: Option<u32>,
}

#[derive(Debug, Deserialize)]
pub struct SchedulerWeightsUpdate {
    pub health_weight: Option<f64>,
    pub cost_weight: Option<f64>,
    pub rpm_weight: Option<f64>,
    /// 延迟权重（默认 0.0 = 关闭；>0 时 ranked 才把实测延迟纳入打分）
    pub latency_weight: Option<f64>,
}

/// PUT /api/routing — 保存并热应用（读-改-写：未出现的字段保留现值）。
pub async fn handle_update_routing(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<RoutingUpdateRequest>,
) -> Result<Json<Value>, (axum::http::StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let expected = req.expected_revision.clone();
    let (policy, revision, ()) = state
        .routing_policy
        .edit(
            expected.as_deref(),
            |policy, _| apply_base_routing_request(policy, req),
            |policy| apply_routing_runtime(&state, policy),
        )
        .map_err(routing_write_error)?;

    Ok(Json(json!({
        "strategy": policy.strategy,
        "sticky": policy.sticky,
        "priority": policy.priority,
        "breaker": policy.breaker,
        "scheduler_weights": policy.scheduler_weights,
        "provider_prefixed_models": policy.provider_prefixed_models,
        "enabled": policy.enabled,
        "profiles": policy.profiles,
        "revision": revision,
    })))
}

fn apply_base_routing_request(
    policy: &mut RoutingPolicy,
    req: RoutingUpdateRequest,
) -> Result<(), RoutingApiError> {
    if let Some(s) = req.strategy.as_deref() {
        match RouteStrategy::from_str_opt(s) {
            Some(v) => policy.strategy = v,
            None => {
                return Err(super::common::error_response(
                    &format!("无效的路由策略：{s}（可选 weighted / round_robin / ranked / order / provider）"),
                    axum::http::StatusCode::BAD_REQUEST,
                ))
            }
        }
    }
    if let Some(s) = req.sticky.as_deref() {
        match StickyMode::from_str_opt(s) {
            Some(v) => policy.sticky = v,
            None => {
                return Err(super::common::error_response(
                    &format!("无效的粘性档位：{s}（可选 auto / session / turn / off）"),
                    axum::http::StatusCode::BAD_REQUEST,
                ))
            }
        }
    }
    if let Some(s) = req.priority.as_deref() {
        match crate::channel::routing_policy::RoutingPriority::from_str_opt(s) {
            Some(v) => policy.priority = v,
            None => {
                return Err(super::common::error_response(
                    &format!("无效的生效优先级：{s}（可选 sticky / consumption）"),
                    axum::http::StatusCode::BAD_REQUEST,
                ))
            }
        }
    }
    if let Some(b) = req.breaker {
        if let Some(v) = b.enabled {
            policy.breaker.enabled = v;
        }
        if let Some(v) = b.threshold {
            if !(1..=20).contains(&v) {
                return Err(super::common::error_response(
                    "断路器阈值须在 1-20 之间",
                    axum::http::StatusCode::BAD_REQUEST,
                ));
            }
            policy.breaker.threshold = v;
        }
        if let Some(v) = b.cooldown_secs {
            if !(10..=600).contains(&v) {
                return Err(super::common::error_response(
                    "断路器冷却须在 10-600 秒之间",
                    axum::http::StatusCode::BAD_REQUEST,
                ));
            }
            policy.breaker.cooldown_secs = v;
        }
        if let Some(v) = b.success_threshold {
            if !(1..=10).contains(&v) {
                return Err(super::common::error_response(
                    "半开成功阈值须在 1-10 之间",
                    axum::http::StatusCode::BAD_REQUEST,
                ));
            }
            policy.breaker.success_threshold = v;
        }
    }
    if let Some(w) = req.scheduler_weights {
        if let Some(v) = w.health_weight {
            policy.scheduler_weights.health_weight = v;
        }
        if let Some(v) = w.cost_weight {
            policy.scheduler_weights.cost_weight = v;
        }
        if let Some(v) = w.rpm_weight {
            policy.scheduler_weights.rpm_weight = v;
        }
        if let Some(v) = w.latency_weight {
            policy.scheduler_weights.latency_weight = v;
        }
        if !policy.scheduler_weights.validate() {
            return Err(super::common::error_response(
                "调度权重非法：须为非负有限数且至少一个为正",
                axum::http::StatusCode::BAD_REQUEST,
            ));
        }
    }
    // #40 档案总开关（档案本体的读写端点在后续步骤落地；上限校验见下）
    if let Some(v) = req.enabled {
        policy.enabled = v;
    }

    if let Some(value) = req.provider_prefixed_models {
        policy.provider_prefixed_models = value;
    }

    Ok(())
}

/// Administrative whole-policy import (CloudSync or backup restore) participates
/// in the same writer lock. Remote/local backup metadata cannot import a token.
pub(crate) fn replace_imported_routing_policy(
    state: &AppState,
    expected_revision: &str,
    value: Value,
) -> Result<(), RoutingApiError> {
    let incoming = serde_json::from_value::<RoutingPolicy>(value).map_err(|error| {
        super::common::error_response(
            &format!("导入路由配置无法读取: {error}"),
            StatusCode::BAD_REQUEST,
        )
    })?;
    state
        .routing_policy
        .edit(
            Some(expected_revision),
            |policy, _| {
                *policy = incoming;
                Ok(())
            },
            |policy| apply_routing_runtime(state, policy),
        )
        .map(|_| ())
        .map_err(routing_write_error)
}

pub(crate) fn apply_routing_runtime(state: &AppState, policy: &RoutingPolicy) {
    // 断路器热更（下一请求生效）：开关 + 三参一起下发。
    // enabled=false 时 set_enabled(false) 让 allow_request 恒放行
    // （记账保留），此前"关闭仍按默认 5/30s 熔断"是假开关。
    state
        .channel_store
        .circuit_breaker()
        .set_enabled(policy.breaker.enabled);
    if policy.breaker.enabled {
        state.channel_store.circuit_breaker().update_params(
            policy.breaker.threshold,
            policy.breaker.cooldown_secs,
            policy.breaker.success_threshold,
        );
    }
    // 粘性档位热更：切换亲和缓存双 TTL（auto=5min/30min，session=6h/6h）
    if let Some((sticky_secs, hard_secs)) = policy.sticky.ttls() {
        state.channel_store.affinity_cache().update_ttls(
            std::time::Duration::from_secs(sticky_secs),
            std::time::Duration::from_secs(hard_secs),
        );
    }
    // 调度权重热更（ranked 策略生效）
    state
        .channel_store
        .set_scheduler_config(policy.scheduler_weights.clone());

    tracing::info!(
        "路由策略已更新: strategy={} sticky={} breaker({},{},{}) 权重({}/{}/{}/{})",
        policy.strategy.as_str(),
        policy.sticky.as_str(),
        policy.breaker.enabled,
        policy.breaker.threshold,
        policy.breaker.cooldown_secs,
        policy.scheduler_weights.health_weight,
        policy.scheduler_weights.cost_weight,
        policy.scheduler_weights.rpm_weight,
        policy.scheduler_weights.latency_weight,
    );
}

/// 默认值（前端「恢复默认」按钮用；不落盘，仅回显）。
pub async fn handle_routing_defaults(
    state: State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (axum::http::StatusCode, Json<Value>)> {
    // #17-②：管理面端点统一鉴权（FE 唯一调用点=登录后的 RoutingPanel
    // 「恢复默认」回显）。虽只返回静态默认值（零敏感信息），但与同组
    // /api/routing/* 端点对齐，避免「为什么唯独这个不用登录」的困惑。
    crate::api::admin::common::verify_admin(&state, &headers).await?;
    let d = RoutingPolicy::default();
    Ok(Json(json!({
        "strategy": d.strategy,
        "sticky": d.sticky,
        "priority": d.priority,
        "breaker": BreakerPolicy::default(),
        "scheduler_weights": d.scheduler_weights,
        "provider_prefixed_models": d.provider_prefixed_models,
        // #40 新增字段（默认关；档案空）
        "enabled": d.enabled,
        "profiles": d.profiles,
    })))
}
/// GET /api/routing/queue?model=xxx — 候选队列预演（对照 Agent2API 路由队列可见化）。
///
/// 只读预演：复用正常渠道过滤和档案裁剪，不占半开租约，不推进轮询。
/// 单模型键、当前配置和代表性顺序均不代表真实请求的下一跳。
///
/// `model` **可省**（对齐 A2A `get_routing_queue`：省略或空 = 「不限模型」的
/// 全局队列，不收窄到「提供该模型的家」）。A2A 的原话是「面板在没有模型上下文
/// 时也得有得画」—— 此前这里缺参直接 400，等价于把该场景整个挡掉。
pub async fn handle_routing_queue(
    State(state): State<AppState>,
    headers: HeaderMap,
    axum::extract::Query(q): axum::extract::Query<std::collections::HashMap<String, String>>,
) -> Result<Json<Value>, (axum::http::StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let model = q.get("model").map(|s| s.trim()).filter(|s| !s.is_empty());

    let policy = state.routing_policy.snapshot();
    // #40 判定统一（契约 §3）：预演与数据面 `resolve_bridges` 走**同一序列**
    // ——resolve_profile → 按生效 strategy 选候选 → plan_route 裁剪。此前预演
    // 自成一套口径，正是 #31「回放投影与真实形状不匹配」那类事故的来源。
    // 无模型上下文时用空名 = 只吃全局层（A2A 同一取舍：空 model 不命中模型级）。
    let scope_name = model.unwrap_or("");
    let profile = crate::channel::routing_policy::resolve_profile(
        &policy,
        scope_name,
        &state.model_mapper,
        None,
    );
    // 在当前模型键上预演，不模拟真实请求的多目标、Key 权限或会话状态。
    let routing_name = state.model_mapper.resolve_chain(scope_name);
    let selection = crate::api::openai::preview_request_candidates(
        &state,
        scope_name,
        &routing_name,
        profile.strategy,
        &policy,
    );
    let plan = crate::channel::routing_policy::plan_route(&policy, &profile, &selection.candidates);
    let breaker_map = state.channel_store.circuit_breaker().get_status_map();
    let (ordered_json, blocked_json) =
        queue_projection(&policy, &profile, &selection, &plan, &breaker_map);

    Ok(Json(json!({
        "strategy": profile.strategy,
        "sticky": profile.sticky,
        "priority": profile.priority,
        "model": model,
        // 旧客户端兼容字段：它表示档案裁剪前存在可用渠道，并不等价于模型声明。
        "modelKnown": model.map(|_| !selection.candidates.is_empty()),
        "previewState": model.map(|_| preview_state(&selection, &plan)),
        "pickedId": plan.first().map(|c| c.id.clone()),
        "ordered": ordered_json,
        "blocked": blocked_json,
        // #40 附加字段（旧前端不读即忽略，保持既有字段语义不变）：
        // 档案总开关、实际命中的层、被档案裁掉的原因计数
        "profilesEnabled": policy.enabled,
        "appliedLayers": profile.provenance.applied_layers(),
        "skipped": plan.skipped,
    })))
}

/// 预演投影（`/api/routing/queue`、`/api/routing/preview` 与 `/api/routing/workspace`
/// 共用，**不造第二套**）：plan 的参与候选 + 被挡门外的启用渠道两段 JSON。
///
/// 字段对齐 A2A `routing_api.rs::queue_for_accounts` 的 `entry_json`：
/// `id / name / provider / providerLabel / state / reason / priority`
/// （A2A 另有 `resetAt` 与 `candidateId/memberId/model` —— 那几项来自它的
/// 账号级候选，AIGX 的候选是**渠道级**（账号身份在选号时才确定），故不编造，
/// 差异记入交付清单）。新增字段只增不改：既有 `id/name/provider/state` 语义不变。
pub(crate) fn queue_projection(
    policy: &RoutingPolicy,
    profile: &crate::channel::routing_policy::ResolvedProfile,
    selection: &crate::channel::PreviewChannelSelection,
    plan: &crate::channel::routing_policy::RoutePlan<'_, std::sync::Arc<Channel>>,
    breaker_map: &std::collections::HashMap<String, String>,
) -> (Vec<Value>, Vec<Value>) {
    let ordered_json: Vec<Value> = plan
        .iter()
        .map(|c| {
            let breaker_status = breaker_map
                .get(&c.id)
                .cloned()
                .unwrap_or_else(|| "closed".to_string());
            json!({
                "id": c.id,
                "name": c.name,
                "provider": c.channel_type.as_str(),
                // A2A `providerLabel`：界面上显示人话而不是协议字面量
                "providerLabel": provider_label(c.channel_type.as_str()),
                "state": breaker_status,
                // 通过筛选、进入候选序 = 本次判定里它是「可用候选」。
                // 不给一句编造的差异化原因（AIGX 的 plan 不带逐条 reason，
                // 编一条「为什么它排这里」等于伪造判定依据）。
                "reason": "参与候选",
                // 渠道优先级（排序的第一顺位依据），A2A 同名字段
                "priority": c.priority,
            })
        })
        .collect();

    let blocked_json = selection
        .excluded
        .iter()
        .map(|(ch, reason)| (ch, *reason))
        .chain(selection.candidates.iter().filter_map(|ch| {
            crate::channel::routing_policy::route_profile_exclusion(policy, profile, ch)
                .map(|reason| (ch.as_ref(), reason))
        }))
        .map(|(c, reason)| {
            let breaker_status = breaker_map.get(&c.id).map_or("closed", String::as_str);
            json!({
                "id": c.id,
                "name": c.name,
                "provider": c.channel_type.as_str(),
                "providerLabel": provider_label(c.channel_type.as_str()),
                "state": breaker_status,
                "reasonCode": reason,
                "reason": preview_reason_label(reason),
                "priority": c.priority,
            })
        })
        .collect();
    (ordered_json, blocked_json)
}

pub(crate) fn preview_state(
    selection: &crate::channel::PreviewChannelSelection,
    plan: &crate::channel::routing_policy::RoutePlan<'_, std::sync::Arc<Channel>>,
) -> &'static str {
    if !plan.is_empty() {
        "available"
    } else if !selection.has_model_match {
        "not_declared"
    } else if selection.candidates.is_empty() {
        "unavailable"
    } else {
        "filtered_by_profile"
    }
}

fn preview_reason_label(code: &str) -> &str {
    match code {
        "channel_disabled" => "渠道已停用",
        "model_not_declared" => "渠道未声明该模型",
        "channel_cooldown" => "渠道冷却中",
        "cooldown_probe_in_flight" => "渠道恢复探测已在进行",
        "circuit_unavailable" => "渠道被断路器拦截",
        "breaker_probe_in_flight" => "断路器恢复探测已在进行",
        "aimd_limited" => "渠道受自适应限流",
        "model_isolated" => "该渠道的模型已隔离",
        "model_cooldown" => "该渠道的模型暂时冷却",
        "capability_unavailable" => "渠道不满足能力要求",
        "provider_disabled" => "提供商被当前规则排除",
        "provider_not_allowed" => "提供商不在当前规则名单",
        _ => code,
    }
}

// ── 粘滞会话管理面（#38；对照 Agent2API routing_workspace 的 get_sticky/clear_sticky）──

/// 管理面粘滞快照单条上限：超出截断并以 `truncated` 回执
/// （参照 #26 `ROUTE_REPLAY_MAX_*` 的有界口径，防大缓存撑爆响应）。
const ROUTE_STICKY_MAX_SNAPSHOT: usize = 500;
/// 快照 id 的内部编码分隔符（单元分隔符 U+001F）：model 名理论上可含任意
/// 可打印字符，用控制字符杜绝歧义。前端不解析 id，清除时原样回传。
const ROUTE_STICKY_ID_SEP: char = '\u{1f}';

/// GET /api/routing/sticky?query= — 当前粘滞条目快照（admin）。
///
/// - `query`（可选）：对 session_id / model / channel_id 的小写包含过滤
/// - `data.sticky`：当前粘滞档位（auto / session / turn / off，snake_case）
/// - `data.total / truncated`：过滤后总数 + 是否被快照上限截断
///
/// 性能：`AffinityCache::snapshot` 逐分片短读锁、单条 clone 即放——
/// 管理面低频路径，不改数据面选路热路径（affinity.rs 模块注释有锁分析）。
pub async fn handle_get_route_sticky(
    State(state): State<AppState>,
    headers: HeaderMap,
    axum::extract::Query(params): axum::extract::Query<std::collections::HashMap<String, String>>,
) -> Result<Json<Value>, (axum::http::StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let policy = state.routing_policy.snapshot();
    let cache = state.channel_store.affinity_cache();
    let (entries, snapshot_total) = cache.snapshot(ROUTE_STICKY_MAX_SNAPSHOT);
    // id → 渠道名映射：Arc 快照读（load_full 原子指针拷贝，读侧无锁），
    // 让管理面显示渠道名而不是裸 id（前端 channel_name 优先、缺省回落 #id）。
    let mut channel_names: std::collections::HashMap<String, String> = state
        .channel_store
        .snapshot()
        .iter()
        .map(|c| (c.id.clone(), c.name.clone()))
        .collect();
    // #37：插件账号合成渠道（plugin-route:<route_version>:<account_id>）不在
    // channel_store 快照里，用 eligible_bindings 投影的渠道名补齐。
    channel_names.extend(super::routing_sticky_rebind::plugin_channel_names(&state));
    let now_unix = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let q = params
        .get("query")
        .map(|s| s.trim().to_lowercase())
        .unwrap_or_default();
    let items: Vec<Value> = entries
        .into_iter()
        .filter(|e| {
            q.is_empty()
                || e.session_id.to_lowercase().contains(&q)
                || e.model.to_lowercase().contains(&q)
                || e.channel_id.to_lowercase().contains(&q)
                || channel_names
                    .get(&e.channel_id)
                    .map(|n| n.to_lowercase().contains(&q))
                    .unwrap_or(false)
        })
        .map(|e| {
            json!({
                // 内部编码 session<U+001F>model；前端清除时原样回传
                "id": format!("{}{ROUTE_STICKY_ID_SEP}{}", e.session_id, e.model),
                "generation": cache.generation_token(e.version),
                "channel_id": e.channel_id,
                "channel_name": channel_names.get(&e.channel_id).cloned(),
                // 硬过期时刻（unix 秒；前端 expiryMillis 的 <1e11 视为秒口径）
                "expires_at": now_unix + e.hard_remaining_secs as i64,
                "updated_at": now_unix - e.age_secs as i64,
                "sticky_remaining_secs": e.sticky_remaining_secs,
                "hard_remaining_secs": e.hard_remaining_secs,
                // 原请求租户（网关 Key id；空串 = 未记录）与绑定版本（改绑/清除 CAS）
                "tenant": e.tenant,
                "version": e.version,
            })
        })
        .collect();
    let has_query = !q.is_empty();
    let reported_total = sticky_reported_total(snapshot_total, has_query, items.len());
    Ok(Json(json!({
        "success": true,
        "data": {
            "entries": items,
            "total": reported_total,
            "truncated": snapshot_total > ROUTE_STICKY_MAX_SNAPSHOT,
            "now": now_unix,
            "sticky": policy.sticky,
        }
    })))
}

/// `total` documents the filtered count. When `query` narrows the snapshot,
/// report the matched rows; without a query keep the full unexpired snapshot
/// count so `truncated` can still signal entries beyond the 500-row bound.
fn sticky_reported_total(snapshot_total: usize, has_query: bool, matched: usize) -> usize {
    if has_query {
        matched
    } else {
        snapshot_total
    }
}

/// POST /api/routing/sticky/clear 请求体：三种粒度（对齐 A2A
/// `routing_workspace::clear_sticky` 的 `{id?, model?, all?}`）：
///   · `id`  = 单条（`session<U+001F>model` 内部编码，**原样回传 GET 的 id**）
///   · `model` = 只清该模型的全部粘滞（A2A 同名字段；排障「换一个模型试试」用）
///   · `all: true` = 全清
/// 优先级 `id` > `model` > `all`（都传时按最具体的一档执行）；都不给 400。
#[derive(Debug, Deserialize)]
pub struct RouteStickyClearRequest {
    pub id: Option<String>,
    #[serde(rename = "expectedGeneration", alias = "expected_generation")]
    pub expected_generation: Option<String>,
    pub model: Option<String>,
    pub all: Option<bool>,
    /// 单条清除的 CAS 令牌（取 GET 返回的 `version`）。旧页面拿着过期版本
    /// 清除时会 409，避免把别的请求刚写好的新绑定删掉；缺省 = 兼容旧客户端
    /// 的无条件清除。
    #[serde(
        rename = "expectedVersion",
        alias = "expected_version",
        alias = "version"
    )]
    pub expected_version: Option<u64>,
}

fn parse_guarded_sticky_id(id: &str) -> Option<(&str, &str)> {
    let (session, model) = id.split_once(ROUTE_STICKY_ID_SEP)?;
    if session.is_empty()
        || model.is_empty()
        || session.chars().any(char::is_control)
        || model.chars().any(char::is_control)
    {
        return None;
    }
    Some((session, model))
}

/// POST /api/routing/sticky/clear — 解除粘滞（admin）。
///
/// 语义对齐 [`crate::channel::affinity::AffinityCache::evict`]：只删内存亲和
/// 记录，不写策略快照、不产生新状态——下次该会话选路自然重走 HRW。
pub async fn handle_clear_route_sticky(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<RouteStickyClearRequest>,
) -> Result<Json<Value>, (axum::http::StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let cache = state.channel_store.affinity_cache();
    let cleared = if let Some(token) = body.expected_generation.as_deref() {
        let bad = || {
            super::common::error_response(
                "Invalid sticky session selector or generation",
                axum::http::StatusCode::BAD_REQUEST,
            )
        };
        let (session, model) = body
            .id
            .as_deref()
            .and_then(parse_guarded_sticky_id)
            .filter(|_| {
                body.model.is_none() && body.all.is_none() && body.expected_version.is_none()
            })
            .ok_or_else(bad)?;
        let (epoch, sequence_text) = token.split_once(':').ok_or_else(bad)?;
        let epoch = uuid::Uuid::parse_str(epoch).map_err(|_| bad())?;
        let sequence = sequence_text
            .parse::<u64>()
            .ok()
            .filter(|sequence| *sequence > 0 && sequence.to_string() == sequence_text)
            .ok_or_else(bad)?;
        if !cache.evict_generation(session, model, epoch, sequence) {
            return Err(super::common::error_response(
                "Sticky session changed or expired; refresh before clearing",
                axum::http::StatusCode::CONFLICT,
            ));
        }
        1
    } else if let Some(id) = body.id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let mut parts = id.split(ROUTE_STICKY_ID_SEP);
        match (parts.next(), parts.next()) {
            (Some(sid), Some(model)) if !sid.is_empty() && !model.is_empty() => {
                // 旧页面不能清除/覆盖新绑定：带 expectedVersion 时必须与当前
                // 绑定版本一致；条目已不在（过期/已清）则按幂等清除处理。
                if let Some(expected) = body.expected_version {
                    usize::from(
                        cache
                            .evict_version(sid, model, expected)
                            .map_err(|current| {
                                super::common::error_response(
                                    &format!(
                                        "粘滞绑定版本已变化（当前版本 {current}），请刷新后再操作"
                                    ),
                                    axum::http::StatusCode::CONFLICT,
                                )
                            })?,
                    )
                } else {
                    usize::from(cache.evict_session(sid, model))
                }
            }
            // 非法 / 过期 id：不 500，回 0 条（幂等清除）
            _ => 0usize,
        }
    } else if let Some(model) = body
        .model
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        // 按模型清：取快照里 model 匹配的条目逐条 evict。
        // 不走「清空再重建」——期间别的请求可能正写入，逐条删不会误伤新条目。
        let (entries, _) = cache.snapshot(ROUTE_STICKY_MAX_SNAPSHOT);
        entries
            .into_iter()
            .filter(|e| e.model.eq_ignore_ascii_case(model))
            .filter(|e| {
                cache
                    .evict_version(&e.session_id, &e.model, e.version)
                    .unwrap_or(false)
            })
            .count()
    } else if body.all == Some(true) {
        cache.clear_all()
    } else {
        return Err(super::common::error_response(
            "id / model / all 至少提供一个（单条传 GET 返回的 id；按模型清传 model；全清传 all:true）",
            axum::http::StatusCode::BAD_REQUEST,
        ));
    };
    Ok(Json(json!({
        "success": true,
        "data": { "cleared": cleared }
    })))
}

// ── 多规则档案管理面（#40 第 2 步；契约冻结稿 §5：在既有 /api/routing/* 上扩）──

/// GET /api/routing/profiles — 整份档案读回（含总开关）。
pub async fn handle_get_routing_profiles(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (axum::http::StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let (policy, revision) = state.routing_policy.versioned_snapshot();
    Ok(profiles_response(&policy, revision))
}

/// Whole-profile replacement; missing expected_revision is accepted for legacy clients.
#[derive(Debug, Deserialize)]
pub struct RoutingProfilesUpdate {
    #[serde(default)]
    pub profiles: Option<RoutingProfiles>,
    #[serde(default)]
    pub expected_revision: Option<String>,
}

pub async fn handle_put_routing_profiles(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<RoutingProfilesUpdate>,
) -> Result<Json<Value>, RoutingApiError> {
    verify_admin(&state, &headers).await?;
    let (saved, revision) = replace_routing_profiles(
        &state.routing_policy,
        req.profiles,
        req.expected_revision.as_deref(),
    )?;
    Ok(profiles_response(&saved, revision))
}

fn replace_routing_profiles(
    store: &RoutingPolicyStore,
    profiles: Option<RoutingProfiles>,
    expected_revision: Option<&str>,
) -> Result<(Arc<RoutingPolicy>, String), RoutingApiError> {
    store
        .edit(
            expected_revision,
            |policy, _| {
                if let Some(mut profiles) = profiles {
                    prune_dangling_group_refs(&mut profiles);
                    policy.profiles = profiles;
                }
                Ok(())
            },
            |_| {},
        )
        .map(|(policy, revision, ())| (policy, revision))
        .map_err(routing_write_error)
}

/// 整份 PUT 会绕过 `RoutingProfiles::remove_group`：这里清掉指向已删组的
/// `default_group`，与单组删除端点保持同一「不留悬空引用」口径。
fn prune_dangling_group_refs(profiles: &mut RoutingProfiles) {
    let ids: HashSet<&str> = profiles.groups.iter().map(|g| g.id.as_str()).collect();
    if profiles
        .global
        .default_group
        .as_deref()
        .is_some_and(|id| !ids.contains(id))
    {
        profiles.global.default_group = None;
    }
    for p in profiles.models.values_mut() {
        if p.default_group
            .as_deref()
            .is_some_and(|id| !ids.contains(id))
        {
            p.default_group = None;
        }
    }
}

pub async fn handle_get_routing_profiles_history(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, RoutingApiError> {
    verify_admin(&state, &headers).await?;
    let (revision, previous) = state.routing_policy.history();
    Ok(Json(json!({ "revision": revision, "previous": previous })))
}

#[derive(Debug, Deserialize)]
pub struct RoutingProfilesRestore {
    expected_revision: String,
    target_revision: String,
}

pub async fn handle_restore_routing_profiles(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<RoutingProfilesRestore>,
) -> Result<Json<Value>, RoutingApiError> {
    verify_admin(&state, &headers).await?;
    let (saved, revision) = restore_routing_profiles(&state.routing_policy, req)?;
    Ok(profiles_response(&saved, revision))
}

fn restore_routing_profiles(
    store: &RoutingPolicyStore,
    req: RoutingProfilesRestore,
) -> Result<(Arc<RoutingPolicy>, String), RoutingApiError> {
    store
        .edit(
            Some(&req.expected_revision),
            |policy, previous| {
                let previous = previous
                    .filter(|entry| entry.revision == req.target_revision)
                    .ok_or_else(|| {
                        super::common::error_response(
                            "该路由档案版本已不可恢复，请重新读取",
                            StatusCode::CONFLICT,
                        )
                    })?;
                policy.profiles = previous.profiles.clone();
                Ok(())
            },
            |_| {},
        )
        .map(|(policy, revision, ())| (policy, revision))
        .map_err(routing_write_error)
}

/// GET /api/routing/groups — 路由组全量列表（对照 Agent2API 3.6.1
/// `api/routing_groups::get_groups`）。
///
/// 响应形状对齐上游 `groups_json`：
/// - `groups`：每项 `{group, revision}`。revision 为组内容的 SHA-256
///   （与 `PUT /api/routing/profiles/group/:id` 的 `{group, revision}` 形状
///   同源：把这里的 revision 原样回传即做组级 CAS，失配 409）。
/// - `newRevision`：上游 `revision(None)` 同口径（空内容的指纹）。
/// - `catalog`：组成员可选 provider×model 清单。上游从账号快照 +
///   可执行 provider + 自定义 provider 拼；AIGX 从渠道快照推导
///   （渠道即路由来源：账号渠道取账号池归属，其余按渠道类型），
///   能力标签取模型元信息推断，不伪造上游的模型清单数据源。
pub async fn handle_get_routing_groups(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (axum::http::StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let policy = state.routing_policy.snapshot();
    let groups: Vec<Value> = policy
        .profiles
        .groups
        .iter()
        .map(|group| {
            json!({
                "group": group,
                "revision": routing_group_revision(Some(group)),
            })
        })
        .collect();
    Ok(Json(json!({
        "groups": groups,
        "newRevision": routing_group_revision(None),
        "catalog": routing_group_catalog(&state),
    })))
}

/// 组内容指纹：对组的序列化 JSON 做 SHA-256（A2A
/// `config::routing_groups::revision` 同口径）。`None` = 上游
/// `newRevision` 的空内容指纹。纯本地计算，不触发任何外呼。
fn routing_group_revision(group: Option<&RoutingGroup>) -> String {
    // 组存在则对其 JSON 求指纹；None（newRevision 的空内容）按空字节求指纹。
    let bytes = match group {
        Some(group) => serde_json::to_vec(group).unwrap_or_default(),
        None => Vec::new(),
    };
    format!("{:x}", Sha256::digest(bytes))
}

/// 路由组成员候选清单（对照 A2A `routing_groups::choices`）。
///
/// 上游从「账号快照 + 可执行 provider + 自定义 provider」三源合并
/// provider×model；AIGX 的路由来源是渠道，故从渠道快照推导：每个渠道
/// 的 provider（按渠道类型）× 渠道声明的模型，去重后逐条给出
/// provider/label/能力与该 provider 的渠道数
/// （上游口径为账号数；账号池下线后 AIGX 如实给渠道数，不伪造）。
fn routing_group_catalog(state: &AppState) -> Vec<Value> {
    let channels = state.channel_store.snapshot();
    // 先按 provider 数渠道（accountCount 口径），再逐渠道展开模型。
    let mut provider_channels: HashMap<String, usize> = HashMap::new();
    for channel in channels.iter() {
        let provider = channel_provider_label(channel);
        *provider_channels.entry(provider).or_insert(0) += 1;
    }
    let mut seen: HashSet<(String, String)> = HashSet::new();
    let mut result = Vec::new();
    for channel in channels.iter() {
        let provider = channel_provider_label(channel);
        let label = provider_label(&provider);
        let account_count = provider_channels.get(&provider).copied().unwrap_or(0);
        for model in channel.models.iter() {
            let model = model.trim();
            if model.is_empty() || !seen.insert((provider.clone(), model.to_string())) {
                continue;
            }
            result.push(json!({
                "provider": provider,
                "providerLabel": label,
                "model": model,
                "name": model,
                "capabilities": crate::model::metadata::infer_capabilities(model),
                "accountCount": account_count,
            }));
        }
    }
    result
}

/// 渠道归属 provider 标签（按渠道类型；账号池维度已随功能下线移除）。
fn channel_provider_label(channel: &Channel) -> String {
    crate::log::provider_label_for_channel(channel.channel_type)
}

/// GET /api/routing/profiles/group/:id — 单组读（404 = 不存在）。
pub async fn handle_get_routing_group(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, (axum::http::StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let policy = state.routing_policy.snapshot();
    policy
        .profiles
        .group(&id)
        .map(|g| Json(json!(g)))
        .ok_or_else(|| {
            super::common::error_response(
                &format!("路由组 `{id}` 不存在"),
                axum::http::StatusCode::NOT_FOUND,
            )
        })
}

/// PUT /api/routing/profiles/group/:id 的请求体（对齐 A2A v3.7.4 `GroupSave`）。
///
/// - 新形状：`{ id?, group, revision }`，`revision` 必填 —— 与 `GET
///   /api/routing/profiles/groups` 返回的该组内容指纹比对，不一致返回 409
///   （A2A「路由配置已在其他位置修改，请刷新后重试」）。
/// - 兼容旧形状：请求体本身就是裸 `RoutingGroup`（无 `group` 键）—— 旧客户端
///   没有组指纹，按 AIGX 旧口径不加 CAS（文档化的有意偏差）。
#[derive(serde::Deserialize)]
#[serde(untagged)]
pub enum RoutingGroupPutBody {
    Save {
        #[serde(default)]
        id: Option<String>,
        group: RoutingGroup,
        revision: String,
    },
    Legacy(RoutingGroup),
}

/// PUT /api/routing/profiles/group/:id — 单组 upsert（同 id 替换，否则追加）。
///
/// body.id 为空时以路径 id 为准；两者都有且不一致则 400（防「改 A 写成 B」）。
/// `{group, revision}` 形状带组指纹 CAS，`revision` 失配返回 409。
pub async fn handle_put_routing_group(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<RoutingGroupPutBody>,
) -> Result<Json<Value>, (axum::http::StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let (mut group, body_id, expected_group_revision) = match body {
        RoutingGroupPutBody::Save {
            id: body_id,
            group,
            revision,
        } => (group, body_id, Some(revision)),
        RoutingGroupPutBody::Legacy(group) => (group, None, None),
    };
    if let Some(body_id) = body_id.filter(|value| !value.is_empty()) {
        if group.id.is_empty() {
            group.id = body_id;
        } else if group.id != body_id {
            return Err(super::common::error_response(
                &format!("body.id `{}` 与路径 id `{body_id}` 不一致", group.id),
                axum::http::StatusCode::BAD_REQUEST,
            ));
        }
    }
    if group.id.is_empty() {
        group.id = id.clone();
    }
    if group.id != id {
        return Err(super::common::error_response(
            &format!("body.id `{}` 与路径 id `{id}` 不一致", group.id),
            axum::http::StatusCode::BAD_REQUEST,
        ));
    }
    let (saved, revision, ()) = state
        .routing_policy
        .edit(
            None,
            |policy, _| {
                if let Some(expected) = expected_group_revision.as_deref() {
                    let current = routing_group_revision(policy.profiles.group(&id));
                    if current != expected {
                        return Err(super::common::error_response(
                            "路由配置已在其他位置修改，请刷新后重试；草稿未丢失",
                            StatusCode::CONFLICT,
                        ));
                    }
                }
                if policy.profiles.group(&id).is_none()
                    && policy.profiles.groups.len() >= caps::MAX_GROUPS
                {
                    return Err(super::common::error_response(
                        &format!("路由组数已达上限 {}", caps::MAX_GROUPS),
                        StatusCode::BAD_REQUEST,
                    ));
                }
                policy.profiles.upsert_group(group);
                Ok(())
            },
            |_| {},
        )
        .map_err(routing_write_error)?;
    let group = saved.profiles.group(&id).cloned();
    Ok(Json(json!({ "group": group, "revision": revision })))
}

/// DELETE /api/routing/profiles/group/:id — 删除组并连带清各档案层
/// `default_group` 悬空引用（`clearedDefaultGroupRefs` 回执清了几处）。
pub async fn handle_delete_routing_group(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, (axum::http::StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let (_, revision, refs_before) = state
        .routing_policy
        .edit(
            None,
            |policy, _| {
                let refs_before = policy.profiles.default_group_refs(&id);
                if !policy.profiles.remove_group(&id) {
                    return Err(super::common::error_response(
                        &format!("路由组 `{id}` 不存在"),
                        StatusCode::NOT_FOUND,
                    ));
                }
                Ok(refs_before)
            },
            |_| {},
        )
        .map_err(routing_write_error)?;
    Ok(Json(json!({
        "removed": id,
        "clearedDefaultGroupRefs": refs_before,
        "revision": revision,
    })))
}

/// POST /api/routing/preview 请求体（契约 §5：{model, needs, group_id}，另支持
/// 可选草稿 overlay 与「模拟首选失败」推演，均只在内存副本上生效、不落库）。
#[derive(Debug, Deserialize)]
pub struct RoutingPreviewRequest {
    pub model: String,
    #[serde(default)]
    pub needs: Option<RequestNeeds>,
    /// 显式指定路由组（契约 §6.1 第 1 环的预演形态；数据面的 Key 授权链
    /// 在后续步骤接入 —— 预演端点是管理面，不模拟 Key 白名单）。
    #[serde(default)]
    pub group_id: Option<String>,
    /// 未保存的路由组草稿：在内存副本 upsert 后按本组参与判定，不写存储。
    #[serde(default)]
    pub group: Option<RoutingGroup>,
    /// 未保存的档案草稿：默认覆盖到本次 `model` 的模型层；`profile_scope = "global"`
    /// 时覆盖全局层。不写存储。
    #[serde(default)]
    pub profile: Option<RoutingProfile>,
    #[serde(default, rename = "profile_scope", alias = "profileScope")]
    pub profile_scope: Option<String>,
    /// 模拟首选失败：把本次候选序首位移入被挡列表（标 simulated），看备选接管结果。
    #[serde(default, rename = "fail_first", alias = "failFirst")]
    pub fail_first: Option<bool>,
}

/// 纯函数：把 `ordered` 首项移入 `blocked`（附模拟标记），返回 `(模拟首选 id, 新首选 id)`。
fn apply_fail_first_simulation(
    ordered: &mut Vec<Value>,
    blocked: &mut Vec<Value>,
) -> (Option<String>, Option<String>) {
    if ordered.is_empty() {
        return (None, None);
    }
    let mut first = ordered.remove(0);
    let simulated_id = first.get("id").and_then(|v| v.as_str()).map(str::to_string);
    if let Some(obj) = first.as_object_mut() {
        obj.insert(
            "reason".to_string(),
            json!("模拟首选失败（仅预演推演，不改真实状态）"),
        );
        obj.insert("simulated".to_string(), json!(true));
    }
    blocked.push(first);
    let next_id = ordered
        .first()
        .and_then(|v| v.get("id"))
        .and_then(|v| v.as_str())
        .map(str::to_string);
    (simulated_id, next_id)
}

/// POST /api/routing/preview — 判定预演（复用 queue 的投影 helper 与数据面
/// 同一判定序列），比 GET /api/routing/queue 多支持 `group_id`、草稿 overlay、
/// `fail_first` 与逐字段 provenance 回显。
///
/// `needs` 与数据面同口径（#40 §1）：账号池下线后渠道级能力粗筛
/// （`channel_may_serve`）已随账号维度一并移除，`resolve_bridges_needs` 也
/// 不再消费 needs；字段保留只为兼容旧客户端的请求体，预演不做 needs 收窄。
pub async fn handle_routing_preview(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<RoutingPreviewRequest>,
) -> Result<Json<Value>, (axum::http::StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let model = body.model.trim();
    if model.is_empty() {
        return Err(super::common::error_response(
            "model 不能为空",
            axum::http::StatusCode::BAD_REQUEST,
        ));
    }
    // needs 仅保留在请求体形状里（反序列化兼容）；读取一次避免 dead_code。
    let _ = &body.needs;
    let has_draft = body.group.is_some() || body.profile.is_some();
    let mut policy = state.routing_policy.snapshot().as_ref().clone();
    let mut explicit_group = body
        .group_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    if let Some(draft_group) = body.group {
        let gid = draft_group.id.trim().to_string();
        if gid.is_empty() {
            return Err(super::common::error_response(
                "group.id 不能为空",
                axum::http::StatusCode::BAD_REQUEST,
            ));
        }
        policy.profiles.upsert_group(RoutingGroup {
            id: gid.clone(),
            ..draft_group
        });
        explicit_group = Some(gid);
    }
    if let Some(draft_profile) = body.profile {
        if body.profile_scope.as_deref() == Some("global") {
            policy.profiles.global = draft_profile;
        } else {
            policy
                .profiles
                .models
                .insert(model.to_string(), draft_profile);
        }
    }
    policy.profiles.validate().map_err(|err| {
        super::common::error_response(
            &format!("预演草稿不合法：{err}"),
            axum::http::StatusCode::BAD_REQUEST,
        )
    })?;

    let group_id = explicit_group.as_deref();
    // 与数据面 / queue 完全同一判定序列（#31 教训：预演不造第二套）
    let profile = crate::channel::routing_policy::resolve_profile(
        &policy,
        model,
        &state.model_mapper,
        group_id,
    );
    let selection = crate::api::openai::preview_request_candidates(
        &state,
        model,
        &state.model_mapper.resolve_chain(model),
        profile.strategy,
        &policy,
    );
    let plan = crate::channel::routing_policy::plan_route(&policy, &profile, &selection.candidates);
    let breaker_map = state.channel_store.circuit_breaker().get_status_map();
    let (mut ordered_json, mut blocked_json) =
        queue_projection(&policy, &profile, &selection, &plan, &breaker_map);

    let fail_first = body.fail_first.unwrap_or(false);
    let (simulated_first_id, next_after_fail_id) = if fail_first {
        apply_fail_first_simulation(&mut ordered_json, &mut blocked_json)
    } else {
        (None, None)
    };
    let picked_id = if fail_first {
        next_after_fail_id
    } else {
        plan.first().map(|c| c.id.clone())
    };
    let preview_state_str = if fail_first && ordered_json.is_empty() {
        "filtered_by_profile"
    } else {
        preview_state(&selection, &plan)
    };

    Ok(Json(json!({
        "model": model,
        "requestedGroupId": group_id,
        "profilesEnabled": policy.enabled,
        "draftApplied": has_draft,
        "simulatedFailFirst": fail_first,
        "simulatedFirstId": simulated_first_id,
        "resolved": {
            "strategy": profile.strategy,
            "sticky": profile.sticky,
            "priority": profile.priority,
            "needs": profile.needs,
            "defaultGroup": profile.default_group,
            "scope": profile.scope,
            "sortRules": profile.sort_rules,
            "provenance": profile.provenance,
            "appliedLayers": profile.provenance.applied_layers(),
        },
        "previewState": preview_state_str,
        "pickedId": picked_id,
        "ordered": ordered_json,
        "blocked": blocked_json,
        "skipped": plan.skipped,
    })))
}

#[cfg(test)]
mod tests {
    use super::*;

    use crate::channel::routing_policy::{
        AccountSortRule, RoutingMember, RoutingProfile, RoutingScope, SortDir,
    };

    #[test]
    fn prune_dangling_group_refs_clears_only_removed_groups() {
        let mut profiles = RoutingProfiles {
            global: RoutingProfile {
                default_group: Some("gone".to_string()),
                ..RoutingProfile::default()
            },
            groups: vec![RoutingGroup {
                id: "keep".to_string(),
                name: "keep".to_string(),
                model: String::new(),
                strategy: None,
                sticky: None,
                priority: None,
                description: String::new(),
                members: Vec::new(),
            }],
            ..RoutingProfiles::default()
        };
        profiles.models.insert(
            "m1".to_string(),
            RoutingProfile {
                default_group: Some("keep".to_string()),
                ..RoutingProfile::default()
            },
        );
        profiles.models.insert(
            "m2".to_string(),
            RoutingProfile {
                default_group: Some("gone".to_string()),
                ..RoutingProfile::default()
            },
        );
        prune_dangling_group_refs(&mut profiles);
        assert_eq!(profiles.global.default_group, None);
        assert_eq!(profiles.models["m1"].default_group.as_deref(), Some("keep"));
        assert_eq!(profiles.models["m2"].default_group, None);
    }

    #[test]
    fn fail_first_simulation_moves_first_to_blocked_and_picks_backup() {
        let mut ordered = vec![
            json!({"id": "ch-a", "name": "A"}),
            json!({"id": "ch-b", "name": "B"}),
        ];
        let mut blocked = vec![json!({"id": "ch-x", "reason": "冷却中"})];
        let (sim, next) = apply_fail_first_simulation(&mut ordered, &mut blocked);
        assert_eq!(sim.as_deref(), Some("ch-a"));
        assert_eq!(next.as_deref(), Some("ch-b"));
        assert_eq!(ordered.len(), 1);
        assert_eq!(blocked.len(), 2);
        assert_eq!(blocked[1]["id"], json!("ch-a"));
        assert_eq!(blocked[1]["simulated"], json!(true));
        // 空候选不伪造失败项。
        let mut empty: Vec<Value> = Vec::new();
        let (sim_empty, next_empty) = apply_fail_first_simulation(&mut empty, &mut blocked);
        assert_eq!(sim_empty, None);
        assert_eq!(next_empty, None);
        assert_eq!(blocked.len(), 2);
    }

    #[test]
    fn guarded_sticky_id_requires_exactly_two_clean_components() {
        assert_eq!(
            parse_guarded_sticky_id("session\u{1f}model"),
            Some(("session", "model"))
        );
        assert_eq!(
            parse_guarded_sticky_id("session\u{1f}model\u{1f}extra"),
            None
        );
        assert_eq!(parse_guarded_sticky_id("session\u{1f}"), None);
        assert_eq!(parse_guarded_sticky_id("session\n\u{1f}model"), None);
    }

    fn store() -> crate::channel::routing_policy::RoutingPolicyStore {
        crate::channel::routing_policy::RoutingPolicyStore::in_memory(RoutingPolicy::default())
    }

    /// 组保存请求体：A2A `GroupSave`（`{group, revision}`）带组指纹 CAS，
    /// 旧裸 `RoutingGroup` 形状保持可用（不 CAS）。
    #[test]
    fn group_put_body_parses_a2a_shape_and_legacy_shape() {
        let save = serde_json::from_value::<RoutingGroupPutBody>(json!({
            "id": "g1",
            "revision": "abc",
            "group": { "id": "g1", "name": "快速组", "model": "", "members": [] },
        }))
        .expect("A2A GroupSave 形状可解析");
        match save {
            RoutingGroupPutBody::Save {
                id,
                group,
                revision,
            } => {
                assert_eq!(id.as_deref(), Some("g1"));
                assert_eq!(group.id, "g1");
                assert_eq!(revision, "abc");
            }
            RoutingGroupPutBody::Legacy(_) => panic!("应识别为 GroupSave 形状"),
        }

        let legacy = serde_json::from_value::<RoutingGroupPutBody>(json!({
            "id": "g1", "name": "", "model": "", "members": [],
        }))
        .expect("旧裸组形状仍可解析");
        match legacy {
            RoutingGroupPutBody::Legacy(group) => assert_eq!(group.id, "g1"),
            RoutingGroupPutBody::Save { .. } => panic!("无 group 键应识别为旧形状"),
        }
    }

    /// 组指纹 CAS（对齐 A2A `routing_groups::save` 的 revision 比对）：
    /// 指纹失配 → 409 且草稿不动；指纹匹配 → 落盘；从未存在的组用
    /// `newRevision` 指纹（空内容）即可新增。
    #[test]
    fn group_put_revision_cas_rejects_stale_and_accepts_matching() {
        let policy_store = store();
        let draft = group("g1", Vec::new());
        let initial_revision = routing_group_revision(Some(&draft));

        // 辅助：按 handler 的内联闭包逻辑跑一次 CAS 写入。
        let put = |expected: Option<&str>, group: RoutingGroup| {
            policy_store
                .edit(
                    None,
                    |policy, _| {
                        if let Some(expected) = expected {
                            if routing_group_revision(policy.profiles.group(&group.id)) != expected
                            {
                                return Err::<(), _>(super::super::common::error_response(
                                    "路由配置已在其他位置修改，请刷新后重试；草稿未丢失",
                                    StatusCode::CONFLICT,
                                ));
                            }
                        }
                        policy.profiles.upsert_group(group);
                        Ok(())
                    },
                    |_| {},
                )
                .map_err(routing_write_error)
                .map(|(saved, _, ())| saved)
        };

        // 新建：指纹 = 空内容指纹
        put(Some(&routing_group_revision(None)), draft.clone()).expect("新增组指纹匹配");
        assert!(policy_store.snapshot().profiles.group("g1").is_some());

        // 改内容：用旧指纹（当前组内容的指纹）改一次成功
        let mut renamed = draft.clone();
        renamed.name = "改名后".into();
        put(Some(&initial_revision), renamed.clone()).expect("指纹匹配应成功");
        assert_eq!(
            policy_store.snapshot().profiles.group("g1").unwrap().name,
            "改名后"
        );

        // 没刷新又用同一指纹改 → 409，草稿未应用
        let mut stale = draft.clone();
        stale.name = "并发改名".into();
        let err = put(Some(&initial_revision), stale).expect_err("旧指纹必须冲突");
        assert_eq!(err.0, StatusCode::CONFLICT);
        let after = policy_store
            .snapshot()
            .profiles
            .group("g1")
            .cloned()
            .unwrap();
        assert_eq!(after.name, "改名后", "冲突时不得覆盖当前内容");
    }

    #[test]
    fn preview_projection_distinguishes_missing_unavailable_and_profile_exclusions() {
        use crate::channel::routing_policy::{plan_route, ResolvedProfile};
        use std::sync::Arc;
        let dir = tempfile::tempdir().unwrap();
        let model_mapper = crate::model::ModelMapper::new(Arc::new(
            crate::storage::FileStore::new(dir.path().to_path_buf()),
        ));
        let policy = RoutingPolicy {
            enabled: true,
            ..RoutingPolicy::default()
        };
        let mut profile: ResolvedProfile =
            crate::channel::routing_policy::resolve_profile(&policy, "m", &model_mapper, None);
        let mut selection = crate::channel::PreviewChannelSelection {
            candidates: Vec::new(),
            excluded: Vec::new(),
            has_model_match: false,
        };
        let plan = plan_route(&policy, &profile, &selection.candidates);
        assert_eq!(preview_state(&selection, &plan), "not_declared");
        selection.has_model_match = true;
        let plan = plan_route(&policy, &profile, &selection.candidates);
        assert_eq!(preview_state(&selection, &plan), "unavailable");

        let ch: Channel = serde_json::from_value(json!({
            "id": "fixture",
            "name": "Fixture",
            "channel_type": "openai_compatible",
        }))
        .unwrap();
        selection.candidates.push(Arc::new(ch));
        let plan = plan_route(&policy, &profile, &selection.candidates);
        assert_eq!(preview_state(&selection, &plan), "available");
        profile
            .scope
            .disabled_providers
            .push("openai_compatible".into());
        let plan = plan_route(&policy, &profile, &selection.candidates);
        assert_eq!(preview_state(&selection, &plan), "filtered_by_profile");
        let (ordered, blocked) =
            queue_projection(&policy, &profile, &selection, &plan, &Default::default());
        assert!(ordered.is_empty());
        assert_eq!(blocked.len(), 1);
        assert_eq!(blocked[0]["reasonCode"], "provider_disabled");
    }

    /// 造一个路由组（strategy/sticky 缺省 = 继承上层，三态语义）。
    fn group(id: &str, members: Vec<RoutingMember>) -> RoutingGroup {
        RoutingGroup {
            id: id.to_string(),
            name: String::new(),
            model: String::new(),
            strategy: None,
            sticky: None,
            description: String::new(),
            priority: None,
            members,
        }
    }

    /// 造一份超限档案（每种形态只超一个维度，其余合规；纯构造，无字段重赋）。
    fn over_limit(kind: &str) -> RoutingProfiles {
        match kind {
            "models" => RoutingProfiles {
                models: (0..=caps::MAX_MODELS)
                    .map(|i| (format!("m{i}"), RoutingProfile::default()))
                    .collect(),
                ..RoutingProfiles::default()
            },
            "groups" => RoutingProfiles {
                groups: (0..=caps::MAX_GROUPS)
                    .map(|i| group(&format!("g{i}"), Vec::new()))
                    .collect(),
                ..RoutingProfiles::default()
            },
            "providers" => RoutingProfiles {
                global: RoutingProfile {
                    scope: Some(RoutingScope {
                        providers: (0..=caps::MAX_PROVIDERS).map(|i| format!("p{i}")).collect(),
                        ..Default::default()
                    }),
                    ..RoutingProfile::default()
                },
                ..RoutingProfiles::default()
            },
            "accounts" => RoutingProfiles {
                groups: vec![group(
                    "g",
                    vec![RoutingMember {
                        provider: "openai".to_string(),
                        model: "m".to_string(),
                        included: true,
                        accounts: (0..=caps::MAX_ACCOUNTS).map(|i| format!("a{i}")).collect(),
                        account_order_mode: None,
                        account_scope: None,
                        excluded_accounts: Vec::new(),
                    }],
                )],
                ..RoutingProfiles::default()
            },
            "sort_rules" => RoutingProfiles {
                global: RoutingProfile {
                    sort_rules: Some(vec![
                        AccountSortRule::Added { dir: SortDir::Desc },
                        AccountSortRule::Expires { dir: SortDir::Asc },
                        AccountSortRule::Balance { dir: SortDir::Desc },
                    ]),
                    ..RoutingProfile::default()
                },
                ..RoutingProfiles::default()
            },
            other => unreachable!("未知超限形态 {other}"),
        }
    }

    /// #40 §3 硬要求：五个维度超限一律拒绝（400），且**现值不被改坏**。
    #[test]
    fn replace_routing_profiles_rejects_over_limit_and_keeps_current() {
        let store = store();
        // 先放一份合法现值，验证失败时原样保留（copy-on-write 不得半途污染）
        store
            .update(RoutingPolicy {
                enabled: true,
                profiles: RoutingProfiles {
                    global: RoutingProfile {
                        strategy: Some(RouteStrategy::Ranked),
                        ..RoutingProfile::default()
                    },
                    ..RoutingProfiles::default()
                },
                ..RoutingPolicy::default()
            })
            .unwrap();

        for kind in ["models", "groups", "providers", "accounts", "sort_rules"] {
            let err = replace_routing_profiles(&store, Some(over_limit(kind)), None)
                .expect_err("超限必须拒绝写入");
            assert_eq!(
                err.0,
                axum::http::StatusCode::BAD_REQUEST,
                "{kind} 映射 400"
            );
            assert!(
                err.1 .0["error"]
                    .as_str()
                    .unwrap_or_default()
                    .contains("超限"),
                "{kind} 的报错应含「超限」：{}",
                err.1 .0
            );
            // 现值原样：enabled / strategy 保留、档案数不变
            let snap = store.snapshot();
            assert!(snap.enabled, "拒绝写入不得波及 enabled");
            assert_eq!(snap.profiles.global.strategy, Some(RouteStrategy::Ranked));
            assert!(snap.profiles.models.is_empty());
            assert!(snap.profiles.groups.is_empty());
        }
    }

    /// #40 §3 写入分工闸门：本端点只换 profiles 本体，**enabled 保持原值**
    /// （update 是整份替换，漏掉读-改-写就会把总开关冲掉）。
    #[test]
    fn replace_routing_profiles_swaps_body_and_keeps_enabled() {
        let store = store();
        store
            .update(RoutingPolicy {
                enabled: true,
                profiles: RoutingProfiles {
                    groups: vec![group("old", Vec::new())],
                    ..RoutingProfiles::default()
                },
                ..RoutingPolicy::default()
            })
            .unwrap();

        let mut next = RoutingProfiles::default();
        next.models.insert(
            "gpt-4o".to_string(),
            RoutingProfile {
                strategy: Some(RouteStrategy::RoundRobin),
                ..RoutingProfile::default()
            },
        );
        let (out, _) = replace_routing_profiles(&store, Some(next), None).unwrap();
        assert!(out.enabled, "enabled 不是本端点的写入口，必须保留现值");
        assert!(out.profiles.groups.is_empty(), "整份替换：旧组不残留");
        assert_eq!(
            out.profiles.models.get("gpt-4o").map(|p| p.strategy),
            Some(Some(RouteStrategy::RoundRobin))
        );
        // 快照热更：下一次 snapshot() 读到的就是新档案
        assert!(store.snapshot().profiles.models.contains_key("gpt-4o"));
    }

    /// #40 §3 缺省语义（契约口径：提供哪份改哪份）：请求不带 profiles
    /// （`None`）= 什么都不改，既不清空也不动 enabled。
    #[test]
    fn replace_routing_profiles_absent_profiles_keeps_current() {
        let store = store();
        store
            .update(RoutingPolicy {
                enabled: true,
                profiles: RoutingProfiles {
                    groups: vec![group("old", Vec::new())],
                    ..RoutingProfiles::default()
                },
                ..RoutingPolicy::default()
            })
            .unwrap();
        let (out, _) = replace_routing_profiles(&store, None, None).unwrap();
        assert!(out.enabled);
        assert_eq!(out.profiles.groups.len(), 1);
        assert_eq!(out.profiles.groups[0].id, "old");
    }
    #[test]
    fn versioned_profile_save_conflicts_with_a_sibling_edit() {
        let store = store();
        let (_, old_rev) = store.versioned_snapshot();
        store
            .edit(
                None,
                |policy, _| {
                    policy.enabled = true;
                    Ok::<(), std::convert::Infallible>(())
                },
                |_| {},
            )
            .unwrap();
        let err =
            replace_routing_profiles(&store, Some(RoutingProfiles::default()), Some(&old_rev))
                .expect_err("stale save");
        assert_eq!(err.0, StatusCode::CONFLICT);
        assert!(store.snapshot().enabled);
        assert!(store.history().1.is_none());
    }

    #[test]
    fn profile_restore_is_bounded_version_checked_and_durable() {
        let temp = tempfile::TempDir::new().unwrap();
        let files = Arc::new(crate::storage::FileStore::new(temp.path().to_owned()));
        let original = RoutingPolicy {
            enabled: true,
            strategy: RouteStrategy::Ranked,
            ..Default::default()
        };
        // Legacy on-disk shape has no revision metadata.
        files
            .put(
                crate::channel::routing_policy::ROUTING_POLICY_KEY,
                &original,
            )
            .unwrap();
        let store = RoutingPolicyStore::with_store(files.clone());
        let (_, first_rev) = store.versioned_snapshot();
        let mut profiles = RoutingProfiles::default();
        profiles.global.strategy = Some(RouteStrategy::RoundRobin);
        let (_, second_rev) =
            replace_routing_profiles(&store, Some(profiles.clone()), Some(&first_rev)).unwrap();
        let store = RoutingPolicyStore::with_store(files);
        assert_eq!(store.versioned_snapshot().1, second_rev);
        assert_eq!(store.history().1.unwrap().revision, first_rev);
        // Both mismatch forms must leave the current snapshot and undo slot intact.
        for (expected_revision, target_revision) in [
            (first_rev.clone(), first_rev.clone()),
            (second_rev.clone(), second_rev.clone()),
        ] {
            let err = restore_routing_profiles(
                &store,
                RoutingProfilesRestore {
                    expected_revision,
                    target_revision,
                },
            )
            .unwrap_err();
            assert_eq!(err.0, StatusCode::CONFLICT);
        }
        let (restored, new_rev) = restore_routing_profiles(
            &store,
            RoutingProfilesRestore {
                expected_revision: second_rev.clone(),
                target_revision: first_rev.clone(),
            },
        )
        .unwrap();
        assert_ne!(
            new_rev, first_rev,
            "restoring content must not restore its old token"
        );
        assert_eq!(*restored, original, "restore must not change base settings");
        let (_, previous) = store.history();
        let previous = previous.unwrap();
        assert_eq!(previous.revision, second_rev);
        assert_eq!(
            previous.profiles, profiles,
            "restoring preserves an undo of the restore"
        );
    }

    #[test]
    fn sticky_total_reports_filtered_matches_only_when_a_query_is_present() {
        assert_eq!(sticky_reported_total(12, false, 12), 12);
        assert_eq!(sticky_reported_total(12, true, 3), 3);
        assert_eq!(sticky_reported_total(0, true, 0), 0);
    }

    #[test]
    fn only_one_writer_can_commit_the_same_base_revision() {
        let store = store();
        let (_, revision) = store.versioned_snapshot();
        let write = |strategy| {
            let mut profiles = RoutingProfiles::default();
            profiles.global.strategy = Some(strategy);
            replace_routing_profiles(&store, Some(profiles), Some(&revision)).map_err(|err| err.0)
        };
        let results = std::thread::scope(|scope| {
            let one = scope.spawn(|| write(RouteStrategy::RoundRobin));
            let two = scope.spawn(|| write(RouteStrategy::Ranked));
            [one.join().unwrap(), two.join().unwrap()]
        });
        assert_eq!(results.iter().filter(|result| result.is_ok()).count(), 1);
        assert_eq!(
            results
                .iter()
                .filter(|result| matches!(result, Err(StatusCode::CONFLICT)))
                .count(),
            1
        );
    }
}
