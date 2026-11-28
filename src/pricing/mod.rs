//! 模型定价目录 — per-model 输入/输出分别计价 + 全局/分组倍率。
//!
//! 参照 new-api pricing.go 的数据模型（ModelName/ModelRatio/ModelPrice/CompletionRatio/
//! EnableGroup）与 controller/pricing.go 的定价目录设计。
//!
//! 计费公式：
//!   cost = (input_tokens * input_price + output_tokens * output_price) / 1000
//!          * model_ratio(model) * group_ratio(group)
//! price_type=token 按 token 计价；price_type=count 按次计价（input_price 即每次价格）。

use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use crate::storage::FileStore;
use tracing::error;

// ── 阶段3：Router 高级功能子模块 ─────────────────────────────────────
//
// 参照 burncloud `crates/router/src/` 对应文件，在 AIGX 单 crate 内以子模块形式实现。
// 各模块自包含、可独立测试，由调用方按需集成。
pub mod exchange_rate;
pub mod peak;
pub mod price_sync;

/// 默认兑换倍率：1 元 = 200 额度（可被 `[epay] price` 覆盖）。
pub const DEFAULT_QUOTA_PER_YUAN: f64 = 200.0;

/// 生效的兑换倍率（进程级快照，热路径零锁读取）。
///
/// 语义：`1 元 = quota_per_yuan 额度`，**同时**决定
/// ①充值到账（`amount × rate`）；②模型美元定价折算（`cost × fx × rate`）；
/// ③前端「额度↔元」展示。运维在「系统设置 → 计费 → 易支付配置」改
/// `price` 后，`ConfigManager::save` 会同步这里，热生效、无需重启。
static QUOTA_PER_YUAN_BITS: AtomicU64 = AtomicU64::new(0x4069_0000_0000_0000); // 200.0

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

/// 美元成本 → 额度（向上取整，最低 1）。
///
/// 模型定价目录的单价单位是 USD，账户与展示以人民币结算：
/// `quota = cost_usd × fx(USD→CNY) × rate(1 元 = ? 额度)`。
/// `fx` 未配置时 1.0；`rate` 默认 200（与 1.0.73 及以前一致，零破坏）。
pub fn usd_cost_to_quota(cost_usd: f64) -> i64 {
    (cost_usd * exchange_rate::usd_to_cny_rate() * quota_per_yuan() + 0.999999) as i64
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
/// 参照 new-api Pricing：input_price/output_price 对应每 1k token 价格（USD 或配额单位）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ModelPrice {
    /// 模型名（唯一键）
    pub model_name: String,
    /// 输入 token 每 1k 价格
    #[serde(default)]
    pub input_price: f64,
    /// 输出 token 每 1k 价格
    #[serde(default)]
    pub output_price: f64,
    /// 缓存 token 价格（可选）
    #[serde(default)]
    pub cache_price: Option<f64>,
    /// 计价类型：token（按量）或 count（按次）
    #[serde(default = "default_price_type")]
    pub price_type: String,
    #[serde(default)]
    pub created_at: i64,
    #[serde(default)]
    pub updated_at: i64,
}

fn default_price_type() -> String {
    "token".to_string()
}

impl ModelPrice {
    pub fn new(model_name: impl Into<String>, input_price: f64, output_price: f64) -> Self {
        let now = chrono::Utc::now().timestamp();
        Self {
            model_name: model_name.into(),
            input_price,
            output_price,
            cache_price: None,
            price_type: "token".to_string(),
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

impl RatioConfig {
    pub fn model_ratio(&self, model: &str) -> f64 {
        if let Some(v) = self.model_ratio.get(model) {
            return *v;
        }
        // 与定价查找同口径：清单输出 lowercase，配置键可能混合大小写。
        self.model_ratio
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(model))
            .map(|(_, v)| *v)
            .unwrap_or(1.0)
    }

    /// 模型倍率（双名感知）：先按对外请求名查，未配置再按映射后上游名查，缺省 1.0。
    ///
    /// 倍率的配置入口（模型管理定价弹窗 / 倍率页）以对外模型名为键；计费发生时
    /// 名字可能已被渠道级映射改写为上游名。双名 fallback 让「一次配置」对两种
    /// 计费路径都生效，避免映射场景倍率静默失效。两个名字都精确未命中时再做
    /// 大小写不敏感兜底（理由同 [`PricingStore::get_price`]）。
    pub fn model_ratio_aliased(&self, requested: &str, upstream: &str) -> f64 {
        if let Some(v) = self.model_ratio.get(requested) {
            return *v;
        }
        if let Some(v) = self.model_ratio.get(upstream) {
            return *v;
        }
        self.model_ratio
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(requested))
            .or_else(|| {
                self.model_ratio
                    .iter()
                    .find(|(k, _)| k.eq_ignore_ascii_case(upstream))
            })
            .map(|(_, v)| *v)
            .unwrap_or(1.0)
    }

    pub fn group_ratio(&self, group: &str) -> f64 {
        self.group_ratio.get(group).copied().unwrap_or(1.0)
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
    ratios: RwLock<RatioConfig>,
    /// 工具价格表（tool_name 或 `tool_name:model_prefix*` -> $/1K calls）。
    /// 读路径按需解析，不做预计算索引（与 new-api 的原子索引对应，
    /// 但 AIGX 规模下线性查找足够）。
    tool_prices: RwLock<HashMap<String, f64>>,
    store: Arc<FileStore>,
}

const RATIO_KEY: &str = "ratio_config";
/// 首次启动种子定价的标志位（见 `ensure_default_prices`）。
const PRICING_SEEDED_KEY: &str = "pricing_seeded";
/// 工具价格存储键（JSON map: tool_name -> $/1K calls）。
const TOOL_PRICES_KEY: &str = "tool_price_setting.prices";

/// 内置默认定价目录（单位：每 1k token 美元，USD）。
///
/// 仅作首次启动的种子数据，方便开箱即有参考价；管理员可在「定价倍率」
/// 页面任意增删改。价格为常见模型的近似公开价，非权威数据。
fn default_prices() -> Vec<ModelPrice> {
    let p = |m: &str, i: f64, o: f64| ModelPrice::new(m, i, o);
    let c = |m: &str, price: f64| {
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
            ratios: RwLock::new(RatioConfig::default()),
            tool_prices: RwLock::new(HashMap::new()),
            store,
        };
        let _ = s.load();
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

    /// 从存储加载定价与倍率
    pub fn load(&self) -> anyhow::Result<()> {
        let keys = self.store.list("price:")?;
        let mut prices = HashMap::with_capacity(keys.len());
        for key in &keys {
            if let Some(p) = self.store.get::<ModelPrice>(key)? {
                prices.insert(p.model_name.clone(), p);
            }
        }
        *self.prices.write() = prices;

        if let Some(r) = self.store.get::<RatioConfig>(RATIO_KEY)? {
            *self.ratios.write() = r;
        }

        let mut tool_prices = Self::hardcoded_tool_prices();
        if let Some(op) = self.store.get::<HashMap<String, f64>>(TOOL_PRICES_KEY)? {
            for (k, v) in op {
                if is_valid_tool_price(v) {
                    tool_prices.insert(k, v);
                }
            }
        }
        *self.tool_prices.write() = tool_prices;
        Ok(())
    }

    // ── 定价 CRUD ──────────────────────────────────────────────────

    /// 列出所有定价条目
    pub fn list_prices(&self) -> Vec<ModelPrice> {
        let mut all: Vec<ModelPrice> = self.prices.read().values().cloned().collect();
        all.sort_by(|a, b| a.model_name.cmp(&b.model_name));
        all
    }

    /// 获取单模型定价
    ///
    /// 精确键优先，未命中时做一次大小写不敏感兜底：对外模型清单
    /// （`collect_available_models`）统一输出 lowercase，而定价条目按模型
    /// 管理页里的原始声明（可能混合大小写，如 `GLM-5.3-Flash`）保存。
    /// 只做精确匹配会把同一个模型判成两套 —— 客户端清单把它当未定价剔除、
    /// 数据面报 `model_not_priced`，而管理页明明配过价。
    pub fn get_price(&self, model: &str) -> Option<ModelPrice> {
        let prices = self.prices.read();
        if let Some(p) = prices.get(model) {
            return Some(p.clone());
        }
        prices
            .values()
            .find(|p| p.model_name.eq_ignore_ascii_case(model))
            .cloned()
    }

    /// 解析计价键：对外请求名优先，映射后上游名兜底。
    ///
    /// 定价目录按「对外模型名」全局唯一配置（模型管理页），但计费时模型名可能
    /// 已被渠道级映射改写。若按上游名找不到定价，回退对外名——否则映射场景
    /// 定价整体失效、请求被调用方按 0 计费（免费放行）。返回 `None` 表示两个
    /// 名字都未定价。
    ///
    /// 两个名字都精确未命中时各做一次大小写不敏感兜底（理由同 [`Self::get_price`]），
    /// 返回**实际存储键**，保证调用方随后 `get_price(返回名)` 精确命中。
    pub fn resolve_priced_name(&self, requested: &str, upstream: &str) -> Option<String> {
        let prices = self.prices.read();
        if prices.contains_key(requested) {
            return Some(requested.to_string());
        }
        if prices.contains_key(upstream) {
            return Some(upstream.to_string());
        }
        prices
            .values()
            .find(|p| p.model_name.eq_ignore_ascii_case(requested))
            .or_else(|| {
                prices
                    .values()
                    .find(|p| p.model_name.eq_ignore_ascii_case(upstream))
            })
            .map(|p| p.model_name.clone())
    }

    /// 新增/更新定价（upsert，以 model_name 为键）
    pub fn upsert_price(&self, mut price: ModelPrice) -> anyhow::Result<ModelPrice> {
        // 计价方式三态：token（按量）/ count（按次）/ free（免费）。
        // 拼错（如 "Free"）会静默落进 token 分支：按 0 单价看似免费，但界面
        // 仍显示按量计价，语义糊掉。挡在写入口，调用方拿到明确错误。
        if !matches!(price.price_type.as_str(), "token" | "count" | "free") {
            anyhow::bail!(
                "计价方式必须是 token、count 或 free（收到 {:?}）",
                price.price_type
            );
        }
        let now = chrono::Utc::now().timestamp();
        if price.created_at == 0 {
            price.created_at = now;
        }
        price.updated_at = now;
        self.store
            .put(&format!("price:{}", price.model_name), &price)?;
        self.prices
            .write()
            .insert(price.model_name.clone(), price.clone());
        Ok(price)
    }

    /// 删除定价
    pub fn delete_price(&self, model: &str) -> anyhow::Result<()> {
        self.store.delete(&format!("price:{model}"))?;
        self.prices.write().remove(model);
        Ok(())
    }

    // ── 倍率配置 ──────────────────────────────────────────────────

    /// 获取当前倍率配置
    pub fn get_ratios(&self) -> RatioConfig {
        self.ratios.read().clone()
    }

    /// 更新倍率配置
    pub fn update_ratios(&self, ratios: RatioConfig) -> anyhow::Result<RatioConfig> {
        self.store.put(RATIO_KEY, &ratios)?;
        *self.ratios.write() = ratios.clone();
        Ok(ratios)
    }

    // ── 计费计算 ──────────────────────────────────────────────────

    /// 计算单次请求费用。
    ///
    /// 公式：
    /// - price_type=token: (input * input_price + output * output_price) / 1000 * model_ratio * group_ratio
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
    /// 公式：
    /// - price_type=token: ((input - cached) * input_price + cached * cache_price + output * output_price) / 1000 * model_ratio * group_ratio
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
                / 1000.0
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
        // 配额单位是「额度」（1 元 = 200 额度）：先把美元金额折成额度再向上取整；
        // 模型单价是 USD、结算币种是人民币，中间按 USD→CNY 汇率（未配置=1.0）折算。
        Ok(usd_cost_to_quota(cost))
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
        // 向上取整，最低 1 额度
        // 配额单位是「额度」（1 元 = 200 额度）：先把美元金额折成额度再向上取整；
        // 模型单价是 USD、结算币种是人民币，中间按 USD→CNY 汇率（未配置=1.0）折算。
        Ok(usd_cost_to_quota(cost))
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
        // 配额单位是「额度」（1 元 = 200 额度）：先把美元金额折成额度再向上取整；
        // 模型单价是 USD、结算币种是人民币，中间按 USD→CNY 汇率（未配置=1.0）折算。
        Ok(usd_cost_to_quota(cost))
    }

    // ── 工具价格表 ──────────────────────────────────────────────────

    /// 获取工具价格（$/1K calls），未配置返回 0。
    ///
    /// 参照 new-api `GetToolPriceForModel` 查找规则：
    /// 1. 精确匹配 `tool_name` 默认价；
    /// 2. `tool_name:model_prefix*` 最长前缀匹配模型；
    /// 3. 都没有 → 0。
    pub fn get_tool_price(&self, tool_name: &str, model: &str) -> f64 {
        let prices = self.tool_prices.read();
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
        *self.tool_prices.write() = merged;
        Ok(())
    }

    /// 计算工具按次调用附加费（配额单位：额度，向上取整）。
    ///
    /// 参照 new-api `calculateTextToolCallSurcharge`：
    ///   surcharge = Σ (price/1000 * count) * group_ratio，向上取整为「分」。
    /// 内置保留名按内置价计费；自定义函数名仅在显式配置了价格时计费。
    pub fn calculate_tool_surcharge(
        &self,
        tool_calls: &HashMap<String, u64>,
        model: &str,
        group: &str,
    ) -> i64 {
        let group_ratio = self.ratios.read().group_ratio(group);
        let mut total = 0.0f64;
        for (name, count) in tool_calls {
            if *count == 0 {
                continue;
            }
            let price = self.get_tool_price(name, model);
            if price <= 0.0 || price.is_nan() || price.is_infinite() {
                continue;
            }
            total += price * (*count as f64) / 1000.0 * group_ratio;
        }
        if total <= 0.0 {
            return 0;
        }
        usd_cost_to_quota(total)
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
    fn upsert_and_get() {
        let s = store();
        s.upsert_price(ModelPrice::new("gpt-4", 0.03, 0.06))
            .unwrap();
        let p = s.get_price("gpt-4").unwrap();
        assert_eq!(p.input_price, 0.03);
        assert_eq!(p.output_price, 0.06);
    }

    #[test]
    fn calculate_token_cost() {
        let s = store();
        s.upsert_price(ModelPrice::new("gpt-4", 0.03, 0.06))
            .unwrap();
        // 1000 input * 0.03/1k + 500 output * 0.06/1k = 0.03 + 0.03 = 0.06
        let cost = s.calculate_cost("gpt-4", 1000, 500, "default").unwrap();
        assert!((cost - 0.06).abs() < 1e-9);
    }

    #[test]
    fn cache_price_none_keeps_cached_free() {
        // cache_price 未配置时：cached 部分计 0（维持旧的命中免费行为）
        let s = store();
        s.upsert_price(ModelPrice::new("gpt-4", 0.03, 0.06))
            .unwrap();
        let cost = s
            .calculate_cost_with_cache("gpt-4", 0, 0, 1000, "default")
            .unwrap();
        assert!((cost - 0.0).abs() < 1e-9);
    }

    #[test]
    fn cache_price_some_charges_cached_tokens() {
        // 命中分支：input=0, cached=1000, output=0 → 1000 * 0.001 / 1k = 0.001
        let s = store();
        let mut p = ModelPrice::new("gpt-4", 0.03, 0.06);
        p.cache_price = Some(0.001);
        s.upsert_price(p).unwrap();
        let cost = s
            .calculate_cost_with_cache("gpt-4", 0, 0, 1000, "default")
            .unwrap();
        assert!((cost - 0.001).abs() < 1e-9);
        // 混合场景：fresh 500 + cached 500 → 500*0.03/1k + 500*0.001/1k = 0.0155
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
        let mut p = ModelPrice::new("gpt-4", 0.03, 0.06);
        p.cache_price = Some(0.001);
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
        s.upsert_price(ModelPrice::new("gpt-4", 0.03, 0.06))
            .unwrap();
        let mut ratios = RatioConfig::default();
        ratios.model_ratio.insert("gpt-4".to_string(), 2.0);
        ratios.group_ratio.insert("vip".to_string(), 0.5);
        s.update_ratios(ratios).unwrap();
        // 0.06 * 2.0 * 0.5 = 0.06
        let cost = s.calculate_cost("gpt-4", 1000, 500, "vip").unwrap();
        assert!((cost - 0.06).abs() < 1e-9);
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
        // 1k input + 1k output @ 0.0015/1k = 0.003 美元 → ×200 = 0.6 额度 → 向上取整 1 额度
        s.upsert_price(ModelPrice::new("cent", 0.0015, 0.0015))
            .unwrap();
        assert_eq!(
            s.calculate_cost_quoted("cent", 1000, 1000, "default")
                .unwrap(),
            1
        );
        // 1M+1M @ 0.5/1k = 1000 美元 → ×200 = 200000 额度（不丢精度、不溢出）
        s.upsert_price(ModelPrice::new("bulk", 0.5, 0.5)).unwrap();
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
        // 精确键优先：两个大小写变体并存时，精确匹配胜出
        s.upsert_price(ModelPrice::new("glm-5.3-flash", 9.0, 9.0))
            .unwrap();
        assert_eq!(s.get_price("glm-5.3-flash").unwrap().input_price, 9.0);
        // 倍率查找同口径（否则清单 lowercase 会让按原大小写配置的倍率静默失效）
        let mut ratios = RatioConfig::default();
        ratios.model_ratio.insert("GLM-5.3-Flash".to_string(), 2.5);
        assert_eq!(ratios.model_ratio("glm-5.3-flash"), 2.5);
        assert_eq!(ratios.model_ratio_aliased("glm-5.3-flash", "upstream"), 2.5);
    }
    #[test]
    fn aliased_pricing_prefers_requested_name() {
        // 对外名与上游名都定价时，按对外名计（「一个模型设一次价」语义）
        let s = store();
        s.upsert_price(ModelPrice::new("gpt-4o", 0.01, 0.02))
            .unwrap();
        s.upsert_price(ModelPrice::new("gpt-4o-2024-08-06", 0.03, 0.06))
            .unwrap();
        let cost = s
            .calculate_cost_with_cache_aliased("gpt-4o", "gpt-4o-2024-08-06", 1000, 0, 0, "default")
            .unwrap();
        assert!((cost - 0.01).abs() < 1e-9);
    }

    #[test]
    fn aliased_pricing_falls_back_to_upstream() {
        // 只按上游名定价（存量配置）时仍然生效
        let s = store();
        s.upsert_price(ModelPrice::new("gpt-4o-2024-08-06", 0.03, 0.06))
            .unwrap();
        let cost = s
            .calculate_cost_with_cache_aliased("gpt-4o", "gpt-4o-2024-08-06", 1000, 0, 0, "default")
            .unwrap();
        assert!((cost - 0.03).abs() < 1e-9);
    }

    #[test]
    fn aliased_pricing_falls_back_to_requested() {
        // 映射场景的核心修复：只有对外名定价时，按上游名计费也能命中
        let s = store();
        s.upsert_price(ModelPrice::new("gpt-4o", 0.01, 0.02))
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
        // 1000*0.01/1k + 500*0.02/1k = 0.01 + 0.01 = 0.02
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
}
