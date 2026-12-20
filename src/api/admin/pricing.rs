//! 模型定价管理 API（P0-W1 自 `admin.rs` 迁移）
//!
//! 提供模型定价的查询、删除功能，以及价格同步和汇率更新。

use axum::{
    body::{Body, Bytes},
    extract::{FromRequest, Path, Request, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Json, Response},
};
use serde::{Deserialize, Deserializer};
use serde_json::{json, Value};

use super::super::openai::AppState;
use super::common::{
    admin_id_from_session, deserialize_tri_state, error_response, merge_tri_state, record_audit,
    verify_admin, verify_user,
};

// 定价目录 / 倍率 / 汇率 / 元信息（公开定价聚合用）
use crate::api::openai::customer_visible_from_flags;
use crate::model::metadata::{ModelMetadata, ModelMetadataRegistry};
use crate::pricing::conflicts::{
    parse_resolve_audit, valid_snapshot_sha256, write_conflict_audit, PriceConflictError,
    ResolvePriceConflictRequest, RollbackPriceConflictRequest,
};
use crate::pricing::exchange_rate::{Currency, ExchangeRateService, SUPPORTED_CURRENCIES};
use crate::pricing::listing_batch::{
    validate_base_price_changes, validate_listing_changes, validate_model_ratio_changes,
    BasePriceChange, ListingChange, ListingRowResult, ListingStatus, ModelRatioChange,
    MAX_LISTING_CHANGES, SALES_BULK_CAPABILITY_VERSION,
};
use crate::pricing::square::{build_model_square_order, ModelSquareSetting, ModelUsageTotal};
use crate::pricing::{ModelPrice, PriceIdentityConflict, PricingStore};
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
            // 缺键的「保留旧值」由共享合并函数补回（见 apply_price_request /
            // merge_price_entry）。
            official_input_price: self.official_input_price.flatten(),
            official_output_price: self.official_output_price.flatten(),
            official_cache_price: self.official_cache_price.flatten(),
            // None = 不动：共享合并函数会用旧条目值覆盖；新建默认 true。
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

pub(super) fn price_write_status(error: &anyhow::Error) -> StatusCode {
    if error.is::<PriceIdentityConflict>() {
        StatusCode::CONFLICT
    } else {
        StatusCode::INTERNAL_SERVER_ERROR
    }
}

/// 定价写入口的**单一合并逻辑**（审计 PP-03）：所有 `PriceRequest` 写入口
/// （`POST /api/pricing` 与 legacy `/api/prices` 的两个 PUT/POST）共用。
///
/// 历史缺陷：legacy `/api/prices` 直接 `body.to_model_price() + upsert_price`，
/// 绕过了 canonical 归一 / 数值校验 / `official_*` 三态 / `listed` 与
/// `created_at` 保留 —— 缺键 `listed` 会把已下架模型静默重新上架、缺键
/// `official_*` 会清空官方基准价、大小写变体造双价。
///
/// Validate, merge and persist under the same pricing catalog lock.
pub(crate) fn apply_price_request(
    store: &PricingStore,
    body: &PriceRequest,
) -> Result<(Option<ModelPrice>, ModelPrice), (StatusCode, Json<Value>)> {
    body.validate()
        .map_err(|message| error_response(&message, StatusCode::BAD_REQUEST))?;
    store
        .edit_price(&body.model_name, |existing| {
            merge_price_entry(
                body.to_model_price(),
                existing,
                body.official_input_price,
                body.official_output_price,
                body.official_cache_price,
                body.listed,
            )
        })
        .map_err(|error| {
            error_response(
                &format!("保存价格失败：{error}"),
                price_write_status(&error),
            )
        })
}

/// 合并已有条目的「非本次请求」字段（纯函数，供三个写入口共用）：
/// - `created_at`：沿用首次创建时间（审计失真问题；`upsert_price` 仅补 0）；
/// - `listed` 三态：请求未带该键（`None`）→ 保留旧条目上下架状态，不静默上架；
/// - `official_*` 三态：缺键 = 保留旧值；显式 `null` = 清空；有值 = 覆盖。
///
/// 新建条目（`existing = None`）时 `PriceRequest::to_model_price` 已把三态
/// 落成终值（缺键/显式 null → None，有值 → Some），本函数原样返回。
pub(crate) fn merge_price_entry(
    mut price: ModelPrice,
    existing: Option<&ModelPrice>,
    official_input: Option<Option<f64>>,
    official_output: Option<Option<f64>>,
    official_cache: Option<Option<f64>>,
    listed: Option<bool>,
) -> ModelPrice {
    if let Some(existing) = existing {
        if existing.created_at > 0 {
            price.created_at = existing.created_at;
        }
        if listed.is_none() {
            price.listed = existing.listed;
        }
        price.official_input_price = merge_tri_state(existing.official_input_price, official_input);
        price.official_output_price =
            merge_tri_state(existing.official_output_price, official_output);
        price.official_cache_price = merge_tri_state(existing.official_cache_price, official_cache);
    }
    price
}

/// 两条定价的「价格内容」是否相同（忽略时间戳与上下架）：用于把纯上下架
/// 操作识别成 `price.listed` 审计动作，而不是笼统的 `price.upsert`。
pub(crate) fn price_payload_equal(a: &ModelPrice, b: &ModelPrice) -> bool {
    a.model_name.eq_ignore_ascii_case(&b.model_name)
        && a.input_price == b.input_price
        && a.output_price == b.output_price
        && a.cache_price == b.cache_price
        && a.count_price == b.count_price
        && a.price_type == b.price_type
        && a.official_input_price == b.official_input_price
        && a.official_output_price == b.official_output_price
        && a.official_cache_price == b.official_cache_price
}

#[derive(Default, Deserialize)]
pub struct PricingCatalogQuery {
    #[serde(default)]
    include_relationships: bool,
}

/// 列出所有模型定价，按需附带管理员关联快照。
pub async fn handle_list_pricing(
    State(state): State<AppState>,
    headers: HeaderMap,
    axum::extract::Query(query): axum::extract::Query<PricingCatalogQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let batch = query
        .include_relationships
        .then(|| state.pricing_store.pricing_batch_read());
    let ordinary_prices;
    let all_prices = if let Some(batch) = &batch {
        &batch.prices
    } else {
        ordinary_prices = state.pricing_store.list_prices();
        &ordinary_prices
    };
    let prices: Vec<Value> = all_prices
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
    let mut response = json!({ "success": true, "data": prices });
    if let Some(batch) = &batch {
        response["sales_catalog"] =
            json!(super::pricing_catalog::sales_catalog(&state, all_prices));
        // Only an opt-in admin catalog response advertises write protocols.
        response["listing_cas_version"] = json!(1);
        response["pricing_batch_capability"] = json!(&batch.capability);
        if let Some(overrides) = &batch.model_ratio_expectations {
            response["model_ratio_expectations"] = json!(overrides);
        }
    }
    Ok(Json(response))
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
///
/// 模型广场增量（本波新增，向后兼容）：每行追加 `vendor` / `tags` / `endpoints` /
/// `max_output_tokens` / `square_state`；顶层追加 `model_order`（来自 AppConfig
/// `[model_square]` 设置 + 真实用量，只含调用者可见模型名，不含用量数值）。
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
    // 模型广场排序设置（AppConfig `[model_square]`）与真实用量（日聚合优先，
    // 不可用时回退日志窗口）。用量只用于算 `model_order` 的名字顺序，不随响应
    // 下发数值；排序列表在构建器里按当前调用者可见模型收窄。
    let config = state.config_manager.get().await;
    let square_setting = config.model_square.clone();
    let square_usage =
        super::pricing_square::load_model_square_usage(&state, square_setting.sort_days);
    Ok(Json(build_public_pricing_with_square(
        &state.pricing_store,
        &state.model_metadata,
        &state.exchange_rate,
        available,
        user_billing_mode,
        &user.group,
        group_allow.as_deref(),
        // 管理员：含未定价 / 下架行（带 priced/listed 标记）；普通用户：仅上架有价。
        user.is_admin(),
        &square_setting,
        &square_usage.totals,
    )))
}

/// 当前用户的计费类型（`"token"` / `"count"`）：任一活跃订阅按次计费即 count。
///
/// 与 `/api/pricing/public`、`/api/models/available` 共用同一判据（审计 PP-02：
/// 文档价格表需要知道该用户走哪套口径）。
pub(crate) fn user_billing_mode_of(state: &AppState, user_id: &str) -> &'static str {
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

/// 模型广场展示状态（new-api `ModelSquareState` 在 AIGX 的语义映射）：
/// - `visible`：已定价且上架、未隐藏（客户可见）；
/// - `unlisted`：已定价但 `listed=false`（下架，仅管理员可见）；
/// - `unpriced`：无定价条目（仅管理员可见）；
/// - `hidden`：元信息 `visibility=hidden`（可见性判据直接排除，仅作判据保留）。
fn square_state_of(price: Option<&ModelPrice>, hidden: bool) -> &'static str {
    if hidden {
        return "hidden";
    }
    match price {
        None => "unpriced",
        Some(p) if !p.listed => "unlisted",
        Some(_) => "visible",
    }
}

/// 模型厂商（`ModelMetadata.owned_by`：模型归属厂商，不是渠道名/上游供应商名）。
fn public_vendor(meta: &ModelMetadata) -> String {
    meta.owned_by.clone()
}

/// 公开标签：真实能力标签 + 已声明思考档位时的 `reasoning`（去重，不改写原值）。
fn public_tags(meta: &ModelMetadata) -> Vec<String> {
    let mut tags = meta.capabilities.clone();
    if !meta.reasoning_levels.is_empty()
        && !tags.iter().any(|tag| tag.eq_ignore_ascii_case("reasoning"))
    {
        tags.push("reasoning".to_string());
    }
    tags
}

/// 在售端点（按能力标签推导；只列 AIGX 数据面真实注册的路径，不猜未声明能力）。
fn public_endpoints(meta: &ModelMetadata) -> Vec<&'static str> {
    let has = |tag: &str| {
        meta.capabilities
            .iter()
            .any(|cap| cap.eq_ignore_ascii_case(tag))
    };
    let mut endpoints: Vec<&'static str> = Vec::new();
    if has("chat") {
        endpoints.extend_from_slice(&["/v1/chat/completions", "/v1/messages", "/v1/responses"]);
    }
    if has("embedding") {
        endpoints.push("/v1/embeddings");
    }
    if has("rerank") {
        endpoints.push("/v1/rerank");
    }
    if has("image") {
        endpoints.extend_from_slice(&["/v1/images/generations", "/v1/images/edits"]);
    }
    if has("audio") {
        endpoints.extend_from_slice(&[
            "/v1/audio/speech",
            "/v1/audio/transcriptions",
            "/v1/audio/translations",
        ]);
    }
    endpoints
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
///   在这里一并剔除 —— 客户可见判据走与 `/v1/models` 共用的纯谓词
///   [`customer_visible_from_flags`]（`is_available` / `is_hidden` /
///   `allow_list_allows` 三步），便于单测钉住「分组外不可见」「hidden 不可见」。
/// - `capabilities` / `context_length` 从 [`ModelMetadataRegistry::get`] 带出；
/// - **不再输出 `owned_by`**（不向上游供应商名暴露）；
/// - 文件名去重（同名多来源只保留一条）后按 `model_name` 升序输出（排序稳定）。
///
/// 返回三部分：
/// - `models`：`{ model_name, priced, listed, input_price, output_price, cache_price,
///   count_price, effective_count_price, model_ratio, official_input_price,
///   official_output_price, official_cache_price, price_type, capabilities,
///   context_length }`。**价格单位 = CNY / 百万 token**（重标定后），与数据面计费
///   同口径；`count` 型为 CNY/次；`effective_count_price` = count 套餐视角实付
///   按次价（有 `count_price` → 该值；无 → `null`，前端显示「按固定额度」）；
///   `model_ratio` = 模型倍率（实付价 = 表价 × `model_ratio` × `user_group_ratio`，
///   未配置缺省 1.0；未定价行为 `null`）；`official_*` = 官方基准价（仅展示）；
///   `priced=false` 的行价格字段全为 `null`；每行另带模型广场增量字段
///   `vendor`（模型厂商）/ `tags` / `endpoints`（按能力推导的在售端点）/
///   `max_output_tokens` / `square_state`（visible / unlisted / unpriced / hidden）；
///   顶层另带 `model_order`（`{recommended, requests, tokens}`，new-api 同形，
///   只含调用者可见的模型名、不含用量数值；旧入口输出空数组）；
/// - `currencies`：受支持币种相对 **USD** 的汇率（USD=1.0，其余为 1 USD = 多少该货币；
///   直接汇率优先、反向汇率取倒数兜底；CNY 未配置时兜底为进程级展示汇率 7.3）。
///   价格本身是 CNY：前端换算 USD 视图 = `price / currencies.CNY`，CNY 视图 = `price`；
///   `currencies_configured`：同形对象（币种 → bool），false = 上面是兜底值而非
///   显式配置（Settings / 价格页据此判断汇率状态，不再靠数值猜）；
/// - `user_group` / `user_group_ratio` / `user_billing_mode`：**当前用户**所在分组名、
///   组倍率（实付价 = 表价 × 模型倍率 × 本组倍率）与计费模式（token/count）。
///   **不再下发整张 `group_ratio` 表**：`/api/ratios` 是 admin-only，
///   向任意登录用户下发全表等于泄露各组倍率（lead 定口径 A）。
#[cfg(test)]
#[allow(clippy::too_many_arguments)] // 纯组装函数：数据源 + 三个判据参数平铺，比再包结构体直白
pub(crate) fn build_public_pricing(
    pricing: &PricingStore,
    metadata: &ModelMetadataRegistry,
    exchange: &ExchangeRateService,
    models: Vec<(String, Option<&'static str>)>,
    user_billing_mode: &str,
    user_group: &str,
    group_allow: Option<&[String]>,
    include_unlisted: bool,
) -> Value {
    build_public_pricing_inner(
        pricing,
        metadata,
        exchange,
        models,
        user_billing_mode,
        user_group,
        group_allow,
        include_unlisted,
        None,
    )
}

/// 带模型广场排序的公开定价构建器（`/api/pricing/public` handler 用）：
/// 在 `build_public_pricing` 基础上追加顶层 `model_order`（new-api 同形
/// `{recommended, requests, tokens}`，只含调用者可见模型名，不含用量数值）。
#[allow(clippy::too_many_arguments)]
pub(crate) fn build_public_pricing_with_square(
    pricing: &PricingStore,
    metadata: &ModelMetadataRegistry,
    exchange: &ExchangeRateService,
    models: Vec<(String, Option<&'static str>)>,
    user_billing_mode: &str,
    user_group: &str,
    group_allow: Option<&[String]>,
    include_unlisted: bool,
    setting: &ModelSquareSetting,
    usage: &[ModelUsageTotal],
) -> Value {
    build_public_pricing_inner(
        pricing,
        metadata,
        exchange,
        models,
        user_billing_mode,
        user_group,
        group_allow,
        include_unlisted,
        Some((setting, usage)),
    )
}

#[allow(clippy::too_many_arguments)]
fn build_public_pricing_inner(
    pricing: &PricingStore,
    metadata: &ModelMetadataRegistry,
    exchange: &ExchangeRateService,
    mut models: Vec<(String, Option<&'static str>)>,
    user_billing_mode: &str,
    user_group: &str,
    group_allow: Option<&[String]>,
    include_unlisted: bool,
    square: Option<(&ModelSquareSetting, &[ModelUsageTotal])>,
) -> Value {
    // 稳定排序：collect 的产出顺序依渠道遍历而定，不稳定；公开清单按名升序。
    models.sort_by(|a, b| a.0.cmp(&b.0));

    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    // 倍率快照：每行带 `model_ratio`（实付价 = 表价 × 模型倍率 × 组倍率），
    // 与计费公式 `base × model_ratio × group_ratio` 同源（审计 PP-01）。
    let ratios = pricing.get_ratios();

    let model_items: Vec<Value> = models
        .iter()
        .filter_map(|(name, channel_owned_by)| {
            // 同名多来源去重（大小写不敏感，与 collect 的去重口径一致）。
            if !seen.insert(name.to_ascii_lowercase()) {
                return None;
            }
            // 客户可见判据：与 `/v1/models`、`/api/models/available`、非管理员
            // manage 共用同一纯谓词 `customer_visible_from_flags` ——
            // hidden 排除（shown / 无判据保留，大小写不敏感对齐）、分组白名单
            // 收窄（None / 空 = 不限），普通用户还需「有定价且上架」
            // （[`PricingStore::is_available`]，与数据面 `ensure_model_priced`
            // 同判据）；管理员（include_unlisted=true）保留未定价 / 下架行，
            // 带 `priced` / `listed` 标记以便配价 / 重新上架。
            let price = pricing.get_price(name);
            let hidden = metadata.is_hidden(name);
            let available = include_unlisted || pricing.is_available(name);
            if !customer_visible_from_flags(available, hidden, allow_list_allows(group_allow, name))
            {
                return None;
            }
            let meta = metadata.get(name, *channel_owned_by);
            let square_state = square_state_of(price.as_ref(), hidden);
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
                    // 模型倍率（实付价 = 基准 × 本倍率 × 组倍率；缺省 1.0）。
                    "model_ratio": ratios.model_ratio(&p.model_name),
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
                    // ── 模型广场增量字段（只增不改，旧前端忽略未知键）──
                    "vendor": public_vendor(&meta),
                    "tags": public_tags(&meta),
                    "endpoints": public_endpoints(&meta),
                    "max_output_tokens": meta.max_output_tokens,
                    "square_state": square_state,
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
                    // 无价可算：模型倍率给 null（前端按 1.0 降级）。
                    "model_ratio": Value::Null,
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
                    // ── 模型广场增量字段（未定价行同样带出元信息）──
                    "vendor": public_vendor(&meta),
                    "tags": public_tags(&meta),
                    "endpoints": public_endpoints(&meta),
                    "max_output_tokens": meta.max_output_tokens,
                    "square_state": square_state,
                }),
            })
        })
        .collect();

    // 模型广场排序：只列本次响应里真实可见的模型名（用量数值不下发）。
    let visible_names: std::collections::HashSet<String> = model_items
        .iter()
        .filter_map(|item| {
            item.get("model_name")
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .collect();
    let model_order = match square {
        Some((setting, usage)) => {
            let order = build_model_square_order(setting, usage, &visible_names);
            json!({
                "recommended": order.recommended,
                "requests": order.requests,
                "tokens": order.tokens,
            })
        }
        None => json!({ "recommended": [], "requests": [], "tokens": [] }),
    };

    let mut currencies = serde_json::Map::new();
    let mut currencies_configured = serde_json::Map::new();
    for cur in SUPPORTED_CURRENCIES {
        let code = cur.code();
        if cur == Currency::Usd {
            currencies.insert(code.to_string(), json!(1.0));
            currencies_configured.insert(code.to_string(), json!(true));
            continue;
        }
        // 直接汇率优先、反向汇率取倒数兜底（与 `/api/pricing/exchange-rates`
        // 同口径）。`currencies_configured` 区分「显式配置」与「7.3 兜底」
        // （审计 PP-10）：Settings / 价格页不再靠 `rate > 0` 猜是否配过。
        let direct = exchange.get_rate(Currency::Usd, cur);
        let reverse = exchange
            .get_rate(cur, Currency::Usd)
            .filter(|r| *r > 0.0)
            .map(|r| 1.0 / r);
        let configured = direct.is_some() || reverse.is_some();
        let rate = direct.or(reverse).unwrap_or_else(|| {
            // CNY 未配置 → 兜底为进程级展示汇率 7.3（价格是 CNY，前端据此折算 USD 视图）。
            if cur == Currency::Cny {
                crate::pricing::exchange_rate::usd_to_cny_rate()
            } else {
                0.0
            }
        });
        currencies.insert(code.to_string(), json!(rate));
        currencies_configured.insert(code.to_string(), json!(configured));
    }

    // 当前用户组倍率：取不到组 → 1.0（未知组按原价，与 `RatioConfig::group_ratio` 一致）。
    let user_group_ratio = ratios.group_ratio(user_group);
    json!({
        "success": true,
        "data": {
            "models": model_items,
            "currencies": currencies,
            // 各币种汇率是否为「显式配置」（false = currencies 里是兜底值，
            // 例如未配置时 CNY 的 7.3）。
            "currencies_configured": currencies_configured,
            "user_group": user_group,
            "user_group_ratio": user_group_ratio,
            "user_billing_mode": user_billing_mode,
            // 模型广场排序（new-api 同形；只有模型名，无用量数值）。
            "model_order": model_order,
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
    save_single_price(&state, &headers, &body).await
}

async fn save_single_price(
    state: &AppState,
    headers: &HeaderMap,
    body: &PriceRequest,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let (before, price) = apply_price_request(&state.pricing_store, body)?;
    let admin_id = admin_id_from_session(state, headers).await;
    record_audit(
        state,
        &admin_id,
        "price.upsert",
        &price.model_name,
        before.and_then(|p| serde_json::to_value(p).ok()),
        serde_json::to_value(&price).ok(),
    );
    Ok(Json(json!({ "success": true, "data": price })))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ListingBatchWire {
    listing_changes: Vec<ListingChangeWire>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ListingChangeWire {
    model: String,
    #[serde(deserialize_with = "unique_expected_price")]
    expected: Value,
    listed: bool,
}

/// Reject duplicate JSON fields within the expected row before Value can
/// discard evidence and select the last value.
fn unique_expected_price<'de, D: Deserializer<'de>>(reader: D) -> Result<Value, D::Error> {
    struct PriceRowVisitor;

    impl<'de> serde::de::Visitor<'de> for PriceRowVisitor {
        type Value = Value;

        fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            formatter.write_str("a price row without duplicate fields")
        }

        fn visit_map<A: serde::de::MapAccess<'de>>(
            self,
            mut entries: A,
        ) -> Result<Value, A::Error> {
            let mut fields = serde_json::Map::new();
            while let Some((key, value)) = entries.next_entry::<String, Value>()? {
                if fields.insert(key, value).is_some() {
                    return Err(serde::de::Error::custom("duplicate expected price field"));
                }
            }
            Ok(Value::Object(fields))
        }
    }

    reader.deserialize_map(PriceRowVisitor)
}

impl ListingBatchWire {
    fn into_changes(self) -> Result<Vec<ListingChange>, &'static str> {
        if self.listing_changes.is_empty() || self.listing_changes.len() > MAX_LISTING_CHANGES {
            return Err("每次必须提交 1 至 50 条上下架操作");
        }
        self.listing_changes
            .into_iter()
            .map(|wire| {
                let expected = parse_complete_expectation(wire.expected)?;
                Ok(ListingChange {
                    model: wire.model,
                    expected,
                    listed: wire.listed,
                })
            })
            .collect()
    }
}

fn parse_complete_expectation(value: Value) -> Result<ModelPrice, &'static str> {
    let expected = serde_json::from_value::<ModelPrice>(value.clone())
        .map_err(|_| "必须提供完整的待核对定价记录")?;
    // ModelPrice allows defaults for storage. A CAS must carry every field.
    let complete = serde_json::to_value(&expected).map_err(|_| "无法核对定价记录")?;
    if !value
        .as_object()
        .zip(complete.as_object())
        .is_some_and(|(supplied, full)| {
            supplied.len() == full.len() && full.keys().all(|key| supplied.contains_key(key))
        })
    {
        return Err("必须提供完整的待核对定价记录");
    }
    Ok(expected)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct BasePriceBatchWire {
    capability_version: u8,
    base_price_changes: Vec<BasePriceChangeWire>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct BasePriceChangeWire {
    model: String,
    #[serde(deserialize_with = "unique_expected_price")]
    expected: Value,
    patch: BasePricePatchWire,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct BasePricePatchWire {
    #[serde(default, deserialize_with = "explicit_base_price")]
    input_price: Option<f64>,
    #[serde(default, deserialize_with = "explicit_base_price")]
    output_price: Option<f64>,
    #[serde(default, deserialize_with = "deserialize_tri_state")]
    cache_price: Option<Option<f64>>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ModelRatioBatchWire {
    capability_version: u8,
    model_ratio_changes: Vec<ModelRatioChangeWire>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ModelRatioChangeWire {
    model: String,
    #[serde(deserialize_with = "required_nullable_ratio")]
    expected: Option<f64>,
    #[serde(deserialize_with = "required_nullable_ratio")]
    value: Option<f64>,
}

fn explicit_base_price<'de, D: Deserializer<'de>>(d: D) -> Result<Option<f64>, D::Error> {
    f64::deserialize(d).map(Some)
}

fn required_nullable_ratio<'de, D: Deserializer<'de>>(d: D) -> Result<Option<f64>, D::Error> {
    Option::deserialize(d)
}

fn validate_bulk_version(version: u8, len: usize) -> Result<(), &'static str> {
    if version != SALES_BULK_CAPABILITY_VERSION {
        return Err("不支持此批量定价协议版本");
    }
    if len == 0 || len > MAX_LISTING_CHANGES {
        return Err("每次必须提交 1 至 50 条定价操作");
    }
    Ok(())
}

impl BasePriceBatchWire {
    fn into_changes(self) -> Result<Vec<BasePriceChange>, &'static str> {
        validate_bulk_version(self.capability_version, self.base_price_changes.len())?;
        self.base_price_changes
            .into_iter()
            .map(|wire| {
                Ok(BasePriceChange {
                    model: wire.model,
                    expected: parse_complete_expectation(wire.expected)?,
                    input_price: wire.patch.input_price,
                    output_price: wire.patch.output_price,
                    cache_price: wire.patch.cache_price,
                })
            })
            .collect()
    }
}

impl ModelRatioBatchWire {
    fn into_changes(self) -> Result<Vec<ModelRatioChange>, &'static str> {
        validate_bulk_version(self.capability_version, self.model_ratio_changes.len())?;
        Ok(self
            .model_ratio_changes
            .into_iter()
            .map(|wire| ModelRatioChange {
                model: wire.model,
                expected: wire.expected,
                value: wire.value,
            })
            .collect())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum PricingCommand {
    Single,
    Listing,
    BasePrice,
    ModelRatio,
    InvalidBatch,
    InvalidBody,
}

fn identify_price_command(bytes: &[u8]) -> PricingCommand {
    let fields = match serde_json::from_slice(bytes) {
        Ok(Value::Object(fields)) => fields,
        Ok(_) => return PricingCommand::Single,
        Err(_) => return PricingCommand::InvalidBody,
    };
    let mut commands = [
        ("listing_changes", PricingCommand::Listing),
        ("base_price_changes", PricingCommand::BasePrice),
        ("model_ratio_changes", PricingCommand::ModelRatio),
    ]
    .into_iter()
    .filter_map(|(key, command)| fields.contains_key(key).then_some(command));
    match commands.next() {
        Some(command) if commands.next().is_none() => command,
        Some(_) => PricingCommand::InvalidBatch,
        None if fields.contains_key("capability_version") => PricingCommand::InvalidBatch,
        None => PricingCommand::Single,
    }
}

/// Preserve the original Axum rejection response without making the error large.
pub struct PricingCommandRejection(Box<Response>);

impl PricingCommandRejection {
    fn new(response: impl IntoResponse) -> Self {
        Self(Box::new(response.into_response()))
    }
}

impl IntoResponse for PricingCommandRejection {
    fn into_response(self) -> Response {
        *self.0
    }
}

/// Opt-in admin HTTP command on the existing pricing route. The Agent tool
/// continues calling the typed single-row handler above.
pub async fn handle_pricing_command(
    State(state): State<AppState>,
    headers: HeaderMap,
    request: Request,
) -> Result<Response, PricingCommandRejection> {
    verify_admin(&state, &headers)
        .await
        .map_err(PricingCommandRejection::new)?;
    let bytes = Bytes::from_request(request, &state)
        .await
        .map_err(PricingCommandRejection::new)?;
    // Reuse the original typed Json extraction, content type and syntax checks
    // on either branch instead of deserializing an untyped Value into PriceRequest.
    // A present tag selects the batch schema even when its value is invalid.
    let command = identify_price_command(&bytes);
    // Preserve the original content type for the typed JSON extraction.
    let mut request = Request::new(Body::from(bytes));
    *request.headers_mut() = headers.clone();
    match command {
        PricingCommand::Single => {
            let Json(body) = Json::<PriceRequest>::from_request(request, &state)
                .await
                .map_err(PricingCommandRejection::new)?;
            save_single_price(&state, &headers, &body)
                .await
                .map(IntoResponse::into_response)
                .map_err(PricingCommandRejection::new)
        }
        PricingCommand::Listing => {
            let Json(body) = Json::<ListingBatchWire>::from_request(request, &state)
                .await
                .map_err(PricingCommandRejection::new)?;
            let changes = body.into_changes().map_err(invalid_bulk)?;
            validate_listing_changes(&changes).map_err(invalid_bulk)?;
            let store = state.pricing_store.clone();
            let results = perform_bulk(move || store.apply_listing_changes(&changes)).await?;
            audit_price_rows(&state, &headers, &results, "price.listed").await;
            Ok(bulk_response(
                &results,
                results.iter().map(|row| &row.status),
                None,
            ))
        }
        PricingCommand::BasePrice => {
            let Json(body) = Json::<BasePriceBatchWire>::from_request(request, &state)
                .await
                .map_err(PricingCommandRejection::new)?;
            let changes = body.into_changes().map_err(invalid_bulk)?;
            validate_base_price_changes(&changes).map_err(invalid_bulk)?;
            let store = state.pricing_store.clone();
            let results = perform_bulk(move || store.apply_base_price_changes(&changes)).await?;
            audit_price_rows(&state, &headers, &results, "price.upsert").await;
            Ok(bulk_response(
                &results,
                results.iter().map(|row| &row.status),
                Some(SALES_BULK_CAPABILITY_VERSION),
            ))
        }
        PricingCommand::ModelRatio => {
            let Json(body) = Json::<ModelRatioBatchWire>::from_request(request, &state)
                .await
                .map_err(PricingCommandRejection::new)?;
            let changes = body.into_changes().map_err(invalid_bulk)?;
            validate_model_ratio_changes(&changes).map_err(invalid_bulk)?;
            let store = state.pricing_store.clone();
            let results = perform_bulk(move || store.apply_model_ratio_changes(&changes)).await?;
            let admin_id = admin_id_from_session(&state, &headers).await;
            for row in &results {
                if let Some((before, after)) = row.applied {
                    record_audit(
                        &state,
                        &admin_id,
                        "ratio.update",
                        &row.model,
                        Some(json!({ "model_ratio": before })),
                        Some(json!({ "model_ratio": after })),
                    );
                }
            }
            Ok(bulk_response(
                &results,
                results.iter().map(|row| &row.status),
                state
                    .pricing_store
                    .ratio_catalog_ready()
                    .then_some(SALES_BULK_CAPABILITY_VERSION),
            ))
        }
        PricingCommand::InvalidBatch => {
            Err(invalid_bulk("不能混合批量定价指令，且必须指定命令字段"))
        }
        PricingCommand::InvalidBody => Err(invalid_bulk("定价请求不是有效的 JSON")),
    }
}

async fn perform_bulk<T: Send + 'static>(
    run: impl FnOnce() -> Result<T, &'static str> + Send + 'static,
) -> Result<T, PricingCommandRejection> {
    tokio::task::spawn_blocking(run)
        .await
        .map_err(|error| {
            tracing::error!(%error, "Pricing batch worker failed");
            unavailable_bulk("批量操作结果未知，请重新读取定价后核对")
        })?
        .map_err(unavailable_bulk)
}

fn invalid_bulk(message: &'static str) -> PricingCommandRejection {
    PricingCommandRejection::new(error_response(message, StatusCode::BAD_REQUEST))
}

fn unavailable_bulk(message: &'static str) -> PricingCommandRejection {
    PricingCommandRejection::new(error_response(message, StatusCode::SERVICE_UNAVAILABLE))
}

async fn audit_price_rows(
    state: &AppState,
    headers: &HeaderMap,
    rows: &[ListingRowResult],
    action: &str,
) {
    let admin_id = admin_id_from_session(state, headers).await;
    for row in rows {
        if let Some((before, after)) = &row.applied {
            record_audit(
                state,
                &admin_id,
                action,
                &after.model_name,
                serde_json::to_value(before).ok(),
                serde_json::to_value(after).ok(),
            );
        }
    }
}

fn bulk_response<'a>(
    rows: &impl serde::Serialize,
    statuses: impl Iterator<Item = &'a ListingStatus>,
    version: Option<u8>,
) -> Response {
    let mut applied = 0usize;
    let mut unchanged = 0usize;
    let mut total = 0usize;
    let mut storage_unknown = false;
    for status in statuses {
        total += 1;
        match status {
            ListingStatus::Applied => applied += 1,
            ListingStatus::Unchanged => unchanged += 1,
            ListingStatus::StorageUnknown => storage_unknown = true,
            _ => {}
        }
    }
    let complete = applied + unchanged == total;
    let status = if complete {
        "complete"
    } else if storage_unknown {
        "storage_unknown"
    } else if applied > 0 {
        "partial"
    } else {
        "not_applied"
    };
    let mut data =
        json!({ "status": status, "applied": applied, "unchanged": unchanged, "rows": rows });
    if let Some(version) = version {
        data["capability_version"] = json!(version);
    }
    Json(json!({ "success": complete, "data": data })).into_response()
}

/// 删除模型定价
pub async fn handle_delete_pricing(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(model_name): Path<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    match state.pricing_store.delete_price(&model_name) {
        Ok(removed) => {
            let canonical = removed
                .as_ref()
                .map_or(model_name.trim(), |p| &p.model_name);
            let before = removed.as_ref().and_then(|p| serde_json::to_value(p).ok());
            let admin_id = admin_id_from_session(&state, &headers).await;
            record_audit(&state, &admin_id, "price.remove", canonical, before, None);
            Ok(Json(json!({ "success": true, "data": null })))
        }
        Err(e) => Err(error_response(
            &format!("Failed to delete pricing: {e}"),
            price_write_status(&e),
        )),
    }
}

// ── 冲突售价解析 / 回退 ──────────────────────────────────────────────

fn conflict_error_response(error: PriceConflictError) -> (StatusCode, Json<Value>) {
    match error {
        PriceConflictError::Invalid(message) => error_response(&message, StatusCode::BAD_REQUEST),
        PriceConflictError::Conflict(message) => error_response(&message, StatusCode::CONFLICT),
        PriceConflictError::Internal(error) => {
            tracing::error!(%error, "Price conflict operation failed");
            error_response(
                &format!("处理冲突定价失败：{error}"),
                StatusCode::INTERNAL_SERVER_ERROR,
            )
        }
    }
}

/// GET /api/pricing/conflicts（admin）
///
/// 按前端 `pricingNameKey`（trim + ASCII 小写）分组返回所有重复定价记录，
/// 只读展示分类、差异字段、完整原始行与 CAS 快照；不猜价、不自动删除。
pub async fn handle_list_pricing_conflicts(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let conflicts = state
        .pricing_store
        .list_price_conflicts()
        .map_err(|error| {
            tracing::error!(%error, "Failed to list pricing conflicts");
            error_response(
                &format!("读取冲突定价失败：{error}"),
                StatusCode::INTERNAL_SERVER_ERROR,
            )
        })?;
    Ok(Json(json!({
        "success": true,
        "data": { "conflicts": conflicts },
    })))
}

/// POST /api/pricing/conflicts/resolve（admin）
///
/// 写锁内校验完整原始行快照 SHA 与精确 `keep_model_name`，只精确删除同组
/// 其余物理 key；审计在任何删除生效前必须落盘，否则回滚（fail closed）。
pub async fn handle_resolve_pricing_conflict(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(request): Json<ResolvePriceConflictRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let admin_id = admin_id_from_session(&state, &headers).await;
    let log_store = state.log_store.clone();
    let view = state
        .pricing_store
        .resolve_price_conflict(request, move |audit| {
            write_conflict_audit(&log_store.audits, &admin_id, audit)
        })
        .map_err(conflict_error_response)?;
    Ok(Json(json!({ "success": true, "data": view })))
}

/// POST /api/pricing/conflicts/rollback（admin）
///
/// 依据指定的 `price.conflict.resolve` 审计恢复已删除的物理记录；当前同名
/// 组必须严格等于解析后的 kept 行且快照 SHA 匹配，否则 409 且不写。
pub async fn handle_rollback_pricing_conflict(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(request): Json<RollbackPriceConflictRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    if request.audit_id.trim().is_empty()
        || request.audit_id.len() > 128
        || request.audit_id.chars().any(char::is_control)
    {
        return Err(error_response("无效的 audit_id", StatusCode::BAD_REQUEST));
    }
    if !valid_snapshot_sha256(&request.expected_snapshot_sha256) {
        return Err(error_response(
            "expected_snapshot_sha256 必须是 64 位十六进制 SHA-256",
            StatusCode::BAD_REQUEST,
        ));
    }
    let audit = state
        .log_store
        .audits
        .find_by_id(&request.audit_id)
        .map_err(|error| {
            tracing::error!(%error, "Failed to read pricing conflict audit");
            error_response(
                &format!("读取审计记录失败：{error}"),
                StatusCode::INTERNAL_SERVER_ERROR,
            )
        })?
        .ok_or_else(|| error_response("未找到对应的冲突解析审计记录", StatusCode::NOT_FOUND))?;
    let record = parse_resolve_audit(&audit.action, &audit.target, audit.after.as_deref())
        .map_err(conflict_error_response)?;
    let admin_id = admin_id_from_session(&state, &headers).await;
    let log_store = state.log_store.clone();
    let view = state
        .pricing_store
        .rollback_price_conflict(request, record, move |audit| {
            write_conflict_audit(&log_store.audits, &admin_id, audit)
        })
        .map_err(conflict_error_response)?;
    Ok(Json(json!({ "success": true, "data": view })))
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

/// 试算门禁的拒绝原因（纯判定结果；HTTP 状态/文案映射在 handler）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum EstimateGateRejection {
    /// 运营隐藏（按「不存在」处理，不泄漏存在性与价格）。
    Hidden,
    /// 分组白名单不允许。
    NotAllowed,
    /// 无定价条目（数据面 403 `model_not_priced`）。
    NotPriced,
    /// 已下架（数据面 403 `model_not_listed`）。
    NotListed,
    /// 有价但无渠道/别名承载（悬空定价，不报价）。
    NotDeclared,
}

/// 试算门禁纯函数（审计 PP-12）：入参是各步查询结果，判定顺序与数据面一致
/// （hidden → 分组 → 定价/上架 → 承载），`None` = 全部通过。
///
/// `listed`：`None` = 无定价条目；`Some(bool)` = 有定价条目的上下架状态。
/// 抽成不依赖 `AppState` 的纯函数后，组合语义可单测穷举，不再只有源码断言。
pub(crate) fn estimate_gate_rejection(
    hidden: bool,
    allowed: bool,
    listed: Option<bool>,
    declared: bool,
) -> Option<EstimateGateRejection> {
    if hidden {
        return Some(EstimateGateRejection::Hidden);
    }
    if !allowed {
        return Some(EstimateGateRejection::NotAllowed);
    }
    match listed {
        None => return Some(EstimateGateRejection::NotPriced),
        Some(false) => return Some(EstimateGateRejection::NotListed),
        Some(true) => {}
    }
    if !declared {
        return Some(EstimateGateRejection::NotDeclared);
    }
    None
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

    // ── 试算门禁（审计 must-fix #2 / PP-12）─────────────────────────
    // 与数据面同判据，已下架 / 悬空定价 / 组外模型不再报价。判定顺序：
    // hidden（按「不存在」处理，不泄漏存在性）→ 分组白名单 → 定价/上下架
    // → 承载。组合语义抽在纯函数 `estimate_gate_rejection` 里，单测穷举。
    let price_entry = state.pricing_store.get_price(&body.model);
    let declared = super::super::openai::model_declared_by_channel(&state, &body.model)
        || state.model_mapper.is_active(&body.model);
    let rejection = estimate_gate_rejection(
        state.model_metadata.is_hidden(&body.model),
        state
            .user_group_store
            .allows_model(&body.group, &body.model),
        price_entry.as_ref().map(|p| p.listed),
        declared,
    );
    match rejection {
        None => {}
        // hidden / 悬空：与清单/详情一致按「不存在」处理，不泄漏存在性与价格。
        Some(EstimateGateRejection::Hidden | EstimateGateRejection::NotDeclared) => {
            return Err(error_response(
                &format!("Model '{}' not found in pricing catalog", body.model),
                StatusCode::NOT_FOUND,
            ));
        }
        Some(EstimateGateRejection::NotAllowed) => {
            return Err(error_response(
                &format!(
                    "Model '{}' is not allowed for group '{}'",
                    body.model, body.group
                ),
                StatusCode::FORBIDDEN,
            ));
        }
        // 定价门禁：未定价 403 `model_not_priced`、已下架 403 `model_not_listed`
        // （复用数据面同一错误构造，状态码与错误码逐字一致）。两次查询之间
        // 无竞态窗口；即便管理面并发改价，也按数据面同款错误拒绝。
        Some(EstimateGateRejection::NotPriced | EstimateGateRejection::NotListed) => {
            return match super::super::openai::ensure_model_priced(&state, &body.model) {
                Err(err) => Err(err),
                Ok(()) => Err(error_response(
                    &format!("Model '{}' is not available for pricing", body.model),
                    StatusCode::FORBIDDEN,
                )),
            };
        }
    }

    let price = match price_entry {
        Some(p) => p,
        None => {
            // 门禁已保证有价；保留防御分支，防止未来门禁被改动后直接 panic。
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

    // The historical cost fields are a raw model estimate, not an account charge.
    // Only quote the signed-in account; an administrator can still simulate other groups
    // using the existing fields, but that is not the price of the administrator's account.
    // An empty bound-user group falls back to a specific API key's group on the
    // data plane; no key was selected here, so the account price cannot be known.
    let account_quote = if !user.group.is_empty() && body.group == user.group {
        super::super::openai::quote_catalog_scenario(
            &state,
            &price,
            &body.group,
            user_billing_mode_of(&state, &user.id) == "count",
            &user.id,
            input_tokens,
            output_tokens,
        )
    } else {
        None
    };
    Ok(Json(cost_estimate_response(
        &body,
        (input_tokens, output_tokens, token_source),
        &price,
        cost,
        cost_quoted,
        account_quote,
    )))
}

fn cost_estimate_response(
    body: &CostEstimateRequest,
    (input_tokens, output_tokens, token_source): (u64, u64, &str),
    price: &ModelPrice,
    cost_cny: f64,
    cost_quoted: i64,
    account_quote: Option<super::super::openai::CatalogAccountQuote>,
) -> Value {
    json!({
        "success": true,
        "data": {
            "model": body.model,
            "input_tokens": input_tokens,
            "output_tokens": output_tokens,
            "token_source": token_source,
            "account_quote": account_quote,
            "group": body.group,
            "cost_cny": cost_cny,
            // Deprecated: retain the historical CNY value under its old name.
            "cost_usd": cost_cny,
            "cost_quoted": cost_quoted,
            "pricing": {
                "input_price": price.input_price,
                "output_price": price.output_price,
                "cache_price": price.cache_price,
                "price_type": price.price_type,
            }
        }
    })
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
    fn tagged_listing_bodies_do_not_fall_back_to_default_price_writes() {
        for invalid in [
            r#"{"model_name":"m","listed":false,"listing_changes":null}"#,
            r#"{"listing_changes":[],"model_name":"m"}"#,
            r#"{"listing_changes":42}"#,
            r#"{"listing_changes":[],"listing_changes":[]}"#,
            r#"{"listing_changes":[{"model":"m","expected":{"model_name":"other","model_name":"m"},"listed":false}]}"#,
        ] {
            assert_eq!(
                identify_price_command(invalid.as_bytes()),
                PricingCommand::Listing
            );
            assert!(serde_json::from_str::<ListingBatchWire>(invalid).is_err());
        }
        let incomplete: ListingBatchWire = serde_json::from_str(
            r#"{"listing_changes":[{"model":"m","expected":{"model_name":"m"},"listed":false}]}"#,
        )
        .unwrap();
        assert!(incomplete.into_changes().is_err());
        assert_eq!(
            identify_price_command(br#"{"model_name":"m","listed":false}"#),
            PricingCommand::Single
        );

        let expected = ModelPrice::new("m", 1.0, 2.0);
        let complete: ListingBatchWire = serde_json::from_value(json!({
            "listing_changes": [{"model": "m", "expected": &expected, "listed": false}]
        }))
        .unwrap();
        assert_eq!(complete.into_changes().unwrap()[0].expected, expected);
    }

    #[test]
    fn price_and_ratio_commands_require_explicit_version_and_exact_patch_fields() {
        assert_eq!(
            identify_price_command(br#"{"model_name":"m","base_price_changes":1e999}"#),
            PricingCommand::InvalidBody
        );
        assert_eq!(
            identify_price_command(br#"{"base_price_changes":[],"model_ratio_changes":[]}"#),
            PricingCommand::InvalidBatch
        );
        assert_eq!(
            identify_price_command(br#"{"capability_version":2,"model_name":"m"}"#),
            PricingCommand::InvalidBatch
        );

        let expected = ModelPrice::new("m", 1.0, 2.0);
        let valid = json!({
            "capability_version": 2,
            "base_price_changes": [{"model": "m", "expected": &expected, "patch": {"cache_price": null}}]
        });
        let parsed: BasePriceBatchWire = serde_json::from_value(valid.clone()).unwrap();
        let items = parsed.into_changes().unwrap();
        assert_eq!(items[0].expected, expected);
        assert_eq!(items[0].cache_price, Some(None));
        assert!(items[0].input_price.is_none());

        let mut wrong_version = valid.clone();
        wrong_version["capability_version"] = json!(1);
        let parsed: BasePriceBatchWire = serde_json::from_value(wrong_version).unwrap();
        assert!(parsed.into_changes().is_err());
        for patch in [
            json!({"input_price": null}),
            json!({"listed": true}),
            json!({"unknown": 1}),
        ] {
            let mut invalid = valid.clone();
            invalid["base_price_changes"][0]["patch"] = patch;
            assert!(serde_json::from_value::<BasePriceBatchWire>(invalid).is_err());
        }
        for invalid in [
            r#"{"capability_version":2,"model_ratio_changes":[{"model":"m","value":2}]}"#,
            r#"{"capability_version":2,"model_ratio_changes":[{"model":"m","expected":2}]}"#,
            r#"{"capability_version":2,"model_ratio_changes":[],"group_ratio":{"g":2}}"#,
        ] {
            assert_eq!(
                identify_price_command(invalid.as_bytes()),
                PricingCommand::ModelRatio
            );
            assert!(serde_json::from_str::<ModelRatioBatchWire>(invalid).is_err());
        }
        let parsed: ModelRatioBatchWire = serde_json::from_str(
            r#"{"capability_version":2,"model_ratio_changes":[{"model":"m","expected":null,"value":2}]}"#,
        ).unwrap();
        assert_eq!(parsed.into_changes().unwrap()[0].expected, None);
    }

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
    fn cost_estimate_reports_cny_without_changing_legacy_value_or_quota() {
        let req = CostEstimateRequest {
            model: "public-test-alias".to_string(),
            messages: None,
            input_tokens: Some(1_000_000),
            output_tokens: Some(500_000),
            group: "default".to_string(),
        };
        let dir = TempDir::new().unwrap();
        let store = PricingStore::new(Arc::new(FileStore::new(dir.path().to_path_buf())));
        let price = ModelPrice::new("public-test-alias", 3.0, 4.0);
        store.upsert_price(price.clone()).unwrap();
        let usage = resolve_estimate_tokens(&req).unwrap();
        let cost_cny = store
            .calculate_cost(&req.model, usage.0, usage.1, &req.group)
            .unwrap();
        assert_eq!(cost_cny, 5.0);

        // The quota field is independent of the currency field and retains
        // its previous wire value. No FX rate is involved.
        let response = cost_estimate_response(&req, usage, &price, cost_cny, 1000, None);
        assert_eq!(response["success"], true);
        let data = &response["data"];
        assert_eq!(data["cost_cny"], 5.0);
        assert_eq!(data["cost_usd"], data["cost_cny"]);
        assert_eq!(data["cost_quoted"], 1000);
        assert_eq!(data["pricing"]["input_price"], 3.0);
        assert_eq!(data["model"], "public-test-alias");
        assert_eq!(data["token_source"], "explicit");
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
        // PP-01：每行携带模型倍率（未配置 → 1.0，实付价 = 基准 × 倍率 × 组倍率）。
        assert_eq!(a["model_ratio"], json!(1.0));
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

        // 顶层结构：currencies / currencies_configured / user_group /
        // user_group_ratio / user_billing_mode 齐备
        assert!(payload["data"]["currencies"].is_object());
        assert!(
            payload["data"]["currencies_configured"].is_object(),
            "PP-10：必须下发汇率的「已配置」标记"
        );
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
            // 数据面同源签名：`model_declared_by_channel(state, model)` 现为 2 参
            // （账号池维度的第三参已随主体瘦身移除）。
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
    /// PP-03：legacy `/api/prices` 也必须走共享合并函数，不得直落
    /// `to_model_price()`（绕过 canonical / validate / official 三态 / listed）。
    #[test]
    fn pricing_write_entrances_use_canonical_name() {
        const SRC: &str = include_str!("pricing.rs");
        const MANAGE_SRC: &str = include_str!("model_manage.rs");
        const LEGACY_SRC: &str = include_str!("legacy.rs");
        let needle = concat!("edit_pr", "ice(");
        assert!(
            SRC.contains(needle),
            "POST /api/pricing 写入口必须归一存储键（大小写不敏感命中）"
        );
        assert!(
            MANAGE_SRC.contains(needle),
            "POST /api/models/price 写入口必须归一存储键（大小写不敏感命中）"
        );
        // legacy 三个写入口：必须走共享合并函数（内部含 canonical / validate /
        // official 三态 / listed 与 created_at 保留），且不再直接构造落盘条目。
        assert!(
            LEGACY_SRC.contains(concat!("apply_price_", "request(")),
            "legacy /api/prices 写入口必须走共享 apply_price_request"
        );
        assert!(
            !LEGACY_SRC.contains(concat!("to_model_", "price()")),
            "legacy /api/prices 不得绕过共享合并逻辑直接 to_model_price()"
        );
    }

    /// 官方价三态接线：所有写入口都必须用三态反序列化 + 三态合并
    /// （缺键保留旧值、显式 null 清空）。
    ///
    /// `admin/pricing.rs` 的 `merge_price_entry` 同时服务 `/api/pricing`、
    /// legacy `/api/prices` 与 `/api/models/price`，因此 model_manage 侧只需
    /// 出现共享合并调用（三态逻辑收口在 pricing.rs，不重复实现）；legacy 复用
    /// `PriceRequest`（三态反序列化在 pricing.rs），只要求走共享合并。
    #[test]
    fn official_price_fields_are_tri_state_on_both_write_entrances() {
        const SRC: &str = include_str!("pricing.rs");
        const MANAGE_SRC: &str = include_str!("model_manage.rs");
        const LEGACY_SRC: &str = include_str!("legacy.rs");
        // 请求体定义处必须三态反序列化（legacy 复用 pricing.rs 的 PriceRequest）。
        for (name, src) in [
            ("admin/pricing.rs", SRC),
            ("admin/model_manage.rs", MANAGE_SRC),
        ] {
            assert!(
                src.contains(concat!("deserialize_with = \"deserialize_tri_", "state\"")),
                "{name}: official_* 必须用三态反序列化（缺键 ≠ 清空）"
            );
        }
        assert!(
            SRC.contains(concat!("merge_tri_", "state(")),
            "admin/pricing.rs: 共享合并函数必须做三态合并（缺键保留旧值）"
        );
        for (name, src) in [
            ("admin/model_manage.rs", MANAGE_SRC),
            ("admin/legacy.rs", LEGACY_SRC),
        ] {
            assert!(
                src.contains(concat!("merge_price_", "entry("))
                    || src.contains(concat!("apply_price_", "request(")),
                "{name}: official_* 必须走共享三态合并（merge_price_entry / apply_price_request）"
            );
        }
    }

    /// PP-01 行为级契约：每行必须携带 `model_ratio`（实付价 = 基准 × 模型
    /// 倍率 × 组倍率）。计费侧 `calculate_cost` 乘的是同一个值，页面与实扣
    /// 对齐的最低要求就是把它下发出去。
    #[test]
    fn public_pricing_exposes_model_ratio_for_effective_price() {
        let pricing = public_pricing_store();
        let metadata = public_metadata_registry();
        let exchange = ExchangeRateService::new();
        let mut ratios = RatioConfig::default();
        ratios.model_ratio.insert("ratio-2".to_string(), 2.0);
        pricing.update_ratios(ratios).unwrap();
        pricing
            .upsert_price(ModelPrice::new("ratio-2", 1.0, 2.0))
            .unwrap();
        pricing
            .upsert_price(ModelPrice::new("ratio-default", 1.0, 2.0))
            .unwrap();

        let models = aggregated(&[("ratio-2", None), ("ratio-default", None)]);
        // 普通用户 + 管理员两个视角都下发（管理员据此在编辑表单预填倍率）。
        for include_unlisted in [false, true] {
            let payload = build_public_pricing(
                &pricing,
                &metadata,
                &exchange,
                models.clone(),
                "token",
                "default",
                None,
                include_unlisted,
            );
            let out = payload["data"]["models"].as_array().unwrap();
            let row = |name: &str| out.iter().find(|m| m["model_name"] == json!(name)).unwrap();
            assert_eq!(
                row("ratio-2")["model_ratio"],
                json!(2.0),
                "倍率 2 必须原样下发（否则客户看到实付价差 2 倍）"
            );
            assert_eq!(
                row("ratio-default")["model_ratio"],
                json!(1.0),
                "未配置倍率 → 缺省 1.0"
            );
        }

        // 未定价行（管理员视角）：无价可算 → null（前端按 1.0 降级）。
        let admin = build_public_pricing(
            &pricing,
            &metadata,
            &exchange,
            aggregated(&[("ratio-unpriced", None)]),
            "token",
            "default",
            None,
            true,
        );
        assert_eq!(
            admin["data"]["models"][0]["model_ratio"],
            Value::Null,
            "未定价行没有可算的实付价 → model_ratio = null"
        );
    }

    #[test]
    fn public_pricing_uses_the_sale_rows_spelling_for_legacy_ratio_collisions() {
        let dir = TempDir::new().unwrap();
        let backing = Arc::new(FileStore::new(dir.path().to_path_buf()));
        let pricing = PricingStore::new(Arc::clone(&backing));
        pricing
            .upsert_price(ModelPrice::new("Public-Name", 1.0, 2.0))
            .unwrap();
        let mut legacy = RatioConfig::default();
        legacy.model_ratio.insert("Public-Name".to_owned(), 2.0);
        legacy.model_ratio.insert("public-name".to_owned(), 3.0);
        // Normal writes reject such collisions; load a persisted legacy configuration.
        backing.put("ratio_config", &legacy).unwrap();
        pricing.load().unwrap();
        for name in ["public-name", "PUBLIC-NAME"] {
            let payload = build_public_pricing(
                &pricing,
                &public_metadata_registry(),
                &ExchangeRateService::new(),
                aggregated(&[(name, None)]),
                "token",
                "default",
                None,
                false,
            );
            let row = &payload["data"]["models"][0];
            assert_eq!(row["model_name"], json!(name));
            assert_eq!(row["model_ratio"], json!(2.0));
        }
    }

    /// PP-02 数据用例（与 fe 的桩对齐）：count 型模型在 **token 套餐**用户
    /// 视角仍是同一份数据，但顶层 `user_billing_mode = "token"` 必须准确 ——
    /// 前端据此把「按次价」标注为不适用，避免把 count_price 当成 token 用户
    /// 的实付价（e2e 桩 `per-call-model` 的反例）。
    #[test]
    fn public_pricing_count_model_for_token_user_keeps_both_prices() {
        let pricing = public_pricing_store();
        let metadata = public_metadata_registry();
        let exchange = ExchangeRateService::new();

        let mut count_model = ModelPrice::new("per-call-model", 0.5, 0.0);
        count_model.price_type = "count".to_string();
        count_model.count_price = Some(0.25);
        pricing.upsert_price(count_model).unwrap();

        let payload = build_public_pricing(
            &pricing,
            &metadata,
            &exchange,
            aggregated(&[("per-call-model", None)]),
            "token",
            "default",
            None,
            false,
        );
        assert_eq!(payload["data"]["user_billing_mode"], json!("token"));
        let row = &payload["data"]["models"][0];
        // token 套餐用户按 input_price/次 扣费 → 按量价必须可见且非零。
        assert_eq!(row["price_type"], json!("count"));
        assert_eq!(row["input_price"], json!(0.5));
        // 按次套餐价同时下发（前端对 token 用户标注「按次价不适用」）。
        assert_eq!(row["count_price"], json!(0.25));
        assert_eq!(row["effective_count_price"], json!(0.25));
    }

    /// PP-10：`currencies_configured` 区分「显式配置」与「7.3 兜底」——
    /// 新部署 Settings 不再把兜底值误判成已配置。
    #[test]
    fn public_pricing_currencies_configured_flags() {
        let pricing = public_pricing_store();
        let metadata = public_metadata_registry();
        let exchange = ExchangeRateService::new();

        // 未配置任何汇率：CNY 走 7.3 兜底 → configured = false；USD 恒 true。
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
        let configured = payload["data"]["currencies_configured"]
            .as_object()
            .unwrap();
        assert_eq!(configured.get("USD"), Some(&json!(true)));
        assert_eq!(
            configured.get("CNY"),
            Some(&json!(false)),
            "未配置时 CNY 是兜底值，不得标为已配置"
        );
        assert_eq!(configured.get("EUR"), Some(&json!(false)));
        // 兜底值本身仍按旧契约下发（7.3），不破坏现有消费者。
        assert!(payload["data"]["currencies"]["CNY"].as_f64().unwrap() > 0.0);

        // 显式配置后 → true。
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
        assert_eq!(payload["data"]["currencies_configured"]["CNY"], json!(true));
        assert_eq!(payload["data"]["currencies"]["CNY"], json!(7.2));
    }

    /// PP-03 行为级回归：legacy `/api/prices` 的请求体（`PriceRequest`）经
    /// 共享合并后 —— 缺键 `listed` 不得把已下架模型重新上架、缺键
    /// `official_*` 不得清空、`created_at` 保留、大小写变体归一。
    #[test]
    fn apply_price_request_preserves_legacy_protections() {
        let pricing = public_pricing_store();
        let mut old = ModelPrice::new("GLM-5.3", 1.0, 2.0);
        old.listed = false;
        old.created_at = 1_700_000_000;
        old.official_input_price = Some(8.0);
        old.official_output_price = Some(16.0);
        pricing.upsert_price(old).unwrap();

        // legacy 客户端常见形态：只带价格，不带 listed / official。
        let body: PriceRequest = serde_json::from_value(json!({
            "model_name": "glm-5.3",
            "input_price": 1.5,
            "output_price": 3.0,
        }))
        .unwrap();
        let (_, merged) = apply_price_request(&pricing, &body).unwrap();
        assert_eq!(merged.model_name, "GLM-5.3", "大小写变体沿用首次存储键");
        assert!(!merged.listed, "缺键 listed 不得把已下架模型重新上架");
        assert_eq!(
            merged.official_input_price,
            Some(8.0),
            "缺键 official 保留旧值"
        );
        assert_eq!(merged.official_output_price, Some(16.0));
        assert_eq!(merged.created_at, 1_700_000_000, "创建时间不得重置");
        assert_eq!(merged.input_price, 1.5);

        // 显式 null 仍然清空（三态语义不被合并函数破坏）。
        let cleared: PriceRequest = serde_json::from_value(json!({
            "model_name": "GLM-5.3",
            "input_price": 1.5,
            "output_price": 3.0,
            "official_input_price": null,
            "listed": true,
        }))
        .unwrap();
        let (_, merged) = apply_price_request(&pricing, &cleared).unwrap();
        assert_eq!(merged.official_input_price, None, "显式 null = 清空");
        assert!(merged.listed, "显式 listed=true = 重新上架");

        // 非法价格在 legacy 入口同样被拒（此前可静默落盘负数/NaN）。
        let invalid: PriceRequest = serde_json::from_value(json!({
            "model_name": "glm-5.3",
            "input_price": -1.0,
            "output_price": 3.0,
        }))
        .unwrap();
        assert!(
            apply_price_request(&pricing, &invalid).is_err(),
            "legacy 写入口必须做数值校验"
        );
    }

    /// PP-12：试算门禁纯函数的顺序与组合语义（hidden 最先，避免泄漏存在性；
    /// 定价/上架先于承载，错误码与数据面一致）。
    #[test]
    fn estimate_gate_rejection_orders_customer_checks() {
        use EstimateGateRejection::*;
        // 全通过
        assert_eq!(estimate_gate_rejection(false, true, Some(true), true), None);
        // 各单点拒绝
        assert_eq!(
            estimate_gate_rejection(true, true, Some(true), true),
            Some(Hidden)
        );
        assert_eq!(
            estimate_gate_rejection(false, false, Some(true), true),
            Some(NotAllowed)
        );
        assert_eq!(
            estimate_gate_rejection(false, true, None, true),
            Some(NotPriced)
        );
        assert_eq!(
            estimate_gate_rejection(false, true, Some(false), true),
            Some(NotListed)
        );
        assert_eq!(
            estimate_gate_rejection(false, true, Some(true), false),
            Some(NotDeclared)
        );
        // 顺序：hidden > 分组 > 定价 > 承载
        assert_eq!(
            estimate_gate_rejection(true, false, None, false),
            Some(Hidden),
            "hidden 必须最先判定（不泄漏存在性）"
        );
        assert_eq!(
            estimate_gate_rejection(false, false, None, false),
            Some(NotAllowed),
            "分组先于定价"
        );
        assert_eq!(
            estimate_gate_rejection(false, true, Some(false), false),
            Some(NotListed),
            "定价/上架先于承载"
        );
    }

    /// 模型广场增量字段：vendor / tags / endpoints / max_output_tokens /
    /// square_state 都来自真实元信息与定价状态，且旧字段语义不变。
    #[test]
    fn public_pricing_exposes_vendor_tags_endpoints_and_square_state() {
        let pricing = public_pricing_store();
        let metadata = public_metadata_registry();
        let exchange = ExchangeRateService::new();

        pricing
            .upsert_price(ModelPrice::new("gpt-chat", 0.1, 0.2))
            .unwrap();
        pricing
            .upsert_price(ModelPrice::new("embed-model", 0.01, 0.0))
            .unwrap();
        let mut unlisted = ModelPrice::new("unlisted-model", 1.0, 2.0);
        unlisted.listed = false;
        pricing.upsert_price(unlisted).unwrap();

        let mut chat_meta = public_meta("openai", Some(128_000), &["chat", "vision"], None);
        chat_meta.max_output_tokens = Some(16_384);
        chat_meta.reasoning_levels = vec!["low".to_string(), "high".to_string()];
        metadata
            .set_override("gpt-chat".to_string(), chat_meta)
            .unwrap();
        metadata
            .set_override(
                "embed-model".to_string(),
                public_meta("openai", Some(8_192), &["embedding"], None),
            )
            .unwrap();
        metadata
            .set_override(
                "unpriced-model".to_string(),
                public_meta("acme", None, &["image"], None),
            )
            .unwrap();

        let models = aggregated(&[
            ("gpt-chat", None),
            ("embed-model", None),
            ("unlisted-model", None),
            ("unpriced-model", None),
        ]);

        // 管理员视图：可见 / 下架 / 未定价三态都在，增量字段齐全。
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
        let find = |name: &str| {
            rows.iter()
                .find(|row| row["model_name"] == json!(name))
                .unwrap_or_else(|| panic!("缺少 {name}"))
        };

        let chat = find("gpt-chat");
        assert_eq!(chat["vendor"], json!("openai"));
        assert_eq!(chat["tags"], json!(["chat", "vision", "reasoning"]));
        assert_eq!(
            chat["endpoints"],
            json!(["/v1/chat/completions", "/v1/messages", "/v1/responses"])
        );
        assert_eq!(chat["max_output_tokens"], json!(16_384));
        assert_eq!(chat["square_state"], json!("visible"));
        assert!(
            chat.get("owned_by").is_none(),
            "仍不得输出 owned_by（只输出 vendor）"
        );

        let embed = find("embed-model");
        assert_eq!(embed["tags"], json!(["embedding"]));
        assert_eq!(embed["endpoints"], json!(["/v1/embeddings"]));

        assert_eq!(find("unlisted-model")["square_state"], json!("unlisted"));
        let unpriced = find("unpriced-model");
        assert_eq!(unpriced["square_state"], json!("unpriced"));
        assert_eq!(unpriced["vendor"], json!("acme"));
        assert_eq!(
            unpriced["endpoints"],
            json!(["/v1/images/generations", "/v1/images/edits"])
        );

        // 客户视图：只有上架有价的模型，square_state 恒为 visible。
        let customer = build_public_pricing(
            &pricing, &metadata, &exchange, models, "token", "default", None, false,
        );
        let names: Vec<&str> = customer["data"]["models"]
            .as_array()
            .unwrap()
            .iter()
            .map(|row| row["model_name"].as_str().unwrap())
            .collect();
        assert_eq!(names, vec!["embed-model", "gpt-chat"]);
        assert!(customer["data"]["models"]
            .as_array()
            .unwrap()
            .iter()
            .all(|row| row["square_state"] == json!("visible")));
    }

    /// 公开定价的 `model_order` 由设置 + 真实用量计算，只含当前可见模型名，
    /// 且不随响应下发任何用量数值。
    #[test]
    fn public_pricing_model_order_follows_square_setting_and_visibility() {
        let pricing = public_pricing_store();
        let metadata = public_metadata_registry();
        let exchange = ExchangeRateService::new();
        for name in ["alpha", "beta", "gamma"] {
            pricing
                .upsert_price(ModelPrice::new(name, 0.1, 0.2))
                .unwrap();
        }
        let models = aggregated(&[("alpha", None), ("beta", None), ("gamma", None)]);
        let usage = vec![
            ModelUsageTotal {
                model_name: "alpha".to_string(),
                requests: 10,
                tokens: 100,
            },
            ModelUsageTotal {
                model_name: "beta".to_string(),
                requests: 20,
                tokens: 500,
            },
            ModelUsageTotal {
                model_name: "gamma".to_string(),
                requests: 5,
                tokens: 50,
            },
            // 不在可见集合里的模型（例如已下架）不得进任何排序列表。
            ModelUsageTotal {
                model_name: "ghost".to_string(),
                requests: 9_999,
                tokens: 9_999_999,
            },
        ];

        let manual = ModelSquareSetting {
            sort_mode: "manual".to_string(),
            sort_metric: "tokens".to_string(),
            sort_days: 7,
            sort_models: vec!["gamma".to_string()],
        };
        let payload = build_public_pricing_with_square(
            &pricing,
            &metadata,
            &exchange,
            models.clone(),
            "token",
            "default",
            None,
            false,
            &manual,
            &usage,
        );
        assert_eq!(
            payload["data"]["model_order"]["recommended"],
            json!(["gamma"])
        );
        assert_eq!(
            payload["data"]["model_order"]["tokens"],
            json!(["beta", "alpha", "gamma"])
        );
        assert_eq!(
            payload["data"]["model_order"]["requests"],
            json!(["beta", "alpha", "gamma"])
        );
        assert!(
            !payload["data"]["model_order"]["tokens"]
                .as_array()
                .unwrap()
                .iter()
                .any(|name| name.as_str() == Some("ghost")),
            "不可见模型不得进排序"
        );

        let usage_mode = ModelSquareSetting {
            sort_mode: "usage".to_string(),
            sort_metric: "tokens".to_string(),
            sort_days: 1,
            sort_models: Vec::new(),
        };
        let payload = build_public_pricing_with_square(
            &pricing,
            &metadata,
            &exchange,
            models,
            "token",
            "default",
            None,
            false,
            &usage_mode,
            &usage,
        );
        assert_eq!(
            payload["data"]["model_order"]["recommended"],
            json!(["beta", "alpha", "gamma"])
        );

        // 旧入口（不带排序参数）仍输出空 `model_order`，字段存在、向后兼容。
        let legacy = build_public_pricing(
            &pricing,
            &metadata,
            &exchange,
            aggregated(&[("alpha", None)]),
            "token",
            "default",
            None,
            false,
        );
        assert_eq!(
            legacy["data"]["model_order"],
            json!({ "recommended": [], "requests": [], "tokens": [] })
        );
    }
}
