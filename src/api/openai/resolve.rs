use axum::{
    http::{HeaderMap, StatusCode},
    Json,
};

use super::*;
use crate::api::common::extract_api_key_bearer_first as extract_api_key;
use crate::api::common::extract_client_ip;
use crate::bridge::Bridge;
use crate::channel::routing_policy::RequestNeeds;
use crate::model::capability::CapabilityMask;
use serde_json::Value;
use std::sync::Arc;

// ── Phase1-B 路由回放捕获 ───────────────────────────────────────────
//
// 性能约束（Phase1 红线，逐条对齐 verifier 审查基线）：
// - 捕获结构是栈上小 Vec，落库**复用 LogOp::Request → LogWriter 既有异步
//   有界队列**（满队列丢弃不阻塞），不新增任何 IO 路径或全局锁；
// - 过滤原因用常量码（&'static str），**无逐候选 String 格式化**；每过滤
//   一个渠道仅一次 channel_id 克隆，规模 O(渠道数)、大小有界；
// - 开关关闭（`route_replay_enabled()==false`）时调用方传 None，零分配。

/// resolve 层过滤原因码（前端按码映射文案；运行期 failover 的原因沿用
/// chat/anthropic 记录点已有的人类可读文案，两者键空间不重叠）
pub const REASON_MODEL_RULES_DISABLED: &str = "model_rules_disabled";
pub const REASON_KEY_PROVIDER_NOT_ALLOWED: &str = "key_provider_not_allowed";
/// Hub 兜底（`hub:<provider>`）被 Key 的 provider 白名单明确排除。
///
/// 第一级渠道候选已按 `allowed_providers` 过滤，兜底若绕过它，就会把 Key
/// 明确不要的供应商（如 cloudflare）悄悄打上去——这是白名单绕过，不是
/// 「紧急放行」。此原因码让被压下的兜底在 route_replay 回放里可解释。
pub const REASON_HUB_PROVIDER_NOT_ALLOWED: &str = "hub_provider_not_allowed";
/// Hub 兜底没有可用凭证（账号池为空且未配置 `cf_binding_key`，也未显式
/// 允许匿名调用）：不追加候选——空 key 的匿名调用只会换来上游 401，
/// 并把真实错误（404/503/冷却）掩盖成「客户端 key 错」。
pub const REASON_HUB_NOT_CONFIGURED: &str = "hub_not_configured";
/// 模型由启用渠道声明（`model_declared_by_channel`），按 Keep 规则剔除
/// 仅 Hub 的兜底候选：真实渠道的错误必须原样浮出，不能被打到一个
/// 不服务该模型的 Hub 上。
pub const REASON_HUB_DECLARED_BY_CHANNEL: &str = "hub_suppressed_model_declared";
/// 插件渠道有声明但宿主未接管（未安装/未启用/崩溃退避）：候选被跳过，
/// 不再静默落到 Hub 兜底（A3）。
pub const REASON_PLUGIN_HOST_MISSING: &str = "plugin_host_missing";
/// Vertex 渠道的服务账号 JSON 解析失败（A4）：候选无法构造，显式归因。
pub const REASON_VERTEX_SA_INVALID: &str = "vertex_service_account_invalid";
/// Hub 兜底被全局配置开关关闭（`hub_fallback_enabled = false`，审计 P1-3）。
///
/// 只影响**无渠道兜底**：模型由启用渠道声明时的 Keep 规则最优先，第一级
/// CF 渠道与 Key 显式允许 cloudflare 的渠道候选都不经过本门禁。
pub const REASON_HUB_DISABLED_BY_CONFIG: &str = "hub_disabled_by_config";

/// 全局别名解析后的「选路模型」（上游真名）。
///
/// **只用于选路**（候选渠道/model_rules/provider 门禁/亲和键）——入口的
/// 鉴权、分组、入口计价、billing.requested_model 与 `log.origin_model`
/// 必须继续使用用户请求的 origin 名，绝不覆写。
///
/// **链式解析（F3）**：`a→b→c` 追到链尾 `c`（带环检测），与渠道级映射
/// （`resolve_channel_mapping` 的递归链式）同深度；出站名
/// （`resolve_upstream_model`）走同一方法，保证「选路键 == 实际发送名」。
///
/// 仅应用全局条目（`provider = None`）：数据面没有「家」上下文，
/// `channel_type` 不是 provider id；provider 维度映射（`resolve_for`）
/// 是管理面能力，本修复**不接线**（生产无真实条目，接线会扩大风险面；
/// 若将来接线，应在 `AccountBridge` 按账号真实 provider 应用）。
pub(crate) fn routing_model_for(mapper: &crate::model::ModelMapper, model: &str) -> String {
    mapper.resolve_chain(model)
}

/// 全局调度下的候选保留规则（纯函数，与 `agent/llm.rs` 共用）。
///
/// 模型由渠道声明时，只保留真实渠道候选（`has_channel=true`），剔除 Hub
/// 兜底候选（无渠道）；模型未由任何渠道声明时（仅全局映射，可能确由 Hub
/// 服务），兜底候选照常保留。
pub(crate) fn keep_global_candidate(has_channel: bool, declared_by_channel: bool) -> bool {
    !declared_by_channel || has_channel
}

/// Hub 兜底后端是否真的可用（纯判据，供选路与单测共用）。
///
/// 两道来源任一可用即可：cf-ai-gw 账号池非空，或兜底 Worker 配了凭证
///（或显式开启匿名调用）。空 key 且无账号 = 追加候选只会得到上游 401。
pub(crate) fn hub_backend_available(has_active_accounts: bool, fallback_configured: bool) -> bool {
    has_active_accounts || fallback_configured
}

/// 一次转发的路由捕获（`route_replay` 开关开启时才有实例）。
#[derive(Default)]
pub(crate) struct RouteCapture {
    /// resolve 层被过滤的渠道（未进 failover 循环；运行期 failover 的
    /// 过滤由 chat/anthropic 记录点另行并入 log.filtered_channels）。
    /// 上限 [`crate::log::ROUTE_REPLAY_MAX_FILTERED`]（#26），超出转计数。
    pub filtered: Vec<crate::log::FilteredChannel>,
    /// filtered 被截断的条数（不静默丢）
    pub filtered_truncated: usize,
    /// 选路那一刻的策略快照
    pub config: Option<crate::log::RouteConfigSnapshot>,
    /// 逐次上游尝试明细（#32「执行时间线」）：failover 循环里每次真实
    /// 上游调用一条，行数有界（超出转 [`Self::attempts_truncated`]）。
    pub attempts: Vec<crate::log::AttemptDetail>,
    /// attempts 被截断的条数（不静默丢）
    pub attempts_truncated: usize,
    /// 逐账号跳过明细缓冲：账号型渠道的 AccountBridge 选号时按渠道分组填充，
    /// 调用方记录日志时 drain。请求本地（同请求多账号渠道共享）。
    pub account_buf: Arc<std::sync::Mutex<Vec<crate::log::AccountSkipGroup>>>,
}

impl RouteCapture {
    pub fn new() -> Self {
        Self::default()
    }

    fn push_filtered(&mut self, channel_id: &str, reason: &'static str) {
        if self.filtered.len() >= crate::log::ROUTE_REPLAY_MAX_FILTERED {
            self.filtered_truncated += 1;
            return;
        }
        self.filtered.push(crate::log::FilteredChannel {
            channel_id: channel_id.to_string(),
            reason: reason.to_string(),
        });
    }

    /// 追加一条尝试明细（#32；行数有界，超出转计数——不静默丢）。
    /// 错误摘要截断 300 字符（对齐 agent/llm 的错误截断口径）。
    pub(crate) fn push_attempt(&mut self, detail: crate::log::AttemptDetail) {
        if self.attempts.len() >= crate::log::ROUTE_REPLAY_MAX_ATTEMPTS {
            self.attempts_truncated += 1;
            return;
        }
        let mut detail = detail;
        if let Some(err) = detail.error.take() {
            detail.error = Some(err.chars().take(300).collect());
        }
        self.attempts.push(detail);
    }
}

/// 尝试明细的 `provider` 字段取值（与 `RequestLog.provider` **同口径**）。
///
/// 口径单点在 [`crate::log::provider_label_for_channel`]：渠道型取协议族、
/// 账号池型取该渠道下首个非空账号 `provider`。这里只负责补「没有渠道引用」
/// 的那一档 —— Hub 兜底候选是 `(bridge, None, None)`，`ch_ref` 为 `None`，
/// 直接 `unwrap_or_default()` 会把 provider 写成空串，排障时会被误判成
/// 「供应商返回空」（见 `bridge::hub_fallback` 模块头），故用 bridge 自报
/// 身份（如 `hub:cloudflare`）兜底。
///
/// `state`：只为账号型渠道的「家」反查（`AccountSessionStore::provider_for_channel`，
/// O(1) 索引）；非账号型渠道连哈希查找都不做。
pub(crate) fn attempt_provider(
    state: &AppState,
    ch_ref: Option<&crate::channel::Channel>,
    bridge: &dyn crate::bridge::Bridge,
) -> String {
    match ch_ref {
        Some(channel) => {
            let account_provider = (channel.channel_type == crate::channel::ChannelType::Account)
                .then(|| state.account_sessions.provider_for_channel(&channel.id))
                .flatten();
            crate::log::provider_label_for_channel(
                channel.channel_type,
                account_provider.as_deref(),
            )
        }
        None => bridge.name().to_string(),
    }
}

/// 按渠道 ID 反查供应商（写请求日志时用：那一层手上通常只剩 `channel_id`）。
///
/// `None` = 没有渠道（Hub 兜底 / 选路前就失败）→ 调用方不要填 provider。
/// 渠道存在但已不在库里（日志写的这一刻渠道刚被删）同样返回 `None` ——
/// 这是**如实留白**，不猜一个曾经的值：把一个已删渠道的旧协议族写进日志，
/// 读侧无法与「当时确实是这一家」区分。
///
/// 账号型渠道的「家」走 [`crate::account_session::AccountSessionStore::provider_for_channel`]
/// 的 O(1) 索引，不逐条扫账号表。
pub(crate) fn provider_of_channel_id(state: &AppState, channel_id: &str) -> Option<String> {
    let channel = state.channel_store.get(channel_id)?;
    let account_provider = if channel.channel_type == crate::channel::ChannelType::Account {
        state.account_sessions.provider_for_channel(&channel.id)
    } else {
        None
    };
    Some(crate::log::provider_label_for_channel(
        channel.channel_type,
        account_provider.as_deref(),
    ))
}

/// 验证 API Key 并执行全部鉴权检查（状态/过期/模型白名单/额度/IP）。
///
/// 参照 new-api token.go 的校验逻辑。返回 `Arc<ApiKey>` 共享引用供计费使用
/// （鉴权路径不再每请求深拷贝整份 ApiKey）。
///
/// **用量限额**：本函数只做只读鉴权，不预占 Key 用量额度。真实模型调用入口
/// 必须改用 [`verify_api_key_for_call`]（额外核对并预占用量限额）；只读查询
/// （`/v1/models`、`count_tokens`、管理面探测）继续走本函数。
pub(crate) fn verify_api_key_full(
    state: &AppState,
    headers: &HeaderMap,
    model: &str,
) -> Result<Arc<crate::api::auth::ApiKey>, (StatusCode, Json<Value>)> {
    let (key_obj, _lease) = verify_api_key_full_with_lease(state, headers, model, false)?;
    Ok(key_obj)
}

/// 鉴权结果：API Key 本体 + 可选的用量限额租约。
///
/// 租约必须在整个请求生命周期内持有（流式端点需随流存活），Drop 时自动
/// 释放在途占额，故它与 Key 一起返回。
pub(crate) type VerifiedKeyWithLease = (
    Arc<crate::api::auth::ApiKey>,
    Option<crate::key_usage::KeyUsageLease>,
);

/// 鉴权失败的错误体（OpenAI 错误形状 + HTTP 状态码）。
pub(crate) type KeyVerifyError = (StatusCode, Json<Value>);

/// 真实模型调用入口的鉴权：在完整鉴权通过后核对并预占该 Key 的用量限额。
///
/// 返回的 [`crate::key_usage::KeyUsageLease`] 必须在整个请求生命周期内持有
/// （流式端点需随流存活），Drop 时自动释放在途占额。
pub(crate) fn verify_api_key_for_call(
    state: &AppState,
    headers: &HeaderMap,
    model: &str,
) -> Result<VerifiedKeyWithLease, KeyVerifyError> {
    verify_api_key_full_with_lease(state, headers, model, true)
}

fn verify_api_key_full_with_lease(
    state: &AppState,
    headers: &HeaderMap,
    model: &str,
    enforce_usage: bool,
) -> Result<VerifiedKeyWithLease, KeyVerifyError> {
    let key = extract_api_key(headers).ok_or_else(|| {
        openai_error_response("auth_error", "Missing API key", StatusCode::UNAUTHORIZED)
    })?;
    let ip = extract_client_ip(headers);
    // 全局 IP 过滤（批次3）：白名单/黑名单优先于 token 级校验
    if let Some(ip_str) = ip.as_deref() {
        if let Err(ip_err) = crate::ip::check_ip(&state.ip_filter.get(), ip_str) {
            return Err(openai_error_response(
                "ip_blocked",
                &ip_err.to_string(),
                StatusCode::FORBIDDEN,
            ));
        }
    }
    // B22：按结构化错误变体映射状态码，取代原先的 msg.contains(...) 文本匹配
    let key_obj = state
        .api_key_store
        .validate_request(&key, model, ip.as_deref())
        .map_err(|e| {
            use crate::api::auth::ApiKeyError;
            let status = match e {
                // 凭证本身无效：401
                ApiKeyError::Invalid | ApiKeyError::Disabled => StatusCode::UNAUTHORIZED,
                // 凭证有效但无权限/过期/超额：403
                ApiKeyError::Expired
                | ApiKeyError::ModelNotAllowed(_)
                | ApiKeyError::QuotaExhausted
                | ApiKeyError::UserQuotaExhausted
                | ApiKeyError::IpNotAllowed(_) => StatusCode::FORBIDDEN,
            };
            openai_error_response("auth_error", &e.to_string(), status)
        })?;
    // 撤销闸（model_key_source）：权威已发布时，要求 Key 仍是当前代有效 Key。
    // 未发布（未初始化）时放行，保持既有行为。
    if !crate::model_key_source::check_current(&key) {
        return Err(openai_error_response(
            "auth_error",
            "API key has been revoked",
            StatusCode::UNAUTHORIZED,
        ));
    }
    // P1-2：绑定用户余额预检下沉到此处（本层有订阅库与定价上下文）。
    // 钱包 > 0、模型免费、活跃订阅池有可用额度三者任一成立即放行——
    // 旧实现只看钱包，钱包被订阅购买扣光的用户 100% 403，免费模型也 403。
    if !user_balance_allows_call(state, &key_obj, Some(model)) {
        return Err(openai_error_response(
            "auth_error",
            &crate::api::auth::ApiKeyError::UserQuotaExhausted.to_string(),
            StatusCode::FORBIDDEN,
        ));
    }
    let lease = if enforce_usage {
        check_usage_limit(&key_obj)?
    } else {
        None
    };
    Ok((key_obj, lease))
}

/// 绑定用户的余额预检（P1-2：带订阅/免费上下文）。
///
/// 返回 `true` = 放行。判定顺序：
/// 1. 未绑定用户 / 用户不存在 / 钱包仍 > 0 → 放行（保持旧行为）；
/// 2. 指定模型是 `price_type=free` → 放行（计费恒 0，`ensure_model_priced`
///    另行把关上架状态）；
/// 3. 有活跃订阅且订阅池仍可用（不限量订阅 `amount_total == 0`，或
///    `amount_used < amount_total`）→ 放行，由订阅扣费；
/// 4. 其余（钱包 0 且无订阅可兜）→ 拒绝。
///
/// `model = None`（列举/工具入口）只看订阅豁免。
pub(crate) fn user_balance_allows_call(
    state: &AppState,
    api_key: &crate::api::auth::ApiKey,
    model: Option<&str>,
) -> bool {
    if !state.api_key_store.bound_user_balance_exhausted(api_key) {
        return true;
    }
    if let Some(model) = model {
        // 价格可能配在对外名（origin）或映射后的上游名（target）任一侧：
        // 与 `resolve_priced_name` 的双名口径一致，任一侧为 free 都算免费。
        let mapped = state.model_mapper.resolve_chain(model);
        let free = state
            .pricing_store
            .get_price(model)
            .is_some_and(|price| price.is_free())
            || (mapped != model
                && state
                    .pricing_store
                    .get_price(&mapped)
                    .is_some_and(|price| price.is_free()));
        if free {
            return true;
        }
    }
    let Some(uid) = api_key.user_id.as_deref() else {
        return true;
    };
    let now = chrono::Utc::now().timestamp();
    state
        .subscription_store
        .find_active(uid, now)
        .iter()
        .any(|sub| sub.has_available_pool())
}

/// 核对并预占 Key 用量限额与并发上限；返回的租约需随请求持有。
///
/// 两个维度都从 `ApiKey` 本体读取：`max_concurrent` 缺省/0 = 不限并发，
/// 用量限额仍走旁路 KV（`key_usage::load_limit`）。即使两者都未配置，也返回
/// 一个租约以登记在途并发（管理面实时展示需要），Drop 时成对释放。
pub(crate) fn check_usage_limit(
    api_key: &crate::api::auth::ApiKey,
) -> Result<Option<crate::key_usage::KeyUsageLease>, (StatusCode, Json<Value>)> {
    let limit = crate::key_usage::load_limit(&api_key.id);
    let lease = crate::key_usage::check_and_reserve(
        &api_key.id,
        &api_key.name,
        limit.as_ref(),
        api_key.max_concurrent,
    )?;
    Ok(Some(lease))
}
/// 列举类端点（`/v1/models`）的鉴权：完整校验但跳过模型白名单。
pub(crate) fn verify_api_key_listing(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<Arc<crate::api::auth::ApiKey>, (StatusCode, Json<Value>)> {
    let key = extract_api_key(headers).ok_or_else(|| {
        openai_error_response("auth_error", "Missing API key", StatusCode::UNAUTHORIZED)
    })?;
    let ip = extract_client_ip(headers);
    if let Some(ip_str) = ip.as_deref() {
        if let Err(ip_err) = crate::ip::check_ip(&state.ip_filter.get(), ip_str) {
            return Err(openai_error_response(
                "ip_blocked",
                &ip_err.to_string(),
                StatusCode::FORBIDDEN,
            ));
        }
    }
    let key_obj = state
        .api_key_store
        .validate_listing(&key, ip.as_deref())
        .map_err(|e| {
            use crate::api::auth::ApiKeyError;
            let status = match e {
                ApiKeyError::Invalid | ApiKeyError::Disabled => StatusCode::UNAUTHORIZED,
                ApiKeyError::Expired
                | ApiKeyError::ModelNotAllowed(_)
                | ApiKeyError::QuotaExhausted
                | ApiKeyError::UserQuotaExhausted
                | ApiKeyError::IpNotAllowed(_) => StatusCode::FORBIDDEN,
            };
            openai_error_response("auth_error", &e.to_string(), status)
        })?;
    // P1-2：列举入口同样给订阅用户豁免（钱包 0 但有活跃订阅池可用的用户
    // 仍应能拉模型清单）。免费模型在此无意义（没有具体 model），只查订阅。
    if !user_balance_allows_call(state, &key_obj, None) {
        return Err(openai_error_response(
            "auth_error",
            &crate::api::auth::ApiKeyError::UserQuotaExhausted.to_string(),
            StatusCode::FORBIDDEN,
        ));
    }
    Ok(key_obj)
}
/// 根据模型名解析提供商并获取全部候选 Bridge（B06：渠道 failover）。
///
/// 调度逻辑（参照 aisix dispatch_two_tier + new-api channel 选取）：
/// 1. 先查 ChannelStore 是否有支持该 model 的 openai_compatible/anthropic 渠道 → 动态构造 Bridge
/// 2. 回退到 Hub 专用提供商（cloudflare）
///
/// 返回按 priority/weight 排序的候选列表（bridge, channel_id），
/// 调用方依次尝试：失败（上游可重试错误）时切换下一个渠道。
///
/// 阶段2：`resolve_bridges_with_affinity` 在此之上叠加 session 粘性路由——
/// 亲和缓存命中的渠道被移到候选列表首位（若仍在候选池且未被断路器拦截）。
/// 粘性档位由路由策略控制：`off` 时跳过亲和（每请求独立选路）。
///
/// Phase1-B 路由回放：`capture` 非 None 时（`route_replay` 开关开启），
/// resolve 层的过滤原因与策略快照随选路填充进捕获结构，随请求日志落库。
/// 性能约束：开关关闭传 None，**零增量**；开启时每过滤一个渠道仅一次
/// channel_id 克隆（原因用常量码，无逐候选 String 格式化），规模 O(渠道数)。
///
/// #40 §1：本函数 = [`resolve_bridges_with_affinity_needs`] 传
/// `RequestNeeds::default()`（无需求 = 不做能力过滤，与历史逐字节等价）。
/// 能从请求体推出能力需求的调用方用 `_needs` 版本（chat 侧见 #47 收口）。
pub(crate) fn resolve_bridges_with_affinity(
    state: &AppState,
    model: &str,
    session_id: Option<&str>,
    allowed_providers: Option<&[String]>,
    capture: Option<&mut RouteCapture>,
) -> Vec<BridgeCandidate> {
    resolve_bridges_with_affinity_needs(
        state,
        model,
        session_id,
        allowed_providers,
        capture,
        RequestNeeds::default(),
    )
}

/// [`resolve_bridges_with_affinity`] 的带能力需求版本（#40 §1 的**会话端点接缝**）。
///
/// 与默认版本的差别只有一处：`needs` 非空时按能力位过滤候选（语义见
/// [`resolve_bridges_needs`]）；亲和置顶逻辑逐字节相同（过滤发生在候选构造
/// 阶段，置顶只在过滤后的候选池里找，命中不了就自然不做置顶）。
///
/// 会话型端点（chat / anthropic / responses）应在调 `resolve_bridges` **之前**
/// 从请求体推出需求（`api::openai::needs::from_chat_body`）传进来。
pub(crate) fn resolve_bridges_with_affinity_needs(
    state: &AppState,
    model: &str,
    session_id: Option<&str>,
    allowed_providers: Option<&[String]>,
    mut capture: Option<&mut RouteCapture>,
    needs: RequestNeeds,
) -> Vec<BridgeCandidate> {
    let mut result = resolve_bridges_needs(
        state,
        model,
        allowed_providers,
        capture.as_deref_mut(),
        needs,
    );
    // 亲和键与选路键一致：用全局映射后的 routing_model（上游真名）查找。
    // 成功路径的写入（`record_channel_success*`）同样按上游真名建键，
    // 旧实现「lookup 用 origin / insert 用 target」导致映射场景永不命中。
    let routing_model = routing_model_for(&state.model_mapper, model);
    let policy = state.routing_policy.snapshot();
    if let Some(sid) = session_id {
        if policy.sticky.sticky_enabled() {
            if let Some(affinity_id) = state
                .channel_store
                .affinity_cache()
                .lookup(sid, &routing_model)
            {
                if let Some(pos) = result
                    .iter()
                    .position(|(_, cid, _)| cid.as_deref() == Some(affinity_id.as_str()))
                {
                    // 生效优先级（A2A 3.6.1）：按**生效档案**（模型级/组可覆盖）
                    // 取本请求的 priority —— 与数据面选路同一解析口径。
                    let priority = crate::channel::routing_policy::resolve_profile(
                        &policy,
                        model,
                        &state.model_mapper,
                        None,
                    )
                    .priority;
                    if pos == 0 {
                        // 命中项本就排第一：两档行为一致，无需让位。
                    } else if priority.sticky_beats_order() {
                        // 「会话粘滞 > 消耗顺序」：命中项置顶（AIGX 既有行为）。
                        let item = result.remove(pos);
                        result.insert(0, item);
                        tracing::debug!(
                            "affinity hit: session {sid} model {model} -> channel {affinity_id}"
                        );
                    } else {
                        // 「消耗顺序 > 会话粘滞」：命中项不在首位 → 让位，保持
                        // 消耗顺序决定的位次（不置顶）。回放快照标注让位。
                        if let Some(c) = capture.as_mut() {
                            if let Some(config) = c.config.as_mut() {
                                config.sticky_demoted = true;
                            }
                        }
                        tracing::debug!(
                            "affinity demoted (consumption priority): session {sid} model {model} -> channel {affinity_id} stays at position {pos}"
                        );
                    }
                }
            }
        }
    }
    result
}
/// Key 级 provider 白名单判定（`allowedProviders`，数据面候选过滤用）。
///
/// provider 名按渠道形态取：
/// - **账号型渠道**：无单一 provider（真正干活的是选中的账号，`AccountBridge`
///   内部按账号 provider 再过滤），这里一律放行；
/// - **插件渠道**（`ChannelType::Plugin`）：真实 provider 是 `plugin_provider`
///   字段——`channel_type` 只是字面量 `"plugin"`，不是 provider id。用字面量
///   匹配会让任何配了白名单的 Key 把插件渠道**全部**过滤掉；
/// - 其余渠道：provider 名 = `channel_type`（`openai_compatible` 等）。
pub(crate) fn channel_matches_allowed_providers(
    channel_type: crate::channel::ChannelType,
    plugin_provider: &str,
    allowed: &[String],
) -> bool {
    use crate::channel::ChannelType;
    match channel_type {
        ChannelType::Account => true,
        ChannelType::Plugin => allowed.iter().any(|p| p == plugin_provider),
        other => allowed.iter().any(|p| p == other.as_str()),
    }
}

/// Hub 兜底（无渠道的 `hub:<provider>`，目前仅 `cloudflare`）是否允许。
///
/// 两道门禁，与第一级渠道过滤同口径（见 [`resolve_bridges_needs`]）：
/// - **Key provider 白名单**：`Some` 时必须显式包含 `cloudflare`；否则 Keys
///   明确排除的供应商不得被兜底绕过（真 bug，不是紧急放行）。
/// - **统一模型管理**：该 provider 对该模型未被禁用。
///
/// 纯判据（不碰状态），供选路与单测共用。
pub(crate) fn hub_fallback_allowed(
    allowed_providers: Option<&[String]>,
    cloudflare_model_disabled: bool,
) -> bool {
    if cloudflare_model_disabled {
        return false;
    }
    allowed_providers.is_none_or(|allowed| allowed.iter().any(|p| p == "cloudflare"))
}

/// 候选为空时的统一拒绝：503 + `no_bridge`（所有 OpenAI 兼容数据面共用）。
///
/// 语义：没有任何可尝试的渠道/账号，且 Hub 兜底不可用或不适用。客户端
/// 收到的是「本网关当前无法路由该模型」的明确信号——不再被一个空 key 的
/// Hub 401（`invalid_api_key`）掩盖成「你的 API key 错了」。
pub(crate) fn no_bridge_error() -> (StatusCode, Json<Value>) {
    openai_error_response(
        "no_bridge",
        "No bridge available for the requested model",
        StatusCode::SERVICE_UNAVAILABLE,
    )
}

/// Hub 兜底（`hub:<provider>`，目前仅 cloudflare）的选路决策。
///
/// 把「追加 / 被哪道门禁压下 / 不适用」收敛成一个可复用判定：resolve 用它
/// 决定是否 push 候选；失败日志可解释层（`explain_failure_filters`）用它
/// 给出同一原因码——两处绝不各写一份门禁顺序。
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum HubFallbackDecision {
    /// 追加 Hub 兜底候选。
    Append,
    /// 被门禁压下，附带原因码（供 filtered/日志）。
    Suppressed(&'static str),
    /// 不适用（模型既无启用渠道声明、也非全局映射暴露）：保持 no_bridge。
    NotApplicable,
}

/// 纯判据：Hub 兜底决策矩阵（顺序即语义）。
///
/// 输入是 [`hub_fallback_decision`] 从状态里取到的六个事实；抽成纯函数是为了
/// 门禁矩阵可被表驱动单测逐格钉住（顺序错误 = 原因码指错门禁）。
pub(crate) fn classify_hub_decision(
    declared: bool,
    hub_fallback_enabled: bool,
    alias_active: bool,
    cloudflare_model_disabled: bool,
    allowed_providers: Option<&[String]>,
    backend_available: bool,
    specialized_present: bool,
) -> HubFallbackDecision {
    // 1) Keep：模型由任一启用渠道声明（target 或 origin）→ Hub 不服务它，
    //    追加只会把真实 404/503/冷却掩盖成 Hub 401。**最优先**，与配置开关无关。
    if declared {
        return HubFallbackDecision::Suppressed(REASON_HUB_DECLARED_BY_CHANNEL);
    }
    // 2) 全局总开关（用户决策：停止 Hub 401 噪音）。只影响无渠道兜底。
    if !hub_fallback_enabled {
        return HubFallbackDecision::Suppressed(REASON_HUB_DISABLED_BY_CONFIG);
    }
    // 3) 仅全局映射暴露的别名才允许兜底。
    if !alias_active {
        return HubFallbackDecision::NotApplicable;
    }
    // 4) Key provider 白名单 + 统一模型管理必须放行 cloudflare。
    if !hub_fallback_allowed(allowed_providers, cloudflare_model_disabled) {
        return HubFallbackDecision::Suppressed(if cloudflare_model_disabled {
            REASON_MODEL_RULES_DISABLED
        } else {
            REASON_HUB_PROVIDER_NOT_ALLOWED
        });
    }
    // 5) Hub 后端必须可用（账号池非空 或 兜底凭证/显式匿名）且专门桥已注册。
    if !backend_available || !specialized_present {
        return HubFallbackDecision::Suppressed(REASON_HUB_NOT_CONFIGURED);
    }
    HubFallbackDecision::Append
}

/// 计算 Hub 兜底决策（顺序即语义，见 [`classify_hub_decision`]）。
pub(crate) fn hub_fallback_decision(
    state: &AppState,
    model: &str,
    routing_model: &str,
    allowed_providers: Option<&[String]>,
) -> HubFallbackDecision {
    // declared 同时看 target 与 origin：别名规范下渠道可能只声明 origin
    //（原名渠道）或只声明 target（账号池/上游真名快照）。任一被启用渠道
    // 声明，就说明该模型「有真实归属」，Hub 不得掩盖它的真实错误。
    // F8：账号分支按 alias-aware 判定（别名绑定启用 = 管理员显式暴露）。
    let declared = model_declared_by_channel(state, routing_model, Some(model))
        || (routing_model != model && model_declared_by_channel(state, model, Some(model)));
    classify_hub_decision(
        declared,
        crate::config::hub_fallback_enabled(),
        state.model_mapper.is_active(model),
        state.model_rules.is_disabled("cloudflare", routing_model),
        allowed_providers,
        hub_backend_available(
            state.account_pool.has_active_accounts(),
            state.api_client.fallback_available(),
        ),
        state.hub.get_specialized("cloudflare").is_some(),
    )
}

/// 失败终态的可解释过滤摘要（D2：不依赖 route_replay 开关）。
///
/// 只在失败路径调用：O(渠道数)，每条一个 String。返回原因码列表与截断计数
/// （上限 [`crate::log::ROUTE_REPLAY_MAX_FILTERED`]），供请求日志
/// `filtered_channels` 落库——生产默认 `route_replay=false` 时，失败行也能
/// 回答「为什么没有候选 / 为什么被跳过」。
pub(crate) fn explain_failure_filters(
    state: &AppState,
    model: &str,
    routing_model: &str,
    allowed_providers: Option<&[String]>,
) -> (Vec<crate::log::FilteredChannel>, usize) {
    let mut out: Vec<crate::log::FilteredChannel> = Vec::new();
    let mut truncated = 0usize;
    let mut push = |id: &str, reason: &str| {
        if out.len() >= crate::log::ROUTE_REPLAY_MAX_FILTERED {
            truncated += 1;
            return;
        }
        out.push(crate::log::FilteredChannel {
            channel_id: id.to_string(),
            reason: reason.to_string(),
        });
    };
    // 渠道级不可用（disabled / cooldown / circuit / aimd）
    for (channel_id, reason) in state.channel_store.explain_filtered(routing_model) {
        push(&channel_id, reason);
    }
    // 模型规则 / Key provider / 插件宿主 / Vertex 凭据
    for ch in state.channel_store.snapshot().iter() {
        if !ch.is_enabled() || !ch.auto_pick_supports(routing_model) {
            continue;
        }
        if ch.channel_type != crate::channel::ChannelType::Account
            && state
                .model_rules
                .is_disabled(ch.channel_type.as_str(), routing_model)
        {
            push(&ch.id, REASON_MODEL_RULES_DISABLED);
            continue;
        }
        if let Some(allowed) = allowed_providers {
            if !channel_matches_allowed_providers(ch.channel_type, &ch.plugin_provider, allowed) {
                push(&ch.id, REASON_KEY_PROVIDER_NOT_ALLOWED);
                continue;
            }
        }
        if ch.channel_type == crate::channel::ChannelType::Plugin && plugin_host_missing(state, ch)
        {
            push(&ch.id, REASON_PLUGIN_HOST_MISSING);
            continue;
        }
        if ch.channel_type == crate::channel::ChannelType::Vertex && !vertex_credentials_valid(ch) {
            push(&ch.id, REASON_VERTEX_SA_INVALID);
        }
    }
    // Hub 门禁原因（hub 不是渠道，单独一条）
    match hub_fallback_decision(state, model, routing_model, allowed_providers) {
        HubFallbackDecision::Suppressed(reason) => push("hub:cloudflare", reason),
        HubFallbackDecision::Append | HubFallbackDecision::NotApplicable => {}
    }
    (out, truncated)
}

/// 插件渠道是否「有声明但宿主未接管」（A3 归因用）。
pub(crate) fn plugin_host_missing(state: &AppState, ch: &crate::channel::Channel) -> bool {
    let provider = &ch.plugin_provider;
    if provider.is_empty() {
        return true;
    }
    state.plugin_host.process_for_provider(provider).is_none()
        && state.script_host.route_for_provider(provider).is_none()
        && !(crate::plugin_host::wasm::host_for_provider(provider)
            .is_some_and(|_| state.plugin_host.registry().is_plugin_owned(provider)))
}

/// Vertex 渠道的服务账号 JSON 是否可解析（A4 归因用；只读，不推进 Key 游标）。
pub(crate) fn vertex_credentials_valid(ch: &crate::channel::Channel) -> bool {
    crate::bridge::vertex_auth::parse_service_account(&ch.primary_key()).is_ok()
}

/// 候选渠道 id 投影（C5：Hub 兜底候选没有 channel_id，用 bridge 自报身份
/// `hub:cloudflare` 占位，日志里能看到「Hub 兜底被考虑过」）。
pub(crate) fn candidate_channel_ids(candidates: &[BridgeCandidate]) -> Vec<String> {
    candidates
        .iter()
        .map(|(bridge, cid, _)| cid.clone().unwrap_or_else(|| bridge.name().to_string()))
        .collect()
}

/// 失败尝试跟踪（C1/C6）：route_replay 关闭时也可用，只在失败路径记录。
#[derive(Default)]
pub(crate) struct AttemptTrace {
    /// 已发生的上游尝试数（含最终失败轮）
    pub index: u32,
    /// 有界失败明细（[`crate::log::ROUTE_REPLAY_MAX_ATTEMPTS`]）
    pub details: Vec<crate::log::AttemptDetail>,
    /// 最后一次实际尝试的渠道/provider（失败终态归因）
    pub last_channel_id: Option<String>,
    pub last_provider: Option<String>,
}

impl AttemptTrace {
    pub fn new() -> Self {
        Self::default()
    }

    /// 记一次失败尝试（调用方在 bridge 调用返回 Err 处调用）。
    #[allow(clippy::too_many_arguments)]
    pub fn record(
        &mut self,
        state: &AppState,
        cid: Option<&str>,
        ch: Option<&crate::channel::Channel>,
        bridge: &dyn crate::bridge::Bridge,
        upstream_model: &str,
        started_at: i64,
        error: &crate::bridge::BridgeError,
    ) {
        self.index += 1;
        let provider = attempt_provider(state, ch, bridge);
        self.last_channel_id = cid.map(str::to_string);
        self.last_provider = Some(provider.clone());
        let detail = crate::log::AttemptDetail {
            index: self.index,
            channel_id: cid.unwrap_or_default().to_string(),
            channel_name: ch.map(|c| c.name.clone()).unwrap_or_default(),
            provider,
            account: String::new(),
            model: upstream_model.to_string(),
            sticky_hit: false,
            started_at,
            finished_at: Some(chrono::Utc::now().timestamp()),
            status: Some(error.http_status()),
            error: Some(error.to_string()),
            notice: None,
            response_at: None,
        };
        crate::log::push_failure_attempt(&mut self.details, detail);
    }
}

/// 把失败归因/过滤原因/尝试明细补进终态日志（C1/C6/D2）。
///
/// - 渠道归因：成功渠道优先，否则最后一次实际尝试（含 Hub 的
///   `hub:cloudflare` provider）；
/// - `filtered_channels`：`explain_failure_filters`（不依赖 route_replay）；
/// - `attempt_details`：调用方已采（route_replay/capture）则不动，否则用
///   [`AttemptTrace`] 的兜底明细；
/// - `attempts`：最大尝试序号。
#[allow(clippy::too_many_arguments)]
pub(crate) fn apply_failure_trace(
    state: &AppState,
    log: &mut crate::log::RequestLog,
    used_channel_id: Option<&str>,
    trace: &AttemptTrace,
    model: &str,
    routing_model: &str,
    allowed_providers: Option<&[String]>,
) {
    let channel_id = resolve_failure_channel_id(used_channel_id, trace.last_channel_id.as_deref());
    log.channel_name = channel_id
        .as_ref()
        .and_then(|cid| state.channel_store.get(cid))
        .map(|c| c.name.clone());
    log.provider = resolve_log_provider(
        channel_id
            .as_ref()
            .and_then(|cid| provider_of_channel_id(state, cid)),
        trace.last_provider.as_deref(),
    );
    log.channel_id = channel_id.clone();
    log.selected_channel = channel_id;
    if log.attempt_details.is_empty() && !trace.details.is_empty() {
        log.attempt_details = trace.details.clone();
    }
    if log.attempts < trace.index {
        log.attempts = trace.index;
    }
    let (explained, truncated) =
        explain_failure_filters(state, model, routing_model, allowed_providers);
    log.filtered_channels.extend(explained);
    log.route_truncated += truncated;
}

/// no_bridge 早退的请求日志（C2）：503 也留一行，带可解释过滤摘要。
#[allow(clippy::too_many_arguments)]
pub(crate) fn no_bridge_log(
    state: &AppState,
    api_key: &crate::api::auth::ApiKey,
    model: &str,
    routing_model: &str,
    allowed_providers: Option<&[String]>,
    request_id: &str,
    client_ip: Option<&str>,
    client: &crate::api::client_id::ClientIdentity,
    started: std::time::Instant,
    special_route: Option<crate::log::SpecialRouteTrace>,
) -> crate::log::RequestLog {
    let mut log = crate::log::RequestLog::new();
    log.special_route = special_route;
    log.user_id = api_key.user_id.clone();
    log.key_id = Some(api_key.id.clone());
    log.model = model.to_string();
    log.origin_model = None;
    log.latency_ms = started.elapsed().as_millis() as u64;
    log.status_code = StatusCode::SERVICE_UNAVAILABLE.as_u16();
    // F6（审计 P2-6）：no_bridge 的日志/请求行必须带**模型 + Hub 原因码**，
    // 值班才能区分「Hub 被配置关闭」「模型无归属且无别名」「Hub 未配置」。
    let hub_reason = match hub_fallback_decision(state, model, routing_model, allowed_providers) {
        HubFallbackDecision::Suppressed(reason) => reason,
        HubFallbackDecision::NotApplicable => "hub_not_applicable_model_not_declared_no_alias",
        HubFallbackDecision::Append => "hub_append_but_candidate_missing",
    };
    log.error_msg = Some(format!(
        "no_bridge ({hub_reason}): no candidate channel/account can serve this model \
         (hub fallback unavailable or suppressed)"
    ));
    tracing::warn!(
        model,
        routing_model,
        hub_reason,
        "no_bridge: no candidate channel/account can serve this model"
    );
    log.ip = client_ip.map(str::to_string);
    log.request_id = Some(request_id.to_string());
    crate::api::client_id::attach(&mut log, client);
    let (explained, truncated) =
        explain_failure_filters(state, model, routing_model, allowed_providers);
    log.filtered_channels = explained;
    log.route_truncated = truncated;
    log
}

/// 失败终态的错误选择（E4）：Hub 兜底错误不得覆盖真实渠道错误。
///
/// 真实渠道错误（含 5xx/404/冷却）才是可执行的排障信号；Hub 401/凭证错误
/// 只是兜底尝试的次生结果。已有非 Hub 错误时忽略 Hub 错误。
pub(crate) fn prefer_non_hub_error(
    slot: &mut Option<crate::bridge::BridgeError>,
    is_hub: bool,
    error: crate::bridge::BridgeError,
) {
    if is_hub && slot.is_some() {
        return;
    }
    *slot = Some(error);
}

/// 失败终态的渠道归因：优先本轮成功的渠道，否则退回**最后一次实际尝试**的渠道。
///
/// 「可重试失败」分支（502/超时/429/…）按设计不写 `used_channel_id`（它表示
/// 「成功承载者」）；若全部候选可重试失败，顶层 channel 归因会整体落空，
/// 而 `filtered_channels` 里明明有渠道 id。最后一次尝试才是真实承载者，
/// 必须保留，否则 404/405/5xx 行会丢失 channel/provider/selected_channel。
pub(crate) fn resolve_failure_channel_id(
    used: Option<&str>,
    last_attempted: Option<&str>,
) -> Option<String> {
    used.or(last_attempted).map(str::to_string)
}

/// 请求日志 `provider` 的最终取值：有渠道按渠道反查；无渠道（Hub 兜底）
/// 回落最后一次尝试的 bridge 自报身份（如 `hub:cloudflare`）。
///
/// 口径单点仍是 [`provider_of_channel_id`] / [`attempt_provider`]，这里只做
/// 「渠道优先、Hub 身份兜底」的择一，绝不出现空 provider。
pub(crate) fn resolve_log_provider(
    channel_provider: Option<String>,
    last_attempt_provider: Option<&str>,
) -> Option<String> {
    channel_provider.or_else(|| last_attempt_provider.map(str::to_string))
}

///
/// #40 §1：本函数 = [`resolve_bridges_needs`] 传
/// `RequestNeeds::default()`（无需求 = 不做能力过滤，与历史逐字节等价）。
pub(crate) fn resolve_bridges(
    state: &AppState,
    model: &str,
    allowed_providers: Option<&[String]>,
    capture: Option<&mut RouteCapture>,
) -> Vec<BridgeCandidate> {
    resolve_bridges_needs(
        state,
        model,
        allowed_providers,
        capture,
        RequestNeeds::default(),
    )
}

/// 路由组成员投影（A2A v3.6.6 57215ab3：路由组尊重模型管理的启用/映射开关）。
///
/// 读生效路由组的 `members`（组 id 查找双匹配：先请求名、再全局映射名，
/// 与 `routing_policy::resolve_profile` 同源）并逐成员做**全局可见性裁决**：
/// 模型管理里停用 / 关闭映射的 `(provider, model)` 在投影阶段标
/// `included=false` + `blocked_reason`，**组成员配置保留**（随时重新打开
/// 即恢复参与）。这与数据面已有门禁同一口径：渠道级 `is_disabled`、
/// 账号级 `rules_allow_model`、插件闸门；此处补齐的是「投影/回放」面的
/// 可见性一致性。
///
/// 返回 `None` = 没有生效路由组（自由选路，与改造前逐字节等价）。
pub(crate) fn route_member_snapshots(
    policy: &crate::channel::routing_policy::RoutingPolicy,
    group_id: &str,
    model: &str,
    routing_model: &str,
    rules: &crate::model::manage::ModelRules,
) -> Option<Vec<crate::log::RouteMemberSnapshot>> {
    // F5：组双匹配与 `resolve_profile` 同源——先请求名，再全局映射名
    //（旧实现只按 origin 查组，别名请求的回放快照会漏掉 target-keyed 组）。
    let group = policy.profiles.find_group(group_id, model).or_else(|| {
        (routing_model != model)
            .then(|| policy.profiles.find_group(group_id, routing_model))
            .flatten()
    })?;
    Some(
        group
            .members
            .iter()
            .map(|member| {
                let enabled = member_model_enabled(&member.provider, &member.model, rules);
                crate::log::RouteMemberSnapshot {
                    id: format!("{}:{}", member.provider, member.model),
                    model: member.model.clone(),
                    provider: member.provider.clone(),
                    // 配置里「参与」且全局可见性放行，才算本次参与。
                    included: member.included && enabled,
                    account_count: member.accounts.len(),
                    // 上游 blocked reason 原文（57215ab3）：组员配置保留的语义写进原因。
                    blocked_reason: (!enabled).then(|| {
                        "模型已在模型管理中关闭（启用/映射开关），配置保留但不参与转发".to_string()
                    }),
                }
            })
            .collect(),
    )
}

/// 成员模型的全局可见性（对齐上游 `routing_groups::model_enabled_with`）。
///
/// 两个命名空间：内置家 / 渠道型 provider 由 `model_rules`（模型管理的启用
/// 与映射开关）判定；自定义家（`custom-*`）的逐模型启停在**记录条目**上
/// （`models[].enabled`），`model_rules` 不适用于它们（上游同一取舍）。
fn member_model_enabled(
    provider: &str,
    model: &str,
    rules: &crate::model::manage::ModelRules,
) -> bool {
    if crate::account_session::custom_providers::is_custom_provider_id(provider) {
        crate::account_session::custom_providers::model_enabled(provider, model)
    } else {
        rules.default_enabled(provider, model)
    }
}

/// 带能力需求的候选构造（#40 §1 数据面接线）。
///
/// `needs` 由调用方从请求体推出（唯一推导层 `api::openai::needs`），本函数
/// 只把它走**唯一映射链**换成能力位——
/// `RequestNeeds::required_tags()` → `CapabilityMask::from_tags` ——
/// 绝不在这里再写一遍「这个需求叫什么标签」。
///
/// 两级接线（`needs` 为空时两级都短路，零额外开销/零行为变化）：
/// - **渠道级粗筛**：`AccountSessionStore::channel_may_serve`（账号目录能力位
///   的并集）在候选构造阶段裁渠道 —— 粗筛必须在 `select_for_model_by_strategy`
///   的分组之前，否则被裁的渠道还会参与加权随机/轮询游标；
/// - **账号级精筛**：`AccountBridge::with_capabilities`（此刻上游真名已定，
///   按该账号目录里这个模型的能力位精确判定）。
///
/// 两者都是**有证据才裁**：目录无标签 / 模型名未收录 / 非账号型渠道一律放行
/// （#40-B 降级口径「宁放勿误伤」）。
pub(crate) fn resolve_bridges_needs(
    state: &AppState,
    model: &str,
    allowed_providers: Option<&[String]>,
    mut capture: Option<&mut RouteCapture>,
    needs: RequestNeeds,
) -> Vec<BridgeCandidate> {
    let mut result: Vec<BridgeCandidate> = Vec::new();

    // ★ 别名选路（P0 根因修复）：先把请求名解析成「上游真名」作为选路键。
    //
    // 渠道候选（models/discovered）、路由策略、model_rules、Hub 门禁、账号池
    // 规则门全部按 target 判定；`model`（origin）保留给入口鉴权/分组/计价与
    // 日志 origin_model —— 绝不覆写。渠道级映射仍优先：per-channel
    // `resolve_upstream_model(origin, channel)` 在调用方按选定渠道执行。
    let routing_model = routing_model_for(&state.model_mapper, model);

    // 第一级：通用渠道——按路由策略选取（对照 Agent2API「设置 → 路由」）：
    // weighted=priority 分组+组内加权随机（默认）；round_robin=组内确定性
    // 轮询；ranked=多因子 health×cost×rpm（策略来自 /api/routing，可热更）
    //
    // #40 多规则档案：与预演（`api/admin/routing.rs::handle_routing_queue`）
    // 走**同一判定序列**（契约 §3）：resolve_profile → 按生效 strategy 选候选
    // → plan_route 裁剪。`enabled=false`（默认）时 resolve_profile 直接返回
    // 策略基座、plan_route 原切片直通 —— 与历史逐字节等价且零额外分配。
    // 组 id 的第 1/2 环（请求头 / Key 绑定，契约 §6.1）随 `ApiKey` 字段在后续
    // 步骤接入，本步两处调用点均传 None（只走 global / 模型档案两层）。
    let policy = state.routing_policy.snapshot();
    // 档案解析传 origin：resolve_profile 内部按「请求名优先、全局映射名兜底」
    // 查档案键，并按两者双匹配 per-model 组（见 routing_policy.rs）。
    let profile =
        crate::channel::routing_policy::resolve_profile(&policy, model, &state.model_mapper, None);
    if let Some(c) = capture.as_mut() {
        // 成员模型快照：生效路由组的 members 投影（A2A configSnapshot.members
        // 对齐位）。resolve_profile 内部已经按「组 id 生效 + 组匹配本模型」筛过，
        // 这里只读策略快照的配置形态，不碰账号目录（账号数取成员自带名单长度）。
        // R5（A2A v3.6.6 57215ab3）：投影阶段叠加模型管理的启用/映射开关。
        let members = profile.default_group.as_deref().and_then(|gid| {
            route_member_snapshots(&policy, gid, model, &routing_model, &state.model_rules)
        });
        c.config = Some(crate::log::RouteConfigSnapshot {
            strategy: profile.strategy.as_str().to_string(),
            sticky_enabled: policy.sticky.sticky_enabled(),
            // 生效优先级（模型级/组可覆盖）：会话粘滞是否高于消耗顺序
            sticky_beats_order: profile.priority.sticky_beats_order(),
            // 让位标记由后续亲和判定（resolve_bridges_with_affinity_needs）回填
            sticky_demoted: false,
            members,
        });
    }
    // #40 §1：本次请求的能力需求 → 能力位掩码。走**唯一映射链**
    // （`required_tags` → `CapabilityMask::from_tags`），本函数不认识标签名；
    // `EMPTY` = 无需求 = 两级过滤全短路（零额外开销、与历史逐字节等价）。
    let needs_mask = CapabilityMask::from_tags(needs.required_tags());
    let candidates = {
        // 渠道级粗筛：`channel_may_serve` 只读两把锁 + 掩码比较，无分配。
        let capability_gate = |ch: &crate::channel::Channel| {
            state.account_sessions.channel_may_serve(&ch.id, needs_mask)
        };
        let coarse: Option<crate::channel::ChannelGate<'_>> = if needs_mask.is_empty() {
            None
        } else {
            Some(&capability_gate)
        };
        state
            .channel_store
            .select_for_model_by_strategy_filtered_arc(
                &routing_model,
                profile.strategy,
                &state.pricing_store,
                coarse,
            )
    };
    let plan = crate::channel::routing_policy::plan_route(&policy, &profile, &candidates);
    // A2A v3.6.6（90304a64）：本次请求的模型是否免费（免费档 / 倍率 0）。
    // 免费模型不消耗账号积分，账号池选号时豁免纯余额类限制；每请求一次纯
    // 内存判定（双名查找：请求名优先、上游真名兜底），与计费同源。
    let free_model = state.pricing_store.is_free_model(model, &routing_model);
    // #40 §2 账号级规则（参与名单 / 排序规则）：档案里真配了内容才构造
    // （默认关 = 零额外分配；空 Vec 的 clone 不分配）。同一次请求的所有
    // 账号型候选共享同一份，逐候选只做 Arc/小 Vec clone。
    let account_scope = (!profile.scope.account_order.is_empty()
        || !profile.scope.excluded_accounts.is_empty())
    .then(|| std::sync::Arc::new(profile.scope.clone()));
    let account_sort_rules = profile.sort_rules.clone();
    for idx in plan.indices() {
        // 候选是 `Arc<Channel>`：按原始下标取回 Arc 指针（不 clone 渠道本体）。
        let ch = &candidates[idx];
        // 统一模型管理里按 (provider, model) 关掉的模型不再进候选。
        // 账号型渠道的 provider 由账号决定，渠道级无从判断 —— 那一层由
        // `AccountSessionStore::acquire` 按账号白名单过滤，这里跳过即可。
        if ch.channel_type != crate::channel::ChannelType::Account
            && state
                .model_rules
                .is_disabled(ch.channel_type.as_str(), &routing_model)
        {
            if let Some(c) = capture.as_mut() {
                c.push_filtered(&ch.id, REASON_MODEL_RULES_DISABLED);
            }
            continue;
        }
        // Key 级 provider 白名单（07 D 章 allowedProviders）：渠道型按真实
        // provider 过滤（插件渠道 = plugin_provider，不是字面量 "plugin"）；
        // 账号型无单一 provider，进 AccountBridge 后按账号 provider 过滤
        //（与上面 model_rules 的分层同一形状）。
        if let Some(allowed) = allowed_providers {
            if !channel_matches_allowed_providers(ch.channel_type, &ch.plugin_provider, allowed) {
                if let Some(c) = capture.as_mut() {
                    c.push_filtered(&ch.id, REASON_KEY_PROVIDER_NOT_ALLOWED);
                }
                continue;
            }
        }
        match ch.channel_type {
            // 空密钥渠道合法（免鉴权上游 / 网关侧 IP 白名单）：
            // bridge 内部对空 key 不发送鉴权头。
            // 四种渠道级 base_url 类型统一走 [`build_channel_bridge_at`]（主入口与
            // 备用入口共用同一构造口径，见 `backup_base_urls` 的落点）。
            crate::channel::ChannelType::OpenaiCompatible
            | crate::channel::ChannelType::Anthropic
            | crate::channel::ChannelType::Gemini
            | crate::channel::ChannelType::Zai
            | crate::channel::ChannelType::Vertex => {
                if let Some(bridge) = build_channel_bridge_at(state, ch, &ch.base_url) {
                    result.push((bridge, Some(ch.id.clone()), Some((**ch).clone())));
                } else {
                    // Vertex 服务账号 JSON 解析失败等「配置坏」情形：显式归因，
                    // 不再静默丢渠道（A4）。
                    if let Some(c) = capture.as_mut() {
                        c.push_filtered(&ch.id, REASON_VERTEX_SA_INVALID);
                    }
                    tracing::warn!(
                        "channel {} ({}) cannot build bridge (invalid credentials?), skipped",
                        ch.id,
                        ch.channel_type.as_str()
                    );
                }
            }
            crate::channel::ChannelType::Account => {
                // 账号型渠道：凭证不进 Channel，bridge 在调用时按账号池选号
                // Phase1-B：route_replay 开启时共享逐账号跳过明细缓冲
                // #40 §1 账号级精筛：把本次请求的能力位注入选号层（EMPTY =
                // 不接，行为与改造前逐字节一致）
                let account_capture = capture.as_ref().map(|c| c.account_buf.clone());
                let bridge: Arc<dyn crate::bridge::Bridge> = Arc::new(
                    crate::bridge::account::AccountBridge::new(
                        ch.id.clone(),
                        state.account_sessions.clone(),
                    )
                    .with_rules(state.model_rules.clone())
                    .with_plugin_disabled(state.provider_gates.clone())
                    .with_allowed_providers(allowed_providers.map(<[String]>::to_vec))
                    .with_account_capture(account_capture)
                    .with_account_rules(account_scope.clone(), account_sort_rules.clone())
                    .with_capabilities(needs_mask)
                    .with_free_model(free_model),
                );
                result.push((bridge, Some(ch.id.clone()), Some((**ch).clone())));
            }
            crate::channel::ChannelType::Cloudflare => {
                // CF 渠道走 Hub 专用桥接
                if let Some(b) = state.hub.get_specialized("cloudflare") {
                    result.push((b, Some(ch.id.clone()), Some((**ch).clone())));
                } else {
                    // CF 客户端未配置（无绑定/账号池）：渠道声明了但无法转发，
                    // 显式归因而不是静默少一个候选。
                    if let Some(c) = capture.as_mut() {
                        c.push_filtered(&ch.id, REASON_HUB_NOT_CONFIGURED);
                    }
                    tracing::warn!(
                        "cloudflare channel {} skipped: hub cloudflare bridge not configured",
                        ch.id
                    );
                }
            }
            crate::channel::ChannelType::Plugin => {
                // 插件渠道：转发由插件构造并发出（网关不实现上游
                // 伪装头/签名）。plugin_provider 指明插件里的哪一家；
                // 三级查找：原生插件进程（每包一进程）→ 脚本宿主（一个 Bun
                // 承载全部脚本包）→ Wasm 沙箱宿主（进程内 wasmtime）。
                // 三者互斥：wasm 包的 provider 会进 `PackRegistry` 的归属表，
                // 因此 `script_takeover_blocked` 会挡住脚本宿主接管；而 wasm
                // 包不占 `processes` 表，`process_for_provider` 对它返回 None。
                // 都未接管（未装/未启用/崩溃退避窗口）→ 不 push，调用方按
                // no_bridge 处理。
                let provider = ch.plugin_provider.clone();
                if provider.is_empty() {
                    if let Some(c) = capture.as_mut() {
                        c.push_filtered(&ch.id, REASON_PLUGIN_HOST_MISSING);
                    }
                    tracing::warn!("[Plugin] 渠道 {} 未配置 plugin_provider，跳过", ch.id);
                } else if let Some(process) = state.plugin_host.process_for_provider(&provider) {
                    result.push((
                        Arc::new(crate::bridge::plugin::PluginBridge::new(process, provider)),
                        Some(ch.id.clone()),
                        Some((**ch).clone()),
                    ));
                } else if let Some(route) = state.script_host.route_for_provider(&provider) {
                    result.push((
                        Arc::new(crate::bridge::plugin::PluginBridge::new_script(
                            route.channel,
                            route.provider,
                        )),
                        Some(ch.id.clone()),
                        Some((**ch).clone()),
                    ));
                } else if let Some(host) = crate::plugin_host::wasm::host_for_provider(&provider)
                    .filter(|_| state.plugin_host.registry().is_plugin_owned(&provider))
                {
                    // 归属表闸门：wasm 宿主表只按「已启动」登记，逐家停用
                    // （`disabled_providers`）后宿主可能仍在跑；不查归属会让
                    // 「已停用的 provider」继续被数据面转发（与上游「停用即不
                    // 登记 adapter」不符）。原生路径已在
                    // `manager::process_for_provider` 内过滤、脚本路径在
                    // `runtime::route_for_provider` 内过滤，这里是第三条兜底。
                    // **不影响脚本托管的 provider**：脚本包不在 `PackRegistry`
                    // 里，但这类 provider 的 `host_for_provider` 本来就是 None
                    //（且脚本分支在上一步已 return），条件对其无副作用。
                    result.push((
                        Arc::new(crate::bridge::plugin::PluginBridge::new_wasm(
                            host, provider,
                        )),
                        Some(ch.id.clone()),
                        Some((**ch).clone()),
                    ));
                } else {
                    // 有声明但三级宿主都未接管（A3）：显式归因，不再静默丢候选，
                    // 也不让空结果被 Hub 兜底掩盖成无关错误。
                    if let Some(c) = capture.as_mut() {
                        c.push_filtered(&ch.id, REASON_PLUGIN_HOST_MISSING);
                    }
                    tracing::warn!(
                        "[Plugin] 渠道 {} 声明的 provider `{}` 无宿主接管（未安装/未启用/退避中），跳过",
                        ch.id,
                        provider
                    );
                }
            }
        }
    }

    // 第二级：回退到 Hub 专用提供商（cloudflare），无通用渠道 ID。
    // 仅在通用渠道列表未产出任何候选时追加，避免 CF 桥接重复出现。
    //
    // 门禁（按审计 A1/A2/A5 与 Keep 规则，顺序即语义）：
    // 1. **Keep**：模型由任一启用渠道声明（按 routing_model 判定）时**不追加**
    //    —— Hub 不服务该模型，追加只会把真实 404/503/冷却掩盖成 Hub 401；
    //    落空由调用方按 `no_bridge`（503）明确拒绝。
    // 2. 仅当模型经**全局映射**暴露（管理员显式暴露的别名）时才允许兜底，
    //    避免「禁用渠道上声明的模型」被路由到 CF Worker。
    // 3. Key 的 provider 白名单 + 统一模型管理必须放行 cloudflare。
    // 4. **Hub 后端必须可用**：账号池非空，或兜底 Worker 配了凭证
    //    （或显式允许匿名）。空 key 的匿名调用会把 401 掩盖真实错误。
    if result.is_empty() {
        // 可解释性：候选为空时把「为什么没进候选」的过滤原因并入回放。
        if let Some(c) = capture.as_mut() {
            for (channel_id, reason) in state.channel_store.explain_filtered(&routing_model) {
                c.push_filtered(&channel_id, reason);
            }
        }
        // 门禁顺序唯一在 [`hub_fallback_decision`]，本处只消费决策结果：
        // 追加候选取 Append；被压下时记录原因码 + warn；不适用保持 no_bridge。
        match hub_fallback_decision(state, model, &routing_model, allowed_providers) {
            HubFallbackDecision::Append => {
                if let Some(b) = state.hub.get_specialized("cloudflare") {
                    // 兜底候选必须带上可自述的身份（`hub:cloudflare`）：
                    // 不包装时它是 `(bridge, None, None)`，上层日志打出
                    // `channel None failed: …`、请求日志 provider 列为空——
                    // 线上排障会误判成「供应商返回空」。见 `bridge::hub_fallback`。
                    result.push((
                        crate::bridge::hub_fallback::HubBridge::new(b, "hub:cloudflare"),
                        None,
                        None,
                    ));
                }
            }
            HubFallbackDecision::Suppressed(reason) => {
                if let Some(c) = capture.as_mut() {
                    c.push_filtered("hub:cloudflare", reason);
                }
                tracing::warn!(
                    "hub fallback suppressed for model {model} (routing {routing_model}): {reason}"
                );
            }
            HubFallbackDecision::NotApplicable => {
                // 既无启用渠道声明、也不是全局映射别名：保持既有「不兜底」语义，
                // 空结果 = no_bridge 503。
                tracing::warn!(
                    "no candidates for model {model} (routing {routing_model}): not declared by any enabled channel and no active alias mapping"
                );
            }
        }
    }
    // 渠道级重试上限：最多尝试 `max_retries + 1` 个候选渠道（0 = 只试一个）
    let limit = crate::config::max_retries() as usize + 1;
    if result.len() > limit {
        result.truncate(limit);
    }
    result
}

/// 调试入口的单个候选：渠道 + 调度档位 + 本轮 notice。
#[derive(Debug, Clone)]
pub(crate) struct ChatTestPick {
    pub channel: crate::channel::Channel,
    /// 调度档位：0 = 健康，1 = 启用但冷却/断路器/限流中，2 = 渠道已禁用。
    /// 只影响**顺序**，不影响是否尝试。
    pub tier: u8,
    /// 写进 `AttemptDetail.notice`：解释「为什么它排在这里 / 为什么明知它不健康还试」。
    pub notice: Option<String>,
}

/// 档位常量（前端/日志按数值读；文案在 notice 里）。
pub(crate) const CHAT_TEST_TIER_HEALTHY: u8 = 0;
pub(crate) const CHAT_TEST_TIER_THROTTLED: u8 = 1;
pub(crate) const CHAT_TEST_TIER_DISABLED: u8 = 2;

/// 选路分类（纯函数）：**全部渠道进候选池**，只把「模型白名单明确不含该模型」的
/// 剔出去（那一条试了就是必然的 4xx，白白拖慢整条链）。
///
/// 这是 AI 运维（人工调试入口）与生产数据面的**根本分歧**，必须写清楚：
/// - 数据面 `/v1/chat/completions` 要保护生产流量：`disabled` / 冷却 / 断路器打开
///   的渠道一律不调度。那条口径**一个字都不改**（本函数只被 chat_test 调用）。
/// - 调试入口是人在点「发送」，要的是「这个模型到底能不能用」：某个渠道 disabled
///   可能是管理员临时关的，也可能只是凭证过期 —— **试一次就知道**。排除它只会让
///   用户看到「没有可用渠道」却不知道为什么。
///
/// 因此这里不再按 `is_enabled()` 过滤（旧实现过滤了，39 个渠道只剩 4 个进候选，
/// `glm-4.7-flash` 更是只剩 1 个 —— 用户以为 failover 没生效）。渠道是否健康改由
/// [`chat_test_candidates`] 打**档位**（健康 → 限流/冷却 → 已禁用），只影响顺序：
/// 能用的先试、试通即停，全败才会轮到 disabled 那批。
///
/// 返回 `(候选, 真正没进候选的渠道+原因)`。
#[allow(clippy::type_complexity)] // (候选, 未进候选的渠道+原因)
pub(crate) fn classify_chat_test_channels(
    all: Vec<crate::channel::Channel>,
    requested_model: &str,
) -> (
    Vec<crate::channel::Channel>,
    Vec<crate::log::FilteredChannel>,
) {
    let requested = requested_model.trim();
    let mut excluded: Vec<crate::log::FilteredChannel> = Vec::new();
    if requested.is_empty() {
        return (all, excluded);
    }
    let mut declared: Vec<crate::channel::Channel> = all
        .iter()
        .filter(|c| c.auto_pick_supports(requested))
        .cloned()
        .collect();
    if declared.is_empty() {
        // 无渠道声明该模型：退「models 为空（=全部）」的渠道兜底（改造前口径）
        let fallback: Vec<crate::channel::Channel> =
            all.into_iter().filter(|c| c.models.is_empty()).collect();
        return (fallback, excluded);
    }
    // 逐个过一遍，只有「models 白名单明确写了别的模型」才真剔除 —— 那不是
    // 「不健康」，是「这一家客观上没有这个模型」，试了必然 4xx，白拖慢整条链。
    //
    // `models` 留空（声明「全部」）但发现快照未收录的属于**弱证据**：快照可能过期
    // （渠道加过模型没重新拉取），所以**仍然进候选**（追加在强证据之后）。
    // 之前这里只 `continue`、忘了把它加回去，结果弱证据渠道被静默丢掉 ——
    // 单测 `classify_chat_test_channels_only_excludes_explicit_whitelist_mismatch`
    // 就是抓这个的。
    let mut weak: Vec<crate::channel::Channel> = Vec::new();
    for ch in all.iter() {
        if ch.auto_pick_supports(requested) {
            continue;
        }
        if ch.models.is_empty() {
            weak.push(ch.clone());
            continue;
        }
        excluded.push(crate::log::FilteredChannel {
            channel_id: ch.id.clone(),
            reason: "渠道 models 白名单不含该模型".to_string(),
        });
    }
    declared.extend(weak);
    (declared, excluded)
}

/// 调试入口（`/api/channels/chat_test`、Playground、AI 运维）的候选链。
///
/// 返回 `(候选链, 未进候选的渠道+原因)`。候选链的**第一个元素最可能成功**，
/// 之后依次降级：健康 → 启用但冷却/断路器/限流 → 已禁用。
///
/// 冷却/断路器判定一律走**只读**查询（`is_in_cooldown` / `get_state` /
/// `aimd_allows`）：候选构造阶段若调 `is_dispatch_allowed` 会原子占用半开名额，
/// 把真实流量本该拿到的试探租约抢走 —— 那是给数据面用的有副作用接口。
#[allow(clippy::type_complexity)] // (候选链, 未进候选的渠道+原因)
pub(crate) fn chat_test_candidates(
    state: &AppState,
    requested_model: &str,
) -> (Vec<ChatTestPick>, Vec<crate::log::FilteredChannel>) {
    let (picked, excluded) =
        classify_chat_test_channels(state.channel_store.list(), requested_model);
    let picks = order_chat_test_candidates(picked, |ch| {
        if !ch.is_enabled() {
            (
                CHAT_TEST_TIER_DISABLED,
                Some(
                    "渠道已禁用（管理员已关闭）；调试入口仍按最后手段尝试，不改其状态".to_string(),
                ),
            )
        } else if state.channel_store.is_in_cooldown(&ch.id) {
            (
                CHAT_TEST_TIER_THROTTLED,
                Some("冷却中（近期失败），仍会尝试".to_string()),
            )
        } else if state.channel_store.circuit_breaker().get_state(&ch.id) == "open" {
            (
                CHAT_TEST_TIER_THROTTLED,
                Some("断路器打开（连续失败），仍会尝试".to_string()),
            )
        } else if !state.channel_store.aimd_allows(&ch.id) {
            (
                CHAT_TEST_TIER_THROTTLED,
                Some("限速冷却中（自适应降速），仍会尝试".to_string()),
            )
        } else {
            (CHAT_TEST_TIER_HEALTHY, None)
        }
    });
    (picks, excluded)
}

/// [`chat_test_candidates`] 的纯排序部分（无状态，便于单测钉住顺序）。
///
/// 排序键：**档位升序 → priority 降序 → 入参顺序**（`sort_by_key` 是稳定排序，
/// 所以同档同优先级保持渠道表原顺序，不引入随机）。冷却与 disabled 渠道
/// **不会被丢弃**，只是排到后面 —— 这正是「候选池不该因为不健康而缩到 1 个」的落点。
pub(crate) fn order_chat_test_candidates(
    mut picked: Vec<crate::channel::Channel>,
    tier_of: impl Fn(&crate::channel::Channel) -> (u8, Option<String>),
) -> Vec<ChatTestPick> {
    let mut picks: Vec<ChatTestPick> = picked
        .drain(..)
        .map(|ch| {
            let (tier, notice) = tier_of(&ch);
            ChatTestPick {
                channel: ch,
                tier,
                notice,
            }
        })
        .collect();
    picks.sort_by(|a, b| {
        a.tier
            .cmp(&b.tier)
            .then_with(|| b.channel.priority.cmp(&a.channel.priority))
    });
    picks
}

/// 把原始模型名解析为上游真实模型名（= 价格表里的名）。
///
/// 优先级：渠道级映射（链式）\> 全局映射（**链式**，F3）\> 渠道清单实际写法
/// \> 原名透传。仿 new-api ModelMappedHelper：两条映射都支持链式重定向 +
/// 循环检测（全局侧与选路键 `routing_model_for` 同深度）。
///
/// 「渠道清单实际写法」这层对齐 A2A `entry_id_in_manifest`：下游请求大小写
/// 一律接受，但发给上游的名字必须与上游清单一一对应——上游清单是
/// `Deepseek-v4.1-Flash` 就发那个写法，不是请求里的大小写。
pub(crate) fn resolve_upstream_model(
    origin: &str,
    channel: Option<&crate::channel::Channel>,
    global_mapper: &crate::model::ModelMapper,
) -> String {
    if let Some(ch) = channel {
        if let Some(m) = ch.resolve_channel_mapping(origin) {
            return m;
        }
    }
    let mapped = global_mapper.resolve_chain(origin);
    if mapped.as_str() != origin {
        // 映射命中：target 即上游真名（配置口径），原样使用
        return mapped;
    }
    // 未命中映射：按渠道清单里的实际写法一一对应上游（大小写不敏感命中）
    if let Some(ch) = channel {
        if let Some(actual) = ch
            .effective_models()
            .iter()
            .find(|m| m.eq_ignore_ascii_case(origin))
        {
            return actual.clone();
        }
    }
    mapped
}
/// 同渠道「瞬态过载 503」的最大额外重试次数（首次失败后最多再试 2 次）。
pub(crate) const TRANSIENT_OVERLOAD_MAX_RETRIES: u32 = 2;

/// 是否「服务级瞬态过载」503（审计 P0-1/P1-2 的识别函数）。
///
/// 只认 503，且响应体/结构化字段命中 `high demand` / `overloaded` /
/// `UNAVAILABLE`（Gemini 的 gRPC 状态码在 `parsed.kind`）。这类 503 表示
/// 「上游忙、请求未受理」：同渠道短重试安全（无重复计费），不应升级成
/// 渠道级冷却。429/401/402 等一律 false。
pub(crate) fn is_transient_overload(e: &crate::bridge::BridgeError) -> bool {
    let crate::bridge::BridgeError::UpstreamStatus {
        status,
        message,
        parsed,
        ..
    } = e
    else {
        return false;
    };
    if *status != 503 {
        return false;
    }
    let mut text = String::with_capacity(message.len() + 32);
    text.push_str(message);
    if let Some(p) = parsed {
        for part in [p.kind.as_deref(), p.message.as_deref(), p.code.as_deref()]
            .into_iter()
            .flatten()
        {
            text.push(' ');
            text.push_str(part);
        }
    }
    let lower = text.to_ascii_lowercase();
    ["high demand", "overloaded", "unavailable"]
        .iter()
        .any(|needle| lower.contains(needle))
}

/// 同渠道短重试的等待时长（纯函数，调用方负责 sleep 与预算检查）。
///
/// - 上游给了 `Retry-After`：采用并封顶 10s（不叠加抖动——上游已给节奏）；
/// - 否则第 1 次 1s、第 2 次 3s，叠加 `jitter_ms`（调用方上限 250ms，测试传 0）。
pub(crate) fn transient_overload_retry_delay(
    retry_index: u32,
    retry_after_secs: u64,
    jitter_ms: u64,
) -> std::time::Duration {
    if retry_after_secs > 0 {
        return std::time::Duration::from_secs(retry_after_secs.min(10));
    }
    let base_ms = if retry_index == 0 { 1_000 } else { 3_000 };
    std::time::Duration::from_millis(base_ms + jitter_ms.min(250))
}

/// 判断桥接错误是否值得切换到下一个渠道重试（B06）。
///
/// 仅对「上游侧可恢复错误」做渠道切换：5xx、超时、网络传输错误、
/// 上游限流（429）、渠道凭证失效（401/403）等——换一个渠道可能成功。
/// 4xx 客户端错误（上下文超限、参数错误）由请求本身决定，
/// 切换渠道大概率同样失败，应直接原样返回给客户端。
///
/// 例外（P0-2/P0-1，失败隔离审计）：
/// - **404/ModelNotFound 可切换**：错误语义是「这家没有」，不是
///   「模型不存在」——模型由多家承载时，最高优先级渠道的 404 不应阻断
///   其它家。切换**不打开断路器**（`record_channel_failure` 对
///   ModelNotFound 早退，保持 v1.0.157 决策）；渠道×模型负缓存由
///   `note_deterministic_isolation` 建立，后续请求直接跳过该家。
/// - **带余额/配额证据的 400 可切换**：当前家已判死，别家可能正常；
///   渠道级长隔离同样由 `note_deterministic_isolation` 执行。
pub(crate) fn is_retryable_bridge_error(e: &crate::bridge::BridgeError) -> bool {
    use crate::bridge::BridgeError;
    match e {
        BridgeError::Timeout { .. }
        | BridgeError::Transport(_)
        | BridgeError::StreamAborted
        | BridgeError::RateLimited
        | BridgeError::AllAccountsFailed(_)
        // 全忙：选号阶段就没占到槽位，**任何上游都没收到过这条请求**，
        // 换下一个渠道完全安全（不会重复计费）且很可能成功（别家未必忙）。
        | BridgeError::AccountBusy(_)
        | BridgeError::UpstreamDecode(_)
        | BridgeError::AuthError(_)
        | BridgeError::InvalidUpstreamCredentials(_)
        // P2-10：桥不支持该端点 = 这个候选不适用（没有发出请求），跳过它
        // 换下一个候选是安全且必要的；旧实现按 Config 不可重试直接 500。
        | BridgeError::Unsupported(_)
        // P0-2：模型级「这家没有」——切下一家，断路器口径不变。
        | BridgeError::ModelNotFound(_) => true,
        BridgeError::UpstreamStatus {
            status,
            message,
            parsed,
            ..
        } => {
            // 内置可重试：5xx / 鉴权 / 限流 / 408；404（模型级事实，P0-2）；
            // 带余额证据的 400（P0-1）；外加管理员配置的换号/换渠道名单。
            *status >= 500
                || *status == 401
                || *status == 403
                || *status == 404
                || *status == 408
                || *status == 429
                || (*status == 400
                    && crate::channel::text_has_balance_evidence(message, parsed.as_deref()))
                || crate::config::is_retry_status(*status)
        }
        BridgeError::Config(_) | BridgeError::InvalidUpstreamConfig(_) => false,
    }
}

/// 隔离事件 → 告警面（`NotifyEvent::ChannelFailure` + 日志，P0-3）。
///
/// 只在 [`crate::channel::ChannelStore::note_deterministic_isolation`] 返回
/// 事件时调用（该函数已按渠道/类别做 10min 去重，热路径不会每请求刷屏）。
/// 渠道名取真实名称（渠道槽位不应填模型名——审计 P2-5 同类问题）。
pub(crate) fn notify_isolation_event(
    state: &AppState,
    channel_id: &str,
    event: &crate::channel::IsolationEvent,
) {
    use crate::channel::IsolationEvent;
    let channel_name = state
        .channel_store
        .get(channel_id)
        .map(|c| c.name)
        .unwrap_or_else(|| channel_id.to_string());
    let reason = match event {
        IsolationEvent::ModelIsolated {
            model,
            strikes,
            ttl_secs,
        } => format!(
            "渠道 {channel_name} 的模型 `{model}` 被隔离 {ttl_secs}s（第 {strikes} 次确定性失败，\
             其它渠道/模型不受影响）"
        ),
        IsolationEvent::BalanceIsolated { ttl_secs } => format!(
            "渠道 {channel_name} 余额/配额不足，渠道级隔离 {ttl_secs}s（此类 400 属上游确定性事实）"
        ),
        IsolationEvent::AuthFailed => format!(
            "渠道 {channel_name} 认证失败（凭证可能失效；账号侧已进入长冷却，请检查 Key/账号）"
        ),
    };
    tracing::warn!("isolation alert: {reason}");
    state
        .notify_service
        .notify_spawn(crate::notify::NotifyEvent::ChannelFailure {
            channel_name,
            error: reason,
        });
}
/// 解析计费分组：优先取绑定用户的 group，否则用 api_key.group。
///
/// 参照 new-api：用户级 group 优先于 token 级 group。
pub(crate) fn resolve_billing_group(
    state: &AppState,
    api_key: &crate::api::auth::ApiKey,
) -> String {
    if let Some(uid) = &api_key.user_id {
        if let Some(user) = state.user_store.get_by_id(uid) {
            if !user.group.is_empty() {
                return user.group.clone();
            }
        }
    }
    api_key.group.clone()
}
/// 校验用户分组的模型权限，返回计费分组名。
///
/// 返回 Err 时调用方应返回 403。
pub(crate) fn check_group_model_permission(
    state: &AppState,
    api_key: &crate::api::auth::ApiKey,
    model: &str,
) -> Result<String, (StatusCode, Json<Value>)> {
    let group = resolve_billing_group(state, api_key);
    if !state.user_group_store.allows_model(&group, model) {
        return Err(openai_error_response(
            "model_not_allowed",
            &format!("Model '{model}' is not allowed for group '{group}'"),
            StatusCode::FORBIDDEN,
        ));
    }
    Ok(group)
}
/// B09：推理前置校验——模型必须已配置定价，未配置直接拒绝请求。
///
/// 未配置价格的模型若被放行，事后计费将静默为 0（产生免费用量）；
/// 在入口处拦截可避免“管理员忘记配置价格 → 用户免费白嫖”的资金损失。
///
/// ── 口径（v1.0.73 收紧）──────────────────────────────────────
/// 旧实现留了个口子：只要模型被任一启用渠道声明/发现就放行（按 0 计费），
/// 理由是「列表看得到、调用却 503」体验割裂。现在列表侧（`/v1/models` 与
/// `/api/models/available`）已经同步剔除未定价模型，「看得到」不再成立，
/// 这个口子只剩下「渠道声明即可白嫖」的效果，与产品要求（没有售价就不让用）
/// 相反，故移除。
///
/// 免费模型仍可用：它在定价目录里有 `price_type = "free"` 条目（0 计费），
/// `get_price` 命中即放行。管理员要放开一个模型，正确做法是在模型管理里
/// 给它配价（哪怕配成免费），而不是让渠道声明替它兜底。
///
/// ── 口径（下架 = 彻底关死，2026-12）──────────────────────────
/// 价格页点「下架」（`listed=false`）与「未定价」同拦：调用 403
/// `model_not_listed`、清单（`retain_customer_models` / `customer_visible`）同步剔除。
/// 错误码与未定价分开，客户端能区分「找管理员配价」与「等服务恢复」。
/// 注意这一刀与模型管理的 per-provider 家级开关是**两个独立维度**：
/// 家级开关关的是「哪家供应商不承载」，下架关的是「这个模型名整体不可用」。
pub(crate) fn ensure_model_priced(
    state: &AppState,
    model: &str,
) -> Result<(), (StatusCode, Json<Value>)> {
    match state.pricing_store.get_price(model) {
        None => Err(openai_error_response(
            "model_not_priced",
            &format!("Model '{model}' has no price configured, contact admin"),
            StatusCode::FORBIDDEN,
        )),
        Some(p) if !p.listed => Err(openai_error_response(
            "model_not_listed",
            &format!("Model '{model}' is currently delisted, contact admin"),
            StatusCode::FORBIDDEN,
        )),
        _ => Ok(()),
    }
}

/// 脱敏规则的 provider 作用域标识（对齐 Agent2API `sanitize.applies_to(provider_id)`）。
///
/// A2A 的 `provider_id` 是「家」的 id（workbuddy / qoder …）。AIGX 的渠道有两种形态：
/// - **账号型渠道**（`channel_type = account`）：真正干活的是绑定账号，取该渠道下
///   首个非空 `provider` —— 用户在脱敏作用域里写的正是这个家名；
/// - 其余渠道：没有「家」的概念，退化为渠道类型名（`openai_compatible` / `anthropic` …）。
///
/// 取不到渠道（例如候选渠道已失效）时返回空串：空串只有在作用域列表为空（= 全部）
/// 时才命中，与「拿不准就按全部处理」的保守方向一致。
pub(crate) fn sanitize_provider_id(
    state: &AppState,
    channel: Option<&crate::channel::Channel>,
) -> String {
    let Some(channel) = channel else {
        return String::new();
    };
    if channel.channel_type == crate::channel::ChannelType::Account {
        // 账号型渠道的「家」在账号上；取不到（无账号 / provider 为空）→ 空串。
        return state
            .account_sessions
            .provider_for_channel(&channel.id)
            .unwrap_or_default();
    }
    channel.channel_type.as_str().to_string()
}

/// 转发点脱敏（归一化消息列表）：主开关 + provider 作用域，就地改写 `messages`。
///
/// 调用点必须是「这一家即将发送之前」（A2A `send_body` 的时机）。每次尝试的
/// 请求都是从同一份原始 `chat_req` 克隆出来的，所以在循环里逐次调用不会叠加改写。
pub(crate) fn sanitize_attempt_messages(
    state: &AppState,
    channel: Option<&crate::channel::Channel>,
    messages: &mut [crate::bridge::ChatMessage],
) {
    if !crate::config::sanitize_fingerprints_enabled() {
        return;
    }
    let provider = sanitize_provider_id(state, channel);
    crate::sanitize::sanitize_messages_for_provider(&provider, messages);
}

/// 模型是否由任一启用渠道声明或发现（models 非空 = 白名单；空 = 全部，用发现快照）。
///
/// 账号型渠道的模型声明在账号上（`AccountSession.models`），渠道级 models 通常
/// 为空 —— 只查渠道会让「只在账号池里声明的模型」被误判为未声明。
///
/// `alias` = 用户可见名（origin）。F8：账号分支复刻
/// `AccountBridge::rules_allow_model` 的 alias-aware 口径 —— target 在统一
/// 模型管理里 `default_enabled=false`、但别名绑定启用时，账号池**确实**能
/// 服务它，不得判成「未声明」而把 Hub 兜底放进来。
pub(crate) fn model_declared_by_channel(
    state: &AppState,
    model: &str,
    alias: Option<&str>,
) -> bool {
    // 走只读快照（`Arc<Vec<Channel>>`）：每请求都会调用，返回的 Arc 仅做一次
    // 指针拷贝，避免 `list()` 那样每请求 clone 全部渠道（含凭证字段）。
    let channels = state.channel_store.snapshot();
    channels.iter().any(|c| {
        if !c.is_enabled() {
            return false;
        }
        if c.channel_type == crate::channel::ChannelType::Account {
            return state.account_sessions.for_channel(&c.id).iter().any(|s| {
                // F8：与账号池规则门复用**同一个纯函数**（alias-aware：
                // target default-disabled 但别名绑定启用 → 视为已声明）。
                let rule_allows = crate::bridge::account::AccountBridge::rules_allow_model(
                    &state.model_rules,
                    &s.provider,
                    model,
                    alias,
                );
                s.status == "enabled"
                    && rule_allows
                    && (s.models.iter().any(|m| m.eq_ignore_ascii_case(model))
                        || (s.models.is_empty()
                            && c.effective_models()
                                .iter()
                                .any(|m| m.eq_ignore_ascii_case(model))))
            });
        }
        !state
            .model_rules
            .is_disabled(c.channel_type.as_str(), model)
            && c.effective_models()
                .iter()
                .any(|m| m.eq_ignore_ascii_case(model))
    })
}

/// 进程级 Key 轮询游标：按 `channel.id` 稳定映射到 `active_keys()` 下标。
///
/// 每渠道一个递增计数器，取模当前可用 Key 数。**进程级轮询**而非每请求随机
/// ——避免同渠道多 Key 抖动，也让负载在 Key 间均匀分布。`Mutex<HashMap>` 只在
/// 选 Key 的瞬间持有，条目数 = 有请求过的渠道数。
fn next_key_cursor(channel_id: &str, len: usize) -> usize {
    use std::sync::{Mutex, OnceLock};
    static CURSORS: OnceLock<Mutex<std::collections::HashMap<String, usize>>> = OnceLock::new();
    let cursors = CURSORS.get_or_init(|| Mutex::new(std::collections::HashMap::new()));
    let mut guard = cursors.lock().unwrap_or_else(|e| e.into_inner());
    let slot = guard.entry(channel_id.to_string()).or_insert(0);
    let idx = if len == 0 { 0 } else { *slot % len };
    *slot = (*slot).wrapping_add(1);
    idx
}

/// 数据面选 Key：多 Key 渠道按进程级轮询取一把**明文 Key**，无可用 Key 返回
/// `None`（调用方回落 legacy 单 Key）。
pub(crate) fn select_data_plane_key(ch: &crate::channel::Channel) -> Option<String> {
    let keys = ch.active_keys();
    if keys.is_empty() {
        return None;
    }
    let idx = next_key_cursor(&ch.id, keys.len());
    Some(ch.decode_key(keys[idx]))
}

/// 管理面取一把 Key 的明文。
///
/// 委托 [`crate::channel::Channel::primary_key`]（单一口径）：active 第一把 →
/// 其余 `api_keys` 第一把 → legacy `decode_api_key`（`api_keys` 为空时）。
pub(crate) fn first_usable_key(ch: &crate::channel::Channel) -> String {
    ch.primary_key()
}

/// 是否为「换一把 Key 可能恢复」的认证 / 额度失败。
///
/// 只认 401/403（凭据失效）、402 与上游显式「额度不足」类 code —— **5xx /
/// 超时 / 流中断不在内**：那些换 Key 可能重复计费，应交由渠道级 failover
/// 处理而非同渠道内部重试。
pub(crate) fn is_key_auth_failure(e: &crate::bridge::BridgeError) -> bool {
    use crate::bridge::BridgeError;
    match e {
        BridgeError::AuthError(_) | BridgeError::InvalidUpstreamCredentials(_) => true,
        BridgeError::UpstreamStatus {
            status,
            parsed,
            message,
            ..
        } => {
            if matches!(*status, 401..=403) {
                return true;
            }
            // 5xx 一律不换 Key：请求可能已被上游受理，换 Key 重发会重复计费，
            // 应交给渠道级 failover（其中的 5xx 语义保持不变）。
            if *status >= 500 {
                return false;
            }
            let code = parsed
                .as_ref()
                .and_then(|p| p.code.as_deref())
                .unwrap_or("");
            let text = parsed
                .as_ref()
                .and_then(|p| p.message.as_deref())
                .unwrap_or(message)
                .to_ascii_lowercase();
            matches!(
                code,
                "insufficient_quota"
                    | "quota_exceeded"
                    | "billing_hard_limit_reached"
                    | "insufficient_user_quota"
            ) || text.contains("insufficient quota")
                || text.contains("quota exceeded")
                || text.contains("insufficient balance")
        }
        _ => false,
    }
}

/// chat 数据面专用 Key 轮询游标：与 [`next_key_cursor`] 分开维护，保证每个
/// chat 请求对同一渠道**只推进一次**（plan 阶段构造的 bridge 会用主游标选一把，
/// 但 chat 会按本游标显式重选并记录 Key id，用于认证失败的精确归因）。
fn chat_key_cursor(channel_id: &str, len: usize) -> usize {
    use std::sync::{Mutex, OnceLock};
    static CHAT_CURSORS: OnceLock<Mutex<std::collections::HashMap<String, usize>>> =
        OnceLock::new();
    let cursors = CHAT_CURSORS.get_or_init(|| Mutex::new(std::collections::HashMap::new()));
    let mut guard = cursors.lock().unwrap_or_else(|e| e.into_inner());
    let slot = guard.entry(channel_id.to_string()).or_insert(0);
    let idx = if len == 0 { 0 } else { *slot % len };
    *slot = (*slot).wrapping_add(1);
    idx
}

/// chat 数据面选 Key 并用它重建渠道级 bridge，返回 `(key_id, bridge)`。
///
/// 仅多 Key 渠道（`active_keys().len() >= 2`）生效；单 Key / legacy 渠道返回
/// `None`，调用方沿用 plan 阶段构造的 bridge。每个 chat 请求对同一渠道按
/// [`chat_key_cursor`] 推进一次 → Key 间轮询。选中即把 id 计入本轮「已尝试」，
/// 认证失败时据此精确归因（不会误伤下一把 Key）。
pub(crate) fn select_chat_key_bridge(
    state: &AppState,
    ch: &crate::channel::Channel,
) -> Option<(String, Arc<dyn Bridge>)> {
    let keys = ch.active_keys();
    if keys.len() < 2 {
        return None;
    }
    let idx = chat_key_cursor(&ch.id, keys.len());
    let key = keys[idx];
    let bridge = build_channel_bridge_at_with_key(state, ch, &ch.base_url, &ch.decode_key(key))?;
    Some((key.id.clone(), bridge))
}

/// 同渠道认证失败后换下一把 Key：返回第一把**本轮尚未尝试过**的可用 Key 及其
/// 重建的 bridge；全部尝试过返回 `None`。
///
/// 仅渠道级 `base_url` 类型可重建（账号/插件/CF 无渠道级凭证，`active_keys`
/// 也为空 → 直接 `None`）。
pub(crate) fn next_key_bridge(
    state: &AppState,
    ch: &crate::channel::Channel,
    tried: &[String],
) -> Option<(String, Arc<dyn Bridge>)> {
    let keys = ch.active_keys();
    if keys.len() < 2 {
        return None;
    }
    for key in keys {
        if tried.iter().any(|id| id == &key.id) {
            continue;
        }
        // 个别 Key 可能无法构造 bridge（如 Vertex 服务账号 JSON 解析失败）：
        // 跳过该把，继续找下一把可用 Key，而不是整轮直接放弃。
        let Some(bridge) =
            build_channel_bridge_at_with_key(state, ch, &ch.base_url, &ch.decode_key(key))
        else {
            continue;
        };
        return Some((key.id.clone(), bridge));
    }
    None
}

/// Key 认证失败短冷却秒数（仅认证/额度失败写入，避免每请求写盘）。
const KEY_AUTH_COOLDOWN_SECS: i64 = 60;

/// 回写 Key 级失败：`last_error` + 短冷却（刷新后该 Key 在冷却期内不参与选路）。
///
/// 只在认证类失败时调用；写盘走 [`crate::channel::ChannelStore::record_key_failure`]
/// 的锁内原地更新（避免 `get → update` 整条替换在并发管理编辑时互相覆盖），
/// 写盘失败仅记日志（不阻断 failover）。
pub(crate) fn persist_key_failure(state: &AppState, channel_id: &str, key_id: &str, error: &str) {
    let until = chrono::Utc::now().timestamp() + KEY_AUTH_COOLDOWN_SECS;
    state
        .channel_store
        .record_key_failure(channel_id, key_id, error, Some(until));
}

/// 渠道级 `base_url` 的 bridge 构造（**主入口与备用入口共用同一口径**）。
///
/// 只覆盖有渠道级地址的四种类型；账号型渠道的上游地址由账号的 `base_url`
/// 决定（`AccountBridge` 内部按账号构造），插件/CF 没有渠道级地址 —— 一律
/// 返回 `None`，备用入口对它们不生效（管理面写入口也已拒绝配置）。
///
/// 备用入口复用同一个 `state.http_client`（同一代理出口），只替换地址 ——
/// 「不改变账号选择、代理出口与选路结果」在构造层就成立。
pub(crate) fn build_channel_bridge_at(
    state: &AppState,
    ch: &crate::channel::Channel,
    base_url: &str,
) -> Option<Arc<dyn Bridge>> {
    // 多 Key 渠道按进程级轮询选一把；无可用 Key 回落 legacy 单 Key。
    let key = match select_data_plane_key(ch) {
        Some(k) => k,
        None => ch.decode_api_key(),
    };
    build_channel_bridge_at_with_key(state, ch, base_url, &key)
}

/// 用**显式明文 Key** 构造渠道级 bridge。
///
/// 数据面正常选路走 [`build_channel_bridge_at`]（内部轮询选 Key）；chat 的
/// 认证失败换 Key 路径用它按指定的下一把 Key 重建同一渠道的 bridge。
pub(crate) fn build_channel_bridge_at_with_key(
    state: &AppState,
    ch: &crate::channel::Channel,
    base_url: &str,
    key: &str,
) -> Option<Arc<dyn Bridge>> {
    let client = &state.http_client;
    match ch.channel_type {
        crate::channel::ChannelType::OpenaiCompatible => {
            Some(crate::bridge::openai::make_bridge_with_quirks(
                base_url,
                key,
                client,
                ch.quirks.clone(),
            ))
        }
        crate::channel::ChannelType::Anthropic => {
            Some(crate::bridge::anthropic::make_bridge_with_quirks(
                base_url,
                key,
                client,
                ch.quirks.clone(),
            ))
        }
        crate::channel::ChannelType::Gemini => {
            Some(crate::bridge::gemini::make_bridge_with_quirks(
                base_url,
                key,
                client,
                ch.quirks.clone(),
            ))
        }
        crate::channel::ChannelType::Zai => Some(crate::bridge::zai::make_bridge_with_quirks(
            base_url,
            key,
            client,
            ch.quirks.clone(),
        )),
        // Vertex：服务账号 JSON 存在 api_key；项目/区域在 quirks。
        // 解析失败返回 None（渠道不进入候选，管理面保存时已做同样校验）。
        crate::channel::ChannelType::Vertex => {
            crate::bridge::gemini::make_vertex_bridge_with_quirks(
                base_url,
                &ch.quirks.vertex_project,
                &ch.quirks.vertex_location,
                key,
                client,
                ch.quirks.clone(),
            )
            .ok()
        }
        _ => None,
    }
}

/// 第 `tried` 个备用入口（从 0 开始）的地址与 bridge；没有更多返回 `None`。
///
/// 列表来自 [`crate::channel::Channel::trusted_backup_base_urls`]（运行期再过滤
/// 一次：仅可信 HTTPS、去重、排除主入口），顺序即配置顺序。
pub(crate) fn next_backup_bridge(
    state: &AppState,
    ch: &crate::channel::Channel,
    tried: usize,
) -> Option<(String, Arc<dyn Bridge>)> {
    let entry = ch.trusted_backup_base_urls().into_iter().nth(tried)?;
    let bridge = build_channel_bridge_at(state, ch, &entry)?;
    Some((entry, bridge))
}

/// 通用「连接失败切备用入口」重试器（E1 扩展：非 chat 端点共用一份逻辑）。
///
/// `call` 用当前 bridge 发一次；仅当错误是 **DNS 解析 / 连接建立失败** 时，
/// 按序用 `backup_base_urls` 重建 bridge 重试；其余错误（上游 5xx/429/超时/
/// 请求已受理后的传输错误）原样返回，交给外层 failover。
///
/// 返回 `(结果, 最终使用的 bridge)`：调用方若有后续调用（auto-continue 等）
/// 必须用最终 bridge，而不是选路那一刻的那一个。
pub(crate) async fn call_with_backup_entries<T, F, Fut>(
    state: &AppState,
    ch: Option<&crate::channel::Channel>,
    mut bridge: Arc<dyn Bridge>,
    mut call: F,
) -> (Result<T, crate::bridge::BridgeError>, Arc<dyn Bridge>)
where
    F: FnMut(Arc<dyn Bridge>) -> Fut,
    Fut: std::future::Future<Output = Result<T, crate::bridge::BridgeError>>,
{
    let mut tried = 0usize;
    loop {
        match call(Arc::clone(&bridge)).await {
            Err(error) if crate::bridge::reachability::is_connect_failure(&error) => {
                match ch.and_then(|ch| next_backup_bridge(state, ch, tried)) {
                    Some((entry, next)) => {
                        tried += 1;
                        tracing::warn!(
                            "channel {:?} 主/上一个入口连接失败（{error}），改试备用入口 #{tried} {entry}",
                            ch.map(|c| c.id.as_str()).unwrap_or_default()
                        );
                        bridge = next;
                    }
                    None => return (Err(error), bridge),
                }
            }
            other => return (other, bridge),
        }
    }
}

/// 非流式聊天 + 备用入口：主入口 **DNS 解析失败 / 连接建立失败** 时按序改试
/// 备用入口；其余错误（上游 5xx/429、超时、解析失败、请求已受理后的传输错误）
/// 原样返回，交给外层 failover。
///
/// `model` 为上游真名覆盖（语义同 [`crate::bridge::Bridge::chat_with_model`]，
/// 备用入口与主入口发同一个上游模型名）。
///
/// 返回 `(结果, 最终使用的 bridge)`：自动续写复用成功轮的 bridge（可能是备用
/// 入口那一个）。每次换入口记一条 warn（排障可见「为什么这次走了备用」）。
pub(crate) async fn chat_with_backup_entries(
    state: &AppState,
    ch: Option<&crate::channel::Channel>,
    bridge: Arc<dyn Bridge>,
    req: &crate::bridge::ChatFormat,
    model: &str,
    ctx: &crate::bridge::BridgeContext,
) -> (
    Result<crate::bridge::ChatResponse, crate::bridge::BridgeError>,
    Arc<dyn Bridge>,
) {
    call_with_backup_entries(state, ch, bridge, |b| async move {
        b.chat_with_model(req, model, ctx).await
    })
    .await
}

/// 流式聊天 + 备用入口（语义同 [`chat_with_backup_entries`]）。
///
/// 只重试 `chat_stream` **建流阶段**的连接失败；建流成功后的流内错误由既有
/// 首事件守卫/failover 处理，不在这里换入口（避免重复计费）。
pub(crate) async fn chat_stream_with_backup_entries(
    state: &AppState,
    ch: Option<&crate::channel::Channel>,
    bridge: Arc<dyn Bridge>,
    req: &crate::bridge::ChatFormat,
    model: &str,
    ctx: &crate::bridge::BridgeContext,
) -> (
    Result<crate::bridge::ChatChunkStream, crate::bridge::BridgeError>,
    Arc<dyn Bridge>,
) {
    call_with_backup_entries(state, ch, bridge, |b| async move {
        b.chat_stream_with_model(req, model, ctx).await
    })
    .await
}

/// 渠道候选元组：bridge + 渠道 id + 渠道快照（映射/成本价解析用）。
///
/// 数据面选路阶段用 `Arc<Channel>` 共享（见 `channel_store` 的 `_arc` 选择器）；
/// 到这里才 clone 出 owned `Channel`——每个候选仅深拷贝**一次**，而不是
/// 选路/裁剪/failover 各拷一遍。
pub(crate) type BridgeCandidate = (
    Arc<dyn Bridge>,
    Option<String>,
    Option<crate::channel::Channel>,
);

#[cfg(test)]
mod tests {
    use super::channel_matches_allowed_providers;
    use crate::channel::ChannelType;

    /// 造一个最小 `Channel`（只为候选排序/分组单测）。
    fn sample(id: &str, priority: i64) -> crate::channel::Channel {
        serde_json::from_value(serde_json::json!({
            "id": id,
            "name": format!("ch-{id}"),
            "channel_type": "openai_compatible",
            "base_url": "https://upstream.example.com",
            "api_key": "sk-test",
            "priority": priority,
            "status": "enabled",
            "models": ["deepseek-chat"],
        }))
        .expect("测试渠道构造")
    }

    fn disabled(id: &str, priority: i64) -> crate::channel::Channel {
        let mut ch = sample(id, priority);
        ch.status = "disabled".to_string();
        ch
    }

    /// 认证/额度失败分类：401/402/403 与额度文案换 Key；5xx / 429 不换。
    #[test]
    fn key_auth_failure_classification() {
        use crate::bridge::BridgeError;
        assert!(super::is_key_auth_failure(&BridgeError::upstream_status(
            401, "nope"
        )));
        assert!(super::is_key_auth_failure(&BridgeError::upstream_status(
            402, "pay"
        )));
        assert!(super::is_key_auth_failure(&BridgeError::upstream_status(
            403,
            "forbidden"
        )));
        // 5xx 一律不换 Key（可能已受理，换 Key 重发会重复计费）。
        assert!(!super::is_key_auth_failure(&BridgeError::upstream_status(
            500,
            "insufficient quota"
        )));
        assert!(!super::is_key_auth_failure(&BridgeError::upstream_status(
            503,
            "unavailable"
        )));
        // 429 限流不是认证失败。
        assert!(!super::is_key_auth_failure(&BridgeError::upstream_status(
            429,
            "slow down"
        )));
        // 4xx + 额度文案（无显式 code）也算可换 Key。
        assert!(super::is_key_auth_failure(&BridgeError::upstream_status(
            400,
            "insufficient balance"
        )));
        assert!(super::is_key_auth_failure(&BridgeError::upstream_status(
            400,
            "quota exceeded"
        )));
        // 显式 code 形态（parsed.code）。
        let parsed = crate::bridge::UpstreamErrorView {
            kind: None,
            message: None,
            code: Some("insufficient_quota".to_string()),
            param: None,
        };
        let with_code = BridgeError::UpstreamStatus {
            status: 400,
            message: "x".to_string(),
            parsed: Some(Box::new(parsed)),
            wire: crate::bridge::UpstreamWire::OpenAI,
            retry_after: None,
        };
        assert!(super::is_key_auth_failure(&with_code));
    }

    /// 数据面选 Key：连续两次对同一渠道轮询到不同 Key（唯一渠道 id 隔离游标）。
    #[test]
    fn select_data_plane_key_round_robins() {
        let mut ch = sample("rotate-key-unique-7f3a", 0);
        let mk = |id: &str, secret: &str| crate::channel::ChannelKey {
            id: id.to_string(),
            secret: secret.to_string(),
            key_hint: id.to_string(),
            note: String::new(),
            status: "enabled".to_string(),
            cooldown_until: None,
            last_error: None,
            last_used_at: None,
            added_at: None,
        };
        ch.api_keys = vec![mk("a", "sk-a"), mk("b", "sk-b")];
        let first = super::select_data_plane_key(&ch).expect("有可用 Key");
        let second = super::select_data_plane_key(&ch).expect("有可用 Key");
        assert_ne!(
            first, second,
            "连续两次应轮询到不同 Key，实得 {first}/{second}"
        );
        // 无可用 Key → None（调用方回落 legacy）。
        let mut none = sample("rotate-key-none-7f3a", 0);
        none.api_keys.clear();
        assert!(super::select_data_plane_key(&none).is_none());
    }

    /// ★本次口径：候选池 = **全部**渠道，disabled 也在池内（只是排最后）。
    ///
    /// 旧实现按 `is_enabled()` 过滤，39 个渠道只剩 4 个进候选、
    /// `glm-4.7-flash` 更只剩 1 个 —— 用户以为 failover 没生效。断言「disabled 也
    /// 在 kept 里」就是这个口径的钉子。
    #[test]
    fn classify_chat_test_channels_keeps_disabled_channels_as_candidates() {
        let (kept, excluded) = super::classify_chat_test_channels(
            vec![sample("on", 10), disabled("off", 99)],
            "deepseek-chat",
        );
        let ids: Vec<&str> = kept.iter().map(|c| c.id.as_str()).collect();
        assert_eq!(
            ids,
            vec!["on", "off"],
            "disabled 渠道必须留在候选池里（排最后，但仍然会试）"
        );
        assert!(
            excluded.is_empty(),
            "没有「白名单明确不含」的渠道时不该有排除项：{excluded:?}"
        );
    }

    /// 只有「`models` 白名单明确写了别的模型」才真剔除 —— 试了必然 4xx 的请求
    /// 不该浪费整条链的时间；`models` 留空（声明全部）但快照未收录的属于弱证据，
    /// 快照可能过期，仍然进候选。
    #[test]
    fn classify_chat_test_channels_only_excludes_explicit_whitelist_mismatch() {
        let mut whitelist_other = sample("white-other", 10);
        whitelist_other.models = vec!["other-model".to_string()];
        let mut snapshot_lacks = sample("snapshot-lacks", 20);
        snapshot_lacks.models = Vec::new();
        snapshot_lacks.discovered_models = vec!["other-model".to_string()];

        let (kept, excluded) = super::classify_chat_test_channels(
            vec![whitelist_other, snapshot_lacks, sample("kept", 5)],
            "deepseek-chat",
        );
        let kept_ids: Vec<&str> = kept.iter().map(|c| c.id.as_str()).collect();
        assert!(
            kept_ids.contains(&"snapshot-lacks"),
            "快照未收录是弱证据（可能过期），仍要进候选：{kept_ids:?}"
        );
        assert!(
            kept_ids.contains(&"kept"),
            "明确声明的渠道必须在候选里：{kept_ids:?}"
        );
        assert_eq!(
            kept_ids.len(),
            2,
            "弱证据渠道要真的加回候选（只 continue 不加回 = 静默丢掉）：{kept_ids:?}"
        );
        let reasons: Vec<(&str, &str)> = excluded
            .iter()
            .map(|f| (f.channel_id.as_str(), f.reason.as_str()))
            .collect();
        assert_eq!(excluded.len(), 1, "只有白名单明确不含才剔除：{reasons:?}");
        assert_eq!(reasons[0].0, "white-other");
        assert!(
            reasons[0].1.contains("白名单"),
            "原因要说清楚：{}",
            reasons[0].1
        );
    }

    /// 判据与改造前一致：**没有**渠道声明该模型时，退 `models` 留空的渠道兜底。
    #[test]
    fn classify_chat_test_channels_falls_back_to_all_models_channels() {
        let mut empty_models = sample("no-models", 3);
        empty_models.models = Vec::new();
        let (kept, _excluded) =
            super::classify_chat_test_channels(vec![empty_models], "some-unlisted-model");
        assert_eq!(kept.len(), 1, "无渠道声明该模型时退「models 为空」的渠道");
        assert_eq!(kept[0].id, "no-models");
    }

    /// ★三档排序：健康 → 冷却/断开/限流 → **已禁用**；档内按 priority 降序，
    /// 同档同优先级保持渠道表顺序（稳定，不引入随机）。冷却与禁用**都不丢**。
    #[test]
    fn chat_test_candidates_order_by_tier_then_priority() {
        let picks = super::order_chat_test_candidates(
            vec![
                disabled("off-high", 99),
                sample("cooling", 50),
                sample("healthy-low", 1),
                sample("healthy-high", 30),
            ],
            |ch| {
                if !ch.is_enabled() {
                    (super::CHAT_TEST_TIER_DISABLED, Some("已禁用".to_string()))
                } else if ch.id == "cooling" {
                    (super::CHAT_TEST_TIER_THROTTLED, Some("冷却中".to_string()))
                } else {
                    (super::CHAT_TEST_TIER_HEALTHY, None)
                }
            },
        );
        let ids: Vec<&str> = picks.iter().map(|p| p.channel.id.as_str()).collect();
        assert_eq!(
            ids,
            vec!["healthy-high", "healthy-low", "cooling", "off-high"],
            "健康优先、其次限流/冷却、disabled 排最后；档内按 priority 降序"
        );
        assert_eq!(picks.len(), 4, "四个渠道一个都不能丢");
        assert_eq!(
            picks[3].tier,
            super::CHAT_TEST_TIER_DISABLED,
            "disabled 档位要如实标出，供 attempt_details.notice 使用"
        );
        assert!(picks[3]
            .notice
            .as_deref()
            .is_some_and(|n| n.contains("已禁用")));
    }

    /// 同档同优先级**保持渠道表顺序**（稳定排序，不引入随机）：
    /// 数据面在组内做 weight 加权随机，调试入口必须可复现。
    #[test]
    fn chat_test_candidates_keep_store_order_within_same_priority() {
        let picks =
            super::order_chat_test_candidates(vec![sample("a", 5), sample("b", 5)], |_ch| {
                (super::CHAT_TEST_TIER_HEALTHY, None)
            });
        let ids: Vec<&str> = picks.iter().map(|p| p.channel.id.as_str()).collect();
        assert_eq!(ids, vec!["a", "b"], "同优先级保持入参（渠道表）顺序");
    }

    /// 表驱动：Key 级 provider 白名单在各渠道形态下的判定。
    ///
    /// 核心回归：插件渠道必须按 `plugin_provider` 匹配——用字面量
    /// `"plugin"` 会让配了白名单的 Key 把全部插件渠道筛掉（生产实证）。
    #[test]
    fn allowed_providers_table() {
        let allowed = vec!["kiro".to_string(), "anthropic".to_string()];
        let cases: &[(ChannelType, &str, bool, &str)] = &[
            (
                ChannelType::Plugin,
                "kiro",
                true,
                "插件渠道按 plugin_provider 命中",
            ),
            (
                ChannelType::Plugin,
                "astudio",
                false,
                "未命中白名单必须拦截",
            ),
            (
                ChannelType::Plugin,
                "",
                false,
                "空 plugin_provider 不能蒙混",
            ),
            (
                ChannelType::OpenaiCompatible,
                "",
                false,
                "渠道型仍按 channel_type 判定",
            ),
            (ChannelType::Anthropic, "", true, "渠道型命中"),
            (
                ChannelType::Account,
                "",
                true,
                "账号型在选号层过滤，这里放行",
            ),
        ];
        for (ty, plugin_provider, expected, why) in cases {
            assert_eq!(
                channel_matches_allowed_providers(*ty, plugin_provider, &allowed),
                *expected,
                "{why}（{ty:?}/{plugin_provider:?}）"
            );
        }
        // 白名单写字面量 "plugin" 不再放行所有插件渠道（它不是 provider id）
        assert!(!channel_matches_allowed_providers(
            ChannelType::Plugin,
            "kiro",
            &["plugin".to_string()]
        ));
    }

    /// Hub 兜底门禁：Key 明确排除 cloudflare 时**不得**兜底；显式包含才放行；
    /// 统一模型禁用同样拦下。这三格是「不得把 key 排除的供应商悄悄打上去」的钉子。
    #[test]
    fn hub_fallback_respects_key_provider_filter_and_model_rules() {
        let none: Option<&[String]> = None;
        assert!(
            super::hub_fallback_allowed(none, false),
            "Key 不限 provider（None）→ 允许兜底"
        );
        let allows_cf = vec!["cloudflare".to_string(), "anthropic".to_string()];
        assert!(
            super::hub_fallback_allowed(Some(&allows_cf), false),
            "白名单显式含 cloudflare → 允许兜底"
        );
        let excludes_cf = vec!["anthropic".to_string()];
        assert!(
            !super::hub_fallback_allowed(Some(&excludes_cf), false),
            "Key 明确排除 cloudflare → 必须拒绝兜底（白名单绕过是真 bug）"
        );
        assert!(
            !super::hub_fallback_allowed(Some(&allows_cf), true),
            "统一模型管理禁用该 provider 模型 → 拒绝兜底"
        );
    }

    /// 失败终态归因：可重试失败不写 used_channel_id，必须退回最后一次实际尝试
    /// 的渠道（这是 404/405/5xx 行丢归因的根因）。
    #[test]
    fn failure_attribution_keeps_last_attempted_channel() {
        assert_eq!(
            super::resolve_failure_channel_id(Some("ok"), Some("last")).as_deref(),
            Some("ok"),
            "成功渠道优先"
        );
        assert_eq!(
            super::resolve_failure_channel_id(None, Some("last-502")).as_deref(),
            Some("last-502"),
            "可重试失败终态必须保留最后尝试渠道"
        );
        assert_eq!(
            super::resolve_failure_channel_id(None, None),
            None,
            "确实没有渠道（Hub 兜底）时如实留空 id"
        );
    }

    /// 日志 provider：渠道反查优先；无渠道（Hub 兜底）回落 bridge 自报身份。
    #[test]
    fn log_provider_falls_back_to_hub_identity() {
        assert_eq!(
            super::resolve_log_provider(Some("gemini".into()), Some("hub:cloudflare")).as_deref(),
            Some("gemini"),
            "有渠道时按渠道口径，不写 hub 身份"
        );
        assert_eq!(
            super::resolve_log_provider(None, Some("hub:cloudflare")).as_deref(),
            Some("hub:cloudflare"),
            "无渠道 Hub 兜底必须自报身份，不能再出现空 provider"
        );
        assert_eq!(super::resolve_log_provider(None, None), None);
    }

    /// 独立临时目录里的真实 `ModelMapper`（映射行为测试用）。
    fn test_mapper(tag: &str) -> crate::model::ModelMapper {
        use std::sync::atomic::{AtomicU64, Ordering};
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let seq = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "aigx-resolve-mapper-{tag}-{}-{seq}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        crate::model::ModelMapper::new(std::sync::Arc::new(crate::storage::FileStore::new(dir)))
    }

    /// ★选路键：全局映射 target；provider 维度条目（无家上下文）不参与。
    ///
    /// 覆盖生产的 `deepseek-v4.1-flash → sn-deepseek-v4-1-flash-1017` 形态，
    /// 并钉住「provider 维度映射本轮不接线」的决策：`resolve(None)` 不应用
    /// 带 provider 的条目（数据面没有「家」上下文，channel_type ≠ provider）。
    #[test]
    fn routing_model_uses_global_mapping_only() {
        let mapper = test_mapper("routing");
        mapper
            .set_custom(
                "deepseek-v4.1-flash".into(),
                "sn-deepseek-v4-1-flash-1017".into(),
            )
            .unwrap();
        mapper
            .upsert_mapping(
                "scoped-alias",
                "xiaohuanxiong-target",
                Some("xiaohuanxiong"),
                None,
                None,
                None,
            )
            .unwrap();

        assert_eq!(
            super::routing_model_for(&mapper, "deepseek-v4.1-flash"),
            "sn-deepseek-v4-1-flash-1017",
            "选路键必须是全局映射后的上游真名"
        );
        // 上游真名自身不再二次改名（链路幂等）
        assert_eq!(
            super::routing_model_for(&mapper, "sn-deepseek-v4-1-flash-1017"),
            "sn-deepseek-v4-1-flash-1017"
        );
        // provider 维度条目在无家上下文的选路路径不生效（明确保留的决策）
        assert_eq!(
            super::routing_model_for(&mapper, "scoped-alias"),
            "scoped-alias"
        );
        // 关掉的别名回到原名（映射不参与改名，与 ModelMapper 契约一致）
        mapper.set_enabled("deepseek-v4.1-flash", false).unwrap();
        assert_eq!(
            super::routing_model_for(&mapper, "deepseek-v4.1-flash"),
            "deepseek-v4.1-flash"
        );
    }

    /// ★Hub 可用性门禁：账号池为空且兜底无凭证 → 不追加 Hub 候选。
    /// （生产事故：空 key 匿名调用 → CF 401 → 客户端 invalid_api_key。）
    #[test]
    fn hub_backend_availability_requires_credentials_or_accounts() {
        // 空账号 + 无凭证 → 不可用（不追加）
        assert!(!super::hub_backend_available(false, false));
        // 有账号（哪怕无兜底 key）→ 可用
        assert!(super::hub_backend_available(true, false));
        // 无账号但有兜底凭证（或显式允许匿名）→ 可用
        assert!(super::hub_backend_available(false, true));
        assert!(super::hub_backend_available(true, true));
    }

    /// ★无候选的统一错误码：503 `no_bridge`（不再被 Hub 401 掩盖）。
    #[test]
    fn no_bridge_error_is_503_with_code() {
        let (status, axum::Json(body)) = super::no_bridge_error();
        assert_eq!(status, axum::http::StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(
            body.get("error")
                .and_then(|e| e.get("code"))
                .and_then(|c| c.as_str()),
            Some("no_bridge")
        );
    }

    /// ★Keep 规则（与 agent 共用）：模型由启用渠道声明时，剔除仅 Hub 的
    /// 兜底候选；声明=false（仅别名暴露）时保留 Hub。
    #[test]
    fn keep_rule_suppresses_hub_only_candidates_when_declared() {
        use super::keep_global_candidate;
        // declared=true：真实渠道候选保留、Hub（无渠道）剔除
        assert!(keep_global_candidate(true, true));
        assert!(!keep_global_candidate(false, true));
        // declared=false：Hub 兜底照常保留（仅全局映射暴露的语义）
        assert!(keep_global_candidate(true, false));
        assert!(keep_global_candidate(false, false));
    }

    /// ★Hub 兜底决策矩阵：七道输入逐格钉住顺序与原因码。
    /// resolve 的 push 与失败日志的 explain 消费同一判定，这里把每一格都钉死。
    #[test]
    fn hub_decision_matrix_covers_every_gate() {
        use super::HubFallbackDecision as D;
        let none: Option<&[String]> = None;
        let allows_cf = vec!["cloudflare".to_string()];
        let excludes_cf = vec!["anthropic".to_string()];
        // 全放行（开关开）→ 追加
        assert_eq!(
            super::classify_hub_decision(false, true, true, false, none, true, true),
            D::Append
        );
        // 1) 渠道声明（Keep）优先于其余一切门禁——**开关关也仍是 declared**，
        //    真实渠道错误必须原样浮出，不能被「Hub 已禁用」掩盖。
        assert_eq!(
            super::classify_hub_decision(
                true,
                false,
                false,
                true,
                Some(&excludes_cf),
                false,
                false
            ),
            D::Suppressed(super::REASON_HUB_DECLARED_BY_CHANNEL)
        );
        // 2) 全局开关关 → 新原因码（优先于 alias 判定，原因要指对门禁）
        assert_eq!(
            super::classify_hub_decision(false, false, true, false, none, true, true),
            D::Suppressed(super::REASON_HUB_DISABLED_BY_CONFIG)
        );
        assert_eq!(
            super::classify_hub_decision(false, false, false, false, none, true, true),
            D::Suppressed(super::REASON_HUB_DISABLED_BY_CONFIG)
        );
        // 显式 allowed_providers 含 cloudflare 的 Key：开关关时是「被配置禁用」
        // 而不是「白名单排除」（第一级 CF 渠道候选不受本门禁影响）。
        assert!(
            super::hub_fallback_allowed(Some(&allows_cf), false),
            "Key 显式允许 cloudflare 的判定本身不受开关影响"
        );
        assert_eq!(
            super::classify_hub_decision(false, false, true, false, Some(&allows_cf), true, true),
            D::Suppressed(super::REASON_HUB_DISABLED_BY_CONFIG)
        );
        // 3) 开关开、既无声明、也非全局别名暴露 → 不适用（保持 no_bridge）
        assert_eq!(
            super::classify_hub_decision(false, true, false, false, none, true, true),
            D::NotApplicable
        );
        // 4a) 统一模型管理禁用 cloudflare 模型
        assert_eq!(
            super::classify_hub_decision(false, true, true, true, none, true, true),
            D::Suppressed(super::REASON_MODEL_RULES_DISABLED)
        );
        // 4b) Key 白名单排除 cloudflare
        assert_eq!(
            super::classify_hub_decision(false, true, true, false, Some(&excludes_cf), true, true),
            D::Suppressed(super::REASON_HUB_PROVIDER_NOT_ALLOWED)
        );
        // 白名单显式含 cloudflare → 放行
        assert_eq!(
            super::classify_hub_decision(false, true, true, false, Some(&allows_cf), true, true),
            D::Append
        );
        // 5) Hub 后端无凭证 / 专门桥未注册
        assert_eq!(
            super::classify_hub_decision(false, true, true, false, none, false, true),
            D::Suppressed(super::REASON_HUB_NOT_CONFIGURED)
        );
        assert_eq!(
            super::classify_hub_decision(false, true, true, false, none, true, false),
            D::Suppressed(super::REASON_HUB_NOT_CONFIGURED)
        );
    }

    /// ★F2：瞬态过载 503 的识别边界 + 同渠道短重试延迟策略。
    /// 正对照（high demand/overloaded/UNAVAILABLE 命中）与反例（429/401/
    /// 500/普通 503 文案不命中）一起钉住，防「把认证/限流错误也原地重试」。
    #[test]
    fn transient_overload_classification_and_backoff() {
        use crate::bridge::{BridgeError, UpstreamErrorView, UpstreamWire};
        let status = |status: u16, message: &str| BridgeError::UpstreamStatus {
            status,
            message: message.to_string(),
            parsed: None,
            wire: UpstreamWire::Unknown,
            retry_after: None,
        };
        // 命中：Google 两种典型文案 + Gemini 的 gRPC status（parsed.kind）
        assert!(super::is_transient_overload(&status(
            503,
            "This model is currently experiencing high demand."
        )));
        assert!(super::is_transient_overload(&status(
            503,
            "The model is overloaded. Please try again later."
        )));
        let gemini = BridgeError::UpstreamStatus {
            status: 503,
            message: "service unavailable".into(),
            parsed: Some(Box::new(UpstreamErrorView {
                kind: Some("UNAVAILABLE".into()),
                message: None,
                code: Some("503".into()),
                param: None,
            })),
            wire: UpstreamWire::Vertex,
            retry_after: None,
        };
        assert!(super::is_transient_overload(&gemini));
        // 反例：其它状态码 / 普通 503 / 用户错误一律不命中
        assert!(!super::is_transient_overload(&status(429, "high demand")));
        assert!(!super::is_transient_overload(&status(401, "overloaded")));
        assert!(!super::is_transient_overload(&status(500, "overloaded")));
        assert!(!super::is_transient_overload(&status(
            503,
            "backend exploded"
        )));
        // Retry-After 优先且封顶 10s；否则 1s / 3s + 抖动（≤250ms）
        use std::time::Duration;
        assert_eq!(
            super::transient_overload_retry_delay(0, 4, 999),
            Duration::from_secs(4)
        );
        assert_eq!(
            super::transient_overload_retry_delay(1, 60, 0),
            Duration::from_secs(10),
            "Retry-After 必须封顶 10s"
        );
        assert_eq!(
            super::transient_overload_retry_delay(0, 0, 0),
            Duration::from_secs(1)
        );
        assert_eq!(
            super::transient_overload_retry_delay(1, 0, 200),
            Duration::from_millis(3_200)
        );
        assert_eq!(
            super::transient_overload_retry_delay(1, 0, 9_999),
            Duration::from_millis(3_250),
            "抖动本身封顶 250ms"
        );
    }

    /// ★E4：Hub 兜底的次生错误不得覆盖真实渠道错误（终态错误质量）。
    #[test]
    fn prefer_non_hub_error_keeps_real_channel_error() {
        use crate::bridge::BridgeError;
        // 无历史错误 → Hub 错误照常记录（全链只有 Hub 时仍要看到它）
        let mut slot = None;
        super::prefer_non_hub_error(&mut slot, true, BridgeError::AuthError("hub 401".into()));
        assert!(matches!(slot, Some(BridgeError::AuthError(_))));
        // 已有真实渠道错误 → Hub 错误被忽略
        let mut slot = Some(BridgeError::Config("real 503".into()));
        super::prefer_non_hub_error(&mut slot, true, BridgeError::AuthError("hub 401".into()));
        assert!(
            matches!(slot, Some(BridgeError::Config(ref m)) if m == "real 503"),
            "真实渠道错误必须原样浮出，实得 {slot:?}"
        );
        // 真实渠道的后续错误覆盖先前错误（最后一次真实尝试胜出）
        let mut slot = Some(BridgeError::Config("first".into()));
        super::prefer_non_hub_error(&mut slot, false, BridgeError::Config("second".into()));
        assert!(matches!(slot, Some(BridgeError::Config(ref m)) if m == "second"));
    }

    /// ★P2-10：桥「不支持该端点」必须可重试（跳过候选换下一家），而真正的
    /// 本地配置错误仍不可重试；两者都不计渠道失败（不冷却/不熔断）。
    #[test]
    fn unsupported_endpoint_is_retryable_but_local_config_is_not() {
        use crate::bridge::BridgeError;
        use crate::channel::circuit_breaker::FailureType;
        let unsupported =
            BridgeError::Unsupported("this provider does not support reranking".into());
        assert!(
            super::is_retryable_bridge_error(&unsupported),
            "不支持端点的候选应被跳过并继续 failover（P2-10）"
        );
        assert!(
            matches!(
                crate::channel::ChannelStore::classify_bridge_error(&unsupported),
                FailureType::ClientError
            ),
            "跳过候选 ≠ 渠道不健康：不得记失败/冷却"
        );
        // 反向对照：本地配置错误仍是不可重试（重试只会得到同样错误）
        assert!(!super::is_retryable_bridge_error(&BridgeError::Config(
            "missing base_url".into()
        )));
    }

    /// ★P2/F3：route_special 把请求改写到 target 后，选路键按改写后的名字
    /// **重新解析一次**；target 本身是全局别名时得到最终上游真名（渠道只声明
    /// 最终名字也能命中）。
    ///
    /// F3 语义变更：全局映射现在**链式解析到链尾**（`routing_model_for` 走
    /// `resolve_chain`），所以 `compact-alias → upstream-target → real-model-v2`
    /// 的选路键是 `real-model-v2`（旧契约只解析一层、得到 `upstream-target`）。
    /// 改写发生在解析之前，不存在「A 和 B 各映一次」的叠加；单跳映射的
    /// 契约（上一测试 `routing_model_uses_global_mapping_only`）保持不变。
    #[test]
    fn routing_model_after_special_route_rewrite_follows_alias() {
        let mapper = test_mapper("special-route");
        mapper
            .set_custom("compact-alias".into(), "upstream-target".into())
            .unwrap();
        mapper
            .set_custom("upstream-target".into(), "real-model-v2".into())
            .unwrap();
        // 改写 A→B 后重新解析：B 是全局别名 → 追到链尾 C
        assert_eq!(
            super::routing_model_for(&mapper, "upstream-target"),
            "real-model-v2"
        );
        // 原请求名自身同样链式到链尾（选路键 == 出站名，F3）
        assert_eq!(
            super::routing_model_for(&mapper, "compact-alias"),
            "real-model-v2"
        );
        // 反向对照：环不会死循环，停在重复命中前的当前名
        mapper.set_custom("loop-a".into(), "loop-b".into()).unwrap();
        mapper.set_custom("loop-b".into(), "loop-a".into()).unwrap();
        assert_eq!(super::routing_model_for(&mapper, "loop-a"), "loop-b");
    }

    /// ★A4：Vertex 服务账号解析失败的渠道被显式归因（`vertex_credentials_valid`
    /// 是 resolve 过滤原因码的判据——坏 JSON 不再静默丢渠道）。
    #[test]
    fn vertex_credentials_valid_detects_broken_service_account() {
        let mut ch = sample("vertex-1", 0);
        ch.channel_type = ChannelType::Vertex;
        ch.api_key = serde_json::json!({
            "client_email": "svc@proj.iam.gserviceaccount.com",
            "private_key": "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n",
        })
        .to_string();
        assert!(
            super::vertex_credentials_valid(&ch),
            "合法服务账号 JSON 必须通过"
        );
        ch.api_key = "not-json".to_string();
        assert!(!super::vertex_credentials_valid(&ch), "坏 JSON 必须判无效");
        ch.api_key = String::new();
        assert!(!super::vertex_credentials_valid(&ch), "空 key 必须判无效");
        ch.api_key = "{\"private_key\":\"x\"}".to_string();
        assert!(
            !super::vertex_credentials_valid(&ch),
            "缺 client_email 必须判无效（与 parse_service_account 同口径）"
        );
    }

    /// P2-8/P0-2：408 可重试；404 由「不重试」改判**可切换**（模型级事实，
    /// 别家可能有——负缓存负责避免反复撞同一家）；反向对照：用户请求非法
    /// 400 不可重试，带余额证据的 400 可切换。
    #[test]
    fn retryable_bridge_error_covers_408_404_and_balance_400_only() {
        let status = |code: u16, message: &str| crate::bridge::BridgeError::UpstreamStatus {
            status: code,
            message: message.into(),
            parsed: None,
            wire: crate::bridge::UpstreamWire::Unknown,
            retry_after: None,
        };
        assert!(super::is_retryable_bridge_error(&status(408, "timeout")));
        assert!(super::is_retryable_bridge_error(&status(
            404,
            "model not found"
        )));
        assert!(super::is_retryable_bridge_error(
            &crate::bridge::BridgeError::ModelNotFound("m".into())
        ));
        // 既有正对照：5xx 仍可重试
        assert!(super::is_retryable_bridge_error(&status(503, "boom")));
        // P0-1：余额证据 400 可切换；用户非法 400 不可切换（误判防护）
        assert!(super::is_retryable_bridge_error(&status(
            400,
            "积分余额不足，请充值"
        )));
        assert!(!super::is_retryable_bridge_error(&status(
            400,
            "invalid_request_error: context_length_exceeded"
        )));
        // 本地配置错误保持不可重试
        assert!(!super::is_retryable_bridge_error(
            &crate::bridge::BridgeError::Config("bad".into())
        ));
    }

    /// R5（A2A v3.6.6 57215ab3）：路由组成员投影尊重模型管理的启用/映射开关。
    ///
    /// 停用 → 投影阶段 `included=false` + `blockedReason`（配置保留）；
    /// 重新启用 → 原样恢复参与（不需要重配组员）。反向对照：从未参与的成员
    /// 即使启用也不参与、也不产生 blockedReason。
    #[test]
    fn route_member_snapshots_respect_model_rules() {
        use crate::channel::routing_policy::{RoutingGroup, RoutingMember};
        let rules_dir = tempfile::TempDir::new().unwrap();
        let rules = crate::model::manage::ModelRules::new(std::sync::Arc::new(
            crate::storage::FileStore::new(rules_dir.path().to_path_buf()),
        ));
        let mut policy = crate::channel::routing_policy::RoutingPolicy::default();
        policy.profiles.groups.push(RoutingGroup {
            id: "g1".to_string(),
            name: "g1".to_string(),
            model: "m".to_string(),
            strategy: None,
            sticky: None,
            priority: None,
            members: vec![
                RoutingMember {
                    provider: "xiaohuanxiong".into(),
                    model: "m-on".into(),
                    included: true,
                    accounts: vec!["a1".into()],
                    account_order_mode: None,
                },
                RoutingMember {
                    provider: "xiaohuanxiong".into(),
                    model: "m-off".into(),
                    included: true,
                    accounts: Vec::new(),
                    account_order_mode: None,
                },
                RoutingMember {
                    provider: "xiaohuanxiong".into(),
                    model: "m-never".into(),
                    included: false,
                    accounts: Vec::new(),
                    account_order_mode: None,
                },
            ],
        });
        rules.set_enabled("xiaohuanxiong", "m-off", false).unwrap();

        let snapshots = super::route_member_snapshots(&policy, "g1", "m", "m", &rules).unwrap();
        assert_eq!(snapshots.len(), 3);
        // 启用成员：正常参与
        assert!(snapshots[0].included);
        assert!(snapshots[0].blocked_reason.is_none());
        assert_eq!(snapshots[0].account_count, 1);
        // 停用成员：投影 blocked，配置保留（数组里仍有它）
        assert!(!snapshots[1].included, "停用模型不得参与本次路由");
        assert!(
            snapshots[1]
                .blocked_reason
                .as_deref()
                .is_some_and(|reason| reason.contains("模型管理")),
            "必须给出 blocked 原因：{:?}",
            snapshots[1].blocked_reason
        );
        // 配置里本就不参与的成员：不产生 blockedReason（它不是被规则挡下的）
        assert!(!snapshots[2].included);
        assert!(snapshots[2].blocked_reason.is_none());

        // 重新启用 → 恢复参与（组员配置从未动过）
        rules.set_enabled("xiaohuanxiong", "m-off", true).unwrap();
        let snapshots = super::route_member_snapshots(&policy, "g1", "m", "m", &rules).unwrap();
        assert!(snapshots[1].included);
        assert!(snapshots[1].blocked_reason.is_none());

        // 组不存在 → None（回放快照不伪造成员）
        assert!(super::route_member_snapshots(&policy, "nope", "m", "m", &rules).is_none());
    }
}
