use axum::{http::StatusCode, Json};

use super::*;
use crate::bridge::ChatFormat;
use crate::plan::{subscription::UserSubscription, usage_pack};
use serde_json::Value;
use std::sync::{atomic::AtomicBool, Arc};

/// Translate assessed sales quota using its CNY quote rate, not a USD FX rate.
fn record_assessed_sales(quota: i64, quota_per_yuan: f64) {
    let micro_cny = quota_to_micro_cny(quota, quota_per_yuan);
    crate::metrics::global().record_assessed_sales_cny(micro_cny);
}

fn quota_to_micro_cny(quota: i64, quota_per_yuan: f64) -> u64 {
    if quota <= 0 || !quota_per_yuan.is_finite() || quota_per_yuan <= 0.0 {
        return 0;
    }
    let micro = (quota as f64) / quota_per_yuan * 1_000_000.0;
    micro.round().clamp(0.0, u64::MAX as f64) as u64
}

/// Capture the listed sales terms before dispatching an unreserved request.
pub(crate) fn quote_usage(
    state: &AppState,
    api_key: &crate::api::auth::ApiKey,
    requested_model: &str,
    group: &str,
) -> Result<PriceSnapshot, (StatusCode, Json<Value>)> {
    let row = super::resolve::listed_sales_price(state, requested_model)?;
    Ok(capture_price_snapshot(state, api_key, &row, group))
}

/// Charge successful unreserved usage using the quote captured before dispatch.
pub(crate) fn charge_usage(
    state: &AppState,
    api_key: &crate::api::auth::ApiKey,
    quote: &PriceSnapshot,
    prompt_tokens: u64,
    completion_tokens: u64,
    cached_tokens: u64,
) -> i64 {
    collect_unreserved_usage(state, api_key, quote, |price| {
        compute_cost_from_snapshot_pure(price, prompt_tokens, completion_tokens, cached_tokens)
    })
}
/// 订阅按次计费：用户任一活跃订阅为 `billing_mode=count` 模式即整体按次。
pub(crate) fn is_count_billing(state: &AppState, api_key: &crate::api::auth::ApiKey) -> bool {
    api_key
        .user_id
        .as_deref()
        .map(|uid| {
            let now = chrono::Utc::now().timestamp();
            state.subscription_store.has_active_count_billing(uid, now)
        })
        .unwrap_or(false)
}

/// count 套餐（`billing_mode=count`）下的额度裁决。
///
/// 双计价：模型配了 `count_price`（CNY/次）→
/// `count_price × model_ratio × group_ratio × quota_per_yuan()`（向上取整，
/// 与 token 路径同构）；未配置 → 回退全局 `billing_flat_quota()`（改造前行为）。
///
/// - free 模型优先返回 0（与 token 路径一致，任何套餐下免费）。
/// - 只读取对外销售价格，渠道改名不影响按次收费。
pub(crate) fn resolve_count_billing_quota(
    state: &AppState,
    requested_model: &str,
    _model: &str,
    group: &str,
) -> i64 {
    let Some(price) = state.pricing_store.get_price(requested_model) else {
        return crate::config::billing_flat_quota();
    };
    // free 优先：免费模型任何套餐下都是 0。
    if price.is_free() {
        return 0;
    }
    let Some(count_price) = price.count_price else {
        // 未配按次价 → 回退全局固定额度（向后兼容铁律）。
        return crate::config::billing_flat_quota();
    };
    let ratios = state.pricing_store.get_ratios();
    let model_ratio = ratios.model_ratio(&price.model_name);
    let group_ratio = ratios.group_ratio(group);
    crate::pricing::cny_cost_to_quota(count_price * model_ratio * group_ratio).max(0)
}
/// 计费额度裁决（销售侧，与渠道成本无关）。
///
/// 活跃订阅为 `billing_mode=count` 时，每次请求固定扣全局
/// `config::billing_flat_quota`（忽略 token 量）；否则按 token 量 ×
/// 定价 × 倍率，附加工具按次费。
// 参数是计费语义的完整集合（调用上下文 + 请求/上游模型名 + 分组 + token 量
// + 工具附加费），与同族的 charge_usage_with_tools / settle_usage 一致，
// 不为规避参数计数拆散语义。
#[allow(clippy::too_many_arguments)]
pub(crate) fn resolve_billing_quota(
    state: &AppState,
    api_key: &crate::api::auth::ApiKey,
    requested_model: &str,
    model: &str,
    group: &str,
    prompt_tokens: u64,
    completion_tokens: u64,
    cached_tokens: u64,
    tool_calls: Option<&crate::pricing::ToolCallCounts>,
) -> i64 {
    // 按次订阅：固定扣额度，不再叠加缓存读/token 差异化计费。
    // 双计价：若该模型配置了 `count_price`，按 `count_price × 倍率 × 兑换率`
    // 扣（与 token 路径同构）；未配置则回退全局固定额度（改造前行为）。
    if is_count_billing(state, api_key) {
        return resolve_count_billing_quota(state, requested_model, model, group);
    }

    let sale = state.pricing_store.get_price(requested_model);
    if sale.as_ref().is_some_and(|price| price.is_free()) {
        return 0;
    }

    // 实时结算和预扣都只使用对外模型。
    // 走**上游缓存**口径（`calculate_cost_quoted_upstream_cache`）：
    // 这里的缓存量来自上游 usage（prompt caching），上游确实处理了这些
    // token、我方要照付，所以 cache_price 未配置时必须回退正价而不是免费。
    // 网关内部响应缓存命中是另一条路径（另一个函数），那里的免费语义不变。
    match state.pricing_store.calculate_cost_quoted_upstream_cache(
        requested_model,
        requested_model,
        prompt_tokens,
        completion_tokens,
        cached_tokens,
        group,
    ) {
        Ok(mut c) => {
            if let Some(tools) = tool_calls {
                c = c.saturating_add(
                    state.pricing_store.calculate_tool_surcharge(
                        tools,
                        sale.as_ref()
                            .map_or(requested_model, |price| price.model_name.as_str()),
                        group,
                    ),
                );
            }
            c
        }
        Err(e) => {
            tracing::warn!("billing: {e}, billing as 0");
            0
        }
    }
}
/// Stored supplier tariffs predate explicit unit provenance. Only an
/// unambiguous zero is independent of currency and scale; a positive entry
/// is raw configuration, not proof of spending or a customer billing input.
pub(crate) fn compute_channel_cost(
    state: &AppState,
    channel_id: Option<&str>,
    upstream_model: &str,
    _prompt_tokens: u64,
    _completion_tokens: u64,
) -> Option<i64> {
    let channel = state.channel_store.get(channel_id?)?;
    channel_cost_quote(channel.cost_price_for(upstream_model)?)
}

fn channel_cost_quote(price: &crate::pricing::ModelPrice) -> Option<i64> {
    let [input, output] = [price.input_price, price.output_price];
    if ![
        Some(input),
        Some(output),
        price.cache_price,
        price.count_price,
    ]
    .into_iter()
    .flatten()
    .all(|n| n.is_finite() && n >= 0.0)
    {
        return None;
    }
    let zero_optional = |v: Option<f64>| v.is_none_or(|n| n == 0.0);
    match price.price_type.as_str() {
        "free"
            if input == 0.0
                && output == 0.0
                && zero_optional(price.cache_price)
                && zero_optional(price.count_price) =>
        {
            Some(0)
        }
        "count" | "token"
            if input == 0.0
                && output == 0.0
                && price.cache_price.is_none()
                && price.count_price == Some(0.0) =>
        {
            Some(0)
        }
        _ => None,
    }
}
/// 计费扣减（带工具按次调用附加费）。
///
/// 与 `charge_usage` 相同，额外将 `tool_calls`（工具名 → 调用次数）按
/// `PricingStore::calculate_tool_surcharge` 折算为附加费并入总 cost。
#[allow(clippy::too_many_arguments)]
pub(crate) fn charge_usage_with_tools(
    state: &AppState,
    api_key: &crate::api::auth::ApiKey,
    requested_model: &str,
    model: &str,
    group: &str,
    prompt_tokens: u64,
    completion_tokens: u64,
    cached_tokens: u64,
    tool_calls: Option<&crate::pricing::ToolCallCounts>,
) -> i64 {
    let Some(row) = state.pricing_store.get_price(requested_model) else {
        return 0;
    };
    let snapshot = capture_price_snapshot(state, api_key, &row, group);
    collect_unreserved_usage(state, api_key, &snapshot, |price| {
        compute_cost_from_snapshot(
            price,
            model,
            prompt_tokens,
            completion_tokens,
            cached_tokens,
            tool_calls,
        )
    })
}

// Reprice before rounding. The store checks the full amount again under the
// ledger lock. A competing debit can only make us try the next whole pack.
pub(crate) fn pack_candidates<'a>(
    subs: &'a [UserSubscription],
    snapshot: &'a PriceSnapshot,
    cost: impl Fn(&PriceSnapshot) -> i64 + 'a,
) -> impl Iterator<Item = (&'a UserSubscription, PriceSnapshot, i64)> + 'a {
    subs.iter().filter_map(move |sub| {
        if snapshot_is_count_mode(snapshot) {
            return None;
        }
        let ratio = usage_pack::ratio(sub)?;
        let mut terms = snapshot.clone();
        terms.group_ratio = ratio;
        let amount = cost(&terms);
        (amount > 0 && sub.amount_total.saturating_sub(sub.amount_used.max(0)) >= amount)
            .then_some((sub, terms, amount))
    })
}

fn collect_unreserved_usage(
    state: &AppState,
    api_key: &crate::api::auth::ApiKey,
    snapshot: &PriceSnapshot,
    compute: impl Fn(&PriceSnapshot) -> i64,
) -> i64 {
    let now = chrono::Utc::now().timestamp();
    let subs = api_key
        .user_id
        .as_deref()
        .map(|uid| state.subscription_store.find_active(uid, now))
        .unwrap_or_default();
    for (sub, _, amount) in pack_candidates(&subs, snapshot, &compute) {
        let outcome = state
            .subscription_store
            .try_charge_with_receipt(&sub.id, amount);
        if outcome == crate::plan::DirectChargeOutcome::Rejected {
            continue;
        }
        record_assessed_sales(amount, snapshot.quota_rate);
        state
            .api_key_store
            .settle_unreserved_usage(&api_key.id, amount);
        let mut evidence = SettlementEvidence::default();
        evidence.record_direct_wallet(amount, outcome);
        evidence.report(None, amount, amount, 0);
        return evidence.confirmed;
    }
    let cost = compute(snapshot);
    record_assessed_sales(cost, snapshot.quota_rate);
    if cost <= 0 {
        return 0;
    }
    let Some(uid) = &api_key.user_id else {
        // An unbound key itself is the quota ledger.
        state
            .api_key_store
            .settle_unreserved_usage(&api_key.id, cost);
        return cost;
    };

    let mut evidence = SettlementEvidence::default();
    let mut remaining = cost;
    for sub in subs.iter().filter(|sub| usage_pack::ratio(sub).is_none()) {
        if remaining <= 0 {
            break;
        }
        let pool = if sub.amount_total > 0 {
            sub.amount_total.saturating_sub(sub.amount_used)
        } else {
            remaining
        };
        let take = pool.min(remaining);
        if take > 0 {
            let outcome = state
                .subscription_store
                .try_charge_with_receipt(&sub.id, take);
            evidence.apply_direct_subscription(&mut remaining, take, outcome);
        }
    }

    let mut wallet_fully_confirmed = remaining == 0;
    let wallet_blocked =
        remaining > 0 && !state.subscription_store.wallet_overflow_allowed(uid, now);
    if remaining > 0 && !wallet_blocked {
        use crate::user::WalletUsageOutcome::{Confirmed, Rejected, Unconfirmed};
        match state
            .user_store
            .charge_or_overdraft_with_receipt(uid, remaining)
        {
            Confirmed(receipt) => {
                wallet_fully_confirmed = receipt.applied == remaining && receipt.overdraft == 0;
                evidence.record(remaining, Some(receipt.applied), receipt.overdraft);
                remaining = 0;
            }
            Unconfirmed => {
                evidence.record(remaining, None, 0);
                remaining = 0;
            }
            Rejected => evidence.record(remaining, Some(0), 0),
        }
    }
    if let Some(u) = state.user_store.get_by_id(uid) {
        let user_remaining = u.remaining();
        let threshold = (u.quota / 10).clamp(1000, 10000);
        if !wallet_fully_confirmed || user_remaining < threshold {
            state
                .notify_service
                .notify_spawn(crate::notify::NotifyEvent::QuotaLow {
                    user_email: u.email.clone(),
                    remaining: if wallet_blocked { 0 } else { user_remaining },
                });
        }
    }

    // Keep legacy key consumption for allocated/debited quota, including debt.
    // Refused wallet overflow is not counted.
    let metered_cost = cost - remaining;
    state
        .api_key_store
        .settle_unreserved_usage(&api_key.id, metered_cost);
    let excluded = if wallet_blocked { remaining } else { 0 };
    evidence.report(None, cost, metered_cost, excluded);
    evidence.confirmed
}

/// 价格快照（P1-8：改价不影响在途预留结算）。
///
/// reserve_usage 冻结当次请求的计价参数（单价/倍率/按次扣额）；
/// settle_usage 用快照重算实扣额，避免预留期间改价导致结算价与
/// 预留冻结价漂移（实扣额 ≠ 预留额）。
#[derive(Clone)]
pub(crate) struct PriceSnapshot {
    /// 按次订阅固定扣额（count billing 模式）；None = token 计费
    pub count_flat: Option<i64>,
    /// count billing 时冻结的模型按次价（CNY/次）；Some 时优先于 `count_flat`。
    pub count_price: Option<f64>,
    /// token 计费：模型单价条目（input/output/cache_price + price_type）
    pub price: Option<crate::pricing::ModelPrice>,
    /// 模型倍率（计价键已解析后的命中值）
    pub model_ratio: f64,
    /// 分组倍率
    pub group_ratio: f64,
    /// 计价时冻结的兑换倍率（1 元 = ? 额度），冻结以消除改倍率导致的结算漂移。
    pub quota_rate: f64,
    pub(crate) tool_prices: Option<crate::pricing::ToolPriceSnapshot>,
}

impl PriceSnapshot {
    /// Hosted image tools incur an upstream charge even though the legacy Images
    /// endpoint settles zero text tokens. Require an explicit positive fixed price.
    pub(super) fn has_positive_fixed_image_price(&self) -> bool {
        let price = if let Some(price) = self.count_price {
            price
        } else if self.count_flat.is_none() {
            match &self.price {
                Some(price) if price.price_type == "count" => price.input_price,
                _ => return false,
            }
        } else {
            return false;
        };
        let quota = compute_cost_from_snapshot_pure(self, 0, 0, 0);
        price.is_finite() && price > 0.0 && quota > 0 && quota < i64::MAX
    }

    fn has_price_terms(&self) -> bool {
        self.count_flat.is_some() || self.count_price.is_some() || self.price.is_some()
    }
}

/// 捕获当次请求的价格快照（P1-8）。
///
/// 按次订阅冻结全局固定扣额（原子快照）；token 计费冻结
/// ModelPrice + model_ratio + group_ratio。传入已校验的同一条销售记录，避免二次查价。
fn capture_price_snapshot(
    state: &AppState,
    api_key: &crate::api::auth::ApiKey,
    row: &crate::pricing::ModelPrice,
    group: &str,
) -> PriceSnapshot {
    snapshot_for_billing_mode(state, is_count_billing(state, api_key), row, group)
}

// Keep the authenticated customer preview on the same price terms as real requests.
pub(crate) fn snapshot_for_billing_mode(
    state: &AppState,
    count_billing: bool,
    row: &crate::pricing::ModelPrice,
    group: &str,
) -> PriceSnapshot {
    if count_billing {
        // free 优先：免费模型任何套餐下都是 0（冻结为 0 的固定额）。
        if row.is_free() {
            return PriceSnapshot {
                count_flat: Some(0),
                count_price: None,
                price: None,
                model_ratio: 1.0,
                group_ratio: 1.0,
                quota_rate: crate::pricing::quota_per_yuan(),
                tool_prices: None,
            };
        }
        if let Some(cp) = row.count_price {
            let ratios = state.pricing_store.get_ratios();
            let model_ratio = ratios.model_ratio(&row.model_name);
            let group_ratio = ratios.group_ratio(group);
            return PriceSnapshot {
                count_flat: None,
                count_price: Some(cp),
                price: None,
                model_ratio,
                group_ratio,
                quota_rate: crate::pricing::quota_per_yuan(),
                tool_prices: None,
            };
        }
        return PriceSnapshot {
            count_flat: Some(crate::config::billing_flat_quota()),
            count_price: None,
            price: None,
            model_ratio: 1.0,
            group_ratio: 1.0,
            quota_rate: crate::pricing::quota_per_yuan(),
            tool_prices: None,
        };
    }
    let price = Some(row.clone());
    let ratios = state.pricing_store.get_ratios();
    let model_ratio = ratios.model_ratio(&row.model_name);
    let group_ratio = ratios.group_ratio(group);
    PriceSnapshot {
        count_flat: None,
        count_price: None,
        price,
        model_ratio,
        group_ratio,
        quota_rate: crate::pricing::quota_per_yuan(),
        tool_prices: Some(state.pricing_store.tool_price_snapshot()),
    }
}

/// A scenario for one ordinary request: no upstream or gateway cache hit, no tools,
/// no wallet debit or balance check. The CNY amount is the value of the rounded quota.
#[derive(serde::Serialize)]
pub(crate) struct CatalogAccountQuote {
    amount_cny: f64,
    quota: i64,
    billing_mode: &'static str,
    basis: &'static str,
    currency: &'static str,
}

pub(crate) fn quote_catalog_scenario(
    state: &AppState,
    row: &crate::pricing::ModelPrice,
    group: &str,
    count_billing: bool,
    uid: &str,
    input: u64,
    output: u64,
) -> Option<CatalogAccountQuote> {
    let snapshot = snapshot_for_billing_mode(state, count_billing, row, group);
    let subs = state
        .subscription_store
        .find_active(uid, chrono::Utc::now().timestamp());
    let chosen = pack_candidates(&subs, &snapshot, |p| {
        compute_cost_from_snapshot_pure(p, input, output, 0)
    })
    .next();
    let terms = chosen.as_ref().map_or(&snapshot, |(_, p, _)| p);
    catalog_scenario_from_snapshot(terms, row.is_free(), input, output)
}

fn catalog_scenario_from_snapshot(
    snapshot: &PriceSnapshot,
    explicitly_free: bool,
    input: u64,
    output: u64,
) -> Option<CatalogAccountQuote> {
    // A broken historical config must not become a zero-price quote through a
    // NaN-to-integer cast. An explicitly configured zero rate remains legitimate.
    let invalid = |x: f64| !x.is_finite() || x < 0.0;
    if !snapshot.has_price_terms()
        || invalid(snapshot.quota_rate)
        || snapshot.quota_rate == 0.0
        || invalid(snapshot.model_ratio)
        || invalid(snapshot.group_ratio)
        || snapshot.count_price.is_some_and(invalid)
        || snapshot.price.as_ref().is_some_and(|p| {
            !matches!(p.price_type.as_str(), "token" | "count" | "free")
                || invalid(p.input_price)
                || invalid(p.output_price)
                || p.cache_price.is_some_and(invalid)
        })
    {
        return None;
    }
    let quota = compute_cost_from_snapshot_pure(snapshot, input, output, 0);
    let amount_cny = quota as f64 / snapshot.quota_rate;
    // Do not advertise a saturated amount or an integer the web client cannot represent.
    if !(0..=9_007_199_254_740_991).contains(&quota) || !amount_cny.is_finite() {
        return None;
    }
    let basis = if explicitly_free {
        "free"
    } else if snapshot.count_flat.is_some() {
        "fixed_quota"
    } else if snapshot.count_price.is_some()
        || snapshot
            .price
            .as_ref()
            .is_some_and(|p| p.price_type == "count")
    {
        "per_call"
    } else {
        "token"
    };
    Some(CatalogAccountQuote {
        amount_cny,
        quota,
        billing_mode: if snapshot_is_count_mode(snapshot) {
            "count"
        } else {
            "token"
        },
        basis,
        currency: "CNY",
    })
}

/// Nominal one-image charge at the current configuration, not a reservation
/// or a promise that the request can route or that it will be billed to wallet.
pub(crate) fn quote_default_image_quota(
    state: &AppState,
    api_key: &crate::api::auth::ApiKey,
    exact_model: &str,
    group: &str,
) -> Option<i64> {
    let row = state.pricing_store.get_price(exact_model)?;
    // 试算只接受目录中完全匹配的销售名称。
    if !row.listed || row.model_name != exact_model {
        return None;
    }
    let snapshot = capture_price_snapshot(state, api_key, &row, group);
    let confirmed = state.pricing_store.get_price(exact_model)?;
    if !confirmed.listed
        || confirmed.model_name != exact_model
        || confirmed.price_type != row.price_type
        || confirmed.input_price.to_bits() != row.input_price.to_bits()
        || confirmed.count_price.map(f64::to_bits) != row.count_price.map(f64::to_bits)
        || resolve_billing_group(state, api_key) != group
    {
        return None;
    }
    if !row.is_free() {
        let ratios = state.pricing_store.get_ratios();
        if snapshot.count_price.is_some() != is_count_billing(state, api_key)
            || snapshot.model_ratio.to_bits() != ratios.model_ratio(exact_model).to_bits()
            || snapshot.group_ratio.to_bits() != ratios.group_ratio(group).to_bits()
            || snapshot.quota_rate.to_bits() != crate::pricing::quota_per_yuan().to_bits()
        {
            return None;
        }
    }
    if let Some(uid) = api_key.user_id.as_deref() {
        let subs = state
            .subscription_store
            .find_active(uid, chrono::Utc::now().timestamp());
        let chosen = pack_candidates(&subs, &snapshot, |p| {
            quote_fixed_image_terms(&row, p).unwrap_or(0)
        })
        .next();
        if let Some((_, _, amount)) = chosen {
            return Some(amount);
        }
    }
    quote_fixed_image_terms(&row, &snapshot)
}

fn quote_fixed_image_terms(
    row: &crate::pricing::ModelPrice,
    snapshot: &PriceSnapshot,
) -> Option<i64> {
    if row.is_free() {
        let snapshot_is_free = snapshot.count_price.is_none()
            && (snapshot.count_flat == Some(0)
                || snapshot.price.as_ref().is_some_and(|price| price.is_free()));
        return snapshot_is_free.then_some(0);
    }
    // A positive explicit fixed tariff only. Do not present a zero produced
    // by missing price terms, legacy flat defaults, overflow, or token pricing.
    let amount = if let Some(count) = snapshot.count_price {
        (Some(count) == row.count_price).then_some(count)?
    } else {
        let price = snapshot.price.as_ref()?;
        (price.price_type == "count"
            && row.price_type == "count"
            && price.model_name == row.model_name
            && price.input_price.to_bits() == row.input_price.to_bits())
        .then_some(price.input_price)?
    };
    if [
        amount,
        snapshot.model_ratio,
        snapshot.group_ratio,
        snapshot.quota_rate,
    ]
    .into_iter()
    .any(|value| !value.is_finite() || value <= 0.0)
    {
        return None;
    }
    let quota = compute_cost_from_snapshot_pure(snapshot, 0, 0, 0);
    (quota > 0 && quota < i64::MAX).then_some(quota)
}

/// 纯计算部分（无 AppState 依赖）：从价格快照重算实扣额，不含工具附加费。拆分以便单测覆盖冻结结算等价性、改价不变、count 冻结、空快照回退。
pub(crate) fn compute_cost_from_snapshot_pure(
    snapshot: &PriceSnapshot,
    prompt_tokens: u64,
    completion_tokens: u64,
    cached_tokens: u64,
) -> i64 {
    // 按次订阅：优先模型冻结的按次价（× 倍率 × 兑换率），否则固定扣额。
    // 注意：count_price 分支不随 token/工具变化。
    if let Some(count_price) = snapshot.count_price {
        let quota =
            (count_price * snapshot.model_ratio * snapshot.group_ratio * snapshot.quota_rate
                + 0.999999) as i64;
        return quota.max(0);
    }
    if let Some(flat) = snapshot.count_flat {
        return flat;
    }
    let Some(price) = &snapshot.price else {
        return 0;
    };
    // 计价方式=免费：不随 token/倍率计费，实扣额恒为 0。
    if price.is_free() {
        return 0;
    }
    // token 计费（上游缓存口径：cache_price 未配时回退正价）
    let base = if price.price_type == "count" {
        price.input_price
    } else {
        // 命中计费形态 input=0, cached=prompt：cached 不受 input 钳制；
        // 仅 fresh+cached 并存时钳制防超收（与 cost_with_name_inner 一致）。
        let cached = if prompt_tokens == 0 {
            cached_tokens
        } else {
            cached_tokens.min(prompt_tokens)
        };
        let fresh = prompt_tokens.saturating_sub(cached);
        let cache_price = match price.cache_price {
            Some(p) => p,
            // 上游缓存：未配缓存价 → 按正价收（不白送）
            None => price.input_price,
        };
        (fresh as f64 * price.input_price
            + cached as f64 * cache_price
            + completion_tokens as f64 * price.output_price)
            / 1_000_000.0
    };
    if base <= 0.0 {
        0
    } else {
        // 配额单位是「额度」，与 live 计费同一口径：单价已是 CNY/百万，
        // 只乘冻结的倍率与兑换率，无 USD→CNY 汇率因子。
        (base * snapshot.model_ratio * snapshot.group_ratio * snapshot.quota_rate + 0.999999) as i64
    }
}

/// 快照是否为 count 套餐口径（按次固定价）：`count_flat` 或 `count_price` 任一有值。
/// 该口径下工具附加费不叠加（见 [`compute_cost_from_snapshot`]）。
fn snapshot_is_count_mode(snapshot: &PriceSnapshot) -> bool {
    snapshot.count_flat.is_some() || snapshot.count_price.is_some()
}

/// 用价格快照重算实扣额（P1-8）。
///
/// 与 `resolve_billing_quota` 同构，但计价参数取自快照而非实时查价：
/// - count billing → 快照冻结的固定扣额（不随 token/工具变化）；
/// - token 计费 → 快照冻结的 ModelPrice + model_ratio + group_ratio；
/// - 工具附加费 → 冻结工具价表；直到结算知道实际工具名和次数后才匹配并计算。
///
/// **工具费只在 token 套餐叠加**：count 套餐是「每次固定价」，工具调用已含在
/// 次价里；与 [`resolve_billing_quota`] 的 count 分支（早返回、不叠加工具费）
/// 保持同一口径，消除「是否走预留」导致的扣费差异。
fn compute_cost_from_snapshot(
    snapshot: &PriceSnapshot,
    model: &str,
    prompt_tokens: u64,
    completion_tokens: u64,
    cached_tokens: u64,
    tool_calls: Option<&crate::pricing::ToolCallCounts>,
) -> i64 {
    let cost =
        compute_cost_from_snapshot_pure(snapshot, prompt_tokens, completion_tokens, cached_tokens);
    if snapshot_is_count_mode(snapshot)
        || snapshot.price.as_ref().is_some_and(|price| price.is_free())
    {
        return cost;
    }
    let surcharge = snapshot
        .tool_prices
        .as_ref()
        .zip(tool_calls)
        .map_or(0, |(prices, tools)| {
            prices.surcharge(
                tools,
                snapshot
                    .price
                    .as_ref()
                    .map_or(model, |p| p.model_name.as_str()),
                snapshot.group_ratio,
                snapshot.quota_rate,
            )
        });
    cost.saturating_add(surcharge)
}

/// 逐帧合并流式 usage（纯函数，单测覆盖）。
///
/// 两种线路形状都要能拼：OpenAI 的 `stream_options.include_usage` 终帧带
/// 整份 usage；Anthropic 的 `message_start` 只带 `input_tokens` + 缓存两项、
/// `message_delta` 只带 `output_tokens`。任何一方后到都不许抹掉另一方，
/// 所以按**字段**合并：后到的非零值覆盖先到的非零值，零视为「这一帧没说」。
pub(crate) fn merge_stream_usage(
    prev: Option<crate::bridge::UsageStats>,
    next: crate::bridge::UsageStats,
) -> crate::bridge::UsageStats {
    let Some(prev) = prev else {
        return next;
    };
    let pick = |old: u64, new: u64| if new > 0 { new } else { old };
    let mut merged = crate::bridge::UsageStats {
        prompt_tokens: pick(prev.prompt_tokens, next.prompt_tokens),
        completion_tokens: pick(prev.completion_tokens, next.completion_tokens),
        total_tokens: 0,
        cached_prompt_tokens: pick(prev.cached_prompt_tokens, next.cached_prompt_tokens),
        cache_creation_tokens: pick(prev.cache_creation_tokens, next.cache_creation_tokens),
        cache_read_tokens: pick(prev.cache_read_tokens, next.cache_read_tokens),
    };
    merged.total_tokens = merged.prompt_tokens + merged.completion_tokens;
    merged
}

/// 流式计费的 token / 缓存量口径（纯函数，单测覆盖）。
///
/// 非流式三条路径（chat 非流式、anthropic 非流式、responses 非流式）都从
/// 上游 usage 经 [`crate::bridge::UsageStats::billing_tokens`] 取
/// `(prompt, cached)` 再计费；流式路径此前把 `cached` 写死为 0，于是
/// 「同一请求流式还是非流式」决定了要不要吃缓存折扣：
///
/// - `cache_price` 已配置时，缓存部分被按**正价**收 → 多扣；
/// - Anthropic 线路的 `cache_read` / `cache_creation` 属于
///   `prompt_tokens` **之外**的追加量，本地估算（只编码 messages）根本看不见
///   它们 → 那部分 prompt 完全不计费 → 少扣。
///
/// 这里统一成一条口径：上游 usage 优先（权威值），缺失的侧逐项回退本地估算；
/// `cached` 只在 prompt 确实来自上游时采信（上游给的缓存量配本地估算的
/// prompt 是两套口径，混着算会得出自相矛盾的账单）。
pub(crate) fn stream_billing_tokens(
    usage: Option<&crate::bridge::UsageStats>,
    est_prompt_tokens: u64,
    est_completion_tokens: u64,
) -> (u64, u64, u64) {
    let Some(usage) = usage else {
        return (est_prompt_tokens, est_completion_tokens, 0);
    };
    // 输出侧：上游报了就用上游的（缺的一侧才回退估算）
    let completion_tokens = if usage.completion_tokens > 0 {
        usage.completion_tokens
    } else {
        est_completion_tokens
    };
    let (upstream_prompt, upstream_cached) = usage.billing_tokens();
    if upstream_prompt > 0 {
        (
            upstream_prompt,
            completion_tokens,
            upstream_cached.min(upstream_prompt),
        )
    } else {
        // 上游只报了输出侧（例如只收到 message_delta）：prompt 用本地估算，
        // 缓存量不可信 → 0（宁可不多扣，也不拿两套口径拼账单）。
        (est_prompt_tokens, completion_tokens, 0)
    }
}

/// The high-burst benchmark showed a first-byte trade-off; require opt-in
/// while measuring under the target workload.
pub(crate) fn stream_estimate_fast_path_enabled() -> bool {
    static ENABLED: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *ENABLED.get_or_init(|| {
        matches!(
            std::env::var("AIGX_STREAM_ESTIMATE_FAST_PATH").as_deref(),
            Ok("1")
        )
    })
}

fn missing_stream_token_estimates(usage: Option<&crate::bridge::UsageStats>) -> (bool, bool) {
    (
        usage.is_none_or(|usage| usage.billing_tokens().0 == 0),
        usage.is_none_or(|usage| usage.completion_tokens == 0),
    )
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct SubscriptionAllocation {
    subscription_id: String,
    hold_id: String,
    amount: i64,
}

/// 预留记录（P1：两段式计费；用户、key 和订阅均使用逐笔 token）
#[derive(Clone)]
pub(crate) struct Reservation {
    /// All clones belong to one request. Only the first terminal path can
    /// mutate the subscription, wallet and API-key ledgers.
    finalized: Arc<AtomicBool>,
    /// 用户侧预留 token（0=无用户预留）
    pub user_token: u64,
    /// API key 侧预留 token（0=无 key 预留）
    pub key_token: u64,
    /// 订阅池承接的部分（P2 订阅化：优先于用户钱包扣减，结算/释放时
    /// 按 SubscriptionStore 的预留语义同步归还）
    pub reserved_sub: i64,
    /// Each allocation owns a distinct subscription hold.
    sub_allocs: Vec<SubscriptionAllocation>,
    locked_pack: bool,
    wallet_overflow_allowed: bool,
    request_id: Option<String>,
    /// 价格快照（P1-8：结算用预留时冻结的单价/倍率，防改价漂移）
    pub price_snapshot: PriceSnapshot,
}
impl Reservation {
    fn try_finalize(&self) -> bool {
        // This bit only elects one writer; it does not publish ledger state.
        !self
            .finalized
            .swap(true, std::sync::atomic::Ordering::Relaxed)
    }

    fn finalize_cache_hit(&self, prompt_tokens: u64) -> Option<i64> {
        if !self.try_finalize() {
            return None;
        }
        let snapshot = &self.price_snapshot;
        let cache_or_fixed_price = snapshot_is_count_mode(snapshot)
            || snapshot
                .price
                .as_ref()
                .is_some_and(|p| p.price_type == "count" || p.cache_price.is_some());
        // A gateway replay used no upstream resources: absent cache terms
        // are free here, unlike missing terms for upstream prompt caching.
        Some(if cache_or_fixed_price {
            compute_cost_from_snapshot_pure(snapshot, 0, 0, prompt_tokens).max(0)
        } else {
            0
        })
    }

    fn without_precharge(price_snapshot: PriceSnapshot, wallet_overflow_allowed: bool) -> Self {
        Self {
            finalized: Arc::new(AtomicBool::new(false)),
            user_token: 0,
            key_token: 0,
            reserved_sub: 0,
            sub_allocs: Vec::new(),
            locked_pack: false,
            wallet_overflow_allowed,
            request_id: None,
            price_snapshot,
        }
    }
}

/// The API key is the last admission gate. A rejection at this point
/// must undo every earlier hold, including holds on multiple subscriptions.
fn reserve_key_or_rollback(
    user_token: u64,
    subscriptions: &[SubscriptionAllocation],
    reserve_key: impl FnOnce() -> Option<u64>,
    release_user: impl FnOnce(u64),
    mut release_subscription: impl FnMut(&SubscriptionAllocation),
) -> Option<u64> {
    let result = reserve_key();
    if result.is_none() {
        if user_token != 0 {
            release_user(user_token);
        }
        for allocation in subscriptions {
            release_subscription(allocation);
        }
    }
    result
}

/// Reserve the first whole usage pack that can still cover the estimate.
/// A competing hold can exhaust one pack; continue to the next candidate.
fn try_reserve_first_pack<'a>(
    subscriptions: &crate::plan::subscription::SubscriptionStore,
    subs: &'a [UserSubscription],
    snapshot: &'a PriceSnapshot,
    request_id: Option<&str>,
    cost: impl Fn(&PriceSnapshot) -> i64 + 'a,
) -> anyhow::Result<Option<(String, String, i64, PriceSnapshot)>> {
    for (sub, terms, amount) in pack_candidates(subs, snapshot, cost) {
        if let Some(hold_id) = subscriptions.try_reserve_traced(&sub.id, amount, request_id)? {
            return Ok(Some((sub.id.clone(), hold_id, amount, terms)));
        }
    }
    Ok(None)
}

/// 预留配额（P1：两段式计费第一步）。
///
/// 在请求发起前调用，估算 token 并预留相应配额。返回预留记录供后续结算使用。
/// 若预留失败（余额不足），返回错误。
#[allow(clippy::too_many_arguments)]
pub(crate) fn reserve_usage(
    state: &AppState,
    api_key: &crate::api::auth::ApiKey,
    request_id: &str,
    requested_model: &str,
    model: &str,
    group: &str,
    estimated_prompt_tokens: u64,
    estimated_completion_tokens: u64,
) -> Result<Reservation, (StatusCode, Json<Value>)> {
    let _phase = crate::metrics::sample_gateway_phase(crate::metrics::GatewayPhase::Reserve);
    // P1-8：冻结计价参数（单价/倍率/按次扣额）供结算复用，防改价漂移。
    // 快照与 live 查价在 reserve 时刻等价，但 settle 时用快照而非重查。
    let row = super::resolve::listed_sales_price(state, requested_model)?;
    let mut price_snapshot = capture_price_snapshot(state, api_key, &row, group);
    let estimate = |terms: &PriceSnapshot| {
        compute_cost_from_snapshot(
            terms,
            model,
            estimated_prompt_tokens,
            estimated_completion_tokens,
            0,
            None,
        )
    };
    let now = chrono::Utc::now().timestamp();
    let wallet_overflow_allowed = api_key
        .user_id
        .as_deref()
        .is_none_or(|uid| state.subscription_store.wallet_overflow_allowed(uid, now));
    let subs = api_key
        .user_id
        .as_deref()
        .map(|uid| state.subscription_store.find_active(uid, now))
        .unwrap_or_default();
    let mut sub_allocs = Vec::new();
    let mut reserved_sub = 0;
    let mut chosen = None;
    let pack_reservation = try_reserve_first_pack(
        &state.subscription_store,
        &subs,
        &price_snapshot,
        Some(request_id),
        |terms| {
            compute_cost_from_snapshot(
                terms,
                model,
                estimated_prompt_tokens,
                estimated_completion_tokens,
                0,
                None,
            )
        },
    )
    .map_err(|_| {
        openai_error_response(
            "server_error",
            "Unable to reserve usage pack",
            StatusCode::SERVICE_UNAVAILABLE,
        )
    })?;
    if let Some((subscription_id, hold_id, amount, terms)) = pack_reservation {
        sub_allocs.push(SubscriptionAllocation {
            subscription_id,
            hold_id,
            amount,
        });
        reserved_sub = amount;
        chosen = Some(terms);
    }
    let locked_pack = chosen.is_some();
    if let Some(terms) = chosen {
        price_snapshot = terms;
    }
    let estimated_cost = estimate(&price_snapshot);
    if estimated_cost <= 0 {
        // Zero estimated cost is not a missing price: a free or zero-rate
        // request must not start using newly configured prices at settlement.
        let mut reservation =
            Reservation::without_precharge(price_snapshot, wallet_overflow_allowed);
        reservation.request_id = Some(request_id.to_owned());
        return Ok(reservation);
    }

    // P2 订阅化：优先尝试用活跃订阅池承接（最早到期的先用）。
    // 池不足的部分回退用户钱包（须订阅允许 overflow），零订阅时全走钱包。
    let mut remaining_cost = estimated_cost - reserved_sub;
    if !locked_pack && api_key.user_id.is_some() {
        for sub in subs.iter().filter(|sub| usage_pack::ratio(sub).is_none()) {
            let pool = if sub.amount_total > 0 {
                sub.amount_total.saturating_sub(sub.amount_used.max(0))
            } else {
                remaining_cost // 不限池：全部承接
            };
            if pool <= 0 {
                continue;
            }
            let take = pool.min(remaining_cost);
            match state
                .subscription_store
                .try_reserve_traced(&sub.id, take, Some(request_id))
            {
                Ok(Some(hold_id)) => {
                    reserved_sub += take;
                    remaining_cost -= take;
                    sub_allocs.push(SubscriptionAllocation {
                        subscription_id: sub.id.clone(),
                        hold_id,
                        amount: take,
                    });
                    if remaining_cost <= 0 {
                        break;
                    }
                }
                Ok(None) => {}
                Err(error) => {
                    for allocation in &sub_allocs {
                        state
                            .subscription_store
                            .release(&allocation.subscription_id, &allocation.hold_id);
                    }
                    tracing::error!(%error, "Could not persist a subscription hold");
                    return Err(openai_error_response(
                        "server_error",
                        "Unable to reserve subscription quota",
                        StatusCode::SERVICE_UNAVAILABLE,
                    ));
                }
            }
        }
        // 池不够且订阅禁止钱包兜底 → 回滚已预留部分并拒绝
        if remaining_cost > 0 && !wallet_overflow_allowed {
            for allocation in &sub_allocs {
                state
                    .subscription_store
                    .release(&allocation.subscription_id, &allocation.hold_id);
            }
            return Err(openai_error_response(
                "insufficient_quota",
                "Subscription quota insufficient",
                StatusCode::PAYMENT_REQUIRED,
            ));
        }
    }

    // 预留用户配额（订阅池承接后的剩余部分；P0-2：拿 token 供精确结算）
    let mut user_token: u64 = 0;
    if remaining_cost > 0 {
        if let Some(uid) = &api_key.user_id {
            match state.user_store.reserve_quota(uid, remaining_cost) {
                Some(tok) => user_token = tok,
                None => {
                    // 回滚订阅池预留
                    for allocation in &sub_allocs {
                        state
                            .subscription_store
                            .release(&allocation.subscription_id, &allocation.hold_id);
                    }
                    return Err(openai_error_response(
                        "insufficient_quota",
                        "User quota insufficient",
                        StatusCode::PAYMENT_REQUIRED,
                    ));
                }
            }
        }
    }

    // The key quota still covers the entire estimate, regardless of how the
    // subscription and wallet split it.
    let key_token = reserve_key_or_rollback(
        user_token,
        &sub_allocs,
        || {
            state
                .api_key_store
                .reserve_quota(&api_key.id, estimated_cost)
        },
        |token| {
            if let Some(uid) = &api_key.user_id {
                state.user_store.release_quota(uid, token);
            }
        },
        |allocation| {
            state
                .subscription_store
                .release(&allocation.subscription_id, &allocation.hold_id);
        },
    )
    .ok_or_else(|| {
        openai_error_response(
            "insufficient_quota",
            "API key quota insufficient",
            StatusCode::PAYMENT_REQUIRED,
        )
    })?;

    Ok(Reservation {
        finalized: Arc::new(AtomicBool::new(false)),
        user_token,
        key_token,
        reserved_sub,
        sub_allocs,
        locked_pack,
        wallet_overflow_allowed,
        request_id: Some(request_id.to_owned()),
        price_snapshot,
    })
}
/// Allocate actual usage in the existing order, including zero for every unused hold.
fn plan_sub_settlement(
    amounts: impl IntoIterator<Item = i64>,
    actual_cost: i64,
) -> (Vec<i64>, i64) {
    let mut remaining = actual_cost.max(0);
    let takes = amounts
        .into_iter()
        .map(|amount| {
            let take = amount.max(0).min(remaining);
            remaining -= take;
            take
        })
        .collect();
    (takes, remaining)
}

// A locked usage pack absorbs the whole actual charge on its original hold,
// never overflowing into a wallet or another pack even after expiry.
fn settlement_allocation(
    locked_pack: bool,
    amounts: impl IntoIterator<Item = i64>,
    actual_cost: i64,
) -> (Vec<i64>, i64) {
    if locked_pack {
        (vec![actual_cost], 0)
    } else {
        plan_sub_settlement(amounts, actual_cost)
    }
}

fn apply_wallet_policy(actual_cost: i64, overflow: i64, allowed: bool) -> (i64, i64) {
    if allowed {
        (overflow, actual_cost.max(0))
    } else {
        (0, actual_cost.max(0).saturating_sub(overflow))
    }
}

/// Quota receipts establish applied usage, not a cash or supplier payment.
#[derive(Default)]
struct SettlementEvidence {
    confirmed: i64,
    unpaid: i64,
    unconfirmed: i64,
    overdraft: i64,
}

impl SettlementEvidence {
    fn record(&mut self, requested: i64, applied: Option<i64>, overdraft: i64) {
        if let Some(applied) = applied {
            let applied = applied.clamp(0, requested);
            let overdraft = overdraft.clamp(0, applied);
            self.confirmed += applied - overdraft;
            self.unpaid += requested - applied;
            self.overdraft += overdraft;
        } else {
            self.unconfirmed += requested;
        }
    }

    fn record_direct_wallet(&mut self, requested: i64, outcome: crate::plan::DirectChargeOutcome) {
        use crate::plan::DirectChargeOutcome::{Confirmed, Rejected, Unconfirmed};
        self.record(
            requested,
            match outcome {
                Confirmed => Some(requested),
                Rejected => Some(0),
                Unconfirmed => None,
            },
            0,
        );
    }

    fn apply_direct_subscription(
        &mut self,
        remaining: &mut i64,
        allocated: i64,
        outcome: crate::plan::DirectChargeOutcome,
    ) {
        if outcome != crate::plan::DirectChargeOutcome::Rejected {
            // Unconfirmed may be applied in memory. Exclude it from every
            // subsequent pool and wallet debit; it is not confirmed revenue.
            *remaining -= allocated;
            self.record_direct_wallet(allocated, outcome);
        }
    }

    fn report(&self, request_id: Option<&str>, assessed: i64, metered: i64, policy_excluded: i64) {
        if self.unpaid > 0 || self.unconfirmed > 0 || self.overdraft > 0 {
            tracing::warn!(
                request_id = request_id.unwrap_or(""),
                assessed_quota = assessed,
                metered_quota = metered,
                confirmed_quota = self.confirmed,
                unpaid_quota = self.unpaid,
                policy_excluded_quota = policy_excluded,
                unconfirmed_quota = self.unconfirmed,
                overdraft_quota = self.overdraft,
                "Usage settlement not fully funded and confirmed; do not automatically retry"
            );
        } else if policy_excluded > 0 {
            tracing::info!(
                request_id = request_id.unwrap_or(""),
                assessed_quota = assessed,
                metered_quota = metered,
                confirmed_quota = self.confirmed,
                policy_excluded_quota = policy_excluded,
                "Wallet overflow disabled; excluded quota was not charged"
            );
        }
    }
}

/// 把一笔实际消费按「订阅池 → 用户钱包 → API key」分配结算，并摘除预留。
///
/// `settle_usage` 与 `settle_cache_hit` 共用此分配逻辑，保证两条路径对
/// 预留的结算口径完全一致（P0-1：缓存命中此前只做 release，没有走这套
/// 分配，导致预留虽归零但记账与正常路径不一致）。
/// 返回有确证的额度消费；API key 仍统计有权计费的用量，而非支付回执。
fn distribute_settlement(
    state: &AppState,
    api_key: &crate::api::auth::ApiKey,
    reservation: &Reservation,
    actual_cost: i64,
) -> i64 {
    // Settle every hold, including unused holds. Never substitute a wallet
    // debit for a failed/ambiguous subscription write.
    let (sub_takes, overflow) = settlement_allocation(
        reservation.locked_pack,
        reservation.sub_allocs.iter().map(|a| a.amount),
        actual_cost,
    );
    // Admission and the current policy must both permit wallet overflow.
    let wallet_allowed = reservation.wallet_overflow_allowed
        && (overflow == 0
            || api_key.user_id.as_deref().is_none_or(|uid| {
                state
                    .subscription_store
                    .wallet_overflow_allowed(uid, chrono::Utc::now().timestamp())
            }));
    let (wallet_cost, metered_cost) = apply_wallet_policy(actual_cost, overflow, wallet_allowed);
    let mut evidence = SettlementEvidence::default();
    for (allocation, take) in reservation.sub_allocs.iter().zip(sub_takes) {
        let receipt = state.subscription_store.settle_with_receipt(
            &allocation.subscription_id,
            &allocation.hold_id,
            take,
        );
        evidence.record(take, receipt, 0);
    }

    if let Some(uid) = &api_key.user_id {
        if reservation.user_token != 0 {
            let receipt = state.user_store.settle_quota_with_breakdown(
                uid,
                reservation.user_token,
                wallet_cost,
            );
            evidence.record(
                wallet_cost,
                receipt.as_ref().map(|r| r.applied),
                receipt.as_ref().map_or(0, |r| r.overdraft),
            );
            if let Some(u) = state.user_store.get_by_id(uid) {
                let remaining = u.remaining();
                let threshold = (u.quota / 10).clamp(1000, 10000);
                if remaining < threshold {
                    state
                        .notify_service
                        .notify_spawn(crate::notify::NotifyEvent::QuotaLow {
                            user_email: u.email.clone(),
                            remaining,
                        });
                }
            }
        } else if wallet_cost > 0 {
            evidence.record_direct_wallet(
                wallet_cost,
                state.user_store.try_charge_with_receipt(uid, wallet_cost),
            );
        }
    } else {
        // An unbound key is itself the quota ledger; no user wallet or plan.
        evidence.record(wallet_cost, Some(wallet_cost), 0);
    }

    // Track eligible usage independently of collections so failed accounting
    // cannot restore a caller's spending limit. Token 0 is an empty hold.
    state
        .api_key_store
        .settle_quota(&api_key.id, reservation.key_token, metered_cost);
    evidence.report(
        reservation.request_id.as_deref(),
        actual_cost,
        metered_cost,
        actual_cost.max(0) - metered_cost,
    );
    evidence.confirmed
}

/// 结算预留配额（P1：两段式计费第二步）。
///
/// 请求完成后调用，根据实际 token 消耗结算费用，释放多预留的部分。
// 参数是计费语义的完整集合（调用上下文 + 预留记录 + 实际消耗 + 工具附加费），
// 与 charge_usage_with_tools 同构，不为规避参数计数拆散语义
#[allow(clippy::too_many_arguments)]
pub(crate) fn settle_usage(
    state: &AppState,
    api_key: &crate::api::auth::ApiKey,
    requested_model: &str,
    model: &str,
    group: &str,
    reservation: &Reservation,
    actual_prompt_tokens: u64,
    actual_completion_tokens: u64,
    cached_tokens: u64,
    tool_calls: Option<&crate::pricing::ToolCallCounts>,
) -> i64 {
    if !reservation.try_finalize() {
        return 0;
    }
    let _phase = crate::metrics::sample_gateway_phase(crate::metrics::GatewayPhase::Settle);
    // P1-8：优先用预留时冻结的价格快照结算，而非实时查价——避免预留期间
    // 改价导致实扣额与预留冻结价漂移（实扣额 ≠ 预留额）。快照为空（Reservation
    // 未携带快照的异常路径）时回退实时查价，保持与旧行为一致、避免误记 0 扣费。
    let (actual_cost, rate) = if !reservation.price_snapshot.has_price_terms() {
        let rate = crate::pricing::quota_per_yuan();
        let cost = resolve_billing_quota(
            state,
            api_key,
            requested_model,
            model,
            group,
            actual_prompt_tokens,
            actual_completion_tokens,
            cached_tokens,
            tool_calls,
        );
        (cost, rate)
    } else {
        let cost = compute_cost_from_snapshot(
            &reservation.price_snapshot,
            requested_model,
            actual_prompt_tokens,
            actual_completion_tokens,
            cached_tokens,
            tool_calls,
        );
        (cost, reservation.price_snapshot.quota_rate)
    };

    record_assessed_sales(actual_cost, rate);

    distribute_settlement(state, api_key, reservation, actual_cost)
}
/// 结算**网关响应缓存命中**的预留（P0-1）。
///
/// 命中请求不消耗上游资源，使用预留时冻结的销售价：按次使用冻结固定价，
/// 按量只收已配置的缓存读价。本函数与正常路径共用同一配额分配逻辑：
/// 订阅池承接 → 用户钱包 → key 侧，逐笔摘除预留。返回实际入账额
/// （禁止钱包兜底时不超过订阅承接额，已处理的预留返回 0），调用方据此写
/// `log.cost`，保证「预留归零、实扣 == 记录值」。`cache_cost == 0` 时
/// 等价于全额退还预留（无消费）。
pub(crate) fn settle_cache_hit(
    state: &AppState,
    api_key: &crate::api::auth::ApiKey,
    reservation: &Reservation,
    prompt_tokens: u64,
) -> i64 {
    let Some(cache_cost) = reservation.finalize_cache_hit(prompt_tokens) else {
        return 0;
    };
    record_assessed_sales(cache_cost, reservation.price_snapshot.quota_rate);
    distribute_settlement(state, api_key, reservation, cache_cost)
}
/// 释放预留（P1：两段式计费的取消路径）。
///
/// 请求失败（渠道全败/客户端错误）时调用：按 `Reservation` 记录把
/// user 与 key 两侧的预留全部解冻归还。与 `settle_usage` 对称——
/// settle 是「结算消费」，release 是「无消费归还」。
/// 2026-09-08 二轮审查 G5：失败路径原先不释放，预留永久冻结。
pub(crate) fn release_reservation(
    state: &AppState,
    api_key: &crate::api::auth::ApiKey,
    reservation: &Reservation,
) {
    if !reservation.try_finalize() {
        return;
    }
    if reservation.user_token != 0 {
        if let Some(uid) = &api_key.user_id {
            state.user_store.release_quota(uid, reservation.user_token);
        }
    }
    if reservation.reserved_sub > 0 {
        for allocation in &reservation.sub_allocs {
            state
                .subscription_store
                .release(&allocation.subscription_id, &allocation.hold_id);
        }
    }
    if reservation.key_token != 0 {
        state
            .api_key_store
            .release_quota(&api_key.id, reservation.key_token);
    }
}
/// 流式计费共享状态：后缀事件（正常结束）与 Drop 守卫（断连兜底）共用。
///
/// 通过 `charged` 原子标志保证计费恰好执行一次：
/// - 流正常结束：后缀事件先 `swap` 抢到计费权并完成计费，守卫 drop 时直接跳过；
/// - 客户端断连：SSE 流被中途 drop，后缀事件不会执行，守卫在 Drop 中兜底计费。
///
/// 两条路径互斥，同时杜绝"双计费"与"断连零计费"。
///
/// 若客户端在计费完成前断连，守卫的 Drop 实现会负责兜底计费，确保请求最终被正确记账。
/// 流中途错误的日志快照（P2-6）。
///
/// SSE 已经发出后 HTTP 状态无法再改，但请求日志仍应记录**真实**错误状态
/// （如 429/503/502）与消息，而不是固定 `500 + 空 error_msg`。
#[derive(Debug, Clone)]
pub(crate) struct StreamErrorRecord {
    pub(crate) status: u16,
    pub(crate) message: String,
}

pub(crate) struct StreamBillingState {
    pub(crate) state: AppState,
    pub(crate) api_key: Arc<crate::api::auth::ApiKey>,
    /// 本次尝试使用的上游模型名（渠道映射后的 target）——**渠道成本**按它计；
    /// **销售侧计价**以用户可见的别名（`origin_model`）优先、target 兜底。
    pub(crate) model: String,
    /// 用户原始请求模型名（admin 排查用，无映射时 None）
    pub(crate) origin_model: Option<String>,
    pub(crate) group: String,
    /// 请求快照（用于估算 prompt tokens；Arc 共享——async 路径可廉价
    /// clone 交给 spawn_blocking，避免每请求一次深拷贝 ChatFormat）
    pub(crate) chat_req: Arc<ChatFormat>,
    /// 工具按次调用计数表（流式过程中统计 tool_use 起始块）
    pub(crate) tool_calls: Arc<parking_lot::Mutex<crate::pricing::ToolCallCounts>>,
    /// 输出文本累积器（用于估算 completion tokens）
    pub(crate) acc: Arc<parking_lot::Mutex<String>>,
    /// 计费权标志：false=未计费，true=已计费
    pub(crate) charged: Arc<std::sync::atomic::AtomicBool>,
    /// 流中途错误快照（Err 分支/空流守卫写入，finalize 落日志用）
    pub(crate) stream_error: Arc<parking_lot::Mutex<Option<StreamErrorRecord>>>,
    /// 事后限流记账句柄（断连兜底路径使用 clone）
    pub(crate) rate_bundle: Option<crate::ratelimit::ReservationBundle>,
    pub(crate) request_start: std::time::Instant,
    pub(crate) client_ip: Option<String>,
    pub(crate) request_id: String,
    /// 上游请求 ID 的共享槽（与 BridgeContext 同一份；流式成功日志 D3 对账用）。
    pub(crate) upstream_request_id: Arc<std::sync::Mutex<Option<String>>>,
    /// 本次请求是否实际应用了破甲（与入口
    /// `purge_cfg.enabled && (purge_applied.changed || purge_applied.skill_hit)`
    /// 同口径）。流式请求的日志由本结构体 finalize 写；不携带该值会让
    /// 日志的 `purge_applied` 恒为 false（破甲实际已生效却显示未命中）。
    pub(crate) purge_applied: bool,
    pub(crate) channel_id: Option<String>,
    /// 渠道名（admin 排查用）
    pub(crate) channel_name: Option<String>,
    /// 最后一次实际尝试的 provider（无渠道的 Hub 兜底 = `hub:cloudflare`）。
    /// 成功流式请求若走的是 Hub 兜底（channel_id=None），仍能自报 provider，
    /// 请求日志不再留空。有渠道时与 `provider_of_channel_id` 同口径。
    pub(crate) provider: Option<String>,
    /// 客户端识别结果（handlers 入口 identify 后传入）
    pub(crate) client: crate::api::client_id::ClientIdentity,
    /// P1-7：调度决策回放（流式路径补全）
    pub(crate) candidate_channels: Vec<String>,
    pub(crate) filtered_channels: Vec<crate::log::FilteredChannel>,
    /// Phase1-B 路由回放：选路时刻的策略快照（route_replay 开关关闭时 None）
    pub(crate) route_config: Option<crate::log::RouteConfigSnapshot>,
    /// Phase1-B/#26：resolve 层过滤截断计数（不静默丢）
    pub(crate) route_truncated: usize,
    /// #32 路由回放：逐次上游尝试明细（「执行时间线」数据源）
    pub(crate) attempt_details: Vec<crate::log::AttemptDetail>,
    /// #32：attempt_details 被截断的条数（不静默丢）
    pub(crate) attempt_details_truncated: usize,
    /// Phase1-B/#26 路由回放：逐账号跳过明细（按渠道分组、行数有界）
    pub(crate) account_skips: Vec<crate::log::AccountSkipGroup>,
    /// P1：预留记录（两段式计费）
    pub(crate) reservation: Option<Reservation>,
    /// 日志快照：客户端请求体（log_body 开关开启时填充，None 时零开销）
    pub(crate) debug_request_body: Option<String>,
}
impl StreamBillingState {
    /// Do no tokenizer work for a side already reported by the upstream.
    /// The admission estimate can only be reused for the same model and prompt.
    pub(crate) async fn estimate_missing_tokens(
        &self,
        usage: Option<&crate::bridge::UsageStats>,
        admission_prompt: Option<u64>,
    ) -> (u64, u64) {
        let (missing_prompt, missing_completion) = missing_stream_token_estimates(usage);
        let prompt = async {
            if !missing_prompt {
                0
            } else if let Some(tokens) = admission_prompt {
                tokens
            } else {
                crate::token_estimate::count_chat_prompt_blocking_arc(
                    self.model.clone(),
                    self.chat_req.clone(),
                )
                .await as u64
            }
        };
        let completion = async {
            if !missing_completion {
                return 0;
            }
            let output = self.acc.lock().clone();
            crate::token_estimate::count_text_blocking(self.model.clone(), output).await as u64
        };
        tokio::join!(prompt, completion)
    }

    /// 估算 token 并执行计费三件套：usage 累计 + charge_usage + 请求日志。
    ///
    /// 正常结束与断连兜底两路径共用的收尾逻辑；
    /// `latency_ms` 记录真实耗时（B20：修复流式请求硬编码 0 的问题）。
    /// `errored` = 流中途出错：请求日志 status_code 记 500 而非 200，
    /// 失败率统计不失真（此前流式出错仍按 200 记录）。
    /// 返回 (prompt_tokens, completion_tokens) 供调用方提交限流记账。
    /// 同步估算 token（纯 CPU BPE）。
    ///
    /// 仅供 [`StreamUsageGuard`] 的 Drop 兜底路径使用：Drop 不能 await，
    /// 调用方会先把它丢到阻塞线程池执行，避免 BPE 编码堵住 tokio worker。
    fn estimate_tokens(&self) -> (u64, u64) {
        let output_text = self.acc.lock().clone();
        let completion_tokens = crate::token_estimate::count_text(&self.model, &output_text) as u64;
        let prompt_tokens =
            crate::token_estimate::count_chat_prompt(&self.model, &self.chat_req) as u64;
        (prompt_tokens, completion_tokens)
    }

    pub(crate) fn finalize(&self, errored: bool) -> (u64, u64) {
        let (prompt_tokens, completion_tokens) = self.estimate_tokens();
        self.finalize_with_token_estimates(errored, prompt_tokens, completion_tokens)
    }

    /// 计数注入版 finalize（P1 性能）：调用方在 async 上下文已用
    /// spawn_blocking 预估算（token_estimate::count_*_blocking，与同步
    /// 路径逐字一致），此处不再做同步 BPE 编码——估算是纯 CPU，
    /// 每请求阻塞 tokio worker 数毫秒到数十毫秒。
    pub(crate) fn finalize_with_token_estimates(
        &self,
        errored: bool,
        prompt_tokens: u64,
        completion_tokens: u64,
    ) -> (u64, u64) {
        // 本地估算口径：没有上游 usage，也就没有缓存量可言 → cached = 0
        self.finalize_billable(errored, prompt_tokens, completion_tokens, 0)
    }

    /// 上游 usage 感知版 finalize（流式计费口径对齐非流式）。
    ///
    /// `usage` = 流里收到的**上游权威 usage**（`stream_options.include_usage`
    /// 终帧 / Anthropic `message_start`+`message_delta`）；缺失的侧逐项回退
    /// 调用方预估算的 `est_*`。token 与缓存量的归一化在
    /// [`stream_billing_tokens`] 单点完成。
    pub(crate) fn finalize_with_usage(
        &self,
        errored: bool,
        usage: Option<crate::bridge::UsageStats>,
        est_prompt_tokens: u64,
        est_completion_tokens: u64,
    ) -> (u64, u64) {
        let (prompt_tokens, completion_tokens, cached_tokens) =
            stream_billing_tokens(usage.as_ref(), est_prompt_tokens, est_completion_tokens);
        self.finalize_billable(errored, prompt_tokens, completion_tokens, cached_tokens)
    }

    fn finalize_billable(
        &self,
        errored: bool,
        prompt_tokens: u64,
        completion_tokens: u64,
        cached_tokens: u64,
    ) -> (u64, u64) {
        // 累计用量
        self.state
            .usage_tracker
            .accumulate(prompt_tokens, completion_tokens, 0, 0, 0, 0.0);

        // 扣费：P1 两段式——若存在预留记录则走 settle_usage，否则回退到旧路径
        let tool_calls = self.tool_calls.lock().clone();
        let tool_calls_opt = if tool_calls.is_empty() {
            None
        } else {
            Some(&tool_calls)
        };
        // 计价键：对外请求名（origin_model）优先，上游名兜底
        let requested_model = self.origin_model.as_deref().unwrap_or(&self.model);
        let cost = if let Some(reservation) = &self.reservation {
            settle_usage(
                &self.state,
                &self.api_key,
                requested_model,
                &self.model,
                &self.group,
                reservation,
                prompt_tokens,
                completion_tokens,
                cached_tokens,
                tool_calls_opt,
            )
        } else {
            charge_usage_with_tools(
                &self.state,
                &self.api_key,
                requested_model,
                &self.model,
                &self.group,
                prompt_tokens,
                completion_tokens,
                cached_tokens,
                tool_calls_opt,
            )
        };

        // 记录请求日志（B20：真实耗时）
        let mut log = crate::log::RequestLog::new();
        log.user_id = self.api_key.user_id.clone();
        log.key_id = Some(self.api_key.id.clone());
        log.channel_id = self.channel_id.clone();
        log.channel_name = self.channel_name.clone();
        // provider：渠道反查优先；无渠道（Hub 兜底成功）用最后一次尝试自报身份。
        log.provider = self
            .channel_id
            .as_deref()
            .and_then(|cid| crate::api::openai::resolve::provider_of_channel_id(&self.state, cid))
            .or_else(|| self.provider.clone());
        log.model = self.model.clone();
        log.origin_model = self.origin_model.clone();
        log.record_channel_cost(
            self.compute_channel_cost(prompt_tokens, completion_tokens),
            cost,
        );
        log.input_tokens = prompt_tokens;
        log.output_tokens = completion_tokens;
        log.cost = cost;
        log.latency_ms = self.request_start.elapsed().as_millis() as u64;
        // P2-6：流中途错误记录真实状态（429/503/502…）与错误消息，
        // 不再固定 500 + 空 error_msg；无错误快照（如断连兜底）维持 500。
        if errored {
            let stream_error = self.stream_error.lock().clone();
            match stream_error {
                Some(record) => {
                    log.status_code = record.status;
                    log.error_msg = Some(record.message.chars().take(500).collect());
                }
                None => log.status_code = 500,
            }
        } else {
            log.status_code = 200;
        }
        log.ip = self.client_ip.clone();
        log.request_id = Some(self.request_id.clone());
        // 破甲实际应用状态由请求入口传入（流式日志在本结构体统一落库，
        // 此前未携带该字段导致流式请求恒记 false）。
        log.record_purge_evaluation(self.purge_applied);
        log.upstream_request_id = self
            .upstream_request_id
            .lock()
            .ok()
            .and_then(|slot| slot.clone());
        crate::api::client_id::attach(&mut log, &self.client);
        log.candidate_channels = self.candidate_channels.clone();
        log.filtered_channels = self.filtered_channels.clone();
        log.selected_channel = self.channel_id.clone();
        // Phase1-B 路由回放：策略快照（开关关闭时 None，序列化跳过）
        log.route_config = self.route_config.clone();
        log.route_truncated = self.route_truncated;
        log.attempt_details = self.attempt_details.clone();
        log.attempt_details_truncated = self.attempt_details_truncated;
        log.account_skips = self.account_skips.clone();
        // 对话快照（**默认记录**，不依赖 log_body 开关）：管理员点开日志就能看到
        // 这轮对话说了什么，无需先去系统设置打开调试模式。
        {
            let mut conv = crate::log::LogConversation::from_chat_messages(&self.chat_req.messages);
            conv.push_assistant(&self.acc.lock());
            if !conv.is_empty() {
                log.conversation = Some(conv);
            }
        }
        // log_body 开关：快照 = 请求体 + 流式拼接文本（关闭时 None 零开销）
        if self.debug_request_body.is_some() {
            log.debug = crate::log::LogDebugSnapshot::new(
                self.debug_request_body.clone(),
                Some(self.acc.lock().clone()),
                None,
            );
        }
        self.state.log_store.record_request(log);

        (prompt_tokens, completion_tokens)
    }

    fn compute_channel_cost(&self, prompt_tokens: u64, completion_tokens: u64) -> Option<i64> {
        compute_channel_cost(
            &self.state,
            self.channel_id.as_deref(),
            &self.model,
            prompt_tokens,
            completion_tokens,
        )
    }
}
/// 流式计费 Drop 守卫（B05）。
///
/// 客户端断连时 SSE 流被 hyper 中途 drop，原实现的计费逻辑位于
/// `stream::once(final_event)` 后缀事件中，断连时后缀不执行 → 流式请求零计费。
/// 守卫随流存活（见 [`GuardedStream`]）：流被 drop 时守卫一并 drop，
/// 在 Drop 中原子抢占计费权——若后缀事件尚未计费则在此兜底执行。
pub(crate) struct StreamUsageGuard {
    billing: Arc<StreamBillingState>,
}
impl StreamUsageGuard {
    pub(crate) fn new(billing: Arc<StreamBillingState>) -> Self {
        Self { billing }
    }
}
/// 包装流并附加计费守卫（B05）。
///
/// 守卫作为字段随流存活：无论流被完整消费（正常结束，后缀事件已计费）
/// 还是被 hyper 中途 drop（客户端断连），守卫都会随之 drop 并触发兜底计费。
/// 守卫与后缀事件通过原子标志互斥，计费恰好执行一次。
///
/// 泛型 `G` 允许不同端点挂接各自的守卫类型（chat 的
/// StreamUsageGuard / responses 的 ResponsesStreamGuard）。
pub(crate) struct GuardedStream<S, G> {
    pub(crate) inner: std::pin::Pin<Box<S>>,
    pub(crate) _guard: G,
    /// 管理员「终止在途请求」的取消信号（None = 不参与取消）。
    ///
    /// 一旦取消，poll_next 直接返回 `Ready(None)` 结束下游 SSE 流 ——
    /// 上游连接随 `inner` 被 drop 而关闭（reqwest 的 body 流 drop 即断开），
    /// 客户端会看到 SSE 流提前结束，而不是一直挂着。
    ///
    /// 这里选「结束流」而不是「返回 error 帧」：对已开始输出的流，追加
    /// error 事件容易让客户端把它当业务错误重试；直接收尾更接近用户点
    /// 「停止生成」的语义。
    pub(crate) cancel: Option<crate::log::inflight::CancelSignal>,
    /// 在途请求守卫：随流存活，流结束时 Drop 自动从在途列表注销。
    /// 放在流里（而不是函数局部变量）是因为：函数返回响应时请求仍在跑，
    /// guard 若随函数 drop，管理员列表里就会立刻看不到这条请求。
    pub(crate) _inflight: Option<crate::log::inflight::InflightGuard>,
    /// API Key 用量在途占额租约：随流存活，流结束/断连时 Drop 释放。
    ///
    /// 非流式响应在 handler 内由局部变量/响应扩展持有即可；流式响应必须把它
    /// 移进流里，否则 handler 返回后租约立即 drop，高并发下「请求次数」上限
    /// 形同虚设。只用于 Drop 副作用，故以下划线开头（无读引用）。
    pub(crate) _usage_lease: Option<crate::key_usage::KeyUsageLease>,
}
/// Owns the monetary reservation across handler cancellation and SSE handoff.
pub(crate) struct ResponsesReservation {
    pub(crate) reservation: Reservation,
    pub(crate) state: AppState,
    pub(crate) api_key: Arc<crate::api::auth::ApiKey>,
}

impl Drop for ResponsesReservation {
    fn drop(&mut self) {
        release_reservation(&self.state, &self.api_key, &self.reservation);
    }
}

/// Responses 流式计费共享状态（透传方案中 StreamBillingState 的对应物）。
///
/// 与 chat 的差异：透传流不能往客户端 SSE 里塞自定义后缀事件，计费
/// 全部由 [`ResponsesStreamGuard`] 在流 drop 时执行——正常结束（流被
/// hyper 完整消费后 drop）与客户端断连（流被中途 drop）都经过 Drop，
/// 天然恰好一次，无需原子标志互斥。
pub(crate) struct ResponsesBillingState {
    pub(crate) state: AppState,
    pub(crate) api_key: Arc<crate::api::auth::ApiKey>,
    /// 本次尝试使用的上游模型名（渠道映射后的 target）——**渠道成本**按它计；
    /// **销售侧计价**以用户可见的别名（`origin_model`）优先、target 兜底。
    pub(crate) model: String,
    /// 用户原始请求模型名（admin 排查用，无映射时 None）
    pub(crate) origin_model: Option<String>,
    pub(crate) group: String,
    pub(crate) quota: ResponsesReservation,
    pub(crate) billable_output: std::sync::atomic::AtomicBool,
    /// 请求侧 input 文本快照（上游未上报 usage 时估算 prompt tokens 用）
    pub(crate) input_text: String,
    /// 上游 usage（input_tokens, output_tokens, **cached**）——旁路解析
    /// `response.completed` 等终止事件的 `.response.usage` 填充。
    ///
    /// 第三项是缓存命中量（OpenAI `cached_tokens` / Anthropic `cache_read`）：
    /// 曾经只有两元组、`finalize` 写死 `cached=0`，于是 Responses 面**流式**
    /// 请求按正价收缓存 token（多扣），而非流式走 `billing_tokens()` 带 cached，
    /// 同一条链路两套价。
    pub(crate) usage: Arc<parking_lot::Mutex<Option<(u64, u64, u64)>>>,
    /// 输出文本累积器（估算 completion tokens 兜底）
    pub(crate) acc: Arc<parking_lot::Mutex<String>>,
    /// 事后限流记账句柄
    pub(crate) rate_bundle: Option<crate::ratelimit::ReservationBundle>,
    pub(crate) request_start: std::time::Instant,
    pub(crate) client_ip: Option<String>,
    pub(crate) request_id: String,
    /// 上游请求 ID 的共享槽（与 BridgeContext 同一份；流式成功日志 D3 对账用）。
    pub(crate) upstream_request_id: Arc<std::sync::Mutex<Option<String>>>,
    /// 本次请求是否实际应用了破甲（与入口
    /// `purge_cfg.enabled && (purge_applied.changed || purge_applied.skill_hit)`
    /// 同口径）。流式请求的日志由本结构体 finalize 写；不携带该值会让
    /// 日志的 `purge_applied` 恒为 false（破甲实际已生效却显示未命中）。
    pub(crate) purge_applied: bool,
    pub(crate) channel_id: Option<String>,
    /// 渠道名（admin 排查用）
    pub(crate) channel_name: Option<String>,
    /// 客户端识别结果（handlers 入口 identify 后传入）
    pub(crate) client: crate::api::client_id::ClientIdentity,
    /// 日志快照：客户端请求体（log_body 开关开启时填充，None 时零开销）
    pub(crate) debug_request_body: Option<String>,
    /// 转换流出错（包括零信号空流）。
    pub(crate) errored: Arc<std::sync::atomic::AtomicBool>,
    /// 原生流在 HTTP 200 后观察到的协议或传输错误（不记录上游原文）。
    pub(crate) native_stream_error: parking_lot::Mutex<Option<&'static str>>,
}
impl ResponsesBillingState {
    fn stream_log_error(&self) -> Option<&'static str> {
        (*self.native_stream_error.lock()).or_else(|| {
            self.errored
                .load(std::sync::atomic::Ordering::SeqCst)
                .then_some("responses_converted_stream_error")
        })
    }

    fn stream_metric_outcome(&self) -> &'static str {
        if self.stream_log_error().is_some() {
            "error"
        } else {
            "ok"
        }
    }

    /// 上游 usage 缺失侧的本地估算（纯 CPU BPE）。
    ///
    /// 拆成独立方法，让 [`ResponsesStreamGuard`] 的 Drop 先把估算丢到阻塞
    /// 线程池执行（BPE 每 64KB 切片一次正则编码，大 prompt / 长输出在 tokio
    /// worker 上同步跑会堵住数毫秒到数十毫秒），再回运行时做计费/日志。
    fn has_billable_usage(&self) -> bool {
        self.billable_output
            .load(std::sync::atomic::Ordering::Acquire)
            || self.usage.lock().is_some()
    }

    fn compute_tokens(&self) -> (u64, u64, u64) {
        if !self.has_billable_usage() {
            return (0, 0, 0);
        }
        let (mut prompt_tokens, mut completion_tokens, cached_tokens) =
            self.usage.lock().unwrap_or((0, 0, 0));
        // 上游未上报 usage 的侧逐项估算
        if prompt_tokens == 0 {
            prompt_tokens = crate::token_estimate::count_text(&self.model, &self.input_text) as u64;
        }
        if completion_tokens == 0 {
            let output_text = self.acc.lock().clone();
            completion_tokens = crate::token_estimate::count_text(&self.model, &output_text) as u64;
        }
        (prompt_tokens, completion_tokens, cached_tokens)
    }

    /// 计费三件套：usage 累计 + charge_usage + 请求日志。
    ///
    /// 上游 usage（权威值）优先；缺失的侧逐项回退 token 估算
    /// （能估就估，拿不到就 0）。返回 (prompt_tokens, completion_tokens)
    /// 供限流记账。HTTP 状态与流中途错误分别落日志。
    fn finalize(&self) -> (u64, u64) {
        let (prompt_tokens, completion_tokens, cached_tokens) = self.compute_tokens();
        self.finalize_with_tokens(prompt_tokens, completion_tokens, cached_tokens)
    }

    /// 计数注入版 finalize：token 估算已在外层（阻塞线程池）算好，
    /// 此处只做同步计费/日志，不再跑 BPE。
    fn finalize_with_tokens(
        &self,
        prompt_tokens: u64,
        completion_tokens: u64,
        cached_tokens: u64,
    ) -> (u64, u64) {
        // 累计用量
        self.state
            .usage_tracker
            .accumulate(prompt_tokens, completion_tokens, 0, 0, 0, 0.0);

        // 扣费（try_charge + QuotaLow 通知 + key 扣减）
        let cost = if self.has_billable_usage() {
            settle_usage(
                &self.state,
                &self.api_key,
                self.origin_model.as_deref().unwrap_or(&self.model),
                &self.model,
                &self.group,
                &self.quota.reservation,
                prompt_tokens,
                completion_tokens,
                cached_tokens,
                None,
            )
        } else {
            release_reservation(&self.state, &self.api_key, &self.quota.reservation);
            0
        };

        // 记录请求日志（真实耗时）
        let mut log = crate::log::RequestLog::new();
        log.user_id = self.api_key.user_id.clone();
        log.key_id = Some(self.api_key.id.clone());
        log.channel_id = self.channel_id.clone();
        log.channel_name = self.channel_name.clone();
        log.provider = self
            .channel_id
            .as_deref()
            .and_then(|cid| crate::api::openai::resolve::provider_of_channel_id(&self.state, cid));
        log.model = self.model.clone();
        log.origin_model = self.origin_model.clone();
        log.record_channel_cost(
            compute_channel_cost(
                &self.state,
                self.channel_id.as_deref(),
                &self.model,
                prompt_tokens,
                completion_tokens,
            ),
            cost,
        );
        log.input_tokens = prompt_tokens;
        log.output_tokens = completion_tokens;
        log.cost = cost;
        log.latency_ms = self.request_start.elapsed().as_millis() as u64;
        log.status_code = 200;
        log.error_msg = self.stream_log_error().map(str::to_owned);
        log.ip = self.client_ip.clone();
        log.request_id = Some(self.request_id.clone());
        // 破甲实际应用状态由请求入口传入（流式日志在本结构体统一落库，
        // 此前未携带该字段导致流式请求恒记 false）。
        log.record_purge_evaluation(self.purge_applied);
        log.upstream_request_id = self
            .upstream_request_id
            .lock()
            .ok()
            .and_then(|slot| slot.clone());
        crate::api::client_id::attach(&mut log, &self.client);
        // log_body：快照 = 请求体 + 流式拼接文本（关闭时 None 零开销）
        if self.debug_request_body.is_some() {
            log.debug = crate::log::LogDebugSnapshot::new(
                self.debug_request_body.clone(),
                Some(self.acc.lock().clone()),
                None,
            );
        }
        self.state.log_store.record_request(log);

        (prompt_tokens, completion_tokens)
    }
}
/// Responses 流式计费 Drop 守卫（透传方案）。
///
/// 随透传字节流存活（见泛型化的 [`GuardedStream`]）：流被 drop 时
/// （正常结束或客户端断连）在 Drop 中执行计费。Drop 中不能 await：
/// 计费本身（usage 提取/token 估算/扣费/日志）全为同步操作，异步的
/// 事后限流记账交由后台任务补交（同 StreamUsageGuard）。
pub(crate) struct ResponsesStreamGuard {
    pub(crate) billing: Arc<ResponsesBillingState>,
}

/// 计费收尾的 Prometheus 指标（断连兜底路径上报；正常路径由后缀事件上报）。
///
/// chat / responses 两条流式兜底共用：模型 + 渠道 + 真实耗时 + token 计。
fn record_billing_completion_metrics(
    model: &str,
    channel_id: Option<&str>,
    started: std::time::Instant,
    prompt_tokens: u64,
    completion_tokens: u64,
    outcome: &str,
) {
    crate::metrics::global().record_request(
        model,
        channel_id.unwrap_or("unknown"),
        outcome,
        started.elapsed().as_millis() as u64,
    );
    crate::metrics::global().record_tokens(model, "prompt", prompt_tokens);
    crate::metrics::global().record_tokens(model, "completion", completion_tokens);
}

/// 事后限流记账（TPM）：Drop 中不能 await，交后台任务补交。
fn spawn_rate_bundle_commit(
    rate_bundle: Option<crate::ratelimit::ReservationBundle>,
    prompt_tokens: u64,
    completion_tokens: u64,
) {
    if let Some(bundle) = rate_bundle {
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            let _task = handle.spawn(async move {
                bundle
                    .commit_tokens(prompt_tokens + completion_tokens)
                    .await;
            });
        }
    }
}

/// 断连兜底收尾（在运行时任务内执行）：token 估算已由阻塞线程池完成，
/// 此处只做同步计费/日志/指标（`notify_spawn` 等依赖运行时上下文）。
fn finalize_stream_billing(
    billing: &Arc<StreamBillingState>,
    prompt_tokens: u64,
    completion_tokens: u64,
) {
    billing.finalize_with_token_estimates(false, prompt_tokens, completion_tokens);
    record_billing_completion_metrics(
        &billing.model,
        billing.channel_id.as_deref(),
        billing.request_start,
        prompt_tokens,
        completion_tokens,
        "ok",
    );
    spawn_rate_bundle_commit(
        billing.rate_bundle.clone(),
        prompt_tokens,
        completion_tokens,
    );
}

impl Drop for StreamUsageGuard {
    fn drop(&mut self) {
        // 原子抢占计费权：仅当后缀事件未执行计费时（swap 返回 false）才兜底
        if self
            .billing
            .charged
            .swap(true, std::sync::atomic::Ordering::SeqCst)
        {
            return; // 正常路径已计费，无需重复
        }
        let billing = Arc::clone(&self.billing);
        // P1 性能：Drop 不能 await，但 BPE 估算（纯 CPU，数毫秒到数十毫秒）
        // 若在 tokio worker 上同步执行会堵住该 worker。先把估算丢到阻塞
        // 线程池，再回到运行时执行计费/日志（notify_spawn 依赖运行时上下文）。
        match tokio::runtime::Handle::try_current() {
            Ok(handle) => {
                let ret = handle.clone();
                let _task = handle.spawn_blocking(move || {
                    let (prompt_tokens, completion_tokens) = billing.estimate_tokens();
                    let _task = ret.spawn(async move {
                        finalize_stream_billing(&billing, prompt_tokens, completion_tokens);
                    });
                });
            }
            Err(_) => {
                // 边缘：无运行时上下文 → 同步兜底（与旧实现逐字一致）
                let (prompt_tokens, completion_tokens) = billing.finalize(false);
                record_billing_completion_metrics(
                    &billing.model,
                    billing.channel_id.as_deref(),
                    billing.request_start,
                    prompt_tokens,
                    completion_tokens,
                    "ok",
                );
                spawn_rate_bundle_commit(
                    billing.rate_bundle.clone(),
                    prompt_tokens,
                    completion_tokens,
                );
            }
        }
    }
}

// G 仅需 Unpin：poll_next 通过 get_mut 访问 inner，要求整个结构体
// Unpin；两个守卫（StreamUsageGuard/ResponsesStreamGuard）只含 Arc，
// 天然满足。
impl<S: futures::Stream, G: std::marker::Unpin> futures::Stream for GuardedStream<S, G> {
    type Item = S::Item;

    fn poll_next(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Option<Self::Item>> {
        // GuardedStream 所有字段均为 Unpin（Pin<Box<S>> 与普通结构体），可安全 get_mut
        let this = self.get_mut();
        // B-10：先登记 waker 再复查取消位 —— 上游空闲（poll_next 已 Pending）时
        // 管理员 terminate 置位并唤醒本 waker，下一轮 poll 立即命中返回 None，
        // 无需等下一个 chunk。
        if this.cancel.as_ref().is_some_and(|c| c.register_waker(cx)) {
            return std::task::Poll::Ready(None);
        }
        this.inner.as_mut().poll_next(cx)
    }
}

/// Responses 透传流的断连/结束兜底收尾（在运行时任务内执行）。
///
/// token 估算已由阻塞线程池完成；此处做同步计费/日志/指标。
fn finalize_responses_billing(
    billing: &Arc<ResponsesBillingState>,
    prompt_tokens: u64,
    completion_tokens: u64,
    cached_tokens: u64,
) {
    billing.finalize_with_tokens(prompt_tokens, completion_tokens, cached_tokens);
    record_billing_completion_metrics(
        &billing.model,
        billing.channel_id.as_deref(),
        billing.request_start,
        prompt_tokens,
        completion_tokens,
        billing.stream_metric_outcome(),
    );
    spawn_rate_bundle_commit(
        billing.rate_bundle.clone(),
        prompt_tokens,
        completion_tokens,
    );
}

impl Drop for ResponsesStreamGuard {
    fn drop(&mut self) {
        let billing = Arc::clone(&self.billing);
        // P1 性能：透传流无后缀事件，Drop 即唯一计费点。BPE 估算（大 prompt /
        // 长输出可达数十毫秒纯 CPU）不在 tokio worker 上同步跑：先丢阻塞
        // 线程池估算，再回运行时做计费/日志（notify_spawn 依赖运行时上下文）。
        match tokio::runtime::Handle::try_current() {
            Ok(handle) => {
                let ret = handle.clone();
                let _task = handle.spawn_blocking(move || {
                    let (prompt_tokens, completion_tokens, cached_tokens) =
                        billing.compute_tokens();
                    let _task = ret.spawn(async move {
                        finalize_responses_billing(
                            &billing,
                            prompt_tokens,
                            completion_tokens,
                            cached_tokens,
                        );
                    });
                });
            }
            Err(_) => {
                // 边缘：无运行时上下文 → 同步兜底（与旧实现逐字一致）
                let (prompt_tokens, completion_tokens) = billing.finalize();
                record_billing_completion_metrics(
                    &billing.model,
                    billing.channel_id.as_deref(),
                    billing.request_start,
                    prompt_tokens,
                    completion_tokens,
                    billing.stream_metric_outcome(),
                );
                spawn_rate_bundle_commit(
                    billing.rate_bundle.clone(),
                    prompt_tokens,
                    completion_tokens,
                );
            }
        }
    }
}

// ── #47：AttemptStart 级守卫（首事件前客户端断开的漏记漏计费）────────

/// 覆盖「预留已建、上游请求已发出、首事件未到」窗口的记账守卫。
///
/// 客户端在此窗口断开 → handler future 在 await 点被 axum drop，正常
/// 计费/日志链（settle_usage / StreamUsageGuard）从未开始，无守卫可兜底
/// → 上游已真实执行而 AIGX 零账（#35 E1/E2 实测）。
///
/// 用法：failover 循环前构造（预留已建），每轮真实上游调用前更新
/// channel/model；正常路径在计费接管点显式 `handoff()`（流式=StreamUsageGuard
/// 构造处、非流式=settle_usage 处）；Drop 时若未接管 → 记一条
/// **status=499**（client closed before first event）+ 按估算结算：
/// prompt 用预留时的同一估算器重算、completion 未知记 0（预留差额由
/// settle_quota 自动解冻）。**不记渠道失败/冷却**——499 是客户端行为，
/// 归因到渠道会误伤健康度。
/// #47：499 日志写入的可测核心（单测覆盖；估算结算仍由 write_499 走
/// settle_usage，行为级验证归 E1/E2）。
/// `provider`：供应商标识（口径同 `RequestLog::provider`；`None` = 渠道已不在库里）。
/// `user_id`：绑定用户（P2-1：499 行已真实计费，用户索引/用户日聚合不能缺这一笔）。
/// `purge_applied`：本次请求是否实际应用了破甲（入口同口径事实位；499 收尾
/// 不能因为走了断线兜底就把它记成未命中）。
#[allow(clippy::too_many_arguments)]
pub(crate) fn write_attempt_499_log(
    log_store: &crate::log::LogStore,
    key_id: &str,
    user_id: Option<&str>,
    channel_id: &str,
    channel_name: Option<String>,
    provider: Option<String>,
    model: &str,
    estimated_prompt: u64,
    cost: i64,
    purge_applied: bool,
    ip: Option<String>,
    request_id: &str,
    client: &crate::api::client_id::ClientIdentity,
) {
    let mut log = crate::log::RequestLog::new();
    // P2-1：守卫里本就有 user_id（chat/anthropic 均已赋值），此前从未消费，
    // 导致 499 行在用户索引/用户筛选/用户日聚合里全部缺失。
    log.user_id = user_id.map(str::to_string);
    log.key_id = Some(key_id.to_string());
    log.channel_id = Some(channel_id.to_string());
    log.channel_name = channel_name;
    log.provider = provider;
    log.model = model.to_string();
    log.input_tokens = estimated_prompt;
    log.output_tokens = 0;
    log.cost = cost;
    log.record_purge_evaluation(purge_applied);
    log.latency_ms = 0;
    log.status_code = 499;
    log.error_msg = Some("client closed before first event".to_string());
    log.ip = ip;
    log.request_id = Some(request_id.to_string());
    crate::api::client_id::attach(&mut log, client);
    log_store.record_request(log);
}

pub(crate) struct AttemptStartGuard {
    pub state: AppState,
    pub api_key: Arc<crate::api::auth::ApiKey>,
    pub requested_model: String,
    pub group: String,
    /// 预留句柄（**owned clone**：Reservation::Clone 语义=克隆体与原件恰好
    /// 一方 commit；守卫只读 token 供结算、并发槽位由任一方 Drop 释放——
    /// 持引用会与流式成功路径的 move 冲突（E0505））。
    /// ⚠️「恰好一方 commit」是**调用纪律**而非类型保证——写 #47 相关代码
    /// 时勿把结算挂在错误的实例上（S2 裁决注明）。
    pub reservation: Reservation,
    /// 每轮真实上游调用前更新（Drop 时取最后尝试的渠道归因）
    pub channel_id: String,
    pub channel_name: String,
    pub model: String,
    /// prompt 估算输入（每轮请求体可能随模型映射变化）。
    ///
    /// `Arc` 持有：failover 每轮都要更新守卫指向「本轮尝试的请求」，
    /// 存整包会每轮多一次 O(n) 大 memcpy（messages/tools 可达数百 KB）。
    pub chat_req: Arc<ChatFormat>,
    pub request_id: String,
    /// 本次请求是否实际应用了破甲（入口
    /// `purge_cfg.enabled && (purge_applied.changed || purge_applied.skill_hit)`
    /// 同口径事实位）。499 兜底日志按它落库——断线前治理已作用于上游请求，
    /// 不能因为收尾走了断线分支就记成「未命中」。
    pub purge_applied: bool,
    pub ip: Option<String>,
    pub user_id: Option<String>,
    /// 客户端识别结果（handlers 入口 identify 后传入；499 日志写点消费）
    pub client: crate::api::client_id::ClientIdentity,
    pub handled: bool,
}

/// 499 兜底的结算 + 日志（在运行时任务内执行；token 估算已在别处完成）。
///
/// 与旧 `write_499` 逐字同口径：settle_usage 按估算 prompt 结算、
/// completion 记 0，再落一条 status=499 日志。独立成函数是为了让 Drop
/// 能把 BPE 估算移出 tokio worker（见 [`AttemptStartGuard::write_499`]）。
#[allow(clippy::too_many_arguments)]
fn write_499_settle_and_log(
    state: &AppState,
    api_key: &crate::api::auth::ApiKey,
    requested_model: &str,
    model: &str,
    group: &str,
    reservation: &Reservation,
    channel_id: &str,
    estimated_prompt: u64,
    purge_applied: bool,
    ip: Option<String>,
    request_id: &str,
    client: &crate::api::client_id::ClientIdentity,
) {
    let cost = settle_usage(
        state,
        api_key,
        requested_model,
        model,
        group,
        reservation,
        estimated_prompt,
        0,
        0,
        None,
    );
    write_attempt_499_log(
        &state.log_store,
        &api_key.id,
        api_key.user_id.as_deref(),
        channel_id,
        state.channel_store.get(channel_id).map(|c| c.name.clone()),
        crate::api::openai::resolve::provider_of_channel_id(state, channel_id),
        model,
        estimated_prompt,
        cost,
        purge_applied,
        ip,
        request_id,
        client,
    );
}

impl AttemptStartGuard {
    /// 计费接管点（流式=StreamUsageGuard 构造处；非流式=settle_usage 处）。
    pub fn handoff(&mut self) {
        self.handled = true;
    }

    /// Drop 兜底写账：status=499 + 按估算结算（prompt 估算、completion 0）。
    ///
    /// P1 性能：prompt 的 BPE 估算是纯 CPU（数毫秒到数十毫秒），Drop 不能
    /// await，所以先 `spawn_blocking` 完成估算，再回运行时执行同步结算/日志
    /// （`notify_spawn` 等依赖运行时上下文）。无运行时上下文（极边缘）时
    /// 退回同步执行，与旧实现逐字一致。
    fn write_499(&mut self) {
        // Drop 只有 `&mut self`，无法 move 字段出去：按需 Clone 一份 owned 快照。
        let state = self.state.clone();
        let api_key = self.api_key.clone();
        let requested_model = self.requested_model.clone();
        let group = self.group.clone();
        let reservation = self.reservation.clone();
        let channel_id = self.channel_id.clone();
        let request_id = self.request_id.clone();
        let ip = self.ip.clone();
        let client = self.client.clone();
        let model = self.model.clone();
        let chat_req = Arc::clone(&self.chat_req);
        let purge_applied = self.purge_applied;

        match tokio::runtime::Handle::try_current() {
            Ok(handle) => {
                let ret = handle.clone();
                let _task = handle.spawn_blocking(move || {
                    let estimated_prompt =
                        crate::token_estimate::count_chat_prompt(&model, &chat_req) as u64;
                    let _task = ret.spawn(async move {
                        write_499_settle_and_log(
                            &state,
                            &api_key,
                            &requested_model,
                            &model,
                            &group,
                            &reservation,
                            &channel_id,
                            estimated_prompt,
                            purge_applied,
                            ip,
                            &request_id,
                            &client,
                        );
                    });
                });
            }
            Err(_) => {
                // 边缘：无运行时上下文 → 同步兜底（旧行为）
                let estimated_prompt =
                    crate::token_estimate::count_chat_prompt(&model, &chat_req) as u64;
                write_499_settle_and_log(
                    &state,
                    &api_key,
                    &requested_model,
                    &model,
                    &group,
                    &reservation,
                    &channel_id,
                    estimated_prompt,
                    purge_applied,
                    ip,
                    &request_id,
                    &client,
                );
            }
        }
    }
}

impl Drop for AttemptStartGuard {
    fn drop(&mut self) {
        if !self.handled {
            self.write_499();
        }
    }
}

#[cfg(test)]
mod price_snapshot_tests {
    use super::*;
    use crate::pricing::ModelPrice;

    fn token_snapshot(
        input: f64,
        output: f64,
        cache: Option<f64>,
        model_ratio: f64,
        group_ratio: f64,
    ) -> PriceSnapshot {
        let mut p = ModelPrice::new("m", input, output);
        p.cache_price = cache;
        PriceSnapshot {
            count_flat: None,
            count_price: None,
            price: Some(p),
            model_ratio,
            group_ratio,
            quota_rate: 200.0,
            tool_prices: None,
        }
    }

    fn token_cost_1m(p: &PriceSnapshot) -> i64 {
        compute_cost_from_snapshot_pure(p, 1_000_000, 0, 0)
    }

    #[test]
    fn pack_rates_replace_the_group_before_rounding_and_never_combine_balances() {
        let make = |id: &str, total: i64| -> UserSubscription {
            serde_json::from_value(serde_json::json!({
                "id":id,"user_id":"buyer","plan_id":id,"amount_total":total,
                "start_time":1,"end_time":100,"created_at":1
            }))
            .unwrap()
        };
        let mut subs = [make("test-plus-usage", 339), make("test-pro-usage", 289)];
        let mut original = token_snapshot(2.0, 0.0, None, 1.0, 0.5);
        let compute = |p: &PriceSnapshot| compute_cost_from_snapshot_pure(p, 1_000_000, 0, 0);
        let first = |subs: &[UserSubscription], p: &PriceSnapshot| {
            pack_candidates(subs, p, compute)
                .next()
                .map(|(_, terms, n)| (terms.group_ratio, n))
        };
        assert_eq!(first(&subs, &original), Some((0.7225, 289)));
        subs[1].amount_total = 288;
        assert_eq!(first(&subs, &original), None);
        subs[0].amount_total = 340;
        original.group_ratio = 0.0;
        assert_eq!(first(&subs, &original), Some((0.85, 340)));
        subs[0].billing_mode = "count".into();
        assert_eq!(first(&subs, &original), None);
        subs[0].billing_mode.clear();
        original.count_flat = Some(2);
        assert_eq!(first(&subs, &original), None);
    }

    #[test]
    fn pack_selection_skips_insufficient_packs_and_count_mode_priority() {
        let make = |id: &str, plan_id: &str, total: i64, billing_mode: &str| -> UserSubscription {
            serde_json::from_value(serde_json::json!({
                "id": id, "user_id": "buyer", "plan_id": plan_id, "amount_total": total,
                "start_time": 1, "end_time": 100, "created_at": 1,
                "billing_mode": billing_mode
            }))
            .unwrap()
        };
        // 1M input tokens at 10 CNY/M = 2000 quota before any multiplier.
        let price = token_snapshot(10.0, 0.0, None, 1.0, 1.0);
        let subs = [
            make("pro-early", "test-pro-usage", 1444, ""),
            make("plus-next", "test-plus-usage", 1700, ""),
            make("legacy-count", "legacy-monthly", 1000, "count"),
        ];
        let chosen: Vec<_> = pack_candidates(&subs, &price, token_cost_1m)
            .map(|(sub, _, amount)| (sub.id.as_str(), amount))
            .collect();
        assert_eq!(chosen, vec![("plus-next", 1700)]);

        let two_small = [
            make("pro-small", "test-pro-usage", 1444, ""),
            make("plus-small", "test-plus-usage", 1699, ""),
        ];
        assert_eq!(
            pack_candidates(&two_small, &price, token_cost_1m).count(),
            0,
            "two packs whose combined balances cover the charge are never split"
        );

        let mut count_snapshot = price.clone();
        count_snapshot.count_flat = Some(2);
        assert_eq!(
            pack_candidates(&subs, &count_snapshot, token_cost_1m).count(),
            0
        );
        let mut priced_count = price.clone();
        priced_count.count_price = Some(0.1);
        assert_eq!(
            pack_candidates(&subs, &priced_count, token_cost_1m).count(),
            0
        );
        let fallback: Vec<_> = subs
            .iter()
            .filter(|sub| usage_pack::ratio(sub).is_none())
            .map(|sub| sub.id.as_str())
            .collect();
        assert_eq!(fallback, vec!["legacy-count"]);
    }

    #[test]
    fn pack_multiplier_applies_to_frozen_tool_surcharge() {
        let dir = tempfile::TempDir::new().unwrap();
        let storage = Arc::new(crate::storage::FileStore::new(dir.path().to_path_buf()));
        let pricing = crate::pricing::PricingStore::new(storage);
        pricing
            .set_tool_prices([("lookup".into(), 50.0)].into())
            .unwrap();
        let mut snapshot = token_snapshot(1.0, 1.0, None, 1.0, 1.0);
        snapshot.tool_prices = Some(pricing.tool_price_snapshot());
        let tools = [("lookup".into(), 10)].into();
        let make = |id: &str, total: i64| -> UserSubscription {
            serde_json::from_value(serde_json::json!({
                "id": id, "user_id": "buyer", "plan_id": id, "amount_total": total,
                "start_time": 1, "end_time": 100, "created_at": 1
            }))
            .unwrap()
        };
        let subs = [make("test-pro-usage", 72), make("test-plus-usage", 85)];
        let chosen: Vec<_> = pack_candidates(&subs, &snapshot, |terms| {
            compute_cost_from_snapshot(terms, "m", 0, 0, 0, Some(&tools))
        })
        .map(|(sub, terms, amount)| (sub.id.clone(), terms.group_ratio, amount))
        .collect();
        assert_eq!(
            chosen,
            vec![("test-plus-usage".to_string(), 0.85, 85)],
            "frozen tool table is repriced with the covering pack's multiplier"
        );
    }

    #[test]
    fn locked_pack_cache_hit_uses_frozen_terms_and_original_hold_only() {
        let pack_terms = token_snapshot(30.0, 60.0, Some(5.0), 1.0, 0.7225);
        let reservation = Reservation {
            finalized: Arc::new(AtomicBool::new(false)),
            user_token: 0,
            key_token: 0,
            reserved_sub: 100,
            sub_allocs: vec![SubscriptionAllocation {
                subscription_id: "pro-pack".into(),
                hold_id: "hold-1".into(),
                amount: 100,
            }],
            locked_pack: true,
            wallet_overflow_allowed: true,
            request_id: Some("req-locked-pack".into()),
            price_snapshot: pack_terms.clone(),
        };
        let cache_cost = reservation.finalize_cache_hit(1_000).unwrap();
        assert_eq!(cache_cost, 1);
        let mut live = pack_terms;
        live.group_ratio = 1.5;
        assert_eq!(
            Reservation::without_precharge(live, true).finalize_cache_hit(1_000),
            Some(2),
            "live group terms must not reprice a frozen pack cache hit"
        );
        let (takes, overflow) = settlement_allocation(
            reservation.locked_pack,
            reservation.sub_allocs.iter().map(|a| a.amount),
            cache_cost,
        );
        assert_eq!(takes, vec![1]);
        assert_eq!(overflow, 0);

        let (takes, overflow) = settlement_allocation(true, [100], 150);
        assert_eq!(
            takes,
            vec![150],
            "actual above the hold stays on the original pack"
        );
        assert_eq!(overflow, 0);
        assert_eq!(apply_wallet_policy(150, overflow, true), (0, 150));
        let (takes, overflow) = settlement_allocation(true, [100], 60);
        assert_eq!(takes, vec![60]);
        assert_eq!(overflow, 0);
        let (takes, overflow) = settlement_allocation(false, [100, 20], 150);
        assert_eq!(takes, vec![100, 20]);
        assert_eq!(overflow, 30);
    }

    #[test]
    fn concurrent_pack_holds_skip_an_exhausted_pack_to_the_next_whole_pack() {
        let dir = tempfile::TempDir::new().unwrap();
        let subscriptions = Arc::new(crate::plan::subscription::SubscriptionStore::new(Arc::new(
            crate::storage::FileStore::new(dir.path().to_path_buf()),
        )));
        let now = chrono::Utc::now().timestamp();
        let make = |id: &str, plan_id: &str, total: i64, end: i64| -> UserSubscription {
            serde_json::from_value(serde_json::json!({
                "id": id, "user_id": "buyer", "plan_id": plan_id, "amount_total": total,
                "start_time": now, "end_time": end, "created_at": now
            }))
            .unwrap()
        };
        subscriptions
            .create(make("pro-early", "test-pro-usage", 1445, now + 100))
            .unwrap();
        subscriptions
            .create(make("plus-later", "test-plus-usage", 1700, now + 200))
            .unwrap();
        let snapshot = Arc::new(token_snapshot(10.0, 0.0, None, 1.0, 1.0));

        // A stale active list still offers the earliest pack, but a competing
        // hold exhausts it before this reservation: skip to the next whole pack.
        let stale = subscriptions.find_active("buyer", now);
        let prehold = subscriptions
            .try_reserve_traced("pro-early", 1445, Some("other-request"))
            .unwrap()
            .unwrap();
        let (id, hold, amount, terms) = try_reserve_first_pack(
            subscriptions.as_ref(),
            &stale,
            snapshot.as_ref(),
            Some("stale-request"),
            token_cost_1m,
        )
        .unwrap()
        .unwrap();
        assert_eq!(
            (id.as_str(), amount, terms.group_ratio),
            ("plus-later", 1700, 0.85)
        );
        subscriptions.release("pro-early", &prehold);
        subscriptions.release("plus-later", &hold);
        assert_eq!(subscriptions.get("pro-early").unwrap().amount_used, 0);
        assert_eq!(subscriptions.get("plus-later").unwrap().amount_used, 0);

        // Two requests racing for the same earliest pack: one takes it whole,
        // the other skips to the next whole pack instead of splitting a pack.
        let barrier = Arc::new(std::sync::Barrier::new(2));
        let workers: Vec<_> = (0..2)
            .map(|index| {
                let subscriptions = subscriptions.clone();
                let barrier = barrier.clone();
                let snapshot = snapshot.clone();
                let thread_now = now;
                std::thread::spawn(move || {
                    let active = subscriptions.find_active("buyer", thread_now);
                    let request = if index == 0 { "req-a" } else { "req-b" };
                    barrier.wait();
                    let (id, _hold, amount, terms) = try_reserve_first_pack(
                        subscriptions.as_ref(),
                        &active,
                        snapshot.as_ref(),
                        Some(request),
                        token_cost_1m,
                    )
                    .unwrap()
                    .unwrap();
                    (id, amount, terms.group_ratio)
                })
            })
            .collect();
        let mut selected: Vec<_> = workers
            .into_iter()
            .map(|worker| worker.join().unwrap())
            .collect();
        selected.sort_by(|a, b| a.0.cmp(&b.0));
        assert_eq!(
            selected,
            vec![
                ("plus-later".to_string(), 1700, 0.85),
                ("pro-early".to_string(), 1445, 0.7225),
            ]
        );
        assert_eq!(subscriptions.get("pro-early").unwrap().amount_used, 1445);
        assert_eq!(subscriptions.get("plus-later").unwrap().amount_used, 1700);
    }

    #[test]
    fn catalog_quote_uses_rounded_uncached_account_quota_not_a_wallet_debit() {
        let mut snap = token_snapshot(1.0, 3.0, Some(0.0), 3.0, 0.5);
        let quote = |snap: &PriceSnapshot, free| {
            catalog_scenario_from_snapshot(snap, free, 1_000, 100).unwrap()
        };
        let by_token = quote(&snap, false);
        assert_eq!(
            (by_token.basis, by_token.billing_mode, by_token.quota),
            ("token", "token", 1)
        );
        assert_eq!(by_token.amount_cny, 0.005);
        assert_eq!(
            serde_json::to_value(&by_token).unwrap(),
            serde_json::json!({
                "amount_cny": 0.005, "quota": 1, "basis": "token",
                "billing_mode": "token", "currency": "CNY"
            })
        );
        let whole = catalog_scenario_from_snapshot(&snap, false, 1_000_000, 0).unwrap();
        assert_eq!(whole.quota, 300); // one CNY × model 3 × group 0.5 × 200

        snap.price.as_mut().unwrap().price_type = "count".into();
        assert_eq!(quote(&snap, false).basis, "per_call");
        assert_eq!(quote(&snap, false).quota, 300);
        snap.price = None;
        snap.count_price = Some(0.25);
        let by_call = quote(&snap, false);
        assert_eq!(
            (by_call.basis, by_call.billing_mode, by_call.quota),
            ("per_call", "count", 75)
        );
        snap.count_price = None;
        snap.count_flat = Some(17);
        assert_eq!(quote(&snap, false).basis, "fixed_quota");
        assert_eq!(quote(&snap, false).quota, 17);
        snap.count_flat = Some(0);
        assert_eq!(quote(&snap, true).basis, "free");
        assert_eq!(quote(&snap, true).amount_cny, 0.0);
        snap.count_flat = Some(i64::MAX);
        assert!(catalog_scenario_from_snapshot(&snap, false, 0, 0).is_none());
        let invalid = token_snapshot(f64::NAN, 1.0, None, 1.0, 1.0);
        assert!(catalog_scenario_from_snapshot(&invalid, false, 1000, 0).is_none());
    }

    #[test]
    fn no_wallet_fallback_caps_usage_to_reserved_subscription() {
        let (held, overflow) = plan_sub_settlement([30, 70], 150);
        assert_eq!(held, vec![30, 70]);
        assert_eq!(apply_wallet_policy(150, overflow, false), (0, 100));
        assert_eq!(apply_wallet_policy(150, overflow, true), (50, 150));

        let (_, overflow) = plan_sub_settlement([], 150);
        assert_eq!(apply_wallet_policy(150, overflow, false), (0, 0));
        assert_eq!(apply_wallet_policy(150, overflow, true), (150, 150));

        let (held, overflow) = plan_sub_settlement([30, 70], 20);
        assert_eq!(held, vec![20, 0]);
        assert_eq!(apply_wallet_policy(20, overflow, false), (0, 20));
    }

    #[test]
    fn subscription_overflow_only_counts_confirmed_collections() {
        use crate::plan::DirectChargeOutcome::{Confirmed, Rejected, Unconfirmed};

        for (outcome, confirmed, unpaid, unconfirmed) in [
            (Confirmed, 150, 0, 0),
            (Rejected, 100, 50, 0),
            (Unconfirmed, 100, 0, 50),
        ] {
            let mut evidence = SettlementEvidence::default();
            evidence.record(100, Some(100), 0);
            evidence.record_direct_wallet(50, outcome);
            assert_eq!(evidence.confirmed, confirmed);
            assert_eq!(evidence.unpaid, unpaid);
            assert_eq!(evidence.unconfirmed, unconfirmed);
        }
    }

    #[test]
    fn direct_subscription_never_passes_unconfirmed_quota_to_wallet() {
        use crate::plan::DirectChargeOutcome::{Confirmed, Rejected, Unconfirmed};
        let mut evidence = SettlementEvidence::default();
        let mut remaining = 150;
        evidence.apply_direct_subscription(&mut remaining, 100, Unconfirmed);
        assert_eq!(remaining, 50);
        evidence.apply_direct_subscription(&mut remaining, 50, Rejected);
        assert_eq!(remaining, 50);
        evidence.apply_direct_subscription(&mut remaining, 20, Confirmed);
        assert_eq!(
            remaining, 30,
            "only genuinely unallocated usage can overflow"
        );
        assert_eq!(evidence.confirmed, 20);
        assert_eq!(evidence.unconfirmed, 100);
    }

    #[test]
    fn settlement_distinguishes_failed_writes_capped_pool_and_wallet_debt() {
        let mut evidence = SettlementEvidence::default();
        evidence.record(40, None, 0);
        evidence.record(60, Some(45), 0);
        evidence.record(50, Some(50), 20);
        assert_eq!(evidence.confirmed, 75);
        assert_eq!(evidence.unpaid, 15);
        assert_eq!(evidence.unconfirmed, 40);
        assert_eq!(evidence.overdraft, 20);
    }

    #[test]
    fn image_quotes_only_use_explicit_fixed_terms() {
        let mut row = crate::pricing::ModelPrice::new("image-fixture", 0.5, 0.0);
        let mut snapshot = PriceSnapshot {
            count_flat: None,
            count_price: None,
            price: Some(row.clone()),
            model_ratio: 2.0,
            group_ratio: 0.5,
            quota_rate: 200.0,
            tool_prices: None,
        };
        assert_eq!(quote_fixed_image_terms(&row, &snapshot), None);
        row.price_type = "count".into();
        snapshot.price = Some(row.clone());
        assert_eq!(quote_fixed_image_terms(&row, &snapshot), Some(100));
        row.count_price = Some(0.7);
        snapshot.count_price = row.count_price;
        snapshot.price = None;
        assert_eq!(quote_fixed_image_terms(&row, &snapshot), Some(140));
        snapshot.count_price = None;
        snapshot.count_flat = Some(25);
        assert_eq!(quote_fixed_image_terms(&row, &snapshot), None);
        snapshot.count_flat = Some(0);
        assert_eq!(quote_fixed_image_terms(&row, &snapshot), None);
        row.price_type = "free".into();
        assert_eq!(quote_fixed_image_terms(&row, &snapshot), Some(0));
        row.price_type = "count".into();
        snapshot.count_flat = None;
        snapshot.count_price = row.count_price;
        snapshot.model_ratio = f64::INFINITY;
        assert_eq!(quote_fixed_image_terms(&row, &snapshot), None);
    }

    // 1. count billing 冻结固定扣额：不随 token/工具变化
    #[test]
    fn count_flat_freezes_flat_quota() {
        let snap = PriceSnapshot {
            count_flat: Some(42),
            count_price: None,
            price: None,
            model_ratio: 1.0,
            group_ratio: 1.0,
            quota_rate: crate::pricing::DEFAULT_QUOTA_PER_YUAN,
            tool_prices: None,
        };
        assert_eq!(compute_cost_from_snapshot_pure(&snap, 100, 200, 0), 42);
        assert_eq!(compute_cost_from_snapshot_pure(&snap, 999999, 0, 0), 42);
    }

    // 2. 冻结→settle 等价：快照成本 = 实时成本（价格未变时）
    #[test]
    fn snapshot_token_cost_matches_live_equivalent() {
        // 单价 CNY/百万：in 30 / out 60。1000 in ×30/1e6 + 500 out ×60/1e6
        // = 0.03 + 0.03 = 0.06 CNY × model_ratio(2) × group_ratio(1) = 0.12 → ×200 = 24 额度
        let snap = token_snapshot(30.0, 60.0, None, 2.0, 1.0);
        assert_eq!(compute_cost_from_snapshot_pure(&snap, 1000, 500, 0), 24);
    }

    // 3. 改价不变：快照冻结了单价，改价不影响结算（核心 P1-8 保证）
    #[test]
    fn price_change_does_not_affect_snapshot() {
        // 快照冻结 in 30 / out 60（CNY/百万），compute_cost_from_snapshot_pure 只用快照值
        // → 0.03 + 0.03 = 0.06 CNY → ×200 = 12 额度
        let snap = token_snapshot(30.0, 60.0, None, 1.0, 1.0);
        assert_eq!(compute_cost_from_snapshot_pure(&snap, 1000, 500, 0), 12);
    }

    #[test]
    fn unreserved_usage_keeps_frozen_token_and_fixed_tariffs() {
        let admitted = token_snapshot(30.0, 60.0, None, 1.0, 1.0);
        let mut edited = admitted.clone();
        let row = edited.price.as_mut().unwrap();
        row.price_type = "count".into();
        row.input_price = 0.5;

        // Embeddings/completions continue to use measured usage, audio/images
        // without billing units only use their configured fixed tariff.
        assert_eq!(
            compute_cost_from_snapshot_pure(&admitted, 1_000, 500, 0),
            12
        );
        assert_eq!(compute_cost_from_snapshot_pure(&edited, 1_000, 500, 0), 100);
        assert_eq!(compute_cost_from_snapshot_pure(&admitted, 0, 0, 0), 0);
        assert_eq!(compute_cost_from_snapshot_pure(&edited, 0, 0, 0), 100);
    }

    #[test]
    fn inflight_gateway_cache_settles_at_admission_price_only_once() {
        let dir = tempfile::TempDir::new().unwrap();
        let storage = Arc::new(crate::storage::FileStore::new(dir.path().to_path_buf()));
        let pricing = crate::pricing::PricingStore::new(storage);
        let mut row = ModelPrice::new("m", 30.0, 60.0);
        row.cache_price = Some(5.0);
        pricing.upsert_price(row.clone()).unwrap();
        let admitted = PriceSnapshot {
            price: pricing.get_price("m"),
            ..token_snapshot(0.0, 0.0, None, 2.0, 3.0)
        };
        let reservation = Reservation::without_precharge(admitted, true);

        // Simulate an admin editing the sales price while this request is in flight.
        row.cache_price = Some(15.0);
        pricing.upsert_price(row).unwrap();
        let next_snapshot = PriceSnapshot {
            price: pricing.get_price("m"),
            ..reservation.price_snapshot.clone()
        };
        let next = Reservation::without_precharge(next_snapshot, true);

        assert_eq!(reservation.finalize_cache_hit(1_000), Some(6));
        assert_eq!(reservation.clone().finalize_cache_hit(1_000), None);
        assert_eq!(next.finalize_cache_hit(1_000), Some(18));
    }

    #[test]
    fn gateway_cache_preserves_free_fixed_and_upstream_cache_distinction() {
        let token = token_snapshot(30.0, 60.0, None, 1.0, 1.0);
        assert_eq!(compute_cost_from_snapshot_pure(&token, 0, 0, 1_000), 6);
        let cache_cost =
            |snapshot| Reservation::without_precharge(snapshot, true).finalize_cache_hit(1_000);
        assert_eq!(cache_cost(token.clone()), Some(0));
        let mut model_count = token.clone();
        let price = model_count.price.as_mut().unwrap();
        price.price_type = "count".into();
        price.input_price = 0.05;
        assert_eq!(cache_cost(model_count), Some(10));
        let mut free = token.clone();
        let price = free.price.as_mut().unwrap();
        price.price_type = "free".into();
        price.cache_price = Some(5.0);
        assert_eq!(cache_cost(free), Some(0));
        assert_eq!(
            cache_cost(PriceSnapshot {
                count_price: Some(0.10),
                ..token.clone()
            }),
            Some(20)
        );
        assert_eq!(
            cache_cost(PriceSnapshot {
                count_flat: Some(42),
                ..token.clone()
            }),
            Some(42)
        );
        assert_eq!(
            cache_cost(PriceSnapshot {
                count_flat: Some(0),
                ..token
            }),
            Some(0)
        );
    }

    #[test]
    fn explicitly_free_sales_row_never_adds_a_tool_surcharge() {
        let dir = tempfile::TempDir::new().unwrap();
        let storage = Arc::new(crate::storage::FileStore::new(dir.path().to_path_buf()));
        let pricing = crate::pricing::PricingStore::new(storage);
        pricing
            .set_tool_prices([("lookup".into(), 50.0)].into())
            .unwrap();
        let mut quote = token_snapshot(1.0, 1.0, None, 1.0, 1.0);
        quote.tool_prices = Some(pricing.tool_price_snapshot());
        let tools = [("lookup".into(), 10)].into();
        assert_eq!(
            compute_cost_from_snapshot(&quote, "provider", 0, 0, 0, Some(&tools)),
            100
        );
        quote.price.as_mut().unwrap().price_type = "free".into();
        assert_eq!(
            compute_cost_from_snapshot(&quote, "provider", 1000, 1000, 0, Some(&tools)),
            0
        );
    }

    #[test]
    fn inflight_tool_surcharge_uses_the_admission_table() {
        let dir = tempfile::TempDir::new().unwrap();
        let storage = Arc::new(crate::storage::FileStore::new(dir.path().to_path_buf()));
        let pricing = crate::pricing::PricingStore::new(storage.clone());
        pricing
            .set_tool_prices(
                [
                    ("custom_lookup".into(), 20.0),
                    ("custom_lookup:gpt-*".into(), 30.0),
                    ("custom_lookup:gpt-4*".into(), 50.0),
                ]
                .into(),
            )
            .unwrap();
        let mut admitted = token_snapshot(1.0, 1.0, None, 1.0, 2.0);
        admitted.price.as_mut().unwrap().model_name = "gpt-4.2".into();
        admitted.tool_prices = Some(pricing.tool_price_snapshot());
        let reservation = Reservation::without_precharge(admitted, true);

        // Simulate a second node writing the catalog, followed by the
        // same persisted reload that the state-sync engine uses.
        crate::pricing::PricingStore::new(storage)
            .set_tool_prices(
                [
                    ("custom_lookup".into(), 100.0),
                    ("custom_lookup:gpt-4*".into(), 150.0),
                    ("new_tool".into(), 200.0),
                ]
                .into(),
            )
            .unwrap();
        pricing.load().unwrap();
        let mut next = token_snapshot(1.0, 1.0, None, 1.0, 2.0);
        next.price.as_mut().unwrap().model_name = "gpt-4.2".into();
        next.tool_prices = Some(pricing.tool_price_snapshot());
        let tools = [("custom_lookup".into(), 10), ("new_tool".into(), 10)].into();
        let charge = |snapshot: &PriceSnapshot| {
            compute_cost_from_snapshot(snapshot, "other-provider", 0, 0, 0, Some(&tools))
        };
        // Old longest-prefix rate (50); tool added after admission is not backdated.
        assert_eq!(charge(&reservation.price_snapshot), 200);
        // New request: longest-prefix rate (150) and newly priced tool (200).
        assert_eq!(charge(&next), 1_400);
        next.count_flat = Some(42);
        assert_eq!(charge(&next), 42);
    }

    #[test]
    fn reservation_clones_allow_only_one_terminal_path() {
        let reservation =
            Reservation::without_precharge(token_snapshot(1.0, 1.0, None, 1.0, 1.0), true);
        let mutually_exclusive = std::thread::scope(|scope| {
            let contenders: Vec<_> = (0..8)
                .map(|_| {
                    let cloned = reservation.clone();
                    scope.spawn(move || cloned.try_finalize())
                })
                .collect();
            contenders
                .into_iter()
                .filter_map(|w| w.join().unwrap().then_some(()))
                .count()
        });
        assert_eq!(mutually_exclusive, 1);
        assert!(!reservation.try_finalize());

        let next = Reservation::without_precharge(token_snapshot(1.0, 1.0, None, 1.0, 1.0), true);
        assert!(
            next.try_finalize(),
            "a different request keeps its own gate"
        );
    }

    #[test]
    fn zero_estimate_retains_explicit_free_or_priced_terms() {
        let mut free = token_snapshot(300.0, 900.0, None, 2.0, 3.0);
        free.price.as_mut().unwrap().price_type = "free".into();
        let free = Reservation::without_precharge(free, true);
        assert!(free.price_snapshot.has_price_terms());
        assert_eq!(
            compute_cost_from_snapshot_pure(&free.price_snapshot, 1000, 1000, 0),
            0
        );

        let fixed_free = PriceSnapshot {
            count_flat: Some(0),
            count_price: None,
            price: None,
            model_ratio: 1.0,
            group_ratio: 1.0,
            quota_rate: 200.0,
            tool_prices: None,
        };
        let fixed_free = Reservation::without_precharge(fixed_free, true);
        assert!(fixed_free.price_snapshot.has_price_terms());
        assert!(snapshot_is_count_mode(&fixed_free.price_snapshot));
        assert_eq!(
            compute_cost_from_snapshot_pure(&fixed_free.price_snapshot, 1000, 1000, 0),
            0
        );

        let priced =
            Reservation::without_precharge(token_snapshot(30.0, 60.0, None, 1.0, 1.0), true);
        assert!(priced.price_snapshot.has_price_terms());
        assert_eq!(
            compute_cost_from_snapshot_pure(&priced.price_snapshot, 0, 0, 0),
            0
        );
        assert_eq!(
            compute_cost_from_snapshot_pure(&priced.price_snapshot, 1000, 500, 0),
            12
        );
    }

    #[test]
    fn simultaneous_wallet_holds_allow_only_one_request_at_low_balance() {
        let dir = tempfile::TempDir::new().unwrap();
        let store = Arc::new(crate::storage::FileStore::new(dir.path().to_path_buf()));
        let users = crate::user::UserStore::new(store);
        let user = users
            .create(
                "responses-hold@example.test",
                "test",
                crate::user::Role::User,
                30,
            )
            .unwrap();
        let start = std::sync::Barrier::new(2);
        let hold = std::thread::scope(|scope| {
            let claim = || {
                start.wait();
                users.reserve_quota(&user.id, 30)
            };
            let first = scope.spawn(claim);
            let second = claim();
            match (first.join().unwrap(), second) {
                (Some(hold), None) | (None, Some(hold)) => hold,
                result => panic!("only one caller can reserve: {result:?}"),
            }
        });
        assert_eq!(users.get_by_id(&user.id).unwrap().remaining(), 0);
        users.release_quota(&user.id, hold);
        users.release_quota(&user.id, hold);
        assert_eq!(users.get_by_id(&user.id).unwrap().remaining(), 30);
    }

    #[test]
    fn denied_key_admission_releases_every_prior_hold_once() {
        let subs = vec![
            SubscriptionAllocation {
                subscription_id: "a".into(),
                hold_id: "hold-a".into(),
                amount: 30,
            },
            SubscriptionAllocation {
                subscription_id: "b".into(),
                hold_id: "hold-b".into(),
                amount: 20,
            },
        ];
        let mut wallet = Vec::new();
        let mut released = Vec::new();
        assert_eq!(
            reserve_key_or_rollback(
                7,
                &subs,
                || None,
                |t| wallet.push(t),
                |allocation| released.push(allocation.clone()),
            ),
            None
        );
        assert_eq!(wallet, [7]);
        assert_eq!(released, subs);

        // If subscriptions originally covered the estimate, there is no wallet
        // hold, but the key denial still has to return every subscription hold.
        released.clear();
        assert!(reserve_key_or_rollback(
            0,
            &subs,
            || None,
            |_| panic!("no wallet hold"),
            |allocation| released.push(allocation.clone()),
        )
        .is_none());
        assert_eq!(released, subs);

        assert_eq!(
            reserve_key_or_rollback(
                7,
                &subs,
                || Some(9),
                |_| panic!("admitted request keeps its wallet hold"),
                |_| panic!("admitted request keeps its subscription holds"),
            ),
            Some(9)
        );
    }

    #[test]
    fn key_limit_rejection_restores_real_wallet_and_subscription_pools() {
        let dir = tempfile::TempDir::new().unwrap();
        let store = Arc::new(crate::storage::FileStore::new(dir.path().to_path_buf()));
        let users = crate::user::UserStore::new(store.clone());
        let subs = crate::plan::subscription::SubscriptionStore::new(store.clone());
        let keys = crate::api::auth::ApiKeyStore::new(store.clone(), dir.path().to_path_buf());
        let user = users
            .create(
                "key-denial-fixture@example.test",
                "test",
                crate::user::Role::User,
                100,
            )
            .unwrap();
        let key = keys.generate("quota rejection fixture").unwrap();
        keys.update(&key.id, |k| k.quota_limit = Some(60)).unwrap();

        let now = chrono::Utc::now().timestamp();
        for id in ["first", "second"] {
            let sub = serde_json::from_value(serde_json::json!({
                "id": id, "user_id": user.id, "plan_id": "fixture",
                "amount_total": 100, "start_time": now, "end_time": now + 3600,
                "created_at": now
            }))
            .unwrap();
            subs.create(sub).unwrap();
        }

        // Preserve a previous charge and an unrelated request's wallet hold.
        assert!(subs.try_charge("first", 11));
        let _unrelated = users.reserve_quota(&user.id, 8).unwrap();
        let first = subs.try_reserve("first", 30).unwrap().unwrap();
        let second = subs.try_reserve("second", 20).unwrap().unwrap();
        let wallet = users.reserve_quota(&user.id, 20).unwrap();
        assert_eq!(users.get_by_id(&user.id).unwrap().remaining(), 72);

        let result = reserve_key_or_rollback(
            wallet,
            &[
                SubscriptionAllocation {
                    subscription_id: "first".into(),
                    hold_id: first,
                    amount: 30,
                },
                SubscriptionAllocation {
                    subscription_id: "second".into(),
                    hold_id: second,
                    amount: 20,
                },
            ],
            || keys.reserve_quota(&key.id, 70),
            |token| users.release_quota(&user.id, token),
            |allocation| subs.release(&allocation.subscription_id, &allocation.hold_id),
        );
        assert_eq!(result, None);
        assert_eq!(users.get_by_id(&user.id).unwrap().remaining(), 92);
        let denied_key = keys.validate(&key.key).unwrap();
        assert_eq!(denied_key.used_quota, 0);
        assert!(denied_key.reservations.is_empty());
        let loaded = crate::plan::subscription::SubscriptionStore::new(store);
        assert_eq!(loaded.get("first").unwrap().amount_used, 11);
        assert_eq!(loaded.get("second").unwrap().amount_used, 0);
    }

    // 4. 空快照回退：price=None + count_flat=None → 0
    #[test]
    fn empty_snapshot_returns_zero() {
        let snap = PriceSnapshot {
            count_flat: None,
            count_price: None,
            price: None,
            model_ratio: 1.0,
            group_ratio: 1.0,
            quota_rate: crate::pricing::DEFAULT_QUOTA_PER_YUAN,
            tool_prices: None,
        };
        assert_eq!(compute_cost_from_snapshot_pure(&snap, 1000, 500, 0), 0);
    }

    /// P2-10：Prometheus 成本换算跟随可配置的 quota_per_yuan，而不是写死
    /// 5000（旧实现隐含 1 元=200 额度）。反向对照：倍率合法时默认口径不变。
    #[test]
    fn assessed_sales_conversion_is_cny_at_the_supplied_rate() {
        // 默认 1 元 = 200 额度：1 额度 = 0.005 元 = 5000 微元（与旧值一致）
        assert_eq!(quota_to_micro_cny(1, 200.0), 5_000);
        assert_eq!(quota_to_micro_cny(200, 200.0), 1_000_000);
        // 倍率改成 100/400 后按比例变化（旧实现恒 5000/额度 → 2 倍失真）
        assert_eq!(quota_to_micro_cny(1, 100.0), 10_000);
        assert_eq!(quota_to_micro_cny(1, 400.0), 2_500);
        // 边界：非正/非有限倍率与负额度 → 0（不上报 NaN/负数）
        assert_eq!(quota_to_micro_cny(0, 200.0), 0);
        assert_eq!(quota_to_micro_cny(-5, 200.0), 0);
        assert_eq!(quota_to_micro_cny(10, 0.0), 0);
        assert_eq!(quota_to_micro_cny(10, f64::NAN), 0);
    }

    // 5. cache_price 未配 → 回退正价（不白送）
    #[test]
    fn cache_price_none_falls_back_to_input_price() {
        // fresh=0, cached=1000, cache_price=None → 1000 × 30/1e6 = 0.03 CNY → ×200 = 6 额度
        let snap = token_snapshot(30.0, 60.0, None, 1.0, 1.0);
        assert_eq!(compute_cost_from_snapshot_pure(&snap, 0, 0, 1000), 6);
    }

    // 6. cache_price 已配 → 按缓存价收
    #[test]
    fn cache_price_some_charges_cached_at_cache_rate() {
        // fresh=0, cached=1000, cache_price=1.0 → 1000 × 1.0/1e6 = 0.001 CNY → ×200 = 0.2 → 向上取整 1 额度
        let snap = token_snapshot(30.0, 60.0, Some(1.0), 1.0, 1.0);
        assert_eq!(compute_cost_from_snapshot_pure(&snap, 0, 0, 1000), 1);
    }

    // 7. cached 钳制：fresh+cached 并存时 cached ≤ prompt（防超收）
    #[test]
    fn cached_clamped_when_fresh_present() {
        // prompt=1000, cached=2000（超 prompt）→ cached 钳到 1000, fresh=0
        // cache_price=1.0 → 1000 × 1.0/1e6 = 0.001 CNY → ×200 = 0.2 → 1
        let snap = token_snapshot(30.0, 60.0, Some(1.0), 1.0, 1.0);
        assert_eq!(compute_cost_from_snapshot_pure(&snap, 1000, 0, 2000), 1);
        // prompt=0, cached=1000 → 不钳（命中计费形态）→ 同上 = 1
        assert_eq!(compute_cost_from_snapshot_pure(&snap, 0, 0, 1000), 1);
    }

    // 8. count 型 price_type：直接返回 input_price，不走 token 计算（单位 CNY/次）
    #[test]
    fn count_price_type_uses_input_price() {
        let mut p = ModelPrice::new("m", 0.04, 0.0);
        p.price_type = "count".to_string();
        let snap = PriceSnapshot {
            count_flat: None,
            count_price: None,
            price: Some(p),
            model_ratio: 1.0,
            group_ratio: 1.0,
            quota_rate: crate::pricing::DEFAULT_QUOTA_PER_YUAN,
            tool_prices: None,
        };
        // count 型：base = input_price = 0.04 CNY/次 → ×200 = 8 额度
        assert_eq!(compute_cost_from_snapshot_pure(&snap, 999, 0, 999), 8);
    }

    // 9. 双计价：count 套餐冻结模型 count_price 时，按次价 × 倍率 × 兑换率
    #[test]
    fn count_price_used_when_configured() {
        // count_price = 0.5 CNY/次，倍率全 1，1 元 = 200 额度 → 0.5×200 = 100
        let snap = PriceSnapshot {
            count_flat: None,
            count_price: Some(0.5),
            price: None,
            model_ratio: 1.0,
            group_ratio: 1.0,
            quota_rate: 200.0,
            tool_prices: None,
        };
        assert_eq!(compute_cost_from_snapshot_pure(&snap, 0, 0, 0), 100);
        assert_eq!(
            compute_cost_from_snapshot_pure(&snap, 99999, 88888, 1234),
            100,
            "count_price 分支不随 token 量变化"
        );
        // 倍率参与：0.5 × 2 × 0.5 × 200 = 100
        let snap = PriceSnapshot {
            count_flat: None,
            count_price: Some(0.5),
            price: None,
            model_ratio: 2.0,
            group_ratio: 0.5,
            quota_rate: 200.0,
            tool_prices: None,
        };
        assert_eq!(compute_cost_from_snapshot_pure(&snap, 0, 0, 0), 100);
    }

    // 10. 双计价：count_price 未配 → 回退固定额度（改造前行为）
    #[test]
    fn count_falls_back_to_flat_when_none() {
        let snap = PriceSnapshot {
            count_flat: Some(7),
            count_price: None,
            price: None,
            model_ratio: 1.0,
            group_ratio: 1.0,
            quota_rate: 200.0,
            tool_prices: None,
        };
        assert_eq!(compute_cost_from_snapshot_pure(&snap, 0, 0, 0), 7);
        assert_eq!(compute_cost_from_snapshot_pure(&snap, 5000, 5000, 0), 7);
    }

    // 11. 双计价：free 模型两种套餐下都恒 0
    #[test]
    fn free_model_zero_both_modes() {
        // count 套餐：capture 冻结 count_flat=Some(0)
        let snap = PriceSnapshot {
            count_flat: Some(0),
            count_price: None,
            price: None,
            model_ratio: 3.0,
            group_ratio: 2.0,
            quota_rate: 200.0,
            tool_prices: None,
        };
        assert_eq!(
            compute_cost_from_snapshot_pure(&snap, 1_000_000, 1_000_000, 0),
            0
        );
        // token 套餐：free 条目价格字段被忽略，恒 0（与 pricing 单测同口径）
        let mut p = ModelPrice::new("m", 500.0, 900.0);
        p.price_type = "free".to_string();
        let snap = PriceSnapshot {
            count_flat: None,
            count_price: None,
            price: Some(p),
            model_ratio: 3.0,
            group_ratio: 2.0,
            quota_rate: 200.0,
            tool_prices: None,
        };
        assert_eq!(
            compute_cost_from_snapshot_pure(&snap, 1_000_000, 1_000_000, 0),
            0
        );
    }
    // 12. 快照 count 口径判定：count_flat / count_price 任一有值 → count 模式
    #[test]
    fn snapshot_count_mode_predicate() {
        let mut snap = token_snapshot(30.0, 60.0, None, 1.0, 1.0);
        assert!(!snapshot_is_count_mode(&snap), "token 快照非 count 模式");
        snap.count_flat = Some(2);
        assert!(snapshot_is_count_mode(&snap), "count_flat → count 模式");
        let mut snap2 = token_snapshot(30.0, 60.0, None, 1.0, 1.0);
        snap2.count_price = Some(0.5);
        assert!(snapshot_is_count_mode(&snap2), "count_price → count 模式");
        // free 模型在 count 套餐下冻结为 count_flat=Some(0)，同样是 count 模式
        let mut snap3 = token_snapshot(30.0, 60.0, None, 1.0, 1.0);
        snap3.count_flat = Some(0);
        assert!(snapshot_is_count_mode(&snap3));
    }

    /// Drop→write_499 的日志级行为由此钉住；估算结算走 E1/E2 行为级验证。
    #[test]
    fn attempt_499_log_fields() {
        let dir = std::env::temp_dir().join(format!("aigx-499-log-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let log_store = crate::log::LogStore::new(std::sync::Arc::new(
            crate::storage::FileStore::new(dir.clone()),
        ));
        write_attempt_499_log(
            &log_store,
            "key-1",
            Some("user-1"),
            "ch-9",
            Some("测试渠道".to_string()),
            Some("anthropic".to_string()),
            "gpt-test",
            321,
            45,
            true,
            Some("9.9.9.9".to_string()),
            "req-499",
            &crate::api::client_id::ClientIdentity::default(),
        );
        let logs = log_store.requests.list_all();
        let hit = logs
            .iter()
            .find(|l| l.request_id.as_deref() == Some("req-499"))
            .expect("499 日志应存在");
        assert_eq!(hit.status_code, 499);
        // P2-1：499 行已真实计费，必须带 user_id（用户索引/筛选可见）
        assert_eq!(hit.user_id.as_deref(), Some("user-1"));
        assert_eq!(hit.input_tokens, 321);
        assert_eq!(hit.output_tokens, 0);
        assert_eq!(hit.cost, 45);
        assert_eq!(
            hit.error_msg.as_deref(),
            Some("client closed before first event")
        );
        assert_eq!(hit.ip.as_deref(), Some("9.9.9.9"));
        assert_eq!(hit.channel_id.as_deref(), Some("ch-9"));
        // 破甲事实位：499 收尾同样按入口实际治理结果落库（不得恒 false）
        assert!(hit.purge_applied, "499 日志必须携带真实 purge_applied");

        // 反向对照：未应用破甲的 499 行必须保持 false（字段不是恒 true）
        write_attempt_499_log(
            &log_store,
            "key-1",
            Some("user-1"),
            "ch-9",
            None,
            None,
            "gpt-test",
            0,
            0,
            false,
            None,
            "req-499b",
            &crate::api::client_id::ClientIdentity::default(),
        );
        let logs = log_store.requests.list_all();
        let miss = logs
            .iter()
            .find(|l| l.request_id.as_deref() == Some("req-499b"))
            .expect("499 反向对照日志应存在");
        assert!(!miss.purge_applied, "未应用破甲时必须保持 false");
        let _ = std::fs::remove_dir_all(&dir);
    }

    // ── 流式计费口径：上游 usage 优先 + 缓存折扣 ─────────────────────

    /// 回归「流式 cached 恒 0 → 缓存部分按正价收」。
    ///
    /// 价格（CNY/百万）：input 3、cache 0.3、output 15，
    /// 倍率全 1、1 元 = 200 额度（无汇率因子）。
    ///
    /// 同一请求（prompt 2000，其中 1600 命中上游缓存；completion 500）：
    /// - 非流式口径（cached=1600）：
    ///   (400×3 + 1600×0.3 + 500×15)/1e6 = 0.00918 CNY → ×200 = 1.836 → **2 额度**
    /// - 流式旧口径（cached=0）：(2000×3 + 500×15)/1e6 = 0.0135 → ×200 = 2.7 → **3 额度**
    ///
    /// 即每个这样的请求 **多扣 1 额度**（3 → 2）；缓存占比越高、prompt 越大，差额越大
    /// （prompt 200k / cached 160k / completion 50k 时 270 → 184 额度，多扣 86）。
    #[test]
    fn stream_usage_applies_upstream_cache_discount() {
        let snap = token_snapshot(3.0, 15.0, Some(0.3), 1.0, 1.0);
        let mut usage = crate::bridge::UsageStats::new(2_000, 500);
        usage.cached_prompt_tokens = 1_600;

        // 旧口径：cached 被写死为 0
        assert_eq!(compute_cost_from_snapshot_pure(&snap, 2_000, 500, 0), 3);
        // 新口径：流式也吃缓存折扣
        let (prompt, completion, cached) = stream_billing_tokens(Some(&usage), 2_000, 500);
        assert_eq!((prompt, completion, cached), (2_000, 500, 1_600));
        assert_eq!(
            compute_cost_from_snapshot_pure(&snap, prompt, completion, cached),
            2
        );
    }

    #[test]
    fn stream_estimation_skips_only_sides_with_authoritative_usage() {
        use crate::bridge::UsageStats;

        let supplied = [
            None,
            Some(UsageStats::default()),
            Some(UsageStats {
                prompt_tokens: 5,
                completion_tokens: 8,
                cached_prompt_tokens: 2,
                ..Default::default()
            }),
            Some(UsageStats {
                completion_tokens: 8,
                ..Default::default()
            }),
            Some(UsageStats {
                cache_creation_tokens: 5,
                ..Default::default()
            }),
        ];
        for usage in supplied {
            let usage = usage.as_ref();
            let (prompt, completion) = missing_stream_token_estimates(usage);
            let fallback = stream_billing_tokens(usage, 17, 31);
            let skipped = stream_billing_tokens(
                usage,
                if prompt { 17 } else { 0 },
                if completion { 31 } else { 0 },
            );
            assert_eq!(skipped, fallback, "same pricing inputs for {usage:?}");
        }
    }

    /// Anthropic 线路：`cache_read` / `cache_creation` 在 `input_tokens` **之外**，
    /// 本地估算（只编码 messages）看不见它们 → 少扣。
    ///
    /// 上游：input 2000 + cache_read 160000（162k prompt，其中 160k 命中缓存），
    /// completion 100。价格同上（CNY/百万：in 3 / out 15 / cache 0.3）。
    /// - 旧口径（本地估算 ≈ 2000 prompt、cached 恒 0）：
    ///   (2000×3 + 100×15)/1e6 = 0.0075 CNY → ×200 = 1.5 → **2 额度**
    /// - 新口径（fresh = 162000−160000 = 2000）：
    ///   (2000×3 + 160000×0.3 + 100×15)/1e6 = 0.0555 CNY → ×200 = 11.1
    ///   → **12 额度**
    ///
    /// 即这种请求此前 **少扣 10 额度**（2 → 12），大 prompt 高频命中缓存时按比例放大。
    #[test]
    fn stream_usage_counts_anthropic_cache_tokens() {
        let snap = token_snapshot(3.0, 15.0, Some(0.3), 1.0, 1.0);
        let mut usage = crate::bridge::UsageStats::new(2_000, 100);
        usage.cache_read_tokens = 160_000;
        // billing_tokens：prompt = 2000 + 160000（缓存读在 prompt 之外），缓存部分 160000
        let (prompt, completion, cached) = stream_billing_tokens(Some(&usage), 2_000, 100);
        assert_eq!((prompt, completion, cached), (162_000, 100, 160_000));
        // 旧口径（本地估算 2k prompt / 100 completion）= 2 额度
        assert_eq!(compute_cost_from_snapshot_pure(&snap, 2_000, 100, 0), 2);
        // 新口径 = 12 额度（少扣的 10 额度修回来了）
        assert_eq!(
            compute_cost_from_snapshot_pure(&snap, prompt, completion, cached),
            12
        );
    }

    /// 没有上游 usage（上游不吐 usage 帧 / 断连兜底）：口径不变，仍用本地估算且 cached=0。
    #[test]
    fn stream_tokens_fall_back_to_estimates_without_usage() {
        assert_eq!(stream_billing_tokens(None, 1234, 56), (1234, 56, 0));
    }

    /// 上游只报输出侧（例如只收到 Anthropic `message_delta`，只带 output_tokens）：
    /// prompt 回退估算、缓存量不可信记 0，不许拿两套口径拼账单。
    #[test]
    fn stream_tokens_ignore_cache_when_prompt_is_estimated() {
        let usage = crate::bridge::UsageStats::new(0, 700);
        let got = stream_billing_tokens(Some(&usage), 900, 700);
        assert_eq!(got.0, 900, "上游没给 prompt → 回退本地估算");
        assert_eq!(got.1, 700, "上游报了输出侧就用上游的");
        assert_eq!(got.2, 0, "prompt 不是上游给的 → 缓存量不得采信");

        // 反向对照：prompt 完全来自缓存（input 0 + cache_read 500）时，
        // 「上游 prompt」= 500 是权威值，不得被本地估算顶掉（否则整段缓存白送）
        let mut cache_only = crate::bridge::UsageStats::new(0, 40);
        cache_only.cache_read_tokens = 500;
        let got = stream_billing_tokens(Some(&cache_only), 900, 40);
        assert_eq!(got, (500, 40, 500), "缓存整段命中的 prompt 以上游为准");
    }

    /// 逐帧合并：Anthropic `message_start`（input+缓存）与 `message_delta`（output）
    /// 各带一半，谁后到都不能抹掉对方。
    #[test]
    fn stream_usage_merge_keeps_both_halves() {
        let mut start = crate::bridge::UsageStats::new(1_000, 0);
        start.cache_read_tokens = 800;
        start.cache_creation_tokens = 100;
        let delta = crate::bridge::UsageStats::new(0, 250);
        let merged = merge_stream_usage(Some(start), delta);
        assert_eq!(merged.prompt_tokens, 1_000);
        assert_eq!(merged.completion_tokens, 250);
        assert_eq!(merged.cache_read_tokens, 800);
        assert_eq!(merged.cache_creation_tokens, 100);
        assert_eq!(merged.total_tokens, 1_250);
        // 终帧带整份（OpenAI include_usage）：后到的非零值覆盖
        let full = crate::bridge::UsageStats::new(1_000, 300);
        let merged = merge_stream_usage(Some(merged), full);
        assert_eq!(merged.completion_tokens, 300);
        assert_eq!(merged.cache_read_tokens, 800, "终帧没提缓存 → 保留先到的");
    }

    // ── 结算分配：订阅预留不许漏结算、钱包溢出不许丢 ─────────────────

    /// 分配计划（纯函数）：`actual < 预留总额` 时，**后面那几笔订阅必须拿到
    /// 承接额 0**（= 全额归还预留），不能因为剩余消费归零就跳过。
    ///
    /// 触发：两个订阅各预留 100（估算 200），实际只花 60。
    /// 旧实现 `break` 之后 s2 的 100 永久留在 `amount_used` 里
    /// （订阅库无超时回收，`main.rs` 只扫用户库/key 库）→ 用户已付费的
    /// **100 额度**从此不可用。
    #[test]
    fn settlement_plan_releases_trailing_subscriptions() {
        let subs = [100, 100];
        let (takes, wallet) = plan_sub_settlement(subs, 60);
        assert_eq!(takes, vec![60, 0], "s2 必须结算 actual=0 以归还预留");
        assert_eq!(wallet, 0, "订阅池全额承接，钱包不动");
    }

    /// 分配计划：实际超过全部订阅预留 → 溢出部分归钱包（必须真的扣，
    /// 旧实现在 `user_token == 0` 时把它整段丢掉：少扣）。
    #[test]
    fn settlement_plan_charges_wallet_overflow() {
        let subs = [100, 100];
        let (takes, wallet) = plan_sub_settlement(subs, 250);
        assert_eq!(takes, vec![100, 100]);
        assert_eq!(wallet, 50, "溢出 50 额度必须落到钱包侧");
        // 单订阅承接全部估算额（user_token == 0 的形态）：溢出 50
        let (takes, wallet) = plan_sub_settlement([100], 150);
        assert_eq!(takes, vec![100]);
        assert_eq!(wallet, 50);
    }

    /// 无实际消费（缓存命中免费 / 失败释放）：所有预留都拿到 0，全额归还。
    #[test]
    fn settlement_plan_zero_cost_releases_everything() {
        let subs = [120, 80];
        assert_eq!(plan_sub_settlement(subs, 0), (vec![0, 0], 0));
        // 负值（不该出现）也钳成 0，不得反向计费
        assert_eq!(plan_sub_settlement(subs, -5), (vec![0, 0], 0));
    }

    /// B-10：`GuardedStream` 的 cancel 必须 waker 驱动 —— 内层流空闲（Pending）
    /// 时 cancel() 立即唤醒，下一轮 poll 返回 None，不必等下一个 chunk。
    #[test]
    fn guarded_stream_cancel_wakes_pending_poll() {
        use futures::Stream;
        use std::sync::atomic::{AtomicBool, Ordering as AOrd};
        use std::task::{Context, Poll, Wake, Waker};

        struct Flag(AtomicBool);
        impl Wake for Flag {
            fn wake(self: std::sync::Arc<Self>) {
                self.0.store(true, AOrd::SeqCst);
            }
        }

        // 永不产出、永不结束的内层流（模拟上游长时间无输出）。
        let inner = futures::stream::pending::<Result<bytes::Bytes, std::convert::Infallible>>();
        let sig = crate::log::inflight::CancelSignal::new();
        let mut guarded = GuardedStream {
            inner: Box::pin(inner),
            _guard: (),
            cancel: Some(sig.clone()),
            _inflight: None,
            _usage_lease: None,
        };

        let flag = std::sync::Arc::new(Flag(AtomicBool::new(false)));
        let waker = Waker::from(flag.clone());
        let mut cx = Context::from_waker(&waker);

        // 第一次 poll：内层 Pending，同时登记了 waker
        assert!(matches!(
            std::pin::Pin::new(&mut guarded).poll_next(&mut cx),
            Poll::Pending
        ));
        assert!(!flag.0.load(AOrd::SeqCst), "未取消前不应被唤醒");

        // 取消 → 立即唤醒登记的 waker（不依赖下一个数据块）
        sig.cancel();
        assert!(flag.0.load(AOrd::SeqCst), "cancel() 必须唤醒正在 poll 的流");

        // 下一轮 poll：立即收尾 None
        assert!(matches!(
            std::pin::Pin::new(&mut guarded).poll_next(&mut cx),
            Poll::Ready(None)
        ));
    }

    #[test]
    fn supplier_quote_distinguishes_free_missing_and_unverified_units() {
        let price: crate::pricing::ModelPrice =
            serde_json::from_value(serde_json::json!({ "model_name": "upstream" })).unwrap();
        assert_eq!(channel_cost_quote(&price), None);
        let mut token = price.clone();
        token.input_price = 2.0;
        token.output_price = 4.0;
        assert_eq!(channel_cost_quote(&token), None);
        token.cache_price = Some(0.2);
        assert_eq!(channel_cost_quote(&token), None);
        token.cache_price = None;
        token.count_price = Some(0.0);
        assert_eq!(channel_cost_quote(&token), None);
        let mut free = price.clone();
        free.price_type = "free".into();
        assert_eq!(channel_cost_quote(&free), Some(0));
        free.output_price = 4.0;
        assert_eq!(channel_cost_quote(&free), None);
        let mut count = price;
        count.price_type = "count".into();
        count.count_price = Some(0.0);
        assert_eq!(channel_cost_quote(&count), Some(0));
        count.count_price = Some(0.03);
        assert_eq!(channel_cost_quote(&count), None);
    }
}
