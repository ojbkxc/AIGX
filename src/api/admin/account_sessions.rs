//! 账号型渠道账号池管理 API（`/api/account-sessions`）。
//!
//! 账号级调度（优先级 / 权重 / 冷却 / 并发）由 `crate::account_session` 承担，
//! 本模块只做管理面：CRUD、批量导入、单号探活、清冷却、聚合统计。
//!
//! 与渠道管理的关系：账号必须挂在 `channel_type = account` 的渠道下；
//! 渠道删除时级联删除账号（见 `channels::delete_channel_core`）。

use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::Json;
use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::time::{Duration, Instant};

use super::super::openai::AppState;
use super::channels::mask_secret;
use super::common::{admin_id_from_session, error_response, record_audit, verify_admin};
use crate::account_session::adapter;
use crate::account_session::model::AccountSession;
use crate::account_session::registry;
use crate::account_session::rotate::RotationPolicy;
use crate::bridge::{BridgeContext, ChatFormat, ChatMessage, Role};
use crate::channel::{Channel, ChannelTestResult, ChannelType};

/// 批量导入单次上限（防一次性灌爆存储）。
const MAX_BULK_IMPORT: usize = 500;
/// 单号探活超时（秒）。
const PROBE_TIMEOUT_SECS: u64 = 30;
/// 渠道级探活最多试几个账号。
const CHANNEL_PROBE_ACCOUNTS: usize = 3;

fn default_bulk_weight() -> u32 {
    1
}

fn default_bulk_concurrency() -> u32 {
    3
}

/// 批量导入共享 base_url 的 SSRF 校验（空串 = 沿用 provider 默认地址，放行）。
///
/// 批量导入无法逐条给不同地址，因此校验一次；失败时**整批跳过并计数**，
/// 不返回 400 —— 与「单条失败不拖垮整批」的导入语义一致。
fn bulk_base_url_allowed(base_url: &str, allow_internal: bool) -> bool {
    let trimmed = base_url.trim();
    if trimmed.is_empty() {
        return true;
    }
    crate::net_guard::validate_outbound_url(trimmed, allow_internal).is_ok()
}

/// 校验 Agent2API 导入的 SQLite 路径（S6）。
///
/// 只允许读取运行数据目录或系统临时目录下的文件：
/// 1. 先拒绝含 `..` 的相对组件（即使目标存在也不放行）；
/// 2. `canonicalize` 解析真实路径（消解符号链接）；
/// 3. 结果必须落在任一允许根目录之内，否则拒绝。
#[cfg(feature = "sqlite-kv")]
fn validate_import_db_path(raw: &str) -> Result<std::path::PathBuf, String> {
    use std::path::{Component, Path, PathBuf};

    let raw = raw.trim();
    if raw.is_empty() {
        return Err("导入路径不能为空".to_string());
    }
    let requested = Path::new(raw);
    if requested
        .components()
        .any(|c| matches!(c, Component::ParentDir))
    {
        return Err("导入路径不允许包含 `..`（防目录穿越）".to_string());
    }
    let canonical = std::fs::canonicalize(requested)
        .map_err(|e| format!("导入路径不可访问（{}）：{e}", requested.display()))?;

    let mut roots: Vec<PathBuf> = Vec::new();
    if let Ok(p) = std::fs::canonicalize(crate::account_session::secret::data_dir()) {
        roots.push(p);
    }
    if let Ok(p) = std::fs::canonicalize(std::env::temp_dir()) {
        roots.push(p);
    }
    if roots.iter().any(|root| canonical.starts_with(root)) {
        Ok(canonical)
    } else {
        Err("导入路径必须位于数据目录或系统临时目录下".to_string())
    }
}

// ── 请求体 ──────────────────────────────────────────────────────────

/// 新增 / 更新账号请求。
///
/// `api_key` 三态（与渠道 api_key 同口径）：
/// - 缺省 = 更新时保持原值（新增 = 空凭证）
/// - `""` = 清除凭证
/// - 非空 = 设置新凭证
#[derive(Debug, Deserialize)]
pub struct AccountSessionRequest {
    #[serde(default)]
    pub channel_id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub provider: String,
    /// 账号级上游地址（空 = 用 provider 目录默认值）。
    #[serde(default)]
    pub base_url: String,
    /// 账号级对话路径覆盖（如 `/api/chat`）；空 = 默认 `<base>/chat/completions`。
    #[serde(default)]
    pub chat_path: Option<String>,
    #[serde(default)]
    pub api_key: Option<String>,
    #[serde(default)]
    pub proxy: Option<String>,
    #[serde(default)]
    pub status: String,
    /// 优先级。三态：缺省 = 保持原值（PUT 只提交部分字段时不清零）。
    #[serde(default)]
    pub priority: Option<i64>,
    /// 权重。三态：缺省 = 保持原值。
    #[serde(default)]
    pub weight: Option<u32>,
    /// 单账号并发上限。三态：缺省 = 保持原值（0 = 不限制，是合法值，
    /// 不能与「字段缺省」混为一谈）。
    #[serde(default)]
    pub max_concurrency: Option<u32>,
    /// 单账号每分钟最大请求数（RPM，60 秒滑动窗口）。三态同 max_concurrency：
    /// 缺省 = 保持原值；0 = 不限；正整数 = 设置（上限 10000）。
    #[serde(default, alias = "maxRpm")]
    pub max_rpm: Option<u32>,
    #[serde(default)]
    pub models: Vec<String>,
    /// 账号级额外请求头（登录态型供应商补专用头；值支持 `{credential}` 模板）。
    #[serde(default)]
    pub extra_headers: Option<HashMap<String, String>>,
    /// 续期令牌（refreshToken / Coding Plan JWT / deviceId 等）。三态：缺省 =
    /// 保持原值；空串 = 清除；非空 = 设置。
    #[serde(default)]
    pub refresh_token: Option<String>,
    /// 凭证形态（api_key / session / none）。缺省 = 自动判定（登录态型供应商
    /// 落 session，其余 api_key）；显式传 "none" = 该上游无需鉴权（Ollama /
    /// OpenCode Zen 免费档，转发时一个鉴权头都不发）。
    #[serde(default)]
    pub credential_kind: Option<String>,
    #[serde(default)]
    pub expires_at: Option<i64>,
    /// 余额自动查询间隔（秒）。三态：缺省 = 保持原值；0 = 关闭；>0 = 定频查询。
    #[serde(default)]
    pub usage_query_interval_secs: Option<u64>,
    /// 账号限制规则（余额 / Token 两类，见 `AccountLimiterRule`）。
    ///
    /// 三态：缺省 = 保持原值（PUT 只提交部分字段时不清规则）；
    /// 空数组 = 清空全部规则。校验失败整单拒绝（400）。
    #[serde(default)]
    pub limiters: Option<Vec<crate::account_session::model::AccountLimiterRule>>,
    /// 限制条件组（Phase1-A2 契约，对齐上游 core/limiter Group；camelCase
    /// 线格式与前端/上游一致）。三态同 limiters：缺省 = 保持原值；
    /// 空数组 = 清空并回落扁平双读。校验失败整单拒绝（400）。
    #[serde(default)]
    pub limiter_groups: Option<Vec<crate::account_session::limiter::LimiterGroup>>,
    /// 自动创建/复用承载渠道（渠道并入账号池添加流）。
    ///
    /// 语义：`channel_id` 为空且给了 `auto_channel` 时，服务端**原子地**
    /// 建（或幂等复用）一个账号型渠道，再把账号挂上去——替代前端此前的
    /// 「先 POST /api/channels 再 POST /api/account-sessions」两段式。
    /// `channel_id` 仍优先；`auto_channel` 缺省 = 现行为不变。
    #[serde(default)]
    pub auto_channel: Option<AutoChannelSpec>,

    // ── 插件账号 / 账号文件（A2A v3.5.0-beta.1）───────────────────
    /// 账号文件文本（JSON 导出记录 / 某家 auth 文件 / 纯 token）。
    #[serde(default, alias = "authFileContent")]
    pub auth_file_content: Option<String>,
    /// 账号文件 base64（二进制文件走它：Cookies 的 SQLite 库等）。
    #[serde(default, alias = "authFileB64")]
    pub auth_file_b64: Option<String>,
    /// 账号文件名（只用于错误文案与扩展名提示）。
    #[serde(default, alias = "authFileName")]
    pub auth_file_name: Option<String>,
    /// 直接给出插件不透明凭证（高级形态；一般不传，走登录或 authFile）。
    #[serde(default, alias = "pluginSecret")]
    pub plugin_secret: Option<Value>,
    /// 插件公开视图补充字段（与 `plugin_secret` 配对）。
    #[serde(default, alias = "pluginPublic")]
    pub plugin_public: Option<Value>,
    /// 插件身份提示（A2A `pluginIdentity`；空 = 按身份字段派生）。
    #[serde(default, alias = "pluginIdentity")]
    pub plugin_identity: Option<String>,
    /// 账号是否在管理面列表默认隐藏。
    #[serde(default)]
    pub hidden: Option<bool>,
    /// 是否允许选路跳过（缺省 true）。
    #[serde(default, alias = "allowRouteSkip")]
    pub allow_route_skip: Option<bool>,
    /// 插件账号出站 User-Agent 覆盖。
    #[serde(default, alias = "userAgent")]
    pub user_agent: Option<String>,
    /// 余额查询执行参数 `{retries, timeout_seconds}`。
    #[serde(default, alias = "usageQuery")]
    pub usage_query: Option<crate::account_session::model::UsageQuerySettings>,
    /// 余额不足处理（A2A 兼容字段 `lowBalance`：`{mode, threshold}`）。
    /// 三态：缺省 = 保持原值；`null` 以外的对象 = 归一化后写入（非法整单 400）。
    #[serde(default, alias = "lowBalance")]
    pub low_balance: Option<crate::account_session::model::LowBalanceSetting>,
    /// 逐模型限流标记（A2A `rateLimits`）。
    #[serde(default, alias = "rateLimits")]
    pub rate_limits: Option<serde_json::Map<String, Value>>,
}

/// 「预置 API」一键建号的渠道规格（随 `AccountSessionRequest.auto_channel`）。
#[derive(Debug, Clone, Deserialize)]
pub struct AutoChannelSpec {
    /// 渠道名（空/缺省 = `{provider 展示名} 账号池`，与前端旧兜底同名）。
    #[serde(default)]
    pub name: Option<String>,
    /// 渠道级上游地址（账号型渠道通常留空，地址由账号携带）。
    #[serde(default)]
    pub base_url: Option<String>,
    /// 预置供应商卡片写入的上游特判（urlSuffix / 静态头 / anthropicToolType /
    /// clientEmulation）。
    #[serde(default)]
    pub quirks: Option<crate::channel::ChannelQuirks>,
    /// 余额查询方案（见 `channel::balance::SCHEMES`）。
    #[serde(default)]
    pub balance_scheme: Option<String>,
    /// 渠道级模型映射（请求名 → 上游真名）。
    #[serde(default)]
    pub model_mapping: HashMap<String, String>,
    /// 渠道级成本价。
    #[serde(default)]
    pub cost_pricing: HashMap<String, crate::pricing::ModelPrice>,
}

fn default_true() -> bool {
    true
}

/// 账号部分更新请求（PATCH）：只应用显式给出的字段。
///
/// 与 PUT（整表单替换）区分：PATCH 不触碰 base_url / models / 凭证 /
/// 到期时间，供控制台开关与 AI 工具做「启停 / 调优先级 / 换出口代理」
/// 这类小操作。
#[derive(Debug, Default, Deserialize)]
pub struct AccountSessionPatch {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub priority: Option<i64>,
    #[serde(default)]
    pub weight: Option<u32>,
    #[serde(default)]
    pub max_concurrency: Option<u32>,
    /// 单账号每分钟最大请求数（RPM）。三态：缺省 = 保持原值；0 = 不限；
    /// 正整数 = 设置（上限 10000，超限 400）。
    #[serde(default, alias = "maxRpm")]
    pub max_rpm: Option<u32>,
    /// 账号限制规则（余额 / Token 两类）。三态：缺省 = 保持原值；
    /// 空数组 = 清空。整块替换（对齐前端「规则列表一次全量提交」）。
    #[serde(default)]
    pub limiters: Option<Vec<crate::account_session::model::AccountLimiterRule>>,
    /// 限制条件组（Phase1-A2 契约，对齐上游 core/limiter Group）。三态同
    /// limiters：缺省 = 保持原值；空数组 = 清空回落扁平双读。校验失败 400。
    #[serde(default)]
    pub limiter_groups: Option<Vec<crate::account_session::limiter::LimiterGroup>>,
    /// 账号级出口代理（字符串）。**三态**：缺省 = 保持原值；空串 = 清空回落
    /// 直连；非空 = 设置为该值（`pool:<id>` / `rotate` / 直填 URL，语义见
    /// `proxy_pool::resolve_proxy`）。列表页行内下拉「选中即存」用它，避免
    /// 为改一个代理拉整份表单走 PUT。
    #[serde(default)]
    pub proxy: Option<String>,
    /// 是否在管理面列表默认隐藏。
    #[serde(default)]
    pub hidden: Option<bool>,
    /// 是否允许选路跳过。
    #[serde(default, alias = "allowRouteSkip")]
    pub allow_route_skip: Option<bool>,
    /// 出站 User-Agent 覆盖（空串 = 清除）。
    #[serde(default, alias = "userAgent")]
    pub user_agent: Option<String>,
    /// 余额查询执行参数。
    #[serde(default, alias = "usageQuery")]
    pub usage_query: Option<crate::account_session::model::UsageQuerySettings>,
    /// 余额不足处理（A2A 兼容字段 `lowBalance`）。缺省 = 保持原值。
    #[serde(default, alias = "lowBalance")]
    pub low_balance: Option<crate::account_session::model::LowBalanceSetting>,
    /// 逐模型限流标记（整块替换；空对象 = 清空）。
    #[serde(default, alias = "rateLimits")]
    pub rate_limits: Option<serde_json::Map<String, Value>>,
}

impl AccountSessionPatch {
    /// 仅设置运行状态（MCP/Agent 启停工具的快捷路径）。
    pub fn status_only(status: &str) -> Self {
        Self {
            status: Some(status.to_string()),
            ..Self::default()
        }
    }
}

/// 批量导入请求。
#[derive(Debug, Deserialize)]
pub struct BulkImportRequest {
    pub channel_id: String,
    #[serde(default)]
    pub provider: String,
    #[serde(default)]
    pub base_url: String,
    #[serde(default)]
    pub proxy: Option<String>,
    #[serde(default)]
    pub name_prefix: String,
    #[serde(default)]
    pub priority: i64,
    #[serde(default = "default_bulk_weight")]
    pub weight: u32,
    #[serde(default = "default_bulk_concurrency")]
    pub max_concurrency: u32,
    /// 单账号每分钟最大请求数（0 = 不限，上限 10000）。
    #[serde(default, alias = "maxRpm")]
    pub max_rpm: u32,
    #[serde(default)]
    pub models: Vec<String>,
    /// 每行一条凭证：`名称,Key` 或仅 `Key`；`#` 开头与空行忽略。
    pub credentials: String,
    /// 账号文件列表（A2A 口径）：每项一份 authFileContent/B64，按 provider
    /// 解析后落插件账号（`credentials` 与它可同时给出，互不影响）。
    #[serde(default)]
    pub auth_files: Vec<BulkAuthFile>,
}

/// 批量导入里的单个账号文件（A2A `authFileContent` 家族）。
#[derive(Debug, Default, Deserialize)]
pub struct BulkAuthFile {
    /// 文件对应的 provider（空 = 用批量请求的 provider）。
    #[serde(default)]
    pub provider: String,
    #[serde(default)]
    pub name: String,
    #[serde(default, alias = "authFileContent")]
    pub content: Option<String>,
    #[serde(default, alias = "authFileB64")]
    pub b64: Option<String>,
    #[serde(default, alias = "authFileName")]
    pub file_name: Option<String>,
}

// ── 辅助 ────────────────────────────────────────────────────────────

/// 校验请求里的限制规则（条数上限 + 逐条白名单 / 阈值 / 周期范围）。
///
/// 任何一条非法就整单拒绝：半保存的限制器（部分生效部分忽略）比不保存
/// 更难排查。校验逻辑在 `account_session::model::validate_limiter_rules`。
fn validate_limiters(
    rules: &[crate::account_session::model::AccountLimiterRule],
) -> Result<(), (StatusCode, Json<Value>)> {
    crate::account_session::model::validate_limiter_rules(rules)
        .map_err(|msg| error_response(&msg, StatusCode::BAD_REQUEST))
}

/// 校验「余额不足处理」（A2A `lowBalance`）：非法 mode / 阈值整单 400。
fn validate_low_balance(
    setting: Option<&crate::account_session::model::LowBalanceSetting>,
) -> Result<(), (StatusCode, Json<Value>)> {
    if let Some(setting) = setting {
        setting
            .normalized()
            .map_err(|msg| error_response(&msg, StatusCode::BAD_REQUEST))?;
    }
    Ok(())
}

/// 校验渠道存在且是账号型渠道。
fn ensure_account_channel(
    state: &AppState,
    channel_id: &str,
) -> Result<Channel, (StatusCode, Json<Value>)> {
    let channel = state
        .channel_store
        .get(channel_id)
        .ok_or_else(|| error_response("Channel not found", StatusCode::NOT_FOUND))?;
    if channel.channel_type != ChannelType::Account {
        return Err(error_response(
            "Channel type must be 'account' to hold account sessions",
            StatusCode::BAD_REQUEST,
        ));
    }
    Ok(channel)
}

/// 该 provider 是否走插件账号流程（**声明层**判定，不要求宿主进程在跑）。
///
/// 判据 = 「包已安装且声明了该 provider」且不在硬保留集合
/// （[`crate::plugin_host::registry::is_hard_reserved`]：cloudflare / hub /
/// custom-* 这些网关内部虚拟 id）。
///
/// 与 `plugin_host::registry::is_plugin_owned` **同口径**（插件优先：原生家
/// 有插件声明时同样由插件接管，AIGX 原生实现降为兜底——2026-11 修订），
/// 但**不要求包已启用**：管理面「能不能用插件账号流程建号」在安装并声明时
/// 就该成立，宿主崩溃或包暂未启用不应让账号页失去添加能力（登录会明确报
/// 宿主未运行）。
fn provider_is_plugin_provider(state: &AppState, provider: &str) -> bool {
    let provider = registry::normalize_kind(provider);
    let native_declared = state
        .plugin_host
        .registry()
        .list()
        .iter()
        .any(|pack| pack.providers.iter().any(|item| item.id == provider));
    let script_declared = provider_is_script_provider(state, &provider);
    plugin_provider_decision(&provider, native_declared, script_declared)
}

/// 该 provider 是否由**脚本插件**在声明层接管（不要求包已启用 / 宿主在跑）。
///
/// 用于「拒绝把脚本插件 provider 当原生账号文件导入」的判定（对齐 A2A
/// `import_account_file` 的 `known_provider`）：脚本家的账号文件应交给插件
/// 自己的导入契约，而不是走原生账号文件解析。
fn provider_is_script_provider(state: &AppState, provider: &str) -> bool {
    let provider = registry::normalize_kind(provider);
    crate::plugin_host::script::operations::list(&state.script_host)
        .iter()
        .any(|pack| pack.providers.iter().any(|info| info.id == provider))
}

/// 声明层裁决（纯函数，便于单测）：硬保留集合一律否；任一包声明即真。
///
/// **不判 `is_native_provider`**（2026-11 修订：插件优先，原生家被插件声明
/// 时同样走插件流程，原生实现降为兜底）。
fn plugin_provider_decision(
    provider: &str,
    declared_by_native_pack: bool,
    declared_by_script: bool,
) -> bool {
    let provider = registry::normalize_kind(provider);
    if crate::plugin_host::registry::is_hard_reserved(&provider) {
        return false;
    }
    declared_by_native_pack || declared_by_script
}

/// 解析账号的承载渠道：账号型渠道，或（插件 provider 专属的）插件型渠道。
fn ensure_session_channel(
    state: &AppState,
    channel_id: &str,
    provider: &str,
) -> Result<Channel, (StatusCode, Json<Value>)> {
    let channel = state
        .channel_store
        .get(channel_id)
        .ok_or_else(|| error_response("Channel not found", StatusCode::NOT_FOUND))?;
    match channel.channel_type {
        ChannelType::Account => Ok(channel),
        // 插件 provider 的账号挂在隐藏的插件承载渠道下（每 provider 一个）
        ChannelType::Plugin if channel.plugin_provider.eq_ignore_ascii_case(provider) => {
            Ok(channel)
        }
        _ => Err(error_response(
            "目标渠道不能承载该 provider 的账号（需账号型渠道或对应的插件渠道）",
            StatusCode::BAD_REQUEST,
        )),
    }
}

/// 「预置 API」一键建号的渠道解析：幂等复用或新建账号型渠道。
///
/// 幂等规则：已存在「同名 + 账号型」渠道时直接复用（且用本请求的
/// base_url/quirks/balance_scheme 等覆盖其渠道级字段，保证预置卡规格
/// 权威），避免反复添加产生「XX 账号池 1/2/3」碎片渠道。找不到才新建，
/// 渠道名缺省 `{provider 展示名} 账号池`（与前端旧兜底同名）。
///
/// 事务语义（对齐上游 api/custom_providers.rs 的「新建必须一次带首个账号」）：
/// 账号落库失败时渠道保留——渠道本身是合法的空池，前端重试会幂等复用，
/// 不会产生碎片；比「失败回滚删渠道」少了删除瞬间的竞态窗口。
fn resolve_or_create_auto_channel(
    state: &AppState,
    provider: &str,
    spec: &AutoChannelSpec,
) -> Result<Channel, (StatusCode, Json<Value>)> {
    let kind = registry::normalize_kind(provider);
    let default_name = format!("{} 账号池", provider_label(&kind));
    let name = spec
        .name
        .as_deref()
        .map(str::trim)
        .filter(|n| !n.is_empty())
        .unwrap_or(&default_name)
        .to_string();
    let base_url = spec.base_url.as_deref().unwrap_or_default().trim();

    // 幂等复用：同名账号型渠道（有则取第一个，按创建序无强约束——同名本身即用户意图）
    let existing = state
        .channel_store
        .list()
        .into_iter()
        .find(|ch| ch.channel_type == ChannelType::Account && ch.name == name);
    if let Some(ch) = existing {
        // 预置规格权威覆盖：只覆盖渠道级运维字段，不动 id/priority/统计
        let mut updated = ch.clone();
        if !base_url.is_empty() {
            updated.base_url = base_url.to_string();
        }
        if let Some(quirks) = &spec.quirks {
            updated.quirks = quirks.clone();
        }
        if let Some(scheme) = &spec.balance_scheme {
            updated.balance_scheme = scheme.clone();
        }
        if !spec.model_mapping.is_empty() {
            updated.model_mapping = spec.model_mapping.clone();
        }
        if !spec.cost_pricing.is_empty() {
            updated.cost_pricing = spec.cost_pricing.clone();
        }
        return state.channel_store.update(&ch.id, updated).map_err(|e| {
            error_response(
                &format!("Failed to update auto channel: {e}"),
                StatusCode::INTERNAL_SERVER_ERROR,
            )
        });
    }

    let mut ch = Channel {
        id: String::new(),
        name: name.clone(),
        channel_type: ChannelType::Account,
        base_url: base_url.to_string(),
        backup_base_urls: Vec::new(),
        api_key: String::new(),
        api_keys: Vec::new(),
        priority: 0,
        weight: 1,
        status: "enabled".to_string(),
        models: Vec::new(),
        account_id: String::new(),
        plugin_provider: String::new(),
        model_mapping: spec.model_mapping.clone(),
        cost_pricing: spec.cost_pricing.clone(),
        last_error: None,
        last_used_at: None,
        discovered_models: Vec::new(),
        response_time: None,
        test_time: None,
        balance: None,
        credit: None,
        quirks: spec.quirks.clone().unwrap_or_default(),
        balance_scheme: spec.balance_scheme.clone().unwrap_or_default(),
        balance_unit: String::new(),
        balance_query_interval_secs: None,
        balance_last_query_at: None,
        balance_last_error: None,
        created_at: 0,
        updated_at: 0,
    };
    // 与 ChannelRequest 同口径：非空 base_url 过 SSRF 校验（账号型渠道
    // base_url 通常为空，但预置卡可能带渠道级地址）
    ch.balance_scheme = ch.balance_scheme.trim().to_string();
    state.channel_store.add(ch).map_err(|e| {
        error_response(
            &format!("Failed to create auto channel: {e}"),
            StatusCode::INTERNAL_SERVER_ERROR,
        )
    })
}

/// 把请求字段写入账号（`api_key` 三态 / 空字段保持原值）。
///
/// 返回 `Result`：字段校验失败（如 `max_rpm` 超上限）整单拒绝，避免
/// 「存了一半」的账号。
fn apply_request(
    mut session: AccountSession,
    body: &AccountSessionRequest,
) -> Result<AccountSession, (StatusCode, Json<Value>)> {
    if !body.name.trim().is_empty() {
        session.name = body.name.trim().to_string();
    }
    if !body.provider.trim().is_empty() {
        session.provider = registry::normalize_kind(&body.provider);
    }
    session.base_url = body.base_url.trim().to_string();
    if let Some(path) = &body.chat_path {
        // 空 = 清除覆盖；拒绝路径穿越；缺前导斜杠时补上
        let trimmed = path.trim();
        session.chat_path = if trimmed.is_empty() || trimmed.contains("..") {
            None
        } else if trimmed.starts_with('/') {
            Some(trimmed.to_string())
        } else {
            Some(format!("/{trimmed}"))
        };
    }
    match &body.api_key {
        None => {}
        Some(secret) => session.credential.secret = secret.clone(),
    }
    // 显式凭证形态（none = 免鉴权，转发时一个鉴权头都不发；Ollama /
    // OpenCode Zen 免费档）。白名单外的值忽略（防止乱填 kind 导致鉴权错乱）。
    if let Some(kind) = &body.credential_kind {
        let k = kind.trim();
        if matches!(
            k,
            crate::account_session::model::CREDENTIAL_KIND_API_KEY
                | crate::account_session::model::CREDENTIAL_KIND_SESSION
                | crate::account_session::model::CREDENTIAL_KIND_NONE
        ) {
            session.credential.kind = k.to_string();
        }
    }
    // 续期令牌三态：缺省保持、空串清除、非空设置（落盘编码在 store.upsert 里做）
    if let Some(token) = &body.refresh_token {
        session.refresh_secret = token.trim().to_string();
    }
    if let Some(proxy) = &body.proxy {
        let trimmed = proxy.trim();
        session.proxy = if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_string())
        };
    }
    if !body.status.trim().is_empty() {
        session.status = body.status.trim().to_string();
    }
    // 三态字段：缺省（None）= 保持原值，不覆盖。PUT 只提交部分字段时
    // 不会把优先级/权重/并发清零（与 MCP/Agent 工具的小操作路径兼容）。
    if let Some(priority) = body.priority {
        session.priority = priority;
    }
    if let Some(weight) = body.weight {
        if weight > 0 {
            session.weight = weight;
        }
    }
    if let Some(max_concurrency) = body.max_concurrency {
        session.max_concurrency = max_concurrency;
    }
    // 最大 RPM（三态：缺省保持 / 0 不限 / 正整数设置）；超上限 400。
    if let Some(max_rpm) = body.max_rpm {
        session.max_rpm = validate_max_rpm(max_rpm)?;
    }
    session.expires_at = body.expires_at.filter(|at| *at > 0);
    // 余额自动查询间隔：三态（缺省保持 / 0 关闭 / >0 定频）。上限 30 天，
    // 防止误填一个巨大值把「下次查询」推到永远。
    if let Some(interval) = body.usage_query_interval_secs {
        session.usage_query_interval_secs = match interval {
            0 => None,
            v => Some(v.min(30 * 86_400)),
        };
    }
    // 限制规则整块替换（缺省 = 保持原值，空数组 = 清空）；合法性由调用方
    // 在进本函数前用 validate_limiters 挡下（本函数额外校验 max_rpm）。
    if let Some(rules) = &body.limiters {
        session.limiters = rules.clone();
    }
    // 条件组整块替换（Phase1-A2；缺省 = 保持原值，空数组 = 清空回落扁平双读）
    if let Some(groups) = &body.limiter_groups {
        session.limiter_groups = groups.clone();
    }
    // 插件账号元数据（A2A 口径）：三态 = 缺省保持 / 显式值覆盖
    if let Some(hidden) = body.hidden {
        session.hidden = hidden;
    }
    if let Some(allow) = body.allow_route_skip {
        session.allow_route_skip = allow;
    }
    if let Some(agent) = &body.user_agent {
        session.user_agent = agent.trim().to_string();
    }
    if let Some(usage_query) = &body.usage_query {
        session.usage_query = usage_query.normalized();
    }
    // 余额不足处理（A2A lowBalance）：调用方已校验；这里只归一化写回
    //（off 档阈值归零）。归一失败（异常调用方）保留原值，不静默清掉。
    if let Some(setting) = &body.low_balance {
        if let Ok(normalized) = setting.normalized() {
            session.low_balance = Some(normalized);
        }
    }
    if let Some(rate_limits) = &body.rate_limits {
        session.rate_limits = rate_limits.clone();
    }
    // 插件不透明凭证 / 公开视图 / 身份提示：三态（缺省 = 保持原值）
    if let Some(secret) = &body.plugin_secret {
        session.plugin_secret = Some(secret.clone());
    }
    if let Some(public) = &body.plugin_public {
        session.plugin_public = Some(public.clone());
    }
    if let Some(identity) = &body.plugin_identity {
        session.identity_key = identity.trim().to_string();
    }
    session.models = Vec::new();
    for model in &body.models {
        let name = model.trim();
        if !name.is_empty() {
            session.models.push(name.to_string());
        }
    }
    if let Some(headers) = &body.extra_headers {
        let mut cleaned = sanitize_headers(headers);
        // 敏感头被脱敏成 `****` 后原样提交回来：保留原值
        for (name, value) in cleaned.iter_mut() {
            if value == "****" {
                if let Some(original) = session
                    .extra_headers
                    .iter()
                    .find(|(k, _)| k.eq_ignore_ascii_case(name))
                    .map(|(_, v)| v.clone())
                {
                    *value = original;
                }
            }
        }
        session.extra_headers = cleaned;
    }
    Ok(session)
}

/// 校验单账号 RPM 上限：0 = 不限；超过 `MAX_RPM_LIMIT` 返回 400。
fn validate_max_rpm(value: u32) -> Result<u32, (StatusCode, Json<Value>)> {
    if value > crate::account_session::model::MAX_RPM_LIMIT {
        return Err(error_response(
            &format!(
                "max_rpm 不能超过 {}（0 = 不限）",
                crate::account_session::model::MAX_RPM_LIMIT
            ),
            StatusCode::BAD_REQUEST,
        ));
    }
    Ok(value)
}

/// 额外请求头清洗：去空名、去控制字符、限制 20 条（同名后写覆盖）。
fn sanitize_headers(raw: &HashMap<String, String>) -> HashMap<String, String> {
    let mut cleaned: HashMap<String, String> = HashMap::new();
    for (name, value) in raw {
        let name = name.trim();
        if name.is_empty() || name.chars().any(char::is_control) {
            continue;
        }
        let value = value.trim();
        if value.chars().any(|c| c == '\r' || c == '\n') {
            continue;
        }
        if cleaned.len() >= 20 {
            break;
        }
        cleaned.insert(name.to_string(), value.to_string());
    }
    cleaned
}

/// provider 展示名（默认账号名用）。
fn provider_label(kind: &str) -> &'static str {
    registry::find(kind)
        .map(|spec| spec.label)
        .unwrap_or("account")
}

/// 账号行 `provider_label` 字段（任何 kind 都可读，绝不空串）。
///
/// 原生家 → registry label；`custom-*` 自建 → 「自定义供应商」；插件家
/// 等 registry 未收录的 kind → 原样回 kind。前端「供应商」筛选条/分组带
/// 优先读这个字段，避免出现空供应商行。
fn provider_display(kind: &str) -> String {
    registry::display_label(kind)
}

/// 关键词匹配（名称/provider/地址/最近错误）。
fn matches_search(session: &AccountSession, needle: &str) -> bool {
    if session.name.to_lowercase().contains(needle)
        || session.provider.to_lowercase().contains(needle)
        || session.base_url.to_lowercase().contains(needle)
    {
        return true;
    }
    session
        .last_error
        .as_deref()
        .unwrap_or_default()
        .to_lowercase()
        .contains(needle)
}

/// 冷却视图：仅保留尚未到期的条目，值为剩余秒数。
fn cooldowns_json(session: &AccountSession, now: i64) -> Value {
    let mut map = Map::new();
    for (model, until) in &session.cooldowns {
        if *until > now {
            map.insert(model.clone(), json!(*until - now));
        }
    }
    Value::Object(map)
}

/// 代理串脱敏：`http://user:pass@host` → `http://***@host`（无 userinfo 原样返回）。
///
/// `pool:<id>` / `rotate` 这类**引用形态**必须原样透出——前端行内下拉要拿它
/// 回选当前项；套上 `***@` 规则会把 id 吞掉（引用串里没有 `@`，但一旦池条目
/// 是带认证的 URL 就会被误判）。引用解析失败的告警由 `proxy_state` 单独给。
fn mask_proxy(proxy: &str) -> String {
    if proxy.starts_with("pool:") || proxy.starts_with("rotate") {
        return proxy.to_string();
    }
    let Some((userinfo, host)) = proxy.rsplit_once('@') else {
        return proxy.to_string();
    };
    let scheme_end = userinfo.find("://").map(|index| index + 3).unwrap_or(0);
    let scheme = &userinfo[..scheme_end];
    format!("{scheme}***@{host}")
}

/// 出口代理**当前可用性**（列表行内下拉的状态点）。
///
/// 口径与 `AccountSessionStore::client_for`（`src/account_session/store.rs:559`）
/// 完全一致：走同一个 `resolve_proxy`，因此「列表里显示绿色」与「转发真的能用」
/// 不会各算各的。返回 `{ "mode": ..., "ok": bool, "error": Option<String> }`：
/// - `mode = "direct"`：未配置代理（这不是错误，`ok = true`）；
/// - `mode = "url"`：直填的代理 URL（合法性由建连时把关，这里只报配置层 ok）；
/// - `mode = "pool"` / `mode = "rotate"`：池引用（条目被删 / 被禁用时 `ok = false`
///   并给出原因——这正是「代理异常」徽章的判据）。
fn proxy_state_of(session: &AccountSession) -> Value {
    let Some(raw) = session
        .proxy
        .as_deref()
        .map(str::trim)
        .filter(|p| !p.is_empty())
    else {
        return json!({ "mode": "direct", "ok": true, "error": null });
    };
    let mode = if raw.starts_with("pool:") {
        "pool"
    } else if raw.starts_with("rotate") {
        "rotate"
    } else {
        "url"
    };
    // account_key 传空串：这里只要「能不能解析」，不推进 rotate 轮询游标。
    match crate::proxy_pool::resolve_proxy(Some(raw), "") {
        Ok(_) => json!({ "mode": mode, "ok": true, "error": null }),
        Err(reason) => json!({ "mode": mode, "ok": false, "error": reason }),
    }
}

/// 限制器**当前拦截快照**（列表「限额」筛选 / 状态列徽标的唯一判据）。
///
/// 双读语义与选号阶段一致：
/// - **条件组**（`limiter_groups` 非空）→ `limiter_group_verdict()`；
/// - **存量扁平规则**（`limiters`）→ `should_skip_by_balance()` 的余额 skip。
///
/// 二者合并成 `{ account_skip, skip_models, disable }`。前端拿它在本地做
/// 「正常 / 已限流」分段与双级计数，不再自己按 limiters 重算一套阈值——
/// 那样一旦后端求值口径变化（例如 unknown 条件宁放勿误伤），列表就会先红。
fn limiter_state_of(session: &AccountSession) -> Value {
    let verdict = session.limiter_group_verdict();
    let flat_balance_skip = if session.limiter_groups.is_empty() {
        session.should_skip_by_balance()
    } else {
        false
    };
    let account_skip = verdict.account_skip || flat_balance_skip;
    json!({
        "account_skip": account_skip,
        // 余额类拦截（A2A `balance_blocked` 口径）。当前 `token` / `requests`
        // 指标恒 unknown（本地计数器未接入，见 `limiter.rs`），能命中的只可能
        // 是余额类条件，故与 `account_skip` 同值；`token_blocked` /
        // `upstream_suspended_reason` **无数据源，暂不实现**（不造半死字段）。
        "balance_blocked": account_skip,
        "skip_models": verdict.skip_models,
        "disable": verdict.disable,
    })
}

/// 渠道展示名（找不到返回空串）。
fn channel_name_for(channels: &[Channel], channel_id: &str) -> String {
    for channel in channels {
        if channel.id == channel_id {
            return channel.name.clone();
        }
    }
    String::new()
}

/// 派生账号 email：`AccountSession` **没有**一等 email 字段，只能从凭证具名字段
/// `credential.fields["email"]` 回填 —— 导入的 `pluginSecret.metadata` 标量与
/// 部分 provider 的 credential 模板会带它。空/缺省 → `None`（序列化为 null）。
///
/// 不改任何登录流：登录型家即使读到 email 也仅用于拼 `name`，不落字段。
fn account_email_of(session: &AccountSession) -> Option<String> {
    let email = session.credential.field_plain("email");
    let email = email.trim();
    (!email.is_empty()).then(|| email.to_string())
}

/// 账号 JSON 视图（凭证脱敏）。
fn session_json(
    sessions: &crate::account_session::AccountSessionStore,
    channels: &[Channel],
    session: &AccountSession,
    now: i64,
) -> Value {
    let channel_name = channel_name_for(channels, &session.channel_id);
    // 模型清单可见性状态（SPEC §2.2）：白名单 / 目录缓存 / 不支持 / 探测失败
    // 四态。口径与 build_view / collect_available_models 的模型回落一致。
    let models_status = crate::account_session::catalog::models_status(
        sessions,
        &session.provider,
        &session.id,
        session.models.len(),
    );
    json!({
        "id": session.id,
        "channel_id": session.channel_id,
        "channel_name": channel_name,
        "name": session.name,
        // 派生 email（无一等字段；来自 credential.fields["email"]，缺省 null）
        "email": account_email_of(session),
        "provider": session.provider,
        // 可读展示名（原生 label / 「自定义供应商」/未知回 kind），
        // 前端优先用它渲染 provider 列，消除空供应商
        "provider_label": provider_display(&session.provider),
        "base_url": session.base_url,
        "chat_path": session.chat_path,
        "api_key": mask_secret(&session.credential.secret_plain()),
        "proxy": session.proxy.as_deref().map(mask_proxy),
        // 出口代理**当前可用性**（列表行内下拉的状态点）。与 `proxy` 分开：
        // `proxy` 是配置（脱敏），`proxy_state` 是「这条引用现在解析得出来吗」。
        "proxy_state": proxy_state_of(session),
        "status": session.runtime_status(now),
        "configured_status": session.status,
        "priority": session.priority,
        // SPEC 1.0.49 §9：同 priority 组内手动置顶/整队名次（升序先试）。
        "sort_order": session.sort_order,
        "weight": session.weight,
        "max_concurrency": session.max_concurrency,
        // RPM 配置与实时滑窗用量（管理页徽标「近 1 分钟 N/M」用）
        "max_rpm": session.max_rpm,
        "rpm_used": sessions.rpm_used_of(&session.id),
        "models": session.models,
        "models_status": models_status,
        "extra_headers": crate::channel::mask_sensitive_headers(&session.extra_headers),
        // 账号限制规则（余额 / Token 两类）；编辑弹窗读它回填规则列表
        "limiters": session.limiters,
        // 条件组（#29/#61）：编辑弹窗「生效来源」徽标判据 + 条件组草稿回填。
        // 缺省 None → 序列化为 null → 前端 ?? [] 容忍；体积成本与 limiters
        // 同量级（条件组用户存量极少），不做编辑弹窗专用回填端点。
        "limiter_groups": session.limiter_groups,
        // 限制器**当前拦截快照**（列表「限额」筛选与状态列徽标的判据）。
        // 与 `limiter_group_verdict` 同口径：条件组 + 存量扁平规则双读，
        // 拿不到读数（没查过余额）时条件不命中——宁放勿误伤，前端也就
        // 不会因为「查不出」把账号归到「已限流」。
        "limiter_state": limiter_state_of(session),
        // 续期令牌只暴露「有没有」与脱敏形态，不回明文
        "has_refresh_token": !session.refresh_secret.is_empty(),
        "refresh_token": if session.refresh_secret.is_empty() {
            String::new()
        } else {
            mask_secret(&crate::account_session::secret::open_secret(
                &session.refresh_secret,
                &crate::account_session::secret::data_dir(),
            ))
        },
        "in_flight": session.in_flight,
        "success_count": session.success_count,
        "error_count": session.error_count,
        "consecutive_errors": session.consecutive_errors,
        "avg_latency_ms": session.avg_latency_ms(),
        "cooldowns": cooldowns_json(session, now),
        "last_error": session.last_error,
        "last_used_at": session.last_used_at,
        "expires_at": session.expires_at,
        // 登录态可观测性（#35）：**只是提醒锚点**，不参与选路。
        // `expires_at` 是上游给的权威到期时间（Loomy 一类根本不给，留 null）；
        // `relogin_due_at` 是我们**已确证**寿命推算出的提醒时刻（有且仅有登录
        // 请求体里写死过寿命的家才算得出，见 model::RELOGIN_KNOWN_TTL_SECS）。
        // 前端展示「N 天后需重新登录」直接用 `relogin_due_at - now`，别自己
        // 按 provider 猜天数（猜 = 假红源头）。
        "logged_in_at": session.logged_in_at,
        "relogin_due_at": session.relogin_due_at(),
        "relogin_notified_at": session.relogin_notified_at,
        // 连续被上游拒凭据的次数（转 `needs_relogin` 的过程量，展示用）
        "consecutive_rejections": session.consecutive_rejections,
        // 积分/套餐最早到期时刻（余额快照 wallets[] 里最早的 expireAt；
        // None = 余额没查过或家不报到期）。列表「凭证有效期列 / 按到期排序」用。
        "credit_expires_at": earliest_wallet_expiry(&session.last_balance),
        // 余额自动查询（间隔 + 上次读数快照；查询失败时保留上一次成功值）
        "usage_query_interval_secs": session.usage_query_interval_secs,
        "last_balance_at": session.last_balance_at,
        "last_balance": session.last_balance,
        "last_balance_error": session.last_balance_error,
        // ── 插件账号契约（A2A v3.5.0-beta.1）─────────────────────
        // 插件自报的展示字段（已过私密键白名单）与网关事实合并后的投影；
        // 非插件账号为 null（前端按 provider 目录决定是否渲染插件字段）。
        "is_plugin_account": session.is_plugin_account(),
        "plugin": if session.is_plugin_account() {
            crate::account_session::plugin::plugin_account_view(session)
        } else {
            Value::Null
        },
        "identity_key": session.identity_key,
        "hidden": session.hidden,
        // 合并语义（status=needs_relogin 或插件自报位），与 model 方法同源
        "needs_relogin": session.needs_relogin(),
        "plugin_needs_relogin": session.needs_relogin,
        "allow_route_skip": session.allow_route_skip,
        "user_agent": session.user_agent,
        "usage_query": session.usage_query,
        // 余额不足处理（A2A lowBalance，缺省已按 provider 物化）
        "low_balance": session.low_balance_view(),
        "rate_limits": session.rate_limits,
        "created_at": session.created_at,
        "updated_at": session.updated_at,
    })
}

/// 从余额快照的 `wallets[]` 里取**最早**的 `expireAt`（unix 秒）。
///
/// 「还能用多久」由最先到期的那份额度决定。字段名兼容 `expireAt` / `expire_at`；
/// 无到期语义（或没查过余额）给 None。字符串数字与毫秒秒都收（各家快照口径
/// 不一，> 10^12 视为毫秒）。
fn earliest_wallet_expiry(balance: &Option<serde_json::Value>) -> Option<i64> {
    let balance = balance.as_ref()?;
    let wallets = balance.get("wallets")?.as_array()?;
    let mut earliest: Option<i64> = None;
    for wallet in wallets {
        let raw = wallet
            .get("expireAt")
            .or_else(|| wallet.get("expire_at"))
            .and_then(serde_json::Value::as_i64)
            .or_else(|| {
                wallet
                    .get("expireAt")
                    .or_else(|| wallet.get("expire_at"))
                    .and_then(|v| v.as_str())
                    .and_then(|s| s.parse::<i64>().ok())
            });
        let Some(at) = raw else { continue };
        // 毫秒口径归一到秒
        let at = if at > 10_000_000_000 { at / 1000 } else { at };
        if at > 0 {
            earliest = Some(earliest.map_or(at, |current| current.min(at)));
        }
    }
    earliest
}

// ── 列表 ────────────────────────────────────────────────────────────

/// `/api/account-sessions` 的查询过滤（全部可选；缺省行为与旧版一致）。
///
/// 对齐 A2A `core/accounts_list.rs::AccountListQuery` 的筛选维度，另加
/// `expiry_from/to` 与 `usage_min/max` 两个数值区间；`limit/offset` 提供服务端
/// 分页（不传 `limit` 时仍返回全量，向后兼容）。
#[derive(Clone, Debug, Default)]
struct SessionListFilter {
    channel_id: String,
    search: String,
    include_hidden: bool,
    /// 多值 OR：`enabled|disabled|limited|relogin|expired`（空 = 不过滤）。
    statuses: Vec<String>,
    /// 到期时间区间（unix 秒，闭区间）。
    expiry_from: Option<i64>,
    expiry_to: Option<i64>,
    /// 已用百分比区间（0–100，闭区间）。
    usage_min: Option<f64>,
    usage_max: Option<f64>,
    /// 服务端分页：`limit` 缺省 = 全量；`offset` 默认 0。
    limit: Option<usize>,
    offset: usize,
}

impl SessionListFilter {
    fn from_params(params: &HashMap<String, String>) -> Self {
        let get = |key: &str| params.get(key).map(|s| s.trim().to_string());
        let statuses = get("status")
            .map(|raw| {
                raw.split(',')
                    .map(|s| s.trim().to_ascii_lowercase())
                    .filter(|s| {
                        matches!(
                            s.as_str(),
                            "enabled" | "disabled" | "limited" | "relogin" | "expired"
                        )
                    })
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        let parse_i64 = |key: &str| get(key).and_then(|s| s.parse::<i64>().ok());
        let parse_f64 = |key: &str| {
            get(key)
                .and_then(|s| s.parse::<f64>().ok())
                .map(|v| v.clamp(0.0, 100.0))
        };
        let limit = get("limit")
            .and_then(|s| s.parse::<usize>().ok())
            .map(|n| n.clamp(1, 200));
        let offset = get("offset")
            .and_then(|s| s.parse::<usize>().ok())
            .unwrap_or(0);
        Self {
            channel_id: params.get("channel_id").cloned().unwrap_or_default(),
            search: get("search").map(|s| s.to_lowercase()).unwrap_or_default(),
            include_hidden: params
                .get("include_hidden")
                .or_else(|| params.get("includeHidden"))
                .is_some_and(|value| matches!(value.as_str(), "1" | "true" | "yes")),
            statuses,
            expiry_from: parse_i64("expiry_from"),
            expiry_to: parse_i64("expiry_to"),
            usage_min: parse_f64("usage_min"),
            usage_max: parse_f64("usage_max"),
            limit,
            offset,
        }
    }

    fn matches(&self, session: &AccountSession, channels: &[Channel], now: i64) -> bool {
        if !self.channel_id.is_empty() && session.channel_id != self.channel_id {
            return false;
        }
        if !self.search.is_empty() {
            let channel_name = channel_name_for(channels, &session.channel_id);
            if !matches_search(session, &self.search)
                && !channel_name.to_lowercase().contains(&self.search)
            {
                return false;
            }
        }
        if !self.statuses.is_empty()
            && !self.statuses.iter().any(|status| match status.as_str() {
                "enabled" => session.is_enabled(),
                "disabled" => !session.is_enabled(),
                "limited" => session_is_limited(session, now),
                "relogin" => session.needs_relogin(),
                "expired" => session.is_expired(now),
                _ => false,
            })
        {
            return false;
        }
        if self.expiry_from.is_some() || self.expiry_to.is_some() {
            // 无权威到期时间（None/0）的账号无法证明落在区间内 → 排除。
            let Some(expiry) = session.expires_at.filter(|at| *at > 0) else {
                return false;
            };
            if self.expiry_from.is_some_and(|from| expiry < from) {
                return false;
            }
            if self.expiry_to.is_some_and(|to| expiry > to) {
                return false;
            }
        }
        if self.usage_min.is_some() || self.usage_max.is_some() {
            let Some(percent) = account_used_percent(session) else {
                return false;
            };
            if self.usage_min.is_some_and(|min| percent < min) {
                return false;
            }
            if self.usage_max.is_some_and(|max| percent > max) {
                return false;
            }
        }
        true
    }
}

/// 限流中：冷却未到期，或条件组/扁平限制器当前命中。
fn session_is_limited(session: &AccountSession, now: i64) -> bool {
    if session.cooldowns.values().any(|until| *until > now) {
        return true;
    }
    let verdict = session.limiter_group_verdict();
    verdict.account_skip || verdict.disable || !verdict.skip_models.is_empty()
}

/// 账号「已用百分比」（0–100）：取余额快照里最紧的钱包。
///
/// 口径：wallet 显式 `usedPercent` 直接用；只有 `remainingPercent` 时取
/// `100 - remaining`；只有 `used`/`total` 时按比例算。多个钱包取最大值
/// （最先耗尽的那份额度）。无任何数字读数 → `None`（过滤时按「无法证明命中」
/// 排除，不用 0 冒充）。
fn account_used_percent(session: &AccountSession) -> Option<f64> {
    let balance = session.last_balance.as_ref()?;
    let wallets = balance.get("wallets")?.as_array()?;
    let mut tightest: Option<f64> = None;
    for wallet in wallets {
        let used = wallet
            .get("usedPercent")
            .or_else(|| wallet.get("used_percent"))
            .and_then(Value::as_f64)
            .or_else(|| {
                wallet
                    .get("remainingPercent")
                    .or_else(|| wallet.get("remaining_percent"))
                    .and_then(Value::as_f64)
                    .map(|remaining| 100.0 - remaining)
            })
            .or_else(|| {
                let used = wallet.get("used").and_then(Value::as_f64)?;
                let total = wallet.get("total").and_then(Value::as_f64)?;
                (total > 0.0).then_some(used / total * 100.0)
            });
        if let Some(used) = used {
            let used = used.clamp(0.0, 100.0);
            tightest = Some(tightest.map_or(used, |current: f64| current.max(used)));
        }
    }
    tightest
}

/// 按过滤条件把会话拆成「可见 / 隐藏」（均保留全量，供快照与分页共用）。
fn partition_sessions(
    sessions: &[AccountSession],
    channels: &[Channel],
    filter: &SessionListFilter,
    now: i64,
) -> (Vec<AccountSession>, Vec<AccountSession>) {
    let mut visible = Vec::new();
    let mut hidden = Vec::new();
    for session in sessions {
        if !filter.matches(session, channels, now) {
            continue;
        }
        if session.hidden {
            hidden.push(session.clone());
        } else {
            visible.push(session.clone());
        }
    }
    (visible, hidden)
}

/// GET /api/account-sessions?channel_id=&search=&status=&expiry_from=&expiry_to=&usage_min=&usage_max=&limit=&offset=
pub async fn handle_list_account_sessions(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(params): Query<HashMap<String, String>>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let filter = SessionListFilter::from_params(&params);
    let channels = state.channel_store.list();
    let mut sessions = state.account_sessions.all();
    sort_sessions_for_list(&mut sessions);
    let now = chrono::Utc::now().timestamp();
    let (visible, hidden) = partition_sessions(&sessions, &channels, &filter, now);
    let mut data: Vec<Value> = Vec::with_capacity(visible.len() + hidden.len());
    for session in &visible {
        data.push(session_json(
            &state.account_sessions,
            &channels,
            session,
            now,
        ));
    }
    if filter.include_hidden {
        for session in &hidden {
            data.push(session_json(
                &state.account_sessions,
                &channels,
                session,
                now,
            ));
        }
    }
    // `total` 是过滤后的全量条数；分页只影响 `data`（快照三件套仍按完整集）。
    let total = data.len();
    let (offset, page_size) = match filter.limit {
        Some(limit) => (filter.offset.min(total), Some(limit)),
        // 不传 limit：保持旧行为（全量、忽略 offset）。
        None => (0, None),
    };
    let data: Vec<Value> = match page_size {
        Some(limit) => data.into_iter().skip(offset).take(limit).collect(),
        None => data,
    };
    Ok(Json(json!({
        "success": true,
        "data": data,
        "total": total,
        "offset": offset,
        "pageSize": page_size,
        // A2A 快照三件套：分组摘要 / 逐家当前账号 / 隐藏账号摘要。
        // 前端不用为这三个视图再发额外请求（账号页一屏内要用）。
        "providers": crate::account_session::plugin::provider_summary(&visible),
        "currentAccountIds": crate::account_session::plugin::current_account_ids(&visible),
        "hiddenAccounts": hidden_accounts_view(&state, &hidden),
    })))
}

/// GET /api/account-sessions/ids —— 只取与列表筛选一致的账号 id（供批量选择）。
///
/// 与 [`handle_list_account_sessions`] 用同一套过滤（含 `include_hidden`），
/// 但不分页（ids-only 选择要全量命中集）。响应 `{success, data:[id...], total}`。
pub async fn handle_account_sessions_ids(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(params): Query<HashMap<String, String>>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let filter = SessionListFilter::from_params(&params);
    let channels = state.channel_store.list();
    let mut sessions = state.account_sessions.all();
    sort_sessions_for_list(&mut sessions);
    let now = chrono::Utc::now().timestamp();
    let (visible, hidden) = partition_sessions(&sessions, &channels, &filter, now);
    let mut ids: Vec<String> = visible.iter().map(|session| session.id.clone()).collect();
    if filter.include_hidden {
        ids.extend(hidden.iter().map(|session| session.id.clone()));
    }
    let total = ids.len();
    Ok(Json(
        json!({ "success": true, "data": ids, "total": total }),
    ))
}

/// 隐藏账号摘要（对齐 A2A `core/account_store/hidden_accounts.rs::summary`）。
///
/// 形状 `{total, byProvider, providers:[{id,label,count,reason,packId}]}`；
/// `reason` 是插件/提供商为什么不可见（`not_installed` / `pack_disabled` /
/// `provider_disabled` / `not_loaded`）—— 前端缺失插件提示条据此说明原因。
///
/// **只返回数量与提供商元数据**，不返回隐藏账号的记录或凭证（上游同口径；
/// 隐藏账号可能属于已停用的插件，其公开投影也不该在账号页外泄）。
pub(crate) fn hidden_accounts_view(state: &AppState, hidden: &[AccountSession]) -> Value {
    let mut counts: std::collections::BTreeMap<String, usize> = std::collections::BTreeMap::new();
    for session in hidden {
        *counts.entry(session.provider.clone()).or_insert(0) += 1;
    }
    let registry = state.plugin_host.registry();
    let providers: Vec<Value> = counts
        .iter()
        .map(|(provider, count)| {
            json!({
                "id": provider,
                "label": crate::model::manage::provider_label(provider),
                "count": count,
                "reason": hidden_provider_reason(state, provider),
                "packId": registry.find_pack_for_provider(provider),
            })
        })
        .collect();
    let by_provider: Map<String, Value> = counts
        .iter()
        .map(|(provider, count)| (provider.clone(), json!(count)))
        .collect();
    json!({
        "total": hidden.len(),
        "byProvider": Value::Object(by_provider),
        "providers": providers,
    })
}

/// 隐藏账号的归属原因（A2A `HiddenReason` 的 AIGX 投影）。
fn hidden_provider_reason(state: &AppState, provider: &str) -> &'static str {
    if let Some(pack) = state
        .plugin_host
        .registry()
        .list()
        .into_iter()
        .find(|pack| pack.providers.iter().any(|item| item.id == provider))
    {
        if !pack.enabled {
            return "pack_disabled";
        }
        if !pack.provider_enabled(provider) {
            return "provider_disabled";
        }
        return "not_loaded";
    }
    if state.provider_gates.is_disabled(provider) {
        return "provider_disabled";
    }
    "not_installed"
}

// ── 排序 / 置顶（SPEC 1.0.49 §9）────────────────────────────────────

/// 列表排序（`GET /api/account-sessions`）：`(channel_id, priority 降序,
/// sort_order 升序)` 稳定排序，前端不再重排。
///
/// priority 降序与选路口径一致（数值越大越优先）；组内 `sort_order` 升序
/// = 实际先试次序（负数置顶，0 = 存量中位）。末尾用 `created_at` + `id`
/// 兜底，保证全序稳定（同键账号不会随 HashMap 迭代次序漂移）。
fn sort_sessions_for_list(sessions: &mut [AccountSession]) {
    sessions.sort_by(|a, b| {
        a.channel_id
            .cmp(&b.channel_id)
            .then(b.priority.cmp(&a.priority))
            .then(a.sort_order.cmp(&b.sort_order))
            .then(a.created_at.cmp(&b.created_at))
            .then(a.id.cmp(&b.id))
    });
}

/// POST /api/account-sessions/:id/promote —— 组内置顶。
///
/// 该账号 `sort_order = 同渠道同 priority 组内最小 - 1`，返回最新排序
///（`{data: {id, sort_order, order: [组内 id 升序]}}`）。同组内重复置顶会
/// 持续前移（每次比当前最小再 -1）。
pub async fn handle_promote_account_session(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let Some(saved) = state.account_sessions.promote(&id) else {
        return Err(error_response(
            "Account session not found",
            StatusCode::NOT_FOUND,
        ));
    };
    // 「最新排序」= 该账号所在 priority 组的完整先试次序（前端直接渲染，
    // 不用再拿一次列表）。
    let mut group: Vec<AccountSession> = state
        .account_sessions
        .for_channel(&saved.channel_id)
        .into_iter()
        .filter(|s| s.priority == saved.priority)
        .collect();
    group.sort_by(|a, b| {
        a.sort_order
            .cmp(&b.sort_order)
            .then(a.created_at.cmp(&b.created_at))
            .then(a.id.cmp(&b.id))
    });
    let order: Vec<&str> = group.iter().map(|s| s.id.as_str()).collect();
    let admin_id = admin_id_from_session(&state, &headers).await;
    record_audit(
        &state,
        &admin_id,
        "promote_account_session",
        &format!("id={id}"),
        None,
        Some(json!({ "sort_order": saved.sort_order })),
    );
    Ok(Json(json!({
        "success": true,
        "data": { "id": saved.id, "sort_order": saved.sort_order, "order": order },
    })))
}

/// PUT /api/account-sessions/order 请求体（SPEC 1.0.49 §9）。
#[derive(Debug, Deserialize)]
pub struct AccountOrderRequest {
    /// 目标队列（从队首到队尾的账号 id）。
    #[serde(default)]
    pub order: Vec<String>,
}

/// PUT /api/account-sessions/order —— 整队重排（按数组顺序写 `sort_order = index + 1`）。
///
/// 未知 / 重复 id 忽略并计入 `skipped`；幂等：同一数组重复提交不产生写盘。
/// 返回 `{data: {updated, skipped}}`。
pub async fn handle_reorder_account_sessions(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<AccountOrderRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let outcome = state.account_sessions.reorder(&body.order);
    let admin_id = admin_id_from_session(&state, &headers).await;
    record_audit(
        &state,
        &admin_id,
        "reorder_account_sessions",
        &format!("entries={}", body.order.len()),
        None,
        Some(json!({
            "updated": outcome.updated,
            "skipped": outcome.skipped,
        })),
    );
    Ok(Json(json!({
        "success": true,
        "data": {
            "updated": outcome.updated,
            "skipped": outcome.skipped,
        },
    })))
}

// ── 新增 ────────────────────────────────────────────────────────────

/// POST /api/account-sessions
pub async fn handle_create_account_session(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<AccountSessionRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let config = verify_admin(&state, &headers).await?;
    // SSRF 防护：账号级 base_url 同样会被网关主动请求（探活/签到/转发）
    if !body.base_url.trim().is_empty() {
        if let Err(rej) = crate::net_guard::validate_outbound_url(
            &body.base_url,
            config.usage.allow_internal_upstream,
        ) {
            return Err(error_response(&rej.message(), StatusCode::BAD_REQUEST));
        }
    }
    // auto_channel 的渠道级地址同样会被转发/探活用到，与 handle_add_channel
    // 同口径过 SSRF 校验（空 = 沿用 provider 默认，放行）
    if let Some(spec) = &body.auto_channel {
        let ch_base = spec.base_url.as_deref().unwrap_or_default().trim();
        if !ch_base.is_empty() {
            if let Err(rej) = crate::net_guard::validate_outbound_url(
                ch_base,
                config.usage.allow_internal_upstream,
            ) {
                return Err(error_response(&rej.message(), StatusCode::BAD_REQUEST));
            }
        }
    }
    // 插件 provider / 账号文件：走插件账号合同（不透明 secret + 隐藏插件渠道）
    let provider_kind = if body.provider.trim().is_empty() {
        registry::DEFAULT_PROVIDER_KIND.to_string()
    } else {
        registry::normalize_kind(&body.provider)
    };
    let has_auth_file = body
        .auth_file_content
        .as_deref()
        .is_some_and(|value| !value.trim().is_empty())
        || body
            .auth_file_b64
            .as_deref()
            .is_some_and(|value| !value.trim().is_empty());
    let plugin_provider = provider_is_plugin_provider(&state, &provider_kind);
    // provider 必须「原生 registry 认识」或「插件声明接管」，否则落成一个
    // 永远跑不通的账号：原生选号池会拒它（见 store::acquire 的 provider 硬裁），
    // 插件链路也不会认领它。历史迁移曾因此导入 8 个 codar/teleagent/
    // doubaowork/qwenwork 脏账号，每次尝试都 1800s 冷却拖垮整条渠道。
    // 自建 `custom-*` 允许（用户自带地址/凭证），但仍需显式 base_url。
    if !plugin_provider && registry::find(&provider_kind).is_none() {
        return Err(error_response(
            &format!(
                "未知 provider「{provider_kind}」：既不在内置注册表也不是已安装插件声明的 provider"
            ),
            StatusCode::BAD_REQUEST,
        ));
    }
    if provider_kind.starts_with("custom-") && body.base_url.trim().is_empty() {
        return Err(error_response(
            "自定义 provider（custom-*）必须提供账号级 base_url",
            StatusCode::BAD_REQUEST,
        ));
    }
    let has_plugin_material = has_auth_file || body.plugin_secret.is_some();
    if !plugin_provider && has_plugin_material {
        return Err(error_response(
            "账号文件 / pluginSecret 仅支持插件 provider（原生 provider 请用粘贴凭证或网页登录）",
            StatusCode::BAD_REQUEST,
        ));
    }
    let plugin_flow = plugin_provider;

    let created = if plugin_flow {
        // 承载渠道：显式 channel_id 优先（须是账号型或该 provider 的插件渠道），
        // 否则幂等复用/创建隐藏插件渠道（每 provider 一个）。
        let channel = if body.channel_id.trim().is_empty() {
            crate::account_session::plugin::plugin_channel_for(&state, &provider_kind)
                .map_err(|e| error_response(&e, StatusCode::INTERNAL_SERVER_ERROR))?
        } else {
            ensure_session_channel(&state, body.channel_id.trim(), &provider_kind)?
        };
        validate_limiters(body.limiters.as_deref().unwrap_or_default())?;
        validate_low_balance(body.low_balance.as_ref())?;
        let (secret, public, identity_hint, file_name) = if has_auth_file {
            let parsed = crate::account_session::auth_file::parse_auth_file(
                &provider_kind,
                &body.name,
                body.auth_file_content.as_deref(),
                body.auth_file_b64.as_deref(),
                body.auth_file_name.as_deref(),
                provider_is_script_provider(&state, &provider_kind),
            )
            .map_err(|e| error_response(&e, StatusCode::BAD_REQUEST))?;
            (parsed.secret, parsed.public, parsed.identity, parsed.name)
        } else if let Some(secret) = &body.plugin_secret {
            (
                secret.clone(),
                body.plugin_public.clone().unwrap_or_else(|| json!({})),
                body.plugin_identity.clone().unwrap_or_default(),
                String::new(),
            )
        } else if let Some(key) = body
            .api_key
            .as_deref()
            .map(str::trim)
            .filter(|k| !k.is_empty())
        {
            // 插件 provider 的「填写凭证」表单：api_key 形态统一放进不透明
            // secret 的 `apiKey` 槽（各家插件自己解释）
            (
                json!({ "apiKey": key }),
                json!({}),
                body.plugin_identity.clone().unwrap_or_default(),
                String::new(),
            )
        } else {
            return Err(error_response(
                "插件 provider 需要登录、账号文件或 api_key 其中之一",
                StatusCode::BAD_REQUEST,
            ));
        };
        if !secret.is_object() {
            return Err(error_response(
                "插件凭证必须是不透明 JSON 对象",
                StatusCode::BAD_REQUEST,
            ));
        }
        let hint = body
            .plugin_identity
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .unwrap_or(&identity_hint)
            .to_string();
        let name = if !body.name.trim().is_empty() {
            body.name.trim().to_string()
        } else if !file_name.trim().is_empty() {
            file_name
        } else {
            let count = state
                .account_sessions
                .plugin_accounts_for_provider(&provider_kind)
                .len();
            format!("{}#{}", provider_kind, count + 1)
        };
        let upserted = state
            .account_sessions
            .plugin_upsert_account_with_source_and_proxy(
                crate::account_session::plugin::PluginUpsertInput {
                    channel_id: &channel.id,
                    provider: &provider_kind,
                    identity: &hint,
                    name: &name,
                    secret: &secret,
                    public: &public,
                    source: "plugin",
                    proxy: body.proxy.as_deref(),
                    hidden: body.hidden.unwrap_or(false),
                },
            )
            .map_err(|e| error_response(&e, StatusCode::BAD_REQUEST))?;
        // 其余管理面字段（base_url / models / limiters / usage_query…）按
        // 既有三态规则应用；插件 secret/public 不在 apply_request 的作用域内。
        let mut session = apply_request(upserted.session, &body)?;
        session.provider = provider_kind.clone();
        if session.name.is_empty() {
            session.name = name;
        }
        state.account_sessions.upsert(session).map_err(|e| {
            error_response(
                &format!("Failed to save account session: {e}"),
                StatusCode::INTERNAL_SERVER_ERROR,
            )
        })?
    } else {
        // auto_channel：channel_id 为空时原子「建/复用渠道 + 建账号」，替代
        // 前端两段式；channel_id 优先，同时给出以 channel_id 为准。
        let channel = if body.channel_id.trim().is_empty() {
            match &body.auto_channel {
                Some(spec) => resolve_or_create_auto_channel(&state, &body.provider, spec)?,
                None => {
                    return Err(error_response(
                        "需要指定 channel_id 或 auto_channel",
                        StatusCode::BAD_REQUEST,
                    ))
                }
            }
        } else {
            ensure_account_channel(&state, body.channel_id.trim())?
        };
        // 限制规则先校验再应用：非法就整单拒绝，不产生「存了一半」的账号
        validate_limiters(body.limiters.as_deref().unwrap_or_default())?;
        validate_low_balance(body.low_balance.as_ref())?;
        let mut session = AccountSession::new(channel.id.clone(), String::new());
        session = apply_request(session, &body)?;
        // 登录态型供应商：凭证形态标记为 session（Cookie/JWT），与 API Key 区分。
        // 显式 credential_kind 入参优先（apply_request 已应用），不覆盖。
        if body.credential_kind.is_none() && registry::session_meta(&session.provider).is_some() {
            session.credential.kind =
                crate::account_session::model::CREDENTIAL_KIND_SESSION.to_string();
        }
        if session.name.is_empty() {
            let count = state.account_sessions.for_channel(&channel.id).len();
            session.name = format!("{}#{}", provider_label(&session.provider), count + 1);
        }
        state.account_sessions.upsert(session).map_err(|e| {
            error_response(
                &format!("Failed to save account session: {e}"),
                StatusCode::INTERNAL_SERVER_ERROR,
            )
        })?
    };
    let admin_id = admin_id_from_session(&state, &headers).await;
    record_audit(
        &state,
        &admin_id,
        "create_account_session",
        &format!("channel={} id={}", created.channel_id, created.id),
        None,
        Some(json!({
            "name": created.name,
            "provider": created.provider,
            "plugin": created.is_plugin_account(),
            // auto_channel 建号时记录渠道来源（新建 or 复用），便于排查碎片渠道
            "auto_channel": body.channel_id.trim().is_empty() && body.auto_channel.is_some(),
        })),
    );
    // 原生账号没填模型白名单时，模型管理里就一行都看不到（账号型渠道的模型
    // 只来自 `session.models`，落回 `channel.effective_models()` 也是空）。
    // 插件账号的目录由插件自己的 `models.list` 提供，不走网关探测。
    if created.models.is_empty() && !created.is_plugin_account() {
        crate::account_session::catalog::spawn_catalog_probe(
            state.account_sessions.clone(),
            created.id.clone(),
        );
    }
    let now = chrono::Utc::now().timestamp();
    let view = session_json(
        &state.account_sessions,
        &state.channel_store.list(),
        &created,
        now,
    );
    Ok(Json(json!({ "success": true, "data": view })))
}

// ── 更新 ────────────────────────────────────────────────────────────

/// PUT /api/account-sessions/:id
pub async fn handle_update_account_session(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<AccountSessionRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let config = verify_admin(&state, &headers).await?;
    // SSRF 防护（与新增同口径）
    if !body.base_url.trim().is_empty() {
        if let Err(rej) = crate::net_guard::validate_outbound_url(
            &body.base_url,
            config.usage.allow_internal_upstream,
        ) {
            return Err(error_response(&rej.message(), StatusCode::BAD_REQUEST));
        }
    }
    let Some(prev) = state.account_sessions.get(&id) else {
        return Err(error_response(
            "Account session not found",
            StatusCode::NOT_FOUND,
        ));
    };
    // 凭证 KV 以 channel_id 为键，不允许变更归属渠道
    let wanted_channel = body.channel_id.trim();
    if !wanted_channel.is_empty() && wanted_channel != prev.channel_id.as_str() {
        return Err(error_response(
            "Channel cannot be changed; delete and re-create the account instead",
            StatusCode::BAD_REQUEST,
        ));
    }
    // 插件账号可能挂在隐藏的插件承载渠道下；原生账号仍只允许账号型渠道
    ensure_session_channel(&state, &prev.channel_id, &prev.provider)?;
    // 限制规则先校验再应用（与新增同口径）
    validate_limiters(body.limiters.as_deref().unwrap_or_default())?;
    validate_low_balance(body.low_balance.as_ref())?;
    let mut session = apply_request(prev.clone(), &body)?;
    // 原生 ↔ 插件归属不可在原账号上切换：凭证 KV 以 channel_id 为键，跨界
    // 迁移必须删旧建新（否则重启后旧渠道键复活成副本）。
    let normalized_provider = registry::normalize_kind(&session.provider);
    if normalized_provider != prev.provider
        && provider_is_plugin_provider(&state, &prev.provider)
            != provider_is_plugin_provider(&state, &normalized_provider)
    {
        return Err(error_response(
            "不能在原生 provider 与插件 provider 之间切换归属，请删除后重建",
            StatusCode::BAD_REQUEST,
        ));
    }
    // 切换供应商时凭证形态跟随：登录态型标 session，其余回到 api_key
    session.credential.kind = if registry::session_meta(&session.provider).is_some() {
        crate::account_session::model::CREDENTIAL_KIND_SESSION.to_string()
    } else {
        crate::account_session::model::CREDENTIAL_KIND_API_KEY.to_string()
    };
    session.id = prev.id.clone();
    session.channel_id = prev.channel_id.clone();
    session.created_at = prev.created_at;
    // 运行态统计不随表单覆盖
    session.success_count = prev.success_count;
    session.error_count = prev.error_count;
    session.total_latency_ms = prev.total_latency_ms;
    session.last_used_at = prev.last_used_at;
    session.cooldowns = prev.cooldowns;
    let saved = state.account_sessions.upsert(session).map_err(|e| {
        error_response(
            &format!("Failed to update account session: {e}"),
            StatusCode::INTERNAL_SERVER_ERROR,
        )
    })?;
    let admin_id = admin_id_from_session(&state, &headers).await;
    record_audit(
        &state,
        &admin_id,
        "update_account_session",
        &format!("id={id}"),
        Some(json!({ "name": prev.name, "status": prev.status })),
        Some(json!({ "name": saved.name, "status": saved.status })),
    );
    let now = chrono::Utc::now().timestamp();
    let view = session_json(
        &state.account_sessions,
        &state.channel_store.list(),
        &saved,
        now,
    );
    Ok(Json(json!({ "success": true, "data": view })))
}

// ── 部分更新（PATCH）────────────────────────────────────────────────

/// PATCH /api/account-sessions/:id —— 运营型部分更新（名称/状态/优先级/权重/并发）。
///
/// 与 PUT（整表单替换）区分：PATCH 只应用显式给出的字段，不会清空 base_url、
/// models、代理、凭证与到期时间，适合控制台开关与 AI 工具的小操作。
pub async fn handle_patch_account_session(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<AccountSessionPatch>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    let Some(prev) = state.account_sessions.get(&id) else {
        return Err(error_response(
            "Account session not found",
            StatusCode::NOT_FOUND,
        ));
    };
    let mut next = prev.clone();
    if let Some(name) = body
        .name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        next.name = name.to_string();
    }
    if let Some(status) = body
        .status
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if status != "enabled" && status != "disabled" {
            return Err(error_response(
                "status must be 'enabled' or 'disabled'",
                StatusCode::BAD_REQUEST,
            ));
        }
        next.status = status.to_string();
    }
    if let Some(priority) = body.priority {
        next.priority = priority;
    }
    if let Some(weight) = body.weight {
        next.weight = weight.max(1);
    }
    if let Some(max_concurrency) = body.max_concurrency {
        next.max_concurrency = max_concurrency;
    }
    // 最大 RPM（三态：缺省保持 / 0 不限 / 正整数设置）；超上限 400。
    if let Some(max_rpm) = body.max_rpm {
        next.max_rpm = validate_max_rpm(max_rpm)?;
    }
    // 限制规则：缺省 = 保持原值；给了就校验后整块替换（空数组 = 清空）
    if let Some(rules) = &body.limiters {
        validate_limiters(rules)?;
        next.limiters = rules.clone();
    }
    // 余额不足处理（A2A lowBalance）：缺省 = 保持原值；给了就校验后归一写入
    if let Some(setting) = &body.low_balance {
        let normalized = setting
            .normalized()
            .map_err(|msg| error_response(&msg, StatusCode::BAD_REQUEST))?;
        next.low_balance = Some(normalized);
    }
    // 限制条件组（Phase1-A2）：缺省 = 保持原值；给了就校验后整块替换
    //（空数组 = 清空回落扁平双读）；校验失败整单拒绝（400）
    if let Some(mut groups) = body.limiter_groups.clone() {
        crate::account_session::limiter::validate_groups(&mut groups)
            .map_err(|e| error_response(&e, StatusCode::BAD_REQUEST))?;
        next.limiter_groups = groups;
    }
    // 代理三态：缺省保持、空串清空、非空设置。赋值前先试解析一次——
    // 引用了不存在/已禁用的池条目要在写入口就拒绝，而不是等下一次转发
    // 才在选号阶段报配置错误（那时用户已经以为改成功了）。
    if let Some(raw) = body.proxy.as_deref() {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            next.proxy = None;
        } else {
            // account_key 传空串：校验只判断「这条引用现在能不能解析」，
            // 不该顺手推进 rotate 的轮询游标（那是请求时 client_for 的事）。
            crate::proxy_pool::resolve_proxy(Some(trimmed), "")
                .map_err(|e| error_response(&e, StatusCode::BAD_REQUEST))?;
            next.proxy = Some(trimmed.to_string());
        }
    }
    // 插件账号元数据（A2A 口径）：缺省 = 保持原值
    if let Some(hidden) = body.hidden {
        next.hidden = hidden;
    }
    if let Some(allow) = body.allow_route_skip {
        next.allow_route_skip = allow;
    }
    if let Some(agent) = body.user_agent.as_deref() {
        next.user_agent = agent.trim().to_string();
    }
    if let Some(usage_query) = &body.usage_query {
        next.usage_query = usage_query.normalized();
    }
    if let Some(rate_limits) = &body.rate_limits {
        next.rate_limits = rate_limits.clone();
    }
    let saved = state.account_sessions.upsert(next).map_err(|e| {
        error_response(
            &format!("Failed to patch account session: {e}"),
            StatusCode::INTERNAL_SERVER_ERROR,
        )
    })?;
    let admin_id = admin_id_from_session(&state, &headers).await;
    record_audit(
        &state,
        &admin_id,
        "patch_account_session",
        &format!("id={id}"),
        Some(json!({ "status": prev.status, "priority": prev.priority })),
        Some(json!({ "status": saved.status, "priority": saved.priority })),
    );
    let now = chrono::Utc::now().timestamp();
    let view = session_json(
        &state.account_sessions,
        &state.channel_store.list(),
        &saved,
        now,
    );
    Ok(Json(json!({ "success": true, "data": view })))
}

// ── 删除 ────────────────────────────────────────────────────────────

/// DELETE /api/account-sessions/:id
pub async fn handle_delete_account_session(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    // 删除保护（与批量 delete 同一口径）：账号被渠道 account_id 显式绑定时拒删
    let referenced = state
        .channel_store
        .list()
        .into_iter()
        .any(|c| c.account_id == id);
    if referenced {
        return Err(error_response(
            "referenced_by_channel",
            StatusCode::CONFLICT,
        ));
    }
    let removed = state.account_sessions.remove(&id).map_err(|e| {
        error_response(
            &format!("Failed to delete account session: {e}"),
            StatusCode::INTERNAL_SERVER_ERROR,
        )
    })?;
    let Some(removed) = removed else {
        return Err(error_response(
            "Account session not found",
            StatusCode::NOT_FOUND,
        ));
    };
    let admin_id = admin_id_from_session(&state, &headers).await;
    record_audit(
        &state,
        &admin_id,
        "delete_account_session",
        &format!("channel={} id={}", removed.channel_id, removed.id),
        Some(json!({ "name": removed.name, "provider": removed.provider })),
        None,
    );
    Ok(Json(json!({ "success": true, "data": null })))
}

// ── 批量操作六类（Phase1-A1，对齐上游 accounts_batch.rs）────────────

/// POST /api/account-sessions/batch 请求体（契约与 fe-lists-fix 13-gap §7.3 对齐）。
#[derive(Debug, Deserialize)]
pub struct BatchAccountsRequest {
    /// 操作：`enable` / `disable` / `set_proxy` / `set_max_concurrency` /
    /// `set_max_rpm` / `query_settings` / `limiter` / `delete`；未知 op 直接
    /// 400（不做部分执行）
    pub op: String,
    /// 目标账号 id 列表（逐条回执，未知 id 记 `not_found` 不中断）
    pub ids: Vec<String>,
    /// op=set_proxy：出口代理（空串 = 清除代理）
    #[serde(default)]
    pub proxy: Option<String>,
    /// op=set_max_concurrency：0 = 不限
    #[serde(default)]
    pub max_concurrency: Option<u32>,
    /// op=set_max_rpm：每分钟最大请求数（0 = 不限，上限 10000）
    #[serde(default, alias = "maxRpm")]
    pub max_rpm: Option<u32>,
    /// op=query_settings：自动余额查询开关（false = 关闭 = interval 置 None）
    #[serde(default)]
    pub usage_query_enabled: Option<bool>,
    /// op=query_settings：查询间隔秒（enabled=true 时缺省沿用现值，再缺省 3600）
    #[serde(default)]
    pub usage_query_interval_secs: Option<u64>,
    /// op=limiter：`append` / `replace` / `enable` / `disable` / `clear`
    #[serde(default)]
    pub limiter_mode: Option<String>,
    /// op=limiter：append/replace 时必带（整组通用额度口径）
    #[serde(default)]
    pub limiters: Option<Vec<crate::account_session::model::AccountLimiterRule>>,
}

/// 批量操作六类。逐账号回执：部分失败不影响成功项，成功也回执（ok:true）。
/// 删除保护：账号被渠道 `account_id` 显式绑定时拒删（`referenced_by_channel`），
/// 与单删语义同一判定，避免批量绕过。
///
/// 性能影响：温路径（管理页批量运维，非数据面热路径）；逐条 upsert 走既有
/// 异步落盘旁路，无新增锁/IO 模式；ids 规模有界（前端分批），每条一次
/// AccountSession 克隆 + 序列化。
pub async fn handle_batch_account_sessions(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<BatchAccountsRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    // 未知 op：整体 400，不做部分执行（契约①）
    let known = matches!(
        body.op.as_str(),
        "enable"
            | "disable"
            | "set_proxy"
            | "set_max_concurrency"
            | "set_max_rpm"
            | "query_settings"
            | "limiter"
            | "delete"
    );
    if !known {
        return Err(error_response(
            &format!("unknown batch op: {}", body.op),
            StatusCode::BAD_REQUEST,
        ));
    }
    // op=set_max_rpm：参数前置校验（缺参/超上限整体 400，不做部分执行）
    if body.op == "set_max_rpm" {
        let value = body.max_rpm.ok_or_else(|| {
            error_response(
                "max_rpm is required for op=set_max_rpm",
                StatusCode::BAD_REQUEST,
            )
        })?;
        validate_max_rpm(value)?;
    }
    // limiter op 的参数前置校验（append/replace 需带规则并通过 validate）
    let limiter_rules = if body.op == "limiter" {
        let mode = body.limiter_mode.as_deref().ok_or_else(|| {
            error_response(
                "limiter_mode is required for op=limiter",
                StatusCode::BAD_REQUEST,
            )
        })?;
        match mode {
            "append" | "replace" => {
                let rules = body.limiters.clone().ok_or_else(|| {
                    error_response(
                        "limiters is required for append/replace",
                        StatusCode::BAD_REQUEST,
                    )
                })?;
                validate_limiters(&rules)?;
                Some(rules)
            }
            "enable" | "disable" | "clear" => None,
            other => {
                return Err(error_response(
                    &format!("unknown limiter_mode: {other}"),
                    StatusCode::BAD_REQUEST,
                ))
            }
        }
    } else {
        None
    };
    if body.ids.is_empty() {
        return Err(error_response(
            "ids must not be empty",
            StatusCode::BAD_REQUEST,
        ));
    }
    // 删除保护参照表：渠道显式绑定的 account_id 集合（一次快照，O(渠道数)）
    let bound_account_ids: std::collections::HashSet<String> = if body.op == "delete" {
        state
            .channel_store
            .list()
            .into_iter()
            .filter(|c| !c.account_id.is_empty())
            .map(|c| c.account_id)
            .collect()
    } else {
        Default::default()
    };

    let mut receipts: Vec<Value> = Vec::with_capacity(body.ids.len());
    let mut ok_count = 0usize;
    for id in &body.ids {
        let Some(prev) = state.account_sessions.get(id) else {
            receipts.push(json!({ "id": id, "ok": false, "error": "not_found" }));
            continue;
        };
        // 批量 delete 的引用保护（契约②）
        if body.op == "delete" && bound_account_ids.contains(id) {
            receipts.push(json!({
                "id": id, "ok": false, "error": "referenced_by_channel",
            }));
            continue;
        }
        let result: Result<(), String> = (|| match body.op.as_str() {
            "enable" | "disable" => {
                let mut next = prev.clone();
                next.status = if body.op == "enable" {
                    "enabled"
                } else {
                    "disabled"
                }
                .to_string();
                state
                    .account_sessions
                    .upsert(next)
                    .map(|_| ())
                    .map_err(|e| e.to_string())
            }
            "set_proxy" => {
                let mut next = prev.clone();
                next.proxy = match body.proxy.as_deref() {
                    Some("") | None => None,
                    Some(p) => Some(p.to_string()),
                };
                state
                    .account_sessions
                    .upsert(next)
                    .map(|_| ())
                    .map_err(|e| e.to_string())
            }
            "set_max_concurrency" => {
                let Some(v) = body.max_concurrency else {
                    return Err("max_concurrency is required".to_string());
                };
                let mut next = prev.clone();
                next.max_concurrency = v;
                state
                    .account_sessions
                    .upsert(next)
                    .map(|_| ())
                    .map_err(|e| e.to_string())
            }
            "set_max_rpm" => {
                let Some(v) = body.max_rpm else {
                    return Err("max_rpm is required".to_string());
                };
                let mut next = prev.clone();
                next.max_rpm = v;
                state
                    .account_sessions
                    .upsert(next)
                    .map(|_| ())
                    .map_err(|e| e.to_string())
            }
            "query_settings" => {
                let Some(enabled) = body.usage_query_enabled else {
                    return Err("usage_query_enabled is required".to_string());
                };
                let mut next = prev.clone();
                next.usage_query_interval_secs = if enabled {
                    Some(
                        body.usage_query_interval_secs
                            .or(next.usage_query_interval_secs)
                            .unwrap_or(3600),
                    )
                } else {
                    None
                };
                state
                    .account_sessions
                    .upsert(next)
                    .map(|_| ())
                    .map_err(|e| e.to_string())
            }
            "limiter" => {
                let mode = body.limiter_mode.as_deref().unwrap_or_default();
                let mut next = prev.clone();
                next.limiters = match mode {
                    "append" => {
                        let mut rules = next.limiters.clone();
                        rules.extend(limiter_rules.clone().unwrap_or_default());
                        rules
                    }
                    "replace" => limiter_rules.clone().unwrap_or_default(),
                    "enable" => {
                        let mut rules = next.limiters.clone();
                        for r in rules.iter_mut() {
                            r.enabled = true;
                        }
                        rules
                    }
                    "disable" => {
                        let mut rules = next.limiters.clone();
                        for r in rules.iter_mut() {
                            r.enabled = false;
                        }
                        rules
                    }
                    "clear" => Vec::new(),
                    _ => return Err("unknown limiter_mode".to_string()),
                };
                state
                    .account_sessions
                    .upsert(next)
                    .map(|_| ())
                    .map_err(|e| e.to_string())
            }
            "delete" => state
                .account_sessions
                .remove(id)
                .map(|_| ())
                .map_err(|e| e.to_string()),
            _ => Err("unreachable".to_string()),
        })();
        match result {
            Ok(()) => {
                ok_count += 1;
                receipts.push(json!({ "id": id, "ok": true }));
            }
            Err(e) => receipts.push(json!({ "id": id, "ok": false, "error": e })),
        }
    }
    let admin_id = admin_id_from_session(&state, &headers).await;
    record_audit(
        &state,
        &admin_id,
        &format!("batch_account_{}", body.op),
        &format!("count={} ok={}", body.ids.len(), ok_count),
        Some(json!({ "ids": body.ids })),
        None,
    );
    Ok(Json(json!({ "success": true, "data": receipts })))
}

// ── 批量导入 ────────────────────────────────────────────────────────

/// POST /api/account-sessions/bulk
pub async fn handle_bulk_import_account_sessions(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<BulkImportRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let config = verify_admin(&state, &headers).await?;
    // RPM 上限先行校验：批量导入是整批写，非法值整批 400（不静默夹取）
    validate_max_rpm(body.max_rpm)?;
    let provider = if body.provider.trim().is_empty() {
        registry::DEFAULT_PROVIDER_KIND.to_string()
    } else {
        registry::normalize_kind(&body.provider)
    };
    // channel_id 允许为空：纯账号文件批量（auth_files）会按 provider 自动
    // 落到隐藏插件渠道；纯凭证行（credentials）仍必须有渠道。
    let channel = if body.channel_id.trim().is_empty() {
        None
    } else {
        Some(ensure_account_channel(&state, body.channel_id.trim())?)
    };
    if channel.is_none() && !body.credentials.trim().is_empty() {
        return Err(error_response(
            "批量粘贴凭证需要指定 channel_id（账号文件批量可省略）",
            StatusCode::BAD_REQUEST,
        ));
    }
    let proxy = body
        .proxy
        .as_ref()
        .map(|p| p.trim().to_string())
        .filter(|p| !p.is_empty());
    let prefix = if body.name_prefix.trim().is_empty() {
        "account".to_string()
    } else {
        body.name_prefix.trim().to_string()
    };
    let base_url = body.base_url.trim().to_string();
    // S5：批量导入此前直接落库 body.base_url，未过 SSRF 校验。
    let base_url_allowed = bulk_base_url_allowed(&base_url, config.usage.allow_internal_upstream);
    if !base_url_allowed {
        tracing::warn!("bulk import base_url rejected by SSRF guard: {base_url}");
    }
    let base_count = channel
        .as_ref()
        .map(|channel| state.account_sessions.for_channel(&channel.id).len())
        .unwrap_or(0);
    let mut created: Vec<Value> = Vec::new();
    let mut skipped = 0usize;
    for line in body.credentials.lines() {
        let Some(channel) = channel.as_ref() else {
            skipped += 1;
            continue;
        };
        let raw = line.trim();
        if raw.is_empty() || raw.starts_with('#') {
            continue;
        }
        if created.len() >= MAX_BULK_IMPORT {
            skipped += 1;
            continue;
        }
        let mut parts = raw.splitn(2, ',');
        let first = parts.next().unwrap_or_default().trim();
        let second = parts.next().map(str::trim);
        let (name, secret) = match second {
            Some(secret) if !secret.is_empty() => (first.to_string(), secret.to_string()),
            _ => (String::new(), first.to_string()),
        };
        if secret.is_empty() {
            skipped += 1;
            continue;
        }
        if !base_url_allowed {
            // 共享地址不合规：跳过该条并计数（不让整批失败）。
            skipped += 1;
            continue;
        }
        let mut session = AccountSession::new(channel.id.clone(), String::new());
        session.provider = provider.clone();
        session.base_url = base_url.clone();
        session.proxy = proxy.clone();
        session.priority = body.priority;
        session.weight = body.weight.max(1);
        session.max_concurrency = body.max_concurrency;
        // 批量导入的 RPM 上限同样校验（超上限整批 400，见处理函数开头）
        session.max_rpm = body.max_rpm;
        session.credential.secret = secret;
        for model in &body.models {
            let trimmed = model.trim();
            if !trimmed.is_empty() {
                session.models.push(trimmed.to_string());
            }
        }
        session.name = if name.is_empty() {
            format!("{prefix}{}", base_count + created.len() + 1)
        } else {
            name
        };
        match state.account_sessions.upsert(session) {
            Ok(saved) => created.push(json!({ "id": saved.id, "name": saved.name })),
            Err(e) => {
                skipped += 1;
                tracing::warn!("bulk import account session failed: {e}");
            }
        }
    }
    // 账号文件批量：逐份走 create 的插件合同路径（authFileContent/B64 解析 +
    // 身份归并 + 隐藏插件渠道）。provider 以文件自报为准，缺省用批量 provider。
    for file in &body.auth_files {
        if created.len() >= MAX_BULK_IMPORT {
            skipped += 1;
            continue;
        }
        let file_provider = if file.provider.trim().is_empty() {
            provider.clone()
        } else {
            registry::normalize_kind(&file.provider)
        };
        let req = AccountSessionRequest {
            channel_id: body.channel_id.trim().to_string(),
            name: file.name.clone(),
            provider: file_provider,
            base_url: String::new(),
            chat_path: None,
            api_key: None,
            proxy: body.proxy.clone(),
            status: "enabled".to_string(),
            priority: Some(body.priority),
            weight: Some(body.weight),
            max_concurrency: Some(body.max_concurrency),
            max_rpm: Some(body.max_rpm),
            models: body.models.clone(),
            extra_headers: None,
            refresh_token: None,
            credential_kind: None,
            expires_at: None,
            usage_query_interval_secs: None,
            limiters: None,
            limiter_groups: None,
            auto_channel: None,
            auth_file_content: file.content.clone(),
            auth_file_b64: file.b64.clone(),
            auth_file_name: file.file_name.clone(),
            plugin_secret: None,
            plugin_public: None,
            plugin_identity: None,
            hidden: None,
            allow_route_skip: None,
            user_agent: None,
            usage_query: None,
            low_balance: None,
            rate_limits: None,
        };
        match handle_create_account_session(State(state.clone()), headers.clone(), Json(req)).await
        {
            Ok(Json(response)) => {
                let data = &response["data"];
                created.push(json!({
                    "id": data.get("id").cloned().unwrap_or(Value::Null),
                    "name": data.get("name").cloned().unwrap_or(Value::Null),
                }));
            }
            Err((_, Json(error))) => {
                skipped += 1;
                tracing::warn!(
                    "bulk import auth file rejected: {}",
                    error
                        .get("error")
                        .and_then(|value| value.as_str())
                        .unwrap_or("unknown")
                );
            }
        }
    }
    let admin_id = admin_id_from_session(&state, &headers).await;
    record_audit(
        &state,
        &admin_id,
        "bulk_import_account_sessions",
        &format!(
            "channel={}",
            channel.as_ref().map(|c| c.id.as_str()).unwrap_or("")
        ),
        None,
        Some(json!({ "created": created.len(), "skipped": skipped })),
    );
    Ok(Json(json!({
        "success": true,
        "data": { "created": created.len(), "skipped": skipped, "items": created },
    })))
}

// ── 探活 ────────────────────────────────────────────────────────────

/// 单号探活结果。
pub struct ProbeOutcome {
    pub ok: bool,
    pub latency_ms: u64,
    pub model: String,
    pub message: String,
}

/// 探活使用的模型：账号白名单 → 渠道 models / 发现快照，最后统一走渠道映射
///（与数据面「上游真名」口径一致：映射对它自己产出的名字是恒等变换，安全）。
fn resolve_probe_model(state: &AppState, session: &AccountSession) -> Option<(String, String)> {
    let channel = state.channel_store.get(&session.channel_id);
    let raw = match session.models.first() {
        Some(model) => model.clone(),
        None => channel.as_ref()?.effective_models().first()?.clone(),
    };
    // 与数据面**同口径**解析上游真名：渠道映射 → 全局映射 → 清单实际写法
    // （数据面见 `api/openai/chat.rs` 对 `resolve_upstream_model` 的调用）。
    // 早先探活只过 `channel.resolve_channel_mapping`，与真实流量不一致 ——
    // 会造成「数据面能通、探活却报错」的误判。
    let upstream =
        crate::api::openai::resolve_upstream_model(&raw, channel.as_ref(), &state.model_mapper);
    // 再叠账号级「可见名 → 上游真名」别名（目录明确声明上游真名时才有；
    // 如 AutoClaw `glm-5.3 → zaicoding_glm-5.3`）。无别名 = 原样透传。
    // 返回 (冷却/统计口径的模型名 = 别名前的上游名, 实际发上游的名字)：
    // 数据面按别名前的名字记成功/冷却，探活保持一致。
    let send = session
        .upstream_alias(&upstream)
        .map(str::to_string)
        .unwrap_or_else(|| upstream.clone());
    Some((upstream, send))
}

/// 走真实推理链路探活（复用账号的出口 Client 与原生 Bridge）。
pub async fn probe_session(state: &AppState, session: &AccountSession) -> ProbeOutcome {
    let Some((model_key, model)) = resolve_probe_model(state, session) else {
        return ProbeOutcome {
            ok: false,
            latency_ms: 0,
            model: String::new(),
            message: "该账号与渠道都未配置模型，请先声明渠道 models".to_string(),
        };
    };
    let bridge = match adapter::build_bridge(session, &state.account_sessions) {
        Ok(bridge) => bridge,
        Err(e) => {
            return ProbeOutcome {
                ok: false,
                latency_ms: 0,
                model,
                message: e.to_string(),
            }
        }
    };
    let request_id = format!("account-probe-{}", uuid::Uuid::new_v4());
    let ctx = BridgeContext::new(request_id, model.clone())
        .with_deadline(Duration::from_secs(PROBE_TIMEOUT_SECS));
    let req = ChatFormat {
        model: model.clone(),
        messages: vec![ChatMessage {
            role: Role::User,
            content: Some("ping".to_string()),
            content_blocks: None,
            name: None,
            tool_call_id: None,
            tool_calls: None,
            reasoning: None,
        }],
        tools: None,
        max_tokens: Some(1),
        temperature: Some(0.0),
        top_p: None,
        stream: false,
        top_k: None,
        stop: None,
        tool_choice: None,
        reasoning_effort: None,
        web_search_options: None,
        extra: None,
    };
    let started = Instant::now();
    // 客户端超时 300s 对探活太久：用短预算收敛（渠道级探活最多试 3 个号）
    let budget = Duration::from_secs(PROBE_TIMEOUT_SECS);
    let outcome = tokio::time::timeout(budget, bridge.chat(&req, &ctx)).await;
    match outcome {
        Ok(Ok(response)) => {
            let latency_ms = started.elapsed().as_millis() as u64;
            // 探活成功 = 人工确认已恢复：清该模型冷却并记一次成功（不改状态）
            // 记在**别名前的上游名**上，与数据面的冷却/统计键一致。
            state
                .account_sessions
                .record_success(&session.id, &model_key, latency_ms);
            ProbeOutcome {
                ok: true,
                latency_ms,
                model,
                message: format!("OK (finish={:?})", response.finish_reason),
            }
        }
        Ok(Err(e)) => ProbeOutcome {
            ok: false,
            latency_ms: started.elapsed().as_millis() as u64,
            model,
            message: e.to_string(),
        },
        Err(_) => ProbeOutcome {
            ok: false,
            latency_ms: started.elapsed().as_millis() as u64,
            model,
            message: format!("timed out after {PROBE_TIMEOUT_SECS}s"),
        },
    }
}

/// POST /api/account-sessions/:id/test
/// 把目录里的「可见名 → 上游真名」别名写进账号的 `model_aliases`。
///
/// `apply_catalog_to_session` 只写模型白名单（可见 id），`CatalogEntry.upstream`
/// 在应用阶段被丢弃；本函数把它补种，供数据面/探活在出站前把 `model` 换成
/// 上游清单实际写法（如 AutoClaw `glm-5.3 → zaicoding_glm-5.3`）。
///
/// 约束（与 #57/#58 一致）：**仅当目录明确声明上游真名且与可见名不同**才落
/// 别名；无 upstream 的维持现状（原样透传）。只在 `apply=true` 且账号启用时
/// 调用，写入失败静默（目录是可重建的展示/路由派生数据，不阻断同步结果）。
fn seed_catalog_model_aliases(
    sessions: &crate::account_session::store::AccountSessionStore,
    session_id: &str,
    entries: &[(String, Option<String>)],
    replace: bool,
) {
    let Some(session) = sessions.get(session_id) else {
        return;
    };
    if session.runtime_status(chrono::Utc::now().timestamp()) != "enabled" {
        return;
    }
    let aliases = merge_catalog_aliases(&session.model_aliases, &session.models, entries, replace);
    if aliases == session.model_aliases {
        return;
    }
    let mut updated = session;
    updated.model_aliases = aliases;
    let _ = sessions.upsert(updated);
}

/// 目录别名合并的纯函数：只给「已在白名单里」的模型落「可见名→上游真名」
/// 别名；无 upstream 或与可见名相同的维持原样。`replace` 重建，否则合并。
fn merge_catalog_aliases(
    current: &std::collections::HashMap<String, String>,
    models: &[String],
    entries: &[(String, Option<String>)],
    replace: bool,
) -> std::collections::HashMap<String, String> {
    let mut aliases = if replace {
        std::collections::HashMap::new()
    } else {
        current.clone()
    };
    for (id, upstream) in entries {
        let id = id.trim();
        if id.is_empty() || !models.iter().any(|m| m == id) {
            continue;
        }
        let Some(upstream) = upstream else {
            continue;
        };
        let upstream = upstream.trim();
        if upstream.is_empty() || upstream == id {
            continue;
        }
        aliases.insert(id.to_string(), upstream.to_string());
    }
    aliases.retain(|visible, _| models.iter().any(|m| m == visible));
    aliases
}

pub async fn handle_test_account_session(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let Some(session) = state.account_sessions.get(&id) else {
        return Err(error_response(
            "Account session not found",
            StatusCode::NOT_FOUND,
        ));
    };
    let outcome = probe_session(&state, &session).await;
    Ok(Json(json!({
        "success": true,
        "data": {
            "success": outcome.ok,
            "latency_ms": outcome.latency_ms,
            "model": outcome.model,
            "message": outcome.message,
        },
    })))
}

/// GET /api/account-sessions/:id/balance —— 账号级余额/额度查询。
///
/// 按 provider 分派（qoder / autoclaw / 小浣熊 / zcode），归一形状见
/// `account_session::balance`。查不到总量时 `available` 为 null（≠ 0）。
pub async fn handle_account_balance(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let Some(session) = state.account_sessions.get(&id) else {
        return Err(error_response(
            "Account session not found",
            StatusCode::NOT_FOUND,
        ));
    };
    if !crate::account_session::balance::supports_balance(&session.provider) {
        return Err(error_response(
            "该供应商暂不支持余额查询",
            StatusCode::BAD_REQUEST,
        ));
    }
    match crate::account_session::balance::query_balance(&state.http_client, &session).await {
        Ok(balance) => Ok(Json(json!({
            "success": true,
            "data": {
                "available": balance.available,
                "unit": balance.unit,
                "wallets": balance.wallets,
                "subscription": balance.subscription,
            },
        }))),
        Err(message) => Ok(Json(json!({
            "success": false,
            "error": message,
        }))),
    }
}

/// POST /api/account-sessions/:id/refresh 的请求体。
#[derive(Debug, serde::Deserialize)]
pub struct RefreshBody {
    /// true = 无条件刷新；false（默认）= 仅临期才刷，否则 skip。
    #[serde(default)]
    pub force: bool,
}

/// POST /api/account-sessions/:id/refresh —— 手动刷新账号 token。
///
/// 进程内直调 `account_session::refresh::refresh_one`
///（qoder/autoclaw/trae/codearts/officeace），
/// 失败不改写凭据；`force=false` 时未临期直接返回 skip。
pub async fn handle_account_refresh(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<RefreshBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let Some(session) = state.account_sessions.get(&id) else {
        return Err(error_response(
            "Account session not found",
            StatusCode::NOT_FOUND,
        ));
    };
    if !crate::account_session::refresh::supports_refresh(&session.provider) {
        return Err(error_response(
            "该供应商暂不支持 token 刷新",
            StatusCode::BAD_REQUEST,
        ));
    }
    if !body.force {
        let now = chrono::Utc::now().timestamp();
        if !crate::account_session::refresh::needs_refresh(&session, now) {
            return Ok(Json(json!({
                "success": true,
                "data": { "outcome": "skip", "message": "token 未临期（force=true 可强制刷新）" },
            })));
        }
    }
    // 走维护记录器：刷新效果与自动维护同源，记录也应同源（source=manual，
    // 一条明细）。记录写入失败不影响刷新结果，响应体与错误语义保持不变。
    match crate::maintenance::refresh_single_recorded(&state, &session).await {
        crate::account_session::refresh::RefreshOutcome::Refreshed(message) => Ok(Json(json!({
            "success": true,
            "data": { "outcome": "refreshed", "message": message },
        }))),
        crate::account_session::refresh::RefreshOutcome::Stale => Ok(Json(json!({
            "success": true,
            "data": { "outcome": "stale", "message": "凭据已被其他路径更新，未覆盖" },
        }))),
        crate::account_session::refresh::RefreshOutcome::Invalid(message) => Ok(Json(json!({
            "success": false,
            "error": format!("refresh token 失效：{message}"),
        }))),
        crate::account_session::refresh::RefreshOutcome::Failed(message) => Ok(Json(json!({
            "success": false,
            "error": message,
        }))),
    }
}

/// 账号型渠道的渠道级探活（供 `handle_test_channel` 复用）。
pub async fn probe_channel(state: &AppState, channel: &Channel) -> ChannelTestResult {
    let started = Instant::now();
    let sessions: Vec<AccountSession> = state
        .account_sessions
        .for_channel(&channel.id)
        .into_iter()
        .filter(|s| s.is_enabled())
        .take(CHANNEL_PROBE_ACCOUNTS)
        .collect();
    let mut message = "该渠道下没有启用的账号".to_string();
    for session in &sessions {
        let outcome = probe_session(state, session).await;
        if outcome.ok {
            return ChannelTestResult {
                success: true,
                message: format!("账号 {} 可用: {}", session.name, outcome.message),
                latency_ms: started.elapsed().as_millis() as u64,
            };
        }
        message = format!("账号 {} 不可用: {}", session.name, outcome.message);
    }
    ChannelTestResult {
        success: false,
        message,
        latency_ms: started.elapsed().as_millis() as u64,
    }
}

// ── 清冷却 ──────────────────────────────────────────────────────────

/// POST /api/account-sessions/:id/reset-cooldown
///
/// 可选 body `{model: "..."}` 只清该模型的冷却（`"*"` = 整号冷却），
/// 不带 model 或 body = 全部清除（旧调用方行为不变）。
pub async fn handle_reset_account_session_cooldowns(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    body: Option<Json<Value>>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    let model = body
        .as_ref()
        .and_then(|Json(v)| v.get("model"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let Some(cleared) = state.account_sessions.clear_cooldown(&id, model.as_deref()) else {
        return Err(error_response(
            "Account session not found",
            StatusCode::NOT_FOUND,
        ));
    };
    let admin_id = admin_id_from_session(&state, &headers).await;
    record_audit(
        &state,
        &admin_id,
        "reset_account_session_cooldown",
        &format!(
            "id={id} model={} cleared={cleared}",
            model.as_deref().unwrap_or("*all*")
        ),
        None,
        None,
    );
    Ok(Json(
        json!({ "success": true, "data": { "cleared": cleared } }),
    ))
}

// ── provider 目录 / 统计 ────────────────────────────────────────────

/// GET /api/account-sessions/connections —— 各账号实时并发占用快照。
///
/// 前端连接数列 2 秒轮询这里（对齐 Agent2API `getAccountConnections`）：
/// 汇总内存池里的运行态计数 `in_flight`（不落盘，天然是实时值），
/// 形状 `{data: {counts: {<sessionId>: n}}}`；不在表里的账号等价于 0 并发，
/// 前端按 Record 读取。
pub async fn handle_account_session_connections(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let mut counts = Map::new();
    for session in state.account_sessions.all() {
        counts.insert(session.id, json!(session.in_flight));
    }
    Ok(Json(
        json!({ "success": true, "data": { "counts": counts } }),
    ))
}

/// GET /api/account-sessions/providers —— provider 目录（原生 + 插件）。
///
/// 原生条目来自 `account_session::registry`（既有字段一个不少，追加
/// `source/login`）；插件条目来自两条来源：
/// - 原生插件包注册表（`plugin_host::registry()`，已安装的包声明）；
/// - 脚本插件包（`plugin_host::script::operations::list`，已安装的包声明）。
///
/// 合并**插件优先**（与 `is_plugin_owned` 同口径，2026-11 修订）：插件声明了
/// 原生家 → 只出一行 `source = "plugin"` + `native_fallback = true`（原生展示
/// 元数据补进空位）；插件独占家 `native_supported = false`。判据只在
/// `account_session::plugin::merge_provider_rows` 一处。
///
/// 插件 entry 的 `source = "plugin"`、`category = "plugin"`、`login.methods`
/// 含 `"plugin"`；新建账号时账号页据此走宿主登录/账号文件导入与隐藏插件渠道。
pub async fn handle_list_account_providers(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let mut native_rows: Vec<Value> = Vec::new();
    for spec in registry::all() {
        let session = registry::session_meta(spec.kind);
        let login_supported = session.is_some();
        native_rows.push(json!({
            "kind": spec.kind,
            "label": spec.label,
            "protocol": spec.protocol.as_str(),
            "default_base_url": spec.default_base_url,
            // 分类（web = 网页端产品 / agent = 编码工具形态的登录态家 /
            // api = API Key 直连）：前端「添加账号」弹窗据此分三段展示，
            // 对齐上游 Agent2API provider_category。转发链路不读它。
            "category": registry::category(spec.kind),
            // 登录态型供应商：鉴权方式与凭证粘贴提示（前端据此改变输入提示）
            "auth": session.map(|m| m.auth.as_str()),
            "credential_hint": session.map(|m| m.credential_hint),
            // 登录态型供应商的默认对话路径与私有协议标记
            "chat_path": session.map(|m| m.chat_path).filter(|p| !p.is_empty()),
            "openai_compatible": session.map(|m| m.openai_compatible),
            // 上游非 OpenAI 协议、但 AIGX 已内置专用适配（可直接转发）
            "native_supported": session
                .map(|m| !m.openai_compatible && crate::bridge::session::supports(spec.kind)),
            // 无默认地址 = 必须由账号自己填写上游地址
            "requires_base_url": spec.default_base_url.is_empty(),
            // ── A2A provider 目录口径（新增字段）──────────────────
            "source": "native",
            // 图标：前端按 kind 映射 `/providers/<file>`（providerIcons.ts），
            // 后端不复制这份映射；插件可在将来提供自有 icon URL。
            "icon": Value::Null,
            // 登录方式标记：网页登录（登录态家）+ 粘贴凭证（全部原生家）
            "login": {
                "supported": login_supported,
                "methods": if login_supported {
                    json!(["web", "paste"])
                } else {
                    json!(["paste"])
                },
            },
        }));
    }

    // 已安装的 provider 去重集合（插件行内部去重；与原生家的去重交给
    // `merge_provider_rows`——原生优先的判据只有那一处）
    let mut known: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut plugin_rows: Vec<Value> = Vec::new();
    let mut push_plugin = |kind: &str,
                           label: &str,
                           category: &str,
                           protocol: Option<&str>,
                           models: &[String],
                           pack_id: &str,
                           pack_label: &str,
                           installed_from: &str| {
        // 归属判据只在 `merge_provider_rows`（插件优先）一处；此处仅做
        // 插件行内部去重，不再判 `is_native_provider`（2026-11 修订：
        // 原生实现已降为兜底，展示层不得再按「原生优先」筛掉插件行）。
        if kind.trim().is_empty() || known.contains(kind) {
            return;
        }
        known.insert(kind.to_string());
        plugin_rows.push(json!({
            "kind": kind,
            "label": if label.trim().is_empty() { kind } else { label },
            "protocol": protocol.unwrap_or(""),
            "default_base_url": "",
            "category": category,
            "auth": Value::Null,
            "credential_hint": "由插件接管：登录或导入账号文件",
            "chat_path": Value::Null,
            "openai_compatible": Value::Null,
            "native_supported": true,
            "requires_base_url": false,
            "source": "plugin",
            "icon": Value::Null,
            "login": { "supported": true, "methods": ["plugin"] },
            "models": models,
            "pack_id": pack_id,
            "pack_label": pack_label,
            "installed_from": installed_from,
        }));
    };

    // ① 原生插件包（已安装；启用与否都展示——「装了但停用」需要能看见）
    for pack in state.plugin_host.registry().list() {
        for provider in &pack.providers {
            push_plugin(
                &provider.id,
                &provider.label,
                "plugin",
                None,
                &[],
                &pack.id,
                &pack.name,
                "native-pack",
            );
        }
    }
    // ② 脚本插件包（Bun 宿主的 npm 风格包）
    for package in crate::plugin_host::script::operations::list(&state.script_host) {
        for provider in &package.providers {
            push_plugin(
                &provider.id,
                &provider.label,
                "plugin",
                provider.upstream.as_deref(),
                &provider.models,
                &package.id,
                &package.label,
                "script",
            );
        }
    }
    // 合并（原生优先 + 跨包去重；判据在 account_session::plugin）
    let data = crate::account_session::plugin::merge_provider_rows(native_rows, plugin_rows);
    Ok(Json(json!({ "success": true, "data": data })))
}

/// 账号路由（轮换策略）请求体：缺省字段保持原值。
#[derive(Debug, Deserialize)]
pub struct RotationPolicyRequest {
    pub base_cooldown_secs: Option<u64>,
    pub max_cooldown_secs: Option<u64>,
    pub auth_cooldown_secs: Option<u64>,
    pub max_attempts: Option<usize>,
}

/// GET /api/account-sessions/rotation —— 当前账号路由参数。
pub async fn handle_get_rotation_policy(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let policy = state.account_sessions.policy();
    Ok(Json(json!({
        "success": true,
        "data": {
            "base_cooldown_secs": policy.base_cooldown_secs,
            "max_cooldown_secs": policy.max_cooldown_secs,
            "auth_cooldown_secs": policy.auth_cooldown_secs,
            "max_attempts": policy.max_attempts,
        }
    })))
}

/// PUT /api/account-sessions/rotation —— 保存账号路由参数（归一化后立即生效）。
pub async fn handle_set_rotation_policy(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<RotationPolicyRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let current = state.account_sessions.policy();
    let next = RotationPolicy {
        base_cooldown_secs: body
            .base_cooldown_secs
            .unwrap_or(current.base_cooldown_secs),
        max_cooldown_secs: body.max_cooldown_secs.unwrap_or(current.max_cooldown_secs),
        auth_cooldown_secs: body
            .auth_cooldown_secs
            .unwrap_or(current.auth_cooldown_secs),
        max_attempts: body.max_attempts.unwrap_or(current.max_attempts),
    };
    match state.account_sessions.set_policy(next) {
        Ok(saved) => {
            let admin_id = admin_id_from_session(&state, &headers).await;
            record_audit(
                &state,
                &admin_id,
                "update_account_rotation",
                "account-session",
                Some(json!({
                    "base_cooldown_secs": current.base_cooldown_secs,
                    "max_cooldown_secs": current.max_cooldown_secs,
                    "auth_cooldown_secs": current.auth_cooldown_secs,
                    "max_attempts": current.max_attempts,
                })),
                Some(json!({
                    "base_cooldown_secs": saved.base_cooldown_secs,
                    "max_cooldown_secs": saved.max_cooldown_secs,
                    "auth_cooldown_secs": saved.auth_cooldown_secs,
                    "max_attempts": saved.max_attempts,
                })),
            );
            Ok(Json(json!({
                "success": true,
                "data": {
                    "base_cooldown_secs": saved.base_cooldown_secs,
                    "max_cooldown_secs": saved.max_cooldown_secs,
                    "auth_cooldown_secs": saved.auth_cooldown_secs,
                    "max_attempts": saved.max_attempts,
                }
            })))
        }
        Err(e) => Err(error_response(
            &format!("Failed to save rotation policy: {e}"),
            StatusCode::INTERNAL_SERVER_ERROR,
        )),
    }
}

#[derive(Default)]
struct SessionStats {
    total: u64,
    enabled: u64,
    cooling: u64,
    in_flight: u64,
    success: u64,
    error: u64,
}

/// GET /api/account-sessions/stats —— 按渠道聚合（总数/启用/冷却/并发/成败）。
pub async fn handle_account_session_stats(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let now = chrono::Utc::now().timestamp();
    let mut per_channel: HashMap<String, SessionStats> = HashMap::new();
    let sessions = state.account_sessions.all();
    for session in &sessions {
        let entry = per_channel.entry(session.channel_id.clone()).or_default();
        entry.total += 1;
        if session.runtime_status(now) == "enabled" {
            entry.enabled += 1;
        }
        if session.cooldowns.values().any(|until| *until > now) {
            entry.cooling += 1;
        }
        entry.in_flight += session.in_flight as u64;
        entry.success += session.success_count;
        entry.error += session.error_count;
    }
    let channels = state.channel_store.list();
    let mut data: Vec<Value> = Vec::new();
    for (channel_id, stats) in &per_channel {
        let mut channel_name = String::new();
        for channel in &channels {
            if channel.id == *channel_id {
                channel_name = channel.name.clone();
                break;
            }
        }
        data.push(json!({
            "channel_id": channel_id,
            "channel_name": channel_name,
            "total": stats.total,
            "enabled": stats.enabled,
            "cooling": stats.cooling,
            "in_flight": stats.in_flight,
            "success": stats.success,
            "error": stats.error,
        }));
    }
    Ok(Json(json!({
        "success": true,
        "data": { "channels": data, "total": sessions.len() },
    })))
}

// ── 模型目录发现 ────────────────────────────────────────────────────

/// POST /api/account-sessions/catalog/sync 请求体。
#[derive(Debug, Deserialize)]
pub struct CatalogSyncRequest {
    /// 指定账号 id（省略 = 按 provider 同步该家全部账号）。
    #[serde(default)]
    pub account_id: Option<String>,
    /// 按供应商同步时的供应商 kind。
    #[serde(default)]
    pub provider: Option<String>,
    /// 跳过缓存强制回源。
    #[serde(default)]
    pub force: bool,
    /// 是否把结果写回账号的模型白名单。
    #[serde(default)]
    pub apply: bool,
    /// 写回时是否覆盖（false = 只追加目录新增的模型）。
    #[serde(default)]
    pub replace: bool,
    /// 是否在拉取成功后自动清理失效映射（target 不在存活集的全局映射）。
    ///
    /// 安全边界（硬要求）：只有**至少一个账号本轮成功回源到非空目录**
    /// （`source == "remote"`）时才执行清理；缓存命中 / 静态兜底 / 拉取失败
    /// 一律不动，防止一次网络抖动把用户映射删光。缺省 = true（对齐用户
    /// 诉求「拉取模型后把遗留的失效映射清掉」）；前端可显式传 false 关闭。
    #[serde(default = "default_true")]
    pub cleanup: bool,
}
// `default_true` 定义在文件前部（AutoChannelSpec 附近），此处复用

/// 插件账号目录刷新的宿主选择（纯判定，便于单测）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PluginCatalogTarget {
    /// wasm 宿主接管且声明 `catalog.accounts.v1`（`models.refresh`）。
    Wasm,
    /// 脚本宿主接管（`models.refresh`，与 wasm 同名契约）。
    Script,
    /// 归属注册表明确由插件接管，但宿主不在跑 / 未声明目录能力。
    Unavailable,
    /// 非插件账号（或未归属插件）→ 网关自带目录探测。
    Gateway,
}

/// 按「账号是不是插件账号 + 哪种宿主接管」决定目录刷新路径。
///
/// wasm 优先（`catalog.accounts.v1` 是显式能力声明）；脚本宿主按路由表；
/// 两者都不在跑但注册表仍归插件所有 → [`PluginCatalogTarget::Unavailable`]
/// （稳定错误：网页探测对插件账号没有可用凭证，不能拿它冒充插件目录）。
fn plugin_catalog_target(
    plugin_account: bool,
    wasm_catalog_capable: bool,
    script_routed: bool,
    plugin_owned: bool,
) -> PluginCatalogTarget {
    if !plugin_account {
        return PluginCatalogTarget::Gateway;
    }
    if wasm_catalog_capable {
        return PluginCatalogTarget::Wasm;
    }
    if script_routed {
        return PluginCatalogTarget::Script;
    }
    if plugin_owned {
        return PluginCatalogTarget::Unavailable;
    }
    PluginCatalogTarget::Gateway
}

/// 插件 `models_changed` 通知 → 刷新该 provider 的全部插件账号模型目录。
///
/// 对齐上游 `model_sync::notify`：插件探测完目录后发通知，网关在去抖窗口内
/// 合并，再按 provider 全量刷新并落盘。返回刷新的模型条数合计（0 = 无插件
/// 账号或全部失败，调用方只记日志，不影响通知应答）。
pub(crate) async fn sync_plugin_provider_catalog(
    state: &AppState,
    provider: &str,
) -> Result<usize, String> {
    let sessions = state.account_sessions.clone();
    let targets: Vec<crate::account_session::model::AccountSession> = sessions
        .all()
        .into_iter()
        .filter(|session| session.provider == provider && session.is_plugin_account())
        .collect();
    if targets.is_empty() {
        return Ok(0);
    }
    let access: std::sync::Arc<dyn crate::plugin_host::wasm::access::WasmAccountAccess> =
        crate::plugin_host::wasm::AccountSessionAccess::new(
            "models-changed",
            std::sync::Arc::new(sessions.clone()),
            sessions.store().clone(),
        );
    let mut total = 0usize;
    for session in targets {
        let wasm =
            crate::plugin_host::wasm::has_capability(&session.provider, "catalog.accounts.v1");
        match refresh_plugin_account_catalog(state, &session, true, wasm, &access).await {
            Ok(saved) => {
                crate::account_session::catalog::record_catalog_error(
                    &sessions,
                    &session.provider,
                    &session.id,
                    None,
                );
                total += saved.models.len();
            }
            Err(error) => {
                crate::account_session::catalog::record_catalog_error(
                    &sessions,
                    &session.provider,
                    &session.id,
                    Some(error.as_str()),
                );
                tracing::warn!(
                    provider = %session.provider,
                    account = %session.id,
                    "[models_changed] 插件账号目录刷新失败: {error}"
                );
            }
        }
    }
    Ok(total)
}

/// 调插件宿主刷新一个账号的目录并落盘（返回真实写入的模型快照）。
///
/// wasm：`host.call("models.refresh", {provider, account, force})`；
/// 脚本：`script_host.call_provider` 同一方法名。应答形状与校验见
/// `wasm::catalog::save_refresh`（`refreshed=true` + `count` 与 `models`
/// 一致 + `meta.remote=true`，否则拒写）。
async fn refresh_plugin_account_catalog(
    state: &AppState,
    session: &crate::account_session::model::AccountSession,
    force: bool,
    wasm: bool,
    access: &std::sync::Arc<dyn crate::plugin_host::wasm::access::WasmAccountAccess>,
) -> Result<crate::plugin_host::wasm::catalog::SavedCatalog, String> {
    const TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);
    let provider = session.provider.clone();
    let params = json!({
        "provider": provider,
        "account": session.id,
        "force": force,
    });
    let reply = if wasm {
        let host = crate::plugin_host::wasm::host_for_provider(&provider)
            .ok_or_else(|| format!("提供商插件未运行，无法刷新 {provider} 的模型目录"))?;
        tokio::time::timeout(TIMEOUT, host.call("models.refresh", params, TIMEOUT))
            .await
            .map_err(|_| format!("刷新 {provider} 的模型目录超时"))?
            .map_err(|error| error.message)?
    } else {
        state
            .script_host
            .call_provider(&provider, "models.refresh", params, TIMEOUT)
            .await?
    };
    crate::plugin_host::wasm::catalog::save_refresh(access, &provider, &session.id, &reply)
        .await
        .map_err(|error| error.message)
}

/// POST /api/account-sessions/catalog/sync —— 同步上游模型目录。
///
/// 单个账号失败不影响其他账号：逐账号返回结果，前端展示成表格。
pub async fn handle_sync_account_catalog(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<CatalogSyncRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;

    let sessions = state.account_sessions.clone();
    let mut results: Vec<Value> = Vec::new();
    let mut errors: Vec<Value> = Vec::new();
    // 清理判定用：本轮成功回源（source=remote）且目录非空的账号数。
    // ≥1 才允许触发失效映射清理 —— 拉取失败/缓存/兜底一律不清理。
    let mut remote_ok_accounts: usize = 0;
    // 本轮拉回的目录条目全集（id ∪ upstream 真名），清理时并入存活集
    let mut fresh_catalog: std::collections::HashSet<String> = std::collections::HashSet::new();

    // 目标账号集合：指定账号 id，或按 provider 展开
    let targets: Vec<crate::account_session::model::AccountSession> = match &body.account_id {
        Some(id) if !id.is_empty() => match sessions.get(id) {
            Some(s) => vec![s],
            None => {
                return Err(error_response(
                    &format!("账号 {id} 不存在"),
                    StatusCode::NOT_FOUND,
                ))
            }
        },
        _ => {
            let provider = body.provider.clone().unwrap_or_default();
            if provider.is_empty() {
                return Err(error_response(
                    "需要指定 account_id 或 provider",
                    StatusCode::BAD_REQUEST,
                ));
            }
            if !crate::account_session::catalog::supports(&provider) {
                return Err(error_response(
                    &format!("供应商 {provider} 暂不支持模型目录发现"),
                    StatusCode::BAD_REQUEST,
                ));
            }
            sessions
                .all()
                .into_iter()
                .filter(|s| s.provider == provider)
                .collect()
        }
    };

    if targets.is_empty() {
        return Err(error_response("没有匹配的账号", StatusCode::NOT_FOUND));
    }

    // 插件账号的目录由插件宿主自己刷新（wasm `catalog.accounts.v1` 走
    // `models.refresh`；脚本宿主同方法名），落盘与并集回推走
    // `wasm::catalog::save`。访问面在此显式构造 —— 不再依赖「本进程曾有
    // wasm 宿主启动过」的进程级单例，脚本宿主部署也能落目录。
    let catalog_access: std::sync::Arc<dyn crate::plugin_host::wasm::access::WasmAccountAccess> =
        crate::plugin_host::wasm::AccountSessionAccess::new(
            "account-catalog-sync",
            std::sync::Arc::new(sessions.clone()),
            sessions.store().clone(),
        );

    for session in targets {
        let name = if session.name.is_empty() {
            session.id.clone()
        } else {
            session.name.clone()
        };
        // 插件归属判定（纯函数，见 `plugin_catalog_target` 的说明）。
        let target_kind = plugin_catalog_target(
            session.is_plugin_account(),
            crate::plugin_host::wasm::has_capability(&session.provider, "catalog.accounts.v1"),
            state
                .script_host
                .route_for_provider(&session.provider)
                .is_some(),
            state
                .plugin_host
                .registry()
                .is_plugin_owned(&session.provider),
        );
        if matches!(
            target_kind,
            PluginCatalogTarget::Wasm | PluginCatalogTarget::Script
        ) {
            match refresh_plugin_account_catalog(
                &state,
                &session,
                body.force,
                target_kind == PluginCatalogTarget::Wasm,
                &catalog_access,
            )
            .await
            {
                Ok(saved) => {
                    let ids: Vec<String> = saved
                        .models
                        .iter()
                        .filter_map(|model| model["id"].as_str())
                        .filter(|id| !id.trim().is_empty())
                        .map(str::to_string)
                        .collect();
                    let mut applied = false;
                    let mut apply_error: Option<String> = None;
                    if body.apply {
                        match crate::account_session::catalog::apply_catalog_to_session(
                            &sessions,
                            &session.id,
                            &ids,
                            body.replace,
                        ) {
                            Ok(()) => applied = true,
                            Err(e) => apply_error = Some(e),
                        }
                        // 补种「可见名 → 上游真名」别名（目录明确声明 upstream 时）。
                        let entries: Vec<(String, Option<String>)> = saved
                            .models
                            .iter()
                            .filter_map(|model| {
                                let id = model["id"].as_str()?.trim().to_string();
                                if id.is_empty() {
                                    return None;
                                }
                                Some((id, model["upstream"].as_str().map(str::to_string)))
                            })
                            .collect();
                        seed_catalog_model_aliases(&sessions, &session.id, &entries, body.replace);
                    }
                    // 成功落盘 = 插件确认过的远程目录（`save_refresh` 已验
                    // `meta.remote = true`）；空目录不清映射（与既有闸门同口径）。
                    crate::account_session::catalog::record_catalog_error(
                        &sessions,
                        &session.provider,
                        &session.id,
                        None,
                    );
                    if !saved.models.is_empty() {
                        remote_ok_accounts += 1;
                        for model in &saved.models {
                            if let Some(id) = model["id"].as_str() {
                                fresh_catalog.insert(id.to_string());
                            }
                            if let Some(upstream) = model["upstream"].as_str() {
                                fresh_catalog.insert(upstream.to_string());
                            }
                        }
                    }
                    let fetched_at = if saved.refreshed_at > 0 {
                        saved.refreshed_at / 1000
                    } else {
                        chrono::Utc::now().timestamp()
                    };
                    results.push(json!({
                        "account_id": session.id,
                        "name": name,
                        "provider": session.provider,
                        "source": "remote",
                        "fetched_at": fetched_at,
                        "count": saved.models.len(),
                        "models": saved.models,
                        "applied": applied,
                        "apply_error": apply_error,
                    }));
                }
                Err(error) => {
                    // 宿主不在跑 / 应答不合格：稳定错误，不拿旧目录冒充。
                    crate::account_session::catalog::record_catalog_error(
                        &sessions,
                        &session.provider,
                        &session.id,
                        Some(&error),
                    );
                    errors.push(json!({
                        "account_id": session.id,
                        "name": name,
                        "provider": session.provider,
                        "error": error,
                    }));
                }
            }
            continue;
        }
        if target_kind == PluginCatalogTarget::Unavailable {
            // 归属注册表明确由插件接管，但宿主不在跑且未声明目录能力：
            // 网关探测对插件账号无凭证可用，直接给稳定错误。
            let error = format!(
                "提供商插件未运行或不支持模型目录刷新，无法同步 {} 的模型目录",
                session.provider
            );
            crate::account_session::catalog::record_catalog_error(
                &sessions,
                &session.provider,
                &session.id,
                Some(&error),
            );
            errors.push(json!({
                "account_id": session.id,
                "name": name,
                "provider": session.provider,
                "error": error,
            }));
            continue;
        }
        match crate::account_session::catalog::sync_account_catalog(&sessions, &session, body.force)
            .await
        {
            Ok(snapshot) => {
                let mut applied = false;
                let mut apply_error: Option<String> = None;
                if body.apply {
                    let ids: Vec<String> = snapshot.models.iter().map(|m| m.id.clone()).collect();
                    match crate::account_session::catalog::apply_catalog_to_session(
                        &sessions,
                        &session.id,
                        &ids,
                        body.replace,
                    ) {
                        Ok(()) => applied = true,
                        Err(e) => apply_error = Some(e),
                    }
                    // 补种「可见名 → 上游真名」别名（目录明确声明 upstream 时）。
                    let entries: Vec<(String, Option<String>)> = snapshot
                        .models
                        .iter()
                        .map(|m| (m.id.clone(), m.upstream.clone()))
                        .collect();
                    seed_catalog_model_aliases(&sessions, &session.id, &entries, body.replace);
                }
                // 只有「成功回源且目录非空」才计入清理触发条件并收集条目：
                // cache/fallback 意味着本轮没有真实的新鲜数据，不清
                if snapshot.source == "remote" && !snapshot.models.is_empty() {
                    remote_ok_accounts += 1;
                    for entry in &snapshot.models {
                        fresh_catalog.insert(entry.id.clone());
                        if let Some(up) = &entry.upstream {
                            fresh_catalog.insert(up.clone());
                        }
                    }
                }
                results.push(json!({
                    "account_id": session.id,
                    "name": name,
                    "provider": session.provider,
                    "source": snapshot.source,
                    "fetched_at": snapshot.fetched_at,
                    "count": snapshot.models.len(),
                    "models": snapshot.models,
                    "applied": applied,
                    "apply_error": apply_error,
                }));
            }
            Err(e) => {
                errors.push(json!({
                    "account_id": session.id,
                    "name": name,
                    "provider": session.provider,
                    "error": e,
                }));
            }
        }
    }

    // ── 失效映射自动清理 ─────────────────────────────────────────────
    //
    // 用户诉求：「新获取的模型里没有老模型了，之前遗留的映射要清掉」。
    // 三重安全闸门（缺一不可）：
    // 1. 请求方显式要求清理（cleanup，缺省 true）；
    // 2. 本轮至少一个账号**成功回源**到非空目录（remote_ok_accounts ≥ 1）——
    //    全部失败 / 只命中缓存 / 只拿到静态兜底时绝不清理；
    // 3. 存活集非空（渠道/定价全空且目录为空的冷启动态不清）。
    let mut removed_mappings: Vec<(String, String)> = Vec::new();
    if body.cleanup && remote_ok_accounts > 0 {
        let alive = stale_mapping_alive_set(&state, &fresh_catalog);
        if !alive.is_empty() {
            match state.model_mapper.prune_stale_mappings(&alive) {
                Ok(removed) if !removed.is_empty() => {
                    tracing::info!(
                        "目录同步后自动清理失效映射：{} 条 → {:?}",
                        removed.len(),
                        removed
                            .iter()
                            .map(|(a, t)| format!("{a}→{t}"))
                            .collect::<Vec<_>>()
                    );
                    removed_mappings = removed;
                }
                Ok(_) => {}
                Err(e) => {
                    tracing::error!("失效映射清理落盘失败：{e}");
                }
            }
        }
    }

    Ok(Json(json!({
        "success": true,
        "data": {
            "results": results,
            "errors": errors,
            "ok_count": results.len(),
            "error_count": errors.len(),
            // 自动清理结果（前端弹窗展示；cleaned=false 表示闸门未通过未执行）
            "removed_mappings": removed_mappings
                .iter()
                .map(|(alias, target)| json!({ "alias": alias, "target": target }))
                .collect::<Vec<_>>(),
            "removed_mapping_count": removed_mappings.len(),
            "cleanup_ran": body.cleanup && remote_ok_accounts > 0,
        }
    })))
}

/// 失效映射判定的「存活集」：映射 target 出现在其中任意一处即视为存活。
///
/// 口径对齐数据面 `model_declared_by_channel`（resolve.rs）+ 补充三类引用源，
/// 宁可漏删不可误删：
/// - 启用渠道/账号声明的模型（含 discovered_models 发现快照）
/// - 定价表（pricing_store）与渠道级成本价（cost_pricing 的 key 与 value）
/// - 自定义模型登记（管理员手动登记的模型，绝不清理）
/// - 本轮拉回的目录条目（id ∪ upstream 真名）
/// - 全部现有映射的 target（链式映射 a→b→c 中 b 被 a 引用，不可删）
pub(crate) fn stale_mapping_alive_set(
    state: &AppState,
    fresh_catalog: &std::collections::HashSet<String>,
) -> std::collections::HashSet<String> {
    let mut alive: std::collections::HashSet<String> = fresh_catalog.clone();
    for ch in state.channel_store.list() {
        if !ch.is_enabled() {
            continue;
        }
        for m in ch.effective_models() {
            alive.insert(m.clone());
        }
        // 账号型渠道的模型声明在账号上（同 model_declared_by_channel 口径）
        if ch.channel_type == ChannelType::Account {
            for s in state.account_sessions.for_channel(&ch.id) {
                if s.status == "enabled" {
                    for m in &s.models {
                        alive.insert(m.clone());
                    }
                }
            }
        }
        // 渠道级成本价的 key（= 映射后的上游名）与 value（映射目标名也算声明）
        for name in ch.cost_pricing.keys() {
            alive.insert(name.clone());
        }
    }
    for price in state.pricing_store.list_prices() {
        alive.insert(price.model_name);
    }
    for entry in state.model_mapper.custom_models() {
        alive.insert(entry.id);
    }
    // 现有映射的 target 整体并入：被其他别名引用的中间名不可删
    for target in state.model_mapper.all_mappings().into_values() {
        alive.insert(target);
    }
    alive
}

/// GET /api/account-sessions/catalog/providers —— 支持目录发现的供应商清单。
pub async fn handle_catalog_providers(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let providers: Vec<Value> = crate::account_session::catalog::supported_providers()
        .into_iter()
        .map(|kind| {
            let label = registry::find(kind)
                .map(|s| s.label.to_string())
                .unwrap_or_else(|| kind.to_string());
            json!({ "kind": kind, "label": label })
        })
        .collect();
    Ok(Json(
        json!({ "success": true, "data": { "providers": providers } }),
    ))
}

// ── 从本机客户端导入账号（cc-switch）────────────────────────────────

/// GET /api/account-sessions/import/sources —— 扫描本机可导入的供应商。
///
/// 永不失败：错误在响应的 `available` / `reason` 里。
pub async fn handle_scan_import_sources(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    // 本地已有的渠道名（同名跳过判据）
    let existing: std::collections::HashSet<String> = state
        .channel_store
        .list()
        .into_iter()
        .map(|c| c.name)
        .collect();
    let scan = crate::account_session::import::scan(&existing);
    Ok(Json(json!({
        "success": true,
        "data": {
            "available": scan.available,
            "path": scan.path,
            "reason": scan.reason,
            "total": scan.total,
            "providers": scan.providers,
        }
    })))
}

/// POST /api/account-sessions/import —— 执行导入（勾选的条目 → 渠道）。
#[derive(Debug, Deserialize)]
pub struct ImportRunRequest {
    /// 待导入的条目。
    pub entries: Vec<crate::account_session::import::ImportEntry>,
    /// 导入后的渠道状态（缺省 enabled）。
    #[serde(default)]
    pub status: Option<String>,
}

/// POST /api/account-sessions/import —— 把勾选的条目导入为渠道。
pub async fn handle_run_import(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<ImportRunRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    if body.entries.is_empty() {
        return Err(error_response(
            "没有选择要导入的条目",
            StatusCode::BAD_REQUEST,
        ));
    }

    let mut created: Vec<Value> = Vec::new();
    let mut errors: Vec<Value> = Vec::new();

    for entry in body.entries {
        let base_url = entry.base_url.trim();
        let api_key = entry.api_key.trim();
        if base_url.is_empty() || api_key.is_empty() {
            errors.push(json!({
                "id": entry.id,
                "name": entry.name,
                "error": "端点或凭证缺失，已跳过",
            }));
            continue;
        }
        // 协议 → 渠道类型
        let channel_type = match entry.protocol.as_str() {
            "anthropic" => "anthropic",
            "openai_compatible" => "openai_compatible",
            other => {
                errors.push(json!({
                    "id": entry.id,
                    "name": entry.name,
                    "error": format!("不支持的协议 {other}"),
                }));
                continue;
            }
        };

        let model_mapping: std::collections::HashMap<String, String> = entry
            .model_mappings
            .iter()
            .filter_map(|m| {
                let alias = m.get("alias")?.as_str()?.trim().to_string();
                let target = m.get("target")?.as_str()?.trim().to_string();
                if alias.is_empty() || target.is_empty() {
                    return None;
                }
                Some((alias, target))
            })
            .collect();

        let request = super::channels::ChannelRequest {
            name: entry.name.clone(),
            channel_type: channel_type.to_string(),
            base_url: base_url.to_string(),
            // 导入的条目不带备用入口（导入源是端点清单，无该语义）
            backup_base_urls: None,
            api_key: Some(api_key.to_string()),
            // 导入源是单 Key 端点条目，不产生多 Key
            api_keys: None,
            priority: 0,
            weight: 1,
            status: body.status.clone().unwrap_or_else(|| "enabled".to_string()),
            models: entry.models.clone(),
            account_id: String::new(),
            model_mapping,
            cost_pricing: Default::default(),
            quirks: None,
            balance_scheme: None,
            plugin_provider: String::new(),
        };
        let channel = request.to_channel(uuid::Uuid::new_v4().to_string());
        match state.channel_store.add(channel) {
            Ok(ch) => created.push(json!({
                "id": ch.id,
                "name": ch.name,
                "base_url": ch.base_url,
                "models": ch.models,
            })),
            Err(e) => errors.push(json!({
                "id": entry.id,
                "name": entry.name,
                "error": format!("创建渠道失败：{e}"),
            })),
        }
    }

    Ok(Json(json!({
        "success": true,
        "data": {
            "created": created,
            "errors": errors,
            "created_count": created.len(),
            "error_count": errors.len(),
        }
    })))
}

/// POST /api/account-sessions/import/agent2api —— 从 Agent2API 账号库导入到账号池。
///
/// 输入二选一：
/// - `path`：A2A 的 SQLite 库路径（服务器本地文件，只读打开；A2A 可同时在跑）
/// - `records`：A2A `accounts.data` 的 JSON 数组（手工导出的扁平记录）
///
/// 幂等键是 A2A 记录 id：重复导入命中同一条账号并更新凭证字段，
/// 不会产生副本（「AIGX 账号池跟着 A2A 账号更新」的落地路径）。
#[derive(Debug, Deserialize)]
pub struct ImportAgent2ApiRequest {
    /// 目标账号型渠道 id。
    #[serde(rename = "channelId")]
    pub channel_id: String,
    /// A2A SQLite 库路径（与 records 二选一）。
    #[serde(default)]
    pub path: Option<String>,
    /// A2A 账号记录 JSON 数组（与 path 二选一）。
    #[serde(default)]
    pub records: Option<Vec<Value>>,
}

pub async fn handle_import_agent2api(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<ImportAgent2ApiRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;

    // 目标渠道必须是账号型渠道
    let channel = state
        .channel_store
        .get(&body.channel_id)
        .ok_or_else(|| error_response("目标渠道不存在", StatusCode::NOT_FOUND))?;
    if !matches!(channel.channel_type, crate::channel::ChannelType::Account) {
        return Err(error_response(
            "目标渠道不是账号型渠道（channel_type 须为 account）",
            StatusCode::BAD_REQUEST,
        ));
    }

    // 两种输入之一
    let (records, source) = match (&body.path, &body.records) {
        (Some(path), None) => {
            #[cfg(feature = "sqlite-kv")]
            {
                // S6：路径白名单，避免把任意本机文件当 SQLite 打开。
                let path = validate_import_db_path(path)
                    .map_err(|e| error_response(&e, StatusCode::BAD_REQUEST))?;
                let records = crate::account_session::import::read_agent2api_db(&path)
                    .map_err(|e| error_response(&e, StatusCode::BAD_REQUEST))?;
                (records, path.to_string_lossy().to_string())
            }
            #[cfg(not(feature = "sqlite-kv"))]
            {
                let _ = path;
                return Err(error_response(
                    "当前构建未启用 SQLite 后端，无法用 path 读取；请改用 records 传入 JSON",
                    StatusCode::BAD_REQUEST,
                ));
            }
        }
        (None, Some(records)) => (records.clone(), "records".to_string()),
        _ => {
            return Err(error_response(
                "path 与 records 必须二选一（且只给一个）",
                StatusCode::BAD_REQUEST,
            ));
        }
    };

    let mut report = crate::account_session::import::Agent2ApiImportReport {
        source,
        ..Default::default()
    };
    for record in &records {
        let Some(draft) =
            crate::account_session::import::map_agent2api_record(&body.channel_id, record)
        else {
            report.skipped += 1;
            continue;
        };
        let exists = state.account_sessions.get(&draft.id).is_some();
        if let Err(e) = state.account_sessions.upsert(draft) {
            report.errors.push(format!("落盘失败：{e}"));
            continue;
        }
        if exists {
            report.updated += 1;
        } else {
            report.imported += 1;
        }
    }

    Ok(Json(json!({
        "success": true,
        "data": report,
    })))
}

// ── 导出 / 导入（JSON 迁移闭环）────────────────────────────────────

/// GET /api/account-sessions/export —— 导出全部账号（**含明文凭证**）。
///
/// 用途：迁移/备份。仅管理员可调（管理面统一 verify_admin）。
/// 凭证在存储层是 enc1: 加密形态，导出时解密为明文——导出文件必须当
/// 密码本保管，这与 Agent2API 的导出语义一致。
pub async fn handle_export_account_sessions(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let channels = state.channel_store.list();
    let data_dir = crate::account_session::secret::data_dir();
    let accounts: Vec<Value> = state
        .account_sessions
        .all()
        .iter()
        .map(|s| {
            let channel_name = channels
                .iter()
                .find(|c| c.id == s.channel_id)
                .map(|c| c.name.clone())
                .unwrap_or_default();
            // 具名凭证逐名解密回明文（多层凭证家庭：Cookie+JWT 等）
            let fields: serde_json::Map<String, Value> = s
                .credential
                .field_names()
                .iter()
                .map(|name| ((*name).to_string(), json!(s.credential.field_plain(name))))
                .collect();
            let refresh_token = if s.refresh_secret.is_empty() {
                String::new()
            } else {
                crate::account_session::secret::open_secret(&s.refresh_secret, &data_dir)
            };
            json!({
                "name": s.name,
                "provider": s.provider,
                "channelId": s.channel_id,
                "channelName": channel_name,
                "baseUrl": s.base_url,
                "chatPath": s.chat_path,
                "proxy": s.proxy,
                "status": s.status,
                "priority": s.priority,
                "weight": s.weight,
                "maxConcurrency": s.max_concurrency,
                "maxRpm": s.max_rpm,
                "models": s.models,
                "extraHeaders": s.extra_headers,
                "expiresAt": s.expires_at,
                "credentialKind": s.credential.kind,
                "accessToken": s.credential.secret_plain(),
                "refreshToken": refresh_token,
                "credential": fields,
            })
        })
        .collect();
    let admin_id = admin_id_from_session(&state, &headers).await;
    record_audit(
        &state,
        &admin_id,
        "export_account_sessions",
        &format!("count={}", accounts.len()),
        None,
        None,
    );
    Ok(Json(json!({
        "success": true,
        "data": {
            // 全量导出 v2（对齐 A2A `core/account_transfer.rs` 的导出信封）：
            // camelCase + `exportedAt` 毫秒 + `customProviders`（AIGX 无自定义
            // provider 定义，留空数组）；`expiresAt` 仍是 unix 秒（与列表一致）。
            // 导入端同时兼容 v1(snake_case) 与 v2(camelCase)。
            "version": 2,
            "exportedAt": chrono::Utc::now().timestamp_millis(),
            "customProviders": [],
            "accounts": accounts,
        }
    })))
}

/// 把 v2（camelCase）导入条目补齐 v1（snake_case）别名，供后续读取逻辑复用。
///
/// 全量导出已升 v2（camelCase）；导入端同时接受两种键，保证「导出→导入」
/// 闭环，也让旧 v1 文件继续可用。已存在的 snake_case 键优先，不被覆盖。
fn with_v1_aliases(entry: &Value) -> Value {
    let Some(obj) = entry.as_object() else {
        return entry.clone();
    };
    let mut out = obj.clone();
    for (camel, snake) in [
        ("channelId", "channel_id"),
        ("channelName", "channel_name"),
        ("baseUrl", "base_url"),
        ("chatPath", "chat_path"),
        ("maxConcurrency", "max_concurrency"),
        ("maxRpm", "max_rpm"),
        ("extraHeaders", "extra_headers"),
        ("expiresAt", "expires_at"),
        ("credentialKind", "credential_kind"),
        ("accessToken", "api_key"),
        ("refreshToken", "refresh_token"),
        ("credential", "credential_fields"),
    ] {
        if !out.contains_key(snake) {
            if let Some(value) = obj.get(camel) {
                out.insert(snake.to_string(), value.clone());
            }
        }
    }
    Value::Object(out)
}

/// POST /api/account-sessions/import/json —— 导入导出文件中的账号。
///
/// 落点解析（逐条）：body.channel_id（统一落点）> entry.channel_id（本实例
/// 存在且为账号型渠道）> entry.channel_name（匹配账号型渠道名）。
/// 同渠道同名已存在 → skip（幂等，不覆盖在线凭证）。
pub async fn handle_import_account_sessions_json(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let config = verify_admin(&state, &headers).await?;
    let fallback_channel = body
        .get("channel_id")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let entries = body
        .get("entries")
        .or_else(|| body.get("accounts"))
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    if entries.is_empty() {
        return Err(error_response(
            "entries 为空：请提供 accounts 数组",
            StatusCode::BAD_REQUEST,
        ));
    }
    if entries.len() > 500 {
        return Err(error_response(
            "单次最多导入 500 个账号",
            StatusCode::BAD_REQUEST,
        ));
    }

    let mut created = 0usize;
    let mut skipped = 0usize;
    let mut errors: Vec<String> = Vec::new();

    for raw_entry in &entries {
        // v2 导出是 camelCase；补 snake_case 别名后沿用既有 v1 读取逻辑。
        let entry = with_v1_aliases(raw_entry);
        let entry = &entry;
        let name = entry
            .get("name")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        let entry_provider = entry
            .get("provider")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        // 插件 provider / 账号文件：交给 create 的插件合同路径（隐藏插件渠道 +
        // 身份归并），导入循环不再自作渠道/重名判定（幂等由身份摘要负责）。
        let plugin_entry = provider_is_plugin_provider(&state, &entry_provider);
        let has_plugin_material = entry
            .get("plugin_secret")
            .or_else(|| entry.get("pluginSecret"))
            .is_some()
            || [
                "authFileContent",
                "auth_file_content",
                "authFileB64",
                "auth_file_b64",
            ]
            .iter()
            .any(|key| {
                entry
                    .get(*key)
                    .and_then(|v| v.as_str())
                    .is_some_and(|text| !text.trim().is_empty())
            });
        if !plugin_entry && has_plugin_material {
            errors.push(format!(
                "{name}: 账号文件 / pluginSecret 仅支持插件 provider"
            ));
            continue;
        }
        // 目标渠道解析：统一落点 > entry 内 channel_id > channel_name 匹配
        let entry_channel_id = entry
            .get("channel_id")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        let entry_channel_name = entry
            .get("channel_name")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        let channel_id = if !fallback_channel.is_empty() {
            fallback_channel.clone()
        } else if !entry_channel_id.is_empty() {
            entry_channel_id
        } else if !entry_channel_name.is_empty() {
            state
                .channel_store
                .list()
                .iter()
                .find(|c| {
                    matches!(c.channel_type, crate::channel::ChannelType::Account)
                        && c.name == entry_channel_name
                })
                .map(|c| c.id.clone())
                .unwrap_or_default()
        } else {
            String::new()
        };
        if !plugin_entry && channel_id.is_empty() {
            skipped += 1;
            continue;
        }
        let channel = if plugin_entry {
            None
        } else {
            match ensure_account_channel(&state, &channel_id) {
                Ok(c) => Some(c),
                Err(_) => {
                    skipped += 1;
                    continue;
                }
            }
        };
        let channel_id_for_req = channel
            .as_ref()
            .map(|c| c.id.clone())
            .unwrap_or_else(|| channel_id.clone());
        // 幂等：同渠道同名跳过（原生账号的既有语义；插件账号按身份摘要归并）
        if !plugin_entry {
            let dup = state
                .account_sessions
                .for_channel(&channel_id_for_req)
                .iter()
                .any(|s| !name.is_empty() && s.name == name);
            if dup {
                skipped += 1;
                continue;
            }
        }
        // SSRF 防护与 create 一致
        let base_url = entry
            .get("base_url")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        if !base_url.is_empty() {
            if let Err(rej) = crate::net_guard::validate_outbound_url(
                &base_url,
                config.usage.allow_internal_upstream,
            ) {
                errors.push(format!("{name}: {}", rej.message()));
                continue;
            }
        }
        // 账号限制规则（余额 / Token 两类）：从 entry 解析并按 create 同口径校验
        // （validate_limiter_rules），非法规则整条拒绝——与 create 的「半保存比
        // 不保存更难排查」一致。JSON null / 缺省 = 不带规则。
        let entry_limiters = match entry.get("limiters").filter(|v| !v.is_null()) {
            Some(v) => match serde_json::from_value::<
                Vec<crate::account_session::model::AccountLimiterRule>,
            >(v.clone())
            {
                Ok(rules) => match crate::account_session::model::validate_limiter_rules(&rules) {
                    Ok(()) => Some(rules),
                    Err(msg) => {
                        errors.push(format!("{name}: {msg}"));
                        continue;
                    }
                },
                Err(e) => {
                    errors.push(format!("{name}: limiters 解析失败：{e}"));
                    continue;
                }
            },
            None => None,
        };
        // 复用 create 的字段归一化：构造 AccountSessionRequest 走 apply_request
        let req = AccountSessionRequest {
            channel_id: channel_id_for_req.clone(),
            name: name.clone(),
            provider: entry_provider.clone(),
            base_url,
            chat_path: entry
                .get("chat_path")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string()),
            api_key: entry
                .get("api_key")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string()),
            refresh_token: entry
                .get("refresh_token")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string()),
            credential_kind: entry
                .get("credential_kind")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string()),
            proxy: entry
                .get("proxy")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string()),
            status: entry
                .get("status")
                .and_then(|v| v.as_str())
                .unwrap_or("enabled")
                .to_string(),
            priority: entry.get("priority").and_then(|v| v.as_i64()),
            weight: entry
                .get("weight")
                .and_then(|v| v.as_u64())
                .map(|v| v as u32),
            max_concurrency: entry
                .get("max_concurrency")
                .and_then(|v| v.as_u64())
                .map(|v| v as u32),
            max_rpm: entry
                .get("max_rpm")
                .or_else(|| entry.get("maxRpm"))
                .and_then(|v| v.as_u64())
                .map(|v| v as u32),
            models: entry
                .get("models")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|m| m.as_str().map(|s| s.to_string()))
                        .collect()
                })
                .unwrap_or_default(),
            extra_headers: entry.get("extra_headers").and_then(|v| {
                v.as_object().map(|obj| {
                    obj.iter()
                        .filter_map(|(k, val)| val.as_str().map(|s| (k.clone(), s.to_string())))
                        .collect()
                })
            }),
            expires_at: entry.get("expires_at").and_then(|v| v.as_i64()),
            usage_query_interval_secs: None,
            limiters: entry_limiters,
            // 导入不带条件组：None = 本次请求不指定（非"清空"），新建会话保持默认空组
            limiter_groups: None,
            // Agent2API 导入不走自动建渠道（导入流程自己管理渠道归属）
            auto_channel: None,
            // 账号文件（文本 / base64 / 文件名）：插件与原生导入共用同一解析
            auth_file_content: entry
                .get("authFileContent")
                .or_else(|| entry.get("auth_file_content"))
                .and_then(|v| v.as_str())
                .map(str::to_string),
            auth_file_b64: entry
                .get("authFileB64")
                .or_else(|| entry.get("auth_file_b64"))
                .and_then(|v| v.as_str())
                .map(str::to_string),
            auth_file_name: entry
                .get("authFileName")
                .or_else(|| entry.get("auth_file_name"))
                .and_then(|v| v.as_str())
                .map(str::to_string),
            // 插件账号直给形态（备份回流）
            plugin_secret: entry
                .get("plugin_secret")
                .or_else(|| entry.get("pluginSecret"))
                .filter(|v| v.is_object())
                .cloned(),
            plugin_public: entry
                .get("plugin_public")
                .or_else(|| entry.get("pluginPublic"))
                .filter(|v| v.is_object())
                .cloned(),
            plugin_identity: entry
                .get("plugin_identity")
                .or_else(|| entry.get("pluginIdentity"))
                .and_then(|v| v.as_str())
                .map(str::to_string),
            hidden: entry.get("hidden").and_then(|v| v.as_bool()),
            allow_route_skip: entry
                .get("allow_route_skip")
                .or_else(|| entry.get("allowRouteSkip"))
                .and_then(|v| v.as_bool()),
            user_agent: entry
                .get("user_agent")
                .or_else(|| entry.get("userAgent"))
                .and_then(|v| v.as_str())
                .map(str::to_string),
            usage_query: entry
                .get("usage_query")
                .or_else(|| entry.get("usageQuery"))
                .cloned()
                .and_then(|value| {
                    serde_json::from_value::<crate::account_session::model::UsageQuerySettings>(
                        value,
                    )
                    .ok()
                }),
            low_balance: entry
                .get("low_balance")
                .or_else(|| entry.get("lowBalance"))
                .cloned()
                .and_then(|value| {
                    serde_json::from_value::<crate::account_session::model::LowBalanceSetting>(
                        value,
                    )
                    .ok()
                }),
            rate_limits: entry
                .get("rate_limits")
                .or_else(|| entry.get("rateLimits"))
                .and_then(|v| v.as_object())
                .cloned(),
        };
        // 插件条目：统一走 create 的插件合同路径（隐藏插件渠道 + 身份归并）
        if plugin_entry {
            match handle_create_account_session(State(state.clone()), headers.clone(), Json(req))
                .await
            {
                Ok(_) => created += 1,
                Err((_, Json(error))) => errors.push(format!(
                    "{name}: {}",
                    error
                        .get("error")
                        .and_then(|v| v.as_str())
                        .unwrap_or("创建失败")
                )),
            }
            continue;
        }
        let channel = channel.expect("非插件条目已在上面解析渠道");
        let mut session = AccountSession::new(channel.id.clone(), String::new());
        session = apply_request(session, &req)?;
        // 具名凭证逐名落库（set_field 内部按口径编码）
        if let Some(fields) = entry.get("credential_fields").and_then(|v| v.as_object()) {
            for (fname, fval) in fields {
                if let Some(text) = fval.as_str() {
                    session.credential.set_field(fname, text);
                }
            }
        }
        if session.name.is_empty() {
            let count = state.account_sessions.for_channel(&channel.id).len();
            session.name = format!("{}#{}", provider_label(&session.provider), count + 1);
        }
        match state.account_sessions.upsert(session) {
            Ok(_) => created += 1,
            Err(e) => errors.push(format!("{name}: 落盘失败：{e}")),
        }
    }

    let admin_id = admin_id_from_session(&state, &headers).await;
    record_audit(
        &state,
        &admin_id,
        "import_account_sessions_json",
        &format!(
            "created={created} skipped={skipped} errors={}",
            errors.len()
        ),
        None,
        None,
    );
    Ok(Json(json!({
        "success": true,
        "data": { "created": created, "skipped": skipped, "errors": errors },
    })))
}

// ── A2A 账号池 API 补齐（v3.5.0-beta.1）──────────────────────────────
//
// Ported from Agent2API v3.5.0-beta.1 (AGPL-3.0, Copyright (c) 2026 aimod-cc)
//
// 本段包含：服务端排序规则 / 批量临期刷新 / 余额查询异步任务 /
// 按账号或 provider 导出单文件 / 清除限流标记 / 插件 provider 登录桥。

/// GET /api/account-sessions/sorting —— 服务端排序规则 + 实际先试次序。
pub async fn handle_get_account_sorting(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let settings =
        crate::account_session::sorting::AccountSortSettings::load(&state.account_sessions);
    let sorting = crate::account_session::sorting::AccountSorting::build(
        &state.account_sessions.all(),
        settings,
    );
    Ok(Json(json!({
        "success": true,
        "data": sorting.to_json(chrono::Utc::now().timestamp()),
    })))
}

/// PUT /api/account-sessions/sorting 请求体。
#[derive(Debug, Deserialize)]
pub struct AccountSortingRequest {
    pub provider: String,
    /// 规则数组；显式 `null` = 恢复默认；缺字段 = 400（防手滑清空）。
    ///
    /// 双层 `Option` 是**必需的**：单层 `Option<Value>` 会被 serde 把
    /// 「显式 `null`」与「缺字段」都解成 `None`，二者不可区分——那样
    /// `{"rules":null}` 会命中「缺字段」分支返回 400，前端「恢复默认」
    /// 按钮永远失败。`deserialize_some` 把任意出现的值（含 `null`）包成
    /// `Some(...)`，只有键缺失才保持 `#[serde(default)]` 的 `None`。
    #[serde(default, deserialize_with = "deserialize_some")]
    pub rules: Option<Option<Value>>,
    /// true = 仅在该 provider 尚未配置时写入（前端「初始化默认」用）。
    #[serde(default, alias = "onlyIfUnset")]
    pub only_if_unset: bool,
}

/// 把「字段出现」与「字段缺失」区分开：出现即 `Some(值)`（值可以是 `null`）。
fn deserialize_some<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: serde::Deserialize<'de>,
{
    T::deserialize(deserializer).map(Some)
}

/// 三态应用排序规则（handler 的纯逻辑部分，便于行为测试）：
///
/// - `None`（缺字段）= 错误（防手滑清空）；
/// - `Some(None)`（显式 `null`）= 移除该 provider 的规则 → 回落默认；
/// - `Some(Some(数组))` = 校验后写入。
///
/// 注意内层还有 `Value::Null` 兜底：某些客户端/序列化器可能把 `null` 落成
/// `Value::Null` 而不是 Rust 的 `None`，两者都按「恢复默认」处理。
fn apply_sorting_rules(
    settings: &mut crate::account_session::sorting::AccountSortSettings,
    provider: &str,
    rules_slot: Option<Option<Value>>,
) -> Result<(), String> {
    let Some(rules_slot) = rules_slot else {
        return Err("缺少 rules 字段，恢复默认请传 null".to_string());
    };
    match rules_slot {
        // 显式 `null` = 恢复默认（前端「清空规则」/「恢复默认」按钮）
        None => {
            settings.rules.remove(provider);
        }
        // 防御性兜底：`null` 被解成 `Value::Null` 的形态，语义同上
        Some(Value::Null) => {
            settings.rules.remove(provider);
        }
        Some(value) => {
            let inputs: Vec<crate::account_session::sorting::SortRuleInput> =
                serde_json::from_value(value).map_err(|e| format!("账号排序规则格式错误: {e}"))?;
            // A2A 的 `on:false` 规则不参与比较（AIGX 只存生效规则）；键必须
            // 可识别且不重复（credit 与 expires 视为同一维度）。
            let mut keys = std::collections::HashSet::new();
            for input in inputs.iter().filter(|input| input.enabled()) {
                let key = input.key();
                if key == "unknown" {
                    return Err(
                        "账号排序规则包含未知的 key（credit / balance / added）".to_string()
                    );
                }
                if !keys.insert(key) {
                    return Err(format!("账号排序包含重复规则「{key}」"));
                }
            }
            let rules: Vec<crate::channel::routing_policy::AccountSortRule> = inputs
                .into_iter()
                .filter(crate::account_session::sorting::SortRuleInput::enabled)
                .map(Into::into)
                .collect();
            crate::account_session::sorting::validate_rules(&rules)?;
            settings.rules.insert(provider.to_string(), rules);
        }
    }
    Ok(())
}

/// PUT /api/account-sessions/sorting —— 保存某 provider 的排序规则。
pub async fn handle_set_account_sorting(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<AccountSortingRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let provider = registry::normalize_kind(&body.provider);
    if provider.trim().is_empty() {
        return Err(error_response(
            "缺少 provider 字段",
            StatusCode::BAD_REQUEST,
        ));
    }
    let mut settings =
        crate::account_session::sorting::AccountSortSettings::load(&state.account_sessions);
    if body.only_if_unset && settings.rules.contains_key(&provider) {
        let sorting = crate::account_session::sorting::AccountSorting::build(
            &state.account_sessions.all(),
            settings,
        );
        return Ok(Json(json!({
            "success": true,
            "data": sorting.to_json(chrono::Utc::now().timestamp()),
        })));
    }
    apply_sorting_rules(&mut settings, &provider, body.rules)
        .map_err(|e| error_response(&e, StatusCode::BAD_REQUEST))?;
    settings
        .save(&state.account_sessions)
        .map_err(|e| error_response(&e, StatusCode::INTERNAL_SERVER_ERROR))?;
    let sorting = crate::account_session::sorting::AccountSorting::build(
        &state.account_sessions.all(),
        settings,
    );
    let admin_id = admin_id_from_session(&state, &headers).await;
    record_audit(
        &state,
        &admin_id,
        "save_account_sorting",
        &format!("provider={provider}"),
        None,
        None,
    );
    Ok(Json(json!({
        "success": true,
        "data": sorting.to_json(chrono::Utc::now().timestamp()),
    })))
}

/// POST /api/account-sessions/refresh-expiring —— 批量刷新全部临期账号。
///
/// 复用 `account_session::refresh::refresh_expiring`（与后台巡检同一实现）：
/// 串行刷新、单飞收口、失败不写凭据。逐项计数返回（有失败不等于整轮失败）。
pub async fn handle_refresh_expiring(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    // 临期窗口取「维护间隔 + 5 分钟缓冲」，与自动维护巡检同一口径（否则手动
    // 批量刷新会漏掉那些「还没到各家固定窗口、但已进入本轮维护窗口」的账号）。
    let config = state.config_manager.get().await;
    let interval_minutes = config
        .scheduled_tasks
        .credential_maintenance
        .interval
        .max(1);
    let min_lead_secs = crate::account_session::refresh::maintenance_lead_secs(interval_minutes);
    let summary = crate::account_session::refresh::refresh_expiring_with_lead(
        &state.account_sessions,
        &state.http_client,
        min_lead_secs,
    )
    .await;
    // 手动批量刷新已经真打了一轮上游：把定时那轮往后顺延一个间隔，免得
    // 「刚点完、到点或重启后又立刻再刷一遍」（对齐 A2A `note_manual_run`）。
    {
        let interval = interval_minutes * 60_000;
        if let Err(error) = crate::scheduled_tasks::task_state::note_external_run(
            crate::scheduled_tasks::TASK_CREDENTIAL_MAINTENANCE,
            interval,
        ) {
            tracing::debug!("[Accounts] 凭证维护排期顺延失败：{error}");
        }
    }
    let admin_id = admin_id_from_session(&state, &headers).await;
    record_audit(
        &state,
        &admin_id,
        "refresh_expiring_account_sessions",
        "account-session",
        None,
        Some(json!({
            "refreshed": summary.refreshed,
            "failed": summary.failed,
            "invalid": summary.invalid,
        })),
    );
    Ok(Json(json!({
        "success": true,
        "data": {
            "refreshed": summary.refreshed,
            "failed": summary.failed,
            "invalid": summary.invalid,
            "message": summary.summary_text(),
        }
    })))
}

/// POST /api/account-sessions/usage/start 请求体。
#[derive(Debug, Default, Deserialize)]
pub struct UsageStartRequest {
    /// 单账号（缺省 = 全部支持查询的账号）。
    #[serde(default)]
    pub id: Option<String>,
    /// true = 替换同账号进行中的任务（缺省复用）。
    #[serde(default)]
    pub replace: bool,
}

/// POST /api/account-sessions/usage/start —— 异步起查询任务，立刻返回任务号。
pub async fn handle_usage_start(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<UsageStartRequest>>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let body = body.map(|Json(body)| body).unwrap_or_default();
    let data = crate::account_session::usage_jobs::start(
        &state.account_sessions,
        &state.http_client,
        body.id.as_deref(),
        body.replace,
    );
    Ok(Json(json!({ "success": true, "data": data })))
}

/// POST /api/account-sessions/usage/cancel 请求体。
#[derive(Debug, Default, Deserialize)]
pub struct UsageCancelRequest {
    #[serde(default)]
    pub id: String,
    #[serde(default, alias = "requestId")]
    pub request_id: String,
}

/// POST /api/account-sessions/usage/cancel —— 取消指定账号的查询任务。
pub async fn handle_usage_cancel(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<UsageCancelRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    if body.id.trim().is_empty() || body.request_id.trim().is_empty() {
        return Err(error_response(
            "缺少账号或查询任务编号",
            StatusCode::BAD_REQUEST,
        ));
    }
    let cancelled = crate::account_session::usage_jobs::cancel(&body.id, &body.request_id);
    Ok(Json(
        json!({ "success": true, "data": { "cancelled": cancelled } }),
    ))
}

/// GET /api/account-sessions/usage/states —— 异步查询任务状态 + 最近读数快照。
///
/// 与既有两条的分工（三条都保留，语义不同）：
/// - `POST /api/account-sessions/usage`：**同步**手动查询（阻塞到查完，直接
///   返回 results；账号页「查询余额」按钮用它）；
/// - `GET /api/account-sessions/usage/snapshot`：各账号**最近一次结论**的
///   只读快照（不含进行中任务）；
/// - `GET /api/account-sessions/usage/states`（本端点）：**异步任务态**
///   （`start` 起的任务进度/取消结果 + 最近读数快照一份）。
///
/// A2A 的 `GET /api/accounts/usage` 兼顾后两者；AIGX 拆成两条是因为同步
/// 查询的响应形状（results）与任务态（jobs）消费方不同，合并会让前端
/// 每次轮询都带上当前读数。
pub async fn handle_usage_states(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let data = crate::account_session::usage_jobs::states(&state.account_sessions);
    Ok(Json(json!({ "success": true, "data": data })))
}

/// POST /api/account-sessions/export-files 请求体。
#[derive(Debug, Default, Deserialize)]
pub struct ExportFilesRequest {
    /// 单个账号 id（与 provider 二选一）。
    #[serde(default)]
    pub id: Option<String>,
    /// 按 provider 导出全部账号（与 id 二选一）。
    #[serde(default)]
    pub provider: Option<String>,
}

/// 单账号导出内容（明文凭证，导出即备份语义；接口仅管理员可用）。
fn export_file_content(session: &AccountSession) -> Value {
    let data_dir = crate::account_session::secret::data_dir();
    let mut credential_fields = Map::new();
    for name in session.credential.field_names() {
        credential_fields.insert(
            name.to_string(),
            json!(session.credential.field_plain(name)),
        );
    }
    let refresh_token = if session.refresh_secret.is_empty() {
        String::new()
    } else {
        crate::account_session::secret::open_secret(&session.refresh_secret, &data_dir)
    };
    let mut content = Map::new();
    content.insert(
        "format".to_string(),
        json!(crate::account_session::auth_file::ACCOUNT_FILE_FORMAT),
    );
    content.insert("version".to_string(), json!(1));
    content.insert("id".to_string(), json!(session.id));
    content.insert("provider".to_string(), json!(session.provider));
    content.insert("name".to_string(), json!(session.name));
    content.insert("base_url".to_string(), json!(session.base_url));
    content.insert("chat_path".to_string(), json!(session.chat_path));
    content.insert("proxy".to_string(), json!(session.proxy));
    content.insert("status".to_string(), json!(session.status));
    content.insert("priority".to_string(), json!(session.priority));
    content.insert("weight".to_string(), json!(session.weight));
    content.insert(
        "max_concurrency".to_string(),
        json!(session.max_concurrency),
    );
    content.insert("models".to_string(), json!(session.models));
    content.insert("extra_headers".to_string(), json!(session.extra_headers));
    content.insert("expires_at".to_string(), json!(session.expires_at));
    content.insert(
        "credential_kind".to_string(),
        json!(session.credential.kind),
    );
    content.insert(
        "api_key".to_string(),
        json!(session.credential.secret_plain()),
    );
    content.insert(
        "credential_fields".to_string(),
        Value::Object(credential_fields),
    );
    content.insert("refresh_token".to_string(), json!(refresh_token));
    if let Some(secret) = &session.plugin_secret {
        content.insert("secret".to_string(), secret.clone());
        // 顶层镜像身份字段：与 A2A 导出记录同形，导入端两种读法都认
        if let Some(object) = secret.as_object() {
            for key in [
                "uid",
                "email",
                "accountId",
                "edition",
                "endpoint",
                "platform",
            ] {
                if let Some(value) = object.get(key) {
                    content.insert(key.to_string(), value.clone());
                }
            }
        }
    }
    if let Some(public) = &session.plugin_public {
        content.insert("public".to_string(), public.clone());
    }
    Value::Object(content)
}

/// 文件名安全化（provider / 名称 → 文件名字符集）。
fn safe_file_stem(text: &str) -> String {
    // 保留 Unicode 字母数字（中文账号名仍可读）；路径分隔符/空白/符号一律
    // 换成连字符 —— 结果用于文件名，不能带 `/` `\` `:` 或控制字符。
    let mut out: String = text
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '-'
            }
        })
        .collect();
    while out.contains("--") {
        out = out.replace("--", "-");
    }
    let trimmed = out.trim_matches('-').to_string();
    if trimmed.is_empty() {
        "account".to_string()
    } else {
        trimmed
    }
}

/// POST /api/account-sessions/export-files —— 按 id 或 provider 导出单文件。
///
/// 形状对齐 A2A：`{total, files: [{id,name,file_name,content}], failed: [...]}`。
pub async fn handle_export_account_files(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<ExportFilesRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let id = body
        .id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty());
    let provider = body
        .provider
        .as_deref()
        .map(str::trim)
        .filter(|provider| !provider.is_empty());
    let (selected, failed): (Vec<AccountSession>, Vec<Value>) = match (id, provider) {
        (Some(id), _) => match state.account_sessions.get(id) {
            Some(session) => (vec![session], Vec::new()),
            None => (
                Vec::new(),
                vec![json!({ "id": id, "name": "", "error": "账号不存在" })],
            ),
        },
        (None, Some(provider)) => {
            let provider = registry::normalize_kind(provider);
            let mut sessions = state
                .account_sessions
                .plugin_accounts_for_provider(&provider);
            sessions.sort_by(|a, b| {
                b.priority
                    .cmp(&a.priority)
                    .then(a.created_at.cmp(&b.created_at))
                    .then(a.id.cmp(&b.id))
            });
            (sessions, Vec::new())
        }
        _ => {
            return Err(error_response(
                "请指定一个账号 id 或一个提供商分组",
                StatusCode::BAD_REQUEST,
            ))
        }
    };
    let files: Vec<Value> = selected
        .iter()
        .map(|session| {
            let stem = safe_file_stem(if session.name.trim().is_empty() {
                &session.id
            } else {
                &session.name
            });
            json!({
                "id": session.id,
                "name": session.name,
                "file_name": format!("{}-{stem}.json", safe_file_stem(&session.provider)),
                "content": export_file_content(session),
            })
        })
        .collect();
    let admin_id = admin_id_from_session(&state, &headers).await;
    record_audit(
        &state,
        &admin_id,
        "export_account_files",
        &format!("files={} failed={}", files.len(), failed.len()),
        None,
        None,
    );
    Ok(Json(json!({
        "success": true,
        "data": {
            "total": files.len() + failed.len(),
            "files": files,
            "failed": failed,
        }
    })))
}

/// POST /api/account-sessions/:id/rate-limits/clear 请求体。
#[derive(Debug, Default, Deserialize)]
pub struct RateLimitsClearRequest {
    /// 只清这一个模型的标记；缺省 = 清全部。
    #[serde(default)]
    pub model: Option<String>,
    /// 是否同时清除 provider 级别的策略冷却（对齐上游 `includeProvider`）。
    ///
    /// `true` 时在清完账号级 `rate_limits` 后，还把该账号归属渠道的
    /// provider 级冷却（`cooldowns` 中的 `"*"` 整号键）一并清零。
    /// 缺省 `false` = 只清账号级。
    #[serde(default)]
    pub include_provider: bool,
}

/// POST /api/account-sessions/:id/rate-limits/clear —— 清除插件限流标记。
pub async fn handle_clear_rate_limits(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    body: Option<Json<RateLimitsClearRequest>>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let Some(mut session) = state.account_sessions.get(&id) else {
        return Err(error_response(
            "Account session not found",
            StatusCode::NOT_FOUND,
        ));
    };
    let (model, include_provider) = body
        .map(|Json(b)| (b.model, b.include_provider))
        .unwrap_or((None, false));
    let model = model
        .map(|model| model.trim().to_string())
        .filter(|model| !model.is_empty());
    let cleared = match &model {
        Some(model) => usize::from(session.rate_limits.remove(model).is_some()),
        None => {
            let count = session.rate_limits.len();
            session.rate_limits.clear();
            count
        }
    };
    // includeProvider: 同时清 provider 级整号冷却（`cooldowns["*"]`）。
    let provider_cleared = if include_provider {
        usize::from(session.cooldowns.remove("*").is_some())
    } else {
        0
    };
    let total_cleared = cleared + provider_cleared;
    if total_cleared > 0 {
        state.account_sessions.upsert(session).map_err(|e| {
            error_response(
                &format!("Failed to clear rate limits: {e}"),
                StatusCode::INTERNAL_SERVER_ERROR,
            )
        })?;
    }
    let admin_id = admin_id_from_session(&state, &headers).await;
    record_audit(
        &state,
        &admin_id,
        "clear_account_rate_limits",
        &format!("id={id} cleared={cleared} provider_cleared={provider_cleared}"),
        None,
        None,
    );
    Ok(Json(
        json!({ "success": true, "data": { "cleared": cleared, "providerCleared": provider_cleared } }),
    ))
}

// ── 插件 provider 登录桥（login.start / poll / callback / cancel）─────
//
// 插件宿主的 `login.*` 能力已存在（见 `script/rpc.rs` 的方法表与上游
// Magpie 的登录实现）；本段只做**网关侧任务登记与落库**：
// 1. `start` 调插件拿授权地址与 flow，登记 `plugin:<uuid>` 网关任务；
// 2. `wait` 轮询 `login.poll`，`state=done` 时把插件返回的
//    `{secret, public}` 按插件账号合同落库（隐藏插件渠道）；
// 3. `callback` 把浏览器回调地址转交 `login.callback`；
// 4. `cancel` 转交 `login.cancel` 并丢弃任务。

#[derive(Clone)]
struct PluginLoginTask {
    provider: String,
    flow: String,
    channel_id: String,
    /// 该登录任务的取消令牌（对齐 A2A beta.4 `call_coded_with_cancel`）。
    /// `login/cancel` 置位后，正卡在 `login.poll` / `login.submit` 的在途
    /// RPC 会被立刻中止并从 pending 摘除，避免子进程等待泄漏与竞态。
    cancel: crate::plugin_host::CancellationToken,
}

fn plugin_login_tasks(
) -> std::sync::MutexGuard<'static, std::collections::HashMap<String, PluginLoginTask>> {
    static TASKS: std::sync::OnceLock<
        std::sync::Mutex<std::collections::HashMap<String, PluginLoginTask>>,
    > = std::sync::OnceLock::new();
    TASKS
        .get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
        .lock()
        .unwrap_or_else(|error| error.into_inner())
}

/// 该 provider 是否该走插件登录（声明层或运行期任一成立）。
pub(crate) fn should_use_plugin_login(state: &AppState, provider: &str) -> bool {
    provider_is_plugin_provider(state, provider)
        || state.script_host.route_for_provider(provider).is_some()
        || state.plugin_host.process_for_provider(provider).is_some()
}

/// 向接管该 provider 的插件发起一次能力调用。
///
/// `cancel` 为 `Some` 时，原生插件宿主的在途 RPC 可被该令牌中止（登录
/// `login/cancel` 走这条路径）。脚本宿主的取消接线属 script 模块、本期
/// 不改动，仍按普通 `call` 发出（脚本宿主无法取消时行为与旧版一致）。
async fn plugin_login_call(
    state: &AppState,
    provider: &str,
    method: &str,
    params: Value,
    cancel: Option<&crate::plugin_host::CancellationToken>,
) -> Result<Value, String> {
    // 插件登录是「新增导入」路径：本次调用链内允许插件读**本机**客户端登录态
    // （`desktop.credentials.read`，固定来源、只读）。作用域只在这次 RPC 内有效，
    // 离开即失效——不是常开的全局开关。
    //
    // 未启用 `sqlite-kv` 的构建里本机读取模块整块不编（它依赖 rusqlite），
    // 此时没有作用域可开，登录调用照常直发。
    #[cfg(feature = "sqlite-kv")]
    {
        crate::plugin_host::wasm::desktop_credentials::import_scope(
            provider,
            true,
            plugin_login_dispatch(state, provider, method, params, cancel),
        )
        .await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        plugin_login_dispatch(state, provider, method, params, cancel).await
    }
}

async fn plugin_login_dispatch(
    state: &AppState,
    provider: &str,
    method: &str,
    params: Value,
    cancel: Option<&crate::plugin_host::CancellationToken>,
) -> Result<Value, String> {
    if let Some(route) = state.script_host.route_for_provider(provider) {
        return route.channel.call(method, params).await.map_err(|error| {
            match error.code.as_deref() {
                Some(code) if !code.is_empty() => {
                    format!("插件 {method} 失败[{code}]：{}", error.message)
                }
                _ => format!("插件 {method} 失败：{}", error.message),
            }
        });
    }
    if let Some(process) = state.plugin_host.process_for_provider(provider) {
        return process
            .rpc
            .call_with_cancel(method, params, cancel)
            .await
            .map_err(|error| match error.code.as_deref() {
                Some(code) if !code.is_empty() => {
                    format!("插件 {method} 失败[{code}]：{}", error.message)
                }
                _ => format!("插件 {method} 失败：{}", error.message),
            });
    }
    Err(format!(
        "「{provider}」的插件宿主未运行，无法发起登录（请先在插件页启用对应插件包）"
    ))
}

fn resolve_plugin_login_channel(
    state: &AppState,
    provider: &str,
    channel_id: &str,
) -> Result<Channel, String> {
    let channel_id = channel_id.trim();
    if channel_id.is_empty() {
        return crate::account_session::plugin::plugin_channel_for(state, provider);
    }
    let channel = state
        .channel_store
        .get(channel_id)
        .ok_or_else(|| "目标渠道不存在".to_string())?;
    match channel.channel_type {
        ChannelType::Account => Ok(channel),
        ChannelType::Plugin if channel.plugin_provider.eq_ignore_ascii_case(provider) => {
            Ok(channel)
        }
        _ => Err("目标渠道不能承载该插件 provider 的账号".to_string()),
    }
}

/// 插件登录成功 → 落插件账号（`plugin_secret` 原样保存）。
fn land_plugin_login_account(
    state: &AppState,
    provider: &str,
    channel_id: &str,
    account: &Value,
) -> Result<String, String> {
    let inner = account.get("account").filter(|value| value.is_object());
    let pick = |key: &str| -> Option<Value> {
        account
            .get(key)
            .or_else(|| inner.and_then(|value| value.get(key)))
            .cloned()
    };
    let secret = pick("secret")
        .filter(Value::is_object)
        .ok_or_else(|| "插件登录结果缺少 secret（不透明 JSON）".to_string())?;
    let public = pick("public")
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}));
    let identity = pick("identity")
        .and_then(|value| value.as_str().map(str::to_string))
        .unwrap_or_default();
    let name = pick("name")
        .and_then(|value| value.as_str().map(str::to_string))
        .unwrap_or_default();
    let channel = resolve_plugin_login_channel(state, provider, channel_id)?;
    let name = if name.trim().is_empty() {
        let count = state
            .account_sessions
            .plugin_accounts_for_provider(provider)
            .len();
        format!("{provider}#{}", count + 1)
    } else {
        name
    };
    let upserted = state
        .account_sessions
        .plugin_upsert_account_with_source_and_proxy(
            crate::account_session::plugin::PluginUpsertInput {
                channel_id: &channel.id,
                provider,
                identity: &identity,
                name: &name,
                secret: &secret,
                public: &public,
                source: "plugin",
                proxy: None,
                hidden: false,
            },
        )?;
    Ok(upserted.session.id)
}

/// 插件登录发起：登记 `plugin:<uuid>` 网关任务，返回授权地址。
pub(crate) async fn plugin_login_start(
    state: &AppState,
    provider: &str,
    channel_id: &str,
) -> Result<Value, String> {
    let provider = registry::normalize_kind(provider);
    let started = plugin_login_call(
        state,
        &provider,
        "login.start",
        json!({ "provider": provider, "payload": {} }),
        // start 发生在网关任务登记之前，尚无令牌可绑定；取消只针对后续轮询/提交。
        None,
    )
    .await?;
    let flow = started
        .get("flow")
        .and_then(Value::as_str)
        .or_else(|| started.get("state").and_then(Value::as_str))
        .filter(|flow| !flow.trim().is_empty())
        .ok_or_else(|| "插件 login.start 未返回登录流程编号".to_string())?
        .to_string();
    let gateway_state = format!("plugin:{}", uuid::Uuid::new_v4());
    plugin_login_tasks().insert(
        gateway_state.clone(),
        PluginLoginTask {
            provider: provider.clone(),
            flow,
            channel_id: channel_id.trim().to_string(),
            cancel: crate::plugin_host::CancellationToken::new(),
        },
    );
    Ok(json!({
        "state": gateway_state,
        "authUrl": started.get("url").cloned().unwrap_or(Value::Null),
        "provider": provider,
        "instructions": started.get("instructions").cloned().unwrap_or(Value::Null),
        "pollIntervalMs": started.get("poll_interval_ms").cloned().unwrap_or(json!(1500)),
        "externalBrowser": started.get("external_browser").cloned().unwrap_or(Value::Bool(false)),
    }))
}

/// 该网关登录任务是否属于插件桥。
pub(crate) fn plugin_login_state_known(state: &str) -> bool {
    plugin_login_tasks().contains_key(state)
}

/// 轮询插件登录：`None` = 不是插件任务；`Some(payload)` = 网关侧 wait 响应。
pub(crate) async fn plugin_login_poll(
    state: &AppState,
    gateway_state: &str,
) -> Result<Option<Value>, String> {
    let task = match plugin_login_tasks().get(gateway_state).cloned() {
        Some(task) => task,
        None => return Ok(None),
    };
    let polled = plugin_login_call(
        state,
        &task.provider,
        "login.poll",
        json!({ "provider": task.provider, "flow": task.flow }),
        Some(&task.cancel),
    )
    .await?;
    match polled.get("state").and_then(Value::as_str) {
        Some("done") => {
            plugin_login_tasks().remove(gateway_state);
            let account = polled.get("account").cloned().unwrap_or_else(|| json!({}));
            match land_plugin_login_account(state, &task.provider, &task.channel_id, &account) {
                Ok(account_id) => Ok(Some(json!({
                    "pending": false,
                    "done": true,
                    "provider": task.provider,
                    "accountId": account_id,
                }))),
                Err(error) => Ok(Some(json!({
                    "pending": false,
                    "done": true,
                    "provider": task.provider,
                    "error": error,
                }))),
            }
        }
        Some("failed") => {
            plugin_login_tasks().remove(gateway_state);
            let message = polled
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("插件登录失败");
            Ok(Some(json!({
                "pending": false,
                "done": true,
                "provider": task.provider,
                "error": message,
            })))
        }
        _ => Ok(Some(json!({
            "pending": true,
            "provider": task.provider,
            "hint": polled.get("hint").cloned().unwrap_or(Value::Null),
            "instructions": polled.get("instructions").cloned().unwrap_or(Value::Null),
        }))),
    }
}

/// 从浏览器回调地址里提取授权码（对齐上游 `LoginCallback.code`）。
///
/// 上游在 `submit_login_callback` 里取 query 的首个 `code` /
/// `authorization_code`，取不到时回落**完整回调地址**（有些家的插件要自己
/// 解析整串）。此前 AIGX 只发 `{provider, flow, url}`，插件侧
/// `login.mjs` 的 `method="code"` 分支读 `params.code` 得到 `undefined`，
/// 直接报「请提交完整登录回调」——回调登录因此走不通。
fn derive_login_callback_code(callback_url: &str) -> String {
    url::Url::parse(callback_url)
        .ok()
        .and_then(|url| {
            url.query_pairs()
                .find(|(key, _)| key == "code" || key == "authorization_code")
                .map(|(_, value)| value.into_owned())
        })
        .filter(|code| !code.trim().is_empty())
        .unwrap_or_else(|| callback_url.to_string())
}

/// 插件 `login.callback` 的参数（上游 `LoginCallback` 形状 + provider）。
///
/// `flow` 是插件在 `login.start` 时分配的流程号（不是网关的 `plugin:*`
/// state）；`code` 是浏览器回调里的授权码，`url` 保留完整回调地址。
fn login_callback_params(provider: &str, flow: &str, callback_url: &str) -> Value {
    json!({
        "provider": provider,
        "flow": flow,
        "code": derive_login_callback_code(callback_url),
        "url": callback_url,
    })
}

/// 提交浏览器回调地址给插件（`login.callback`），成功即落账号。
pub(crate) async fn plugin_login_callback(
    state: &AppState,
    gateway_state: &str,
    callback_url: &str,
) -> Result<Option<String>, String> {
    let task = match plugin_login_tasks().get(gateway_state).cloned() {
        Some(task) => task,
        None => return Ok(None),
    };
    let polled = plugin_login_call(
        state,
        &task.provider,
        "login.callback",
        login_callback_params(&task.provider, &task.flow, callback_url),
        Some(&task.cancel),
    )
    .await?;
    match polled.get("state").and_then(Value::as_str) {
        Some("done") => {
            plugin_login_tasks().remove(gateway_state);
            let account = polled.get("account").cloned().unwrap_or_else(|| json!({}));
            land_plugin_login_account(state, &task.provider, &task.channel_id, &account).map(Some)
        }
        Some("failed") => {
            plugin_login_tasks().remove(gateway_state);
            Err(polled
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("插件登录回调失败")
                .to_string())
        }
        _ => Err("插件尚未完成登录回调，请稍候轮询".to_string()),
    }
}

/// 读当前交互步骤（插件 `login.interaction`）。
///
/// 返回：
/// - `Ok(None)` = 网关任务不存在 / 已过期（调用方回 404）；
/// - `Ok(Some(Value::Null))` = 该插件不声明交互能力（调用方回 `{interaction:null}`）；
/// - `Ok(Some(obj))` = 待填步骤（表单/验证码）。
pub(crate) async fn plugin_login_interaction(
    state: &AppState,
    gateway_state: &str,
) -> Result<Option<Value>, String> {
    let task = match plugin_login_tasks().get(gateway_state).cloned() {
        Some(task) => task,
        None => return Ok(None),
    };
    match plugin_login_call(
        state,
        &task.provider,
        "login.interaction",
        json!({ "provider": task.provider, "flow": task.flow }),
        Some(&task.cancel),
    )
    .await
    {
        Ok(value) => Ok(Some(value)),
        // 「插件不声明该能力」按 `RpcError.code` 判定（T1 修正）：脚本宿主对
        // 未实现的方法回 `code:"unsupported"`（见 script/host/main.mjs 的
        // 错误码白名单与 provider.mjs 的 `unsupported()`），其 message 是
        // "Plugin does not provide this capability" / "Unsupported plugin
        // operation: …"——不含旧的三条子串（且大写 S 不匹配大小写敏感的
        // `contains`）。`plugin_login_call` 已把 code 以 `[code]` 形式拼进
        // 错误串；下面三条 message 匹配保留，作 wasm 宿主/老路径的兜底。
        // 语义与 A2A 的 `{interaction: null}` 一致（不是错误）。
        Err(error)
            if error.contains("[unsupported]")
                || error.contains("unsupported")
                || error.contains("not support")
                || error.contains("未知") =>
        {
            Ok(Some(Value::Null))
        }
        Err(error) => Err(error),
    }
}

/// 提交一步交互输入（插件 `login.submit`）。
///
/// 插件可能返回三种结果：
/// 1. 下一步交互 → `{accepted:true, interaction:<obj>, hint}`；
/// 2. `state=done` → 按插件账号合同落库 → `{accepted:true, accountId}`；
/// 3. `state=failed` → `Err(message)`。
pub(crate) async fn plugin_login_submit(
    state: &AppState,
    gateway_state: &str,
    body: &Value,
) -> Result<Value, String> {
    let task = plugin_login_tasks()
        .get(gateway_state)
        .cloned()
        .ok_or_else(|| "登录任务不存在或已过期".to_string())?;
    let polled = plugin_login_call(
        state,
        &task.provider,
        "login.submit",
        json!({
            "provider": task.provider,
            "flow": task.flow,
            "interaction": body.get("interaction").cloned().unwrap_or(Value::Null),
            "inputs": body.get("inputs").cloned().unwrap_or(Value::Null),
            "captcha": body.get("captcha").cloned().unwrap_or(Value::Null),
        }),
        Some(&task.cancel),
    )
    .await?;
    match polled.get("state").and_then(|value| value.as_str()) {
        Some("done") => {
            plugin_login_tasks().remove(gateway_state);
            let account = polled.get("account").cloned().unwrap_or_else(|| json!({}));
            let account_id =
                land_plugin_login_account(state, &task.provider, &task.channel_id, &account)?;
            Ok(json!({ "accepted": true, "accountId": account_id }))
        }
        Some("failed") => {
            plugin_login_tasks().remove(gateway_state);
            Err(polled
                .get("message")
                .and_then(|value| value.as_str())
                .unwrap_or("插件登录失败")
                .to_string())
        }
        _ => Ok(json!({
            "accepted": true,
            "interaction": polled.get("interaction").cloned().unwrap_or(Value::Null),
            "hint": polled.get("hint").cloned().unwrap_or(Value::Null),
        })),
    }
}

/// 取消插件登录任务；`None` = 不是插件任务。
pub(crate) async fn plugin_login_cancel(state: &AppState, gateway_state: &str) -> Option<bool> {
    let task = plugin_login_tasks().remove(gateway_state)?;
    // 先置位取消令牌：正卡在 `login.poll` / `login.submit` 的在途 RPC 会
    // 立刻放弃等待并从 pending 摘除（否则插件迟到的应答会命中无人接收的
    // 发送端，登记表随每次取消累积）。随后再通知插件终止流程。
    task.cancel.cancel();
    let _ = plugin_login_call(
        state,
        &task.provider,
        "login.cancel",
        json!({ "provider": task.provider, "flow": task.flow }),
        // 这一条是「通知插件取消」，自身绝不能被刚置位的令牌中止。
        None,
    )
    .await;
    Some(true)
}

#[cfg(test)]
mod security_tests {
    use super::*;

    #[test]
    fn bulk_import_rejects_internal_base_url() {
        // S5：环回与云元数据地址在批量导入中必须被跳过。
        assert!(!bulk_base_url_allowed("http://127.0.0.1/x", false));
        assert!(!bulk_base_url_allowed("http://169.254.169.254/", false));
        // 公网地址与空串（沿用 provider 默认）放行。
        // 用公网 IP 字面量，避免离线环境 DNS 解析失败造成假阴性。
        assert!(bulk_base_url_allowed("https://1.1.1.1/v1", false));
        assert!(bulk_base_url_allowed("", false));
    }

    /// max_rpm 校验：0 与 ≤ 上限通过；超上限 400。
    #[test]
    fn max_rpm_validation_bounds() {
        assert_eq!(validate_max_rpm(0).unwrap(), 0);
        assert_eq!(validate_max_rpm(1).unwrap(), 1);
        assert_eq!(
            validate_max_rpm(crate::account_session::model::MAX_RPM_LIMIT).unwrap(),
            crate::account_session::model::MAX_RPM_LIMIT
        );
        let err = validate_max_rpm(crate::account_session::model::MAX_RPM_LIMIT + 1)
            .expect_err("超上限应 400");
        assert_eq!(err.0, StatusCode::BAD_REQUEST);
    }

    /// 三态反序列化：缺省 = None（保持）；null = Some(None)（清除）；
    /// 数字 = Some(Some(n))（设置）。创建请求同样三态（缺省 = 不限）。
    #[test]
    fn max_rpm_tristate_deserialization() {
        let patch: AccountSessionPatch = serde_json::from_value(json!({})).unwrap();
        assert_eq!(patch.max_rpm, None, "缺省应保持原值");
        let patch: AccountSessionPatch =
            serde_json::from_value(json!({ "max_rpm": Value::Null })).unwrap();
        assert_eq!(patch.max_rpm, Some(None), "null 应清除");
        let patch: AccountSessionPatch = serde_json::from_value(json!({ "max_rpm": 12 })).unwrap();
        assert_eq!(patch.max_rpm, Some(Some(12)));

        let req: AccountSessionRequest = serde_json::from_value(json!({
            "channel_id": "ch",
            "name": "n",
            "provider": "acme"
        }))
        .unwrap();
        assert_eq!(req.max_rpm, None, "创建缺省 = 不限");
        let req: AccountSessionRequest = serde_json::from_value(json!({
            "channel_id": "ch",
            "name": "n",
            "provider": "acme",
            "max_rpm": 30
        }))
        .unwrap();
        assert_eq!(req.max_rpm, Some(30));
    }

    #[cfg(feature = "sqlite-kv")]
    #[test]
    fn import_db_path_rejects_traversal_and_outside_roots() {
        // S6：`..` 组件直接拒绝，不依赖文件是否存在。
        assert!(validate_import_db_path("../../etc/passwd").is_err());
        // 系统根目录下的任意文件不在白名单根内。
        #[cfg(unix)]
        assert!(validate_import_db_path("/etc/passwd").is_err());
    }

    #[cfg(feature = "sqlite-kv")]
    #[test]
    fn import_db_path_accepts_file_under_temp_dir() {
        let dir = std::env::temp_dir();
        let file = dir.join(format!("aigx-import-{}.db", std::process::id()));
        std::fs::write(&file, b"sqlite-placeholder").expect("write temp file");
        let result = validate_import_db_path(file.to_string_lossy().as_ref());
        let _ = std::fs::remove_file(&file);
        assert!(
            result.is_ok(),
            "temp-dir file should be allowed: {result:?}"
        );
    }

    #[test]
    fn catalog_aliases_seed_only_explicit_upstreams() {
        use std::collections::HashMap;
        let models = vec!["glm-5.3".to_string(), "plain".to_string()];
        let entries = vec![
            ("glm-5.3".to_string(), Some("zaicoding_glm-5.3".to_string())),
            ("plain".to_string(), None),
        ];
        let aliases = merge_catalog_aliases(&HashMap::new(), &models, &entries, true);
        assert_eq!(
            aliases.get("glm-5.3").map(String::as_str),
            Some("zaicoding_glm-5.3")
        );
        assert!(
            !aliases.contains_key("plain"),
            "无 upstream 不落别名: {aliases:?}"
        );
    }

    #[test]
    fn catalog_aliases_skip_identity_and_prune_stale() {
        use std::collections::HashMap;
        let models = vec!["same".to_string()];
        let entries = vec![("same".to_string(), Some("same".to_string()))];
        let aliases = merge_catalog_aliases(&HashMap::new(), &models, &entries, true);
        assert!(aliases.is_empty(), "同名不应落别名: {aliases:?}");
        // 陈旧别名（模型已不在白名单）被裁掉；append 只合并不重建。
        let mut current = HashMap::new();
        current.insert("gone".to_string(), "up-gone".to_string());
        current.insert("same".to_string(), "old".to_string());
        let merged = merge_catalog_aliases(&current, &models, &[], false);
        assert!(!merged.contains_key("gone"), "陈旧别名应裁掉: {merged:?}");
        assert_eq!(merged.get("same").map(String::as_str), Some("old"));
    }
}

#[cfg(test)]
mod order_tests {
    use super::*;

    fn acct(
        id: &str,
        channel: &str,
        priority: i64,
        sort_order: i64,
        created_at: i64,
    ) -> AccountSession {
        let mut s = AccountSession::new(channel, id);
        s.id = id.to_string();
        s.priority = priority;
        s.sort_order = sort_order;
        s.created_at = created_at;
        s
    }

    /// 列表排序：(channel_id, priority 降序, sort_order 升序) —— 跨 priority
    /// 不串组（正向对照：低优先级组的负数 sort_order 排在高优先级组之后）。
    #[test]
    fn list_sort_groups_by_channel_priority_then_sort_order() {
        let mut sessions = vec![
            acct("b-low-prio-top", "ch-1", 1, -9, 1),
            acct("a-high-prio-2", "ch-1", 9, 2, 2),
            acct("a-high-prio-1", "ch-1", 9, 1, 3),
            acct("other-channel", "ch-2", 9, -9, 4),
        ];
        sort_sessions_for_list(&mut sessions);
        let ids: Vec<&str> = sessions.iter().map(|s| s.id.as_str()).collect();
        assert_eq!(
            ids,
            vec![
                "a-high-prio-1",
                "a-high-prio-2",
                "b-low-prio-top",
                "other-channel",
            ]
        );
    }

    /// 排序稳定：同 channel / priority / sort_order 时按 created_at、id 兜底，
    /// 两次排序结果一致（不随输入次序漂移）。
    #[test]
    fn list_sort_is_stable_for_equal_keys() {
        let mut first = vec![acct("z", "ch", 0, 0, 10), acct("a", "ch", 0, 0, 10)];
        sort_sessions_for_list(&mut first);
        let ids: Vec<String> = first.iter().map(|s| s.id.clone()).collect();
        assert_eq!(ids, vec!["a", "z"]);
        first.reverse();
        sort_sessions_for_list(&mut first);
        let again: Vec<String> = first.iter().map(|s| s.id.clone()).collect();
        assert_eq!(ids, again);
    }

    /// PUT /order 请求体：缺省 / 空数组都可反序列化（不 400）。
    #[test]
    fn order_request_tolerates_missing_field() {
        let body: AccountOrderRequest = serde_json::from_value(json!({})).unwrap();
        assert!(body.order.is_empty());
        let body: AccountOrderRequest =
            serde_json::from_value(json!({ "order": ["a", "b"] })).unwrap();
        assert_eq!(body.order, vec!["a".to_string(), "b".to_string()]);
    }
}

#[cfg(test)]
mod expiry_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn earliest_wallet_expiry_variants() {
        // 没查过余额 / 无 wallets 字段
        assert_eq!(earliest_wallet_expiry(&None), None);
        assert_eq!(earliest_wallet_expiry(&Some(json!({"available": 1}))), None);
        // camelCase 秒
        let snap = json!({
            "wallets": [
                { "total": 100, "expireAt": 1799000000 },
                { "total": 50, "expireAt": 1798000000 },
            ]
        });
        assert_eq!(
            earliest_wallet_expiry(&Some(snap)),
            Some(1798000000) // 取最早
        );
        // snake_case / 字符串数字 / 毫秒归一
        let snap = json!({
            "wallets": [
                { "expire_at": "1798000000" },
                { "expireAt": 1_798_000_000_123i64 },
            ]
        });
        assert_eq!(earliest_wallet_expiry(&Some(snap)), Some(1798000000));
        // 0 = 无到期语义
        let snap = json!({ "wallets": [ { "expireAt": 0 } ] });
        assert_eq!(earliest_wallet_expiry(&Some(snap)), None);
    }
}

// ── 用量窗口（Phase1-A3，对齐上游 accounts_usage.rs）────────────────

/// GET /api/account-sessions/usage/snapshot —— 各账号最近一次余额查询快照
/// （手动与自动巡检同源；行带自己的 `at`，从未查过的不在 results，
/// 计入 skipped）。界面轮询这一份即可跟上两条来源的节奏。
pub async fn handle_usage_snapshot(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    Ok(Json(snapshot_payload(&state, None)))
}

/// GET /api/accounts/usage/snapshot —— A2A canonical 路径（scoped 形态）。
///
/// 与 `/api/account-sessions/usage/snapshot` 同数据；可选
/// `?ids=["id1","id2"]`（JSON 数组字符串）只回给定账号（上游同形）。
#[allow(dead_code)] // A2A 路径 handler：路由由集成批次接入 main.rs
pub async fn handle_accounts_usage_snapshot(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<UsageSnapshotQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let ids = match query
        .ids
        .as_deref()
        .map(str::trim)
        .filter(|raw| !raw.is_empty())
    {
        None => None,
        Some(raw) => {
            let ids: Vec<String> = serde_json::from_str(raw)
                .map_err(|_| error_response("余额快照账号范围无效", StatusCode::BAD_REQUEST))?;
            validate_snapshot_ids(&ids)?;
            Some(ids)
        }
    };
    Ok(Json(snapshot_payload(&state, ids.as_deref())))
}

/// GET `/usage/snapshot` 的查询参数（`ids` 为 JSON 数组字符串）。
#[derive(Debug, Default, Deserialize)]
pub struct UsageSnapshotQuery {
    #[serde(default)]
    pub ids: Option<String>,
}

/// scoped 快照请求体（上游 `POST /api/accounts/usage/snapshot`：`{ids:[...]}`）。
#[derive(Debug, Deserialize)]
pub struct UsageSnapshotScope {
    pub ids: Vec<String>,
}

/// POST `.../usage/snapshot` —— scoped 快照（只回给定 id，语义同 GET ?ids=）。
///
/// 与 GET 分开注册（Axum 同路径不同方法）：POST 让前端不必把 id 集塞进
/// query string（几千个 id 会顶到 URL 长度上限，上游同因由提供此形态）。
#[allow(dead_code)] // A2A 路径 handler：路由由集成批次接入 main.rs
pub async fn handle_usage_snapshot_scoped(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(scope): Json<UsageSnapshotScope>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    validate_snapshot_ids(&scope.ids)?;
    Ok(Json(snapshot_payload(&state, Some(&scope.ids))))
}

/// 快照响应体（全量 / scoped 共用一个形状）。
fn snapshot_payload(state: &AppState, ids: Option<&[String]>) -> Value {
    let now = chrono::Utc::now().timestamp();
    let (results, skipped) = match ids {
        Some(ids) => {
            crate::account_session::usage_query::snapshot_scoped(&state.account_sessions, ids)
        }
        None => crate::account_session::usage_query::snapshot_all(&state.account_sessions),
    };
    json!({
        "success": true,
        "data": { "at": now, "results": results, "skipped": skipped }
    })
}

/// 快照账号范围校验（上游同边界：≤ 3000 个、单个 id 非空且 ≤ 512 字符）。
fn validate_snapshot_ids(ids: &[String]) -> Result<(), (StatusCode, Json<Value>)> {
    if ids.len() > 3000 || ids.iter().any(|id| id.is_empty() || id.len() > 512) {
        return Err(error_response(
            "余额快照账号范围无效",
            StatusCode::BAD_REQUEST,
        ));
    }
    Ok(())
}

/// POST /api/account-sessions/usage —— 手动批量/单账号余额查询（写回快照）。
/// body 缺省 = 批量（全部支持查询的账号）；`{"id": "..."}` = 单账号。
/// 有界并发 3（复用自动巡检口径，不并发轰炸上游——温路径）。
pub async fn handle_usage_query(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<UsageQueryBody>>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let id = body.and_then(|Json(b)| b.id).filter(|s| !s.is_empty());
    let (results, skipped) = crate::account_session::usage_query::query_manual(
        &state.account_sessions,
        &state.http_client,
        id.as_deref(),
    )
    .await;
    Ok(Json(json!({
        "success": true,
        "data": { "results": results, "skipped": skipped }
    })))
}

/// POST /api/account-sessions/usage 请求体（缺省 = 批量）。
#[derive(Debug, serde::Deserialize, Default)]
pub struct UsageQueryBody {
    /// 单账号查询（账号页每行的「余额」按钮）；空/缺省 = 批量
    #[serde(default)]
    pub id: Option<String>,
}

#[cfg(test)]
mod proxy_state_tests {
    use super::*;

    /// 未配置代理：direct + ok（不是错误状态）。
    #[test]
    fn proxy_state_direct_when_unset() {
        let mut s = AccountSession::new("ch-1", "a1");
        s.proxy = None;
        let v = proxy_state_of(&s);
        assert_eq!(v["mode"], "direct");
        assert_eq!(v["ok"], true);
        assert!(v["error"].is_null());
    }

    /// 直填 URL：mode=url，配置层恒 ok（连通性由建连时把关，不在列表判）。
    #[test]
    fn proxy_state_url_is_config_ok() {
        let mut s = AccountSession::new("ch-1", "a1");
        s.proxy = Some("http://127.0.0.1:7890".to_string());
        let v = proxy_state_of(&s);
        assert_eq!(v["mode"], "url");
        assert_eq!(v["ok"], true);
    }

    /// 引用不存在 / 为空的池条目：ok=false 且带原因（「代理异常」徽章判据）。
    #[test]
    fn proxy_state_pool_reference_reports_error() {
        let mut s = AccountSession::new("ch-1", "a1");
        s.proxy = Some("pool:".to_string());
        let v = proxy_state_of(&s);
        assert_eq!(v["mode"], "pool");
        assert_eq!(v["ok"], false);
        assert!(v["error"].as_str().unwrap_or("").contains("id"));
    }

    /// 脱敏：引用形态原样透出（前端行内下拉要回选），URL 形态才打码。
    #[test]
    fn mask_proxy_keeps_reference_forms() {
        assert_eq!(mask_proxy("pool:abc-123"), "pool:abc-123");
        assert_eq!(mask_proxy("rotate"), "rotate");
        assert_eq!(mask_proxy("rotate:a,b"), "rotate:a,b");
        assert_eq!(
            mask_proxy("http://user:pass@1.2.3.4:8080"),
            "http://***@1.2.3.4:8080"
        );
    }

    /// 限流快照：未配置任何限制器 → 各项全空（前端据此归入「正常」）。
    #[test]
    fn limiter_state_empty_when_unconfigured() {
        let s = AccountSession::new("ch-1", "a1");
        let v = limiter_state_of(&s);
        assert_eq!(v["account_skip"], false);
        assert_eq!(v["balance_blocked"], false);
        assert_eq!(v["disable"], false);
        assert_eq!(v["skip_models"].as_array().map(Vec::len), Some(0));
    }

    /// 限流快照：余额低于扁平规则阈值 → account_skip/balance_blocked=true
    ///（与选号阶段 `should_skip_by_balance` 同口径）。
    #[test]
    fn limiter_state_flat_balance_skip() {
        let mut s = AccountSession::new("ch-1", "a1");
        s.limiters = vec![crate::account_session::model::AccountLimiterRule {
            kind: "balance".to_string(),
            action: "skip".to_string(),
            threshold: 5.0,
            reset: None,
            period: None,
            enabled: true,
        }];
        s.last_balance = Some(json!({ "available": 1.0 }));
        let v = limiter_state_of(&s);
        assert_eq!(v["account_skip"], true);
        assert_eq!(v["balance_blocked"], true);
        assert_eq!(v["disable"], false);
        // 无数据源的分项不出现（不造半死字段）。
        assert!(v.get("token_blocked").is_none());
        assert!(v.get("upstream_suspended_reason").is_none());
    }

    /// 派生 email：`credential.fields["email"]` 有则回填、空/缺省为 None。
    #[test]
    fn account_email_derived_from_credential_field() {
        let mut s = AccountSession::new("ch-1", "a1");
        assert_eq!(account_email_of(&s), None, "缺省应为 None");
        s.credential.set_field("email", "  user@example.com  ");
        assert_eq!(account_email_of(&s).as_deref(), Some("user@example.com"));
        s.credential.set_field("email", "   ");
        assert_eq!(account_email_of(&s), None, "空白应归一为 None");
    }
}

#[cfg(test)]
mod plugin_export_tests {
    use super::*;

    /// 导出单文件形状（A2A 口径）：format/provider/id/secret 齐备，
    /// 插件凭证以 `secret` 段原样带回（导入端双段读法的依据）。
    #[test]
    fn export_file_content_carries_plugin_contract() {
        let mut session = AccountSession::new("ch-plugin", "kiro-1");
        session.id = "kiro-account-abc".to_string();
        session.provider = "kiro".to_string();
        session.plugin_secret = Some(json!({ "accessToken": "tok", "uid": "u-1" }));
        session.plugin_public = Some(json!({ "edition": "intl" }));
        let content = export_file_content(&session);
        assert_eq!(
            content["format"],
            crate::account_session::auth_file::ACCOUNT_FILE_FORMAT
        );
        assert_eq!(content["provider"], "kiro");
        assert_eq!(content["id"], "kiro-account-abc");
        assert_eq!(content["secret"]["accessToken"], "tok");
        assert_eq!(content["public"]["edition"], "intl");
        // 身份字段顶层镜像（与 A2A 导出记录同形）
        assert_eq!(content["uid"], "u-1");
    }

    /// 文件名安全化：中文/空格/斜杠 → 连字符，不产生路径分隔符。
    #[test]
    fn file_stem_is_safe() {
        assert_eq!(safe_file_stem("kiro/团队 A"), "kiro-团队-A");
        assert_eq!(safe_file_stem("   "), "account");
        assert!(!safe_file_stem("a/b\\c").contains('/'));
    }

    /// 插件账号的会话视图带 hasAccessToken/canRefresh 等派生标量，
    /// 且公开投影里没有凭证明文。
    #[test]
    fn plugin_session_view_exposes_derived_flags_only() {
        let mut session = AccountSession::new("ch-plugin", "kiro-1");
        session.provider = "kiro".to_string();
        session.plugin_secret = Some(json!({ "accessToken": "secret-token" }));
        let sessions = {
            let dir = std::env::temp_dir().join(format!("aigx-view-{}", std::process::id()));
            std::fs::create_dir_all(&dir).unwrap();
            crate::account_session::AccountSessionStore::new(std::sync::Arc::new(
                crate::storage::FileStore::new(dir),
            ))
        };
        let view = session_json(&sessions, &[], &session, 1_700_000_000);
        assert_eq!(view["is_plugin_account"], true);
        assert_eq!(view["plugin"]["hasAccessToken"], true);
        assert_eq!(view["plugin"]["canRefresh"], false);
        assert!(!view.to_string().contains("secret-token"));
        // 非插件账号：plugin 段为 null（前端零特判）
        let mut native = AccountSession::new("ch", "plain");
        native.provider = "openai".to_string();
        let view = session_json(&sessions, &[], &native, 1_700_000_000);
        assert!(view["plugin"].is_null());
        assert_eq!(view["is_plugin_account"], false);
    }
}

#[cfg(test)]
mod plugin_first_tests {
    use super::*;

    /// 原生家 + 插件声明 → 走插件流程（插件优先，2026-11 修订）。
    #[test]
    fn native_provider_declared_by_plugin_is_plugin_flow() {
        assert!(
            plugin_provider_decision("workbuddy", true, false),
            "workbuddy 有原生实现，但插件声明后应走插件流程"
        );
        assert!(plugin_provider_decision("atomcode", true, false));
        assert!(plugin_provider_decision("kiro", false, true));
    }

    /// 未声明的原生家仍走原生流程（插件未装时账号页行为不变）。
    #[test]
    fn undeclared_native_provider_stays_native() {
        assert!(!plugin_provider_decision("openai", false, false));
        assert!(!plugin_provider_decision("workbuddy", false, false));
    }

    /// 硬保留集合（网关内部虚拟 id）即使被声明也不接管。
    #[test]
    fn hard_reserved_providers_never_use_plugin_flow() {
        for provider in ["cloudflare", "hub", "custom-abc"] {
            assert!(
                !plugin_provider_decision(provider, true, true),
                "{provider} 是硬保留 id，插件不得接管"
            );
        }
    }
}

#[cfg(test)]
mod sorting_request_tests {
    use super::*;
    use crate::account_session::sorting::AccountSortSettings;

    fn configured() -> AccountSortSettings {
        let mut settings = AccountSortSettings::default();
        settings.rules.insert(
            "openai".to_string(),
            vec![crate::channel::routing_policy::AccountSortRule::Balance {
                dir: crate::channel::routing_policy::SortDir::Desc,
            }],
        );
        settings
    }

    /// 缺陷本体：显式 `{"rules":null}` 必须解成 `Some(None)`（出现但为空），
    /// 而不是被 serde 的 `default` 吃掉成「缺字段」。
    #[test]
    fn explicit_null_deserializes_to_some_none() {
        let body: AccountSortingRequest =
            serde_json::from_str(r#"{"provider":"openai","rules":null}"#).unwrap();
        assert_eq!(body.rules, Some(None));
    }

    /// 缺字段仍保持 `None`（防手滑清空保护的输入侧）。
    #[test]
    fn missing_field_deserializes_to_none() {
        let body: AccountSortingRequest = serde_json::from_str(r#"{"provider":"openai"}"#).unwrap();
        assert_eq!(body.rules, None);
    }

    /// 合法数组解成 `Some(Some(array))`。
    #[test]
    fn array_deserializes_to_some_some() {
        let body: AccountSortingRequest = serde_json::from_str(
            r#"{"provider":"openai","rules":[{"on":"balance","dir":"desc"}]}"#,
        )
        .unwrap();
        match body.rules {
            Some(Some(value)) => assert!(value.is_array()),
            other => panic!("expected Some(Some(array)), got {other:?}"),
        }
    }

    /// 行为验证 1：显式 null → 该 provider 规则被移除（回落默认）。
    #[test]
    fn explicit_null_removes_configured_rules() {
        let mut settings = configured();
        apply_sorting_rules(&mut settings, "openai", Some(None)).unwrap();
        assert!(!settings.rules.contains_key("openai"));
        // 回落默认：effective = expires asc 单条
        assert_eq!(
            crate::account_session::sorting::effective_rules("openai", &settings),
            vec![crate::channel::routing_policy::AccountSortRule::Expires {
                dir: crate::channel::routing_policy::SortDir::Asc,
            }]
        );
    }

    /// 行为验证 2：缺字段 → 400（返回错误，且不改动既有规则）。
    #[test]
    fn missing_rules_is_rejected_and_leaves_state_untouched() {
        let mut settings = configured();
        let error = apply_sorting_rules(&mut settings, "openai", None).unwrap_err();
        assert!(error.contains("缺少 rules 字段"), "{error}");
        assert!(settings.rules.contains_key("openai"));
    }

    /// 兼容形态：内层 `Value::Null`（非 Rust None）同样按恢复默认处理。
    #[test]
    fn inner_value_null_also_removes_rules() {
        let mut settings = configured();
        apply_sorting_rules(&mut settings, "openai", Some(Some(Value::Null))).unwrap();
        assert!(!settings.rules.contains_key("openai"));
    }

    /// 合法数组写入：覆盖既有规则。
    #[test]
    fn array_replaces_rules() {
        let mut settings = configured();
        apply_sorting_rules(
            &mut settings,
            "openai",
            Some(Some(json!([{"on": "added", "dir": "asc"}]))),
        )
        .unwrap();
        assert_eq!(
            settings.rules["openai"],
            vec![crate::channel::routing_policy::AccountSortRule::Added {
                dir: crate::channel::routing_policy::SortDir::Asc,
            }]
        );
    }
}

#[cfg(test)]
mod catalog_sync_target_tests {
    use super::plugin_catalog_target;
    use super::PluginCatalogTarget::{Gateway, Script, Unavailable, Wasm};

    /// 宿主选择：wasm 能力优先、脚本其次、插件归属但无宿主 → 稳定错误档，
    /// 非插件账号一律走网关探测（不改变既有行为）。
    #[test]
    fn routes_by_host_kind() {
        assert_eq!(plugin_catalog_target(false, true, true, true), Gateway);
        assert_eq!(plugin_catalog_target(true, true, true, true), Wasm);
        assert_eq!(plugin_catalog_target(true, false, true, true), Script);
        // wasm 能力 + 脚本路由同时在：wasm 的显式能力声明优先
        assert_eq!(plugin_catalog_target(true, true, false, false), Wasm);
        // 插件归属但两种宿主都不在跑 → 稳定错误（不回落到网关探测）
        assert_eq!(plugin_catalog_target(true, false, false, true), Unavailable);
        // 未知来源的普通账号 → 网关探测
        assert_eq!(plugin_catalog_target(true, false, false, false), Gateway);
    }
}

#[cfg(test)]
mod login_callback_params_tests {
    use super::{derive_login_callback_code, login_callback_params};
    use serde_json::json;

    /// 授权码：`code` 优先，其次 `authorization_code`，都没有回落完整地址。
    #[test]
    fn derives_code_from_callback_url() {
        assert_eq!(
            derive_login_callback_code("http://127.0.0.1:1455/auth/callback?state=s1&code=abc123"),
            "abc123"
        );
        assert_eq!(
            derive_login_callback_code("https://example.com/cb?authorization_code=xyz&state=s1"),
            "xyz"
        );
        // 无 code / URL 非绝对地址 → 回落完整回调地址
        assert_eq!(
            derive_login_callback_code("https://example.com/cb?state=only"),
            "https://example.com/cb?state=only"
        );
        assert_eq!(derive_login_callback_code("not-a-url"), "not-a-url");
        // 空 code 不当授权码
        assert_eq!(
            derive_login_callback_code("https://e.com/cb?code=&state=s"),
            "https://e.com/cb?code=&state=s"
        );
    }

    /// 参数形状必须是上游 `LoginCallback`：flow / code / url（+ provider）。
    #[test]
    fn params_carry_flow_code_and_url() {
        let params = login_callback_params(
            "kiro",
            "flow-42",
            "http://127.0.0.1:1455/auth/callback?state=flow-42&code=abc123",
        );
        assert_eq!(
            params,
            json!({
                "provider": "kiro",
                "flow": "flow-42",
                "code": "abc123",
                "url": "http://127.0.0.1:1455/auth/callback?state=flow-42&code=abc123",
            })
        );
    }
}

#[cfg(test)]
mod pool_filter_tests {
    use super::*;
    use crate::account_session::model::AccountSession;

    fn params(pairs: &[(&str, &str)]) -> HashMap<String, String> {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    #[test]
    fn filter_parses_status_expiry_usage_and_paging() {
        let f = SessionListFilter::from_params(&params(&[
            ("status", "relogin, EXPIRED ,bogus"),
            ("expiry_from", "100"),
            ("expiry_to", "200"),
            ("usage_min", "10"),
            ("usage_max", "120"), // clamp 到 100
            ("limit", "0"),       // clamp 到 1
            ("offset", "5"),
        ]));
        assert_eq!(
            f.statuses,
            vec!["relogin".to_string(), "expired".to_string()]
        );
        assert_eq!(f.expiry_from, Some(100));
        assert_eq!(f.expiry_to, Some(200));
        assert_eq!(f.usage_min, Some(10.0));
        assert_eq!(f.usage_max, Some(100.0));
        assert_eq!(f.limit, Some(1));
        assert_eq!(f.offset, 5);
    }

    #[test]
    fn filter_defaults_are_backward_compatible() {
        let f = SessionListFilter::from_params(&HashMap::new());
        assert!(f.statuses.is_empty());
        assert!(f.expiry_from.is_none() && f.expiry_to.is_none());
        assert!(f.usage_min.is_none() && f.usage_max.is_none());
        assert!(f.limit.is_none(), "缺省不分页（保持全量行为）");
        assert_eq!(f.offset, 0);
        assert!(!f.include_hidden);
    }

    #[test]
    fn used_percent_prefers_tightest_wallet() {
        let mut s = AccountSession::new("ch", "a");
        s.last_balance = Some(json!({ "wallets": [
            { "usedPercent": 20.0 },
            { "remainingPercent": 30.0 },   // used = 70
            { "used": 50.0, "total": 100.0 } // used = 50
        ]}));
        assert_eq!(account_used_percent(&s), Some(70.0));
        // 只有非数字读数 → 无法判定，返回 None（过滤时会排除，不拿 0 冒充）
        s.last_balance = Some(json!({ "wallets": [ { "displayName": "x" } ] }));
        assert_eq!(account_used_percent(&s), None);
        s.last_balance = None;
        assert_eq!(account_used_percent(&s), None);
    }

    #[test]
    fn status_expiry_and_usage_match() {
        let mut s = AccountSession::new("ch", "a");
        s.status = "expired".into();
        s.expires_at = Some(150);
        let now = 1000;
        let expired = SessionListFilter {
            statuses: vec!["expired".into()],
            ..Default::default()
        };
        assert!(expired.matches(&s, &[], now), "expires_at 已过 = expired");
        let in_range = SessionListFilter {
            expiry_from: Some(100),
            expiry_to: Some(200),
            ..Default::default()
        };
        assert!(in_range.matches(&s, &[], now));
        let too_early = SessionListFilter {
            expiry_to: Some(120),
            ..Default::default()
        };
        assert!(!too_early.matches(&s, &[], now), "到期时间超出上界应排除");
        // 无余额读数时 usage 过滤必须排除（无法证明命中）
        let usage = SessionListFilter {
            usage_min: Some(1.0),
            ..Default::default()
        };
        assert!(!usage.matches(&s, &[], now));
    }

    #[test]
    fn v1_aliases_fill_from_camel_case() {
        let entry = json!({
            "name": "a", "provider": "p", "channelId": "c1", "channelName": "C",
            "baseUrl": "https://x", "chatPath": "/c", "maxConcurrency": 3,
            "extraHeaders": { "a": "b" }, "expiresAt": 42, "credentialKind": "api_key",
            "accessToken": "sk", "refreshToken": "r", "credential": { "cookie": "x" }
        });
        let v = with_v1_aliases(&entry);
        assert_eq!(v["channel_id"], "c1");
        assert_eq!(v["channel_name"], "C");
        assert_eq!(v["base_url"], "https://x");
        assert_eq!(v["chat_path"], "/c");
        assert_eq!(v["max_concurrency"], 3);
        assert_eq!(v["extra_headers"], json!({ "a": "b" }));
        assert_eq!(v["expires_at"], 42);
        assert_eq!(v["credential_kind"], "api_key");
        assert_eq!(v["api_key"], "sk");
        assert_eq!(v["refresh_token"], "r");
        assert_eq!(v["credential_fields"], json!({ "cookie": "x" }));
        // 已存在的 snake_case 键优先，不被 camelCase 覆盖
        let mixed = json!({ "channel_id": "old", "channelId": "new" });
        assert_eq!(with_v1_aliases(&mixed)["channel_id"], "old");
    }
}
