//! 模型定价目录 — per-model 输入/输出分别计价 + 全局/分组倍率。
//!
//! 参照 new-api pricing.go 的数据模型（ModelName/ModelRatio/ModelPrice/CompletionRatio/
//! EnableGroup）与 controller/pricing.go 的定价目录设计。
//!
//! 计费公式（存储单位：CNY / 百万 token）：
//!   cost_cny = (input_tokens * input_price + output_tokens * output_price) / 1e6
//!              * model_ratio(model) * group_ratio(group)
//!   quota    = cost_cny * quota_per_yuan()   // 1 元 = quota_per_yuan 额度，无汇率因子
//! price_type=token 按 token 计价；price_type=count 按次计价（input_price 即每次价格，CNY）。
//!
//! 历史沿革：2026-12 前存储单位是「USD / 1K token」，且 `usd_to_cny_rate()` 恒 1.0
//! （从未持久化），旧数字实际一直被 1:1 当人民币计费。重标定只做单位换算
//! （每 1K → 每百万，×1000），绝对扣费不变；USD→CNY 汇率从此**只用于展示**。

use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;

use crate::storage::FileStore;
use tracing::error;

// ── 阶段3：Router 高级功能子模块 ─────────────────────────────────────
//
// 参照 burncloud `crates/router/src/` 对应文件，在 AIGX 单 crate 内以子模块形式实现。
// 各模块自包含、可独立测试，由调用方按需集成。
pub(crate) mod bulk_read;
pub(crate) mod conflicts;
pub mod exchange_rate;
pub(crate) mod listing_batch;
pub mod peak;
pub mod perf;
pub mod price_sync;
pub mod square;

/// 默认兑换倍率：1 元 = 200 额度（可被 `[epay] price` 覆盖）。
pub const DEFAULT_QUOTA_PER_YUAN: f64 = 200.0;

/// 生效的兑换倍率（进程级快照，热路径零锁读取）。
///
/// 语义：`1 元 = quota_per_yuan 额度`，**同时**决定
/// ①充值到账（`amount × rate`）；②模型人民币定价折算（`cost_cny × rate`）；
/// ③前端「额度↔元」展示。运维在「系统设置 → 计费 → 易支付配置」改
/// `price` 后，`ConfigManager::save` 会同步这里，热生效、无需重启。
static QUOTA_PER_YUAN_BITS: AtomicU64 = AtomicU64::new(DEFAULT_QUOTA_PER_YUAN.to_bits());

/// 当前生效的兑换倍率（1 元 = ? 额度）。
pub fn quota_per_yuan() -> f64 {
    f64::from_bits(QUOTA_PER_YUAN_BITS.load(Ordering::Relaxed))
}

/// 更新兑换倍率快照；非法值（<=0/NaN/∞）忽略，保持上一次有效值。
pub fn set_quota_per_yuan(rate: f64) {
    if rate.is_finite() && rate > 0.0 {
        QUOTA_PER_YUAN_BITS.store(rate.to_bits(), Ordering::Relaxed);
    }
}

/// 人民币成本 → 额度（向上取整，最低 1）。
///
/// 模型定价目录的单价单位已是 **CNY / 百万 token**，账户与展示也以人民币结算：
/// `quota = cost_cny × rate(1 元 = ? 额度)`。`rate` 默认 200。
///
/// **不再乘 USD→CNY 汇率**：单价本身已是人民币；`exchange_rate::usd_to_cny_rate()`
/// 仅用于展示层（把 CNY 价折算成 USD 视图），不参与扣费。旧实现（USD/1K + fx×rate）
/// 在 fx 恒 1.0 时等价于 `cost_cny × rate`，故重标定后扣费绝对值不变。
pub fn cny_cost_to_quota(cost_cny: f64) -> i64 {
    (cost_cny * quota_per_yuan() + 0.999999) as i64
}

/// 内置工具名（与 new-api `dto.BuildInTool*` 对齐）
pub const TOOL_WEB_SEARCH: &str = "web_search";
pub const TOOL_WEB_SEARCH_PREVIEW: &str = "web_search_preview";
pub const TOOL_FILE_SEARCH: &str = "file_search";
pub const TOOL_GOOGLE_SEARCH: &str = "google_search";
pub const TOOL_IMAGE_GENERATION: &str = "image_generation";

// ── ModelPrice ──────────────────────────────────────────────────────

/// 单模型定价条目。
///
/// 单位：**CNY（人民币）/ 百万 token**。`price_type == "count"` 时 `input_price`
/// 是每次调用的 CNY 价（`output_price`/`cache_price` 不参与计费）。
///
/// 双计价：`count_price` 是「客户套餐按次计费时」使用的 CNY/次 单价，与
/// `price_type` 正交——一个模型可以同时有 token 价（`input/output_price`）与
/// 按次价（`count_price`）。客户走哪套由**其当前套餐 `billing_mode`** 决定：
/// count 套餐且 `count_price` 已配 → 按次价；否则回退全局固定额度。
///
/// 历史：2026-12 前是「USD / 1K token」。重标定由启动迁移 `×1000` 完成
/// （见 [`MIGRATION_FLAG_KEY`]），绝对扣费不变。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ModelPrice {
    /// 模型名（唯一键）
    pub model_name: String,
    /// 输入 token 每百万价格（CNY）
    #[serde(default)]
    pub input_price: f64,
    /// 输出 token 每百万价格（CNY）
    #[serde(default)]
    pub output_price: f64,
    /// 缓存 token 每百万价格（可选，CNY）
    #[serde(default)]
    pub cache_price: Option<f64>,
    /// 按次价：**CNY / 次**（可选）。`None` = 未配置按次价。
    ///
    /// 仅用于「客户当前套餐 `billing_mode=count`」的扣费：有值则按
    /// `count_price × model_ratio × group_ratio × quota_per_yuan()` 扣，
    /// 无值则回退全局 `billing_flat_quota()`（保持改造前行为）。
    /// **token 套餐计费完全不受本字段影响**（向后兼容铁律）。
    #[serde(default)]
    pub count_price: Option<f64>,
    /// 计价类型：token（按量）或 count（按次）
    #[serde(default = "default_price_type")]
    pub price_type: String,
    /// 官方输入价：**CNY / 百万 token**（可选）。仅用于客户视角「官方价 vs 本站价」
    /// 对比展示（如折扣徽标）；**不参与任何扣费**。`None` = 未配置官方价。
    #[serde(default)]
    pub official_input_price: Option<f64>,
    /// 官方输出价：**CNY / 百万 token**（可选，同上仅展示）。
    #[serde(default)]
    pub official_output_price: Option<f64>,
    /// 官方缓存价：**CNY / 百万 token**（可选，同上仅展示）。
    #[serde(default)]
    pub official_cache_price: Option<f64>,
    /// 是否上架：`false` = 下架（不对外展示、不可用）。默认 `true`，旧数据全视为上架。
    ///
    /// 向后兼容：反序列化缺该键 → `true`。**不影响 token/count 计费逻辑**，
    /// 仅在公开定价出口做「下架不展示」过滤。
    #[serde(default = "default_true")]
    pub listed: bool,
    #[serde(default)]
    pub created_at: i64,
    #[serde(default)]
    pub updated_at: i64,
}

fn default_price_type() -> String {
    "token".to_string()
}

/// `listed` 缺省值：旧数据（无该字段）一律视为上架。
fn default_true() -> bool {
    true
}

impl ModelPrice {
    pub fn new(model_name: impl Into<String>, input_price: f64, output_price: f64) -> Self {
        let now = chrono::Utc::now().timestamp();
        Self {
            model_name: model_name.into(),
            input_price,
            output_price,
            cache_price: None,
            count_price: None,
            price_type: "token".to_string(),
            official_input_price: None,
            official_output_price: None,
            official_cache_price: None,
            listed: true,
            created_at: now,
            updated_at: now,
        }
    }

    /// 计价方式是否为「免费」（`price_type == "free"`）。
    ///
    /// 免费是独立于 token/count 的第三态：模型在可用清单里可见（已有定价条目），
    /// 但任何调用都按 0 计费。与「未定价」（没有条目、被门禁排除）语义不同。
    pub fn is_free(&self) -> bool {
        self.price_type == "free"
    }
}

// ── RatioConfig ─────────────────────────────────────────────────────

/// 倍率配置 — 全局模型倍率 + 分组倍率。
///
/// 参照 new-api ratio_setting：model_ratio 控制模型整体计费倍率，
/// group_ratio 控制用户分组计费倍率，最终费用 = 基础费用 * model_ratio * group_ratio。
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct RatioConfig {
    /// 模型倍率：model_name -> ratio（缺省 1.0）
    #[serde(default)]
    pub model_ratio: HashMap<String, f64>,
    /// 分组倍率：group_name -> ratio（缺省 1.0）
    #[serde(default)]
    pub group_ratio: HashMap<String, f64>,
}

/// Expected and desired exact stored values. Null means absence, not zero.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RatioChange {
    #[serde(deserialize_with = "nullable_ratio")]
    pub expected: Option<f64>,
    #[serde(deserialize_with = "nullable_ratio")]
    pub value: Option<f64>,
}

fn nullable_ratio<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<f64>, D::Error> {
    Option::deserialize(deserializer)
}

#[derive(Debug, Deserialize, Default)]
#[serde(deny_unknown_fields)]
pub struct RatioPatch {
    #[serde(default)]
    pub model_ratio: HashMap<String, RatioChange>,
    #[serde(default)]
    pub group_ratio: HashMap<String, RatioChange>,
}

impl RatioPatch {
    pub fn validate(&self) -> Result<(), String> {
        if self.model_ratio.is_empty() && self.group_ratio.is_empty() {
            return Err("No ratio changes".to_owned());
        }
        for (name, change) in self.model_ratio.iter().chain(&self.group_ratio) {
            if name.trim().is_empty()
                || change
                    .value
                    .is_some_and(|value| !value.is_finite() || value < 0.0)
            {
                return Err(
                    "Ratio keys must be non-empty and values finite and non-negative".to_owned(),
                );
            }
        }
        Ok(())
    }
}

fn model_ratio_identity(name: &str) -> String {
    name.trim().to_ascii_lowercase()
}

fn unique_model_ratio_key<'a>(
    ratios: &'a HashMap<String, f64>,
    model: &str,
) -> Result<Option<&'a String>, PriceIdentityConflict> {
    let model = model.trim();
    let mut matches = ratios
        .keys()
        .filter(|name| name.trim().eq_ignore_ascii_case(model));
    let first = matches.next();
    if matches.next().is_some() {
        return Err(PriceIdentityConflict);
    }
    Ok(first)
}

impl RatioConfig {
    fn lookup_model_ratio(&self, model: &str) -> Result<Option<f64>, PriceIdentityConflict> {
        if model.trim().is_empty() {
            return Ok(None);
        }
        if let Some(value) = self.model_ratio.get(model) {
            return Ok(Some(*value));
        }
        Ok(unique_model_ratio_key(&self.model_ratio, model)?.map(|key| self.model_ratio[key]))
    }

    pub fn model_ratio(&self, model: &str) -> f64 {
        self.lookup_model_ratio(model).ok().flatten().unwrap_or(1.0)
    }

    /// 对外名优先；只有完全没有配置时才考虑上游兼容名。
    /// 历史歧义的非精确拼法不任意选择倍率，也不借用其它模型的倍率。
    #[cfg(test)]
    pub fn model_ratio_aliased(&self, requested: &str, upstream: &str) -> f64 {
        match self.lookup_model_ratio(requested) {
            Ok(Some(value)) => value,
            Ok(None) => self.model_ratio(upstream),
            Err(_) => 1.0,
        }
    }

    pub fn group_ratio(&self, group: &str) -> f64 {
        self.group_ratio.get(group).copied().unwrap_or(1.0)
    }

    /// 校验全部倍率值（P2-13：写入口统一把关）。
    ///
    /// 拒绝负数 / NaN / ±Inf：负数会让 `cost` 变负、`calculate_cost_quoted*`
    /// 的 `cost <= 0 → Ok(0)` 把模型变免费；超大值（`1e400` 解析为 inf）会让
    /// `as i64` 饱和成 `i64::MAX`，所有扣费恒失败。显式 0 允许（运营可明确
    /// 把某模型/分组设为免费档），但必须是有限值。
    pub fn validate(&self) -> Result<(), String> {
        let check = |scope: &str, key: &str, value: f64| -> Result<(), String> {
            if !value.is_finite() || value < 0.0 {
                return Err(format!(
                    "{scope}「{key}」的倍率必须是有限非负数，实际 {value}"
                ));
            }
            Ok(())
        };
        for (key, value) in &self.model_ratio {
            check("模型倍率", key, *value)?;
        }
        for (key, value) in &self.group_ratio {
            check("分组倍率", key, *value)?;
        }
        Ok(())
    }
}

// ── PricingError ────────────────────────────────────────────────────

/// 计费错误：模型未配置定价。
///
/// B09：原先无定价条目时静默按 0 计费（免费放行），未配置价格的模型
/// 会产生免费用量；现改为显式错误，由调用方前置拦截
/// （`openai.rs::ensure_model_priced`）或记录告警。
#[derive(Debug, thiserror::Error)]
#[error("no price configured for model: {0}")]
pub struct PricingError(pub String);

// ── PricingStore ────────────────────────────────────────────────────

/// 定价存储 — 管理 ModelPrice 目录与 RatioConfig 倍率配置。
///
/// ModelPrice 以 `price:{model_name}` 为 key 存储支持快速按模型查找；
/// RatioConfig 以单 key `ratio_config` 存储。
pub struct PricingStore {
    prices: RwLock<HashMap<String, ModelPrice>>,
    price_catalog_loaded: AtomicBool,
    ratios: RwLock<RatioConfig>,
    ratio_catalog_loaded: AtomicBool,
    ratio_storage_uncertain: AtomicBool,
    /// 工具价格表（tool_name 或 `tool_name:model_prefix*` -> $/1K calls）。
    /// 读路径按需解析，不做预计算索引（与 new-api 的原子索引对应，
    /// 但 AIGX 规模下线性查找足够）。
    tool_prices: RwLock<ToolPriceSnapshot>,
    store: Arc<FileStore>,
}

#[derive(Debug)]
pub(crate) struct PriceIdentityConflict;

impl std::fmt::Display for PriceIdentityConflict {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("定价目录存在冲突，请先核对存量记录")
    }
}

impl std::error::Error for PriceIdentityConflict {}

const RATIO_KEY: &str = "ratio_config";
/// 首次启动种子定价的标志位（见 `ensure_default_prices`）。
const PRICING_SEEDED_KEY: &str = "pricing_seeded";
/// 存储单位从「USD / 1K token」重标定为「CNY / 百万 token」的一次性迁移标志位。
///
/// 迁移内容：所有 `price:*` 条目的 input/output/cache 单价 ×1000（纯单位换算，
/// 绝对扣费不变）。幂等：置位后不再执行。**必须在 `ensure_default_prices` 之前**
/// 运行，否则新部署的种子会被迁移再放大 1000 倍。
pub const MIGRATION_FLAG_KEY: &str = "pricing_unit_cny_migrated";
/// 单位重标定倍数：每 1K → 每百万（纯单位换算；旧数字一直按 1:1 人民币计费，
/// 故不再乘 USD→CNY 汇率，扣费绝对值保持不变）。
const PRICE_UNIT_SCALE: f64 = 1000.0;
/// 工具价格存储键（JSON map: tool_name -> $/1K calls）。
const TOOL_PRICES_KEY: &str = "tool_price_setting.prices";

/// Raw restore must not bypass the catalog/ratio writers or reset their
/// initialization markers on a running installation.
pub(crate) fn is_sales_pricing_storage_key(key: &str) -> bool {
    key.starts_with("price:")
        || matches!(
            key,
            RATIO_KEY | TOOL_PRICES_KEY | PRICING_SEEDED_KEY | MIGRATION_FLAG_KEY
        )
}

/// 内置默认定价目录（单位：**CNY / 百万 token**）。
///
/// 仅作首次启动的种子数据，方便开箱即有参考价；管理员可在「定价倍率」
/// 页面任意增删改。价格为常见模型的近似公开价，非权威数据。
///
/// 数值 = 旧「USD/1K」口径 × 1000（见 [`PRICE_UNIT_SCALE`]）。例如旧
/// `glm-4.7-flash` 输入 0.0003 USD/1K → 现 0.3 CNY/百万，扣费绝对值不变。
///
/// 注意：**按次（count）条目不做 ×1000**。按次价的单位是「每次」而非「每 1K」，
/// 不随 1K→百万 变化；旧按次价（USD/次）在 fx=1.0 下即等价于 CNY/次，保持原值
/// 才能维持扣费不变（否则会放大 1000 倍）。
fn default_prices() -> Vec<ModelPrice> {
    let p =
        |m: &str, i: f64, o: f64| ModelPrice::new(m, i * PRICE_UNIT_SCALE, o * PRICE_UNIT_SCALE);
    let c = |m: &str, price: f64| {
        // 按次计价：单位是「每次」，不随 token 单位换算缩放（保持扣费不变）。
        let mut x = ModelPrice::new(m, price, 0.0);
        x.price_type = "count".to_string();
        x
    };
    vec![
        // 文本生成（对话 / 推理）
        p("glm-5.2", 0.0015, 0.0025),
        p("glm-4.7-flash", 0.0003, 0.0006),
        p("kimi-k2.7-code", 0.0004, 0.0009),
        p("kimi-k2.6", 0.0004, 0.0009),
        p("gemma-4-26b-a4b-it", 0.0002, 0.0004),
        p("nemotron-3-120b-a12b", 0.0002, 0.0004),
        p("gpt-oss-20b", 0.0002, 0.0004),
        p("gpt-oss-120b", 0.0002, 0.0004),
        p("llama-3.1-8b", 0.0001, 0.0001),
        p("llama-3.3-70b", 0.0002, 0.0002),
        p("llama-4-scout", 0.0002, 0.0004),
        p("llama-4-maverick", 0.0002, 0.0004),
        p("deepseek-r1-distill", 0.0002, 0.0004),
        p("deepseek-v3", 0.0003, 0.0006),
        p("deepseek-r1-distill-qwen-32b", 0.0002, 0.0004),
        p("qwen-2.5-72b", 0.0002, 0.0004),
        p("qwen-2.5-coder-32b", 0.0002, 0.0004),
        p("qwen-2.5-7b", 0.0001, 0.0002),
        p("qwen1.5-14b", 0.0001, 0.0002),
        p("qwen1.5-7b", 0.0001, 0.0002),
        p("mistral-7b", 0.0001, 0.0001),
        p("deepseek-coder-6.7b", 0.0001, 0.0002),
        p("llama-3.2-3b", 0.0001, 0.0001),
        p("llama-3.2-1b", 0.0001, 0.0001),
        p("codellama-34b", 0.0001, 0.0001),
        p("codellama-13b", 0.0001, 0.0001),
        p("codellama-7b", 0.0001, 0.0001),
        p("mixtral-8x7b", 0.0001, 0.0001),
        p("gemma-4", 0.0001, 0.0002),
        p("gemma-4-9b-it", 0.0001, 0.0002),
        p("gemma-4-27b-it", 0.0001, 0.0002),
        p("gemma-2-27b", 0.0001, 0.0002),
        p("gemma-2-9b", 0.0001, 0.0002),
        p("gemma-2-2b", 0.0001, 0.0002),
        p("phi-3-mini", 0.0001, 0.0001),
        p("phi-2", 0.0001, 0.0001),
        p("internlm2-7b", 0.0001, 0.0001),
        // 向量嵌入（按 token 计费）
        p("bge-m3", 0.0002, 0.0),
        p("bge-base-en-v1.5", 0.0002, 0.0),
        p("bge-large-en", 0.0002, 0.0),
        p("qwen3-embedding", 0.0002, 0.0),
        p("qwen3-embedding-0.6b", 0.0002, 0.0),
        p("embeddinggemma-300m", 0.0002, 0.0),
        // 多模态 / 图片生成（按次计价）
        c("llava-1.5", 0.0),
        c("llava-1.5-7b", 0.0),
        c("flux-1-schnell", 0.0),
        c("flux-1-dev", 0.0),
        c("sdxl", 0.0),
        // 语音识别（Whisper，按次计价）
        c("whisper", 0.0),
        c("whisper-1", 0.0),
        c("whisper-tiny-en", 0.0),
        c("whisper-large-v3-turbo", 0.0),
        // 视觉 / 语音合成（按次计价）
        c("moondream3.1-9B-A2B", 0.0),
        c("tts", 0.0),
    ]
}

impl PricingStore {
    pub fn new(store: Arc<FileStore>) -> Self {
        let s = Self {
            prices: RwLock::new(HashMap::new()),
            price_catalog_loaded: AtomicBool::new(false),
            ratios: RwLock::new(RatioConfig::default()),
            ratio_catalog_loaded: AtomicBool::new(false),
            ratio_storage_uncertain: AtomicBool::new(false),
            tool_prices: RwLock::new(ToolPriceSnapshot::default()),
            store,
        };
        if let Err(error) = s.load() {
            // A corrupt or unreadable catalog is not an empty catalog; never seed over it.
            tracing::error!(%error, "Unable to load pricing catalog");
            return s;
        }
        // 顺序敏感：先做单位重标定迁移（×1000），再种子默认价。
        // 新部署（空 store）：迁移无条目、置 flag → 种子写 CNY/百万口径；
        // 老部署（有旧条目、无 flag）：迁移 ×1000、置 flag → pricing_seeded 已置位，种子跳过。
        // 反过来会先把种子写进去、迁移再放大 1000 倍。
        s.migrate_price_units_to_cny_per_million();
        s.ensure_default_prices();
        s
    }

    /// 内置工具价格硬编码兜底（与 new-api `seedHardcodedToolPrices` 对齐）。
    fn hardcoded_tool_prices() -> HashMap<String, f64> {
        let mut m = HashMap::new();
        m.insert(TOOL_WEB_SEARCH.to_string(), 10.0);
        m.insert(TOOL_WEB_SEARCH_PREVIEW.to_string(), 10.0);
        m.insert(TOOL_FILE_SEARCH.to_string(), 2.5);
        m.insert(TOOL_GOOGLE_SEARCH.to_string(), 14.0);
        m.insert(TOOL_IMAGE_GENERATION.to_string(), 150.0);
        // 模型前缀覆盖（gpt-4o / gpt-4.1 系列的 web_search_preview 更高价）
        for prefix in ["gpt-4o", "gpt-4.1", "gpt-4o-mini", "gpt-4.1-mini"] {
            m.insert(format!("{TOOL_WEB_SEARCH_PREVIEW}:{prefix}*"), 25.0);
        }
        m
    }

    /// 首次启动种子内置默认定价目录。
    ///
    /// 仅当目录为空（尚无任何定价条目）且未打过种子标记时执行一次：
    /// 将 `default_prices()` 逐条 upsert 到存储并置位标记。标记落盘可保证
    /// 管理员之后删光所有定价也不会被重新种子（尊重管理员意图）。
    fn ensure_default_prices(&self) {
        // 目录非空 → 管理员已配置过，跳过
        if !self.prices.read().is_empty() {
            return;
        }
        // 已打过种子标记 → 尊重管理员删光定价的操作，跳过
        if self
            .store
            .get::<bool>(PRICING_SEEDED_KEY)
            .ok()
            .flatten()
            .unwrap_or(false)
        {
            return;
        }
        let mut seeded = 0;
        for price in default_prices() {
            if self.upsert_price(price).is_ok() {
                seeded += 1;
            }
        }
        if self.store.put(PRICING_SEEDED_KEY, &true).is_err() {
            error!("failed to persist pricing seed marker");
        }
        tracing::info!("Seeded default pricing catalog: {seeded} models");
    }

    /// 一次性迁移：把已有 `price:*` 条目从「USD / 1K token」重标定为
    /// 「CNY / 百万 token」。
    ///
    /// **按 price_type 区分**（关键）：
    /// - `token`（含缺省/未知）：`input/output/cache ×= 1000`（每 1K → 每百万，纯单位换算）。
    /// - `count`（按次）：单价是「CNY / 次」，**不随 token 单位变化，保持原值**
    ///   （否则按次扣费会被放大 1000 倍）。
    /// - `free`：价格字段计费时被忽略（恒 0），保持不动。
    ///
    /// 幂等：`MIGRATION_FLAG_KEY` 置位后直接返回，跑两次只乘一次。
    /// 测试环境（TempDir 空 store）天然无条目、无 flag → 迁移空转并置 flag，
    /// 之后 `ensure_default_prices` 正常种子。
    fn migrate_price_units_to_cny_per_million(&self) {
        if self
            .store
            .get::<bool>(MIGRATION_FLAG_KEY)
            .ok()
            .flatten()
            .unwrap_or(false)
        {
            return;
        }
        let mut migrated = 0usize;
        // 以内存中已加载的条目为源（`load` 已跑过），逐条重标定并落盘。
        let mut prices = self.prices.write();
        for (key, price) in prices.iter_mut() {
            let mut next = price.clone();
            // 只有 token 型（每 1K → 每百万）需要 ×1000；count/free 保持原值。
            let scale = if price.price_type == "token" {
                PRICE_UNIT_SCALE
            } else {
                1.0
            };
            if scale == 1.0 {
                continue; // count/free 无需改写
            }
            next.input_price *= scale;
            next.output_price *= scale;
            next.cache_price = next.cache_price.map(|p| p * scale);
            // 直接落盘 + 更新内存，不走 `upsert_price`（避免刷新 updated_at 语义、
            // 也避免再次校验 price_type——存量数据本就合法）。
            if let Err(e) = self.store.put(&format!("price:{key}"), &next) {
                error!(
                    "failed to persist migrated price for {}: {e}",
                    price.model_name
                );
                continue;
            }
            *price = next;
            migrated += 1;
        }
        if self.store.put(MIGRATION_FLAG_KEY, &true).is_err() {
            error!("failed to persist pricing unit migration flag");
        }
        if migrated > 0 {
            tracing::info!(
                "Migrated {migrated} price entries: USD/1K token -> CNY/million token (x{PRICE_UNIT_SCALE})"
            );
        }
    }

    /// 从存储加载定价与倍率
    pub fn load(&self) -> anyhow::Result<()> {
        // Keep the physical suffix so different records cannot overwrite one another
        // silently when legacy payload names disagree or are duplicated.
        let mut current = self.prices.write();
        // Reload and verified ratio CAS must share the ratio write lock.
        let mut current_ratios = self.ratios.write();
        self.price_catalog_loaded.store(false, Ordering::Relaxed);
        self.ratio_catalog_loaded.store(false, Ordering::Relaxed);
        let keys = self.store.list("price:")?;
        let mut prices = HashMap::with_capacity(keys.len());
        for key in &keys {
            if let Some((physical_name, price)) = key
                .strip_prefix("price:")
                .zip(self.store.get::<ModelPrice>(key)?)
            {
                prices.insert(physical_name.to_owned(), price);
            }
        }
        let ratios = self.store.get::<RatioConfig>(RATIO_KEY)?;
        let mut tool_prices = Self::hardcoded_tool_prices();
        if let Some(op) = self.store.get::<HashMap<String, f64>>(TOOL_PRICES_KEY)? {
            for (k, v) in op {
                if is_valid_tool_price(v) {
                    tool_prices.insert(k, v);
                }
            }
        }
        // An empty snapshot means the persisted key was verified absent, not
        // that an earlier read or parse error left the constructor defaults.
        *current_ratios = ratios.unwrap_or_default();
        self.ratio_storage_uncertain.store(false, Ordering::Relaxed);
        self.ratio_catalog_loaded.store(true, Ordering::Relaxed);
        *self.tool_prices.write() = ToolPriceSnapshot(Arc::new(tool_prices));
        *current = prices;
        self.price_catalog_loaded.store(true, Ordering::Relaxed);
        Ok(())
    }

    // ── 定价 CRUD ──────────────────────────────────────────────────

    /// 列出所有定价条目
    pub fn list_prices(&self) -> Vec<ModelPrice> {
        let mut all: Vec<ModelPrice> = self.prices.read().values().cloned().collect();
        all.sort_by(|a, b| a.model_name.cmp(&b.model_name));
        all
    }

    /// Read the legacy exact entry if it is sound. For non-exact names only
    /// one matching physical row may supply a price; never pick a winner by
    /// HashMap order. No reads rewrite historical charges or physical keys.
    pub fn get_price(&self, model: &str) -> Option<ModelPrice> {
        if model.trim().is_empty() {
            return None;
        }
        let prices = self.prices.read();
        if let Some(price) = prices.get(model).filter(|p| p.model_name == model) {
            return Some(price.clone());
        }
        Self::find_unique_price(&prices, model)
            .ok()
            .flatten()
            .map(|(_, price)| price.clone())
    }

    fn find_unique_price<'a>(
        prices: &'a HashMap<String, ModelPrice>,
        model: &str,
    ) -> anyhow::Result<Option<(&'a str, &'a ModelPrice)>> {
        let model = model.trim();
        anyhow::ensure!(!model.is_empty(), "模型名不能为空");
        let mut matches = prices.iter().filter(|(key, price)| {
            key.trim().eq_ignore_ascii_case(model)
                || price.model_name.trim().eq_ignore_ascii_case(model)
        });
        let Some((key, price)) = matches.next() else {
            return Ok(None);
        };
        if matches.next().is_some() || !key.trim().eq_ignore_ascii_case(price.model_name.trim()) {
            return Err(PriceIdentityConflict.into());
        }
        Ok(Some((key, price)))
    }

    /// 客户可用判定：**有定价条目且 `listed=true`**（未定价 / 已下架都 false）。
    ///
    /// 数据面门禁（`ensure_model_priced`）与客户清单过滤
    /// （`retain_customer_models` / `customer_visible`）共用这一个判据，保证「清单看不到 =
    /// 调用被拒」两侧不漂移。`listed` 语义见 [`ModelPrice::listed`]：
    /// 价格页下架（`listed=false`）= 从客户视角彻底关死（调用 403），
    /// 与模型管理里 per-provider 的家级开关（`model_rules`）是两个独立维度。
    pub fn is_available(&self, model: &str) -> bool {
        self.get_price(model).is_some_and(|p| p.listed)
    }

    /// 解析计价键：对外请求名优先，映射后上游名兜底。
    ///
    /// 定价目录按「对外模型名」全局唯一配置（模型管理页），但计费时模型名可能
    /// 已被渠道级映射改写。若按上游名找不到定价，回退对外名——否则映射场景
    /// 定价整体失效、请求被调用方按 0 计费（免费放行）。返回 `None` 表示两个
    /// 名字都未定价。
    ///
    /// 先完成对外名的精确及忽略大小写查找，再考虑兼容上游键。
    pub fn resolve_priced_name(&self, requested: &str, upstream: &str) -> Option<String> {
        self.get_price(requested)
            .or_else(|| self.get_price(upstream))
            .map(|p| p.model_name)
    }

    /// 新增/更新定价；模型身份、持久化与内存发布共用一把目录写锁。
    pub fn upsert_price(&self, price: ModelPrice) -> anyhow::Result<ModelPrice> {
        let model = price.model_name.clone();
        self.edit_price(&model, |_| price).map(|(_, next)| next)
    }

    /// Merge optional fields from the latest row without a read-then-write race.
    pub(crate) fn edit_price(
        &self,
        model: &str,
        edit: impl FnOnce(Option<&ModelPrice>) -> ModelPrice,
    ) -> anyhow::Result<(Option<ModelPrice>, ModelPrice)> {
        let mut prices = self.prices.write();
        anyhow::ensure!(
            self.price_catalog_loaded.load(Ordering::Relaxed),
            "定价目录未成功加载"
        );
        let existing = Self::find_unique_price(&prices, model)?;
        let key = existing.map_or_else(|| model.trim().to_owned(), |(key, _)| key.to_owned());
        let before = existing.map(|(_, price)| price.clone());
        let mut price = edit(before.as_ref());
        price.model_name = before
            .as_ref()
            .map_or_else(|| key.clone(), |previous| previous.model_name.clone());
        // Unknown price types must never silently fall through to token pricing.
        anyhow::ensure!(
            matches!(price.price_type.as_str(), "token" | "count" | "free"),
            "计价方式必须是 token、count 或 free（收到 {:?}）",
            price.price_type
        );
        let now = chrono::Utc::now().timestamp();
        if let Some(previous) = before.as_ref().filter(|p| p.created_at > 0) {
            price.created_at = previous.created_at;
        } else if price.created_at == 0 {
            price.created_at = now;
        }
        price.updated_at = now;
        self.store.put(&format!("price:{key}"), &price)?;
        prices.insert(key, price.clone());
        Ok((before, price))
    }

    /// Refuse to delete an ambiguous legacy group; removing only one row
    /// could expose another price or implicitly relist a model.
    pub fn delete_price(&self, model: &str) -> anyhow::Result<Option<ModelPrice>> {
        let mut prices = self.prices.write();
        anyhow::ensure!(
            self.price_catalog_loaded.load(Ordering::Relaxed),
            "定价目录未成功加载"
        );
        if let Some((key, _)) = Self::find_unique_price(&prices, model)? {
            let key = key.to_owned();
            self.store.delete(&format!("price:{key}"))?;
            return Ok(prices.remove(&key));
        }
        Ok(None)
    }

    // ── 倍率配置 ──────────────────────────────────────────────────

    /// 获取当前倍率配置
    pub fn get_ratios(&self) -> RatioConfig {
        self.ratios.read().clone()
    }

    /// V2 CAS and capability must not infer an absent override from defaults
    /// or a cached snapshot left behind after a failed reload.
    pub(crate) fn ratio_catalog_ready(&self) -> bool {
        self.loaded_ratio_config_is_valid(&self.ratios.read())
    }

    fn loaded_ratio_config_is_valid(&self, current: &RatioConfig) -> bool {
        self.ratio_catalog_loaded.load(Ordering::Relaxed)
            && !self.ratio_storage_uncertain.load(Ordering::Relaxed)
            && current.validate().is_ok()
    }

    /// 更新倍率配置
    ///
    /// P2-13：在任何写入/发布之前校验全部值（有限非负）——负数会把模型变
    /// 免费、Inf 会让扣费恒失败；坏值不落盘、不进内存。
    pub fn update_ratios(
        &self,
        mut ratios: RatioConfig,
    ) -> anyhow::Result<(RatioConfig, RatioConfig)> {
        let mut current = self.ratios.write();
        // Legacy PUT remains a replacement, but cannot destructively resolve
        // already-ambiguous identities or introduce a new duplicate.
        let mut prior: HashMap<String, Vec<&String>> = HashMap::new();
        for key in current.model_ratio.keys() {
            prior
                .entry(model_ratio_identity(key))
                .or_default()
                .push(key);
        }
        let mut seen = HashSet::with_capacity(ratios.model_ratio.len());
        let mut normalized = HashMap::with_capacity(ratios.model_ratio.len());
        for (key, value) in &ratios.model_ratio {
            let identity = model_ratio_identity(key);
            anyhow::ensure!(!identity.is_empty(), "模型倍率名称不能为空");
            if let Some(previous) = prior.get(&identity).filter(|keys| keys.len() > 1) {
                if !previous.contains(&key) || current.model_ratio.get(key) != Some(value) {
                    return Err(PriceIdentityConflict.into());
                }
                normalized.insert(key.clone(), *value);
                continue;
            }
            if !seen.insert(identity.clone()) {
                return Err(PriceIdentityConflict.into());
            }
            let physical_key = prior
                .get(&identity)
                .map_or_else(|| key.trim().to_owned(), |keys| keys[0].clone());
            normalized.insert(physical_key, *value);
        }
        for keys in prior.values().filter(|keys| keys.len() > 1) {
            if keys.iter().any(|key| !normalized.contains_key(*key)) {
                return Err(PriceIdentityConflict.into());
            }
        }
        ratios.model_ratio = normalized;
        let before = current.clone();
        let after = self.persist_ratios(&mut current, ratios)?;
        Ok((before, after))
    }

    /// A combined price/ratio update must refuse an existing ambiguous ratio
    /// before saving the associated price. The write checks again under lock.
    pub(crate) fn check_model_ratio_identity(&self, model: &str) -> anyhow::Result<()> {
        let ratios = self.ratios.read();
        anyhow::ensure!(
            !self.ratio_storage_uncertain.load(Ordering::Relaxed),
            "倍率写入结果待核实，请先重载目录"
        );
        unique_model_ratio_key(&ratios.model_ratio, model)?;
        Ok(())
    }

    pub(crate) fn set_model_ratio(&self, model: &str, value: Option<f64>) -> anyhow::Result<()> {
        anyhow::ensure!(!model.trim().is_empty(), "模型倍率名称不能为空");
        let mut current = self.ratios.write();
        anyhow::ensure!(
            !self.ratio_storage_uncertain.load(Ordering::Relaxed),
            "倍率写入结果待核实，请先重载目录"
        );
        let existing = unique_model_ratio_key(&current.model_ratio, model)?;
        if existing
            .and_then(|key| current.model_ratio.get(key))
            .copied()
            == value
        {
            return Ok(());
        }
        let key = existing.map_or_else(|| model.trim().to_owned(), |key| key.to_owned());
        let mut next = current.clone();
        if let Some(value) = value {
            next.model_ratio.insert(key, value);
        } else {
            next.model_ratio.remove(&key);
        }
        self.persist_ratios(&mut current, next)?;
        Ok(())
    }

    pub fn patch_ratios(
        &self,
        patch: &RatioPatch,
    ) -> anyhow::Result<Option<(RatioConfig, RatioConfig)>> {
        patch.validate().map_err(anyhow::Error::msg)?;
        let mut current = self.ratios.write();
        let before = current.clone();
        let mut next = before.clone();
        let mut model_changes = HashSet::with_capacity(patch.model_ratio.len());
        for key in patch.model_ratio.keys() {
            if !model_changes.insert(model_ratio_identity(key)) {
                return Err(PriceIdentityConflict.into());
            }
            unique_model_ratio_key(&before.model_ratio, key)?;
        }
        for (key, change) in &patch.model_ratio {
            let existing = unique_model_ratio_key(&before.model_ratio, key)?;
            if existing
                .and_then(|key| before.model_ratio.get(key))
                .copied()
                != change.expected
            {
                return Ok(None);
            }
            if let Some(value) = change.value {
                let key = existing.map_or_else(|| key.trim().to_owned(), |key| key.to_owned());
                next.model_ratio.insert(key, value);
            } else if let Some(key) = existing {
                next.model_ratio.remove(key);
            }
        }
        for (key, change) in &patch.group_ratio {
            if before.group_ratio.get(key).copied() != change.expected {
                return Ok(None);
            }
            if let Some(value) = change.value {
                next.group_ratio.insert(key.clone(), value);
            } else {
                next.group_ratio.remove(key);
            }
        }
        let after = self.persist_ratios(&mut current, next)?;
        Ok(Some((before, after)))
    }

    fn persist_ratios(
        &self,
        current: &mut RatioConfig,
        next: RatioConfig,
    ) -> anyhow::Result<RatioConfig> {
        next.validate().map_err(anyhow::Error::msg)?;
        anyhow::ensure!(
            !self.ratio_storage_uncertain.load(Ordering::Relaxed),
            "倍率写入结果待核实，请先重载目录"
        );
        if let Err(error) = self.store.put(RATIO_KEY, &next) {
            self.ratio_storage_uncertain.store(true, Ordering::Relaxed);
            return Err(error);
        }
        *current = next.clone();
        Ok(next)
    }

    // ── 计费计算 ──────────────────────────────────────────────────

    /// 计算单次请求费用。
    ///
    /// 公式（单价单位 CNY / 百万 token）：
    /// - price_type=token: (input * input_price + output * output_price) / 1e6 * model_ratio * group_ratio
    /// - price_type=count: input_price * model_ratio * group_ratio（按次计价，input_price 即每次价格）
    ///
    /// B09：无定价条目时返回 `Err(PricingError)` 而非静默按 0 计费——
    /// 未配置定价的模型若被放行调用将产生免费用量，调用方应前置拦截
    /// （见 `openai.rs::ensure_model_priced`）或对 Err 记告警日志。
    pub fn calculate_cost(
        &self,
        model: &str,
        input_tokens: u64,
        output_tokens: u64,
        group: &str,
    ) -> Result<f64, PricingError> {
        // 旧签名委托缓存感知版本（cached_tokens=0），保持全部旧调用点零改动
        self.calculate_cost_with_cache(model, input_tokens, output_tokens, 0, group)
    }

    /// 计算单次请求费用（缓存感知版）。
    ///
    /// 公式（单价单位 CNY / 百万 token）：
    /// - price_type=token: ((input - cached) * input_price + cached * cache_price + output * output_price) / 1e6 * model_ratio * group_ratio
    /// - price_type=count: input_price * model_ratio * group_ratio（按次计价，cached_tokens 不参与）
    ///
    /// cached_tokens 语义：**网关内部响应缓存命中**时，整个 prompt 按缓存读价格计费
    /// （cache_price 未配置时该部分为 0，即维持旧的命中免费行为）。
    /// 注意与上游侧 prompt 缓存（bridge UsageStats.cached_prompt_tokens）是两回事：
    /// 上游缓存折扣应由各 bridge 在解析 usage 时折算，不经过本方法。
    ///
    /// B09：无定价条目时返回 `Err(PricingError)` 而非静默按 0 计费——
    /// 未配置定价的模型若被放行调用将产生免费用量，调用方应前置拦截
    /// （见 `openai.rs::ensure_model_priced`）或对 Err 记告警日志。
    pub fn calculate_cost_with_cache(
        &self,
        model: &str,
        input_tokens: u64,
        output_tokens: u64,
        cached_tokens: u64,
        group: &str,
    ) -> Result<f64, PricingError> {
        self.cost_with_name(model, input_tokens, output_tokens, cached_tokens, group)
    }

    /// 计算单次请求费用（双名感知版）。
    ///
    /// 计价键经 `resolve_priced_name` 解析（对外名优先、上游名兜底），价格与
    /// 模型倍率使用同一个命中名，保证口径自洽。两个名字都未定价时返回
    /// `Err(PricingError(requested))`，与单名版一致由调用方处理。
    #[allow(dead_code)] // 预留/线表符号（见 main.rs 债务清单）
    pub fn calculate_cost_with_cache_aliased(
        &self,
        requested: &str,
        upstream: &str,
        input_tokens: u64,
        output_tokens: u64,
        cached_tokens: u64,
        group: &str,
    ) -> Result<f64, PricingError> {
        let name = self
            .resolve_priced_name(requested, upstream)
            .ok_or_else(|| PricingError(requested.to_string()))?;
        self.cost_with_name(&name, input_tokens, output_tokens, cached_tokens, group)
    }

    /// 按已解析的计价键计算费用（内部共用主体）。
    fn cost_with_name(
        &self,
        name: &str,
        input_tokens: u64,
        output_tokens: u64,
        cached_tokens: u64,
        group: &str,
    ) -> Result<f64, PricingError> {
        self.cost_with_name_inner(
            name,
            input_tokens,
            output_tokens,
            cached_tokens,
            group,
            false,
        )
    }

    /// 同 [`cost_with_name`]，但**上游提示缓存**口径：`cache_price` 未配置时
    /// 缓存 token 回退按 `input_price` 计费，而不是 0。
    ///
    /// ## 为什么需要第二个口径
    ///
    /// 缓存命中在这套系统里有两种截然不同的来源：
    ///
    /// 1. **网关内部响应缓存**（`state.response_cache`）—— 命中的请求根本
    ///    没消耗上游资源，整段 prompt 按「缓存读」计价；`cache_price` 未配置
    ///    时按 0 收，是**有意的免费**（升级兼容，见 openai.rs 的缓存命中分支）。
    /// 2. **上游提示缓存**（OpenAI `prompt_tokens_details.cached_tokens` /
    ///    Anthropic `cache_read_input_tokens`）—— 上游**确实处理了**这些 token，
    ///    只是单价更低。我方仍要付钱给上游，所以 `cache_price` 未配置时必须
    ///    回退按正价收，否则就是净亏损。
    ///
    /// 两条路径共用 `cached_tokens` 这个参数名，语义却相反；用一个 `bool`
    /// 显式区分，避免将来又有人「顺手合并」把免费语义泄漏到上游路径。
    fn cost_with_name_inner(
        &self,
        name: &str,
        input_tokens: u64,
        output_tokens: u64,
        cached_tokens: u64,
        group: &str,
        upstream_cache: bool,
    ) -> Result<f64, PricingError> {
        let price = self
            .get_price(name)
            .ok_or_else(|| PricingError(name.to_string()))?;
        let ratios = self.ratios.read();
        let model_ratio = ratios.model_ratio(name);
        let group_ratio = ratios.group_ratio(group);

        let base = if price.is_free() {
            // 计价方式=免费：无论 token 量/倍率如何，一律按 0 计（不产生费用）。
            0.0
        } else if price.price_type == "count" {
            price.input_price
        } else {
            // 命中计费的调用形态是 input=0, cached=prompt_tokens：
            // cached 表示「这 prompt_tokens 全部按缓存读价格计」，不受 input 数量钳制；
            // 仅当 cached 与 fresh 并存（上游部分缓存）时才做钳制防超收。
            let cached = if input_tokens == 0 {
                cached_tokens
            } else {
                cached_tokens.min(input_tokens)
            };
            let fresh = input_tokens.saturating_sub(cached);
            let cache_price = match price.cache_price {
                Some(p) => p,
                // 上游缓存：没配缓存价 → 按正价收（不白送）
                None if upstream_cache => price.input_price,
                // 网关内部缓存命中：维持旧语义（未配置 = 免费）
                None => 0.0,
            };
            (fresh as f64 * price.input_price
                + cached as f64 * cache_price
                + output_tokens as f64 * price.output_price)
                / 1_000_000.0
        };
        Ok(base * model_ratio * group_ratio)
    }

    /// 上游提示缓存的配额计费（双名感知，向上取整）。
    ///
    /// `cached_tokens` 是上游报告的**已缓存 prompt token 数**（属于
    /// `prompt_tokens` 的子集，不需要调用方另外相加）；`cache_price`
    /// 未配置时按正价计（见 [`cost_with_name_inner`] 的口径说明）。
    pub fn calculate_cost_quoted_upstream_cache(
        &self,
        requested: &str,
        upstream: &str,
        prompt_tokens: u64,
        completion_tokens: u64,
        cached_tokens: u64,
        group: &str,
    ) -> Result<i64, PricingError> {
        let name = self
            .resolve_priced_name(requested, upstream)
            .ok_or_else(|| PricingError(requested.to_string()))?;
        let cost = self.cost_with_name_inner(
            &name,
            prompt_tokens,
            completion_tokens,
            cached_tokens,
            group,
            true,
        )?;
        if cost <= 0.0 {
            return Ok(0);
        }
        // 配额单位是「额度」（1 元 = 200 额度）：单价已是人民币（CNY/百万），
        // 直接 `cost_cny × rate` 向上取整；不再乘 USD→CNY 汇率。
        Ok(cny_cost_to_quota(cost))
    }

    /// 计算费用并向上取整为 i64 配额（单位：额度，1 元 = 200 额度；避免浮点扣费）。
    pub fn calculate_cost_quoted(
        &self,
        model: &str,
        input_tokens: u64,
        output_tokens: u64,
        group: &str,
    ) -> Result<i64, PricingError> {
        self.calculate_cost_quoted_with_cache(model, input_tokens, output_tokens, 0, group)
    }

    /// 缓存感知版配额计费（向上取整为「分」，最低 1 额度）。
    pub fn calculate_cost_quoted_with_cache(
        &self,
        model: &str,
        input_tokens: u64,
        output_tokens: u64,
        cached_tokens: u64,
        group: &str,
    ) -> Result<i64, PricingError> {
        let cost = self.calculate_cost_with_cache(
            model,
            input_tokens,
            output_tokens,
            cached_tokens,
            group,
        )?;
        if cost <= 0.0 {
            return Ok(0);
        }
        // 向上取整，最低 1 额度。单价已是人民币（CNY/百万），直接折额度，无汇率因子。
        Ok(cny_cost_to_quota(cost))
    }

    /// 双名感知版配额计费（向上取整为「分」，最低 1 额度）。
    #[allow(dead_code)] // 预留/线表符号（见 main.rs 债务清单）
    pub fn calculate_cost_quoted_with_cache_aliased(
        &self,
        requested: &str,
        upstream: &str,
        input_tokens: u64,
        output_tokens: u64,
        cached_tokens: u64,
        group: &str,
    ) -> Result<i64, PricingError> {
        let cost = self.calculate_cost_with_cache_aliased(
            requested,
            upstream,
            input_tokens,
            output_tokens,
            cached_tokens,
            group,
        )?;
        if cost <= 0.0 {
            return Ok(0);
        }
        // 单价已是人民币（CNY/百万），直接折额度，无汇率因子。
        Ok(cny_cost_to_quota(cost))
    }

    // ── 工具价格表 ──────────────────────────────────────────────────

    /// Cheap immutable view: publishing a new table cannot reprice in-flight requests.
    pub(crate) fn tool_price_snapshot(&self) -> ToolPriceSnapshot {
        self.tool_prices.read().clone()
    }

    /// 更新工具价格表（覆盖式，与 new-api `LoadToolPricesFromJSONString` 对齐）。
    #[allow(dead_code)] // 预留/未接线（见 main.rs 债务清单）
    pub fn set_tool_prices(&self, prices: HashMap<String, f64>) -> anyhow::Result<()> {
        let mut merged = Self::hardcoded_tool_prices();
        for (k, v) in prices {
            if is_valid_tool_price(v) {
                merged.insert(k, v);
            }
        }
        self.store.put(TOOL_PRICES_KEY, &merged)?;
        *self.tool_prices.write() = ToolPriceSnapshot(Arc::new(merged));
        Ok(())
    }

    /// 计算工具按次调用附加费（配额单位：额度，向上取整）。
    ///
    /// 参照 new-api `calculateTextToolCallSurcharge`：
    ///   surcharge = Σ (price/1000 * count) * group_ratio，向上取整为「分」。
    /// 内置保留名按内置价计费；自定义函数名仅在显式配置了价格时计费。
    ///
    /// 工具价仍是「$/1K calls」口径（未随模型定价重标定），因此仍 /1000；
    /// 折算额度走 [`cny_cost_to_quota`]（无汇率因子，与模型计费同口径）。
    pub fn calculate_tool_surcharge(
        &self,
        tool_calls: &HashMap<String, u64>,
        model: &str,
        group: &str,
    ) -> i64 {
        let group_ratio = self.ratios.read().group_ratio(group);
        self.tool_price_snapshot()
            .surcharge(tool_calls, model, group_ratio, quota_per_yuan())
    }
}

#[derive(Clone, Default)]
pub(crate) struct ToolPriceSnapshot(Arc<HashMap<String, f64>>);

impl ToolPriceSnapshot {
    /// 获取工具价格（$/1K calls），未配置返回 0。
    ///
    /// 参照 new-api `GetToolPriceForModel` 查找规则：
    /// 1. `tool_name:model_prefix*` 最长前缀匹配模型；
    /// 2. `tool_name` 默认价；
    /// 3. 都没有 → 0。
    fn get_tool_price(&self, tool_name: &str, model: &str) -> f64 {
        let prices = &self.0;
        // 1) 默认价
        let default = prices.get(tool_name).copied().unwrap_or(0.0);
        // 2) 最长前缀覆盖（key 形如 `tool:prefix*`）
        let mut best: Option<f64> = None;
        let mut best_len = 0usize;
        let prefix_key = format!("{tool_name}:");
        for (k, v) in prices.iter() {
            let Some(rest) = k.strip_prefix(&prefix_key) else {
                continue;
            };
            let Some(prefix) = rest.strip_suffix('*') else {
                continue;
            };
            if !model.starts_with(prefix) {
                continue;
            }
            if prefix.len() > best_len {
                best_len = prefix.len();
                best = Some(*v);
            }
        }
        best.unwrap_or(default)
    }

    pub(crate) fn surcharge(
        &self,
        tool_calls: &ToolCallCounts,
        model: &str,
        group_ratio: f64,
        quota_rate: f64,
    ) -> i64 {
        let mut total = 0.0f64;
        for (name, count) in tool_calls {
            if *count == 0 {
                continue;
            }
            let price = self.get_tool_price(name, model);
            if price <= 0.0 || !price.is_finite() {
                continue;
            }
            total += price * (*count as f64) / 1000.0 * group_ratio;
        }
        if total <= 0.0 {
            0
        } else {
            (total * quota_rate + 0.999999) as i64
        }
    }
}

/// 工具价格是否合法（>=0 且非 NaN/Inf）。
fn is_valid_tool_price(price: f64) -> bool {
    price >= 0.0 && !price.is_nan() && !price.is_infinite()
}

/// 工具按次计费使用的内置/自定义工具调用计数表。
pub type ToolCallCounts = HashMap<String, u64>;

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn store() -> PricingStore {
        PricingStore::new(Arc::new(FileStore::new(
            TempDir::new().unwrap().path().to_path_buf(),
        )))
    }

    #[test]
    fn ratio_patch_preserves_unrelated_changes_and_rejects_an_entire_stale_batch() {
        let s = store();
        let baseline: RatioConfig = serde_json::from_value(serde_json::json!({
            "model_ratio": {"x": 2.0},
            "group_ratio": {"vip": 0.8}
        }))
        .unwrap();
        s.update_ratios(baseline).unwrap();
        s.set_model_ratio("unrelated", Some(3.0)).unwrap();
        let patch = serde_json::from_value(serde_json::json!({
            "model_ratio": {"x": {"expected": 2.0, "value": 0.0}},
            "group_ratio": {"vip": {"expected": 0.8, "value": null}}
        }))
        .unwrap();
        let (_, updated) = s.patch_ratios(&patch).unwrap().unwrap();
        assert_eq!(updated.model_ratio("x"), 0.0);
        assert_eq!(updated.model_ratio("unrelated"), 3.0);
        assert_eq!(updated.group_ratio("vip"), 1.0);
        let stale = serde_json::from_value(serde_json::json!({
            "model_ratio": {"x": {"expected": 0.0, "value": 1.0}},
            "group_ratio": {"vip": {"expected": 0.8, "value": 0.7}}
        }))
        .unwrap();
        assert!(s.patch_ratios(&stale).unwrap().is_none());
        assert_eq!(s.get_ratios().model_ratio("x"), 0.0);
        // Existing clients may still explicitly replace the full snapshot.
        s.update_ratios(RatioConfig::default()).unwrap();
        assert_eq!(s.get_ratios().model_ratio("unrelated"), 1.0);
    }

    #[test]
    fn model_ratio_writes_normalize_identity_but_keep_group_keys_exact() {
        let s = store();
        let baseline = RatioConfig {
            model_ratio: HashMap::from([("Case-Model".to_owned(), 2.0)]),
            group_ratio: HashMap::from([("Group".to_owned(), 3.0)]),
        };
        s.update_ratios(baseline).unwrap();

        let patch = |expected| RatioPatch {
            model_ratio: HashMap::from([(
                " CASE-model ".to_owned(),
                RatioChange {
                    expected,
                    value: Some(4.0),
                },
            )]),
            group_ratio: HashMap::from([(
                "group".to_owned(),
                RatioChange {
                    expected: None,
                    value: Some(5.0),
                },
            )]),
        };
        assert!(s.patch_ratios(&patch(None)).unwrap().is_none());
        assert_eq!(s.get_ratios().group_ratio("group"), 1.0);
        let (_, after) = s.patch_ratios(&patch(Some(2.0))).unwrap().unwrap();
        assert_eq!(
            after.model_ratio,
            HashMap::from([("Case-Model".to_owned(), 4.0)])
        );
        assert_eq!(after.model_ratio(" Case-Model "), 4.0);
        assert_eq!(after.group_ratio("Group"), 3.0);
        assert_eq!(after.group_ratio("group"), 5.0);
        assert_eq!(after.group_ratio(" Group "), 1.0);

        let (_, replaced) = s
            .update_ratios(RatioConfig {
                model_ratio: HashMap::from([(" case-model ".to_owned(), 6.0)]),
                group_ratio: after.group_ratio,
            })
            .unwrap();
        assert_eq!(
            replaced.model_ratio,
            HashMap::from([("Case-Model".to_owned(), 6.0)])
        );
        s.set_model_ratio("  case-MODEL  ", None).unwrap();
        assert!(s.get_ratios().model_ratio.is_empty());
        assert_eq!(s.get_ratios().group_ratio("Group"), 3.0);
    }

    #[test]
    fn ambiguous_legacy_model_ratios_preserve_exact_reads_and_reject_mutations() {
        let s = store();
        let old = RatioConfig {
            model_ratio: HashMap::from([
                ("Legacy".to_owned(), 2.0),
                ("legacy".to_owned(), 3.0),
                ("upstream".to_owned(), 7.0),
            ]),
            group_ratio: HashMap::new(),
        };
        s.store.put(RATIO_KEY, &old).unwrap();
        s.load().unwrap();
        let current = s.get_ratios();
        assert_eq!(current.model_ratio("Legacy"), 2.0);
        assert_eq!(current.model_ratio("legacy"), 3.0);
        assert_eq!(current.model_ratio("LEGACY"), 1.0);
        assert_eq!(current.model_ratio_aliased("LEGACY", "upstream"), 1.0);
        assert_eq!(current.model_ratio_aliased("unset", "upstream"), 7.0);

        assert!(s.check_model_ratio_identity("legacy").is_err());
        assert!(s.set_model_ratio(" Legacy ", None).is_err());
        let edit: RatioPatch = serde_json::from_str(
            r#"{"model_ratio":{"Legacy":{"expected":2,"value":4}},"group_ratio":{"New":{"expected":null,"value":2}}}"#,
        )
        .unwrap();
        assert!(s.patch_ratios(&edit).is_err());
        let duplicate_patch: RatioPatch = serde_json::from_str(
            r#"{"model_ratio":{"New":{"expected":null,"value":2}," new ":{"expected":null,"value":3}}}"#,
        )
        .unwrap();
        assert!(s.patch_ratios(&duplicate_patch).is_err());

        let mut destructive = old.clone();
        destructive.model_ratio.remove("legacy");
        assert!(s.update_ratios(destructive).is_err());
        let mut duplicate = old.clone();
        duplicate.model_ratio.insert("New".into(), 2.0);
        duplicate.model_ratio.insert(" new ".into(), 3.0);
        assert!(s.update_ratios(duplicate).is_err());
        assert_eq!(s.get_ratios().model_ratio, old.model_ratio);
        assert!(s.get_ratios().group_ratio.is_empty());

        let mut unrelated = old.clone();
        unrelated.group_ratio.insert("Group".into(), 3.0);
        s.update_ratios(unrelated).unwrap();
        let persisted = s.store.get::<RatioConfig>(RATIO_KEY).unwrap().unwrap();
        assert_eq!(persisted.model_ratio, old.model_ratio);
        assert_eq!(persisted.group_ratio("Group"), 3.0);
    }

    #[test]
    fn ratio_patch_requires_explicit_nullable_values() {
        for missing in [
            serde_json::json!({"expected": 1.0}),
            serde_json::json!({"value": 1.0}),
        ] {
            assert!(serde_json::from_value::<RatioChange>(missing).is_err());
        }
    }

    #[test]
    fn upsert_and_get() {
        let s = store();
        s.upsert_price(ModelPrice::new("gpt-4", 30.0, 60.0))
            .unwrap();
        let p = s.get_price("gpt-4").unwrap();
        assert_eq!(p.input_price, 30.0);
        assert_eq!(p.output_price, 60.0);
    }

    /// ★别名映射后的上游 target 未定价时，计费仍按对外 origin 名命中——
    /// 不会出现「映射到 target 后按 0 计费 = 免费用量」的漏洞。
    ///
    /// 计价口径（2026-12-12 用户硬要求）：**销售侧计价键 = 请求侧 alias 优先、
    /// target 兜底**；target 自身未定价是多 alias 场景的正常形态，不再导致
    /// 拒服/跳过渠道（入口仍要求 alias 已定价）。本测试钉住计价键解析口径。
    #[test]
    fn mapped_target_unpriced_still_bills_via_origin_name() {
        let s = store();
        s.upsert_price(ModelPrice::new("deepseek-v4.1-flash", 2.0, 4.0))
            .unwrap();
        // target 未定价
        assert!(s.get_price("sn-deepseek-v4-1-flash-1017").is_none());
        // 计价键：origin 优先（即便 upstream 未定价）
        assert_eq!(
            s.resolve_priced_name("deepseek-v4.1-flash", "sn-deepseek-v4-1-flash-1017")
                .as_deref(),
            Some("deepseek-v4.1-flash"),
            "origin 有价时必须按 origin 计费，不能落成 0"
        );
        // 反例：两个名字都未定价 → 计价键为空（调用方按未定价处理，不免费放行）
        assert!(s.resolve_priced_name("alias-x", "target-x").is_none());
        // target 单独有价（origin 未定价时上游名兜底）
        s.upsert_price(ModelPrice::new("target-y", 1.0, 1.0))
            .unwrap();
        assert_eq!(
            s.resolve_priced_name("alias-y", "target-y").as_deref(),
            Some("target-y")
        );
    }

    #[test]
    fn calculate_token_cost() {
        let s = store();
        s.upsert_price(ModelPrice::new("gpt-4", 30.0, 60.0))
            .unwrap();
        // 1000 in × 30/1e6 + 500 out × 60/1e6 = 0.03 + 0.03 = 0.06 CNY
        let cost = s.calculate_cost("gpt-4", 1000, 500, "default").unwrap();
        assert!((cost - 0.06).abs() < 1e-9);
    }

    #[test]
    fn cache_price_none_keeps_cached_free() {
        // cache_price 未配置时：cached 部分计 0（维持旧的命中免费行为）
        let s = store();
        s.upsert_price(ModelPrice::new("gpt-4", 30.0, 60.0))
            .unwrap();
        let cost = s
            .calculate_cost_with_cache("gpt-4", 0, 0, 1000, "default")
            .unwrap();
        assert!((cost - 0.0).abs() < 1e-9);
    }

    #[test]
    fn cache_price_some_charges_cached_tokens() {
        // 命中分支：input=0, cached=1000, output=0 → 1000 × 1.0/1e6 = 0.001 CNY
        let s = store();
        let mut p = ModelPrice::new("gpt-4", 30.0, 60.0);
        p.cache_price = Some(1.0);
        s.upsert_price(p).unwrap();
        let cost = s
            .calculate_cost_with_cache("gpt-4", 0, 0, 1000, "default")
            .unwrap();
        assert!((cost - 0.001).abs() < 1e-9);
        // 混合场景：fresh 500 + cached 500 → 500×30/1e6 + 500×1.0/1e6 = 0.0155
        let cost = s
            .calculate_cost_with_cache("gpt-4", 1000, 0, 500, "default")
            .unwrap();
        assert!((cost - 0.0155).abs() < 1e-9);
    }

    #[test]
    fn cache_price_count_type_unaffected() {
        // count 型计价不参与 cached_tokens
        let s = store();
        let mut p = ModelPrice::new("dall-e", 0.04, 0.0);
        p.price_type = "count".to_string();
        p.cache_price = Some(0.99);
        s.upsert_price(p).unwrap();
        let cost = s
            .calculate_cost_with_cache("dall-e", 999, 0, 999, "default")
            .unwrap();
        assert!((cost - 0.04).abs() < 1e-9);
    }

    #[test]
    fn legacy_calculate_cost_delegates_with_zero_cached() {
        // 旧签名 = 新签名 cached_tokens=0 的委托，回归保护
        let s = store();
        let mut p = ModelPrice::new("gpt-4", 30.0, 60.0);
        p.cache_price = Some(1.0);
        s.upsert_price(p).unwrap();
        let legacy = s.calculate_cost("gpt-4", 1000, 500, "default").unwrap();
        let with_cache = s
            .calculate_cost_with_cache("gpt-4", 1000, 500, 0, "default")
            .unwrap();
        assert!((legacy - with_cache).abs() < 1e-12);
    }

    #[test]
    fn calculate_with_ratios() {
        let s = store();
        s.upsert_price(ModelPrice::new("gpt-4", 30.0, 60.0))
            .unwrap();
        let mut ratios = RatioConfig::default();
        ratios.model_ratio.insert("gpt-4".to_string(), 2.0);
        ratios.group_ratio.insert("vip".to_string(), 0.5);
        s.update_ratios(ratios).unwrap();
        // 0.06 * 2.0 * 0.5 = 0.06
        let cost = s.calculate_cost("gpt-4", 1000, 500, "vip").unwrap();
        assert!((cost - 0.06).abs() < 1e-9);
    }

    /// P2-13：倍率写入口拒绝负数/NaN/Inf（负倍率会把模型变免费，Inf 会让
    /// 扣费恒失败）；显式 0 与正常值放行（反向对照），坏值不落盘。
    #[test]
    fn update_ratios_rejects_negative_or_non_finite() {
        let s = store();
        for bad in [-1.0, f64::NAN, f64::INFINITY] {
            let mut ratios = RatioConfig::default();
            ratios.model_ratio.insert("gpt-4".to_string(), bad);
            assert!(
                s.update_ratios(ratios).is_err(),
                "model_ratio={bad} 必须被拒绝"
            );
            let mut ratios = RatioConfig::default();
            ratios.group_ratio.insert("vip".to_string(), bad);
            assert!(
                s.update_ratios(ratios).is_err(),
                "group_ratio={bad} 必须被拒绝"
            );
        }
        // 反向对照：0（显式免费档）与正常正数放行
        let mut ok = RatioConfig::default();
        ok.model_ratio.insert("gpt-4".to_string(), 0.0);
        ok.group_ratio.insert("vip".to_string(), 1.5);
        assert!(s.update_ratios(ok).is_ok());
        // 坏值未落盘：读回仍是上一次合法配置
        let mut ratios = RatioConfig::default();
        ratios.model_ratio.insert("gpt-4".to_string(), -2.0);
        assert!(s.update_ratios(ratios).is_err());
        assert_eq!(s.get_ratios().model_ratio.get("gpt-4"), Some(&0.0));
    }

    #[test]
    fn count_pricing() {
        let s = store();
        let mut p = ModelPrice::new("dall-e", 0.04, 0.0);
        p.price_type = "count".to_string();
        s.upsert_price(p).unwrap();
        // 按次计价：input_price = 0.04
        let cost = s.calculate_cost("dall-e", 0, 0, "default").unwrap();
        assert!((cost - 0.04).abs() < 1e-9);
    }

    /// 向后兼容铁律：token 套餐计费与 `count_price` 是否配置无关。
    #[test]
    fn token_billing_unchanged() {
        let s = store();
        // 不配 count_price
        s.upsert_price(ModelPrice::new("m1", 30.0, 60.0)).unwrap();
        // 配 count_price
        let mut p = ModelPrice::new("m2", 30.0, 60.0);
        p.count_price = Some(99.0);
        s.upsert_price(p).unwrap();
        let c1 = s.calculate_cost("m1", 1000, 500, "default").unwrap();
        let c2 = s.calculate_cost("m2", 1000, 500, "default").unwrap();
        assert!((c1 - 0.06).abs() < 1e-9);
        assert!(
            (c1 - c2).abs() < 1e-12,
            "token 扣费不得受 count_price 影响：{c1} vs {c2}"
        );
        assert_eq!(
            s.calculate_cost_quoted("m1", 1000, 500, "default").unwrap(),
            s.calculate_cost_quoted("m2", 1000, 500, "default").unwrap(),
        );
    }

    /// count_price 默认 None：旧数据反序列化即 None，且 new 置 None。
    #[test]
    fn count_price_defaults_to_none() {
        assert!(ModelPrice::new("x", 1.0, 2.0).count_price.is_none());
        // 旧 JSON（无 count_price 字段）反序列化 → None
        let legacy: ModelPrice = serde_json::from_str(
            r#"{"model_name":"x","input_price":1.0,"output_price":2.0,"price_type":"token"}"#,
        )
        .unwrap();
        assert!(legacy.count_price.is_none());
    }

    /// 官方价与 listed 的向后兼容：旧 JSON（无这些键）反序列化 → None / true。
    #[test]
    fn official_and_listed_defaults_backward_compatible() {
        // new 的默认值
        let p = ModelPrice::new("x", 1.0, 2.0);
        assert!(p.official_input_price.is_none());
        assert!(p.official_output_price.is_none());
        assert!(p.official_cache_price.is_none());
        assert!(p.listed, "新建默认上架");
        // 旧 JSON 反序列化：缺键 → None / listed=true（旧数据全视为上架）
        let legacy: ModelPrice = serde_json::from_str(
            r#"{"model_name":"x","input_price":1.0,"output_price":2.0,"price_type":"token"}"#,
        )
        .unwrap();
        assert!(legacy.official_input_price.is_none());
        assert!(legacy.official_output_price.is_none());
        assert!(legacy.official_cache_price.is_none());
        assert!(legacy.listed, "缺 listed 键 → 默认上架（向后兼容）");
    }

    /// 客户可用判定：有价上架 true / 有价下架 false / 无价 false / 大小写兜底。
    #[test]
    fn is_available_joins_priced_and_listed() {
        let s = store();
        s.upsert_price(ModelPrice::new("listed-model", 1.0, 2.0))
            .unwrap();
        let mut delisted = ModelPrice::new("delisted-model", 1.0, 2.0);
        delisted.listed = false;
        s.upsert_price(delisted).unwrap();

        assert!(s.is_available("listed-model"), "有价且上架 → 可用");
        assert!(
            !s.is_available("delisted-model"),
            "有价但下架 → 不可用（调用 403）"
        );
        assert!(!s.is_available("unpriced-model"), "未定价 → 不可用");
        // 清单聚合输出 lowercase，定价键大小写不敏感兜底必须同样适用于 listed 判定
        assert!(
            s.is_available("LISTED-MODEL"),
            "大小写变体命中同一条（含 listed）"
        );
    }

    /// 写入口归一：大小写变体命中已存在条目时返回实际存储键；按归一后的键
    /// 写入不会产生第二条（审计 must-fix #3 的存储层不变量 —— 下架必须对
    /// 全部大小写变体生效，同一模型不得双价）。
    #[test]
    fn canonical_name_prevents_duplicate_case_variants() {
        let s = store();
        s.upsert_price(ModelPrice::new("GLM-5.3-Flash", 1.0, 2.0))
            .unwrap();
        assert_eq!(
            s.get_price("glm-5.3-flash").unwrap().model_name,
            "GLM-5.3-Flash"
        );
        assert_eq!(
            s.get_price("GLM-5.3-Flash").unwrap().model_name,
            "GLM-5.3-Flash"
        );
        assert!(s.get_price("never-seen").is_none());
        // 下架请求可传小写，由 store 更新原条目，不制造副本。
        let mut delisted = s.get_price("glm-5.3-flash").unwrap();
        delisted.model_name = "glm-5.3-flash".to_owned();
        delisted.listed = false;
        s.upsert_price(delisted).unwrap();
        // 存储里该模型只能有一条（store 可能在空库时种子默认价，故按名过滤
        // 而不是断言全表长度）。
        let prices = s.list_prices();
        let variants: Vec<&str> = prices
            .iter()
            .filter(|p| p.model_name.eq_ignore_ascii_case("glm-5.3-flash"))
            .map(|p| p.model_name.as_str())
            .collect();
        assert_eq!(
            variants,
            vec!["GLM-5.3-Flash"],
            "不得出现大小写副本双价（同一条目只保留首次写入的键）"
        );
        assert!(
            !s.is_available("GLM-5.3-Flash") && !s.is_available("glm-5.3-flash"),
            "下架必须对全部大小写变体生效"
        );
    }

    #[test]
    fn no_price_is_error() {
        // B09：无定价不再静默按 0 计费（免费放行），而是显式返回错误
        let s = store();
        assert!(s.calculate_cost("unknown", 1000, 1000, "default").is_err());
    }

    #[test]
    fn free_price_type_costs_zero() {
        // 计价方式=免费：即便 input/output/倍率给到非零，费用也恒为 0。
        let s = store();
        let mut p = ModelPrice::new("free-model", 0.5, 0.9); // 故意给非零单价
        p.price_type = "free".to_string();
        assert!(p.is_free());
        s.upsert_price(p).unwrap();
        // 免费模型**有定价条目**（因此会通过客户端清单的「已定价」门禁、保持可见），
        // 只是计费恒为 0 —— 这与「未定价」（get_price 为 None、被清单排除）不同。
        assert!(s.get_price("free-model").is_some());
        let mut ratios = RatioConfig::default();
        ratios.model_ratio.insert("free-model".to_string(), 3.0);
        ratios.group_ratio.insert("vip".to_string(), 2.0);
        s.update_ratios(ratios).unwrap();
        let cost = s
            .calculate_cost("free-model", 1_000_000, 1_000_000, "vip")
            .unwrap();
        assert!(
            (cost - 0.0).abs() < 1e-12,
            "free 模型费用必须为 0，实得 {cost}"
        );
        // 配额计费（向上取整）也是 0
        assert_eq!(
            s.calculate_cost_quoted("free-model", 1_000_000, 1_000_000, "vip")
                .unwrap(),
            0
        );
    }

    #[test]
    fn quoted_cost_is_in_cents_rounded_up() {
        let s = store();
        // 1k in + 1k out @ 1.5/百万 = 0.003 CNY → ×200 = 0.6 额度 → 向上取整 1 额度
        s.upsert_price(ModelPrice::new("cent", 1.5, 1.5)).unwrap();
        assert_eq!(
            s.calculate_cost_quoted("cent", 1000, 1000, "default")
                .unwrap(),
            1
        );
        // 1M+1M @ 500/百万 = 1000 CNY → ×200 = 200000 额度（不丢精度、不溢出）
        s.upsert_price(ModelPrice::new("bulk", 500.0, 500.0))
            .unwrap();
        assert_eq!(
            s.calculate_cost_quoted("bulk", 1_000_000, 1_000_000, "default")
                .unwrap(),
            200_000
        );
    }

    #[test]
    fn upsert_price_rejects_unknown_price_type() {
        // 拼错的计价方式必须在写入口被拒，不能静默落进 token 分支。
        let s = store();
        let mut p = ModelPrice::new("typo-model", 0.1, 0.2);
        p.price_type = "Free".to_string();
        assert!(s.upsert_price(p).is_err());
        assert!(s.get_price("typo-model").is_none());
    }

    #[test]
    fn price_lookup_falls_back_to_case_insensitive() {
        // 清单输出统一 lowercase，定价键保留管理页的原始大小写：
        // 两种写法必须能互相命中，否则模型会被误判「未定价」。
        let s = store();
        s.upsert_price(ModelPrice::new("GLM-5.3-Flash", 1.0, 2.0))
            .unwrap();
        assert!(s.get_price("glm-5.3-flash").is_some());
        assert_eq!(
            s.resolve_priced_name("glm-5.3-flash", "other-upstream")
                .as_deref(),
            Some("GLM-5.3-Flash"),
            "应返回实际存储键，供后续精确 get_price 命中"
        );
        // New writes update the unique original row and retain its display name.
        let saved = s
            .upsert_price(ModelPrice::new(" glm-5.3-flash ", 9.0, 9.0))
            .unwrap();
        assert_eq!(saved.model_name, "GLM-5.3-Flash");
        assert_eq!(s.get_price(" glm-5.3-flash ").unwrap().input_price, 9.0);
        assert_eq!(
            s.store.list("price:GLM-5.3-Flash").unwrap(),
            vec!["price:GLM-5.3-Flash"]
        );
        assert!(s.store.list("price:glm-5.3-flash").unwrap().is_empty());
        assert!(s.delete_price(" glm-5.3-flash ").unwrap().is_some());
        assert!(s.get_price("GLM-5.3-Flash").is_none());
        // 倍率查找同口径（否则清单 lowercase 会让按原大小写配置的倍率静默失效）
        let mut ratios = RatioConfig::default();
        ratios.model_ratio.insert("GLM-5.3-Flash".to_string(), 2.5);
        assert_eq!(ratios.model_ratio("glm-5.3-flash"), 2.5);
        assert_eq!(ratios.model_ratio_aliased("glm-5.3-flash", "upstream"), 2.5);
    }
    #[test]
    fn legacy_price_collisions_keep_exact_reads_but_refuse_guesses_edits_and_deletes() {
        let s = store();
        s.store
            .put("price:Legacy-X", &ModelPrice::new("Legacy-X", 1.0, 2.0))
            .unwrap();
        let mut hidden = ModelPrice::new("legacy-x", 9.0, 9.0);
        hidden.listed = false;
        s.store.put("price:legacy-x", &hidden).unwrap();
        s.store
            .put(
                "price:payload-alias",
                &ModelPrice::new("other-alias", 4.0, 4.0),
            )
            .unwrap();
        s.load().unwrap();

        assert_eq!(s.get_price("Legacy-X").unwrap().input_price, 1.0);
        assert!(!s.get_price("legacy-x").unwrap().listed);
        assert!(!s.is_available("LEGACY-X"));
        for name in [" Legacy-X ", "other-alias", "payload-alias"] {
            assert!(s.get_price(name).is_none());
            assert!(s.upsert_price(ModelPrice::new(name, 0.0, 0.0)).is_err());
            assert!(s.delete_price(name).is_err());
        }
        assert_eq!(s.store.list("price:Legacy-X").unwrap().len(), 1);
        assert_eq!(s.store.list("price:legacy-x").unwrap().len(), 1);
        assert_eq!(s.store.list("price:payload-alias").unwrap().len(), 1);
    }

    #[test]
    fn concurrent_case_and_trim_edits_share_one_row() {
        let s = store();
        std::thread::scope(|scope| {
            for name in ["MiXeD-new", " mixed-new ", "MIXED-NEW"] {
                let s = &s;
                scope.spawn(move || {
                    s.edit_price(name, |current| {
                        let mut price = current
                            .cloned()
                            .unwrap_or_else(|| ModelPrice::new(name, 0.0, 0.0));
                        price.input_price += 1.0;
                        price
                    })
                    .unwrap();
                });
            }
        });
        assert_eq!(s.get_price("mixed-new").unwrap().input_price, 3.0);
        assert_eq!(
            s.store
                .list("price:")
                .unwrap()
                .iter()
                .filter(|key| { key.eq_ignore_ascii_case("price:mixed-new") })
                .count(),
            1
        );
    }

    #[test]
    fn aliased_pricing_prefers_requested_name() {
        // 对外名与上游名都定价时，按对外名计（「一个模型设一次价」语义）
        let s = store();
        s.upsert_price(ModelPrice::new("gpt-4o", 10.0, 20.0))
            .unwrap();
        s.upsert_price(ModelPrice::new("gpt-4o-2024-08-06", 30.0, 60.0))
            .unwrap();
        let cost = s
            .calculate_cost_with_cache_aliased("gpt-4o", "gpt-4o-2024-08-06", 1000, 0, 0, "default")
            .unwrap();
        // 1000 × 10/1e6 = 0.01
        assert!((cost - 0.01).abs() < 1e-9);
    }

    #[test]
    fn public_case_variant_beats_exact_route_price_and_ratio() {
        let s = store();
        s.upsert_price(ModelPrice::new("Public", 10.0, 20.0))
            .unwrap();
        s.upsert_price(ModelPrice::new("route", 30.0, 60.0))
            .unwrap();
        assert_eq!(
            s.resolve_priced_name("public", "route").as_deref(),
            Some("Public")
        );
        let mut ratios = s.get_ratios();
        ratios.model_ratio.insert("Public".into(), 2.0);
        ratios.model_ratio.insert("route".into(), 3.0);
        assert_eq!(ratios.model_ratio_aliased("public", "route"), 2.0);
    }

    #[test]
    fn aliased_pricing_falls_back_to_upstream() {
        // 只按上游名定价（存量配置）时仍然生效
        let s = store();
        s.upsert_price(ModelPrice::new("gpt-4o-2024-08-06", 30.0, 60.0))
            .unwrap();
        let cost = s
            .calculate_cost_with_cache_aliased("gpt-4o", "gpt-4o-2024-08-06", 1000, 0, 0, "default")
            .unwrap();
        // 1000 × 30/1e6 = 0.03
        assert!((cost - 0.03).abs() < 1e-9);
    }

    #[test]
    fn aliased_pricing_falls_back_to_requested() {
        // 映射场景的核心修复：只有对外名定价时，按上游名计费也能命中
        let s = store();
        s.upsert_price(ModelPrice::new("gpt-4o", 10.0, 20.0))
            .unwrap();
        let cost = s
            .calculate_cost_with_cache_aliased(
                "gpt-4o",
                "gpt-4o-2024-08-06",
                1000,
                500,
                0,
                "default",
            )
            .unwrap();
        // 1000×10/1e6 + 500×20/1e6 = 0.01 + 0.01 = 0.02
        assert!((cost - 0.02).abs() < 1e-9);
        // 两个名字都未定价 → Err（不静默免费）
        assert!(s
            .calculate_cost_with_cache_aliased("foo", "bar", 1000, 0, 0, "default")
            .is_err());
    }

    #[test]
    fn aliased_model_ratio_double_lookup() {
        let mut ratios = RatioConfig::default();
        ratios.model_ratio.insert("gpt-4o".to_string(), 2.0);
        ratios.model_ratio.insert("upstream-x".to_string(), 3.0);
        // 对外名优先
        assert_eq!(ratios.model_ratio_aliased("gpt-4o", "upstream-x"), 2.0);
        // 只有上游名 → 兜底
        assert_eq!(ratios.model_ratio_aliased("unknown", "upstream-x"), 3.0);
        // 都没有 → 1.0
        assert_eq!(ratios.model_ratio_aliased("a", "b"), 1.0);
    }

    // ── 单位重标定（USD/1K → CNY/百万）：扣费绝对值不变 ─────────────────

    /// 核心验收：重标定前后同一请求扣费绝对值相等。
    ///
    /// 旧口径（USD/1K，fx 恒 1.0）：`(in×P_usd/1000 + out×P_out/1000) × fx(1.0) × 200`
    /// 新口径（CNY/百万，无 fx）：`(in×P_cny/1e6 + out×P_out_cny/1e6) × 200`
    /// 迁移 `P_cny = P_usd × 1000`（纯单位换算）。
    ///
    /// 用例：1000 in + 500 out，P_usd = 0.001 / 0.002（每 1K）。
    ///
    /// - quota_old = (1000×0.001/1000 + 500×0.002/1000) × 1.0 × 200
    ///   = (0.001 + 0.001) × 200 = 0.4
    /// - P_cny = 1.0 / 2.0（每百万）
    /// - quota_new = (1000×1.0/1e6 + 500×2.0/1e6) × 200
    ///   = (0.001 + 0.001) × 200 = 0.4
    ///
    /// 断言相等。
    #[test]
    fn billing_unchanged_after_recalibration() {
        // 旧口径手算（USD/1K，fx=1.0）
        let quota_old = (1000.0 * 0.001 / 1000.0 + 500.0 * 0.002 / 1000.0) * 1.0 * 200.0;
        // 新口径（CNY/百万，无 fx）
        let s = store();
        s.upsert_price(ModelPrice::new("recal", 1.0, 2.0)).unwrap();
        let cost_new = s.calculate_cost("recal", 1000, 500, "default").unwrap();
        let quota_new = cost_new * crate::pricing::quota_per_yuan();
        assert!(
            (quota_old - quota_new).abs() < 1e-9,
            "重标定后扣费必须不变：old={quota_old} new={quota_new}"
        );
        assert!((quota_old - 0.4).abs() < 1e-9);
    }

    /// 免费模型（price_type=free）重标定后仍恒 0。
    #[test]
    fn free_model_zero_cost() {
        let s = store();
        let mut p = ModelPrice::new("free-cny", 500.0, 900.0);
        p.price_type = "free".to_string();
        s.upsert_price(p).unwrap();
        assert_eq!(
            s.calculate_cost("free-cny", 1_000_000, 1_000_000, "default")
                .unwrap(),
            0.0
        );
        assert_eq!(
            s.calculate_cost_quoted("free-cny", 1_000_000, 1_000_000, "default")
                .unwrap(),
            0
        );
    }

    /// 迁移幂等：×1000 跑两次只乘一次（flag 置位后第二次直接返回）。
    #[test]
    fn migration_idempotent() {
        let dir = TempDir::new().unwrap();
        let store = Arc::new(FileStore::new(dir.path().to_path_buf()));
        // 模拟老库：直接写入一条「USD/1K」口径条目 + 置位 seeded（避免种子干扰），
        // 不经过 PricingStore::new（它会自动跑迁移）。
        let legacy = ModelPrice::new("legacy", 0.03, 0.06);
        store.put("price:legacy", &legacy).unwrap();
        store.put(PRICING_SEEDED_KEY, &true).unwrap();

        // 第一次构造 → 迁移 ×1000
        let s1 = PricingStore::new(store.clone());
        let p1 = s1.get_price("legacy").unwrap();
        assert!((p1.input_price - 30.0).abs() < 1e-9, "第一次迁移 ×1000");
        assert!((p1.output_price - 60.0).abs() < 1e-9);
        drop(s1);

        // 第二次构造（同一 store，flag 已置位）→ 不再乘
        let s2 = PricingStore::new(store.clone());
        let p2 = s2.get_price("legacy").unwrap();
        assert!((p2.input_price - 30.0).abs() < 1e-9, "第二次迁移不得再乘");
        assert!((p2.output_price - 60.0).abs() < 1e-9);
    }

    /// 迁移只乘 token 型，count 型（每次价）保持原值（否则会放大 1000 倍）。
    #[test]
    fn migration_scales_token_but_not_count() {
        let dir = TempDir::new().unwrap();
        let store = Arc::new(FileStore::new(dir.path().to_path_buf()));
        let token = ModelPrice::new("tok", 0.03, 0.06);
        let mut count = ModelPrice::new("cnt", 0.04, 0.0);
        count.price_type = "count".to_string();
        store.put("price:tok", &token).unwrap();
        store.put("price:cnt", &count).unwrap();
        store.put(PRICING_SEEDED_KEY, &true).unwrap();

        let s = PricingStore::new(store.clone());
        let tok = s.get_price("tok").unwrap();
        assert!((tok.input_price - 30.0).abs() < 1e-9, "token 型 ×1000");
        let cnt = s.get_price("cnt").unwrap();
        assert!((cnt.input_price - 0.04).abs() < 1e-9, "count 型保持原值");
    }

    /// count 型迁移后 input_price 不变，且按次扣费与迁移前相等。
    #[test]
    fn migration_count_unchanged() {
        let dir = TempDir::new().unwrap();
        let store = Arc::new(FileStore::new(dir.path().to_path_buf()));
        let mut count = ModelPrice::new("percall", 0.5, 0.0);
        count.price_type = "count".to_string();
        store.put("price:percall", &count).unwrap();
        store.put(PRICING_SEEDED_KEY, &true).unwrap();

        // 迁移前扣费（count：input_price × rate）
        let quota_before = 0.5 * crate::pricing::quota_per_yuan();

        let s = PricingStore::new(store.clone());
        let after = s.get_price("percall").unwrap();
        assert!((after.input_price - 0.5).abs() < 1e-9, "count 价不得 ×1000");
        // 迁移后扣费与迁移前相等
        let quota_after = s.calculate_cost_quoted("percall", 0, 0, "default").unwrap();
        assert_eq!(
            quota_after,
            (quota_before + 0.999999) as i64,
            "count 按次扣费迁移前后必须相等"
        );
    }

    /// 种子在迁移之后写入，且种子数值已是 CNY/百万口径，未被迁移再 ×1000。
    ///
    /// 新部署：空 store → 迁移空转并置 flag → 种子写 CNY/百万（原 USD/1K ×1000）。
    #[test]
    fn seed_then_migrate_order() {
        let dir = TempDir::new().unwrap();
        let store = Arc::new(FileStore::new(dir.path().to_path_buf()));
        let s = PricingStore::new(store.clone());

        // glm-4.7-flash 旧种子 input 0.0003 USD/1K → 新种子应为 0.3 CNY/百万
        let seeded = s.get_price("glm-4.7-flash").unwrap();
        assert!(
            (seeded.input_price - 0.3).abs() < 1e-9,
            "种子应为 CNY/百万口径（0.3），未被迁移再放大：实得 {}",
            seeded.input_price
        );
        assert!((seeded.output_price - 0.6).abs() < 1e-9);
        // 迁移 flag 已置位（空 store 也置位，保证下次不误迁种子）
        assert_eq!(
            store.get::<bool>(MIGRATION_FLAG_KEY).ok().flatten(),
            Some(true)
        );
    }
}
