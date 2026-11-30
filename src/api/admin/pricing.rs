//! 模型定价管理 API（P0-W1 自 `admin.rs` 迁移）
//!
//! 提供模型定价的查询、删除功能，以及价格同步和汇率更新。

use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    response::Json,
};
use serde::Deserialize;
use serde_json::{json, Value};

use super::super::openai::AppState;
use super::common::{error_response, verify_admin, verify_user};

// 定价目录 / 倍率 / 汇率 / 元信息（公开定价聚合用）
use crate::model::metadata::{ModelMetadata, ModelMetadataRegistry, VISIBILITY_HIDDEN};
use crate::pricing::exchange_rate::{Currency, ExchangeRateService, SUPPORTED_CURRENCIES};
use crate::pricing::{ModelPrice, PricingStore};
use crate::token_estimate;

#[derive(Debug, Deserialize)]
pub struct PriceRequest {
    pub model_name: String,
    #[serde(default)]
    pub input_price: f64,
    #[serde(default)]
    pub output_price: f64,
    #[serde(default)]
    pub cache_price: Option<f64>,
    #[serde(default = "default_price_type")]
    pub price_type: String,
}

fn default_price_type() -> String {
    "token".to_string()
}

impl PriceRequest {
    pub(crate) fn to_model_price(&self) -> ModelPrice {
        let now = chrono::Utc::now().timestamp();
        ModelPrice {
            model_name: self.model_name.clone(),
            input_price: self.input_price,
            output_price: self.output_price,
            cache_price: self.cache_price,
            price_type: self.price_type.clone(),
            created_at: now,
            updated_at: now,
        }
    }
}

/// 列出所有模型定价
pub async fn handle_list_pricing(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    let prices: Vec<Value> = state
        .pricing_store
        .list_prices()
        .iter()
        .map(|p| {
            json!({
                "model_name": p.model_name,
                "input_price": p.input_price,
                "output_price": p.output_price,
                "cache_price": p.cache_price,
                "price_type": p.price_type,
                "created_at": p.created_at,
                "updated_at": p.updated_at,
            })
        })
        .collect();
    Ok(Json(json!({ "success": true, "data": prices })))
}

/// GET /api/pricing/public - 客户视角公开定价目录（登录可见）
///
/// 聚合定价目录 + 模型元信息（可见性过滤）+ 受支持币种汇率 + 分组倍率，
/// 供登录用户查看模型价格——走登录态鉴权（非 admin），客户无需再单独
/// 调管理员专属的汇率接口。
///
/// 可见性口径（对齐 A2A `visibility` 键）：仅 `hidden` 的模型被排除，
/// `shown` 与无判据（`None`）的模型保留。定价条目的 `model_name` 与
/// 元信息覆盖键按大小写不敏感对齐（与 [`PricingStore::get_price`] 同口径）。
pub async fn handle_public_pricing(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    // 登录可见（非 admin）：与 /api/pricing/estimate 同级别鉴权。
    let _user = verify_user(&state, &headers).await?;
    Ok(Json(build_public_pricing(
        &state.pricing_store,
        &state.model_metadata,
        &state.exchange_rate,
    )))
}

/// 聚合公开定价目录（纯逻辑，供 handler 与单测复用）。
///
/// 返回三部分：
/// - `models`：定价目录全量条目，按 `model_name` 排序（`list_prices` 已排序）；
///   仅保留可见模型（元信息覆盖 `visibility == hidden` 的排除），
///   并从对齐的覆盖项带出 `owned_by` / `capabilities` / `context_length`
///   （无覆盖或字段为空 → null）。
/// - `currencies`：受支持币种全集的 USD 汇率（USD=1.0，未配置=0），
///   复用 `handle_get_exchange_rates` 的取值口径（直接汇率优先、
///   反向汇率取倒数兜底）。
/// - `group_ratio`：分组倍率表（`RatioConfig::group_ratio`，原样下发）。
pub(crate) fn build_public_pricing(
    pricing: &PricingStore,
    metadata: &ModelMetadataRegistry,
    exchange: &ExchangeRateService,
) -> Value {
    let overrides = metadata.all_overrides();

    let models: Vec<Value> = pricing
        .list_prices()
        .iter()
        .filter_map(|p| {
            let meta = aligned_override(&overrides, &p.model_name);
            // 可见性：仅 hidden 排除；shown / 无判据（None）保留。
            if meta.and_then(|m| m.visibility.as_deref()) == Some(VISIBILITY_HIDDEN) {
                return None;
            }
            Some(json!({
                "model_name": p.model_name,
                "input_price": p.input_price,
                "output_price": p.output_price,
                "cache_price": p.cache_price,
                "price_type": p.price_type,
                "owned_by": meta
                    .filter(|m| !m.owned_by.is_empty())
                    .map(|m| m.owned_by.clone()),
                "capabilities": meta
                    .filter(|m| !m.capabilities.is_empty())
                    .map(|m| m.capabilities.clone()),
                "context_length": meta.and_then(|m| m.context_length),
            }))
        })
        .collect();

    let mut currencies = serde_json::Map::new();
    for cur in SUPPORTED_CURRENCIES {
        if cur == Currency::Usd {
            currencies.insert("USD".to_string(), json!(1.0));
            continue;
        }
        let rate = exchange
            .get_rate(Currency::Usd, cur)
            .or_else(|| {
                exchange
                    .get_rate(cur, Currency::Usd)
                    .filter(|r| *r > 0.0)
                    .map(|r| 1.0 / r)
            })
            .unwrap_or(0.0);
        currencies.insert(cur.code().to_string(), json!(rate));
    }

    json!({
        "success": true,
        "data": {
            "models": models,
            "currencies": currencies,
            "group_ratio": pricing.get_ratios().group_ratio,
        }
    })
}

/// 按定价条目名找元信息覆盖：精确键优先，未命中做一次大小写不敏感兜底。
///
/// 与 [`PricingStore::get_price`] 的查找口径一致——清单统一输出小写、
/// 覆盖键可能保留原始大小写，只做精确匹配会把同一个模型判成两套。
fn aligned_override<'a>(
    overrides: &'a std::collections::HashMap<String, ModelMetadata>,
    name: &str,
) -> Option<&'a ModelMetadata> {
    if let Some(m) = overrides.get(name) {
        return Some(m);
    }
    overrides
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(name))
        .map(|(_, m)| m)
}

/// 添加模型定价
pub async fn handle_add_pricing(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<PriceRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    let mp = body.to_model_price();
    match state.pricing_store.upsert_price(mp.clone()) {
        Ok(_) => Ok(Json(json!({
            "success": true,
            "data": json!({
                "model_name": mp.model_name,
                "input_price": mp.input_price,
                "output_price": mp.output_price,
                "cache_price": mp.cache_price,
                "price_type": mp.price_type,
                "created_at": mp.created_at,
                "updated_at": mp.updated_at,
            })
        }))),
        Err(e) => Err(error_response(
            &format!("Failed to add pricing: {e}"),
            StatusCode::BAD_REQUEST,
        )),
    }
}

/// 删除模型定价
pub async fn handle_delete_pricing(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(model_name): Path<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    match state.pricing_store.delete_price(&model_name) {
        Ok(_) => Ok(Json(json!({ "success": true, "data": null }))),
        Err(e) => Err(error_response(
            &format!("Failed to delete pricing: {e}"),
            StatusCode::BAD_REQUEST,
        )),
    }
}

// ── 成本预估器（P1）─────────────────────────────────────────────────

/// 成本预估请求（B2）。
///
/// 两种用法，后端兼容并存：
/// - **消息形态（推荐）**：只传 `model` + `messages`（OpenAI wire 形状），
///   网关侧用 `token_estimate::count_chat_prompt` 估算 prompt token——
///   口径与数据面预留计费完全一致，前端无需自带 tokenizer。
/// - **token 形态（旧客户端）**：传 `input_tokens` / `output_tokens` 直接计价。
#[derive(Debug, Deserialize)]
pub struct CostEstimateRequest {
    pub model: String,
    #[serde(default)]
    pub messages: Option<Vec<Value>>,
    #[serde(default)]
    pub input_tokens: Option<u64>,
    #[serde(default)]
    pub output_tokens: Option<u64>,
    #[serde(default = "default_group")]
    pub group: String,
}

fn default_group() -> String {
    "default".to_string()
}

/// 从请求体解析预估 token 对（纯逻辑，供 handler 与单测复用）。
///
/// 消息形态：`input` 为 `count_chat_prompt` 的精确估算，
/// `output` 默认 256（与数据面预留计费的保守 completion 估算一致）。
fn resolve_estimate_tokens(body: &CostEstimateRequest) -> Result<(u64, u64, &'static str), String> {
    if let Some(raw_messages) = &body.messages {
        let messages =
            super::super::openai::parse_messages(Some(&Value::Array(raw_messages.clone())))
                .unwrap_or_default();
        if messages.is_empty() {
            return Err("no valid messages in estimate request".to_string());
        }
        let chat = crate::bridge::ChatFormat {
            model: body.model.clone(),
            messages,
            tools: None,
            max_tokens: None,
            temperature: None,
            top_p: None,
            stream: false,
            top_k: None,
            stop: None,
            tool_choice: None,
            reasoning_effort: None,
            web_search_options: None,
            extra: None,
        };
        let prompt = token_estimate::count_chat_prompt(&body.model, &chat);
        Ok((
            u64::from(prompt),
            body.output_tokens.unwrap_or(256),
            "messages",
        ))
    } else {
        match (body.input_tokens, body.output_tokens) {
            (Some(input), Some(output)) => Ok((input, output, "explicit")),
            (Some(input), None) => Ok((input, 256, "explicit")),
            _ => Err("provide either messages or input_tokens/output_tokens".to_string()),
        }
    }
}

/// POST /api/pricing/estimate - 成本预估器（P1）
///
/// 根据模型、token 数量和用户分组预估请求成本。
/// 优先使用原始 `messages` 做网关侧 token 估算；否则回退到显式 token 数。
/// 用于 Playground/聊天输入实时显示预计消耗。
pub async fn handle_cost_estimate(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(mut body): Json<CostEstimateRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let user = super::common::verify_user(&state, &headers).await?;
    // 分组绑定：普通用户只能按**自己的分组**试算。否则用 group=vip 反复试算
    // 就能反推出各组倍率（/api/ratios 是 admin-only，这里等于开了后门）。
    if !user.is_admin() {
        body.group = user.group.clone();
    }

    // 与数据面一致：优先按原始消息估算 prompt token。
    let (input_tokens, output_tokens, token_source) = match resolve_estimate_tokens(&body) {
        Ok(v) => v,
        Err(e) => {
            return Err(error_response(&e, StatusCode::BAD_REQUEST));
        }
    };

    let price = match state.pricing_store.get_price(&body.model) {
        Some(p) => p,
        None => {
            return Err(error_response(
                &format!("Model '{}' not found in pricing catalog", body.model),
                StatusCode::NOT_FOUND,
            ));
        }
    };

    let cost = match state.pricing_store.calculate_cost(
        &body.model,
        input_tokens,
        output_tokens,
        &body.group,
    ) {
        Ok(c) => c,
        Err(e) => {
            return Err(error_response(
                &format!("Failed to calculate cost: {e}"),
                StatusCode::BAD_REQUEST,
            ));
        }
    };

    let cost_quoted = match state.pricing_store.calculate_cost_quoted(
        &body.model,
        input_tokens,
        output_tokens,
        &body.group,
    ) {
        Ok(c) => c,
        Err(e) => {
            return Err(error_response(
                &format!("Failed to calculate quoted cost: {e}"),
                StatusCode::BAD_REQUEST,
            ));
        }
    };

    Ok(Json(json!({
        "success": true,
        "data": {
            "model": body.model,
            "input_tokens": input_tokens,
            "output_tokens": output_tokens,
            "token_source": token_source,
            "group": body.group,
            "cost_usd": cost,
            "cost_quoted": cost_quoted,
            "pricing": {
                "input_price": price.input_price,
                "output_price": price.output_price,
                "cache_price": price.cache_price,
                "price_type": price.price_type,
            }
        }
    })))
}

// ── 缺失模型检测（P1「模型元信息同步」）──────────────────────────────

/// GET /api/pricing/missing-models - 检测未配定价的可用模型
///
/// 聚合所有启用渠道声明/发现的模型（含别名映射对外名），
/// 与定价目录对比，返回缺少定价条目的模型及其推断元信息。
/// 用于管理端「漏配价提醒」——B09 语义下未配价模型请求会被拒，
/// 此端点帮助管理员及时发现漏配。
pub async fn handle_missing_pricing_models(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;

    let mut seen = std::collections::HashSet::new();
    // (model, channel_owned_by) 有序去重
    let mut candidates: Vec<(String, Option<&'static str>)> = Vec::new();
    for ch in state.channel_store.list() {
        if !ch.is_enabled() {
            continue;
        }
        let owned_by = crate::model::metadata::owned_by_for_channel_type(ch.channel_type.as_str());
        for m in ch.effective_models() {
            if !m.is_empty() && seen.insert(m.clone()) {
                candidates.push((m.clone(), owned_by));
            }
        }
    }
    // 只列生效别名：关掉的别名调不通、不需要定价（与上面跳过禁用渠道同一口径）
    for name in state.model_mapper.active_mappings().keys() {
        if seen.insert(name.clone()) {
            candidates.push((name.clone(), None));
        }
    }

    let missing: Vec<Value> = candidates
        .into_iter()
        .filter(|(m, _)| state.pricing_store.get_price(m).is_none())
        .map(|(m, owned_by)| {
            let meta = state.model_metadata.get(&m, owned_by);
            json!({
                "model": m,
                "owned_by": meta.owned_by,
                "context_length": meta.context_length,
                "capabilities": meta.capabilities,
            })
        })
        .collect();

    Ok(Json(json!({
        "success": true,
        "data": {
            "count": missing.len(),
            "missing": missing,
        }
    })))
}

// ── 模型元信息覆盖管理（P1）──────────────────────────────────────────

#[derive(Debug, Deserialize)]
pub struct ModelMetaRequest {
    pub owned_by: String,
    #[serde(default)]
    pub context_length: Option<u32>,
    /// 最大输出 token（对齐 A2A `models-panel-state` 的 budget 右半：
    /// models.dev `limit.output`）。缺省不覆盖。
    #[serde(default)]
    pub max_output_tokens: Option<u32>,
    #[serde(default)]
    pub capabilities: Vec<String>,
    /// 思考等级候选（前端已发送、后端此前缺失 → 保存即丢；见
    /// `model::metadata::ModelMetadata::reasoning_levels` 的契约修复说明）。
    #[serde(default)]
    pub reasoning_levels: Vec<String>,
    /// 工具调用模式（A2A beta.2 对齐；管理员可显式设置）。
    #[serde(default)]
    pub tool_calling_mode: Option<String>,
    /// 可见性判据（对齐 A2A `providers/*/models.rs` 的 `visibility` 键）：只认
    /// `hidden` / `shown`，其余（含空串）落 `None` = 没有判据。见
    /// `model::metadata::normalize_visibility`（值域单点）。
    #[serde(default)]
    pub visibility: Option<String>,
}

/// GET /api/models/meta - 全部模型元信息覆盖项
pub async fn handle_model_meta_list(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    let overrides = state.model_metadata.all_overrides();
    Ok(Json(json!({ "success": true, "data": overrides })))
}

/// PUT /api/models/meta/:model - 设置某模型的元信息覆盖
pub async fn handle_model_meta_set(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(model): Path<String>,
    Json(body): Json<ModelMetaRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    let meta = crate::model::metadata::ModelMetadata {
        owned_by: body.owned_by,
        context_length: body.context_length,
        max_output_tokens: body.max_output_tokens,
        capabilities: body.capabilities,
        reasoning_levels: body.reasoning_levels,
        reasoning_default_level: None,
        reasoning_fixed_level: None,
        reasoning_source: None,
        tool_calling_mode: body.tool_calling_mode,
        visibility: crate::model::metadata::normalize_visibility(body.visibility.as_deref()),
    };
    match state
        .model_metadata
        .set_override(model.clone(), meta.clone())
    {
        Ok(()) => Ok(Json(json!({ "success": true, "data": meta }))),
        Err(e) => Err(error_response(
            &format!("Failed to save model metadata: {e}"),
            StatusCode::INTERNAL_SERVER_ERROR,
        )),
    }
}

/// DELETE /api/models/meta/:model - 删除某模型的元信息覆盖
pub async fn handle_model_meta_delete(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(model): Path<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    match state.model_metadata.remove_override(&model) {
        Ok(()) => Ok(Json(json!({ "success": true, "data": null }))),
        Err(e) => Err(error_response(
            &format!("Failed to delete model metadata: {e}"),
            StatusCode::INTERNAL_SERVER_ERROR,
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pricing::RatioConfig;
    use crate::storage::FileStore;
    use std::sync::Arc;
    use tempfile::TempDir;

    fn req_with_messages(msgs: Value) -> CostEstimateRequest {
        CostEstimateRequest {
            model: "gpt-4".to_string(),
            messages: Some(msgs.as_array().unwrap().clone()),
            input_tokens: None,
            output_tokens: None,
            group: "default".to_string(),
        }
    }

    #[test]
    fn messages_form_estimates_prompt() {
        let req = req_with_messages(json!([
            {"role": "user", "content": "Hello"}
        ]));
        let (input, output, source) = resolve_estimate_tokens(&req).unwrap();
        // 3 (per-message) + 1 ("user") + 1 ("Hello") + 3 (reply priming) = 8
        assert_eq!(input, 8);
        assert_eq!(output, 256);
        assert_eq!(source, "messages");
    }

    #[test]
    fn messages_form_honors_explicit_output() {
        let mut req = req_with_messages(json!([
            {"role": "user", "content": "Hello"}
        ]));
        req.output_tokens = Some(64);
        let (input, output, _) = resolve_estimate_tokens(&req).unwrap();
        assert_eq!(input, 8);
        assert_eq!(output, 64);
    }

    #[test]
    fn messages_form_rejects_invalid_roles() {
        let req = req_with_messages(json!([
            {"role": "nonsense", "content": "x"}
        ]));
        assert!(resolve_estimate_tokens(&req).is_err());
    }

    #[test]
    fn explicit_tokens_pass_through() {
        let req = CostEstimateRequest {
            model: "gpt-4".to_string(),
            messages: None,
            input_tokens: Some(100),
            output_tokens: Some(50),
            group: "default".to_string(),
        };
        let (input, output, source) = resolve_estimate_tokens(&req).unwrap();
        assert_eq!((input, output, source), (100, 50, "explicit"));
    }

    #[test]
    fn explicit_input_only_defaults_output() {
        let req = CostEstimateRequest {
            model: "gpt-4".to_string(),
            messages: None,
            input_tokens: Some(100),
            output_tokens: None,
            group: "default".to_string(),
        };
        let (input, output, _) = resolve_estimate_tokens(&req).unwrap();
        assert_eq!(input, 100);
        assert_eq!(output, 256);
    }

    #[test]
    fn empty_request_rejected() {
        let req = CostEstimateRequest {
            model: "gpt-4".to_string(),
            messages: None,
            input_tokens: None,
            output_tokens: None,
            group: "default".to_string(),
        };
        assert!(resolve_estimate_tokens(&req).is_err());
    }

    // ── 公开定价目录 GET /api/pricing/public ─────────────────────────

    fn public_pricing_store() -> PricingStore {
        PricingStore::new(Arc::new(FileStore::new(
            TempDir::new().unwrap().path().to_path_buf(),
        )))
    }

    fn public_metadata_registry() -> ModelMetadataRegistry {
        ModelMetadataRegistry::new(Arc::new(FileStore::new(
            TempDir::new().unwrap().path().to_path_buf(),
        )))
    }

    fn public_meta(
        owned_by: &str,
        context_length: Option<u32>,
        capabilities: &[&str],
        visibility: Option<&str>,
    ) -> ModelMetadata {
        ModelMetadata {
            owned_by: owned_by.to_string(),
            context_length,
            max_output_tokens: None,
            capabilities: capabilities.iter().map(|c| c.to_string()).collect(),
            reasoning_levels: Vec::new(),
            reasoning_default_level: None,
            reasoning_fixed_level: None,
            reasoning_source: None,
            tool_calling_mode: None,
            visibility: visibility.map(|v| v.to_string()),
        }
    }

    #[test]
    fn public_pricing_filters_hidden_models() {
        let pricing = public_pricing_store();
        let metadata = public_metadata_registry();
        let exchange = ExchangeRateService::new();

        for m in ["pub-visible", "pub-hidden", "pub-case-hidden", "pub-shown"] {
            pricing
                .upsert_price(ModelPrice::new(m, 0.001, 0.002))
                .unwrap();
        }
        // 精确键 hidden → 排除
        metadata
            .set_override(
                "pub-hidden".to_string(),
                public_meta("acme", None, &[], Some("hidden")),
            )
            .unwrap();
        // 覆盖键与定价条目大小写不同 → 按大小写不敏感对齐后同样排除
        metadata
            .set_override(
                "PUB-Case-Hidden".to_string(),
                public_meta("acme", None, &[], Some("hidden")),
            )
            .unwrap();
        // shown → 保留
        metadata
            .set_override(
                "pub-shown".to_string(),
                public_meta("acme", Some(8192), &["chat"], Some("shown")),
            )
            .unwrap();

        let payload = build_public_pricing(&pricing, &metadata, &exchange);
        let models = payload["data"]["models"].as_array().unwrap();
        let names: Vec<&str> = models
            .iter()
            .map(|m| m["model_name"].as_str().unwrap())
            .collect();
        assert!(
            names.contains(&"pub-visible"),
            "无判据模型默认可见: {names:?}"
        );
        assert!(
            names.contains(&"pub-shown"),
            "shown 模型必须保留: {names:?}"
        );
        assert!(
            !names.contains(&"pub-hidden"),
            "hidden 模型必须排除: {names:?}"
        );
        assert!(
            !names.contains(&"pub-case-hidden"),
            "大小写对齐后 hidden 模型必须排除: {names:?}"
        );
    }

    #[test]
    fn public_pricing_structure_and_sorting() {
        let pricing = public_pricing_store();
        let metadata = public_metadata_registry();
        let exchange = ExchangeRateService::new();

        pricing
            .upsert_price(ModelPrice::new("z-model", 0.5, 0.6))
            .unwrap();
        pricing
            .upsert_price(ModelPrice::new("a-model", 0.1, 0.2))
            .unwrap();
        metadata
            .set_override(
                "a-model".to_string(),
                public_meta("openai", Some(128_000), &["chat"], Some("shown")),
            )
            .unwrap();

        let payload = build_public_pricing(&pricing, &metadata, &exchange);
        assert_eq!(payload["success"], json!(true));

        let models = payload["data"]["models"].as_array().unwrap();
        // 按 model_name 排序（list_prices 已排序，聚合保序）
        let names: Vec<String> = models
            .iter()
            .map(|m| m["model_name"].as_str().unwrap().to_string())
            .collect();
        let mut sorted = names.clone();
        sorted.sort();
        assert_eq!(names, sorted, "models 必须按 model_name 升序");

        let a = models
            .iter()
            .find(|m| m["model_name"] == json!("a-model"))
            .unwrap();
        assert_eq!(a["input_price"], json!(0.1));
        assert_eq!(a["output_price"], json!(0.2));
        assert_eq!(a["cache_price"], Value::Null);
        assert_eq!(a["price_type"], json!("token"));
        // 覆盖项字段原样带出
        assert_eq!(a["owned_by"], json!("openai"));
        assert_eq!(a["capabilities"], json!(["chat"]));
        assert_eq!(a["context_length"], json!(128_000));

        let z = models
            .iter()
            .find(|m| m["model_name"] == json!("z-model"))
            .unwrap();
        // 无覆盖 → 元信息字段为 null
        assert_eq!(z["owned_by"], Value::Null);
        assert_eq!(z["capabilities"], Value::Null);
        assert_eq!(z["context_length"], Value::Null);

        // 顶层结构：currencies / group_ratio 齐备
        assert!(payload["data"]["currencies"].is_object());
        assert!(payload["data"]["group_ratio"].is_object());
    }

    #[test]
    fn public_pricing_currencies_usd_base() {
        let pricing = public_pricing_store();
        let metadata = public_metadata_registry();
        let exchange = ExchangeRateService::new();
        exchange.set_rate(Currency::Usd, Currency::Cny, 7.2);

        let payload = build_public_pricing(&pricing, &metadata, &exchange);
        let currencies = payload["data"]["currencies"].as_object().unwrap();
        assert_eq!(currencies.get("USD"), Some(&json!(1.0)));
        assert_eq!(currencies.get("CNY"), Some(&json!(7.2)));
        // 未配置的币种给 0
        assert_eq!(currencies.get("EUR"), Some(&json!(0.0)));
        // 受支持币种全集都在
        for cur in SUPPORTED_CURRENCIES {
            assert!(
                currencies.contains_key(cur.code()),
                "currencies 缺少币种 {}",
                cur.code()
            );
        }
    }

    #[test]
    fn public_pricing_currencies_reverse_rate_fallback() {
        let exchange = ExchangeRateService::new();
        // 只存反向汇率：1 CNY = 0.14 USD ⇒ 1 USD = 1/0.14 CNY
        exchange.set_rate(Currency::Cny, Currency::Usd, 0.14);
        let payload = build_public_pricing(
            &public_pricing_store(),
            &public_metadata_registry(),
            &exchange,
        );
        let currencies = payload["data"]["currencies"].as_object().unwrap();
        let cny = currencies["CNY"].as_f64().unwrap();
        assert!(
            (cny - 1.0 / 0.14).abs() < 1e-9,
            "反向汇率应取倒数，实得 {cny}"
        );
    }

    #[test]
    fn public_pricing_group_ratio() {
        let pricing = public_pricing_store();
        let metadata = public_metadata_registry();
        let exchange = ExchangeRateService::new();
        let mut ratios = RatioConfig::default();
        ratios.group_ratio.insert("vip".to_string(), 0.5);
        ratios.group_ratio.insert("default".to_string(), 1.0);
        pricing.update_ratios(ratios).unwrap();

        let payload = build_public_pricing(&pricing, &metadata, &exchange);
        let group_ratio = payload["data"]["group_ratio"].as_object().unwrap();
        assert_eq!(group_ratio.get("vip"), Some(&json!(0.5)));
        assert_eq!(group_ratio.get("default"), Some(&json!(1.0)));
    }
}
