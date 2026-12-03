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
use super::common::{
    deserialize_tri_state, error_response, merge_tri_state, verify_admin, verify_user,
};

// 定价目录 / 倍率 / 汇率 / 元信息（公开定价聚合用）
use crate::model::metadata::ModelMetadataRegistry;
use crate::pricing::exchange_rate::{Currency, ExchangeRateService, SUPPORTED_CURRENCIES};
use crate::pricing::{ModelPrice, PricingStore};
use crate::token_estimate;
use crate::user_group::allow_list_allows;

#[derive(Debug, Deserialize)]
pub struct PriceRequest {
    pub model_name: String,
    /// 输入价：**CNY / 百万 token**（`price_type=count` 时为 CNY/次）。
    #[serde(default)]
    pub input_price: f64,
    /// 输出价：**CNY / 百万 token**。
    #[serde(default)]
    pub output_price: f64,
    /// 缓存价：**CNY / 百万 token**（可选）。
    #[serde(default)]
    pub cache_price: Option<f64>,
    /// 按次价：**CNY / 次**（可选；count 套餐客户计费用）。None = 未配置。
    #[serde(default)]
    pub count_price: Option<f64>,
    #[serde(default = "default_price_type")]
    pub price_type: String,
    /// 官方输入价：**CNY / 百万 token**（可选，仅展示，不参与扣费）。
    ///
    /// 三态：键缺失 = 保留旧值；显式 `null` = 清空；有值 = 覆盖。
    #[serde(default, deserialize_with = "deserialize_tri_state")]
    pub official_input_price: Option<Option<f64>>,
    /// 官方输出价：**CNY / 百万 token**（可选，仅展示）。三态同上。
    #[serde(default, deserialize_with = "deserialize_tri_state")]
    pub official_output_price: Option<Option<f64>>,
    /// 官方缓存价：**CNY / 百万 token**（可选，仅展示）。三态同上。
    #[serde(default, deserialize_with = "deserialize_tri_state")]
    pub official_cache_price: Option<Option<f64>>,
    /// 上下架：`None` = 不动（保留旧条目现值，新建默认 true）；`Some(false)` = 下架。
    #[serde(default)]
    pub listed: Option<bool>,
}

fn default_price_type() -> String {
    "token".to_string()
}

/// 单价上限（CNY / 百万 token 或 CNY/次）：挡住误填天文数字导致的计费溢出。
const MAX_MODEL_PRICE: f64 = 1_000_000_000.0;

impl PriceRequest {
    pub(crate) fn to_model_price(&self) -> ModelPrice {
        let now = chrono::Utc::now().timestamp();
        ModelPrice {
            model_name: self.model_name.clone(),
            input_price: self.input_price,
            output_price: self.output_price,
            cache_price: self.cache_price,
            count_price: self.count_price,
            price_type: self.price_type.clone(),
            // 官方价三态：`flatten()` 把「缺键 / 显式 null」都先落成 None，
            // 缺键的「保留旧值」由 handler 用旧条目补回（见 handle_add_pricing）。
            official_input_price: self.official_input_price.flatten(),
            official_output_price: self.official_output_price.flatten(),
            official_cache_price: self.official_cache_price.flatten(),
            // None = 不动：调用方（handle_add_pricing）会用旧条目值覆盖；新建默认 true。
            listed: self.listed.unwrap_or(true),
            created_at: now,
            updated_at: now,
        }
    }

    /// 写入口校验（与 `model_manage` 的定价写接口同款）。
    ///
    /// 此前只校验 `count_price >= 0`：`input_price` / `output_price` 为负或
    /// NaN/∞ 会静默落盘（NaN 参与计费后产生脏账），模型名为空则写出一条
    /// 永远命不中的定价。返回 `Err(message)` 由调用方转 400。
    pub(crate) fn validate(&self) -> Result<(), String> {
        if self.model_name.trim().is_empty() {
            return Err("模型名不能为空".to_string());
        }
        for (label, value) in [("输入价", self.input_price), ("输出价", self.output_price)] {
            if !value.is_finite() {
                return Err(format!("{label}必须是有限数值"));
            }
            if value < 0.0 {
                return Err(format!("{label}不能为负数"));
            }
            if value > MAX_MODEL_PRICE {
                return Err(format!("{label}超出上限（{MAX_MODEL_PRICE}）"));
            }
        }
        if let Some(cache) = self.cache_price {
            if !cache.is_finite() || cache < 0.0 {
                return Err("缓存价必须是非负数".to_string());
            }
            if cache > MAX_MODEL_PRICE {
                return Err(format!("缓存价超出上限（{MAX_MODEL_PRICE}）"));
            }
        }
        if let Some(count) = self.count_price {
            if !count.is_finite() || count < 0.0 {
                return Err("按次价不能为负数".to_string());
            }
            if count > MAX_MODEL_PRICE {
                return Err(format!("按次价超出上限（{MAX_MODEL_PRICE}）"));
            }
        }
        // 官方价：仅展示字段，校验口径与其它单价一致（非负 / 有限 / 有上限）。
        // 三态：键缺失（外层 None）与显式 null（`Some(None)`）不参与数值校验。
        for (label, value) in [
            ("官方输入价", self.official_input_price.flatten()),
            ("官方输出价", self.official_output_price.flatten()),
            ("官方缓存价", self.official_cache_price.flatten()),
        ] {
            if let Some(v) = value {
                if !v.is_finite() || v < 0.0 {
                    return Err(format!("{label}必须是非负有限数值"));
                }
                if v > MAX_MODEL_PRICE {
                    return Err(format!("{label}超出上限（{MAX_MODEL_PRICE}）"));
                }
            }
        }
        Ok(())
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
                "count_price": p.count_price,
                "price_type": p.price_type,
                "official_input_price": p.official_input_price,
                "official_output_price": p.official_output_price,
                "official_cache_price": p.official_cache_price,
                "listed": p.listed,
                "created_at": p.created_at,
                "updated_at": p.updated_at,
            })
        })
        .collect();
    Ok(Json(json!({ "success": true, "data": prices })))
}

/// GET /api/pricing/public - 客户视角公开定价目录（登录可见）
///
/// 口径（客户视角「模型价格」页，与数据面保持一致）：
/// - **数据源 = 聚合可用模型**：`collect_available_models` 遍历「启用渠道 + 启用账号」
///   聚合出对外**映射名**（含懒发现 / 全局别名 / 自定义模型，已去重、小写口径），
///   绝不暴露上游供应商名；
/// - **普通用户**：只列「有定价条目 且 `listed != false`」的模型。无定价（新供应商
///   自动同名映射，待配价）与显式下架（`listed=false`）一律不可见 —— 数据面会以
///   `model_not_priced` 拒绝，清单里留着就是「能看不能调」；
/// - **管理员**：列「全部聚合模型」，每行带 `priced`（是否有定价）与 `listed` 标记，
///   以便在价格页区分「正常上架 / 已下架 / 未定价」并就地配价 / 上下架。无定价行
///   价格字段为 `null`（`input_price` 等）。
/// - 元信息覆盖 `visibility == hidden` 的仍排除（`shown` / 无判据保留）；
/// - 分组白名单（`allowed_models`）在纯函数构建器内收窄，大小写不敏感，与
///   数据面 `allows_model` 同判据。
///
/// 走登录态鉴权（非 admin），客户无需再单独调管理员专属的汇率接口。
pub async fn handle_public_pricing(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    // 登录可见（非 admin）：与 /api/pricing/estimate 同级别鉴权。
    let user = verify_user(&state, &headers).await?;
    // 当前用户的计费类型：任一活跃订阅为 count 套餐即 count，否则 token。
    let user_billing_mode = user_billing_mode_of(&state, &user.id);
    // 聚合（启用渠道/账号的映射对外名）。
    let available = super::super::openai::collect_available_models(&state).await;
    // 分组白名单（None / 空 = 不限）。过滤下沉到纯函数构建器：分组外不可见
    // 可以在单测里直接构造，不必起完整 AppState。
    let group_allow: Option<Vec<String>> = state
        .user_group_store
        .get(&user.group)
        .and_then(|g| g.allowed_models);
    Ok(Json(build_public_pricing(
        &state.pricing_store,
        &state.model_metadata,
        &state.exchange_rate,
        available,
        user_billing_mode,
        &user.group,
        group_allow.as_deref(),
        // 管理员：含未定价 / 下架行（带 priced/listed 标记）；普通用户：仅上架有价。
        user.is_admin(),
    )))
}

/// 当前用户的计费类型（`"token"` / `"count"`）：任一活跃订阅按次计费即 count。
fn user_billing_mode_of(state: &AppState, user_id: &str) -> &'static str {
    let now = chrono::Utc::now().timestamp();
    if state
        .subscription_store
        .find_active(user_id, now)
        .iter()
        .any(|s| s.is_count_billing())
    {
        "count"
    } else {
        "token"
    }
}

/// 聚合公开定价目录（纯逻辑，供 handler 与单测复用）。
///
/// 输入 `models` 是
/// [`collect_available_models`](crate::api::openai::collect_available_models)
/// 聚合出的 `(映射对外名, 渠道归属)` 列表（已去重、小写口径）。本函数负责纯组装：
/// - 对每个模型按大小写不敏感口径查定价条目（[`PricingStore::get_price`]）；
/// - 三态过滤（`priced` + `listed` 组合表达）：
///   - 有定价 & `listed=true` → 正常上架；
///   - 有定价 & `listed=false` → 显式下架；
///   - 无定价 → 未上架 / 待配价。
///     普通用户（`include_unlisted=false`）只看「有定价且上架」
///     （[`PricingStore::is_available`]）；管理员看全集（每行带 `priced` /
///     `listed` 标记，无定价行价格字段为 `null`）。
/// - `group_allow`（组白名单，`None` / 空 = 不限）与 `visibility == hidden`
///   在这里一并剔除 —— 客户可见判据的三步（`is_available` / `is_hidden` /
///   `allow_list_allows`）都在本纯函数内，handler 只负责取数据，便于单测钉住
///   「分组外不可见」「hidden 不可见」。
/// - `capabilities` / `context_length` 从 [`ModelMetadataRegistry::get`] 带出；
/// - **不再输出 `owned_by`**（不向上游供应商名暴露）；
/// - 文件名去重（同名多来源只保留一条）后按 `model_name` 升序输出（排序稳定）。
///
/// 返回三部分：
/// - `models`：`{ model_name, priced, listed, input_price, output_price, cache_price,
///   count_price, effective_count_price, official_input_price, official_output_price,
///   official_cache_price, price_type, capabilities, context_length }`。**价格单位 =
///   CNY / 百万 token**（重标定后），与数据面计费同口径；`count` 型为 CNY/次；
///   `effective_count_price` = count 套餐视角实付按次价（有 `count_price` → 该值；
///   无 → `null`，前端显示「按固定额度」）；`official_*` = 官方基准价（仅展示）；
///   `priced=false` 的行价格字段全为 `null`；
/// - `currencies`：受支持币种相对 **USD** 的汇率（USD=1.0，其余为 1 USD = 多少该货币；
///   直接汇率优先、反向汇率取倒数兜底；CNY 未配置时兜底为进程级展示汇率 7.3）。
///   价格本身是 CNY：前端换算 USD 视图 = `price / currencies.CNY`，CNY 视图 = `price`；
/// - `user_group` / `user_group_ratio`：**当前用户**所在分组名与其倍率（实付价 =
///   表价 × 本组倍率）。**不再下发整张 `group_ratio` 表**：`/api/ratios` 是 admin-only，
///   向任意登录用户下发全表等于泄露各组倍率（lead 定口径 A）。
#[allow(clippy::too_many_arguments)] // 纯组装函数：数据源 + 三个判据参数平铺，比再包结构体直白
pub(crate) fn build_public_pricing(
    pricing: &PricingStore,
    metadata: &ModelMetadataRegistry,
    exchange: &ExchangeRateService,
    mut models: Vec<(String, Option<&'static str>)>,
    user_billing_mode: &str,
    user_group: &str,
    group_allow: Option<&[String]>,
    include_unlisted: bool,
) -> Value {
    // 稳定排序：collect 的产出顺序依渠道遍历而定，不稳定；公开清单按名升序。
    models.sort_by(|a, b| a.0.cmp(&b.0));

    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();

    let model_items: Vec<Value> = models
        .iter()
        .filter_map(|(name, channel_owned_by)| {
            // 同名多来源去重（大小写不敏感，与 collect 的去重口径一致）。
            if !seen.insert(name.to_ascii_lowercase()) {
                return None;
            }
            // 可见性：仅 hidden 排除；shown / 无判据（None）保留。判据与
            // `/v1/models`、`/api/models/available`、非管理员 manage 同一实现
            // （大小写不敏感对齐，见 ModelMetadataRegistry::is_hidden）。
            if metadata.is_hidden(name) {
                return None;
            }
            // 分组白名单（None / 空 = 不限，大小写不敏感）：受限分组看不到
            // 自己调不通的模型（数据面 403 `model_not_allowed`）。
            if !allow_list_allows(group_allow, name) {
                return None;
            }
            // 定价条目（大小写不敏感，与 get_price 同口径）。
            //
            // 三态语义（用 priced + listed 组合表达）：
            // - 有定价 & listed=true  → 正常上架；
            // - 有定价 & listed=false → 显式下架（仅管理员可见）；
            // - 无定价               → 未上架 / 待配价（仅管理员可见，价格字段为 null）。
            //
            // 普通用户（include_unlisted=false）：无定价或下架的都不展示 ——
            // 数据面会拒绝这类调用，清单里留着就是「能看不能调」。判定走
            // [`PricingStore::is_available`]（有价且 listed），与客户清单同判据。
            let price = pricing.get_price(name);
            if !include_unlisted && !pricing.is_available(name) {
                return None;
            }
            let meta = metadata.get(name, *channel_owned_by);
            // 无定价行（管理员视角）价格字段输出 null，其余字段（capabilities /
            // context_length）照常带出，便于前端渲染「未定价」行。
            Some(match price {
                Some(p) => json!({
                    "model_name": name,
                    "priced": true,
                    "listed": p.listed,
                    "input_price": p.input_price,
                    "output_price": p.output_price,
                    "cache_price": p.cache_price,
                    "count_price": p.count_price,
                    // count 套餐视角实付按次价：有则原值、无则 null（前端显示「按固定额度」）。
                    "effective_count_price": p.count_price,
                    // 官方价：仅展示用（CNY/百万 token），缺失为 null（前端不显示折扣）。
                    "official_input_price": p.official_input_price,
                    "official_output_price": p.official_output_price,
                    "official_cache_price": p.official_cache_price,
                    "price_type": p.price_type,
                    "capabilities": if meta.capabilities.is_empty() {
                        Value::Null
                    } else {
                        json!(meta.capabilities)
                    },
                    "context_length": meta.context_length,
                }),
                None => json!({
                    "model_name": name,
                    "priced": false,
                    "listed": false,
                    "input_price": Value::Null,
                    "output_price": Value::Null,
                    "cache_price": Value::Null,
                    "count_price": Value::Null,
                    "effective_count_price": Value::Null,
                    "official_input_price": Value::Null,
                    "official_output_price": Value::Null,
                    "official_cache_price": Value::Null,
                    "price_type": Value::Null,
                    "capabilities": if meta.capabilities.is_empty() {
                        Value::Null
                    } else {
                        json!(meta.capabilities)
                    },
                    "context_length": meta.context_length,
                }),
            })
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
            .unwrap_or_else(|| {
                // CNY 未配置 → 兜底为进程级展示汇率 7.3（价格是 CNY，前端据此折算 USD 视图）。
                if cur == Currency::Cny {
                    crate::pricing::exchange_rate::usd_to_cny_rate()
                } else {
                    0.0
                }
            });
        currencies.insert(cur.code().to_string(), json!(rate));
    }

    // 当前用户组倍率：取不到组 → 1.0（未知组按原价，与 `RatioConfig::group_ratio` 一致）。
    let user_group_ratio = pricing.get_ratios().group_ratio(user_group);
    json!({
        "success": true,
        "data": {
            "models": model_items,
            "currencies": currencies,
            "user_group": user_group,
            "user_group_ratio": user_group_ratio,
            "user_billing_mode": user_billing_mode,
        }
    })
}

/// 添加模型定价
pub async fn handle_add_pricing(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<PriceRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    if let Err(msg) = body.validate() {
        return Err(error_response(&msg, StatusCode::BAD_REQUEST));
    }
    let mut mp = body.to_model_price();
    // 写入口归一（审计 must-fix #3）：大小写不敏感命中已有条目 → 沿用首次
    // 写入的存储键，避免制造 lowercase 副本（下架只下架副本、同一模型双价）。
    mp.model_name = state.pricing_store.canonical_name(&mp.model_name);
    // 沿用旧条目的创建时间：每次保存都用 now 会覆盖首次创建时间（审计失真）。
    // `upsert_price` 仅在 created_at == 0 时补 now，故这里显式读旧值。
    if let Some(existing) = state.pricing_store.get_price(&mp.model_name) {
        if existing.created_at > 0 {
            mp.created_at = existing.created_at;
        }
        // listed 三态：请求未带该键（None）→ 保留旧条目的上下架状态，不静默上架。
        if body.listed.is_none() {
            mp.listed = existing.listed;
        }
        // 官方价三态：键缺失 = 保留旧值；显式 null = 清空；有值 = 覆盖。
        mp.official_input_price =
            merge_tri_state(existing.official_input_price, body.official_input_price);
        mp.official_output_price =
            merge_tri_state(existing.official_output_price, body.official_output_price);
        mp.official_cache_price =
            merge_tri_state(existing.official_cache_price, body.official_cache_price);
    }
    match state.pricing_store.upsert_price(mp.clone()) {
        Ok(_) => Ok(Json(json!({
            "success": true,
            "data": json!({
                "model_name": mp.model_name,
                "input_price": mp.input_price,
                "output_price": mp.output_price,
                "cache_price": mp.cache_price,
                "count_price": mp.count_price,
                "price_type": mp.price_type,
                "official_input_price": mp.official_input_price,
                "official_output_price": mp.official_output_price,
                "official_cache_price": mp.official_cache_price,
                "listed": mp.listed,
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
    // 大小写不敏感定位实际存储键：`get_price` 是大小写不敏感查找，而
    // `delete_price` 是精确删除 —— 不先归一，「配置 GLM-5.3、删除 glm-5.3」
    // 会删不掉（内存与落盘键都对不上）。
    let canonical = state
        .pricing_store
        .get_price(&model_name)
        .map(|p| p.model_name)
        .unwrap_or(model_name);
    match state.pricing_store.delete_price(&canonical) {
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

    // ── 试算门禁（审计 must-fix #2）─────────────────────────────────
    // 与数据面同判据，已下架 / 悬空定价 / 组外模型不再报价：
    // 0) 运营隐藏（hidden）：与清单/详情一致按「不存在」处理，不泄漏存在性与价格；
    if state.model_metadata.is_hidden(&body.model) {
        return Err(error_response(
            &format!("Model '{}' not found in pricing catalog", body.model),
            StatusCode::NOT_FOUND,
        ));
    }
    // 1) 分组白名单（大小写不敏感，与 check_group_model_permission 同判据）：
    //    受限分组不能试算组外模型，也拿不到价格回显；
    if !state
        .user_group_store
        .allows_model(&body.group, &body.model)
    {
        return Err(error_response(
            &format!(
                "Model '{}' is not allowed for group '{}'",
                body.model, body.group
            ),
            StatusCode::FORBIDDEN,
        ));
    }
    // 2) 定价门禁：未定价 403 `model_not_priced`、已下架 403 `model_not_listed`
    //    （`ensure_model_priced` 与数据面调用入口同一实现，错误码一致）；
    super::super::openai::ensure_model_priced(&state, &body.model)?;
    // 3) 承载判定：配了价但没有任何启用渠道/账号承载、也不是生效别名 ——
    //    悬空定价不报价（数据面调不通，报出来的价是误导）。
    if !super::super::openai::model_declared_by_channel(&state, &body.model)
        && !state.model_mapper.is_active(&body.model)
    {
        return Err(error_response(
            &format!("Model '{}' not found in pricing catalog", body.model),
            StatusCode::NOT_FOUND,
        ));
    }

    let price = match state.pricing_store.get_price(&body.model) {
        Some(p) => p,
        None => {
            // 门禁 2 已保证有价；保留防御分支，防止未来门禁被改动后直接 panic。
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
    use crate::model::metadata::ModelMetadata;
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

    fn price_req(model: &str, input: f64, output: f64) -> PriceRequest {
        PriceRequest {
            model_name: model.to_string(),
            input_price: input,
            output_price: output,
            cache_price: None,
            count_price: None,
            price_type: "token".to_string(),
            official_input_price: None,
            official_output_price: None,
            official_cache_price: None,
            listed: None,
        }
    }

    /// 写入口校验：空模型名 / 负价 / NaN / 超上限都要拒（此前只查 count_price）。
    #[test]
    fn price_request_validation() {
        assert!(price_req("", 1.0, 2.0).validate().is_err(), "空模型名");
        assert!(price_req("m", -1.0, 2.0).validate().is_err(), "负输入价");
        assert!(price_req("m", 1.0, -2.0).validate().is_err(), "负输出价");
        assert!(
            price_req("m", f64::NAN, 2.0).validate().is_err(),
            "NaN 输入价"
        );
        assert!(
            price_req("m", 1.0, f64::INFINITY).validate().is_err(),
            "无穷输出价"
        );
        assert!(
            price_req("m", MAX_MODEL_PRICE + 1.0, 2.0)
                .validate()
                .is_err(),
            "超上限"
        );
        // 合法：0 价（免费语义）与非负缓存/按次价
        let mut ok = price_req("m", 0.0, 0.0);
        ok.cache_price = Some(0.0);
        ok.count_price = Some(0.5);
        assert!(ok.validate().is_ok());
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

    /// 构造 [`collect_available_models`](crate::api::openai::collect_available_models)
    /// 形状的输入：`(小写映射对外名, 渠道归属)`。
    fn aggregated(pairs: &[(&str, Option<&'static str>)]) -> Vec<(String, Option<&'static str>)> {
        pairs.iter().map(|(n, o)| (n.to_string(), *o)).collect()
    }

    /// 可见性 hidden 与未定价都要剔除：客户视角不能看隐藏模型，也不能看
    /// 没配价的模型（数据面会拒绝其调用）。
    #[test]
    fn public_pricing_filters_hidden_and_unpriced_models() {
        let pricing = public_pricing_store();
        let metadata = public_metadata_registry();
        let exchange = ExchangeRateService::new();

        // 已定价的模型（pub-unpriced 故意不配价）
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
        // 覆盖键与映射名大小写不同 → 按大小写不敏感对齐后同样排除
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

        let models = aggregated(&[
            ("pub-visible", None),
            ("pub-hidden", None),
            ("pub-case-hidden", None),
            ("pub-shown", None),
            ("pub-unpriced", None),
        ]);
        let payload = build_public_pricing(
            &pricing, &metadata, &exchange, models, "token", "default", None, false,
        );
        let out = payload["data"]["models"].as_array().unwrap();
        let names: Vec<&str> = out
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
        assert!(
            !names.contains(&"pub-unpriced"),
            "未定价模型必须剔除: {names:?}"
        );
    }

    /// 数据源是「聚合后的启用模型列表」，不是定价目录全量：
    /// 即便某模型在定价目录里配了价（例如所属渠道后来被禁用），只要它没进
    /// 聚合列表（collect 只返回启用渠道/账号的模型），就不得出现在公开清单。
    #[test]
    fn public_pricing_only_lists_aggregated_models() {
        let pricing = public_pricing_store();
        let metadata = public_metadata_registry();
        let exchange = ExchangeRateService::new();

        // 两个都配了价 —— 模拟「禁用渠道的模型仍残留在定价目录里」
        for m in ["enabled-model", "disabled-model"] {
            pricing
                .upsert_price(ModelPrice::new(m, 0.001, 0.002))
                .unwrap();
        }

        // collect 只返回启用渠道的模型（disabled-model 不在其中）
        let models = aggregated(&[("enabled-model", Some("openai"))]);
        let payload = build_public_pricing(
            &pricing, &metadata, &exchange, models, "token", "default", None, false,
        );
        let names: Vec<&str> = payload["data"]["models"]
            .as_array()
            .unwrap()
            .iter()
            .map(|m| m["model_name"].as_str().unwrap())
            .collect();
        assert!(
            names.contains(&"enabled-model"),
            "启用模型应出现: {names:?}"
        );
        assert!(
            !names.contains(&"disabled-model"),
            "未进入聚合列表（禁用渠道）的模型不得出现: {names:?}"
        );
    }

    /// 映射聚合去重：同一映射名来自多个来源时只输出一条。
    #[test]
    fn public_pricing_dedupes_multiple_sources() {
        let pricing = public_pricing_store();
        let metadata = public_metadata_registry();
        let exchange = ExchangeRateService::new();

        pricing
            .upsert_price(ModelPrice::new("dup-model", 0.01, 0.02))
            .unwrap();

        // 同名两条（模拟多渠道都承载该映射名，collect 已去重但这里再兜一层）
        let models = aggregated(&[
            ("dup-model", Some("openai")),
            ("dup-model", Some("anthropic")),
        ]);
        let payload = build_public_pricing(
            &pricing, &metadata, &exchange, models, "token", "default", None, false,
        );
        let out = payload["data"]["models"].as_array().unwrap();
        let count = out
            .iter()
            .filter(|m| m["model_name"] == json!("dup-model"))
            .count();
        assert_eq!(count, 1, "同名多来源只应保留一条（去重后 = {count}）");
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

        // 输入乱序：验证输出按 model_name 升序稳定排序
        let models = aggregated(&[("z-model", None), ("a-model", None)]);
        let payload = build_public_pricing(
            &pricing, &metadata, &exchange, models, "token", "default", None, false,
        );
        assert_eq!(payload["success"], json!(true));

        let out = payload["data"]["models"].as_array().unwrap();
        let names: Vec<String> = out
            .iter()
            .map(|m| m["model_name"].as_str().unwrap().to_string())
            .collect();
        let mut sorted = names.clone();
        sorted.sort();
        assert_eq!(names, sorted, "models 必须按 model_name 升序");

        let a = out
            .iter()
            .find(|m| m["model_name"] == json!("a-model"))
            .unwrap();
        assert_eq!(a["input_price"], json!(0.1));
        assert_eq!(a["output_price"], json!(0.2));
        assert_eq!(a["cache_price"], Value::Null);
        assert_eq!(a["count_price"], Value::Null, "未配按次价 → null");
        assert_eq!(a["price_type"], json!("token"));
        // 元信息从 model_metadata.get 带出（覆盖项优先）
        assert_eq!(a["capabilities"], json!(["chat"]));
        assert_eq!(a["context_length"], json!(128_000));
        // 不再输出 owned_by
        assert!(a.get("owned_by").is_none(), "公开定价不得透出上游供应商名");

        let z = out
            .iter()
            .find(|m| m["model_name"] == json!("z-model"))
            .unwrap();
        // 无覆盖 → 能力按名字推断（至少 chat），上下文未知为 null
        let z_caps = z["capabilities"].as_array().unwrap();
        assert!(
            z_caps.iter().any(|c| c == &json!("chat")),
            "无覆盖能力按名字推断（至少 chat）: {z_caps:?}"
        );
        assert_eq!(z["context_length"], Value::Null);
        assert!(z.get("owned_by").is_none());

        // 顶层结构：currencies / user_group / user_group_ratio / user_billing_mode 齐备
        assert!(payload["data"]["currencies"].is_object());
        assert_eq!(payload["data"]["user_group"], json!("default"));
        assert_eq!(payload["data"]["user_group_ratio"], json!(1.0));
        // 不再下发整张 group_ratio 表（admin-only 口径）
        assert!(
            payload["data"].get("group_ratio").is_none(),
            "公开定价不得下发整张分组倍率表"
        );
        assert_eq!(payload["data"]["user_billing_mode"], json!("token"));
    }

    /// 双计价契约：公开清单下发每模型 `count_price`（未配 null）与顶层
    /// `user_billing_mode`（token/count）。
    #[test]
    fn public_pricing_exposes_count_price_and_user_billing_mode() {
        let pricing = public_pricing_store();
        let metadata = public_metadata_registry();
        let exchange = ExchangeRateService::new();

        let mut p = ModelPrice::new("dual-model", 1.0, 2.0);
        p.count_price = Some(0.5);
        pricing.upsert_price(p).unwrap();
        pricing
            .upsert_price(ModelPrice::new("token-only", 1.0, 2.0))
            .unwrap();

        let models = aggregated(&[("dual-model", None), ("token-only", None)]);
        let payload = build_public_pricing(
            &pricing, &metadata, &exchange, models, "count", "default", None, false,
        );
        assert_eq!(payload["data"]["user_billing_mode"], json!("count"));

        let out = payload["data"]["models"].as_array().unwrap();
        let dual = out
            .iter()
            .find(|m| m["model_name"] == json!("dual-model"))
            .unwrap();
        assert_eq!(dual["count_price"], json!(0.5));
        // count 套餐视角实付按次价：已配 → 原值
        assert_eq!(dual["effective_count_price"], json!(0.5));
        let tok = out
            .iter()
            .find(|m| m["model_name"] == json!("token-only"))
            .unwrap();
        assert_eq!(tok["count_price"], Value::Null);
        // 未配按次价 → effective_count_price 为 null（前端显示「按固定额度」）
        assert_eq!(tok["effective_count_price"], Value::Null);
    }

    #[test]
    fn public_pricing_currencies_usd_base() {
        let pricing = public_pricing_store();
        let metadata = public_metadata_registry();
        let exchange = ExchangeRateService::new();
        exchange.set_rate(Currency::Usd, Currency::Cny, 7.2);

        let payload = build_public_pricing(
            &pricing,
            &metadata,
            &exchange,
            Vec::new(),
            "token",
            "default",
            None,
            false,
        );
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
            Vec::new(),
            "token",
            "default",
            None,
            false,
        );
        let currencies = payload["data"]["currencies"].as_object().unwrap();
        let cny = currencies["CNY"].as_f64().unwrap();
        assert!(
            (cny - 1.0 / 0.14).abs() < 1e-9,
            "反向汇率应取倒数，实得 {cny}"
        );
    }

    #[test]
    fn public_pricing_only_emits_current_group_ratio() {
        let pricing = public_pricing_store();
        let metadata = public_metadata_registry();
        let exchange = ExchangeRateService::new();
        let mut ratios = RatioConfig::default();
        ratios.group_ratio.insert("vip".to_string(), 0.5);
        ratios.group_ratio.insert("default".to_string(), 1.0);
        pricing.update_ratios(ratios).unwrap();

        // 当前用户属于 vip → 只拿到 vip 的倍率，不下发整张表
        let payload = build_public_pricing(
            &pricing,
            &metadata,
            &exchange,
            Vec::new(),
            "token",
            "vip",
            None,
            false,
        );
        assert_eq!(payload["data"]["user_group"], json!("vip"));
        assert_eq!(payload["data"]["user_group_ratio"], json!(0.5));
        assert!(
            payload["data"].get("group_ratio").is_none(),
            "不得下发整张分组倍率表（/api/ratios 是 admin-only）"
        );

        // 未知分组 → 倍率兜底 1.0
        let payload = build_public_pricing(
            &pricing,
            &metadata,
            &exchange,
            Vec::new(),
            "token",
            "ghost-group",
            None,
            false,
        );
        assert_eq!(payload["data"]["user_group"], json!("ghost-group"));
        assert_eq!(payload["data"]["user_group_ratio"], json!(1.0));
    }

    /// listed 过滤：普通用户（include_unlisted=false）看不到下架模型；
    /// 管理员（true）仍能看到（带 listed:false，便于重新上架）。每模型始终带 listed。
    #[test]
    fn public_pricing_filters_unlisted_for_non_admin_only() {
        let pricing = public_pricing_store();
        let metadata = public_metadata_registry();
        let exchange = ExchangeRateService::new();

        pricing
            .upsert_price(ModelPrice::new("listed-model", 1.0, 2.0))
            .unwrap();
        let mut unlisted = ModelPrice::new("unlisted-model", 1.0, 2.0);
        unlisted.listed = false;
        pricing.upsert_price(unlisted).unwrap();

        let models = aggregated(&[("listed-model", None), ("unlisted-model", None)]);

        // 普通用户：下架模型剔除
        let user_view = build_public_pricing(
            &pricing,
            &metadata,
            &exchange,
            models.clone(),
            "token",
            "default",
            None,
            false,
        );
        let user_names: Vec<&str> = user_view["data"]["models"]
            .as_array()
            .unwrap()
            .iter()
            .map(|m| m["model_name"].as_str().unwrap())
            .collect();
        assert!(user_names.contains(&"listed-model"), "{user_names:?}");
        assert!(
            !user_names.contains(&"unlisted-model"),
            "普通用户不得看到下架模型: {user_names:?}"
        );

        // 管理员：下架模型保留，且带 listed=false
        let admin_view = build_public_pricing(
            &pricing, &metadata, &exchange, models, "token", "default", None, true,
        );
        let admin_out = admin_view["data"]["models"].as_array().unwrap();
        let unlisted_item = admin_out
            .iter()
            .find(|m| m["model_name"] == json!("unlisted-model"))
            .expect("管理员应能看到下架模型");
        assert_eq!(unlisted_item["listed"], json!(false));
        assert_eq!(unlisted_item["priced"], json!(true));
        // 每模型始终带 listed 字段（上架模型为 true）
        let listed_item = admin_out
            .iter()
            .find(|m| m["model_name"] == json!("listed-model"))
            .unwrap();
        assert_eq!(listed_item["listed"], json!(true));
        assert_eq!(listed_item["priced"], json!(true));
    }

    /// 未定价模型（新供应商自动同名映射）：普通用户不可见；管理员可见并标
    /// `priced=false`，价格字段为 null，供前端渲染「未定价」行 + 去配价入口。
    #[test]
    fn public_pricing_unpriced_visible_to_admin_only() {
        let pricing = public_pricing_store();
        let metadata = public_metadata_registry();
        let exchange = ExchangeRateService::new();

        // 只有 priced-model 有定价；new-model 无定价（待配价）。
        pricing
            .upsert_price(ModelPrice::new("priced-model", 1.0, 2.0))
            .unwrap();
        let models = aggregated(&[("priced-model", None), ("new-model", None)]);

        // 普通用户：未定价不可见
        let user_view = build_public_pricing(
            &pricing,
            &metadata,
            &exchange,
            models.clone(),
            "token",
            "default",
            None,
            false,
        );
        let user_names: Vec<&str> = user_view["data"]["models"]
            .as_array()
            .unwrap()
            .iter()
            .map(|m| m["model_name"].as_str().unwrap())
            .collect();
        assert!(user_names.contains(&"priced-model"), "{user_names:?}");
        assert!(
            !user_names.contains(&"new-model"),
            "普通用户不得看到未定价模型: {user_names:?}"
        );

        // 管理员：未定价模型保留，priced=false / listed=false，价格字段为 null
        let admin_view = build_public_pricing(
            &pricing, &metadata, &exchange, models, "token", "default", None, true,
        );
        let admin_out = admin_view["data"]["models"].as_array().unwrap();
        let new_item = admin_out
            .iter()
            .find(|m| m["model_name"] == json!("new-model"))
            .expect("管理员应能看到未定价模型");
        assert_eq!(new_item["priced"], json!(false));
        assert_eq!(new_item["listed"], json!(false));
        assert_eq!(new_item["input_price"], Value::Null);
        assert_eq!(new_item["output_price"], Value::Null);
        assert_eq!(new_item["official_input_price"], Value::Null);
    }

    /// 公开定价每模型下发 official_* 三字段（未配为 null），供前端展示折扣。
    #[test]
    fn public_pricing_exposes_official_prices() {
        let pricing = public_pricing_store();
        let metadata = public_metadata_registry();
        let exchange = ExchangeRateService::new();

        let mut with_official = ModelPrice::new("off-model", 0.5, 0.8);
        with_official.official_input_price = Some(2.0);
        with_official.official_output_price = Some(4.0);
        with_official.official_cache_price = Some(0.2);
        pricing.upsert_price(with_official).unwrap();
        pricing
            .upsert_price(ModelPrice::new("no-off-model", 0.5, 0.8))
            .unwrap();

        let models = aggregated(&[("off-model", None), ("no-off-model", None)]);
        let payload = build_public_pricing(
            &pricing, &metadata, &exchange, models, "token", "default", None, false,
        );
        let out = payload["data"]["models"].as_array().unwrap();

        let off = out
            .iter()
            .find(|m| m["model_name"] == json!("off-model"))
            .unwrap();
        assert_eq!(off["official_input_price"], json!(2.0));
        assert_eq!(off["official_output_price"], json!(4.0));
        assert_eq!(off["official_cache_price"], json!(0.2));

        let none = out
            .iter()
            .find(|m| m["model_name"] == json!("no-off-model"))
            .unwrap();
        assert_eq!(none["official_input_price"], Value::Null);
        assert_eq!(none["official_output_price"], Value::Null);
        assert_eq!(none["official_cache_price"], Value::Null);
    }

    /// 免费模型（`price_type=free`、`listed=true`）对普通用户可见：它**有**
    /// 定价条目、只是按 0 计费，属于「有价格」的一种，不能被当成未定价剔除。
    /// 下架的免费模型仍然不可见（`listed` 判据优先于免费身份）。
    #[test]
    fn public_pricing_keeps_free_models_for_customers() {
        let pricing = public_pricing_store();
        let metadata = public_metadata_registry();
        let exchange = ExchangeRateService::new();

        let mut free = ModelPrice::new("free-model", 0.0, 0.0);
        free.price_type = "free".to_string();
        pricing.upsert_price(free).unwrap();
        let mut free_delisted = ModelPrice::new("free-delisted", 0.0, 0.0);
        free_delisted.price_type = "free".to_string();
        free_delisted.listed = false;
        pricing.upsert_price(free_delisted).unwrap();

        let models = aggregated(&[("free-model", None), ("free-delisted", None)]);
        let payload = build_public_pricing(
            &pricing, &metadata, &exchange, models, "token", "default", None, false,
        );
        let out = payload["data"]["models"].as_array().unwrap();
        assert_eq!(out.len(), 1, "免费可见、免费但下架不可见: {out:?}");
        assert_eq!(out[0]["model_name"], json!("free-model"));
        assert_eq!(out[0]["price_type"], json!("free"));
        assert_eq!(out[0]["input_price"], json!(0.0));
        assert_eq!(out[0]["priced"], json!(true));
        assert_eq!(out[0]["listed"], json!(true));
    }

    /// 分组白名单（`allowed_models`）：`None` / 空 = 不限；非空时只保留白名单
    /// 内模型，且匹配**大小写不敏感**（清单 lowercase vs 管理员原始大小写）。
    #[test]
    fn public_pricing_narrows_by_group_allow_list_case_insensitively() {
        let pricing = public_pricing_store();
        let metadata = public_metadata_registry();
        let exchange = ExchangeRateService::new();
        for m in ["glm-5.3-flash", "gpt-4o"] {
            pricing.upsert_price(ModelPrice::new(m, 1.0, 2.0)).unwrap();
        }
        let models = aggregated(&[("glm-5.3-flash", None), ("gpt-4o", None)]);

        // None / 空列表 = 不限
        for allow in [None, Some(Vec::<String>::new())] {
            let payload = build_public_pricing(
                &pricing,
                &metadata,
                &exchange,
                models.clone(),
                "token",
                "vip",
                allow.as_deref(),
                false,
            );
            assert_eq!(
                payload["data"]["models"].as_array().unwrap().len(),
                2,
                "None / 空白名单必须放行全部"
            );
        }

        // 白名单保留原始大小写（GLM-5.3-Flash）→ 仍命中 lowercase 清单名；
        // 组外模型必须不可见（数据面对它 403 model_not_allowed）。
        let allow = vec!["GLM-5.3-Flash".to_string()];
        let payload = build_public_pricing(
            &pricing,
            &metadata,
            &exchange,
            models,
            "token",
            "vip",
            Some(&allow),
            false,
        );
        let names: Vec<&str> = payload["data"]["models"]
            .as_array()
            .unwrap()
            .iter()
            .map(|m| m["model_name"].as_str().unwrap())
            .collect();
        assert_eq!(
            names,
            vec!["glm-5.3-flash"],
            "组外模型不可见、组内大小写变体不误杀"
        );
    }

    /// 管理员视角三类行（正常 / 已下架 / 未定价）都保留，且每行带
    /// `priced` / `listed` 标记；普通用户只看到正常行。
    #[test]
    fn public_pricing_admin_sees_all_three_states_with_flags() {
        let pricing = public_pricing_store();
        let metadata = public_metadata_registry();
        let exchange = ExchangeRateService::new();
        pricing
            .upsert_price(ModelPrice::new("state-listed", 1.0, 2.0))
            .unwrap();
        let mut delisted = ModelPrice::new("state-delisted", 1.0, 2.0);
        delisted.listed = false;
        pricing.upsert_price(delisted).unwrap();
        let models = aggregated(&[
            ("state-listed", None),
            ("state-delisted", None),
            ("state-unpriced", None),
        ]);

        fn row<'a>(rows: &'a [Value], name: &str) -> &'a Value {
            rows.iter()
                .find(|m| m["model_name"] == json!(name))
                .unwrap_or_else(|| panic!("管理员视图缺少 {name} 行"))
        }

        let admin = build_public_pricing(
            &pricing,
            &metadata,
            &exchange,
            models.clone(),
            "token",
            "default",
            None,
            true,
        );
        let rows = admin["data"]["models"].as_array().unwrap();
        assert_eq!(rows.len(), 3, "管理员三类行都要在: {rows:?}");
        assert_eq!(row(rows, "state-listed")["priced"], json!(true));
        assert_eq!(row(rows, "state-listed")["listed"], json!(true));
        assert_eq!(row(rows, "state-delisted")["priced"], json!(true));
        assert_eq!(row(rows, "state-delisted")["listed"], json!(false));
        assert_eq!(row(rows, "state-unpriced")["priced"], json!(false));
        assert_eq!(row(rows, "state-unpriced")["listed"], json!(false));
        assert_eq!(row(rows, "state-unpriced")["input_price"], Value::Null);

        let user = build_public_pricing(
            &pricing, &metadata, &exchange, models, "token", "default", None, false,
        );
        let names: Vec<&str> = user["data"]["models"]
            .as_array()
            .unwrap()
            .iter()
            .map(|m| m["model_name"].as_str().unwrap())
            .collect();
        assert_eq!(names, vec!["state-listed"], "普通用户只看到正常上架行");
    }

    /// 大小写变体（清单 lowercase vs 定价/元信息键原始大小写）：命中同一条目
    /// —— 不误杀（已定价的仍可见）也不泄漏（下架 / hidden 用另一种大小写
    /// 查询照样剔除）。
    #[test]
    fn public_pricing_case_variants_neither_leak_nor_misfire() {
        let pricing = public_pricing_store();
        let metadata = public_metadata_registry();
        let exchange = ExchangeRateService::new();

        pricing
            .upsert_price(ModelPrice::new("GLM-5.3-Flash", 1.0, 2.0))
            .unwrap();
        let mut upper_delisted = ModelPrice::new("GPT-4O", 1.0, 2.0);
        upper_delisted.listed = false;
        pricing.upsert_price(upper_delisted).unwrap();
        // 元信息 hidden 用原始大小写键，清单名是 lowercase。
        pricing
            .upsert_price(ModelPrice::new("glm-5.3-pro", 1.0, 2.0))
            .unwrap();
        metadata
            .set_override(
                "GLM-5.3-PRO".to_string(),
                public_meta("acme", None, &[], Some("hidden")),
            )
            .unwrap();

        let models = aggregated(&[
            ("glm-5.3-flash", None),
            ("glm-5.3-pro", None),
            ("gpt-4o", None),
        ]);
        let payload = build_public_pricing(
            &pricing, &metadata, &exchange, models, "token", "default", None, false,
        );
        let names: Vec<&str> = payload["data"]["models"]
            .as_array()
            .unwrap()
            .iter()
            .map(|m| m["model_name"].as_str().unwrap())
            .collect();
        assert_eq!(
            names,
            vec!["glm-5.3-flash"],
            "下架/隐藏的大小写变体都不得泄漏，已定价的大小写变体不被误杀"
        );
    }

    /// `PriceRequest` 的 `official_*` 必须区分「缺键 / 显式 null / 有值」
    /// （审计 must-fix #4 的输入契约）。
    #[test]
    fn price_request_official_fields_are_tri_state() {
        let base = json!({"model_name": "m", "input_price": 1.0, "output_price": 2.0});
        let missing: PriceRequest = serde_json::from_value(base.clone()).unwrap();
        assert_eq!(missing.official_input_price, None, "缺键 = 保留旧值");
        let mut cleared_json = base.clone();
        cleared_json["official_input_price"] = Value::Null;
        let cleared: PriceRequest = serde_json::from_value(cleared_json).unwrap();
        assert_eq!(cleared.official_input_price, Some(None), "显式 null = 清空");
        let mut set_json = base;
        set_json["official_input_price"] = json!(3.5);
        let set: PriceRequest = serde_json::from_value(set_json).unwrap();
        assert_eq!(set.official_input_price, Some(Some(3.5)), "有值 = 覆盖");
    }

    /// 试算入口的门禁接线（源码级不变量）：隐藏 → 分组 → 定价/上架 → 承载，
    /// 缺一不可（审计 must-fix #2 / hidden 统一接入）。
    #[test]
    fn cost_estimate_applies_customer_gates() {
        const SRC: &str = include_str!("pricing.rs");
        for needle in [
            concat!("model_metadata.is_hid", "den(&body.model)"),
            concat!("allows_mo", "del(&body.group, &body.model)"),
            concat!("ensure_model_", "priced(&state, &body.model)"),
            concat!("model_declared_by_", "channel(&state, &body.model)"),
            concat!("is_acti", "ve(&body.model)"),
        ] {
            assert!(
                SRC.contains(needle),
                "POST /api/pricing/estimate 缺少客户门禁：`{needle}`"
            );
        }
    }

    /// 定价写入口必须归一大小写（源码级不变量）：否则 `/pricing` 页用
    /// lowercase 下架只会下架副本、原条目仍可调用（审计 must-fix #3）。
    #[test]
    fn pricing_write_entrances_use_canonical_name() {
        const SRC: &str = include_str!("pricing.rs");
        const MANAGE_SRC: &str = include_str!("model_manage.rs");
        let needle = concat!("canonical_na", "me(");
        assert!(
            SRC.contains(needle),
            "POST /api/pricing 写入口必须归一存储键（大小写不敏感命中）"
        );
        assert!(
            MANAGE_SRC.contains(needle),
            "POST /api/models/price 写入口必须归一存储键（大小写不敏感命中）"
        );
    }

    /// 官方价三态接线：两个写入口都必须用三态反序列化 + 三态合并
    /// （缺键保留旧值、显式 null 清空）。
    #[test]
    fn official_price_fields_are_tri_state_on_both_write_entrances() {
        const SRC: &str = include_str!("pricing.rs");
        const MANAGE_SRC: &str = include_str!("model_manage.rs");
        for (name, src) in [
            ("admin/pricing.rs", SRC),
            ("admin/model_manage.rs", MANAGE_SRC),
        ] {
            assert!(
                src.contains(concat!("deserialize_with = \"deserialize_tri_", "state\"")),
                "{name}: official_* 必须用三态反序列化（缺键 ≠ 清空）"
            );
            assert!(
                src.contains(concat!("merge_tri_", "state(")),
                "{name}: official_* 必须走三态合并（缺键保留旧值）"
            );
        }
    }
}
