//! 账号型渠道 Bridge —— 渠道内再做一层账号级调度。
//!
//! 与既有 bridge 的关系：本 Bridge 不实现任何协议细节，选号后复用
//! [`crate::account_session::adapter`] 构造的原生 Bridge（openai/anthropic/
//! gemini），因此工具调用、reasoning、SSE、图片等能力与普通渠道完全一致。
//!
//! failover 语义：同一渠道内换账号重试（4xx 等不可重试错误直接透出），
//! 每次失败按 `ChannelStore::classify_bridge_error` 的分类冷却该账号。

use async_trait::async_trait;
use futures::StreamExt;
use serde_json::Value;
use std::sync::Arc;
use std::time::{Duration, Instant};

use super::{Bridge, BridgeContext, BridgeError, ChatChunkStream};
use super::{ChatFormat, ChatResponse};
use super::{EmbeddingRequest, EmbeddingResponse, ImageEditFormPart, RerankRequest};
use super::{RerankResponse, ResponsesPassthrough};
use crate::account_session::adapter;
use crate::account_session::store::{AccountLease, AccountSessionStore};
use crate::channel::ChannelStore;

/// 账号型渠道（`ChannelType::Account`）的 Bridge。
pub struct AccountBridge {
    channel_id: String,
    sessions: AccountSessionStore,
    /// 统一模型管理里按 (provider, model) 关停的规则。
    ///
    /// 账号型渠道的 provider 只存在于账号上，渠道层拿不到，只能在这里过滤。
    /// `None` = 未接入规则（测试与旧调用点），行为与改造前一致。
    rules: Option<Arc<crate::model::manage::ModelRules>>,
    /// 插件面停用的 provider 名单（停用 = 选号跳过该家的账号，账号数据保留）。
    ///
    /// `None` = 未接入（测试与旧调用点）。与 `rules` 互补：rules 管
    /// 「这家别供这个模型」，这里管「这家整个别供」。读的是
    /// `ProviderGates` 的内存集合——启停即时生效、无每请求 IO。
    plugin_disabled: Option<crate::api::admin::plugins::ProviderGates>,
    /// Key 级 provider 白名单（07 D 章 allowedProviders；`None`/空 = 不限）。
    ///
    /// 与 `plugin_disabled` 方向相反：那个是「这几家整体关停」，这个是
    /// 「这个 key 只许用这几家」。匹配单元与数据面同口径：账号 `provider`。
    allowed_providers: Option<Vec<String>>,
    /// 逐账号跳过明细缓冲（Phase1-B/#26 路由回放；`None` = 未开启回放）。
    ///
    /// 请求本地共享缓冲：同一次请求可能轮换多个账号型渠道，共用一个
    /// `Arc<Mutex<Vec<AccountSkipGroup>>>`（请求内无竞争，锁持有微秒级），
    /// 由调用方在记录日志时一次性 drain 进 `RequestLog.account_skips`。
    /// 每组行数有界 + 全组总字节兜底（log::cap_account_skip_groups）。
    account_capture: Option<Arc<std::sync::Mutex<Vec<crate::log::AccountSkipGroup>>>>,
    /// 本次请求的能力需求（#40 §1：图 / 工具 / 视频）。
    ///
    /// `CapabilityMask::EMPTY`（默认）= 不做能力过滤，行为与改造前逐字节一致。
    /// 由调用方（`plan_route` 落地后从请求体推需求）经 [`Self::with_capabilities`]
    /// 注入；选号层据此按账号目录的能力位做精确过滤。
    capabilities: crate::model::capability::CapabilityMask,
    /// 路由档案的账号级规则（#40 §2）：参与名单（`excluded_accounts` /
    /// `account_order`）与账号排序规则。
    ///
    /// `None` / 空 = 不接入，选号走既有「优先级组内加权随机」（逐字节等价）。
    /// 用 `Arc` 而非借用：`Arc<dyn Bridge>` 要求 `'static`，且同一次请求的多个
    /// 账号型渠道候选共享同一份档案（Arc clone 廉价）。
    scope: Option<Arc<crate::channel::routing_policy::RoutingScope>>,
    sort_rules: Vec<crate::channel::routing_policy::AccountSortRule>,
    /// 本次请求的模型是否免费（`PricingStore::is_free_model`）。免费模型豁免
    /// 纯余额/积分类限制（对齐 Agent2API v3.6.6 `limiter::evaluate::blocked`）；
    /// `false` = 与改造前逐字节等价。
    free_model: bool,
}

/// 同渠道账号轮换的总时间预算（与共享 Client 的单请求超时对齐）。
///
/// 没有这个预算时，N 个慢账号会把一个客户端请求拖到 N×300s；有预算后
/// 最坏耗时与普通渠道（单次 300s）一致。
const ROTATION_BUDGET: Duration = Duration::from_secs(300);

/// 剩余轮换预算（None = 预算已耗尽，停止换号）。
fn remaining_budget(started_at: Instant) -> Option<Duration> {
    let remaining = ROTATION_BUDGET.saturating_sub(started_at.elapsed());
    if remaining.is_zero() {
        None
    } else {
        Some(remaining)
    }
}

/// 轮换预算耗尽 / 单次尝试超时的错误。
fn rotation_timeout(started_at: Instant) -> BridgeError {
    BridgeError::Timeout {
        elapsed_ms: started_at.elapsed().as_millis() as u64,
        cause: "account rotation budget exhausted".to_string(),
    }
}

/// 「等一个槽位空出来」的总时长硬上限。
///
/// 即使管理员把「轮数 × 每轮秒数」配得很大（10 × 120s），单个请求也不会
/// 在这里耗掉几分钟 —— 那段时间客户端大概率已经断开，等下去只是占着连接。
/// 量级与同文件的 [`ROTATION_BUDGET`] 同一思路：给「账号级重试」一个上限。
const BUSY_WAIT_CAP: Duration = Duration::from_secs(30);

impl AccountBridge {
    pub fn new(channel_id: impl Into<String>, sessions: AccountSessionStore) -> Self {
        Self {
            channel_id: channel_id.into(),
            sessions,
            rules: None,
            plugin_disabled: None,
            allowed_providers: None,
            account_capture: None,
            capabilities: crate::model::capability::CapabilityMask::EMPTY,
            scope: None,
            sort_rules: Vec::new(),
            free_model: false,
        }
    }

    /// 接入「本次请求的模型免费」标记（余额限制器豁免，见 `free_model` 字段）。
    ///
    /// 只由数据面在定价判定后注入；测试与旧调用点缺省 false = 行为不变。
    pub fn with_free_model(mut self, free_model: bool) -> Self {
        self.free_model = free_model;
        self
    }

    /// 接入路由档案的账号级规则（#40 §2）。
    ///
    /// 不接入（默认）时选号行为逐字节不变。
    pub fn with_account_rules(
        mut self,
        scope: Option<Arc<crate::channel::routing_policy::RoutingScope>>,
        sort_rules: Vec<crate::channel::routing_policy::AccountSortRule>,
    ) -> Self {
        self.scope = scope;
        self.sort_rules = sort_rules;
        self
    }

    /// 接入本次请求的能力需求（#40 §1）。
    ///
    /// 不接入（或传 `EMPTY`）时选号路径不碰能力索引 —— 默认关。
    pub fn with_capabilities(mut self, needs: crate::model::capability::CapabilityMask) -> Self {
        self.capabilities = needs;
        self
    }

    /// 接入统一模型管理的启停规则。
    pub fn with_rules(mut self, rules: Arc<crate::model::manage::ModelRules>) -> Self {
        self.rules = Some(rules);
        self
    }

    /// 接入插件面的 provider 停用闸门（停用 = 该家账号不参与选号，即时生效）。
    pub fn with_plugin_disabled(
        mut self,
        gates: crate::api::admin::plugins::ProviderGates,
    ) -> Self {
        self.plugin_disabled = Some(gates);
        self
    }

    /// 接入 Key 级 provider 白名单（空列表与 `None` 同义 = 不限）。
    pub fn with_allowed_providers(mut self, allowed: Option<Vec<String>>) -> Self {
        self.allowed_providers = allowed;
        self
    }

    /// 接入逐账号跳过明细缓冲（route_replay 开启时由 resolve 注入）。
    pub fn with_account_capture(
        mut self,
        buf: Option<Arc<std::sync::Mutex<Vec<crate::log::AccountSkipGroup>>>>,
    ) -> Self {
        self.account_capture = buf;
        self
    }

    /// 统一模型规则门（**alias-aware**，P0 次阻断修复）。
    ///
    /// 旧口径是 AND：`!is_disabled(provider, upstream)` **且** alias 未禁用。
    /// 生产别名映射的 target 在模型管理里是 `default_enabled=false`
    ///（`is_disabled(provider, target) == true`），仅因别名绑定才被重新暴露；
    /// AND 会把整条账号池排除，即使选路已按 target 命中账号渠道。
    ///
    /// 新口径：
    /// - target 未禁用 → 放行（旧行为不变）；
    /// - target 禁用但请求带**已启用的别名**（alias 与 target 不同且未被同
    ///   provider 禁用）→ 放行（别名绑定即管理员的显式暴露）；
    /// - 其余（target 禁用且无可用别名）→ 跳过该账号。
    pub(crate) fn rules_allow_model(
        rules: &crate::model::manage::ModelRules,
        provider: &str,
        upstream_model: &str,
        alias: Option<&str>,
    ) -> bool {
        if !rules.is_disabled(provider, upstream_model) {
            return true;
        }
        alias.is_some_and(|a| {
            !a.eq_ignore_ascii_case(upstream_model) && !rules.is_disabled(provider, a)
        })
    }

    /// 选一个可用账号；`model` 是上游真名，`alias` 是用户可见名。
    ///
    /// 规则过滤在这一层做：`(账号 provider, 上游真名)` 与 `(provider, 别名)`
    /// 任一命中「已关停」就跳过该账号 —— 管理员在模型管理页关掉的是
    /// 「这家别再供这个模型」，而不是「把整个账号停用」。
    /// 插件面停用闸门是整家关停（比 rules 更粗一档）。
    ///
    /// 无候选时带回各过滤器的跳过计数（502 文案原因化，08-prod P1-1）。
    fn pick_account(
        &self,
        model: &str,
        alias: Option<&str>,
    ) -> (
        Option<AccountLease>,
        crate::account_session::store::SkipReasons,
    ) {
        let plugin_off = |provider: &str| {
            self.plugin_disabled
                .as_ref()
                .is_some_and(|gates| gates.is_disabled(provider))
        };
        // Key 白名单：名单内（或名单为空/未接入）才放行
        let key_allowed = |provider: &str| match &self.allowed_providers {
            None => true,
            Some(list) => list.is_empty() || list.iter().any(|p| p == provider),
        };
        // Phase1-B/#26 路由回放：每次选号的明细捕获槽（行数有界
        // ROUTE_REPLAY_MAX_SKIPS，超出转 truncated），选完并进请求级共享
        // 缓冲（按渠道分组 + 总字节兜底）。None = 开关关闭，零开销。
        let mut slot = self
            .account_capture
            .as_ref()
            .map(|_| crate::log::AccountSkipCapture::new(self.channel_id.clone()));
        let detail = slot.as_mut();
        // Phase1-A2 限制条件组门控：仅 limiter_groups（扁平规则走既有
        // balance_low 路径，双计会重复拦截）；未配置时 verdict 早退零开销
        let session_gate = |session: &crate::account_session::model::AccountSession| {
            // 免费模型（倍率 0 / 免费档）豁免纯余额类 Skip 组：调用不消耗积分，
            // 余额不该拦（A2A v3.6.6 evaluate.rs::blocked 同口径）。Disable 组
            // 不受影响（`limiter_group_verdict_exempt_balance` 内部的边界）。
            let verdict = session.limiter_group_verdict_exempt_balance(self.free_model);
            if verdict.disable {
                Some("limiter_disable")
            } else if verdict.blocks(model) {
                Some("limiter_skip")
            } else {
                None
            }
        };
        let (lease, reasons) = match &self.rules {
            None => self.sessions.acquire_with_reasons_detail(
                &self.channel_id,
                model,
                alias,
                |provider| key_allowed(provider) && !plugin_off(provider),
                crate::account_session::store::AcquireFilters {
                    gate: Some(&session_gate),
                    detail,
                    needs: self.capabilities,
                    scope: self.scope.as_deref(),
                    sort_rules: &self.sort_rules,
                    free_model: self.free_model,
                },
            ),
            Some(rules) => self.sessions.acquire_with_reasons_detail(
                &self.channel_id,
                model,
                alias,
                |provider| {
                    key_allowed(provider)
                        && !plugin_off(provider)
                        && Self::rules_allow_model(rules, provider, model, alias)
                },
                crate::account_session::store::AcquireFilters {
                    gate: Some(&session_gate),
                    detail,
                    needs: self.capabilities,
                    scope: self.scope.as_deref(),
                    sort_rules: &self.sort_rules,
                    free_model: self.free_model,
                },
            ),
        };
        // #26：把本次选号的捕获并进请求级共享缓冲（同渠道多次尝试共用一个
        // 组；总字节兜底在 merge 链路里生效）
        if let (Some(slot), Some(buf)) = (slot, self.account_capture.as_ref()) {
            let group = slot.finish();
            let mut buf = buf.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(existing) = buf.iter_mut().find(|g| g.channel_id == group.channel_id) {
                existing.merge(group);
            } else {
                buf.push(group);
            }
            crate::log::cap_account_skip_groups(&mut buf);
        }
        (lease, reasons)
    }

    /// 选号一次；若「唯一选不出人的原因就是并发满」，按排队设置等一个
    /// 槽位空出来再选。
    ///
    /// ── 为什么需要这一层（对齐 Agent2API v3.5.1）────────────────
    /// 上游 `core/routing.rs` 把并发满从「不可用」里拆了出来（满员账号进
    /// `ordered` 队尾等槽位），再由 `core/upstream/account_admission.rs::select`
    /// 在 `runtimeCapacity.queueWaitSeconds` 的截止时间内循环重选，超时才算忙
    /// 并回 503 `account_busy`。AIGX 的 `acquire` 是同步单次判定（快照过滤 +
    /// `try_acquire_runtime` 原子占位），没有等待环节 —— 账号刚满的那一瞬间
    /// 就整渠道 502 耗尽，而它大概率几十毫秒后就有槽位。
    ///
    /// 所以等待放在这里（异步层），不入 `acquire`：`acquire` 保持纯同步、
    /// 零 await，不把锁/租约带进异步链路。
    ///
    /// ── 默认配置下不等待 ──────────────────────────────
    /// `queueMaxWaits=2` 但 `queueWaitSeconds=0`（= 不排队，见 `/api/queue`），
    /// 所以默认在第一个 `if` 就返回：选号延迟与接线前逐字节一致，只多了
    /// 「错误码从 `all_accounts_failed` 变成 `account_busy`」这一项语义修正。
    async fn pick_account_or_wait(
        &self,
        model: &str,
        alias: Option<&str>,
    ) -> (
        Option<AccountLease>,
        crate::account_session::store::SkipReasons,
    ) {
        let (lease, mut reasons) = self.pick_account(model, alias);
        if lease.is_some() || !reasons.only_concurrency_blocked() {
            return (lease, reasons);
        }
        let (max_waits, wait_seconds) = crate::config::queue_settings();
        let deadline = Instant::now() + BUSY_WAIT_CAP;
        for _ in 0..max_waits {
            // 每轮睡 `wait_seconds`，但不越过总上限
            let remaining = deadline.saturating_duration_since(Instant::now());
            if wait_seconds == 0 || remaining.is_zero() {
                break;
            }
            tokio::time::sleep(Duration::from_secs(wait_seconds).min(remaining)).await;
            let (lease, next) = self.pick_account(model, alias);
            reasons = next;
            if lease.is_some() {
                return (lease, reasons);
            }
            // 等完之后阻碍变成了别的东西（比如刚被打进冷却）—— 再等无用
            if !reasons.only_concurrency_blocked() {
                break;
            }
        }
        (None, reasons)
    }

    /// 单次请求最多尝试的账号数（来自轮换策略）。
    fn max_attempts(&self) -> usize {
        self.sessions.policy().max_attempts.max(1)
    }

    /// 换号前的重试间隔（毫秒，0 = 立即换号；「请求重试」设置实时驱动）。
    async fn pause_before_retry(&self) {
        let interval = self.sessions.retry_interval_ms();
        if interval > 0 {
            tokio::time::sleep(std::time::Duration::from_millis(interval)).await;
        }
    }

    /// 同一账号内的额外重试次数（「请求重试」设置的两档之一，
    /// 对齐 Agent2API retryCount）。
    fn self_attempts(&self) -> usize {
        crate::config::retry_self_count() as usize
    }

    /// 测试辅助：should_skip_self_retry 的静态版本（不依赖 self 状态）。
    #[cfg(test)]
    fn should_skip_self_retry_for_test(error: &BridgeError) -> bool {
        Self::classify_skip(error)
    }

    /// should_skip_self_retry 的纯判定核心。
    fn classify_skip(error: &BridgeError) -> bool {
        match error {
            BridgeError::UpstreamStatus { status, parsed, .. } => {
                // 业务码参与自重试判定：429 内嵌 402 / `insufficient_balance`
                // 会被决策层归为余额类（换号而非原地重发）。
                let code = parsed
                    .as_ref()
                    .and_then(|view| view.code.as_deref())
                    .unwrap_or("");
                // 统一错误策略已显式配置时，按规则决定是否原地重发；
                // 未配置沿用既有「直接换号状态码 + 404 豁免」判定。
                if let Some(allowed) = crate::error_policy::self_retry_allowed(*status, code) {
                    return !allowed;
                }
                crate::config::is_retry_status(*status)
                    || *status == 404
                    // P1-1（失败隔离审计）：用户请求非法（ClientError）——
                    // 同账号重发同一份 body 结果确定，纯白等且烧上游配额；
                    // 余额/配额类（PaymentRequired，含带证据的 400）——
                    // 重复撞墙不如直接换号。
                    || matches!(
                        crate::channel::ChannelStore::classify_bridge_error(error),
                        crate::channel::circuit_breaker::FailureType::ClientError
                            | crate::channel::circuit_breaker::FailureType::PaymentRequired
                    )
            }
            BridgeError::ModelNotFound(_) => true,
            _ => false,
        }
    }

    /// 该失败是否应跳过「同账号重试」直接换号。
    ///
    /// 命中「直接换号状态码」名单（默认 402 余额不足）说明这枚凭据/账号已被
    /// 上游判死，原地重试只会重复撞同一面墙，直接换号更快。
    ///
    /// 404 单独豁免（对照 Agent2API 814dcf2 / issue #255）：上游按**请求的
    /// 路由/模型名**拒收——模型不在这一家的套餐里、路由不存在。结论只由
    /// 「这份 body 长什么样」决定，同一账号重发同一份 body 必然得到同一个
    /// 404，原地重试是纯白等；换号才是有意义的动作（别的账号可能有这个模型）。
    /// 普通 400 不在豁免面（语义由上游定，重发是安全默认）。
    fn should_skip_self_retry(&self, error: &BridgeError) -> bool {
        Self::classify_skip(error)
    }

    /// 在持有同一 `bridge` 的前提下按「同账号重试」档位重试一次调用。
    ///
    /// `call` 接收 `Arc<dyn Bridge>`（与 `dispatch` 的 `op` 同形），每次重试
    /// 用同一账号的 bridge 重发，不再经过选号；超时预算按整体 `started_at`
    /// 递耗。返回最后一次结果。
    async fn with_self_retry<T, F, Fut>(
        &self,
        started_at: Instant,
        bridge: Arc<dyn Bridge>,
        call: F,
    ) -> Result<T, BridgeError>
    where
        F: Fn(Arc<dyn Bridge>) -> Fut,
        Fut: std::future::Future<Output = Result<T, BridgeError>>,
    {
        let mut inner = 0usize;
        loop {
            let Some(remaining) = remaining_budget(started_at) else {
                return Err(rotation_timeout(started_at));
            };
            let attempt = match tokio::time::timeout(remaining, call(bridge.clone())).await {
                Ok(result) => result,
                Err(_) => Err(rotation_timeout(started_at)),
            };
            let retry = match &attempt {
                Ok(_) => false,
                Err(e) => inner < self.self_attempts() && !self.should_skip_self_retry(e),
            };
            if !retry {
                return attempt;
            }
            inner += 1;
            self.pause_before_retry().await;
        }
    }

    /// 构造账号的上游 Bridge：内置订阅三家走 `account_session::subscriptions`
    /// （Responses 协议 / CLI 占位），其余走既有 `adapter::build_bridge`。
    ///
    /// 拦截放在这一层而不是 `adapter::build_bridge` 内部：订阅型的协议族与
    /// 鉴权形态不符合 `registry::SessionMeta` 那套「头部模板 + OpenAI 兼容」
    /// 模型，混进通用适配层会让每个 `Protocol::Openai` 分支都要加特判。
    fn build_session_bridge(
        &self,
        session: &crate::account_session::model::AccountSession,
    ) -> Result<Arc<dyn Bridge>, BridgeError> {
        if let Some(result) =
            crate::account_session::subscriptions::build_bridge(session, &self.sessions)
        {
            return result;
        }
        // 运行期自定义家（`custom-*`）：协议与基址来自提供商记录，账号只带 key。
        if let Some(result) =
            crate::account_session::custom_providers::build_bridge(session, &self.sessions)
        {
            return result;
        }
        adapter::build_bridge(session, &self.sessions)
    }

    /// 构造失败（地址/代理/凭证配置问题）也要冷却该账号，避免反复踩坑。
    fn note_build_failure(&self, lease: &AccountLease, model: &str, error: &BridgeError) {
        let failure = ChannelStore::classify_bridge_error(error);
        let secs =
            self.sessions
                .record_failure(lease.id(), model, &failure, &error.to_string(), None);
        tracing::warn!(
            "account {} build failed on {} (cooldown {}s): {error}",
            lease.id(),
            model,
            secs
        );
    }

    /// 记入一次上游失败；返回是否值得换号重试。
    fn note_failure(&self, lease: &AccountLease, model: &str, error: &BridgeError) -> bool {
        let failure = ChannelStore::classify_bridge_error(error);
        // 上游业务码与正文都要送进决策：429 外壳内嵌 402 / 余额措辞的识别
        // 依赖 `parsed.code` 与 `parsed.message`（缺失时回落到顶层 `message`）。
        // 旧实现把 HTTP 状态当 code、code 恒为空串，证据层永远看不到业务码。
        let (status, code, message) = match error {
            BridgeError::UpstreamStatus {
                status,
                message,
                parsed,
                ..
            } => (
                Some(*status),
                parsed
                    .as_ref()
                    .and_then(|view| view.code.clone())
                    .unwrap_or_default(),
                parsed
                    .as_ref()
                    .and_then(|view| view.message.clone())
                    .unwrap_or_else(|| message.clone()),
            ),
            _ => (None, String::new(), String::new()),
        };
        let provider = lease.session().provider.clone();
        // 显式配置了统一错误策略 → 由决策的冷却规则接管；未配置 → 既有轮换冷却。
        let policy = crate::error_policy::snapshot();
        let decision = status.filter(|_| policy.configured).map(|status| {
            crate::error_policy::decide_with_body(&provider, model, status, &code, &message)
        });
        let secs = match decision.as_ref() {
            // 降权（沉底）：不写硬冷却，只把账号/提供商/模型排到队尾。
            Some(d) if d.deprioritizes() => {
                let until =
                    self.sessions
                        .deprioritize(lease.id(), &provider, model, d.scope, &d.rule);
                until.saturating_sub(chrono::Utc::now().timestamp()).max(0) as u64
            }
            Some(d) => match d.cooldown_rule(&policy.settings) {
                Some(rule) => {
                    let secs = self.sessions.record_policy_failure(
                        lease.id(),
                        model,
                        &failure,
                        &error.to_string(),
                        status,
                        d.scope,
                        &rule,
                        // 只有限流/额度类带最短冷却下限（upstream `floor_ms`）。
                        d.floor_ms / 1000,
                    );
                    // 限流/额度：硬冷却之外再垫底（v3.5.1 finish 同口径），
                    // 让 `sink`/`sink_seconds` 真正落到数据面。
                    if matches!(
                        d.kind,
                        crate::error_policy::ErrorKind::RateLimit
                            | crate::error_policy::ErrorKind::Quota
                    ) && policy.settings.sink
                    {
                        self.sessions
                            .sink_account(lease.id(), policy.settings.sink_seconds);
                    }
                    secs
                }
                // 冷却模式 None / 关闭 backoff 的 Protection：只记计数不冷却。
                None => {
                    self.sessions
                        .record_failure_no_cooldown(lease.id(), &error.to_string());
                    0
                }
            },
            None => {
                // P1-1（失败隔离审计）：用户请求本身非法 → 账号**零冷却**，
                // 不写冷却表（计数器/last_error 仍更新）。旧口径给 base 60s
                // 冷却会让一个用户的坏请求周期性降低账号池对该模型的可用性。
                if matches!(
                    failure,
                    crate::channel::circuit_breaker::FailureType::ClientError
                ) {
                    0
                } else {
                    self.sessions.record_failure(
                        lease.id(),
                        model,
                        &failure,
                        &error.to_string(),
                        status,
                    )
                }
            }
        };
        tracing::warn!(
            "account {} failed on {} (cooldown {}s): {error}",
            lease.id(),
            model,
            secs
        );
        // 上游明确拒了这枚凭据（401/403）：标记为待刷（对齐 Agent2API「401 后强制
        // 刷新」）。凭据是一次性的 refresh_token 换来的，真失效时 waits 到
        // 「临期」还早，光靠 `expires_at` 判不出来 —— 不打这个标，续期永远不会
        // 触发（`needs_refresh` 恒假），账号就死在那了。
        if matches!(
            failure,
            crate::channel::circuit_breaker::FailureType::AuthFailed
        ) {
            let provider = lease.session().provider.as_str();
            if self.sessions.mark_credential_rejected(lease.id(), provider) {
                tracing::info!(
                    "account {} credential rejected upstream; queued for refresh",
                    lease.id()
                );
            } else if !crate::account_session::refresh::supports_refresh(provider)
                // 不可自动续期的家（loomy 这类短信登录态）：没有刷新链可走，
                // 再撞下去只是白耗上游配额 + 让面板假装一切正常。连续三次
                // 就把账号转 `needs_relogin` 并逐出选路（#35 C1）；站内告警由
                // `account_session::maintenance::check_relogin` 发（热路径不
                // 碰告警器：这里每请求都过，性能红线）。
                && self.sessions.record_credential_rejection(
                    lease.id(),
                    &format!("upstream rejected credential (401/403): {error}"),
                )
            {
                tracing::warn!(
                    "account {} credential rejected repeatedly by a non-refreshable provider; marked needs_relogin",
                    lease.id()
                );
            }
        }
        // 统一错误策略已显式配置时，按决策覆盖是否继续换号/重试。
        if let Some(decision) = decision.as_ref() {
            return decision.switches();
        }
        if let Some(status) = status {
            if let Some(switch) = crate::error_policy::should_switch(status, "") {
                return switch;
            }
        }
        crate::api::openai::is_retryable_bridge_error(error)
    }

    /// 全部账号都不可用 / 都失败时的统一错误。
    ///
    /// `reasons` 是**最后一次**选号尝试的跳过计数（只有「第一轮就选不出」
    /// 时才反映全貌；跑过几轮后选不出，冷却计数是失败造成的，同样有信息量）。
    fn all_failed(
        &self,
        model: &str,
        reasons: &crate::account_session::store::SkipReasons,
    ) -> BridgeError {
        let mut msg = format!(
            "channel {} exhausted all accounts for model {model}（{}）",
            self.channel_id,
            reasons.summary()
        );
        // E2：聚合计数之外补逐账号运行态（有界），否则「为什么是这个池」
        // 在账号型渠道故障时完全不可见。
        let pool = self.account_pool_detail(model);
        if !pool.is_empty() {
            msg.push_str(" [accounts: ");
            msg.push_str(&pool);
            msg.push(']');
        }
        BridgeError::AllAccountsFailed(msg)
    }

    /// 账号池失败归因摘要（E2）：逐账号运行态 + 冷却剩余 + 截断的
    /// `last_error`，**有界**（最多 5 个账号、每条错误 80 字符，超出转计数）。
    fn account_pool_detail(&self, model: &str) -> String {
        const MAX_ACCOUNTS: usize = 5;
        const MAX_ERR_CHARS: usize = 80;
        let now = chrono::Utc::now().timestamp();
        let sessions = self.sessions.for_channel(&self.channel_id);
        if sessions.is_empty() {
            return String::new();
        }
        let total = sessions.len();
        let mut parts: Vec<String> = Vec::new();
        for s in sessions.iter().take(MAX_ACCOUNTS) {
            let mut part = format!("{}[{}]", s.name, s.runtime_status(now));
            if let Some(until) = s.cooling_until(model) {
                let remain = until.saturating_sub(now);
                if remain > 0 {
                    part.push_str(&format!(" cooldown {remain}s"));
                }
            }
            if let Some(err) = s.last_error.as_deref() {
                let truncated: String = err.chars().take(MAX_ERR_CHARS).collect();
                part.push_str(&format!(": {truncated}"));
            }
            parts.push(part);
        }
        if total > MAX_ACCOUNTS {
            parts.push(format!("…(+{} accounts)", total - MAX_ACCOUNTS));
        }
        parts.join("; ")
    }

    /// 选不出账号时的最终错误：**全忙**报可重试的 [`BridgeError::AccountBusy`]
    /// （503 + `account_busy`），其余仍是「账号耗尽」。
    ///
    /// 与 [`Self::all_failed`] 的分工就是上游 v3.5.1 那个分界：并发满不是账号
    /// 不可用，而是暂时挤不出槽位 —— 客户端应当「稍后重试」而非当作永久失败。
    fn exhausted(
        &self,
        model: &str,
        reasons: &crate::account_session::store::SkipReasons,
    ) -> BridgeError {
        if reasons.only_concurrency_blocked() {
            return BridgeError::AccountBusy(format!(
                "当前路由内的账号均忙，排队等待超时，请稍后重试（channel {} / model {model}：{}）",
                self.channel_id,
                reasons.summary()
            ));
        }
        self.all_failed(model, reasons)
    }

    /// 透传类接口（embed/rerank/complete/image/responses）的账号轮换。
    ///
    /// F1：`model` 必须是**请求体里真正要发给上游的名字**（端点已按渠道/全局
    /// 映射改写为 target）；`ctx.model`（origin）只作为账号规则门的别名上下文。
    /// 旧实现用 `ctx.model` 选号——target-only 账号池会因 `model_mismatch`
    /// 整池落选（chat 路径早已按 `req.model` 选号，此处是漏接）。
    ///
    /// `op` 收到的第二个参数是叠加了**会话目录别名**（`upstream_alias`）后的
    /// 实际出站名（owned，便于闭包把它移进 async 块），语义与 chat 的
    /// `send_req` 一致。
    async fn dispatch<T, F, Fut>(
        &self,
        model: &str,
        ctx: &BridgeContext,
        op: F,
    ) -> Result<T, BridgeError>
    where
        F: Fn(Arc<dyn Bridge>, String) -> Fut,
        Fut: std::future::Future<Output = Result<T, BridgeError>>,
    {
        let started_at = Instant::now();
        let alias = Some(ctx.model.as_str());
        let mut last: Option<BridgeError> = None;
        let mut last_reasons = crate::account_session::store::SkipReasons::default();
        for attempt in 0..self.max_attempts() {
            if attempt > 0 {
                self.pause_before_retry().await;
            }
            if remaining_budget(started_at).is_none() {
                last = Some(rotation_timeout(started_at));
                break;
            }
            let (lease, reasons) = self.pick_account_or_wait(model, alias).await;
            last_reasons = reasons;
            let Some(lease) = lease else {
                break;
            };
            let bridge = match self.build_session_bridge(lease.session()) {
                Ok(bridge) => bridge,
                Err(e) => {
                    self.note_build_failure(&lease, model, &e);
                    last = Some(e);
                    continue;
                }
            };
            // 会话目录别名：可见名 → 该账号声明的上游真名（与 chat 同口径）
            let send_model = lease
                .session()
                .upstream_alias(model)
                .unwrap_or(model)
                .to_string();
            let started = Instant::now();
            let result = self
                .with_self_retry(started_at, bridge, |b| op(b, send_model.clone()))
                .await;
            match result {
                Ok(value) => {
                    let elapsed = started.elapsed().as_millis() as u64;
                    self.sessions.record_success(lease.id(), model, elapsed);
                    return Ok(value);
                }
                Err(e) => {
                    if !self.note_failure(&lease, model, &e) {
                        return Err(e);
                    }
                    last = Some(e);
                }
            }
        }
        Err(last.unwrap_or_else(|| self.exhausted(model, &last_reasons)))
    }
}

#[async_trait]
impl Bridge for AccountBridge {
    fn name(&self) -> &'static str {
        "account_pool"
    }

    async fn chat(
        &self,
        req: &ChatFormat,
        ctx: &BridgeContext,
    ) -> Result<ChatResponse, BridgeError> {
        let started_at = Instant::now();
        let alias = Some(ctx.model.as_str());
        let mut last: Option<BridgeError> = None;
        let mut last_reasons = crate::account_session::store::SkipReasons::default();
        for attempt in 0..self.max_attempts() {
            if attempt > 0 {
                self.pause_before_retry().await;
            }
            if remaining_budget(started_at).is_none() {
                last = Some(rotation_timeout(started_at));
                break;
            }
            let (lease, reasons) = self.pick_account_or_wait(&req.model, alias).await;
            last_reasons = reasons;
            let Some(lease) = lease else {
                break;
            };
            let bridge = match self.build_session_bridge(lease.session()) {
                Ok(bridge) => bridge,
                Err(e) => {
                    self.note_build_failure(&lease, &req.model, &e);
                    last = Some(e);
                    continue;
                }
            };
            let started = Instant::now();
            // 出站前把「可见名」换成目录声明的上游真名（仅该账号有别名时；
            // 冷却/统计仍按别名前的 `req.model`，与既有键一致）。
            let remapped;
            let send_req: &ChatFormat = match lease.session().upstream_alias(&req.model) {
                Some(upstream) => {
                    remapped = {
                        let mut r = req.clone();
                        r.model = upstream.to_string();
                        r
                    };
                    &remapped
                }
                None => req,
            };
            let result = self
                .with_self_retry(started_at, bridge.clone(), |b| async move {
                    b.chat(send_req, ctx).await
                })
                .await;
            match result {
                Ok(response) => {
                    let elapsed = started.elapsed().as_millis() as u64;
                    self.sessions
                        .record_success(lease.id(), &req.model, elapsed);
                    return Ok(response);
                }
                Err(e) => {
                    if !self.note_failure(&lease, &req.model, &e) {
                        return Err(e);
                    }
                    last = Some(e);
                }
            }
        }
        Err(last.unwrap_or_else(|| self.exhausted(&req.model, &last_reasons)))
    }

    async fn chat_stream(
        &self,
        req: &ChatFormat,
        ctx: &BridgeContext,
    ) -> Result<ChatChunkStream, BridgeError> {
        let started_at = Instant::now();
        let alias = Some(ctx.model.as_str());
        let mut last: Option<BridgeError> = None;
        let mut last_reasons = crate::account_session::store::SkipReasons::default();
        for attempt in 0..self.max_attempts() {
            if attempt > 0 {
                self.pause_before_retry().await;
            }
            if remaining_budget(started_at).is_none() {
                last = Some(rotation_timeout(started_at));
                break;
            }
            let (lease, reasons) = self.pick_account_or_wait(&req.model, alias).await;
            last_reasons = reasons;
            let Some(lease) = lease else {
                break;
            };
            let bridge = match self.build_session_bridge(lease.session()) {
                Ok(bridge) => bridge,
                Err(e) => {
                    self.note_build_failure(&lease, &req.model, &e);
                    last = Some(e);
                    continue;
                }
            };
            let started = Instant::now();
            // 同 `chat`：出站前按账号别名换成上游真名（冷却/统计键不变）。
            let remapped;
            let send_req: &ChatFormat = match lease.session().upstream_alias(&req.model) {
                Some(upstream) => {
                    remapped = {
                        let mut r = req.clone();
                        r.model = upstream.to_string();
                        r
                    };
                    &remapped
                }
                None => req,
            };
            let result = self
                .with_self_retry(started_at, bridge.clone(), |b| async move {
                    b.chat_stream(send_req, ctx).await
                })
                .await;
            match result {
                Ok(stream) => {
                    let elapsed = started.elapsed().as_millis() as u64;
                    self.sessions
                        .record_success(lease.id(), &req.model, elapsed);
                    // 并发槽位随流生命周期释放：租约移入闭包持有，流结束才归还
                    let guarded = stream.map(move |item| {
                        let _lease = &lease;
                        item
                    });
                    return Ok(guarded.boxed());
                }
                Err(e) => {
                    if !self.note_failure(&lease, &req.model, &e) {
                        return Err(e);
                    }
                    last = Some(e);
                }
            }
        }
        Err(last.unwrap_or_else(|| self.exhausted(&req.model, &last_reasons)))
    }

    async fn embed(
        &self,
        req: &EmbeddingRequest,
        ctx: &BridgeContext,
    ) -> Result<EmbeddingResponse, BridgeError> {
        // F1：选号键 = 请求里的上游真名（端点已按渠道/全局映射改写为 target）
        let model = req.model.clone();
        self.dispatch(&model, ctx, |bridge, send_model| {
            // 会话目录别名（可见名 → 上游真名）：与 chat 的出站改写同口径
            let mut send_req = req.clone();
            send_req.model = send_model;
            async move { bridge.embed(&send_req, ctx).await }
        })
        .await
    }

    async fn rerank(
        &self,
        req: &RerankRequest,
        ctx: &BridgeContext,
    ) -> Result<RerankResponse, BridgeError> {
        let model = req.model.clone();
        self.dispatch(&model, ctx, |bridge, send_model| {
            let mut send_req = req.clone();
            send_req.model = send_model;
            async move { bridge.rerank(&send_req, ctx).await }
        })
        .await
    }

    async fn complete(&self, body: &Value, ctx: &BridgeContext) -> Result<Value, BridgeError> {
        // F1：请求体里的 model 已被端点改写为上游真名（target）；ctx.model
        // （origin）只作别名上下文。缺 model 字段时退回旧行为。
        let model = body
            .get("model")
            .and_then(|m| m.as_str())
            .unwrap_or(&ctx.model)
            .to_string();
        self.dispatch(&model, ctx, |bridge, send_model| {
            let mut send_body = body.clone();
            if send_body.get("model").and_then(|m| m.as_str()) != Some(send_model.as_str()) {
                send_body["model"] = Value::String(send_model.clone());
            }
            async move { bridge.complete(&send_body, ctx).await }
        })
        .await
    }

    async fn generate_image(
        &self,
        body: &Value,
        ctx: &BridgeContext,
    ) -> Result<Value, BridgeError> {
        let model = body
            .get("model")
            .and_then(|m| m.as_str())
            .unwrap_or(&ctx.model)
            .to_string();
        self.dispatch(&model, ctx, |bridge, send_model| {
            let mut send_body = body.clone();
            if send_body.get("model").and_then(|m| m.as_str()) != Some(send_model.as_str()) {
                send_body["model"] = Value::String(send_model.clone());
            }
            async move { bridge.generate_image(&send_body, ctx).await }
        })
        .await
    }

    async fn edit_image(
        &self,
        parts: &[ImageEditFormPart],
        ctx: &BridgeContext,
    ) -> Result<Value, BridgeError> {
        // /v1/images/edits 的模型名在 multipart 的文本 part 里。
        let model = parts
            .iter()
            .find_map(|p| match p {
                ImageEditFormPart::Text { name, value } if name.eq_ignore_ascii_case("model") => {
                    Some(value.clone())
                }
                _ => None,
            })
            .unwrap_or_else(|| ctx.model.clone());
        self.dispatch(&model, ctx, |bridge, send_model| {
            let send_parts: Vec<ImageEditFormPart> = parts
                .iter()
                .map(|p| match p {
                    ImageEditFormPart::Text { name, value }
                        if name.eq_ignore_ascii_case("model")
                            && value.as_str() != send_model.as_str() =>
                    {
                        ImageEditFormPart::Text {
                            name: name.clone(),
                            value: send_model.clone(),
                        }
                    }
                    other => other.clone(),
                })
                .collect();
            async move { bridge.edit_image(&send_parts, ctx).await }
        })
        .await
    }

    async fn responses_passthrough(
        &self,
        body: &Value,
        stream: bool,
        ctx: &BridgeContext,
    ) -> Result<ResponsesPassthrough, BridgeError> {
        let model = body
            .get("model")
            .and_then(|m| m.as_str())
            .unwrap_or(&ctx.model)
            .to_string();
        self.dispatch(&model, ctx, |bridge, send_model| {
            let mut send_body = body.clone();
            if send_body.get("model").and_then(|m| m.as_str()) != Some(send_model.as_str()) {
                send_body["model"] = Value::String(send_model.clone());
            }
            async move { bridge.responses_passthrough(&send_body, stream, ctx).await }
        })
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::account_session::store::SkipReasons;

    fn should_skip(e: &BridgeError) -> bool {
        AccountBridge::should_skip_self_retry_for_test(e)
    }

    /// 并发满必须报**可重试的** `account_busy`，而其余「真的不可用」仍走
    /// 「账号耗尽」。
    ///
    /// 钉的是 Agent2API v3.5.1 `core/routing.rs` 那条分界：「并发已满 ≠ 不可用」。
    /// 满员账号只是暂时挤不出槽位，等几十毫秒就可能有；混因不能报忙 —— 比如
    /// 「两个满员加一个凭证过期」时，过期的那一个等多久都不会好，报
    /// `account_busy` 只会把客户端引去重试一个永远不会成功的请求。
    ///
    /// 构造只依赖账号池的空壳（不 upsert 任何账号）：被测的是选哪种错误，
    /// 不涉及选号本身。
    #[test]
    fn only_busy_reasons_report_account_busy() {
        let dir = tempfile::TempDir::new().unwrap();
        let pool = AccountSessionStore::new(Arc::new(crate::storage::FileStore::new(
            dir.path().to_path_buf(),
        )));
        let bridge = AccountBridge::new("ch-1", pool);

        let busy = SkipReasons {
            concurrency: 2,
            ..SkipReasons::default()
        };
        match bridge.exhausted("m", &busy) {
            BridgeError::AccountBusy(msg) => assert!(msg.contains("均忙"), "{msg}"),
            other => panic!("并发满必须报 account_busy，实际：{other:?}"),
        }

        let mixed = SkipReasons {
            concurrency: 2,
            expired: 1,
            ..SkipReasons::default()
        };
        match bridge.exhausted("m", &mixed) {
            BridgeError::AllAccountsFailed(msg) => assert!(msg.contains("凭证过期"), "{msg}"),
            other => panic!("混因必须报账号耗尽，实际：{other:?}"),
        }
    }

    /// 404 / 用户非法 400 / 余额类 400 都跳过同账号重试（P0-2/P1-1）：
    /// 前两者结果确定，后者换号才有意义；反向对照：瞬态 5xx 仍允许
    /// 同账号重试一次。
    #[test]
    fn deterministic_4xx_skips_self_retry_while_transient_5xx_retries() {
        let mut e = BridgeError::UpstreamStatus {
            status: 404,
            retry_after: None,
            message: "Invalid model.".to_string(),
            parsed: None,
            wire: crate::bridge::UpstreamWire::Unknown,
        };
        assert!(should_skip(&e), "404 必须跳过自重试");

        if let BridgeError::UpstreamStatus {
            status, message, ..
        } = &mut e
        {
            *status = 400;
            *message = "invalid_request_error: context_length_exceeded".to_string();
        }
        assert!(should_skip(&e), "用户请求非法 400 必须跳过自重试");

        if let BridgeError::UpstreamStatus { message, .. } = &mut e {
            *message = "积分余额不足，请充值".to_string();
        }
        assert!(should_skip(&e), "余额类 400 必须跳过自重试");

        if let BridgeError::UpstreamStatus {
            status, message, ..
        } = &mut e
        {
            *status = 500;
            *message = "upstream unavailable".to_string();
        }
        assert!(!should_skip(&e), "瞬态 5xx 保留同账号重试（原口径）");
    }

    /// 独立数据目录（密钥编码走全局 data_dir，需持跨模块锁隔离）。
    fn with_secret_dir<R>(tag: &str, f: impl FnOnce() -> R) -> R {
        use std::sync::atomic::{AtomicU64, Ordering};
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let _guard = crate::account_session::secret::test_lock()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let seq = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir =
            std::env::temp_dir().join(format!("aigx-accbridge-{tag}-{}-{seq}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        crate::account_session::secret::set_data_dir(&dir);
        f()
    }

    /// ★别名绑定启用时，target 的 `default_enabled=false` 不得把账号池整条排除。
    ///
    /// 线上形态：`model_rules.is_disabled(xiaohuanxiong, sn-xxx) == true`
    ///（target 默认关闭），但别名映射 `deepseek-v4.1-flash → sn-xxx` 是启用
    /// 的。旧 AND 规则门把这条账号池跳过；alias-aware 后应放行。
    #[test]
    fn alias_binding_reopens_target_disabled_account_pool() {
        with_secret_dir("alias-aware", || {
            let rules_dir = tempfile::TempDir::new().unwrap();
            let pool_dir = tempfile::TempDir::new().unwrap();
            let rules =
                std::sync::Arc::new(crate::model::manage::ModelRules::new(std::sync::Arc::new(
                    crate::storage::FileStore::new(rules_dir.path().to_path_buf()),
                )));
            // target 在模型管理里被关（default_enabled=false 的落盘形态）
            rules
                .set_enabled("xiaohuanxiong", "sn-glm-5-3-flash", false)
                .unwrap();

            let pool = AccountSessionStore::new(Arc::new(crate::storage::FileStore::new(
                pool_dir.path().to_path_buf(),
            )));
            let mut session = crate::account_session::model::AccountSession::new("ch-acc", "rac-1");
            session.provider = "xiaohuanxiong".to_string();
            session.models = vec!["sn-glm-5-3-flash".to_string()];
            session.credential.secret = "sk-rac-1".to_string();
            pool.upsert(session).unwrap();

            let bridge = AccountBridge::new("ch-acc", pool.clone()).with_rules(rules.clone());

            // ① 别名绑定启用 → target default_disabled 仍可租到账号
            let (lease, reasons) = bridge.pick_account("sn-glm-5-3-flash", Some("glm-5.3-flash"));
            assert!(
                lease.is_some(),
                "别名绑定启用时 target default-disabled 必须放行，实得跳过原因：{reasons:?}"
            );
            drop(lease);

            // ② 别名本身也被该 provider 禁用 → 双禁用才跳过
            rules
                .set_enabled("xiaohuanxiong", "glm-5.3-flash", false)
                .unwrap();
            let (lease, reasons) = bridge.pick_account("sn-glm-5-3-flash", Some("glm-5.3-flash"));
            assert!(
                lease.is_none(),
                "target 与别名均禁用时必须跳过（旧口径的合法拦截）"
            );
            assert_eq!(reasons.provider_off, 1, "应计 provider 过滤档：{reasons:?}");

            // ③ 无别名上下文（直接按 target 请求）→ target 禁用仍然跳过
            let (lease, _) = bridge.pick_account("sn-glm-5-3-flash", None);
            assert!(lease.is_none(), "无别名时不得绕过 target 禁用");

            // ④ 管理员把 target 重新启用 → 即使别名禁用也放行（target 口径优先）
            rules
                .set_enabled("xiaohuanxiong", "sn-glm-5-3-flash", true)
                .unwrap();
            let (lease, reasons) = bridge.pick_account("sn-glm-5-3-flash", Some("glm-5.3-flash"));
            assert!(lease.is_some(), "target 启用后必须放行：{reasons:?}");
        });
    }

    /// A7（A2A v3.6.6 90304a64）：免费模型（倍率 0 / 免费档）豁免余额类限制
    /// —— 扁平 balance 规则与条件组余额 Skip 两条消费路径都从这里过。
    /// 反向对照：非免费请求同一账号照旧被拦。
    #[test]
    fn free_model_exempts_balance_limiter_for_account_selection() {
        with_secret_dir("free-model-pick", || {
            let pool_dir = tempfile::TempDir::new().unwrap();
            let pool = AccountSessionStore::new(Arc::new(crate::storage::FileStore::new(
                pool_dir.path().to_path_buf(),
            )));
            // 账号 1：扁平 balance 规则（`should_skip_by_balance` 路径）
            let mut flat = crate::account_session::model::AccountSession::new("ch-flat", "flat");
            flat.provider = "xiaohuanxiong".to_string();
            flat.credential.secret = "sk-flat".to_string();
            flat.limiters = vec![crate::account_session::model::AccountLimiterRule {
                kind: "balance".to_string(),
                action: "skip".to_string(),
                threshold: 5.0,
                reset: None,
                period: None,
                enabled: true,
            }];
            flat.last_balance = Some(serde_json::json!({ "available": 1.0 }));
            pool.upsert(flat).unwrap();
            // 账号 2：条件组余额 Skip（`limiter_group_verdict` 路径，另一条消费点）
            let mut grouped =
                crate::account_session::model::AccountSession::new("ch-grouped", "grouped");
            grouped.provider = "xiaohuanxiong".to_string();
            grouped.credential.secret = "sk-grouped".to_string();
            grouped.limiter_groups = vec![crate::account_session::limiter::LimiterGroup {
                enabled: true,
                action: crate::account_session::limiter::LimiterAction::Skip,
                target: crate::account_session::limiter::LimiterTarget::Account,
                conditions: vec![crate::account_session::limiter::LimiterCondition {
                    join: crate::account_session::limiter::LimiterJoin::Or,
                    source_id: "account".to_string(),
                    models: Vec::new(),
                    metric: crate::account_session::limiter::LimiterMetric::Remaining,
                    comparison: crate::account_session::limiter::LimiterComparison::Lt,
                    threshold: 5.0,
                    window: None,
                }],
            }];
            grouped.last_balance = Some(serde_json::json!({ "available": 1.0 }));
            pool.upsert(grouped).unwrap();

            // 反向对照：非免费 —— 两条路径都被拦
            let plain = AccountBridge::new("ch-flat", pool.clone());
            let (lease, reasons) = plain.pick_account("m", None);
            assert!(lease.is_none());
            assert_eq!(reasons.balance_low, 1, "扁平规则余额拦截：{reasons:?}");
            let plain = AccountBridge::new("ch-grouped", pool.clone());
            let (lease, reasons) = plain.pick_account("m", None);
            assert!(lease.is_none());
            assert_eq!(reasons.limited, 1, "条件组余额拦截：{reasons:?}");

            // 免费模型 —— 两条路径都放行
            let free = AccountBridge::new("ch-flat", pool.clone()).with_free_model(true);
            assert!(free.pick_account("m", None).0.is_some(), "扁平规则应豁免");
            let free = AccountBridge::new("ch-grouped", pool.clone()).with_free_model(true);
            assert!(free.pick_account("m", None).0.is_some(), "条件组应豁免");
        });
    }

    /// ★E2：账号池失败归因带**逐账号运行态**（有界），不再只有聚合计数。
    ///
    /// 断言四件事：禁用账号标注 disabled、带错误账号带截断的 last_error、
    /// 超长错误按 80 字符截断、`all_failed` 文案真的合并了这段摘要。
    #[test]
    fn account_pool_failure_detail_lists_per_account_state() {
        with_secret_dir("pool-detail", || {
            let pool_dir = tempfile::TempDir::new().unwrap();
            let pool = AccountSessionStore::new(Arc::new(crate::storage::FileStore::new(
                pool_dir.path().to_path_buf(),
            )));
            let mut disabled =
                crate::account_session::model::AccountSession::new("ch-e2", "acc-disabled");
            disabled.provider = "xiaohuanxiong".to_string();
            disabled.credential.secret = "sk-a".to_string();
            disabled.status = "disabled".to_string();
            pool.upsert(disabled).unwrap();

            let mut failed =
                crate::account_session::model::AccountSession::new("ch-e2", "acc-failed");
            failed.provider = "xiaohuanxiong".to_string();
            failed.credential.secret = "sk-b".to_string();
            // 200 字符错误：必须截断到 80
            failed.last_error = Some("E".repeat(200));
            pool.upsert(failed).unwrap();

            let bridge = AccountBridge::new("ch-e2", pool.clone());
            let detail = bridge.account_pool_detail("some-model");
            assert!(detail.contains("acc-disabled[disabled]"), "{detail}");
            assert!(detail.contains("acc-failed[enabled]"), "{detail}");
            assert!(
                detail.contains(&"E".repeat(80)),
                "错误摘要必须保留前 80 字符：{detail}"
            );
            assert!(
                !detail.contains(&"E".repeat(81)),
                "错误摘要必须截断到 80 字符：{detail}"
            );

            // 无账号的渠道不编造摘要
            let empty = AccountBridge::new("ch-empty", pool);
            assert_eq!(empty.account_pool_detail("m"), "");

            // 摘要合并进 all_failed 的终态错误
            match bridge.all_failed("m", &SkipReasons::default()) {
                BridgeError::AllAccountsFailed(msg) => {
                    assert!(msg.contains("[accounts: "), "{msg}");
                    assert!(msg.contains("acc-disabled"), "{msg}");
                    assert!(msg.contains("acc-failed"), "{msg}");
                }
                other => panic!("应为 AllAccountsFailed，实际：{other:?}"),
            }
        });
    }

    /// F1：`dispatch`（embed/rerank/complete/image/responses）的选号键必须是
    /// 请求体里的上游真名（target），`ctx.model`（origin）只作别名上下文；
    /// 出站前再叠加会话目录别名（`upstream_alias`）。
    ///
    /// 旧实现用 `ctx.model` 选号：target-only 账号池在 /v1/images、
    /// /v1/completions、/v1/responses 上必然整池落选。
    #[tokio::test]
    async fn dispatch_selects_by_upstream_model_and_applies_session_alias() {
        let pool_dir = tempfile::TempDir::new().unwrap();
        let pool = AccountSessionStore::new(Arc::new(crate::storage::FileStore::new(
            pool_dir.path().to_path_buf(),
        )));
        let mut session = crate::account_session::model::AccountSession::new("ch-acc", "rac-1");
        session.provider = "xiaohuanxiong".to_string();
        // 账号只声明 target（生产 sn-* 账号池形态）
        session.models = vec!["sn-target".to_string()];
        // 免鉴权：避免测试碰全局密钥目录（adapter 对 kind=none 不发凭证）
        session.credential.kind = crate::account_session::model::CREDENTIAL_KIND_NONE.to_string();
        session.credential.secret = String::new();
        // 会话目录别名：可见名 → 上游真名（与 chat 的 send_req 同语义）
        session
            .model_aliases
            .insert("sn-target".to_string(), "real-upstream".to_string());
        pool.upsert(session).unwrap();

        let bridge = AccountBridge::new("ch-acc", pool);
        let ctx = BridgeContext::new("t", "visible-alias");

        // ① 按 target 选号成功，且出站名被会话别名改写
        let sent = bridge
            .dispatch("sn-target", &ctx, |_b, send_model| async move {
                Ok::<String, BridgeError>(send_model)
            })
            .await
            .expect("target-only 账号必须被选中");
        assert_eq!(sent, "real-upstream", "会话目录别名必须在出站前生效");

        // ② 反向对照：用 origin（ctx.model）选号 → 账号白名单不匹配 → 整池失败
        let err = bridge
            .dispatch("visible-alias", &ctx, |_b, send_model| async move {
                Ok::<String, BridgeError>(send_model)
            })
            .await;
        assert!(
            matches!(err, Err(BridgeError::AllAccountsFailed(_))),
            "按 origin 选号必须落空（旧缺陷形态），实际：{err:?}"
        );
    }
}
