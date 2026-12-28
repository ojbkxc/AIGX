//! 渠道管理 — 通用上游渠道模型与调度。
//!
//! 参照 aisix 的 provider/routing 设计（渠道、优先级、failover）与
//! new-api 的 channel.go 数据模型（Type/Key/Status/Weight/BaseURL/Models/Priority/Group）。
//!
//! 本模块引入通用 Channel，可混用 Cloudflare 与第三方 OpenAI 兼容上游
//! （DeepSeek/OpenRouter 等）；账号池与插件宿主已删除，`Account` / `Plugin`
//! 两个枚举值仅为老库反序列化保留（不再产生候选）。
//! 调度时按 priority 降序、weight 加权选取支持目标 model 的 enabled 渠道，
//! 调用失败自动标记不健康并尝试下一个渠道（failover）。
//!
//! api_key 采用 base64 编码静态保护（避免明文落盘），可升级为 AES-GCM。

use base64::{engine::general_purpose, Engine as _};
use parking_lot::RwLock;
use rand::Rng;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use crate::pricing::ModelPrice;
use crate::storage::FileStore;

// ── Router 核心增强子模块（阶段2）─────────────────────────────────────
//
// 参照 burncloud `crates/router/src/` 的对应模块，在 AIGX 单 crate 内以子模块
// 形式实现。各模块自包含、可独立测试，由 `ChannelStore` 持有并集成到渠道选择。
pub mod affinity;
pub mod aimd;
/// 渠道级余额查询（七种方案，见 [`balance::SCHEMES`]）
pub mod balance;
/// 渠道余额周期刷新巡检（沿用 opt-in 模式，
/// 按渠道独立间隔 `balance_query_interval_secs` 到期即查）
pub mod balance_refresh;
pub mod balancer;
pub mod circuit_breaker;
pub(crate) mod consumption;
pub mod empty_response;
/// OpenCode 官方客户端形态伪装（`quirks.client_emulation = "opencode"`）
pub mod emulation;
pub mod health_archive;
pub mod health_manager;
pub(crate) mod image_options;
pub mod prober;
/// 路由策略配置（对照 Agent2API「设置 → 路由」：策略/粘性/断路器/调度权重可配）
pub mod routing_policy;
mod test_observation;
// ── 阶段3：响应质量分级（喂给断路器/调度器）──────────────────────────
//
// （延迟/错误率/吞吐量），用于渠道选择。
pub mod scheduler;

// ── 渠道类型 ─────────────────────────────────────────────────────────

/// 渠道类型枚举。
///
/// 参照 aisix Adapter 族 + new-api channel.Type：保留 Cloudflare 专用，
/// 新增 OpenAI 兼容与 Anthropic 兼容类型，支持混用上游。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[derive(Default)]
pub enum ChannelType {
    /// Cloudflare Workers AI（专用桥接）
    #[default]
    Cloudflare,
    /// OpenAI 兼容协议（DeepSeek/OpenRouter/Together 等）
    OpenaiCompatible,
    /// Anthropic 兼容协议
    Anthropic,
    /// Google Gemini 原生协议（`/v1beta/models/{model}:generateContent`）
    Gemini,
    /// 智谱 AI（Z.AI）协议（Anthropic 兼容 + Bearer 鉴权）
    Zai,
    /// **存量类型**（老库兼容）：原「账号型渠道」= 一组上游账号的容器。
    /// 账号池已删除，数据面不再为它产生候选；枚举值保留只为旧记录能反序列化。
    Account,
    /// **存量类型**（老库兼容）：原「插件接管的 provider」。插件宿主已删除，
    /// 数据面不再为它产生候选；枚举值保留只为旧记录能反序列化。
    Plugin,
    /// Google Vertex AI（服务账号 JSON → OAuth；`publishers/google` 端点）。
    /// `api_key` 存服务账号 JSON，项目/区域在 `quirks.vertex_project` /
    /// `quirks.vertex_location`（缺省 global）。
    Vertex,
}

impl ChannelType {
    /// Structural eligibility only. Status, authorization, capacity and model
    /// matching still apply before a real dispatch.
    pub(crate) const fn has_runtime_dispatch(&self) -> bool {
        match self {
            Self::Account | Self::Plugin => false,
            Self::Cloudflare
            | Self::OpenaiCompatible
            | Self::Anthropic
            | Self::Gemini
            | Self::Zai
            | Self::Vertex => true,
        }
    }

    /// Structural support in the administrator's direct model-test endpoint.
    /// This does not cover routing, account health, or current credentials.
    pub(crate) const fn supports_direct_model_test(&self) -> bool {
        matches!(
            self,
            Self::OpenaiCompatible | Self::Anthropic | Self::Gemini | Self::Zai | Self::Vertex
        )
    }

    /// 从字符串解析渠道类型
    pub fn from_str_lossy(s: &str) -> Self {
        match s.to_lowercase().as_str() {
            "openai_compatible" | "openai-compatible" | "openai" => Self::OpenaiCompatible,
            "anthropic" => Self::Anthropic,
            "gemini" | "google" | "google_gemini" => Self::Gemini,
            "zai" | "z_ai" | "zhipu" | "glm" => Self::Zai,
            "account" | "accounts" => Self::Account,
            "plugin" => Self::Plugin,
            "vertex" | "vertex-ai" | "vertex_ai" | "google_vertex" => Self::Vertex,
            _ => Self::Cloudflare,
        }
    }

    /// 转为字符串
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Cloudflare => "cloudflare",
            Self::OpenaiCompatible => "openai_compatible",
            Self::Anthropic => "anthropic",
            Self::Gemini => "gemini",
            Self::Zai => "zai",
            Self::Account => "account",
            Self::Plugin => "plugin",
            Self::Vertex => "vertex",
        }
    }
}

// ── 上游特判（quirks）────────────────────────────────────────────────

/// 渠道级上游特判：预置供应商卡片在创建时写入，转发时由 bridge 应用。
///
/// 参照 Agent2API `custom_providers` 的 quirks（`preset-providers.js` 的
/// `quirks` 字段）：GLM / MiniMax 的 Claude 兼容端点要求 `?beta=true`，
/// Cline 上游按客户端形态校验（缺 `X-CLIENT-TYPE` 一律 403），MiniMax
/// 拒绝无 `type` 的工具定义 —— 这些都不是协议本身的语义，而是「这一家
/// 是谁」的派生事实，因此随渠道记录落库。
///
/// 全部字段缺省 = 无特判（手工新建的渠道即如此），行为与引入本结构前一致。
///
/// `extra_body` 含任意 JSON（f64 不满足 `Eq`），故只派生 `PartialEq`。
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ChannelQuirks {
    /// 原样追加到出站 URL 的查询串（如 `?beta=true`，含前导 `?`）
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub url_suffix: String,
    /// 合并到默认头上的静态额外头（同名覆盖默认头）。
    /// BTreeMap 保证顺序稳定（持久化 / 日志比对时不抖）。
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub headers: std::collections::BTreeMap<String, String>,
    /// 合并到出站 JSON 请求体顶层的自定义字段（A2A `extraBody`，
    /// 见 [`ChannelQuirks::apply_extra_body`]；受保护键在读写两侧都会被剔除）
    #[serde(default, skip_serializing_if = "serde_json::Map::is_empty")]
    pub extra_body: serde_json::Map<String, serde_json::Value>,
    /// 自定义请求体注入模式：`"default"`（缺省补充：仅当客户端未传或为 null
    /// 时写入）/ `"override"`（强制覆盖同名顶层键）。空串 = default。
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub extra_body_mode: String,
    /// `"custom"` = 发 anthropic 上游时给每个工具补 `type`（MiniMax 要求；
    /// DeepSeek 恰好相反，因此是逐家特判而不是默认行为）
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub anthropic_tool_type: String,
    /// `"opencode"` = 按 OpenCode 官方 CLI 形状补齐出站请求
    /// （见 [`crate::channel::emulation`]：匿名凭证 + 四个会话头 + 请求体桩工具）
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub client_emulation: String,
    /// Vertex AI 项目 ID（`channel_type=vertex`；空 = 取服务账号 JSON 的 project_id）
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub vertex_project: String,
    /// Vertex AI 区域（`channel_type=vertex`；空 = global）
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub vertex_location: String,
    /// Admin-only declared generation sizes; never applied to a request here.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) image_generation_sizes: Option<image_options::ImageGenerationSizes>,
    /// `/images/edits` 上游载荷格式：当前转发链未消费该字段，保存非空值会被渠道接口拒绝。
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub images_edit_style: String,
    /// A2A 自定义 API 提供商协议标识（如 `chat_completions` / `responses` / `anthropic` /
    /// `gemini` / `images` / `embeddings` / `rerank` / `decisions` / `systemone`）。
    /// 仅用于 UI 回显与请求预览，不改变底层分发（分发由 `channel_type` 决定）；未接入分发的
    /// `tts` / `gemini_tts` / `images_edits` 在渠道保存接口被显式拒绝，不留下假配置。
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub protocol: String,
}

/// `client_emulation` 的合法取值：OpenCode 官方客户端形态
pub const CLIENT_EMULATION_OPENCODE: &str = "opencode";
/// `anthropic_tool_type` 的合法取值：给工具补 `type: "custom"`
pub const TOOL_TYPE_CUSTOM: &str = "custom";
/// `extra_body_mode` 的合法取值：缺省补充（仅客户端未传或为 null 时注入）。
/// 生产解析直接比对字面量 `"default"`，常量只服务单测。
#[cfg(test)]
pub const EXTRA_BODY_MODE_DEFAULT: &str = "default";
/// `extra_body_mode` 的合法取值：强制覆盖请求体顶层同名字段
pub const EXTRA_BODY_MODE_OVERRIDE: &str = "override";

/// 是否禁止在 `extraBody` 里改写的网关核心/内部字段。
///
/// `model` 归路由与模型映射管理，`stream` 归网关流式/聚合引擎管理（协议
/// 翻译恒以 `stream: true` 发上游），`_wb_*` 为跨协议内部元数据
/// （对齐 Agent2API `custom_providers::is_protected_extra_body_key`）。
pub fn is_protected_extra_body_key(key: &str) -> bool {
    matches!(key, "model" | "stream") || key.starts_with("_wb_")
}

/// 余额查询专用凭证头（`x-balance-*`）：只给余额模块读，绝不随转发发出
pub fn is_balance_credential_header(name: &str) -> bool {
    name.trim().to_ascii_lowercase().starts_with("x-balance-")
}

/// 是否是**携带凭证**的请求头（输出到前端时应脱敏）。
///
/// 覆盖：`authorization` / `x-api-key` / `api-key` / `cookie` / `x-auth-token`
/// / `x-passport-token` / `x-ide-token` / `token` / `x-token`，以及所有
/// `x-balance-*` 余额查询凭证。用于 `mask_channel` 与账号会话的
/// `extra_headers` 脱敏 —— 这些头里是登录态令牌 / 控制台密码，与 api_key
/// 同等敏感，不能原样返回给前端。
pub fn is_sensitive_header(name: &str) -> bool {
    let lower = name.trim().to_ascii_lowercase();
    if lower.starts_with("x-balance-") {
        return true;
    }
    if crate::config::is_extra_sensitive_header(&lower) {
        return true;
    }
    matches!(
        lower.as_str(),
        "authorization"
            | "proxy-authorization"
            | "x-api-key"
            | "api-key"
            | "cookie"
            | "set-cookie"
            | "x-auth-token"
            | "x-passport-token"
            | "x-ide-token"
            | "x-cloudide-token"
            | "token"
            | "x-token"
            | "x-authorization"
            | "x-access-token"
            | "x-refresh-token"
    ) || lower.ends_with("-token")
        || lower.ends_with("-secret")
        || lower.ends_with("-key")
}

impl ChannelQuirks {
    /// 是否为空（无任何特判）—— 转发路径据此跳过整段逻辑
    pub fn is_empty(&self) -> bool {
        self.url_suffix.is_empty()
            && self.headers.is_empty()
            && self.extra_body.is_empty()
            && self.extra_body_mode.is_empty()
            && self.anthropic_tool_type.is_empty()
            && self.client_emulation.is_empty()
            && self.vertex_project.is_empty()
            && self.vertex_location.is_empty()
            && self.image_generation_sizes.is_none()
    }

    /// 是否有自定义请求体字段
    pub fn has_extra_body(&self) -> bool {
        !self.extra_body.is_empty()
    }

    fn extra_body_override(&self) -> bool {
        self.extra_body_mode
            .eq_ignore_ascii_case(EXTRA_BODY_MODE_OVERRIDE)
    }

    /// 把 `extra_body` 合并进出站 JSON 请求体顶层。
    ///
    /// 对齐 Agent2API `providers/custom/forward.rs::ProviderQuirks::apply_extra_body`：
    /// - `default` 模式：仅当请求体不存在该键或对应值为 `null` 时写入（保留
    ///   客户端显式传入值）；
    /// - `override` 模式：强制覆写同名顶层键；
    /// - 受保护字段（`model`、`stream`、`_wb_*`）纵深防御跳过 —— 即便读侧
    ///   归一被绕过，也不破坏路由与流式引擎。
    pub fn apply_extra_body(&self, body: &mut serde_json::Value) {
        if self.extra_body.is_empty() {
            return;
        }
        let Some(object) = body.as_object_mut() else {
            return;
        };
        let override_mode = self.extra_body_override();
        for (key, value) in &self.extra_body {
            if is_protected_extra_body_key(key) {
                continue;
            }
            if override_mode
                || !object.contains_key(key)
                || object.get(key).is_some_and(serde_json::Value::is_null)
            {
                object.insert(key.clone(), value.clone());
            }
        }
    }

    /// 是否启用 OpenCode 客户端伪装
    pub fn emulates_opencode(&self) -> bool {
        self.client_emulation
            .eq_ignore_ascii_case(CLIENT_EMULATION_OPENCODE)
    }

    /// 追加查询串：已带查询串的 URL 用 `&` 连接
    pub fn append_suffix(&self, url: &str) -> String {
        if self.url_suffix.is_empty() {
            return url.to_string();
        }
        let sep = if url.contains('?') { '&' } else { '?' };
        let suffix = self.url_suffix.trim_start_matches('?');
        format!("{url}{sep}{suffix}")
    }

    /// 把静态头合并进请求构造器（空键 / 空值跳过，避免发出 `X-Foo:` 空头）。
    ///
    /// `x-balance-` 前缀的头是**余额查询专用凭证**（见 [`crate::channel::balance`]
    /// 的 `credential_field`），只给余额模块读，**绝不能发给上游** ——
    /// 那是控制台令牌 / 账号密码，泄露给推理端点等于把另一套凭证交出去。
    pub fn apply_headers(&self, mut req: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
        for (k, v) in &self.headers {
            if k.trim().is_empty() || v.is_empty() || is_balance_credential_header(k) {
                continue;
            }
            req = req.header(k.as_str(), v.as_str());
        }
        req
    }
}

// ── Channel 数据结构 ────────────────────────────────────────────────

/// 通用上游渠道。
///
/// 参照 new-api Channel：id/name/type/base_url/api_key/priority/weight/status/models。
/// api_key 以 base64 编码存储（前缀 `enc:` 标识），避免明文落盘。
/// Whether an upstream failure may exclude the entire channel from future routing.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChannelFailurePolicy {
    #[default]
    Inherit,
    RequestOnly,
    /// The channel is itself a gateway. Do not replay its explicit overload response.
    UpstreamManaged,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Channel {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub channel_type: ChannelType,
    /// 上游基础 URL（OpenAI 兼容：`https://api.deepseek.com`；CF 留空）
    #[serde(default)]
    pub base_url: String,
    /// 备用入口（同一上游的备用 base_url 列表，按顺序尝试）。
    ///
    /// 语义（对照 A2A 3.4.0「可选入口与地址容错」）：
    /// - **只作用于本次上游请求这一跳**：主入口 DNS 解析失败 / 连接失败时，
    ///   按列表顺序改用备用入口重发；渠道/账号选择、代理出口（同一个
    ///   `state.http_client`）、重试预算与选路结果都不变；
    /// - 上游 5xx/429、流中断、超时**不**换入口（避免对已受理请求重复计费）；
    /// - 仅接受**可信 HTTPS**（`https://`、无 userinfo、默认 443、无 query/
    ///   fragment）：写入时由管理面校验，运行期 [`Self::trusted_backup_base_urls`]
    ///   再过滤一次（手改数据文件也不能把明文/凭证 URL 带进连接层）；
    /// - 账号型渠道不适用（上游地址由账号的 `base_url` 决定，本列表会被忽略）；
    /// - 上限 [`MAX_BACKUP_BASE_URLS`] 条，去重、去首尾空白。
    #[serde(default)]
    pub backup_base_urls: Vec<String>,
    /// 编码后的 api_key（`enc:` 前缀 + base64）
    #[serde(default)]
    pub api_key: String,
    /// 多 API Key：同一渠道下的多把凭证，支持密钥级轮换与认证失败切换。
    ///
    /// 权威性约定：`api_keys` 非空时它是唯一权威，`api_key` 退化为旧数据/旧前端
    /// 的 legacy 兜底；两者不应双写（管理面写入多 Key 时会清空 `api_key`）。
    /// 每把 [`ChannelKey::secret`] 与 `api_key` 同口径加密（`enc1:` AES-256-GCM）；
    /// [`ChannelKey::key_hint`] 是**明文脱敏提示**，只用于列表/编辑界面展示。
    #[serde(default)]
    pub api_keys: Vec<ChannelKey>,
    /// Multi-key channels always have an effective RequestOnly policy.
    #[serde(default)]
    pub failure_policy: ChannelFailurePolicy,
    /// 优先级（数值越大越优先）
    #[serde(default)]
    pub priority: i64,
    /// 权重（同优先级下加权随机）
    #[serde(default = "default_weight")]
    pub weight: u32,
    /// 状态：enabled / disabled
    #[serde(default = "default_status")]
    pub status: String,
    /// 支持的模型列表（逗号分隔或数组）
    #[serde(default)]
    pub models: Vec<String>,
    /// Last manual selection, retained while routing uses automatic discovery.
    #[serde(default)]
    pub saved_manual_models: Vec<String>,
    /// 渠道级模型映射：用户请求的模型名 → 实际转发给上游的模型名。
    /// 优先级：渠道级映射 > 全局映射 > 原名透传。
    #[serde(default)]
    pub model_mapping: HashMap<String, String>,
    /// 渠道级成本价：key = 映射后的上游模型名（与 model_mapping 的 value 对齐）。
    /// 可填可不填。填了管理员可在日志看利润 = 销售价(价格表) − 此成本价；
    /// 不填则日志 channel_cost = cost（利润显示 "—"）。
    #[serde(default)]
    pub cost_pricing: HashMap<String, ModelPrice>,
    /// Cloudflare account_id（仅 channel_type=cloudflare 时使用；账号池删除后
    /// 其余类型不再使用，保留字段只为老记录往返）
    #[serde(default)]
    pub account_id: String,
    /// 插件渠道指明的 provider id（插件声明的 provider 名单里的家；
    /// channel_type=plugin 存量记录才有值；插件宿主已删除，数据面不再使用）。
    #[serde(default)]
    pub plugin_provider: String,
    /// 最近错误信息（健康检查用）
    #[serde(default)]
    pub last_error: Option<String>,
    /// 最近使用时间戳
    #[serde(default)]
    pub last_used_at: Option<i64>,
    /// 上游最近一次返回的成功模型列表快照（模型自动发现）。
    ///
    /// 拉自渠道的 `/models` 端点；调度时若渠道已显式配置 models 则优先用
    /// 配置，未配置时尝试用该快照判断模型支持度。仅在"自动发现模型"场景填充。
    #[serde(default)]
    pub discovered_models: Vec<String>,
    /// 最近一次连通性测试的延迟（毫秒）；未测试过为 None
    #[serde(default)]
    pub response_time: Option<u64>,
    /// 最近一次连通性测试时间戳（秒）；未测试过为 None
    #[serde(default)]
    pub test_time: Option<i64>,
    /// 最近一次查询到的上游余额（美元）；未查询过为 None
    #[serde(default)]
    pub balance: Option<f64>,
    /// 最近一次查询到的上游 credit（OpenAI 系 credit 余额）
    #[serde(default)]
    pub credit: Option<f64>,
    /// 上游特判（预置供应商卡片写入；手工新建 = 空）
    #[serde(default, skip_serializing_if = "ChannelQuirks::is_empty")]
    pub quirks: ChannelQuirks,
    /// 余额查询方案（见 [`crate::channel::balance`]；空 = 只试 OpenAI 计费端点）
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub balance_scheme: String,
    /// 最近一次余额查询的展示单位（USD / CNY / % / quota …），随余额一起写回
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub balance_unit: String,
    /// 余额周期自动查询间隔（秒）。`None` / 0 = 关闭（默认，opt-in）。
    ///
    /// 每个渠道独立定频（沿用 `usage_query_interval_secs` 的形状），
    /// 由 `channel::balance_refresh` 的巡检按到期判定触发。
    /// **显式序列化 `null`**（无 skip_serializing_if）：`None = 跳过` =
    /// opt-in 关闭，与「旧数据无此键」本就该是同一状态，前端不需要
    /// 区分第三态（lead 裁定 2026-11-09）。
    #[serde(default)]
    pub balance_query_interval_secs: Option<u64>,
    /// 上次余额查询时间（unix 秒；`None` = 从未查过）。
    #[serde(default)]
    pub balance_last_query_at: Option<i64>,
    /// 上次余额查询失败原因（成功后清空为 `None`，即 JSON `null`）。
    #[serde(default)]
    pub balance_last_error: Option<String>,
    /// Verified fresh balance observation for the current direct-key wallet.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) balance_order_observed_at: Option<i64>,
    #[serde(default)]
    pub created_at: i64,
    #[serde(default)]
    pub updated_at: i64,
}

fn default_weight() -> u32 {
    1
}

fn default_status() -> String {
    "enabled".to_string()
}

fn default_key_status() -> String {
    "enabled".to_string()
}

/// 渠道下的一把 API Key。
///
/// 设计对齐 `tool_services::provider_keys`（多 Key 的成熟参考实现）：
/// 稳定 `id` + 加密 `secret` + 明文脱敏 `key_hint` + 健康状态。
/// - `secret` 落盘前经 `crypto::secret::seal_or_keep`（`enc1:`）；
/// - `key_hint` 由**明文**生成（首 8 + 末 4），便于用户在编辑界面区分是哪把；
/// - `cooldown_until` 由数据面在认证/额度失败时写入（unix 秒），到期前不参与选 key。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChannelKey {
    /// 稳定 id（新增时管理面生成；编辑时按 id 定位）
    pub id: String,
    /// 加密后的密钥（`enc1:` / `enc:` / 存量明文）
    #[serde(default)]
    pub secret: String,
    /// 明文脱敏提示（如 `sk-abc...wxyz`），**绝不含完整明文**
    #[serde(default)]
    pub key_hint: String,
    /// 用户可读备注（最多 100 字符；仅展示，不含密钥明文）
    #[serde(default)]
    pub note: String,
    /// enabled / disabled
    #[serde(default = "default_key_status")]
    pub status: String,
    /// 冷却截止时间（unix 秒）；`None` 或已过期 = 可用
    #[serde(default)]
    pub cooldown_until: Option<i64>,
    /// 最近一次失败原因（管理面出口前脱敏）
    #[serde(default)]
    pub last_error: Option<String>,
    /// 最近使用时间戳（unix 秒）
    #[serde(default)]
    pub last_used_at: Option<i64>,
    /// 加入时间（unix 秒）
    #[serde(default)]
    pub added_at: Option<i64>,
}

/// 写入前把渠道的明文密钥统一封成 `enc1:`（`api_key` 与多 Key 的 secret 同口径）。
///
/// 已带 `enc:` / `enc1:` 前缀的值原样保留（避免二次加密）；空值跳过。
fn seal_channel_secrets(ch: &mut Channel) {
    let data_dir = crate::crypto::secret::data_dir();
    if !ch.api_key.is_empty() && !ch.api_key.starts_with("enc:") && !ch.api_key.starts_with("enc1:")
    {
        ch.api_key = crate::crypto::secret::seal_or_keep(&ch.api_key, &data_dir);
    }
    for k in &mut ch.api_keys {
        if !k.secret.is_empty() && !k.secret.starts_with("enc:") && !k.secret.starts_with("enc1:") {
            k.secret = crate::crypto::secret::seal_or_keep(&k.secret, &data_dir);
        }
    }
}

/// 备用入口条数上限。
pub const MAX_BACKUP_BASE_URLS: usize = 8;

/// 备用入口是否「可信 HTTPS」。
///
/// 口径（对照 A2A `network_fallback::trusted`）：
/// - scheme 必须是 `https`（明文 HTTP 直接拒绝 —— 备用入口也是凭证出站口）；
/// - host 非空；**不接受 userinfo**（`https://user:pass@host` 会泄露凭证）；
/// - 端口必须为 443 或省略（不允许备用入口把流量带到非标端口）；
/// - 不允许 query / fragment（base_url 只表达地址前缀）。
pub fn backup_base_url_is_trusted(raw: &str) -> bool {
    let Ok(url) = url::Url::parse(raw.trim()) else {
        return false;
    };
    url.scheme() == "https"
        && url.host_str().is_some_and(|host| !host.is_empty())
        && url.username().is_empty()
        && url.password().is_none()
        && url.port_or_known_default() == Some(443)
        && url.query().is_none()
        && url.fragment().is_none()
}

/// 校验并归一化备用入口列表（管理面写入口）。
///
/// 规则：去首尾空白、丢弃空行、去重（保留首次出现顺序）、排除与主入口相同者、
/// 每条必须通过 [`backup_base_url_is_trusted`]、总数不超过
/// [`MAX_BACKUP_BASE_URLS`]。返回归一化后的列表，供 `Channel` 落盘。
///
/// 空列表合法（= 不启用备用入口）。
pub fn normalize_backup_base_urls(
    raw: &[String],
    primary_base_url: &str,
) -> Result<Vec<String>, String> {
    let primary = primary_base_url.trim().trim_end_matches('/');
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for (index, entry) in raw.iter().enumerate() {
        let url = entry.trim().trim_end_matches('/');
        if url.is_empty() || url == primary {
            continue;
        }
        if !backup_base_url_is_trusted(url) {
            return Err(format!(
                "备用入口第 {} 条不是可信 HTTPS 地址（要求 https://、默认 443 端口、不带用户名密码/查询串）：{url}",
                index + 1
            ));
        }
        if seen.insert(url.to_string()) {
            out.push(url.to_string());
        }
    }
    if out.len() > MAX_BACKUP_BASE_URLS {
        return Err(format!(
            "备用入口最多 {MAX_BACKUP_BASE_URLS} 条（当前 {} 条）",
            out.len()
        ));
    }
    Ok(out)
}

impl Channel {
    pub fn request_only_failures(&self) -> bool {
        self.api_keys.len() > 1 || self.failure_policy != ChannelFailurePolicy::Inherit
    }

    /// Extra in-place overload recovery is opt-in for single-credential channels.
    pub(crate) fn retries_in_place(&self) -> bool {
        self.failure_policy == ChannelFailurePolicy::RequestOnly && self.api_keys.len() <= 1
    }

    /// 是否启用
    pub fn is_enabled(&self) -> bool {
        self.status == "enabled"
    }

    /// 当前可用（enabled 且不在冷却期）的 Key 列表。
    ///
    /// 多 Key 渠道据此选 key；`api_keys` 为空时返回空列表，调用方应回落
    /// legacy 单 Key（[`Self::decode_api_key`]）。
    pub fn active_keys(&self) -> Vec<&ChannelKey> {
        self.active_keys_from(0).collect()
    }

    /// Visit the current key list once, wrapping at the end.
    pub(crate) fn active_keys_from(&self, start: usize) -> impl Iterator<Item = &ChannelKey> {
        let now = chrono::Utc::now().timestamp();
        let (before, after) = self.api_keys.split_at(start.min(self.api_keys.len()));
        let is_ready = move |key: &&ChannelKey| {
            key.status == "enabled" && key.cooldown_until.map(|t| t <= now).unwrap_or(true)
        };
        after.iter().chain(before).filter(is_ready)
    }

    /// 按稳定 id 查找一把 Key。
    pub fn key_by_id(&self, id: &str) -> Option<&ChannelKey> {
        self.api_keys.iter().find(|k| k.id == id)
    }

    /// 解密一把 Key 的存储值（认 `enc1:` / `enc:` / 存量明文）。
    pub fn decode_key_secret(stored: &str) -> String {
        crate::crypto::secret::open_secret(stored, &crate::crypto::secret::data_dir())
    }

    /// 解密指定 Key 的明文凭证。
    pub fn decode_key(&self, key: &ChannelKey) -> String {
        Self::decode_key_secret(&key.secret)
    }

    /// 记录 Key 级失败（错误文案 + 可选冷却），供数据面与管理面共用。
    pub fn record_key_failure(
        &mut self,
        attempted: &ChannelKey,
        error: &str,
        cooldown_until: Option<i64>,
    ) -> bool {
        // Editing a credential keeps its stable ID. A delayed response must
        // never assign the old credential's failure to the new secret.
        let Some(k) = self
            .api_keys
            .iter_mut()
            .find(|k| k.id == attempted.id && k.secret == attempted.secret)
        else {
            return false;
        };
        k.last_error = Some(error.to_string());
        k.last_used_at = Some(chrono::Utc::now().timestamp());
        if let Some(until) = cooldown_until {
            k.cooldown_until = Some(k.cooldown_until.map_or(until, |old| old.max(until)));
        }
        true
    }

    /// 管理面「按 Key 逐个尝试」的候选列表：`(key_id, 明文)`。
    ///
    /// 顺序：`active_keys()`（启用且未冷却）在前，其余 `api_keys`（停用/冷却中）
    /// 在后，均按 `api_keys` 原始顺序去重。`api_keys` 为空时回落 legacy 单 Key：
    /// 返回唯一候选 `("legacy", decode_api_key())`——**即便明文为空也返回**
    /// （免鉴权上游 / 无 Key 渠道仍需一次探测，保持历史测试行为）。
    pub fn key_candidates(&self) -> Vec<(String, String)> {
        if self.api_keys.is_empty() {
            return vec![("legacy".to_string(), self.decode_api_key())];
        }
        let active = self.active_keys();
        let mut seen = std::collections::HashSet::with_capacity(self.api_keys.len());
        let mut out = Vec::with_capacity(self.api_keys.len());
        for k in active {
            if seen.insert(k.id.clone()) {
                out.push((k.id.clone(), self.decode_key(k)));
            }
        }
        for k in &self.api_keys {
            if seen.insert(k.id.clone()) {
                out.push((k.id.clone(), self.decode_key(k)));
            }
        }
        out
    }

    /// 管理面默认取用的明文 Key：候选列表第一把（active 优先 → 其余 → legacy）。
    /// 无候选（理论上不会，legacy 恒有一条）返回空串。
    pub fn primary_key(&self) -> String {
        self.key_candidates()
            .into_iter()
            .next()
            .map(|(_, plain)| plain)
            .unwrap_or_default()
    }

    /// 运行期生效的备用入口（已过滤：仅可信 HTTPS、去重、排除与主入口相同者）。
    ///
    /// 写入时管理面已校验过一次；这里再过滤是**防御性**的：渠道记录可能来自
    /// 手改数据文件 / 旧版本 / 迁移导入，连接层绝不能拿到明文 HTTP 或带
    /// userinfo 的 URL。空列表 = 不启用备用入口（默认路径，零额外开销）。
    pub fn trusted_backup_base_urls(&self) -> Vec<String> {
        let primary = self.base_url.trim().trim_end_matches('/');
        let mut seen = std::collections::HashSet::new();
        let mut out = Vec::new();
        for raw in &self.backup_base_urls {
            let url = raw.trim().trim_end_matches('/');
            if url.is_empty()
                || url == primary
                || !backup_base_url_is_trusted(url)
                || !seen.insert(url.to_string())
            {
                continue;
            }
            out.push(url.to_string());
            if out.len() >= MAX_BACKUP_BASE_URLS {
                break;
            }
        }
        out
    }

    /// 是否支持指定模型（models 为空视为全支持）。
    ///
    /// 大小写不敏感（下游请求 `Deepseek-v4.1-Flash` 须命中清单里的
    /// `deepseek-v4.1-flash`，与 A2A `entry_id_in_manifest` 同口径）。
    pub fn supports_model(&self, model: &str) -> bool {
        if self.models.is_empty() {
            return true;
        }
        self.models.iter().any(|m| m.eq_ignore_ascii_case(model))
    }

    /// 调试/Playground 自动选路口径。
    ///
    /// 与 [`Self::supports_model`] 的差别：`models` 留空（= 全部）的渠道，
    /// 若已有 `discovered_models` 发现快照，则按快照收窄——避免高优先级的
    /// "全声明" 渠道在调试/Playground 自动选路时抢走它上游实际不提供的模型。
    /// 快照也为空（尚未拉取过模型列表）时保持全支持兜底。
    pub fn auto_pick_supports(&self, model: &str) -> bool {
        if !self.models.is_empty() {
            return self.models.iter().any(|m| m.eq_ignore_ascii_case(model));
        }
        self.discovered_models.is_empty()
            || self
                .discovered_models
                .iter()
                .any(|m| m.eq_ignore_ascii_case(model))
    }

    /// 对外暴露的有效模型清单（列表聚合 / 声明校验共用口径）。
    ///
    /// - `models` 非空 → 白名单，仅暴露 `models`
    ///   （`discovered_models` 只是拉取参考快照，不扩大白名单）
    /// - `models` 空 → "留空=全部"，用 `discovered_models` 提供具体清单
    pub fn effective_models(&self) -> &[String] {
        if !self.models.is_empty() {
            &self.models
        } else {
            &self.discovered_models
        }
    }

    /// 编码 api_key 用于存储（`enc:` + base64，**旧格式**）。
    ///
    /// ⚠️ 这是可逆的 Base64“混淆”而非加密，仅为**存量兼容**保留：
    /// 老数据以 `enc:` 落盘，读路径（[`Self::decode_api_key`] /
    /// `crypto::secret::open_secret`）仍认它。
    /// **新写入一律走 `crypto::secret::seal_or_keep`（`enc1:`
    /// AES-256-GCM）**，本函数只应出现在旧格式解码与测试里。
    pub fn encode_api_key(plain: &str) -> String {
        if plain.is_empty() {
            return String::new();
        }
        format!("enc:{}", general_purpose::STANDARD.encode(plain.as_bytes()))
    }

    /// 解码存储中的 api_key。
    ///
    /// 认三种形态（见 [`crate::crypto::secret::open_secret`]）：
    /// `enc1:`（AES-256-GCM 真加密）、`enc:`（旧混淆，存量）、明文（存量）。
    pub fn decode_api_key(&self) -> String {
        crate::crypto::secret::open_secret(&self.api_key, &crate::crypto::secret::data_dir())
    }

    /// 解码 `enc:` 前缀的密钥字符串（**只认旧格式**）。
    ///
    /// 供 `crypto::secret::open_secret` 的存量兼容分支复用同一
    /// 解码口径；新代码要解「可能已是 `enc1:`」的值时，请用
    /// `crypto::secret::open_secret` 而不是本函数。
    pub fn decode_api_key_value(stored: &str) -> String {
        if let Some(rest) = stored.strip_prefix("enc:") {
            general_purpose::STANDARD
                .decode(rest)
                .ok()
                .and_then(|b| String::from_utf8(b).ok())
                .unwrap_or_default()
        } else {
            stored.to_string()
        }
    }

    /// 渠道级模型映射的链式解析（仿 new-api ModelMappedHelper）。
    ///
    /// `gpt-4 → gpt-4-0613 → gpt-4-turbo`：沿链走到尾，循环检测避免死循环。
    /// 命中返回 `Some(最终名)`，未命中返回 `None`（调用方 fallback 全局/原名）。
    ///
    /// key 查找**大小写不敏感**：下游请求 `Deepseek-v4.1-Flash` 与映射 key
    /// `deepseek-v4.1-flash` 视为同一条链（与全局映射/清单匹配同口径）。
    pub fn resolve_channel_mapping(&self, model: &str) -> Option<String> {
        if self.model_mapping.is_empty() {
            return None;
        }
        let lookup = |name: &str| -> Option<&str> {
            self.model_mapping
                .iter()
                .find(|(key, _)| key.eq_ignore_ascii_case(name))
                .map(|(_, value)| value.as_str())
                .filter(|v| !v.is_empty())
        };
        let first = lookup(model)?;
        if first.eq_ignore_ascii_case(model) {
            // 自环 a→a：零分配视为无映射
            return None;
        }
        let Some(second) = lookup(first) else {
            // 单跳映射（最常见路径）：跳过 HashSet 分配
            return Some(first.to_string());
        };
        if second.eq_ignore_ascii_case(first) || second.eq_ignore_ascii_case(model) {
            return Some(first.to_string());
        }
        let mut current = second.to_string();
        let mut visited = std::collections::HashSet::with_capacity(4);
        visited.insert(model.to_ascii_lowercase());
        visited.insert(first.to_ascii_lowercase());
        visited.insert(current.to_ascii_lowercase());
        while let Some(next) = lookup(&current) {
            let next_lower = next.to_ascii_lowercase();
            if visited.contains(&next_lower) {
                return Some(current);
            }
            visited.insert(next_lower);
            current = next.to_string();
        }
        Some(current)
    }

    /// 取该渠道对某上游模型的成本价（可填可不填）。
    pub fn cost_price_for(&self, upstream_model: &str) -> Option<&ModelPrice> {
        self.cost_pricing.get(upstream_model)
    }
}

// ── 渠道连通性测试结果 ──────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChannelTestResult {
    pub success: bool,
    pub message: String,
    pub latency_ms: u64,
}

// ── ChannelStore ────────────────────────────────────────────────────

// ── 渠道×模型确定性失败隔离（P0-1/P0-2）────────────────────────────
//
// 404/模型下架与「余额不足类 400」是**上游的确定性事实**：同一渠道同一模型
// 每次重试都会得到同一结果。它们不应占用断路器（v1.0.157 决策：单模型下架
// 不熔断整条渠道），但必须在选路阶段被跳过，否则每个用户都会原样撞一次墙。
// 负缓存与断路器**正交**：独立存储、独立 TTL、不影响渠道其它模型。

/// 渠道×模型负缓存基础 TTL（404/模型下架）：15min，连击按 2× 翻倍。
pub const MODEL_ISOLATION_BASE_SECS: u64 = 900;
/// 负缓存 TTL 上限（6h）：防止一次误报 404 把模型永久钉死。
pub const MODEL_ISOLATION_MAX_SECS: u64 = 6 * 3600;
/// 瞬态过载（503 high demand/overloaded）的模型级短冷却基础时长（审计 P0-1）。
///
/// 503 是**服务级瞬态**，不是渠道不健康：冷却从渠道级（60s 起、指数到 600s）
/// 收敛到模型级 30s 起、指数到 300s，同渠道其它模型不受影响。
pub const TRANSIENT_MODEL_COOLDOWN_BASE_SECS: u64 = 30;
/// 瞬态模型级冷却上限（5min）。
pub const TRANSIENT_MODEL_COOLDOWN_MAX_SECS: u64 = 300;
/// 余额/配额耗尽的渠道级长隔离（30min）。
pub const BALANCE_CHANNEL_ISOLATION_SECS: u64 = 1800;
/// 隔离类告警去重窗（每渠道每类）。
pub const ISOLATION_ALERT_WINDOW_SECS: u64 = 600;

/// 渠道×模型负缓存条目（`until` 到期后自动放行——真实请求即半开探针）。
#[derive(Debug, Clone)]
struct ModelIsolation {
    until: Instant,
    strikes: u32,
}

/// 渠道×模型的**瞬态过载**短冷却条目（与确定性负缓存分开存储）。
#[derive(Debug, Clone)]
struct TransientModelCooldown {
    until: Instant,
    strikes: u32,
}

/// failover 隔离事件（[`ChannelStore::note_deterministic_isolation`] 产出）。
///
/// 仅用于**告警面**（日志 + `NotifyEvent`）；隔离动作已由存储层完成。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum IsolationEvent {
    /// 渠道×模型负缓存建立/延长（404 / 模型下架）。
    ModelIsolated {
        model: String,
        strikes: u32,
        ttl_secs: u64,
    },
    /// 渠道级余额/配额耗尽长隔离（402 或带余额证据的 400）。
    BalanceIsolated { ttl_secs: u64 },
    /// 渠道认证失败（401/403；凭证可能失效，账号侧同时进入长冷却）。
    AuthFailed,
}

/// 上游响应文本是否包含「余额/配额不足」证据（P0-1）。判定分两级：
///
/// 1. **反例白名单优先**：用户请求非法的典型标记（invalid_request /
///    context_length / payload too large …）一律 false；
/// 2. 中英文余额/配额提示白名单。
///
/// 宁窄勿宽：宁可漏判（退回 `ClientError` 现状），也**不能**把用户的坏请求
/// 误判成渠道余额耗尽——那会误隔离整条渠道，波及所有用户。
pub(crate) fn text_has_balance_evidence(
    message: &str,
    parsed: Option<&crate::bridge::UpstreamErrorView>,
) -> bool {
    let mut text = String::with_capacity(message.len() + 32);
    text.push_str(message);
    if let Some(p) = parsed {
        for part in [p.kind.as_deref(), p.code.as_deref(), p.message.as_deref()]
            .into_iter()
            .flatten()
        {
            text.push(' ');
            text.push_str(part);
        }
    }
    let lower = text.to_ascii_lowercase();
    const NEGATIVE: &[&str] = &[
        "invalid_request",
        "invalid request",
        "context_length",
        "context length",
        "maximum context",
        "payload",
        "too large",
        "temperature",
        "top_p",
        "max_tokens",
        "missing required",
        "unknown parameter",
        "parse error",
    ];
    if NEGATIVE.iter().any(|n| lower.contains(n)) {
        return false;
    }
    const HINTS: &[&str] = &[
        "insufficient",
        "quota",
        "balance",
        "credit",
        "billing",
        "payment",
        "余额",
        "积分",
        "额度",
        "欠费",
        "充值",
        "配额",
    ];
    HINTS.iter().any(|h| lower.contains(h))
}

#[derive(Clone, Copy)]
struct CooldownProbe {
    started: Instant,
    owner: u64,
}

fn next_dispatch_probe_owner() -> u64 {
    use std::sync::atomic::{AtomicU64, Ordering};
    static NEXT: AtomicU64 = AtomicU64::new(1);
    NEXT.fetch_add(1, Ordering::Relaxed)
}

pub(crate) struct WebsiteDispatchProbe {
    store: Arc<ChannelStore>,
    channel_id: String,
    owner: u64,
    cooldown_probe: bool,
    breaker_probe: bool,
}

impl Drop for WebsiteDispatchProbe {
    fn drop(&mut self) {
        if self.breaker_probe {
            self.store
                .circuit_breaker
                .release_owned_probe(&self.channel_id, self.owner);
        }
        if self.cooldown_probe {
            self.store
                .release_owned_cooldown_probe(&self.channel_id, self.owner);
        }
    }
}

/// 渠道存储 — 管理通用上游渠道，支持 CRUD、按模型调度选取与健康检查。
///
/// 参照 aisix Hub 的两级分发 + new-api channel_cache 的选取逻辑。
///
/// 阶段2增强（参照 burncloud crates/router/src/）：
/// - `circuit_breaker`：per-channel 断路器，`select_for_model` 过滤时跳过 Open 渠道
/// - `affinity_cache`：session+model 粘性路由，`select_for_model_with_affinity` 优先命中
/// - `health_tracker`：per-channel/model 健康状态追踪，`record_channel_*` 时记录
/// - `empty_response_counter`：连续空响应计数，超阈值由调用方触发故障处理
/// - `balancer`：RoundRobin 负载均衡，`select_for_model_round_robin` 使用
/// - `aimd`：per-channel AIMD 自适应限速（批次3）
/// - `scheduler`：CombinedScheduler 多因子调度（批次3）
pub struct ChannelStore {
    channels: RwLock<Vec<Channel>>,
    /// 读路径只读快照（每次写操作后在写锁内重建）。
    ///
    /// 热点读（每请求 `resolve` 里的模型定价判定）走它：`ArcSwap::load_full`
    /// 只做一次指针拷贝，不再 clone 数百个含凭证字段的 `Channel`。
    /// 写仍走 `RwLock<Vec<Channel>>` 就地修改（写远少于读），改完把新向量
    /// 发布到此，二者在同一把写锁内更新，天然一致。
    snapshot_cache: arc_swap::ArcSwap<Vec<Channel>>,
    /// 只读快照副本（写锁内随 `snapshot_cache` 同步发布），供外部缓存消费者使用。
    snapshot_arc_cache: arc_swap::ArcSwap<Vec<Arc<Channel>>>,
    store: Arc<FileStore>,
    /// channel cooldown table: channel_id -> cooldown expiry. Cooled-down channels are skipped during scheduling.
    /// 冷却到期后进入半开（见 [`Self::is_in_cooldown`]），不直接删除条目。
    cooldowns: dashmap::DashMap<String, Instant>,
    /// 冷却连续失败计数（指数退避：冷却 = 基础值 × 2^(连续失败次数-1)，上限 600s）。
    /// 成功恢复（clear_cooldown / record_channel_success）时清零。
    cooldown_failures: dashmap::DashMap<String, u32>,
    /// 半开探测在途标记：冷却到期后只放行首个试探请求，其余继续拦截。
    /// 值含占位时刻与身份；超过 TTL 的旧占位只由真实派发替换。
    /// 试探成功由 clear_cooldown 清除；试探失败由 mark_cooldown 清除并重新冷却。
    half_open_inflight: dashmap::DashMap<String, CooldownProbe>,
    /// `mark_used` 的**锁外**节流表：channel_id → 最近一次「刷新 `last_used_at`
    /// 并落盘」的 unix 时间戳（秒）。
    ///
    /// 仅作热路径快判据，权威值仍是 `Channel.last_used_at`；二者只在写锁内变更、
    /// 出锁后同步，故管理面读到的 `last_used_at` 语义不变（仍是最近一次使用时间）。
    /// 60s 窗口内的重复使用直接命中本表返回 —— 不再每请求抢 `channels` 写锁
    /// （旧实现每请求独占写锁 → 把并发选路的 `channels.read()` 全挡住）。
    last_used_throttle: dashmap::DashMap<String, i64>,
    /// per-channel 断路器（阶段2）
    circuit_breaker: circuit_breaker::CircuitBreaker,
    /// session+model 亲和性缓存（阶段2）
    affinity_cache: affinity::AffinityCache,
    /// per-channel/model 健康状态追踪器（阶段2）
    health_tracker: health_manager::ChannelStateTracker,
    /// 渠道健康档案（C1：30 天成功率/P95/熔断次数，跨重启持久化）
    health_archive: health_archive::HealthArchive,
    /// 连续空响应计数器（阶段2）
    empty_response_counter: empty_response::EmptyResponseCounter,
    /// 渠道×模型确定性失败负缓存（P0-1/P0-2）：键 `channel_id\x1fmodel` →
    /// 隔离到期时刻与连击数。与断路器正交：不计断路器、不影响渠道其它模型。
    model_isolations: dashmap::DashMap<String, ModelIsolation>,
    /// 渠道×模型**瞬态过载**短冷却（503 high demand/overloaded，审计 P0-1）：
    /// 30s 起、指数到 300s，只跳该模型；**不碰断路器、不冷却整个渠道**。
    transient_model_cooldowns: dashmap::DashMap<String, TransientModelCooldown>,
    /// 隔离类告警去重表：`channel_id\x1fclass` → 下次允许告警时刻。
    isolation_alert_until: dashmap::DashMap<String, Instant>,
    /// RoundRobin 负载均衡器（阶段2）
    balancer: balancer::RoundRobinBalancer,
    /// per-channel AIMD 自适应限速器（批次3）
    aimd: dashmap::DashMap<String, parking_lot::Mutex<aimd::AimdController>>,
    /// 懒加载去重：channel_id → 最近一次 fetch_upstream_models 完成时间（unix ts）
    /// 5 秒内同渠道不重复拉上游 /models，避免并发首启放大请求
    lazy_discover_inflight: dashmap::DashMap<String, std::sync::atomic::AtomicI64>,
    /// 三色令牌桶预算（批次3）
    /// 组合调度器（批次3）
    scheduler: parking_lot::RwLock<scheduler::CombinedScheduler>,
    /// 调度器权重配置缓存（读取用）
    scheduler_config_cache: parking_lot::RwLock<scheduler::SchedulerPolicyConfig>,
}

/// 渠道级候选粗筛闭包（#40 路由多规则 §1）：返回 `false` 的渠道在**候选构造
/// 阶段**（priority/weight 分组之前）就被裁掉。
///
/// 用 `dyn Fn` 而非泛型参数：调用点只有一两处，不必给整族 `select_for_model*`
/// 变体都加类型参数。闭包在渠道循环内求值，**不得分配**（典型实现只读
/// 进程内快照 + 掩码比较）。
pub type ChannelGate<'a> = &'a dyn Fn(&Channel) -> bool;

pub(crate) struct PreviewChannelSelection {
    pub candidates: Vec<Arc<Channel>>,
    pub excluded: Vec<(Channel, &'static str)>,
    pub has_model_match: bool,
}

/// 渠道的「家」键（`RouteStrategy::Provider` 分组用）。
///
/// 与 `plan_route` 的 provider 口径同源：存量插件渠道取 `plugin_provider`、
/// 存量账号型渠道取自身 id（二者都不再产生候选，仅为类型匹配完整）；
/// 其余渠道取协议族（`channel_type.as_str()`）。
fn channel_family_key(ch: &Channel) -> &str {
    match ch.channel_type {
        ChannelType::Plugin => ch.plugin_provider.as_str(),
        ChannelType::Account => ch.id.as_str(),
        other => other.as_str(),
    }
}

/// 单渠道目录漂移对账（P2-6②，**只读**）：声明 vs 发现差异 + 悬空映射统计。
///
/// `discovered` = 本轮拉回的上游模型清单。有效清单（`alive`）＝`models` 非空用
/// 白名单、空用本轮发现快照，`alive_source` 记判定依据。悬空判定与
/// [`crate::model::prune_stale_channel_mappings`] 同口径（链式保护 + 空 target
/// 坏条目 + 精确匹配）；`models` 与 `discovered` 皆空时返回 None（无判定依据）。
///
/// 返回 `Some` = 有漂移迹象（疑似下线 / 悬空映射），`None` = 无迹象。
/// 第一阶段（lead 裁定）只报告不删；第二阶段等报告数字确认后由调用方改调
/// [`ChannelStore::prune_stale_channel_mappings`]。
pub fn reconcile_channel_drift(ch: &Channel, discovered: &[String]) -> Option<serde_json::Value> {
    let (alive, alive_source): (Vec<String>, &'static str) = if !ch.models.is_empty() {
        (ch.models.clone(), "whitelist")
    } else {
        (discovered.to_vec(), "discovered")
    };
    let stale_mappings = crate::model::prune_stale_channel_mappings(&ch.model_mapping, &alive);
    // 声明了但上游本轮已不提供（疑似下线）；models 空 = 全支持，无下线概念
    let declared_not_found: Vec<String> = if ch.models.is_empty() {
        Vec::new()
    } else {
        ch.models
            .iter()
            .filter(|m| !discovered.contains(m))
            .cloned()
            .collect()
    };
    if declared_not_found.is_empty() && stale_mappings.is_empty() {
        return None;
    }
    Some(serde_json::json!({
        "id": ch.id,
        "name": ch.name,
        // 判定依据：whitelist = models 白名单 / discovered = 发现快照
        "alive_source": alive_source,
        "declared_not_found": declared_not_found,
        "stale_mappings": stale_mappings
            .iter()
            .map(|(a, t)| serde_json::json!({ "alias": a, "target": t }))
            .collect::<Vec<_>>(),
    }))
}

/// #33 阶段2 单轮删除上限（守卫3）：超限只报告不删，防一次快照异常大面积清空。
///
/// **限量按 plan 时的快照判定**，`execute_channel_prune` 在写锁内**重算**实际删除；
/// 二者间无 `.await`（同一轮同步段），但若有并发管理写把 `model_mapping` 改大，
/// 实际删除理论上可越过上限（窗口极窄、未观测）。残余风险登记于此：超限时整轮清空
/// `deletions`，判定与删除绑在同一轮内。
pub const CHANNEL_PRUNE_LIMIT: usize = 50;

/// 半开占位 TTL：冷却到期后 `is_dispatch_allowed` 占位放行首个试探请求，
/// 占位时刻记入 `half_open_inflight`。若试探在成功（`clear_cooldown`）或失败
/// （`mark_cooldown`）路径上均未走到，占位会残留；本 TTL 超时后由
/// `half_open_occupied` 惰性清除，防泄漏阻塞后续请求。
pub const HALF_OPEN_TTL: Duration = Duration::from_secs(120);

/// #33 阶段2：单渠道清理候选（由 `modelRefresh` 对账段按与
/// [`reconcile_channel_drift`] 同口径组装）。
#[derive(Debug, Clone)]
pub struct PruneCandidate {
    pub channel_id: String,
    pub channel_name: String,
    /// 判定依据来源：`"whitelist"`（`models` 白名单，可删）/
    /// `"discovered"`（上游快照，**只报不删**，见 [`plan_channel_prune`]）。
    pub alive_source: &'static str,
    /// 该渠道有效清单 `alive`，原样交给 [`ChannelStore::prune_stale_channel_mappings`]。
    pub alive: Vec<String>,
    /// 悬空映射明细 `(alias, target)`（与 `alive` 同口径算出）。
    pub stale_mappings: Vec<(String, String)>,
}

/// #33 阶段2 清理计划（纯函数产出，无副作用）。
#[derive(Debug, Default)]
pub struct PrunePlan {
    /// 本轮实际要删的渠道（仅 whitelist 源，且未超限量）。
    pub deletions: Vec<PruneCandidate>,
    /// 只报不删：discovered 源（永不删）+ 超限量被搁置的 whitelist 项。
    pub deferred: Vec<PruneCandidate>,
    /// 是否因超限量本轮不删。
    pub over_limit: bool,
    /// 计划删除总条数（= 全部 whitelist 源悬空条数，无论是否超限）。
    pub total_stale: usize,
}

/// 一条**实际被删除**的映射（阶段2 执行结果；快照与「待修清单」据此生成）。
#[derive(Debug, Clone)]
pub struct PrunedMapping {
    pub channel_id: String,
    pub channel_name: String,
    pub alias: String,
    pub target: String,
}

/// #33 阶段2 清理计划：守卫1（仅白名单源）+ 守卫3（单轮限量）的唯一判定点。
///
/// - **守卫1**：`alive_source != "whitelist"` ⇒ **永不删**，进 `deferred`。
///   理由：`discovered` 是上游快照，瞬时收窄（上游抖动/限流）会把仍有效的映射
///   误判成「下线」，据此删除是**不可逆误伤**；`whitelist` 是人类声明的，语义稳定。
/// - **守卫3**：可删总数 > `limit` ⇒ **全轮不删**（可删项全转入 `deferred`），
///   置 `over_limit=true`——防一次快照异常导致大面积清空。
///
/// 悬空为空的候选直接忽略。
pub fn plan_channel_prune(candidates: Vec<PruneCandidate>, limit: usize) -> PrunePlan {
    let mut deletions: Vec<PruneCandidate> = Vec::new();
    let mut deferred: Vec<PruneCandidate> = Vec::new();
    for candidate in candidates {
        if candidate.stale_mappings.is_empty() {
            continue;
        }
        if candidate.alive_source == "whitelist" {
            deletions.push(candidate);
        } else {
            deferred.push(candidate);
        }
    }
    let total_stale: usize = deletions.iter().map(|c| c.stale_mappings.len()).sum();
    let over_limit = total_stale > limit;
    if over_limit {
        deferred.append(&mut deletions);
    }
    PrunePlan {
        deletions,
        deferred,
        over_limit,
        total_stale,
    }
}

/// 执行 [`PrunePlan::deletions`]（阶段性副作用唯一发生点）。逐渠道调
/// [`ChannelStore::prune_stale_channel_mappings`]（其内部在写锁内重算），以**实际
/// 重算结果**为准，保证「删除数 == 快照条数」。
pub fn execute_channel_prune(
    store: &ChannelStore,
    deletions: &[PruneCandidate],
) -> Vec<PrunedMapping> {
    let mut removed: Vec<PrunedMapping> = Vec::new();
    for candidate in deletions {
        match store.prune_stale_channel_mappings(&candidate.channel_id, &candidate.alive) {
            Ok(items) => {
                for (alias, target) in items {
                    removed.push(PrunedMapping {
                        channel_id: candidate.channel_id.clone(),
                        channel_name: candidate.channel_name.clone(),
                        alias,
                        target,
                    });
                }
            }
            Err(error) => {
                tracing::warn!(
                    "[Prune] 渠道「{}」悬空映射清理失败：{error}",
                    candidate.channel_name
                );
            }
        }
    }
    removed
}

/// 构造删除快照（守卫2：删前落 KV，且**逐条可回填**）。
///
/// `deleted` = **实际删除**明细（由 [`execute_channel_prune`] 返回）——快照条数与
/// 删除数**逐条一致**（不以计划值为准，避免"计划与实删不符"）。`restore` 是
/// `{channel_id: {alias: target}}` 形态，可直接灌回对应渠道的 `model_mapping`。
pub fn build_prune_snapshot(deleted: &[PrunedMapping], at: i64) -> serde_json::Value {
    let mut restore = serde_json::Map::new();
    let mut items: Vec<serde_json::Value> = Vec::with_capacity(deleted.len());
    for item in deleted {
        items.push(serde_json::json!({
            "channel_id": item.channel_id,
            "channel_name": item.channel_name,
            "alias": item.alias,
            "target": item.target,
        }));
        restore
            .entry(item.channel_id.clone())
            .or_insert_with(|| serde_json::json!({}))
            .as_object_mut()
            .expect("restore 分组值恒为对象")
            .insert(item.alias.clone(), serde_json::json!(item.target));
    }
    serde_json::json!({
        "at": at,
        "trigger": "scheduled_task:modelRefresh",
        "limit": CHANNEL_PRUNE_LIMIT,
        "deleted_count": deleted.len(),
        "deleted": items,
        // 可直接灌回：{channel_id: {alias: target}}
        "restore": restore,
    })
}

/// 守卫4 落盘侧：**仅当本轮确有删除**才落快照（第 2 轮空 ⇒ 不写 `catalog:prune:last`，幂等）。
pub fn should_persist_prune_snapshot(deleted: &[PrunedMapping]) -> bool {
    !deleted.is_empty()
}

/// A queued last-use observation must not write a channel configuration snapshot.
struct ChannelLastUseWrite {
    id: String,
    created_at: i64,
    base_url: String,
    at: i64,
}

#[derive(Debug, thiserror::Error)]
#[error("stale channel last-use observation")]
struct StaleChannelLastUse;

impl ChannelLastUseWrite {
    fn from_channel(channel: &Channel, at: i64) -> Self {
        Self {
            id: channel.id.clone(),
            created_at: channel.created_at,
            base_url: channel.base_url.clone(),
            at,
        }
    }

    fn persist(self, store: &FileStore) -> anyhow::Result<bool> {
        let key = format!("channel:{}", self.id);
        let patch = move |current: Option<serde_json::Value>| -> anyhow::Result<serde_json::Value> {
            let mut current = current.ok_or(StaleChannelLastUse)?;
            let row = current
                .as_object_mut()
                .ok_or_else(|| anyhow::anyhow!("invalid stored channel row"))?;
            if row.get("id").and_then(serde_json::Value::as_str) != Some(self.id.as_str())
                || row
                    .get("created_at")
                    .and_then(serde_json::Value::as_i64)
                    .unwrap_or_default()
                    != self.created_at
                || row
                    .get("base_url")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or_default()
                    != self.base_url
                || row
                    .get("last_used_at")
                    .and_then(serde_json::Value::as_i64)
                    .is_some_and(|previous| previous >= self.at)
            {
                // Abort before writing, including the storage row's updated_at.
                return Err(StaleChannelLastUse.into());
            }
            row.insert("last_used_at".into(), serde_json::Value::from(self.at));
            Ok(current)
        };
        // SQL uses an actual transaction. For JSON, use the existing per-store
        // writer lock shared with deletion, not an unlocked get/put sequence.
        #[cfg(feature = "sqlite-kv")]
        let result =
            store.mutate_with_writes(&key, move |current| Ok((patch(current)?, Vec::new())));
        #[cfg(not(feature = "sqlite-kv"))]
        let result = store.mutate(&key, patch);

        match result {
            Ok(_) => Ok(true),
            Err(error) if error.is::<StaleChannelLastUse>() => Ok(false),
            Err(error) => Err(error),
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub(crate) enum ModelAllowlistEditError {
    #[error("Channel not found")]
    NotFound,
    #[error("{0}")]
    Refused(&'static str),
    #[error("Could not persist channel allowlist")]
    Storage(#[source] anyhow::Error),
}

#[allow(dead_code)] // 预留/未接线（见 main.rs 债务清单）
impl ChannelStore {
    pub fn new(store: Arc<FileStore>) -> Self {
        let s = Self {
            channels: RwLock::new(Vec::new()),
            snapshot_cache: arc_swap::ArcSwap::from_pointee(Vec::new()),
            snapshot_arc_cache: arc_swap::ArcSwap::from_pointee(Vec::new()),
            store: store.clone(),
            cooldowns: dashmap::DashMap::new(),
            cooldown_failures: dashmap::DashMap::new(),
            half_open_inflight: dashmap::DashMap::new(),
            last_used_throttle: dashmap::DashMap::new(),
            circuit_breaker: circuit_breaker::CircuitBreaker::with_defaults(),
            affinity_cache: affinity::AffinityCache::default(),
            health_tracker: health_manager::ChannelStateTracker::new(),
            health_archive: health_archive::HealthArchive::new(store.clone()),
            empty_response_counter: empty_response::EmptyResponseCounter::new(),
            model_isolations: dashmap::DashMap::new(),
            transient_model_cooldowns: dashmap::DashMap::new(),
            isolation_alert_until: dashmap::DashMap::new(),
            balancer: balancer::RoundRobinBalancer::new(),
            aimd: dashmap::DashMap::new(),
            lazy_discover_inflight: dashmap::DashMap::new(),
            scheduler: parking_lot::RwLock::new(scheduler::CombinedScheduler::default()),
            scheduler_config_cache: parking_lot::RwLock::new(
                scheduler::SchedulerPolicyConfig::default(),
            ),
        };
        let _ = s.load();
        s
    }

    /// 从存储加载所有渠道
    pub fn load(&self) -> anyhow::Result<()> {
        let keys = self.store.list("channel:")?;
        let mut channels = Vec::with_capacity(keys.len());
        for key in &keys {
            if let Some(ch) = self.store.get::<Channel>(key)? {
                channels.push(ch);
            }
        }
        channels.sort_by(|a, b| {
            b.priority
                .cmp(&a.priority)
                .then(a.created_at.cmp(&b.created_at))
        });
        let mut guard = self.channels.write();
        *guard = channels;
        self.publish_snapshot(&guard);
        Ok(())
    }

    /// 用当前渠道集合重建只读快照。
    ///
    /// **必须在持有 `channels` 写锁时调用**：把「改数据」与「换快照」放进
    /// 同一把写锁，保证并发写不会把旧版本快照覆盖回新版本（发布顺序 =
    /// 修改顺序）。`ArcSwap::store` 自身不加锁，不会与写锁互相重入。
    fn publish_snapshot(&self, channels: &[Channel]) {
        let request_only = channels
            .iter()
            .filter(|ch| ch.request_only_failures())
            .map(|ch| ch.id.clone())
            .collect();
        let newly_protected = self.circuit_breaker.sync_request_only(request_only);
        for id in &newly_protected {
            self.cooldowns.remove(id);
            self.cooldown_failures.remove(id);
            self.half_open_inflight.remove(id);
            self.aimd.remove(id);
        }
        if !newly_protected.is_empty() {
            self.refresh_cooldown_gauge();
        }
        self.snapshot_cache.store(Arc::new(channels.to_vec()));
        // 无锁候选快照必须与 snapshot_cache 同步发布；漏掉这行会让热路径选路永远读到空候选。
        self.snapshot_arc_cache
            .store(Arc::new(channels.iter().cloned().map(Arc::new).collect()));
    }

    fn persist(&self, ch: &Channel) -> anyhow::Result<()> {
        self.store.put(&format!("channel:{}", ch.id), ch)?;
        Ok(())
    }

    /// 锁外异步落盘：把渠道快照丢给 blocking 线程池写存储，
    /// 消除「parking_lot 写守卫内做同步 IO」的固有风险（与历史 save() 自重入
    /// 死锁同源）。失败仅记日志，不向调用方传播。
    fn persist_async(&self, ch: &Channel) {
        let key = format!("channel:{}", ch.id);
        self.store.put_async(key, ch.clone());
    }

    /// 列出所有渠道（返回拥有所有权的 `Vec`，会 clone 全部渠道）。
    ///
    /// 兼容既有调用方；热路径请改用 [`Self::snapshot`]，避免每请求深拷贝。
    pub fn list(&self) -> Vec<Channel> {
        self.channels.read().clone()
    }

    /// 只读渠道快照 —— 内容是 [`Self::list`] 的零拷贝版本（同一集合、同一顺序）。
    ///
    /// 复用写路径发布的 `Arc<Vec<Channel>>`：`load_full` 只做一次原子指针
    /// 拷贝，读侧无锁、无深拷贝。适合每请求都要遍历全量渠道的热路径
    /// （如 `ensure_model_priced` 的模型声明判定）。
    pub fn snapshot(&self) -> Arc<Vec<Channel>> {
        self.snapshot_cache.load_full()
    }

    /// 获取单个渠道
    pub fn get(&self, id: &str) -> Option<Channel> {
        self.channels.read().iter().find(|c| c.id == id).cloned()
    }

    /// 新增渠道
    pub fn add(&self, mut ch: Channel) -> anyhow::Result<Channel> {
        if ch.id.is_empty() {
            ch.id = uuid::Uuid::new_v4().to_string();
        }
        let now = chrono::Utc::now().timestamp();
        if ch.created_at == 0 {
            ch.created_at = now;
        }
        ch.updated_at = now;
        // 编码明文 api_key（enc:/enc1: 已编码值原样保留，明文升级 enc1:）
        // 多 Key 的 secret 走同一道封装。
        seal_channel_secrets(&mut ch);
        self.persist(&ch)?;
        let mut channels = self.channels.write();
        channels.push(ch.clone());
        // 维持排序
        channels.sort_by(|a, b| {
            b.priority
                .cmp(&a.priority)
                .then(a.created_at.cmp(&b.created_at))
        });
        self.publish_snapshot(&channels);
        Ok(ch)
    }

    /// 更新渠道
    pub fn update(&self, id: &str, mut ch: Channel) -> anyhow::Result<Channel> {
        ch.id = id.to_string();
        ch.updated_at = chrono::Utc::now().timestamp();
        seal_channel_secrets(&mut ch);
        // A channel edit invalidates prior balance observations for routing.
        // The displayed balance itself remains available as historical data.
        ch.balance_order_observed_at = None;
        self.persist(&ch)?;
        {
            let mut channels = self.channels.write();
            if let Some(pos) = channels.iter().position(|c| c.id == id) {
                channels[pos] = ch.clone();
            } else {
                channels.push(ch.clone());
            }
            channels.sort_by(|a, b| {
                b.priority
                    .cmp(&a.priority)
                    .then(a.created_at.cmp(&b.created_at))
            });
            self.publish_snapshot(&channels);
        }
        // 整条渠道被替换：清掉节流缓存（锁外），避免残留时间戳让后续 mark_used 误判。
        self.last_used_throttle.remove(id);
        Ok(ch)
    }

    /// Edit the latest whitelist without submitting unrelated channel fields.
    /// Scope the lock to this low-frequency admin write; the dispatch snapshot
    /// is published only after persistence succeeds.
    pub(crate) fn edit_model_allowlist(
        &self,
        id: &str,
        apply: impl FnOnce(&mut Channel) -> Result<bool, &'static str>,
    ) -> Result<(Channel, bool), ModelAllowlistEditError> {
        let mut channels = self.channels.write();
        let row = channels
            .iter_mut()
            .find(|row| row.id == id)
            .ok_or(ModelAllowlistEditError::NotFound)?;
        let mut next = row.clone();
        let changed = apply(&mut next).map_err(ModelAllowlistEditError::Refused)?;
        if changed {
            next.updated_at = chrono::Utc::now().timestamp();
            self.persist(&next)
                .map_err(ModelAllowlistEditError::Storage)?;
            *row = next.clone();
            self.publish_snapshot(&channels);
        }
        Ok((next, changed))
    }

    /// 删除渠道
    ///
    /// 除渠道本体与节流缓存外，还级联清理**按渠道 id 键控的运行状态**：
    /// 断路器、冷却/退避/半开占位、AIMD 控制器、健康追踪、健康档案内存态、
    /// 空响应计数、亲和缓存、懒发现去重、均衡器游标。不清会怎样：这些表
    /// 都以 channel_id 为键，渠道删除后条目永久残留（内存泄漏）；若日后
    /// 新建渠道复用了同一个 id（备份导入 / 手工指定），新渠道会继承旧渠道
    /// 的 Open 状态、限流窗口、半开租约与 AIMD 限额——表现为「刚加的渠道
    /// 一直不可调度」，排障时极难定位。
    ///
    /// 旧版账号池 KV（`acctses:`）已随账号池删除，无需级联清理。
    pub fn remove(&self, id: &str) -> anyhow::Result<()> {
        self.store.delete(&format!("channel:{id}"))?;
        {
            let mut channels = self.channels.write();
            channels.retain(|c| c.id != id);
            self.publish_snapshot(&channels);
        }
        // 锁外清理运行态缓存，防止 id 复用或条目泄漏。
        self.last_used_throttle.remove(id);
        self.circuit_breaker.remove(id);
        self.cooldowns.remove(id);
        self.cooldown_failures.remove(id);
        self.half_open_inflight.remove(id);
        self.aimd.remove(id);
        self.health_tracker.remove(id);
        self.health_archive.forget(id);
        self.empty_response_counter.force_reset(id);
        self.affinity_cache.forget_channel(id);
        self.lazy_discover_inflight.remove(id);
        self.balancer.clear_for_channel(id);
        // P1 指标：冷却中渠道数（删除低频路径，重算成本可接受）
        self.refresh_cooldown_gauge();
        Ok(())
    }

    /// 选取支持指定模型的可用渠道列表（按 priority 降序；同优先级按 weight 加权随机）。
    ///
    /// 参照 aisix routing：failover 时调用方依次尝试返回的渠道列表。
    ///
    /// 阶段2增强：过滤阶段额外跳过断路器打开的渠道（`circuit_breaker.allow_request`）。
    /// 该增强向后兼容——断路器默认全 Closed（`allow_request` 对未知渠道返回 true），
    /// 不影响既有行为；仅在 `record_channel_failure` 累计达阈值后才生效。
    ///
    /// 批次3增强：过滤阶段额外跳过 AIMD 冷却中的渠道（`aimd_allows`）。
    ///
    /// 仅供 [`Self::select_for_model_with_affinity`] / [`Self::select_for_model_
    /// round_robin`] 两个未接线的包装方法复用；数据面走 [`Self::select_for_model
    /// _filtered`]（带能力粗筛）。
    pub fn select_for_model(&self, model: &str) -> Vec<Channel> {
        self.select_for_model_filtered(model, None)
    }

    /// [`Self::select_for_model`] 的**带能力粗筛**版本（#40 路由多规则 §1）。
    ///
    /// `coarse` 与既有过滤条件（启用 / 模型声明 / 冷却 / 断路器 / AIMD）同一
    /// 位置求值，即「候选构造阶段」—— 被裁的渠道不进后续 priority/weight 分组，
    /// 也不进 failover 循环。传 `None` 时与今天逐字节等价（这是默认形态：
    /// `RoutingPolicy.enabled=false` / 请求无能力需求时都不接粗筛）。
    pub fn select_for_model_filtered(
        &self,
        model: &str,
        coarse: Option<ChannelGate<'_>>,
    ) -> Vec<Channel> {
        // 兼容包装：管理面/测试仍要 owned 渠道；数据面走 `_arc` 版本避免深拷贝。
        self.select_for_model_filtered_arc(model, coarse)
            .into_iter()
            .map(|c| (*c).clone())
            .collect()
    }

    /// [`Self::select_for_model_filtered`] 的 `Arc` 版本（数据面热路径）。
    ///
    /// 每请求都会调用；返回的 `Arc<Channel>` 让下游（`plan_route` 裁剪、
    /// `BridgeCandidate`、failover 循环）只做指针 clone，不再重复深拷贝
    /// `Channel`（含 4 个 Vec + 2 个 HashMap）。从存储快照克隆**一次**进
    /// `Arc`，之后一路共享。指数时钟实现按权重无放回抽样。
    pub fn select_for_model_filtered_arc(
        &self,
        model: &str,
        coarse: Option<ChannelGate<'_>>,
    ) -> Vec<Arc<Channel>> {
        let mut candidates = self.collect_candidates(model, coarse);
        let mut rng = rand::thread_rng();
        // Independent exponential clocks: P(first=i) = weight_i / sum(weights).
        // Cache each draw once, keeping priority strictly ahead of the random key.
        candidates.sort_by_cached_key(|ch| {
            let u: f64 = rng.sample(rand::distributions::Open01);
            let time = -u.ln() / f64::from(ch.weight.max(1));
            (std::cmp::Reverse(ch.priority), time.to_bits())
        });
        candidates
    }

    /// 候选构造阶段（过滤 + 从无锁 `Arc` 快照克隆指针，保持存储顺序）。
    ///
    /// 过滤条件与 [`Self::select_for_model_filtered_arc`] 完全一致（启用 /
    /// 模型声明 / 冷却 / 断路器 / AIMD / 能力粗筛）。顺序优先与家内轮询需要
    /// **确定性**候选线，因此把「过滤」与「策略排序」拆开，避免顺序语义被
    /// 加权随机的摇序污染。
    fn collect_candidates(
        &self,
        model: &str,
        coarse: Option<ChannelGate<'_>>,
    ) -> Vec<Arc<Channel>> {
        self.collect_candidates_using(
            model,
            coarse,
            |id| {
                if !self.is_dispatch_allowed(id) {
                    Some("channel_cooldown")
                } else if !self.circuit_breaker.allow_request(id) {
                    Some("circuit_unavailable")
                } else {
                    None
                }
            },
            |_, _| {},
        )
    }

    fn collect_candidates_using(
        &self,
        model: &str,
        coarse: Option<ChannelGate<'_>>,
        dispatch_exclusion: impl Fn(&str) -> Option<&'static str>,
        mut record_exclusion: impl FnMut(&Channel, &'static str),
    ) -> Vec<Arc<Channel>> {
        self.channels
            .read()
            .iter()
            .filter(|c| c.channel_type.has_runtime_dispatch())
            .filter(|c| {
                // Non-scoped routing keeps its original order. Reject an explicit
                // scope before stateful gates can claim a recovery probe.
                let reason = if !c.is_enabled() {
                    Some("channel_disabled")
                } else if !c.auto_pick_supports(model) {
                    Some("model_not_declared")
                } else if coarse.is_some_and(|gate| !gate(c)) {
                    Some("capability_unavailable")
                } else if let Some(reason) = dispatch_exclusion(&c.id) {
                    Some(reason)
                } else if !self.aimd_allows(&c.id) {
                    Some("aimd_limited")
                } else if self.is_model_isolated(&c.id, model) {
                    Some("model_isolated")
                } else if self.is_transient_model_cooling(&c.id, model) {
                    Some("model_cooldown")
                } else {
                    None
                };
                if let Some(reason) = reason {
                    record_exclusion(c, reason);
                    false
                } else {
                    true
                }
            })
            .cloned()
            .map(Arc::new)
            .collect()
    }

    /// 只读解释「这个模型为什么候选为空」：返回被过滤渠道的首个命中原因码。
    ///
    /// 与 [`Self::collect_candidates`] 的过滤条件同源，但**无副作用**：
    /// - 冷却判定用 [`Self::is_in_cooldown`]（纯查询），**不**调用
    ///   [`Self::is_dispatch_allowed`]（后者会占用半开试探名额）；
    /// - 断路器走只读开关与 Open 状态判断，不消耗试探租约。
    ///
    /// 原因码（`&'static str`，前端/日志按码映射文案）：
    /// `channel_disabled` / `cooldown` / `cooldown_probe_in_flight` / `circuit_open` / `model_isolated` /
    /// `model_transient_cooldown` / `aimd_limited`。
    /// 只为排障服务：调用方（resolve 在候选为空且开启 route_replay 时）
    /// 规模 O(渠道数)、零 String 分配（channel_id 克隆一次）。
    pub fn explain_filtered(&self, model: &str) -> Vec<(String, &'static str)> {
        let mut out = Vec::new();
        for c in self.channels.read().iter() {
            if !c.channel_type.has_runtime_dispatch() || !c.auto_pick_supports(model) {
                continue;
            }
            if !c.is_enabled() {
                out.push((c.id.clone(), "channel_disabled"));
            } else if let Some(reason) = self.cooldown_block_reason(&c.id) {
                out.push((c.id.clone(), reason));
            } else if self.circuit_breaker.is_open_for_routing(&c.id) {
                out.push((c.id.clone(), "circuit_open"));
            } else if self.is_model_isolated(&c.id, model) {
                out.push((c.id.clone(), "model_isolated"));
            } else if self.is_transient_model_cooling(&c.id, model) {
                out.push((c.id.clone(), "model_transient_cooldown"));
            } else if self.circuit_breaker.is_rate_limited(&c.id) || !self.aimd_allows(&c.id) {
                out.push((c.id.clone(), "aimd_limited"));
            }
        }
        out
    }

    /// 顺序优先 / 队首独占（对齐上游 `order`）：priority 降序、同优先级按
    /// 存储顺序（稳定排序）——队首即首挑，后续只作 failover 顺延。
    pub fn select_for_model_order_arc(
        &self,
        model: &str,
        coarse: Option<ChannelGate<'_>>,
    ) -> Vec<Arc<Channel>> {
        let mut candidates = self.collect_candidates(model, coarse);
        candidates.sort_by_key(|b| std::cmp::Reverse(b.priority));
        candidates
    }

    /// 家内轮询（对齐上游 `provider`）：家之间按「家内最优候选的优先级」
    /// 保持先后（= 各家首次出现的位置），同一家内部按游标轮流使用。
    ///
    /// 「家」的判定与 `plan_route` 的 provider 口径同源：
    /// - 存量插件渠道 → `plugin_provider`（真实 provider）；
    /// - 存量账号型渠道 → 渠道自身（不再产生候选，仅为类型匹配完整）；
    /// - 其余 → `channel_type`。
    pub fn select_for_model_provider_arc(
        &self,
        model: &str,
        coarse: Option<ChannelGate<'_>>,
    ) -> Vec<Arc<Channel>> {
        let ordered = self.select_for_model_order_arc(model, coarse);
        self.arrange_provider_candidates(model, ordered, true, None)
    }

    fn arrange_provider_candidates(
        &self,
        model: &str,
        ordered: Vec<Arc<Channel>>,
        rotate: bool,
        balance_orders: Option<&consumption::ProviderBalanceOrders>,
    ) -> Vec<Arc<Channel>> {
        // 按首次出现切段：有序线上某家第一次出现的位置 = 该家最优优先级，
        // 段序即为「各家最优候选之间」的优先级顺序（与上游 `provider_order` 一致）。
        let mut groups: Vec<(String, Vec<Arc<Channel>>)> = Vec::new();
        for ch in ordered {
            let key = channel_family_key(&ch).to_string();
            match groups.iter_mut().find(|(name, _)| *name == key) {
                Some((_, members)) => members.push(ch),
                None => groups.push((key, vec![ch])),
            }
        }
        let mut arranged: Vec<Arc<Channel>> = Vec::new();
        for (key, mut members) in groups {
            let len = members.len();
            if len <= 1 {
                arranged.extend(members);
                continue;
            }
            let balance_order = balance_orders.and_then(|orders| orders.get(&key)).copied();
            let balance_now = balance_order.map(|_| chrono::Utc::now().timestamp());
            if let (Some(order), Some(now)) = (balance_order, balance_now) {
                if consumption::sort_by_balance(&mut members, order, now) {
                    arranged.extend(members);
                    continue;
                }
            }
            // 家内游标：与 round_robin 共用同一把 per-group 计数器
            // （按 model + 家区分；取模只对**这一家过滤后的成员数**做）。
            let group_id = format!("provider:{model}:{key}");
            let start = if rotate {
                self.balancer.next_index(&group_id, len)
            } else {
                0
            };
            members.rotate_left(start);
            if let (Some(order), Some(now)) = (balance_order, balance_now) {
                consumption::sort_wallet_slots(&mut members, order, now);
            }
            arranged.extend(members);
        }
        arranged
    }

    /// 渠道是否处于冷却期（**纯查询，无副作用**）。
    ///
    /// 硬熔断口径（与 AIMD 自适应限速区分）：本冷却由 [`Self::mark_cooldown`]
    /// 触发（错误重试/超时/连接失败），是**粗粒度硬熔断**——冷却期内一律不调度；
    /// AIMD 的 Cooldown 是**自适应限速恢复**（429 后降限额、试探回升），二者互补、
    /// 互不替代（见 aimd.rs 模块注释）。
    ///
    /// **纯查询约束**：本方法不得写 `half_open_inflight`——它被看板轮询、诊断、
    /// `/v1/models` 过滤等查询型调用点使用，写副作用会误占半开名额，使真实流量
    /// 被拦、半开探测失效。真正的放行由生产选择器或网站的实际派发执行。
    pub fn is_in_cooldown(&self, id: &str) -> bool {
        self.cooldown_block_reason(id).is_some()
    }

    /// Read-only replay snapshot. An active timer and a recovery probe already
    /// owned by another request block selection for different reasons.
    fn cooldown_block_reason(&self, id: &str) -> Option<&'static str> {
        if self.request_only_failures(id) {
            return None;
        }
        let expiry = self.cooldowns.get(id)?;
        if *expiry > Instant::now() {
            Some("cooldown")
        } else if self.half_open_occupied(id) {
            Some("cooldown_probe_in_flight")
        } else {
            None
        }
    }

    /// Expired markers are replaced atomically by the next dispatch. A
    /// query must not erase a newer probe while checking an old marker.
    fn half_open_occupied(&self, id: &str) -> bool {
        self.half_open_inflight
            .get(id)
            .is_some_and(|lease| lease.started.elapsed() <= HALF_OPEN_TTL)
    }

    /// 既有生产选择器使用的有副作用放行决策。
    ///
    /// 与 [`Self::is_in_cooldown`] 的区别：本方法在冷却到期时**原子占位**半开名额
    /// 并放行首个试探请求，其余并发请求被拦截。看板/诊断/模型列表等查询型调用点
    /// **不得**调用本方法（会误占名额），应使用纯查询的 `is_in_cooldown`。
    ///
    /// 半开探测：冷却到期 → 占位 `half_open_inflight`，名额空或占位已过
    /// [`HALF_OPEN_TTL`] 才放行；名额在有效期内被占 → 拦截，**且不刷新占位
    /// 时刻**（旧实现每次调用都 `insert` 一遍，等于把 TTL 一直往后续期：
    /// 占位者一旦没走到成功/失败路径，只要还有请求进来，名额就永不超时，
    /// 渠道被永久卡在半开拦截态）。试探成功由 `clear_cooldown` /
    /// `record_channel_success` 清除占位恢复，试探失败由 `mark_cooldown`
    /// 清除占位并重新冷却。
    pub fn is_dispatch_allowed(&self, id: &str) -> bool {
        self.acquire_owned_cooldown_probe(id, 0).is_ok()
    }

    fn acquire_owned_cooldown_probe(&self, id: &str, owner: u64) -> Result<bool, &'static str> {
        if self.request_only_failures(id) {
            return Ok(false);
        }
        let Some(expiry) = self.cooldowns.get(id) else {
            return Ok(false);
        };
        let probe = CooldownProbe {
            started: Instant::now(),
            owner,
        };
        if *expiry > probe.started {
            return Err("channel_cooldown");
        }
        match self.half_open_inflight.entry(id.to_string()) {
            dashmap::mapref::entry::Entry::Vacant(slot) => {
                slot.insert(probe);
            }
            dashmap::mapref::entry::Entry::Occupied(mut slot) => {
                if probe.started.saturating_duration_since(slot.get().started) <= HALF_OPEN_TTL {
                    return Err("cooldown_probe_in_flight");
                }
                *slot.get_mut() = probe;
            }
        }
        Ok(true)
    }

    fn release_owned_cooldown_probe(&self, id: &str, owner: u64) {
        self.half_open_inflight
            .remove_if(id, |_, probe| probe.owner == owner);
    }

    /// Website calls plan read-only. Holding the selected probe in the
    /// response or dispatch future makes retry, timeout and cancellation safe.
    pub(crate) fn claim_website_dispatch(
        self: &Arc<Self>,
        id: &str,
    ) -> Result<Option<Arc<WebsiteDispatchProbe>>, &'static str> {
        let owner = next_dispatch_probe_owner();
        let cooldown_probe = self.acquire_owned_cooldown_probe(id, owner)?;
        let breaker_probe = match self.circuit_breaker.acquire_owned_probe(id, owner) {
            Ok(acquired) => acquired,
            Err(reason) => {
                if cooldown_probe {
                    self.release_owned_cooldown_probe(id, owner);
                }
                return Err(reason);
            }
        };
        Ok((cooldown_probe || breaker_probe).then(|| {
            Arc::new(WebsiteDispatchProbe {
                store: Arc::clone(self),
                channel_id: id.to_string(),
                owner,
                cooldown_probe,
                breaker_probe,
            })
        }))
    }

    /// 将渠道置入冷却期（暂时不调度，冷却到期后自动恢复）。
    ///
    /// 参照 aisix RuntimeStatus::Cooldown：可重试错误发生时短期冷却，
    /// 而非永久 disable。冷却到期后走半开探测（见 [`Self::is_in_cooldown`]），
    /// 试探成功由 [`Self::clear_cooldown`] / `record_channel_success` 恢复。
    ///
    /// **硬熔断口径**：本方法是粗粒度**硬熔断**（错误重试/超时/连接失败触发），
    /// 冷却按**指数退避**倍增——`duration_secs` 为基础值，冷却时长 =
    /// `duration_secs × 2^(连续失败次数-1)`，上限 600s。与 AIMD 的 Cooldown
    /// （限速类自适应恢复，见 aimd.rs）互补：AIMD 管限速适应，本管硬熔断。
    pub fn mark_cooldown(&self, id: &str, error: String, duration_secs: u64) {
        if self.request_only_failures(id) {
            return;
        }
        if !error.is_empty() {
            let mut channels = self.channels.write();
            if let Some(ch) = channels.iter_mut().find(|c| c.id == id) {
                // 落库前脱敏（#42）：冷却触发的报错同样可能带上游正文
                // （各协议面调用点都是 `e.to_string()`），凭证形态必须
                // 拦在库内——与 mark_unhealthy 同口径。
                ch.last_error = Some(crate::error_translate::sanitize_error_message(&error));
                ch.updated_at = chrono::Utc::now().timestamp();
            }
            self.publish_snapshot(&channels);
        }
        // 指数退避：连续失败次数 +1，冷却时长翻倍（上限 600s）。
        // 若为半开试探失败，清除在途标记，重新进入完整冷却。
        let streak = {
            let mut entry = self.cooldown_failures.entry(id.to_string()).or_insert(0);
            *entry += 1;
            *entry
        };
        let factor = 1u64 << (streak - 1).min(6); // 2^(streak-1)，streak-1 上限 6（64x）
        let backoff_secs = duration_secs.saturating_mul(factor).min(600);
        self.half_open_inflight.remove(id);
        let expiry = Instant::now() + Duration::from_secs(backoff_secs);
        self.cooldowns.insert(id.to_string(), expiry);
        // P1 指标：冷却中渠道数（冷却事件是低频路径，重算成本可接受；
        // 只读不清扫——清扫过期条目会改 is_dispatch_allowed 的半开判定）
        self.refresh_cooldown_gauge();
        tracing::warn!(
            channel_id = id,
            scope = "channel",
            event = "channel_cooldown_started",
            cooldown_secs = backoff_secs,
            backoff_factor = factor,
            consecutive_failures = streak,
            "channel entered failure cooldown"
        );
    }

    /// 余额/配额类渠道级长隔离（P0-1）。
    ///
    /// 与 [`Self::mark_cooldown`] 的区别：**不参与 600s 指数退避上限**——
    /// 余额耗尽需要充值/人工介入，十几分钟的周期探测只会让下一个用户继续
    /// 碰壁（审计事故链：每 60s 一个用户原样吃 400）。`cooldown_failures`
    /// 不递增：余额类不是瞬态抖动，不应影响后续普通冷却的退避起点。
    /// 到期后与普通冷却同走半开（[`Self::is_dispatch_allowed`] 只放行
    /// 首个试探）；成功探测由 `clear_cooldown` 清除，管理员 reset 同样清除。
    pub fn mark_balance_isolation(&self, id: &str, error: String, duration_secs: u64) {
        if self.request_only_failures(id) {
            return;
        }
        if !error.is_empty() {
            let mut channels = self.channels.write();
            if let Some(ch) = channels.iter_mut().find(|c| c.id == id) {
                ch.last_error = Some(crate::error_translate::sanitize_error_message(&error));
                ch.updated_at = chrono::Utc::now().timestamp();
            }
            self.publish_snapshot(&channels);
        }
        self.half_open_inflight.remove(id);
        let expiry = Instant::now() + Duration::from_secs(duration_secs.max(60));
        self.cooldowns.insert(id.to_string(), expiry);
        self.refresh_cooldown_gauge();
        tracing::warn!(
            channel_id = id,
            scope = "channel",
            event = "channel_balance_isolation_started",
            cooldown_secs = duration_secs.max(60),
            "channel entered balance/quota isolation"
        );
    }

    /// 清除渠道冷却（手动恢复、健康检查通过、或半开试探成功后调用）。
    ///
    /// 同时清零指数退避的连续失败计数与半开在途标记，使渠道回到
    /// 「无冷却、无退避累积」的初始状态。
    ///
    /// **限流类冷却保留**：断路器处于限流窗口（429 Retry-After / 认证与余额
    /// 故障的 30 分钟强制冷却）时，这段时间里到达的成功多来自窗口开始前
    /// 就在飞的请求——它们不代表上游已恢复。清掉后下一个请求立刻重新撞墙，
    /// 把上游惩罚窗口越撞越长；窗口到期由断路器 `Instant` 比较自然失效
    ///（管理面手动恢复走 `CircuitBreaker::reset`）。此时只释放探测/半开
    /// 标记（本次试探已结束），冷却表与退避计数原样保留。
    pub fn clear_cooldown(&self, id: &str) {
        if self.circuit_breaker.is_rate_limited(id) {
            self.half_open_inflight.remove(id);
            return;
        }
        self.cooldowns.remove(id);
        self.cooldown_failures.remove(id);
        self.half_open_inflight.remove(id);
        // P1 指标：冷却中渠道数（冷却事件是低频路径，重算成本可接受）
        self.refresh_cooldown_gauge();
    }

    /// 清除某插件账号对应合成渠道 `plugin-route:*:<account_id>` 的冷却/限流/模型冷却。
    ///
    /// `model` 为 None（或空串）时清掉该账号全部模型级负缓存/瞬态冷却、渠道冷却
    /// 并复位断路器；指定 model 时只清该模型的负缓存与瞬态冷却。返回清除条目数。
    pub fn clear_plugin_account_cooldowns(&self, account_id: &str, model: Option<&str>) -> usize {
        let suffix = format!(":{account_id}");
        let is_acct = |ch: &str| {
            ch.starts_with(crate::bridge::PLUGIN_ROUTE_CHANNEL_PREFIX) && ch.ends_with(&suffix)
        };
        let wanted = model
            .map(str::trim)
            .filter(|m| !m.is_empty())
            .map(|m| m.to_ascii_lowercase());
        let mut cleared = 0usize;
        if wanted.is_none() {
            let cooldown_ids: Vec<String> = self
                .cooldowns
                .iter()
                .filter(|e| is_acct(e.key()))
                .map(|e| e.key().clone())
                .collect();
            for id in &cooldown_ids {
                self.cooldowns.remove(id);
                self.cooldown_failures.remove(id);
                self.half_open_inflight.remove(id);
            }
            cleared += cooldown_ids.len();
            self.refresh_cooldown_gauge();
            let breaker_ids: Vec<String> = self
                .circuit_breaker
                .snapshot_all()
                .into_iter()
                .filter(|s| is_acct(&s.channel_id))
                .map(|s| s.channel_id)
                .collect();
            for id in &breaker_ids {
                self.circuit_breaker.reset(id);
            }
        }
        let iso_keys: Vec<String> = self
            .model_isolations
            .iter()
            .filter(|e| {
                let key = e.key();
                let mut parts = key.split('\x1f');
                let ch = parts.next().unwrap_or("");
                let mdl = parts.next().unwrap_or("");
                is_acct(ch) && wanted.as_ref().is_none_or(|w| w == mdl)
            })
            .map(|e| e.key().clone())
            .collect();
        for key in &iso_keys {
            self.model_isolations.remove(key);
        }
        cleared += iso_keys.len();
        let transient_keys: Vec<String> = self
            .transient_model_cooldowns
            .iter()
            .filter(|e| {
                let key = e.key();
                let mut parts = key.split('\x1f');
                let ch = parts.next().unwrap_or("");
                let mdl = parts.next().unwrap_or("");
                is_acct(ch) && wanted.as_ref().is_none_or(|w| w == mdl)
            })
            .map(|e| e.key().clone())
            .collect();
        for key in &transient_keys {
            self.transient_model_cooldowns.remove(key);
        }
        cleared += transient_keys.len();
        cleared
    }

    /// 刷新「冷却中渠道数」指标（P1）：只读统计未过期条目，不清扫
    /// （清扫会改变 is_dispatch_allowed 对半开占位的判定，见其注释）。
    fn refresh_cooldown_gauge(&self) {
        let now = Instant::now();
        // DashMap 迭代产出 RefMulti 守卫（非元组），按 .value() 取条目
        let n = self
            .cooldowns
            .iter()
            .filter(|entry| *entry.value() > now)
            .count() as u64;
        crate::metrics::global().set_channels_cooldown(n);
    }

    /// 标记渠道不健康（记录错误信息，禁用）
    pub fn mark_unhealthy(&self, id: &str, error: String) {
        let mut channels = self.channels.write();
        if let Some(ch) = channels.iter_mut().find(|c| c.id == id) {
            if !ch.request_only_failures() {
                ch.status = "disabled".to_string();
            }
            // 落库前脱敏（#42）：上游错误正文可能回显凭证（401/403 常回显
            // 密钥/账号标识），该字段经 mask_channel 出界面；写入侧一道覆盖
            // 所有调用点（同 balance_last_error 口径），排障原文在调用方日志。
            ch.last_error = Some(crate::error_translate::sanitize_error_message(&error));
            ch.updated_at = chrono::Utc::now().timestamp();
            // 锁内只改状态，落盘用快照异步执行（put_async 序列化的是持有期间的完整副本，
            // 不会用旧快照覆盖：后续并发修改会再次触发落盘并带上最新值）
            self.persist_async(ch);
        }
        self.publish_snapshot(&channels);
    }

    /// 标记渠道健康（恢复启用）
    pub fn mark_healthy(&self, id: &str) {
        let mut channels = self.channels.write();
        if let Some(ch) = channels.iter_mut().find(|c| c.id == id) {
            if !ch.request_only_failures() {
                ch.status = "enabled".to_string();
            }
            ch.last_error = None;
            ch.updated_at = chrono::Utc::now().timestamp();
            if let Err(e) = self.persist(ch) {
                tracing::error!("Failed to persist channel {} mark_healthy: {}", id, e);
            }
        }
        self.publish_snapshot(&channels);
    }

    /// 在 `channels` 写锁内原地记录 Key 级失败（脱敏后写 `last_error` + 可选冷却）。
    ///
    /// 数据面认证失败回写走这里，替代 `get → 改 → update` 整条替换的读改写路径
    /// （并发管理编辑同一渠道时后者会互相覆盖）。写入前统一
    /// [`crate::error_translate::sanitize_error_message`] 脱敏——Key 级错误同样
    /// 可能回显凭证，且该字段经 `mask_channel` 出界面。
    pub fn record_key_failure(
        &self,
        channel_id: &str,
        attempted: &ChannelKey,
        error: &str,
        cooldown_until: Option<i64>,
    ) {
        let sanitized = crate::error_translate::sanitize_error_message(error);
        let mut channels = self.channels.write();
        if let Some(ch) = channels.iter_mut().find(|c| c.id == channel_id) {
            if ch.record_key_failure(attempted, &sanitized, cooldown_until) {
                ch.updated_at = chrono::Utc::now().timestamp();
                self.persist_async(ch);
                self.publish_snapshot(&channels);
            }
        }
    }

    /// 渠道测试失败：只写脱敏后的 `last_error` + `updated_at`，**不改 status**。
    ///
    /// 多 Key 渠道「全部 Key 都失败」时不能像 legacy 那样 `mark_unhealthy` 置
    /// `disabled`——否则一把坏 Key 会让整条渠道永久下线、prober 也不再探活自愈。
    /// 这里保留渠道启用态，仅记录失败文案供界面与排障。
    pub fn record_test_failure(&self, id: &str, message: &str) {
        let sanitized = crate::error_translate::sanitize_error_message(message);
        let mut channels = self.channels.write();
        if let Some(ch) = channels.iter_mut().find(|c| c.id == id) {
            ch.last_error = Some(sanitized);
            ch.updated_at = chrono::Utc::now().timestamp();
            self.persist_async(ch);
        }
        self.publish_snapshot(&channels);
    }

    /// 标记渠道已使用
    ///
    /// 热路径（每请求调用）：先用**无锁**的 `last_used_throttle` 做 60s 节流判定，
    /// 命中即直接返回——不再每请求抢 `channels` 写锁（旧实现先独占写锁 + 线性
    /// 扫描再节流，把并发的 `select_for_model_filtered` 的 `channels.read()` 全挡住）。
    /// 只有真的需要刷新时间戳并落盘时才拿写锁，且锁内二次校验避免并发重复落盘。
    pub fn mark_used(&self, id: &str) {
        let now = chrono::Utc::now().timestamp();
        // 快路径：只做一次 DashMap 分片读（无全局锁）。60s 内已记录过则直接返回。
        let throttled = self
            .last_used_throttle
            .get(id)
            .is_some_and(|ts| now.saturating_sub(*ts) < 60);
        if throttled {
            return;
        }
        // 锁内只改内存并发布快照；节流回填和字段落盘都在锁外。
        let (throttle_ts, write) = {
            let mut channels = self.channels.write();
            let Some(pos) = channels.iter().position(|c| c.id == id) else {
                return;
            };
            match channels[pos].last_used_at {
                // 并发下已被别的线程刷新过（上次落盘仍在 60s 内）：不重复落盘，
                // 仅把权威值回填到节流缓存。
                Some(last) if now.saturating_sub(last) < 60 => (last, None),
                _ => {
                    channels[pos].last_used_at = Some(now);
                    let write = ChannelLastUseWrite::from_channel(&channels[pos], now);
                    // 仅在确有变更时重建快照（节流命中时不应付出重建成本）。
                    self.publish_snapshot(&channels);
                    (now, Some(write))
                }
            }
        };
        self.last_used_throttle.insert(id.to_string(), throttle_ts);
        if let Some(write) = write {
            let store = self.store.clone();
            let flush = move || {
                if let Err(error) = write.persist(&store) {
                    tracing::warn!(%error, "Channel last-use observation was not persisted");
                }
            };
            if let Ok(runtime) = tokio::runtime::Handle::try_current() {
                drop(runtime.spawn_blocking(flush));
            } else {
                flush();
            }
        }
    }

    /// 保存渠道的上游模型发现快照（模型自动发现）。
    ///
    /// 覆盖 `discovered_models` 并持久化。仅在渠道未显式配置 models 时，
    /// 调度才会参考该快照（见 `select_for_model`）。
    #[allow(dead_code)] // 预留/未接线（见 main.rs 债务清单）
    pub fn save_discovered_models(&self, id: &str, models: Vec<String>) -> anyhow::Result<()> {
        let snapshot = {
            let mut channels = self.channels.write();
            let ch = channels
                .iter_mut()
                .find(|c| c.id == id)
                .ok_or_else(|| anyhow::anyhow!("channel not found"))?;
            ch.discovered_models = models;
            ch.updated_at = chrono::Utc::now().timestamp();
            let cloned = ch.clone();
            self.publish_snapshot(&channels);
            cloned
        };
        self.persist(&snapshot)
    }

    /// 圈出渠道级悬空映射（P2-8，**只读**，不落盘）。
    ///
    /// `alive` = 该渠道有效模型清单（调用方组装：`models` 非空用白名单 /
    /// 空用 `discovered_models` 快照 / 都无传空切片 = 无判定依据不清理）。
    /// 判定口径与 [`crate::model::prune_stale_channel_mappings`] 一致。
    /// 返回悬空 (alias, target) 列表，供对账报告展示。
    ///
    /// 两阶段流程（lead 裁定）：第一阶段对账只用本方法（只报告），
    /// 第二阶段等报告数字确认后才用 [`Self::prune_stale_channel_mappings`] 删除。
    #[allow(dead_code)] // 预留/未接线（见 main.rs 债务清单）
    pub fn report_stale_channel_mappings(
        &self,
        id: &str,
        alive: &[String],
    ) -> Vec<(String, String)> {
        self.get(id)
            .map(|ch| crate::model::prune_stale_channel_mappings(&ch.model_mapping, alive))
            .unwrap_or_default()
    }

    /// 渠道级悬空映射清理（P2-8，**破坏性**：删 `model_mapping` 条目并落盘）。
    ///
    /// 判定口径同 [`Self::report_stale_channel_mappings`]；**判定与删除在同一把
    /// 写锁内完成**（共用同一渠道快照，无「先取再锁」的并发窗口）。doomed 非空时
    /// `persist` + `publish_snapshot`（锁序与 `update` 一致）。
    /// 返回删除列表供日志/审计。**仅在 lead 两阶段裁定第二阶段放行后调用**。
    pub fn prune_stale_channel_mappings(
        &self,
        id: &str,
        alive: &[String],
    ) -> anyhow::Result<Vec<(String, String)>> {
        let (doomed, snapshot) = {
            let mut channels = self.channels.write();
            let ch = channels
                .iter_mut()
                .find(|c| c.id == id)
                .ok_or_else(|| anyhow::anyhow!("channel not found"))?;
            let doomed = crate::model::prune_stale_channel_mappings(&ch.model_mapping, alive);
            for (alias, _) in &doomed {
                ch.model_mapping.remove(alias);
            }
            ch.updated_at = chrono::Utc::now().timestamp();
            let cloned = ch.clone();
            self.publish_snapshot(&channels);
            (doomed, cloned)
        };
        if doomed.is_empty() {
            return Ok(Vec::new());
        }
        self.persist(&snapshot)?;
        Ok(doomed)
    }

    /// 懒加载去重：5 秒内同渠道是否已触发过上游模型发现。
    ///
    /// 返回 true 表示允许本次拉取，false 表示近期已拉过应跳过。
    /// 用原子时间戳实现非阻塞单飞——不发请求的调用方直接跳过，不阻塞等待。
    pub fn try_mark_lazy_discover(&self, id: &str) -> bool {
        const WINDOW_SECS: i64 = 5;
        let now = chrono::Utc::now().timestamp();
        let entry = self
            .lazy_discover_inflight
            .entry(id.to_string())
            .or_insert(std::sync::atomic::AtomicI64::new(0));
        let prev = entry.load(std::sync::atomic::Ordering::Relaxed);
        if now - prev < WINDOW_SECS {
            return false;
        }
        entry.store(now, std::sync::atomic::Ordering::Relaxed);
        true
    }

    /// 保存当前渠道的探测延迟，不允许已等待的旧请求覆盖新探测或新配置。
    pub fn save_test_result(&self, observed: &Channel, started_at: i64, latency_ms: u64) {
        let updated_at = chrono::Utc::now().timestamp();
        {
            let mut channels = self.channels.write();
            let Some(ch) = channels.iter_mut().find(|c| c.id == observed.id) else {
                return;
            };
            if !test_observation::same_probe_target(observed, ch)
                || ch.test_time.is_some_and(|previous| previous >= started_at)
            {
                return;
            }
            ch.response_time = Some(latency_ms);
            ch.test_time = Some(started_at);
            ch.updated_at = ch.updated_at.max(updated_at);
            self.publish_snapshot(&channels);
        }
        let store = self.store.clone();
        let observed = observed.clone();
        let flush = move || {
            if let Err(error) =
                test_observation::persist(&store, observed, started_at, updated_at, latency_ms)
            {
                tracing::warn!(%error, "Channel probe observation was not persisted");
            }
        };
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            drop(runtime.spawn_blocking(flush));
        } else {
            flush();
        }
    }

    /// 保存最近一次查询到的上游余额（balance/credit），持久化。
    #[allow(dead_code)] // 预留/未接线（见 main.rs 债务清单）
    pub fn save_balance(&self, id: &str, balance: Option<f64>, credit: Option<f64>) {
        self.save_balance_with_unit(id, balance, credit, None);
    }

    /// 带展示单位的余额写回（方案化查询用；`unit` 为空则保留原值）。
    pub fn save_balance_with_unit(
        &self,
        id: &str,
        balance: Option<f64>,
        credit: Option<f64>,
        unit: Option<&str>,
    ) {
        let mut channels = self.channels.write();
        if let Some(ch) = channels.iter_mut().find(|c| c.id == id) {
            ch.balance = balance;
            ch.credit = credit;
            ch.balance_order_observed_at = None;
            if let Some(unit) = unit {
                ch.balance_unit = unit.to_string();
            }
            ch.updated_at = chrono::Utc::now().timestamp();
            self.persist_async(ch);
        }
        self.publish_snapshot(&channels);
    }

    /// 周期刷新写回（**不 bump `updated_at`**：周期读数 ≠ 配置变更，
    /// 避免间隔 <1h 的渠道永远显示「刚刚更新」、稀释审计记录）。
    ///
    /// - `Ok`：balance/credit/unit 三键与 [`save_balance_with_unit`] 的字段
    ///   写入逐字一致（手动端点 `handle_get_channel_balance` 同款调用），
    ///   再清 `balance_last_error`、置 `balance_last_query_at`；
    /// - `Err`：只记 `balance_last_error` + `balance_last_query_at`，
    ///   **不动余额快照**（失败不清快照，防上游抖动把界面上本来有数的
    ///   余额擦成空白，照抄 `usage_query` 设计要点）。
    #[cfg(test)]
    pub fn save_balance_refresh(
        &self,
        id: &str,
        at: i64,
        outcome: Result<crate::channel::balance::BalanceReading, String>,
    ) {
        self.record_balance_refresh(id, None, at, outcome);
    }

    pub(crate) fn record_balance_observation(
        &self,
        observed: &Channel,
        at: i64,
        outcome: Result<crate::channel::balance::BalanceReading, String>,
    ) {
        self.record_balance_refresh(&observed.id, Some(observed), at, outcome);
    }

    fn record_balance_refresh(
        &self,
        id: &str,
        observed: Option<&Channel>,
        at: i64,
        outcome: Result<crate::channel::balance::BalanceReading, String>,
    ) {
        let mut channels = self.channels.write();
        if let Some(ch) = channels.iter_mut().find(|c| c.id == id) {
            if ch.balance_last_query_at.is_some_and(|last| last > at)
                || observed.is_some_and(|source| {
                    source.created_at != ch.created_at
                        || source.base_url != ch.base_url
                        || source.balance_scheme != ch.balance_scheme
                        || source.api_key != ch.api_key
                        || !source
                            .api_keys
                            .iter()
                            .map(|key| (&key.secret, &key.status))
                            .eq(ch.api_keys.iter().map(|key| (&key.secret, &key.status)))
                        || source.quirks.headers != ch.quirks.headers
                })
            {
                // Ignore responses for stale credentials, endpoints, or query starts.
                return;
            }
            ch.balance_order_observed_at = None;
            match outcome {
                Ok(reading) => {
                    if observed.is_some_and(|source| consumption::same_wallet_source(source, ch))
                        && consumption::is_confirmed_reading(ch, &reading)
                    {
                        ch.balance_order_observed_at = Some(at);
                    }
                    ch.balance = reading.available;
                    ch.credit = None;
                    if !reading.unit.is_empty() {
                        ch.balance_unit = reading.unit;
                    }
                    ch.balance_last_error = None;
                }
                Err(message) => {
                    // 落库前脱敏：上游错误正文可能回显凭证（balance.rs 的
                    // get_json 把响应正文前 160 字符放进 message，401/403
                    // 常回显密钥/账号标识）。该字段经 mask_channel 出界面；
                    // 字段是新的（零存量），写入侧一道即全覆盖；排障原文在
                    // sweep 的服务端日志里。
                    ch.balance_last_error =
                        Some(crate::error_translate::sanitize_error_message(&message));
                }
            }
            ch.balance_last_query_at = Some(at);
            self.persist_async(ch);
        }
        self.publish_snapshot(&channels);
    }

    /// 查询上游真实余额（按渠道记录的 `balance_scheme` 分派）。
    ///
    /// 方案为空时回落 OpenAI 计费端点（历史行为）；方案见
    /// [`crate::channel::balance::SCHEMES`]。返回 `(available, credit)`：
    /// - `available`：主读数（金额或百分比）
    /// - `credit`：历史字段（OpenAI 计费端点的总额度），方案化后不再使用
    pub async fn query_balance(
        &self,
        ch: &Channel,
        client: &reqwest::Client,
    ) -> Result<crate::channel::balance::BalanceReading, String> {
        crate::channel::balance::query(ch, client).await
    }

    /// 测试渠道连通性。
    ///
    /// - OpenAI 兼容：GET {base_url}/models
    /// - Anthropic 兼容：POST {base_url}/v1/messages（最小请求，仅验证 401/403 而非 404）
    /// - Cloudflare：走 Hub 专用桥接，渠道级直连不适用（返回 NotSupported）
    ///
    /// 单渠道连通性测试，**只读探测**：只发 HTTP 请求返回结果，不写断路器 /
    /// 不 mark 渠道状态 / 不落库（诊断批量测活的契约，见
    /// `api::admin::diagnostics::handle_diagnostics_channels`）。
    ///
    /// **多 Key 渠道逐候选测试**：任一 Key 成功即返回成功（消息附成功 Key 的
    /// 脱敏 hint）；全部失败才返回失败（汇总最后一把的错误）。legacy / 无 Key
    /// 渠道退化为单候选，行为与历史一致（不产生 `All N` 文案）。
    /// 需要「认证失败记 Key 冷却」写副作用时用 [`Self::test_recording`]。
    pub async fn test(&self, ch: &Channel) -> ChannelTestResult {
        self.test_inner(ch, false).await
    }

    /// 单渠道测试端点专用：与 [`Self::test`] 探测逻辑相同，但对认证失败
    /// （401/403）的 Key 记 `last_error` + 60s 冷却，避免继续撞坏 Key。
    /// 诊断批量测活**不要**用这个（会把只读探测变成有副作用）。
    pub async fn test_recording(&self, ch: &Channel) -> ChannelTestResult {
        self.test_inner(ch, true).await
    }

    async fn test_inner(&self, ch: &Channel, record_key_failures: bool) -> ChannelTestResult {
        let start = std::time::Instant::now();
        let candidates = ch.key_candidates();
        let multi = !ch.api_keys.is_empty();
        let total = candidates.len();
        let mut last_message = String::new();
        for (key_id, plain) in &candidates {
            // 复用单 Key 探测：临时渠道把 legacy `api_key` 置为该候选明文
            // （`decode_api_key` 对明文原样返回），其余字段保持不变。
            let mut probe = ch.clone();
            probe.api_key = plain.clone();
            probe.api_keys.clear();
            let result = self.test_single_key(&probe).await;
            if result.success {
                let message = if multi {
                    match ch
                        .key_by_id(key_id)
                        .map(|k| k.key_hint.clone())
                        .filter(|hint| !hint.is_empty())
                    {
                        Some(hint) => format!("{} (key {hint})", result.message),
                        None => result.message,
                    }
                } else {
                    result.message
                };
                return ChannelTestResult {
                    success: true,
                    message,
                    latency_ms: result.latency_ms,
                };
            }
            // 认证失败：Key 级短冷却（仅「记账版」+ 多 Key 渠道；diagnostics
            // 只读探测与 legacy 渠道保持无副作用）。
            if record_key_failures && multi && result.message.starts_with("Auth failed") {
                let until = chrono::Utc::now().timestamp() + 60;
                if let Some(attempted) = ch.key_by_id(key_id) {
                    self.record_key_failure(&ch.id, attempted, &result.message, Some(until));
                }
            }
            last_message = result.message;
        }
        let message = if multi && total > 1 {
            format!("All {total} keys failed: {last_message}")
        } else {
            last_message
        };
        ChannelTestResult {
            success: false,
            message,
            latency_ms: start.elapsed().as_millis() as u64,
        }
    }

    /// 单 Key 探测（由 [`Self::test`] 逐候选调用；`ch.api_key` 已是待测明文）。
    async fn test_single_key(&self, ch: &Channel) -> ChannelTestResult {
        let start = std::time::Instant::now();
        static CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
        let client = CLIENT.get_or_init(|| {
            reqwest::Client::builder()
                .http1_only()
                .connect_timeout(std::time::Duration::from_secs(10))
                .timeout(std::time::Duration::from_secs(15))
                .build()
                .expect("channel test http client")
        });

        let key = ch.decode_api_key();
        // B24：各分支返回 (是否成功, 消息)。401/403 是密钥认证失败，
        // 必须判测试失败并给出明确提示（原先 Anthropic 分支把 401/403
        // 也判为成功，密钥失效的渠道会被误标记为健康）。
        let (result, message) = match ch.channel_type {
            ChannelType::OpenaiCompatible => {
                // 标准 OpenAI 路径是 /v1/models，但部分网关只有 /models，
                // 因此先试 /v1/models，404 时回退 /models。
                let base = ch.base_url.trim_end_matches('/');
                let url = ch.quirks.append_suffix(&format!("{base}/v1/models"));
                let resp = ch
                    .quirks
                    .apply_headers(client.get(&url).bearer_auth(&key))
                    .send()
                    .await;
                let resp = match resp {
                    Ok(r) if r.status().as_u16() == 404 => {
                        let fallback = ch.quirks.append_suffix(&format!("{base}/models"));
                        ch.quirks
                            .apply_headers(client.get(&fallback).bearer_auth(&key))
                            .send()
                            .await
                    }
                    other => other,
                };
                match resp {
                    Ok(r) => {
                        let s = r.status().as_u16();
                        if s == 401 || s == 403 {
                            (false, format!("Auth failed: HTTP {s} (invalid api key?)"))
                        } else if (200..300).contains(&s) {
                            (true, "Channel reachable".to_string())
                        } else {
                            (false, format!("Channel returned HTTP {s}"))
                        }
                    }
                    Err(e) => {
                        return ChannelTestResult {
                            success: false,
                            message: format!("Request failed: {e}"),
                            latency_ms: start.elapsed().as_millis() as u64,
                        }
                    }
                }
            }
            ChannelType::Anthropic => {
                let url = ch.quirks.append_suffix(&format!(
                    "{}/v1/messages",
                    ch.base_url.trim_end_matches('/')
                ));
                let probe_model = ch
                    .effective_models()
                    .iter()
                    .find(|m| !m.trim().is_empty())
                    .and_then(|m| ch.resolve_channel_mapping(m).or(Some(m.clone())))
                    .unwrap_or_else(|| "claude-3-5-sonnet-20241022".to_string());
                let body = serde_json::json!({
                    "model": probe_model,
                    "max_tokens": 1,
                    "messages": [{"role": "user", "content": "ping"}]
                });
                let resp = ch
                    .quirks
                    .apply_headers(
                        client
                            .post(&url)
                            .header("x-api-key", &key)
                            .header("anthropic-version", "2023-06-01"),
                    )
                    .json(&body)
                    .send()
                    .await;
                match resp {
                    Ok(r) => {
                        let s = r.status().as_u16();
                        // 200/400 表示渠道与密钥均正常（400 为模型名不匹配等请求错误）
                        if s == 401 || s == 403 {
                            (false, format!("Auth failed: HTTP {s} (invalid api key?)"))
                        } else if s == 200 || s == 400 {
                            (true, "Channel reachable".to_string())
                        } else {
                            (false, format!("Channel returned HTTP {s}"))
                        }
                    }
                    Err(e) => {
                        return ChannelTestResult {
                            success: false,
                            message: format!("Request failed: {e}"),
                            latency_ms: start.elapsed().as_millis() as u64,
                        }
                    }
                }
            }
            ChannelType::Cloudflare => {
                return ChannelTestResult {
                    success: false,
                    message: "Cloudflare channels are tested via the hub bridge".to_string(),
                    latency_ms: start.elapsed().as_millis() as u64,
                }
            }
            ChannelType::Account => {
                // 存量账号型渠道已下线：没有渠道级凭证，无法探测
                return ChannelTestResult {
                    success: false,
                    message: "Account channels are no longer supported".to_string(),
                    latency_ms: start.elapsed().as_millis() as u64,
                };
            }
            ChannelType::Gemini => {
                // Gemini 健康检查：GET {base_url}/models，用 x-goog-api-key 鉴权（应用 quirks）
                let base = ch.base_url.trim().trim_end_matches('/');
                let base = if base.is_empty() {
                    "https://generativelanguage.googleapis.com/v1beta"
                } else {
                    base
                };
                let url = ch.quirks.append_suffix(&format!("{base}/models"));
                let req = if key.is_empty() {
                    client.get(&url)
                } else {
                    client.get(&url).header("x-goog-api-key", &key)
                };
                let resp = ch.quirks.apply_headers(req).send().await;
                match resp {
                    Ok(r) => {
                        let s = r.status().as_u16();
                        if s == 401 || s == 403 {
                            (false, format!("Auth failed: HTTP {s} (invalid api key?)"))
                        } else if (200..300).contains(&s) {
                            (true, "Channel reachable".to_string())
                        } else {
                            (false, format!("Channel returned HTTP {s}"))
                        }
                    }
                    Err(e) => {
                        return ChannelTestResult {
                            success: false,
                            message: format!("Request failed: {e}"),
                            latency_ms: start.elapsed().as_millis() as u64,
                        }
                    }
                }
            }
            ChannelType::Zai => {
                // 智谱 AI 健康检查：POST {base_url}/messages，用 Bearer 鉴权
                let base = ch.base_url.trim_end_matches('/');
                let base = if base.is_empty() {
                    "https://api.z.ai/api/v2"
                } else {
                    base
                };
                let url = ch.quirks.append_suffix(&format!("{base}/messages"));
                let body = serde_json::json!({
                    "model": "glm-4-flash",
                    "max_tokens": 1,
                    "messages": [{"role": "user", "content": "ping"}]
                });
                let resp = ch
                    .quirks
                    .apply_headers(
                        client
                            .post(&url)
                            .header("authorization", format!("Bearer {key}")),
                    )
                    .json(&body)
                    .send()
                    .await;
                match resp {
                    Ok(r) => {
                        let s = r.status().as_u16();
                        if s == 401 || s == 403 {
                            (false, format!("Auth failed: HTTP {s} (invalid api key?)"))
                        } else if s == 200 || s == 400 {
                            (true, "Channel reachable".to_string())
                        } else {
                            (false, format!("Channel returned HTTP {s}"))
                        }
                    }
                    Err(e) => {
                        return ChannelTestResult {
                            success: false,
                            message: format!("Request failed: {e}"),
                            latency_ms: start.elapsed().as_millis() as u64,
                        }
                    }
                }
            }
            ChannelType::Vertex => {
                // Vertex：服务账号换 token → 列 publisher models（pageSize=1 仅探活）
                let creds = match crate::bridge::vertex_auth::parse_service_account(&key) {
                    Ok(c) => c,
                    Err(e) => {
                        return ChannelTestResult {
                            success: false,
                            message: e,
                            latency_ms: start.elapsed().as_millis() as u64,
                        }
                    }
                };
                let project = if ch.quirks.vertex_project.trim().is_empty() {
                    creds.project_id.trim().to_string()
                } else {
                    ch.quirks.vertex_project.trim().to_string()
                };
                if project.is_empty() {
                    return ChannelTestResult {
                        success: false,
                        message: "Vertex 渠道需要 Project ID（表单或服务账号 JSON）".to_string(),
                        latency_ms: start.elapsed().as_millis() as u64,
                    };
                }
                let token = match crate::bridge::vertex_auth::access_token(&creds, client).await {
                    Ok(t) => t,
                    Err(e) => {
                        return ChannelTestResult {
                            success: false,
                            message: e,
                            latency_ms: start.elapsed().as_millis() as u64,
                        }
                    }
                };
                let base = crate::bridge::vertex_auth::api_base(
                    &ch.base_url,
                    &project,
                    &ch.quirks.vertex_location,
                );
                let url = format!("{base}/publishers/google/models?pageSize=1");
                let resp = client
                    .get(&url)
                    .bearer_auth(&token)
                    .header("x-goog-user-project", &project)
                    .send()
                    .await;
                match resp {
                    Ok(r) => {
                        let s = r.status().as_u16();
                        if s == 401 || s == 403 {
                            (
                                false,
                                format!(
                                    "Auth failed: HTTP {s} (invalid service account / project?)"
                                ),
                            )
                        } else if (200..300).contains(&s) {
                            (true, "Channel reachable".to_string())
                        } else {
                            (false, format!("Channel returned HTTP {s}"))
                        }
                    }
                    Err(e) => {
                        return ChannelTestResult {
                            success: false,
                            message: format!("Request failed: {e}"),
                            latency_ms: start.elapsed().as_millis() as u64,
                        }
                    }
                }
            }
            ChannelType::Plugin => {
                // 存量插件渠道已下线：上游由（已删除的）插件进程持有，无法探测
                return ChannelTestResult {
                    success: false,
                    message: "Plugin channels are no longer supported".to_string(),
                    latency_ms: start.elapsed().as_millis() as u64,
                };
            }
        };

        ChannelTestResult {
            success: result,
            message,
            latency_ms: start.elapsed().as_millis() as u64,
        }
    }

    // ── 阶段2：Router 核心增强集成点 ──────────────────────────────────
    //
    // 以下方法把 circuit_breaker / affinity / health_manager / empty_response /
    // balancer 集成到 ChannelStore。既有方法（mark_cooldown/mark_unhealthy/
    // mark_healthy/mark_used/select_for_model）签名与逻辑保留不变，仅新增。

    /// 多因子调度的渠道选取 — 在 `select_for_model` 的候选集上按
    /// 组合调度器（health / cost / rpm）重新排序。
    ///
    /// 与 `select_for_model` 的关系：后者是「过滤 + 优先级分组 + 加权随机」
    /// 的基础选取；本方法在此基础上叠加 `scheduler::rank_candidates` 的
    /// 多因子评分排序。调度器评分失败（panic / 返回 Err）时自动回退
    /// passthrough（按 weight 排序），不阻断请求。
    ///
    /// `pricing_store` 用于成本因子（渠道级 cost_pricing 优先，缺失回落全局价）；
    /// rpm 因子取自各渠道的 AIMD 快照。
    pub fn select_for_model_ranked(
        &self,
        model: &str,
        pricing_store: &crate::pricing::PricingStore,
    ) -> Vec<Channel> {
        self.select_for_model_ranked_filtered(model, pricing_store, None)
    }

    /// [`Self::select_for_model_ranked`] 的带能力粗筛版本（#40 §1）：
    /// 粗筛在候选构造阶段生效，其后才做多因子重排。
    pub fn select_for_model_ranked_filtered(
        &self,
        model: &str,
        pricing_store: &crate::pricing::PricingStore,
        coarse: Option<ChannelGate<'_>>,
    ) -> Vec<Channel> {
        self.select_for_model_ranked_filtered_arc(model, pricing_store, coarse)
            .into_iter()
            .map(|c| (*c).clone())
            .collect()
    }

    /// [`Self::select_for_model_ranked_filtered`] 的 `Arc` 版本（数据面热路径）。
    ///
    /// 组内重排仍需 owned `(Channel, u32)` 喂给调度器（评分只依赖字段），
    /// 故该路径比 weighted 多一次深拷贝；评分结果再 **move** 进 `Arc`，
    /// 不再产生第三份拷贝。
    pub fn select_for_model_ranked_filtered_arc(
        &self,
        model: &str,
        pricing_store: &crate::pricing::PricingStore,
        coarse: Option<ChannelGate<'_>>,
    ) -> Vec<Arc<Channel>> {
        let candidates = self.select_for_model_filtered_arc(model, coarse);
        self.rank_channel_candidates(model, pricing_store, candidates)
    }

    fn rank_channel_candidates(
        &self,
        model: &str,
        pricing_store: &crate::pricing::PricingStore,
        candidates: Vec<Arc<Channel>>,
    ) -> Vec<Arc<Channel>> {
        if candidates.len() <= 1 {
            return candidates;
        }
        // 只在**同一 priority 组内**按多因子评分重排：priority 是管理员显式
        // 设定的硬约束（「这组渠道优先用」），不能被自动评分推翻 —— 否则
        // 把低优先级渠道的分数抬上去会让管理员的配置失效。同组内才比较
        // health / cost / rpm。
        let mut result: Vec<Arc<Channel>> = Vec::with_capacity(candidates.len());
        let mut group_start = 0;
        while group_start < candidates.len() {
            let priority = candidates[group_start].priority;
            let mut group_end = group_start;
            while group_end < candidates.len() && candidates[group_end].priority == priority {
                group_end += 1;
            }
            let group: Vec<Arc<Channel>> = candidates[group_start..group_end].to_vec();
            if group.len() <= 1 {
                result.extend(group);
            } else {
                // 调度器接口仍是 owned `(Channel, u32)`：从 Arc 深拷贝一份
                // （ranked 路径本身要做评分，这份代价可接受）。
                let pairs: Vec<(Channel, u32)> = group
                    .iter()
                    .map(|c| ((**c).clone(), c.weight.max(1)))
                    .collect();
                let mut rpm_overrides: HashMap<String, f64> = HashMap::new();
                for (ch, _) in &pairs {
                    if let Some(snapshot) = self.aimd_snapshot(&ch.id) {
                        // channel::aimd 的 RateLimitState 与 ratelimit::aimd_limiter
                        // 的是两个类型，这里就地映射（Stable 用当前限额、
                        // Learning 中性、Cooldown 大幅降权）。
                        let factor = match snapshot.state {
                            aimd::RateLimitState::Stable => snapshot.current_limit as f64,
                            aimd::RateLimitState::Learning => scheduler::RPM_FACTOR_LEARNING,
                            aimd::RateLimitState::Cooldown => scheduler::RPM_FACTOR_COOLDOWN,
                        };
                        rpm_overrides.insert(ch.id.clone(), factor);
                    }
                }
                let ctx = scheduler::build_context(
                    model,
                    &pairs,
                    &self.health_tracker,
                    pricing_store,
                    Some(&rpm_overrides),
                );
                let scheduler = self.scheduler.read();
                let ranked = scheduler::rank_candidates(pairs, &ctx, &*scheduler);
                result.extend(ranked.into_iter().map(|(ch, _)| Arc::new(ch)));
            }
            group_start = group_end;
        }
        result
    }

    /// 带亲和性的渠道选取 — 先查 `(session_id, model)` 亲和缓存，命中且可用则置顶。
    ///
    /// 返回的列表与 `select_for_model` 同样按 priority/weight 排序，仅当亲和命中时
    /// 把命中渠道移到列表首位（若该渠道仍在候选池中）。
    #[allow(dead_code)] // 预留/未接线（见 main.rs 债务清单）
    ///
    /// `session_id` 为 None 时退化为 `select_for_model`。
    pub fn select_for_model_with_affinity(
        &self,
        model: &str,
        session_id: Option<&str>,
    ) -> Vec<Channel> {
        let mut candidates = self.select_for_model(model);
        if let Some(sid) = session_id {
            if let Some(affinity_id) = self.affinity_cache.lookup(sid, model) {
                // 把亲和命中渠道移到首位（若仍在候选池且断路器放行）
                if let Some(pos) = candidates.iter().position(|c| c.id == affinity_id) {
                    if pos > 0 {
                        let ch = candidates.remove(pos);
                        candidates.insert(0, ch);
                    }
                }
            }
        }
        candidates
    }

    /// 用 RoundRobin 从候选渠道中选下一个（同 priority 组内轮询）。
    ///
    /// 与 `select_for_model` 的加权随机不同，本方法提供确定性轮询，适合需要
    /// 均匀分布的场景。组 ID 用 model（同模型的候选组内轮询）。
    pub fn select_for_model_round_robin(&self, model: &str) -> Option<Channel> {
        self.select_for_model_round_robin_arc(model)
            .map(|c| (*c).clone())
    }

    /// [`Self::select_for_model_round_robin`] 的 `Arc` 版本。
    pub fn select_for_model_round_robin_arc(&self, model: &str) -> Option<Arc<Channel>> {
        let candidates = self.select_for_model_filtered_arc(model, None);
        let group_id = format!("model:{model}");
        self.balancer.next(&group_id, &candidates).cloned()
    }

    /// 记入渠道请求成功 — 同步更新断路器、健康管理器、亲和性、空响应计数。
    ///
    /// 调用方在渠道请求成功后调用。`session_id` 与 `model` 用于建立亲和性；
    /// `latency_ms` 用于健康管理的延迟 EMA。
    pub fn record_channel_success(
        &self,
        channel_id: &str,
        model: Option<&str>,
        latency_ms: u64,
        session_id: Option<&str>,
    ) {
        self.record_channel_success_with_sticky(
            channel_id, model, model, latency_ms, session_id, true,
        );
    }

    /// [`Self::record_channel_success`] 的显式粘性开关版本。
    ///
    /// `sticky` = 路由策略的 `StickyMode::sticky_enabled()`：off/turn 档
    /// 不写亲和缓存（只停读取会留半成品——缓存条目会随 30min 硬过期
    /// 隐性影响后续切回 auto 档的行为）。
    pub fn record_channel_success_with_sticky(
        &self,
        channel_id: &str,
        model: Option<&str>,
        affinity_model: Option<&str>,
        latency_ms: u64,
        session_id: Option<&str>,
        sticky: bool,
    ) {
        self.record_channel_success_with_sticky_tenant(
            channel_id,
            model,
            affinity_model,
            latency_ms,
            session_id,
            sticky,
            None,
        );
    }

    /// [`Self::record_channel_success_with_sticky`] 的租户版本：写入亲和缓存时
    /// 一并记录本次请求的网关 Key id（`tenant`），供管理面「强制改绑」核对
    /// 「原请求租户」（见 `AffinityCache::rebind` / `routing_sticky_rebind`）。
    #[allow(clippy::too_many_arguments)]
    pub fn record_channel_success_with_sticky_tenant(
        &self,
        channel_id: &str,
        model: Option<&str>,
        affinity_model: Option<&str>,
        latency_ms: u64,
        session_id: Option<&str>,
        sticky: bool,
        tenant: Option<&str>,
    ) {
        self.circuit_breaker.record_success(channel_id);
        self.health_tracker
            .record_success(channel_id, model, latency_ms);
        self.health_archive.note_success(channel_id, latency_ms);
        self.empty_response_counter.reset(channel_id);
        // P1 指标：渠道级成功率/p95 数据源（成功样本计延迟分桶）
        crate::metrics::global().record_channel_result(channel_id, true, latency_ms);
        // 半开试探成功 → 真正恢复：清除冷却、退避计数与在途标记。
        self.clear_cooldown(channel_id);
        // AIMD 学习：成功请求上调限额（当前未提供上游限额头，传 None）
        self.aimd_on_success(channel_id, None);
        if let (Some(sid), Some(m)) = (session_id, affinity_model) {
            if sticky {
                match tenant.filter(|t| !t.is_empty()) {
                    Some(t) => self
                        .affinity_cache
                        .insert_with_tenant(sid, m, channel_id, t),
                    None => self.affinity_cache.insert(sid, m, channel_id),
                }
            }
        }
    }

    /// 仅处理本次失败的渠道只记请求指标。其余渠道更新断路器与健康管理器，并解除会话粘性绑定。
    ///
    /// 粘性解绑对齐上游 Agent2API v3.5.1 `error_policy_finish::forget_sticky`：
    /// 判据是「这个渠道这一轮确实失败了」，**不是**失败类型 —— 上游在
    /// `finish_failure`（所有换号/中止分支的公共入口）与 8 个直接 return 的
    /// 失败分支里一律解绑，例外只有「固定指定目标测试」与用户手动终止；
    /// AIGX 没有 pinned 概念，故这里对所有失败类型解绑。
    ///
    /// 删除本身仍是**条件删除**（`evict_if`：仅当当前绑定正是本渠道），
    /// 并发下不会抹掉别的请求刚写好的健康绑定。
    ///
    /// 为什么不再按类型挑（旧口径 burncloud P0-1：只有
    /// ServerError/Timeout/ConnectionError 清，其余「下次可能恢复」保留）：
    /// - `ModelNotFound` 与本地构造类失败（`BridgeError::Config` → ClientError）
    ///   在本项目属**不可重试**：调用方直接 break、且**不置冷却** —— 渠道仍留在
    ///   候选池，粘性也仍指向它，该会话对这个模型的每次请求都会先撞它再整单
    ///   失败。上游 v3.5.1 正是在「构造期本地失败」分支显式解绑。
    /// - 401/402/429 虽会置冷却（粘性暂时失效），但冷却到期后粘性会把会话按回
    ///   这条刚失败过的渠道；上游同样解绑，交给正常选路重排。
    ///
    /// 断路器/健康口径**不变**：ClientError 仍不计入断路器、不冷却、不进失败归档。
    pub fn record_channel_failure(
        &self,
        channel_id: &str,
        model: Option<&str>,
        failure_type: circuit_breaker::FailureType,
        error_message: &str,
        session_id: Option<&str>,
    ) {
        // P1 指标：渠道级成功率计数（客户端错误同样计失败——渠道确实
        // 交付了错误响应；失败样本不计延迟分桶，见 record_channel_result）
        crate::metrics::global().record_channel_result(channel_id, false, 0);
        // Keep request metrics, but do not evict affinity or penalize Ranked.
        if self.request_only_failures(channel_id) {
            return;
        }
        // 粘性解绑先于下面所有早退分支：失败就是这个渠道这一轮的结论，
        // 与失败类型无关（理由见方法注释）。条件删除 + 空参数防御在
        // `evict_if` 里，不会误伤别的会话/别的渠道的绑定。
        if let (Some(sid), Some(m)) = (session_id, model) {
            self.affinity_cache.evict_if(sid, m, channel_id);
        }
        // 客户端请求错误（400/413/422…）与**模型级 404**：只留排障信息，
        // **不影响渠道健康、不记失败归档、不打开断路器、不冷却**（粘性已在
        // 上方解绑）。渠道本身是健康的。
        //
        // 404/ModelNotFound 单独列入的理由（F1）：上游按「请求模型名」拒收
        // 是**模型级**事实，不是渠道级故障。把它计入断路器会让单个模型下架
        // 熔断整条渠道（该渠道其它模型全部候选为空 → 喂大 Hub 兜底触发面，
        // 反过来掩盖真实 404）。健康统计仍记录，便于管理面定位。
        if matches!(
            failure_type,
            circuit_breaker::FailureType::ClientError | circuit_breaker::FailureType::ModelNotFound
        ) {
            self.circuit_breaker
                .record_failure(channel_id, failure_type.clone());
            self.health_tracker
                .record_error(channel_id, model, &failure_type, error_message);
            return;
        }

        // C1 熔断迁移：失败前 closed、失败后 open → 记一次 trip。
        // 必须 BEFORE record_failure（失败后状态已变）。
        let was_closed = self.circuit_breaker.get_state(channel_id) == "closed";
        self.circuit_breaker
            .record_failure(channel_id, failure_type.clone());
        self.health_tracker
            .record_error(channel_id, model, &failure_type, error_message);
        self.health_archive.note_failure(channel_id, error_message);
        if was_closed && self.circuit_breaker.get_state(channel_id) != "closed" {
            self.health_archive.note_trip(channel_id);
        }

        // 批次3：限速类失败同步喂给 AIMD（降限额/进冷却）
        if let circuit_breaker::FailureType::RateLimited { retry_after, .. } = &failure_type {
            self.aimd_on_rate_limited(channel_id, *retry_after);
        }
    }

    /// 渠道×模型确定性失败负缓存是否仍在隔离期（P0-2）。
    ///
    /// 键 = (channel_id, **选路模型** `routing_model_for` 的重载名)，大小写
    /// 不敏感。到期后自动放行——真实请求即半开探针；再次失败按连击数翻倍
    /// TTL（上限 6h）。与断路器**正交**：不计数、不打开、不影响该渠道其它
    /// 模型（保持 v1.0.157「404 不计断路器」决策）。
    pub fn is_model_isolated(&self, channel_id: &str, model: &str) -> bool {
        !self.request_only_failures(channel_id)
            && self
                .model_isolations
                .get(&Self::isolation_key(channel_id, model))
                .is_some_and(|e| e.until > Instant::now())
    }

    fn isolation_key(channel_id: &str, model: &str) -> String {
        format!("{channel_id}\u{1f}{}", model.trim().to_ascii_lowercase())
    }

    /// 渠道×模型的瞬态过载短冷却是否仍在生效（审计 P0-1）。
    ///
    /// 与 [`Self::is_model_isolated`] 正交：这里只承载「503 high demand /
    /// overloaded / UNAVAILABLE」这类**服务级瞬态**，TTL 短（30s 起、上限
    /// 300s），到期自动放行（真实请求即半开探针）；不碰断路器、不冷却渠道。
    pub fn is_transient_model_cooling(&self, channel_id: &str, model: &str) -> bool {
        !self.request_only_failures(channel_id)
            && self
                .transient_model_cooldowns
                .get(&Self::isolation_key(channel_id, model))
                .is_some_and(|e| e.until > Instant::now())
    }

    /// 记一次瞬态过载失败并返回本次模型级冷却时长（秒）。
    ///
    /// 冷却 = `30s × 2^(连击-1)`，上限 [`TRANSIENT_MODEL_COOLDOWN_MAX_SECS`]；
    /// 距上轮冷却到期已超一个最大 TTL 时按首犯处理（不继承历史连击）。
    /// **不写渠道冷却表、不记断路器**——503 high demand 不是渠道不健康。
    pub fn note_transient_model_failure(&self, channel_id: &str, model: &str) -> u64 {
        if self.request_only_failures(channel_id) {
            return 0;
        }
        let now = Instant::now();
        let mut entry = self
            .transient_model_cooldowns
            .entry(Self::isolation_key(channel_id, model))
            .or_insert_with(|| TransientModelCooldown {
                until: now,
                strikes: 0,
            });
        if entry.strikes > 0
            && now > entry.until + Duration::from_secs(TRANSIENT_MODEL_COOLDOWN_MAX_SECS)
        {
            entry.strikes = 0;
        }
        entry.strikes = entry.strikes.saturating_add(1);
        // 30 → 60 → 120 → 240 → 480（封顶 300）；指数上限 4 保留到 cap 的路径
        let factor = 1u64 << (entry.strikes.saturating_sub(1).min(4));
        let ttl_secs = TRANSIENT_MODEL_COOLDOWN_BASE_SECS
            .saturating_mul(factor)
            .min(TRANSIENT_MODEL_COOLDOWN_MAX_SECS);
        entry.until = now + Duration::from_secs(ttl_secs);
        ttl_secs
    }

    /// 记一次渠道×模型确定性失败（仅 404/ModelNotFound 类）。
    ///
    /// 返回 `Some((strikes, ttl_secs))` = 本条失败**新建立/延长**了隔离；
    /// `None` = 非模型级确定性失败（用户 4xx/5xx/超时等一律不隔离）。
    pub fn note_model_isolation(
        &self,
        channel_id: &str,
        model: &str,
        error: &crate::bridge::BridgeError,
    ) -> Option<(u32, u64)> {
        if !matches!(
            Self::classify_bridge_error(error),
            circuit_breaker::FailureType::ModelNotFound
        ) {
            return None;
        }
        let now = Instant::now();
        let mut entry = self
            .model_isolations
            .entry(Self::isolation_key(channel_id, model))
            .or_insert_with(|| ModelIsolation {
                until: now,
                strikes: 0,
            });
        // 长期恢复后的新失败按首犯处理：距上轮隔离到期已超一个最大 TTL，
        // 说明模型大概率已恢复很久，不继承历史连击。
        if entry.strikes > 0 && now > entry.until + Duration::from_secs(MODEL_ISOLATION_MAX_SECS) {
            entry.strikes = 0;
        }
        entry.strikes = entry.strikes.saturating_add(1);
        let factor = 1u64 << (entry.strikes.saturating_sub(1).min(4));
        let ttl_secs = MODEL_ISOLATION_BASE_SECS
            .saturating_mul(factor)
            .min(MODEL_ISOLATION_MAX_SECS);
        entry.until = now + Duration::from_secs(ttl_secs);
        Some((entry.strikes, ttl_secs))
    }

    /// failover 失败统一判定：确定性失败 → 隔离动作 + 可观测事件（P0-1/P0-2/P0-3）。
    ///
    /// - 404/ModelNotFound：渠道×模型负缓存（**不碰断路器、不冷却渠道**，
    ///   该渠道其它模型照常可选）；
    /// - PaymentRequired（402 或带余额证据的 400）：渠道级长冷却
    ///   [`BALANCE_CHANNEL_ISOLATION_SECS`]（余额不足是渠道级事实，等 60s
    ///   再探只会让下一个用户继续碰壁）。
    ///
    /// 返回 `Some(event)` 仅当该事件**应当告警**（每渠道每类 10min 去重）；
    /// 隔离动作本身与去重无关。用户请求非法 400（`ClientError`）返回 None
    /// 且**零副作用**——误判防护的核心约束。
    pub fn note_deterministic_isolation(
        &self,
        channel_id: &str,
        routing_model: &str,
        error: &crate::bridge::BridgeError,
    ) -> Option<IsolationEvent> {
        if self.request_only_failures(channel_id) {
            // These errors remain visible in health metrics and request logs.
            // Never write an isolation record or emit a misleading isolation alert.
            return None;
        }
        match Self::classify_bridge_error(error) {
            circuit_breaker::FailureType::ModelNotFound => {
                let (strikes, ttl_secs) =
                    self.note_model_isolation(channel_id, routing_model, error)?;
                tracing::warn!(
                    "channel {channel_id} model {routing_model} isolated after {strikes} \
                     deterministic failure(s) for {ttl_secs}s: {error}"
                );
                self.should_alert_isolation(channel_id, "model_unavailable")
                    .then(|| IsolationEvent::ModelIsolated {
                        model: routing_model.to_string(),
                        strikes,
                        ttl_secs,
                    })
            }
            circuit_breaker::FailureType::PaymentRequired => {
                self.mark_balance_isolation(
                    channel_id,
                    error.to_string(),
                    BALANCE_CHANNEL_ISOLATION_SECS,
                );
                self.should_alert_isolation(channel_id, "balance_exhausted")
                    .then_some(IsolationEvent::BalanceIsolated {
                        ttl_secs: BALANCE_CHANNEL_ISOLATION_SECS,
                    })
            }
            circuit_breaker::FailureType::AuthFailed => {
                // 凭证失效：渠道冷却/账号 900s 长冷却由既有链路执行，这里只补
                // 「可观测」面（审计 §8：认证类隔离必须告警，否则全静默）。
                tracing::warn!(
                    "channel {channel_id} auth failure (credential may be invalid): {error}"
                );
                self.should_alert_isolation(channel_id, "auth_failed")
                    .then_some(IsolationEvent::AuthFailed)
            }
            _ => None,
        }
    }

    /// 隔离类告警去重（每渠道每类 [`ISOLATION_ALERT_WINDOW_SECS`]）。
    ///
    /// 返回 `true` = 本次允许发一条告警（并开始计时）。
    pub fn should_alert_isolation(&self, channel_id: &str, class: &str) -> bool {
        let now = Instant::now();
        let key = format!("{channel_id}\u{1f}{class}");
        if let Some(until) = self.isolation_alert_until.get(&key) {
            if *until > now {
                return false;
            }
        }
        self.isolation_alert_until
            .insert(key, now + Duration::from_secs(ISOLATION_ALERT_WINDOW_SECS));
        true
    }

    /// 清空某渠道的全部模型级负缓存（管理员 reset-circuit 的恢复阀）。
    ///
    /// 返回清除条数。余额长隔离存于冷却表，调用方应同时 `clear_cooldown`。
    pub fn clear_model_isolations(&self, channel_id: &str) -> usize {
        let prefix = format!("{channel_id}\u{1f}");
        let keys: Vec<String> = self
            .model_isolations
            .iter()
            .filter(|e| e.key().starts_with(&prefix))
            .map(|e| e.key().clone())
            .collect();
        for key in &keys {
            self.model_isolations.remove(key);
        }
        // 管理端 reset 是统一恢复阀：瞬态模型级冷却一并清除（否则「已重置」
        // 的渠道仍会对该模型返回 model_transient_cooldown 最多 5 分钟）。
        let transient_keys: Vec<String> = self
            .transient_model_cooldowns
            .iter()
            .filter(|e| e.key().starts_with(&prefix))
            .map(|e| e.key().clone())
            .collect();
        for key in &transient_keys {
            self.transient_model_cooldowns.remove(key);
        }
        keys.len() + transient_keys.len()
    }

    /// 探活结果记录：**只更新健康指标，不触碰断路器状态机**。
    ///
    /// 探活（`prober.rs`）的目的是观测渠道健康度，不应影响真实请求的断路器决策：
    /// 不清 `probe_lease_until`（否则后台探活会清掉在飞试探的单飞租约，
    /// 放行第二个并发试探）、不增 `half_open_successes`（合成成功可凑满阈值
    /// 提前闭合断路器）、不清 `rate_limit_until`（慢请求迟到成功可覆盖刚设的限流窗口）。
    ///
    /// `failure_type = None` 表示探测成功；`Some(ft)` 表示探测失败（仅记健康指标）。
    pub fn record_channel_probe(
        &self,
        channel_id: &str,
        model: Option<&str>,
        latency_ms: u64,
        failure_type: Option<circuit_breaker::FailureType>,
        error_message: Option<&str>,
    ) {
        match failure_type {
            Some(ft) => {
                self.health_tracker.record_error(
                    channel_id,
                    model,
                    &ft,
                    error_message.unwrap_or(""),
                );
                self.health_archive
                    .note_failure(channel_id, error_message.unwrap_or(""));
            }
            None => {
                self.health_tracker
                    .record_success(channel_id, model, latency_ms);
                self.health_archive.note_success(channel_id, latency_ms);
            }
        }
    }

    /// 计入一次空响应 — 返回 `true` 表示连续空响应已超阈值（应触发故障处理）。
    ///
    /// 调用方在响应处理时检查 token 计数，零 token 则调用本方法；非零则调用
    /// `record_channel_success`（其内部会 reset 空响应计数）。
    /// 返回 `true` 时，调用方应额外调用 `record_channel_failure` 记入
    /// `FailureType::EmptyResponse`，或调用 `mark_cooldown` 置入冷却。
    pub fn record_empty_response(&self, channel_id: &str) -> bool {
        self.empty_response_counter.record_empty(channel_id)
    }

    /// 把 `BridgeError` 分类为断路器 `FailureType`（供 failover 集成用）。
    ///
    /// 调用方在 bridge 调用失败时，用本函数把 `BridgeError` 转成 `FailureType`，
    /// 再调用 `record_channel_failure`。本函数不依赖 `bridge` 模块的内部细节，
    /// 仅按 `BridgeError` 的公开变体映射。
    pub fn classify_bridge_error(e: &crate::bridge::BridgeError) -> circuit_breaker::FailureType {
        use crate::bridge::BridgeError;
        match e {
            BridgeError::AuthError(_) | BridgeError::InvalidUpstreamCredentials(_) => {
                circuit_breaker::FailureType::AuthFailed
            }
            BridgeError::RateLimited => circuit_breaker::FailureType::RateLimited {
                scope: circuit_breaker::RateLimitScope::Unknown,
                retry_after: None,
            },
            BridgeError::UpstreamStatus {
                status,
                retry_after,
                message,
                parsed,
                ..
            } => match *status {
                401 | 403 => circuit_breaker::FailureType::AuthFailed,
                402 => circuit_breaker::FailureType::PaymentRequired,
                404 => circuit_breaker::FailureType::ModelNotFound,
                429 => {
                    // 429 外壳内嵌 402 / 余额措辞（`insufficient_balance`、
                    // 「余额不足」「欠费」等）归余额类：按限流处理只会得到短冷却，
                    // 账号会反复撞墙（对齐 A2A `balance_message_signal`）。
                    let signal_message = parsed
                        .as_ref()
                        .and_then(|v| v.message.as_deref())
                        .unwrap_or(message);
                    let signal_code = parsed
                        .as_ref()
                        .and_then(|v| v.code.as_deref())
                        .unwrap_or("");
                    if crate::error_policy::balance_message_signal(signal_code, signal_message) {
                        circuit_breaker::FailureType::PaymentRequired
                    } else {
                        circuit_breaker::FailureType::RateLimited {
                            // 作用域从上游响应文本判定（见 `RateLimitScope::from_upstream_text`）：
                            // 账号级限流冷却整号，模型级只冷那一个模型。判不出来时给
                            // `Unknown`，由记录端按「保守 = 账号级」处理。
                            scope: circuit_breaker::RateLimitScope::from_upstream_text(
                                signal_message,
                            ),
                            retry_after: retry_after.as_ref().map(|d| d.as_secs()),
                        }
                    }
                }
                s if s >= 500 => circuit_breaker::FailureType::ServerError,
                // 408 是上游侧超时语义（不是请求本身写错）：与 Timeout 同档，
                // 计入渠道健康（P2-8）。旧口径落入下面的 4xx ClientError，
                // 既不重试也不冷却。
                408 => circuit_breaker::FailureType::Timeout,
                // P0-1：余额/配额证据优先——不少上游（含中文文案，如
                // 「积分余额不足」）把余额耗尽包成 400。证据命中 →
                // PaymentRequired（渠道级长隔离 + 告警）；否则维持
                // 「用户请求非法」的 ClientError（零隔离、零冷却）。
                // 误判防护：反例白名单优先于提示词匹配（见
                // `text_has_balance_evidence`）。
                //
                // 其余 4xx（405/413/422…）是**用户请求本身**的问题：换渠道
                // 重发大概率同样失败，且不代表渠道不健康 —— 归为 ClientError，
                // 断路器不计数（否则几个坏请求就能把健康渠道熔断）。
                400..=499 => {
                    if *status == 400 && text_has_balance_evidence(message, parsed.as_deref()) {
                        circuit_breaker::FailureType::PaymentRequired
                    } else {
                        circuit_breaker::FailureType::ClientError
                    }
                }
                _ => circuit_breaker::FailureType::ServerError,
            },
            BridgeError::Timeout { .. } => circuit_breaker::FailureType::Timeout,
            BridgeError::Transport(_)
            | BridgeError::ConnectBeforeSend(_)
            | BridgeError::StreamAborted => circuit_breaker::FailureType::ConnectionError,
            BridgeError::ModelNotFound(_) => circuit_breaker::FailureType::ModelNotFound,
            // 本地配置错误（provider 未知 / 必需 base_url 缺失 / 凭证未配置）
            // **不是上游不健康**：重试只会得到同样的本地错误，计入断路器会
            // 把健康渠道熔断并打进冷却（v1.0.94 修：脏配置曾把整条渠道拖进
            // 1800s 冷却）。按
            // `ClientError` 口径「不计入断路器、不冷却」处理。
            BridgeError::Config(_) => circuit_breaker::FailureType::ClientError,
            // 解析失败/上游配置异常视为服务端错误（上游返回了坏数据）
            BridgeError::UpstreamDecode(_)
            | BridgeError::InvalidUpstreamConfig(_)
            | BridgeError::AllAccountsFailed(_) => circuit_breaker::FailureType::ServerError,
            // 存量「全忙」错误：渠道本身没任何问题，**绝不能因此给渠道记一笔
            // 失败** —— 那会把一条健康渠道熔断进冷却。按
            // `ClientError` 口径处理（不计入断路器、不冷却），与 `Config` 同档。
            BridgeError::AccountBusy(_) => circuit_breaker::FailureType::ClientError,
            // P2-10：桥不支持该端点只是「这个候选不适用」（failover 会跳过），
            // 不代表渠道不健康 —— 不计数、不冷却（与 `Config` 同档）。
            BridgeError::Unsupported(_) => circuit_breaker::FailureType::ClientError,
        }
    }

    // ── 阶段2：访问器（供管理面/监控面读取子模块状态）──────────────────

    pub fn request_only_failures(&self, channel_id: &str) -> bool {
        self.circuit_breaker.request_only(channel_id)
    }

    /// 断路器引用（管理面重置/监控用）。
    pub fn circuit_breaker(&self) -> &circuit_breaker::CircuitBreaker {
        &self.circuit_breaker
    }

    /// 亲和性缓存引用（管理面/监控用）。
    pub fn affinity_cache(&self) -> &affinity::AffinityCache {
        &self.affinity_cache
    }

    /// 健康状态追踪器引用（管理面查询渠道健康汇总用）。
    pub fn health_tracker(&self) -> &health_manager::ChannelStateTracker {
        &self.health_tracker
    }

    /// 渠道健康档案引用（C1：30 天持久化趋势查询/落盘用）。
    pub fn health_archive(&self) -> &health_archive::HealthArchive {
        &self.health_archive
    }

    /// 空响应计数器引用（管理面/监控用）。
    pub fn empty_response_counter(&self) -> &empty_response::EmptyResponseCounter {
        &self.empty_response_counter
    }

    /// RoundRobin 负载均衡器引用（管理面/测试用）。
    pub fn balancer(&self) -> &balancer::RoundRobinBalancer {
        &self.balancer
    }

    // ── 批次3：AIMD / 三色预算 / 组合调度 集成点 ───────────────────────

    /// 记入渠道请求成功到 AIMD（学习/上调限额）。
    pub fn aimd_on_success(&self, channel_id: &str, upstream_limit: Option<u32>) {
        if self.request_only_failures(channel_id) {
            return;
        }
        let c = self
            .aimd
            .entry(channel_id.to_string())
            .or_insert_with(|| parking_lot::Mutex::new(aimd::AimdController::with_defaults()));
        c.lock().on_success(upstream_limit);
    }

    /// 记入 429 到 AIMD（降限额/进冷却）。
    pub fn aimd_on_rate_limited(&self, channel_id: &str, retry_after: Option<u64>) {
        if self.request_only_failures(channel_id) {
            return;
        }
        let c = self
            .aimd
            .entry(channel_id.to_string())
            .or_insert_with(|| parking_lot::Mutex::new(aimd::AimdController::with_defaults()));
        c.lock().on_rate_limited(retry_after);
    }

    /// Reserve once per channel attempt, never while building a candidate list.
    pub fn try_dispatch_aimd(&self, id: &str) -> bool {
        self.request_only_failures(id) || self.aimd.get(id).is_none_or(|c| c.lock().try_dispatch())
    }

    /// AIMD 是否放行该渠道（调度过滤用）。
    pub fn aimd_allows(&self, channel_id: &str) -> bool {
        if self.request_only_failures(channel_id) {
            return true;
        }
        self.aimd
            .get(channel_id)
            .map(|c| c.lock().check_available())
            .unwrap_or(true) // 未追踪 = 不限制
    }

    /// AIMD 只读快照（监控用）。
    pub fn aimd_snapshot(&self, channel_id: &str) -> Option<aimd::AimdSnapshot> {
        if self.request_only_failures(channel_id) {
            return None;
        }
        self.aimd.get(channel_id).map(|c| c.lock().snapshot())
    }

    /// 三色预算引用（try_consume/refund/配置）。
    /// 更新调度器权重配置。
    pub fn set_scheduler_config(&self, config: scheduler::SchedulerPolicyConfig) {
        *self.scheduler_config_cache.write() = config.clone();
        *self.scheduler.write() = scheduler::CombinedScheduler::new(config);
    }

    /// 调度器当前权重配置。
    pub fn scheduler_config(&self) -> scheduler::SchedulerPolicyConfig {
        self.scheduler_config_cache.read().clone()
    }

    /// 按路由策略选取候选渠道（对照 Agent2API RoutingPane 的 strategy 分派）。
    ///
    /// - `weighted`：`select_for_model`（现状：priority 分组 + 组内加权随机）
    /// - `round_robin`：priority 降序分组，**首组按渠道 id 稳定排序**后由
    ///   `balancer` 游标轮换——组间仍按优先级、组内确定性轮询（A2A「家间
    ///   按优先级、家内轮询」）。不能用 `select_for_model` 的组内顺序：
    ///   那是**加权随机**摇出来的，在其上做计数器轮换等于二次随机，
    ///   每次的"下一个"都随摇序漂移，均匀性失效。
    /// - `ranked`：`select_for_model_ranked`（多因子 health×cost×rpm）
    ///
    /// 返回完整候选列表供 failover 循环逐个尝试。
    pub fn select_for_model_by_strategy(
        &self,
        model: &str,
        strategy: routing_policy::RouteStrategy,
        pricing_store: &crate::pricing::PricingStore,
    ) -> Vec<Channel> {
        self.select_for_model_by_strategy_filtered(model, strategy, pricing_store, None)
    }

    /// [`Self::select_for_model_by_strategy`] 的带能力粗筛版本（#40 §1）。
    ///
    /// 三个策略分支都在**候选构造阶段**接同一个 `coarse`：被裁的渠道既
    /// 不参与加权随机，也不参与轮询游标（轮换表按候选集算，候选集变化时
    /// 只有平移没有漂移 —— 与 RoundRobin 分支的既有注释同口径）。
    pub fn select_for_model_by_strategy_filtered(
        &self,
        model: &str,
        strategy: routing_policy::RouteStrategy,
        pricing_store: &crate::pricing::PricingStore,
        coarse: Option<ChannelGate<'_>>,
    ) -> Vec<Channel> {
        self.select_for_model_by_strategy_filtered_arc(model, strategy, pricing_store, coarse)
            .into_iter()
            .map(|c| (*c).clone())
            .collect()
    }

    #[cfg(test)]
    pub(crate) fn select_for_model_with_policy(
        &self,
        model: &str,
        strategy: routing_policy::RouteStrategy,
        pricing_store: &crate::pricing::PricingStore,
        policy: &routing_policy::RoutingPolicy,
    ) -> Vec<Arc<Channel>> {
        self.select_for_model_with_policy_filtered(model, strategy, pricing_store, policy, None)
    }

    pub(crate) fn select_for_model_with_policy_filtered(
        &self,
        model: &str,
        strategy: routing_policy::RouteStrategy,
        pricing_store: &crate::pricing::PricingStore,
        policy: &routing_policy::RoutingPolicy,
        gate: Option<ChannelGate<'_>>,
    ) -> Vec<Arc<Channel>> {
        if policy.enabled
            && strategy == routing_policy::RouteStrategy::Provider
            && !policy.profiles.provider_balance_order.is_empty()
        {
            return self.arrange_provider_candidates(
                model,
                self.select_for_model_order_arc(model, gate),
                true,
                Some(&policy.profiles.provider_balance_order),
            );
        }
        self.select_for_model_by_strategy_filtered_arc(model, strategy, pricing_store, gate)
    }

    #[cfg(test)]
    pub(crate) fn preview_model_candidates(
        &self,
        model: &str,
        strategy: routing_policy::RouteStrategy,
        pricing_store: &crate::pricing::PricingStore,
    ) -> PreviewChannelSelection {
        self.preview_model_candidates_with_policy(
            model,
            strategy,
            pricing_store,
            &routing_policy::RoutingPolicy::default(),
        )
    }

    /// Management preview for a single model selection key. Uses the same
    /// eligibility filters as live routing, without taking probe leases or
    /// advancing either round-robin cursor. Ties and randomized choices use
    /// representative static order; this is not a prediction of the next call.
    pub(crate) fn preview_model_candidates_with_policy(
        &self,
        model: &str,
        strategy: routing_policy::RouteStrategy,
        pricing_store: &crate::pricing::PricingStore,
        policy: &routing_policy::RoutingPolicy,
    ) -> PreviewChannelSelection {
        use routing_policy::RouteStrategy;

        let mut excluded = Vec::new();
        let mut has_model_match = false;
        let mut candidates = self.collect_candidates_using(
            model,
            None,
            |id| {
                self.preview_dispatch_exclusion(id)
                    .or_else(|| self.circuit_breaker.read_only_exclusion(id))
            },
            |ch, reason| {
                has_model_match |= ch.auto_pick_supports(model);
                excluded.push((ch.clone(), reason));
            },
        );
        has_model_match |= !candidates.is_empty();
        candidates.sort_by_key(|ch| std::cmp::Reverse(ch.priority));
        match strategy {
            RouteStrategy::Weighted => {
                // Higher weight is more likely, not a guarantee of first pick.
                candidates.sort_by_key(|ch| {
                    (
                        std::cmp::Reverse(ch.priority),
                        std::cmp::Reverse(ch.weight.max(1)),
                    )
                });
            }
            RouteStrategy::RoundRobin => {
                candidates.sort_by(|a, b| b.priority.cmp(&a.priority).then(a.id.cmp(&b.id)));
            }
            _ => {}
        }
        let ordered = candidates;
        let candidates = match strategy {
            RouteStrategy::Ranked => self.rank_channel_candidates(model, pricing_store, ordered),
            RouteStrategy::Provider => self.arrange_provider_candidates(
                model,
                ordered,
                false,
                policy
                    .enabled
                    .then_some(&policy.profiles.provider_balance_order),
            ),
            _ => ordered,
        };
        PreviewChannelSelection {
            candidates,
            excluded,
            has_model_match,
        }
    }

    /// Read availability without taking, refreshing, or clearing a lease.
    /// Non-consuming evidence that a saved, real channel declares this exact target.
    /// Unlike ordinary preview, unknown/weak model matches are not evidence for publishing
    /// a provider-scoped alias.
    pub(crate) fn has_saved_declared_dispatch_candidate(
        &self,
        model: &str,
        gate: impl Fn(&Channel) -> bool,
    ) -> bool {
        self.snapshot().iter().any(|ch| {
            ch.is_enabled()
                && ch.channel_type.has_runtime_dispatch()
                && ch
                    .effective_models()
                    .iter()
                    .any(|m| m.eq_ignore_ascii_case(model))
                && gate(ch)
                && self.preview_dispatch_exclusion(&ch.id).is_none()
                && self.circuit_breaker.allows_read_only(&ch.id)
                && self.aimd_allows(&ch.id)
                && !self.is_model_isolated(&ch.id, model)
                && !self.is_transient_model_cooling(&ch.id, model)
        })
    }

    fn preview_dispatch_exclusion(&self, id: &str) -> Option<&'static str> {
        if self.request_only_failures(id) {
            return None;
        }
        let expiry = self.cooldowns.get(id)?;
        let now = Instant::now();
        if *expiry > now {
            Some("channel_cooldown")
        } else if self
            .half_open_inflight
            .get(id)
            .is_some_and(|lease| now.saturating_duration_since(lease.started) <= HALF_OPEN_TTL)
        {
            Some("cooldown_probe_in_flight")
        } else {
            None
        }
    }

    /// [`Self::select_for_model_by_strategy_filtered`] 的 `Arc` 版本
    /// （数据面热路径）：三个策略分支都只产出 `Arc<Channel>`，下游 failover
    /// 循环与 `BridgeCandidate` 共享指针，不再逐候选深拷贝渠道本体。
    pub fn select_for_model_by_strategy_filtered_arc(
        &self,
        model: &str,
        strategy: routing_policy::RouteStrategy,
        pricing_store: &crate::pricing::PricingStore,
        coarse: Option<ChannelGate<'_>>,
    ) -> Vec<Arc<Channel>> {
        match strategy {
            routing_policy::RouteStrategy::Ranked => {
                self.select_for_model_ranked_filtered_arc(model, pricing_store, coarse)
            }
            routing_policy::RouteStrategy::Order => self.select_for_model_order_arc(model, coarse),
            routing_policy::RouteStrategy::Provider => {
                self.select_for_model_provider_arc(model, coarse)
            }
            routing_policy::RouteStrategy::RoundRobin => {
                let mut candidates = self.select_for_model_filtered_arc(model, coarse);
                if candidates.len() <= 1 {
                    return candidates;
                }
                let top_prio = candidates[0].priority;
                let mut group: Vec<Arc<Channel>> = candidates
                    .iter()
                    .filter(|c| c.priority == top_prio)
                    .cloned()
                    .collect();
                if group.len() <= 1 {
                    return candidates;
                }
                // 稳定序（id 字典序）：候选集增删时轮换表只有平移没有漂移
                group.sort_by(|a, b| a.id.cmp(&b.id));
                let group_id = format!("model:{model}:p{top_prio}");
                let pick = self.balancer.next(&group_id, &group).map(|c| c.id.clone());
                if let Some(id) = pick {
                    if let Some(pos) = candidates.iter().position(|c| c.id == id) {
                        if pos > 0 {
                            let ch = candidates.remove(pos);
                            candidates.insert(0, ch);
                        }
                    }
                }
                candidates
            }
            routing_policy::RouteStrategy::Weighted => {
                self.select_for_model_filtered_arc(model, coarse)
            }
        }
    }
}

#[cfg(test)]
mod procurement_tariff;

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn store() -> ChannelStore {
        ChannelStore::new(Arc::new(FileStore::new(
            TempDir::new().unwrap().path().to_path_buf(),
        )))
    }

    /// 编码路径走全局 data_dir（密钥文件所在目录）—— 拿跨模块共享锁设
    /// 独立临时目录，防并行测试互相换密钥（见 `secret::test_lock`）。
    fn with_secret_dir<R>(tag: &str, f: impl FnOnce() -> R) -> R {
        use std::sync::atomic::{AtomicU64, Ordering};
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let _guard = crate::crypto::secret::test_lock()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let seq = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir =
            std::env::temp_dir().join(format!("aigx-channel-{tag}-{}-{seq}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        crate::crypto::secret::set_data_dir(&dir);
        f()
    }

    #[test]
    fn queued_last_use_only_patches_current_row_and_never_recreates_it() {
        let dir = TempDir::new().unwrap();
        let store = FileStore::new(dir.path().to_path_buf());
        let initial = serde_json::json!({
            "id": "same-id", "name": "original", "created_at": 1,
            "base_url": "https://upstream.example", "last_used_at": 3,
        });
        let key = "channel:same-id";
        let channel: Channel = serde_json::from_value(initial.clone()).unwrap();
        let queued = |at| ChannelLastUseWrite::from_channel(&channel, at);
        store.put(key, &initial).unwrap();

        let in_flight = queued(10);
        let mut edited = initial;
        edited["name"] = serde_json::json!("operator edit");
        edited["future_metadata"] = serde_json::json!({"keep": true});
        edited["cost_pricing"] = serde_json::json!({"fixture": {"input_price": 42}});
        edited["api_key"] = serde_json::json!("opaque-fixture");
        store.put(key, &edited).unwrap();
        assert!(in_flight.persist(&store).unwrap());
        assert!(!queued(9).persist(&store).unwrap());
        assert!(!queued(10).persist(&store).unwrap());
        edited["last_used_at"] = serde_json::json!(10);
        assert_eq!(
            store.get::<serde_json::Value>(key).unwrap(),
            Some(edited.clone())
        );

        store.delete(key).unwrap();
        assert!(!queued(11).persist(&store).unwrap());
        assert!(store.get::<serde_json::Value>(key).unwrap().is_none());

        let mut replaced = edited.clone();
        replaced["created_at"] = serde_json::json!(2);
        store.put(key, &replaced).unwrap();
        assert!(!queued(12).persist(&store).unwrap());
        assert_eq!(store.get::<serde_json::Value>(key).unwrap(), Some(replaced));

        edited["base_url"] = serde_json::json!("https://replacement.example");
        store.put(key, &edited).unwrap();
        assert!(!queued(13).persist(&store).unwrap());
        assert_eq!(store.get::<serde_json::Value>(key).unwrap(), Some(edited));
    }

    /// key_candidates：active 优先、停用/冷却回落、legacy 回落、全空仍有一条。
    #[test]
    fn key_candidates_order_and_legacy_fallback() {
        let mut ch = sample("kc", 1, vec![]);
        ch.api_keys = vec![
            ChannelKey {
                id: "k-off".into(),
                secret: String::new(),
                key_hint: "off".into(),
                note: String::new(),
                status: "disabled".into(),
                cooldown_until: None,
                last_error: None,
                last_used_at: None,
                added_at: None,
            },
            ChannelKey {
                id: "k-on".into(),
                secret: String::new(),
                key_hint: "on".into(),
                note: String::new(),
                status: "enabled".into(),
                cooldown_until: None,
                last_error: None,
                last_used_at: None,
                added_at: None,
            },
        ];
        let cands = ch.key_candidates();
        assert_eq!(
            cands.iter().map(|(id, _)| id.as_str()).collect::<Vec<_>>(),
            vec!["k-on", "k-off"],
            "active 优先、其余按原顺序"
        );
        // 全部停用：active 为空 → 仍返回全部（原顺序），primary 取第一把。
        for k in &mut ch.api_keys {
            k.status = "disabled".into();
        }
        let cands = ch.key_candidates();
        assert_eq!(cands.len(), 2);
        assert_eq!(ch.primary_key(), cands[0].1);
        // api_keys 为空 → legacy 回落（含空 api_key 也返回一条空明文候选）。
        let mut legacy = sample("legacy-kc", 1, vec![]);
        legacy.api_key = "sk-legacy-plain".into();
        legacy.api_keys.clear();
        assert_eq!(
            legacy.key_candidates(),
            vec![("legacy".to_string(), "sk-legacy-plain".to_string())]
        );
        assert_eq!(legacy.primary_key(), "sk-legacy-plain");
        legacy.api_key = String::new();
        assert_eq!(
            legacy.key_candidates(),
            vec![("legacy".to_string(), String::new())],
            "空 api_key 也保留一条候选（免鉴权测试）"
        );
    }

    /// Channel::record_key_failure：写 last_error / 冷却 / 最近使用；未知 id 无副作用。
    #[test]
    fn record_key_failure_updates_named_key_only() {
        let mut ch = sample("rkf", 1, vec![]);
        ch.api_keys = vec![ChannelKey {
            id: "k1".into(),
            secret: String::new(),
            key_hint: "h1".into(),
            note: String::new(),
            status: "enabled".into(),
            cooldown_until: None,
            last_error: None,
            last_used_at: None,
            added_at: None,
        }];
        let attempted = ch.api_keys[0].clone();
        assert!(ch.record_key_failure(&attempted, "boom", Some(1234)));
        assert_eq!(ch.api_keys[0].last_error.as_deref(), Some("boom"));
        assert_eq!(ch.api_keys[0].cooldown_until, Some(1234));
        assert!(ch.api_keys[0].last_used_at.is_some());
        let mut missing = attempted.clone();
        missing.id = "missing".into();
        assert!(!ch.record_key_failure(&missing, "x", Some(9)));
        assert_eq!(
            ch.api_keys[0].last_error.as_deref(),
            Some("boom"),
            "未知 id 不改已有 Key"
        );
    }

    #[test]
    fn delayed_key_failure_does_not_cool_replacement_or_shorten_cooldown() {
        let mut ch = sample("key-revision", 1, vec![]);
        let key = ChannelKey {
            id: "k1".into(),
            secret: "old-fixture".into(),
            key_hint: String::new(),
            note: String::new(),
            status: "enabled".into(),
            cooldown_until: None,
            last_error: None,
            last_used_at: None,
            added_at: None,
        };
        ch.api_keys.push(key.clone());
        assert!(ch.record_key_failure(&key, "long", Some(4567)));
        assert!(ch.record_key_failure(&key, "short", Some(1234)));
        assert_eq!(ch.api_keys[0].cooldown_until, Some(4567));
        ch.api_keys[0].secret = "replacement-fixture".into();
        ch.api_keys[0].last_error = None;
        ch.api_keys[0].cooldown_until = None;
        assert!(!ch.record_key_failure(&key, "old failure", Some(9999)));
        assert_eq!(ch.api_keys[0].last_error, None);
        assert_eq!(ch.api_keys[0].cooldown_until, None);
    }

    fn sample(id: &str, prio: i64, models: Vec<&str>) -> Channel {
        Channel {
            id: id.to_string(),
            name: format!("ch-{id}"),
            channel_type: ChannelType::OpenaiCompatible,
            base_url: "https://api.deepseek.com".to_string(),
            backup_base_urls: Vec::new(),
            api_key: "sk-test".to_string(),
            api_keys: Vec::new(),
            failure_policy: Default::default(),
            priority: prio,
            weight: 1,
            status: "enabled".to_string(),
            models: models.into_iter().map(String::from).collect(),
            model_mapping: HashMap::new(),
            cost_pricing: HashMap::new(),
            account_id: String::new(),
            plugin_provider: String::new(),
            response_time: None,
            test_time: None,
            balance: None,
            credit: None,
            quirks: ChannelQuirks::default(),
            balance_scheme: String::new(),
            balance_unit: String::new(),
            balance_query_interval_secs: None,
            balance_last_query_at: None,
            balance_order_observed_at: None,
            balance_last_error: None,
            last_error: None,
            last_used_at: None,
            saved_manual_models: Vec::new(),
            discovered_models: Vec::new(),
            created_at: 1,
            updated_at: 1,
        }
    }

    #[test]
    fn weighted_selection_keeps_each_channel_once_even_for_large_weights() {
        with_secret_dir("weighted-selection", || {
            let s = store();
            for id in ["a", "b", "c"] {
                let mut ch = sample(id, 10, vec!["m"]);
                ch.weight = u32::MAX;
                s.add(ch).unwrap();
            }
            s.add(sample("last", 1, vec!["m"])).unwrap();
            let picked = s.select_for_model("m");
            assert_eq!(picked.last().unwrap().id, "last");
            let mut ids: Vec<_> = picked.iter().map(|c| c.id.as_str()).collect();
            ids.sort_unstable();
            assert_eq!(ids, ["a", "b", "c", "last"]);
        });
    }

    #[test]
    fn add_and_select() {
        with_secret_dir("select", || {
            let s = store();
            s.add(sample("a", 10, vec!["deepseek-chat"])).unwrap();
            s.add(sample("b", 20, vec!["deepseek-chat"])).unwrap();
            let picked = s.select_for_model("deepseek-chat");
            assert_eq!(picked.len(), 2);
            // priority 20 排前
            assert_eq!(picked[0].id, "b");
        });
    }

    /// #33 第一阶段：悬空映射报告（只读，不落盘）——对账段当前接的就是它。
    #[test]
    fn store_report_stale_channel_mappings_is_readonly() {
        with_secret_dir("report-stale", || {
            let s = store();
            let mut ch = sample("a", 10, vec!["good-alias"]);
            ch.model_mapping = HashMap::from([
                ("dead".to_string(), "t1".to_string()),
                ("good-alias".to_string(), "t2".to_string()),
            ]);
            s.add(ch).unwrap();

            let removed = s.report_stale_channel_mappings("a", &["good-alias".to_string()]);
            assert_eq!(removed, vec![("dead".to_string(), "t1".to_string())]);
            // 只读：映射未变
            let after = s.get("a").unwrap();
            assert_eq!(after.model_mapping.len(), 2);
            assert!(after.model_mapping.contains_key("dead"));
            // 无判定依据（空清单）→ 不清理
            assert!(s.report_stale_channel_mappings("a", &[]).is_empty());
        });
    }

    /// #33 第二阶段能力（本阶段不在 modelRefresh 接线）：真删 + 落盘 + 幂等。
    #[test]
    fn store_prune_stale_channel_mappings_deletes_and_persists() {
        with_secret_dir("prune-stale", || {
            let s = store();
            let mut ch = sample("a", 10, vec!["good-alias"]);
            ch.model_mapping = HashMap::from([
                ("dead".to_string(), "t1".to_string()),
                ("good-alias".to_string(), "t2".to_string()),
            ]);
            s.add(ch).unwrap();

            let removed = s
                .prune_stale_channel_mappings("a", &["good-alias".to_string()])
                .unwrap();
            assert_eq!(removed, vec![("dead".to_string(), "t1".to_string())]);

            // 内存快照已删
            let after = s.get("a").unwrap();
            assert!(!after.model_mapping.contains_key("dead"));
            assert_eq!(after.model_mapping.len(), 1);

            // 持久化生效：重新 load 后仍是删除后的状态
            s.load().unwrap();
            let reloaded = s.get("a").unwrap();
            assert!(!reloaded.model_mapping.contains_key("dead"));
            // 幂等：再清一次返回空
            assert!(s
                .prune_stale_channel_mappings("a", &["good-alias".to_string()])
                .unwrap()
                .is_empty());
        });
    }

    /// #33 阶段1 判据验证：chatglm 形态渠道（白名单 + 2 条白名单外 alias → 悬空 2 条）
    #[test]
    fn reconcile_channel_drift_chatglm_shape() {
        let mut ch = sample("chatglm", 10, vec!["glm-4.7", "glm-4.5"]);
        ch.model_mapping = HashMap::from([
            (
                "glm-4.7-flash".to_string(),
                "glm-4.7-flash-20241105".to_string(),
            ),
            ("gpt-4o".to_string(), "gpt-4o-2024-08-06".to_string()),
        ]);
        let discovered = vec!["glm-4.7".to_string(), "glm-4.5".to_string()];
        let drift = reconcile_channel_drift(&ch, &discovered).expect("有悬空映射应出报告");
        assert_eq!(drift["alive_source"], "whitelist");
        assert_eq!(
            drift["declared_not_found"]
                .as_array()
                .map(|a| a.len())
                .unwrap_or(0),
            0
        );
        assert_eq!(
            drift["stale_mappings"]
                .as_array()
                .map(|a| a.len())
                .unwrap_or(0),
            2
        );
        // 两条悬空 alias 都在报告里（精确匹配判据）
        let aliases: Vec<&str> = drift["stale_mappings"]
            .as_array()
            .unwrap()
            .iter()
            .map(|m| m["alias"].as_str().unwrap())
            .collect();
        assert!(aliases.contains(&"glm-4.7-flash"));
        assert!(aliases.contains(&"gpt-4o"));
    }

    /// #33 阶段1 判据验证：健康渠道（alias 在白名单）→ 无漂移迹象
    #[test]
    fn reconcile_channel_drift_healthy_channel_is_none() {
        let mut ch = sample("ok", 10, vec!["m1"]);
        ch.model_mapping = HashMap::from([("m1".to_string(), "m1-v2".to_string())]);
        assert!(reconcile_channel_drift(&ch, &["m1".to_string()]).is_none());
    }

    /// #33 阶段1 判据验证：白名单收窄（models 有、discovered 没有）→ 疑似下线
    #[test]
    fn reconcile_channel_drift_declared_not_found() {
        let ch = sample("shrink", 10, vec!["gone-model", "m1"]);
        let discovered = vec!["m1".to_string()];
        let drift = reconcile_channel_drift(&ch, &discovered).expect("有疑似下线应出报告");
        assert_eq!(drift["alive_source"], "whitelist");
        assert_eq!(
            drift["declared_not_found"]
                .as_array()
                .map(|a| a.len())
                .unwrap_or(0),
            1
        );
        assert_eq!(
            drift["stale_mappings"]
                .as_array()
                .map(|a| a.len())
                .unwrap_or(0),
            0
        );
    }

    /// #33 阶段1 判据验证：models 空 → alive_source=discovered，快照外 alias 判悬空
    #[test]
    fn reconcile_channel_drift_discovered_source() {
        let mut ch = sample("auto", 10, vec![]);
        ch.model_mapping = HashMap::from([("m2".to_string(), "t1".to_string())]);
        let discovered = vec!["m1".to_string()];
        let drift = reconcile_channel_drift(&ch, &discovered).expect("快照外 alias 应判悬空");
        assert_eq!(drift["alive_source"], "discovered");
        assert_eq!(
            drift["stale_mappings"]
                .as_array()
                .map(|a| a.len())
                .unwrap_or(0),
            1
        );
        // models 空 = 全支持：无「疑似下线」概念
        assert_eq!(
            drift["declared_not_found"]
                .as_array()
                .map(|a| a.len())
                .unwrap_or(0),
            0
        );
    }

    fn prune_candidate(src: &'static str, id: &str, n: usize) -> PruneCandidate {
        PruneCandidate {
            channel_id: id.to_string(),
            channel_name: id.to_string(),
            alive_source: src,
            alive: vec!["m1".to_string()],
            stale_mappings: (0..n).map(|i| (format!("a{i}"), "t".to_string())).collect(),
        }
    }

    /// #33 阶段2 **守卫1**（变异取证锚点）：discovered 源候选**只报不删、永不删**。
    ///
    /// 变异取证：把 `plan_channel_prune` 的 `if candidate.alive_source == "whitelist"`
    /// 改成恒真 ⇒ discovered 候选进 `deletions` ⇒ 本用例
    /// `assert!(plan.deletions.is_empty())` 必失败（用例会红）。
    #[test]
    fn plan_channel_prune_discovered_source_is_never_deleted() {
        let plan = plan_channel_prune(
            vec![prune_candidate("discovered", "c1", 1)],
            CHANNEL_PRUNE_LIMIT,
        );
        assert!(
            plan.deletions.is_empty(),
            "守卫1：discovered 源（快照）绝不能进删除计划"
        );
        assert_eq!(plan.deferred.len(), 1);
        assert_eq!(plan.deferred[0].alive_source, "discovered");
        // 对照：whitelist 源可删
        let plan = plan_channel_prune(
            vec![prune_candidate("whitelist", "c1", 1)],
            CHANNEL_PRUNE_LIMIT,
        );
        assert_eq!(plan.deletions.len(), 1);
        assert!(plan.deferred.is_empty());
    }

    /// #33 阶段2 **守卫3**（变异取证锚点）：可删总数 > limit ⇒ 全轮不删。
    ///
    /// 变异取证：把 `let over_limit = total_stale > limit;` 改成恒假 ⇒ 超限仍进
    /// `deletions` ⇒ 本用例 `assert!(plan.deletions.is_empty())` 必失败（用例会红）。
    #[test]
    fn plan_channel_prune_over_limit_defers_all() {
        // 恰好等于上限 → 放行删除
        let plan = plan_channel_prune(vec![prune_candidate("whitelist", "c1", 2)], 2);
        assert!(!plan.over_limit);
        assert_eq!(plan.deletions.len(), 1);
        // 超过上限 → 一条不删
        let plan = plan_channel_prune(
            vec![
                prune_candidate("whitelist", "c1", 2),
                prune_candidate("whitelist", "c2", 1),
            ],
            2,
        );
        assert!(plan.over_limit);
        assert!(plan.deletions.is_empty(), "守卫3：超限量必须一条不删");
        assert_eq!(plan.deferred.len(), 2);
        assert_eq!(plan.total_stale, 3);
    }

    /// #33 阶段2 **守卫4**：轮级幂等——plan → execute 连跑两轮，第二轮删除数为 0。
    #[test]
    fn execute_channel_prune_is_idempotent_across_rounds() {
        with_secret_dir("prune-idem", || {
            let s = store();
            let mut ch = sample("c1", 10, vec!["good-alias"]);
            ch.model_mapping = HashMap::from([
                ("dead".to_string(), "t1".to_string()),
                ("good-alias".to_string(), "t2".to_string()),
            ]);
            s.add(ch).unwrap();

            // 一轮 = 对账(reconcile) → 组候选 → plan → execute，返回本轮实际删除明细
            let round = |store: &ChannelStore| -> Vec<PrunedMapping> {
                let ch = store.get("c1").unwrap();
                let drift = reconcile_channel_drift(&ch, &ch.models);
                let stale: Vec<(String, String)> = drift
                    .as_ref()
                    .and_then(|d| d["stale_mappings"].as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|m| {
                                Some((
                                    m["alias"].as_str()?.to_string(),
                                    m["target"].as_str()?.to_string(),
                                ))
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                let plan = plan_channel_prune(
                    vec![PruneCandidate {
                        channel_id: ch.id.clone(),
                        channel_name: ch.name.clone(),
                        alive_source: "whitelist",
                        alive: ch.models.clone(),
                        stale_mappings: stale,
                    }],
                    CHANNEL_PRUNE_LIMIT,
                );
                execute_channel_prune(store, &plan.deletions)
            };

            let first = round(&s);
            assert_eq!(first.len(), 1, "第 1 轮应删 1 条（dead）");
            assert!(should_persist_prune_snapshot(&first), "有删除 ⇒ 应落快照");
            let second = round(&s);
            assert!(second.is_empty(), "守卫4：第 2 轮必须为 0（幂等）");
            assert!(
                !should_persist_prune_snapshot(&second),
                "守卫4：第 2 轮空 ⇒ 不写 catalog:prune:last"
            );
        });
    }

    /// #33 阶段2 **守卫2**：快照逐条对齐 + 可回填（`restore` 灌回即还原）。
    #[test]
    fn build_prune_snapshot_is_verbatim_and_restorable() {
        let deleted = vec![
            PrunedMapping {
                channel_id: "c1".to_string(),
                channel_name: "ch1".to_string(),
                alias: "a".to_string(),
                target: "t1".to_string(),
            },
            PrunedMapping {
                channel_id: "c1".to_string(),
                channel_name: "ch1".to_string(),
                alias: "b".to_string(),
                target: "t2".to_string(),
            },
            PrunedMapping {
                channel_id: "c2".to_string(),
                channel_name: "ch2".to_string(),
                alias: "x".to_string(),
                target: String::new(),
            },
        ];
        let snap = build_prune_snapshot(&deleted, 123);
        // 删除数 == 快照条数（逐条）
        assert_eq!(snap["deleted_count"], 3u64);
        let arr = snap["deleted"].as_array().expect("deleted 是数组");
        assert_eq!(arr.len(), deleted.len());
        for (got, want) in arr.iter().zip(deleted.iter()) {
            assert_eq!(got["channel_id"], want.channel_id);
            assert_eq!(got["channel_name"], want.channel_name);
            assert_eq!(got["alias"], want.alias);
            assert_eq!(got["target"], want.target);
        }
        // 可回填：restore = {channel_id: {alias: target}}，灌回即还原原 model_mapping
        let restore = snap["restore"].as_object().expect("restore 是对象");
        assert_eq!(restore["c1"]["a"], "t1");
        assert_eq!(restore["c1"]["b"], "t2");
        assert_eq!(restore["c2"]["x"], "");
        // GAP-2 加固：真把 restore 灌回一个空 HashMap，应**逐字还原** c1 的原 model_mapping
        let original_c1: HashMap<String, String> = HashMap::from([
            ("a".to_string(), "t1".to_string()),
            ("b".to_string(), "t2".to_string()),
        ]);
        let rebuilt_c1: HashMap<String, String> = restore["c1"]
            .as_object()
            .expect("c1 分组是对象")
            .iter()
            .map(|(key, value)| {
                (
                    key.clone(),
                    value.as_str().expect("target 是字符串").to_string(),
                )
            })
            .collect();
        assert_eq!(rebuilt_c1, original_c1, "restore 灌回必须等价于原映射");
        // 留痕字段（守卫5）：轮次 at + 上限 limit + 触发者
        assert_eq!(snap["at"], 123i64);
        assert_eq!(snap["limit"], CHANNEL_PRUNE_LIMIT as u64);
        assert_eq!(snap["trigger"], "scheduled_task:modelRefresh");
    }

    /// #40 §1 粗筛：`coarse` 在候选构造阶段裁渠道；`None` 与既有选取逐字节等价。
    #[test]
    fn select_for_model_coarse_gate_trims_candidates() {
        with_secret_dir("coarse-gate", || {
            let s = store();
            s.add(sample("a", 20, vec!["m"])).unwrap();
            s.add(sample("b", 10, vec!["m"])).unwrap();
            // 不接粗筛：两条都在（既有行为）
            assert_eq!(s.select_for_model("m").len(), 2);
            assert_eq!(s.select_for_model_filtered("m", None).len(), 2);
            // 裁掉高优先级的 a：候选里只剩 b（粗筛发生在 priority 分组之前）
            let gate = |c: &Channel| c.id != "a";
            let picked = s.select_for_model_filtered("m", Some(&gate));
            assert_eq!(picked.len(), 1);
            assert_eq!(picked[0].id, "b");
            // 策略分派路径接的是同一个粗筛
            let picked = s.select_for_model_by_strategy_filtered(
                "m",
                routing_policy::RouteStrategy::Weighted,
                &crate::pricing::PricingStore::new(std::sync::Arc::new(FileStore::new(
                    TempDir::new().unwrap().path().to_path_buf(),
                ))),
                Some(&gate),
            );
            assert_eq!(picked.len(), 1);
            assert_eq!(picked[0].id, "b");
        });
    }

    #[test]
    fn api_key_encoding() {
        // 旧格式静态函数本身不变（存量兼容）
        let enc = Channel::encode_api_key("sk-secret");
        assert!(enc.starts_with("enc:"));
        let mut ch2 = sample("a", 1, vec![]);
        ch2.api_key = enc;
        // enc: 走 legacy 兼容分支，不依赖密钥文件
        assert_eq!(ch2.decode_api_key(), "sk-secret");
    }

    #[test]
    fn api_key_new_writes_use_enc1_and_roundtrip() {
        with_secret_dir("enc1", || {
            let s = store();
            let created = s.add(sample("a", 1, vec![])).unwrap();
            // 新写入用 enc1:（AES-256-GCM，见 crypto::secret）
            assert!(created.api_key.starts_with("enc1:"));
            assert!(!created.api_key.contains("sk-test"));
            assert_eq!(created.decode_api_key(), "sk-test");
        });
    }

    #[test]
    fn mark_unhealthy_disables() {
        with_secret_dir("unhealthy", || {
            let s = store();
            s.add(sample("a", 1, vec!["m"])).unwrap();
            s.mark_unhealthy("a", "boom".to_string());
            let ch = s.get("a").unwrap();
            assert_eq!(ch.status, "disabled");
            assert_eq!(ch.last_error.as_deref(), Some("boom"));
            // disabled 不被选中
            assert!(s.select_for_model("m").is_empty());
        });
    }

    /// #42 写入侧脱敏：mark_unhealthy / mark_cooldown 落库前过
    /// sanitize_error_message——凭证形态替换、非凭证诊断文本逐字保留。
    #[test]
    fn mark_unhealthy_and_cooldown_sanitize_last_error() {
        with_secret_dir("sanitize", || {
            let s = store();
            s.add(sample("a", 10, vec![])).unwrap();

            // 凭证形态必须被替换（sk- 与 Bearer 两道）
            s.mark_unhealthy(
                "a",
                "上游返回 HTTP 401：invalid api key provided: sk-abcdef1234567890".to_string(),
            );
            let ch = s.get("a").unwrap();
            assert_eq!(
                ch.last_error.as_deref(),
                Some("上游返回 HTTP 401：invalid api key provided: sk-***"),
                "mark_unhealthy 落库值必须脱敏"
            );

            // Bearer 形态同样替换
            s.mark_cooldown("a", "Authorization: Bearer tok123".to_string(), 60);
            let ch = s.get("a").unwrap();
            assert_eq!(ch.last_error.as_deref(), Some("Authorization: Bearer ***"));

            // 非凭证诊断文本逐字保留（防脱敏过度吃掉排障信息）
            s.mark_unhealthy("a", "渠道上游超时（15s），已标记不健康".to_string());
            let ch = s.get("a").unwrap();
            assert_eq!(
                ch.last_error.as_deref(),
                Some("渠道上游超时（15s），已标记不健康"),
                "诊断文本不得被改动"
            );
        });
    }

    /// `snapshot()` 与 `list()` 内容/顺序一致，且写操作后快照更新（旧快照不变）。
    #[test]
    fn snapshot_matches_list_and_updates_on_write() {
        with_secret_dir("snapshot", || {
            let s = store();
            s.add(sample("a", 10, vec!["m"])).unwrap();
            s.add(sample("b", 20, vec!["m"])).unwrap();

            let ids = |chs: &[Channel]| chs.iter().map(|c| c.id.clone()).collect::<Vec<_>>();
            let snap = s.snapshot();
            assert_eq!(
                ids(snap.as_ref()),
                ids(&s.list()),
                "snapshot 与 list 内容/顺序必须一致"
            );
            // priority 20 排前
            assert_eq!(snap[0].id, "b");

            // 写操作（update 提高 a 的优先级）后快照更新
            let mut c = sample("a", 30, vec!["m"]);
            c.name = "renamed".to_string();
            s.update("a", c).unwrap();
            let snap2 = s.snapshot();
            assert_eq!(ids(snap2.as_ref()), ids(&s.list()));
            assert_eq!(snap2[0].id, "a", "写后快照应反映最新排序");
            assert_eq!(snap2[0].name, "renamed");

            // 之前取出的快照是不可变的，不受后续写入影响
            assert_eq!(snap[0].id, "b");

            // 删除后快照同步收缩
            s.remove("b").unwrap();
            assert_eq!(s.snapshot().len(), 1);
        });
    }

    /// 并发读快照 + 并发写不 panic，且读到的快照始终非空。
    #[test]
    fn snapshot_concurrent_reads_no_panic() {
        with_secret_dir("snapshot-conc", || {
            let s = Arc::new(store());
            s.add(sample("base", 1, vec!["m"])).unwrap();

            let mut handles = Vec::new();
            for _ in 0..8 {
                let s2 = s.clone();
                handles.push(std::thread::spawn(move || {
                    for _ in 0..300 {
                        let snap = s2.snapshot();
                        assert!(!snap.is_empty());
                        // 同时读 list，验证两条读路径不互相干扰
                        assert!(!s2.list().is_empty());
                    }
                }));
            }
            // 并发写：新增 + 冷却标记交替
            let s3 = s.clone();
            handles.push(std::thread::spawn(move || {
                for i in 0..60 {
                    if i % 2 == 0 {
                        let _ = s3.add(sample(&format!("x{i}"), 1, vec!["m"]));
                    } else {
                        s3.mark_cooldown("base", format!("err{i}"), 1);
                    }
                }
            }));
            for h in handles {
                h.join().expect("并发线程不应 panic");
            }
            assert!(!s.snapshot().is_empty());
        });
    }

    /// v3.5.1 对齐（上游 `error_policy_finish::forget_sticky`）：候选失败即解除该
    /// 会话粘性绑定，**与失败类型无关** —— 旧口径只在 ServerError/Timeout/
    /// ConnectionError 解绑，ModelNotFound（AIGX 不可重试、不冷却）会留着粘性
    /// 把会话反复按回同一个 404 渠道。
    #[test]
    fn failure_evicts_sticky_regardless_of_failure_type() {
        use crate::channel::circuit_breaker::{FailureType, RateLimitScope};
        with_secret_dir("sticky-evict", || {
            let s = store();
            let cases = [
                FailureType::ClientError,
                FailureType::ModelNotFound,
                FailureType::AuthFailed,
                FailureType::PaymentRequired,
                FailureType::EmptyResponse,
                FailureType::RateLimited {
                    scope: RateLimitScope::Unknown,
                    retry_after: None,
                },
                FailureType::ServerError,
            ];
            for (i, ft) in cases.into_iter().enumerate() {
                let sid = format!("s{i}");
                s.affinity_cache().insert(&sid, "m1", "ch-a");
                s.record_channel_failure(
                    "ch-a",
                    Some("m1"),
                    ft.clone(),
                    "boom",
                    Some(sid.as_str()),
                );
                assert!(
                    s.affinity_cache().lookup(&sid, "m1").is_none(),
                    "{ft:?} 失败后应解除粘性"
                );
            }
            // 条件删除：只删「绑定正是本渠道」那条，并发写入的健康绑定不能被旧失败抹掉
            s.affinity_cache().insert("s-keep", "m1", "ch-good");
            s.record_channel_failure(
                "ch-bad",
                Some("m1"),
                FailureType::ServerError,
                "boom",
                Some("s-keep"),
            );
            assert_eq!(
                s.affinity_cache().lookup("s-keep", "m1").as_deref(),
                Some("ch-good")
            );
            // 无 session（agent 面/管理面）不产生粘性动作，且不报错
            s.affinity_cache().insert("s-none", "m1", "ch-a");
            s.record_channel_failure("ch-a", Some("m1"), FailureType::ServerError, "boom", None);
            s.record_channel_failure(
                "ch-a",
                None,
                FailureType::ServerError,
                "boom",
                Some("s-none"),
            );
            assert!(s.affinity_cache().lookup("s-none", "m1").is_some());
        });
    }

    /// P0-1 分类：带余额证据的 400 → PaymentRequired（渠道级长隔离）；
    /// 用户请求非法 400 → ClientError（零隔离）。中英文证据都命中，
    /// 反例白名单优先。
    #[test]
    fn balance_400_is_payment_required_and_invalid_400_is_client_error() {
        use crate::bridge::{BridgeError, UpstreamErrorView, UpstreamWire};
        let view = |code: &str, message: &str| {
            Some(Box::new(UpstreamErrorView {
                kind: Some("error".into()),
                code: Some(code.into()),
                message: Some(message.into()),
                param: None,
            }))
        };
        let balance = BridgeError::UpstreamStatus {
            status: 400,
            message: "积分余额不足，请充值".into(),
            parsed: view("insufficient_balance", "积分余额不足"),
            wire: UpstreamWire::Unknown,
            retry_after: None,
        };
        assert!(matches!(
            ChannelStore::classify_bridge_error(&balance),
            circuit_breaker::FailureType::PaymentRequired
        ));
        let invalid = BridgeError::UpstreamStatus {
            status: 400,
            message: "invalid_request_error: context_length_exceeded".into(),
            parsed: view("invalid_request_error", "context_length_exceeded"),
            wire: UpstreamWire::Unknown,
            retry_after: None,
        };
        assert!(matches!(
            ChannelStore::classify_bridge_error(&invalid),
            circuit_breaker::FailureType::ClientError
        ));
        assert!(crate::channel::text_has_balance_evidence(
            "insufficient quota for this project",
            None
        ));
        assert!(crate::channel::text_has_balance_evidence(
            "账户余额不足",
            None
        ));
        assert!(!crate::channel::text_has_balance_evidence(
            "invalid request: payload too large (max_tokens)",
            None
        ));
    }

    /// P0-2：404 → 渠道×模型负缓存（TTL 翻倍/大小写不敏感/只跳该模型），
    /// 不打开断路器、不冷却渠道；TTL 到期后恢复可选（半开探针）。
    #[test]
    fn model_isolation_skips_only_that_model_until_ttl_expiry() {
        with_secret_dir("model-isolation", || {
            let s = store();
            s.add(sample("a", 2, vec!["m1", "m2"])).unwrap();
            s.add(sample("b", 1, vec!["m1", "m2"])).unwrap();
            let e404 = crate::bridge::BridgeError::upstream_status(404, "model not found");
            let first = s
                .note_model_isolation("a", "M1", &e404)
                .expect("404 应建立隔离");
            assert_eq!(first, (1, MODEL_ISOLATION_BASE_SECS));
            assert!(s.is_model_isolated("a", "m1"), "键大小写不敏感");
            assert!(!s.is_model_isolated("a", "m2"));
            // 选路：a 的 m1 被跳过，b 的 m1 仍可选；a 的 m2 不受影响
            let m1 = s.select_for_model_order_arc("m1", None);
            assert_eq!(m1.len(), 1);
            assert_eq!(m1[0].id, "b");
            assert_eq!(s.select_for_model_order_arc("m2", None).len(), 2);
            // 第二次 404：TTL 翻倍
            let second = s
                .note_model_isolation("a", "m1", &e404)
                .expect("重复失败应延长");
            assert_eq!(second, (2, MODEL_ISOLATION_BASE_SECS * 2));
            // v1.0.157 回归钉子：404 不熔断渠道、不进冷却
            s.record_channel_failure(
                "a",
                Some("m1"),
                circuit_breaker::FailureType::ModelNotFound,
                "404",
                None,
            );
            assert_ne!(s.circuit_breaker().get_state("a"), "open");
            assert!(!s.is_in_cooldown("a"));
            // TTL 到期（直接改内部条目模拟时间流逝）→ 恢复可选 = 半开探针
            if let Some(mut entry) = s
                .model_isolations
                .get_mut(&ChannelStore::isolation_key("a", "m1"))
            {
                entry.until = Instant::now() - Duration::from_secs(1);
            }
            assert!(!s.is_model_isolated("a", "m1"));
            assert_eq!(s.select_for_model_order_arc("m1", None).len(), 2);
        });
    }

    /// 误判防护（反向对照）：用户请求非法 400 零副作用——不隔离、不冷却、
    /// 不产生告警事件；带余额证据 400 走渠道级长冷却 + 去重告警。
    #[test]
    fn client_error_never_isolates_or_cools() {
        with_secret_dir("client-error-isolation", || {
            let s = store();
            s.add(sample("a", 1, vec!["m1"])).unwrap();
            let bad = crate::bridge::BridgeError::upstream_status(
                400,
                "invalid_request_error: context_length_exceeded",
            );
            assert!(s.note_deterministic_isolation("a", "m1", &bad).is_none());
            assert!(!s.is_model_isolated("a", "m1"));
            s.record_channel_failure(
                "a",
                Some("m1"),
                ChannelStore::classify_bridge_error(&bad),
                &bad.to_string(),
                None,
            );
            assert!(!s.is_in_cooldown("a"));
            assert!(!s.is_model_isolated("a", "m1"));
            assert_eq!(s.select_for_model_order_arc("m1", None).len(), 1);
            // 余额证据 400：渠道级长冷却 + 首次告警事件
            let balance = crate::bridge::BridgeError::upstream_status(400, "积分余额不足");
            let ev = s
                .note_deterministic_isolation("a", "m1", &balance)
                .expect("余额类应产生隔离事件");
            assert!(matches!(
                ev,
                IsolationEvent::BalanceIsolated { ttl_secs }
                    if ttl_secs == BALANCE_CHANNEL_ISOLATION_SECS
            ));
            assert!(s.is_in_cooldown("a"));
            // 告警去重：同渠道同类窗口内二次调用不再返回事件
            assert!(s
                .note_deterministic_isolation("a", "m1", &balance)
                .is_none());
            assert!(!s.should_alert_isolation("a", "balance_exhausted"));
        });
    }

    /// 反向对照：瞬态 5xx 不被负缓存接管——分类仍是 ServerError，走原
    /// 断路器/冷却口径；模型隔离状态保持为空。
    #[test]
    fn transient_5xx_is_not_model_isolated() {
        with_secret_dir("transient-5xx", || {
            let s = store();
            let e = crate::bridge::BridgeError::upstream_status(503, "upstream unavailable");
            assert!(s.note_deterministic_isolation("a", "m1", &e).is_none());
            assert!(!s.is_model_isolated("a", "m1"));
            assert!(matches!(
                ChannelStore::classify_bridge_error(&e),
                circuit_breaker::FailureType::ServerError
            ));
        });
    }

    /// 凭证失效（401/403）→ 可观测告警事件（每渠道 10min 去重），
    /// 且不写模型级负缓存（认证是渠道/账号级事实，不是模型级）。
    #[test]
    fn auth_failure_emits_deduped_event_without_model_isolation() {
        with_secret_dir("auth-isolation", || {
            let s = store();
            let e = crate::bridge::BridgeError::upstream_status(401, "invalid api key");
            let ev = s
                .note_deterministic_isolation("a", "m1", &e)
                .expect("401 应产生告警事件");
            assert!(matches!(ev, IsolationEvent::AuthFailed));
            assert!(!s.is_model_isolated("a", "m1"));
            assert!(
                s.note_deterministic_isolation("a", "m1", &e).is_none(),
                "同渠道同类告警在窗口内去重"
            );
        });
    }

    /// 熔断指数退避：连续 mark_cooldown 时冷却时长按 2^(streak-1) 倍增，上限 600s。
    #[test]
    fn cooldown_exponential_backoff_caps_at_600s() {
        with_secret_dir("backoff", || {
            let s = store();
            s.add(sample("a", 1, vec!["m"])).unwrap();

            // 基础值 60s（与调用方传 60 一致）
            s.mark_cooldown("a", "err".to_string(), 60);
            // streak=1 → 60s，仍处于冷却
            assert!(s.is_in_cooldown("a"));

            // streak=2 → 120s
            s.mark_cooldown("a", "err".to_string(), 60);
            assert!(s.is_in_cooldown("a"));

            // streak=3 → 240s
            s.mark_cooldown("a", "err".to_string(), 60);
            assert!(s.is_in_cooldown("a"));

            // streak=4 → 480s
            s.mark_cooldown("a", "err".to_string(), 60);
            assert!(s.is_in_cooldown("a"));

            // streak=5 → 60*16=960 → capped 600s
            s.mark_cooldown("a", "err".to_string(), 60);
            assert!(s.is_in_cooldown("a"));

            // clear 后无冷却
            s.clear_cooldown("a");
            assert!(!s.is_in_cooldown("a"));
        });
    }

    #[test]
    fn request_only_clears_old_channel_exclusion_and_survives_new_failures() {
        with_secret_dir("request-only", || {
            use circuit_breaker::{FailureType, RateLimitScope};

            let s = store();
            let ch = s.add(sample("protected", 1, vec!["m"])).unwrap();
            let limited = FailureType::RateLimited {
                scope: RateLimitScope::Unknown,
                retry_after: Some(120),
            };
            s.circuit_breaker.set_enabled(true);
            s.mark_cooldown(&ch.id, "fixture".into(), 60);
            s.record_channel_failure(&ch.id, Some("m"), limited.clone(), "fixture", None);
            assert!(s.is_in_cooldown(&ch.id));
            assert!(s.circuit_breaker.is_rate_limited(&ch.id));
            assert!(!s.aimd_allows(&ch.id));

            let mut replacement = ch.clone();
            replacement.failure_policy = ChannelFailurePolicy::RequestOnly;
            s.update(&ch.id, replacement).unwrap();
            let reloaded = s.get(&ch.id).unwrap();
            assert!(reloaded.request_only_failures());

            s.record_channel_success(&ch.id, Some("m"), 100, Some("sticky"));
            let before = s
                .health_tracker
                .get_health(&ch.id)
                .unwrap()
                .overall_error_rate;
            for failure in [
                limited,
                FailureType::AuthFailed,
                FailureType::PaymentRequired,
            ] {
                s.record_channel_failure(&ch.id, Some("m"), failure, "fixture", Some("sticky"));
            }
            assert_eq!(
                s.affinity_cache.lookup("sticky", "m").as_deref(),
                Some(ch.id.as_str())
            );
            assert_eq!(
                s.health_tracker
                    .get_health(&ch.id)
                    .unwrap()
                    .overall_error_rate,
                before
            );
            s.mark_cooldown(&ch.id, "fixture".into(), 60);
            s.mark_balance_isolation(&ch.id, "fixture".into(), 3600);
            s.mark_unhealthy(&ch.id, "fixture".into());
            assert!(s.get(&ch.id).unwrap().is_enabled());
            assert!(!s.is_in_cooldown(&ch.id));
            assert_eq!(s.preview_dispatch_exclusion(&ch.id), None);
            assert!(s.is_dispatch_allowed(&ch.id));
            assert!(s.aimd_allows(&ch.id));
            assert!(s.aimd_snapshot(&ch.id).is_none());
            assert!(!s.circuit_breaker.is_rate_limited(&ch.id));
            assert!(s.circuit_breaker.allows_read_only(&ch.id));
            assert!(s.explain_filtered("m").is_empty());
            assert_eq!(s.note_transient_model_failure(&ch.id, "m"), 0);
            assert!(!s.is_transient_model_cooling(&ch.id, "m"));

            let mut reloaded = s.get(&ch.id).unwrap();
            reloaded.status = "disabled".into();
            s.update(&ch.id, reloaded).unwrap();
            s.mark_healthy(&ch.id);
            assert!(!s.get(&ch.id).unwrap().is_enabled());
            assert_eq!(s.explain_filtered("m"), vec![(ch.id, "channel_disabled")]);
        });
    }

    #[test]
    fn multi_key_protection_counts_configured_keys_not_available_keys() {
        with_secret_dir("request-only-keys", || {
            let s = store();
            let mut ch = sample("pool", 1, vec!["m"]);
            for (id, status) in [("k1", "enabled"), ("k2", "disabled")] {
                ch.api_keys.push(ChannelKey {
                    id: id.into(),
                    secret: format!("fixture-{id}"),
                    key_hint: String::new(),
                    note: String::new(),
                    status: status.into(),
                    cooldown_until: None,
                    last_error: None,
                    last_used_at: None,
                    added_at: None,
                });
            }
            let ch = s.add(ch).unwrap();
            assert_eq!(ch.failure_policy, ChannelFailurePolicy::Inherit);
            assert!(s.request_only_failures(&ch.id));
            let failed = &ch.api_keys[0];
            s.record_key_failure(&ch.id, failed, "rejected", Some(i64::MAX));
            let current = s.get(&ch.id).unwrap();
            assert_eq!(current.api_keys[0].cooldown_until, Some(i64::MAX));
            assert_eq!(current.api_keys[1].cooldown_until, None);
            assert!(s.request_only_failures(&ch.id));
            assert!(!s.is_in_cooldown(&ch.id));
        });
    }

    #[test]
    fn routing_preview_never_takes_cooldown_or_breaker_probe_lease() {
        use routing_policy::RouteStrategy;

        let dir = TempDir::new().unwrap();
        let storage = Arc::new(FileStore::new(dir.path().to_path_buf()));
        let channels = ChannelStore::new(Arc::clone(&storage));
        let pricing = crate::pricing::PricingStore::new(storage);
        channels.channels.write().extend([
            sample("cooldown-probe", 5, vec!["m"]),
            sample("breaker-probe", 5, vec!["m"]),
            sample("cooling", 5, vec!["m"]),
        ]);
        let now = Instant::now();
        channels.cooldowns.insert("cooldown-probe".into(), now);
        channels
            .cooldowns
            .insert("cooling".into(), now + Duration::from_secs(60));
        channels.circuit_breaker().update_params(1, 0, 1);
        channels
            .circuit_breaker()
            .record_failure("breaker-probe", circuit_breaker::FailureType::ServerError);
        assert_eq!(
            channels.circuit_breaker().get_state("breaker-probe"),
            "halfopen"
        );

        for strategy in [
            RouteStrategy::Weighted,
            RouteStrategy::RoundRobin,
            RouteStrategy::Order,
            RouteStrategy::Provider,
            RouteStrategy::Ranked,
        ] {
            let preview = channels
                .preview_model_candidates("m", strategy, &pricing)
                .candidates;
            assert_eq!(preview.len(), 2);
            assert!(preview.iter().all(|ch| ch.id != "cooling"));
        }
        assert!(channels.is_dispatch_allowed("cooldown-probe"));
        assert!(channels.circuit_breaker().allow_request("breaker-probe"));
        assert!(channels
            .preview_model_candidates("m", RouteStrategy::Order, &pricing)
            .candidates
            .is_empty());
        assert!(!channels.is_dispatch_allowed("cooldown-probe"));
        assert!(!channels.circuit_breaker().allow_request("breaker-probe"));
    }

    #[test]
    fn routing_preview_keeps_distinct_eligibility_evidence() {
        let dir = TempDir::new().unwrap();
        let storage = Arc::new(FileStore::new(dir.path().to_path_buf()));
        let channels = ChannelStore::new(Arc::clone(&storage));
        let pricing = crate::pricing::PricingStore::new(storage);
        let mut disabled = sample("disabled", 1, vec!["m"]);
        disabled.status = "disabled".into();
        channels.channels.write().extend([
            disabled,
            sample("other-model", 1, vec!["other"]),
            sample("cooling", 1, vec!["m"]),
            sample("limited", 1, vec!["m"]),
            sample("model-cooling", 1, vec!["m"]),
        ]);
        channels.mark_cooldown("cooling", String::new(), 60);
        channels.aimd_on_rate_limited("limited", Some(60));
        channels.note_transient_model_failure("model-cooling", "m");
        let preview =
            channels.preview_model_candidates("m", routing_policy::RouteStrategy::Order, &pricing);
        assert!(preview.has_model_match);
        assert!(preview.candidates.is_empty());
        assert_eq!(
            preview
                .excluded
                .iter()
                .map(|(ch, code)| (ch.id.as_str(), *code))
                .collect::<Vec<_>>(),
            vec![
                ("disabled", "channel_disabled"),
                ("other-model", "model_not_declared"),
                ("cooling", "channel_cooldown"),
                ("limited", "aimd_limited"),
                ("model-cooling", "model_cooldown"),
            ],
        );
        assert!(
            !channels
                .preview_model_candidates("missing", routing_policy::RouteStrategy::Order, &pricing)
                .has_model_match
        );
    }

    #[test]
    fn live_selection_and_preview_skip_legacy_channels_before_dispatch_gates() {
        use routing_policy::RouteStrategy;

        let dir = TempDir::new().unwrap();
        let storage = Arc::new(FileStore::new(dir.path().to_path_buf()));
        let channels = ChannelStore::new(Arc::clone(&storage));
        let pricing = crate::pricing::PricingStore::new(storage);
        let mut legacy = sample("legacy", 100, vec!["shared", "legacy-only"]);
        legacy.channel_type = ChannelType::Plugin;
        legacy.plugin_provider = "openai_compatible".into();
        channels
            .channels
            .write()
            .extend([legacy, sample("native", 1, vec!["shared"])]);
        channels.cooldowns.insert("legacy".into(), Instant::now());

        let live = channels.select_for_model_order_arc("shared", None);
        assert_eq!(live.len(), 1);
        assert_eq!(live[0].id, "native");
        assert!(channels
            .select_for_model_order_arc("legacy-only", None)
            .is_empty());

        let preview = channels.preview_model_candidates("shared", RouteStrategy::Order, &pricing);
        assert!(preview.has_model_match);
        assert_eq!(preview.candidates.len(), 1);
        assert_eq!(preview.candidates[0].id, "native");
        assert!(preview.excluded.is_empty());

        let preview =
            channels.preview_model_candidates("legacy-only", RouteStrategy::Order, &pricing);
        assert!(!preview.has_model_match);
        assert!(preview.candidates.is_empty());
        assert_eq!(preview.excluded.len(), 1);
        assert_eq!(preview.excluded[0].0.id, "native");
        assert!(channels.explain_filtered("legacy-only").is_empty());
        assert!(!channels.half_open_inflight.contains_key("legacy"));
    }

    #[test]
    fn verified_wallet_order_is_shared_by_live_selection_and_read_only_preview() {
        use routing_policy::{RouteStrategy, RoutingPolicy};
        let dir = TempDir::new().unwrap();
        let storage = Arc::new(FileStore::new(dir.path().to_path_buf()));
        let channels = ChannelStore::new(Arc::clone(&storage));
        let pricing = crate::pricing::PricingStore::new(storage);
        channels
            .channels
            .write()
            .extend([("low", 1.0), ("high", 10.0)].map(|(id, amount)| {
                let mut channel = sample(id, 10, vec!["m"]);
                channel.base_url = "https://provider.example".into();
                channel.api_key = "fixture".into();
                channel.balance_scheme = balance::SCHEME_DEEPSEEK.into();
                channel.balance_unit = "CNY".into();
                channel.balance = Some(amount);
                channel.balance_order_observed_at = Some(chrono::Utc::now().timestamp());
                channel
            }));
        let mut policy = RoutingPolicy::default();
        policy
            .profiles
            .provider_balance_order
            .insert("openai_compatible".into(), consumption::BalanceOrder::High);
        let preview = |policy: &RoutingPolicy| {
            channels.preview_model_candidates_with_policy(
                "m",
                RouteStrategy::Provider,
                &pricing,
                policy,
            )
        };
        assert_eq!(preview(&policy).candidates[0].id, "low");
        policy.enabled = true;
        assert_eq!(preview(&policy).candidates[0].id, "high");
        assert_eq!(
            channels.select_for_model_with_policy("m", RouteStrategy::Provider, &pricing, &policy)
                [0]
            .id,
            "high"
        );
        policy.enabled = false;
        assert_eq!(
            channels.select_for_model_with_policy("m", RouteStrategy::Provider, &pricing, &policy)
                [0]
            .id,
            "low"
        );
    }

    #[test]
    fn routing_preview_does_not_advance_model_or_provider_rotation() {
        use routing_policy::RouteStrategy;

        let dir = TempDir::new().unwrap();
        let storage = Arc::new(FileStore::new(dir.path().to_path_buf()));
        let channels = ChannelStore::new(Arc::clone(&storage));
        let pricing = crate::pricing::PricingStore::new(storage);
        channels
            .channels
            .write()
            .extend([sample("b", 10, vec!["m"]), sample("a", 10, vec!["m"])]);

        for (strategy, first, second) in [
            (RouteStrategy::RoundRobin, "a", "b"),
            (RouteStrategy::Provider, "b", "a"),
        ] {
            let picked =
                channels.select_for_model_by_strategy_filtered_arc("m", strategy, &pricing, None);
            assert_eq!(picked[0].id, first);
            for _ in 0..3 {
                let preview = channels
                    .preview_model_candidates("m", strategy, &pricing)
                    .candidates;
                assert_eq!(preview[0].id, first, "preview uses static order");
            }
            let next =
                channels.select_for_model_by_strategy_filtered_arc("m", strategy, &pricing, None);
            assert_eq!(next[0].id, second, "preview must not advance live rotation");
        }
    }

    /// 半开探测：冷却到期后 `is_dispatch_allowed` 仅放行首个试探请求，第二个被拦截。
    #[test]
    fn cooldown_half_open_allows_single_probe() {
        with_secret_dir("half-open", || {
            let s = store();
            s.add(sample("a", 1, vec!["m"])).unwrap();

            // 极短冷却（1s）
            s.mark_cooldown("a", "err".to_string(), 1);
            assert!(s.is_in_cooldown("a"));

            // 等待冷却到期
            std::thread::sleep(std::time::Duration::from_millis(1100));

            // 首个试探请求放行（is_dispatch_allowed 原子占位）
            assert!(s.is_dispatch_allowed("a"), "半开：首个试探应放行");

            // 第二个请求（模拟并发）仍被拦截（占位已被首请求占据）
            assert!(
                !s.is_dispatch_allowed("a"),
                "半开：仅放行首个试探，其余应拦截"
            );

            // 半开占位期间，is_in_cooldown 纯查询仍为 true（不占位）
            assert!(s.is_in_cooldown("a"));

            // clear 后恢复
            s.clear_cooldown("a");
            assert!(!s.is_in_cooldown("a"));
        });
    }

    /// 半开试探失败：mark_cooldown 清除在途标记并重新冷却。
    #[test]
    fn cooldown_half_open_probe_failure_re_cools() {
        with_secret_dir("half-open-fail", || {
            let s = store();
            s.add(sample("a", 1, vec!["m"])).unwrap();

            s.mark_cooldown("a", "err".to_string(), 1);
            std::thread::sleep(std::time::Duration::from_millis(1100));

            // 首个试探放行（占位）
            assert!(s.is_dispatch_allowed("a"));

            // 试探失败 → 重新冷却，在途标记清除
            s.mark_cooldown("a", "err".to_string(), 60);
            assert!(s.is_in_cooldown("a"), "试探失败应重新冷却");

            // 在途标记已清除（否则下次到期后仍可能拦截）
            s.clear_cooldown("a");
            assert!(!s.is_in_cooldown("a"));
        });
    }

    /// record_channel_success 清除冷却与退避计数（半开试探成功即恢复）。
    #[test]
    fn record_channel_success_clears_cooldown() {
        with_secret_dir("rec-success", || {
            let s = store();
            s.add(sample("a", 1, vec!["m"])).unwrap();

            s.mark_cooldown("a", "err".to_string(), 60);
            assert!(s.is_in_cooldown("a"));

            s.record_channel_success("a", Some("m"), 100, None);
            assert!(!s.is_in_cooldown("a"), "试探成功后应清除冷却与退避计数");

            // 退避计数已清零：再次 mark_cooldown 用基础值
            s.mark_cooldown("a", "err".to_string(), 60);
            assert!(s.is_in_cooldown("a"));
            s.clear_cooldown("a");
            assert!(!s.is_in_cooldown("a"));
        });
    }

    /// is_in_cooldown 纯查询：连续多次调用不占半开名额，
    /// 不影响后续 is_dispatch_allowed 的占位。
    #[test]
    fn is_in_cooldown_is_pure_query_no_half_open_slot() {
        with_secret_dir("pure-query", || {
            let s = store();
            s.add(sample("a", 1, vec!["m"])).unwrap();

            s.mark_cooldown("a", "err".to_string(), 1);
            std::thread::sleep(std::time::Duration::from_millis(1100));

            // 冷却过期且未占位：is_in_cooldown 为 false，连续查询不占位
            assert!(!s.is_in_cooldown("a"), "冷却过期且未占位时应为 false");
            assert!(!s.is_in_cooldown("a"));
            assert!(!s.is_in_cooldown("a"));

            assert!(s.explain_filtered("m").is_empty());
            // 纯查询未占位：dispatch 仍能抢到半开名额（证明查询未误占）
            assert!(s.is_dispatch_allowed("a"), "is_in_cooldown 纯查询不应占位");
            // 占位后 is_in_cooldown 为 true（半开）
            assert!(s.is_in_cooldown("a"), "占位后应处于半开");
            assert!(s
                .explain_filtered("m")
                .contains(&("a".into(), "cooldown_probe_in_flight")));
            // 第二个被拦截
            assert!(!s.is_dispatch_allowed("a"));
        });
    }

    /// 半开占位 TTL：占位未过期时 `half_open_occupied` 为 true；
    /// 常量 [`HALF_OPEN_TTL`] 存在且为正。过期分支无法在不快进时间的前提下
    /// 测试（不 sleep 120s），故仅验证未过期态 + 常量存在。
    #[test]
    fn half_open_ttl_constant_and_unexpired_occupied() {
        // 常量存在且为正
        assert!(HALF_OPEN_TTL.as_secs() > 0, "HALF_OPEN_TTL 应为正");
        assert_eq!(HALF_OPEN_TTL.as_secs(), 120);

        with_secret_dir("half-open-ttl", || {
            let s = store();
            s.add(sample("a", 1, vec!["m"])).unwrap();

            s.mark_cooldown("a", "err".to_string(), 1);
            std::thread::sleep(std::time::Duration::from_millis(1100));

            // 占位（未过期）→ is_dispatch_allowed 放行首试探
            assert!(s.is_dispatch_allowed("a"));

            // 占位刚发生、远未到 120s TTL → half_open_occupied 为 true
            // （通过 is_in_cooldown 间接观察：占位有效则仍为 true）
            assert!(
                s.is_in_cooldown("a"),
                "占位未过期时 is_in_cooldown 应为 true（half_open_occupied 生效）"
            );

            // 占位 TTL 过期分支：无法在测试中快进 120s（避免 sleep 120s 拖慢），
            // 新派发会接管过期名额，查询不会清掉并发取得的租约。
        });
    }

    #[test]
    fn website_probe_refusal_rolls_back_the_first_lease_only() {
        use crate::channel::circuit_breaker::FailureType;

        with_secret_dir("website-probe-rollback", || {
            let s = Arc::new(store());
            s.mark_cooldown("probe", String::new(), 0);
            s.circuit_breaker().update_params(1, 0, 1);
            s.circuit_breaker()
                .record_failure("probe", FailureType::ServerError);
            assert!(s.circuit_breaker().allow_request("probe"));

            assert!(matches!(
                s.claim_website_dispatch("probe"),
                Err("breaker_probe_in_flight")
            ));
            assert!(!s.is_in_cooldown("probe"));
            assert!(!s.circuit_breaker().allows_read_only("probe"));
        });
    }

    #[test]
    fn website_probe_drop_does_not_release_replacement_or_report_health() {
        use crate::channel::circuit_breaker::FailureType;

        with_secret_dir("website-probe-owner", || {
            let s = Arc::new(store());
            s.mark_cooldown("probe", String::new(), 0);
            s.circuit_breaker().update_params(1, 0, 1);
            s.circuit_breaker()
                .record_failure("probe", FailureType::ServerError);
            let old = s.claim_website_dispatch("probe").unwrap().unwrap();

            // Reopening both gates invalidates the old owner's leases. A
            // subsequent grant must remain in flight when that owner drops.
            s.mark_cooldown("probe", String::new(), 0);
            s.circuit_breaker()
                .record_failure("probe", FailureType::ServerError);
            let current = s.claim_website_dispatch("probe").unwrap().unwrap();
            drop(old);
            assert!(s.is_in_cooldown("probe"));
            assert!(!s.circuit_breaker().allows_read_only("probe"));

            drop(current);
            assert!(!s.is_in_cooldown("probe"));
            assert!(s.circuit_breaker().allows_read_only("probe"));
            assert_eq!(s.circuit_breaker().get_state("probe"), "halfopen");
        });
    }

    /// 半开占位**过期后必须能被接手**，且在被拦截时不得刷新占位时刻。
    ///
    /// 旧实现 `is_dispatch_allowed` 每次都 `insert` 一遍（用 `is_none()` 判首飞），
    /// 副作用是把占位时刻整体往后推：占位者没走到成功/失败路径（请求被取消、
    /// 候选被 failover 跳过）时，只要还有请求进来，`half_open_occupied` 里的
    /// `elapsed` 就永远 < [`HALF_OPEN_TTL`]，名额永不超时 → 渠道被永久卡在
    /// 「半开、只拦截不放行」的拦截态，只能人工 `clear_cooldown` 才能捞出。
    #[test]
    fn half_open_slot_expires_and_blocked_calls_do_not_refresh_it() {
        with_secret_dir("half-open-expiry", || {
            let s = store();
            s.add(sample("a", 1, vec!["m"])).unwrap();
            // 冷却时长 0 → 立即进入半开（冷却到期）
            s.mark_cooldown("a", "err".to_string(), 0);

            // ① 过期占位（占位者早就没影了）→ 必须放行一个试探
            let stale = Instant::now() - HALF_OPEN_TTL - Duration::from_secs(1);
            s.half_open_inflight.insert(
                "a".to_string(),
                CooldownProbe {
                    started: stale,
                    owner: 0,
                },
            );
            assert!(
                s.is_dispatch_allowed("a"),
                "占位已过 HALF_OPEN_TTL，应接手放行新试探"
            );

            // ② 有效期内被拦截的调用不得把占位时刻往后推
            let occupied_at = Instant::now() - Duration::from_secs(5);
            s.half_open_inflight.insert(
                "a".to_string(),
                CooldownProbe {
                    started: occupied_at,
                    owner: 0,
                },
            );
            assert!(!s.is_dispatch_allowed("a"), "有效占位期间应拦截");
            assert!(!s.is_dispatch_allowed("a"), "有效占位期间应持续拦截");
            let after = s.half_open_inflight.get("a").unwrap().started;
            assert_eq!(
                after, occupied_at,
                "被拦截的调用不得刷新占位时刻（否则 TTL 永不超时）"
            );
        });
    }

    // ── 备用入口（3.4.0 可选入口与地址容错）──────────────────────────

    #[test]
    fn backup_entry_must_be_trusted_https() {
        // 合法：https、默认端口、无 userinfo / query / fragment
        assert!(backup_base_url_is_trusted("https://api2.example.com"));
        assert!(backup_base_url_is_trusted("https://api2.example.com/v1"));
        assert!(backup_base_url_is_trusted(
            "https://api2.example.com:443/v1"
        ));
        // 非法：明文 HTTP / 非标端口 / userinfo / query / fragment / 裸 host
        assert!(!backup_base_url_is_trusted("http://api2.example.com"));
        assert!(!backup_base_url_is_trusted("https://api2.example.com:8443"));
        assert!(!backup_base_url_is_trusted(
            "https://user:pass@api2.example.com"
        ));
        assert!(!backup_base_url_is_trusted("https://api2.example.com?x=1"));
        assert!(!backup_base_url_is_trusted("https://api2.example.com#f"));
        assert!(!backup_base_url_is_trusted("api2.example.com"));
        assert!(!backup_base_url_is_trusted(""));
    }

    #[test]
    fn normalize_backup_entries_dedups_and_excludes_primary() {
        let raw = vec![
            " https://api2.example.com/ ".to_string(),
            String::new(),
            "https://api.deepseek.com".to_string(), // 与主入口相同 → 丢弃
            "https://api2.example.com".to_string(), // 去重（尾斜杠归一后同一条）
            "https://api3.example.com".to_string(),
        ];
        let out = normalize_backup_base_urls(&raw, "https://api.deepseek.com").unwrap();
        assert_eq!(
            out,
            vec![
                "https://api2.example.com".to_string(),
                "https://api3.example.com".to_string()
            ],
            "顺序保留首次出现，主入口与重复项被剔除"
        );
        // 非法条目 → 明确报错（不静默丢弃：写入口要让管理员知道哪条不合格）
        let err = normalize_backup_base_urls(
            &["http://plain.example.com".to_string()],
            "https://api.deepseek.com",
        )
        .unwrap_err();
        assert!(err.contains("可信 HTTPS"), "实得：{err}");
        // 超过上限直接拒绝
        let too_many: Vec<String> = (0..=MAX_BACKUP_BASE_URLS)
            .map(|i| format!("https://b{i}.example.com"))
            .collect();
        assert!(normalize_backup_base_urls(&too_many, "").is_err());
    }

    #[test]
    fn channel_runtime_backup_list_filters_untrusted_and_primary() {
        let mut ch = sample("backup", 1, vec!["m"]);
        ch.base_url = "https://primary.example.com".to_string();
        ch.backup_base_urls = vec![
            "https://primary.example.com".to_string(), // 主入口 → 剔除
            "http://plain.example.com".to_string(),    // 明文 → 剔除（手改数据文件的防御）
            "https://backup.example.com".to_string(),
            "https://backup.example.com/".to_string(), // 归一后重复 → 剔除
        ];
        assert_eq!(
            ch.trusted_backup_base_urls(),
            vec!["https://backup.example.com".to_string()]
        );
        // 默认（空列表）= 空结果，调用方据此零开销走原路径
        let bare = sample("bare", 1, vec!["m"]);
        assert!(bare.trusted_backup_base_urls().is_empty());
    }

    /// 模型匹配大小写不敏感：下游请求 `Deepseek-v4.1-Flash` 命中清单里的
    /// `deepseek-v4.1-flash`（渠道白名单与发现快照同口径）。
    #[test]
    fn supports_model_is_case_insensitive() {
        let ch = sample("a", 0, vec!["deepseek-v4.1-flash"]);
        assert!(ch.supports_model("deepseek-v4.1-flash"));
        assert!(ch.supports_model("Deepseek-v4.1-Flash"));
        assert!(ch.supports_model("DEEPSEEK-V4.1-FLASH"));
        assert!(ch.auto_pick_supports("Deepseek-v4.1-Flash"));
        // 发现快照也按大小写不敏感匹配
        let mut ch2 = sample("b", 0, vec![]);
        ch2.discovered_models = vec!["Deepseek-v4.1-Flash".into()];
        assert!(ch2.auto_pick_supports("deepseek-v4.1-flash"));
        // 不存在的模型仍为 false
        assert!(!ch.supports_model("deepseek-v4.1-flash-max"));
    }

    /// 429 内嵌 402：余额信号归 `PaymentRequired`（永久故障长冷却），
    /// 普通限流仍归 `RateLimited`（短冷却窗口）。
    #[test]
    fn classify_bridge_error_429_balance_signal_maps_to_payment_required() {
        use crate::bridge::{BridgeError, UpstreamErrorView, UpstreamWire};
        use crate::channel::circuit_breaker::FailureType;
        let parsed = UpstreamErrorView {
            code: Some("insufficient_balance".into()),
            ..UpstreamErrorView::default()
        };
        let balance = BridgeError::UpstreamStatus {
            status: 429,
            message: "upstream returned 429".into(),
            parsed: Some(Box::new(parsed)),
            wire: UpstreamWire::OpenAI,
            retry_after: None,
        };
        assert!(matches!(
            ChannelStore::classify_bridge_error(&balance),
            FailureType::PaymentRequired
        ));
        // 正文措辞（无业务码）同样识别
        let balance_text = BridgeError::upstream_status(429, "账户余额不足，请充值后重试");
        assert!(matches!(
            ChannelStore::classify_bridge_error(&balance_text),
            FailureType::PaymentRequired
        ));
        // 普通限流不受影响
        let rate = BridgeError::upstream_status(429, "rate limit exceeded");
        assert!(matches!(
            ChannelStore::classify_bridge_error(&rate),
            FailureType::RateLimited { .. }
        ));
    }

    // ── 别名 target 选路（P0）：候选管线按 target 名判定 ─────────────────

    /// ★发现快照型渠道（`models=[]` + discovered `sn-*`）必须能被**映射
    /// target** 选中；只声明 origin 的渠道不得出现在 target 的候选里。
    ///
    /// 这是线上事故的直接回归：选路用 origin 时快照渠道永远进不了候选，
    /// 请求被塞给只认 origin 的渠道 → 上游 404 / 空 Hub 401。
    #[test]
    fn discovered_snapshot_channel_selected_by_mapped_target() {
        with_secret_dir("target-select", || {
            let s = store();
            // 快照型渠道：渠道级 models 为空，发现快照里是上游真名（sn-*）
            let mut pool_ch = sample("acc-pool", 10, vec![]);
            pool_ch.discovered_models = vec!["sn-glm-5-3-flash".to_string()];
            s.add(pool_ch).unwrap();
            // 原名渠道：白名单只写了 origin
            s.add(sample("origin-only", 20, vec!["glm-5.3-flash"]))
                .unwrap();

            // resolve 内部把 origin 解析成 target 后，用 target 调用本管线
            let target_ids: Vec<String> = s
                .select_for_model_filtered_arc("sn-glm-5-3-flash", None)
                .iter()
                .map(|c| c.id.clone())
                .collect();
            assert_eq!(
                target_ids,
                vec!["acc-pool".to_string()],
                "target 只能命中声明 target 的渠道；原名渠道不得入选"
            );

            // 反向对照：按 origin 选路时原点渠道命中、快照渠道（不含 origin）不命中
            let origin_ids: Vec<String> = s
                .select_for_model_filtered_arc("glm-5.3-flash", None)
                .iter()
                .map(|c| c.id.clone())
                .collect();
            assert_eq!(origin_ids, vec!["origin-only".to_string()]);
        });
    }

    /// 候选为空时可解释：冷却 / 禁用 / 断路器打开逐条给出原因码。
    #[test]
    fn explain_filtered_reports_reasons() {
        with_secret_dir("explain", || {
            let s = store();
            s.circuit_breaker().set_enabled(true);
            s.add(sample("cool", 5, vec!["m"])).unwrap();
            s.mark_cooldown("cool", "近期失败".to_string(), 60);
            let mut off = sample("off", 1, vec!["m"]);
            off.status = "disabled".to_string();
            s.add(off).unwrap();
            s.add(sample("tripped", 1, vec!["m"])).unwrap();
            for _ in 0..10 {
                s.record_channel_failure(
                    "tripped",
                    Some("m"),
                    circuit_breaker::FailureType::ServerError,
                    "boom",
                    None,
                );
            }
            // 无关模型渠道不应出现
            s.add(sample("other", 1, vec!["other-model"])).unwrap();

            let reasons = s.explain_filtered("m");
            let has =
                |id: &str, reason: &str| reasons.iter().any(|(cid, r)| cid == id && *r == reason);
            assert!(
                has("cool", "cooldown"),
                "冷却渠道必须给出 cooldown 原因：{reasons:?}"
            );
            assert!(
                has("off", "channel_disabled"),
                "禁用渠道必须给出 channel_disabled：{reasons:?}"
            );
            assert!(
                has("tripped", "circuit_open"),
                "断路器打开必须给出 circuit_open：{reasons:?}"
            );
            assert!(
                !reasons.iter().any(|(cid, _)| cid == "other"),
                "不匹配模型的渠道不该出现在解释里：{reasons:?}"
            );

            s.circuit_breaker().set_enabled(false);
            let reasons = s.explain_filtered("m");
            assert!(!reasons.iter().any(|(id, _)| id == "tripped"));
            assert!(reasons
                .iter()
                .any(|(id, reason)| id == "cool" && *reason == "cooldown"));
            assert_eq!(s.circuit_breaker().get_state("tripped"), "open");
        });
    }

    /// ★F3（审计 P0-1）：瞬态过载 503 的模型级短冷却——只跳该渠道该模型，
    /// 同渠道其它模型不受影响；**不冷却整个渠道、不碰断路器**；连击翻倍
    /// 30→60→120→240→封顶 300；到期自动恢复（半开探针）。
    #[test]
    fn transient_model_cooldown_skips_only_that_model() {
        with_secret_dir("transient-model", || {
            let s = store();
            s.add(sample("a", 2, vec!["m1", "m2"])).unwrap();
            s.add(sample("b", 1, vec!["m1", "m2"])).unwrap();
            assert_eq!(
                s.note_transient_model_failure("a", "M1"),
                TRANSIENT_MODEL_COOLDOWN_BASE_SECS
            );
            assert!(s.is_transient_model_cooling("a", "m1"), "键大小写不敏感");
            assert!(!s.is_transient_model_cooling("a", "m2"));
            // 选路：a 的 m1 跳过、b 的 m1 仍可选；a 的 m2 完全不受影响
            let m1 = s.select_for_model_order_arc("m1", None);
            assert_eq!(m1.len(), 1, "只应剩 b 的 m1");
            assert_eq!(m1[0].id, "b");
            assert_eq!(s.select_for_model_order_arc("m2", None).len(), 2);
            // 反向对照：模型级瞬态冷却**不**触发渠道级冷却/断路器（P0-1 根因）
            assert!(!s.is_in_cooldown("a"));
            assert_ne!(s.circuit_breaker().get_state("a"), "open");
            // 连击指数翻倍并封顶 300s
            assert_eq!(s.note_transient_model_failure("a", "m1"), 60);
            assert_eq!(s.note_transient_model_failure("a", "m1"), 120);
            assert_eq!(s.note_transient_model_failure("a", "m1"), 240);
            assert_eq!(
                s.note_transient_model_failure("a", "m1"),
                TRANSIENT_MODEL_COOLDOWN_MAX_SECS
            );
            // 可解释层：原因码进 filtered_channels（失败日志/回放可见）
            let reasons = s.explain_filtered("m1");
            assert!(
                reasons
                    .iter()
                    .any(|(cid, r)| cid == "a" && *r == "model_transient_cooldown"),
                "缺少模型级瞬态冷却原因码：{reasons:?}"
            );
            // 到期恢复：真实请求即半开探针
            if let Some(mut entry) = s
                .transient_model_cooldowns
                .get_mut(&ChannelStore::isolation_key("a", "m1"))
            {
                entry.until = Instant::now() - Duration::from_secs(1);
            }
            assert!(!s.is_transient_model_cooling("a", "m1"));
            assert_eq!(s.select_for_model_order_arc("m1", None).len(), 2);
            // 管理端 reset 一并清除瞬态模型级冷却
            s.note_transient_model_failure("a", "m1");
            assert!(s.clear_model_isolations("a") >= 1);
            assert!(!s.is_transient_model_cooling("a", "m1"));
        });
    }

    /// ★模型级 404 **不**计断路器：单个模型下架不得熔断整条渠道（F1）。
    /// 正对照：同样的失败换成 5xx 必须打开断路器。
    #[test]
    fn model_not_found_does_not_trip_circuit_breaker() {
        with_secret_dir("404-breaker", || {
            let s = store();
            s.add(sample("ch-404", 1, vec!["m1", "m2"])).unwrap();
            for _ in 0..10 {
                s.record_channel_failure(
                    "ch-404",
                    Some("m1"),
                    circuit_breaker::FailureType::ModelNotFound,
                    "upstream 404 model gone",
                    None,
                );
            }
            assert_eq!(
                s.circuit_breaker().get_state("ch-404"),
                "closed",
                "模型级 404 不得打开断路器"
            );
            assert!(
                s.select_for_model_filtered_arc("m2", None)
                    .iter()
                    .any(|c| c.id == "ch-404"),
                "同渠道其它模型必须仍在候选里（不连坐）"
            );

            // 正对照：5xx 连续失败应当打开断路器（判据没有被整体削弱）
            s.add(sample("ch-5xx", 1, vec!["m3"])).unwrap();
            for _ in 0..10 {
                s.record_channel_failure(
                    "ch-5xx",
                    Some("m3"),
                    circuit_breaker::FailureType::ServerError,
                    "boom",
                    None,
                );
            }
            assert_eq!(
                s.circuit_breaker().get_state("ch-5xx"),
                "open",
                "5xx 仍必须按阈值打开断路器"
            );
        });
    }

    /// P2-8：上游 408 是服务端超时语义——与本地 Timeout 同档（计入渠道健康），
    /// 不再落入 4xx ClientError（不重试/不冷却）。反向对照：400 仍是 ClientError。
    #[test]
    fn classify_408_as_timeout_not_client_error() {
        let status = |code: u16| crate::bridge::BridgeError::UpstreamStatus {
            status: code,
            message: "x".into(),
            parsed: None,
            wire: crate::bridge::UpstreamWire::Unknown,
            retry_after: None,
        };
        assert!(matches!(
            ChannelStore::classify_bridge_error(&status(408)),
            circuit_breaker::FailureType::Timeout
        ));
        assert!(matches!(
            ChannelStore::classify_bridge_error(&status(400)),
            circuit_breaker::FailureType::ClientError
        ));
        assert!(matches!(
            ChannelStore::classify_bridge_error(&status(503)),
            circuit_breaker::FailureType::ServerError
        ));
    }

    // ── P3（A2A v3.6.6）：extraBody / extraBodyMode 注入语义 ─────────────

    fn quirks_with_extra_body(mode: &str) -> ChannelQuirks {
        let mut extra_body = serde_json::Map::new();
        extra_body.insert("seed".to_string(), serde_json::json!(7));
        extra_body.insert("temperature".to_string(), serde_json::json!(0.1));
        // 手塞受保护键：apply 必须纵深防御跳过（读侧本就会剔除）
        extra_body.insert("model".to_string(), serde_json::json!("hijack"));
        extra_body.insert("stream".to_string(), serde_json::json!(true));
        ChannelQuirks {
            extra_body,
            extra_body_mode: mode.to_string(),
            ..Default::default()
        }
    }

    #[test]
    fn extra_body_default_only_fills_missing_or_null() {
        let quirks = quirks_with_extra_body(EXTRA_BODY_MODE_DEFAULT);
        let mut body = serde_json::json!({
            "model": "gpt-4",
            "stream": false,
            "temperature": 0.7,
            "seed": null,
        });
        quirks.apply_extra_body(&mut body);
        // default：客户端显式值保留，null / 缺失才补
        assert_eq!(body["temperature"], serde_json::json!(0.7));
        assert_eq!(body["seed"], serde_json::json!(7));
        // 受保护键绝不下发（即使记录里手塞了）
        assert_eq!(body["model"], serde_json::json!("gpt-4"));
        assert_eq!(body["stream"], serde_json::json!(false));
    }

    #[test]
    fn extra_body_override_forces_top_level_values() {
        let quirks = quirks_with_extra_body(EXTRA_BODY_MODE_OVERRIDE);
        let mut body = serde_json::json!({ "temperature": 0.7, "model": "gpt-4" });
        quirks.apply_extra_body(&mut body);
        assert_eq!(
            body["temperature"],
            serde_json::json!(0.1),
            "override 强制覆盖"
        );
        assert_eq!(body["model"], serde_json::json!("gpt-4"), "受保护键仍不动");
    }

    #[test]
    fn extra_body_empty_and_non_object_are_noops() {
        // 空 extra_body：零改动（热路径早退）
        let quirks = ChannelQuirks::default();
        assert!(!quirks.has_extra_body());
        let mut body = serde_json::json!({ "a": 1 });
        quirks.apply_extra_body(&mut body);
        assert_eq!(body, serde_json::json!({ "a": 1 }));
        // 非对象请求体：跳过而不是 panic
        let quirks = quirks_with_extra_body(EXTRA_BODY_MODE_DEFAULT);
        let mut body = serde_json::json!([1, 2, 3]);
        quirks.apply_extra_body(&mut body);
        assert_eq!(body, serde_json::json!([1, 2, 3]));
        // serde 往返：extraBody 落盘形态是对象，空 map 不序列化
        let encoded = serde_json::to_value(ChannelQuirks::default()).unwrap();
        assert!(encoded.get("extra_body").is_none());
    }
}
